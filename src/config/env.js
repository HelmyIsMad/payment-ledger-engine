import dotenv from 'dotenv';

dotenv.config();

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

function isLocalDatabaseUrl(url) {
  if (!url) return true;
  try {
    const host = new URL(url).hostname;
    return LOCAL_HOSTS.has(host);
  } catch {
    return true;
  }
}

/**
 * Central, validated runtime config. Values are read once the module is
 * imported; tests set process.env (via --env-file) before importing the app.
 */
export function getConfig() {
  const databaseUrl = process.env.DATABASE_URL || null;
  // If the connection string already carries sslmode, pg-connection-string
  // handles TLS itself; passing an ssl object too double-configures it.
  const urlHasSslMode = databaseUrl != null && /[?&]sslmode=/.test(databaseUrl);
  const sslRequired =
    !urlHasSslMode &&
    (process.env.PGSSLMODE === 'require' ||
      (databaseUrl != null &&
        !isLocalDatabaseUrl(databaseUrl) &&
        !/[?&]sslmode=disable/.test(databaseUrl)));

  return {
    port: Number.parseInt(process.env.PORT || '3000', 10),
    nodeEnv: process.env.NODE_ENV || 'development',
    databaseUrl:
      databaseUrl ||
      `postgres://${process.env.PGUSER || 'postgres'}:${process.env.PGPASSWORD || 'postgres'}@${process.env.PGHOST || '127.0.0.1'}:${process.env.PGPORT || '5432'}/${process.env.PGDATABASE || 'payment_ledger'}`,
    // Remote/pooled providers (Neon, Supabase, RDS, PgBouncer in transaction
    // mode) reject plain TCP. Localhost stays plaintext for development.
    ssl: sslRequired ? { rejectUnauthorized: false } : false,
    poolMax: Number.parseInt(process.env.PG_POOL_MAX || '10', 10),
    webhookSecret: process.env.WEBHOOK_SECRET || '',
    cronSecret: process.env.CRON_SECRET || '',
    idempotencyStaleMs: Number.parseInt(
      process.env.IDEMPOTENCY_STALE_MS || String(5 * 60 * 1000),
      10,
    ),
    idempotencyWaitMs: Number.parseInt(
      process.env.IDEMPOTENCY_WAIT_MS || '3000',
      10,
    ),
    webhookMaxAttempts: Number.parseInt(
      process.env.WEBHOOK_MAX_ATTEMPTS || '5',
      10,
    ),
  };
}

export function assertDatabaseUrl() {
  const cfg = getConfig();
  if (!cfg.databaseUrl) {
    throw new Error('DATABASE_URL (or PG* variables) must be configured');
  }
  return cfg;
}
