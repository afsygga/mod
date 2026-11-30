import 'dotenv/config';
import { recordUnhandled } from './utils/metrics';

// Prevent unhandled rejections from crashing the process
process.on('unhandledRejection', (reason) => {
  recordUnhandled('unhandled_rejection');
  console.error('[unhandledRejection]', reason);
});
process.on('uncaughtException', (err) => {
  recordUnhandled('uncaught_exception');
  console.error('[uncaughtException]', err);
});
import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import { db } from './database/db';
import { channelRouter } from './channels/channelRouter';
import { whitelistRouter } from './channels/whitelistRouter';
import { blocklistRouter } from './channels/blocklistRouter';
import { linkAllowlistRouter } from './channels/linkAllowlistRouter';
import { moderationRouter } from './moderation/moderationRouter';
import { settingsRouter } from './channels/settingsRouter';
import { logsRouter } from './moderation/logsRouter';
import { streamsRouter } from './moderation/streamsRouter';
import { analyticsRouter } from './moderation/analyticsRouter';
import { predlogaRouter } from './predloga/predlogaRouter';
import { authRouter } from './auth/authRouter';
import { twitchCredsRouter } from './auth/twitchCredsRouter';
import { twitchOAuthRouter } from './auth/twitchOAuthRouter';
import { telegramRouter } from './telegram/telegramRouter';
import { adminRouter } from './admin/adminRouter';
import { authenticate } from './auth/authMiddleware';
import { TwitchManager } from './twitch/TwitchManager';
import { EventSubManager } from './twitch/EventSubManager';
import { startTokenValidator } from './twitch/tokenValidator';
import { followageRouter } from './twitch/followageRouter';
import { startFollowageSync } from './twitch/followage';
import { register as metricsRegister, setPitProvider, setBuildInfo, setOauthSessions, jobStart, jobEnd, Pit } from './utils/metrics';
import { TelegramBot } from './telegram/TelegramBot';
import { wsHandler } from './websocket/wsHandler';
import { loadSuspicion, loadPoints } from './utils/suspicion';
import { SteamSync } from './steam/SteamSync';
import { PreviewWorker } from './preview/PreviewWorker';
import { ensureSheet } from './preview/sheets';
import { STEP_LADDER } from './preview/previewMath';
import { logger } from './utils/logger';

const app = express();
const httpServer = createServer(app);
const wss = new WebSocketServer({ server: httpServer });
(global as any).wss = wss; // for the health/metrics endpoint (clients count)

app.use(cors({
  origin: process.env.CORS_ORIGIN?.split(',') || '*',
  credentials: true,
}));
app.use(express.json());
app.use(cookieParser());

// ── Simple in-memory rate limiter ────────────────────────────────────────
// Limits: 10 requests per minute per IP on auth endpoints
const rateLimitStore = new Map<string, { count: number; resetAt: number }>();
function rateLimit(maxPerMinute: number) {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const ip = (req.headers['x-forwarded-for'] as string)?.split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const entry = rateLimitStore.get(ip);
    if (!entry || now > entry.resetAt) {
      rateLimitStore.set(ip, { count: 1, resetAt: now + 60_000 });
      return next();
    }
    entry.count++;
    if (entry.count > maxPerMinute) {
      return res.status(429).json({ error: 'Too many requests, try again in a minute.' });
    }
    next();
  };
}
// Clean up old entries every 5 minutes to avoid memory leak
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of rateLimitStore) {
    if (now > entry.resetAt) rateLimitStore.delete(ip);
  }
}, 300_000);

// Backend readiness — flipped true after migrations + managers + loops start.
let backendReady = false;

// Public — no auth, no rate limit, no business side effects.
app.get('/health', (_req, res) => res.json({ status: 'ok', ts: Date.now() }));
app.get('/ready', (_req, res) => res.status(backendReady ? 200 : 503).json({ ready: backendReady }));
app.get('/metrics', async (_req, res) => {
  try {
    res.set('Content-Type', metricsRegister.contentType);
    res.end(await metricsRegister.metrics());
  } catch (err) {
    res.status(500).end(String(err));
  }
});
// Scrub-preview лист (feature B, v2) — публично, чтобы <img> грузил без auth-хедеров.
// Генерится по запросу (singleflight+кэш) из базовых кадров. Кадры не секретны.
app.get('/preview-sheet/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  const step = parseInt(String(req.query.step));
  const start = parseInt(String(req.query.start));
  if (![id, step, start].every(Number.isFinite) || step <= 0 || start < 0) return res.status(400).end();
  if (!(STEP_LADDER as readonly number[]).includes(step) || start % (15 * step) !== 0) return res.status(400).end();
  try {
    const p = await ensureSheet(id, step, start);
    if (!p) return res.status(404).end();
    res.set('Cache-Control', 'public, max-age=86400, immutable');
    res.sendFile(p);
  } catch { res.status(500).end(); }
});

app.use('/api/auth', rateLimit(10), authRouter);
app.use('/api/twitch-creds', twitchCredsRouter);
app.use('/api/twitch-oauth', twitchOAuthRouter);
// Follow dates for Chatterino usercards — auth by the client's own Twitch token
app.use('/api/followage', rateLimit(120), followageRouter);
app.use('/api/telegram', authenticate, telegramRouter);

// Admin (requires admin)
app.use('/api/admin', adminRouter);

// Protected — all moderation/channel routes require authentication
app.use('/api/channels', authenticate, channelRouter);
app.use('/api/whitelist', authenticate, whitelistRouter);
app.use('/api/blocklist', authenticate, blocklistRouter);
app.use('/api/link-allowlist', authenticate, linkAllowlistRouter);
app.use('/api/moderation', authenticate, moderationRouter);
app.use('/api/settings', authenticate, settingsRouter);
app.use('/api/logs', authenticate, logsRouter);
app.use('/api/streams', authenticate, streamsRouter);
app.use('/api/analytics', authenticate, analyticsRouter);
// Предложка — совместные заметки (/predloga на фронте)
app.use('/api/predloga', authenticate, predlogaRouter);

wsHandler(wss);

const twitchManager = new TwitchManager(wss);
(global as any).twitchManager = twitchManager;

const eventSubManager = new EventSubManager(wss);
(global as any).eventSubManager = eventSubManager;

const steamSync = new SteamSync(wss);
(global as any).steamSync = steamSync;

const PORT = parseInt(process.env.PORT || '4000');
const APP_VERSION = (() => { try { return require('../package.json').version || 'unknown'; } catch { return 'unknown'; } })();

async function runMigrations() {
  try {
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS twitch_username VARCHAR(64)`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS twitch_oauth TEXT`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS telegram_chat_id VARCHAR(32)`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS telegram_enabled BOOLEAN DEFAULT true`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS mute_reason TEXT`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS twitch_refresh TEXT`);
    await db.query(`ALTER TABLE channels ADD COLUMN IF NOT EXISTS trigger_after_n INTEGER DEFAULT 1`);
    // Channel subscribers (M:N) — many users can be moderators of the same channel
    await db.query(`
      CREATE TABLE IF NOT EXISTS channel_subscribers (
        channel_name VARCHAR(64) NOT NULL,
        user_email VARCHAR(255) NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (channel_name, user_email)
      )
    `);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_subscribers_user ON channel_subscribers(user_email)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_subscribers_channel ON channel_subscribers(channel_name)`);
    // Backfill from legacy owner_email — if a channel has owner, subscribe them
    await db.query(`
      INSERT INTO channel_subscribers (channel_name, user_email)
      SELECT name, owner_email FROM channels
      WHERE owner_email IS NOT NULL
      ON CONFLICT DO NOTHING
    `);
    await db.query(`
      CREATE TABLE IF NOT EXISTS channel_whitelist (
        id SERIAL PRIMARY KEY,
        channel_name VARCHAR(64) NOT NULL,
        phrase TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(channel_name, phrase)
      )
    `);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_whitelist_channel ON channel_whitelist(channel_name)`);
    // Per-channel hard content blocklist — mirror of channel_whitelist. A
    // word-boundary match forces the message into the moderation queue (§ spam).
    await db.query(`
      CREATE TABLE IF NOT EXISTS channel_blocklist (
        id SERIAL PRIMARY KEY,
        channel_name VARCHAR(64) NOT NULL,
        phrase TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(channel_name, phrase)
      )
    `);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_blocklist_channel ON channel_blocklist(channel_name)`);
    // Per-channel trusted link domains — a link whose hosts are all in this list
    // does not get the link-detection penalty (§ spam, rule #9).
    await db.query(`
      CREATE TABLE IF NOT EXISTS channel_link_allowlist (
        id SERIAL PRIMARY KEY,
        channel_name VARCHAR(64) NOT NULL,
        domain VARCHAR(190) NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(channel_name, domain)
      )
    `);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_link_allowlist_channel ON channel_link_allowlist(channel_name)`);
    // Session management UI: capture the browser/user-agent at login so a user
    // can recognise their active sessions and revoke the ones they don't know.
    await db.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS user_agent TEXT`);
    // Scrub-preview (feature B): per-session sprite-sheet metadata. Frames live
    // on the preview_data volume; this row tells the frontend how to map a second
    // to a sheet+cell. Populated only when PREVIEW_PIPELINE_ENABLED=true.
    await db.query(`
      CREATE TABLE IF NOT EXISTS stream_previews (
        session_id INTEGER PRIMARY KEY,
        channel_name VARCHAR(64) NOT NULL,
        vod_id VARCHAR(32),
        fps INTEGER NOT NULL,
        cell_w INTEGER NOT NULL,
        cell_h INTEGER NOT NULL,
        cols INTEGER NOT NULL,
        rows INTEGER NOT NULL,
        sheet_count INTEGER NOT NULL DEFAULT 0,
        seconds_covered INTEGER NOT NULL DEFAULT 0,
        started_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    // scrub-preview v2: базовый слой 1 fps WebP-кадров вместо плотных JPEG-листов.
    await db.query(`ALTER TABLE stream_previews ADD COLUMN IF NOT EXISTS frame_count INTEGER DEFAULT 0`);
    await db.query(`ALTER TABLE stream_previews ADD COLUMN IF NOT EXISTS duration_sec INTEGER DEFAULT 0`);
    await db.query(`ALTER TABLE stream_previews ADD COLUMN IF NOT EXISTS preview_version VARCHAR(16)`);
    await db.query(`
      CREATE TABLE IF NOT EXISTS twitch_user_meta (
        username VARCHAR(64) PRIMARY KEY,
        twitch_id VARCHAR(32),
        display_name VARCHAR(64),
        profile_image_url TEXT,
        account_created_at TIMESTAMPTZ,
        description TEXT,
        fetched_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_twitch_meta_created ON twitch_user_meta(account_created_at)`);
    // Admin audit log
    await db.query(`
      CREATE TABLE IF NOT EXISTS admin_audit (
        id SERIAL PRIMARY KEY,
        admin_email VARCHAR(255) NOT NULL,
        action VARCHAR(64) NOT NULL,
        detail TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_admin_audit_created ON admin_audit(created_at DESC)`);
    // Migrate hard-coded default reason → empty if still set to old default
    await db.query(
      "UPDATE settings SET value='' WHERE key='mute_reason' AND value='Spam detected by TwitchMod'"
    );
    // Stream sessions — track live stream start/end per channel
    await db.query(`
      CREATE TABLE IF NOT EXISTS stream_sessions (
        id SERIAL PRIMARY KEY,
        channel_name VARCHAR(128) NOT NULL,
        started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        ended_at TIMESTAMPTZ,
        title VARCHAR(256),
        game VARCHAR(128),
        peak_viewers INTEGER DEFAULT 0
      )
    `);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_streams_channel ON stream_sessions(channel_name)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_streams_started ON stream_sessions(started_at DESC)`);
    await db.query(`ALTER TABLE stream_sessions ADD COLUMN IF NOT EXISTS twitch_stream_id VARCHAR(32)`);
    await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_streams_twitch_id ON stream_sessions(twitch_stream_id) WHERE twitch_stream_id IS NOT NULL`);
    await db.query(`
      CREATE TABLE IF NOT EXISTS broadcaster_tokens (
        twitch_login VARCHAR(64) PRIMARY KEY,
        twitch_id VARCHAR(32),
        access_token TEXT NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await db.query(`ALTER TABLE broadcaster_tokens ADD COLUMN IF NOT EXISTS refresh_token TEXT`);
    // OAuth session status (BUG-12/13): active | reauthorization_required | disconnected
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS twitch_auth_status VARCHAR(32) DEFAULT 'active'`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS twitch_last_validated TIMESTAMPTZ`);
    await db.query(`ALTER TABLE broadcaster_tokens ADD COLUMN IF NOT EXISTS auth_status VARCHAR(32) DEFAULT 'active'`);
    await db.query(`ALTER TABLE broadcaster_tokens ADD COLUMN IF NOT EXISTS last_validated TIMESTAMPTZ`);
    // Follow dates for Chatterino usercards (twitch/followage.ts, §25):
    // shared moderator tokens, the channels each can answer for, and a
    // day-long cache of answers.
    await db.query(`
      CREATE TABLE IF NOT EXISTS follower_tokens (
        twitch_login VARCHAR(64) PRIMARY KEY,
        twitch_id VARCHAR(32) NOT NULL,
        access_token TEXT NOT NULL,
        refresh_token TEXT NOT NULL,
        auth_status VARCHAR(32) DEFAULT 'active',
        last_validated TIMESTAMPTZ,
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await db.query(`
      CREATE TABLE IF NOT EXISTS follower_channels (
        channel_id VARCHAR(32) NOT NULL,
        channel_login VARCHAR(64) NOT NULL,
        token_login VARCHAR(64) NOT NULL REFERENCES follower_tokens(twitch_login) ON DELETE CASCADE,
        checked_at TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (channel_id, token_login)
      )
    `);
    await db.query(`
      CREATE TABLE IF NOT EXISTS followage_cache (
        channel_id VARCHAR(32) NOT NULL,
        user_id VARCHAR(32) NOT NULL,
        followed_at TIMESTAMPTZ,
        checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        source_login VARCHAR(64),
        PRIMARY KEY (channel_id, user_id)
      )
    `);
    // Pile-on mutes: a 2nd+ mod muting the same user within 5s of the first is a
    // "secondary" action — counts in per-mod stats but is grouped under the
    // primary log row (primary_id → the primary row's id) instead of showing
    // as its own line.
    await db.query(`ALTER TABLE moderation_logs ADD COLUMN IF NOT EXISTS primary_id INTEGER`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_logs_primary ON moderation_logs(primary_id)`);
    // Смены категории внутри трансляции. stream_sessions.game хранит только
    // ТЕКУЩУЮ категорию (перезаписывается поллером), поэтому история смен
    // теряется — здесь она копится отдельными точками.
    await db.query(`
      CREATE TABLE IF NOT EXISTS stream_game_changes (
        id SERIAL PRIMARY KEY,
        session_id INTEGER NOT NULL,
        channel_name VARCHAR(64) NOT NULL,
        game VARCHAR(128),
        changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_game_changes_session ON stream_game_changes(session_id, changed_at)`);
    // Внешний сигнал Twitch о подозрительных юзерах (channel.suspicious_user.*).
    // cleared_at — ручное снятие метки модератором: данные остаются, бонус к
    // спам-скору перестаёт применяться.
    await db.query(`
      CREATE TABLE IF NOT EXISTS suspicious_users (
        channel_name VARCHAR(64) NOT NULL,
        username VARCHAR(64) NOT NULL,
        low_trust_status VARCHAR(32),
        types TEXT[],
        ban_evasion VARCHAR(16),
        shared_ban_channels INTEGER DEFAULT 0,
        first_seen TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        cleared_at TIMESTAMPTZ,
        cleared_by VARCHAR(255),
        PRIMARY KEY (channel_name, username)
      )
    `);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_suspicious_updated ON suspicious_users(updated_at DESC)`);
    // Составные индексы под тяжёлую аналитику (профиль модератора таймаутил на
    // 30с+: LATERAL-поиск последнего сообщения юзера шёл по LOWER(username),
    // который сырой idx_messages_username не покрывает — миллионы строк на мут).
    // Строятся на старте ДО подключения IRC/менеджеров, писателей в БД ещё нет,
    // поэтому обычный (блокирующий) CREATE INDEX безопасен.
    await db.query(`CREATE INDEX IF NOT EXISTS idx_messages_chan_user_time ON messages (channel_name, LOWER(username), created_at DESC)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_messages_channel_time ON messages (channel_name, created_at)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_logs_performer_time ON moderation_logs (performed_by, created_at DESC)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_logs_channel_time ON moderation_logs (channel_name, created_at)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_game_changes_changed ON stream_game_changes (changed_at)`);
    // ── Twitch identity, стадия A (username → twitch_id, см. utils/twitchIdentity.ts) ──
    // Канонические пользователи + журнал алиасов. Уникальности на login НЕТ
    // сознательно: освобождённый ник может перезанять другой человек — тогда
    // два ID честно знают один login в истории, а разрешение по login в такой
    // неоднозначности возвращает null (не угадываем).
    await db.query(`
      CREATE TABLE IF NOT EXISTS twitch_users (
        twitch_id VARCHAR(32) PRIMARY KEY,
        login VARCHAR(64) NOT NULL,
        display_name VARCHAR(128),
        first_seen_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_twitch_users_login ON twitch_users (login)`);
    await db.query(`
      CREATE TABLE IF NOT EXISTS twitch_user_aliases (
        twitch_id VARCHAR(32) NOT NULL,
        login VARCHAR(64) NOT NULL,
        first_seen_at TIMESTAMPTZ DEFAULT NOW(),
        last_seen_at TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (twitch_id, login)
      )
    `);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_twitch_aliases_login ON twitch_user_aliases (login)`);
    // Nullable ID-колонки для dual-write; username-поля остаются как
    // login-at-event (аудит/отображение), их никто не переписывает.
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS twitch_id VARCHAR(32)`);
    await db.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS twitch_user_id VARCHAR(32)`);
    await db.query(`ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS twitch_user_id VARCHAR(32)`);
    await db.query(`ALTER TABLE moderation_logs ADD COLUMN IF NOT EXISTS target_twitch_user_id VARCHAR(32)`);
    await db.query(`ALTER TABLE moderation_logs ADD COLUMN IF NOT EXISTS performed_by_twitch_id VARCHAR(32)`);
    await db.query(`ALTER TABLE suspicious_users ADD COLUMN IF NOT EXISTS twitch_user_id VARCHAR(32)`);
    await db.query(`ALTER TABLE twitch_user_meta ADD COLUMN IF NOT EXISTS twitch_id VARCHAR(32)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_logs_target_tid ON moderation_logs (target_twitch_user_id) WHERE target_twitch_user_id IS NOT NULL`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_logs_performer_tid ON moderation_logs (performed_by_twitch_id) WHERE performed_by_twitch_id IS NOT NULL`);
    // One-time seed канонических идентичностей из таблиц, где ID уже лежат
    // (avatar-кэш twitch_user_meta, broadcaster/follower токены). Детерминированные
    // локальные соответствия — никакого Helix и никакого угадывания по именам.
    const { rows: seedFlag } = await db.query("SELECT 1 FROM settings WHERE key='twitch_identity_seed_v1'");
    if (seedFlag.length === 0) {
      const seedSql = (src: string) => `
        INSERT INTO twitch_users (twitch_id, login, display_name)
        SELECT twitch_id, LOWER(${src === 'twitch_user_meta' ? 'username' : 'twitch_login'}),
               ${src === 'twitch_user_meta' ? 'display_name' : 'NULL'}
        FROM ${src}
        WHERE twitch_id IS NOT NULL AND twitch_id ~ '^[0-9]+$'
        ON CONFLICT (twitch_id) DO NOTHING`;
      for (const src of ['twitch_user_meta', 'broadcaster_tokens', 'follower_tokens']) {
        await db.query(seedSql(src)).catch(() => {});
        await db.query(`
          INSERT INTO twitch_user_aliases (twitch_id, login)
          SELECT twitch_id, LOWER(${src === 'twitch_user_meta' ? 'username' : 'twitch_login'}) FROM ${src}
          WHERE twitch_id IS NOT NULL AND twitch_id ~ '^[0-9]+$'
          ON CONFLICT DO NOTHING`).catch(() => {});
      }
      await db.query(`
        UPDATE users SET twitch_id = m.twitch_id FROM twitch_user_meta m
        WHERE users.twitch_id IS NULL AND m.twitch_id IS NOT NULL AND m.twitch_id ~ '^[0-9]+$'
          AND LOWER(users.twitch_username) = LOWER(m.username)`).catch(() => {});
      await db.query("INSERT INTO settings (key, value) VALUES ('twitch_identity_seed_v1','done') ON CONFLICT (key) DO NOTHING");
      logger.info('Twitch identity seed v1 applied (meta/broadcaster/follower sources)');
    }
    // Steam → Twitch: привязка канала к Steam-аккаунту стримера.
    // last_game — последнее, что видели в Steam; смена этого значения и есть
    // триггер смены категории (не периодическая простановка, см. steam/SteamSync).
    await db.query(`
      CREATE TABLE IF NOT EXISTS steam_links (
        channel_name VARCHAR(64) PRIMARY KEY,
        steam_id64 VARCHAR(32) NOT NULL,
        enabled BOOLEAN DEFAULT true,
        last_game VARCHAR(190),
        last_appid VARCHAR(32),
        last_synced_at TIMESTAMPTZ,
        last_change_at TIMESTAMPTZ,
        last_result TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    // Ручные соответствия: имя игры в Steam → название категории на Twitch.
    // Нужны там, где fuzzy-поиск Twitch промахивается ("PUBG: BATTLEGROUNDS"
    // против "PLAYERUNKNOWN'S BATTLEGROUNDS" и подобное).
    await db.query(`
      CREATE TABLE IF NOT EXISTS steam_category_map (
        steam_game VARCHAR(190) PRIMARY KEY,
        twitch_category VARCHAR(190) NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    // Дефолт «на что переключать при выходе из игры». ON CONFLICT DO NOTHING:
    // если админ уже задал значение (в т.ч. пустое = «не трогать»), оно живёт.
    await db.query(
      "INSERT INTO settings (key, value) VALUES ('steam_exit_category', 'Just Chatting') ON CONFLICT (key) DO NOTHING"
    );
    // One-time: модератор сменил ник welluvme → l1vme (НОВЫЙ ник — l1vme).
    // Первая версия этой миграции (флаг merge_l1vme_welluvme_2026_09_04) уже
    // прогналась на проде в обратную сторону — эта переносит ВСЁ (старые записи
    // welluvme + ошибочно перенесённые) под l1vme.
    const { rows: mergeFlag } = await db.query("SELECT 1 FROM settings WHERE key='merge_welluvme_l1vme_2026_09_04'");
    if (mergeFlag.length === 0) {
      const moved = await db.query("UPDATE moderation_logs SET performed_by='l1vme' WHERE LOWER(performed_by)='welluvme'");
      await db.query("INSERT INTO settings (key, value) VALUES ('merge_welluvme_l1vme_2026_09_04','done') ON CONFLICT (key) DO NOTHING");
      logger.info(`One-time mod nick merge welluvme → l1vme: ${moved.rowCount} moderation_logs rows moved`);
    }
    // One-time (продолжение слияния welluvme → l1vme): действия из Chatterino
    // EventSub нормализует в EMAIL аккаунта сайта (см. EventSubManager), поэтому
    // старые записи мода лежат под его email-ом, а не под ником. Переносим на
    // литеральный логин l1vme записи с email-а, чей аккаунт ещё привязан к
    // старому нику welluvme. users.twitch_username сознательно не трогаем.
    const { rows: mergeFlag2 } = await db.query("SELECT 1 FROM settings WHERE key='merge_welluvme_email_l1vme_2026_09_04'");
    if (mergeFlag2.length === 0) {
      const moved = await db.query(`UPDATE moderation_logs SET performed_by='l1vme'
        WHERE performed_by IN (SELECT email FROM users WHERE LOWER(twitch_username)='welluvme')`);
      await db.query("INSERT INTO settings (key, value) VALUES ('merge_welluvme_email_l1vme_2026_09_04','done') ON CONFLICT (key) DO NOTHING");
      logger.info(`One-time mod email merge (welluvme-linked) → l1vme: ${moved.rowCount} rows moved`);
    }
    // Предложка (/predloga): совместные заметки + история правок.
    await db.query(`
      CREATE TABLE IF NOT EXISTS predloga_notes (
        id SERIAL PRIMARY KEY,
        text TEXT NOT NULL DEFAULT '',
        position DOUBLE PRECISION NOT NULL DEFAULT 0,
        created_by VARCHAR(255),
        updated_by VARCHAR(255),
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        deleted_at TIMESTAMPTZ
      )
    `);
    await db.query(`
      CREATE TABLE IF NOT EXISTS predloga_history (
        id SERIAL PRIMARY KEY,
        note_id INTEGER,
        action VARCHAR(16) NOT NULL,
        old_text TEXT,
        new_text TEXT,
        by_email VARCHAR(255),
        by_name VARCHAR(255),
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_predloga_history_created ON predloga_history (created_at DESC)`);
    // (Исторический one-time TRUNCATE stream_sessions/messages удалён отсюда:
    // деструктивным операциям не место в bootstrap — аудит BE-06/OPS-01. Флаг
    // reset_streams_2026_07_01 на проде остаётся выставленным, он больше не
    // проверяется. Подобные чистки — только отдельной операторской процедурой.)
    logger.info('Migrations applied');
  } catch (err) {
    // Fail-closed (аудит BE-05/OPS-02): неполная схема хуже отсутствия
    // сервиса — вызывающий обязан не поднимать readiness и завершить процесс.
    logger.error('Migration failed', err);
    throw err;
  }
}

async function bootstrapAdmin() {
  const adminEmail = (process.env.ADMIN_EMAIL || '').toLowerCase().trim();
  if (!adminEmail) {
    logger.warn('ADMIN_EMAIL not set in env — first login will not get admin');
    return;
  }
  try {
    // Whitelist the admin email
    await db.query(
      `INSERT INTO whitelist (email, added_by, note) VALUES ($1, 'system', 'admin bootstrap')
       ON CONFLICT (email) DO NOTHING`,
      [adminEmail]
    );
    // Promote existing user to admin if exists
    await db.query(`UPDATE users SET role='admin', enabled=true WHERE email=$1`, [adminEmail]);
    logger.info(`Admin email bootstrapped: ${adminEmail}`);
  } catch (err) {
    logger.error('admin bootstrap failed', err);
  }
}

// ── Message retention ────────────────────────────────────────────────────────
// `messages` grows unbounded — every chat line is stored forever, and the
// analytics aggregates over it were already logging Slow query >1.5s. This job
// prunes rows older than the retention window, but KEEPS anything that hit the
// detect threshold (spam_score >= keep) so flagged history stays available for
// investigations. Tunable via env; RETENTION_DAYS<=0 disables it entirely.
const RETENTION_DAYS       = parseInt(process.env.MESSAGE_RETENTION_DAYS || '30', 10);
const RETENTION_KEEP_SCORE = parseInt(process.env.MESSAGE_RETENTION_KEEP_SCORE || '70', 10);
const RETENTION_INTERVAL_MS = 6 * 60 * 60 * 1000; // every 6h

async function purgeOldMessages(): Promise<'success'> {
  // Delete in bounded batches: a single unbounded DELETE on a large table takes
  // a long lock and bloats WAL. ctid-keyed LIMIT keeps each statement cheap.
  const batchSize = 5000;
  let total = 0;
  for (;;) {
    const { rowCount } = await db.query(
      `DELETE FROM messages WHERE ctid IN (
         SELECT ctid FROM messages
         WHERE created_at < NOW() - ($1 * INTERVAL '1 day')
           AND spam_score < $2
         LIMIT $3
       )`,
      [RETENTION_DAYS, RETENTION_KEEP_SCORE, batchSize]
    );
    total += rowCount || 0;
    if (!rowCount || rowCount < batchSize) break;
  }
  if (total > 0) {
    logger.info(`[retention] purged ${total} messages older than ${RETENTION_DAYS}d (kept spam_score>=${RETENTION_KEEP_SCORE})`);
  }
  return 'success';
}

function startMessageRetention(): void {
  if (!Number.isFinite(RETENTION_DAYS) || RETENTION_DAYS <= 0) {
    logger.info('[retention] disabled (MESSAGE_RETENTION_DAYS<=0)');
    return;
  }
  const tick = async () => {
    const startedAt = jobStart('message_retention');
    let result: 'success' | 'error' = 'error';
    try {
      result = await purgeOldMessages();
    } catch (err: any) {
      logger.error(`[retention] purge failed: ${err?.message || err}`);
    } finally {
      jobEnd('message_retention', result, startedAt);
    }
  };
  // Delay the first run so it doesn't compete with startup (IRC joins, EventSub).
  setTimeout(tick, 2 * 60_000);
  setInterval(tick, RETENTION_INTERVAL_MS);
  logger.info(`[retention] enabled: keep ${RETENTION_DAYS}d, protect spam_score>=${RETENTION_KEEP_SCORE}, every ${RETENTION_INTERVAL_MS / 3_600_000}h`);
}

async function start() {
  try {
    await db.connect();
    logger.info('Database connected');

    // Известные дефолтные секреты не должны доживать до прода (аудит SEC-05):
    // с ними подпись сессий и OAuth state предсказуемы.
    if (process.env.NODE_ENV === 'production') {
      const jwt = process.env.JWT_SECRET || '';
      if (jwt.length < 16 || jwt === 'change_me_in_production') {
        logger.error('FATAL: JWT_SECRET is missing/short/default — refusing to start in production');
        process.exit(1);
      }
    }

    try {
      await runMigrations();
    } catch (err) {
      // Схема неполная — не поднимаем readiness и не принимаем трафик;
      // restart-политика контейнера отретраит старт.
      logger.error('FATAL: migrations failed — exiting instead of serving with partial schema', err);
      process.exit(1);
    }
    await bootstrapAdmin();
    // Кэш меток подозрительности — читается на каждом сообщении, поэтому
    // поднимается в память до старта IRC.
    await loadSuspicion();
    TelegramBot.init();

    httpServer.listen(PORT, () => {
      logger.info(`Server running on port ${PORT}`);
    });

    await new Promise<void>((resolve) => {
      const check = setInterval(() => {
        if (twitchManager.isConnected()) { clearInterval(check); resolve(); }
      }, 500);
      setTimeout(() => { clearInterval(check); resolve(); }, 15000);
    });

    // Reset all statuses — we attempt to join every channel on startup regardless of previous state
    await db.query("UPDATE channels SET status='disconnected'");
    const { rows } = await db.query('SELECT name FROM channels');
    for (const row of rows) {
      await twitchManager.joinChannel(row.name);
    }

    // Restore per-user IRC connections so channels with a user primary get
    // their own coverage back after a restart (not just the global bot).
    await twitchManager.restoreUserConnections();

    // Start background stream poller — tracks stream start/end 24/7,
    // independent of whether any browser has the dashboard open.
    twitchManager.startStreamPoller();

    // Start EventSub — captures ALL moderation actions (bans/timeouts/unbans/
    // deletes) from any client, live, and writes them to moderation_logs.
    eventSubManager.start();

    // Steam → Twitch: опрос присутствия в игре и авто-смена категории.
    // Сам решает, включён ли он (глобальная настройка + STEAM_API_KEY), поэтому
    // стартует безусловно.
    steamSync.start();

    // Ретенция таблицы messages — не даёт ей расти бесконечно и тормозить
    // аналитику; хранит записи со score выше порога детекта для расследований.
    startMessageRetention();

    // Scrub-preview (feature B) — раскадровка живых стримов. Крутится только при
    // PREVIEW_PIPELINE_ENABLED=true; иначе sync() ничего не делает. Синхронизируем
    // воркеры с live-сессиями раз в 30с, ретенция спрайтов — раз в 6ч.
    const previewWorker = PreviewWorker.get();
    const syncPreviews = async () => {
      if (!PreviewWorker.enabled()) return;
      try {
        const { rows } = await db.query(
          "SELECT id, channel_name, started_at FROM stream_sessions WHERE ended_at IS NULL"
        );
        await previewWorker.sync(rows as any);
      } catch (err) { logger.warn('[preview] sync failed', err as any); }
    };
    if (PreviewWorker.enabled()) {
      logger.info('[preview] pipeline ENABLED');
      syncPreviews();
      setInterval(syncPreviews, 30_000);
      setInterval(() => previewWorker.cleanup(), 6 * 60 * 60 * 1000);
      // VOD-backfill прошлых записей за последние N дней: скан через 2 мин после
      // старта (не мешать джойнам) и раз в 6ч. Очередь с 1 воркером + потолок диска.
      setTimeout(() => previewWorker.scanBackfill(), 2 * 60_000);
      setInterval(() => previewWorker.scanBackfill(), 6 * 60 * 60 * 1000);
    }

    // Hourly validation of every stored OAuth session (Twitch requirement) —
    // stamps last_validated, reactively refreshes confirmed-expired tokens,
    // marks dead grants reauthorization_required.
    startTokenValidator();
    startFollowageSync();

    // ── Prometheus wiring ──────────────────────────────────────────────────
    setBuildInfo(APP_VERSION, process.env.GIT_REVISION || 'unknown');
    // Point-in-time gauges pulled on scrape (no SQL/Twitch here).
    setPitProvider((): Pit => {
      const h = twitchManager.getHealth?.() || { globalBot: { state: 'none' }, userConnections: [], channels: [] };
      const es = eventSubManager.getStatus?.() || { moderate: [], stream: [] };
      const chCount = h.channels.length;
      const chBy = (s: string) => h.channels.filter((c: any) => c.status === s).length;
      const userConn = h.userConnections.filter((c: any) => c.connected).length;
      return {
        ircGlobal: h.globalBot.state === 'OPEN' ? 'connected' : (h.globalBot.state === 'none' ? 'none' : 'disconnected'),
        ircUser: { connected: userConn, disconnected: h.userConnections.length - userConn },
        ircChannels: { connected: chBy('connected'), connecting: chBy('connecting'), disconnected: chBy('disconnected') },
        eventsub: {
          requiredModerate: chCount, activeModerate: es.moderate.length,
          requiredStream: chCount, activeStream: es.stream.length,
          connected: es.moderate.length > 0 || es.stream.length > 0 ? 1 : 0, connecting: 0,
          disconnected: (es.moderate.length === 0 && es.stream.length === 0) ? 1 : 0,
        },
        dbPool: db.poolStats(),
        wsClients: (wss as any).clients?.size ?? 0,
        ready: backendReady,
        subsystem: { globalIrc: !!process.env.TWITCH_BOT_OAUTH, twitchApi: !!(process.env.TWITCH_CLIENT_ID && process.env.TWITCH_CLIENT_SECRET) },
      };
    });
    // OAuth session counts recomputed off the scrape path (startup + every 5 min).
    const refreshOauthGauges = async () => {
      try {
        const [{ rows: u }, { rows: b }] = await Promise.all([
          db.query(`SELECT COALESCE(twitch_auth_status,'active') AS status, COUNT(*)::int AS c FROM users WHERE twitch_oauth IS NOT NULL GROUP BY 1`),
          db.query(`SELECT COALESCE(auth_status,'active') AS status, COUNT(*)::int AS c FROM broadcaster_tokens GROUP BY 1`),
        ]);
        setOauthSessions([
          ...u.map((r: any) => ({ kind: 'user', status: r.status, count: r.c })),
          ...b.map((r: any) => ({ kind: 'broadcaster', status: r.status, count: r.c })),
        ]);
      } catch (err) { logger.error('[metrics] oauth gauge refresh failed', err); }
    };
    refreshOauthGauges();
    setInterval(refreshOauthGauges, 5 * 60_000);

    backendReady = true;
    logger.info('Backend ready');
  } catch (err) {
    logger.error('Startup failed', err);
    process.exit(1);
  }
}

// Graceful shutdown — close open stream sessions so nothing stays stuck "LIVE"
let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  backendReady = false; // /ready → 503 during shutdown
  logger.info(`Received ${signal}, shutting down gracefully`);
  const force = setTimeout(() => process.exit(0), 5000);
  try {
    try { PreviewWorker.get().stopAll(); } catch {}
    await db.query("UPDATE stream_sessions SET ended_at = NOW() WHERE ended_at IS NULL");
    logger.info('Closed open stream sessions');
  } catch (err) {
    logger.error('Shutdown cleanup failed', err);
  } finally {
    clearTimeout(force);
    process.exit(0);
  }
}
process.on('SIGTERM', () => { shutdown('SIGTERM').catch(() => process.exit(0)); });
process.on('SIGINT', () => { shutdown('SIGINT').catch(() => process.exit(0)); });

start();
