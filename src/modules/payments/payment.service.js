import { getPool } from '../../config/pool.js';
import { withTransaction } from '../../db/transaction.js';
import { conflict, notFound, unprocessable } from '../../middleware/errors.js';
import { getBalanceTx, lockAccountsTx, postJournalEntryTx } from '../ledger/ledger.service.js';

/**
 * Payment intents + state machine.
 *   created -> processing -> succeeded -> refunded
 *   created/processing -> cancelled,  processing -> failed
 *   (terminal: failed / cancelled / refunded)
 * Every transition is an atomic conditional UPDATE guarded by BOTH the
 * expected status and the optimistic-lock `version` column, inside a DB
 * transaction that also locks the payment row and the involved accounts.
 * Execution is synchronous: a charge/transfer validates funds, posts the
 * journal entry and settles in one transaction (or records a failed intent
 * with no journal movement when funds are insufficient).
 */

export const PAYMENT_TRANSITIONS = {
  created: ['processing', 'cancelled'],
  processing: ['succeeded', 'failed', 'cancelled'],
  succeeded: ['refunded'],
  failed: [],
  cancelled: [],
  refunded: [],
};

export const canTransition = (from, to) => (PAYMENT_TRANSITIONS[from] || []).includes(to);

export function assertTransition(from, to) {
  if (!canTransition(from, to)) {
    throw conflict(`Invalid payment transition: ${from} -> ${to}`, 'invalid_state_transition', {
      from,
      to,
      allowed: PAYMENT_TRANSITIONS[from] || [],
    });
  }
}

function validatePaymentInput({ type, source_account_id, destination_account_id, amount_cents, currency = 'USD' }) {
  if (!['charge', 'transfer'].includes(type)) throw unprocessable(`Invalid payment type: ${type}`, 'invalid_payment');
  if (!source_account_id || !destination_account_id) throw unprocessable('source_account_id and destination_account_id are required', 'invalid_payment');
  if (source_account_id === destination_account_id) throw unprocessable('source and destination accounts must differ', 'invalid_payment');
  if (!Number.isSafeInteger(amount_cents) || amount_cents <= 0) throw unprocessable('amount_cents must be a positive integer', 'invalid_payment');
  if (!/^[A-Z]{3}$/.test(currency)) throw unprocessable('currency must be a 3-letter ISO code', 'invalid_payment');
  return { type, source_account_id, destination_account_id, amount_cents, currency };
}

/**
 * Conditional status update: `patch.__expectedVersion` (if given) adds a
 * `version = n` guard and is not itself a column. Fails with 409 if the row
 * changed concurrently.
 */
async function transitionTx(client, { id, from, to, patch = {} }) {
  assertTransition(from, to);
  const { __expectedVersion, ...columns } = patch;
  const params = [id, from, to];
  const sets = ['status = $3', 'version = version + 1', 'updated_at = now()'];
  for (const [col, value] of Object.entries(columns)) {
    params.push(value);
    sets.push(`${col} = $${params.length}`);
  }
  let versionGuard = '';
  if (__expectedVersion !== undefined) {
    params.push(__expectedVersion);
    versionGuard = ` AND version = $${params.length}`;
  }
  const { rows } = await client.query(
    `UPDATE payment_intents SET ${sets.join(', ')}
      WHERE id = $1 AND status = $2${versionGuard}
      RETURNING *`,
    params,
  );
  if (!rows[0]) {
    throw conflict(`Payment ${id} changed concurrently (expected status=${from})`, 'concurrent_modification');
  }
  return rows[0];
}

async function insertIntentTx(client, input, idempotencyKeyId, metadata) {
  const { rows } = await client.query(
    `INSERT INTO payment_intents (type, status, source_account_id, destination_account_id, amount_cents, currency, idempotency_key_id, metadata)
     VALUES ($1,'created',$2,$3,$4,$5,$6,$7::jsonb) RETURNING *`,
    [input.type, input.source_account_id, input.destination_account_id, input.amount_cents, input.currency, idempotencyKeyId || null, JSON.stringify(metadata || {})],
  );
  return rows[0];
}

/**
 * Settles a created/processing payment inside tx: funds check against the
 * locked source account, journal posting, transition to succeeded — or to
 * failed with no journal rows when funds are insufficient.
 * Caller must hold the payment row lock and have locked both accounts.
 */
async function settleTx(client, payment) {
  let current = payment;
  if (payment.status === 'created') {
    current = await transitionTx(client, {
      id: payment.id, from: 'created', to: 'processing',
      patch: { __expectedVersion: payment.version },
    });
  } else if (payment.status !== 'processing') {
    assertTransition(payment.status, 'succeeded'); // throws a clear 409
  }

  const sourceBalance = await getBalanceTx(client, payment.source_account_id);
  const amount = Number(payment.amount_cents);
  if (sourceBalance.balance_cents < amount) {
    return transitionTx(client, {
      id: payment.id, from: 'processing', to: 'failed',
      patch: {
        __expectedVersion: current.version,
        failure_code: 'insufficient_funds',
        failure_message: `Source balance ${sourceBalance.balance_cents} < required ${amount}`,
      },
    });
  }

  const journal = await postJournalEntryTx(client, {
    source: 'payment',
    paymentIntentId: payment.id,
    memo: `${payment.type} payment ${payment.id}`,
    lines: [
      { account_id: payment.destination_account_id, debit_cents: amount },
      { account_id: payment.source_account_id, credit_cents: amount },
    ],
  });
  return transitionTx(client, {
    id: payment.id, from: 'processing', to: 'succeeded',
    patch: { __expectedVersion: current.version, journal_entry_id: journal.id },
  });
}

/**
 * Full charge/transfer execution (handler for the idempotency executor).
 * Insufficient funds is a stored business outcome (422 + failed intent),
 * not a thrown error, so it snapshots/replays through the idempotency key.
 */
export async function executePayment(rawInput, idempotencyKeyId, pool = getPool()) {
  const input = validatePaymentInput({ ...rawInput, currency: rawInput.currency || 'USD' });
  const outcome = await withTransaction(async (client) => {
    const accounts = await lockAccountsTx(client, [input.source_account_id, input.destination_account_id]);
    for (const id of [input.source_account_id, input.destination_account_id]) {
      if (accounts.get(id).currency !== input.currency) {
        throw unprocessable(`Currency mismatch for account ${id}`, 'currency_mismatch');
      }
    }
    const intent = await insertIntentTx(client, input, idempotencyKeyId, rawInput.metadata);
    return settleTx(client, intent);
  }, pool);

  if (outcome.status === 'failed') {
    return {
      status: 422,
      body: { payment: outcome, error: { code: outcome.failure_code || 'payment_failed', message: outcome.failure_message || 'Payment failed' } },
      paymentIntentId: outcome.id,
    };
  }
  return { status: 201, body: { payment: outcome }, paymentIntentId: outcome.id };
}

/** Settles an existing created/processing intent (used by webhook processing). */
export async function settleExistingPayment(paymentId, pool = getPool()) {
  return withTransaction(async (client) => {
    const { rows } = await client.query('SELECT * FROM payment_intents WHERE id = $1 FOR UPDATE', [paymentId]);
    if (!rows[0]) throw notFound('Payment');
    if (rows[0].status === 'succeeded') return rows[0]; // already settled — idempotent
    await lockAccountsTx(client, [rows[0].source_account_id, rows[0].destination_account_id]);
    return settleTx(client, rows[0]);
  }, pool);
}

export async function failExistingPayment(paymentId, { failure_code = 'provider_failed', failure_message = 'Provider reported failure' } = {}, pool = getPool()) {
  return withTransaction(async (client) => {
    const { rows } = await client.query('SELECT * FROM payment_intents WHERE id = $1 FOR UPDATE', [paymentId]);
    if (!rows[0]) throw notFound('Payment');
    if (rows[0].status === 'failed') return rows[0];
    let current = rows[0];
    if (current.status === 'created') {
      current = await transitionTx(client, { id: current.id, from: 'created', to: 'processing', patch: { __expectedVersion: current.version } });
    }
    return transitionTx(client, {
      id: current.id, from: 'processing', to: 'failed',
      patch: { __expectedVersion: current.version, failure_code, failure_message },
    });
  }, pool);
}

export async function cancelPayment(paymentId, pool = getPool()) {
  return withTransaction(async (client) => {
    const { rows } = await client.query('SELECT * FROM payment_intents WHERE id = $1 FOR UPDATE', [paymentId]);
    if (!rows[0]) throw notFound('Payment');
    assertTransition(rows[0].status, 'cancelled');
    return transitionTx(client, { id: paymentId, from: rows[0].status, to: 'cancelled', patch: { __expectedVersion: rows[0].version } });
  }, pool);
}

/** Full refund: reversing journal entry + succeeded -> refunded, atomically. */
export async function refundPayment(paymentId, pool = getPool()) {
  const outcome = await withTransaction(async (client) => {
    const { rows } = await client.query('SELECT * FROM payment_intents WHERE id = $1 FOR UPDATE', [paymentId]);
    if (!rows[0]) throw notFound('Payment');
    const payment = rows[0];
    assertTransition(payment.status, 'refunded');
    await lockAccountsTx(client, [payment.source_account_id, payment.destination_account_id]);
    const amount = Number(payment.amount_cents);
    const journal = await postJournalEntryTx(client, {
      source: 'refund',
      paymentIntentId: payment.id,
      memo: `Refund of payment ${payment.id}`,
      lines: [
        { account_id: payment.source_account_id, debit_cents: amount },
        { account_id: payment.destination_account_id, credit_cents: amount },
      ],
    });
    return transitionTx(client, {
      id: payment.id, from: 'succeeded', to: 'refunded',
      patch: { __expectedVersion: payment.version, refund_journal_entry_id: journal.id },
    });
  }, pool);
  return { status: 200, body: { payment: outcome }, paymentIntentId: outcome.id };
}

export async function getPayment(paymentId, pool = getPool()) {
  const { rows } = await pool.query('SELECT * FROM payment_intents WHERE id = $1', [paymentId]);
  if (!rows[0]) throw notFound('Payment');
  return rows[0];
}

export async function listPayments({ status, account_id } = {}, pool = getPool()) {
  const clauses = [];
  const params = [];
  if (status) { params.push(status); clauses.push(`status = $${params.length}`); }
  if (account_id) { params.push(account_id); clauses.push(`(source_account_id = $${params.length} OR destination_account_id = $${params.length})`); }
  const { rows } = await pool.query(
    `SELECT * FROM payment_intents ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT 200`,
    params,
  );
  return rows;
}
