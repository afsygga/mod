import { db } from '../database/db';
import { logger } from './logger';

/*
 * Канонические Twitch-идентичности (стадия A миграции username → twitch_id).
 *
 * Twitch login изменяем (ник можно сменить), ID — нет. Исторически все таблицы
 * ключуются по username, из-за чего смена ника раскалывает человека на две
 * сущности (stint1x → l1vme). Эта стадия — ТОЛЬКО сбор данных: таблица
 * twitch_users (id → текущий login/display), журнал алиасов twitch_user_aliases
 * и dual-write ID-колонок во всех точках входа (IRC, EventSub, OAuth, ручная
 * модерация). Чтение/агрегация по ID переключаются отдельной стадией, когда
 * колонки наполнятся и backfill сверен.
 *
 * Инварианты (из спеки twitch-identity-normalization):
 * - ID — внешний ввод: валидируем формат (только цифры), иначе игнорируем.
 * - Смена login у известного ID обновляет текущий login и дописывает алиас,
 *   НЕ создаёт новую сущность.
 * - Никогда не сливаем две записи по похожести имён — только по равному ID.
 */

const ID_RE = /^\d{1,20}$/;

/** Горячий путь — каждое чат-сообщение. Чтобы не делать 2 INSERT на сообщение,
 *  помним, какую пару id→login уже записали недавно. */
const seen = new Map<string, { login: string; ts: number }>();
const SEEN_TTL_MS = 10 * 60_000;
const SEEN_MAX = 20_000;

export function isValidTwitchId(id: unknown): id is string {
  return typeof id === 'string' && ID_RE.test(id);
}

/**
 * Зафиксировать «видели Twitch-пользователя id с таким login». Fire-and-safe:
 * ошибки БД глотаются с логом, вызывающий никогда не ждёт провала. Дёргается
 * с горячего пути IRC — дедуп по памяти держит нагрузку в ~0 запросов.
 */
export function noteTwitchIdentity(twitchId: unknown, login: string | undefined, displayName?: string | null): void {
  if (!isValidTwitchId(twitchId) || !login) return;
  const lc = login.toLowerCase();
  const now = Date.now();
  const prev = seen.get(twitchId);
  if (prev && prev.login === lc && now - prev.ts < SEEN_TTL_MS) return;
  seen.set(twitchId, { login: lc, ts: now });
  if (seen.size > SEEN_MAX) {
    // Простая обрезка самых старых вставок (Map хранит порядок вставки).
    const it = seen.keys();
    for (let i = 0; i < 5000; i++) seen.delete(it.next().value as string);
  }
  void (async () => {
    try {
      await db.query(
        `INSERT INTO twitch_users (twitch_id, login, display_name)
         VALUES ($1,$2,$3)
         ON CONFLICT (twitch_id) DO UPDATE
         SET login=$2, display_name=COALESCE($3, twitch_users.display_name), updated_at=NOW()`,
        [twitchId, lc, displayName || null]
      );
      await db.query(
        `INSERT INTO twitch_user_aliases (twitch_id, login) VALUES ($1,$2)
         ON CONFLICT (twitch_id, login) DO UPDATE SET last_seen_at=NOW()`,
        [twitchId, lc]
      );
    } catch (err: any) {
      seen.delete(twitchId); // не считаем записанным — попробуем в следующий раз
      logger.warn(`[identity] upsert failed for ${lc}: ${err?.message || err}`);
    }
  })();
}

/**
 * Локальное разрешение login → twitch_id (текущий login или известный алиас).
 * Без похода в Helix: нет записи — возвращаем null, не угадываем. Свежий ник,
 * которого система ещё не видела, получит ID при первом сообщении/событии.
 */
export async function resolveTwitchIdByLogin(login: string): Promise<string | null> {
  const lc = login.toLowerCase();
  try {
    const { rows } = await db.query(
      `SELECT DISTINCT twitch_id FROM (
         SELECT twitch_id FROM twitch_users WHERE login=$1
         UNION ALL
         SELECT twitch_id FROM twitch_user_aliases WHERE login=$1
       ) t LIMIT 2`,
      [lc]
    );
    // Один login у двух ID (освобождённый и перезанятый ник) — не угадываем.
    return rows.length === 1 ? rows[0].twitch_id : null;
  } catch {
    return null;
  }
}
