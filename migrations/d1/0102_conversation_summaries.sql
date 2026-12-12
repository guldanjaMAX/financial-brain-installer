-- This is private chat context. Keep it out of the corpus, FTS, vector
-- outbox and financial schema. Each deployment has one primary Brain owner.
CREATE TABLE IF NOT EXISTS conversation_summary_policy (
  owner_id TEXT PRIMARY KEY CHECK (owner_id = 'primary'),
  conversation_summaries_enabled INTEGER NOT NULL CHECK (conversation_summaries_enabled IN (0, 1)),
  revision INTEGER NOT NULL CHECK (revision > 0),
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS conversation_summaries (
  owner_id TEXT NOT NULL REFERENCES conversation_summary_policy(owner_id),
  id TEXT NOT NULL,
  saved_at TEXT NOT NULL,
  policy_revision INTEGER NOT NULL CHECK (policy_revision > 0),
  channel TEXT NOT NULL CHECK (channel IN ('local_mcp', 'remote_mcp')),
  title TEXT NOT NULL,
  as_of TEXT NOT NULL,
  summary_json TEXT NOT NULL CHECK (json_valid(summary_json) AND length(CAST(summary_json AS BLOB)) <= 8192),
  PRIMARY KEY (owner_id, id)
);

CREATE INDEX IF NOT EXISTS conversation_summaries_recent
  ON conversation_summaries(owner_id, saved_at DESC, id DESC);
