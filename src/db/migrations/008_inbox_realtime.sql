-- Part 6: in-app inbox content + cursor pagination.

-- seq: an always-increasing number per inbox row. It is the public inbox id:
--   * cursor pagination: "WHERE seq < :cursor ORDER BY seq DESC"
--   * reconnect replay:  "give me everything with seq > my last seen"
-- UUIDs are random, so they can't be ordered or compared like this.
-- (Adding an identity column numbers the existing rows too.)
ALTER TABLE inbox ADD COLUMN seq BIGINT GENERATED ALWAYS AS IDENTITY;

-- What the user sees. Rendered from the in_app template at delivery time.
ALTER TABLE inbox ADD COLUMN category TEXT;
ALTER TABLE inbox ADD COLUMN title TEXT;
ALTER TABLE inbox ADD COLUMN body TEXT NOT NULL DEFAULT '';

-- The old (user_id, created_at DESC) index is replaced: pages are now cut by
-- seq, and timestamps aren't unique (two rows in the same microsecond would
-- make a cursor ambiguous).
DROP INDEX inbox_user_created_idx;

-- INDEX: the inbox screen and cursor pages
-- (WHERE user_id = $1 AND seq < $2 ORDER BY seq DESC LIMIT n),
-- and replay (WHERE user_id = $1 AND seq > $2 ORDER BY seq): a B-tree can be
-- read in either direction.
CREATE INDEX inbox_user_seq_idx ON inbox (user_id, seq DESC);

-- INDEX (partial): unread badge and "unread only" filter. Only unread rows
-- are indexed, and most rows are read, so it stays small.
CREATE INDEX inbox_user_unread_idx ON inbox (user_id, seq DESC) WHERE read_at IS NULL;
