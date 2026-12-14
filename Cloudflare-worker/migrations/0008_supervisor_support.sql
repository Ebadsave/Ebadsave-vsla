-- Supervisor link + support access (read-only, logged).
CREATE TABLE IF NOT EXISTS supervisor_access (
  group_id TEXT PRIMARY KEY,
  group_number TEXT NOT NULL,
  full_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  phone_key TEXT NOT NULL,
  organisation TEXT NOT NULL DEFAULT '',
  access_level TEXT NOT NULL DEFAULT 'aggregated'
    CHECK (access_level IN ('aggregated', 'detailed')),
  show_phones INTEGER NOT NULL DEFAULT 0 CHECK (show_phones IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'blocked', 'withdrawn')),
  pin_hash TEXT,
  pin_salt TEXT,
  link_token_hash TEXT,
  token_expires_at TEXT,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_supervisor_access_phone ON supervisor_access (phone_key);

CREATE TABLE IF NOT EXISTS supervisor_sessions (
  token_hash TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS supervisor_snapshots (
  group_id TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS supervisor_advice (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL,
  note TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS supervisor_view_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS support_access_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT,
  group_number TEXT,
  staff_name TEXT NOT NULL,
  mode TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_support_log_group ON support_access_log (group_id, created_at DESC);
