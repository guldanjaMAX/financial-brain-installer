-- Issued only via the freshly verified owner Cloudflare control plane. No raw
-- browser capability is durable, and ordinary invites/admin HTTP cannot issue.
CREATE TABLE IF NOT EXISTS owner_recovery_ceremonies (
  ceremony_hash TEXT PRIMARY KEY CHECK (length(ceremony_hash) = 64),
  installation TEXT NOT NULL,
  origin TEXT NOT NULL,
  prior_generation INTEGER NOT NULL CHECK (prior_generation > 0),
  challenge TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at AND expires_at - created_at <= 300000)
);
-- The NOT NULL scalar lookup is the transaction's compare-and-set guard. A
-- stale, expired or consumed ceremony aborts the ENTIRE batch, including audit.
CREATE TABLE IF NOT EXISTS owner_recovery_commits (
  event_id TEXT PRIMARY KEY,
  ceremony_hash TEXT NOT NULL UNIQUE,
  generation INTEGER NOT NULL CHECK (generation > 1),
  created_at INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS owner_recovery_commit_immutable
BEFORE UPDATE ON owner_recovery_commits
BEGIN SELECT RAISE(ABORT, 'recovery_commit_immutable'); END;
CREATE TRIGGER IF NOT EXISTS owner_recovery_commit_retained
BEFORE DELETE ON owner_recovery_commits
BEGIN SELECT RAISE(ABORT, 'recovery_commit_retained'); END;

-- Transaction-local fence for owner requests that can issue a new invite.
-- It is inserted and removed in the same batch; stale generations bind NULL
-- and abort every authority/audit projection rather than mint after recovery.
CREATE TABLE IF NOT EXISTS owner_auth_epoch_guards (
  operation_id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL CHECK (generation > 0)
);
