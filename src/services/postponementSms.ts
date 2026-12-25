import { getGroupById, getMembersByGroupId } from '../database/database';
import { ensureSmsTables, isValidPhoneNumber, sendSmsList, type OutgoingSms } from './smsSender';
import { getAppDatabase } from '../database/database';
import { getLocalSupervisorConfig } from './supervisorLocal';

/**
 * SMS sent after an executive signs a meeting postponement.
 * One SMS to every ACTIVE member with a valid phone, plus one to the Supervisor (if set up and Allowed).
 * Sent through the phone's own SIM (works offline). The ids are per postponement, so a re-run
 * skips messages already sent and retries only the ones that failed.
 * No loan amounts, no savings and no individual data: only the dates and the reason.
 */

const SMS_MAX_CHARS = 160;

export type PostponementSmsParams = {
  groupId: number;
  postponementId: number;
  originalDate: string; // YYYY-MM-DD
  newDate: string; // YYYY-MM-DD
  repaymentDate: string; // YYYY-MM-DD (the next meeting date)
  periodEnd?: string; // set for a No Meeting period
  reason: string;
};

export type PostponementSmsResult = {
  recipients: number;
  sent: number;
  failed: number;
  skipped: number;
  noPhone: number;
  permissionDenied: boolean;
  supervisor: 'sent' | 'failed' | 'none';
};

function clean(value: string, max: number): string {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/[<>|~^{}[\]\\]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function dmy(value: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : value;
}

/** Keeps the SMS inside 160 characters: shortens the reason first, then the group name. */
function fit(build: (name: string, reason: string) => string, groupName: string, reason: string): string {
  let name = groupName;
  let why = reason;
  let text = build(name, why);
  while (text.length > SMS_MAX_CHARS && why.length > 0) {
    why = why.slice(0, Math.max(0, why.length - Math.max(1, text.length - SMS_MAX_CHARS))).trim();
    text = build(name, why);
  }
  while (text.length > SMS_MAX_CHARS && name.length > 3) {
    name = name.slice(0, -1).trim();
    text = build(name, why);
  }
  return text;
}

export function memberPostponementText(p: PostponementSmsParams, groupName: string): string {
  const reason = clean(p.reason, 60);
  return fit(
    (name, why) =>
      `EBADSAVE ${name}: ${p.periodEnd ? `No meetings ${dmy(p.originalDate)}-${dmy(p.periodEnd)}` : `No meeting ${dmy(p.originalDate)}`}. Loans due then must be cleared on ${dmy(p.repaymentDate)}.${why ? ` Reason: ${why}` : ''}`,
    clean(groupName, 30) || 'Group',
    reason,
  );
}

export function supervisorPostponementText(p: PostponementSmsParams, groupName: string): string {
  const reason = clean(p.reason, 60);
  return fit(
    (name, why) =>
      `EBADSAVE: Group ${name} has ${p.periodEnd ? `no meetings ${dmy(p.originalDate)}-${dmy(p.periodEnd)}` : `no meeting ${dmy(p.originalDate)}`}. Loans frozen, due ${dmy(p.repaymentDate)}.${why ? ` Reason: ${why}` : ''}`,
    clean(groupName, 30) || 'Group',
    reason,
  );
}

export async function sendPostponementSms(
  params: PostponementSmsParams,
  onProgress?: (done: number, total: number) => void,
): Promise<PostponementSmsResult> {
  const { groupId, postponementId } = params;
  await ensureSmsTables();
  const [group, members] = await Promise.all([getGroupById(groupId), getMembersByGroupId(groupId)]);
  const groupName = group?.group_name || 'Ebadsave VSLA';

  const items: OutgoingSms[] = [];
  const seenPhones = new Set<string>();
  let noPhone = 0;
  for (const member of members) {
    if (String(member.status || 'active').toLowerCase() !== 'active') continue;
    if (!isValidPhoneNumber(member.phone)) { noPhone += 1; continue; }
    const phone = String(member.phone);
    if (seenPhones.has(phone)) continue; // one SMS per phone number
    seenPhones.add(phone);
    items.push({
      id: `postpone-${postponementId}-member-${member.id}`,
      to: phone,
      text: memberPostponementText(params, groupName),
      kind: 'meeting_postponed',
      memberName: member.full_name,
      groupId,
      memberId: member.id,
    });
  }
  const memberCount = items.length;

  // Supervisor: only when set up, Allowed (not Blocked / Withdrawn) and with a usable phone.
  let supervisorId: string | null = null;
  try {
    const config = await getLocalSupervisorConfig(groupId);
    if (config.enabled && (config.status ?? 'active') === 'active' && isValidPhoneNumber(config.phone)) {
      supervisorId = `postpone-${postponementId}-supervisor`;
      items.push({
        id: supervisorId,
        to: config.phone,
        text: supervisorPostponementText(params, groupName),
        kind: 'meeting_postponed',
        memberName: config.fullName || 'Supervisor',
        groupId,
      });
    }
  } catch {
    // No supervisor details on this phone: members are still informed.
  }

  if (items.length === 0) {
    return { recipients: 0, sent: 0, failed: 0, skipped: 0, noPhone, permissionDenied: false, supervisor: 'none' };
  }

  const summary = await sendSmsList(items, onProgress);

  let supervisor: PostponementSmsResult['supervisor'] = 'none';
  if (supervisorId) {
    const database = await getAppDatabase();
    const row = await database.getFirstAsync<{ status: string }>(`SELECT status FROM sms_history WHERE id = ?`, supervisorId);
    supervisor = row?.status === 'sent' ? 'sent' : 'failed';
  }

  return {
    recipients: memberCount,
    sent: summary.sent,
    failed: summary.failed,
    skipped: summary.skipped,
    noPhone,
    permissionDenied: summary.permissionDenied,
    supervisor,
  };
}
