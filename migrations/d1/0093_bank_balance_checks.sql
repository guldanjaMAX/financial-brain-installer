-- 0089 is reserved by the joined build. This diagnostic never changes ledger rows.
CREATE TABLE IF NOT EXISTS bank_balance_checks (
  tenant_id TEXT NOT NULL,
  item_ref TEXT NOT NULL,
  account_ref TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('plaid','simplefin')),
  checked_at TEXT NOT NULL,
  as_of TEXT,
  currency TEXT,
  account_slug TEXT,
  identity_json TEXT,
  anchor_json TEXT CHECK(anchor_json IS NULL OR json_valid(anchor_json)),
  bank_position_minor INTEGER,
  computed_position_minor INTEGER,
  gap_minor INTEGER,
  pending_net_minor INTEGER,
  pending_count INTEGER,
  ledger_fingerprint TEXT,
  unresolved_gap INTEGER NOT NULL DEFAULT 0 CHECK(unresolved_gap IN (0,1)),
  state TEXT NOT NULL CHECK(state IN ('match','gap','pending_gap','opening_required',
    'account_missing','provider_unavailable','time_unverified','ledger_unverified')),
  PRIMARY KEY(tenant_id,item_ref,account_ref)
);

-- The live Plaid read budget is reserved before transport, independently of
-- storing account results. A failed receipt must not spend the budget again.
CREATE TABLE IF NOT EXISTS bank_balance_check_attempts (
  tenant_id TEXT NOT NULL,
  item_ref TEXT NOT NULL,
  attempt_day TEXT NOT NULL,
  PRIMARY KEY(tenant_id,item_ref)
);
