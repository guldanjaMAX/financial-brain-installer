-- No existing grant gains authority. The nullable binding is meaningful only
-- for the isolated source_ingest capability, never for file or owner access.
ALTER TABLE grants ADD COLUMN source_ingest TEXT;
