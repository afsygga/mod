import tmi from 'tmi.js';
import { WebSocketServer } from 'ws';
import { SpamEngine, defaultSettings } from '../spam-engine/SpamEngine';
import { db } from '../database/db';
import { broadcast } from '../websocket/wsHandler';
import { logger } from '../utils/logger';
import { TelegramBot } from '../telegram/TelegramBot';
import { refreshUserToken, refreshBroadcasterToken, getAppToken, validateAccessToken } from './twitchToken';
import { logModerationAction } from '../utils/modLog';
import { noteTwitchIdentity, isValidTwitchId } from '../utils/twitchIdentity';
import { getSuspicionSignal, getSuspicionRecord } from '../utils/suspicion';
import {
  recordChatReceived, recordChatAccepted, recordChatDropped, recordChatError,
  recordSpamDecision, recordModeration, recordAutomod, recordIrcReconnect,
  recordSuspicionBonus, jobStart, jobEnd,
} from '../utils/metrics';

interface UserConnection {
  email: string;
  username: string;          // bot username
  oauth: string;              // oauth:xxx
  client: tmi.Client | null;
  joinedChannels: Set<string>;
  connected: boolean;
}


interface ChannelState {
  name: string;
  /** Email of the user whose IRC client is currently joined to this channel. */
  primaryEmail: string | null;
  /** Legacy field for compat — kept in sync with primaryEmail */
  ownerEmail: string | null;
  engine: SpamEngine;
  status: 'connected' | 'connecting' | 'disconnected';
  autoMod: boolean;
}

export class TwitchManager {
  private connections: Map<string, UserConnection> = new Map(); // by email
  private channels: Map<string, ChannelState> = new Map();
  private wss: WebSocketServer;
  private globalSettings = { ...defaultSettings };
  // Fallback global bot from env (legacy mode)
  private globalClient: tmi.Client | null = null;
  private globalWasDisconnected = false; // for reconnect-vs-initial-connect metric
  // Guards the refresh-and-reconnect loop for user IRC auth failures
  private lastAuthReconnect: Map<string, number> = new Map();

  constructor(wss: WebSocketServer) {
    this.wss = wss;
    this.initGlobalClient();
  }

  private initGlobalClient() {
    const username = process.env.TWITCH_BOT_USERNAME;
    const oauth = process.env.TWITCH_BOT_OAUTH;
    if (!username || !oauth) {
      logger.info('No global bot credentials — per-user mode only');
      return;
    }
    this.globalClient = new tmi.Client({
      options: { debug: false },
      connection: { reconnect: true, secure: true, maxReconnectAttempts: Infinity },
      identity: { username, password: oauth },
      channels: [],
    });
    this.globalClient.on('message', (ch, us, msg, self) => this.handleMessage(null, ch, us, msg, self));
    this.globalClient.on('connected', () => {
      logger.info('Global Twitch IRC connected');
      if (this.globalWasDisconnected) { recordIrcReconnect('success'); this.globalWasDisconnected = false; }
      // The client was created with an empty channel list and joins dynamically,
      // so after a reconnect nothing is covered unless we explicitly rejoin.
      this.rejoinGlobalChannels().catch(err => logger.error('Global rejoin failed', err));
    });
    this.globalClient.on('disconnected', (reason) => {
      this.globalWasDisconnected = true;
      // tmi.js permanently disables its own reconnect on auth failures, so an
      // expired TWITCH_BOT_OAUTH kills the global bot for good. It's a static
      // env token with no refresh_token — we can't heal it here; log loudly so
      // it's obvious the env token must be regenerated. Per-user connections
      // (refreshable) keep ingestion alive in the meantime.
      if (/login|authentication|auth/i.test(reason || '')) {
        recordIrcReconnect('auth_error');
        logger.error(`Global IRC auth failed (${reason}) — TWITCH_BOT_OAUTH is expired/invalid and must be regenerated. Falling back to per-user connections.`);
      } else {
        logger.warn(`Global IRC disconnected: ${reason}`);
      }
    });
    this.globalClient.connect().catch(err => logger.error('Global Twitch connect error', err));
  }

  /**
   * Rejoin every channel the global bot is responsible for after a (re)connect.
   * Skips channels actively covered by a live user primary. On the very first
   * connect this.channels is still empty, so it no-ops and the startup join loop
   * handles initial coverage; on reconnects it restores everything.
   */
  private async rejoinGlobalChannels(): Promise<void> {
    if (!this.globalClient) return;
    for (const ch of this.getChannelNames()) {
      const state = this.channels.get(ch);
      if (state?.primaryEmail) {
        const conn = this.connections.get(state.primaryEmail);
        if (conn?.connected && conn.joinedChannels.has(ch)) continue; // live user primary covers it
      }
      try {
        await this.globalClient.join(ch);
        logger.info(`Global bot rejoined ${ch}`);
      } catch (err: any) {
        if (!/already/i.test(err?.message || '')) logger.warn(`Global rejoin ${ch} failed: ${err?.message}`);
      }
    }
  }

  /**
   * Ensure user has an IRC connection. If username/oauth changed, reconnect.
   */
  async ensureUserConnection(email: string, username: string, oauth: string): Promise<UserConnection | null> {
    const norm = oauth.startsWith('oauth:') ? oauth : `oauth:${oauth}`;
    const existing = this.connections.get(email);

    if (existing && existing.username === username.toLowerCase() && existing.oauth === norm) {
      return existing;
    }

    // Replace existing connection — remove listeners FIRST so a lingering or
    // auto-reconnecting old client can never double-process messages
    if (existing?.client) {
      try { existing.client.removeAllListeners(); } catch {}
      try { await existing.client.disconnect(); } catch {}
    }
    // Always invalidate moderator_id cache on any credential change
    this.invalidateModeratorCache(email);

    const conn: UserConnection = {
      email,
      username: username.toLowerCase(),
      oauth: norm,
      client: null,
      joinedChannels: new Set(),
      connected: false,
    };

    try {
      const client = new tmi.Client({
        options: { debug: false },
        // Same reason as the global client — auto-reconnect so a dropped socket
        // recovers; the 'connected' handler below re-joins this user's channels.
        connection: { reconnect: true, secure: true, maxReconnectAttempts: Infinity },
        identity: { username: conn.username, password: conn.oauth },
        channels: [],
      });
      client.on('message', (ch, us, msg, self) => this.handleMessage(email, ch, us, msg, self));
      client.on('connected', async () => {
        conn.connected = true;
        logger.info(`User IRC connected: ${email} (${conn.username})`);
        // Auto-rejoin all channels owned by this user
        try {
          const { rows } = await db.query('SELECT channel_name AS name FROM channel_subscribers WHERE user_email=$1', [email]);
          for (const row of rows) {
            try {
              await client.join(row.name);
              conn.joinedChannels.add(row.name);
              // Ensure state exists
              if (!this.channels.has(row.name)) {
                await this.joinChannel(row.name, email);
              } else {
                const state = this.channels.get(row.name)!;
                state.ownerEmail = email;
                state.status = 'connected';
              }
              if (this.globalClient && this.globalClient !== client) {
                try { await this.globalClient.part(row.name); } catch {}
              }
              logger.info(`Auto-rejoined ${row.name} for ${email}`);
            } catch (err: any) {
              // tmi.js rejects join() with a bare string, not an Error, so
              // err?.message is undefined — fall back to the raw value.
              logger.error(`Auto-rejoin ${row.name} failed: ${err?.message || err}`);
            }
          }
        } catch (err) {
          logger.error(`Auto-rejoin query failed for ${email}`, err);
        }
      });
      client.on('disconnected', (reason) => {
        conn.connected = false;
        logger.warn(`User IRC disconnected ${email}: ${reason}`);
        // Safety net: bring the global bot back into this user's channels so
        // chat coverage (spam detection) never goes blind while primary is down.
        if (this.globalClient) {
          for (const ch of conn.joinedChannels) {
            this.globalClient.join(ch).then(
              () => logger.info(`Global bot re-joined ${ch} (primary ${email} down)`),
              () => {}
            );
          }
        }
        // Auth failure means the token expired: tmi.js has now disabled its own
        // reconnect for this client, so refresh the token and rebuild the
        // connection. Guarded so a token that keeps getting rejected can't spin.
        if (/login|authentication|auth/i.test(reason || '')) {
          this.refreshAndReconnectUser(email).catch(() => {});
        }
      });
      await client.connect();
      conn.client = client;
      this.connections.set(email, conn);
      return conn;
    } catch (err: any) {
      logger.error(`Failed to connect IRC for ${email}: ${err?.message}`);
      return null;
    }
  }

  async removeUserConnection(email: string): Promise<void> {
    const c = this.connections.get(email);
    if (!c) return;
    try { await c.client?.disconnect(); } catch {}
    this.connections.delete(email);
  }

  private seenMsgIds = new Set<string>();

  private async handleMessage(ownerEmail: string | null, channelRaw: string, userstate: tmi.ChatUserstate, message: string, self: boolean) {
    recordChatReceived();
    if (self) { recordChatDropped('self'); return; }
    const channelName = channelRaw.replace('#', '');
    const username = userstate['display-name'] || userstate.username || 'unknown';
    // Стабильная идентичность: login изменяем, user-id — нет (стадия A, dual-write)
    const twitchUserId = isValidTwitchId(userstate['user-id']) ? (userstate['user-id'] as string) : null;
    const role = this.getRole(userstate);

    const state = this.channels.get(channelName);
    if (!state) { recordChatDropped('unknown_channel'); return; }

    // Routing — the primary IRC connection processes messages while it's alive;
    // if it's down, accept the global bot's copy so detection never goes blind.
    // The msg-id dedupe below prevents double-processing during overlaps.
    if (state.primaryEmail) {
      const primaryConn = this.connections.get(state.primaryEmail);
      const primaryAlive = !!primaryConn?.connected && primaryConn.joinedChannels.has(channelName);
      if (primaryAlive) {
        if (ownerEmail !== state.primaryEmail) { recordChatDropped('non_primary'); return; }
      } else {
        // Primary dead — accept global (null) or the primary itself if it races back
        if (ownerEmail !== null && ownerEmail !== state.primaryEmail) { recordChatDropped('non_primary'); return; }
      }
    } else {
      if (ownerEmail !== null) { recordChatDropped('non_primary'); return; }
    }

    // Hard dedupe by Twitch message id — protects against any duplicate source
    // (stale client that survived a reconnect, double listeners, etc.)
    const msgId = (userstate as any).id as string | undefined;
    if (msgId) {
      if (this.seenMsgIds.has(msgId)) { recordChatDropped('duplicate'); return; }
      this.seenMsgIds.add(msgId);
      if (this.seenMsgIds.size > 5000) {
        const it = this.seenMsgIds.values();
        for (let i = 0; i < 1000; i++) this.seenMsgIds.delete(it.next().value as string);
      }
    }

    // Passed routing + dedup — ingestion for this channel is alive.
    recordChatAccepted();

    // !g <game name> — set game/category (only for broadcaster or mods with OAuth)
    const GAME_ALIASES: Record<string, string> = {
      '!j': 'Just Chatting',
      '!cs': 'Counter-Strike',
      '!dota': 'Dota 2',
    };
    const alias = GAME_ALIASES[message.trim().toLowerCase()];
    if (alias && (userstate.mod || userstate.badges?.broadcaster)) {
      recordChatDropped('command');
      const cachedForCmd = await this.getCachedSettings();
      if (!cachedForCmd.setGameEnabled) return;
      this.setGame(channelName, alias, state.primaryEmail).then(r => {
        this.globalClient?.say(`#${channelName}`, r.message).catch(() => {});
      });
      return;
    }

    if (message.trim().startsWith('!g ') && (userstate.mod || userstate.badges?.broadcaster)) {
      recordChatDropped('command');
      const cachedForCmd = await this.getCachedSettings();
      if (!cachedForCmd.setGameEnabled) return;
      const gameName = message.trim().slice(3).trim();
      if (gameName) {
        this.setGame(channelName, gameName, state.primaryEmail).then(r => {
          this.globalClient?.say(`#${channelName}`, r.message).catch(() => {});
        });
      }
      return;
    }

    let analysis;
    try {
      // Метка Twitch читается из памяти (кэш suspicion) — на горячем пути
      // сообщения БД не трогается.
      analysis = state.engine.analyze(username, message, getSuspicionSignal(channelName, username));
      // Реальный исход: бонус применён только если движок его засчитал
      // (на чистом сообщении score=0 и надбавки нет).
      if ((analysis.suspicionBonus ?? 0) > 0) recordSuspicionBonus();
    } catch (err: any) {
      recordChatError();
      logger.error(`spam analyze error: ${err?.message || err}`);
      return;
    }

    // UI first, persistence last: broadcasts must never wait on the DB pool —
    // during a flood queued INSERTs delayed detection in the dashboard by seconds.
    broadcast(this.wss, {
      type: 'message', channel: channelName, username, message, role,
      score: analysis.score, reasons: analysis.reasons, ts: Date.now(),
    });

    const cachedSettings = await this.getCachedSettings();
    const roleIgnored = cachedSettings.ignoredRoles.includes(role);

    const threshold = state.engine.settings.detectThreshold;
    const autoMuteThreshold = state.engine.settings.autoMuteThreshold;

    // Hard content blocklist: force into the moderation queue regardless of
    // triggerAfterN / whitelist / ignored roles, but NEVER auto-action — a human
    // decides. The channel owner is exempt (never flag the broadcaster).
    const blocklistHit = !!analysis.blocklisted && role !== 'broadcaster';

    // Exactly one terminal spam decision per analyzed message.
    const isSpam = analysis.score >= threshold;
    const willAutomod = isSpam && analysis.score >= autoMuteThreshold && !analysis.whitelistedFlood
      && !analysis.blocklisted && !analysis.slowRepeat
      && cachedSettings.autoMode && state.autoMod !== false && !roleIgnored;
    recordSpamDecision(
      blocklistHit ? 'blocklist'
      : analysis.blocklisted ? 'role_ignored'        // blocklist hit on the exempt broadcaster
      : isSpam && roleIgnored ? 'role_ignored'
      : analysis.whitelistedFlood ? 'whitelist_suppressed'
      : analysis.slowRepeat && analysis.score >= autoMuteThreshold ? 'queued'
      : willAutomod ? 'automod'
      : isSpam ? 'queued'
      : 'clean'
    );

    // Blocklist hits skip the normal score/role gate entirely; everything else
    // still needs score >= threshold and a non-ignored role.
    const enqueue = blocklistHit
      || (!analysis.blocklisted && analysis.score >= threshold && !roleIgnored);
    if (enqueue) {
      const susRec = getSuspicionRecord(channelName, username);
      broadcast(this.wss, {
        type: 'queue_add', channel: channelName, username,
        score: analysis.score, reasons: analysis.reasons, lastMsg: message,
        suspicion: susRec && !susRec.cleared
          ? { status: susRec.lowTrustStatus, types: susRec.types, ban_evasion: susRec.banEvasion }
          : null,
      });

      // Telegram notifications — sent to ALL channel subscribers with TG enabled
      const tg = TelegramBot.get();
      if (tg) {
        tg.notifyQueueAdd({
          channel: channelName,
          username,
          message,
          score: analysis.score,
          reasons: analysis.reasons,
          ownerEmail: null, // unused now
        });
      }

      // Whitelisted-emote floods, blocklist hits and slow repeats go to the
      // queue but are never auto-muted — hype-moment emote triples are common
      // legit behavior, blocklist matches and "the same question once a
      // minute" are left for a human to confirm.
      if (analysis.score >= autoMuteThreshold && !analysis.whitelistedFlood && !analysis.blocklisted && !analysis.slowRepeat) {
        if (cachedSettings.autoMode && state.autoMod !== false) {
          await this.muteUser(channelName, username, cachedSettings.defaultMuteDuration, 'AUTO');
        }
      }
    }

    noteTwitchIdentity(twitchUserId, userstate.username, userstate['display-name']);

    db.query(
      'INSERT INTO messages (channel_name, username, message, spam_score, reasons, role, twitch_user_id) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [channelName, username, message, analysis.score, analysis.reasons, role, twitchUserId]
    ).catch(() => {});

    db.query(
      `INSERT INTO user_profiles (username, channel_name, message_count, spam_score, last_seen, twitch_user_id)
       VALUES ($1,$2,1,$3,NOW(),$4)
       ON CONFLICT (username, channel_name) DO UPDATE
       SET message_count = user_profiles.message_count + 1,
           spam_score = $3, last_seen = NOW(),
           twitch_user_id = COALESCE($4, user_profiles.twitch_user_id)`,
      [username, channelName, analysis.score, twitchUserId]
    ).catch(() => {});
  }

  private getRole(userstate: tmi.ChatUserstate): string {
    if (userstate.badges?.broadcaster) return 'Broadcaster';
    if (userstate.mod) return 'Mod';
    if (userstate.badges?.vip) return 'VIP';
    if (userstate.subscriber) return 'Sub';
    return 'Viewer';
  }

  /** Get list of subscriber emails for a channel */
  private async getSubscribers(channelName: string): Promise<string[]> {
    const { rows } = await db.query(
      'SELECT user_email FROM channel_subscribers WHERE channel_name=$1',
      [channelName]
    );
    return rows.map((r: any) => r.user_email);
  }

  /** Pick a subscriber that has valid IRC credentials to serve as primary connection */
  private async pickPrimarySubscriber(channelName: string): Promise<string | null> {
    const subs = await this.getSubscribers(channelName);
    for (const email of subs) {
      const { rows } = await db.query(
        'SELECT twitch_username, twitch_oauth FROM users WHERE email=$1 AND enabled=true',
        [email]
      );
      if (rows.length > 0 && rows[0].twitch_username && rows[0].twitch_oauth) {
        return email;
      }
    }
    return null;
  }

  async joinChannel(channelName: string, requestedBy?: string): Promise<void> {
    const existing = this.channels.get(channelName);

    // Pick best primary (whoever has IRC creds among subscribers)
    const primary = await this.pickPrimarySubscriber(channelName);

    if (existing) {
      // Channel already in state. Maybe rebind to primary if changed.
      if (primary && existing.primaryEmail !== primary) {
        await this.rebindChannelTo(channelName, primary);
      } else if (!primary && existing.primaryEmail) {
        // No subscriber with creds — fallback to global
        await this.rebindChannelTo(channelName, null);
      }
      return;
    }

    // First-time join
    const channelSettings = { ...this.globalSettings };
    // Сохранённый тумблер automod канала (аудит BE-04): раньше state всегда
    // стартовал autoMod:true, и выключенный в БД automod «включался» рестартом.
    let autoModFromDb = true;
    try {
      const { rows } = await db.query(
        'SELECT trigger_after_n, auto_mod FROM channels WHERE name=$1', [channelName]
      );
      if (rows.length > 0 && rows[0].trigger_after_n) {
        channelSettings.triggerAfterN = rows[0].trigger_after_n;
      }
      if (rows.length > 0) autoModFromDb = rows[0].auto_mod !== false;
      const wl = await db.query('SELECT phrase FROM channel_whitelist WHERE channel_name=$1', [channelName]);
      channelSettings.whitelistPhrases = wl.rows.map((r: any) => r.phrase);
      const bl = await db.query('SELECT phrase FROM channel_blocklist WHERE channel_name=$1', [channelName]);
      channelSettings.blocklistPhrases = bl.rows.map((r: any) => r.phrase);
      const la = await db.query('SELECT domain FROM channel_link_allowlist WHERE channel_name=$1', [channelName]);
      channelSettings.linkAllowlistDomains = la.rows.map((r: any) => r.domain);
    } catch {}

    const engine = new SpamEngine(channelSettings);
    const state: ChannelState = {
      name: channelName,
      primaryEmail: primary,
      ownerEmail: primary, // legacy alias
      engine, status: 'connecting', autoMod: autoModFromDb,
    };
    this.channels.set(channelName, state);

    let client: tmi.Client | null = null;
    if (primary) {
      const conn = await this.getOrLoadUserConnection(primary);
      client = conn?.client || null;
    }
    if (!client) {
      client = this.globalClient;
    }

    if (client) {
      // If the connected-event auto-rejoin already joined this channel, skip the IRC call
      const alreadyJoined = primary
        ? this.connections.get(primary)?.joinedChannels.has(channelName) ?? false
        : false;

      if (alreadyJoined) {
        state.status = 'connected';
        await this.updateChannelStatus(channelName, 'connected');
        broadcast(this.wss, { type: 'channel_status', channel: channelName, status: 'connected' });
        logger.info(`Already in channel: ${channelName} via ${primary}`);
      } else {
        try {
          await client.join(channelName);
          state.status = 'connected';
          if (primary) {
            const conn = this.connections.get(primary);
            conn?.joinedChannels.add(channelName);
            // Make sure global client doesn't double-process
            if (this.globalClient && this.globalClient !== client) {
              try { await this.globalClient.part(channelName); } catch {}
            }
          }
          await this.updateChannelStatus(channelName, 'connected');
          broadcast(this.wss, { type: 'channel_status', channel: channelName, status: 'connected' });
          logger.info(`Joined channel: ${channelName} via ${primary || 'global'}`);
        } catch (err: any) {
          // tmi.js throws if already in channel — treat that as success
          const alreadyErr = /already/i.test(err?.message || '');
          state.status = alreadyErr ? 'connected' : 'disconnected';
          await this.updateChannelStatus(channelName, state.status);
          broadcast(this.wss, { type: 'channel_status', channel: channelName, status: state.status });
          if (alreadyErr) {
            logger.info(`Already in channel (caught): ${channelName}`);
          } else {
            logger.error(`Failed to join ${channelName}: ${err?.message}`);
          }
        }
      }
    } else {
      state.status = 'disconnected';
      logger.warn(`No IRC client to join ${channelName}`);
    }
  }

  /** Switch which user's IRC client is sitting in a channel */
  private async rebindChannelTo(channelName: string, newPrimary: string | null): Promise<void> {
    const state = this.channels.get(channelName);
    if (!state) return;
    const old = state.primaryEmail;
    if (old === newPrimary) return;

    // Part old client
    if (old) {
      const oldConn = this.connections.get(old);
      if (oldConn?.client) {
        try { await oldConn.client.part(channelName); } catch {}
        oldConn.joinedChannels.delete(channelName);
      }
    } else {
      // Was on global
      if (this.globalClient) {
        try { await this.globalClient.part(channelName); } catch {}
      }
    }

    state.primaryEmail = newPrimary;
    state.ownerEmail = newPrimary;

    // Join new
    let client: tmi.Client | null = null;
    if (newPrimary) {
      const conn = await this.getOrLoadUserConnection(newPrimary);
      client = conn?.client || null;
    }
    if (!client) client = this.globalClient;
    if (client) {
      try {
        await client.join(channelName);
        if (newPrimary) {
          this.connections.get(newPrimary)?.joinedChannels.add(channelName);
        }
        state.status = 'connected';
        await this.updateChannelStatus(channelName, 'connected');
        broadcast(this.wss, { type: 'channel_status', channel: channelName, status: 'connected' });
        logger.info(`Rebound ${channelName} → ${newPrimary || 'global'}`);
      } catch (err: any) {
        state.status = 'disconnected';
        logger.error(`Rebind failed ${channelName}: ${err?.message}`);
      }
    }
  }

  /** Called when a subscriber leaves a channel — possibly need to rebind */
  async handleSubscriberLeft(channelName: string, email: string): Promise<void> {
    const state = this.channels.get(channelName);
    if (!state) return;
    if (state.primaryEmail === email) {
      const next = await this.pickPrimarySubscriber(channelName);
      await this.rebindChannelTo(channelName, next);
    }
  }

  async leaveChannel(channelName: string): Promise<void> {
    const state = this.channels.get(channelName);
    if (!state) return;
    // Leave from all clients to be safe — both owner's and global
    if (state.ownerEmail) {
      const conn = this.connections.get(state.ownerEmail);
      if (conn?.client) {
        try { await conn.client.part(channelName); } catch {}
        conn.joinedChannels.delete(channelName);
      }
    }
    if (this.globalClient) {
      try { await this.globalClient.part(channelName); } catch {}
    }
    this.channels.delete(channelName);
    await this.updateChannelStatus(channelName, 'disconnected');
    broadcast(this.wss, { type: 'channel_removed', channel: channelName });
  }

  private async getOrLoadUserConnection(email: string): Promise<UserConnection | null> {
    const existing = this.connections.get(email);
    if (existing?.connected) return existing;
    // Load credentials from DB
    const { rows } = await db.query('SELECT twitch_username, twitch_oauth FROM users WHERE email=$1', [email]);
    if (rows.length === 0 || !rows[0].twitch_username || !rows[0].twitch_oauth) return existing || null;
    return this.ensureUserConnection(email, rows[0].twitch_username, rows[0].twitch_oauth);
  }

  /**
   * Resolve which user's credentials to use for a Helix moderation action.
   * Priority: 1) actor (the person who clicked the button / wrote the TG command),
   *           2) channel's primary IRC subscriber, 3) global env bot.
   */
  private async resolveActorEmail(channelName: string, performedBy: string): Promise<string | null> {
    // Is performedBy a real user with twitch creds?
    if (performedBy && performedBy.includes('@')) {
      const { rows } = await db.query(
        'SELECT twitch_oauth FROM users WHERE email=$1 AND enabled=true',
        [performedBy]
      );
      const hasToken = rows.length > 0 && rows[0].twitch_oauth;
      logger.info(`resolveActorEmail: performedBy=${performedBy} hasToken=${!!hasToken}`);
      if (hasToken) return performedBy;
    }
    // Fallback to channel primary
    const state = this.channels.get(channelName);
    logger.info(`resolveActorEmail: fallback to primary=${state?.primaryEmail ?? 'none'}`);
    if (state?.primaryEmail) {
      const { rows } = await db.query(
        'SELECT twitch_oauth FROM users WHERE email=$1 AND enabled=true',
        [state.primaryEmail]
      );
      if (rows.length > 0 && rows[0].twitch_oauth) return state.primaryEmail;
    }
    // Fallback to global env
    logger.info(`resolveActorEmail: using global env bot`);
    return null;
  }

  /**
   * Get token for Helix API for a channel owner. Falls back to global env.
   */
  private async getHelixCredentials(ownerEmail: string | null): Promise<{ clientId: string; oauth: string }> {
    if (ownerEmail) {
      const { rows } = await db.query('SELECT twitch_oauth FROM users WHERE email=$1', [ownerEmail]);
      if (rows.length > 0 && rows[0].twitch_oauth) {
        return {
          clientId: process.env.TWITCH_CLIENT_ID || '',
          oauth: rows[0].twitch_oauth.replace('oauth:', ''),
        };
      }
    }
    return {
      clientId: process.env.TWITCH_CLIENT_ID || '',
      oauth: (process.env.TWITCH_BOT_OAUTH || '').replace('oauth:', ''),
    };
  }

  /**
   * Меняет категорию канала. Результат структурный, а не строка: `!g` берёт из
   * него `message` для ответа в чат, Steam-синхронизация — `ok`, чтобы понять,
   * применилась ли смена, и не двигать своё «последнее состояние» при провале.
   */
  /** PATCH /channels/:name/automod меняет БД — сюда же обновляем runtime,
   *  иначе до рестарта решения принимает старое значение (аудит BE-04). */
  setChannelAutoMod(channelName: string, enabled: boolean): void {
    const st = this.channels.get(channelName.toLowerCase());
    if (st) st.autoMod = !!enabled;
  }

  async setGame(
    channelName: string, gameName: string, ownerEmail: string | null
  ): Promise<{ ok: boolean; message: string; category?: string }> {
    try {
      const clientId = process.env.TWITCH_CLIENT_ID || '';
      // Search + id lookup use a reliable moderator token (refresh on 401).
      // Если актор не задан (Steam-синхронизация), берём primary канала, а не
      // падаем на глобальный env-токен: тот статичный и без refresh (§7), и его
      // протухание превращалось бы в «Игра не найдена» — сообщение, которое
      // уводит от настоящей причины.
      const searchOwner = ownerEmail
        ?? this.channels.get(channelName.toLowerCase())?.primaryEmail
        ?? null;
      let searchHeaders = await this.getHelixHeaders(searchOwner);
      const searchGame = async () => {
        // Fuzzy category search (handles "Counter-Strike", "Just Chatting", etc.)
        let r = await fetch(`https://api.twitch.tv/helix/search/categories?query=${encodeURIComponent(gameName)}&first=10`, { headers: searchHeaders });
        if (r.status === 401 && searchOwner) {
          const fresh = await refreshUserToken(searchOwner);
          if (fresh) { searchHeaders = { 'Client-Id': clientId, 'Authorization': `Bearer ${fresh}`, 'Content-Type': 'application/json' }; r = await fetch(`https://api.twitch.tv/helix/search/categories?query=${encodeURIComponent(gameName)}&first=10`, { headers: searchHeaders }); }
        }
        if (!r.ok) return null;
        const d: any = await r.json();
        const list: any[] = d.data || [];
        // Prefer exact (case-insensitive) match, else first result
        return list.find(g => g.name.toLowerCase() === gameName.toLowerCase()) || list[0] || null;
      };
      const game = await searchGame();
      if (!game) return { ok: false, message: `Игра не найдена: ${gameName}` };

      // broadcaster_id
      const { rows } = await db.query('SELECT twitch_id FROM twitch_user_meta WHERE username=$1', [channelName]);
      let broadcasterId: string = rows[0]?.twitch_id || '';
      if (!broadcasterId) {
        const ur = await fetch(`https://api.twitch.tv/helix/users?login=${channelName}`, { headers: searchHeaders });
        const ud: any = await ur.json();
        broadcasterId = ud.data?.[0]?.id || '';
      }
      if (!broadcasterId) return { ok: false, message: 'Не удалось найти broadcaster_id' };

      // Changing the category REQUIRES the broadcaster's OWN token with
      // channel:manage:broadcast (a moderator token can't do it). We collect
      // ALL viable credentials and try them in order:
      //   1. broadcaster_tokens — the dedicated /broadcaster flow.
      //   2. the streamer's normal site login token — the main Twitch login
      //      already requests channel:manage:broadcast, and the broadcaster's
      //      twitch_username IS the channel name, so a streamer who signed in
      //      via Twitch ONCE can change category with NO second authorization.
      // A dead broadcaster row (e.g. a day-one /broadcaster auth from before
      // refresh_token storage existed, or a reauthorization_required grant)
      // must NOT shadow a working login token — on 401/403 we fall through to
      // the next credential instead of giving up.
      type PatchCand = { token: string; refresh: () => Promise<string | null> };
      const candidates: PatchCand[] = [];

      const { rows: btRows } = await db.query(
        'SELECT access_token, auth_status FROM broadcaster_tokens WHERE twitch_login=$1', [channelName]
      );
      if (btRows[0]?.access_token && btRows[0]?.auth_status !== 'reauthorization_required') {
        candidates.push({ token: btRows[0].access_token, refresh: () => refreshBroadcasterToken(channelName) });
      }
      const { rows: ur } = await db.query(
        'SELECT email, twitch_oauth, twitch_auth_status FROM users WHERE LOWER(twitch_username)=LOWER($1)', [channelName]
      );
      if (ur[0]?.twitch_oauth && ur[0]?.twitch_auth_status !== 'reauthorization_required') {
        const brEmail = ur[0].email as string;
        candidates.push({ token: String(ur[0].twitch_oauth).replace(/^oauth:/, ''), refresh: () => refreshUserToken(brEmail) });
      }
      if (candidates.length === 0) {
        return { ok: false, message: `Категория не изменена: стримеру нужно войти на сайте через Twitch` };
      }

      const doPatch = async (tok: string): Promise<{ ok: boolean; status: number; message: string }> => {
        const r = await fetch(`https://api.twitch.tv/helix/channels?broadcaster_id=${broadcasterId}`, {
          method: 'PATCH',
          headers: { 'Client-Id': clientId, 'Authorization': `Bearer ${tok}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ game_id: game.id }),
        });
        if (r.ok) return { ok: true, status: r.status, message: '' };
        const err: any = await r.json().catch(() => ({}));
        return { ok: false, status: r.status, message: err?.message || String(r.status) };
      };

      let lastStatus = 0;
      let lastMsg = '';
      for (const cand of candidates) {
        let attempt = await doPatch(cand.token);
        if (attempt.status === 401) {
          // Confirmed-expired access → one refresh of the matching credentials
          const fresh = await cand.refresh();
          if (fresh) attempt = await doPatch(fresh);
        }
        if (attempt.ok) return { ok: true, message: `Категория изменена: ${game.name}`, category: game.name };
        lastStatus = attempt.status;
        lastMsg = attempt.message;
        // 401 (dead grant) / 403 (grant without the scope) → try next credential
      }
      if (lastStatus === 401 || lastStatus === 403) {
        return { ok: false, message: `Категория не изменена: перезайди на сайте через Twitch (нужны новые права)` };
      }
      return { ok: false, message: `Ошибка: ${lastMsg || lastStatus}` };
    } catch (err: any) {
      return { ok: false, message: `Ошибка: ${err?.message}` };
    }
  }

  async getHelixHeadersPublic(ownerEmail: string | null) {
    return this.getHelixHeaders(ownerEmail);
  }

  // ── Stream tracking ──────────────────────────────────────────────────────
  private streamPollerTimer: NodeJS.Timeout | null = null;

  /**
   * Poll Helix for live streams across all monitored channels, upsert live
   * sessions and close ended ones. Returns which channels just started/ended
   * so callers can broadcast live events.
   */
  /** Collect candidate Helix header sets (client-id + bearer) to try, in order. */
  private async getHelixCandidates(): Promise<Array<Record<string, string>>> {
    const clientId = process.env.TWITCH_CLIENT_ID || '';
    const out: Array<Record<string, string>> = [];
    const seen = new Set<string>();
    const add = (tok: string) => {
      const t = (tok || '').replace(/^oauth:/, '');
      if (t && !seen.has(t)) { seen.add(t); out.push({ 'Client-Id': clientId, 'Authorization': `Bearer ${t}` }); }
    };
    // 1. Any site user with a Twitch OAuth token
    const { rows: users } = await db.query("SELECT twitch_oauth FROM users WHERE twitch_oauth IS NOT NULL");
    for (const r of users) add(r.twitch_oauth);
    // 2. Broadcaster tokens
    const { rows: bt } = await db.query('SELECT access_token FROM broadcaster_tokens');
    for (const r of bt) add(r.access_token);
    // 3. Env bot token
    add(process.env.TWITCH_BOT_OAUTH || '');
    // 4. App access token — public endpoints like /streams accept it, it's
    // mintable at any time, so stream tracking survives even when every
    // user token above is dead
    const app = await getAppToken();
    if (app) add(app);
    return out;
  }

  async syncStreams(): Promise<{ started: string[]; ended: string[]; live: number; ok: boolean }> {
    // Poll every channel in the DB (not just IRC-joined ones) so tracking works
    // even if the bot's IRC connection is down. `ok` = a trustworthy live state
    // was obtained from Helix (a total Helix failure is NOT a successful live=0).
    const { rows: chRows } = await db.query('SELECT name FROM channels');
    const dbChannels = chRows.map((r: any) => r.name.toLowerCase());
    const channelNames = [...new Set([...dbChannels, ...this.getChannelNames().map(c => c.toLowerCase())])];
    if (channelNames.length === 0) return { started: [], ended: [], live: 0, ok: true };

    // Channels that currently have an open session (before this sync)
    const { rows: openBefore } = await db.query(
      'SELECT DISTINCT channel_name FROM stream_sessions WHERE ended_at IS NULL AND channel_name = ANY($1)',
      [channelNames]
    );
    const openBeforeSet = new Set<string>(openBefore.map((r: any) => r.channel_name));

    const q = channelNames.map((c: string) => `user_login=${encodeURIComponent(c)}`).join('&');
    const tryFetch = async (): Promise<{ live: any[] | null; err: string }> => {
      const candidates = await this.getHelixCandidates();
      let err = 'no token';
      for (const headers of candidates) {
        const ctrl = new AbortController();
        const to = setTimeout(() => ctrl.abort(), 10_000);
        try {
          const r = await fetch(`https://api.twitch.tv/helix/streams?${q}&first=100`, { headers, signal: ctrl.signal });
          if (r.ok) { const data: any = await r.json(); return { live: data.data || [], err: '' }; }
          err = `Helix ${r.status}`;
        } catch (e: any) { err = e?.message || 'fetch failed'; }
        finally { clearTimeout(to); }
      }
      return { live: null, err };
    };

    let { live: liveStreams, err: lastErr } = await tryFetch();
    // All tokens rejected → refresh every user token once and retry
    if (liveStreams === null) {
      const { rows: emails } = await db.query("SELECT email FROM users WHERE twitch_refresh IS NOT NULL");
      for (const r of emails) await refreshUserToken(r.email);
      ({ live: liveStreams, err: lastErr } = await tryFetch());
    }
    if (liveStreams === null) { logger.warn(`[streams] all Helix tokens failed: ${lastErr}`); return { started: [], ended: [], live: 0, ok: false }; }

    const liveChannels = new Set<string>(liveStreams.map((s: any) => s.user_login.toLowerCase()));

    // Категория ДО апсерта — нужна, чтобы поймать смену (апсерт её перезапишет).
    const { rows: prevRows } = await db.query(
      'SELECT twitch_stream_id, game FROM stream_sessions WHERE ended_at IS NULL AND channel_name = ANY($1) AND twitch_stream_id IS NOT NULL',
      [channelNames]
    );
    const prevGame = new Map<string, string | null>(prevRows.map((r: any) => [r.twitch_stream_id, r.game ?? null]));

    // Upsert live streams
    for (const stream of liveStreams) {
      const ch = stream.user_login.toLowerCase();
      const newGame = stream.game_name || null;
      const known = prevGame.has(stream.id);
      const { rows: upserted } = await db.query(`
        INSERT INTO stream_sessions (channel_name, started_at, title, game, peak_viewers, twitch_stream_id)
        VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (twitch_stream_id) WHERE twitch_stream_id IS NOT NULL DO UPDATE SET
          title = EXCLUDED.title,
          game = EXCLUDED.game,
          peak_viewers = GREATEST(stream_sessions.peak_viewers, EXCLUDED.peak_viewers),
          ended_at = NULL
        RETURNING id
      `, [ch, new Date(stream.started_at), stream.title || null, newGame, stream.viewer_count || 0, stream.id]);

      // Точка на таймлайне: стартовая категория для новой сессии, либо смена.
      const sessionId = upserted[0]?.id;
      const changed = !known || prevGame.get(stream.id) !== newGame;
      if (sessionId && changed) {
        // Метка времени: для новой сессии — начало стрима, для смены — сейчас
        // (разрешение = период поллера, 60с).
        const at = known ? new Date() : new Date(stream.started_at);
        // NOT EXISTS защищает от дубля подряд идущих одинаковых категорий
        // (рестарт бэкенда, повторный тик до апсерта).
        const ins = await db.query(`
          INSERT INTO stream_game_changes (session_id, channel_name, game, changed_at)
          SELECT $1, $2, $3, $4
          WHERE NOT EXISTS (
            SELECT 1 FROM stream_game_changes g
            WHERE g.session_id = $1 AND g.game IS NOT DISTINCT FROM $3::varchar
              AND g.changed_at = (SELECT MAX(changed_at) FROM stream_game_changes WHERE session_id = $1)
          )
        `, [sessionId, ch, newGame, at]).catch(() => ({ rowCount: 0 }));
        if ((ins.rowCount ?? 0) > 0 && known) {
          logger.info(`[streams] ${ch}: category → ${newGame || '—'}`);
          broadcast(this.wss, { type: 'game_change', channel: ch, game: newGame, ts: at.getTime() });
        }
      }
    }

    // Close sessions that are no longer live
    if (liveStreams.length === 0) {
      await db.query(`
        UPDATE stream_sessions SET ended_at = NOW()
        WHERE ended_at IS NULL AND channel_name = ANY($1)
      `, [channelNames]).catch(() => {});
    } else {
      await db.query(`
        UPDATE stream_sessions SET ended_at = NOW()
        WHERE ended_at IS NULL
          AND channel_name = ANY($1)
          AND (twitch_stream_id IS NULL OR twitch_stream_id NOT IN (${liveStreams.map((_: any, i: number) => `$${i + 2}`).join(',')}))
      `, [channelNames, ...liveStreams.map((s: any) => s.id)]).catch(() => {});
    }

    const started = [...liveChannels].filter(ch => !openBeforeSet.has(ch));
    const ended = [...openBeforeSet].filter(ch => !liveChannels.has(ch));
    logger.info(`[streams] sync: channels=${channelNames.length} [${channelNames.join(',')}] live=${liveStreams.length} [${[...liveChannels].join(',')}]`);
    return { started, ended, live: liveStreams.length, ok: true };
  }

  /**
   * Start the background stream poller. Uses setTimeout-recursion (never
   * overlaps) wrapped in try/catch/finally so a rejection can never become an
   * unhandled rejection and the loop always reschedules.
   */
  startStreamPoller(intervalMs = 60_000): void {
    if (this.streamPollerTimer) return;
    logger.info('[streams] poller started');
    const tick = async () => {
      const startedAt = jobStart('stream_poller');
      let result: 'success' | 'error' = 'error';
      try {
        const r = await this.syncStreams();
        result = r.ok ? 'success' : 'error';
        for (const ch of r.started) broadcast(this.wss, { type: 'stream_start', channel: ch, ts: Date.now() });
        for (const ch of r.ended) broadcast(this.wss, { type: 'stream_end', channel: ch, ts: Date.now() });
      } catch (err) {
        logger.error('stream poll error', err);
      } finally {
        jobEnd('stream_poller', result, startedAt);
        this.streamPollerTimer = setTimeout(tick, intervalMs);
      }
    };
    tick();
  }

  /**
   * Helix requires the Client-Id header to match the client the token was
   * issued for. Manually-entered tokens (e.g. chatterino) belong to a foreign
   * client id — resolve the token's own client id via oauth2/validate so those
   * tokens work too. Cached per token.
   */
  private tokenClientIdCache = new Map<string, string>();

  private async clientIdForToken(token: string): Promise<string> {
    const cached = this.tokenClientIdCache.get(token);
    if (cached) return cached;
    try {
      const r = await fetch('https://id.twitch.tv/oauth2/validate', {
        headers: { 'Authorization': `OAuth ${token}` },
      });
      if (r.ok) {
        const d: any = await r.json();
        if (d.client_id) {
          this.tokenClientIdCache.set(token, d.client_id);
          if (this.tokenClientIdCache.size > 200) this.tokenClientIdCache.clear();
          return d.client_id;
        }
      }
    } catch {}
    return process.env.TWITCH_CLIENT_ID || '';
  }

  private async getHelixHeaders(ownerEmail: string | null) {
    const { oauth } = await this.getHelixCredentials(ownerEmail);
    const clientId = await this.clientIdForToken(oauth);
    return {
      'Client-Id': clientId,
      'Authorization': `Bearer ${oauth}`,
      'Content-Type': 'application/json',
    };
  }

  private async getUserIds(logins: string[], ownerEmail: string | null): Promise<Record<string, string>> {
    const lowered = logins.map(l => l.toLowerCase());
    const query = lowered.map(l => `login=${l}`).join('&');
    let headers = await this.getHelixHeaders(ownerEmail);
    let res = await fetch(`https://api.twitch.tv/helix/users?${query}`, { headers });
    // Token expired → refresh and retry once
    if (res.status === 401 && ownerEmail) {
      const fresh = await refreshUserToken(ownerEmail);
      if (fresh) {
        headers = { 'Client-Id': process.env.TWITCH_CLIENT_ID || '', 'Authorization': `Bearer ${fresh}`, 'Content-Type': 'application/json' };
        res = await fetch(`https://api.twitch.tv/helix/users?${query}`, { headers });
      }
    }
    const data = await res.json() as any;
    if (!res.ok) {
      logger.error(`getUserIds failed ${res.status} for ${lowered.join(',')} owner=${ownerEmail}: ${JSON.stringify(data)}`);
    }
    const map: Record<string, string> = {};
    for (const u of (data?.data || [])) map[u.login] = u.id;
    if (Object.keys(map).length !== lowered.length) {
      logger.warn(`getUserIds: requested ${lowered.join(',')}, got ${Object.keys(map).join(',') || 'nothing'}`);
    }
    return map;
  }

  /**
   * Resolve the user_id of the OAuth token holder (i.e., the moderator).
   * Twitch /helix/users WITHOUT login params returns the user owning the token.
   * Cached per ownerEmail.
   */
  private moderatorIdCache: Map<string, string> = new Map();

  // ── Settings cache (avoids DB hit on every incoming message) ────────────
  private settingsCache = {
    ignoredRoles: [] as string[],
    autoMode: true,
    defaultMuteDuration: 60,
    setGameEnabled: false,
    lastFetched: 0,
  };
  private readonly SETTINGS_TTL = 10_000; // ms

  private settingsRefreshInFlight: Promise<void> | null = null;

  private async getCachedSettings() {
    if (Date.now() - this.settingsCache.lastFetched < this.SETTINGS_TTL) {
      return this.settingsCache;
    }
    // Stale-while-revalidate: an expired cache still has valid values, so serve
    // them and refresh in the background — the SELECT queues behind message
    // INSERTs during a flood and must not block the detection path. Only a
    // never-populated cache (startup / explicit invalidate) is worth awaiting.
    if (!this.settingsRefreshInFlight) {
      this.settingsRefreshInFlight = this.refreshSettingsCache()
        .finally(() => { this.settingsRefreshInFlight = null; });
    }
    if (this.settingsCache.lastFetched === 0) {
      await this.settingsRefreshInFlight;
    }
    return this.settingsCache;
  }

  private async refreshSettingsCache(): Promise<void> {
    try {
      const { rows } = await db.query(
        "SELECT key, value FROM settings WHERE key IN ('ignored_roles','auto_mode','default_mute_duration','set_game_enabled')"
      );
      for (const r of rows) {
        if (r.key === 'ignored_roles') {
          try { this.settingsCache.ignoredRoles = JSON.parse(r.value); } catch {}
        } else if (r.key === 'auto_mode') {
          this.settingsCache.autoMode = r.value === 'true';
        } else if (r.key === 'default_mute_duration') {
          this.settingsCache.defaultMuteDuration = parseInt(r.value) || 60;
        } else if (r.key === 'set_game_enabled') {
          this.settingsCache.setGameEnabled = r.value === 'true';
        }
      }
      this.settingsCache.lastFetched = Date.now();
    } catch {}
  }

  /** Invalidate settings cache — call after saving settings */
  invalidateSettingsCache(): void {
    this.settingsCache.lastFetched = 0;
  }

  /** Clear moderator_id cache for a user (call after credential change) */
  invalidateModeratorCache(ownerEmail: string | null): void {
    const key = ownerEmail || '__global__';
    this.moderatorIdCache.delete(key);
    logger.info(`Invalidated moderator_id cache for ${key}`);
  }

  private async getModeratorId(ownerEmail: string | null): Promise<string | null> {
    const cacheKey = ownerEmail || '__global__';
    const cached = this.moderatorIdCache.get(cacheKey);
    if (cached) return cached;
    try {
      let headers = await this.getHelixHeaders(ownerEmail);
      let res = await fetch('https://api.twitch.tv/helix/users', { headers });
      if (res.status === 401 && ownerEmail) {
        const fresh = await refreshUserToken(ownerEmail);
        if (fresh) {
          headers = { 'Client-Id': process.env.TWITCH_CLIENT_ID || '', 'Authorization': `Bearer ${fresh}`, 'Content-Type': 'application/json' };
          res = await fetch('https://api.twitch.tv/helix/users', { headers });
        }
      }
      const data = await res.json() as any;
      const id = data.data?.[0]?.id;
      if (id) {
        this.moderatorIdCache.set(cacheKey, id);
        logger.info(`Resolved moderator_id=${id} for ${cacheKey}`);
        return id;
      }
      logger.error(`Could not resolve moderator_id for ${cacheKey}: ${JSON.stringify(data)}`);
      return null;
    } catch (err: any) {
      logger.error(`getModeratorId error: ${err?.message}`);
      return null;
    }
  }

  /** Candidate fallback actors when the requester's own token can't moderate. */
  private actorFallbacks(channelName: string, tried: string | null): (string | null)[] {
    const out: (string | null)[] = [];
    const primary = this.channels.get(channelName)?.primaryEmail ?? null;
    if (primary && primary !== tried) out.push(primary);
    if (tried !== null) out.push(null); // global env bot
    return out;
  }

  /**
   * Execute a Helix ban/timeout as the given actor. Returns true on success.
   * Handles stale moderator_id retry; token refresh happens inside
   * getUserIds/getModeratorId. duration omitted → permanent ban.
   */
  private async execHelixBan(
    channelLower: string, userLower: string, actorEmail: string | null,
    opts: { duration?: number; reason?: string }
  ): Promise<boolean> {
    try {
      const ids = await this.getUserIds([channelLower, userLower], actorEmail);
      const broadcasterId = ids[channelLower];
      const targetId = ids[userLower];
      let moderatorId = await this.getModeratorId(actorEmail);
      if (!broadcasterId || !targetId || !moderatorId) {
        logger.warn(`execHelixBan: unresolved ids actor=${actorEmail ?? 'global'} broadcaster=${broadcasterId} target=${targetId} moderator=${moderatorId}`);
        return false;
      }
      const data: any = { user_id: targetId };
      if (opts.duration) data.duration = opts.duration;
      if (opts.reason) data.reason = opts.reason;
      const payload = JSON.stringify({ data });
      const url = () => `https://api.twitch.tv/helix/moderation/bans?broadcaster_id=${broadcasterId}&moderator_id=${moderatorId}`;
      const headers = await this.getHelixHeaders(actorEmail);
      let res = await fetch(url(), { method: 'POST', headers, body: payload });
      if (res.status === 401) {
        const txt = await res.text();
        if (/moderator_id/i.test(txt)) {
          this.invalidateModeratorCache(actorEmail);
          moderatorId = await this.getModeratorId(actorEmail);
          if (moderatorId) res = await fetch(url(), { method: 'POST', headers, body: payload });
        } else {
          logger.warn(`execHelixBan 401 actor=${actorEmail ?? 'global'}: ${txt}`);
          return false;
        }
      }
      if (!res.ok) {
        logger.warn(`execHelixBan ${res.status} actor=${actorEmail ?? 'global'}: ${await res.text().catch(() => '')}`);
        return false;
      }
      return true;
    } catch (err: any) {
      logger.error(`execHelixBan threw actor=${actorEmail ?? 'global'}: ${err?.message}`);
      return false;
    }
  }

  async muteUser(channelName: string, username: string, durationSeconds: number, performedBy: string, skipReason = false, customReason?: string): Promise<void> {
    const channelLower = channelName.toLowerCase();
    const userLower = username.toLowerCase();
    // Resolve which user's credentials to use — performedBy if they have creds,
    // otherwise channel primary, otherwise global env bot.
    const actorEmail = await this.resolveActorEmail(channelName, performedBy);

    let reason = '';
    if (customReason) {
      reason = customReason;
    } else if (!skipReason) {
      try {
        const { rows } = await db.query('SELECT mute_reason FROM users WHERE email=$1', [performedBy]);
        if (rows.length > 0 && rows[0].mute_reason && rows[0].mute_reason.trim()) reason = rows[0].mute_reason.trim();
      } catch {}
    }

    let twitchResult: 'success' | 'fallback_success' | 'error' = 'error';
    try {
      const ok = await this.execHelixBan(channelLower, userLower, actorEmail, { duration: durationSeconds, reason });
      if (ok) {
        twitchResult = 'success';
        logger.info(`Timed out ${username} in ${channelName} for ${durationSeconds}s`);
      } else {
        // Fallback: retry with channel primary, then global bot — the mute must land
        for (const fb of this.actorFallbacks(channelName, actorEmail)) {
          if (await this.execHelixBan(channelLower, userLower, fb, { duration: durationSeconds, reason })) {
            twitchResult = 'fallback_success';
            logger.warn(`Mute for ${username} in ${channelName} executed via fallback actor=${fb ?? 'global'} (requested by ${performedBy})`);
            break;
          }
        }
      }
    } catch (err: any) {
      logger.error(`muteUser error: ${err?.message}`);
    }
    // Automod origin is inferred from the AUTO actor for this UI metric.
    (performedBy === 'AUTO' ? recordAutomod : recordModeration)('timeout', twitchResult);

    // Only the primary (first) mute of an incident bumps the user's mute_count
    // and broadcasts; pile-on mutes within 5s are logged as secondary (counted
    // in per-mod stats only), later repeats are skipped.
    const r = await logModerationAction({
      channel: channelName, username, action: 'MUTED', performedBy, durationSeconds,
    });
    if (r === 'primary') {
      await db.query(
        'UPDATE user_profiles SET mute_count = mute_count + 1 WHERE username=$1 AND channel_name=$2',
        [username, channelName]
      ).catch(() => {});
      broadcast(this.wss, { type: 'user_muted', channel: channelName, username, duration: durationSeconds });
    }
  }

  async banUser(channelName: string, username: string, performedBy: string, skipReason = false, customReason?: string): Promise<void> {
    const channelLower = channelName.toLowerCase();
    const userLower = username.toLowerCase();
    const actorEmail = await this.resolveActorEmail(channelName, performedBy);

    let reason = '';
    if (customReason) {
      reason = customReason;
    } else if (!skipReason) {
      try {
        const { rows } = await db.query('SELECT mute_reason FROM users WHERE email=$1', [performedBy]);
        if (rows.length > 0 && rows[0].mute_reason && rows[0].mute_reason.trim()) reason = rows[0].mute_reason.trim();
      } catch {}
    }

    let twitchResult: 'success' | 'fallback_success' | 'error' = 'error';
    try {
      const ok = await this.execHelixBan(channelLower, userLower, actorEmail, { reason });
      if (ok) {
        twitchResult = 'success';
        logger.info(`Banned ${username} in ${channelName}`);
      } else {
        for (const fb of this.actorFallbacks(channelName, actorEmail)) {
          if (await this.execHelixBan(channelLower, userLower, fb, { reason })) {
            twitchResult = 'fallback_success';
            logger.warn(`Ban for ${username} in ${channelName} executed via fallback actor=${fb ?? 'global'} (requested by ${performedBy})`);
            break;
          }
        }
      }
    } catch (err: any) {
      logger.error(`banUser error: ${err?.message}`);
    }
    recordModeration('ban', twitchResult);

    const r = await logModerationAction({
      channel: channelName, username, action: 'BANNED', performedBy,
    });
    if (r === 'primary') broadcast(this.wss, { type: 'user_banned', channel: channelName, username });
  }

  async unbanUser(channelName: string, username: string, performedBy: string): Promise<void> {
    const channelLower = channelName.toLowerCase();
    const userLower = username.toLowerCase();
    const actorEmail = await this.resolveActorEmail(channelName, performedBy);
    let twitchResult: 'success' | 'error' = 'error';
    try {
      const ids = await this.getUserIds([channelLower, userLower], actorEmail);
      const broadcasterId = ids[channelLower];
      const targetId = ids[userLower];
      const moderatorId = await this.getModeratorId(actorEmail);
      if (broadcasterId && targetId && moderatorId) {
        const headers = await this.getHelixHeaders(actorEmail);
        const res = await fetch(
          `https://api.twitch.tv/helix/moderation/bans?broadcaster_id=${broadcasterId}&moderator_id=${moderatorId}&user_id=${targetId}`,
          { method: 'DELETE', headers }
        );
        if (res.ok) twitchResult = 'success';
        else logger.error(`Helix unban failed ${res.status}: ${await res.text()}`);
      }
    } catch (err: any) {
      logger.error(`unbanUser error: ${err?.message}`);
    }
    recordModeration('unban', twitchResult);
    await logModerationAction({ channel: channelName, username, action: 'UNBANNED', performedBy });
  }

  async clearChat(channelName: string, performedBy: string = 'SYSTEM'): Promise<void> {
    const channelLower = channelName.toLowerCase();
    const actorEmail = await this.resolveActorEmail(channelName, performedBy);
    try {
      const ids = await this.getUserIds([channelLower], actorEmail);
      const broadcasterId = ids[channelLower];
      const moderatorId = await this.getModeratorId(actorEmail);
      if (broadcasterId && moderatorId) {
        const headers = await this.getHelixHeaders(actorEmail);
        const res = await fetch(
          `https://api.twitch.tv/helix/moderation/chat?broadcaster_id=${broadcasterId}&moderator_id=${moderatorId}`,
          { method: 'DELETE', headers }
        );
        if (!res.ok) logger.error(`Helix clearChat failed ${res.status}: ${await res.text()}`);
      }
    } catch (err: any) {
      logger.error(`clearChat error: ${err?.message}`);
    }
  }

  async setSlowMode(channelName: string, seconds: number, performedBy: string = 'SYSTEM'): Promise<void> {
    const channelLower = channelName.toLowerCase();
    const actorEmail = await this.resolveActorEmail(channelName, performedBy);
    try {
      const ids = await this.getUserIds([channelLower], actorEmail);
      const broadcasterId = ids[channelLower];
      const moderatorId = await this.getModeratorId(actorEmail);
      if (broadcasterId && moderatorId) {
        const body = seconds > 0
          ? { slow_mode: true, slow_mode_wait_time: seconds }
          : { slow_mode: false };
        const headers = await this.getHelixHeaders(actorEmail);
        const res = await fetch(
          `https://api.twitch.tv/helix/chat/settings?broadcaster_id=${broadcasterId}&moderator_id=${moderatorId}`,
          { method: 'PATCH', headers, body: JSON.stringify(body) }
        );
        if (!res.ok) logger.error(`Slow mode failed ${res.status}: ${await res.text()}`);
      }
    } catch (err: any) {
      logger.error(`setSlowMode error: ${err?.message}`);
    }
  }

  updateGlobalSettings(settings: Partial<typeof defaultSettings>): void {
    this.globalSettings = { ...this.globalSettings, ...settings };
    this.channels.forEach(state => state.engine.updateSettings(settings));
  }

  /** Update per-channel trigger threshold without rejoining */
  updateChannelTrigger(channelName: string, triggerAfterN: number): void {
    const state = this.channels.get(channelName);
    if (state) state.engine.updateSettings({ triggerAfterN });
  }

  /** Reload whitelist phrases for a channel from DB */
  async reloadWhitelist(channelName: string): Promise<void> {
    const state = this.channels.get(channelName);
    if (!state) return;
    try {
      const { rows } = await db.query('SELECT phrase FROM channel_whitelist WHERE channel_name=$1', [channelName]);
      state.engine.updateSettings({ whitelistPhrases: rows.map((r: any) => r.phrase) });
    } catch (err) {
      logger.error('reloadWhitelist error', err);
    }
  }

  /** Reload blocklist phrases for a channel from DB */
  async reloadBlocklist(channelName: string): Promise<void> {
    const state = this.channels.get(channelName);
    if (!state) return;
    try {
      const { rows } = await db.query('SELECT phrase FROM channel_blocklist WHERE channel_name=$1', [channelName]);
      state.engine.updateSettings({ blocklistPhrases: rows.map((r: any) => r.phrase) });
    } catch (err) {
      logger.error('reloadBlocklist error', err);
    }
  }

  /** Reload trusted link domains for a channel from DB */
  async reloadLinkAllowlist(channelName: string): Promise<void> {
    const state = this.channels.get(channelName);
    if (!state) return;
    try {
      const { rows } = await db.query('SELECT domain FROM channel_link_allowlist WHERE channel_name=$1', [channelName]);
      state.engine.updateSettings({ linkAllowlistDomains: rows.map((r: any) => r.domain) });
    } catch (err) {
      logger.error('reloadLinkAllowlist error', err);
    }
  }

  /** Force re-join all owned channels for a user (after credentials change) */
  async forceRejoinUserChannels(email: string): Promise<void> {
    const conn = await this.getOrLoadUserConnection(email);
    if (!conn?.client) {
      logger.warn(`forceRejoinUserChannels: no client for ${email}`);
      return;
    }
    const { rows } = await db.query(
      'SELECT channel_name AS name FROM channel_subscribers WHERE user_email=$1',
      [email]
    );
    for (const row of rows) {
      const channelName = row.name;
      // Make this user the primary if channel is in state
      if (this.channels.has(channelName)) {
        await this.rebindChannelTo(channelName, email);
      } else {
        await this.joinChannel(channelName);
      }
    }
  }


  /**
   * Re-establish IRC connections for every user with stored Twitch creds.
   * On a cold start only the global bot connects; without this, per-user
   * primary coverage (and mod-action attribution) stays gone after a restart
   * until each user logs in again. Tokens are refreshed first: IRC validates
   * the token only at connect time, and a stale one fails "Login
   * authentication failed", after which tmi.js disables reconnect for good.
   */
  async restoreUserConnections(): Promise<void> {
    let rows: any[] = [];
    try {
      ({ rows } = await db.query(
        `SELECT DISTINCT cs.user_email AS email, u.twitch_username, u.twitch_refresh
         FROM channel_subscribers cs
         JOIN users u ON u.email = cs.user_email
         WHERE u.twitch_username IS NOT NULL AND u.twitch_oauth IS NOT NULL`
      ));
    } catch (err) {
      logger.error('restoreUserConnections query failed', err);
      return;
    }
    let ok = 0;
    for (const r of rows) {
      try {
        // BUG-11: validate the stored access first; only refresh if it's
        // actually expired (confirmed 401). A restart with a still-valid token
        // must not mint a new one (churns toward Twitch's 50-token limit).
        const { rows: u } = await db.query('SELECT twitch_oauth FROM users WHERE email=$1', [r.email]);
        let oauth: string | null = u[0]?.twitch_oauth || null;
        const raw = oauth ? String(oauth).replace(/^oauth:/, '') : '';
        const v = raw ? await validateAccessToken(raw) : 'invalid_401';
        if (v !== 'valid' && r.twitch_refresh) {
          // Expired (or unknown) + we have a refresh token → refresh reactively.
          // A temporary validate error leaves the pair intact; refreshUserToken
          // itself no-ops on a known-invalid grant.
          const fresh = await refreshUserToken(r.email);
          if (fresh) oauth = `oauth:${fresh}`;
        }
        if (!oauth) continue;
        await this.ensureUserConnection(r.email, r.twitch_username, oauth);
        await this.forceRejoinUserChannels(r.email);
        ok++;
      } catch (err: any) {
        logger.error(`restoreUserConnections: ${r.email} failed: ${err?.message}`);
      }
    }
    logger.info(`[irc] restored ${ok}/${rows.length} user connection(s)`);
  }

  /**
   * Refresh a user's Twitch token and rebuild their IRC connection after an
   * auth-failure disconnect. Rate-limited per user so a token that keeps being
   * rejected (revoked grant, missing chat scope) can't spin a reconnect loop.
   */
  private async refreshAndReconnectUser(email: string): Promise<void> {
    const now = Date.now();
    if (now - (this.lastAuthReconnect.get(email) || 0) < 300_000) return; // 5-min guard
    this.lastAuthReconnect.set(email, now);

    const fresh = await refreshUserToken(email);
    if (!fresh) {
      logger.warn(`[irc] ${email}: token refresh failed — user must re-authorize via OAuth`);
      return;
    }
    try {
      const { rows } = await db.query('SELECT twitch_username FROM users WHERE email=$1', [email]);
      if (!rows[0]?.twitch_username) return;
      await this.ensureUserConnection(email, rows[0].twitch_username, `oauth:${fresh}`);
      await this.forceRejoinUserChannels(email);
      logger.info(`[irc] ${email}: reconnected with refreshed token`);
    } catch (err: any) {
      logger.error(`[irc] ${email}: reconnect after refresh failed: ${err?.message}`);
    }
  }

  isConnected(): boolean {
    return this.globalClient?.readyState() === 'OPEN' || this.connections.size > 0;
  }

  /** Live IRC health for the admin System Health page. */
  getHealth() {
    return {
      globalBot: {
        configured: !!this.globalClient,
        state: this.globalClient ? this.globalClient.readyState() : 'none', // OPEN|CONNECTING|CLOSING|CLOSED|none
      },
      userConnections: [...this.connections.values()].map(c => ({
        email: c.email,
        username: c.username,
        connected: c.connected,
        channels: [...c.joinedChannels],
      })),
      channels: this.getChannelNames().map(name => ({ name, status: this.getChannelStatus(name) })),
    };
  }

  getChannelNames(): string[] {
    return [...this.channels.keys()];
  }

  getChannelStatus(name: string): string {
    return this.channels.get(name)?.status || 'disconnected';
  }

  private async updateChannelStatus(name: string, status: string): Promise<void> {
    await db.query(
      'UPDATE channels SET status=$1, updated_at=NOW() WHERE name=$2',
      [status, name]
    ).catch(() => {});
  }
}
