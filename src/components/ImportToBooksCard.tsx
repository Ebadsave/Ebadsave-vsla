import React, { useCallback, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Modal,
  Platform,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useFocusEffect } from '@react-navigation/native';

import {
  confirmAllHistoricalRecords,
  getHistoricalMigrationDrafts,
  getHistoricalMigrationImports,
  getMembersByGroupId,
} from '../database/database';

type Props = {
  groupId: number;
  executiveMemberId?: number;
  navigation: any;
};

type FailedRecord = {
  id: number;
  memberName: string;
  memberNumber: string;
  category: string;
  amount: number;
  date: string;
  reason: string;
};

const REASONS: Record<string, string> = {
  not_chairperson: 'This member is not the Chairperson.',
  no_pin: 'The Chairperson has not set a PIN.',
  invalid_passcode: 'Enter a valid 6–12 digit Chairperson PIN.',
  incorrect_passcode: 'Incorrect Chairperson PIN.',
  locked: 'Too many failed attempts. Try again after the lockout period.',
  member_not_found: 'Chairperson member was not found.',
  member_inactive: 'The Chairperson account is not active.',
  wrong_group: 'The Chairperson does not belong to this group.',
};

const toAmount = (v: unknown) => {
  const n = Number(String(v === null || v === undefined ? 0 : v).replace(/,/g, ''));
  return Number.isNaN(n) ? 0 : n;
};

const ddmmyyyy = (iso: string) => {
  if (!iso || iso.length < 10) return iso || '';
  const p = iso.slice(0, 10).split('-');
  return `${p[2]}-${p[1]}-${p[0]}`;
};

const MAX_SHOWN = 20;

/**
 * "Import to Books": moves every reviewed historical draft into the real
 * ledger (the only path the Home screen reads) after Chairperson PIN
 * approval, then opens Home automatically.
 *
 * Records that fail are tagged with their # number (the draft's HASH id) so
 * they can be found and corrected, then imported again.
 */
export default function ImportToBooksCard({ groupId, executiveMemberId, navigation }: Props) {
  const [pending, setPending] = useState(0);
  const [failed, setFailed] = useState<FailedRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState(false);
  const [pin, setPin] = useState('');
  const [showPin, setShowPin] = useState(false);
  const [busy, setBusy] = useState(false);

  const goHome = useCallback(() => {
    // Home is the root of the stack after authorization, so this returns to it
    // and Home reloads its totals for this group on focus.
    navigation.navigate('Home', { groupId });
  }, [navigation, groupId]);

  const openMigration = useCallback(() => {
    navigation.navigate('HistoricalMigration', {
      groupId,
      executiveMemberId: executiveMemberId ?? 0,
    });
  }, [navigation, groupId, executiveMemberId]);

  const loadPending = useCallback(async (): Promise<{ pending: number; failed: FailedRecord[] }> => {
    setLoading(true);
    try {
      const [imports, members]: [any[], any[]] = await Promise.all([
        getHistoricalMigrationImports(groupId),
        getMembersByGroupId(groupId),
      ]);
      const byId = new Map<number, any>();
      for (const m of members) byId.set(Number(m.id), m);

      let count = 0;
      const bad: FailedRecord[] = [];
      for (const imp of imports) {
        const drafts: any[] = await getHistoricalMigrationDrafts(imp.id, groupId);
        for (const d of drafts) {
          if (d.status === 'approved' || d.status === 'rejected') continue;
          count += 1;
          if (d.status === 'needs_correction' || (d.validation_error && String(d.validation_error).trim())) {
            const m = byId.get(Number(d.member_id));
            bad.push({
              id: Number(d.id),
              memberName: m?.full_name || d.member_name || 'Group record',
              memberNumber: m?.member_number || d.member_number || '',
              category: String(d.category || '').replace(/_/g, ' '),
              amount: toAmount(d.amount),
              date: String(d.transaction_date || ''),
              reason: String(d.validation_error || 'Needs correction.'),
            });
          }
        }
      }
      bad.sort((a, b) => a.id - b.id);
      setPending(count);
      setFailed(bad);
      return { pending: count, failed: bad };
    } catch (error) {
      console.warn('Could not read pending historical records:', error);
      return { pending: 0, failed: [] };
    } finally {
      setLoading(false);
    }
  }, [groupId]);

  useFocusEffect(
    useCallback(() => {
      void loadPending();
    }, [loadPending]),
  );

  const closeModal = () => {
    if (busy) return;
    setOpen(false);
    setPin('');
    setShowPin(false);
  };

  const approveAndImport = async () => {
    if (busy) return;
    const entered = pin.trim();
    if (!/^[0-9]{6,12}$/.test(entered)) {
      Alert.alert('Invalid PIN', 'Enter the Chairperson 6–12 digit PIN.');
      return;
    }

    setBusy(true);
    try {
      const members: any[] = await getMembersByGroupId(groupId);
      const chairperson = members.find((member) => {
        const roles = [member.role ?? '', ...(member.assigned_roles ?? '').split(',')]
          .map((role: string) =>
            role.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' '),
          );
        return roles.includes('chairperson') || roles.includes('chairman') || roles.includes('chair');
      });

      if (!chairperson) {
        Alert.alert(
          'Chairperson not found',
          'No active Chairperson member was found in this group. Check the member role, then try again.',
        );
        return;
      }

      const result: any = await confirmAllHistoricalRecords({
        group_id: groupId,
        chairperson_member_id: Number(chairperson.id),
        pin: entered,
      });

      if (result?.success === false) {
        Alert.alert(
          'Not approved',
          REASONS[result.reason] || result.reason || 'Chairperson authorization failed.',
        );
        return;
      }

      const imported = Number(result?.approved_drafts ?? 0);
      const failures: Array<{ hash: number; reason: string }> = result?.failed_records ?? [];

      setOpen(false);
      setPin('');
      setShowPin(false);
      await loadPending();

      if (failures.length > 0) {
        // Stay here: the failed records are now tagged with # below.
        const tags = failures.slice(0, 6).map((f) => `#${f.hash}`).join(', ');
        Alert.alert(
          `${imported} imported, ${failures.length} failed`,
          `Failed records are tagged: ${tags}${failures.length > 6 ? ', …' : ''}\n\n` +
            'Correct them in Historical Ledger Migration, then import again.',
          imported > 0
            ? [
                { text: 'Stay here', style: 'cancel' },
                { text: 'Go to Home', onPress: goHome },
              ]
            : [{ text: 'OK' }],
        );
        return;
      }

      goHome();
    } catch (error: any) {
      Alert.alert('Import failed', error?.message || String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={styles.card}>
      <Text style={styles.title}>📥 Import to Books</Text>

      {loading ? (
        <ActivityIndicator color="#166534" style={{ marginVertical: 8 }} />
      ) : pending > 0 ? (
        <Text style={styles.text}>
          {pending} record{pending === 1 ? '' : 's'} waiting
          {failed.length > 0 ? ` (${failed.length} need correction)` : ''}. They do not
          appear on the Home screen until the Chairperson approves the import.
        </Text>
      ) : (
        <Text style={styles.text}>
          Nothing is waiting. All reviewed records are already on the group books.
        </Text>
      )}

      {failed.length > 0 && (
        <View style={styles.failBox}>
          <Text style={styles.failTitle}># Records to correct ({failed.length})</Text>
          {failed.slice(0, MAX_SHOWN).map((f) => (
            <View key={f.id} style={styles.failRow}>
              <Text style={styles.failTag}>#{f.id}</Text>
              <View style={{ flex: 1 }}>
                <Text style={styles.failName}>
                  {f.memberName}
                  {f.memberNumber ? ` · ${f.memberNumber}` : ''}
                </Text>
                <Text style={styles.failMeta}>
                  {f.category} · {ddmmyyyy(f.date)} · {f.amount.toLocaleString()}
                </Text>
                <Text style={styles.failReason}>{f.reason}</Text>
              </View>
            </View>
          ))}
          {failed.length > MAX_SHOWN && (
            <Text style={styles.failMeta}>…and {failed.length - MAX_SHOWN} more</Text>
          )}
          <TouchableOpacity style={styles.fixButton} onPress={openMigration}>
            <Text style={styles.fixButtonText}>CORRECT # RECORDS IN HISTORICAL MIGRATION</Text>
          </TouchableOpacity>
        </View>
      )}

      <TouchableOpacity
        style={[styles.button, pending === 0 && !loading && styles.buttonGrey]}
        onPress={() => (pending > 0 ? setOpen(true) : goHome())}
        disabled={loading}
        activeOpacity={0.85}
      >
        <Text style={styles.buttonText}>
          {pending > 0 ? `IMPORT ${pending} RECORD(S) · CHAIRPERSON APPROVAL` : 'GO TO HOME'}
        </Text>
      </TouchableOpacity>

      <Modal visible={open} transparent animationType="fade" onRequestClose={closeModal}>
        <KeyboardAvoidingView
          style={styles.shade}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        >
          <View style={styles.modal}>
            <Text style={styles.modalTitle}>Chairperson approval</Text>
            <Text style={styles.text}>
              Enter the Chairperson PIN to save {pending} record(s) to the group
              books. You will then be taken to the Home screen.
            </Text>

            <View style={styles.pinRow}>
              <TextInput
                value={pin}
                onChangeText={(v) => setPin(v.replace(/[^0-9]/g, '').slice(0, 12))}
                style={styles.pinInput}
                placeholder="Chairperson PIN (6–12 digits)"
                placeholderTextColor="#94a3b8"
                keyboardType="number-pad"
                secureTextEntry={!showPin}
                maxLength={12}
                editable={!busy}
                autoCorrect={false}
              />
              <TouchableOpacity
                onPress={() => setShowPin(!showPin)}
                disabled={busy}
                style={styles.eye}
              >
                <Text style={styles.eyeText}>{showPin ? 'Hide' : 'Show'}</Text>
              </TouchableOpacity>
            </View>

            <TouchableOpacity
              style={[styles.button, busy && styles.disabled]}
              onPress={() => void approveAndImport()}
              disabled={busy}
            >
              {busy ? (
                <ActivityIndicator color="#fff" />
              ) : (
                <Text style={styles.buttonText}>APPROVE & IMPORT</Text>
              )}
            </TouchableOpacity>

            <TouchableOpacity style={styles.cancel} onPress={closeModal} disabled={busy}>
              <Text style={styles.cancelText}>Cancel</Text>
            </TouchableOpacity>
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: '#f0fdf4',
    borderWidth: 2,
    borderColor: '#16a34a',
    borderRadius: 14,
    padding: 14,
    marginBottom: 14,
  },
  title: { fontSize: 17, fontWeight: '900', color: '#14532d' },
  text: { fontSize: 13, color: '#334155', lineHeight: 19, marginTop: 6 },
  failBox: {
    backgroundColor: '#fef2f2',
    borderWidth: 1,
    borderColor: '#dc2626',
    borderRadius: 10,
    padding: 10,
    marginTop: 12,
  },
  failTitle: { fontSize: 14, fontWeight: '900', color: '#b91c1c', marginBottom: 4 },
  failRow: {
    flexDirection: 'row',
    gap: 8,
    paddingVertical: 8,
    borderTopWidth: 1,
    borderTopColor: '#fecaca',
  },
  failTag: {
    minWidth: 52,
    height: 26,
    lineHeight: 26,
    textAlign: 'center',
    backgroundColor: '#dc2626',
    color: '#fff',
    fontSize: 12,
    fontWeight: '900',
    borderRadius: 6,
    overflow: 'hidden',
    paddingHorizontal: 6,
  },
  failName: { fontSize: 13, fontWeight: '800', color: '#111827' },
  failMeta: { fontSize: 11, color: '#64748b', marginTop: 2 },
  failReason: { fontSize: 11, color: '#b91c1c', marginTop: 3, lineHeight: 16 },
  fixButton: {
    minHeight: 44,
    backgroundColor: '#b91c1c',
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 10,
    paddingVertical: 10,
    marginTop: 10,
  },
  fixButtonText: { color: '#fff', fontSize: 12, fontWeight: '900', textAlign: 'center' },
  button: {
    minHeight: 52,
    backgroundColor: '#16a34a',
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
    paddingVertical: 12,
    marginTop: 12,
  },
  buttonGrey: { backgroundColor: '#64748b' },
  buttonText: { color: '#fff', fontSize: 14, fontWeight: '900', textAlign: 'center' },
  disabled: { opacity: 0.6 },
  shade: {
    flex: 1,
    backgroundColor: 'rgba(15,23,42,.6)',
    justifyContent: 'center',
    padding: 16,
  },
  modal: { backgroundColor: '#fff', borderRadius: 18, padding: 18 },
  modalTitle: { fontSize: 20, fontWeight: '900', color: '#111827' },
  pinRow: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#cbd5e1',
    borderRadius: 10,
    marginTop: 12,
    minHeight: 50,
  },
  pinInput: {
    flex: 1,
    minWidth: 0,
    minHeight: 48,
    paddingHorizontal: 12,
    fontSize: 16,
    color: '#111827',
    letterSpacing: 2,
  },
  eye: {
    paddingHorizontal: 12,
    paddingVertical: 13,
    borderLeftWidth: 1,
    borderLeftColor: '#e2e8f0',
  },
  eyeText: { fontSize: 12, fontWeight: '800', color: '#166534' },
  cancel: { alignItems: 'center', padding: 12, marginTop: 4 },
  cancelText: { color: '#475569', fontWeight: '700' },
});
