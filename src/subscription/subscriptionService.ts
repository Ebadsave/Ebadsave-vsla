// Subscription engine for the app. Everything is OFFLINE: payment is proved by the MoMo SMS that
// arrives on this same phone. The background receiver (native) does the automatic unlock; this
// file keeps the fee up to date for it, shows the status, and runs the manual backup.
import { AppState, Linking, PermissionsAndroid, Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import CryptoJS from 'crypto-js';

import {
  grantDays,
  isBillingNativeAvailable,
  readBillingState,
  sendSmsDirect,
  touchBillingClock,
  verifyFromInbox,
  writeBillingSnapshot,
  type NativeVerifyResult,
} from '../../modules/ebadsave-sms/billing';
import { getAppDatabase } from '../database/database';
import { normalizePhone } from '../utils/phone';
import {
  MANUAL_VERIFY_MAX_AGE_DAYS,
  OWNER_NUMBER,
  PERIOD_DAYS,
  UNLOCK_SECRET,
} from './config';
import { readBillingRecord, saveBillingRecord, type BillingRecord } from './billingRecord';
import { invalidateLockCache } from './lockState';
import {
  classifyMembers,
  openGroupStatus,
  dayKey,
  DAY_MS,
  TEXT_COMMITTEE_SMS,
  type BillingState,
  type FeeBreakdown,
  type MemberRow,
  type StatusInfo,
} from './subscriptionLogic';

export type SubSnapshot = {
  nativeAvailable: boolean;
  state: BillingState;
  info: StatusInfo;
  fee: FeeBreakdown;
  groupName: string;
  hasGroup: boolean;
  smsPermission: { receive: boolean; read: boolean; send: boolean; notifications: boolean };
  updatedAt: number;
};

const INSTALLED_AT_KEY = '@ebadsave/sub-installed-at';
const WARNED_DAY_KEY = '@ebadsave/sub-warned-day';
const ACK_PAYMENT_KEY = '@ebadsave/sub-ack-payment-at';
const LOCK_SMS_KEY_PREFIX = '@ebadsave/sub-lock-sms:';
const REQUEST_CODE_KEY = '@ebadsave/sub-request-code';
const EMPTY_STATE: BillingState = { trialStart: 0, paidUntil: 0, lastSeen: 0, fee: 0, members: 0, group: '' };
let openGroupId = 0;

/** Called by the Home screen whenever a group is opened; each extra group has its own subscription. */
export function setOpenGroup(groupId: number): Promise<unknown> {
  openGroupId = groupId;
  // Switch the lock before the screen loads anything, then recount.
  return (refreshing ?? Promise.resolve()).then(() => refreshSubscription());
}

const EMPTY_FEE: FeeBreakdown = { totalActive: 0, counted: 0, notCounted: [], fee: 0 };

let current: SubSnapshot | null = null;
let refreshing: Promise<SubSnapshot> | null = null;
let lastSilentVerifyAt = 0;
const listeners = new Set<(s: SubSnapshot) => void>();

export function getCurrentSnapshot(): SubSnapshot | null {
  return current;
}

export function subscribeSubscription(listener: (s: SubSnapshot) => void): () => void {
  listeners.add(listener);
  if (current) listener(current);
  return () => {
    listeners.delete(listener);
  };
}

function emit(snapshot: SubSnapshot) {
  current = snapshot;
  invalidateLockCache();
  listeners.forEach((l) => {
    try {
      l(snapshot);
    } catch {
      /* a listener must never break the engine */
    }
  });
}

// ---- Permissions ---------------------------------------------------------------------------

export async function checkSmsPermissions(): Promise<SubSnapshot['smsPermission']> {
  if (Platform.OS !== 'android') return { receive: false, read: false, send: false, notifications: false };
  const check = async (p: string) => {
    try {
      return await PermissionsAndroid.check(p as never);
    } catch {
      return false;
    }
  };
  const notifications = Number(Platform.Version) >= 33
    ? await check('android.permission.POST_NOTIFICATIONS')
    : true;
  return {
    receive: await check('android.permission.RECEIVE_SMS'),
    read: await check('android.permission.READ_SMS'),
    send: await check('android.permission.SEND_SMS'),
    notifications,
  };
}

/** Asks for everything auto-unlock needs in one go. neverAskAgain = the person must use phone Settings. */
export async function requestSmsPermissions(): Promise<{ allGranted: boolean; neverAskAgain: boolean }> {
  if (Platform.OS !== 'android') return { allGranted: false, neverAskAgain: false };
  const wanted = [
    'android.permission.RECEIVE_SMS',
    'android.permission.READ_SMS',
    'android.permission.SEND_SMS',
  ];
  if (Number(Platform.Version) >= 33) wanted.push('android.permission.POST_NOTIFICATIONS');
  try {
    const result = await PermissionsAndroid.requestMultiple(wanted as never);
    const values = Object.values(result) as string[];
    return {
      allGranted: values.every((v) => v === 'granted'),
      neverAskAgain: values.some((v) => v === 'never_ask_again'),
    };
  } catch {
    return { allGranted: false, neverAskAgain: false };
  }
}

export function openPhoneSettings(): void {
  Linking.openSettings().catch(() => undefined);
}

// ---- Fee from the member register -----------------------------------------------------------

type GroupRow = { id: number; group_name: string; created_at: string; status: string | null };
type GroupBill = { id: number; name: string; createdMs: number; rows: MemberRow[] };

/**
 * One bill per group. The first group ever registered on this phone (even if later deleted)
 * is the "first" group; every later one is an extra group. Deleted groups are not billed;
 * dormant ones still are.
 */
async function loadGroupBills(): Promise<{ firstId: number; bills: GroupBill[] }> {
  const db = await getAppDatabase();
  const groups = await db.getAllAsync<GroupRow>(`SELECT id, group_name, created_at, status FROM groups ORDER BY id`);
  const members = await db.getAllAsync<{ id: number; group_id: number; full_name: string }>(
    `SELECT id, group_id, full_name FROM members WHERE LOWER(COALESCE(status, 'active')) = 'active'`,
  );
  const bills = groups
    .filter((g) => (g.status ?? 'active').toLowerCase() !== 'deleted')
    .map((g) => ({
      id: Number(g.id),
      name: g.group_name,
      createdMs: Date.parse(g.created_at),
      rows: members.filter((m) => m.group_id === g.id).map((m) => ({ id: Number(m.id), name: m.full_name })),
    }));
  return { firstId: groups.length ? Number(groups[0].id) : 0, bills };
}

// ---- Refresh: count members, hand the fee to the native receiver, work out the status -------

async function doRefresh(): Promise<SubSnapshot> {
  const now = Date.now();
  touchBillingClock();

  let firstId = 0;
  let bills: GroupBill[] = [];
  try {
    ({ firstId, bills } = await loadGroupBills());
  } catch (error) {
    console.warn('Subscription: could not read the member register:', error);
  }

  const hasGroup = bills.length > 0;
  const first = bills.find((b) => b.id === firstId);
  // Just after a restart no screen has opened a group yet: use the one the phone remembers.
  const openId = openGroupId || readBillingState()?.openExtra || 0;
  const open = bills.find((b) => b.id === openId);
  const openExtra = open && open.id !== firstId ? open.id : 0;
  const firstFee = classifyMembers(first?.rows ?? []);
  const fee = openExtra ? classifyMembers(open!.rows) : firstFee;
  const groupName = (openExtra ? open! : first ?? bills[0])?.name ?? '';

  if (hasGroup && isBillingNativeAvailable()) {
    // The 30 free days (first group only) start when that group exists: the later of "first run
    // of this version" and "group registered". Set once on the phone and never moved.
    let installedAt = Number(await AsyncStorage.getItem(INSTALLED_AT_KEY));
    if (!Number.isFinite(installedAt) || installedAt <= 0) {
      installedAt = now;
      await AsyncStorage.setItem(INSTALLED_AT_KEY, String(now)).catch(() => undefined);
    }
    const createdMs = first && Number.isFinite(first.createdMs) ? first.createdMs : 0;
    // What a restored backup says was already paid (survives a reinstall).
    let record: BillingRecord | null = null;
    try {
      record = await readBillingRecord(await getAppDatabase());
    } catch (error) {
      console.warn('Subscription: could not read the billing record:', error);
    }
    writeBillingSnapshot({
      ...(record
        ? {
            restore: {
              trialStart: record.trialStart,
              paidUntil: record.paid[String(firstId)] ?? 0,
              extras: bills
                .filter((b) => b.id !== firstId)
                .map((b) => ({ id: b.id, paidUntil: record!.paid[String(b.id)] ?? 0 })),
              usedTx: record.usedTx,
            },
          }
        : {}),
      fee: firstFee.fee,
      members: firstFee.counted,
      group: first?.name ?? '',
      trialStart: first ? Math.min(now, Math.max(installedAt, createdMs)) : 0,
      // openGroupId 0 = not known yet (app just started): keep what the phone already has.
      ...(openGroupId ? { openExtra } : {}),
      extras: bills
        .filter((b) => b.id !== firstId)
        .map((b) => ({ id: b.id, name: b.name, members: b.rows.length, fee: classifyMembers(b.rows).fee })),
    });
  }

  let nativeState = readBillingState();
  let state: BillingState = nativeState ? { ...EMPTY_STATE, ...nativeState } : EMPTY_STATE;
  let info = openGroupStatus(state, now);

  // The first group has no members: nothing to pay, so never lock it. Extra groups get no free time.
  if (hasGroup && !state.openExtra && firstFee.fee === 0 && info.locked && isBillingNativeAvailable()) {
    grantDays(PERIOD_DAYS, `FREE-${dayKey(now)}`);
    nativeState = readBillingState();
    state = nativeState ? { ...EMPTY_STATE, ...nativeState } : state;
    info = openGroupStatus(state, now);
  }

  if (hasGroup && nativeState) {
    try {
      await saveBillingRecord(await getAppDatabase(), {
        trialStart: state.trialStart,
        paid: { ...state.extras, [String(firstId)]: state.paidUntil },
        usedTx: nativeState.usedTx ?? [],
      });
    } catch (error) {
      console.warn('Subscription: could not save the billing record:', error);
    }
  }

  const snapshot: SubSnapshot = {
    nativeAvailable: isBillingNativeAvailable(),
    state,
    info,
    fee,
    groupName,
    hasGroup,
    smsPermission: await checkSmsPermissions(),
    updatedAt: now,
  };
  emit(snapshot);

  if (info.locked && !state.openExtra && firstId) void sendLockSmsOnce(info.endMs, firstId);
  return snapshot;
}

export function refreshSubscription(): Promise<SubSnapshot> {
  if (!refreshing) {
    refreshing = doRefresh().finally(() => {
      refreshing = null;
    });
  }
  return refreshing;
}

// ---- Locked: tell the Treasurer + committee once ---------------------------------------------

async function sendLockSmsOnce(periodEnd: number, groupId: number): Promise<void> {
  try {
    const key = `${LOCK_SMS_KEY_PREFIX}${periodEnd}`;
    if (await AsyncStorage.getItem(key)) return;
    const perm = await checkSmsPermissions();
    if (!perm.send) return; // asked for in the subscription panel; retried on the next refresh

    const db = await getAppDatabase();
    const people = await db.getAllAsync<{ phone: string | null; country: string | null }>(
      `SELECT m.phone AS phone, g.country AS country
         FROM members m JOIN groups g ON g.id = m.group_id
        WHERE LOWER(COALESCE(g.status, 'active')) = 'active'
          AND LOWER(COALESCE(m.status, 'active')) = 'active'
          AND m.phone IS NOT NULL AND TRIM(m.phone) <> ''
          AND g.id = ?
          AND (
            LOWER(COALESCE(m.role, '')) LIKE '%treasurer%' OR LOWER(COALESCE(m.assigned_roles, '')) LIKE '%treasurer%'
            OR LOWER(COALESCE(m.role, '')) LIKE '%secretary%' OR LOWER(COALESCE(m.assigned_roles, '')) LIKE '%secretary%'
            OR LOWER(COALESCE(m.role, '')) LIKE '%vice%' OR LOWER(COALESCE(m.assigned_roles, '')) LIKE '%vice%'
            OR LOWER(COALESCE(m.role, '')) LIKE '%committee%' OR LOWER(COALESCE(m.assigned_roles, '')) LIKE '%committee%'
            OR m.id IN (SELECT member_id FROM loan_committee_members WHERE status = 'active')
          )`,
      groupId,
    );
    const owner = normalizePhone(OWNER_NUMBER, 'Uganda');
    const numbers = new Set<string>();
    for (const p of people) {
      const n = normalizePhone(p.phone, p.country);
      if (n && n !== owner) numbers.add(n);
    }
    // Mark first: a crash half-way must never cause the same people to be texted again and again.
    await AsyncStorage.setItem(key, String(Date.now()));
    for (const number of numbers) {
      await sendSmsDirect(number, TEXT_COMMITTEE_SMS);
      await new Promise((r) => setTimeout(r, 1500));
    }
  } catch (error) {
    console.warn('Subscription: committee SMS skipped:', error);
  }
}

// ---- MANUAL BACKUP: "I HAVE PAID - VERIFY" ----------------------------------------------------

export type VerifyResult =
  | { kind: 'verified'; until: number }
  | { kind: 'no_permission'; neverAskAgain: boolean }
  | { kind: 'not_found'; detail: string };

function explain(r: NativeVerifyResult): string {
  switch (r.outcome) {
    case 'AMOUNT_TOO_LOW':
      return `The SMS shows ${r.amount} UGX but the fee is ${r.required} UGX. Pay the full fee to unlock.`;
    case 'DUPLICATE':
      return 'That payment (Transaction ID) was already used. Each payment opens the app once.';
    case 'TOO_OLD':
      return 'The payment SMS is too old. Please pay again, or ask the owner for an unlock code.';
    case 'NO_SNAPSHOT':
      return 'The fee has not been calculated yet. Open a group first, then try again.';
    case 'NO_NATIVE':
      return 'SMS reading is not available in this build of the app.';
    default:
      return 'No MoMo payment SMS to the Ebadsave number was found on this phone in the last 3 days.';
  }
}

export async function verifyPaymentManually(): Promise<VerifyResult> {
  let perm = await checkSmsPermissions();
  if (!perm.read) {
    const asked = await requestSmsPermissions(); // asked once, only now
    perm = await checkSmsPermissions();
    if (!perm.read) return { kind: 'no_permission', neverAskAgain: asked.neverAskAgain };
  }
  await refreshSubscription(); // make sure the native side holds today's fee
  const result = await verifyFromInbox(MANUAL_VERIFY_MAX_AGE_DAYS);
  const snapshot = await refreshSubscription();
  if (result.outcome === 'UNLOCKED' || (result.outcome === 'DUPLICATE' && !snapshot.info.locked)) {
    const until = result.paidUntil || snapshot.state.paidUntil;
    await acknowledgePayment();
    return { kind: 'verified', until };
  }
  if (result.outcome === 'NO_PERMISSION') return { kind: 'no_permission', neverAskAgain: false };
  return { kind: 'not_found', detail: explain(result) };
}

/** Quiet version for app start / coming back to the app: covers "phone was OFF" and "app was killed". */
export async function silentVerifyIfNeeded(): Promise<void> {
  const snap = current;
  if (!snap || !snap.nativeAvailable) return;
  if (!['locked', 'grace', 'trial_ending'].includes(snap.info.status)) return;
  if (!snap.smsPermission.read) return;
  if (Date.now() - lastSilentVerifyAt < 5 * 60 * 1000) return;
  lastSilentVerifyAt = Date.now();
  const result = await verifyFromInbox(MANUAL_VERIFY_MAX_AGE_DAYS);
  if (result.outcome === 'UNLOCKED') await refreshSubscription();
}

// ---- "Payment Verified" acknowledgement (auto-unlock happens while the app is closed) --------

/** Returns the payment the person has not been told about yet, if any. */
export async function takeUnseenPayment(): Promise<{ until: number; amount: number } | null> {
  const last = current?.state.lastPayment;
  if (!last || !last.at) return null;
  const seen = Number(await AsyncStorage.getItem(ACK_PAYMENT_KEY)) || 0;
  if (last.at <= seen) return null;
  await AsyncStorage.setItem(ACK_PAYMENT_KEY, String(last.at)).catch(() => undefined);
  return { until: last.until, amount: last.amount };
}

async function acknowledgePayment(): Promise<void> {
  const last = readBillingState()?.lastPayment;
  if (last?.at) await AsyncStorage.setItem(ACK_PAYMENT_KEY, String(last.at)).catch(() => undefined);
}

// ---- Daily warning bookkeeping ---------------------------------------------------------------

export async function shouldShowDailyWarning(): Promise<boolean> {
  const today = dayKey(Date.now());
  return (await AsyncStorage.getItem(WARNED_DAY_KEY)) !== today;
}

export async function markDailyWarningShown(): Promise<void> {
  await AsyncStorage.setItem(WARNED_DAY_KEY, dayKey(Date.now())).catch(() => undefined);
}

// ---- Backup unlock code ----------------------------------------------------------------------

export function unlockCodeFor(requestCode: string, days: number): string {
  const hex = CryptoJS.HmacSHA256(`EBADSAVE|${requestCode}|${days}`, UNLOCK_SECRET).toString(CryptoJS.enc.Hex);
  const code = hex.slice(0, 8).toUpperCase();
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

export async function getRequestCode(): Promise<string> {
  let code = await AsyncStorage.getItem(REQUEST_CODE_KEY);
  if (!code || !/^\d{6}$/.test(code)) {
    code = String(Math.floor(100000 + Math.random() * 900000));
    await AsyncStorage.setItem(REQUEST_CODE_KEY, code).catch(() => undefined);
  }
  return code;
}

/** Owner gives a code for (request code, days). It works once: the request code changes after use. */
export async function applyUnlockCode(input: string): Promise<{ ok: boolean; message: string; until?: number }> {
  const typed = input.trim().toUpperCase().replace(/[^0-9A-F]/g, '');
  if (typed.length !== 8) return { ok: false, message: 'Enter the 8-character unlock code.' };
  const requestCode = await getRequestCode();
  for (const days of [PERIOD_DAYS]) {
    if (unlockCodeFor(requestCode, days).replace('-', '') === typed) {
      const result = grantDays(days, `CODE-${requestCode}`);
      if (!result.ok) return { ok: false, message: 'This unlock code was already used.' };
      await AsyncStorage.setItem(REQUEST_CODE_KEY, String(Math.floor(100000 + Math.random() * 900000)));
      await acknowledgePayment();
      const snapshot = await refreshSubscription();
      return { ok: true, message: 'Unlock code accepted.', until: snapshot.state.paidUntil };
    }
  }
  return { ok: false, message: 'Wrong unlock code. Check the request code with the owner.' };
}

// ---- Watcher ---------------------------------------------------------------------------------

let watching = false;

export function startSubscriptionWatcher(): void {
  if (watching) return;
  watching = true;
  void refreshSubscription().then(() => silentVerifyIfNeeded());
  AppState.addEventListener('change', (next) => {
    if (next === 'active') {
      // The background receiver may have unlocked the app while it was closed.
      void refreshSubscription().then(() => silentVerifyIfNeeded());
    }
  });
  // Date changes, grace ending, lock starting: re-check once a minute while the app is open.
  setInterval(() => {
    void refreshSubscription();
  }, 60 * 1000);
}

export { DAY_MS };
