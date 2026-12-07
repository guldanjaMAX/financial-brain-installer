-- Plaid already refreshes in the Worker. One durable owner per Item makes the
-- PC daily wake a health-only check after handoff. Cursors stay in their existing
-- ledger sync window; ownership changes never copy or reset them.
ALTER TABLE bank_feed_items ADD COLUMN refresh_owner TEXT NOT NULL DEFAULT 'cloud'
  CHECK (refresh_owner IN ('cloud','laptop'));
ALTER TABLE plaid_sync_leases ADD COLUMN refresh_actor TEXT NOT NULL DEFAULT 'cloud'
  CHECK (refresh_actor IN ('cloud','laptop'));
