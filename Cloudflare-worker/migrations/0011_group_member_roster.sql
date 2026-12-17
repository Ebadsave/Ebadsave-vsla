-- Full list of ACTIVE members per group, uploaded by the Chairman's phone during
-- Remote Passbook Synchronisation. Includes members who have no PIN / no cloud
-- passbook yet, so the Support RAW export can list every active member and match
-- the AGGREGATED Total Members. No PINs, phone numbers or transactions are stored here.
CREATE TABLE IF NOT EXISTS group_member_roster (
  group_id TEXT NOT NULL,
  member_number TEXT NOT NULL,
  member_name TEXT NOT NULL,
  total_savings_ugx INTEGER NOT NULL DEFAULT 0,
  loan_balance_ugx INTEGER NOT NULL DEFAULT 0,
  loan_due_date TEXT,
  batch_id TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (group_id, member_number)
);
CREATE INDEX IF NOT EXISTS idx_group_member_roster_group ON group_member_roster (group_id);
