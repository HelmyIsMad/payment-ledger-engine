import { getPool } from '../config/pool.js';

/**
 * Runs `fn(client)` inside a single PostgreSQL transaction on one pooled
 * connection. Commits on success, rolls back on any throw, always releases.
 * All ledger postings and payment state changes go through here (or accept
 * the `client` it yields) so multi-statement invariants stay atomic.
 */
export async function withTransaction(fn, pool = getPool()) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* connection already broken; original error is the useful one */
    }
    throw err;
  } finally {
    client.release();
  }
}
