-- Optional online tuning for schema 106. Apply once during a quiet window.
-- Each CREATE builds an index, so check per-statement cost and space first.
CREATE INDEX IF NOT EXISTS idx_source_lifecycle_id ON source_events(source_name,id DESC)
 WHERE event IN ('retired','unretired','ingest','error','registered','forget');
CREATE INDEX IF NOT EXISTS idx_source_event_id ON source_events(source_name,id DESC) WHERE event='gmail_set_aside';
CREATE INDEX IF NOT EXISTS idx_source_legacy_ingest ON source_events(source_name,event,id DESC)
 WHERE event='ingest' AND instr(detail,' run_id=')>0;
CREATE INDEX IF NOT EXISTS idx_sync_open_started ON sync_runs(source,started_at) WHERE finished_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_source_ingest_time ON source_events(source_name,event,at DESC,id DESC) WHERE event='ingest';
CREATE INDEX IF NOT EXISTS idx_source_omissions ON source_events(source_name,
 (CASE WHEN instr(detail, ':') > 0 THEN CAST(substr(detail, instr(detail, ':') + 1) AS INTEGER) ELSE id END) DESC)
 WHERE event='gmail_omissions';
