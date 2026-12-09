import { before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { balanceOf, createAccount, fundAccount, pool, req, resetDb, startTestServer, systemId } from './helpers.js';

before(async (t) => { await startTestServer(t); });
beforeEach(async () => { await resetDb(); });

describe('double-entry ledger API', () => {
  test('balanced journal entry posts and balances derive from lines', async () => {
    const a = await createAccount();
    const entry = await fundAccount(a.id, 10_000);
    assert.ok(entry.id);
    assert.equal(entry.lines.length, 2);
    assert.equal((await balanceOf(a.id)).balance_cents, 10_000);
    // Signed convention: the credit side (opening equity) goes negative.
    assert.equal((await balanceOf(systemId('3000:opening_equity'))).balance_cents, -10_000);
    const fetched = await req('GET', `/api/ledger/journal-entries/${entry.id}`);
    assert.equal(fetched.status, 200);
    const debits = fetched.body.journal_entry.lines.reduce((s, l) => s + l.debit_cents, 0);
    const credits = fetched.body.journal_entry.lines.reduce((s, l) => s + l.credit_cents, 0);
    assert.equal(debits, credits);
  });

  test('unbalanced entry is rejected with 422 and posts nothing', async () => {
    const a = await createAccount();
    const b = await createAccount();
    const r = await req('POST', '/api/ledger/journal-entries', {
      body: { lines: [{ account_id: a.id, debit_cents: 700 }, { account_id: b.id, credit_cents: 699 }] },
    });
    assert.equal(r.status, 422);
    assert.equal(r.body.error.code, 'unbalanced_journal_entry');
    assert.equal((await balanceOf(a.id)).balance_cents, 0);
  });

  test('entry referencing a missing account is rejected', async () => {
    const a = await createAccount();
    const r = await req('POST', '/api/ledger/journal-entries', {
      body: {
        lines: [
          { account_id: a.id, debit_cents: 100 },
          { account_id: '00000000-0000-4000-8000-000000000000', credit_cents: 100 },
        ],
      },
    });
    assert.equal(r.status, 422);
  });

  test('duplicate reference is a 409', async () => {
    const a = await createAccount();
    const body = {
      reference: 'ref-dup-1',
      lines: [
        { account_id: a.id, debit_cents: 100 },
        { account_id: systemId('3000:opening_equity'), credit_cents: 100 },
      ],
    };
    assert.equal((await req('POST', '/api/ledger/journal-entries', { body })).status, 201);
    const second = await req('POST', '/api/ledger/journal-entries', { body });
    assert.equal(second.status, 409);
    assert.equal(second.body.error.code, 'duplicate_reference');
  });

  test('journal rows are append-only at the DB level', async () => {
    const a = await createAccount();
    const entry = await fundAccount(a.id, 500);
    await assert.rejects(
      pool.query('UPDATE journal_lines SET debit_cents = 999 WHERE journal_entry_id = $1', [entry.id]),
      /append-only/,
    );
    await assert.rejects(
      pool.query('DELETE FROM journal_entries WHERE id = $1', [entry.id]),
      /append-only/,
    );
    assert.equal((await balanceOf(a.id)).balance_cents, 500);
  });

  test('deferred DB trigger rejects an unbalanced entry committed directly', async () => {
    const a = await createAccount();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query("INSERT INTO journal_entries (source, memo) VALUES ('manual','x') RETURNING id");
      await client.query('INSERT INTO journal_lines (journal_entry_id, account_id, debit_cents) VALUES ($1,$2,100)', [rows[0].id, a.id]);
      await client.query('INSERT INTO journal_lines (journal_entry_id, account_id, credit_cents) VALUES ($1,$2,50)', [rows[0].id, systemId('3000:opening_equity')]);
      await assert.rejects(client.query('COMMIT'), /unbalanced/);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  });

  test('concurrent postings to the same accounts all land exactly once', async () => {
    const a = await createAccount();
    await fundAccount(a.id, 1_000);
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        req('POST', '/api/ledger/journal-entries', {
          body: {
            reference: `conc-${i}-${Date.now()}`,
            lines: [
              { account_id: a.id, debit_cents: 100 },
              { account_id: systemId('3000:opening_equity'), credit_cents: 100 },
            ],
          },
        })),
    );
    assert.ok(results.every((r) => r.status === 201), JSON.stringify(results.map((r) => r.status)));
    assert.equal((await balanceOf(a.id)).balance_cents, 2_000);
  });

  test('balance of unknown account is 404', async () => {
    const r = await req('GET', '/api/ledger/accounts/00000000-0000-4000-8000-000000000000/balance');
    assert.equal(r.status, 404);
  });
});
