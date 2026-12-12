-- Decouple saved summaries from the optional guidance setting. Keep existing
-- receipts and classify every summary as unverified conversation context.
CREATE TABLE IF NOT EXISTS conversation_summaries_0103 (
  owner_id TEXT NOT NULL CHECK (owner_id = 'primary'),
  id TEXT NOT NULL,
  saved_at TEXT NOT NULL,
  policy_revision INTEGER NOT NULL CHECK (policy_revision >= 0),
  channel TEXT NOT NULL CHECK (channel IN ('local_mcp', 'remote_mcp')),
  title TEXT NOT NULL,
  as_of TEXT NOT NULL,
  summary_json TEXT NOT NULL CHECK (json_valid(summary_json) AND length(CAST(summary_json AS BLOB)) <= 8192),
  confidence TEXT NOT NULL DEFAULT 'unverified' CHECK (confidence = 'unverified'),
  PRIMARY KEY (owner_id, id)
);

-- If interrupted between DROP and RENAME, the staging table holds every row.
-- Recreate an empty source for replay so it can reach the rename again.
CREATE TABLE IF NOT EXISTS conversation_summaries AS
  SELECT * FROM conversation_summaries_0103 WHERE 0;

INSERT INTO conversation_summaries_0103
  (owner_id, id, saved_at, policy_revision, channel, title, as_of, summary_json)
SELECT owner_id, id, saved_at, policy_revision, channel, title, as_of, summary_json
FROM conversation_summaries WHERE true ON CONFLICT(owner_id, id) DO NOTHING;

DROP TABLE IF EXISTS conversation_summaries;
ALTER TABLE conversation_summaries_0103 RENAME TO conversation_summaries;

CREATE INDEX IF NOT EXISTS conversation_summaries_recent
  ON conversation_summaries(owner_id, saved_at DESC, id DESC);
