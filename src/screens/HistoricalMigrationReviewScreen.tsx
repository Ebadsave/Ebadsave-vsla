import { cur } from '../utils/currency';
import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Platform,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import AsyncStorage from '@react-native-async-storage/async-storage';
// Same as PreAppAuthorization: check Admin PIN against local SQLite,
// NOT against Cloudflare. Admin's job is restore + confirm, but confirm
// is a local database job.
const sessionId = await createAppAccessSession(groupId);
await authorizeMemberForAppAccess(sessionId, adminMemberId, entered);

// Only after local Admin PIN passes:
const result = pendingAction === 'confirm'
  ? await confirmAllHistoricalRecords({
      group_id: groupId,
      admin_member_id: adminMemberId,
      cloudflareAdminVerified: true, // already verified locally as Admin
    })
  : { success: true };

import {
  getMembersByGroupId,
  getHistoricalMigrationImports,
  getHistoricalMigrationDrafts,
  confirmAllHistoricalRecords,
  type HistoricalMigrationDraft,
} from '../database/database';

type Props = {
  route: {
    params: {
      groupId: number;
      executiveMemberId: number;
      bookName?: string;
    };
  };
  navigation: {
    goBack: () => void;
    navigate: (screen: string, params: any) => void;
    reset: (state: { index: number; routes: Array<{ name: string }> }) => void;
  };
};

type Member = {
  id: number;
  full_name: string;
  member_number: string;
  role?: string | null;
  is_super_user?: number | null;
  assigned_roles?: string | null;
};

const formatDDMMYYYY = (iso: string) => {
  if (!iso || iso.length < 10) return iso;
  const parts = iso.slice(0, 10).split('-');
  return parts[2] + '-' + parts[1] + '-' + parts[0];
};

const formatTime = (iso: string) => {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
};

const isOverdue = (isoDate: string, amount: number) => {
  if (!isoDate || amount <= 0) return false;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return new Date(isoDate.slice(0, 10) + 'T00:00:00') < today;
};

const toAmount = (v: any) => {
  const n = Number(
    String(v === null || v === undefined ? 0 : v).replace(/,/g, '')
  );
  return isNaN(n) ? 0 : n;
};

const getImportId = (d: any) => {
  if (d.import_id) return Number(d.import_id);
  if (d.importId) return Number(d.importId);
  return 0;
};

const getAmountValue = (d: any) => toAmount(d.amount);

export default function HistoricalMigrationReviewScreen({
  route,
  navigation,
}: Props) {
  const { groupId, executiveMemberId, bookName } = route.params;

  const [loading, setLoading] = useState(true);
  const [members, setMembers] = useState<Member[]>([]);
  const [drafts, setDrafts] = useState<HistoricalMigrationDraft[]>([]);
  const [showPin, setShowPin] = useState(false);
  const [pinVisible, setPinVisible] = useState(false);
  const [pin, setPin] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [confirmedUntil, setConfirmedUntil] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<'confirm' | 'edit'>('confirm');

  const CONFIRM_KEY = 'hm_confirm_' + groupId;
  const TRUST_MINUTES = 2;

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const loadedMembers: any = await getMembersByGroupId(groupId);
      const loadedImports: any = await getHistoricalMigrationImports(groupId);
      // Resolve the actual Admin from this group's active members here.
      // Do not treat the executiveMemberId passed by Home as the Admin.
      const sorted = (loadedMembers as Member[]).slice().sort((a, b) => a.full_name.localeCompare(b.full_name));
      setMembers(sorted);
      let allDrafts: HistoricalMigrationDraft[] = [];
      for (let i = 0; i < loadedImports.length; i++) {
        const imp = loadedImports[i];
        const d = await getHistoricalMigrationDrafts(imp.id, groupId);
        allDrafts = allDrafts.concat(d);
      }
      setDrafts(allDrafts);
      const saved = await AsyncStorage.getItem(CONFIRM_KEY);
      if (saved) {
        const until = new Date(saved);
        if (until > new Date()) {
          setConfirmedUntil(saved);
        } else {
          await AsyncStorage.removeItem(CONFIRM_KEY);
          setConfirmedUntil(null);
        }
      } else {
        setConfirmedUntil(null);
      }
    } catch (e: any) {
      Alert.alert('Could not load', e && e.message ? e.message : 'Try again.');
    } finally {
      setLoading(false);
    }
  }, [groupId, CONFIRM_KEY]);

  useFocusEffect(useCallback(() => { void load(); }, [load]));

  // Clear the 2-minute trust banner automatically when it expires.
  useEffect(() => {
    if (!confirmedUntil) return;
    const ms = new Date(confirmedUntil).getTime() - Date.now();
    if (ms <= 0) {
      setConfirmedUntil(null);
      void AsyncStorage.removeItem(CONFIRM_KEY);
      return;
    }
    const timer = setTimeout(() => {
      setConfirmedUntil(null);
      void AsyncStorage.removeItem(CONFIRM_KEY);
    }, ms);
    return () => clearTimeout(timer);
  }, [confirmedUntil, CONFIRM_KEY]);

  const getLatestAmount = (memberId: number, category: string) => {
    const list = drafts.filter((d: any) => d.member_id === memberId && d.category === category);
    if (list.length === 0) return 0;
    let latestImportId = 0;
    for (let i = 0; i < list.length; i++) {
      const id = getImportId(list[i]);
      if (id > latestImportId) latestImportId = id;
    }
    let total = 0;
    for (let i = 0; i < list.length; i++) {
      if (getImportId(list[i]) === latestImportId) total += getAmountValue(list[i]);
    }
    return total;
  };

  const getMemberSummary = (memberId: number) => {
    const list: any = drafts.filter((d: any) => d.member_id === memberId);
    const savings = getLatestAmount(memberId, 'savings');
    const prev = getLatestAmount(memberId, 'previous_loan_balance');
    const curr = getLatestAmount(memberId, 'loan_issued');
    const fines = getLatestAmount(memberId, 'fine');
    const insurance = getLatestAmount(memberId, 'insurance');
    let paid = prev - curr;
    if (paid < 0) paid = 0;
    let loanDueDate = '';
    for (let i = 0; i < list.length; i++) {
      if (list[i].category === 'previous_loan_balance' && list[i].loan_due_date) {
        loanDueDate = list[i].loan_due_date;
      }
    }
    const overdue = isOverdue(loanDueDate, curr);
    return { savings, prev, curr, fines, insurance, paid, loanDueDate, overdue, count: list.length };
  };

  let totalSavings = 0;
  let totalPrev = 0;
  let totalCurr = 0;
  let totalFines = 0;
  let totalInsurance = 0;
  for (let i = 0; i < members.length; i++) {
    totalSavings += getLatestAmount(members[i].id, 'savings');
    totalPrev += getLatestAmount(members[i].id, 'previous_loan_balance');
    totalCurr += getLatestAmount(members[i].id, 'loan_issued');
    totalFines += getLatestAmount(members[i].id, 'fine');
    totalInsurance += getLatestAmount(members[i].id, 'insurance');
  }
  let totalPaid = totalPrev - totalCurr;
  if (totalPaid < 0) totalPaid = 0;

  const pendingCount = drafts.filter(
    (d: any) => d.status !== 'approved' && d.status !== 'rejected'
  ).length;

  const onConfirmPress = () => {
    if (pendingCount === 0) {
      Alert.alert('Nothing to confirm', 'All records are already on the group books.');
      return;
    }
    setPendingAction('confirm');
    setPin('');
    setPinVisible(false);
    setShowPin(true);
  };

  // Editing ALWAYS needs the admin PIN, even while records are confirmed.
  const onEditPress = () => {
    setPendingAction('edit');
    setPin('');
    setPinVisible(false);
    setShowPin(true);
  };

  const confirmWithPin = async () => {
    if (verifying) return;
    const entered = pin.trim();
    if (!/^[0-9]{6,12}$/.test(entered)) {
      Alert.alert('Invalid PIN', 'Enter the Admin 6–12 digit PIN.');
      return;
    }
    const admin = members.find((member) => {
      const roles = [member.role ?? '', ...(member.assigned_roles ?? '').split(',')]
        .map((role) => role.trim().toLowerCase());
      return Number(member.is_super_user ?? 0) === 1 ||
        roles.includes('admin') ||
        roles.includes('group admin') ||
        roles.includes('chairperson') ||
        roles.includes('chair');
    });
    const adminMemberId = admin?.id;
    if (!adminMemberId || !groupId) {
      Alert.alert('Cannot continue', 'No active group Admin was found among this group’s members. Check the Admin member record, then reopen Historical Records.');
      return;
    }
    setVerifying(true);
    try {
      // Reuse the administrator session created by Group administrator setup.
      // Only sign in again when there is no usable token for this group.
      const memberNumber = String(admin.member_number || '')
        .trim()
        .toUpperCase()
        .replace(/\s+/g, '');
      if (!memberNumber) {
        throw new Error('The Group Admin member number is missing from this group.');
      }

      const expectedGroupMatch = memberNumber.match(/^KYA(\d{4})\d{3}$/);
      if (!expectedGroupMatch) {
        throw new Error('The Group Admin member number is not in the expected KYA group format.');
      }
      const expectedCloudflareGroupId = `kya-${expectedGroupMatch[1]}`;
      let token = await SecureStore.getItemAsync('ebadsave_cloudflare_access_token');
      const savedCloudflareGroupId = await SecureStore.getItemAsync('ebadsave_cloudflare_group_id');

      const verifyAdminPin = async (accessToken: string) => {
        const response = await fetch(`${CLOUDFLARE_API}/v1/auth/admin/verify-pin`, {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({ pin: entered }),
        });
        const raw = await response.text();
        let data: any = {};
        try {
          data = raw ? JSON.parse(raw) : {};
        } catch {
          throw new Error('Invalid response during Admin PIN verification.');
        }
        if (!response.ok || data.ok !== true) {
          const error: any = new Error(
            data.message || data.error || 'Group Admin PIN verification failed.'
          );
          error.status = response.status;
          throw error;
        }
      };

      // Never use a token created for a different KYA group.
      if (token && savedCloudflareGroupId === expectedCloudflareGroupId) {
        try {
          await verifyAdminPin(token);
        } catch (error: any) {
          // An expired/unauthorized token can be replaced by signing in with
          // this group's administrator member number and the PIN just entered.
          if (error?.status !== 401 && error?.status !== 403) throw error;
          token = null;
        }
      } else {
        token = null;
      }

      if (!token) {
        const loginResponse = await fetch(`${CLOUDFLARE_API}/v1/auth/login`, {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ memberNumber, pin: entered }),
        });
        const loginRaw = await loginResponse.text();
        let login: any = {};
        try {
          login = loginRaw ? JSON.parse(loginRaw) : {};
        } catch {
          throw new Error('Invalid response from the administrator sign-in service.');
        }
        if (
          !loginResponse.ok ||
          login.ok === false ||
          typeof login.accessToken !== 'string' ||
          !login.accessToken
        ) {
          throw new Error(
            login.message || login.error ||
            'Group Admin sign-in failed. Check the administrator member number and PIN.'
          );
        }
        token = login.accessToken as string;
        await SecureStore.setItemAsync('ebadsave_cloudflare_access_token', token);
        await SecureStore.setItemAsync('ebadsave_cloudflare_group_id', expectedCloudflareGroupId);
        await verifyAdminPin(token);
      }

      const result: any = pendingAction === 'confirm'
        ? await confirmAllHistoricalRecords({ group_id: groupId, admin_member_id: adminMemberId, cloudflareAdminVerified: true })
        : { success: true };
      if (result.success === false) throw new Error(result.reason || 'Historical records could not be confirmed.');

      setShowPin(false);
      setPin('');
      setPinVisible(false);

      if (pendingAction === 'edit') {
        navigation.navigate('HistoricalMigration', { groupId, executiveMemberId, bookName });
        return;
      }

      // Match the existing pre-app authorization flow: persist the active
      // group, then replace the review/navigation stack with Home. This runs
      // only after confirmAllHistoricalRecords has completed successfully.
      await AsyncStorage.setItem('@ebadsave/activeGroupId', String(groupId));
      await AsyncStorage.removeItem('@ebadsave/serverVerified');
      navigation.reset({ index: 0, routes: [{ name: 'Home' }] });
    } catch (e: any) {
      Alert.alert('Failed', e?.message || String(e));
    } finally {
      setVerifying(false);
    }
  };

  if (loading) {
    return (
      <SafeAreaView style={styles.center}>
        <ActivityIndicator size="large" color="#16a34a" />
        <Text style={styles.help}>Loading summary...</Text>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safe}>
      <KeyboardAvoidingView style={styles.keyboardArea} behavior={Platform.OS === 'ios' ? 'padding' : 'height'} keyboardVerticalOffset={Platform.OS === 'ios' ? 12 : 0}>
        <ScrollView style={styles.scroll} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'} showsVerticalScrollIndicator={true}>
          <TouchableOpacity onPress={() => navigation.goBack()} style={styles.back}>
            <Text style={styles.backText}>‹ Back</Text>
          </TouchableOpacity>
          <View style={styles.header}>
            <Text style={styles.kicker}>EBADSAVE VSLA</Text>
            <Text style={styles.title}>Check All Records</Text>
            <Text style={styles.sub}>{bookName || 'Old Book'} - Summary of all members</Text>
          </View>
          {confirmedUntil ? (
            <View style={styles.confirmedBox}>
              <Text style={styles.confirmedText}>CONFIRMED - Trust rests until {formatTime(confirmedUntil)}</Text>
              <Text style={styles.help}>Trust lasts 2 minutes. New or edited records still need the Admin PIN.</Text>
            </View>
          ) : (
            <View style={styles.notice}>
              <Text style={styles.noticeText}>Not confirmed yet. Check all members, then Confirm with Admin / Executive PIN.</Text>
            </View>
          )}
          <View style={styles.summaryCard}>
            <Text style={styles.summaryTitle}>Group Totals - Latest Intake Only</Text>
            <View style={styles.detailRow}><Text style={styles.rowLabel}>Members</Text><Text style={styles.rowValue}>{members.length}</Text></View>
            <View style={styles.detailRow}><Text style={styles.rowLabel}>Total Savings</Text><Text style={styles.rowValue}>{cur()} {totalSavings.toLocaleString()}</Text></View>
            <View style={styles.detailRow}><Text style={styles.rowLabel}>Total Previous Loan</Text><Text style={styles.rowValue}>{cur()} {totalPrev.toLocaleString()}</Text></View>
            <View style={styles.detailRow}><Text style={styles.rowLabel}>Total Current Loan</Text><Text style={styles.rowValue}>{cur()} {totalCurr.toLocaleString()}</Text></View>
            <View style={styles.detailRow}><Text style={styles.rowLabel}>Total Paid</Text><Text style={styles.rowValue}>{cur()} {totalPaid.toLocaleString()}</Text></View>
            <View style={styles.detailRow}><Text style={styles.rowLabel}>Total Fines</Text><Text style={styles.rowValue}>{cur()} {totalFines.toLocaleString()}</Text></View>
            <View style={styles.detailRow}><Text style={styles.rowLabel}>Total Insurance</Text><Text style={styles.rowValue}>{cur()} {totalInsurance.toLocaleString()}</Text></View>
          </View>
          {members.map((m) => {
            const s = getMemberSummary(m.id);
            return (
              <View key={m.id} style={[styles.draftCard, s.overdue && styles.overdueCard]}>
                <View style={styles.detailRow}><Text style={styles.groupTitle}>{m.full_name}</Text>{s.overdue && <Text style={styles.overdueText}>OVERDUE</Text>}</View>
                <Text style={styles.groupCode}>{m.member_number} - {s.count} records</Text>
                <View style={styles.detailRow}><Text style={styles.rowLabel}>Savings</Text><Text style={styles.rowValue}>{cur()} {s.savings.toLocaleString()}</Text></View>
                <View style={styles.detailRow}><Text style={styles.rowLabel}>Previous Loan</Text><Text style={styles.rowValue}>{cur()} {s.prev.toLocaleString()}</Text></View>
                <View style={styles.detailRow}><Text style={styles.rowLabel}>Current Loan</Text><Text style={s.overdue ? styles.overdueText : styles.rowValue}>{cur()} {s.curr.toLocaleString()}</Text></View>
                {s.loanDueDate !== '' && (
                  <View style={styles.detailRow}><Text style={styles.rowLabel}>Loan Due Date</Text><Text style={s.overdue ? styles.overdueText : styles.rowValue}>{formatDDMMYYYY(s.loanDueDate)}</Text></View>
                )}
                <View style={styles.detailRow}><Text style={styles.rowLabel}>Amount Paid</Text><Text style={styles.rowValue}>{cur()} {s.paid.toLocaleString()}</Text></View>
                <View style={styles.detailRow}><Text style={styles.rowLabel}>Fines</Text><Text style={styles.rowValue}>{cur()} {s.fines.toLocaleString()}</Text></View>
                <View style={styles.detailRow}><Text style={styles.rowLabel}>Insurance</Text><Text style={styles.rowValue}>{cur()} {s.insurance.toLocaleString()}</Text></View>
                <View style={styles.row}>
                  <TouchableOpacity onPress={onEditPress} style={styles.smallButton}>
                    <Text style={styles.smallText}>Edit</Text>
                  </TouchableOpacity>
                </View>
              </View>
            );
          })}
          {!showPin ? (
            <TouchableOpacity onPress={onConfirmPress} style={[styles.primary, { backgroundColor: pendingCount === 0 ? '#94a3b8' : '#16a34a' }]}>
              <Text style={styles.primaryText}>{pendingCount === 0 ? 'ALL RECORDS CONFIRMED' : 'CONFIRM ' + pendingCount + ' RECORD(S)'}</Text>
            </TouchableOpacity>
          ) : (
            <View style={styles.pinCard}>
              <Text style={styles.pinTitle}>{pendingAction === 'edit' ? 'Admin PIN required to edit' : 'Admin PIN required to confirm'}</Text>
              <Text style={styles.label}>Admin PIN (6–12 digits)</Text>
              <View style={styles.pinInputRow}>
                <TextInput value={pin} onChangeText={(value) => setPin(value.replace(/[^0-9]/g, '').slice(0, 12))} style={styles.pinInput} placeholder="Enter Admin PIN" placeholderTextColor="#94a3b8" keyboardType="number-pad" secureTextEntry={!pinVisible} maxLength={12} editable={!verifying} autoCorrect={false} />
                <TouchableOpacity onPress={() => setPinVisible(!pinVisible)} style={styles.eyeButton} disabled={verifying}>
                  <Text style={styles.eyeText}>{pinVisible ? '🙈 Hide' : '👁 Show'}</Text>
                </TouchableOpacity>
              </View>
              <TouchableOpacity disabled={verifying} onPress={() => { void confirmWithPin(); }} style={[styles.primary, verifying && styles.disabled]}>
                {verifying ? <ActivityIndicator color="#ffffff" /> : <Text style={styles.primaryText}>{pendingAction === 'edit' ? 'UNLOCK EDITING' : 'CONFIRM WITH PIN'}</Text>}
              </TouchableOpacity>
              <TouchableOpacity disabled={verifying} onPress={() => { setShowPin(false); setPin(''); setPinVisible(false); }} style={styles.secondary}>
                <Text style={styles.secondaryText}>Cancel</Text>
              </TouchableOpacity>
            </View>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#f3f6f4' },
  keyboardArea: { flex: 1 },
  scroll: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  content: { flexGrow: 1, padding: 13, paddingBottom: 110 },
  back: { paddingVertical: 10 },
  backText: { color: '#166534', fontWeight: '500', fontSize: 13 },
  header: { backgroundColor: '#14532d', borderRadius: 16, padding: 17, marginBottom: 16 },
  kicker: { color: '#bbf7d0', fontSize: 10, fontWeight: '500' },
  title: { color: '#fff', fontSize: 19, fontWeight: '700', lineHeight: 25, marginTop: 7 },
  sub: { color: '#f0fdf4', fontSize: 12, lineHeight: 18, marginTop: 7 },
  label: { fontSize: 13, fontWeight: '600', color: '#334155', marginTop: 12, marginBottom: 8 },
  groupTitle: { flex: 1, fontSize: 17, fontWeight: '600', lineHeight: 23, color: '#111827' },
  groupCode: { fontSize: 12, fontWeight: '400', color: '#64748b', marginTop: 5 },
  detailRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', columnGap: 8, rowGap: 4, marginTop: 8 },
  rowLabel: { flex: 1, fontSize: 12, fontWeight: '500', color: '#334155' },
  rowValue: { fontSize: 12, fontWeight: '600', color: '#111827', textAlign: 'right', flexShrink: 0 },
  summaryCard: { backgroundColor: '#eff6ff', borderWidth: 1, borderColor: '#93c5fd', borderRadius: 10, padding: 13, marginTop: 14 },
  summaryTitle: { fontSize: 13, fontWeight: '700', color: '#1e3a8a', marginBottom: 5 },
  draftCard: { backgroundColor: '#fff', borderWidth: 1, borderColor: '#dbe4dc', borderRadius: 10, padding: 13, marginTop: 10 },
  overdueCard: { borderColor: '#dc2626', borderWidth: 1, backgroundColor: '#fef2f2' },
  overdueText: { fontSize: 12, fontWeight: '700', color: '#dc2626' },
  row: { flexDirection: 'row', gap: 8, marginTop: 12 },
  smallButton: { flex: 1, backgroundColor: '#dbeafe', padding: 12, borderRadius: 8, alignItems: 'center' },
  smallText: { color: '#1d4ed8', fontWeight: '600', fontSize: 12 },
  primary: { minHeight: 52, backgroundColor: '#16a34a', borderRadius: 11, alignItems: 'center', justifyContent: 'center', marginTop: 16, paddingHorizontal: 14, paddingVertical: 12 },
  primaryText: { color: '#fff', fontSize: 13, fontWeight: '700', textAlign: 'center' },
  secondary: { minHeight: 46, padding: 12, alignItems: 'center', justifyContent: 'center', marginTop: 5 },
  secondaryText: { color: '#475569', fontWeight: '600', fontSize: 14 },
  notice: { backgroundColor: '#fef3c7', borderColor: '#f59e0b', borderWidth: 1, borderRadius: 10, padding: 12, marginBottom: 10 },
  noticeText: { color: '#92400e', fontSize: 12, lineHeight: 18 },
  confirmedBox: { backgroundColor: '#f0fdf4', borderColor: '#86efac', borderWidth: 1, borderRadius: 10, padding: 12, marginBottom: 10 },
  confirmedText: { fontSize: 12, fontWeight: '700', color: '#166534', lineHeight: 18 },
  help: { fontSize: 12, color: '#64748b', lineHeight: 18, marginTop: 8 },
  pinCard: { backgroundColor: '#fff', borderWidth: 1, borderColor: '#86efac', borderRadius: 12, padding: 14, marginTop: 16, marginBottom: 20 },
  pinTitle: { fontSize: 16, fontWeight: '700', color: '#14532d' },
  pinInputRow: { flexDirection: 'row', alignItems: 'center', borderWidth: 1, borderColor: '#cbd5e1', borderRadius: 10, backgroundColor: '#fff', minHeight: 52 },
  pinInput: { flex: 1, minWidth: 0, minHeight: 50, paddingHorizontal: 12, fontSize: 17, color: '#111827', letterSpacing: 3 },
  eyeButton: { paddingHorizontal: 12, paddingVertical: 13, borderLeftWidth: 1, borderLeftColor: '#e2e8f0' },
  eyeText: { fontSize: 12, fontWeight: '700', color: '#166534' },
  disabled: { opacity: 0.55 },
});
