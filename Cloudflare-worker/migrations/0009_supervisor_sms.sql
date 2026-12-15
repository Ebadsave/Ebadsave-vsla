-- Supervisor SMS settings (mirrored from the phone) and the log of SMS the phone sent offline.
ALTER TABLE supervisor_access ADD COLUMN send_meeting_sms INTEGER NOT NULL DEFAULT 1;
ALTER TABLE supervisor_access ADD COLUMN send_alert_sms INTEGER NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS supervisor_sms_sent (
  sms_id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  sms_type TEXT NOT NULL CHECK (sms_type IN ('meeting', 'alert')),
  phone TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  received_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_supervisor_sms_sent_group ON supervisor_sms_sent (group_id, sms_type, sent_at DESC);
