-- Offline integration candidate. The authenticated event/checkpoint producer
-- and verified sender must be supplied before any route enables this surface.
CREATE TABLE IF NOT EXISTS owner_mail_addresses (
  owner_hash TEXT NOT NULL,
  brain_hash TEXT NOT NULL,
  address TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (owner_hash, brain_hash)
);

CREATE TABLE IF NOT EXISTS owner_mail_address_changes (
  owner_hash TEXT NOT NULL,
  brain_hash TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  nonce TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (owner_hash, brain_hash, operation_id),
  UNIQUE (owner_hash, brain_hash, nonce),
  UNIQUE (owner_hash, brain_hash, version)
);

CREATE TABLE IF NOT EXISTS owner_mail_receipts (
  owner_hash TEXT NOT NULL,
  brain_hash TEXT NOT NULL,
  receipt_id TEXT NOT NULL,
  logical_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  checkpoint_json TEXT NOT NULL,
  recipients_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (owner_hash, brain_hash, receipt_id),
  UNIQUE (owner_hash, brain_hash, logical_key)
);

-- A retained event belongs to one logical receipt. Grouping and retries cannot
-- quietly send the same event as another logical notice or alter its facts.
CREATE TABLE IF NOT EXISTS owner_mail_events (
  owner_hash TEXT NOT NULL,
  brain_hash TEXT NOT NULL,
  event_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  receipt_id TEXT NOT NULL,
  event_json TEXT NOT NULL,
  PRIMARY KEY (owner_hash, brain_hash, event_id),
  UNIQUE (owner_hash, brain_hash, sequence),
  FOREIGN KEY (owner_hash, brain_hash, receipt_id)
    REFERENCES owner_mail_receipts(owner_hash, brain_hash, receipt_id)
);

CREATE TABLE IF NOT EXISTS owner_mail_outbox (
  owner_hash TEXT NOT NULL,
  brain_hash TEXT NOT NULL,
  receipt_id TEXT NOT NULL,
  recipient_slot INTEGER NOT NULL CHECK (recipient_slot IN (0, 1)),
  address TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'sending', 'retry', 'accepted', 'delivered')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at INTEGER NOT NULL,
  lease_token TEXT,
  lease_until INTEGER,
  problem TEXT CHECK (problem IS NULL OR problem IN
    ('transport_unknown', 'throttled', 'rejected', 'unknown', 'adapter_invalid', 'receipt_invalid')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (owner_hash, brain_hash, receipt_id, recipient_slot),
  FOREIGN KEY (owner_hash, brain_hash, receipt_id)
    REFERENCES owner_mail_receipts(owner_hash, brain_hash, receipt_id)
);

CREATE INDEX IF NOT EXISTS owner_mail_outbox_due
  ON owner_mail_outbox(owner_hash, brain_hash, state, next_attempt_at, lease_until);
