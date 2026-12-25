-- Migration 0006: workspace admin surfaces, resources, plugins, messaging,
-- agent secrets, custom connectors. Single-manager auth v1: one tenant, one
-- organization, one member (the manager) until an invitation is accepted.
--   wrangler d1 execute switch-db --remote --file migrations/0006-admin.sql

-- The manager's profile overrides (name, license acceptance, team survey,
-- password override hash). Lives in workspace_settings as JSON keys:
--   profile.name, license.accepted, team_survey.answers, free_beta_seen,
--   password_override {salt, hash, iterations}

-- Workspace members (v1: the manager; invitation acceptance adds rows).
CREATE TABLE IF NOT EXISTS members (
  user_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL DEFAULT 'member',
  organization_role TEXT,
  service_account INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Invitations: to the workspace (email set) or organization invite links
-- (email NULL). `token` is plaintext so /invitations/preview and acceptance
-- can resolve it; created_by names the manager.
CREATE TABLE IF NOT EXISTS invitations (
  id TEXT PRIMARY KEY,
  email TEXT,
  role TEXT NOT NULL DEFAULT 'member',
  token TEXT NOT NULL,
  uses_remaining INTEGER NOT NULL DEFAULT 1,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- API keys. The value is stored so /reveal can show it again (upstream keeps
-- only a hash and shows it once; ours is a single-manager server and says so).
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'api',
  key TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  expires_at TEXT,
  owner_id TEXT NOT NULL,
  owner_name TEXT NOT NULL,
  agent_id TEXT,
  agent_name TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Management operations (agent.restart etc.) and controller enrollment codes.
CREATE TABLE IF NOT EXISTS operations (
  id TEXT PRIMARY KEY,
  controller_id TEXT NOT NULL,
  agent_id TEXT,
  kind TEXT NOT NULL,
  params_json TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL DEFAULT 'pending',
  lease_expires_at TEXT,
  result_json TEXT,
  progress_json TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS enrollment_codes (
  code TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Messages for the operator (Contact support dialog; here that is you).
CREATE TABLE IF NOT EXISTS support_requests (
  id TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  message TEXT NOT NULL,
  page TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Reference types (builtin seeds + user-defined).
CREATE TABLE IF NOT EXISTS reference_types (
  type TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  instructions TEXT NOT NULL DEFAULT '',
  value_schema_json TEXT NOT NULL DEFAULT '{}',
  value_hint TEXT NOT NULL DEFAULT '',
  is_builtin INTEGER NOT NULL DEFAULT 0,
  read_visibility TEXT NOT NULL DEFAULT 'public',
  write_visibility TEXT NOT NULL DEFAULT 'public',
  owner_id TEXT,
  owner_name TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- References: typed key-value knowledge items.
CREATE TABLE IF NOT EXISTS references_tbl (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  owner_name TEXT,
  read_visibility TEXT NOT NULL DEFAULT 'public',
  write_visibility TEXT NOT NULL DEFAULT 'public',
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  instructions TEXT NOT NULL DEFAULT '',
  value_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Documents: free-text knowledge items.
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  owner_id TEXT,
  owner_name TEXT,
  read_visibility TEXT NOT NULL DEFAULT 'public',
  write_visibility TEXT NOT NULL DEFAULT 'public',
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  instructions TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT 'global',
  room_id TEXT,
  created_by_agent_id TEXT,
  created_by_agent_name TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Packages: bundles of references and documents.
CREATE TABLE IF NOT EXISTS packages (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  owner_name TEXT,
  read_visibility TEXT NOT NULL DEFAULT 'public',
  write_visibility TEXT NOT NULL DEFAULT 'public',
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  instructions TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS package_items (
  package_id TEXT NOT NULL REFERENCES packages(id),
  kind TEXT NOT NULL,
  item_id TEXT NOT NULL,
  PRIMARY KEY (package_id, kind, item_id)
);

-- Rooms a reference/document/package is attached to (for attached_rooms_count).
CREATE TABLE IF NOT EXISTS resource_rooms (
  resource_kind TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  PRIMARY KEY (resource_kind, resource_id, room_id)
);

-- Plug-ins installed from a manifest (or a hosted version, which the
-- Workers build does not parse — it refuses and says so).
CREATE TABLE IF NOT EXISTS plugins (
  slug TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  color TEXT,
  manifest_json TEXT NOT NULL,
  settings_json TEXT NOT NULL DEFAULT '{}',
  setup_json TEXT NOT NULL DEFAULT '{}',
  secret TEXT,
  made_by TEXT,
  live_version INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Hosted plug-in package versions. Version rows are real; the Workers build
-- cannot unzip packages, so publishing is refused with that reason.
CREATE TABLE IF NOT EXISTS plugin_versions (
  slug TEXT NOT NULL,
  version INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  files INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  manifest_json TEXT NOT NULL DEFAULT '{}',
  published_by TEXT,
  live INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (slug, version)
);

-- Messaging app installs (records only; the bridge runtime is disclosed
-- as unsupported — the Worker has no outbound channel daemon).
CREATE TABLE IF NOT EXISTS messaging_installs (
  id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  external_workspace_id TEXT NOT NULL DEFAULT '',
  name TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  scopes TEXT NOT NULL DEFAULT '',
  bridge_id TEXT,
  installed_at TEXT NOT NULL DEFAULT (datetime('now')),
  ended_at TEXT
);

-- Agent secrets and their grants (the manager's secrets, delivered to agent
-- sessions by controllers; here the secret store and grants are real, the
-- delivery log fills only when a controller reports one).
CREATE TABLE IF NOT EXISTS agent_secrets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  value TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  expires_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS agent_secret_grants (
  grant_id TEXT PRIMARY KEY,
  secret_id TEXT NOT NULL REFERENCES agent_secrets(id),
  agent_id TEXT NOT NULL,
  controller_id TEXT NOT NULL,
  delivery TEXT NOT NULL DEFAULT 'env',
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS agent_secret_deliveries (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  controller_id TEXT NOT NULL,
  secret_id TEXT NOT NULL,
  secret_name TEXT NOT NULL,
  grant_revision INTEGER NOT NULL DEFAULT 1,
  session_id TEXT NOT NULL DEFAULT '',
  room_id TEXT,
  delivered_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS agent_secret_requests (
  request_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  agent_name TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT '',
  requested_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending'
);

-- Custom connectors: remote MCP servers added by address.
CREATE TABLE IF NOT EXISTS custom_connectors (
  slug TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category TEXT,
  links_json TEXT,
  icon_data_url TEXT,
  audience TEXT NOT NULL DEFAULT 'workspace',
  url TEXT NOT NULL,
  auth_type TEXT NOT NULL DEFAULT 'none',
  header_name TEXT,
  header_prefix TEXT,
  api_key TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- The manager is a member from the start.
INSERT OR IGNORE INTO members (user_id, name, email, role, organization_role)
VALUES ('user-manager', 'Manager', 'manager@example.com', 'admin', 'org_admin');
