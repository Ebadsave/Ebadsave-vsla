import React, { useCallback, useState } from 'react';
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
import type { NativeStackScreenProps } from '@react-navigation/native-stack';

import type { RootStackParamList } from '../../App';
import {
  getGroupProfitPerShare,
  getShareOutBox,
  getShareOutLosses,
  payMemberShareOut,
  startNewCycle,
  type ProfitPerShareMember,
  type ProfitPerShareSummary,
  type ShareOutBox,
  type ShareOutLoss,
} from '../database/database';

type Props = NativeStackScreenProps<RootStackParamList, 'ShareOutCalculation'>;
type Row = ProfitPerShareMember;

const POSTS = ['Chairperson', 'Vice Chair', 'Secretary', 'Treasurer', 'Money Counter', 'Key Keeper'];

const money = (currency: string, value: number): string =>
  `${currency} ${Math.round(Number(value) || 0).toLocaleString()}`;

/** YYYY-MM-DD -> DD/MM/YYYY */
const dateLabel = (iso: string | null): string => {
  const match = iso ? iso.match(/^(\d{4})-(\d{2})-(\d{2})$/) : null;
  return match ? `${match[3]}/${match[2]}/${match[1]}` : 'Not set';
};

export default function ShareOutCalculationScreen({ route, navigation }: Props) {
  const { groupId, executiveMemberId } = route.params;
  const [summary, setSummary] = useState<ProfitPerShareSummary | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [minShares, setMinShares] = useState('');
  const [leaving, setLeaving] = useState<Record<number, boolean>>({});
  const [leave, setLeave] = useState<Record<number, string>>({});
  const [elected, setElected] = useState<Record<string, number>>({});
  const [openPost, setOpenPost] = useState('');
  const [nextDate, setNextDate] = useState('');
  const [cashCounted, setCashCounted] = useState('');
  const [readmit, setReadmit] = useState<number[]>([]);
  const [losses, setLosses] = useState<ShareOutLoss[]>([]);
  const [box, setBox] = useState<ShareOutBox | null>(null);

  const load = useCallback(async () => {
    try {
      const loaded = await getGroupProfitPerShare(groupId);
      setSummary(loaded);
      setRows(loaded.members);
      setLosses(await getShareOutLosses(groupId));
      setBox(loaded.allocationLocked ? await getShareOutBox(groupId) : null);
    } catch (error) {
      Alert.alert('Unable to load share-out', error instanceof Error ? error.message : 'Please try again.');
    }
  }, [groupId]);

  useFocusEffect(useCallback(() => { void load(); }, [load]));

  const pay = async (row: Row, choice: { leaving: boolean; retainedShares: number; minRetainedShares: number }) => {
    setBusy(true);
    try {
      const result = await payMemberShareOut(groupId, row.memberId, executiveMemberId, pin, choice);
      Alert.alert('Payment recorded', `${row.memberName}: hand over ${money(summary?.currency ?? 'UGX', result.netPaid)}.`);
    } catch (error) {
      Alert.alert('Not paid', error instanceof Error ? error.message : 'Please try again.');
    } finally {
      await load();
      setBusy(false);
    }
  };

  if (!summary) {
    return <SafeAreaView style={styles.center}><ActivityIndicator size="large" color="#15803d" /></SafeAreaView>;
  }
  const c = summary.currency;
  const open = summary.isShareOutDay;

  const voted = summary.allocationLocked ? summary.minRetainedShares : Number(minShares || NaN);
  const allPaid = summary.allocationLocked && rows.length > 0 && rows.every((r) => !!r.paidAt);

  /** Shares this member will leave: what was typed, else the voted minimum (or all they can). */
  const sharesFor = (row: Row, available: number) => {
    if (leaving[row.memberId]) return 0;
    const most = summary.shareValue > 0 ? Math.max(0, Math.floor(available / summary.shareValue)) : 0;
    const typed = leave[row.memberId];
    return typed ? Number(typed) : Math.min(voted || 0, most);
  };

  const start = async () => {
    setBusy(true);
    try {
      const cycle = await startNewCycle(
        groupId, executiveMemberId, pin, elected, nextDate.trim(), cashCounted ? Number(cashCounted) : NaN, readmit,
      );
      Alert.alert(`Cycle ${cycle} started`, 'Close the app and log in again with the new executives.');
      navigation.goBack();
    } catch (error) {
      Alert.alert('New cycle not started', error instanceof Error ? error.message : 'Please try again.');
    } finally {
      setBusy(false);
    }
  };

  const confirmPay = (row: Row) => {
    if (!Number.isInteger(voted)) {
      Alert.alert('Shares to leave', 'First enter the number of shares the group voted to leave (0 if none).');
      return;
    }
    const gross = row.savings + row.profit;
    const deducted = Math.max(0, Math.min(gross, row.loanDue));
    const fined = Math.max(0, Math.min(gross - deducted, row.finesDue));
    const short = row.writtenOff > 0.5;
    const shares = short ? 0 : sharesFor(row, gross - deducted - fined);
    const kept = shares * summary.shareValue;
    const choice = { leaving: short || !!leaving[row.memberId], retainedShares: shares, minRetainedShares: voted };
    Alert.alert(
      `Pay ${row.memberName}?`,
      `Savings ${money(c, row.savings)}\n+ Profit ${money(c, row.profit)}\n- Loan ${money(c, deducted)}\n- Fines ${money(c, fined)}\n- ${shares} shares left ${money(c, kept)}\n= Pay ${money(c, gross - deducted - fined - kept)}\n${short ? `Written off as loss at share-out: ${money(c, row.writtenOff)}` : choice.leaving ? 'Member is LEAVING' : 'Member is CONTINUING'}\n\nThis cannot be undone.`,
      [{ text: 'Cancel', style: 'cancel' }, { text: 'Pay', onPress: () => { void pay(row, choice); } }],
    );
  };

  return (
    <SafeAreaView style={styles.safe}>
      <KeyboardAvoidingView style={styles.safe} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <View style={styles.header}>
            <Text style={styles.eyebrow}>SHARE-OUT · CYCLE {summary.cycleNumber}</Text>
            <Text style={styles.title}>Savings + profit - loan - fines - shares left</Text>
            <Text style={styles.subtitle}>Share-out date: {dateLabel(summary.shareOutDate)}</Text>
          </View>

          {open ? (
            <View style={styles.poolCard}>
              <Text style={styles.label}>Chairperson PIN (needed for each payment)</Text>
              <TextInput value={pin} onChangeText={setPin} keyboardType="number-pad" secureTextEntry maxLength={12} style={styles.input} />
              <Text style={[styles.label, { marginTop: 12 }]}>Shares each member leaves (majority vote)</Text>
              <TextInput value={summary.allocationLocked ? String(summary.minRetainedShares) : minShares} onChangeText={setMinShares} editable={!summary.allocationLocked} keyboardType="number-pad" style={styles.input} />
            </View>
          ) : (
            <View style={styles.warning}>
              <Text style={styles.warningTitle}>Payment locked</Text>
              <Text style={styles.warningText}>Figures are estimates. Payment opens on the share-out date set in Setup Rules.</Text>
            </View>
          )}

          <View style={styles.poolCard}>
            <Text style={styles.sectionTitle}>Share-out report</Text>
            <Text style={styles.smallText}>Profit to share: {money(c, Math.max(0, summary.totalProfit))}</Text>
            {!summary.allocationLocked ? <Text style={styles.smallText}>Loan principal lost (already taken off profit): {money(c, summary.loanLoss)}</Text> : null}
            {summary.lossExceedsProfit ? <Text style={styles.disabledNotice}>Losses are bigger than the profit. The group must agree how to cover the difference before anyone is paid.</Text> : null}
            {losses.map((l) => (
              <Text key={`${l.cycleNumber}-${l.memberName}`} style={styles.smallText}>Cycle {l.cycleNumber}: {l.memberName}, written off as loss {money(c, l.amount)}</Text>
            ))}
          </View>

          {rows.map((row) => {
            const gross = row.savings + row.profit;
            const deducted = row.paidAt ? row.loanDeducted : Math.max(0, Math.min(gross, row.loanDue));
            const fined = row.paidAt ? row.finesDeducted : Math.max(0, Math.min(gross - deducted, row.finesDue));
            const shares = row.paidAt ? row.retainedShares : sharesFor(row, gross - deducted - fined);
            const kept = row.paidAt ? row.retainedAmount : shares * summary.shareValue;
            const net = row.paidAt ? row.netPaid : gross - deducted - fined - kept;
            const short = row.writtenOff > 0.5;
            return (
              <View key={row.memberId} style={styles.memberCard}>
                <View style={styles.memberTop}>
                  <View style={styles.memberInfo}>
                    <Text style={styles.memberName}>{row.memberName}</Text>
                    <Text style={styles.memberNumber}>{row.memberNumber}</Text>
                  </View>
                  <Text style={styles.payout}>{money(c, net)}</Text>
                </View>
                <View style={styles.detailRow}><Text style={styles.detailLabel}>Savings</Text><Text style={styles.detailValue}>{money(c, row.savings)}</Text></View>
                <View style={styles.detailRow}><Text style={styles.detailLabel}>Profit</Text><Text style={styles.detailValue}>{money(c, row.profit)}</Text></View>
                <View style={styles.detailRow}><Text style={styles.detailLabel}>Loan deducted</Text><Text style={[styles.detailValue, deducted > 0 && styles.loanBalance]}>{money(c, deducted)}</Text></View>
                <View style={styles.detailRow}><Text style={styles.detailLabel}>Unpaid fines deducted</Text><Text style={[styles.detailValue, fined > 0 && styles.loanBalance]}>{money(c, fined)}</Text></View>
                <View style={styles.detailRow}><Text style={styles.detailLabel}>Shares left ({shares})</Text><Text style={styles.detailValue}>{money(c, kept)}</Text></View>
                {short ? <Text style={styles.disabledNotice}>Written off as loss at share-out: {money(c, row.writtenOff)}</Text> : null}
                {row.paidAt ? (
                  <Text style={styles.confirmTitle}>Paid on {dateLabel(row.paidAt.slice(0, 10))} · {short ? 'Not in next cycle unless the group agrees' : row.leaving ? 'Left' : 'Continuing'}</Text>
                ) : open ? (
                  <>
                    {short ? null : (
                    <TouchableOpacity style={styles.choice} onPress={() => setLeaving((v) => ({ ...v, [row.memberId]: !v[row.memberId] }))}>
                      <Text style={styles.choiceText}>{leaving[row.memberId] ? 'Leaving the group (tap to change)' : 'Continuing to next cycle (tap to change)'}</Text>
                    </TouchableOpacity>
                    )}
                    {!short && !leaving[row.memberId] ? (
                      <TextInput value={leave[row.memberId] ?? ''} onChangeText={(v) => setLeave((all) => ({ ...all, [row.memberId]: v.replace(/\D/g, '') }))} keyboardType="number-pad" placeholder="Shares to leave, if more than voted" style={[styles.input, { marginTop: 8 }]} />
                    ) : null}
                    <TouchableOpacity style={[styles.payButton, (busy || !pin) && styles.disabledButton]} disabled={busy || !pin} onPress={() => confirmPay(row)}>
                      <Text style={styles.calculateText}>Confirm share-out</Text>
                    </TouchableOpacity>
                  </>
                ) : null}
              </View>
            );
          })}

          {allPaid ? (
            <View style={styles.poolCard}>
              <Text style={styles.sectionTitle}>Start the new cycle</Text>
              <Text style={styles.smallText}>All executive terms end now. Choose the newly elected members.</Text>
              {box ? (
                <View>
                  <Text style={styles.confirmTitle}>Cash that stays in the box: {money(c, box.total)}</Text>
                  <Text style={styles.smallText}>Shares left: {money(c, box.sharesLeft)}</Text>
                  {box.topUps !== 0 ? <Text style={styles.smallText}>Top-up savings: {money(c, box.topUps)}</Text> : null}
                  <Text style={styles.smallText}>Insurance: {money(c, box.insurance)}</Text>
                  {box.other !== 0 ? <Text style={styles.smallText}>Other money not shared: {money(c, box.other)}</Text> : null}
                </View>
              ) : null}
              {rows.filter((r) => r.writtenOff > 0).map((r) => (
                <TouchableOpacity key={r.memberId} style={styles.choice} onPress={() => setReadmit((v) => v.includes(r.memberId) ? v.filter((id) => id !== r.memberId) : [...v, r.memberId])}>
                  <Text style={styles.choiceText}>{r.memberName}: {readmit.includes(r.memberId) ? 'group agreed to readmit' : 'not joining (tap if group agrees)'}</Text>
                </TouchableOpacity>
              ))}
              {POSTS.map((post) => (
                <View key={post}>
                  <TouchableOpacity style={styles.choice} onPress={() => setOpenPost(openPost === post ? '' : post)}>
                    <Text style={styles.choiceText}>{post}: {rows.find((r) => r.memberId === elected[post])?.memberName ?? 'choose'}</Text>
                  </TouchableOpacity>
                  {openPost === post ? rows.filter((r) => !r.leaving || readmit.includes(r.memberId)).map((r) => (
                    <TouchableOpacity key={r.memberId} style={styles.option} onPress={() => { setElected((v) => ({ ...v, [post]: r.memberId })); setOpenPost(''); }}>
                      <Text style={styles.detailValue}>{r.memberName}</Text>
                    </TouchableOpacity>
                  )) : null}
                </View>
              ))}
              <TextInput value={cashCounted} onChangeText={(v) => setCashCounted(v.replace(/[^\d]/g, ''))} keyboardType="number-pad" placeholder="Cash counted in the box now" style={[styles.input, { marginTop: 10 }]} />
              <TextInput value={nextDate} onChangeText={setNextDate} placeholder="Next share-out date YYYY-MM-DD" style={[styles.input, { marginTop: 10 }]} />
              <TouchableOpacity style={[styles.payButton, (busy || !pin) && styles.disabledButton]} disabled={busy || !pin} onPress={() => { void start(); }}>
                <Text style={styles.calculateText}>Start new cycle</Text>
              </TouchableOpacity>
            </View>
          ) : null}

          <TouchableOpacity onPress={() => navigation.goBack()} style={styles.backButton}><Text style={styles.backText}>Back</Text></TouchableOpacity>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  choice: { borderWidth: 1, borderColor: '#86efac', backgroundColor: '#f0fdf4', borderRadius: 9, padding: 11, marginTop: 10 },
  choiceText: { color: '#166534', fontSize: 13, fontWeight: '800' },
  option: { paddingVertical: 10, paddingHorizontal: 12, borderBottomWidth: 1, borderBottomColor: '#f1f5f9' },
  payButton: { backgroundColor: '#15803d', borderRadius: 9, alignItems: 'center', paddingVertical: 11, marginTop: 10 },
  safe: { flex: 1, backgroundColor: '#f5f7f5' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: '#f5f7f5' },
  loadingText: { color: '#64748b', marginTop: 10 },
  content: { padding: 16, paddingBottom: 38 },
  header: { backgroundColor: '#166534', padding: 18, borderRadius: 16, marginBottom: 14 },
  eyebrow: { color: '#dcfce7', fontSize: 10, fontWeight: '800', letterSpacing: 1 },
  title: { color: '#fff', fontSize: 22, fontWeight: '900', marginTop: 8 },
  groupNumber: { color: '#bbf7d0', fontSize: 13, fontWeight: '800', marginTop: 3 },
  subtitle: { color: '#f0fdf4', fontSize: 13, lineHeight: 19, marginTop: 9 },
  methodCard: { backgroundColor: '#fff', borderRadius: 12, borderWidth: 1, borderColor: '#d1fae5', padding: 14, marginBottom: 12 },
  methodLabel: { color: '#64748b', fontSize: 11, fontWeight: '700' },
  methodName: { color: '#166534', fontSize: 18, fontWeight: '900', marginTop: 4 },
  methodHelp: { color: '#475569', fontSize: 12, lineHeight: 17, marginTop: 5 },
  disabledNotice: { color: '#9a3412', backgroundColor: '#fff7ed', padding: 8, borderRadius: 7, marginTop: 8, fontSize: 12, fontWeight: '700' },
  warning: { backgroundColor: '#fffbeb', borderColor: '#fcd34d', borderWidth: 1, borderRadius: 12, padding: 13, marginBottom: 18 },
  warningTitle: { color: '#92400e', fontSize: 13, fontWeight: '900', marginBottom: 4 },
  warningText: { color: '#78350f', fontSize: 11, lineHeight: 17 },
  poolCard: { backgroundColor: '#fff', borderRadius: 14, borderWidth: 1, borderColor: '#e5e7eb', padding: 15, marginBottom: 20 },
  label: { color: '#334155', fontSize: 12, fontWeight: '800', marginBottom: 7 },
  input: { minHeight: 46, paddingHorizontal: 12, borderWidth: 1, borderColor: '#cbd5e1', borderRadius: 9, color: '#111827', fontSize: 14 },
  calculateButton: { backgroundColor: '#15803d', borderRadius: 10, alignItems: 'center', paddingVertical: 14, marginTop: 12 },
  calculateText: { color: '#fff', fontSize: 14, fontWeight: '900' },
  disabledButton: { opacity: 0.5 },
  poolResult: { backgroundColor: '#f0fdf4', borderWidth: 1, borderColor: '#bbf7d0', borderRadius: 10, padding: 12, marginTop: 12 },
  resultLabel: { color: '#166534', fontSize: 11, fontWeight: '700' },
  resultAmount: { color: '#14532d', fontSize: 23, fontWeight: '900', marginTop: 4 },
  smallText: { color: '#64748b', fontSize: 11, marginTop: 5 },
  memberHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  sectionTitle: { color: '#111827', fontSize: 16, fontWeight: '900', flex: 1, marginBottom: 10 },
  refreshButton: { backgroundColor: '#dcfce7', borderRadius: 8, paddingHorizontal: 10, paddingVertical: 7, marginBottom: 10 },
  refreshText: { color: '#166534', fontSize: 11, fontWeight: '800' },
  memberCard: { backgroundColor: '#fff', borderRadius: 12, padding: 13, borderWidth: 1, borderColor: '#e5e7eb', marginBottom: 10 },
  memberTop: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10, marginBottom: 7 },
  memberInfo: { flex: 1 },
  memberName: { color: '#111827', fontSize: 14, fontWeight: '900' },
  memberNumber: { color: '#64748b', fontSize: 11, marginTop: 3 },
  payout: { color: '#166534', fontSize: 17, fontWeight: '900', maxWidth: 145, textAlign: 'right' },
  detailRow: { flexDirection: 'row', justifyContent: 'space-between', gap: 10, borderTopWidth: 1, borderTopColor: '#f1f5f9', paddingTop: 7, marginTop: 6 },
  detailLabel: { color: '#64748b', fontSize: 11, flex: 1 },
  detailValue: { color: '#334155', fontSize: 11, fontWeight: '700', textAlign: 'right', flex: 1.2 },
  loanBalance: { color: '#b45309' },
  emptyCard: { backgroundColor: '#fff', borderRadius: 10, borderWidth: 1, borderColor: '#e5e7eb', padding: 15 },
  emptyText: { color: '#64748b', fontSize: 12 },
  confirmNotice: { backgroundColor: '#eff6ff', borderColor: '#bfdbfe', borderWidth: 1, borderRadius: 12, padding: 13, marginTop: 10 },
  confirmTitle: { color: '#1d4ed8', fontSize: 13, fontWeight: '900' },
  confirmText: { color: '#1e40af', fontSize: 11, lineHeight: 17, marginTop: 4 },
  backButton: { borderWidth: 1, borderColor: '#cbd5e1', borderRadius: 10, alignItems: 'center', paddingVertical: 13, marginTop: 13 },
  backText: { color: '#334155', fontSize: 14, fontWeight: '800' },
});
