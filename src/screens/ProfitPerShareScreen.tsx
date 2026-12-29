import React, { useCallback, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';

import type { RootStackParamList } from '../../App';
import { getGroupProfitPerShare, type ProfitPerShareSummary } from '../database/database';
import BackButton from '../components/BackButton';

type Props = NativeStackScreenProps<RootStackParamList, 'ProfitPerShare'>;

const money = (currency: string, value: number): string =>
  `${currency} ${Math.round(Number(value) || 0).toLocaleString()}`;

const moneyWithTwoDecimals = (currency: string, value: number): string =>
  `${currency} ${Number(value || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** YYYY-MM-DD -> DD/MM/YYYY */
const dateLabel = (iso: string | null): string => {
  const match = iso ? iso.match(/^(\d{4})-(\d{2})-(\d{2})$/) : null;
  return match ? `${match[3]}/${match[2]}/${match[1]}` : 'Not set';
};

export default function ProfitPerShareScreen({ route, navigation }: Props) {
  const { groupId } = route.params;
  const [loading, setLoading] = useState(true);
  const [summary, setSummary] = useState<ProfitPerShareSummary | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setSummary(await getGroupProfitPerShare(groupId));
    } catch (error) {
      Alert.alert('Unable to calculate profit', error instanceof Error ? error.message : 'Please try again.');
    } finally {
      setLoading(false);
    }
  }, [groupId]);

  useFocusEffect(useCallback(() => { void load(); }, [load]));

  if (loading && !summary) {
    return (
      <SafeAreaView style={styles.center}>
        <ActivityIndicator size="large" color="#15803d" />
        <Text style={styles.muted}>Calculating profit per share…</Text>
      <BackButton /></SafeAreaView>
    );
  }
  if (!summary) {
    return (
      <SafeAreaView style={styles.center}>
        <Text style={styles.muted}>Profit per share could not be calculated.</Text>
        <TouchableOpacity style={styles.button} onPress={() => void load()}><Text style={styles.buttonText}>Try again</Text></TouchableOpacity>
      </SafeAreaView>
    );
  }

  const c = summary.currency;
  const loss = summary.totalProfit < 0;

  return (
    <SafeAreaView style={styles.safe}>
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.header}>
          <Text style={styles.eyebrow}>PROFIT PER SHARE</Text>
          <Text style={styles.title}>{moneyWithTwoDecimals(c, summary.profitPerShare)} per share</Text>
          <Text style={styles.subtitle}>1 share = {money(c, summary.shareValue)} · Share-out day: {dateLabel(summary.shareOutDate)}</Text>
        </View>

        <View style={[styles.notice, summary.isShareOutDay ? styles.noticeGreen : styles.noticeAmber]}>
          <Text style={styles.noticeTitle}>{summary.allocationLocked ? 'Allocation locked: payments have started' : summary.isShareOutDay ? 'Share-out day: profit is payable' : 'Estimate only: do not pay out yet'}</Text>
          <Text style={styles.noticeText}>
            {summary.isShareOutDay
              ? 'Pay each member from the Share-out screen: savings plus profit, less loan, fines and shares left.'
              : 'Each member’s profit is allocated and visible, but remains locked until the share-out date. Figures change as interest, fines and expenses are recorded.'}
          </Text>
        </View>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>Group totals</Text>
          {!summary.allocationLocked ? (
            <>
              <Line label="Fund balance (cash in box + loans out)" value={money(c, summary.fundBalance)} />
              <Line label="− Total savings" value={money(c, summary.totalSavings)} />
              {summary.externalBorrowed > 0 ? <Line label="− Borrowed money to repay" value={money(c, summary.externalBorrowed)} /> : null}
            </>
          ) : null}
          {!summary.allocationLocked && summary.recoveredAtShareOut > 0 ? (
            <Line label="+ Fines recovered at share-out" value={money(c, summary.recoveredAtShareOut)} />
          ) : null}
          {!summary.allocationLocked && summary.loanLoss > 0 ? (
            <Line label="− Unpaid loans written off" value={money(c, summary.loanLoss)} />
          ) : null}
          <Line label="Total profit" value={money(c, summary.totalProfit)} strong danger={loss} />
          <Line label="Total shares" value={summary.totalShares.toLocaleString()} strong />
          <Line label="Profit per share" value={moneyWithTwoDecimals(c, summary.profitPerShare)} strong />
          {loss ? <Text style={styles.lossText}>The group has a net loss, so no profit is shared. Members still receive their savings.</Text> : null}
          {summary.totalShares === 0 ? <Text style={styles.lossText}>No member shares are recorded yet.</Text> : null}
        </View>

        <Text style={styles.sectionTitle}>Member allocations ({summary.members.length})</Text>
        <View style={styles.table}>
          <View style={[styles.tr, styles.thRow]}>
            <Text style={[styles.th, styles.colName]}>Member</Text>
            <Text style={[styles.th, styles.colNum]}>Shares</Text>
            <Text style={[styles.th, styles.colNum]}>Profit</Text>
          </View>
          {summary.members.map((m) => (
            <View key={m.memberId} style={styles.tr}>
              <View style={styles.colName}>
                <Text style={styles.name}>{m.memberName}</Text>
                <Text style={styles.sub}>{m.memberNumber} · Savings + allocated profit {money(c, m.savingsPlusProfit)}</Text>
                <Text style={styles.sub}>
                  {m.paidAt
                    ? `Paid ${money(c, m.netPaid)}`
                    : `Less loan and fines ${money(c, m.loanDue + m.finesDue)} · Takes ${money(c, Math.max(0, m.savingsPlusProfit - m.loanDue - m.finesDue))}`}
                </Text>
              </View>
              <Text style={[styles.td, styles.colNum]}>{m.shares.toLocaleString()}{m.sharesEstimated ? '*' : ''}</Text>
              <Text style={[styles.td, styles.colNum, styles.profit]}>{money(c, m.profit)}</Text>
            </View>
          ))}
          {summary.members.length === 0 ? <Text style={styles.empty}>No active members.</Text> : null}
        </View>
        <Text style={styles.footnote}>Shares = savings ÷ share value. Member profits add up exactly to the total profit. Running loans are not counted as losses before share-out day. Allocation method: {summary.methodology === 'equal' ? 'equal to everyone' : summary.methodology === 'hybrid' ? 'half by shares, half by loan interest paid' : 'by shares'}.</Text>

        <TouchableOpacity style={styles.button} onPress={() => void load()}><Text style={styles.buttonText}>Recalculate</Text></TouchableOpacity>
        <TouchableOpacity style={styles.back} onPress={() => navigation.goBack()}><Text style={styles.backText}>Back</Text></TouchableOpacity>
      </ScrollView>
    </SafeAreaView>
  );
}

function Line({ label, value, strong, danger }: { label: string; value: string; strong?: boolean; danger?: boolean }) {
  return (
    <View style={styles.line}>
      <Text style={[styles.lineLabel, strong && styles.bold]}>{label}</Text>
      <Text style={[styles.lineValue, strong && styles.bold, danger && styles.danger]}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#f5f7f5' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: '#f5f7f5', padding: 24 },
  muted: { color: '#64748b', marginTop: 10 },
  content: { padding: 16, paddingBottom: 38 },
  header: { backgroundColor: '#166534', padding: 18, borderRadius: 16, marginBottom: 12 },
  eyebrow: { color: '#dcfce7', fontSize: 10, fontWeight: '800', letterSpacing: 1 },
  title: { color: '#fff', fontSize: 24, fontWeight: '900', marginTop: 8 },
  subtitle: { color: '#bbf7d0', fontSize: 12, marginTop: 6 },
  notice: { borderRadius: 12, borderWidth: 1, padding: 13, marginBottom: 12 },
  noticeGreen: { backgroundColor: '#f0fdf4', borderColor: '#86efac' },
  noticeAmber: { backgroundColor: '#fffbeb', borderColor: '#fcd34d' },
  noticeTitle: { color: '#14532d', fontSize: 13, fontWeight: '900' },
  noticeText: { color: '#475569', fontSize: 12, lineHeight: 17, marginTop: 4 },
  card: { backgroundColor: '#fff', borderRadius: 14, borderWidth: 1, borderColor: '#e5e7eb', padding: 14, marginBottom: 16 },
  cardTitle: { color: '#111827', fontSize: 15, fontWeight: '900', marginBottom: 6 },
  line: { flexDirection: 'row', justifyContent: 'space-between', gap: 10, borderTopWidth: 1, borderTopColor: '#f1f5f9', paddingVertical: 8 },
  lineLabel: { color: '#475569', fontSize: 12, flex: 1 },
  lineValue: { color: '#111827', fontSize: 12, fontWeight: '700', textAlign: 'right' },
  bold: { fontWeight: '900', color: '#111827' },
  danger: { color: '#b91c1c' },
  lossText: { color: '#9a3412', fontSize: 11, marginTop: 8 },
  sectionTitle: { color: '#111827', fontSize: 16, fontWeight: '900', marginBottom: 8 },
  table: { backgroundColor: '#fff', borderRadius: 12, borderWidth: 1, borderColor: '#e5e7eb', overflow: 'hidden' },
  tr: { flexDirection: 'row', alignItems: 'center', paddingVertical: 10, paddingHorizontal: 12, borderTopWidth: 1, borderTopColor: '#f1f5f9', gap: 8 },
  thRow: { backgroundColor: '#f0fdf4', borderTopWidth: 0 },
  th: { color: '#166534', fontSize: 11, fontWeight: '900' },
  td: { color: '#334155', fontSize: 12, fontWeight: '700' },
  colName: { flex: 1 },
  colNum: { width: 92, textAlign: 'right' },
  name: { color: '#111827', fontSize: 13, fontWeight: '800' },
  sub: { color: '#64748b', fontSize: 10, marginTop: 2 },
  profit: { color: '#166534', fontWeight: '900' },
  empty: { color: '#64748b', fontSize: 12, padding: 14 },
  footnote: { color: '#64748b', fontSize: 10, marginTop: 8, lineHeight: 15 },
  button: { backgroundColor: '#15803d', borderRadius: 10, alignItems: 'center', paddingVertical: 14, marginTop: 16 },
  buttonText: { color: '#fff', fontSize: 14, fontWeight: '900' },
  back: { borderWidth: 1, borderColor: '#cbd5e1', borderRadius: 10, alignItems: 'center', paddingVertical: 13, marginTop: 10 },
  backText: { color: '#334155', fontSize: 14, fontWeight: '800' },
});
