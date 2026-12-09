import { before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { balanceOf, createAccount, cronHeaders, fundAccount, pool, req, resetDb, signWebhook, startTestServer } from './helpers.js';

before(async (t) => { await startTestServer(t); });
beforeEach(async () => { await resetDb(); });

let evtCounter = 0;
const evtId = () => `evt_${Date.now()}_${++evtCounter}_${Math.random().toString(36).slice(2, 8)}`;

async function processingPayment(amount = 1_000) {
  const a = await createAccount();
  const b = await createAccount();
  await fundAccount(a.id, 10_000);
  const { rows } = await pool.query(
    `INSERT INTO payment_intents (type,status,source_account_id,destination_account_id,amount_cents)
     VALUES ('transfer','processing',$1,$2,$3) RETURNING *`,
    [a.id, b.id, amount],
  );
  return { a, b, payment: rows[0] };
}

async function deliver(payload, { signature } = {}) {
  const raw = JSON.stringify(payload);
  return req('POST', '/api/webhooks/mock', {
    rawBody: raw,
    headers: {
      'content-type': 'application/json',
      'x-webhook-signature': signature ?? signWebhook(raw),
    },
  });
}

describe('webhook ingestion', () => {
  test('valid signed payment.succeeded settles the payment exactly once', async () => {
    const { a, b, payment } = await processingPayment(1_000);
    const r = await deliver({ id: evtId(), type: 'payment.succeeded', data: { payment_intent_id: payment.id } });
    assert.equal(r.status, 200);
    assert.equal(r.body.duplicate, false);
    assert.equal(r.body.event.status, 'processed');
    const after = await req('GET', `/api/payments/${payment.id}`);
    assert.equal(after.body.payment.status, 'succeeded');
    assert.equal((await balanceOf(a.id)).balance_cents, 9_000);
    assert.equal((await balanceOf(b.id)).balance_cents, 1_000);
  });

  test('redelivery of the same provider event is deduplicated', async () => {
    const { a, b, payment } = await processingPayment(2_000);
    const payload = { id: evtId(), type: 'payment.succeeded', data: { payment_intent_id: payment.id } };
    const first = await deliver(payload);
    const second = await deliver(payload);
    assert.equal(first.body.duplicate, false);
    assert.equal(second.body.duplicate, true);
    assert.equal(second.body.event.id, first.body.event.id);
    assert.equal((await balanceOf(a.id)).balance_cents, 8_000);
    assert.equal((await balanceOf(b.id)).balance_cents, 2_000);
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM webhook_events');
    assert.equal(rows[0].n, 1);
  });

  test('invalid signature is 401 and nothing is stored', async () => {
    const { payment } = await processingPayment();
    const r = await deliver(
      { id: evtId(), type: 'payment.succeeded', data: { payment_intent_id: payment.id } },
      { signature: 'sha256=deadbeef' },
    );
    assert.equal(r.status, 401);
    assert.equal(r.body.error.code, 'invalid_webhook_signature');
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM webhook_events');
    assert.equal(rows[0].n, 0);
    const after = await req('GET', `/api/payments/${payment.id}`);
    assert.equal(after.body.payment.status, 'processing');
  });

  test('payment.failed marks the payment failed with no journal movement', async () => {
    const { a, b, payment } = await processingPayment(1_500);
    const r = await deliver({ id: evtId(), type: 'payment.failed', data: { payment_intent_id: payment.id } });
    assert.equal(r.body.event.status, 'processed');
    const after = await req('GET', `/api/payments/${payment.id}`);
    assert.equal(after.body.payment.status, 'failed');
    assert.equal((await balanceOf(a.id)).balance_cents, 10_000);
    assert.equal((await balanceOf(b.id)).balance_cents, 0);
  });

  test('unknown event types are acknowledged and processed as no-ops', async () => {
    const r = await deliver({ id: evtId(), type: 'ping' });
    assert.equal(r.status, 200);
    assert.equal(r.body.event.status, 'processed');
  });

  test('malformed payload with a valid signature is a 422', async () => {
    const raw = JSON.stringify({ hello: 'world' });
    const r = await req('POST', '/api/webhooks/mock', {
      rawBody: raw,
      headers: { 'content-type': 'application/json', 'x-webhook-signature': signWebhook(raw) },
    });
    assert.equal(r.status, 422);
  });
});

describe('webhook retry and dead-letter handling', () => {
  test('processing failure schedules a retry, then dead-letters at max attempts', async () => {
    // Event references a payment that does not exist -> processing always fails.
    const missing = '00000000-0000-4000-8000-000000000000';
    const r = await deliver({ id: evtId(), type: 'payment.succeeded', data: { payment_intent_id: missing } });
    assert.equal(r.status, 200);
    assert.equal(r.body.event.status, 'failed');
    assert.equal(r.body.event.attempts, 1);
    assert.ok(r.body.event.next_retry_at);
    assert.match(r.body.event.last_error, /not found/i);

    const eventId = r.body.event.id;
    await pool.query('UPDATE webhook_events SET attempts = 4 WHERE id = $1', [eventId]);
    const retried = await req('POST', `/api/webhooks/${eventId}/retry`, { headers: cronHeaders() });
    assert.equal(retried.body.webhook_event.status, 'dead_letter');
    assert.equal(retried.body.webhook_event.attempts, 5);

    // Manual retry of a dead letter resets attempts and processes afresh.
    const revived = await req('POST', `/api/webhooks/${eventId}/retry`, { headers: cronHeaders() });
    assert.equal(revived.body.webhook_event.status, 'failed');
    assert.equal(revived.body.webhook_event.attempts, 1);
  });

  test('retry endpoint requires the cron secret', async () => {
    const r = await deliver({ id: evtId(), type: 'payment.succeeded', data: { payment_intent_id: '00000000-0000-4000-8000-000000000000' } });
    const noAuth = await req('POST', `/api/webhooks/${r.body.event.id}/retry`);
    assert.equal(noAuth.status, 401);
  });

  test('cron retry endpoint picks up due failed events', async () => {
    const r = await deliver({ id: evtId(), type: 'payment.succeeded', data: { payment_intent_id: '00000000-0000-4000-8000-000000000000' } });
    await pool.query('UPDATE webhook_events SET next_retry_at = now() - interval \'1 minute\' WHERE id = $1', [r.body.event.id]);
    const cron = await req('GET', '/api/cron/webhook-retries', { headers: cronHeaders() });
    assert.equal(cron.status, 200);
    assert.ok(cron.body.retried >= 1);
    const after = await req('GET', `/api/webhooks/${r.body.event.id}`);
    assert.equal(after.body.webhook_event.attempts, 2);
  });
});

describe('reconciliation', () => {
  test('clean state reports healthy', async () => {
    const r = await req('POST', '/api/reconciliation/run', { body: {}, headers: cronHeaders() });
    assert.equal(r.status, 200);
    assert.equal(r.body.reconciliation.summary.healthy, true);
    assert.equal(r.body.reconciliation.summary.internal_mismatch_total, 0);
  });

  test('stale processing payments and provider mismatches are reported', async () => {
    const { payment } = await processingPayment(700);
    await pool.query("UPDATE payment_intents SET created_at = now() - interval '2 hours' WHERE id = $1", [payment.id]);
    const r = await req('POST', '/api/reconciliation/run', {
      body: { provider_payments: [{ payment_intent_id: payment.id, status: 'succeeded' }] },
      headers: cronHeaders(),
    });
    const rec = r.body.reconciliation;
    assert.equal(rec.summary.healthy, false);
    assert.equal(rec.checks.stale_processing_payments.length, 1);
    assert.equal(rec.checks.stale_processing_payments[0].id, payment.id);
    assert.equal(rec.provider_comparison.checked, 1);
    assert.equal(rec.provider_comparison.mismatch_count, 1);
    assert.equal(rec.provider_comparison.mismatches[0].internal_status, 'processing');
  });

  test('reconciliation requires the cron secret', async () => {
    const r = await req('POST', '/api/reconciliation/run', { body: {} });
    assert.equal(r.status, 401);
  });
});
