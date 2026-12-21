import { timingSafeEqual } from 'crypto';
import type { IncomingMessage, ServerResponse } from 'http';
import { Pool } from 'pg';

function verifyCronSecret(authHeader: string | undefined): boolean {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret || !authHeader?.startsWith('Bearer ')) return false;
  const presented = authHeader.slice('Bearer '.length).trim();
  const a = Buffer.from(presented, 'utf8');
  const b = Buffer.from(secret, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Lightweight backup keep-alive endpoint invoked by Vercel Schedules every 3 days
 * so Supabase Free Tier never hits its 7-day inactivity auto-pause even when the
 * Baileys worker daemon is turned off for an extended period.
 */
export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!verifyCronSecret(req.headers.authorization)) {
    res.statusCode = 401;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: 'Unauthorized' }));
    return;
  }

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { applyPostgresUrlDefaults } = require('../dist/config/serverless') as typeof import('../dist/config/serverless');
  applyPostgresUrlDefaults(process.env);

  if (process.env.DATABASE_TYPE !== 'postgres') {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true, skipped: true, reason: 'PostgreSQL is not configured' }));
    return;
  }

  const schema = process.env.POSTGRES_SCHEMA?.trim() || 'public';
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: false, error: 'Invalid POSTGRES_SCHEMA' }));
    return;
  }

  const pool = new Pool({
    host: process.env.DATABASE_HOST,
    port: Number(process.env.DATABASE_PORT || '5432'),
    user: process.env.DATABASE_USERNAME,
    password: process.env.DATABASE_PASSWORD,
    database: process.env.DATABASE_NAME || 'postgres',
    ssl:
      process.env.DATABASE_SSL === 'true'
        ? { rejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false' }
        : false,
    max: 1,
    idleTimeoutMillis: 3000,
    connectionTimeoutMillis: 10_000,
  });

  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS "${schema}"."openwa_db_keepalive" (
        id         TEXT PRIMARY KEY,
        ping_count BIGINT NOT NULL DEFAULT 0,
        last_ping  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    const result = await pool.query<{ ping_count: string; last_ping: string }>(
      `INSERT INTO "${schema}"."openwa_db_keepalive" (id, ping_count, last_ping)
       VALUES ('supabase-keepalive', 1, NOW())
       ON CONFLICT (id)
       DO UPDATE SET ping_count = "${schema}"."openwa_db_keepalive".ping_count + 1, last_ping = NOW()
       RETURNING ping_count, last_ping`,
    );

    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        ok: true,
        pingCount: Number(result.rows[0]?.ping_count ?? 0),
        lastPing: result.rows[0]?.last_ping ?? new Date().toISOString(),
      }),
    );
  } catch (err) {
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
  } finally {
    await pool.end().catch(() => undefined);
  }
}
