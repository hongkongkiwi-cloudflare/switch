-- Migration 0007: service connections (paste/key credentials + grants) and
-- hosted plug-in package files.
--   wrangler d1 execute switch-db --remote --file migrations/0007-connectors.sql

-- A catalog or workspace service connected by pasted credential. The value
-- is stored as received; this server is single-manager and says so.
CREATE TABLE IF NOT EXISTS service_connections (
  service TEXT PRIMARY KEY,
  auth_type TEXT NOT NULL DEFAULT 'api_key',
  credential_json TEXT NOT NULL DEFAULT '{}',
  external_identity TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  owner_id TEXT NOT NULL DEFAULT 'user-manager',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Agents granted a connected service, at a tool level.
CREATE TABLE IF NOT EXISTS service_grants (
  service TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  level TEXT NOT NULL DEFAULT 'read',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (service, agent_id)
);

-- Files of an uploaded hosted plug-in package (the zip's entries).
CREATE TABLE IF NOT EXISTS plugin_files (
  slug TEXT NOT NULL,
  version INTEGER NOT NULL,
  path TEXT NOT NULL,
  mime TEXT NOT NULL DEFAULT 'application/octet-stream',
  bytes BLOB NOT NULL,
  PRIMARY KEY (slug, version, path)
);
