-- Migration 0003: Console compatibility.
-- Per-room sequence numbers (Console's cursors and pagination are per-room).
ALTER TABLE messages ADD COLUMN seq INTEGER;
UPDATE messages SET seq = id WHERE seq IS NULL;
-- Read positions per room (Console marks chats read up to a seq).
CREATE TABLE IF NOT EXISTS room_reads (
  room_id TEXT NOT NULL REFERENCES rooms(id),
  read_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (room_id)
);
