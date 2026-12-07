-- 0089 is reserved on the joined release line. No cursor or useful record is
-- changed here; this metadata is fenced by the existing source lease.
CREATE TABLE IF NOT EXISTS refresh_progress (
  source TEXT PRIMARY KEY NOT NULL REFERENCES refresh_sources(source),
  receipt TEXT NOT NULL CHECK(json_valid(receipt))
);
