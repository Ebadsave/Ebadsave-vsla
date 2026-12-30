import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator, Alert, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View,
} from 'react-native';
import * as SecureStore from 'expo-secure-store';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  getAllGroups,
  buildRemotePassbookSyncPayload,
  listMembersForCloudActivation,
  getMemberPasscodeVerifiers,
  verifyMemberPasscode,
  type CloudActivationMember,
  type GroupRecord,
} from '../database/database';
import { cloudflareRequest, CloudflareApiError } from '../services/cloudflareApi';
import { recordSyncSuccess } from '../services/passbookSync';
import {
  CLOUDFLARE_ENDPOINTS,
  CLOUDFLARE_STORAGE_KEYS,
  CLOUDFLARE_SYNC_BATCH_SIZE,
  CLOUDFLARE_SYNC_TIMEOUT_MS,
} from '../config/cloudflare';
import BackButton from '../components/BackButton';

type SyncResponse = {
  ok?: boolean;
  membersSynced?: number;
  membersSkipped?: number;
  skippedMemberNumbers?: string[];
  /** Missing when the deployed Worker is older than this app. */
  withPasscodeMemberNumbers?: string[];
  error?: string;
  missingMemberNumbers?: string[];
};

type ActivationState = 'created' | 'exists';

type MemberSyncState =
  | { status: 'synced'; passcode: boolean }
  | { status: 'not_uploaded'; reason: string };

type BatchOutcome = { response: SyncResponse } | { error: unknown };

const OLD_WORKER_REASON = 'The Cloudflare Worker has not been updated yet. Redeploy it, then synchronise again.';

const normalizeNumber = (value: string) => value.replace(/\s/g, '').toUpperCase();

/** Members that have EVER been uploaded successfully keep their green tick for good,
 * even after the screen is closed or the app is restarted. */
const syncedKey = (groupId: number | string) => `ebadsave_cloudflare_synced_members_${groupId}`;

/** Timeouts, lost connections and Worker/server errors are worth one more try. */
const isRetryable = (error: unknown) =>
  error instanceof CloudflareApiError
  && (error.code === 'timeout' || error.code === 'network_error' || error.status >= 500);

const isBadRequest = (error: unknown) =>
  error instanceof CloudflareApiError && error.status === 400;

const describeFailure = (error: unknown): string => {
  if (error instanceof CloudflareApiError) {
    if (error.code === 'timeout') return 'Timed out (retried once) — tap Retry';
    if (error.code === 'network_error') return 'No connection (retried once) — tap Retry';
    if (error.status === 409 && error.message === 'no_member_has_cloud_account') return OLD_WORKER_REASON;
  }
  return error instanceof Error ? error.message : 'Upload failed';
};

type RosterResponse = {
  ok?: boolean;
  rosterCount?: number;
  rejected?: Array<{ memberNumber: string; reason: string }>;
};

/** Every ACTIVE member as a light record (no transactions, no PIN, no phone), PIN or not. */
const toRoster = (members: Array<Record<string, unknown>>) => members.map((m) => ({
  memberNumber: String(m.memberNumber),
  memberName: String(m.memberName),
  gender: m.gender ?? null,
  youth: m.youth ?? null,
  totalSavingsUgx: Math.max(0, Math.round(Number(m.totalSavingsUgx) || 0)),
  loanBalanceUgx: Math.max(0, Math.round(Number(m.loanBalanceUgx) || 0)),
  loanDueDate: typeof m.loanDueDate === 'string' ? m.loanDueDate.slice(0, 10) : null,
}));

/** Uploads the FULL member list together with the group totals, so the Support RAW export
 * lists the same members that AGGREGATED counts. A timeout or lost connection is retried once. */
async function uploadMemberRoster(snapshot: {
  groupSummary: Record<string, string | number>;
  members: Array<Record<string, unknown>>;
}): Promise<RosterResponse> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await cloudflareRequest<RosterResponse>(CLOUDFLARE_ENDPOINTS.syncRoster, {
        method: 'POST',
        authenticated: true,
        timeoutMs: CLOUDFLARE_SYNC_TIMEOUT_MS,
        body: { groupSummary: snapshot.groupSummary, members: toRoster(snapshot.members) },
      });
      if (response.ok !== true) throw new Error('Cloudflare did not confirm the member list.');
      return response;
    } catch (error) {
      lastError = error;
      if (!isRetryable(error)) break;
    }
  }
  throw lastError;
}

const describeRosterFailure = (error: unknown): string => {
  if (error instanceof CloudflareApiError && error.status === 404) {
    return 'The Cloudflare Worker has not been updated yet. Redeploy the Worker, then synchronise again.';
  }
  return describeFailure(error);
};

const PASSCODE_PROBLEMS: Record<string, string> = {
  invalid_passcode: 'The PIN must contain 6 to 12 digits.',
  not_activated: 'This member has no PIN yet. Set one in Add Members first.',
  locked: 'This member’s PIN is temporarily locked after too many wrong attempts. Try again in 15 minutes.',
  incorrect_passcode: 'That PIN does not match the PIN stored for this member in the app.',
  member_inactive: 'This member is not active.',
  member_not_found: 'This member was not found.',
  wrong_group: 'This member belongs to a different group.',
};

export default function CloudflarePassbookSyncScreen() {
  const [groups, setGroups] = useState<GroupRecord[]>([]);
  const [selectedGroup, setSelectedGroup] = useState<GroupRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [status, setStatus] = useState('Select the local group whose records should be published to its matching Cloudflare group.');

  const [members, setMembers] = useState<CloudActivationMember[]>([]);
  const [pins, setPins] = useState<Record<number, string>>({});
  const [activationState, setActivationState] = useState<Record<number, ActivationState>>({});
  const [activatingId, setActivatingId] = useState<number | null>(null);
  const [syncResults, setSyncResults] = useState<Record<string, MemberSyncState>>({});
  const [everSynced, setEverSynced] = useState<Record<string, true>>({});
  const everSyncedRef = useRef<Record<string, true>>({});
  /** When the first upload of this round started; retries do not move it forward. */
  const roundStartedRef = useRef('');

  const rememberSynced = useCallback(async (groupId: number | string, numbers: string[]) => {
    if (!numbers.length) return;
    const next = { ...everSyncedRef.current };
    for (const number of numbers) next[normalizeNumber(number)] = true;
    everSyncedRef.current = next;
    setEverSynced(next);
    try {
      await AsyncStorage.setItem(syncedKey(groupId), JSON.stringify(Object.keys(next)));
    } catch { /* the tick still shows for this session; it is saved again after the next upload */ }
  }, []);

  const loadGroups = useCallback(async () => {
    setLoading(true);
    try {
      const rows = await getAllGroups();
      setGroups(rows);
      if (rows.length === 1) setSelectedGroup(rows[0]);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not load local groups.');
    } finally { setLoading(false); }
  }, []);

  useEffect(() => { void loadGroups(); }, [loadGroups]);

  useEffect(() => {
    let cancelled = false;
    setMembers([]);
    setPins({});
    setActivationState({});
    setSyncResults({});
    everSyncedRef.current = {};
    setEverSynced({});
    if (!selectedGroup) return;
    void AsyncStorage.getItem(syncedKey(selectedGroup.id))
      .then((raw) => {
        if (cancelled || !raw) return;
        const list = JSON.parse(raw);
        if (!Array.isArray(list)) return;
        const saved: Record<string, true> = {};
        for (const item of list) saved[normalizeNumber(String(item))] = true;
        everSyncedRef.current = { ...saved, ...everSyncedRef.current };
        setEverSynced(everSyncedRef.current);
      })
      .catch(() => undefined);
    void listMembersForCloudActivation(selectedGroup.id)
      .then((rows) => { if (!cancelled) setMembers(rows); })
      .catch((error) => {
        if (!cancelled) setStatus(error instanceof Error ? error.message : 'Could not load group members.');
      });
    return () => { cancelled = true; };
  }, [selectedGroup]);

  /** The saved administrator session must belong to the selected group. */
  const requireAdminSessionFor = async (group: GroupRecord) => {
    const remoteGroupId = await SecureStore.getItemAsync(CLOUDFLARE_STORAGE_KEYS.groupId);
    const expectedGroupId = `kya-${group.group_number}`;
    if (!remoteGroupId) throw new Error('No Cloudflare administrator session is saved on this phone. Sign in as the group administrator first.');
    if (remoteGroupId !== expectedGroupId) {
      throw new Error(`Group mismatch. This phone is signed in to Cloudflare group “${remoteGroupId}”, but the selected local group is KYA ${group.group_number}. Nothing was changed.`);
    }
  };

  const activateMember = async (member: CloudActivationMember) => {
    if (!selectedGroup || activatingId !== null || syncing) return;
    const pin = (pins[member.id] ?? '').trim();
    if (!/^\d{6,12}$/.test(pin)) {
      Alert.alert('Invalid PIN', 'Enter the member’s 6 to 12 digit PIN.');
      return;
    }

    setActivatingId(member.id);
    try {
      await requireAdminSessionFor(selectedGroup);

      // The typed PIN must match the PIN already stored for this member in the
      // app, so the cloud PIN and the local PIN can never differ by a typing mistake.
      const check = await verifyMemberPasscode(member.id, selectedGroup.id, pin, { requirePhone: false });
      if ('reason' in check) {
        Alert.alert('PIN not accepted', PASSCODE_PROBLEMS[check.reason] ?? 'The PIN could not be verified.');
        return;
      }

      await cloudflareRequest(CLOUDFLARE_ENDPOINTS.users, {
        method: 'POST',
        authenticated: true,
        body: { memberNumber: member.member_number.trim().toUpperCase(), pin, role: 'member' },
      });

      setActivationState((current) => ({ ...current, [member.id]: 'created' }));
      setPins((current) => ({ ...current, [member.id]: '' }));
    } catch (error) {
      if (error instanceof CloudflareApiError && error.status === 409 && error.message === 'member_number_already_registered') {
        setActivationState((current) => ({ ...current, [member.id]: 'exists' }));
        setPins((current) => ({ ...current, [member.id]: '' }));
      } else if (error instanceof CloudflareApiError && error.status === 403) {
        Alert.alert('Not allowed', 'Only an authenticated group administrator can create member accounts.');
      } else {
        Alert.alert('Account not created', error instanceof Error ? error.message : 'Could not create the cloud account.');
      }
    } finally {
      setActivatingId(null);
    }
  };

  const withPin = members.filter((member) => member.has_pin);
  const withoutPin = members.filter((member) => !member.has_pin);
  const busy = syncing || activatingId !== null;

  const syncedCount = members.filter(
    (member) => syncResults[normalizeNumber(member.member_number)]?.status === 'synced',
  ).length;
  const retryableCount = members.filter(
    (member) => syncResults[normalizeNumber(member.member_number)]?.status === 'not_uploaded',
  ).length;
  /** After a partial sync only the members that are not uploaded yet are sent again. */
  const retryOnly = syncedCount > 0 && retryableCount > 0;
  const hasRun = Object.keys(syncResults).length > 0 || Object.keys(everSynced).length > 0;

  const runSync = async () => {
    if (!selectedGroup || syncing || activatingId !== null) return;
    setSyncing(true);
    if (!retryOnly || !roundStartedRef.current) roundStartedRef.current = new Date().toISOString();
    setStatus('Checking administrator session and preparing a read-only snapshot…');
    try {
      await requireAdminSessionFor(selectedGroup);

      const snapshot = await buildRemotePassbookSyncPayload(selectedGroup.id);
      if (!snapshot.members.length) throw new Error('There are no active members to synchronise.');

      // Upload the FULL list of active members first (including members with no PIN yet), so the
      // Support RAW export lists everyone AGGREGATED counts. A failure here never stops the passbook upload.
      setStatus('Uploading the full member list…');
      let rosterNote = '';
      try {
        const roster = await uploadMemberRoster(snapshot);
        rosterNote = `Full member list uploaded: ${roster.rosterCount ?? snapshot.members.length} active members (including members without a PIN).`;
        if (roster.rejected?.length) {
          rosterNote += ` ${roster.rejected.length} not accepted: ${roster.rejected.map((r) => r.memberNumber).join(', ')}.`;
        }
      } catch (error) {
        if (error instanceof CloudflareApiError && (error.status === 401 || error.status === 403)) throw error;
        rosterNote = `Full member list NOT uploaded: ${describeRosterFailure(error)}`;
      }

      // Read the PINs as they are now, so a PIN set since the last sync is uploaded.
      const [currentMembers, verifiers] = await Promise.all([
        listMembersForCloudActivation(selectedGroup.id),
        getMemberPasscodeVerifiers(selectedGroup.id),
      ]);
      setMembers(currentMembers);
      const verifierByNumber = new Map<string, { salt: string; hash: string }>();
      for (const member of currentMembers) {
        const verifier = verifiers.get(member.id);
        if (verifier) verifierByNumber.set(normalizeNumber(member.member_number), verifier);
      }

      // EVERY member is uploaded, with or without a PIN. Retry mode sends only the failed ones.
      const results: Record<string, MemberSyncState> = retryOnly ? { ...syncResults } : {};
      const queue: Array<Record<string, unknown>> = [];
      for (const snap of snapshot.members) {
        const key = normalizeNumber(String(snap.memberNumber));
        if (results[key]?.status === 'synced') continue;
        const verifier = verifierByNumber.get(key);
        queue.push(verifier ? { ...snap, passcodeSalt: verifier.salt, passcodeHash: verifier.hash } : snap);
      }
      setSyncResults({ ...results });
      let workerOutdated = false;

      const total = queue.length;
      const checkpoints: string[] = [];
      const progressText = () => (checkpoints.length
        ? `Syncing ${checkpoints.length > 6 ? '… ' : ''}${checkpoints.slice(-6).join(', ')}…`
        : `Syncing 0/${total}…`);

      /** One request for a batch; a timeout or connection failure is retried once automatically. */
      const sendBatch = async (batch: Array<Record<string, unknown>>): Promise<BatchOutcome> => {
        let lastError: unknown = null;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const response = await cloudflareRequest<SyncResponse>(CLOUDFLARE_ENDPOINTS.syncPassbook, {
              method: 'POST',
              authenticated: true,
              timeoutMs: CLOUDFLARE_SYNC_TIMEOUT_MS,
              body: { groupSummary: snapshot.groupSummary, members: batch },
            });
            if (response.ok !== true) throw new Error(response.error || 'Cloudflare did not confirm the synchronisation.');
            return { response };
          } catch (error) {
            lastError = error;
            if (!isRetryable(error)) break;
            if (attempt === 0) setStatus(`${progressText()} Batch failed — retrying it once…`);
          }
        }
        return { error: lastError };
      };

      const markBatch = (batch: Array<Record<string, unknown>>, outcome: BatchOutcome) => {
        if ('response' in outcome) {
          const skipped = new Set((outcome.response.skippedMemberNumbers ?? []).map(normalizeNumber));
          const canLogin = outcome.response.withPasscodeMemberNumbers;
          if (!canLogin) workerOutdated = true;
          const withPasscode = new Set((canLogin ?? []).map(normalizeNumber));
          for (const snap of batch) {
            const key = normalizeNumber(String(snap.memberNumber));
            results[key] = skipped.has(key)
              ? { status: 'not_uploaded', reason: OLD_WORKER_REASON }
              // An older Worker only accepts members who already have a cloud login.
              : { status: 'synced', passcode: canLogin ? withPasscode.has(key) : true };
          }
          return;
        }
        const reason = describeFailure(outcome.error);
        for (const snap of batch) {
          results[normalizeNumber(String(snap.memberNumber))] = { status: 'not_uploaded', reason };
        }
      };

      const stopIfAuthFailure = (outcome: BatchOutcome) => {
        if ('error' in outcome && outcome.error instanceof CloudflareApiError
          && (outcome.error.status === 401 || outcome.error.status === 403)) {
          setSyncResults({ ...results });
          throw outcome.error;
        }
      };

      let processed = 0;
      setStatus(progressText());
      for (let start = 0; start < queue.length; start += CLOUDFLARE_SYNC_BATCH_SIZE) {
        const batch = queue.slice(start, start + CLOUDFLARE_SYNC_BATCH_SIZE);
        const outcome = await sendBatch(batch);
        stopIfAuthFailure(outcome);

        if ('error' in outcome && batch.length > 1 && isBadRequest(outcome.error)) {
          // One bad record must not block its neighbours: send them one by one.
          for (const single of batch) {
            const singleOutcome = await sendBatch([single]);
            stopIfAuthFailure(singleOutcome);
            markBatch([single], singleOutcome);
          }
        } else {
          markBatch(batch, outcome);
        }

        // Finished batches are never repeated, whatever happens to later ones.
        processed += batch.length;
        checkpoints.push(`${processed}/${total}`);
        await rememberSynced(
          selectedGroup.id,
          batch
            .map((snap) => String(snap.memberNumber))
            .filter((number) => results[normalizeNumber(number)]?.status === 'synced'),
        );
        setSyncResults({ ...results });
        setStatus(progressText());
      }

      const allNumbers = snapshot.members.map((snap) => String(snap.memberNumber));
      const resultOf = (number: string) => results[normalizeNumber(number)];
      const uploaded = allNumbers.filter((number) => resultOf(number)?.status === 'synced');
      const withPasscodeCount = uploaded.filter((number) => {
        const result = resultOf(number);
        return result?.status === 'synced' && result.passcode;
      }).length;
      const withoutPasscodeCount = uploaded.length - withPasscodeCount;
      const failedNumbers = allNumbers.filter((number) => resultOf(number)?.status === 'not_uploaded');
      // Has a PIN in the app but the cloud did not give a login (number outside this
      // group, already used elsewhere, or the cloud account is disabled).
      const pinNotAccepted = uploaded.filter((number) => {
        const result = resultOf(number);
        return result?.status === 'synced' && !result.passcode && verifierByNumber.has(normalizeNumber(number));
      });

      let message = `${uploaded.length} of ${allNumbers.length} members uploaded. ${withPasscodeCount} with passcode, ${withoutPasscodeCount} without passcode`;
      if (withoutPasscodeCount) message += ' - they cannot login until they set PIN';
      if (failedNumbers.length) {
        message += `\n\n${failedNumbers.length} not uploaded:\n${failedNumbers.join(', ')}\n\nTap “Retry not uploaded” to send only these again. Members already ticked are not sent again.`;
      }
      if (pinNotAccepted.length) {
        message += `\n\nPIN set but cloud login not created for: ${pinNotAccepted.join(', ')}.`;
      }
      if (workerOutdated || failedNumbers.some((number) => {
        const result = resultOf(number);
        return result?.status === 'not_uploaded' && result.reason === OLD_WORKER_REASON;
      })) {
        message += `\n\n${OLD_WORKER_REASON}`;
      }
      message += `\n\n${rosterNote}`;
      if (!failedNumbers.length) {
        await recordSyncSuccess(selectedGroup.id, roundStartedRef.current, uploaded.length);
        message = `${uploaded.length} passbooks updated.\n\n${message}`;
      }
      setStatus(message);
      Alert.alert(failedNumbers.length ? 'Synchronisation partly complete' : 'Sync Success!', message);
    } catch (error) {
      let message = error instanceof Error ? error.message : 'Synchronisation failed.';
      if (error instanceof CloudflareApiError && error.status === 403) {
        message = 'Cloudflare rejected this operation. Only an authenticated group administrator can synchronise passbooks.';
      } else if (error instanceof CloudflareApiError && error.status === 401) {
        message = 'The Cloudflare administrator session has expired. Sign in again, then use “Retry not uploaded”. Members already ticked were uploaded and will not be sent again.';
      }
      setStatus(message);
      Alert.alert('Synchronisation not completed', message);
    } finally { setSyncing(false); }
  };

  return (
    <ScrollView contentContainerStyle={styles.container} keyboardShouldPersistTaps="handled">
<BackButton />
      <Text style={styles.title}>Remote Passbook Synchronisation</Text>
      <Text style={styles.subtitle}>Upload a snapshot of existing SQLite financial records to the matching Cloudflare group. This does not edit or delete the local ledger.</Text>
      {loading ? <ActivityIndicator size="large" color="#16a34a" /> : groups.length === 0 ? <Text style={styles.note}>No local groups were found on this phone.</Text> : (
        <View style={styles.card}>
          <Text style={styles.label}>Select local group</Text>
          {groups.map((group) => (
            <TouchableOpacity key={group.id} style={[styles.group, selectedGroup?.id === group.id && styles.groupSelected]} onPress={() => setSelectedGroup(group)}>
              <Text style={styles.groupText}>KYA {group.group_number} — {group.group_name}</Text>
              <Text style={styles.small}>{group.status}</Text>
            </TouchableOpacity>
          ))}
        </View>
      )}

      {selectedGroup ? (
        <View style={styles.card}>
          <Text style={styles.label}>Step 1 — Cloud accounts (optional)</Text>
          <Text style={styles.help}>
            Synchronisation uploads every member. Members with a PIN can sign in with the same PIN they use in this app. Creating an account here is optional: it lets one member sign in before the next synchronisation.
          </Text>

          {members.length === 0 ? <Text style={styles.note}>No active members found.</Text> : null}

          {withPin.map((member) => {
            const state = activationState[member.id];
            return (
              <View key={member.id} style={styles.memberRow}>
                <Text style={styles.groupText}>{member.full_name}</Text>
                <Text style={styles.small}>{member.member_number}</Text>
                {state ? (
                  <Text style={styles.done}>
                    {state === 'created' ? '✓ Cloud account created' : '✓ Already has a cloud account'}
                  </Text>
                ) : (
                  <View style={styles.pinRow}>
                    <TextInput
                      style={styles.pinInput}
                      value={pins[member.id] ?? ''}
                      onChangeText={(value) => setPins((current) => ({ ...current, [member.id]: value.replace(/\D/g, '').slice(0, 12) }))}
                      placeholder="Member PIN"
                      placeholderTextColor="#94a3b8"
                      secureTextEntry
                      keyboardType="number-pad"
                      maxLength={12}
                      editable={!busy}
                      autoCapitalize="none"
                      autoCorrect={false}
                    />
                    <TouchableOpacity
                      style={[styles.smallButton, busy && styles.disabled]}
                      disabled={busy}
                      onPress={() => void activateMember(member)}
                    >
                      {activatingId === member.id
                        ? <ActivityIndicator color="#fff" />
                        : <Text style={styles.smallButtonText}>Create</Text>}
                    </TouchableOpacity>
                  </View>
                )}
              </View>
            );
          })}

          {withoutPin.length > 0 ? (
            <View style={styles.memberRow}>
              <Text style={styles.groupText}>{withoutPin.length} member{withoutPin.length === 1 ? '' : 's'} without a PIN</Text>
              <Text style={styles.small}>
                {withoutPin.map((member) => member.member_number).join(', ')}
              </Text>
              <Text style={styles.help}>Their records are uploaded, but they cannot sign in until they set a PIN in Add Members (Edit) and you synchronise again.</Text>
            </View>
          ) : null}
        </View>
      ) : null}

      <View style={styles.card}>
        <Text style={styles.label}>Step 2 — Synchronisation status</Text>
        <Text style={styles.status}>{status}</Text>
        {hasRun ? (
          <View style={styles.resultList}>
            {members.map((member) => {
              const key = normalizeNumber(member.member_number);
              const result: MemberSyncState | undefined = syncResults[key];
              // A member who has ever been uploaded keeps the green tick permanently.
              const ticked = result?.status === 'synced' || (!result && everSynced[key] === true);
              if (!result && !ticked) return null;
              return ticked ? (
                <Text key={member.id} style={styles.resultOk}>
                  ✓ {member.full_name} ({member.member_number}){member.has_pin ? '' : ' — no passcode yet'}
                </Text>
              ) : (
                <Text key={member.id} style={styles.resultFail}>
                  Not uploaded — {member.full_name} ({member.member_number}): {result?.status === 'not_uploaded' ? result.reason : ''}
                </Text>
              );
            })}
          </View>
        ) : null}
      </View>
      <TouchableOpacity disabled={!selectedGroup || busy || loading} onPress={() => void runSync()} style={[styles.button, (!selectedGroup || busy || loading) && styles.disabled]}>
        {syncing
          ? <ActivityIndicator color="#fff" />
          : <Text style={styles.buttonText}>
              {retryOnly
                ? `Retry not uploaded (${retryableCount})`
                : syncedCount > 0 ? 'Synchronise again' : 'Synchronise passbooks'}
            </Text>}
      </TouchableOpacity>
      <Text style={styles.warning}>Security: the Worker checks administrator permissions and each member's Cloudflare account. All members are uploaded. PINs are never uploaded as readable numbers. Members without a PIN cannot sign in until they set one and the next synchronisation has run.</Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flexGrow: 1, padding: 20, backgroundColor: '#f7faf7', gap: 16 },
  title: { fontSize: 23, fontWeight: '800', color: '#166534' },
  subtitle: { fontSize: 14, color: '#475569', lineHeight: 21 },
  card: { backgroundColor: '#fff', borderRadius: 12, padding: 16, gap: 10, elevation: 1 },
  label: { fontSize: 16, fontWeight: '700', color: '#14532d' },
  help: { color: '#64748b', fontSize: 12, lineHeight: 18 },
  group: { borderWidth: 1, borderColor: '#d1d5db', borderRadius: 9, padding: 12 },
  groupSelected: { borderColor: '#16a34a', backgroundColor: '#f0fdf4' },
  groupText: { color: '#1f2937', fontWeight: '700' },
  small: { color: '#64748b', fontSize: 12, marginTop: 3 },
  memberRow: { borderTopWidth: 1, borderTopColor: '#e5e7eb', paddingTop: 10, gap: 4 },
  pinRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 6 },
  pinInput: { flex: 1, borderWidth: 1, borderColor: '#cbd5e1', borderRadius: 9, paddingHorizontal: 12, paddingVertical: 10, fontSize: 15, color: '#0f172a', backgroundColor: '#fff' },
  smallButton: { backgroundColor: '#16a34a', borderRadius: 9, paddingHorizontal: 16, paddingVertical: 11, minWidth: 74, alignItems: 'center' },
  smallButtonText: { color: '#fff', fontWeight: '800' },
  done: { color: '#166534', fontWeight: '700', marginTop: 4 },
  status: { color: '#334155', lineHeight: 21 },
  note: { color: '#64748b' },
  button: { backgroundColor: '#b91c1c', borderRadius: 14, padding: 24, alignItems: 'center' },
  disabled: { opacity: 0.5 },
  buttonText: { color: '#fff', fontWeight: '900', fontSize: 22 },
  resultList: { borderTopWidth: 1, borderTopColor: '#e5e7eb', paddingTop: 8, gap: 6 },
  resultOk: { color: '#166534', fontWeight: '700' },
  resultFail: { color: '#b45309', lineHeight: 19 },
  warning: { color: '#92400e', backgroundColor: '#fffbeb', borderRadius: 9, padding: 12, lineHeight: 19, fontSize: 12 },
});
