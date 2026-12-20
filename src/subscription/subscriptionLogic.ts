// Pure rules (no React, no database, no native code) so they can be tested on their own.
import {
  FEE_PER_MEMBER,
  GRACE_DAYS,
  NEW_MEMBER_MIN_DAYS,
  NEW_MEMBER_MIN_MEETINGS,
  OWNER_NUMBER,
  TRIAL_DAYS,
  TRIAL_WARNING_FROM_DAY,
} from './config';

export const DAY_MS = 24 * 60 * 60 * 1000;

export type BillingState = {
  trialStart: number;
  paidUntil: number;
  lastSeen: number;
  fee: number;
  members: number;
  group: string;
  lastPayment?: { amount: number; txId: string; at: number; until: number };
};

export type SubStatus = 'no_group' | 'trial' | 'trial_ending' | 'active' | 'grace' | 'locked';

export type StatusInfo = {
  status: SubStatus;
  /** True only when the app must be READ-ONLY. */
  locked: boolean;
  /** End of the free trial or of the paid month. */
  endMs: number;
  /** Last day of full working after the paid month (end + 8 days). Only for paid cycles. */
  graceEndMs: number;
  /** Trial: day number (1..30) and days remaining after today. */
  trialDay: number;
  trialRemaining: number;
  /** Paid month: whole days left (0 once ended). */
  daysLeft: number;
  /** The paid cycle has begun (a first payment was made). */
  paidCycle: boolean;
};

export function computeStatus(state: BillingState, nowMs: number): StatusInfo {
  // Never trust a phone clock that was rolled back.
  const now = Math.max(nowMs, state.lastSeen || 0);
  const base: StatusInfo = {
    status: 'no_group',
    locked: false,
    endMs: 0,
    graceEndMs: 0,
    trialDay: 0,
    trialRemaining: 0,
    daysLeft: 0,
    paidCycle: false,
  };

  if (state.paidUntil > 0) {
    const end = state.paidUntil;
    const graceEnd = end + GRACE_DAYS * DAY_MS;
    const info = { ...base, paidCycle: true, endMs: end, graceEndMs: graceEnd };
    if (now <= end) {
      return { ...info, status: 'active', daysLeft: Math.max(0, Math.ceil((end - now) / DAY_MS)) };
    }
    if (now <= graceEnd) return { ...info, status: 'grace' };
    return { ...info, status: 'locked', locked: true };
  }

  if (state.trialStart > 0) {
    const end = state.trialStart + TRIAL_DAYS * DAY_MS;
    const info = { ...base, endMs: end };
    if (now >= end) return { ...info, status: 'locked', locked: true, trialDay: TRIAL_DAYS + 1 };
    const day = Math.floor((now - state.trialStart) / DAY_MS) + 1; // Day 1 .. Day 30
    const remaining = Math.max(0, TRIAL_DAYS - day);
    return {
      ...info,
      status: day >= TRIAL_WARNING_FROM_DAY ? 'trial_ending' : 'trial',
      trialDay: day,
      trialRemaining: remaining,
    };
  }

  return base;
}

export type MemberRow = {
  id: number;
  name: string;
  /** null when the registration date could not be read: treated as an old member. */
  createdAtMs: number | null;
  /** Meetings the member attended or saved in. */
  meetings: number;
};

export type NotCounted = { name: string; reason: string };

export type FeeBreakdown = {
  totalActive: number;
  counted: number;
  notCounted: NotCounted[];
  fee: number;
};

/**
 * Fee = counted members x 500. Everyone in the register counts, EXCEPT a new member until
 * 25 days after registration AND 4 meetings attended/saved. If nobody passes the meetings
 * test but some members are 25+ days old, those members are charged anyway, so skipping
 * the roll call can never make the fee zero.
 */
export function classifyMembers(rows: MemberRow[], nowMs: number): FeeBreakdown {
  const ageOf = (row: MemberRow) =>
    row.createdAtMs == null ? Number.POSITIVE_INFINITY : (nowMs - row.createdAtMs) / DAY_MS;
  const oldEnough = (row: MemberRow) => ageOf(row) >= NEW_MEMBER_MIN_DAYS;
  const qualified = (row: MemberRow) => oldEnough(row) && row.meetings >= NEW_MEMBER_MIN_MEETINGS;

  const full = rows.filter(qualified);
  const aged = rows.filter(oldEnough);
  // Nobody passes the meetings test: charge the 25+ day members so the fee is never zero by skipping roll call.
  const chargeable = full.length > 0 ? full : aged;

  const notCounted: NotCounted[] = rows
    .filter((row) => !chargeable.includes(row))
    .map((row) =>
      oldEnough(row)
        ? { name: row.name, reason: `${row.meetings} of ${NEW_MEMBER_MIN_MEETINGS} meetings attended` }
        : {
            name: row.name,
            reason: `joined ${Math.max(0, Math.floor(ageOf(row)))} days ago (counted after ${NEW_MEMBER_MIN_DAYS} days and ${NEW_MEMBER_MIN_MEETINGS} meetings)`,
          },
    );

  return {
    totalActive: rows.length,
    counted: chargeable.length,
    notCounted,
    fee: chargeable.length * FEE_PER_MEMBER,
  };
}

export function formatUGX(n: number): string {
  return `${Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')} UGX`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function formatDate(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getDate()).padStart(2, '0')} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

export function dayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ---- Texts from the spec -------------------------------------------------------------

export const TEXT_VERIFIED = (until: number) => `Payment Verified - Access Open Until ${formatDate(until)}`;
export const TEXT_NOT_FOUND = 'Payment Not Found. Check SMS or Contact Admin';
export const TEXT_OVERDUE = 'SUBSCRIBE AND YOU OPEN - Subscription Overdue.';
export const TEXT_DAYS_FINISHED = 'Subscribe - Your days are finished. Please pay now.';
export const TEXT_TRIAL_FINISHED = 'Your grace period is finished. Please subscribe.';
export const TEXT_TRIAL_ENDING = (remaining: number) =>
  `Your grace period is finishing. Remaining ${remaining} days. Prepare to subscribe.`;
export const TEXT_PAY_INSTRUCTIONS = (fee: number) =>
  `Pay ${formatUGX(fee)} to ${OWNER_NUMBER} via MoMo. After paying, tap [I HAVE PAID] button. App will verify SMS and unlock.`;
export const TEXT_COMMITTEE_SMS =
  'EBADSAVE: App has been LOCKED due to overdue subscription. Please pay to unlock.';
