import { getPool } from '../../config/pool.js';
import { withTransaction } from '../../db/transaction.js';
import { AppError, notFound, unprocessable } from '../../middleware/errors.js';

/**
 * Double-entry ledger core.
 * Convention: balance_cents(account) = SUM(debit_cents) - SUM(credit_cents)
 * over its journal_lines (signed). Every entry balances (debits = credits),
 * enforced here for a good API error AND by a deferred DB trigger at COMMIT.
 * Lines are append-only (DB trigger blocks UPDATE/DELETE); there is no
 * stored balance column to silently overwrite.
 */

export function validateLines(lines) {
  if (!Array.isArray(lines) || lines.length < 2) {
    throw unprocessable('A journal entry needs at least 2 lines', 'invalid_journal_lines');
  }
  let debits = 0;
  let credits = 0;
  for (const [i, line] of lines.entries()) {
    if (!line || typeof line !== 'object') {
      throw unprocessable(`Line ${i} must be an object`, 'invalid_journal_lines');
    }
    const debit = line.debit_cents ?? 0;
    const credit = line.credit_cents ?? 0;
    if (!Number.isSafeInteger(debit) || !Number.isSafeInteger(credit) || debit < 0 || credit < 0) {
      throw unprocessable(`Line ${i} amounts must be non-negative integer cents`, 'invalid_journal_lines');
    }
    if (!((debit > 0 && credit === 0) || (credit > 0 && debit === 0))) {
      throw unprocessable(`Line ${i} must have exactly one of debit_cents / credit_cents > 0`, 'invalid_journal_lines');
    }
    if (!line.account_id) {
      throw unprocessable(`Line ${i} is missing account_id`, 'invalid_journal_lines');
    }
    debits += debit;
    credits += credit;
  }
  if (debits !== credits || debits === 0) {
    throw unprocessable(
      `Journal entry is unbalanced: debits=${debits} credits=${credits}`,
      'unbalanced_journal_entry',
      { total_debits_cents: debits, total_credits_cents: credits },
    );
  }
  return { totalDebits: debits, totalCredits: credits };
}

/**
 * Locks account rows FOR UPDATE in deterministic id order (deadlock-free
 * ordering across concurrent posters touching overlapping account sets).
 * Must be called inside a transaction. Returns Map<accountId, accountRow>.
 */
export async function lockAccountsTx(client, accountIds) {
  const ids = [...new Set(accountIds)].sort();
  const { rows } = await client.query(
    'SELECT id, code, name, type, currency, status FROM accounts WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE',
    [ids],
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const id of ids) {
    if (!byId.has(id)) throw unprocessable(`Account not found: ${id}`, 'account_not_found');
    if (byId.get(id).status !== 'active') {
      throw unprocessable(`Account is not active: ${id}`, 'account_not_active');
    }
  }
  return byId;
}

/** Balance inside an existing transaction client (assumes accounts locked if caller needs exclusion). */
export async function getBalanceTx(client, accountId) {
  const { rows } = await client.query(
    `SELECT a.id AS account_id, a.code, a.name, a.type, a.currency,
            COALESCE(SUM(l.debit_cents), 0)::bigint  AS total_debits_cents,
            COALESCE(SUM(l.credit_cents), 0)::bigint AS total_credits_cents
       FROM accounts a
       LEFT JOIN journal_lines l ON l.account_id = a.id
      WHERE a.id = $1
      GROUP BY a.id`,
    [accountId],
  );
  if (!rows[0]) throw notFound('Account');
  const r = rows[0];
  const debits = Number(r.total_debits_cents);
  const credits = Number(r.total_credits_cents);
  return {
    account_id: r.account_id,
    code: r.code,
    name: r.name,
    type: r.type,
    currency: r.currency,
    balance_cents: debits - credits, // signed convention, see header
    total_debits_cents: debits,
    total_credits_cents: credits,
  };
}

export const getAccountBalance = (accountId, pool = getPool()) => getBalanceTx(pool, accountId);

/**
 * Inserts a journal entry + lines inside an existing transaction.
 * Caller is responsible for BEGIN/COMMIT and for locking accounts first
 * (lockAccountsTx). The deferred trigger re-validates balance at COMMIT.
 */
export async function postJournalEntryTx(client, { lines, memo, reference, source = 'manual', paymentIntentId = null, metadata = {} }) {
  validateLines(lines);
  let entryId;
  try {
    const { rows } = await client.query(
      `INSERT INTO journal_entries (reference, source, payment_intent_id, memo, metadata)
       VALUES ($1, $2, $3, $4, $5::jsonb) RETURNING id`,
      [reference || null, source, paymentIntentId, memo || null, JSON.stringify(metadata)],
    );
    entryId = rows[0].id;
  } catch (err) {
    if (err.code === '23505') {
      throw new AppError(409, 'duplicate_reference', `Duplicate journal reference: ${reference}`);
    }
    throw err;
  }
  const inserted = [];
  for (const line of lines) {
    const { rows } = await client.query(
      `INSERT INTO journal_lines (journal_entry_id, account_id, debit_cents, credit_cents, memo)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, journal_entry_id, account_id, debit_cents::bigint AS debit_cents, credit_cents::bigint AS credit_cents, memo, created_at`,
      [entryId, line.account_id, line.debit_cents ?? 0, line.credit_cents ?? 0, line.memo || memo || null],
    );
    inserted.push({ ...rows[0], debit_cents: Number(rows[0].debit_cents), credit_cents: Number(rows[0].credit_cents) });
  }
  return { id: entryId, reference: reference || null, source, payment_intent_id: paymentIntentId, memo: memo || null, metadata, lines: inserted };
}

/** Standalone posting: validates, locks accounts, posts — all in one tx. */
export async function postJournalEntry(input, pool = getPool()) {
  return withTransaction(async (client) => {
    await lockAccountsTx(client, input.lines.map((l) => l.account_id));
    return postJournalEntryTx(client, input);
  }, pool);
}

export async function getJournalEntry(entryId, pool = getPool()) {
  const { rows } = await pool.query('SELECT * FROM journal_entries WHERE id = $1', [entryId]);
  if (!rows[0]) throw notFound('Journal entry');
  const { rows: lines } = await pool.query(
    `SELECT id, account_id, debit_cents::bigint AS debit_cents, credit_cents::bigint AS credit_cents, memo, created_at
       FROM journal_lines WHERE journal_entry_id = $1 ORDER BY created_at, id`,
    [entryId],
  );
  return {
    ...rows[0],
    lines: lines.map((l) => ({ ...l, debit_cents: Number(l.debit_cents), credit_cents: Number(l.credit_cents) })),
  };
}

export async function createAccount({ code, name, type, currency = 'USD' }, pool = getPool()) {
  if (!code || !name || !type) {
    throw unprocessable('code, name and type are required', 'invalid_account');
  }
  if (!['asset', 'liability', 'equity', 'revenue', 'expense'].includes(type)) {
    throw unprocessable(`Invalid account type: ${type}`, 'invalid_account');
  }
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw unprocessable('currency must be a 3-letter ISO code', 'invalid_account');
  }
  try {
    const { rows } = await pool.query(
      `INSERT INTO accounts (code, name, type, currency) VALUES ($1,$2,$3,$4) RETURNING *`,
      [code, name, type, currency],
    );
    return rows[0];
  } catch (err) {
    if (err.code === '23505') throw new AppError(409, 'duplicate_account_code', `Account code already exists: ${code}`);
    throw err;
  }
}

export async function getAccount(accountId, pool = getPool()) {
  const { rows } = await pool.query('SELECT * FROM accounts WHERE id = $1', [accountId]);
  if (!rows[0]) throw notFound('Account');
  return rows[0];
}

export async function listAccounts(pool = getPool()) {
  const { rows } = await pool.query('SELECT * FROM accounts ORDER BY code');
  return rows;
}
