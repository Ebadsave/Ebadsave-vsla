import {
  buildRemotePassbookSyncPayload,
  getAppDatabase,
  getGroupById,
  getMeetingTransactionSummary,
} from '../database/database';
import { cloudflareRequest } from './cloudflareApi';
import { ensureSmsTables, isValidPhoneNumber, sendSmsList, type SmsKind } from './smsSender';
import { pushSupervisorSnapshot } from './supervisorApi';
import { getLocalSupervisorConfig, type LocalSupervisorConfig } from './supervisorLocal';
import { buildSupervisorSnapshot } from './supervisorSnapshot';

/**
 * Supervisor SMS - 2 types only, AGGREGATED ONLY (no names, no phones, no individual savings).
 *   1. Meeting summary after every meeting.
 *   2. Overdue-loans alert (max 1 per week per group).
 *
 * 100% OFFLINE: the text is built from the phone's own database and sent through the SIM
 * (needs a cell signal, not internet). A message that could not be sent stays 'failed' in
 * sms_history and is retried later. Internet is only used afterwards, to upload a record of
 * what was sent (and to refresh the supervisor's figures); if there is no internet, nothing is lost.
 * Nothing here can block or fail a meeting.
 */

const SMS_MAX_CHARS = 160;
const ALERT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
// The real link holds a secret token and is too long for one SMS, so point to the one already sent.
const VIEW_HINT = 'Details: open your supervisor link.';
const SUPERVISOR_KINDS: SmsKind[] = ['supervisor_meeting', 'supervisor_alert'];
const SYNC_PATH = '/v1/supervisor/admin/sms-log';

type SupervisorSmsKind = 'supervisor_meeting' | 'supervisor_alert';

function smsClean(value: string, max: number): string {
  // Plain GSM-safe characters only, so one SMS stays 160 characters.
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/[<>|~^{}[\]\\]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function amount(value: number): string {
  return String(Math.max(0, Math.round(Number(value) || 0))).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** Shortens the group name until the whole SMS fits 160 characters. Null when it never fits. */
function fit(build: (name: string) => string, groupName: string): string | null {
  let name = groupName;
  let text = build(name);
  while (text.length > SMS_MAX_CHARS && name.length > 3) {
    name = name.slice(0, -1).trim();
    text = build(name);
  }
  return text.length <= SMS_MAX_CHARS ? text : null;
}

export function meetingSummaryText(p: {
  groupName: string;
  groupCode: string;
  meetingDate: string;
  attended: number;
  total: number;
  saved: number;
  loans: number;
  repaid: number;
}): string | null {
  const day = /^\d{4}-(\d{2})-(\d{2})/.exec(p.meetingDate);
  const dayMonth = day ? `${day[2]}-${day[1]}` : '';
  return fit(
    (name) =>
      `EBADSAVE: Group ${name} Meeting ${dayMonth}: ${p.attended}/${p.total} attended. Saved ${amount(p.saved)}. Loans ${amount(p.loans)}. Repaid ${amount(p.repaid)}. ${VIEW_HINT}`,
    smsClean(p.groupName, 40) || `KYA ${p.groupCode}`,
  );
}

export function overdueAlertText(p: { groupName: string; groupCode: string; count: number; total: number }): string | null {
  return fit(
    (name) => `EBADSAVE: Group ${name}: ${p.count} loans overdue, ${amount(p.total)}. ${VIEW_HINT}`,
    smsClean(p.groupName, 40) || `KYA ${p.groupCode}`,
  );
}

function localDateKey(value: Date): string {
  return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
}

/** Supervisor must be set up, Allowed (not Blocked / Withdrawn) and have a usable phone. */
function supervisorMaySms(config: LocalSupervisorConfig): boolean {
  return config.enabled && (config.status ?? 'active') === 'active' && isValidPhoneNumber(config.phone);
}

async function sendOnce(item: {
  id: string;
  to: string;
  text: string;
  kind: SupervisorSmsKind;
  groupId: number;
  meetingId?: number;
}): Promise<boolean> {
  // Same id: a message already sent is skipped, a failed one is tried again.
  let result = await sendSmsList([item]);
  if (result.sent === 0 && result.skipped === 0 && !result.permissionDenied) {
    result = await sendSmsList([item]); // one automatic retry
  }
  return result.sent > 0 || result.skipped > 0;
}

/** Re-sends supervisor SMS that failed earlier (no signal, SMS permission refused...). */
export async function retryPendingSupervisorSms(groupId: number): Promise<number> {
  try {
    const config = await getLocalSupervisorConfig(groupId);
    if (!supervisorMaySms(config)) return 0;
    await ensureSmsTables();
    const database = await getAppDatabase();
    const rows = await database.getAllAsync<{ id: string; kind: SupervisorSmsKind; phone: string; message: string; meeting_id: number | null; created_at: string }>(
      `SELECT id, kind, phone, message, meeting_id, created_at FROM sms_history
       WHERE group_id = ? AND status = 'failed' AND kind IN (${SUPERVISOR_KINDS.map(() => '?').join(',')})
       ORDER BY created_at LIMIT 5`,
      groupId,
      ...SUPERVISOR_KINDS,
    );
    let sent = 0;
    for (const row of rows) {
      const age = Date.now() - Date.parse(row.created_at);
      // A week-old overdue alert is stale: drop it instead of sending old news.
      if (row.kind === 'supervisor_alert' && age > ALERT_WINDOW_MS) continue;
      if (row.kind === 'supervisor_meeting' && config.sendMeetingSms === false) continue;
      if (row.kind === 'supervisor_alert' && config.sendAlertSms === false) continue;
      const ok = await sendOnce({
        id: row.id,
        to: row.phone,
        text: row.message,
        kind: row.kind,
        groupId,
        meetingId: row.meeting_id ?? undefined,
      });
      if (ok) sent += 1;
    }
    return sent;
  } catch {
    return 0;
  }
}

/** Uploads a record of sent supervisor SMS to the cloud log. Needs internet; silent if offline. */
export async function syncSupervisorSmsLog(groupId: number): Promise<void> {
  try {
    await ensureSmsTables();
    const database = await getAppDatabase();
    await database.execAsync(`CREATE TABLE IF NOT EXISTS supervisor_sms_synced (id TEXT PRIMARY KEY, synced_at TEXT NOT NULL)`);
    const rows = await database.getAllAsync<{ id: string; kind: SupervisorSmsKind; sent_at: string | null; created_at: string }>(
      `SELECT h.id, h.kind, h.sent_at, h.created_at FROM sms_history h
       LEFT JOIN supervisor_sms_synced s ON s.id = h.id
       WHERE h.group_id = ? AND h.status = 'sent' AND s.id IS NULL
         AND h.kind IN (${SUPERVISOR_KINDS.map(() => '?').join(',')})
       ORDER BY h.created_at LIMIT 50`,
      groupId,
      ...SUPERVISOR_KINDS,
    );
    if (rows.length === 0) return;
    const result = await cloudflareRequest<{ accepted?: string[] }>(SYNC_PATH, {
      method: 'POST',
      authenticated: true,
      body: {
        entries: rows.map((row) => ({
          id: row.id,
          type: row.kind === 'supervisor_meeting' ? 'meeting' : 'alert',
          sentAt: row.sent_at ?? row.created_at,
        })),
      },
    });
    const now = new Date().toISOString();
    for (const id of Array.isArray(result.accepted) ? result.accepted : []) {
      await database.runAsync(`INSERT OR IGNORE INTO supervisor_sms_synced (id, synced_at) VALUES (?, ?)`, id, now);
    }
  } catch {
    // Offline or not signed in: the records stay here and upload next time.
  }
}

/**
 * Called after a meeting is closed. Builds and sends the SMS from the phone's own data.
 * Returns a short status line for the close-meeting message ('' when nothing applies).
 */
export async function sendSupervisorSmsAfterMeeting(params: { groupId: number; meetingId: number }): Promise<string> {
  const { groupId, meetingId } = params;
  try {
    const config = await getLocalSupervisorConfig(groupId);
    if (!supervisorMaySms(config)) return '';

    await ensureSmsTables();
    await retryPendingSupervisorSms(groupId);

    const database = await getAppDatabase();
    const [group, meeting, summary, attendance, payload] = await Promise.all([
      getGroupById(groupId),
      database.getFirstAsync<{ meeting_date: string }>(`SELECT meeting_date FROM group_meetings WHERE id = ? LIMIT 1`, meetingId),
      getMeetingTransactionSummary(meetingId),
      database.getAllAsync<{ attendance_status: string }>(`SELECT attendance_status FROM meeting_attendance WHERE meeting_id = ?`, meetingId),
      buildRemotePassbookSyncPayload(groupId),
    ]);
    if (!meeting || !group) return '';

    const groupCode = String(group.group_number).replace(/\D/g, '');
    const attended = attendance.filter((row) => ['present', 'late'].includes(String(row.attendance_status).toLowerCase())).length;

    // Overdue = loan balance still owed after its due date. Counts and totals only.
    const todayKey = localDateKey(new Date());
    let overdueCount = 0;
    let overdueTotal = 0;
    for (const member of payload.members) {
      const balance = Number(member.loanBalanceUgx) || 0;
      const due = typeof member.loanDueDate === 'string' ? member.loanDueDate.slice(0, 10) : '';
      if (balance > 0 && /^\d{4}-\d{2}-\d{2}$/.test(due) && due < todayKey) {
        overdueCount += 1;
        overdueTotal += balance;
      }
    }

    const items: Array<{ id: string; to: string; text: string; kind: SupervisorSmsKind; groupId: number; meetingId: number }> = [];

    // SMS 1: one per meeting (the id is per meeting), even when it saved nothing.
    if (config.sendMeetingSms !== false) {
      const text = meetingSummaryText({
        groupName: group.group_name,
        groupCode,
        meetingDate: String(meeting.meeting_date),
        attended,
        total: attendance.length,
        saved: summary.savings,
        loans: summary.loanDisbursement,
        repaid: summary.loanRepayment,
      });
      if (text) items.push({ id: `supervisor-meeting-${meetingId}`, to: config.phone, text, kind: 'supervisor_meeting', groupId, meetingId });
    }

    // SMS 2: overdue alert. Max 1 per group per 7 days (a queued, unsent one counts), never when 0 overdue.
    if (overdueCount > 0 && config.sendAlertSms !== false) {
      const since = new Date(Date.now() - ALERT_WINDOW_MS).toISOString();
      const recent = await database.getFirstAsync<{ n: number }>(
        `SELECT COUNT(*) AS n FROM sms_history WHERE group_id = ? AND kind = 'supervisor_alert' AND created_at > ?`,
        groupId,
        since,
      );
      if (Number(recent?.n ?? 0) === 0) {
        const text = overdueAlertText({ groupName: group.group_name, groupCode, count: overdueCount, total: overdueTotal });
        if (text) items.push({ id: `supervisor-alert-${groupId}-${Date.now()}`, to: config.phone, text, kind: 'supervisor_alert', groupId, meetingId });
      }
    }

    let sent = 0;
    for (const item of items) {
      if (await sendOnce(item)) sent += 1;
    }

    // Online extras, best effort and silent when offline.
    syncSupervisorSmsLog(groupId).catch(() => undefined);
    buildSupervisorSnapshot(groupId, { includePhones: false })
      .then((snapshot) => pushSupervisorSnapshot(snapshot))
      .catch(() => undefined);

    if (items.length === 0) return '';
    return sent === items.length
      ? `\n\nSupervisor SMS: ${sent} sent.`
      : `\n\nSupervisor SMS: ${sent} of ${items.length} sent. The rest will retry automatically when there is signal.`;
  } catch {
    return '\n\nSupervisor SMS could not be sent this time. It will retry later.';
  }
}
