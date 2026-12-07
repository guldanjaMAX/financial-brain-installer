-- Quota counters and opaque request bindings only. Provision once through the
-- migration chain; never create the ledger at request time. Live reservations
-- rebuild empty after recovery and do not grant permission to read evidence.
CREATE TABLE IF NOT EXISTS connector_limit_state (
  owner_key TEXT PRIMARY KEY NOT NULL CHECK(length(owner_key)=64 AND owner_key NOT GLOB '*[^0-9a-f]*'),
  revision INTEGER NOT NULL CHECK(revision>0),
  state_json TEXT NOT NULL CHECK(json_valid(state_json) AND length(state_json)<=1048576)
);
