import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { validateLines } from '../src/modules/ledger/ledger.service.js';
import { assertTransition, canTransition } from '../src/modules/payments/payment.service.js';
import { canonicalStringify, requestHash } from '../src/modules/payments/idempotency.service.js';
import { computeSignature, verifySignature } from '../src/modules/webhooks/webhook.service.js';

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

describe('validateLines (double-entry rules)', () => {
  test('balanced entry passes', () => {
    const r = validateLines([
      { account_id: A, debit_cents: 500 },
      { account_id: B, credit_cents: 500 },
    ]);
    assert.equal(r.totalDebits, 500);
  });
  test('unbalanced entry is rejected', () => {
    assert.throws(
      () => validateLines([
        { account_id: A, debit_cents: 500 },
        { account_id: B, credit_cents: 400 },
      ]),
      (e) => e.code === 'unbalanced_journal_entry',
    );
  });
  test('single line is rejected', () => {
    assert.throws(() => validateLines([{ account_id: A, debit_cents: 5 }]), /at least 2 lines/);
  });
  test('line with both debit and credit is rejected', () => {
    assert.throws(() => validateLines([
      { account_id: A, debit_cents: 5, credit_cents: 5 },
      { account_id: B, credit_cents: 5 },
    ]));
  });
  test('non-integer or negative amounts are rejected', () => {
    assert.throws(() => validateLines([
      { account_id: A, debit_cents: 5.5 },
      { account_id: B, credit_cents: 5.5 },
    ]));
    assert.throws(() => validateLines([
      { account_id: A, debit_cents: -5 },
      { account_id: B, credit_cents: -5 },
    ]));
  });
});

describe('payment state machine', () => {
  test('valid transitions', () => {
    assert.equal(canTransition('created', 'processing'), true);
    assert.equal(canTransition('processing', 'succeeded'), true);
    assert.equal(canTransition('processing', 'failed'), true);
    assert.equal(canTransition('created', 'cancelled'), true);
    assert.equal(canTransition('succeeded', 'refunded'), true);
  });
  test('invalid transitions throw 409', () => {
    for (const [from, to] of [
      ['succeeded', 'failed'],
      ['failed', 'succeeded'],
      ['cancelled', 'processing'],
      ['refunded', 'succeeded'],
      ['created', 'succeeded'],
    ]) {
      assert.throws(() => assertTransition(from, to), (e) => e.status === 409 && e.code === 'invalid_state_transition');
    }
  });
});

describe('idempotency payload hashing', () => {
  test('key order does not matter', () => {
    assert.equal(canonicalStringify({ b: 1, a: { d: 4, c: 3 } }), canonicalStringify({ a: { c: 3, d: 4 }, b: 1 }));
    assert.equal(requestHash({ x: 1, y: 2 }), requestHash({ y: 2, x: 1 }));
  });
  test('different payloads hash differently', () => {
    assert.notEqual(requestHash({ amount: 100 }), requestHash({ amount: 101 }));
  });
});

describe('webhook signature verification', () => {
  const secret = 'unit-secret';
  const raw = '{"id":"evt_1","type":"payment.succeeded"}';
  test('valid signature verifies (sha256= prefix and bare hex)', () => {
    const sig = computeSignature(raw, secret);
    assert.equal(verifySignature(raw, sig, secret), true);
    assert.equal(verifySignature(raw, sig.replace('sha256=', ''), secret), true);
  });
  test('tampered body / wrong secret / missing header fail', () => {
    const sig = computeSignature(raw, secret);
    assert.equal(verifySignature(`${raw} `, sig, secret), false);
    assert.equal(verifySignature(raw, sig, 'other-secret'), false);
    assert.equal(verifySignature(raw, '', secret), false);
    assert.equal(verifySignature(raw, sig, ''), false);
  });
});
