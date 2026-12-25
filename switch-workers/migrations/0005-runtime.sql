-- Migration 0005: schedules, threads, attachments, workspace settings.
--   wrangler d1 execute switch-db --remote --file migrations/0005-runtime.sql

-- Threaded replies: a message names its thread root.
ALTER TABLE messages ADD COLUMN thread_root_id TEXT;

-- Attachment metadata lives on the message; the bytes live in `attachments`.
ALTER TABLE messages ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]';

CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  name TEXT NOT NULL,
  mime TEXT NOT NULL DEFAULT 'application/octet-stream',
  size INTEGER NOT NULL DEFAULT 0,
  bytes BLOB NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Room schedules: the text is posted to the room on a cron rule (UTC) or
-- once at `run_at`, and the named agents are run with it.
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

-- Workspace-level settings (decision routing, default routing mode).
CREATE TABLE IF NOT EXISTS workspace_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL
);
