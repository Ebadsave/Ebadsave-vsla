import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator, Alert, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View,
} from 'react-native';
import * as SecureStore from 'expo-secure-store';
import {
  getAllGroups,
  buildRemotePassbookSyncPayload,
  listMembersForCloudActivation,
  verifyMemberPasscode,
  type CloudActivationMember,
  type GroupRecord,
} from '../database/database';
import { cloudflareRequest, CloudflareApiError } from '../services/cloudflareApi';
import { CLOUDFLARE_ENDPOINTS, CLOUDFLARE_STORAGE_KEYS } from '../config/cloudflare';

type SyncResponse = {
  ok?: boolean;
  membersSynced?: number;
  membersSkipped?: number;
  skippedMemberNumbers?: string[];
  error?: string;
  missingMemberNumbers?: string[];
};

type ActivationState = 'created' | 'exists';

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
    if (!selectedGroup) return;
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

  const runSync = async () => {
    if (!selectedGroup || syncing || activatingId !== null) return;
    setSyncing(true);
    setStatus('Checking administrator session and preparing a read-only snapshot…');
    try {
      await requireAdminSessionFor(selectedGroup);

      const snapshot = await buildRemotePassbookSyncPayload(selectedGroup.id);
      if (!snapshot.members.length) throw new Error('There are no active members to synchronise.');
      setStatus(`Uploading ${snapshot.members.length} member passbook snapshots…`);
      const result = await cloudflareRequest<SyncResponse>(CLOUDFLARE_ENDPOINTS.syncPassbook, {
        method: 'POST', authenticated: true,
        body: { groupSummary: snapshot.groupSummary, members: snapshot.members },
      });
      if (result.ok !== true) throw new Error(result.error || 'Cloudflare did not confirm the synchronisation.');

      const synced = result.membersSynced ?? 0;
      const skipped = result.skippedMemberNumbers ?? [];
      const skippedText = skipped.length
        ? `\n\n${skipped.length} member${skipped.length === 1 ? '' : 's'} without a cloud account ${skipped.length === 1 ? 'was' : 'were'} left out and will see nothing remotely until they get one:\n${skipped.join(', ')}`
        : '';
      const message = `${synced} member passbook${synced === 1 ? '' : 's'} uploaded to Cloudflare. The local SQLite ledger was not changed.${skippedText}`;
      setStatus(message);
      Alert.alert('Synchronisation complete', message);
    } catch (error) {
      let message = error instanceof Error ? error.message : 'Synchronisation failed.';
      if (error instanceof CloudflareApiError && error.status === 409 && error.message === 'no_member_has_cloud_account') {
        message = 'None of the members has a cloud account yet, so nothing was uploaded. Create a cloud account for at least one member with a PIN (list above), then synchronise again.';
      } else if (error instanceof CloudflareApiError && error.status === 403) {
        message = 'Cloudflare rejected this operation. Only an authenticated group administrator can synchronise passbooks.';
      }
      setStatus(message);
      Alert.alert('Synchronisation not completed', message);
    } finally { setSyncing(false); }
  };

  const withPin = members.filter((member) => member.has_pin);
  const withoutPin = members.filter((member) => !member.has_pin);
  const busy = syncing || activatingId !== null;

  return (
    <ScrollView contentContainerStyle={styles.container} keyboardShouldPersistTaps="handled">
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
          <Text style={styles.label}>Step 1 — Cloud accounts for members with a PIN</Text>
          <Text style={styles.help}>
            Only members who have a PIN can have a cloud account. Enter the member’s own PIN (the same one set in Add Members); it is checked against the PIN stored in this app before the account is created under the member’s existing number. Members without a PIN are not uploaded and see nothing remotely until they have one.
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
              <Text style={styles.help}>Not uploaded. Set a PIN in Add Members (Edit), then return here.</Text>
            </View>
          ) : null}
        </View>
      ) : null}

      <View style={styles.card}>
        <Text style={styles.label}>Step 2 — Synchronisation status</Text>
        <Text style={styles.status}>{status}</Text>
      </View>
      <TouchableOpacity disabled={!selectedGroup || busy || loading} onPress={() => void runSync()} style={[styles.button, (!selectedGroup || busy || loading) && styles.disabled]}>
        {syncing ? <ActivityIndicator color="#fff" /> : <Text style={styles.buttonText}>Synchronise passbooks</Text>}
      </TouchableOpacity>
      <Text style={styles.warning}>Security: the Worker checks administrator permissions and each member's Cloudflare account. Members without a cloud account are skipped and can see their passbook remotely only after they have an account and the next synchronisation has run.</Text>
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
  button: { backgroundColor: '#16a34a', borderRadius: 10, padding: 16, alignItems: 'center' },
  disabled: { opacity: 0.5 },
  buttonText: { color: '#fff', fontWeight: '800', fontSize: 16 },
  warning: { color: '#92400e', backgroundColor: '#fffbeb', borderRadius: 9, padding: 12, lineHeight: 19, fontSize: 12 },
});
