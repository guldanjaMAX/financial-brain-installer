-- Initialize on the owner's primary before setting D1_TURNS=on.
CREATE TABLE IF NOT EXISTS d1_turn (
  id INTEGER PRIMARY KEY CHECK(id=1),
  quiet_until INTEGER NOT NULL DEFAULT 0,
  minute INTEGER NOT NULL DEFAULT -1,
  role TEXT CHECK(role IN ('background','finish'))
);
INSERT OR IGNORE INTO d1_turn(id) VALUES(1);
