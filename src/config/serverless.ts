import * as path from 'path';

/**
 * Helpers for running OpenWA on serverless platforms (specifically Vercel Functions / Fluid Compute)
 * and configuring PostgreSQL from a single connection URL (Supabase, Neon, Railway, etc.).
 *
 * All helpers are pure or only touch `env` explicitly passed in, so non-serverless Docker/bare-metal
 * deployments keep their exact historical defaults and behavior.
 */

const VERCEL_TMP_ROOT = '/tmp/openwa';

export function isVercel(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.VERCEL === '1';
}

/**
 * True when this API process must delegate live WhatsApp sockets to the persistent background
 * `baileys-worker` daemon via `openwa_worker_commands` instead of hosting sockets inside an
 * ephemeral serverless Function (which scales to zero after idle timeout).
 */
export function isRemoteWorkerMode(env: NodeJS.ProcessEnv = process.env): boolean {
  const explicit = env.WORKER_MODE?.trim();
  if (explicit === 'inline') return false;
  if (explicit === 'remote') return env.DATABASE_TYPE?.trim() === 'postgres';
  return isVercel(env) && env.DATABASE_TYPE?.trim() === 'postgres';
}

export function defaultDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return isVercel(env) ? path.join(VERCEL_TMP_ROOT, 'data') : './data';
}

export function defaultStorageRoot(env: NodeJS.ProcessEnv = process.env): string {
  return isVercel(env) ? path.join(VERCEL_TMP_ROOT, 'media') : './data/media';
}

export function defaultSessionDataPath(env: NodeJS.ProcessEnv = process.env): string {
  return isVercel(env) ? path.join(VERCEL_TMP_ROOT, 'sessions') : './data/sessions';
}

export function defaultBaileysAuthDir(env: NodeJS.ProcessEnv = process.env): string {
  return isVercel(env) ? path.join(VERCEL_TMP_ROOT, 'baileys') : './data/baileys';
}

export function defaultBootstrapKeyFile(env: NodeJS.ProcessEnv = process.env): string {
  return isVercel(env) ? path.join(VERCEL_TMP_ROOT, '.api-key') : path.join(process.cwd(), 'data', '.api-key');
}

export interface ParsedPostgresUrl {
  host: string;
  port: string;
  username: string;
  password: string;
  database: string;
  ssl?: 'true' | 'false';
  sslRejectUnauthorized?: 'true' | 'false';
}

function isSupabaseHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower.endsWith('.supabase.co') || lower.endsWith('.supabase.com') || lower.includes('.pooler.supabase.com');
}

/**
 * Parse a `postgres://` or `postgresql://` connection string into discrete TypeORM/env fields.
 * Returns `null` when the string is empty, malformed, or uses a different protocol.
 */
export function parsePostgresUrl(raw: string | undefined): ParsedPostgresUrl | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    return null;
  }

  const host = parsed.hostname;
  if (!host) return null;

  const port = parsed.port || '5432';
  const username = decodeURIComponent(parsed.username || '');
  const password = decodeURIComponent(parsed.password || '');
  const database = decodeURIComponent(parsed.pathname.replace(/^\/+/, '')) || 'postgres';

  const sslmode = parsed.searchParams.get('sslmode')?.trim().toLowerCase();
  let ssl: 'true' | 'false' | undefined;
  let sslRejectUnauthorized: 'true' | 'false' | undefined;

  if (sslmode === 'disable') {
    ssl = 'false';
  } else if (sslmode === 'require' || sslmode === 'prefer' || sslmode === 'allow' || sslmode === 'no-verify') {
    ssl = 'true';
    // Managed poolers (e.g. Supabase Supavisor, Neon) commonly terminate with an intermediate CA not
    // present in minimal container/serverless trust stores unless sslmode=verify-full is requested.
    if (sslmode === 'no-verify' || isSupabaseHost(host)) {
      sslRejectUnauthorized = 'false';
    }
  } else if (sslmode === 'verify-ca' || sslmode === 'verify-full') {
    ssl = 'true';
    sslRejectUnauthorized = 'true';
  } else if (isSupabaseHost(host)) {
    ssl = 'true';
    sslRejectUnauthorized = 'false';
  }

  return { host, port, username, password, database, ssl, sslRejectUnauthorized };
}

function setIfBlank(env: NodeJS.ProcessEnv, key: string, value: string | undefined): void {
  if (value === undefined || value === '') return;
  if (!env[key]?.trim()) {
    env[key] = value;
  }
}

/**
 * Derive OpenWA's discrete `DATABASE_*` and `MAIN_DATABASE_*` env vars from `DATABASE_URL`
 * (falling back to `POSTGRES_URL` / `SUPABASE_DB_URL`) and `MAIN_DATABASE_URL`, without ever
 * overwriting an explicitly provided env var.
 *
 * Also applies safe serverless defaults when `VERCEL=1`:
 *   - `ENGINE_TYPE=baileys` (Chromium/whatsapp-web.js does not fit in a standard serverless runtime)
 *   - `BAILEYS_AUTH_STORE=postgres` (when Postgres is active, persist Signal keys across cold starts)
 *   - `DATABASE_POOL_SIZE=3` (keep connection count gentle on managed free-tier Postgres poolers)
 *   - `SEARCH_CONTAINS_ENABLED=false` (avoid extra trigram index bloat on free-tier Postgres)
 */
export function applyPostgresUrlDefaults(env: NodeJS.ProcessEnv = process.env): void {
  const dataUrl = env.DATABASE_URL?.trim() || env.POSTGRES_URL?.trim() || env.SUPABASE_DB_URL?.trim();
  const parsedData = parsePostgresUrl(dataUrl);
  if (parsedData) {
    setIfBlank(env, 'DATABASE_TYPE', 'postgres');
    setIfBlank(env, 'DATABASE_HOST', parsedData.host);
    setIfBlank(env, 'DATABASE_PORT', parsedData.port);
    setIfBlank(env, 'DATABASE_USERNAME', parsedData.username);
    setIfBlank(env, 'DATABASE_PASSWORD', parsedData.password);
    setIfBlank(env, 'DATABASE_NAME', parsedData.database);
    setIfBlank(env, 'DATABASE_SSL', parsedData.ssl);
    setIfBlank(env, 'DATABASE_SSL_REJECT_UNAUTHORIZED', parsedData.sslRejectUnauthorized);
    // Share the same Postgres instance for auth/audit/sessions unless explicitly separated.
    setIfBlank(env, 'MAIN_DATABASE_TYPE', 'postgres');
  }

  const mainUrl = env.MAIN_DATABASE_URL?.trim();
  const parsedMain = parsePostgresUrl(mainUrl);
  if (parsedMain) {
    setIfBlank(env, 'MAIN_DATABASE_TYPE', 'postgres');
    setIfBlank(env, 'MAIN_DATABASE_HOST', parsedMain.host);
    setIfBlank(env, 'MAIN_DATABASE_PORT', parsedMain.port);
    setIfBlank(env, 'MAIN_DATABASE_USERNAME', parsedMain.username);
    setIfBlank(env, 'MAIN_DATABASE_PASSWORD', parsedMain.password);
    setIfBlank(env, 'MAIN_DATABASE_NAME', parsedMain.database);
    if (!parsedData) {
      setIfBlank(env, 'DATABASE_SSL', parsedMain.ssl);
      setIfBlank(env, 'DATABASE_SSL_REJECT_UNAUTHORIZED', parsedMain.sslRejectUnauthorized);
    }
  }

  if (isVercel(env)) {
    setIfBlank(env, 'ENGINE_TYPE', 'baileys');
    setIfBlank(env, 'DATABASE_POOL_SIZE', '3');
    setIfBlank(env, 'DATABASE_IDLE_TIMEOUT_MS', '5000');
    if (env.DATABASE_PORT?.trim() === '6543') {
      setIfBlank(env, 'DATABASE_SKIP_ADVISORY_LOCK', 'true');
    }
    setIfBlank(env, 'STORAGE_LOCAL_PATH', defaultStorageRoot(env));
    setIfBlank(env, 'PLUGIN_STATE_DIR', defaultDataDir(env));
    setIfBlank(env, 'SESSION_DATA_PATH', defaultSessionDataPath(env));
    setIfBlank(env, 'BAILEYS_AUTH_DIR', defaultBaileysAuthDir(env));
    if (env.DATABASE_TYPE?.trim() === 'postgres') {
      setIfBlank(env, 'BAILEYS_AUTH_STORE', 'postgres');
    } else {
      // Fallback to writable /tmp SQLite paths if DATABASE_URL has not been attached yet.
      setIfBlank(env, 'DATABASE_NAME', path.join(VERCEL_TMP_ROOT, 'data', 'openwa.sqlite'));
      setIfBlank(env, 'MAIN_DATABASE_NAME', path.join(VERCEL_TMP_ROOT, 'data', 'main.sqlite'));
    }
    // Vercel terminates TLS and overwrites X-Forwarded-For from its edge; trust private/loopback
    // proxy hops when TRUSTED_PROXIES isn't explicitly restricted.
    setIfBlank(env, 'REDIS_ENABLED', 'false');
    setIfBlank(env, 'QUEUE_ENABLED', 'false');
    setIfBlank(env, 'POSTGRES_BUILTIN', 'false');
    setIfBlank(env, 'REDIS_BUILTIN', 'false');
    setIfBlank(env, 'MINIO_BUILTIN', 'false');
  }
}
