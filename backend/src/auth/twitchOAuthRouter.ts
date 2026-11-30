import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { db } from '../database/db';
import { authenticate } from './authMiddleware';
import { logger } from '../utils/logger';
import { syncFollowerChannels } from '../twitch/followage';
import { noteTwitchIdentity, isValidTwitchId } from '../utils/twitchIdentity';

export const twitchOAuthRouter = Router();

const STATE_TTL_MS = 10 * 60 * 1000;
function stateSecret(): string { return process.env.JWT_SECRET || process.env.TWITCH_CLIENT_SECRET || 'dev-secret'; }

// BUG-09: OAuth state must be tamper-proof. We HMAC-sign the payload so the
// email/flow can't be edited, bind it to a flow, and enforce a TTL (and reject
// future timestamps). Signing is stateless (no store) — it blocks tampering and
// CSRF-binding; one-time-use would additionally need a server-side nonce store.
function signState(payload: Record<string, unknown>): string {
  const body = Buffer.from(JSON.stringify({ ...payload, ts: Date.now() })).toString('base64url');
  const sig = crypto.createHmac('sha256', stateSecret()).update(body).digest('base64url');
  return `${body}.${sig}`;
}
function verifyState(state: string, expectedFlow: 'user' | 'broadcaster' | 'followers'): any | null {
  const parts = String(state).split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  const expected = crypto.createHmac('sha256', stateSecret()).update(body).digest('base64url');
  const a = Buffer.from(sig); const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let data: any;
  try { data = JSON.parse(Buffer.from(body, 'base64url').toString()); } catch { return null; }
  if (data.flow !== expectedFlow) return null;
  const ts = Number(data.ts);
  if (!Number.isFinite(ts) || ts > Date.now() + 60_000 || Date.now() - ts > STATE_TTL_MS) return null;
  return data;
}

const SCOPES = [
  'moderator:read:moderators',
  'channel:manage:moderators',
  'moderation:read',
  'channel:moderate',
  'channel:manage:broadcast',
  'chat:edit',
  'chat:read',
  'moderator:manage:banned_users',
  'moderator:manage:chat_messages',
  'user:read:email',
  // Required for EventSub channel.moderate (v2) — live capture of all mod actions
  'moderator:read:blocked_terms',
  'moderator:read:chat_settings',
  'moderator:read:unban_requests',
  'moderator:manage:unban_requests',
  'moderator:read:warnings',
  'moderator:read:vips',
  'moderator:read:suspicious_users',
  'user:read:moderated_channels',
  // Расширенный набор для стороннего клиента (Chatterino) — полный контроль канала/чата.
  'channel:read:redemptions',
  'whispers:read',
  'channel:edit:commercial',
  'clips:edit',
  'user:read:blocked_users',
  'user:manage:blocked_users',
  'moderator:manage:automod',
  'channel:manage:raids',
  'channel:manage:polls',
  'channel:read:polls',
  'channel:manage:predictions',
  'channel:read:predictions',
  'moderator:manage:announcements',
  'user:manage:whispers',
  'user:manage:chat_color',
  'moderator:manage:chat_settings',
  'channel:manage:vips',
  'moderator:read:chatters',
  'moderator:manage:shield_mode',
  'moderator:manage:shoutouts',
  'user:read:chat',
  'user:write:chat',
  'user:read:emotes',
  'moderator:manage:warnings',
  'user:read:follows',
  'moderator:manage:blocked_terms',
  'moderator:manage:suspicious_users',
  'moderator:read:followers', // EventSub channel.follow — фоллоу-уведомления в Chatterino
].join(' ');

function getRedirectUri(req: Request): string {
  return process.env.TWITCH_REDIRECT_URI || `${req.protocol}://${req.get('host')}/api/twitch-oauth/callback`;
}

function getFrontendUrl(): string {
  return process.env.FRONTEND_URL || 'https://afsyg.gay';
}

function getBroadcasterRedirectUri(req: Request): string {
  return process.env.TWITCH_BROADCASTER_REDIRECT_URI ||
    (process.env.TWITCH_REDIRECT_URI || '').replace('/callback', '/broadcaster-callback') ||
    `${req.protocol}://${req.get('host')}/api/twitch-oauth/broadcaster-callback`;
}

const BROADCASTER_SCOPES = [
  'channel:manage:broadcast',
  'moderation:read',
  'moderator:read:moderators',
  'user:read:email',
].join(' ');

// BUG-15: the minimal scopes each flow MUST end up with for its core features
// to work. If the granted token lacks any of these, the connection is not a
// success — persisting it would just produce confusing 403s later.
const REQUIRED_USER_SCOPES = ['chat:read', 'chat:edit', 'channel:moderate', 'moderator:manage:banned_users'];
const REQUIRED_BROADCASTER_SCOPES = ['channel:manage:broadcast'];
// Shared moderator token for follow dates in Chatterino usercards (§25):
// read-only, the two scopes Helix needs to answer "who follows channel X"
// (moderator:read:followers) and to know which X the user moderates.
const FOLLOWER_SCOPES = ['moderator:read:followers', 'user:read:moderated_channels'].join(' ');
const REQUIRED_FOLLOWER_SCOPES = ['moderator:read:followers', 'user:read:moderated_channels'];

function missingScopes(granted: unknown, required: string[]): string[] {
  const have = new Set(Array.isArray(granted) ? granted.map(String) : []);
  return required.filter(s => !have.has(s));
}

// Step 1: return OAuth URL as JSON (called via fetch with Bearer token, then redirect from JS)
twitchOAuthRouter.get('/connect-url', authenticate, (req: Request, res: Response) => {
  const clientId = process.env.TWITCH_CLIENT_ID;
  if (!clientId) return res.status(500).json({ error: 'TWITCH_CLIENT_ID not set' });

  const state = signState({ flow: 'user', email: req.user!.email });
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: getRedirectUri(req),
    response_type: 'code',
    scope: SCOPES,
    state,
    force_verify: 'true',
  });
  res.json({ url: `https://id.twitch.tv/oauth2/authorize?${params}` });
});

// Step 2: Twitch redirects back with ?code=...
twitchOAuthRouter.get('/callback', async (req: Request, res: Response) => {
  const { code, state, error } = req.query;
  const frontendUrl = getFrontendUrl();

  if (error) return res.redirect(`${frontendUrl}?twitch_error=${encodeURIComponent(String(error))}`);
  if (!code || !state) return res.redirect(`${frontendUrl}?twitch_error=missing_params`);

  try {
    // BUG-09: verify the HMAC-signed state — rejects tampered/forged/expired
    // state and a broadcaster-flow state replayed here.
    const stateData = verifyState(String(state), 'user');
    if (!stateData) return res.redirect(`${frontendUrl}?twitch_error=invalid_state`);
    const email: string = stateData.email;
    if (!email) return res.redirect(`${frontendUrl}?twitch_error=invalid_state`);

    const clientId = process.env.TWITCH_CLIENT_ID || '';
    const clientSecret = process.env.TWITCH_CLIENT_SECRET || '';
    if (!clientSecret) return res.redirect(`${frontendUrl}?twitch_error=client_secret_not_configured`);

    const tokenRes = await fetch('https://id.twitch.tv/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        code: String(code),
        grant_type: 'authorization_code',
        redirect_uri: getRedirectUri(req),
      }),
    });

    if (!tokenRes.ok) {
      logger.error('Twitch token exchange failed', await tokenRes.text());
      return res.redirect(`${frontendUrl}?twitch_error=token_exchange_failed`);
    }

    const tokenData: any = await tokenRes.json();
    const accessToken: string = tokenData.access_token;
    const refreshToken: string = tokenData.refresh_token;
    // BUG-07: a valid authorization_code response MUST carry both tokens. A
    // missing/empty refresh is a malformed exchange — do NOT overwrite the
    // stored pair with a half-set (NULL refresh) state.
    if (typeof accessToken !== 'string' || !accessToken || typeof refreshToken !== 'string' || !refreshToken) {
      logger.error('Twitch token exchange returned incomplete tokens');
      return res.redirect(`${frontendUrl}?twitch_error=incomplete_tokens`);
    }
    // BUG-15: verify the grant actually carries the scopes core features need.
    const missing = missingScopes(tokenData.scope, REQUIRED_USER_SCOPES);
    if (missing.length > 0) {
      logger.warn(`Twitch OAuth: grant missing scopes [${missing.join(', ')}] for ${email}`);
      return res.redirect(`${frontendUrl}?twitch_error=missing_scopes&scopes=${encodeURIComponent(missing.join(' '))}`);
    }

    const userRes = await fetch('https://api.twitch.tv/helix/users', {
      headers: { 'Client-Id': clientId, 'Authorization': `Bearer ${accessToken}` },
    });
    if (!userRes.ok) return res.redirect(`${frontendUrl}?twitch_error=user_fetch_failed`);

    const userData: any = await userRes.json();
    const twitchUser = userData.data?.[0];
    if (!twitchUser) return res.redirect(`${frontendUrl}?twitch_error=no_user_data`);

    const oauthToken = `oauth:${accessToken}`;
    // BUG-08: require exactly one row updated — 0 means the account vanished
    // between exchange and write; treat as failure rather than silent success.
    // twitch_id — стабильная идентичность (не меняется при смене ника),
    // каноническая запись + алиас уходят в twitch_users (стадия A миграции).
    noteTwitchIdentity(String(twitchUser.id || ''), twitchUser.login, twitchUser.display_name);
    const upd = await db.query(
      `UPDATE users SET twitch_username=$1, twitch_oauth=$2, twitch_refresh=$3, twitch_id=$5,
                        twitch_auth_status='active', twitch_last_validated=NOW()
       WHERE email=$4`,
      [twitchUser.login, oauthToken, refreshToken, email,
       isValidTwitchId(String(twitchUser.id || '')) ? String(twitchUser.id) : null]);
    if (upd.rowCount !== 1) {
      logger.error(`Twitch OAuth: user row not updated (rowCount=${upd.rowCount}) for ${email}`);
      return res.redirect(`${frontendUrl}?twitch_error=account_not_found`);
    }

    logger.info(`Twitch OAuth connected: ${twitchUser.login} for ${email}`);

    const tm = (global as any).twitchManager;
    if (tm) {
      await tm.ensureUserConnection(email, twitchUser.login, oauthToken).catch(() => {});
      await tm.forceRejoinUserChannels(email).catch(() => {});
    }
    // Re-subscribe EventSub now that a (possibly newly-scoped) token exists
    const es = (global as any).eventSubManager;
    if (es) es.refresh().catch(() => {});

    res.redirect(`${frontendUrl}?twitch_connected=1&twitch_login=${encodeURIComponent(twitchUser.login)}`);
  } catch (err) {
    logger.error('Twitch OAuth callback error', err);
    res.redirect(`${frontendUrl}?twitch_error=callback_failed`);
  }
});

// ── Client login (implicit) — токен для стороннего клиента (Chatterino) ───────
// Implicit-флоу: response_type=token → access-токен приходит во ФРАГМЕНТ URL
// прямо в браузер пользователя (`/client_login#access_token=...`), на сервер НЕ
// попадает, в БД НЕ сохраняется, client_secret не нужен. Полный набор SCOPES.
// Требует, чтобы `${FRONTEND_URL}/client_login` был зарегистрирован как OAuth
// Redirect URL в консоли Twitch-приложения.
twitchOAuthRouter.get('/client-connect', (req: Request, res: Response) => {
  const clientId = process.env.TWITCH_CLIENT_ID;
  if (!clientId) return res.status(500).json({ error: 'TWITCH_CLIENT_ID not set' });
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: `${getFrontendUrl()}/client_login`,
    response_type: 'token',
    scope: SCOPES,
    force_verify: 'true',
  });
  res.redirect(`https://id.twitch.tv/oauth2/authorize?${params}`);
});

// ── Broadcaster connect (no site account required) ───────────────────────────

twitchOAuthRouter.get('/broadcaster-connect', (req: Request, res: Response) => {
  const clientId = process.env.TWITCH_CLIENT_ID;
  if (!clientId) return res.status(500).json({ error: 'TWITCH_CLIENT_ID not set' });

  const state = signState({ flow: 'broadcaster' });
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: getBroadcasterRedirectUri(req),
    response_type: 'code',
    scope: BROADCASTER_SCOPES,
    state,
    force_verify: 'true',
  });
  res.redirect(`https://id.twitch.tv/oauth2/authorize?${params}`);
});

// ── Followers share (moderators, no site account) ────────────────────────────
// Same redirect URL as the broadcaster flow (nothing new to register in the
// Twitch console); the signed state tells the callback which flow it is.
twitchOAuthRouter.get('/followers-connect', (req: Request, res: Response) => {
  const clientId = process.env.TWITCH_CLIENT_ID;
  if (!clientId) return res.status(500).json({ error: 'TWITCH_CLIENT_ID not set' });

  const state = signState({ flow: 'followers' });
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: getBroadcasterRedirectUri(req),
    response_type: 'code',
    scope: FOLLOWER_SCOPES,
    state,
    force_verify: 'true',
  });
  res.redirect(`https://id.twitch.tv/oauth2/authorize?${params}`);
});

async function followersCallback(req: Request, res: Response): Promise<void> {
  const { code, error } = req.query;
  const page = `${getFrontendUrl()}/followers`;
  if (error) { res.redirect(`${page}?error=${encodeURIComponent(String(error))}`); return; }
  if (!code) { res.redirect(`${page}?error=missing_code`); return; }
  try {
    const clientId = process.env.TWITCH_CLIENT_ID || '';
    const clientSecret = process.env.TWITCH_CLIENT_SECRET || '';
    if (!clientSecret) { res.redirect(`${page}?error=not_configured`); return; }

    const tokenRes = await fetch('https://id.twitch.tv/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        code: String(code),
        grant_type: 'authorization_code',
        redirect_uri: getBroadcasterRedirectUri(req),
      }),
    });
    if (!tokenRes.ok) {
      logger.error('Followers token exchange failed', await tokenRes.text());
      res.redirect(`${page}?error=token_exchange_failed`); return;
    }
    const tokenData: any = await tokenRes.json();
    const accessToken: string = tokenData.access_token;
    const refreshToken: string = tokenData.refresh_token;
    if (typeof accessToken !== 'string' || !accessToken || typeof refreshToken !== 'string' || !refreshToken) {
      logger.error('Followers token exchange returned incomplete tokens');
      res.redirect(`${page}?error=incomplete_tokens`); return;
    }
    const missing = missingScopes(tokenData.scope, REQUIRED_FOLLOWER_SCOPES);
    if (missing.length > 0) {
      logger.warn(`Followers OAuth: grant missing scopes [${missing.join(', ')}]`);
      res.redirect(`${page}?error=missing_scopes&scopes=${encodeURIComponent(missing.join(' '))}`); return;
    }

    const userRes = await fetch('https://api.twitch.tv/helix/users', {
      headers: { 'Client-Id': clientId, 'Authorization': `Bearer ${accessToken}` },
    });
    if (!userRes.ok) { res.redirect(`${page}?error=user_fetch_failed`); return; }
    const twitchUser = ((await userRes.json()) as any).data?.[0];
    if (!twitchUser) { res.redirect(`${page}?error=no_user_data`); return; }

    noteTwitchIdentity(String(twitchUser.id || ''), twitchUser.login, twitchUser.display_name);
    const up = await db.query(`
      INSERT INTO follower_tokens (twitch_login, twitch_id, access_token, refresh_token, auth_status, last_validated, updated_at)
      VALUES ($1, $2, $3, $4, 'active', NOW(), NOW())
      ON CONFLICT (twitch_login) DO UPDATE SET access_token=$3, refresh_token=$4, twitch_id=$2,
        auth_status='active', last_validated=NOW(), updated_at=NOW()
      RETURNING twitch_login
    `, [twitchUser.login, twitchUser.id, accessToken, refreshToken]);
    if (up.rowCount !== 1) {
      logger.error(`Followers OAuth: upsert wrote ${up.rowCount} rows for ${twitchUser.login}`);
      res.redirect(`${page}?error=persist_failed`); return;
    }

    let channels = 0;
    try { channels = await syncFollowerChannels(twitchUser.login, accessToken, String(twitchUser.id)); }
    catch (e: any) { logger.warn(`Followers OAuth: channel sync failed for ${twitchUser.login}: ${e?.message || e}`); }

    logger.info(`Followers OAuth connected: ${twitchUser.login} (${channels} channel(s))`);
    res.redirect(`${page}?success=1&login=${encodeURIComponent(twitchUser.login)}&channels=${channels}`);
  } catch (err) {
    logger.error('Followers OAuth callback error', err);
    res.redirect(`${page}?error=callback_failed`);
  }
}

twitchOAuthRouter.get('/broadcaster-callback', async (req: Request, res: Response) => {
  const { code, state, error } = req.query;
  const frontendUrl = getFrontendUrl();

  // The followers flow shares this redirect URL; its state says so.
  if (state && verifyState(String(state), 'followers')) {
    await followersCallback(req, res);
    return;
  }

  if (error) return res.redirect(`${frontendUrl}/broadcaster?error=${encodeURIComponent(String(error))}`);
  if (!code) return res.redirect(`${frontendUrl}/broadcaster?error=missing_code`);
  // BUG-09: the broadcaster callback previously ignored state entirely.
  if (!state || !verifyState(String(state), 'broadcaster')) {
    return res.redirect(`${frontendUrl}/broadcaster?error=invalid_state`);
  }

  try {
    const clientId = process.env.TWITCH_CLIENT_ID || '';
    const clientSecret = process.env.TWITCH_CLIENT_SECRET || '';
    if (!clientSecret) return res.redirect(`${frontendUrl}/broadcaster?error=not_configured`);

    const tokenRes = await fetch('https://id.twitch.tv/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        code: String(code),
        grant_type: 'authorization_code',
        redirect_uri: getBroadcasterRedirectUri(req),
      }),
    });

    if (!tokenRes.ok) {
      logger.error('Broadcaster token exchange failed', await tokenRes.text());
      return res.redirect(`${frontendUrl}/broadcaster?error=token_exchange_failed`);
    }

    const tokenData: any = await tokenRes.json();
    const accessToken: string = tokenData.access_token;
    const refreshToken: string = tokenData.refresh_token;
    // BUG-07: both tokens required; don't persist a NULL-refresh broadcaster row.
    if (typeof accessToken !== 'string' || !accessToken || typeof refreshToken !== 'string' || !refreshToken) {
      logger.error('Broadcaster token exchange returned incomplete tokens');
      return res.redirect(`${frontendUrl}/broadcaster?error=incomplete_tokens`);
    }
    // BUG-15: the whole point of this flow is channel:manage:broadcast.
    const missingBr = missingScopes(tokenData.scope, REQUIRED_BROADCASTER_SCOPES);
    if (missingBr.length > 0) {
      logger.warn(`Broadcaster OAuth: grant missing scopes [${missingBr.join(', ')}]`);
      return res.redirect(`${frontendUrl}/broadcaster?error=missing_scopes&scopes=${encodeURIComponent(missingBr.join(' '))}`);
    }

    const userRes = await fetch('https://api.twitch.tv/helix/users', {
      headers: { 'Client-Id': clientId, 'Authorization': `Bearer ${accessToken}` },
    });
    if (!userRes.ok) return res.redirect(`${frontendUrl}/broadcaster?error=user_fetch_failed`);

    const userData: any = await userRes.json();
    const twitchUser = userData.data?.[0];
    if (!twitchUser) return res.redirect(`${frontendUrl}/broadcaster?error=no_user_data`);

    // BUG-08: confirm the upsert actually wrote a row via RETURNING.
    noteTwitchIdentity(String(twitchUser.id || ''), twitchUser.login, twitchUser.display_name);
    const up = await db.query(`
      INSERT INTO broadcaster_tokens (twitch_login, twitch_id, access_token, refresh_token, auth_status, last_validated, updated_at)
      VALUES ($1, $2, $3, $4, 'active', NOW(), NOW())
      ON CONFLICT (twitch_login) DO UPDATE SET access_token=$3, refresh_token=$4, twitch_id=$2,
        auth_status='active', last_validated=NOW(), updated_at=NOW()
      RETURNING twitch_login
    `, [twitchUser.login, twitchUser.id, accessToken, refreshToken]);
    if (up.rowCount !== 1) {
      logger.error(`Broadcaster OAuth: upsert wrote ${up.rowCount} rows for ${twitchUser.login}`);
      return res.redirect(`${frontendUrl}/broadcaster?error=persist_failed`);
    }

    logger.info(`Broadcaster OAuth connected: ${twitchUser.login}`);
    res.redirect(`${frontendUrl}/broadcaster?success=1&login=${encodeURIComponent(twitchUser.login)}`);
  } catch (err) {
    logger.error('Broadcaster OAuth callback error', err);
    res.redirect(`${frontendUrl}/broadcaster?error=callback_failed`);
  }
});
