# Payment & Ledger Engine

Live demo: https://payment-ledger-engine.vercel.app

## What is this?

A payment backend built with **Node.js, Express, and PostgreSQL**, designed around a double-entry ledger instead of mutable balances:

- Every movement of money is a balanced journal entry (debits = credits), stored as append-only lines — balances are always derived, never overwritten.
- Payments/transfers are **idempotent**: retrying with the same `Idempotency-Key` never double-charges.
- Concurrency-safe: PostgreSQL transactions, row-level locking, and version-checked state transitions (no in-memory locks, so it works serverless on Vercel).
- Webhooks with HMAC signature verification, deduplication, retries with dead-lettering, plus a reconciliation endpoint.
- All money is integer cents. Automated tests (42) run against a real PostgreSQL database.

## Installation

Requirements: **Node.js 18+** and a PostgreSQL database — either a system PostgreSQL on port 5432, or the bundled embedded one (step 3, no install needed).

```bash
git clone https://github.com/HelmyIsMad/payment-ledger-engine.git
cd payment-ledger-engine
npm install
cp .env.example .env
```

Edit `.env` if needed (defaults point to `postgres://postgres:postgres@127.0.0.1:5432/payment_ledger`); create the databases if you use a system PostgreSQL:

```bash
createdb payment_ledger
createdb payment_ledger_test
```

Then start the database and the app:

```bash
npm run db:local     # embedded PostgreSQL — only if you don't have one running (separate terminal)
npm run db:migrate   # create tables
npm run db:seed      # seed system accounts
npm run dev          # http://127.0.0.1:3000
```

Run the tests (uses `payment_ledger_test`):

```bash
cp .env.test.example .env.test
npm test
```

## Try it out

Health check:

```bash
curl http://127.0.0.1:3000/api/health
```

Create two accounts, then fund the first one with a balanced journal entry (the second line is the seeded `3000:opening_equity` system account — get its id from `GET /api/accounts`):

```bash
A=$(curl -s -X POST localhost:3000/api/accounts -H 'content-type: application/json' \
  -d '{"code":"1001:alice","name":"Alice","type":"asset"}' | sed -E 's/.*"id":"([^"]+)".*/\1/')
B=$(curl -s -X POST localhost:3000/api/accounts -H 'content-type: application/json' \
  -d '{"code":"1001:bob","name":"Bob","type":"asset"}' | sed -E 's/.*"id":"([^"]+)".*/\1/')
curl -s localhost:3000/api/accounts   # find 3000:opening_equity id -> EQ

curl -s -X POST localhost:3000/api/ledger/journal-entries -H 'content-type: application/json' \
  -d "{\"lines\":[{\"account_id\":\"$A\",\"debit_cents\":10000},{\"account_id\":\"$EQ\",\"credit_cents\":10000}]}"
```

Transfer money with an idempotency key:

```bash
curl -s -X POST localhost:3000/api/payments/transfers \
  -H 'content-type: application/json' -H 'Idempotency-Key: demo-1' \
  -d "{\"source_account_id\":\"$A\",\"destination_account_id\":\"$B\",\"amount_cents\":2500}"
```

Run the exact same command again — you get the **same payment back** (with an `Idempotent-Replay: true` header) instead of a second charge. Change the amount with the same key and you get a `422 idempotency_payload_mismatch`.

Check the balances:

```bash
curl -s localhost:3000/api/ledger/accounts/$A/balance   # Alice: 7500
curl -s localhost:3000/api/ledger/accounts/$B/balance   # Bob:   2500
```

More endpoints: `POST /api/payments/charges`, `GET /api/payments`, `POST /api/payments/:id/refund`, `POST /api/webhooks/:provider` (signed with `WEBHOOK_SECRET` as `x-webhook-signature: sha256=<hmac>` over the raw body), and `POST /api/reconciliation/run` (protected by `CRON_SECRET`).
