-- In-app messages: the user's notification inbox (the bell icon).
CREATE TABLE inbox (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  notification_id UUID NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  read_at         TIMESTAMPTZ,          -- NULL = unread
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- INDEX: a notification appears in a user's inbox at most once, even if the
-- in-app worker runs twice. Also covers the notification_id FK.
CREATE UNIQUE INDEX inbox_notification_user_idx ON inbox (notification_id, user_id);

-- INDEX: the inbox screen, newest first. Also used for the unread badge
-- (WHERE user_id = $1 AND read_at IS NULL).
CREATE INDEX inbox_user_created_idx ON inbox (user_id, created_at DESC);


-- Transactional outbox. The API writes the notification AND an outbox row in
-- the same transaction, so either both exist or neither does. A relay process
-- later reads unpublished rows and pushes them to the queue. If the app
-- crashes in between, the row is still here and gets published on restart:
-- nothing is lost.
CREATE TABLE outbox (
  -- BIGINT identity, not UUID: increasing ids let the relay publish in order.
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  payload      JSONB NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at TIMESTAMPTZ             -- NULL = not yet pushed to the queue
);

-- INDEX (partial): the relay polls "WHERE published_at IS NULL ORDER BY id".
-- Published rows (almost all of them) are left out, so this index stays
-- small and the poll stays fast no matter how big the table grows.
CREATE INDEX outbox_unpublished_idx ON outbox (id) WHERE published_at IS NULL;
