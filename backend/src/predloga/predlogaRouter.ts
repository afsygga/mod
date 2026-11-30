import { Router, Request, Response } from 'express';
import { db } from '../database/db';
import { broadcast } from '../websocket/wsHandler';
import { logger } from '../utils/logger';

/*
 * «Предложка» (/predloga) — совместные заметки-табличка для команды.
 *
 * - Доступ: обычный authenticate (роутер монтируется с ним в index.ts) —
 *   то есть только whitelisted-почты; писать могут все вошедшие.
 * - Live: по WS уходит ТОЛЬКО пинг «что-то поменялось» (+ typing-присутствие
 *   с именем/аватаркой). Текст заметок по открытому WS НЕ рассылается
 *   (SEC-01: WS без auth) — клиенты перечитывают через авторизованный REST.
 * - История: каждая правка пишется в predloga_history; быстрые
 *   последовательные правки одной заметки одним человеком (живой набор
 *   с debounce) схлопываются в одну запись в окне 5 минут.
 * - Удаление мягкое (deleted_at) — история и восстановление не теряются.
 */

export const predlogaRouter = Router();

function wss(): any { return (global as any).wss; }

function ping(noteId: number | null): void {
  try { broadcast(wss(), { type: 'predloga_changed', note_id: noteId, ts: Date.now() }); } catch {}
}

async function userMeta(email: string): Promise<{ name: string | null; picture: string | null }> {
  try {
    const { rows } = await db.query('SELECT name, picture FROM users WHERE email=$1', [email]);
    return { name: rows[0]?.name || null, picture: rows[0]?.picture || null };
  } catch { return { name: null, picture: null }; }
}

// Список заметок + мета авторов (имя/аватар) для бейджей.
predlogaRouter.get('/', async (_req: Request, res: Response) => {
  try {
    const { rows } = await db.query(`
      SELECT n.id, n.text, n.position, n.created_at, n.updated_at,
             n.created_by, n.updated_by,
             cu.name AS created_by_name, cu.picture AS created_by_picture,
             uu.name AS updated_by_name, uu.picture AS updated_by_picture
      FROM predloga_notes n
      LEFT JOIN users cu ON cu.email = n.created_by
      LEFT JOIN users uu ON uu.email = n.updated_by
      WHERE n.deleted_at IS NULL
      ORDER BY n.position ASC, n.id ASC
    `);
    res.json(rows);
  } catch (err) {
    logger.error('[predloga] list failed', err as any);
    res.status(500).json({ error: 'predloga list failed' });
  }
});

// Новая заметка (в конец списка).
predlogaRouter.post('/', async (req: Request, res: Response) => {
  try {
    const email = req.user!.email;
    const text = typeof req.body?.text === 'string' ? req.body.text.slice(0, 10_000) : '';
    const { rows: posRow } = await db.query(
      'SELECT COALESCE(MAX(position), 0) + 1 AS pos FROM predloga_notes WHERE deleted_at IS NULL');
    const { rows } = await db.query(
      `INSERT INTO predloga_notes (text, position, created_by, updated_by)
       VALUES ($1,$2,$3,$3) RETURNING id, position, created_at, updated_at`,
      [text, posRow[0].pos, email]
    );
    const meta = await userMeta(email);
    await db.query(
      `INSERT INTO predloga_history (note_id, action, old_text, new_text, by_email, by_name)
       VALUES ($1,'create',NULL,$2,$3,$4)`,
      [rows[0].id, text, email, meta.name]
    );
    ping(rows[0].id);
    res.json({ id: rows[0].id, position: rows[0].position });
  } catch (err) {
    logger.error('[predloga] create failed', err as any);
    res.status(500).json({ error: 'predloga create failed' });
  }
});

// Правка текста. Live-набор шлёт сюда дебаунс-сейвы — историю схлопываем:
// та же заметка + тот же автор + <5 мин → обновляем последнюю запись.
predlogaRouter.put('/:id', async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad id' });
    const email = req.user!.email;
    const text = typeof req.body?.text === 'string' ? req.body.text.slice(0, 10_000) : null;
    if (text === null) return res.status(400).json({ error: 'text required' });

    const { rows: cur } = await db.query(
      'SELECT text FROM predloga_notes WHERE id=$1 AND deleted_at IS NULL', [id]);
    if (cur.length === 0) return res.status(404).json({ error: 'not found' });
    const oldText = cur[0].text as string;
    if (oldText === text) return res.json({ success: true, unchanged: true });

    await db.query(
      'UPDATE predloga_notes SET text=$2, updated_by=$3, updated_at=NOW() WHERE id=$1',
      [id, text, email]);

    const meta = await userMeta(email);
    const { rows: lastH } = await db.query(
      `SELECT id FROM predloga_history
       WHERE note_id=$1 AND by_email=$2 AND action='edit'
         AND created_at > NOW() - INTERVAL '5 minutes'
       ORDER BY created_at DESC LIMIT 1`,
      [id, email]);
    if (lastH[0]) {
      await db.query(
        'UPDATE predloga_history SET new_text=$2, created_at=NOW() WHERE id=$1',
        [lastH[0].id, text]);
    } else {
      await db.query(
        `INSERT INTO predloga_history (note_id, action, old_text, new_text, by_email, by_name)
         VALUES ($1,'edit',$2,$3,$4,$5)`,
        [id, oldText, text, email, meta.name]);
    }
    ping(id);
    res.json({ success: true });
  } catch (err) {
    logger.error('[predloga] update failed', err as any);
    res.status(500).json({ error: 'predloga update failed' });
  }
});

// Мягкое удаление.
predlogaRouter.delete('/:id', async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad id' });
    const email = req.user!.email;
    const { rows: cur } = await db.query(
      'SELECT text FROM predloga_notes WHERE id=$1 AND deleted_at IS NULL', [id]);
    if (cur.length === 0) return res.status(404).json({ error: 'not found' });
    await db.query('UPDATE predloga_notes SET deleted_at=NOW(), updated_by=$2 WHERE id=$1', [id, email]);
    const meta = await userMeta(email);
    await db.query(
      `INSERT INTO predloga_history (note_id, action, old_text, new_text, by_email, by_name)
       VALUES ($1,'delete',$2,NULL,$3,$4)`,
      [id, cur[0].text, email, meta.name]);
    ping(id);
    res.json({ success: true });
  } catch (err) {
    logger.error('[predloga] delete failed', err as any);
    res.status(500).json({ error: 'predloga delete failed' });
  }
});

// История: последние 500 изменений, с аватарками. Группировку по датам
// делает фронт (панель «История» в правом углу).
predlogaRouter.get('/history', async (_req: Request, res: Response) => {
  try {
    const { rows } = await db.query(`
      SELECT h.id, h.note_id, h.action, h.old_text, h.new_text, h.by_email, h.by_name, h.created_at,
             u.picture AS by_picture, u.name AS by_name_current
      FROM predloga_history h
      LEFT JOIN users u ON u.email = h.by_email
      ORDER BY h.created_at DESC
      LIMIT 500
    `);
    res.json(rows);
  } catch (err) {
    logger.error('[predloga] history failed', err as any);
    res.status(500).json({ error: 'predloga history failed' });
  }
});

// Присутствие «кто сейчас печатает»: пинг с троттлингом на клиенте.
// Email наружу не уходит (WS без auth) — только имя и аватар.
predlogaRouter.post('/typing', async (req: Request, res: Response) => {
  try {
    const noteId = parseInt(String(req.body?.note_id), 10);
    const meta = await userMeta(req.user!.email);
    broadcast(wss(), {
      type: 'predloga_typing',
      note_id: Number.isFinite(noteId) ? noteId : null,
      name: meta.name || 'кто-то',
      picture: meta.picture,
      ts: Date.now(),
    });
    res.json({ success: true });
  } catch {
    res.json({ success: true }); // присутствие — best effort
  }
});
