import { createHmac } from 'node:crypto';
import app from '../src/app.js';
import { getPool, closePool } from '../src/config/pool.js';
import { runMigrations } from '../src/db/migrate.js';
import { seedSystemAccounts } from '../src/db/seed.js';

export const pool = getPool();

let server;
let base;
let systemByCode = {};

export async function startTestServer(t) {
  await runMigrations(pool);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((r) => server.close(r));
    await closePool();
  });
  return base;
}

/** Wipes all domain tables and re-seeds system accounts. Returns code->id map. */
export async function resetDb() {
  await pool.query(
    'TRUNCATE webhook_events, payment_intents, idempotency_keys, journal_lines, journal_entries, accounts RESTART IDENTITY CASCADE',
  );
  systemByCode = await seedSystemAccounts(pool);
  return systemByCode;
}

export const systemId = (code) => systemByCode[code];

export async function req(method, path, { body, headers = {}, rawBody } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: rawBody !== undefined ? rawBody : body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* empty body */ }
  return { status: res.status, headers: res.headers, body: json };
}

let counter = 0;
export async function createAccount({ type = 'asset', currency = 'USD', prefix = 'acct' } = {}) {
  counter += 1;
  const code = `${prefix}:${Date.now()}:${counter}:${Math.random().toString(36).slice(2, 8)}`;
  const r = await req('POST', '/api/accounts', { body: { code, name: code, type, currency } });
  if (r.status !== 201) throw new Error(`createAccount failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.account;
}

/** Funds an account with a balanced journal entry against opening equity. */
export async function fundAccount(accountId, amountCents) {
  counter += 1;
  const r = await req('POST', '/api/ledger/journal-entries', {
    body: {
      reference: `seed-fund-${Date.now()}-${counter}`,
      lines: [
        { account_id: accountId, debit_cents: amountCents },
        { account_id: systemId('3000:opening_equity'), credit_cents: amountCents },
      ],
    },
  });
  if (r.status !== 201) throw new Error(`fundAccount failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.journal_entry;
}

export async function balanceOf(accountId) {
  const r = await req('GET', `/api/ledger/accounts/${accountId}/balance`);
  if (r.status !== 200) throw new Error(`balanceOf failed: ${r.status}`);
  return r.body.balance;
}

export function signWebhook(rawBody, secret = process.env.WEBHOOK_SECRET) {
  return `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
}

export const cronHeaders = () => ({ 'x-cron-secret': process.env.CRON_SECRET });
