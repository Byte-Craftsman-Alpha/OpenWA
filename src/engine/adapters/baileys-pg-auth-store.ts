import { Pool, type PoolConfig } from 'pg';
import type { AuthenticationCreds, AuthenticationState, SignalDataTypeMap } from '@whiskeysockets/baileys';
import { type createLogger } from '../../common/services/logger.service';
import { type BaileysAuthLib } from './baileys-auth-store';

/**
 * PostgreSQL-backed Baileys AuthenticationState store.
 *
 * Designed for stateless/ephemeral deployments (Vercel Functions, Vercel Daemons, scale-to-zero
 * containers) where the local filesystem cannot persist Signal credentials across cold starts or
 * redeploys. Implements the exact same `{ state, saveCreds, close }` contract as
 * `useAtomicMultiFileAuthState`.
 *
 * Table schema (`<schema>.openwa_baileys_auth`):
 *   session_id  TEXT NOT NULL
 *   key_type    TEXT NOT NULL   -- 'creds', or Baileys SignalDataTypeMap key name
 *   key_id      TEXT NOT NULL   -- 'default' for creds, otherwise the signal key id
 *   data        TEXT NOT NULL   -- JSON encoded with Baileys BufferJSON.replacer
 *   updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
 *   PRIMARY KEY (session_id, key_type, key_id)
 */

const CREDS_TYPE = 'creds';
const CREDS_KEY_ID = 'default';
const TABLE_NAME = 'openwa_baileys_auth';

let sharedPool: Pool | null = null;
let sharedPoolKey: string | null = null;
let ensuredSchema: string | null = null;
let ensureTablePromise: Promise<void> | null = null;

function resolveSchema(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.POSTGRES_SCHEMA?.trim() || 'public';
  if (!/^[a-z_][a-z0-9_]*$/.test(raw)) {
    throw new Error(`Invalid POSTGRES_SCHEMA for Baileys Postgres auth store: ${JSON.stringify(raw)}`);
  }
  return raw;
}

function qualifiedTable(schema: string): string {
  return `"${schema}"."${TABLE_NAME}"`;
}

function buildPoolConfig(env: NodeJS.ProcessEnv = process.env): PoolConfig {
  const ssl =
    env.DATABASE_SSL === 'true'
      ? {
          rejectUnauthorized: env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false',
        }
      : false;
  return {
    host: env.DATABASE_HOST?.trim() || 'localhost',
    port: Number(env.DATABASE_PORT?.trim() || '5432'),
    user: env.DATABASE_USERNAME?.trim() || undefined,
    password: env.DATABASE_PASSWORD,
    database: env.DATABASE_NAME?.trim() || 'postgres',
    ssl,
    max: Math.max(1, Math.min(Number(env.BAILEYS_AUTH_PG_POOL_MAX?.trim() || '2'), 10)),
    idleTimeoutMillis: 15_000,
    connectionTimeoutMillis: 10_000,
  };
}

function getPool(env: NodeJS.ProcessEnv = process.env): Pool {
  const cfg = buildPoolConfig(env);
  const key = JSON.stringify({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    database: cfg.database,
    ssl: cfg.ssl,
  });
  if (!sharedPool || sharedPoolKey !== key) {
    if (sharedPool) {
      void sharedPool.end().catch(() => undefined);
    }
    sharedPool = new Pool(cfg);
    sharedPoolKey = key;
    ensuredSchema = null;
    ensureTablePromise = null;
  }
  return sharedPool;
}

async function ensureAuthTable(pool: Pool, schema: string): Promise<void> {
  if (ensuredSchema === schema) return;
  if (!ensureTablePromise) {
    const tbl = qualifiedTable(schema);
    ensureTablePromise = pool
      .query(
        `CREATE TABLE IF NOT EXISTS ${tbl} (
          session_id TEXT NOT NULL,
          key_type   TEXT NOT NULL,
          key_id     TEXT NOT NULL,
          data       TEXT NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (session_id, key_type, key_id)
        )`,
      )
      .then(() => {
        ensuredSchema = schema;
      })
      .finally(() => {
        ensureTablePromise = null;
      });
  }
  await ensureTablePromise;
}

/**
 * Determine whether a Baileys session should use the PostgreSQL auth store instead of local files.
 */
export function isPostgresAuthStoreEnabled(
  configured?: 'file' | 'postgres',
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const mode = configured ?? env.BAILEYS_AUTH_STORE?.trim();
  return mode === 'postgres' && env.DATABASE_TYPE?.trim() === 'postgres';
}

/**
 * Remove all stored Baileys credentials and Signal keys for a session (used on terminal logout).
 */
export async function clearPostgresAuthState(sessionId: string): Promise<void> {
  const pool = getPool();
  const schema = resolveSchema();
  await ensureAuthTable(pool, schema);
  await pool.query(`DELETE FROM ${qualifiedTable(schema)} WHERE session_id = $1`, [sessionId]);
}

/**
 * Open a PostgreSQL-backed Baileys AuthenticationState for `sessionId`.
 */
export async function usePostgresAuthState(
  sessionId: string,
  lib: BaileysAuthLib,
  logger: Pick<ReturnType<typeof createLogger>, 'warn' | 'error'>,
): Promise<{ state: AuthenticationState; saveCreds: () => Promise<void>; close: () => Promise<void> }> {
  const { BufferJSON, proto, initAuthCreds } = lib;
  const pool = getPool();
  const schema = resolveSchema();
  const tbl = qualifiedTable(schema);
  await ensureAuthTable(pool, schema);

  let closed = false;
  const pending = new Set<Promise<unknown>>();
  const track = <T>(work: Promise<T>): Promise<T> => {
    const settled = work.then(
      () => undefined,
      () => undefined,
    );
    pending.add(settled);
    void settled.then(() => pending.delete(settled));
    return work;
  };

  // Load existing credentials (or generate fresh identity when none are stored yet).
  let creds: AuthenticationCreds;
  const credsRes = await pool.query<{ data: string }>(
    `SELECT data FROM ${tbl} WHERE session_id = $1 AND key_type = $2 AND key_id = $3`,
    [sessionId, CREDS_TYPE, CREDS_KEY_ID],
  );
  if (credsRes.rows.length > 0) {
    try {
      creds = JSON.parse(credsRes.rows[0].data, BufferJSON.reviver) as AuthenticationCreds;
    } catch (err) {
      logger.error('Corrupt Baileys creds JSON in Postgres; initializing fresh credentials', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      creds = initAuthCreds();
    }
  } else {
    creds = initAuthCreds();
  }

  const upsertCreds = async (): Promise<void> => {
    if (closed) return;
    const serialized = JSON.stringify(creds, BufferJSON.replacer);
    await pool.query(
      `INSERT INTO ${tbl} (session_id, key_type, key_id, data, updated_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (session_id, key_type, key_id)
       DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      [sessionId, CREDS_TYPE, CREDS_KEY_ID, serialized],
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
        if (closed || ids.length === 0) return result;

        const res = await track(
          pool.query<{ key_id: string; data: string }>(
            `SELECT key_id, data FROM ${tbl} WHERE session_id = $1 AND key_type = $2 AND key_id = ANY($3::text[])`,
            [sessionId, type, ids],
          ),
        );
        for (const row of res.rows) {
          try {
            let value = JSON.parse(row.data, BufferJSON.reviver) as unknown;
            if (type === 'app-state-sync-key' && value) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            }
            result[row.key_id] = value as SignalDataTypeMap[T];
          } catch (err) {
            logger.warn('Unreadable Baileys key in Postgres ignored', {
              sessionId,
              type,
              id: row.key_id,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        return result;
      },

      set: async (data): Promise<void> => {
        if (closed) return;
        const upserts: Array<{ type: string; id: string; json: string }> = [];
        const deletes: Array<{ type: string; id: string }> = [];

        for (const category of Object.keys(data) as Array<keyof SignalDataTypeMap>) {
          const entries = data[category];
          if (!entries) continue;
          for (const [id, value] of Object.entries(entries)) {
            if (value === undefined || value === null) {
              deletes.push({ type: category, id });
            } else {
              upserts.push({ type: category, id, json: JSON.stringify(value, BufferJSON.replacer) });
            }
          }
        }

        if (upserts.length === 0 && deletes.length === 0) return;

        await track(
          (async () => {
            const client = await pool.connect();
            try {
              await client.query('BEGIN');
              for (const row of upserts) {
                await client.query(
                  `INSERT INTO ${tbl} (session_id, key_type, key_id, data, updated_at)
                   VALUES ($1, $2, $3, $4, NOW())
                   ON CONFLICT (session_id, key_type, key_id)
                   DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
                  [sessionId, row.type, row.id, row.json],
                );
              }
              for (const row of deletes) {
                await client.query(`DELETE FROM ${tbl} WHERE session_id = $1 AND key_type = $2 AND key_id = $3`, [
                  sessionId,
                  row.type,
                  row.id,
                ]);
              }
              await client.query('COMMIT');
            } catch (err) {
              await client.query('ROLLBACK').catch(() => undefined);
              throw err;
            } finally {
              client.release();
            }
          })(),
        );
      },
    },
  };

  return {
    state,
    saveCreds: () => track(upsertCreds()),
    close: async () => {
      closed = true;
      if (pending.size > 0) {
        await Promise.allSettled([...pending]);
      }
    },
  };
}

/** Graceful teardown helper for workers and tests. */
export async function closePostgresAuthPool(): Promise<void> {
  if (sharedPool) {
    const pool = sharedPool;
    sharedPool = null;
    sharedPoolKey = null;
    ensuredSchema = null;
    await pool.end().catch(() => undefined);
  }
}
