// Tiny and dependency-light on purpose: the database layer asks this, synchronously and on every
// write, whether the app is READ-ONLY. It reads the status straight from the native store.
import { readBillingState } from '../../modules/ebadsave-sms/billing';
import { openGroupStatus } from './subscriptionLogic';

let cache: { at: number; locked: boolean } | null = null;

/** True when the open group's subscription is not paid. */
export function isReadOnlyNow(): boolean {
  const now = Date.now();
  if (cache && now - cache.at < 3000) return cache.locked;
  let locked = false;
  try {
    const state = readBillingState();
    locked = state ? openGroupStatus(state, now).locked : false;
  } catch {
    locked = false;
  }
  cache = { at: now, locked };
  return locked;
}

export function invalidateLockCache(): void {
  cache = null;
}
