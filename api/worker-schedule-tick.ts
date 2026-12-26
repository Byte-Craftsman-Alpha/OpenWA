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

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!verifyCronSecret(req.headers.authorization)) {
    res.statusCode = 401;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: 'Unauthorized' }));
    return;
  }

  if (process.env.DATABASE_TYPE !== 'postgres' && !process.env.DATABASE_URL) {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true, action: 'noop', reason: 'PostgreSQL is not configured' }));
    return;
  }

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { applyPostgresUrlDefaults } = require('../dist/config/serverless') as typeof import('../dist/config/serverless');
  applyPostgresUrlDefaults(process.env);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { evaluateAndApplyScheduleTick } = require('../dist/modules/worker/daemon-control') as typeof import('../dist/modules/worker/daemon-control');

  const schema = process.env.POSTGRES_SCHEMA?.trim() || 'public';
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
  });

  try {
    const result = await evaluateAndApplyScheduleTick(
      async (sql, params) => (await pool.query(sql, params)).rows as never,
      schema,
    );
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true, ...result }));
  } catch (err) {
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
  } finally {
    await pool.end().catch(() => undefined);
  }
}
