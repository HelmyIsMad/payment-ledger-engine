/**
 * Local PostgreSQL via embedded binaries (no system installer needed).
 * Used only when no system PostgreSQL is running on PGPORT. Data lives in
 * .local-postgres/data (persistent). Run in its own terminal:
 *   npm run db:local
 * then: npm run db:migrate && npm run db:seed && npm run dev
 * If you have a system PostgreSQL, skip this script entirely and point
 * DATABASE_URL in .env at it.
 */
import EmbeddedPostgres from 'embedded-postgres';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const databaseDir = join(root, '.local-postgres', 'data');
const port = Number.parseInt(process.env.PGPORT || '5432', 10);
const user = process.env.PGUSER || 'postgres';
const password = process.env.PGPASSWORD || 'postgres';
const databases = [
  process.env.PGDATABASE || 'payment_ledger',
  'payment_ledger_test',
];

await mkdir(databaseDir, { recursive: true });

const pg = new EmbeddedPostgres({
  databaseDir,
  user,
  password,
  port,
  persistent: true,
  onLog: (msg) => process.stderr.write(String(msg)),
  onError: (msg) => process.stderr.write(String(msg)),
});

try {
  await pg.initialise();
} catch (err) {
  // Already initialised on restart — initialise() is not idempotent-safe.
  console.log('[local-pg] data dir already initialised:', err.message?.split('\n')[0]);
}
await pg.start();
console.log(`[local-pg] listening on 127.0.0.1:${port} (data: ${databaseDir})`);

for (const db of databases) {
  try {
    await pg.createDatabase(db);
    console.log(`[local-pg] created database ${db}`);
  } catch {
    console.log(`[local-pg] database ${db} already exists`);
  }
}
console.log('[local-pg] ready — leave this running; Ctrl+C to stop');

const shutdown = async () => {
  try { await pg.stop(); } catch { /* already stopped */ }
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
// Keep the event loop alive (embedded pg is a child process).
await new Promise(() => {});
