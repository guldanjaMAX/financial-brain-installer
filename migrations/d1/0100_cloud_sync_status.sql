-- A computer-triggered pull must never be presented as an unattended sync.
ALTER TABLE bank_feed_health ADD COLUMN last_cloud_attempt_at TEXT;
ALTER TABLE bank_feed_health ADD COLUMN last_cloud_success_at TEXT;
ALTER TABLE bank_feed_health ADD COLUMN last_cloud_error_code TEXT;
ALTER TABLE refresh_sources ADD COLUMN last_failure_code TEXT;
