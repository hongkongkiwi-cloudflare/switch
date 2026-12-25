-- Switch Workers rebuild — D1 schema (SQLite).

CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  instructions TEXT,
  group_id TEXT,
  owner_id TEXT,
  archived INTEGER NOT NULL DEFAULT 0,
  archived_at TEXT,
  read_visibility TEXT NOT NULL DEFAULT 'public',
  write_visibility TEXT NOT NULL DEFAULT 'public',
  settings_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  provider TEXT NOT NULL DEFAULT 'workers-ai',
  model TEXT,
  display_name TEXT,
  icon_url TEXT,
  description TEXT NOT NULL DEFAULT '',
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
  thread_root_id TEXT,
  attachments_json TEXT NOT NULL DEFAULT '[]',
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

-- Room settings/groups (Console Rooms + Settings pages).
CREATE TABLE IF NOT EXISTS room_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  color TEXT,
  parent_group_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Explicit room↔agent membership. Empty for a room = every active agent.
CREATE TABLE IF NOT EXISTS room_agents (
  room_id TEXT NOT NULL REFERENCES rooms(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  PRIMARY KEY (room_id, agent_id)
);

CREATE TABLE IF NOT EXISTS room_roles (
  room_id TEXT NOT NULL REFERENCES rooms(id),
  name TEXT NOT NULL,
  instructions TEXT NOT NULL DEFAULT '',
  exclusive INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (room_id, name)
);

CREATE TABLE IF NOT EXISTS templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'workspace',
  use_case TEXT,
  content TEXT NOT NULL DEFAULT '',
  owner_id TEXT,
  read_visibility TEXT NOT NULL DEFAULT 'private',
  write_visibility TEXT NOT NULL DEFAULT 'private',
  version INTEGER NOT NULL DEFAULT 1,
  run_count INTEGER NOT NULL DEFAULT 0,
  last_run_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS skills (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  files_json TEXT NOT NULL DEFAULT '{}',
  owner_id TEXT NOT NULL,
  read_visibility TEXT NOT NULL DEFAULT 'private',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS agent_skills (
  agent_id TEXT NOT NULL REFERENCES agents(id),
  skill_id TEXT NOT NULL REFERENCES skills(id),
  PRIMARY KEY (agent_id, skill_id)
);

CREATE TABLE IF NOT EXISTS room_skills (
  room_id TEXT NOT NULL REFERENCES rooms(id),
  skill_id TEXT NOT NULL REFERENCES skills(id),
  PRIMARY KEY (room_id, skill_id)
);

-- Schedules, attachments and workspace settings.
CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  name TEXT NOT NULL,
  mime TEXT NOT NULL DEFAULT 'application/octet-stream',
  size INTEGER NOT NULL DEFAULT 0,
  bytes BLOB NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS room_schedules (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  agent_ids_json TEXT NOT NULL DEFAULT '[]',
  text TEXT NOT NULL,
  cron TEXT,
  run_at TEXT,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  paused INTEGER NOT NULL DEFAULT 0,
  next_run_at TEXT,
  last_run_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS workspace_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL
);
