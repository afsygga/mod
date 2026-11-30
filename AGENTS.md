# AGENTS.md — afsyg.gay (Smart Twitch Moderation)

Гид для AI-агентов и разработчиков по этому репозиторию. Читать **до** внесения
изменений. Здесь — архитектура, деплой, переменные окружения, ключевые
инварианты и рантайм-грабли, на которых уже наступали.

> **📚 Дополнительно — папка [`docs/`](docs/):** навигация «сверху вниз» и
> справочники, которых здесь нет — [обзор архитектуры + диаграмма](docs/architecture.md),
> полный [REST/WebSocket API-референс](docs/api-reference.md),
> [операторский гид](docs/operations.md) (env, деплой, джобы, диагностика) и
> [модель детекта спама](docs/spam-detection.md). Этот файл (`AGENTS.md`) остаётся
> **источником истины** по инвариантам и грабли — доки в `docs/` ссылаются сюда,
> а не переписывают.

---

## 1. Что это

Веб-система модерации Twitch-чатов. Прод: **https://afsyg.gay**.

- Ловит спам в чате (собственный движок), логирует все действия модераторов,
  показывает аналитику по стримам/модерам, умеет автомутить и менять категорию
  канала из чата (`!g`).
- Вход на сайт — по приглашению (Google-логин, только whitelisted email).
- Мониторинг чата — через IRC (tmi.js). Действия модераторов из ЛЮБОГО клиента
  (Chatterino, панель Twitch, другие боты) ловятся через Twitch EventSub.

Монорепо: `backend/` (Node + Express + TypeScript) и `frontend/` (React + Vite).

---

## 2. Технологии

**Backend** (`backend/`): Node, Express, TypeScript, `tmi.js` (IRC), `ws`
(WebSocket-сервер + EventSub-клиент), `pg` (Postgres), `winston` (логи).
Запуск: `tsx` в dev, `tsc → node dist` в проде. Тестов-фреймворка НЕТ — проверки
пишутся как одноразовые `tsx`-скрипты (см. §11).

**Frontend** (`frontend/`): React 18, Vite, TypeScript, `framer-motion`,
`lucide-react`. **Стили — инлайновые** (не CSS-модули, не Tailwind-классы кроме
пары утилит в `index.css`). Роутинг минимальный.

**БД**: PostgreSQL 15.

**Инфра**: Docker Compose (`docker-compose.yml`) — контейнеры `db`, `backend`,
`frontend`. CI: GitHub Actions → ghcr.io → Watchtower (см. §5).

---

## 3. Структура репозитория

```
backend/src/
  index.ts                 # entrypoint: express, миграции, порядок старта, монтирование роутов,
                           #   публичные /health, /ready, /metrics (ДО защищённых /api/*)
  database/db.ts           # pg Pool (db.query, poolStats)
  auth/
    authRouter.ts          # Google-логин, сессии
    authMiddleware.ts      # authenticate + requireAdmin (по users.role)
    twitchCredsRouter.ts   # ручной ввод/удаление Twitch-креденшелов (PUT/DELETE /api/twitch-creds)
    twitchOAuthRouter.ts   # OAuth-потоки: user (/connect-url,/callback) и broadcaster (/broadcaster-*),
                           #   подписанный state, проверка скоупов (§9)
  twitch/
    TwitchManager.ts       # IRC (глобальный бот + пер-юзер), Helix, стрим-поллер, setGame (!g)
    EventSubManager.ts     # channel.moderate v2 через WebSocket, по соединению на токен
    twitchToken.ts         # рефреш user/broadcaster токенов + app-токен (ЧИТАТЬ §8)
    tokenValidator.ts      # почасовая валидация всех OAuth-сессий
  spam-engine/SpamEngine.ts # движок детекта спама (чистая логика, без БД) — §14
  moderation/
    analyticsRouter.ts     # /api/analytics — модераторы, day-summary, mod-activity
    streamsRouter.ts       # /api/streams — сессии стримов, хитмапы
    logsRouter.ts          # /api/logs + /stats (реальные тоталы) + /:id/context (сообщения + co-actors)
    moderationRouter.ts    # мут/бан/разбан, bulk, консольные команды, профиль юзера
  channels/                # channelRouter, settingsRouter, whitelistRouter
  admin/adminRouter.ts     # /api/admin — только role=admin; /health (статус), /logs, /stats/*, /channels/auth
  telegram/                # TelegramBot + telegramRouter (уведомления)
  websocket/wsHandler.ts   # broadcast(wss, data), список онлайн-юзеров
  utils/
    logger.ts              # winston + кольцевой буфер последних warn/error (recentIssues) для Health
    metrics.ts             # Prometheus (prom-client): record*/job* хелперы, PIT-гейджи — §17
    modLog.ts              # ЕДИНАЯ запись в moderation_logs с дедупом primary/secondary/skipped — §18
    twitchMeta.ts          # backfillAvatars, fetchChannelModerators (401→refresh→retry)
    audit.ts               # admin_audit

frontend/src/
  components/
    Auth/LoginPage.tsx        # экран входа (Google), экран «доступ запрещён»
    Auth/TwitchSetup.tsx      # подключение Twitch-бота (OAuth + ручной токен), баннер reauth
    Admin/AdminPanel.tsx      # админка: Обзор, Здоровье, Пользователи, Whitelist, Каналы,
                              #   Баны, Все логи, Модераторы, Аудит
    Analytics/Analytics.tsx   # аналитика: модераторы (+фильтр по дню, day-summary), стримы, хитмапы
    Logs/Logs.tsx             # логи: раскрытие строки → сообщения перед действием + co-actors
    ModerationQueue/, ChatWindow/, Settings/, UserCard/, CommandConsole/, Footer/, PatchNotes/
    common/ChatterName.tsx    # ник чаттера: средний клик → Twitch viewercard popout (§19)
  pages/BroadcasterAuth.tsx   # страница /broadcaster — раздаётся стримерам для !g
  hooks/useApi.ts             # api.get/post/put/delete, BASE = VITE_API_URL, Bearer из localStorage
  hooks/useAuth.tsx, useWebSocket.ts, useIsMobile.ts

frontend/VERSION            # версия, вшивается в бандл (см. §10). БАМПАТЬ КАЖДЫЙ deploy фронта.
docker/init.sql             # схема БД для ПЕРВОЙ инициализации контейнера db
docker-compose.yml          # прод-стек (+ healthcheck бэкенда на /ready)
backend/Dockerfile          # ARG GIT_REVISION → ENV (afsyg_build_info), HEALTHCHECK /ready
.github/workflows/docker.yml # сборка образов, передаёт GIT_REVISION=github.sha
AGENTS.md                   # этот файл
.env                        # секреты (gitignored, НЕ в репо; лежит на хосте рядом с compose)
```

---

## 4. Локальная разработка

```bash
# backend
cd backend && npm install
npx tsc --noEmit          # проверка типов (быстро, без сборки)
npm run dev               # tsx watch (нужен Postgres + .env)
npm run build             # tsc → dist/

# frontend
cd frontend && npm install
npx tsc --noEmit
npm run dev               # vite, слушает http://localhost:3000
npm run build             # tsc && vite build
```

Превью фронта агентом — через `.claude/launch.json` (конфиг `frontend-dev`,
порт 3000). Локально бэкенда обычно нет → в консоли будут `[WS] error` (это
норма), а `VITE_GOOGLE_CLIENT_ID` не задан → на логине покажется предупреждение
вместо кнопки Google (в проде оно вшито при сборке).

---

## 5. Деплой (КРИТИЧНО понимать)

**Триггер — push в `main`.** Дальше автоматически:

1. GitHub Actions (`.github/workflows/docker.yml`) в ОДНОМ job собирает **оба**
   образа и пушит в ghcr.io: `ghcr.io/afsygga/afs-backend:latest` и
   `afs-frontend:latest`. Любой push пересобирает оба (даже если менялся один).
2. На хосте **Watchtower** сам подтягивает новые образы и пересоздаёт контейнеры.
   Обычно 1–3 минуты после успешной сборки.

Отдельного ручного деплоя нет. Что нужно помнить:

- **Стандартное разрешение: пушить в `main` без спроса** (см. память
  `always-push-to-main`). Силовые операции (force-push, reset --hard) — нет.
- После пуша: дождаться `conclusion: success` в Actions, затем Watchtower.
  Проверка версии фронта в проде:
  `curl -s https://afsyg.gay/$(curl -s https://afsyg.gay/ | grep -o 'assets/index-[^"]*\.js') | grep -o '"2\.[0-9]*"'`
- **Env НЕ едет из CI.** Секреты живут в `.env` на хосте рядом с
  `docker-compose.yml`. Watchtower сохраняет env, «запечённый» в контейнер при
  создании. Если контейнер пересоздали `docker compose up` без `.env` рядом —
  переменные пропадут (это уже случалось, см. §12).

Прод-роутинг (хостовый reverse-proxy, вне репо): `afsyg.gay/backend/*` и `/ws` →
контейнер backend:4000; `/` → контейнер frontend:80. Внутри фронт-контейнера
`frontend/nginx.conf` дополнительно: SPA-fallback на `index.html`, **`index.html`
= `Cache-Control: no-cache`**, **`/assets/` = immutable** (см. §12, деплой-белый-экран).

---

## 6. Переменные окружения (`.env` на хосте)

| Переменная | Назначение |
|---|---|
| `TWITCH_CLIENT_ID` / `TWITCH_CLIENT_SECRET` | OAuth, рефреш токенов, EventSub, app-токен. **Без них ломается ВСЁ, что касается Twitch.** |
| `TWITCH_BOT_USERNAME` / `TWITCH_BOT_OAUTH` | Глобальный IRC-бот (статичный токен, БЕЗ refresh — при протухании чинится только вручную, см. §7/§8) |
| `GOOGLE_CLIENT_ID` | Вход на сайт. Во фронт вшивается при сборке как `VITE_GOOGLE_CLIENT_ID` |
| `ADMIN_EMAIL` | При старте бутстрапится в whitelist + делается role=admin |
| `POSTGRES_USER/PASSWORD/DB`, `DATABASE_URL` | БД |
| `JWT_SECRET` | Подпись сессий + подпись OAuth `state` (см. §9) |
| `CORS_ORIGIN` | Разрешённые origin (через запятую) |
| `VITE_API_URL` (`https://afsyg.gay/backend`), `VITE_WS_URL` (`wss://afsyg.gay/ws`) | Build-time для фронта |
| `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` | Уведомления (опционально) |
| `STEAM_API_KEY` | Steam → категория (§22). Без него синхронизация просто спит, остальное работает |
| `REDIS_URL` | Response-кеш тяжёлых GET (§27). Пусто = кеш выключен, всё ходит в Postgres напрямую |
| `PREVIEW_PIPELINE_ENABLED` / `PREVIEW_STORAGE_DIR` | Scrub-preview стрима (§24). Дефолт выкл; том `preview_data` под кадры |

---

## 7. Аутентификация и токены — общая модель

**Вход на сайт:** Google Identity → `authRouter` проверяет email по `whitelist`
→ выдаёт сессию (Bearer-токен в localStorage, таблица `sessions`, при входе
пишется `user_agent`). `role` в `users` (`user`/`admin`); `/api/admin/*` требует
admin. Юзер видит/отзывает свои сессии на сайте (Настройки → «Сессии»,
`GET/DELETE /api/auth/sessions`); список оперирует публичным id = префикс
`sha256(token)`, сам токен наружу не отдаётся. Ротация статичного бот-токена —
ручной runbook в [docs/operations.md](docs/operations.md), не действие на сайте.

**Twitch-креденшелы — три независимых источника:**
1. **Пер-юзер логин** (`users.twitch_oauth` + `users.twitch_refresh`) — обычный
   вход «Войти через Twitch» в TwitchSetup. Есть refresh, самообновляется.
   Скоуп `channel:manage:broadcast` в наборе с 30.06.2026 → покрывает `!g`.
2. **Broadcaster** (таблица `broadcaster_tokens`) — отдельный поток
   `/broadcaster` для стримеров без аккаунта на сайте. Refresh хранится с
   01.07.2026 (более ранние записи мертвы — access протух за ~4ч).
3. **Глобальный бот** (`TWITCH_BOT_OAUTH` из env) — статичный IRC-токен, БЕЗ
   refresh. При протухании — только ручная перегенерация.

**Страница `/client_login`** (не источник для системы — токен НЕ хранится).
Отдельная фронт-страница (`pages/ClientLogin.tsx`, роут в `main.tsx`) для выдачи
токена стороннему клиенту (Chatterino). **Implicit-флоу** (`response_type=token`):
бэкенд `GET /api/twitch-oauth/client-connect` редиректит на Twitch authorize с
полным `SCOPES`; токен приходит во ФРАГМЕНТ URL прямо в браузер, на сервер НЕ
попадает и НЕ сохраняется, client_secret не нужен, хрупкую зону рефреша (§8) не
трогает. Страница собирает строку импорта Chatterino
`oauth_token=…;client_id=…;username=…;user_id=…` (client_id из публичного
`/api/auth/config`, username/user_id — client-side Helix `/users`). Требует
регистрации `https://afsyg.gay/client_login` как OAuth Redirect URL в консоли
Twitch. `SCOPES` расширен до полного набора управления каналом/чатом под Chatterino.

**IRC-нюанс (tmi.js):** соединение живёт после протухания токена (Twitch
проверяет токен только при коннекте), но при ЛЮБОМ реконнекте с мёртвым токеном
Twitch отвечает «Login authentication failed», и tmi.js **навсегда** выключает
свой авто-реконнект. Поэтому: пер-юзер соединения самолечатся (рефреш+реконнект,
`refreshAndReconnectUser`, гард 5 мин), а глобальный бот с мёртвым env-токеном —
нет. `restoreUserConnections()` при старте валидирует токен и рефрешит только при
подтверждённом 401.

---

## 8. Жизненный цикл рефреша токенов (`twitch/twitchToken.ts`) — САМОЕ ХРУПКОЕ

Здесь были P0-баги (потеря токенов). Инварианты, которые НЕЛЬЗЯ нарушать:

- **Рефреш «успешен» только после подтверждённой записи в БД.** Twitch ротирует
  refresh_token при каждом использовании — новая пара валидна лишь когда
  записана. При ошибке БД / `rowCount != 1` новый access ВЫБРАСЫВАЕТСЯ, кулдаун
  НЕ ставится, success НЕ логируется.
- **CAS-запись:** `UPDATE ... WHERE refresh = $old`. Если пока рефреш ходил в
  Twitch, пару изменил OAuth-колбэк / ручной PUT / DELETE / другой рефреш —
  `rowCount=0`, устаревший результат отбрасывается (не перезаписывает новее).
- **Валидация ответа** до записи: `access_token` и `refresh_token` — непустые
  строки, иначе malformed → БД не трогаем.
- **Invalid refresh (400/401) = permanent:** ставит `twitch_auth_status =
  'reauthorization_required'` в БД (переживает рестарты), глушит фоновые рефреши,
  поднимает баннер в UI. Temporary (429/5xx/сеть) — пару НЕ трогаем, ретрай позже.
- **Single-flight + кулдаун 60с** на аккаунт — против reuse-detection (два
  параллельных рефреша одним refresh-токеном → Twitch может отозвать грант).
- **App-токен** (`getAppToken`, client_credentials) — запасной для публичных
  Helix-эндпоинтов (`/streams`, `/users`); чеканится из client_id+secret, не
  зависит от пользовательских токенов.
- **Почасовой валидатор** (`tokenValidator.ts`) — при старте и раз в час
  валидирует ВСЕ сессии (user + broadcaster), штампует `last_validated`,
  реактивно рефрешит подтверждённо-протухшие.

Статусы: `users.twitch_auth_status` / `broadcaster_tokens.auth_status` ∈
`active | reauthorization_required | disconnected`.

---

## 9. OAuth `state` (`twitchOAuthRouter.ts`)

`state` — **HMAC-подписан** (`JWT_SECRET`), с TTL 10 мин, привязкой к flow
(`user`/`broadcaster`) и запретом «будущего» timestamp. Оба колбэка проверяют
подпись. Колбэки отклоняют неполный обмен (нет access ИЛИ refresh) и проверяют
скоупы: user-набор (chat/moderation), broadcaster — `channel:manage:broadcast`.
При нехватке скоупов — отказ со списком недостающих, а не молчаливый «успех».

> Примечание: подпись блокирует подделку/CSRF-привязку. Одноразовость (nonce
> store) НЕ реализована — это остаточное усиление, если понадобится.

---

## 10. Frontend-конвенции

- **`frontend/VERSION`** — единственный источник версии. Вшивается в бандл через
  `vite.config.ts` (`__APP_VERSION__`), показывается внизу справа. **Бампать при
  каждом деплое фронта** (иначе не отличить, докатился ли Watchtower).
- **Дизайн-система** (память `afsyg-dashboard-design-system`): карточки
  `rgba(255,255,255,0.03)` + `border rgba(255,255,255,0.06)` + `radius 14–16px`;
  **никогда `backdrop-filter`** (артефакт на Windows/Chrome, есть `.glass-card`
  без blur); цвета: purple `#a070ff`, cyan `#00e5cc`, yellow `#ffc800`, red
  `#ff5959`, green `#00c878`, фон `#050508`; текст `rgba(255,255,255,0.9)`/`0.4`.
- **Язык UI — русский** (некоторые строки билингвальны через `T[lang]`).
- **API**: `hooks/useApi.ts` — `api.get('/api/...')`, base = `VITE_API_URL`,
  Bearer из localStorage, 401 → чистит токен.
- **Иконки** — `lucide-react`. **Иконки/картинки только self-contained.**
- **Цвет серии привязывай к сущности, а не к позиции в массиве.** В графиках
  (например «Активность модераторов») строй карту `login → цвет` один раз и
  используй её для линии, точки, тултипа и легенды. Индексация `arr[i % palette]`
  ломается, как только массив где-то фильтруется (тултип скрывает нулевые), —
  один и тот же модератор получал разные цвета в тултипе и легенде.
- Экран логина крайне чувствителен к мельканиям на первом кадре: build-time
  значения читать синхронно в `useState`-инициализаторе, GSI-кнопку показывать
  после появления её iframe, входные framer-анимации при загрузке — не вешать
  (`AnimatePresence initial={false}`).
- **Язык по умолчанию — русский** (`useState<Lang>('ru')`); переключатель RU/EN
  не персистится (каждый заход стартует на RU). Вкладки навбара — через `T[lang]`.
- **Мобилка** (`useIsMobile`, брейкпоинт 768px; медиа `@media (max-width:767px)`
  в `index.css`): на телефоне `backdrop-filter` **выключается** (артефакты), фоны
  сплошные; верхний навбар — горизонтальная лента `.mobile-tabstrip` (скролл, без
  переноса, тапы ≥40px, подпись у активной); сайдбар Admin → горизонтальная лента
  сверху (root `flex-direction:column`); широкие таблицы (Логи) — горизонтальный
  скролл внутри контейнера с общим `min-width` шапки/строк (тело вбок не едет);
  очередь/аналитика/настройки — один столбец, уменьшенные паддинги; консоль команд
  `width: min(380px, 100vw-24px)`; drawer каналов `min(280px,82vw)`.

---

## 11. Как тестировать (нет тест-раннера)

Проверки — одноразовые `tsx`-скрипты в скретчпаде, мокающие `db.query`, `fetch`,
`ws`/`tmi`. Паттерн:

```ts
const { db } = require('.../backend/src/database/db');
db.query = async (sql, params) => { /* по подстроке sql вернуть rows/rowCount */ };
(global as any).fetch = async (url, init) => { /* мок Twitch/Helix */ };
// подмена модулей до require: require.cache[breq.resolve('ws')] = { exports: FakeWS }
const { X } = require('.../backend/src/...');  // require ПОСЛЕ моков
```

Обязательный минимум перед пушем: `npx tsc --noEmit` в затронутой части +
`npm run build`. Для чистой логики (SpamEngine, twitchToken) — гонять сценарные
скрипты; при правках токенов ОБЯЗАТЕЛЬНО проверять CAS-гонку и «мёртвый грант не
долбится».

---

## 12. Runbook — типовые поломки

**«Дашборд открыт, но сообщений нет / модеры не детектятся».** Веб-слой (health,
WS) обычно жив — мертво IRC-поступление. Диагностика (память
`irc-token-expiry-ingestion-death`): `curl https://afsyg.gay/health` (200 = веб
ок) → смотреть логи бэкенда. `Global IRC auth failed ... regenerate` →
перегенерировать `TWITCH_BOT_OAUTH` в `.env` + перезапуск. `token refresh failed
— user must re-authorize` → модератору перезайти через OAuth. Код не воскрешает
отозванный грант и статичный env-токен.

**`{"error":"TWITCH_CLIENT_ID not set"}` при входе через Twitch / пусто в
аналитике / стримы не видны.** В контейнере бэкенда нет env. Проверить:
`docker exec twitchmod_backend printenv | grep TWITCH`; починить `.env` рядом с
compose и `docker compose up -d --force-recreate backend`. Одна пропавшая
переменная роняет OAuth, рефреш, EventSub и детект стримов разом.

**Белый экран после деплоя фронта.** Причина в прошлом — `index.html` кэшировался
браузером и ссылался на исчезнувшие хэш-бандлы. Уже исправлено в `nginx.conf`
(`no-cache` на html, `immutable` на `/assets/`). Если повторится — проверить
эти заголовки в проде.

**«Задеплоил, а поведения нет».** Almost always: фронт докатился, а бэкенд-образ
на контейнере старый (или наоборот). Оба образа собираются в одном CI-run;
проверить, что Watchtower пересоздал ОБА. Быстрый маркер бэкенда: probe
`curl "https://afsyg.gay/api/twitch-oauth/broadcaster-callback?code=x"` — новый
код отвечает редиректом `...?error=invalid_state` (проверка подписи state).

**Слепой рефреш убил токены (историческое).** Причина — параллельные рефреши
одним refresh-токеном → reuse-detection Twitch отозвал грант. Лечится
single-flight (уже в коде). Не откатывать §8.

**`[eventsub] could not subscribe channel.moderate for <канал> (no mod token has
scopes/rights)` + `403 subscription missing proper authorization`.** Действия
модераторов этого канала, сделанные вне дашборда, НЕ попадут в логи/аналитику.
Это не баг кода: ни один авторизованный на сайте юзер не является модератором
этого канала, либо их гранты выданы до добавления EventSub-скоупов. Лечение —
кто-то, кто реально модер канала, входит через Twitch заново. Проверять по
вкладке **Здоровье** (у канала не горит «действия») и по статусам токенов.

**`Slow query (…ms): SELECT … FROM messages …` в логах.** Таблица `messages`
растёт без ограничений — каждый чат-месседж пишется навсегда, и аналитические
агрегаты по ней со временем замедляются (уже видели >1.5с). Не поломка, но
**известный хвост**: нужна ретенция (чистить старше N дней, кроме записей со
score выше порога) либо оптимизация запроса. См. §23.

---

## 13. Команда `!g` (смена категории)

`setGame` в `TwitchManager.ts`. Требует токен САМОГО стримера с
`channel:manage:broadcast` (мод-токен не годится). Собирает кандидатов и перебирает:
живой `broadcaster_tokens` → логин-токен стримера (`users.twitch_oauth`, где
`twitch_username` = имя канала); записи `reauthorization_required` пропускаются;
на 401 — один рефреш нужного токена и повтор; на 403 (нет скоупа) — рефреша нет,
пробуется следующий кандидат. Итог: **одной любой живой авторизации стримера
достаточно, отдельная `/broadcaster` больше не обязательна.** Плюс глобальный
флаг `setGameEnabled` в настройках должен быть включён (это не про авторизацию).
Алиасы: `!j` Just Chatting, `!cs` Counter-Strike, `!dota` Dota 2.

---

## 14. Спам-движок (`spam-engine/SpamEngine.ts`)

Чистая логика без БД: `analyze(username, message, suspicion?) → { score, reasons,
similarityPct, whitelistedFlood?, suspicionBonus? }`. Третий аргумент — внешний
сигнал Twitch (§20), передаётся вызывающим; сам движок в БД/сеть не ходит. Профиль на юзера с историей (обрезается по
времени и до 50 записей), деривативы (norm/aggr/counts) считаются один раз при
вставке — иначе флуд делал analyze() O(n²). Правила: burst-окна, повторы
(edit-distance + cosine), эмоут/эмодзи-флуд, ротация A→B→A, промо/ссылки,
anti-evasion (leet + latin→cyrillic). `triggerAfterN` — не реагировать до N
повторов; хард-флуд (3+/10с) обходит гейт и вайтлист, но вайтлист-флуд помечается
`whitelistedFlood` → в очередь БЕЗ автомута. Idle-профили подметаются раз в 5 мин.

**Медленные повторы** (правило 4a, `repeatWindowSeconds`, по умолчанию 300): у
профиля есть вторая, длинная память `repeats` (текст + значимые слова, 30 записей).
«Одно и то же раз в минуту» burst-окно (120с) не ловит — к третьему сообщению
первое уже забыто. Похожим считается: равенство после нормализации, edit ≥ 0.75,
или общих значимых слов (без стоп-слов, ≥3 букв) ≥ 4 (≥ 3, если это ≥ 60% слов
короткого). Один повтор = «переспросил», 0 очков; третий → +50, четвёртый+ → +65,
и +10, если всё уложилось в 3 минуты. Результат помечается `slowRepeat` → **в
очередь БЕЗ автомута** (как `whitelistedFlood`); если без этих очков сообщение и
так было бы на автомуте (быстрый флуд), флаг не ставится. Учитывается в гейте
`triggerAfterN`.

**Медленные повторы** (правило 4a, `repeatWindowSeconds`, по умолчанию 300): у
профиля есть вторая, длинная память `repeats` (текст + значимые слова, 30 записей).
«Одно и то же раз в минуту» burst-окно (120с) не ловит — к третьему сообщению
первое уже забыто. Похожим считается: равенство после нормализации, edit ≥ 0.75,
или общих значимых слов (без стоп-слов, ≥3 букв) ≥ 4 (≥ 3, если это ≥ 60% слов
короткого). Один повтор = «переспросил», 0 очков; третий → +50, четвёртый+ → +65,
и +10, если всё уложилось в 3 минуты. Учитывается в гейте `triggerAfterN`.

**Блоклист** (`blocklistPhrases`, таблица `channel_blocklist`): жёсткий фильтр,
проверяется ПЕРЕД вайтлистом. Матч по ГРАНИЦЕ СЛОВА на нормализованных токенах
(корректно для кириллицы, с anti-evasion) → `score 100` + `blocklisted:true`.
Вызывающий заталкивает такое сообщение в очередь (`queue_add`) БЕЗ авто-действия,
перекрывая вайтлист/`triggerAfterN`/игнор-роли; broadcaster исключён. Настройка —
вкладка «Блоклист» в Settings, детали — [docs/spam-detection.md](docs/spam-detection.md).

**Link-allowlist** (`linkAllowlistDomains`, таблица `channel_link_allowlist`):
штраф за ссылку (+20) снимается, если ВСЕ хосты сообщения — доверенные домены
канала (`host === d || host.endsWith('.'+d)`, покрывает поддомены). Есть хоть
одна чужая ссылка — штраф остаётся (fail-safe в сторону флага). Настройка —
вкладка «Ссылки» в Settings.

---

## 15. База данных

Схема первичной инициализации — `docker/init.sql` (выполняется docker-ом только
на пустом volume). Последующие изменения — **идемпотентные миграции** в
`runMigrations()` (`index.ts`): `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`,
`CREATE TABLE/INDEX IF NOT EXISTS`. При добавлении колонки — писать миграцию там,
а не только в init.sql (иначе на существующем проде колонки не будет).

Ключевые таблицы: `users` (+`twitch_*`, `twitch_auth_status`,
`twitch_last_validated`), `broadcaster_tokens` (+`auth_status`, `last_validated`),
`channels`, `channel_subscribers`, `messages`, `moderation_logs`
(+`primary_id` — группировка pile-on мутов, §18), `settings`, `whitelist`,
`channel_whitelist`, `twitch_user_meta`, `stream_sessions`,
`stream_game_changes` (§21), `suspicious_users` (§20), `sessions`, `admin_audit`.

---

## 16. Правила работы в этом репо (кратко)

- Пушить в `main` можно без спроса; каждый push = прод-деплой обоих контейнеров.
- Менял фронт → бампни `frontend/VERSION`.
- Трогал `twitchToken.ts` / OAuth → перечитай §8–§9 и прогони токен-сценарии.
- Пишешь действие модерации → только через `logModerationAction` (§18), никогда
  напрямую `INSERT INTO moderation_logs`.
- Показываешь ник чаттера в UI → оборачивай в `ChatterName` (§19).
- Добавляешь значимую функцию → проверь, нужна ли метрика (§17).
- Не возвращай `backdrop-filter`. Не глотай ошибки в путях сохранения токенов.
- Секреты — только в `.env` на хосте, никогда в репо/логах/бандле.

## 17. Операционные метрики (Prometheus)

Метрики отдаются на **`GET /metrics`** (Prometheus text exposition) — [`backend/src/utils/metrics.ts`](backend/src/utils/metrics.ts), `prom-client`. Эндпоинт публичный внутри контейнера (без auth, без rate limit, смонтирован ДО защищённых `/api/*`), scrape не делает SQL/Twitch. Собственные метрики с префиксом `afsyg_`, стандартные `process_*`/`nodejs_*` — из `collectDefaultMetrics`. Есть `GET /ready` (`503` до полного старта и при shutdown, `200` после) и docker healthcheck на `/ready`; `afsyg_build_info{version,revision}` — версия из `backend/package.json` + git sha из Docker build-arg `GIT_REVISION` (workflow передаёт `github.sha`).

Инструментация — через `record*`/`job*`-хелперы у реальных исходов: приём чата (received/accepted/dropped/errors), одно spam-решение на сообщение, результаты модерации success/fallback_success/error, рефреш токенов (success/invalid_grant/temporary_error/db_error/cas_conflict/malformed_response, только после CAS-записи), EventSub/IRC churn, фоновые джобы, DB pool, WebSocket, process. Point-in-time гейджи (IRC/EventSub покрытие, DB pool, WS-клиенты, OAuth-сессии, ready) заполняются провайдером `setPitProvider` на scrape; OAuth-счётчики пересчитываются off-scrape (старт + раз в 5 мин). Вкладка **Здоровье** в админке осталась для человекочитаемого статуса (бот/каналы/токены/последние ошибки), но числовые метрики теперь в Prometheus.

**Правило при добавлении новых функций, интеграций, фоновых задач и значимых изменений:** сразу оцени, нужна ли метрика. Добавляй только полезные — те, что показывают, как продукт работает прямо сейчас: доступность и покрытие подсистем, пользовательски значимые ошибки, текущую нагрузку, backlog, throughput, latency реакции. Метрика должна помогать построить понятный дашборд, диагностировать проблему или сформулировать actionable-сигнал. Не плоди метрики ради количества, не дублируй nginx/Postgres/существующую аналитику, не тащи подробную бизнес-статистику. Конкретно:

- проектируй метрику одновременно с функцией, а не после инцидента;
- считай реальные исходы (success/error), а не факт входа в функцию/лог/broadcast;
- предпочитай gauge текущего проблемного состояния и timestamp последнего успеха, если обычный counter не показывает, продолжается ли проблема сейчас;
- НИКОГДА не клади в labels/ключи channel, username, email, message, token — только фиксированные enum'ы;
- ожидаемые внутренние ветки (`ignored`, dedup, штатный fallback) — не ошибки, если не означают ухудшение продукта.

---

## 18. Логирование действий модерации (дедуп pile-on)

**Все** записи в `moderation_logs` идут через `logModerationAction`
([`backend/src/utils/modLog.ts`](backend/src/utils/modLog.ts)) — никаких прямых
`INSERT`. Функция возвращает три исхода:

| Исход | Что значит | Последствия |
|---|---|---|
| `primary` | Первое действие инцидента (или свежее после истечения предыдущего) | Строка в списке логов, инкремент `user_profiles.mute_count`, broadcast |
| `secondary` | Другой модер замутил/забанил ТОГО ЖЕ юзера в течение **5с** после primary | Строка пишется (мод получает зачёт в своей статистике), но с `primary_id` → в списке логов не показывается, видна при раскрытии primary. Без инкремента `mute_count`, без broadcast |
| `skipped` | Повтор позже 5с, пока юзер всё ещё замучен/забанен | Не считается нигде |

«Всё ещё наказан» = предыдущий таймаут не истёк (`created_at + duration`) либо
бан без последующего разбана. После истечения/разбана следующий мут — снова
`primary`. `FLAGGED` (удаления сообщений) не дедупятся вообще; `UNBANNED` —
только против собственного эха (15с).

**Дедуп одного мода на одного юзера (MUTED/AUTO_MUTED):** прежде pile-on-логики
проверяется, мутил ли ЭТОТ ЖЕ `performed_by` этого юзера за последние 6ч. Если да
— прошлая строка **обновляется** на последний мут (`action/duration/created_at`),
новая НЕ создаётся, `mute_count` не растёт (исход `skipped`). Так один нарушитель
не задваивается в статистике мода (в т.ч. случай primary+secondary одним модом).
Pile-on РАЗНЫХ модов сохраняется (проверка по `performed_by`).

Списки логов (`/api/logs`, общий `/api/admin/logs`) показывают **только primary**
(`primary_id IS NULL`); per-модерский вид (`/api/admin/logs?moderator=`) показывает
и secondary — это вклад конкретного мода. Агрегаты статистики считают все строки,
поэтому pile-on модеры попадают в рейтинг.

---

## 19. Ники чаттеров в UI

Любой ник чаттера оборачивается в
[`frontend/src/components/common/ChatterName.tsx`](frontend/src/components/common/ChatterName.tsx):
средний клик (и ctrl/cmd/shift-клик) открывает карточку зрителя Twitch —
`https://www.twitch.tv/popout/<канал>/viewercard/<ник>` в новой вкладке. Обычный
левый клик подавляется (`preventDefault`), но событие всплывает, поэтому
клик-обработчики строки/карточки продолжают работать. Уже применено в логах,
очереди модерации, живом чате, админских логах/банах/топе нарушителей и
per-модерском логе. Нужен канал, где написано сообщение, — не подставляй чужой.

---

## 20. Метки подозрительности Twitch (`utils/suspicion.ts`)

Внешний сигнал, которого SpamEngine из текста получить не может: Twitch помечает
аккаунты как обходящие бан / забаненные в связанных каналах. Приходит через
EventSub `channel.suspicious_user.message` и `.update` (скоуп
`moderator:read:suspicious_users` — он уже был в `SCOPES`, просто не
использовался). Подписки едут на ТОМ ЖЕ соединении, что и `channel.moderate` для
канала: тот же мод-токен, те же права. Гранты, выданные до добавления скоупа,
вернут 403 — канал останется без сигнала, детект по тексту не страдает.

Инварианты:

- **Метка — модификатор, а не триггер.** `SpamEngine.analyze()` добавляет очки
  только к УЖЕ ненулевому score. Подозрительный юзер, который пишет нормально, в
  очередь не попадает — иначе метка превращается в теневой бан.
- **Движок остаётся чистой логикой (§14).** Сигнал передаётся третьим аргументом
  `analyze(username, message, suspicion?)`; БД внутри движка по-прежнему нет.
  На горячем пути читается кэш в памяти (`getSuspicionSignal`), не Postgres.
- **Максимум признаков, а не сумма.** Признаки сильно коррелируют (обход бана
  почти всегда идёт с `active_monitoring`), складывать их — наказывать дважды.
  Очки настраиваются через `settings` (`suspicion_points_*`), дефолты:
  restricted 18, ban_evader 18, banned_in_shared 15, active_monitoring 10.
- **Очки меньше разрыва между порогами** (детект 70, автомут 90 → разрыв 20).
  Надбавка кормит ОБА порога, поэтому при больших очках сообщение, не дотянувшее
  до детекта по тексту, могло уйти сразу в автомут — метка Twitch подменяла бы
  собой детект. При максимуме 18 худший случай (69 + 18 = 87) остаётся ниже
  автомута: метка доводит до очереди, решение принимает человек. **Свойство
  ломается, если сузить пороги в настройках или поднять `suspicion_points_*`.**
- **Ручное снятие переживает новые события Twitch.** `cleared_at` не
  сбрасывается при следующем `channel.suspicious_user.message`; данные Twitch
  обновляются, бонус остаётся выключенным. Иначе кнопка «снять» бесполезна.
- `low_trust_status = 'none'` (модератор снял метку в самом Twitch) удаляет
  запись целиком — это уже не «снято вручную», а «сигнала больше нет».

UI: бейдж с крестиком на карточке в очереди модерации; снятие рассылается по WS
(`suspicious_user`), поэтому видно во всех вкладках. API: `GET
/api/moderation/suspicious`, `POST /api/moderation/suspicious/clear`.
Метрики: `afsyg_suspicious_user_events_total{source}`,
`afsyg_suspicion_score_bonus_applied_total`, `afsyg_suspicious_users_tracked{state}`.

## 21. Смены категории внутри стрима (`stream_game_changes`)

`stream_sessions.game` хранит только ТЕКУЩУЮ категорию — поллер перезаписывает
её каждую минуту, поэтому история смен терялась. Теперь каждая смена пишется
отдельной точкой в `stream_game_changes` прямо в `syncStreams()`: перед апсертом
снимается предыдущее значение `game`, после — сравнивается с новым. Первая точка
сессии — стартовая категория с меткой времени начала стрима, а не смена.

- Разрешение = период поллера (60с). Смена, сделанная через `!g`, ловится тем же
  путём — отдельной обработки команды не нужно.
- `NOT EXISTS` в INSERT защищает от дублей подряд идущих одинаковых категорий
  (рестарт бэкенда, повторный тик).
- API `GET /api/streams/:id/games` → `{ started_at, ended_at, changes[] }`.
- На фронте — полоса категорий под графиком стрима + вертикальные маркеры в
  моменты смены + строка в тултипе. Отрезки и цвета считаются по ПОЛНОМУ массиву
  данных, а не по видимому окну: иначе при зуме менялись бы и цвета, и границы
  (см. правило §10 про привязку цвета к сущности).
- WS-событие `game_change` — для живого обновления открытого дашборда.

**Аналитика на этих данных:**
- **Полоса «спам-давления»** на графике стрима (`StreamAreaChart`) — heat по доле
  спама `spam/msgs` за минуту (чисто фронт, данные из `messages-by-minute`).
  Отличает волну спама от просто активного чата.
- **Сравнение категорий** — `GET /api/streams/category-stats?days=&channel=`:
  агрегат эфира/зрителей/спама/модерации по категориям. Атрибуция по СЕГМЕНТАМ
  из `stream_game_changes` (не по `stream_sessions.game`), сегменты одного канала
  не пересекаются во времени → сообщение попадает максимум в один сегмент. UI —
  блок «Категории» в разделе стримов.

## 22. Steam → категория (`steam/SteamSync.ts`)

Стример запускает игру в Steam — категория на канале меняется сама. Опрос
`ISteamUser/GetPlayerSummaries` ОДНИМ запросом на все привязанные каналы (Steam
принимает до 100 steamid). Интервал адаптивный: хоть один привязанный канал в
эфире → каждые 10с (быстрая реакция на запуск/выход из игры), никто не в эфире
→ раз в 60с; на ранних выходах (нет ключа / выключено / нет привязок)
`liveBefore` чистится, чтобы быстрый интервал не залипал. Даже на 10с суточный
лимит Steam (100k) не при делах. Push-уведомлений у Steam нет, только опрос.
`steam_exit_category` при первом старте сеется как `Just Chatting` (ON CONFLICT
DO NOTHING — заданное админом значение, включая пустое, не перетирается).

Инварианты — каждый закрывает конкретный способ сделать хуже:

- **Реагируем на СМЕНУ игры, а не на её наличие.** Если выставлять категорию на
  каждом тике, ручная правка стримером откатывалась бы через минуту. При
  реакции на переход ручная правка живёт до запуска следующей игры.
- **Действуем только когда канал в эфире.** Оффлайн смена запоминается молча
  (`last_game` обновляется), иначе выход в эфир сопровождался бы сменой
  категории на игру, запущенную задолго до стрима. **Исключение:** настройка
  `steam_offline_enabled` (тумблер «Менять категорию и в оффлайне» в админке,
  дефолт выкл) — при вкл оффлайн-смена игры меняет категорию сразу.
- **«В эфире» определяется НЕЗАВИСИМО через Helix `/streams`** (батч до 100,
  app-токен), НЕ через `stream_sessions`/дашборд. Поэтому whitelist
  (`steam_links`) работает и для каналов, которых **нет на дашборде** — без
  рендера стрима и модерации. Helix недоступен → тик пропускается (не меняем
  вслепую).
- **Выход в эфир трактуется как смена** — иначе типовой сценарий «запустил игру
  → пошёл стримить» не поставил бы категорию вообще (игра-то не менялась).
- **`last_game` двигается даже при неудачной смене.** Иначе провал повторялся бы
  каждую минуту, долбя Twitch одним запросом. Причина отказа — в `last_result`,
  видна в админке.
- **Ошибка Steam API не трогает ничего**: ни категорию, ни `last_game`.
- Выход из игры меняет категорию, ТОЛЬКО если задан `steam_exit_category`
  (пусто = не трогать). Иначе альт-табнувшийся стример ронял бы категорию.

Смена идёт через `TwitchManager.setGame()` — тот же путь, что у `!g`, со всем
перебором токенов стримера (§13). Из-за этого `setGame` теперь возвращает
`{ ok, message, category? }`, а не строку: `!g` берёт `message` для чата,
синхронизация — `ok`. Токены нужны те же, отдельной авторизации не требуется.

Настройка — вкладка **Steam** в админке: глобальный выключатель, тумблер
оффлайна, привязки `канал → SteamID64` (строго 17 цифр, vanity-URL не годится) —
это и есть **whitelist автосмены**, поведение при выходе из игры, ручные
соответствия имён (`steam_category_map`), кнопка разовой синхронизации. У каждой
привязки бейдж **АВТОРИЗОВАН / НЕТ ТОКЕНА** (есть ли живой токен стримера —
`users.twitch_oauth` по `twitch_username` или `broadcaster_tokens`); без токена
`setGame` не сработает.

Не лечится кодом: Steam отдаёт игру только при публичной настройке «Данные об
игре», и видит только игры из Steam. Приватный профиль виден в админке как
«Steam не отдаёт профиль». **Пиратки через Steam-эмулятор репортятся как
«Spacewar» (appid 480)** — Steam не различает реальную игру; сейчас НЕ
игнорируется (попытается выставить «Spacewar»). Метрики:
`afsyg_steam_api_requests_total{result}`,
`afsyg_steam_category_changes_total{result}`, `afsyg_steam_links{state}`,
плюс джоба `steam_sync`.

## 24. Scrub-preview стрима (feature B, `backend/src/preview/`)

Посекундное превью стрима на графике. **Архитектура v2** (спека —
[docs/superpowers/specs/2026-07-27-scrub-preview-v2-design.md](docs/superpowers/specs/2026-07-27-scrub-preview-v2-design.md)),
заменила v1 (плотные JPEG-спрайты 3fps).

- **Флаг `PREVIEW_PIPELINE_ENABLED` (env, дефолт `false`).** Всё за ним; ToS-«серая
  зона» (`twitchGql.ts`: приватный GQL → usher m3u8) изолирована в одном файле.
- **База — 1 fps, 640×360, отдельные WebP-кадры** (`frames/<session>/f_%06d.webp`),
  ingest через `ffmpeg fps=1 -c:v libwebp` (live + backfill). `PreviewWorker.ts`.
- **Листы (спрайты 5×3=15 кадров) генерятся ЛЕНИВО по запросу** из базовых кадров
  (`sheets.ts`, `sharp`): singleflight, атомарная запись, семафор `min(4,cpu-1)`,
  дисковый кэш TTL 24ч / лимит `PREVIEW_SHEET_CACHE_GB` (2ГБ), LRU. Идентичность
  листа = `(step, startSec)` → ПК и мобилка делят кэш. Обзорный (грубый) уровень
  предгенерится по завершении набора кадров; остальные — только при обращении.
- **Эндпоинты:** `GET /api/streams/:id/preview-meta` (authed, мета: frame_count,
  duration_sec, лесенка шагов, размеры окна ПК/моб); `GET /preview-sheet/:id?step=&start=`
  (публичный, генерит-по-промаху и отдаёт WebP, immutable).
- **Математика** (`previewMath.ts`, покрыта тестом): лесенка шага
  `1,2,5,10,20,30,60,120,300,600`; окно = `step×fpw` (fpw 60 ПК / 30 моб);
  `windowStart=floor(t/окно)×окно`; адрес `sheetIndex/cell/col/row`.
- **Фронт** (`StreamAreaChart`): по мете считает шаг от зума, грузит листы окна,
  кэширует декодированные, при зуме/промахе показывает последний кадр (без чёрного),
  Shift+клик → VOD `?t=`. Адаптив ПК/моб.
- **Ретенция:** базовые кадры — `PREVIEW_FRAMES_DAYS` (30д); листы — кэш 24ч.
- **Локально не проверяется** (нужны ffmpeg+sharp+живой стрим+том) — только прод.
  Нужен **персистентный том** под `frames/`, иначе теряются при рестарте (есть
  само-восстановление: `scanBackfill` перегенерит при отсутствии кадров).
- Метрики: `afsyg_preview_workers_active`, `afsyg_preview_sheets_total{result}`,
  `afsyg_preview_ingest_errors_total{stage}`.

## 25. Даты фоллоу для Chatterino (`twitch/followage.ts`, `/followers`)

С сентября 2026 Twitch отдаёт «когда Y зафолловил канал X» только стримеру X
или его модераторам (Helix `channels/followers` + `user_id`, скоуп
`moderator:read:followers`); IVR/DecAPI/GQL закрыты. Чтобы карточки в aFserinno
показывали дату там, где сам пользователь не мод, модераторы делятся правом:

- **Страница `/followers`** → `GET /api/twitch-oauth/followers-connect` →
  Twitch с двумя read-only скоупами (`moderator:read:followers`,
  `user:read:moderated_channels`) → **тот же `broadcaster-callback`** (новый
  redirect в консоли Twitch не нужен; поток различается по подписанному
  `state.flow = 'followers'`, проверяется первым).
- Токен → `follower_tokens` (те же статусы/рефреш/CAS, что у broadcaster:
  `refreshFollowerToken`, почасовой валидатор). Список каналов токена →
  `follower_channels` (`moderation/channels` + свой канал), пересинхрон раз в
  час (`startFollowageSync`, job `followage_sync`).
- **`GET /api/followage?channel=<id>&user=<id>`** — auth по **Twitch-токену
  самого клиента** (`Authorization: OAuth …`, валидация через
  `id.twitch.tv/oauth2/validate`, `client_id` должен быть наш; кэш валидаций
  час в памяти, rate-limit 120/мин). Ответ `{available, followed_at,
  checked_at}`; `available:false` = ни одного токена с правами в канале.
  Ответы кэшируются сутки в `followage_cache`.
- 401 от Helix → один рефреш + повтор; 403 → пара (канал, токен) удаляется,
  пробуется следующий токен. Ничего не «врёт»: без прав строки в клиенте нет.

## 26. Миграция идентичности: username → Twitch ID (стадия A, dual-write)

Twitch login изменяем, ID — нет; ключевание по username раскалывало человека
на две сущности при смене ника (stint1x → l1vme). Идёт поэтапная миграция
(спека: twitch-identity-normalization). **Сейчас внедрена ТОЛЬКО стадия A —
сбор данных; чтение/агрегация всё ещё по username.**

- `utils/twitchIdentity.ts` — канонический модуль: `noteTwitchIdentity(id,
  login, display)` (fire-and-safe upsert в `twitch_users` + алиас в
  `twitch_user_aliases`, дедуп в памяти для горячего пути IRC),
  `resolveTwitchIdByLogin(login)` (ЛОКАЛЬНОЕ разрешение, без Helix; login,
  известный двум ID — перезанятый ник — возвращает null, не угадываем).
- ID-колонки (nullable, dual-write): `users.twitch_id`,
  `messages.twitch_user_id`, `user_profiles.twitch_user_id`,
  `moderation_logs.target_twitch_user_id` + `performed_by_twitch_id`,
  `suspicious_users.twitch_user_id`. username-поля НЕ переписываются — это
  login-at-event для аудита.
- Точки захвата: IRC `handleMessage` (`userstate['user-id']`), EventSub
  `channel.moderate` (ids модератора и цели из payload) и
  `channel.suspicious_user.*` (`event.user_id`), OAuth-колбэки (user /
  broadcaster / followers), `twitchMeta.backfillAvatars`. `logModerationAction`
  дозаполняет отсутствующие ID локально (email → `users.twitch_id`, login →
  resolve) — вызывающим передавать ID из payload, когда они есть.
- One-time seed `twitch_identity_seed_v1`: began из `twitch_user_meta`,
  `broadcaster_tokens`, `follower_tokens` (там ID уже хранились).
- Инварианты: ID валидируется (`^\d{1,20}$`), никогда не сливаем записи по
  похожести имён — только по равному ID; неоднозначность = null + legacy.
- Следующие стадии (НЕ сделано): Helix-backfill исторических username,
  переключение GROUP BY/dedup/кэшей на ID, стабильный ID в API/WS-контрактах.

## 27. Redis response cache (`utils/cache.ts`)

Cache-aside для ТЯЖЁЛЫХ read-агрегатов, НЕ прозрачный middleware. Redis
необязателен: без `REDIS_URL` / при недоступности — считаем промахом и идём в
Postgres, старт/readiness не ждут Redis никогда. GET ограничен 150мс, SET —
fire-and-forget, TTL с джиттером ±20%, per-key singleflight в процессе.

Правила (НЕ нарушать):
- Auth проверяется ДО кеша (middleware роутера) — кешируются только ответы,
  одинаковые для всех авторизованных. **Ничего персонального** (`/api/settings`
  с `mute_reason`, профили юзера с правами и т.п.) в общий кеш не класть.
- Не кешировать mutation/side-effect пути, OAuth, `/health|/ready|/metrics`.
- Ключ = все параметры, влияющие на результат; имя кеша — фиксированный enum
  (идёт в метрику `afsyg_cache_requests_total{cache,result}`;
  result ∈ hit|miss|error|skip, skip = Redis не настроен/лежит).

Обёрнуто: `category_stats` 45с, `heatmap`/`hourly_heatmap` 300с, `mod_stats`
30с, `mod_profile` 30с, `admin_stats` 60с. Инвалидация — только TTL
(окна короткие, данные append-only).

## 23. Известные хвосты (сделано НЕ всё)

Не считай это реализованным — осознанно отложено:

- **Latency-гистограммы Prometheus** (`afsyg_*_duration_seconds`: chat ingestion,
  SpamEngine, moderation action, EventSub delivery/processing, token refresh,
  stream detection) — в §17 их нет, есть только counters/gauges.
- **ACK-протокол доставки очереди** (`delivery_id` в `queue_add`, ответ
  `queue_ack` от фронта, `afsyg_queue_deliveries_total`,
  `afsyg_queue_reaction_latency_seconds`) — не реализован.
- **Одноразовость OAuth `state`** — подпись есть (§9), nonce-store нет, поэтому
  replay в пределах TTL теоретически возможен.
- **Кросс-юзерная детекция рейдов** — `SpamEngine.analyze()` смотрит только
  историю одного юзера, скоординированный рейд (много аккаунтов по одному
  сообщению) не ловится.

Сделано (было в этом списке):

- **Ретенция `messages`** — фоновая джоба `message_retention` в `index.ts`
  (батчами по 5000, раз в 6ч, хранит `spam_score >=` порога). Настройка —
  `MESSAGE_RETENTION_DAYS` / `MESSAGE_RETENTION_KEEP_SCORE`, см.
  [docs/operations.md](docs/operations.md).
- **Кулдаун уведомлений** — per-user окно 60с в `TelegramBot.notifyQueueAdd`;
  гасит только Telegram-пинги, WS-`queue_add` остаётся живым.
- **`Auto-rejoin … failed: undefined`** — исправлено на `err?.message || err`.
