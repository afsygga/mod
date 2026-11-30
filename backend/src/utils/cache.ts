import { createClient } from 'redis';
import { logger } from './logger';
import { recordCacheRequest } from './metrics';

/*
 * Redis cache-aside для тяжёлых read-эндпоинтов (НЕ прозрачный middleware).
 *
 * Принципы (спека redis-cache):
 * - Redis НЕОБЯЗАТЕЛЕН для доступности API: нет REDIS_URL / Redis лёг /
 *   таймаут — считаем промахом и идём в PostgreSQL. Никогда не задерживаем
 *   старт и readiness.
 * - Auth проверяется ДО кеша (middleware на роутере); кешируются только
 *   ответы, одинаковые для всех авторизованных (агрегаты без личных полей).
 * - Ключ = фиксированный префикс версии + имя кеша + все параметры, влияющие
 *   на результат. TTL с джиттером ±20%, per-key singleflight в процессе.
 * - GET ограничен 150мс — медленный Redis не должен быть хуже его отсутствия.
 *   SET — fire-and-forget.
 */

let client: ReturnType<typeof createClient> | null = null;
let ready = false;
let initDone = false;
let lastErrLog = 0;

function init(): void {
  if (initDone) return;
  initDone = true;
  const url = process.env.REDIS_URL || '';
  if (!url) {
    logger.info('[cache] REDIS_URL not set — response cache disabled (DB only)');
    return;
  }
  client = createClient({
    url,
    socket: {
      connectTimeout: 2000,
      reconnectStrategy: (retries: number) => Math.min(30_000, 500 * 2 ** retries),
    },
  });
  client.on('ready', () => { ready = true; logger.info('[cache] redis connected'); });
  client.on('end', () => { ready = false; });
  client.on('error', (e: any) => {
    ready = false;
    const now = Date.now();
    if (now - lastErrLog > 60_000) { // не спамим лог при лежащем Redis
      lastErrLog = now;
      logger.warn(`[cache] redis error: ${e?.message || e}`);
    }
  });
  client.connect().catch(() => { /* error-хендлер выше уже залогировал */ });
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('cache timeout')), ms);
    p.then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
  });
}

const inflight = new Map<string, Promise<unknown>>();

/**
 * Прочитать из кеша либо вычислить и положить. `cache` — фиксированное имя
 * (идёт в метрику labels — НИКОГДА не параметры/юзеры), `key` — все значимые
 * параметры запроса, `ttlSec` — базовый TTL (джиттер добавляется сам).
 */
export async function cached<T>(cache: string, key: string, ttlSec: number, produce: () => Promise<T>): Promise<T> {
  init();
  const full = `afsyg:v1:${cache}:${key}`;
  if (client && ready) {
    try {
      const raw = await withTimeout(client.get(full), 150);
      if (raw != null) {
        recordCacheRequest(cache, 'hit');
        return JSON.parse(raw) as T;
      }
      recordCacheRequest(cache, 'miss');
    } catch {
      recordCacheRequest(cache, 'error');
    }
  } else {
    recordCacheRequest(cache, 'skip');
  }

  const existing = inflight.get(full);
  if (existing) return existing as Promise<T>;
  const p = (async () => {
    try {
      const val = await produce();
      if (client && ready && val !== undefined) {
        const ttl = ttlSec + Math.floor(Math.random() * ttlSec * 0.2);
        client.set(full, JSON.stringify(val), { EX: ttl }).catch(() => {});
      }
      return val;
    } finally {
      inflight.delete(full);
    }
  })();
  inflight.set(full, p);
  return p;
}
