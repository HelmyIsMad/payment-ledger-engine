import { getPool, closePool } from '../config/pool.js';

/** System / contra accounts every environment needs for balanced postings. */
export const SYSTEM_ACCOUNTS = [
  { code: '1000:operating_cash', name: 'Operating Cash', type: 'asset' },
  { code: '1010:processor_clearing', name: 'Processor Clearing', type: 'asset' },
  { code: '2000:customer_liabilities', name: 'Customer Liabilities', type: 'liability' },
  { code: '2900:payment_suspense', name: 'Payment Suspense', type: 'liability' },
  { code: '3000:opening_equity', name: 'Opening Balances Equity', type: 'equity' },
  { code: '4000:processing_revenue', name: 'Processing Revenue', type: 'revenue' },
  { code: '4010:fee_revenue', name: 'Fee Revenue', type: 'revenue' },
  { code: '5000:processing_expense', name: 'Processing Expense', type: 'expense' },
];

export async function seedSystemAccounts(pool = getPool()) {
  const byCode = {};
  for (const a of SYSTEM_ACCOUNTS) {
    const { rows } = await pool.query(
      `INSERT INTO accounts (code, name, type) VALUES ($1, $2, $3)
       ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, type = EXCLUDED.type
       RETURNING id, code`,
      [a.code, a.name, a.type],
    );
    byCode[a.code] = rows[0].id;
  }
  return byCode;
}

export async function getAccountByCode(pool, code) {
  const { rows } = await pool.query('SELECT * FROM accounts WHERE code = $1', [code]);
  return rows[0] || null;
}

import { fileURLToPath } from 'node:url';

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  seedSystemAccounts()
    .then(() => console.log('Seeded system accounts'))
    .catch((err) => {
      console.error('[seed] failed:', err.message);
      process.exitCode = 1;
    })
    .finally(() => closePool());
}
