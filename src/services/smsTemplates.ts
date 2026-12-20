// All SMS wording lives here so it is easy to change.

export interface MeetingSmsData {
  groupName: string;
  meetingNumber: number;
  meetingDate: string;
  memberName: string;
  todaySavings: number;
  totalSavings: number;
  /** Loan repayments (principal + interest) the member paid in this meeting. */
  loanPaidToday: number;
  loanBalance: number;
  loanDueDate: string | null;
  /** Total cash kept in the box after this meeting. */
  cashInBox: number;
  executiveName: string;
  executivePost: string;
}

const SMS_MAX = 160; // one single-part SMS

const plain = (v: string) =>
  String(v ?? '').normalize('NFKD').replace(/[^\x20-\x7e]/g, '').replace(/\s+/g, ' ').trim();
const num = (v: number) => Math.round(Number(v) || 0).toLocaleString('en-US');
const dateKey = (iso: string | null | undefined): string => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso ?? ''));
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  const d = iso ? new Date(iso) : null;
  return d && Number.isFinite(d.getTime())
    ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    : '';
};
const dmy = (iso: string | null | undefined) => {
  const k = dateKey(iso);
  return k ? `${k.slice(8, 10)}/${k.slice(5, 7)}/${k.slice(2, 4)}` : '';
};
const SHORT_POST: Record<string, string> = {
  chairperson: 'Chair', 'vice chair': 'Vice Chair', secretary: 'Sec', treasurer: 'Treas',
  'money counter': 'Counter', 'key keeper': 'Keeper', executive: 'Exec',
};

/** "Tukaheirwa Jennifer" -> "Tukaheirwa J" (surname + first initial). */
function shortMember(full: string): string {
  const parts = plain(full).split(' ').filter(Boolean);
  if (parts.length === 0) return 'Member';
  return parts.length === 1 ? parts[0] : `${parts[0]} ${parts[1][0]}`;
}

/**
 * Individual end-of-meeting statement sent to each member. ALWAYS at most 160 characters.
 * "Kyamusoni Vsla 18/12/26. Tukaheirwa J: saved today 2,000, total 40,000, loan paid 10,000,
 *  loan bal 11,600 due 13/01/27, box 54,000. Chair"
 * A loan past its due date is written "OVERDUE 13/01/27" (an SMS cannot carry colour).
 * "loan paid" is left out when nothing was paid today; a member with no loan gets "no loan".
 */
export function meetingSummarySms(d: MeetingSmsData): string {
  const post = SHORT_POST[plain(d.executivePost).toLowerCase()] ?? plain(d.executivePost).slice(0, 8);
  const todayKey = dateKey(d.meetingDate) || dateKey(new Date().toISOString());
  const dueKey = dateKey(d.loanDueDate);
  const overdue = d.loanBalance > 0 && dueKey !== '' && dueKey < todayKey;

  const build = (group: string, member: string) => {
    const paid = d.loanPaidToday > 0 ? `, loan paid ${num(d.loanPaidToday)}` : '';
    const loan = d.loanBalance > 0
      ? `, loan bal ${num(d.loanBalance)}${dueKey ? ` ${overdue ? 'OVERDUE' : 'due'} ${dmy(d.loanDueDate)}` : ''}`
      : ', no loan';
    return `${group} ${dmy(d.meetingDate)}. ${member}: saved today ${num(d.todaySavings)}, ` +
      `total ${num(d.totalSavings)}${paid}${loan}, box ${num(d.cashInBox)}. ${post}`;
  };

  let group = plain(d.groupName);
  let member = shortMember(d.memberName);
  let text = build(group, member);
  const trim = (v: string) => v.slice(0, -1).trim();
  while (text.length > SMS_MAX && group.length > 6) { group = trim(group); text = build(group, member); }
  while (text.length > SMS_MAX && member.length > 4) { member = trim(member); text = build(group, member); }
  return text.slice(0, SMS_MAX);
}

export interface MeetingOpeningSmsData {
  groupName: string;
  meetingDate: string;
  memberName: string;
  loanBalance: number;
  loanDueDate: string | null;
  /** Money kept in the box from the previous meeting(s). */
  previousCashInBox: number;
}

/**
 * Sent to each member when a meeting is OPENED. At most 160 characters.
 * "Kyamusoni Vsla 20/12/26 meeting opened. Tukaheirwa J: loan bal 11,600 OVERDUE 13/11/26. Previous money kept 54,000"
 * A loan past its due date is written OVERDUE in capital letters; no loan -> "no loan".
 */
export function meetingOpeningSms(d: MeetingOpeningSmsData): string {
  const todayKey = dateKey(d.meetingDate) || dateKey(new Date().toISOString());
  const dueKey = dateKey(d.loanDueDate);
  const overdue = d.loanBalance > 0 && dueKey !== '' && dueKey < todayKey;
  const build = (group: string, member: string) => {
    const loan = d.loanBalance > 0
      ? `loan bal ${num(d.loanBalance)}${dueKey ? ` ${overdue ? 'OVERDUE' : 'due'} ${dmy(d.loanDueDate)}` : ''}`
      : 'no loan';
    return `${group} ${dmy(d.meetingDate)} meeting opened. ${member}: ${loan}. Previous money kept ${num(d.previousCashInBox)}`;
  };
  let group = plain(d.groupName);
  let member = shortMember(d.memberName);
  let text = build(group, member);
  const trim = (v: string) => v.slice(0, -1).trim();
  while (text.length > SMS_MAX && group.length > 6) { group = trim(group); text = build(group, member); }
  while (text.length > SMS_MAX && member.length > 4) { member = trim(member); text = build(group, member); }
  return text.slice(0, SMS_MAX);
}

/** Group announcement, e.g. "Kampala Women Group: Meeting tomorrow at 5pm". */
export function announcementSms(groupName: string, text: string): string {
  return `${groupName}: ${text.trim()}`;
}
