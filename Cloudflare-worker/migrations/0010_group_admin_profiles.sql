CREATE TABLE IF NOT EXISTS group_admin_profiles (
  user_id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  member_name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(group_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_group_admin_profiles_group
ON group_admin_profiles(group_id);
