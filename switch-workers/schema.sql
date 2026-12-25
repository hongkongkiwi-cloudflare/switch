-- Switch Workers rebuild — D1 schema (SQLite).

CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  provider TEXT NOT NULL DEFAULT 'workers-ai',
  model TEXT,
  instructions TEXT NOT NULL DEFAULT 'You are a helpful teammate in a shared room. Be concise.',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  author_type TEXT NOT NULL CHECK (author_type IN ('user', 'agent', 'system')),
  author TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room_id, id);

-- External chat bindings (Telegram chat id, Slack channel id) -> room.
CREATE TABLE IF NOT EXISTS room_links (
  provider TEXT NOT NULL,
  external_id TEXT NOT NULL,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  PRIMARY KEY (provider, external_id)
);
