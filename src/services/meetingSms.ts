import {
  getAppDatabase,
  getGroupById,
  getMeetingCashReconciliation,
  getMemberLoanBalance,
  getMemberLoanDueDate,
  getMemberSavings,
  getMembersByGroupId,
  type MemberRecord,
} from '../database/database';
import {
  isValidUgandaPhone,
  sendSmsList,
  type OutgoingSms,
  type SmsRunSummary,
} from './smsSender';
import { announcementSms, meetingOpeningSms, meetingSummarySms } from './smsTemplates';

const EXECUTIVE_POSTS: Array<[string, string]> = [
  ['chairperson', 'Chairperson'], ['chair', 'Chairperson'],
  ['vice chair', 'Vice Chair'], ['vice-chair', 'Vice Chair'], ['vice chairperson', 'Vice Chair'],
  ['secretary', 'Secretary'], ['treasurer', 'Treasurer'],
  ['money counter', 'Money Counter'], ['key keeper', 'Key Keeper'],
];

/** The executive's post, read from the registered member record (assigned_roles). */
export function getExecutivePost(member: Pick<MemberRecord, 'assigned_roles' | 'role'>): string {
  for (const raw of (member.assigned_roles || '').split(',')) {
    const hit = EXECUTIVE_POSTS.find(([key]) => key === raw.trim().toLowerCase());
    if (hit) return hit[1];
  }
  return 'Executive';
}

export interface SmsRunResult extends SmsRunSummary {
  recipients: number;
  noPhone: number;
  batchId?: number;
}

/**
 * One individual SMS per member for a meeting, sent through the admin's SIM.
 * Ids are `meeting-<id>-member-<id>`: members already sent are skipped on a re-run,
 * members who failed are tried again.
 */
export async function sendMeetingClosingSms(params: {
  groupId: number;
  meetingId: number;
  executiveMemberId: number;
  /** Cash counted in the box at closing (already checked to equal the expected cash). */
  cashInBox: number;
  /** Send to only the first N members with a phone (used for the 2-member test). */
  limit?: number;
  onProgress?: (done: number, total: number) => void;
}): Promise<SmsRunResult> {
  const { groupId, meetingId, executiveMemberId, cashInBox, onProgress } = params;
  const [group, members] = await Promise.all([getGroupById(groupId), getMembersByGroupId(groupId)]);
  const database = await getAppDatabase();
  const meeting = await database.getFirstAsync<{ meeting_number: number; meeting_date: string }>(
    `SELECT meeting_number, meeting_date FROM group_meetings WHERE id = ? LIMIT 1`, meetingId,
  );
  const executive = members.find((m) => m.id === executiveMemberId);
  if (!meeting || !executive) throw new Error('Meeting or executive record not found for SMS.');

  const executivePost = getExecutivePost(executive);
  const groupName = group?.group_name || 'Ebadsave VSLA';
  const items: OutgoingSms[] = [];
  let noPhone = 0;

  for (const member of members) {
    if (!isValidUgandaPhone(member.phone)) { noPhone += 1; continue; }
    const [savings, loan, due, todayRow, paidRow] = await Promise.all([
      getMemberSavings(groupId, member.id),
      getMemberLoanBalance(groupId, member.id),
      getMemberLoanDueDate(groupId, member.id),
      database.getFirstAsync<{ total: number }>(
        `SELECT COALESCE(SUM(amount), 0) AS total FROM financial_transactions
         WHERE meeting_id = ? AND group_id = ? AND member_id = ?
           AND account_type = 'savings' AND transaction_type IN ('savings_contribution', 'cycle_payout', 'cycle_retained') AND reversed = 0`,
        meetingId, groupId, member.id,
      ),
      database.getFirstAsync<{ total: number }>(
        `SELECT COALESCE(SUM(amount), 0) AS total FROM financial_transactions
         WHERE meeting_id = ? AND group_id = ? AND member_id = ?
           AND account_type = 'loan_repayment' AND transaction_type = 'loan_repayment' AND reversed = 0`,
        meetingId, groupId, member.id,
      ),
    ]);
    items.push({
      id: `meeting-${meetingId}-member-${member.id}`,
      to: member.phone as string,
      text: meetingSummarySms({
        groupName,
        meetingNumber: Number(meeting.meeting_number),
        meetingDate: meeting.meeting_date,
        memberName: member.full_name,
        todaySavings: Number(todayRow?.total ?? 0),
        totalSavings: savings,
        loanPaidToday: Number(paidRow?.total ?? 0),
        loanBalance: Number(loan.balance || 0),
        loanDueDate: due,
        cashInBox,
        executiveName: executive.full_name,
        executivePost,
      }),
      kind: 'meeting_summary',
      memberName: member.full_name,
      groupId, meetingId, memberId: member.id,
    });
  }

  const batch = params.limit ? items.slice(0, params.limit) : items;
  const summary = await sendSmsList(batch, onProgress);
  return { ...summary, recipients: batch.length, noPhone };
}

/** How many members would get the meeting SMS. */
export async function countSmsRecipients(groupId: number): Promise<number> {
  const members = await getMembersByGroupId(groupId);
  return members.filter((m) => isValidUgandaPhone(m.phone)).length;
}

/**
 * One individual SMS per member when a meeting is OPENED: the member's own loan balance
 * (OVERDUE in capitals when past due) and the money kept in the box from before.
 * Ids are `open-<meetingId>-member-<id>`: a re-run skips members already sent.
 */
export async function sendMeetingOpeningSms(params: {
  groupId: number;
  meetingId: number;
  /** Send to only the first N members with a phone (used for the 2-member test). */
  limit?: number;
  onProgress?: (done: number, total: number) => void;
}): Promise<SmsRunResult> {
  const { groupId, meetingId, onProgress } = params;
  const [group, members] = await Promise.all([getGroupById(groupId), getMembersByGroupId(groupId)]);
  const database = await getAppDatabase();
  const meeting = await database.getFirstAsync<{ meeting_date: string }>(
    `SELECT meeting_date FROM group_meetings WHERE id = ? LIMIT 1`, meetingId,
  );
  if (!meeting) throw new Error('Meeting not found for SMS.');
  // Nothing is recorded yet, so the expected cash is exactly what was kept from before.
  const recon = await getMeetingCashReconciliation(meetingId, 0);

  const groupName = group?.group_name || 'Ebadsave VSLA';
  const items: OutgoingSms[] = [];
  let noPhone = 0;
  for (const member of members) {
    if (!isValidUgandaPhone(member.phone)) { noPhone += 1; continue; }
    const [loan, due] = await Promise.all([
      getMemberLoanBalance(groupId, member.id),
      getMemberLoanDueDate(groupId, member.id),
    ]);
    items.push({
      id: `open-${meetingId}-member-${member.id}`,
      to: member.phone as string,
      text: meetingOpeningSms({
        groupName,
        meetingDate: meeting.meeting_date,
        memberName: member.full_name,
        loanBalance: Number(loan.balance || 0),
        loanDueDate: due,
        previousCashInBox: Number(recon.openingCash || 0),
      }),
      kind: 'meeting_opening',
      memberName: member.full_name,
      groupId, meetingId, memberId: member.id,
    });
  }
  const batch = params.limit ? items.slice(0, params.limit) : items;
  const summary = await sendSmsList(batch, onProgress);
  return { ...summary, recipients: batch.length, noPhone };
}

/** Group announcement to every active member with a phone number. */
export async function sendGroupAnnouncement(params: {
  groupId: number;
  text: string;
  /** Reuse a batch id to retry: members already sent are skipped, failed ones are tried again. */
  batchId?: number;
  /** Send to only the first N members with a phone (used for the 2-member test). */
  limit?: number;
  onProgress?: (done: number, total: number) => void;
}): Promise<SmsRunResult> {
  const text = params.text.trim();
  if (!text) throw new Error('Write the message first.');
  const [group, members] = await Promise.all([getGroupById(params.groupId), getMembersByGroupId(params.groupId)]);

  const batch = params.batchId ?? Date.now();
  const groupName = group?.group_name || 'Ebadsave VSLA';
  const items: OutgoingSms[] = [];
  let noPhone = 0;
  for (const member of members) {
    if (!isValidUgandaPhone(member.phone)) { noPhone += 1; continue; }
    items.push({
      id: `announce-${batch}-member-${member.id}`,
      to: member.phone as string,
      text: announcementSms(groupName, text),
      kind: 'announcement',
      memberName: member.full_name,
      groupId: params.groupId, memberId: member.id,
    });
  }
  if (items.length === 0) throw new Error('No active member has a valid phone number.');

  const selected = params.limit ? items.slice(0, params.limit) : items;
  const summary = await sendSmsList(selected, params.onProgress);
  return { ...summary, recipients: selected.length, noPhone, batchId: batch };
}
