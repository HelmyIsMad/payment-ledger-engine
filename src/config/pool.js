import pg from 'pg';
import { getConfig } from './env.js';

const { Pool } = pg;

/**
 * Lazy singleton pool cached on globalThis. On Vercel, module instances are
 * reused across warm invocations, and globalThis survives module reloads —
 * this prevents exhausting pooled connections per invocation. Supports
 * pooled connection strings (PgBouncer/Neon/Supabase) via DATABASE_URL;
 * lower PG_POOL_MAX (1-3) when the provider pool is small.
 */
export function getPool() {
  if (!globalThis.__paymentLedgerPool) {
    const cfg = getConfig();
    const pool = new Pool({
      connectionString: cfg.databaseUrl,
      ssl: cfg.ssl,
      max: cfg.poolMax,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });
    pool.on('error', (err) => {
      // Idle-client errors must not crash a serverless invocation.
      console.error('[pg pool error]', err.message);
    });
    globalThis.__paymentLedgerPool = pool;
  }
  return globalThis.__paymentLedgerPool;
}

export async function closePool() {
  if (globalThis.__paymentLedgerPool) {
    await globalThis.__paymentLedgerPool.end();
    globalThis.__paymentLedgerPool = null;
  }
}
