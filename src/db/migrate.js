import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPool, closePool } from '../config/pool.js';
import { withTransaction } from './transaction.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

export async function runMigrations(pool = getPool()) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
  const { rows: applied } = await pool.query('SELECT id FROM schema_migrations');
  const done = new Set(applied.map((r) => r.id));
  const files = (await readdir(MIGRATIONS_DIR))
    .filter((f) => f.endsWith('.sql'))
    .sort();
  const appliedNow = [];
  for (const file of files) {
    if (done.has(file)) continue;
    const sql = await readFile(join(MIGRATIONS_DIR, file), 'utf8');
    await withTransaction(async (client) => {
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (id) VALUES ($1)', [file]);
    }, pool);
    appliedNow.push(file);
  }
  return appliedNow;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  runMigrations()
    .then((appliedNow) => {
      console.log(appliedNow.length ? `Applied: ${appliedNow.join(', ')}` : 'Already up to date');
    })
    .catch((err) => {
      console.error('[migrate] failed:', err.message);
      process.exitCode = 1;
    })
    .finally(() => closePool());
}
