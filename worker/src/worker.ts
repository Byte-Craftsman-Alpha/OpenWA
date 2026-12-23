import { createHmac, randomUUID } from 'crypto';
import * as http from 'http';
import * as os from 'os';
import { Pool, type PoolConfig } from 'pg';
import * as qrcode from 'qrcode';
import pino from 'pino';
import type * as BaileysLib from '@whiskeysockets/baileys';
import type {
  AuthenticationCreds,
  AuthenticationState,
  SignalDataTypeMap,
  WAMessage,
  WASocket,
} from '@whiskeysockets/baileys';

// ---- Config & Postgres Helpers ----

const WORKER_ID = process.env.WORKER_ID?.trim() || `worker-${os.hostname()}-${process.pid}`;
const POLL_INTERVAL_MS = Math.max(500, Number(process.env.WORKER_POLL_INTERVAL_MS || '2000'));
const HEARTBEAT_INTERVAL_MS = Math.max(5000, Number(process.env.WORKER_HEARTBEAT_INTERVAL_MS || '15000'));
const HEALTH_PORT = Number(process.env.WORKER_HEALTH_PORT || '8080');
const SCHEMA = (() => {
  const raw = process.env.POSTGRES_SCHEMA?.trim() || 'public';
  if (!/^[a-z_][a-z0-9_]*$/.test(raw)) {
    throw new Error(`Invalid POSTGRES_SCHEMA: ${JSON.stringify(raw)}`);
  }
  return raw;
})();

const T_AUTH = `"${SCHEMA}"."openwa_baileys_auth"`;
const T_COMMANDS = `"${SCHEMA}"."openwa_worker_commands"`;
const T_HEARTBEATS = `"${SCHEMA}"."openwa_worker_heartbeats"`;
const T_SESSIONS = `"${SCHEMA}"."sessions"`;
const T_MESSAGES = `"${SCHEMA}"."messages"`;
const T_WEBHOOKS = `"${SCHEMA}"."webhooks"`;

const logger = pino({ level: process.env.LOG_LEVEL?.trim() || 'info' });

function isSupabaseHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower.endsWith('.supabase.co') || lower.endsWith('.supabase.com') || lower.includes('.pooler.supabase.com');
}

function buildPoolConfig(): PoolConfig {
  const urlStr = process.env.DATABASE_URL?.trim() || process.env.POSTGRES_URL?.trim() || process.env.SUPABASE_DB_URL?.trim();
  if (urlStr) {
    const parsed = new URL(urlStr);
    const sslmode = parsed.searchParams.get('sslmode')?.trim().toLowerCase();
    const useSsl =
      process.env.DATABASE_SSL === 'true' ||
      (process.env.DATABASE_SSL !== 'false' && (sslmode !== 'disable' && (Boolean(sslmode) || isSupabaseHost(parsed.hostname))));
    const rejectUnauthorized =
      process.env.DATABASE_SSL_REJECT_UNAUTHORIZED === 'true' ||
      (process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false' && sslmode === 'verify-full');
    return {
      host: parsed.hostname,
      port: Number(parsed.port || '5432'),
      user: decodeURIComponent(parsed.username || ''),
      password: decodeURIComponent(parsed.password || ''),
      database: decodeURIComponent(parsed.pathname.replace(/^\/+/, '')) || 'postgres',
      ssl: useSsl ? { rejectUnauthorized } : false,
      max: Number(process.env.DATABASE_POOL_SIZE || '2'),
      idleTimeoutMillis: Number(process.env.DATABASE_IDLE_TIMEOUT_MS || '5000'),
      connectionTimeoutMillis: 10_000,
    };
  }

  return {
    host: process.env.DATABASE_HOST?.trim() || 'localhost',
    port: Number(process.env.DATABASE_PORT?.trim() || '5432'),
    user: process.env.DATABASE_USERNAME?.trim() || undefined,
    password: process.env.DATABASE_PASSWORD,
    database: process.env.DATABASE_NAME?.trim() || 'postgres',
    ssl:
      process.env.DATABASE_SSL === 'true'
        ? { rejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false' }
        : false,
    max: Number(process.env.DATABASE_POOL_SIZE || '2'),
    idleTimeoutMillis: Number(process.env.DATABASE_IDLE_TIMEOUT_MS || '5000'),
    connectionTimeoutMillis: 10_000,
  };
}

const hasDbConfig = Boolean(
  process.env.DATABASE_URL?.trim() ||
    process.env.POSTGRES_URL?.trim() ||
    process.env.SUPABASE_DB_URL?.trim() ||
    process.env.DATABASE_HOST?.trim(),
);
const pool = new Pool(buildPoolConfig());
let baileysPromise: Promise<typeof BaileysLib> | null = null;
function loadBaileys(): Promise<typeof BaileysLib> {
  if (!baileysPromise) {
    // Dynamic import keeps CommonJS compilation compatible with ESM-only @whiskeysockets/baileys v7.
    baileysPromise = (new Function('return import("@whiskeysockets/baileys")')() as Promise<typeof BaileysLib>);
  }
  return baileysPromise;
}

// ---- Schema bootstrap ----

async function ensureTables(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ${T_AUTH} (
      session_id TEXT NOT NULL,
      key_type   TEXT NOT NULL,
      key_id     TEXT NOT NULL,
      data       TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (session_id, key_type, key_id)
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ${T_COMMANDS} (
      id           UUID PRIMARY KEY,
      session_id   TEXT,
      type         TEXT NOT NULL,
      payload      JSONB NOT NULL DEFAULT '{}'::jsonb,
      status       TEXT NOT NULL DEFAULT 'pending',
      result       JSONB,
      error        TEXT,
      worker_id    TEXT,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      started_at   TIMESTAMPTZ,
      completed_at TIMESTAMPTZ
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS "IDX_openwa_worker_commands_status_created"
    ON ${T_COMMANDS} (status, created_at)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ${T_HEARTBEATS} (
      worker_id       TEXT PRIMARY KEY,
      status          TEXT NOT NULL,
      active_sessions JSONB NOT NULL DEFAULT '[]'::jsonb,
      uptime_sec      INTEGER NOT NULL DEFAULT 0,
      memory_mb       INTEGER NOT NULL DEFAULT 0,
      updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

// ---- Postgres Baileys Auth State (shared with API) ----

async function usePgAuth(
  sessionId: string,
  lib: typeof BaileysLib,
): Promise<{ state: AuthenticationState; saveCreds: () => Promise<void> }> {
  const { BufferJSON, proto, initAuthCreds } = lib;
  const credsRes = await pool.query<{ data: string }>(
    `SELECT data FROM ${T_AUTH} WHERE session_id = $1 AND key_type = 'creds' AND key_id = 'default'`,
    [sessionId],
  );
  const creds: AuthenticationCreds =
    credsRes.rows.length > 0
      ? (JSON.parse(credsRes.rows[0].data, BufferJSON.reviver) as AuthenticationCreds)
      : initAuthCreds();

  const saveCreds = async (): Promise<void> => {
    await pool.query(
      `INSERT INTO ${T_AUTH} (session_id, key_type, key_id, data, updated_at)
       VALUES ($1, 'creds', 'default', $2, NOW())
       ON CONFLICT (session_id, key_type, key_id)
       DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      [sessionId, JSON.stringify(creds, BufferJSON.replacer)],
    );
  };

  const state: AuthenticationState = {
    creds,
    keys: {
      get: async <T extends keyof SignalDataTypeMap>(
        type: T,
        ids: string[],
      ): Promise<{ [id: string]: SignalDataTypeMap[T] }> => {
        const result: { [id: string]: SignalDataTypeMap[T] } = {};
        if (ids.length === 0) return result;
        const res = await pool.query<{ key_id: string; data: string }>(
          `SELECT key_id, data FROM ${T_AUTH} WHERE session_id = $1 AND key_type = $2 AND key_id = ANY($3::text[])`,
          [sessionId, type, ids],
        );
        for (const row of res.rows) {
          let value = JSON.parse(row.data, BufferJSON.reviver) as unknown;
          if (type === 'app-state-sync-key' && value) {
            value = proto.Message.AppStateSyncKeyData.fromObject(value);
          }
          result[row.key_id] = value as SignalDataTypeMap[T];
        }
        return result;
      },
      set: async (data): Promise<void> => {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          for (const category of Object.keys(data) as Array<keyof SignalDataTypeMap>) {
            const entries = data[category];
            if (!entries) continue;
            for (const [id, value] of Object.entries(entries)) {
              if (value === undefined || value === null) {
                await client.query(`DELETE FROM ${T_AUTH} WHERE session_id = $1 AND key_type = $2 AND key_id = $3`, [
                  sessionId,
                  category,
                  id,
                ]);
              } else {
                await client.query(
                  `INSERT INTO ${T_AUTH} (session_id, key_type, key_id, data, updated_at)
                   VALUES ($1, $2, $3, $4, NOW())
                   ON CONFLICT (session_id, key_type, key_id)
                   DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
                  [sessionId, category, id, JSON.stringify(value, BufferJSON.replacer)],
                );
              }
            }
          }
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw err;
        } finally {
          client.release();
        }
      },
    },
  };

  return { state, saveCreds };
}

async function clearPgAuth(sessionId: string): Promise<void> {
  await pool.query(`DELETE FROM ${T_AUTH} WHERE session_id = $1`, [sessionId]);
}

// ---- Session Manager ----

interface ManagedSession {
  sessionId: string;
  sock: WASocket;
  status: 'initializing' | 'qr_ready' | 'ready' | 'disconnected';
  qrDataUrl: string | null;
  phone: string | null;
  pushName: string | null;
  intentionalClose: boolean;
}

const sessions = new Map<string, ManagedSession>();
let shuttingDown = false;
let lastPollAt = new Date().toISOString();

function normalizeJid(input: string): string {
  const trimmed = input.trim();
  if (trimmed.toLowerCase().endsWith('@c.us')) {
    return `${trimmed.slice(0, -5)}@s.whatsapp.net`;
  }
  if (trimmed.includes('@')) return trimmed;
  const digits = trimmed.replace(/\D+/g, '');
  if (!digits) throw new Error(`Invalid recipient JID/phone: ${input}`);
  return `${digits}@s.whatsapp.net`;
}

function toNeutralJid(jid: string): string {
  return jid.replace(/@s\.whatsapp\.net$/i, '@c.us');
}

function extractMessageText(msg: WAMessage): string {
  const m = msg.message;
  if (!m) return '';
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    ''
  );
}

async function updateSessionRow(
  sessionId: string,
  fields: {
    status: string;
    phone?: string | null;
    pushName?: string | null;
    connectedAt?: Date | null;
    lastActiveAt?: Date;
    qrDataUrl?: string | null;
  },
): Promise<void> {
  try {
    const sets: string[] = ['"status" = $2', '"nodeId" = $3', '"updatedAt" = NOW()'];
    const vals: unknown[] = [sessionId, fields.status, WORKER_ID];
    let idx = 4;

    if (fields.phone !== undefined) {
      sets.push(`"phone" = $${idx++}`);
      vals.push(fields.phone);
    }
    if (fields.pushName !== undefined) {
      sets.push(`"pushName" = $${idx++}`);
      vals.push(fields.pushName);
    }
    if (fields.connectedAt !== undefined) {
      sets.push(`"connectedAt" = $${idx++}`);
      vals.push(fields.connectedAt);
    }
    if (fields.lastActiveAt !== undefined) {
      sets.push(`"lastActiveAt" = $${idx++}`);
      vals.push(fields.lastActiveAt);
    }
    if (fields.status === 'disconnected') {
      sets.push(`"claimedAt" = NULL`, `"leaseExpiresAt" = NULL`);
    } else {
      sets.push(`"claimedAt" = COALESCE("claimedAt", NOW())`, `"leaseExpiresAt" = NOW() + INTERVAL '2 minutes'`);
    }
    if (fields.qrDataUrl !== undefined) {
      sets.push(`"config" = jsonb_set(COALESCE("config"::jsonb, '{}'::jsonb), '{lastQr}', to_jsonb($${idx++}::text))`);
      vals.push(fields.qrDataUrl ?? '');
    }

    await pool.query(`UPDATE ${T_SESSIONS} SET ${sets.join(', ')} WHERE "id" = $1`, vals);
  } catch (err) {
    logger.warn({ sessionId, err: String(err) }, 'Could not update OpenWA sessions table');
  }
}

async function persistMessageRow(params: {
  sessionId: string;
  waMessageId: string;
  chatId: string;
  from: string;
  to: string;
  body: string;
  type: string;
  direction: 'incoming' | 'outgoing';
  timestamp: number;
  status: string;
  chatName?: string | null;
  metadata?: Record<string, unknown>;
}): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO ${T_MESSAGES} (
         "id", "sessionId", "waMessageId", "chatId", "chatName", "from", "to",
         "body", "type", "direction", "timestamp", "metadata", "status", "createdAt"
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW())
       ON CONFLICT ("sessionId", "waMessageId") DO NOTHING`,
      [
        randomUUID(),
        params.sessionId,
        params.waMessageId,
        params.chatId,
        params.chatName ?? null,
        params.from,
        params.to,
        params.body,
        params.type,
        params.direction,
        params.timestamp,
        JSON.stringify(params.metadata ?? {}),
        params.status,
      ],
    );
  } catch (err) {
    logger.warn({ sessionId: params.sessionId, err: String(err) }, 'Could not persist message row');
  }
}

function parseStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((x): x is string => typeof x === 'string');
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) return parsed.filter((x): x is string => typeof x === 'string');
    } catch {
      return raw
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
    }
  }
  return [];
}

function parseHeaderMap(raw: unknown): Record<string, string> {
  let obj: unknown = raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      obj = JSON.parse(raw) as unknown;
    } catch {
      return {};
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const lower = k.toLowerCase();
    // Never let custom headers override system identity/signature/content headers.
    if (lower === 'content-type' || lower.startsWith('x-openwa-') || lower === 'user-agent') continue;
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

async function deliverWebhookWithRetry(
  wh: { id: string; url: string; secret: string | null; headers: unknown; retryCount: number | null },
  event: string,
  body: string,
  idempotencyKey: string,
  deliveryId: string,
): Promise<void> {
  const customHeaders = parseHeaderMap(wh.headers);
  const maxRetries = Math.min(Math.max(Number(wh.retryCount ?? 0), 0), 3);

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const headers: Record<string, string> = {
      ...customHeaders,
      'Content-Type': 'application/json',
      'X-OpenWA-Event': event,
      'X-OpenWA-Idempotency-Key': idempotencyKey,
      'X-OpenWA-Delivery-Id': deliveryId,
      'X-OpenWA-Retry-Count': String(attempt),
    };
    if (wh.secret) {
      const sig = createHmac('sha256', wh.secret).update(body).digest('hex');
      headers['X-OpenWA-Signature'] = `sha256=${sig}`;
    }

    try {
      const resp = await fetch(wh.url, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(10_000),
      });
      await pool
        .query(`UPDATE ${T_WEBHOOKS} SET "lastTriggeredAt" = NOW() WHERE "id" = $1`, [wh.id])
        .catch(() => undefined);
      if (resp.ok) return;
      logger.warn({ webhookId: wh.id, status: resp.status, event, attempt }, 'Webhook returned non-2xx');
      if (resp.status < 500 || attempt === maxRetries) return;
    } catch (err) {
      logger.warn({ webhookId: wh.id, event, attempt, err: String(err) }, 'Webhook dispatch failed');
      if (attempt === maxRetries) return;
    }
    await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
  }
}

async function dispatchWebhooks(sessionId: string, event: string, data: Record<string, unknown>): Promise<void> {
  try {
    const res = await pool.query<{
      id: string;
      url: string;
      events: unknown;
      secret: string | null;
      headers: unknown;
      retryCount: number | null;
    }>(
      `SELECT "id", "url", "events", "secret", "headers", "retryCount" FROM ${T_WEBHOOKS} WHERE "sessionId" = $1 AND "active" = true`,
      [sessionId],
    );

    for (const wh of res.rows) {
      const events = parseStringArray(wh.events);
      if (!events.includes(event) && !events.includes('*')) continue;
      const deliveryId = randomUUID();
      const idempotencyKey = `${sessionId}:${event}:${String(data.id || deliveryId)}`;
      const body = JSON.stringify({
        event,
        sessionId,
        timestamp: new Date().toISOString(),
        deliveryId,
        idempotencyKey,
        data,
      });
      void deliverWebhookWithRetry(wh, event, body, idempotencyKey, deliveryId);
    }
  } catch (err) {
    logger.warn({ sessionId, event, err: String(err) }, 'Webhook lookup failed');
  }
}

async function startSession(sessionId: string): Promise<ManagedSession> {
  const existing = sessions.get(sessionId);
  if (existing && (existing.status === 'ready' || existing.status === 'qr_ready' || existing.status === 'initializing')) {
    return existing;
  }

  const lib = await loadBaileys();
  const { makeWASocket, fetchLatestBaileysVersion, DisconnectReason } = lib;
  const { state, saveCreds } = await usePgAuth(sessionId, lib);
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));

  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: 'silent' }) as unknown as Parameters<typeof makeWASocket>[0]['logger'],
    browser: [process.env.BAILEYS_BROWSER_NAME?.trim() || 'Ubuntu', 'Chrome', '120.0.0'],
    printQRInTerminal: false,
  });

  const managed: ManagedSession = {
    sessionId,
    sock,
    status: 'initializing',
    qrDataUrl: null,
    phone: null,
    pushName: null,
    intentionalClose: false,
  };
  sessions.set(sessionId, managed);
  await updateSessionRow(sessionId, { status: 'initializing', qrDataUrl: '' });

  sock.ev.on('creds.update', () => {
    saveCreds().catch(err => logger.error({ sessionId, err: String(err) }, 'Failed to save Baileys creds'));
  });

  sock.ev.on('connection.update', async update => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      try {
        const dataUrl = await qrcode.toDataURL(qr);
        managed.status = 'qr_ready';
        managed.qrDataUrl = dataUrl;
        await updateSessionRow(sessionId, { status: 'qr_ready', qrDataUrl: dataUrl });
        await dispatchWebhooks(sessionId, 'session.qr', { qr: dataUrl });
        logger.info({ sessionId }, 'QR code ready');
      } catch (err) {
        logger.warn({ sessionId, err: String(err) }, 'Failed to render QR data URL');
      }
    }

    if (connection === 'open') {
      const rawId = sock.user?.id || '';
      const phone = rawId.split('@')[0]?.split(':')[0] || null;
      const pushName = sock.user?.name || null;
      managed.status = 'ready';
      managed.qrDataUrl = null;
      managed.phone = phone;
      managed.pushName = pushName;
      await updateSessionRow(sessionId, {
        status: 'ready',
        phone,
        pushName,
        connectedAt: new Date(),
        lastActiveAt: new Date(),
        qrDataUrl: '',
      });
      await dispatchWebhooks(sessionId, 'session.ready', { phone, pushName });
      logger.info({ sessionId, phone }, 'WhatsApp session connected');
    }

    if (connection === 'close') {
      const statusCode = (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
      const loggedOut = statusCode === DisconnectReason.loggedOut;
      managed.status = 'disconnected';
      if (sessions.get(sessionId) === managed) {
        sessions.delete(sessionId);
      }

      if (loggedOut) {
        await clearPgAuth(sessionId).catch(() => undefined);
        await updateSessionRow(sessionId, { status: 'disconnected', qrDataUrl: '' });
        await dispatchWebhooks(sessionId, 'session.disconnected', { reason: 'logged_out' });
        logger.warn({ sessionId }, 'Session logged out; cleared auth state');
      } else if (shuttingDown) {
        // Keep session status intact across daemon shutdown (9 PM auto-stop, manual Worker OFF, or deploy restart)
        // so the next daemon boot automatically reconnects without manual intervention.
        logger.info({ sessionId }, 'Daemon shutting down; preserving session status for auto-resume');
      } else if (!managed.intentionalClose) {
        await updateSessionRow(sessionId, { status: 'initializing' });
        logger.info({ sessionId, statusCode }, 'Session closed unexpectedly; reconnecting in 5s');
        setTimeout(() => {
          if (!shuttingDown && !sessions.has(sessionId)) {
            startSession(sessionId).catch(err => logger.error({ sessionId, err: String(err) }, 'Reconnect failed'));
          }
        }, 5000).unref();
      } else {
        await updateSessionRow(sessionId, { status: 'disconnected' });
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' && type !== 'append') return;
    for (const msg of messages) {
      const key = msg.key;
      if (!key?.id || !key.remoteJid) continue;
      const fromMe = Boolean(key.fromMe);
      const chatId = key.remoteJid;
      const body = extractMessageText(msg);
      const ts = Number(msg.messageTimestamp || Math.floor(Date.now() / 1000));
      const selfJid = sock.user?.id || managed.phone || 'me';

      await persistMessageRow({
        sessionId,
        waMessageId: key.id,
        chatId,
        from: fromMe ? selfJid : key.participant || chatId,
        to: fromMe ? chatId : selfJid,
        body,
        type: msg.message?.imageMessage
          ? 'image'
          : msg.message?.videoMessage
            ? 'video'
            : msg.message?.audioMessage
              ? 'audio'
              : msg.message?.documentMessage
                ? 'document'
                : 'text',
        direction: fromMe ? 'outgoing' : 'incoming',
        timestamp: ts,
        status: fromMe ? 'sent' : 'delivered',
        chatName: msg.pushName || null,
      });

      if (!fromMe && type === 'notify') {
        const neutralChatId = toNeutralJid(chatId);
        const neutralFrom = toNeutralJid(key.participant || chatId);
        await dispatchWebhooks(sessionId, 'message.received', {
          id: key.id,
          chatId: neutralChatId,
          from: neutralFrom,
          pushName: msg.pushName || null,
          body,
          timestamp: ts,
        });
      }
    }
  });

  return managed;
}

async function stopSession(sessionId: string): Promise<void> {
  const managed = sessions.get(sessionId);
  if (managed) {
    managed.intentionalClose = true;
    managed.sock.end(undefined);
    sessions.delete(sessionId);
  }
  await updateSessionRow(sessionId, { status: 'disconnected', qrDataUrl: '' });
}

async function logoutSession(sessionId: string): Promise<void> {
  const managed = sessions.get(sessionId);
  if (managed) {
    managed.intentionalClose = true;
    await managed.sock.logout().catch(() => undefined);
    sessions.delete(sessionId);
  }
  await clearPgAuth(sessionId);
  await updateSessionRow(sessionId, { status: 'disconnected', qrDataUrl: '' });
}

// ---- Command Execution ----

interface CommandRow {
  id: string;
  session_id: string | null;
  type: string;
  payload: Record<string, unknown>;
}

async function executeCommand(cmd: CommandRow): Promise<Record<string, unknown>> {
  const p = cmd.payload ?? {};
  switch (cmd.type) {
    case 'ping':
      return {
        ok: true,
        workerId: WORKER_ID,
        activeSessions: [...sessions.values()].map(s => ({
          sessionId: s.sessionId,
          status: s.status,
          phone: s.phone,
        })),
        timestamp: new Date().toISOString(),
      };

    case 'start_session': {
      const sessionId = cmd.session_id || String(p.sessionId || '');
      if (!sessionId) throw new Error('sessionId is required');
      const s = await startSession(sessionId);
      return { sessionId, status: s.status, qrDataUrl: s.qrDataUrl, phone: s.phone };
    }

    case 'get_qr': {
      const sessionId = cmd.session_id || String(p.sessionId || '');
      if (!sessionId) throw new Error('sessionId is required');
      const s = sessions.get(sessionId);
      if (!s) throw new Error(`Session ${sessionId} is not active on worker`);
      return { sessionId, status: s.status, qrDataUrl: s.qrDataUrl, phone: s.phone };
    }

    case 'stop_session': {
      const sessionId = cmd.session_id || String(p.sessionId || '');
      if (!sessionId) throw new Error('sessionId is required');
      await stopSession(sessionId);
      return { sessionId, status: 'disconnected' };
    }

    case 'logout_session': {
      const sessionId = cmd.session_id || String(p.sessionId || '');
      if (!sessionId) throw new Error('sessionId is required');
      await logoutSession(sessionId);
      return { sessionId, status: 'logged_out' };
    }

    case 'request_pairing_code': {
      const sessionId = cmd.session_id || String(p.sessionId || '');
      const phone = String(p.phone || '').replace(/\D+/g, '');
      if (!sessionId || !phone) throw new Error('sessionId and phone are required');
      const s = await startSession(sessionId);
      const code = await s.sock.requestPairingCode(phone);
      return { sessionId, phone, pairingCode: code };
    }

    case 'send_text': {
      const sessionId = cmd.session_id || String(p.sessionId || '');
      const to = normalizeJid(String(p.to || p.chatId || ''));
      const text = String(p.text || p.body || '');
      if (!sessionId || !text) throw new Error('sessionId and text are required');
      const s = sessions.get(sessionId);
      if (!s || s.status !== 'ready') throw new Error(`Session ${sessionId} is not ready`);
      const sent = await s.sock.sendMessage(to, { text });
      const waMessageId = sent?.key?.id || randomUUID();
      const timestamp = Math.floor(Date.now() / 1000);
      await persistMessageRow({
        sessionId,
        waMessageId,
        chatId: to,
        from: s.sock.user?.id || s.phone || 'me',
        to,
        body: text,
        type: 'text',
        direction: 'outgoing',
        timestamp,
        status: 'sent',
      });
      await updateSessionRow(sessionId, { status: 'ready', lastActiveAt: new Date() });
      const neutralTo = toNeutralJid(to);
      await dispatchWebhooks(sessionId, 'message.sent', {
        id: waMessageId,
        chatId: neutralTo,
        to: neutralTo,
        body: text,
        type: 'text',
        timestamp,
      });
      return { id: waMessageId, to: neutralTo, status: 'sent', timestamp };
    }

    case 'send_media': {
      const sessionId = cmd.session_id || String(p.sessionId || '');
      const to = normalizeJid(String(p.to || p.chatId || ''));
      const mediaType = String(p.mediaType || 'image');
      const url = typeof p.url === 'string' ? p.url : undefined;
      const base64 = typeof p.base64 === 'string' ? p.base64 : undefined;
      const caption = typeof p.caption === 'string' ? p.caption : undefined;
      const mimetype = typeof p.mimetype === 'string' ? p.mimetype : undefined;
      const fileName = typeof p.fileName === 'string' ? p.fileName : undefined;
      if (!sessionId || (!url && !base64)) throw new Error('sessionId and url or base64 are required');
      const s = sessions.get(sessionId);
      if (!s || s.status !== 'ready') throw new Error(`Session ${sessionId} is not ready`);

      const source = base64 ? Buffer.from(base64, 'base64') : { url: url! };
      let content: Record<string, unknown>;
      if (mediaType === 'video') content = { video: source, caption, mimetype };
      else if (mediaType === 'audio') content = { audio: source, mimetype: mimetype || 'audio/mp4', ptt: Boolean(p.ptt) };
      else if (mediaType === 'document') {
        let resolvedName = fileName;
        if (!resolvedName && url) {
          try {
            const rawBase = new URL(url).pathname.split('/').pop();
            if (rawBase) resolvedName = decodeURIComponent(rawBase).replace(/[/\\]/g, '_');
          } catch {
            /* keep default */
          }
        }
        content = {
          document: source,
          caption,
          mimetype: mimetype || 'application/octet-stream',
          fileName: resolvedName || 'file',
        };
      }
      else content = { image: source, caption, mimetype };

      const sent = await s.sock.sendMessage(to, content as Parameters<WASocket['sendMessage']>[1]);
      const waMessageId = sent?.key?.id || randomUUID();
      const timestamp = Math.floor(Date.now() / 1000);
      await persistMessageRow({
        sessionId,
        waMessageId,
        chatId: to,
        from: s.sock.user?.id || s.phone || 'me',
        to,
        body: caption || '',
        type: mediaType,
        direction: 'outgoing',
        timestamp,
        status: 'sent',
      });
      await updateSessionRow(sessionId, { status: 'ready', lastActiveAt: new Date() });
      const neutralTo = toNeutralJid(to);
      await dispatchWebhooks(sessionId, 'message.sent', {
        id: waMessageId,
        chatId: neutralTo,
        to: neutralTo,
        body: caption || '',
        type: mediaType,
        timestamp,
      });
      return { id: waMessageId, to: neutralTo, status: 'sent', mediaType, timestamp };
    }

    case 'check_number': {
      const sessionId = cmd.session_id || String(p.sessionId || '');
      const raw = String(p.number || '').replace(/\D+/g, '');
      if (!sessionId || !raw) throw new Error('sessionId and number are required');
      const s = sessions.get(sessionId);
      if (!s || s.status !== 'ready') throw new Error(`Session ${sessionId} is not ready`);
      const results = await s.sock.onWhatsApp(raw);
      const entry = (Array.isArray(results) ? results[0] : undefined) as
        | { exists?: boolean; jid?: string; lid?: unknown }
        | undefined;
      if (!entry || !entry.exists) {
        return { exists: false, whatsappId: null, jid: null, lid: null };
      }
      const jid = String(entry.jid || '');
      const lid = typeof entry.lid === 'string' && entry.lid ? entry.lid : null;
      return { exists: true, whatsappId: toNeutralJid(jid), jid, lid };
    }

    case 'get_contact_lid': {
      const sessionId = cmd.session_id || String(p.sessionId || '');
      const raw = String(p.number || '').replace(/\D+/g, '');
      if (!sessionId || !raw) throw new Error('sessionId and number are required');
      const s = sessions.get(sessionId);
      if (!s || s.status !== 'ready') throw new Error(`Session ${sessionId} is not ready`);
      const results = await s.sock.onWhatsApp(raw);
      const entry = (Array.isArray(results) ? results[0] : undefined) as
        | { exists?: boolean; jid?: string; lid?: unknown }
        | undefined;
      let lid = entry && typeof entry.lid === 'string' && entry.lid ? entry.lid : null;
      if (!lid) {
        try {
          const lidRepo = (
            s.sock as unknown as {
              signalRepository?: { lidMapping?: { getLIDForPN?: (pn: string) => Promise<string | null | undefined> } };
            }
          ).signalRepository?.lidMapping;
          const mapped = await lidRepo?.getLIDForPN?.(entry?.jid || `${raw}@s.whatsapp.net`);
          if (typeof mapped === 'string' && mapped) lid = mapped;
        } catch {
          /* ignore */
        }
      }
      return { lid };
    }

    case 'get_profile_picture': {
      const sessionId = cmd.session_id || String(p.sessionId || '');
      const contactId = String(p.contactId || '');
      if (!sessionId || !contactId) throw new Error('sessionId and contactId are required');
      const s = sessions.get(sessionId);
      if (!s || s.status !== 'ready') throw new Error(`Session ${sessionId} is not ready`);
      const jid = normalizeJid(contactId);
      try {
        const url = await s.sock.profilePictureUrl(jid, 'image');
        return { url: url || null };
      } catch {
        return { url: null };
      }
    }

    case 'get_groups': {
      const sessionId = cmd.session_id || String(p.sessionId || '');
      if (!sessionId) throw new Error('sessionId is required');
      const s = sessions.get(sessionId);
      if (!s || s.status !== 'ready') throw new Error(`Session ${sessionId} is not ready`);
      const groupMap = await s.sock.groupFetchAllParticipating();
      const groups = Object.values(groupMap || {}).map(g => ({
        id: g.id,
        name: g.subject || g.id,
        participantsCount: Array.isArray(g.participants) ? g.participants.length : undefined,
        linkedParentJID: (g as unknown as { linkedParent?: string | null }).linkedParent ?? null,
      }));
      return { groups };
    }

    case 'get_group_info': {
      const sessionId = cmd.session_id || String(p.sessionId || '');
      const groupId = normalizeJid(String(p.groupId || ''));
      if (!sessionId || !groupId) throw new Error('sessionId and groupId are required');
      const s = sessions.get(sessionId);
      if (!s || s.status !== 'ready') throw new Error(`Session ${sessionId} is not ready`);
      const meta = await s.sock.groupMetadata(groupId);
      const participants = (meta.participants || []).map(part => {
        const rawId = String(part.id || '');
        const rawPn = (part as unknown as { phoneNumber?: string }).phoneNumber;
        const neutralId = toNeutralJid(rawPn || rawId);
        const digits = neutralId.split('@')[0] || '';
        const metaPart = part as unknown as { name?: string; notify?: string };
        return {
          id: neutralId,
          number: digits,
          name: metaPart.name || metaPart.notify || undefined,
          isAdmin: part.admin === 'admin' || part.admin === 'superadmin',
          isSuperAdmin: part.admin === 'superadmin',
        };
      });
      return {
        id: meta.id,
        name: meta.subject || meta.id,
        description: meta.desc || undefined,
        owner: meta.owner ? toNeutralJid(meta.owner) : undefined,
        createdAt: typeof meta.creation === 'number' ? meta.creation : undefined,
        linkedParentJID: (meta as unknown as { linkedParent?: string | null }).linkedParent ?? null,
        announce: Boolean(meta.announce),
        locked: Boolean(meta.restrict),
        ephemeralSeconds: typeof meta.ephemeralDuration === 'number' ? meta.ephemeralDuration : undefined,
        participants,
      };
    }

    case 'check_group_member': {
      const sessionId = cmd.session_id || String(p.sessionId || '');
      const groupId = normalizeJid(String(p.groupId || ''));
      const digits = String(p.number || '').replace(/\D+/g, '');
      if (!sessionId || !groupId || !digits) throw new Error('sessionId, groupId, and number are required');
      const s = sessions.get(sessionId);
      if (!s || s.status !== 'ready') throw new Error(`Session ${sessionId} is not ready`);

      const meta = await s.sock.groupMetadata(groupId);
      let lid: string | null = null;
      let registeredJid: string | null = null;
      try {
        const waRes = await s.sock.onWhatsApp(digits);
        const entry = (Array.isArray(waRes) ? waRes[0] : undefined) as
          | { exists?: boolean; jid?: string; lid?: unknown }
          | undefined;
        if (entry?.jid) registeredJid = String(entry.jid);
        if (entry && typeof entry.lid === 'string' && entry.lid) lid = entry.lid;
      } catch {
        /* continue matching with phone digits */
      }
      if (!lid) {
        try {
          const lidRepo = (
            s.sock as unknown as {
              signalRepository?: { lidMapping?: { getLIDForPN?: (pn: string) => Promise<string | null | undefined> } };
            }
          ).signalRepository?.lidMapping;
          const mapped = await lidRepo?.getLIDForPN?.(registeredJid || `${digits}@s.whatsapp.net`);
          if (typeof mapped === 'string' && mapped) lid = mapped;
        } catch {
          /* ignore */
        }
      }

      const phoneSet = new Set<string>([digits]);
      if (registeredJid) phoneSet.add(registeredJid.split('@')[0].split(':')[0]);
      const lidUser = lid ? lid.split('@')[0].split(':')[0] : null;

      let matched: { id: string; isAdmin: boolean; isSuperAdmin: boolean; matchedBy: 'phone' | 'lid' } | null = null;
      for (const part of meta.participants || []) {
        const rawId = String(part.id || '');
        const rawPn = (part as unknown as { phoneNumber?: string }).phoneNumber;
        const rawLid = (part as unknown as { lid?: string }).lid;
        const idUser = rawId.split('@')[0].split(':')[0];
        const pnUser = rawPn ? rawPn.split('@')[0].split(':')[0] : null;
        const pLidUser = rawLid ? rawLid.split('@')[0].split(':')[0] : null;

        if ((pnUser && phoneSet.has(pnUser)) || (rawId.includes('@s.whatsapp.net') && phoneSet.has(idUser))) {
          matched = {
            id: toNeutralJid(rawPn || rawId),
            isAdmin: part.admin === 'admin' || part.admin === 'superadmin',
            isSuperAdmin: part.admin === 'superadmin',
            matchedBy: 'phone',
          };
          break;
        }
        if (lidUser && ((rawId.includes('@lid') && idUser === lidUser) || (pLidUser && pLidUser === lidUser))) {
          matched = {
            id: toNeutralJid(rawPn || rawId),
            isAdmin: part.admin === 'admin' || part.admin === 'superadmin',
            isSuperAdmin: part.admin === 'superadmin',
            matchedBy: 'lid',
          };
          break;
        }
      }

      return {
        groupId: meta.id,
        groupName: meta.subject || meta.id,
        number: digits,
        inGroup: matched !== null,
        isAdmin: matched?.isAdmin ?? false,
        isSuperAdmin: matched?.isSuperAdmin ?? false,
        participantId: matched?.id ?? null,
        lid,
        matchedBy: matched?.matchedBy ?? null,
        participantsCount: (meta.participants || []).length,
      };
    }

    case 'get_chats': {
      const sessionId = cmd.session_id || String(p.sessionId || '');
      if (!sessionId) throw new Error('sessionId is required');
      const rows = await pool.query<{
        chatId: string;
        chatName: string | null;
        body: string | null;
        timestamp: string | number;
        type: string | null;
      }>(
        `SELECT DISTINCT ON ("chatId") "chatId", "chatName", "body", "timestamp", "type"
         FROM ${T_MESSAGES}
         WHERE "sessionId" = $1
         ORDER BY "chatId", "timestamp" DESC`,
        [sessionId],
      );
      const chats = rows.rows
        .map(r => {
          const neutralId = toNeutralJid(r.chatId);
          return {
            id: neutralId,
            name: r.chatName || neutralId.split('@')[0] || neutralId,
            lastMessage: r.body || undefined,
            lastMessageType: r.type || undefined,
            timestamp: Number(r.timestamp) || 0,
          };
        })
        .sort((a, b) => b.timestamp - a.timestamp);
      return { chats };
    }

    case 'get_contacts': {
      const sessionId = cmd.session_id || String(p.sessionId || '');
      if (!sessionId) throw new Error('sessionId is required');
      const rows = await pool.query<{ chatId: string; chatName: string | null }>(
        `SELECT DISTINCT ON ("chatId") "chatId", "chatName"
         FROM ${T_MESSAGES}
         WHERE "sessionId" = $1
           AND "chatId" NOT LIKE '%@g.us'
           AND "chatId" NOT LIKE '%@newsletter'
           AND "chatId" NOT LIKE '%@broadcast'
         ORDER BY "chatId", "timestamp" DESC`,
        [sessionId],
      );
      const contacts = rows.rows.map(r => {
        const neutralId = toNeutralJid(r.chatId);
        const number = neutralId.split('@')[0] || '';
        return {
          id: neutralId,
          name: r.chatName || undefined,
          pushName: r.chatName || undefined,
          number: neutralId.endsWith('@c.us') ? number : '',
          isMyContact: false,
          isBlocked: false,
        };
      });
      return { contacts };
    }

    default:
      throw new Error(`Unsupported worker command type: ${cmd.type}`);
  }
}

async function pollNextCommand(): Promise<boolean> {
  lastPollAt = new Date().toISOString();
  const res = await pool.query<CommandRow>(
    `WITH next_cmd AS (
       SELECT id FROM ${T_COMMANDS}
       WHERE status = 'pending'
       ORDER BY created_at ASC
       LIMIT 1
       FOR UPDATE SKIP LOCKED
     )
     UPDATE ${T_COMMANDS} c
     SET status = 'processing', worker_id = $1, started_at = NOW()
     FROM next_cmd
     WHERE c.id = next_cmd.id
     RETURNING c.id, c.session_id, c.type, c.payload`,
    [WORKER_ID],
  );
  if (res.rows.length === 0) return false;

  const cmd = res.rows[0];
  try {
    const result = await executeCommand(cmd);
    await pool.query(
      `UPDATE ${T_COMMANDS}
       SET status = 'completed', result = $2::jsonb, completed_at = NOW()
       WHERE id = $1`,
      [cmd.id, JSON.stringify(result)],
    );
    logger.info({ cmdId: cmd.id, type: cmd.type }, 'Worker command completed');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await pool.query(
      `UPDATE ${T_COMMANDS}
       SET status = 'failed', error = $2, completed_at = NOW()
       WHERE id = $1`,
      [cmd.id, message],
    );
    logger.error({ cmdId: cmd.id, type: cmd.type, err: message }, 'Worker command failed');
  }
  return true;
}

async function writeHeartbeat(): Promise<void> {
  const active = [...sessions.values()].map(s => ({
    sessionId: s.sessionId,
    status: s.status,
    phone: s.phone,
  }));
  const memoryMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
  await pool.query(
    `INSERT INTO ${T_HEARTBEATS} (worker_id, status, active_sessions, uptime_sec, memory_mb, updated_at)
     VALUES ($1, $2, $3::jsonb, $4, $5, NOW())
     ON CONFLICT (worker_id)
     DO UPDATE SET
       status = EXCLUDED.status,
       active_sessions = EXCLUDED.active_sessions,
       uptime_sec = EXCLUDED.uptime_sec,
       memory_mb = EXCLUDED.memory_mb,
       updated_at = NOW()`,
    [WORKER_ID, shuttingDown ? 'stopping' : 'online', JSON.stringify(active), Math.round(process.uptime()), memoryMb],
  );

  // Renew session ownership leases so the Vercel API never mistakes our live sessions as dead.
  if (!shuttingDown && sessions.size > 0) {
    const activeIds = [...sessions.keys()];
    await pool
      .query(
        `UPDATE ${T_SESSIONS}
         SET "nodeId" = $1,
             "claimedAt" = COALESCE("claimedAt", NOW()),
             "leaseExpiresAt" = NOW() + INTERVAL '2 minutes',
             "lastActiveAt" = NOW(),
             "updatedAt" = NOW()
         WHERE "id" = ANY($2::text[])`,
        [WORKER_ID, activeIds],
      )
      .catch(err => logger.warn({ err: String(err) }, 'Could not renew session leases'));
  }
}

async function reconcileExistingSessions(): Promise<void> {
  try {
    const res = await pool.query<{ id: string; status: string }>(
      `SELECT s."id", s."status"
       FROM ${T_SESSIONS} s
       INNER JOIN ${T_AUTH} a
         ON a.session_id = s."id"::text AND a.key_type = 'creds' AND a.key_id = 'default'
       WHERE s."desiredState" IS NULL`,
    );
    for (const row of res.rows) {
      if (shuttingDown) break;
      if (sessions.has(row.id)) continue;
      logger.info({ sessionId: row.id, status: row.status }, 'Restoring Baileys session from Postgres auth store');
      await startSession(row.id).catch(err =>
        logger.warn({ sessionId: row.id, err: String(err) }, 'Failed to restore session'),
      );
    }
  } catch (err) {
    logger.warn({ err: String(err) }, 'Could not reconcile existing sessions');
  }
}

// ---- Liveness Probe Server ----

const healthServer = http.createServer((req, res) => {
  if (req.url === '/healthz' || req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        mode: hasDbConfig ? 'active' : 'standby',
        workerId: WORKER_ID,
        activeSessions: sessions.size,
        uptimeSec: Math.round(process.uptime()),
        lastPollAt,
      }),
    );
    return;
  }
  res.writeHead(404);
  res.end('Not Found');
});

// ---- Main Loop & Graceful Shutdown ----

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'Shutting down Baileys worker gracefully');

  for (const s of sessions.values()) {
    s.intentionalClose = true;
    try {
      s.sock.end(undefined);
    } catch {
      /* ignore */
    }
  }
  sessions.clear();
  if (hasDbConfig) {
    await writeHeartbeat().catch(() => undefined);
  }
  await new Promise<void>(resolve => healthServer.close(() => resolve()));
  if (hasDbConfig) {
    await pool.end().catch(() => undefined);
  }
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

async function main(): Promise<void> {
  healthServer.listen(HEALTH_PORT, '0.0.0.0', () => {
    logger.info({ port: HEALTH_PORT, workerId: WORKER_ID, mode: hasDbConfig ? 'active' : 'standby' }, 'Worker liveness probe listening');
  });

  if (!hasDbConfig) {
    logger.warn('DATABASE_URL / DATABASE_HOST is not set; worker staying in standby mode until configured and redeployed.');
    while (!shuttingDown) {
      lastPollAt = new Date().toISOString();
      await new Promise(resolve => setTimeout(resolve, HEARTBEAT_INTERVAL_MS));
    }
    return;
  }

  await ensureTables();
  await writeHeartbeat();
  await reconcileExistingSessions();

  let lastHeartbeat = Date.now();
  let lastReconcile = Date.now();
  while (!shuttingDown) {
    try {
      const processed = await pollNextCommand();
      const now = Date.now();
      if (now - lastHeartbeat >= HEARTBEAT_INTERVAL_MS) {
        await writeHeartbeat();
        lastHeartbeat = now;
      }
      if (now - lastReconcile >= 30_000) {
        await reconcileExistingSessions();
        lastReconcile = now;
      }
      if (!processed) {
        await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS));
      }
    } catch (err) {
      logger.error({ err: String(err) }, 'Worker poll loop error');
      await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS * 2));
    }
  }
}

void main().catch(err => {
  logger.fatal({ err: String(err) }, 'Worker fatal startup failure');
  process.exit(1);
});
