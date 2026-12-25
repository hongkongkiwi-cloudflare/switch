-- Migration 0004: Tier 2 Console surface — room settings/groups, agent
-- directory metadata, templates and skills. Apply to an existing database:
--   wrangler d1 execute switch-db --remote --file migrations/0004-tier2.sql

ALTER TABLE rooms ADD COLUMN description TEXT NOT NULL DEFAULT '';
ALTER TABLE rooms ADD COLUMN instructions TEXT;
ALTER TABLE rooms ADD COLUMN group_id TEXT;
ALTER TABLE rooms ADD COLUMN owner_id TEXT;
ALTER TABLE rooms ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rooms ADD COLUMN archived_at TEXT;
ALTER TABLE rooms ADD COLUMN read_visibility TEXT NOT NULL DEFAULT 'public';
ALTER TABLE rooms ADD COLUMN write_visibility TEXT NOT NULL DEFAULT 'public';
-- Free-form per-room settings the Console settings page writes: routing mode,
-- per-agent overrides (`agent_room_settings`), stored as JSON.
ALTER TABLE rooms ADD COLUMN settings_json TEXT NOT NULL DEFAULT '{}';

ALTER TABLE agents ADD COLUMN display_name TEXT;
ALTER TABLE agents ADD COLUMN icon_url TEXT;
ALTER TABLE agents ADD COLUMN description TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS room_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  color TEXT,
  parent_group_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Explicit room↔agent membership. Empty for a room = every active agent is
-- in it (the v1 behaviour the /chats gateway keeps).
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
