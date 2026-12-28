/** Remote passbook sync status, fast upload and automatic retry. The local ledger is never changed. */
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as BackgroundTask from 'expo-background-task';
import * as Network from 'expo-network';
import * as SecureStore from 'expo-secure-store';
import * as TaskManager from 'expo-task-manager';
import { AppState } from 'react-native';

import {
  buildRemotePassbookSyncPayload,
  countClosedMeetingsSince,
  getAllGroups,
  getMemberPasscodeVerifiers,
  listMembersForCloudActivation,
} from '../database/database';
import { CLOUDFLARE_ENDPOINTS, CLOUDFLARE_STORAGE_KEYS, CLOUDFLARE_SYNC_TIMEOUT_MS } from '../config/cloudflare';
import { cloudflareRequest, CloudflareApiError } from './cloudflareApi';

const TASK = 'ebadsave-passbook-sync';
const BATCH_SIZE = 16;
const PARALLEL = 4;
const stateKey = (groupId: number) => `ebadsave_passbook_sync_state_${groupId}`;

type Saved = { coveredUntil: string; syncedAt: string; updated: number };
export type SyncStatus = { syncedAt: string | null; pendingMeetings: number; syncing: boolean };
export type SyncResult = { updated: number; total: number; seconds: number };

const listeners = new Set<() => void>();
export const subscribeSync = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
export const notifySyncChanged = () => listeners.forEach((listener) => listener());

const running = new Map<number, Promise<SyncResult>>();
/** After a failed automatic try, the timer waits before building the upload again. */
let failedAt = 0;

async function readSaved(groupId: number): Promise<Saved | null> {
  try {
    const raw = await AsyncStorage.getItem(stateKey(groupId));
    return raw ? (JSON.parse(raw) as Saved) : null;
  } catch {
    return null;
  }
}

/** Call only when EVERY passbook was accepted. `startedAt` is when the snapshot was taken. */
export async function recordSyncSuccess(groupId: number, startedAt: string, updated: number): Promise<void> {
  const saved: Saved = { coveredUntil: startedAt, syncedAt: new Date().toISOString(), updated };
  await AsyncStorage.setItem(stateKey(groupId), JSON.stringify(saved));
  notifySyncChanged();
}

export async function getSyncStatus(groupId: number): Promise<SyncStatus> {
  const saved = await readSaved(groupId);
  return {
    syncedAt: saved?.syncedAt ?? null,
    pendingMeetings: await countClosedMeetingsSince(groupId, saved?.coveredUntil ?? ''),
    syncing: running.has(groupId),
  };
}

export const formatSyncTime = (iso: string): string => {
  const d = new Date(iso);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(d.getDate())}/${two(d.getMonth() + 1)}/${d.getFullYear()} ${two(d.getHours())}:${two(d.getMinutes())}`;
};

const retryable = (error: unknown) =>
  error instanceof CloudflareApiError
  && (error.code === 'timeout' || error.code === 'network_error' || error.status >= 500);

async function post<T>(path: string, body: unknown): Promise<T> {
  const send = () => cloudflareRequest<T>(path, {
    method: 'POST', authenticated: true, timeoutMs: CLOUDFLARE_SYNC_TIMEOUT_MS, body,
  });
  try {
    return await send();
  } catch (error) {
    if (!retryable(error)) throw error;
    return send();
  }
}

async function upload(groupId: number): Promise<SyncResult> {
  const began = Date.now();
  const startedAt = new Date().toISOString();
  const group = (await getAllGroups()).find((g) => g.id === groupId);
  if (!group) throw new Error('Group was not found.');
  const session = await SecureStore.getItemAsync(CLOUDFLARE_STORAGE_KEYS.groupId);
  if (session !== `kya-${group.group_number}`) {
    throw new Error('Sign in as this group’s administrator first (“Set up this group’s administrator”).');
  }

  const [snapshot, members, verifiers] = await Promise.all([
    buildRemotePassbookSyncPayload(groupId),
    listMembersForCloudActivation(groupId),
    getMemberPasscodeVerifiers(groupId),
  ]);
  const compact = (value: string) => value.replace(/\s/g, '').toUpperCase();
  const verifierByNumber = new Map(members.map((m) => [compact(m.member_number), verifiers.get(m.id)]));
  const queue = snapshot.members.map((snap) => {
    const verifier = verifierByNumber.get(compact(String(snap.memberNumber)));
    return verifier ? { ...snap, passcodeSalt: verifier.salt, passcodeHash: verifier.hash } : snap;
  });
  if (!queue.length) throw new Error('There are no active members to synchronise.');

  // The member list for Support goes up alongside; it never blocks the passbooks.
  const roster = post(CLOUDFLARE_ENDPOINTS.syncRoster, {
    groupSummary: snapshot.groupSummary,
    members: snapshot.members.map((m) => ({
      memberNumber: String(m.memberNumber), memberName: String(m.memberName),
      gender: m.gender ?? null, youth: m.youth ?? null,
      totalSavingsUgx: m.totalSavingsUgx, loanBalanceUgx: m.loanBalanceUgx,
      loanDueDate: typeof m.loanDueDate === 'string' ? m.loanDueDate.slice(0, 10) : null,
    })),
  }).catch(() => undefined);

  const batches: Array<typeof queue> = [];
  for (let i = 0; i < queue.length; i += BATCH_SIZE) batches.push(queue.slice(i, i + BATCH_SIZE));
  let updated = 0;
  let next = 0;
  let failure: unknown = null;
  await Promise.all(Array.from({ length: Math.min(PARALLEL, batches.length) }, async () => {
    while (next < batches.length && !failure) {
      const batch = batches[next++];
      try {
        const response = await post<{ ok?: boolean; skippedMemberNumbers?: string[] }>(
          CLOUDFLARE_ENDPOINTS.syncPassbook, { groupSummary: snapshot.groupSummary, members: batch },
        );
        if (response.ok !== true) throw new Error('Cloudflare did not confirm the synchronisation.');
        updated += batch.length - (response.skippedMemberNumbers?.length ?? 0);
      } catch (error) {
        failure = error;
      }
    }
  }));
  await roster;

  if (failure instanceof CloudflareApiError && failure.status === 401) {
    throw new Error('The administrator sign-in has expired. Sign in again, then sync.');
  }
  if (failure) throw failure;
  if (updated < queue.length) {
    throw new Error(`Only ${updated} of ${queue.length} passbooks were updated. Open Remote Passbook Sync to see which.`);
  }
  await recordSyncSuccess(groupId, startedAt, updated);
  return { updated, total: queue.length, seconds: (Date.now() - began) / 1000 };
}

/** One upload per group at a time; a second caller shares the running one. */
export function syncGroupPassbooks(groupId: number): Promise<SyncResult> {
  const current = running.get(groupId);
  if (current) return current;
  const job = upload(groupId).finally(() => { running.delete(groupId); notifySyncChanged(); });
  running.set(groupId, job);
  notifySyncChanged();
  return job;
}

/** Syncs the signed-in group if a closed meeting is waiting. Silent: the status bar shows the result. */
export async function syncIfPending(): Promise<boolean> {
  try {
    const session = await SecureStore.getItemAsync(CLOUDFLARE_STORAGE_KEYS.groupId);
    if (!session) return true;
    const group = (await getAllGroups()).find((g) => session === `kya-${g.group_number}`);
    if (!group || (await getSyncStatus(group.id)).pendingMeetings === 0) return true;
    const network = await Network.getNetworkStateAsync();
    if (!network.isConnected || network.isInternetReachable === false) return false;
    await syncGroupPassbooks(group.id);
    return true;
  } catch {
    failedAt = Date.now();
    return false;
  }
}

if (!TaskManager.isTaskDefined(TASK)) {
  TaskManager.defineTask(TASK, async () => ((await syncIfPending())
    ? BackgroundTask.BackgroundTaskResult.Success
    : BackgroundTask.BackgroundTaskResult.Failed));
}

/** Retry when internet returns, when the app is reopened, and (Android decides when) in the background. */
export function startAutoSync(): () => void {
  void BackgroundTask.registerTaskAsync(TASK, { minimumInterval: 15 }).catch(() => undefined);
  const network = Network.addNetworkStateListener((state) => {
    if (state.isConnected && state.isInternetReachable !== false) void syncIfPending();
  });
  const app = AppState.addEventListener('change', (next) => { if (next === 'active') void syncIfPending(); });
  const timer = setInterval(() => {
    if (Date.now() - failedAt >= 5 * 60_000) void syncIfPending();
  }, 60_000);
  void syncIfPending();
  return () => { network.remove(); app.remove(); clearInterval(timer); };
}
