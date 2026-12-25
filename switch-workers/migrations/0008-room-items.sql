-- Plug-in items attached to rooms (kept stores: manifest items.store == 'switch').
CREATE TABLE IF NOT EXISTS room_items (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  plugin_slug TEXT NOT NULL,
  type TEXT NOT NULL,
  ref TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  summary_json TEXT NOT NULL DEFAULT '{}',
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_room_items_room ON room_items (room_id);
