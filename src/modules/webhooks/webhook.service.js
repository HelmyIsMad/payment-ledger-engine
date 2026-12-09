import { createHmac, timingSafeEqual } from 'node:crypto';
import { getPool } from '../../config/pool.js';
import { getConfig } from '../../config/env.js';
import { AppError, notFound, unprocessable } from '../../middleware/errors.js';
import { failExistingPayment, refundPayment, settleExistingPayment } from '../payments/payment.service.js';

/**
 * Webhook ingestion + processing + reconciliation.
 * - Signature: `x-webhook-signature: sha256=<hex>` HMAC-SHA256 over the RAW
 *   request body with WEBHOOK_SECRET (timing-safe compare). Unverified
 *   deliveries are rejected before anything is stored.
 * - Dedup: UNIQUE(provider, provider_event_id); a redelivery returns the
 *   stored event with duplicate=true and is never processed twice.
 * - Processing claims the row with an atomic conditional UPDATE
 *   (status received/failed -> processing, attempts+1). Failures schedule a
 *   retry with exponential backoff; at max_attempts the event is dead_letter.
 *   Retries run via POST /api/webhooks/:id/retry or the cron endpoint
 *   (no in-process timers — serverless-safe).
 * - A validly-signed delivery is acknowledged (200) even when processing
 *   fails internally; the retry queue owns redelivery from there.
 */

export function computeSignature(rawBody, secret) {
  return `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
}

export function verifySignature(rawBody, signatureHeader, secret) {
  if (!secret || !signatureHeader || rawBody == null) return false;
  const expected = computeSignature(rawBody, secret);
  const provided = String(signatureHeader).trim();
  const normalize = (s) => (s.startsWith('sha256=') ? s : `sha256=${s}`);
  const a = Buffer.from(normalize(provided));
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function parseProviderEvent(body) {
  if (!body || typeof body !== 'object') throw unprocessable('Webhook payload must be a JSON object', 'invalid_webhook_payload');
  const providerEventId = body.id || body.event_id || body.provider_event_id;
  const type = body.type || body.event_type;
  if (!providerEventId || !type) {
    throw unprocessable('Webhook payload requires id/event_id and type', 'invalid_webhook_payload');
  }
  const data = body.data && typeof body.data === 'object' ? body.data : body;
  const paymentIntentId = data.payment_intent_id || data.payment_id || body.payment_intent_id || null;
  return { providerEventId: String(providerEventId), type: String(type), paymentIntentId, data };
}

const SUCCESS_TYPES = new Set(['payment.succeeded', 'payment.completed', 'charge.succeeded', 'payment_succeeded']);
const FAILURE_TYPES = new Set(['payment.failed', 'payment.error', 'charge.failed', 'payment_failed']);
const REFUND_TYPES = new Set(['payment.refunded', 'charge.refunded', 'payment_refunded']);

function eventPaymentId(event) {
  const p = event.payload || {};
  return event.payment_intent_id || p.data?.payment_intent_id || p.data?.payment_id || p.payment_intent_id || null;
}

async function applyEvent(event) {
  const paymentIntentId = eventPaymentId(event);
  if (!paymentIntentId) return { applied: 'no_payment_reference' };
  if (SUCCESS_TYPES.has(event.type)) {
    const payment = await settleExistingPayment(paymentIntentId);
    return { applied: 'payment_settled', payment_status: payment.status };
  }
  if (FAILURE_TYPES.has(event.type)) {
    const payment = await failExistingPayment(paymentIntentId);
    return { applied: 'payment_failed', payment_status: payment.status };
  }
  if (REFUND_TYPES.has(event.type)) {
    const { body } = await refundPayment(paymentIntentId);
    return { applied: 'payment_refunded', payment_status: body.payment.status };
  }
  return { applied: 'ignored_unknown_type' };
}

const backoffMinutes = (attempts) => Math.min(2 ** attempts, 60);

export async function getWebhookEvent(id, pool = getPool()) {
  const { rows } = await pool.query('SELECT * FROM webhook_events WHERE id = $1', [id]);
  if (!rows[0]) throw notFound('Webhook event');
  return rows[0];
}

export async function listWebhookEvents({ status } = {}, pool = getPool()) {
  const { rows } = await pool.query(
    `SELECT * FROM webhook_events ${status ? 'WHERE status = $1' : ''} ORDER BY created_at DESC LIMIT 200`,
    status ? [status] : [],
  );
  return rows;
}

/** Claims and processes one event. Returns the final stored event row. */
export async function processWebhookEvent(eventId, pool = getPool()) {
  const claimed = await pool.query(
    `UPDATE webhook_events
        SET status = 'processing', attempts = attempts + 1, updated_at = now()
      WHERE id = $1 AND status IN ('received','failed')
      RETURNING *`,
    [eventId],
  );
  if (!claimed.rows[0]) return getWebhookEvent(eventId, pool);
  const event = claimed.rows[0];
  try {
    await applyEvent(event);
    const done = await pool.query(
      `UPDATE webhook_events
          SET status = 'processed', processed_at = now(), next_retry_at = NULL, last_error = NULL, updated_at = now()
        WHERE id = $1 RETURNING *`,
      [eventId],
    );
    return done.rows[0];
  } catch (err) {
    const dead = event.attempts >= event.max_attempts;
    const failed = await pool.query(
      `UPDATE webhook_events
          SET status = $2,
              next_retry_at = CASE WHEN $2 = 'failed'
                                   THEN now() + ($3 || ' minutes')::interval END,
              last_error = $4, updated_at = now()
        WHERE id = $1 RETURNING *`,
      [eventId, dead ? 'dead_letter' : 'failed', String(backoffMinutes(event.attempts)), String(err.message || err).slice(0, 1000)],
    );
    return failed.rows[0];
  }
}

export async function ingestWebhook({ provider, rawBody, signature, pool = getPool() }) {
  const secret = getConfig().webhookSecret;
  if (!verifySignature(rawBody, signature, secret)) {
    throw new AppError(401, 'invalid_webhook_signature', 'Invalid webhook signature');
  }
  let body;
  try {
    body = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody));
  } catch {
    throw unprocessable('Webhook body is not valid JSON', 'invalid_webhook_payload');
  }
  const parsed = parseProviderEvent(body);
  // Keep the FK column null when the referenced payment does not exist (yet);
  // the raw id remains in payload and processing resolves it from there, so
  // a not-yet-known payment becomes a failed/retryable event, not a 422.
  let fkPaymentId = null;
  if (parsed.paymentIntentId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(parsed.paymentIntentId)) {
    const exists = await pool.query('SELECT id FROM payment_intents WHERE id = $1', [parsed.paymentIntentId]);
    if (exists.rows[0]) fkPaymentId = parsed.paymentIntentId;
  }
  const inserted = await pool.query(
    `INSERT INTO webhook_events (provider, provider_event_id, type, payload, signature, payment_intent_id)
     VALUES ($1,$2,$3,$4::jsonb,$5,$6)
     ON CONFLICT (provider, provider_event_id) DO NOTHING
     RETURNING *`,
    [provider, parsed.providerEventId, parsed.type, JSON.stringify(body), String(signature || ''), fkPaymentId],
  );
  if (!inserted.rows[0]) {
    const { rows } = await pool.query(
      'SELECT * FROM webhook_events WHERE provider = $1 AND provider_event_id = $2',
      [provider, parsed.providerEventId],
    );
    return { duplicate: true, event: rows[0] };
  }
  const event = await processWebhookEvent(inserted.rows[0].id, pool);
  return { duplicate: false, event };
}

export async function retryWebhookEvent(eventId, pool = getPool()) {
  const event = await getWebhookEvent(eventId, pool);
  if (event.status === 'processed' || event.status === 'processing') return event;
  if (event.status === 'dead_letter') {
    await pool.query(
      `UPDATE webhook_events SET status = 'received', attempts = 0, next_retry_at = NULL, last_error = NULL, updated_at = now() WHERE id = $1`,
      [eventId],
    );
  }
  return processWebhookEvent(eventId, pool);
}

export async function retryDueWebhookEvents(limit = 20, pool = getPool()) {
  const { rows } = await pool.query(
    `SELECT id FROM webhook_events
      WHERE status = 'failed' AND (next_retry_at IS NULL OR next_retry_at <= now())
      ORDER BY next_retry_at NULLS FIRST, created_at LIMIT $1`,
    [limit],
  );
  const results = [];
  for (const r of rows) results.push(await processWebhookEvent(r.id, pool));
  return results;
}

const PROVIDER_STATUS_MAP = {
  succeeded: 'succeeded', completed: 'succeeded', paid: 'succeeded',
  failed: 'failed', error: 'failed',
  refunded: 'refunded',
  cancelled: 'cancelled', canceled: 'cancelled',
  processing: 'processing', pending: 'processing', created: 'created',
};

/**
 * Reconciliation: internal consistency checks plus (optionally) a comparison
 * against provider-reported payment states supplied by the caller, e.g.
 * { provider_payments: [{ payment_intent_id, status }] }.
 */
export async function runReconciliation({ providerPayments = null, staleProcessingMinutes = 60 } = {}, pool = getPool()) {
  const q = async (sql, params = []) => (await pool.query(sql, params)).rows;

  const succeededWithoutJournal = await q(
    `SELECT id, status, journal_entry_id FROM payment_intents
      WHERE status = 'succeeded' AND journal_entry_id IS NULL LIMIT 50`);
  const refundedWithoutJournal = await q(
    `SELECT id, status, refund_journal_entry_id FROM payment_intents
      WHERE status = 'refunded' AND refund_journal_entry_id IS NULL LIMIT 50`);
  const unbalancedEntries = await q(
    `SELECT e.id FROM journal_entries e
       JOIN journal_lines l ON l.journal_entry_id = e.id
      GROUP BY e.id
     HAVING COALESCE(SUM(l.debit_cents),0) <> COALESCE(SUM(l.credit_cents),0) LIMIT 50`);
  const staleProcessing = await q(
    `SELECT id, status, created_at FROM payment_intents
      WHERE status IN ('created','processing')
        AND created_at < now() - ($1 || ' minutes')::interval LIMIT 50`,
    [String(Math.max(0, Number(staleProcessingMinutes) || 0))]);
  const deadLetterWebhooks = await q(
    `SELECT id, provider_event_id, type, attempts, last_error FROM webhook_events WHERE status = 'dead_letter' LIMIT 50`);
  const webhookPaymentMismatch = await q(
    `SELECT w.id AS webhook_event_id, w.type, p.id AS payment_intent_id, p.status AS payment_status
       FROM webhook_events w JOIN payment_intents p ON p.id = w.payment_intent_id
      WHERE w.status = 'processed' AND w.type IN ('payment.succeeded','payment.completed','charge.succeeded')
        AND p.status NOT IN ('succeeded','refunded') LIMIT 50`);

  const checks = {
    succeeded_without_journal: succeededWithoutJournal,
    refunded_without_journal: refundedWithoutJournal,
    unbalanced_journal_entries: unbalancedEntries,
    stale_processing_payments: staleProcessing,
    dead_letter_webhooks: deadLetterWebhooks,
    webhook_payment_mismatches: webhookPaymentMismatch,
  };

  let providerComparison = null;
  if (Array.isArray(providerPayments)) {
    const mismatches = [];
    for (const item of providerPayments) {
      const internalStatus = (item.status || '').toLowerCase();
      const expected = PROVIDER_STATUS_MAP[internalStatus] || internalStatus;
      const { rows } = await pool.query('SELECT id, status FROM payment_intents WHERE id = $1', [item.payment_intent_id]);
      if (!rows[0]) {
        mismatches.push({ payment_intent_id: item.payment_intent_id, provider_status: item.status, internal_status: null, reason: 'missing_internal_payment' });
      } else if (rows[0].status !== expected) {
        mismatches.push({ payment_intent_id: item.payment_intent_id, provider_status: item.status, internal_status: rows[0].status, reason: 'status_mismatch' });
      }
    }
    providerComparison = { checked: providerPayments.length, mismatch_count: mismatches.length, mismatches };
  }

  const internalMismatchTotal = Object.values(checks).reduce((n, arr) => n + arr.length, 0);
  return {
    generated_at: new Date().toISOString(),
    summary: {
      internal_mismatch_total: internalMismatchTotal,
      provider_mismatch_total: providerComparison ? providerComparison.mismatch_count : null,
      healthy: internalMismatchTotal === 0 && (!providerComparison || providerComparison.mismatch_count === 0),
    },
    checks,
    ...(providerComparison ? { provider_comparison: providerComparison } : {}),
  };
}
