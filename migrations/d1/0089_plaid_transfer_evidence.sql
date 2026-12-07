-- Optional evidence follows the same staging and promotion boundary as the posting.
-- Previously synced rows continue to use their saved description and category.
ALTER TABLE plaid_sync_stage_transactions ADD COLUMN plaid_details_json TEXT
  CHECK (plaid_details_json IS NULL OR json_valid(plaid_details_json));
-- Raw descriptions can contain account numbers. Keep this provider evidence
-- outside the transaction table exposed by the owner's SQL reader.
CREATE TABLE IF NOT EXISTS fin_plaid_transaction_evidence (
  transaction_id INTEGER PRIMARY KEY REFERENCES fin_transactions(id) ON DELETE CASCADE,
  plaid_details_json TEXT NOT NULL CHECK (json_valid(plaid_details_json))
);
