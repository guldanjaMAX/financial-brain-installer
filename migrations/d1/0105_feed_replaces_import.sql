-- Bound owner consent to the dates shown, even if the feed later grows.
ALTER TABLE fin_account_links ADD COLUMN feed_replaces_import_from TEXT;
ALTER TABLE fin_account_links ADD COLUMN feed_replaces_import_through TEXT;
ALTER TABLE fin_account_links ADD COLUMN feed_replaces_decided_at TEXT;
ALTER TABLE fin_account_links ADD COLUMN feed_replaces_decided_by TEXT
  CHECK ((feed_replaces_import_from IS NULL AND feed_replaces_import_through IS NULL
          AND feed_replaces_decided_at IS NULL AND feed_replaces_decided_by IS NULL)
      OR (typeof(feed_replaces_import_from)='text' AND typeof(feed_replaces_import_through)='text'
          AND date(feed_replaces_import_from,'+0 days') IS feed_replaces_import_from
          AND date(feed_replaces_import_through,'+0 days') IS feed_replaces_import_through
          AND feed_replaces_import_from<=feed_replaces_import_through
          AND typeof(feed_replaces_decided_at)='text' AND feed_replaces_decided_by IS 'owner'));
