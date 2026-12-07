-- Tenant-wide posting ranges do not bind account_slug.
CREATE INDEX IF NOT EXISTS idx_fin_transactions_tenant_posted_on ON fin_transactions (tenant_id, posted_on);
