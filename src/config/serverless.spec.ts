import { applyPostgresUrlDefaults, isVercel, parsePostgresUrl } from './serverless';

describe('serverless helpers', () => {
  describe('parsePostgresUrl', () => {
    it('parses a Supabase pooler connection URL with SSL enabled', () => {
      const parsed = parsePostgresUrl(
        'postgresql://postgres.abc123:p%40ss%3Aw0rd@aws-0-us-east-1.pooler.supabase.com:5432/postgres',
      );
      expect(parsed).toEqual({
        host: 'aws-0-us-east-1.pooler.supabase.com',
        port: '5432',
        username: 'postgres.abc123',
        password: 'p@ss:w0rd',
        database: 'postgres',
        ssl: 'true',
        sslRejectUnauthorized: 'false',
      });
    });

    it('respects sslmode=verify-full even for managed hosts', () => {
      const parsed = parsePostgresUrl(
        'postgres://user:pass@db.example.supabase.co:5432/openwa?sslmode=verify-full',
      );
      expect(parsed?.ssl).toBe('true');
      expect(parsed?.sslRejectUnauthorized).toBe('true');
    });

    it('respects sslmode=disable', () => {
      const parsed = parsePostgresUrl('postgres://user:pass@localhost:5432/openwa?sslmode=disable');
      expect(parsed?.ssl).toBe('false');
    });

    it('returns null for non-postgres URLs', () => {
      expect(parsePostgresUrl('mysql://user:pass@localhost/db')).toBeNull();
      expect(parsePostgresUrl('not-a-url')).toBeNull();
      expect(parsePostgresUrl('')).toBeNull();
    });
  });

  describe('applyPostgresUrlDefaults', () => {
    it('populates discrete DB vars without overriding explicit values', () => {
      const env: NodeJS.ProcessEnv = {
        DATABASE_URL: 'postgresql://postgres.ref:secret@aws-0-us-east-1.pooler.supabase.com:5432/postgres',
        DATABASE_POOL_SIZE: '8',
      };
      applyPostgresUrlDefaults(env);
      expect(env.DATABASE_TYPE).toBe('postgres');
      expect(env.MAIN_DATABASE_TYPE).toBe('postgres');
      expect(env.DATABASE_HOST).toBe('aws-0-us-east-1.pooler.supabase.com');
      expect(env.DATABASE_PORT).toBe('5432');
      expect(env.DATABASE_USERNAME).toBe('postgres.ref');
      expect(env.DATABASE_PASSWORD).toBe('secret');
      expect(env.DATABASE_NAME).toBe('postgres');
      expect(env.DATABASE_SSL).toBe('true');
      expect(env.DATABASE_SSL_REJECT_UNAUTHORIZED).toBe('false');
      expect(env.DATABASE_POOL_SIZE).toBe('8');
    });

    it('applies Vercel safe defaults when VERCEL=1', () => {
      const env: NodeJS.ProcessEnv = {
        VERCEL: '1',
        DATABASE_URL: 'postgresql://postgres:secret@aws-0-us-east-1.pooler.supabase.com:5432/postgres',
      };
      expect(isVercel(env)).toBe(true);
      applyPostgresUrlDefaults(env);
      expect(env.ENGINE_TYPE).toBe('baileys');
      expect(env.BAILEYS_AUTH_STORE).toBe('postgres');
      expect(env.STORAGE_LOCAL_PATH).toBe('/tmp/openwa/media');
      expect(env.PLUGIN_STATE_DIR).toBe('/tmp/openwa/data');
      expect(env.BAILEYS_AUTH_DIR).toBe('/tmp/openwa/baileys');
      expect(env.DATABASE_POOL_SIZE).toBe('3');
      expect(env.REDIS_ENABLED).toBe('false');
    });
  });
});
