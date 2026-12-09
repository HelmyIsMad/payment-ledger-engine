import { createHash } from 'node:crypto';
import { getPool } from '../../config/pool.js';
import { getConfig } from '../../config/env.js';
import { AppError } from '../../middleware/errors.js';

/**
 * DB-backed idempotency (no in-memory locks — safe on serverless).
 * Flow per (scope, key):
 *  1. Atomically claim the key row (status=in_progress). Exactly one caller wins.
 *  2. Winner runs the handler (its own DB transaction), then stores the
 *     response snapshot and marks the key completed (AppErrors <500 are also
 *     snapshotted and replayed; >=500 marks failed and may be retried).
 *  3. A duplicate with the same payload hash replays the stored response.
 *     Same key + different payload -> 422 payload-mismatch.
 *     A duplicate arriving while in_progress briefly polls the DB for the
 *     winner's result, then returns 409 if it is still running.
 *  4. Rows stuck in_progress longer than IDEMPOTENCY_STALE_MS, and failed
 *     rows from 5xx attempts, are reclaimable via conditional UPDATE
 *     (crash recovery without a background sweeper).
 */

export function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`).join(',')}}`;
}

export function requestHash(payload) {
  return createHash('sha256').update(canonicalStringify(payload ?? {})).digest('hex');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errorBody = (err) => ({
  error: { code: err.code || 'internal_error', message: err.message, ...(err.details ? { details: err.details } : {}) },
});
const INTERNAL_ERROR_BODY = { error: { code: 'internal_error', message: 'Internal server error' } };

export async function executeIdempotent({ scope, key, payload, handler, pool = getPool() }) {
  const cfg = getConfig();
  const hash = requestHash(payload);
  const deadline = Date.now() + cfg.idempotencyWaitMs;

  async function runUnderKey(keyId) {
    try {
      const result = await handler(keyId);
      await pool.query(
        `UPDATE idempotency_keys
            SET status = 'completed', response_status = $2, response_body = $3::jsonb,
                payment_intent_id = $4, completed_at = now(), updated_at = now()
          WHERE id = $1`,
        [keyId, result.status, JSON.stringify(result.body), result.paymentIntentId || null],
      );
      return { ...result, replayed: false };
    } catch (err) {
      if (err instanceof AppError && err.status < 500) {
        const body = errorBody(err);
        await pool.query(
          `UPDATE idempotency_keys
              SET status = 'completed', response_status = $2, response_body = $3::jsonb,
                  completed_at = now(), updated_at = now()
            WHERE id = $1`,
          [keyId, err.status, JSON.stringify(body)],
        );
        return { status: err.status, body, replayed: false };
      }
      console.error('[idempotency] handler failed with 5xx:', err);
      await pool.query(
        `UPDATE idempotency_keys
            SET status = 'failed', response_status = 500, response_body = $3::jsonb, updated_at = now()
          WHERE id = $1`,
        [keyId, 500, JSON.stringify(INTERNAL_ERROR_BODY)],
      ).catch(() => {});
      return { status: 500, body: INTERNAL_ERROR_BODY, replayed: false };
    }
  }

  for (;;) {
    // --- try to claim -----------------------------------------------------
    const claim = await pool.query(
      `INSERT INTO idempotency_keys (scope, key, request_hash, status)
       VALUES ($1, $2, $3, 'in_progress')
       ON CONFLICT (scope, key) DO NOTHING
       RETURNING id`,
      [scope, key, hash],
    );
    if (claim.rows[0]) return runUnderKey(claim.rows[0].id);

    // --- key already exists: replay / mismatch / wait / reclaim -----------
    const { rows } = await pool.query(
      'SELECT * FROM idempotency_keys WHERE scope = $1 AND key = $2',
      [scope, key],
    );
    const existing = rows[0];
    if (!existing) continue; // raced with a rollback; retry the claim

    if (existing.request_hash !== hash) {
      return {
        status: 422,
        body: { error: { code: 'idempotency_payload_mismatch', message: 'Idempotency-Key was already used with a different payload' } },
        replayed: false,
      };
    }

    if (existing.status === 'completed') {
      return { status: existing.response_status, body: existing.response_body, paymentIntentId: existing.payment_intent_id, replayed: true };
    }

    if (existing.status === 'failed' && (existing.response_status ?? 500) >= 500) {
      const reclaimed = await pool.query(
        `UPDATE idempotency_keys SET status = 'in_progress', response_status = NULL,
                response_body = NULL, completed_at = NULL, updated_at = now()
          WHERE id = $1 AND status = 'failed' RETURNING id`,
        [existing.id],
      );
      if (reclaimed.rows[0]) return runUnderKey(existing.id);
      // Lost the reclaim race: fall through to polling below.
    } else if (existing.status === 'in_progress') {
      const staleCutoff = new Date(Date.now() - cfg.idempotencyStaleMs);
      if (new Date(existing.updated_at) < staleCutoff) {
        const reclaimed = await pool.query(
          `UPDATE idempotency_keys SET status = 'in_progress', updated_at = now()
            WHERE id = $1 AND status = 'in_progress' AND updated_at < $2 RETURNING id`,
          [existing.id, staleCutoff.toISOString()],
        );
        if (reclaimed.rows[0]) return runUnderKey(existing.id);
      }
    }

    if (Date.now() >= deadline) {
      return {
        status: 409,
        body: { error: { code: 'idempotency_in_progress', message: 'A request with this Idempotency-Key is still in progress' } },
        replayed: false,
      };
    }
    await sleep(100);
  }
}
