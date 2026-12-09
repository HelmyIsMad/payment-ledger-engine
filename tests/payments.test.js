import { before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { balanceOf, createAccount, fundAccount, pool, req, resetDb, startTestServer } from './helpers.js';

before(async (t) => { await startTestServer(t); });
beforeEach(async () => { await resetDb(); });

const key = (n) => ({ 'Idempotency-Key': `test-key-${n}-${Date.now()}-${Math.random()}` });

describe('accounts API', () => {
  test('create + duplicate code conflict + validation', async () => {
    const a = await createAccount();
    assert.equal(a.status, 'active');
    const dup = await req('POST', '/api/accounts', { body: { code: a.code, name: 'again', type: 'asset' } });
    assert.equal(dup.status, 409);
    const bad = await req('POST', '/api/accounts', { body: { code: 'x:1' } });
    assert.equal(bad.status, 422);
  });
});

describe('idempotent transfers/charges', () => {
  test('transfer settles and moves balances exactly once', async () => {
    const a = await createAccount();
    const b = await createAccount();
    await fundAccount(a.id, 10_000);
    const r = await req('POST', '/api/payments/transfers', {
      body: { source_account_id: a.id, destination_account_id: b.id, amount_cents: 3_000 },
      headers: key(1),
    });
    assert.equal(r.status, 201);
    assert.equal(r.body.payment.status, 'succeeded');
    assert.equal(r.body.payment.type, 'transfer');
    assert.ok(r.body.payment.journal_entry_id);
    assert.equal((await balanceOf(a.id)).balance_cents, 7_000);
    assert.equal((await balanceOf(b.id)).balance_cents, 3_000);
  });

  test('charge settles with type=charge', async () => {
    const a = await createAccount();
    const b = await createAccount();
    await fundAccount(a.id, 5_000);
    const r = await req('POST', '/api/payments/charges', {
      body: { source_account_id: a.id, destination_account_id: b.id, amount_cents: 1_234 },
      headers: key(2),
    });
    assert.equal(r.status, 201);
    assert.equal(r.body.payment.type, 'charge');
    assert.equal((await balanceOf(b.id)).balance_cents, 1_234);
  });

  test('replay of same key+payload returns same payment, no double-charge', async () => {
    const a = await createAccount();
    const b = await createAccount();
    await fundAccount(a.id, 10_000);
    const headers = key(3);
    const payload = { source_account_id: a.id, destination_account_id: b.id, amount_cents: 2_500 };
    const first = await req('POST', '/api/payments/transfers', { body: payload, headers });
    const replay = await req('POST', '/api/payments/transfers', { body: payload, headers });
    assert.equal(replay.status, 201);
    assert.equal(replay.headers.get('idempotent-replay'), 'true');
    assert.equal(replay.body.payment.id, first.body.payment.id);
    assert.equal((await balanceOf(a.id)).balance_cents, 7_500);
    const list = await req('GET', `/api/payments?account_id=${a.id}`);
    assert.equal(list.body.payments.length, 1);
  });

  test('same key with different payload is a 422 mismatch', async () => {
    const a = await createAccount();
    const b = await createAccount();
    await fundAccount(a.id, 10_000);
    const headers = key(4);
    await req('POST', '/api/payments/transfers', {
      body: { source_account_id: a.id, destination_account_id: b.id, amount_cents: 100 }, headers,
    });
    const r = await req('POST', '/api/payments/transfers', {
      body: { source_account_id: a.id, destination_account_id: b.id, amount_cents: 101 }, headers,
    });
    assert.equal(r.status, 422);
    assert.equal(r.body.error.code, 'idempotency_payload_mismatch');
  });

  test('missing Idempotency-Key is a 400', async () => {
    const a = await createAccount();
    const b = await createAccount();
    const r = await req('POST', '/api/payments/transfers', {
      body: { source_account_id: a.id, destination_account_id: b.id, amount_cents: 100 },
    });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'missing_idempotency_key');
  });

  test('insufficient funds records a failed payment and moves nothing', async () => {
    const a = await createAccount();
    const b = await createAccount();
    await fundAccount(a.id, 100);
    const headers = key(5);
    const payload = { source_account_id: a.id, destination_account_id: b.id, amount_cents: 500 };
    const r = await req('POST', '/api/payments/transfers', { body: payload, headers });
    assert.equal(r.status, 422);
    assert.equal(r.body.payment.status, 'failed');
    assert.equal(r.body.payment.failure_code, 'insufficient_funds');
    assert.equal(r.body.payment.journal_entry_id, null);
    assert.equal((await balanceOf(a.id)).balance_cents, 100);
    assert.equal((await balanceOf(b.id)).balance_cents, 0);
    const replay = await req('POST', '/api/payments/transfers', { body: payload, headers });
    assert.equal(replay.status, 422);
    assert.equal(replay.body.payment.id, r.body.payment.id);
  });

  test('concurrent duplicates execute exactly once', async () => {
    const a = await createAccount();
    const b = await createAccount();
    await fundAccount(a.id, 10_000);
    const headers = key(6);
    const payload = { source_account_id: a.id, destination_account_id: b.id, amount_cents: 4_000 };
    const results = await Promise.all(
      Array.from({ length: 5 }, () => req('POST', '/api/payments/transfers', { body: payload, headers })),
    );
    assert.ok(results.every((r) => r.status === 201), JSON.stringify(results.map((r) => r.status)));
    const ids = new Set(results.map((r) => r.body.payment.id));
    assert.equal(ids.size, 1);
    assert.equal((await balanceOf(a.id)).balance_cents, 6_000);
    assert.equal((await balanceOf(b.id)).balance_cents, 4_000);
  });

  test('invalid amounts and same-account transfers are rejected', async () => {
    const a = await createAccount();
    await fundAccount(a.id, 1_000);
    const neg = await req('POST', '/api/payments/transfers', {
      body: { source_account_id: a.id, destination_account_id: a.id, amount_cents: -5 }, headers: key(7),
    });
    assert.ok(neg.status >= 400);
    const zero = await req('POST', '/api/payments/transfers', {
      body: { source_account_id: a.id, destination_account_id: (await createAccount()).id, amount_cents: 0 }, headers: key(8),
    });
    assert.equal(zero.status, 422);
  });
});

describe('payment state transitions via API', () => {
  test('cancelling a succeeded payment is a 409; cancelling a created one works', async () => {
    const a = await createAccount();
    const b = await createAccount();
    await fundAccount(a.id, 10_000);
    const paid = await req('POST', '/api/payments/transfers', {
      body: { source_account_id: a.id, destination_account_id: b.id, amount_cents: 100 }, headers: key(9),
    });
    const cancelPaid = await req('POST', `/api/payments/${paid.body.payment.id}/cancel`);
    assert.equal(cancelPaid.status, 409);
    assert.equal(cancelPaid.body.error.code, 'invalid_state_transition');

    const { rows } = await pool.query(
      `INSERT INTO payment_intents (type,status,source_account_id,destination_account_id,amount_cents)
       VALUES ('transfer','created',$1,$2,100) RETURNING id`,
      [a.id, b.id],
    );
    const cancelled = await req('POST', `/api/payments/${rows[0].id}/cancel`);
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.payment.status, 'cancelled');
    const again = await req('POST', `/api/payments/${rows[0].id}/cancel`);
    assert.equal(again.status, 409);
  });

  test('refund reverses the journal, is idempotent, and cannot repeat', async () => {
    const a = await createAccount();
    const b = await createAccount();
    await fundAccount(a.id, 10_000);
    const paid = await req('POST', '/api/payments/transfers', {
      body: { source_account_id: a.id, destination_account_id: b.id, amount_cents: 3_000 }, headers: key(10),
    });
    const pid = paid.body.payment.id;
    const refundHeaders = key(11);
    const refund = await req('POST', `/api/payments/${pid}/refund`, { body: {}, headers: refundHeaders });
    assert.equal(refund.status, 200);
    assert.equal(refund.body.payment.status, 'refunded');
    assert.ok(refund.body.payment.refund_journal_entry_id);
    assert.equal((await balanceOf(a.id)).balance_cents, 10_000);
    assert.equal((await balanceOf(b.id)).balance_cents, 0);

    const replay = await req('POST', `/api/payments/${pid}/refund`, { body: {}, headers: refundHeaders });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.payment.id, pid);
    assert.equal((await balanceOf(a.id)).balance_cents, 10_000);

    const secondRefund = await req('POST', `/api/payments/${pid}/refund`, { body: {}, headers: key(12) });
    assert.equal(secondRefund.status, 409);
    assert.equal((await balanceOf(a.id)).balance_cents, 10_000);
  });
});
