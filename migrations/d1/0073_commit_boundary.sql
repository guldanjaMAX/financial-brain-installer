-- Restart-safe at every statement boundary. Reapplying must preserve a pause,
-- its epoch, and all replay receipts rather than resetting live admission.
CREATE TABLE IF NOT EXISTS write_barrier (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  state TEXT NOT NULL CHECK (state IN ('open','paused')),
  epoch INTEGER NOT NULL,
  reason TEXT,
  changed_at TEXT NOT NULL
);

INSERT OR IGNORE INTO write_barrier (id, state, epoch, reason, changed_at)
VALUES (1, 'open', 1, 'install', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

CREATE TABLE IF NOT EXISTS commit_receipts (
  idempotency_key TEXT PRIMARY KEY NOT NULL,
  identity_key TEXT NOT NULL,
  revision_order INTEGER NOT NULL,
  revision_key TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS commit_receipts_revision
ON commit_receipts (identity_key, revision_order DESC);
