// JS side of the native subscription code (modules/ebadsave-sms/android). On a phone without
// the native module (or in a test) every function is a safe no-op, so the app never crashes.
import { requireOptionalNativeModule } from 'expo';

type NativeBilling = {
  getBillingState(): string;
  setBillingSnapshot(json: string): string;
  touchClock(): string;
  verifyFromInbox(maxAgeDays: number): Promise<string>;
  grantDays(days: number, refId: string): string;
  sendSmsDirect(phone: string, text: string): Promise<string>;
};

const native: NativeBilling | null = (() => {
  try {
    return requireOptionalNativeModule<NativeBilling>('EbadsaveSms');
  } catch {
    return null;
  }
})();

export type NativeBillingState = {
  trialStart: number;
  paidUntil: number;
  lastSeen: number;
  fee: number;
  members: number;
  group: string;
  usedCount: number;
  usedTx: string[];
  openExtra: number;
  extras: Record<string, number>;
  lastPayment?: { amount: number; txId: string; at: number; until: number };
};

export type VerifyOutcome =
  | 'UNLOCKED'
  | 'NOT_MOMO'
  | 'NOT_PAYMENT'
  | 'WRONG_RECEIVER'
  | 'AMOUNT_TOO_LOW'
  | 'DUPLICATE'
  | 'TOO_OLD'
  | 'NO_SNAPSHOT'
  | 'NO_PERMISSION'
  | 'NO_NATIVE';

export type NativeVerifyResult = {
  outcome: VerifyOutcome;
  amount: number;
  txId: string;
  required: number;
  paidUntil: number;
  members: number;
  group: string;
};

export const isBillingNativeAvailable = (): boolean => native != null && typeof native.getBillingState === 'function';

export function readBillingState(): NativeBillingState | null {
  if (!native) return null;
  try {
    return JSON.parse(native.getBillingState()) as NativeBillingState;
  } catch {
    return null;
  }
}

export function writeBillingSnapshot(snapshot: {
  fee: number;
  members: number;
  group: string;
  trialStart?: number;
  openExtra?: number;
  extras?: { id: number; name: string; members: number; fee: number }[];
  restore?: { trialStart: number; paidUntil: number; extras: { id: number; paidUntil: number }[]; usedTx: string[] };
}): void {
  try {
    native?.setBillingSnapshot(JSON.stringify(snapshot));
  } catch {
    /* ignore */
  }
}

export function touchBillingClock(): void {
  try {
    native?.touchClock();
  } catch {
    /* ignore */
  }
}

export async function verifyFromInbox(maxAgeDays: number): Promise<NativeVerifyResult> {
  const empty: NativeVerifyResult = {
    outcome: 'NO_NATIVE',
    amount: 0,
    txId: '',
    required: 0,
    paidUntil: 0,
    members: 0,
    group: '',
  };
  if (!native) return empty;
  try {
    const parsed = JSON.parse(await native.verifyFromInbox(maxAgeDays)) as Partial<NativeVerifyResult>;
    return { ...empty, ...parsed, outcome: (parsed.outcome ?? 'NOT_PAYMENT') as VerifyOutcome };
  } catch {
    return { ...empty, outcome: 'NOT_PAYMENT' };
  }
}

export function grantDays(days: number, refId: string): { ok: boolean; paidUntil?: number; reason?: string } {
  if (!native) return { ok: false, reason: 'NO_NATIVE' };
  try {
    return JSON.parse(native.grantDays(days, refId));
  } catch {
    return { ok: false, reason: 'ERROR' };
  }
}

export async function sendSmsDirect(phone: string, text: string): Promise<'sent' | 'no_permission' | 'failed'> {
  if (!native) return 'failed';
  try {
    return (await native.sendSmsDirect(phone, text)) as 'sent' | 'no_permission' | 'failed';
  } catch {
    return 'failed';
  }
}
