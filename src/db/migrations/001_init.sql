-- 001_init.sql — Payment & Ledger Engine initial schema
-- Money is always integer cents (BIGINT). Balances are DERIVED from
-- journal_lines (SUM(debit) - SUM(credit), signed convention); there is no
-- stored balance column to overwrite. journal_* rows are append-only.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------------------------------------------------------------- accounts
CREATE TABLE IF NOT EXISTS accounts (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code        TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  type        TEXT NOT NULL CHECK (type IN ('asset','liability','equity','revenue','expense')),
  currency    CHAR(3) NOT NULL DEFAULT 'USD',
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','closed')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ----------------------------------------------------------- journal entries
CREATE TABLE IF NOT EXISTS journal_entries (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  reference         TEXT UNIQUE,
  source            TEXT NOT NULL DEFAULT 'manual'
                      CHECK (source IN ('manual','payment','refund','adjustment','webhook')),
  payment_intent_id UUID,
  memo              TEXT,
  metadata          JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS journal_lines (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  journal_entry_id  UUID NOT NULL REFERENCES journal_entries(id) ON DELETE RESTRICT,
  account_id        UUID NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  debit_cents       BIGINT NOT NULL DEFAULT 0 CHECK (debit_cents >= 0),
  credit_cents      BIGINT NOT NULL DEFAULT 0 CHECK (credit_cents >= 0),
  memo              TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Exactly one side of a line is non-zero.
  CHECK ((debit_cents > 0 AND credit_cents = 0) OR (credit_cents > 0 AND debit_cents = 0))
);

CREATE INDEX IF NOT EXISTS idx_journal_lines_entry   ON journal_lines (journal_entry_id);
CREATE INDEX IF NOT EXISTS idx_journal_lines_account ON journal_lines (account_id);
CREATE INDEX IF NOT EXISTS idx_journal_entries_payment ON journal_entries (payment_intent_id);

-- FK from journal_entries to payment_intents (created below) is added after
-- payment_intents exists, as ALTER TABLE at the end of this migration.

-- ------------------------------------------------------------- idempotency
CREATE TABLE IF NOT EXISTS idempotency_keys (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scope           TEXT NOT NULL,             -- e.g. 'POST /api/payments/transfers'
  key             TEXT NOT NULL,             -- client Idempotency-Key header value
  request_hash    TEXT NOT NULL,             -- sha256 of canonical request payload
  status          TEXT NOT NULL DEFAULT 'in_progress'
                    CHECK (status IN ('in_progress','completed','failed')),
  response_status INTEGER,
  response_body   JSONB,
  payment_intent_id UUID,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at    TIMESTAMPTZ,
  UNIQUE (scope, key)
);

-- ------------------------------------------------------------ payment intents
CREATE TABLE IF NOT EXISTS payment_intents (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  type                TEXT NOT NULL CHECK (type IN ('charge','transfer')),
  status              TEXT NOT NULL DEFAULT 'created'
                        CHECK (status IN ('created','processing','succeeded','failed','cancelled','refunded')),
  source_account_id   UUID NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  destination_account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  amount_cents        BIGINT NOT NULL CHECK (amount_cents > 0),
  currency            CHAR(3) NOT NULL DEFAULT 'USD',
  idempotency_key_id  UUID UNIQUE REFERENCES idempotency_keys(id) ON DELETE SET NULL,
  journal_entry_id    UUID UNIQUE REFERENCES journal_entries(id) ON DELETE SET NULL,
  refund_journal_entry_id UUID UNIQUE REFERENCES journal_entries(id) ON DELETE SET NULL,
  failure_code        TEXT,
  failure_message     TEXT,
  metadata            JSONB NOT NULL DEFAULT '{}'::jsonb,
  version             INTEGER NOT NULL DEFAULT 1,  -- optimistic-lock version
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (source_account_id <> destination_account_id)
);

CREATE INDEX IF NOT EXISTS idx_payments_status ON payment_intents (status);
CREATE INDEX IF NOT EXISTS idx_payments_source ON payment_intents (source_account_id);
CREATE INDEX IF NOT EXISTS idx_payments_destination ON payment_intents (destination_account_id);

ALTER TABLE journal_entries
  ADD CONSTRAINT fk_journal_entries_payment
  FOREIGN KEY (payment_intent_id) REFERENCES payment_intents(id) ON DELETE SET NULL;

ALTER TABLE idempotency_keys
  ADD CONSTRAINT fk_idempotency_payment
  FOREIGN KEY (payment_intent_id) REFERENCES payment_intents(id) ON DELETE SET NULL;

-- ------------------------------------------------------------ webhook events
CREATE TABLE IF NOT EXISTS webhook_events (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider            TEXT NOT NULL DEFAULT 'mock',
  provider_event_id   TEXT NOT NULL,
  type                TEXT NOT NULL,
  payload             JSONB NOT NULL,
  signature           TEXT,
  status              TEXT NOT NULL DEFAULT 'received'
                        CHECK (status IN ('received','processing','processed','failed','dead_letter')),
  attempts            INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts        INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts > 0),
  next_retry_at       TIMESTAMPTZ,
  last_error          TEXT,
  payment_intent_id   UUID REFERENCES payment_intents(id) ON DELETE SET NULL,
  processed_at        TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_event_id)   -- event deduplication
);

CREATE INDEX IF NOT EXISTS idx_webhooks_status_retry ON webhook_events (status, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_webhooks_payment ON webhook_events (payment_intent_id);

-- ------------------------------------------- integrity triggers (append-only)
-- Deferred balanced-entry check: every journal entry must have >= 2 lines
-- and SUM(debit) = SUM(credit) at COMMIT time.
CREATE OR REPLACE FUNCTION check_journal_entry_balanced() RETURNS trigger AS $$
DECLARE
  entry_id   UUID;
  line_count BIGINT;
  total_debit  BIGINT;
  total_credit BIGINT;
BEGIN
  entry_id := COALESCE(NEW.journal_entry_id, OLD.journal_entry_id);
  SELECT count(*), COALESCE(sum(debit_cents),0), COALESCE(sum(credit_cents),0)
    INTO line_count, total_debit, total_credit
  FROM journal_lines WHERE journal_entry_id = entry_id;
  IF line_count < 2 THEN
    RAISE EXCEPTION 'journal entry % must have at least 2 lines', entry_id USING ERRCODE = '23514';
  END IF;
  IF total_debit <> total_credit OR total_debit = 0 THEN
    RAISE EXCEPTION 'journal entry % is unbalanced: debits=% credits=%', entry_id, total_debit, total_credit
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_journal_lines_balanced ON journal_lines;
CREATE CONSTRAINT TRIGGER trg_journal_lines_balanced
  AFTER INSERT OR UPDATE OR DELETE ON journal_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_journal_entry_balanced();

-- Append-only: posted journal rows can never be updated or deleted.
CREATE OR REPLACE FUNCTION prevent_journal_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'journal rows are append-only (% on %)', TG_OP, TG_TABLE_NAME USING ERRCODE = '55000';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_journal_entries_append_only ON journal_entries;
CREATE TRIGGER trg_journal_entries_append_only
  BEFORE UPDATE OR DELETE ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION prevent_journal_mutation();

DROP TRIGGER IF EXISTS trg_journal_lines_append_only ON journal_lines;
CREATE TRIGGER trg_journal_lines_append_only
  BEFORE UPDATE OR DELETE ON journal_lines
  FOR EACH ROW EXECUTE FUNCTION prevent_journal_mutation();
