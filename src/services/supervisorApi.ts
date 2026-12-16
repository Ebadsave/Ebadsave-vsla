import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';

import { cloudflareRequest, CloudflareApiError } from './cloudflareApi';
import type { SupervisorAccessLevel } from './supervisorLocal';

const PATHS = {
  config: '/v1/supervisor/admin/config',
  save: '/v1/supervisor/admin/save',
  action: '/v1/supervisor/admin/action',
  snapshot: '/v1/supervisor/admin/snapshot',
  supportLog: '/v1/support/admin/log',
  login: '/v1/supervisor/login',
  view: '/v1/supervisor/view',
  passbook: '/v1/supervisor/passbook',
  advice: '/v1/supervisor/advice',
} as const;

const SUPERVISOR_TOKEN_KEY = 'ebadsave_supervisor_access_token';

export type SupervisorStatus = 'active' | 'blocked' | 'withdrawn';

export type CloudSupervisorConfig = {
  groupNumber: string;
  fullName: string;
  phone: string;
  organisation: string;
  accessLevel: SupervisorAccessLevel;
  showPhones: boolean;
  status: SupervisorStatus;
  linkExpiresAt: string | null;
  hasLink: boolean;
  sendMeetingSms: boolean;
  sendAlertSms: boolean;
  updatedAt: string;
};

export type SupervisorCredentials = {
  link?: string;
  pin?: string;
  linkExpiresAt?: string;
};

export type SupervisorAdminState = {
  configured: boolean;
  config?: CloudSupervisorConfig;
  viewLog: Array<{ channel: string; createdAt: string }>;
  advice: Array<{ note: string; createdAt: string }>;
};

export type SupervisorAction =
  | { action: 'allow' | 'block' | 'withdraw' | 'resend_link' | 'refresh_link' }
  | { action: 'resend_pin'; pin?: string }
  | { action: 'set_access'; accessLevel: SupervisorAccessLevel }
  | { action: 'set_show_phones'; showPhones: boolean }
  | { action: 'set_sms'; sendMeetingSms?: boolean; sendAlertSms?: boolean };

export async function getSupervisorAdminState(): Promise<SupervisorAdminState> {
  const result = await cloudflareRequest<{
    configured?: boolean;
    config?: CloudSupervisorConfig;
    viewLog?: SupervisorAdminState['viewLog'];
    advice?: SupervisorAdminState['advice'];
  }>(PATHS.config, { authenticated: true });
  return {
    configured: result.configured === true,
    config: result.config,
    viewLog: Array.isArray(result.viewLog) ? result.viewLog : [],
    advice: Array.isArray(result.advice) ? result.advice : [],
  };
}

/* ------------------------------------------- advice from the supervisor (Chairman side) */

const adviceSeenKey = (groupId: number) => `@ebadsave/supervisor-advice-seen/v1/${groupId}`;

/** Time (as stored in the cloud) of the newest advice the Chairman has already opened. */
export async function getAdviceSeenAt(groupId: number): Promise<string> {
  try {
    return (await AsyncStorage.getItem(adviceSeenKey(groupId))) ?? '';
  } catch {
    return '';
  }
}

export async function markAdviceSeen(groupId: number, advice: Array<{ createdAt: string }>): Promise<void> {
  const newest = advice.reduce((max, item) => (item.createdAt > max ? item.createdAt : max), '');
  if (!newest) return;
  try {
    await AsyncStorage.setItem(adviceSeenKey(groupId), newest);
  } catch {
    // Not being able to remember what was read is not an error for the Chairman.
  }
}

export function countNewAdvice(advice: Array<{ createdAt: string }>, seenAt: string): number {
  return advice.filter((item) => item.createdAt > seenAt).length;
}

export async function saveSupervisorToCloud(input: {
  fullName: string;
  phone: string;
  organisation: string;
  accessLevel: SupervisorAccessLevel;
  showPhones: boolean;
  changeSupervisor?: boolean;
  /** Optional 4-digit PIN chosen by the Chairman; one is generated when empty. */
  pin?: string;
}): Promise<{ config?: CloudSupervisorConfig; credentials?: SupervisorCredentials }> {
  return cloudflareRequest(PATHS.save, { method: 'POST', authenticated: true, body: input });
}

export async function runSupervisorAction(
  body: SupervisorAction,
): Promise<{ config?: CloudSupervisorConfig; credentials?: SupervisorCredentials }> {
  return cloudflareRequest(PATHS.action, { method: 'POST', authenticated: true, body });
}

export type SupervisorSnapshotInput = {
  repaymentsThisMonthUgx: number;
  totalInBooksUgx: number;
  cashInBoxUgx: number | null;
  attendancePercent: number | null;
  loansOutstandingCount: number;
  loansDueCount: number;
  loansOverdueCount: number;
  memberPhones?: Record<string, string>;
  /** Every member who has a loan (sent for Detailed supervisors only). */
  loans?: Array<{
    memberNumber: string;
    memberName: string;
    savingsUgx: number;
    loanBalanceUgx: number;
    loanDueDate: string | null;
  }>;
};

export async function pushSupervisorSnapshot(snapshot: SupervisorSnapshotInput): Promise<void> {
  await cloudflareRequest(PATHS.snapshot, { method: 'POST', authenticated: true, body: snapshot, timeoutMs: 60_000 });
}

export type SupportLogEntry = { staffName: string; mode: string; reason: string; createdAt: string };

export async function getSupportAccessLog(): Promise<SupportLogEntry[]> {
  const result = await cloudflareRequest<{ views?: SupportLogEntry[] }>(PATHS.supportLog, { authenticated: true });
  return Array.isArray(result.views) ? result.views : [];
}

/* ----------------------------------------------------- supervisor (app login) */

export type SupervisorViewData = {
  accessLevel: SupervisorAccessLevel;
  showPhones: boolean;
  supervisorName: string;
  organisation: string;
  aggregated: {
    groupName: string;
    groupNumber: string;
    currency: string;
    activeMembers: number;
    totalGroupSavingsUgx: number;
    totalLoansOutstandingUgx: number;
    totalRepaymentsThisMonthUgx: number | null;
    totalMoneyInBooksUgx: number | null;
    cashInBoxUgx: number | null;
    meetingAttendancePercent: number | null;
    loansDueCount: number | null;
    loansOverdueCount: number | null;
    groupFiguresUpdatedAt: string;
    detailsUpdatedAt: string | null;
  };
  members?: Array<{
    memberNumber: string;
    memberName: string;
    savingsUgx: number;
    loanBalanceUgx: number;
    loanDueDate: string | null;
    loanStatus?: 'overdue' | 'due' | 'running' | 'none';
    hasPassbook?: boolean;
    phone?: string | null;
  }>;
  advice: Array<{ note: string; createdAt: string }>;
};

export type SupervisorPassbook = {
  memberNumber: string;
  memberName: string;
  savingsUgx: number;
  loanBalanceUgx: number;
  loanDueDate: string | null;
  transactions: Array<{ transactionType: string; amountUgx: number; description: string; transactionDate: string }>;
};

export async function supervisorLogin(phone: string, pin: string): Promise<void> {
  if (!/^\d{4}$/.test(pin)) {
    throw new CloudflareApiError('PIN must contain 4 digits.', 400, 'invalid_pin');
  }
  const result = await cloudflareRequest<{ accessToken?: string }>(PATHS.login, {
    method: 'POST',
    body: { phone: phone.trim(), pin },
  });
  if (!result.accessToken) {
    throw new CloudflareApiError('Sign-in did not return a session.', 502, 'invalid_login_response');
  }
  await SecureStore.setItemAsync(SUPERVISOR_TOKEN_KEY, result.accessToken);
}

async function supervisorToken(): Promise<string> {
  const token = await SecureStore.getItemAsync(SUPERVISOR_TOKEN_KEY);
  if (!token) throw new CloudflareApiError('Sign in as supervisor first.', 401, 'missing_access_token');
  return token;
}

export async function supervisorLogout(): Promise<void> {
  await SecureStore.deleteItemAsync(SUPERVISOR_TOKEN_KEY);
}

export async function getSupervisorView(): Promise<SupervisorViewData> {
  const result = await cloudflareRequest<SupervisorViewData & { ok?: boolean }>(PATHS.view, {
    token: await supervisorToken(),
  });
  if (!result.aggregated) {
    throw new CloudflareApiError('The group view was incomplete.', 502, 'invalid_view_response');
  }
  return result;
}

export async function getSupervisorPassbook(memberNumber: string): Promise<SupervisorPassbook> {
  const result = await cloudflareRequest<{ passbook?: SupervisorPassbook }>(
    `${PATHS.passbook}?member=${encodeURIComponent(memberNumber)}`,
    { token: await supervisorToken() },
  );
  if (!result.passbook) throw new CloudflareApiError('Passbook not available.', 404, 'passbook_missing');
  return result.passbook;
}

export async function sendSupervisorAdvice(note: string): Promise<void> {
  await cloudflareRequest(PATHS.advice, {
    method: 'POST',
    token: await supervisorToken(),
    body: { note },
  });
}

export function describeError(error: unknown): string {
  if (error instanceof CloudflareApiError) {
    const data = error.details as { message?: unknown } | undefined;
    if (data && typeof data.message === 'string' && data.message) return data.message;
    return error.message;
  }
  return error instanceof Error ? error.message : 'Something went wrong. Please try again.';
}
