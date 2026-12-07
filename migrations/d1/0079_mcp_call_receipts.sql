-- Appended after consent, renewal and identity in the combined offline tree.
-- Owner-hosted private responses, not telemetry or the security audit ledger.
CREATE TABLE IF NOT EXISTS mcp_call_receipts (
  request_key TEXT PRIMARY KEY,
  request_digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'complete')),
  result_json TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  CHECK ((state = 'pending' AND result_json IS NULL) OR
         (state = 'complete' AND result_json IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS mcp_call_receipts_expiry ON mcp_call_receipts(expires_at);
