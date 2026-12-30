import React, { useCallback, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  RefreshControl,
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
  describeError,
  getSupervisorPassbook,
  getSupervisorView,
  sendSupervisorAdvice,
  supervisorLogout,
  type SupervisorPassbook,
  type SupervisorViewData,
} from '../services/supervisorApi';
import BackButton from '../components/BackButton';

type Props = NativeStackScreenProps<RootStackParamList, 'SupervisorDashboard'>;

const money = (value: number | null | undefined) =>
  value === null || value === undefined ? '-' : `${Number(value).toLocaleString()} UGX`;
const count = (value: number | null | undefined, suffix = '') =>
  value === null || value === undefined ? '-' : `${value}${suffix}`;

function dateLabel(value: string): string {
  const day = value.slice(0, 10).split('-');
  return day.length === 3 ? `${day[2]}/${day[1]}/${day[0]}` : value;
}

function typeLabel(value: string): string {
  const text = String(value || '').replace(/_/g, ' ').trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// Loan colours: overdue = red, due within 30 days = yellow, running = green.
const STATUS_STYLE: Record<string, { text: string; color: string; bg: string }> = {
  overdue: { text: 'Overdue', color: '#b91c1c', bg: '#fef2f2' },
  due: { text: 'Due soon', color: '#a16207', bg: '#fefce8' },
  running: { text: 'Running', color: '#15803d', bg: '#ffffff' },
  none: { text: 'No loan', color: '#475569', bg: '#ffffff' },
};

function Row({ label, value, color }: { label: string; value: string; color?: string }) {
  return (
    <View style={styles.row}>
      <Text style={styles.rowLabel}>{label}</Text>
      <Text style={[styles.rowValue, color ? { color } : null]}>{value}</Text>
    </View>
  );
}

export default function SupervisorDashboardScreen({ navigation }: Props) {
  const [data, setData] = useState<SupervisorViewData | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [openMember, setOpenMember] = useState<string | null>(null);
  const [passbook, setPassbook] = useState<SupervisorPassbook | null>(null);
  const [passbookError, setPassbookError] = useState('');
  const [note, setNote] = useState('');
  const [sending, setSending] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await getSupervisorView());
      setError('');
    } catch (e) {
      setData(null);
      setError(describeError(e));
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      setLoading(true);
      load().finally(() => setLoading(false));
    }, [load]),
  );

  const signOut = async () => {
    await supervisorLogout().catch(() => undefined);
    navigation.replace('Welcome');
  };

  const toggleMember = async (memberNumber: string) => {
    if (openMember === memberNumber) {
      setOpenMember(null);
      return;
    }
    setOpenMember(memberNumber);
    setPassbook(null);
    setPassbookError('');
    try {
      setPassbook(await getSupervisorPassbook(memberNumber));
    } catch (e) {
      setPassbookError(describeError(e));
    }
  };

  const sendAdvice = async () => {
    const text = note.trim();
    if (!text || sending) return;
    setSending(true);
    try {
      await sendSupervisorAdvice(text);
      setNote('');
      await load();
      Alert.alert('Sent', 'Your advice was sent to the Chairman.');
    } catch (e) {
      Alert.alert('Not sent', describeError(e));
    } finally {
      setSending(false);
    }
  };

  if (loading && !data) {
    return (
      <SafeAreaView style={styles.center}>
        <ActivityIndicator color="#16a34a" />
      <BackButton /></SafeAreaView>
    );
  }

  if (!data) {
    return (
      <SafeAreaView style={styles.container}>
        <ScrollView contentContainerStyle={styles.content}>
          <Text style={styles.title}>Supervisor</Text>
          <Text style={styles.error}>{error || 'Nothing to show.'}</Text>
          <TouchableOpacity style={styles.primary} onPress={() => { setLoading(true); load().finally(() => setLoading(false)); }}>
            <Text style={styles.primaryText}>Try again</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.secondary} onPress={signOut}>
            <Text style={styles.secondaryText}>Sign out</Text>
          </TouchableOpacity>
        </ScrollView>
      </SafeAreaView>
    );
  }

  const a = data.aggregated;

  return (
    <SafeAreaView style={styles.container}>
      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              setRefreshing(true);
              load().finally(() => setRefreshing(false));
            }}
          />
        }
      >
        <Text style={styles.title}>{a.groupName}</Text>
        <Text style={styles.sub}>KYA {a.groupNumber} • View only{data.organisation ? ` • ${data.organisation}` : ''}</Text>

        <View style={styles.card}>
          <Row label="Active members" value={count(a.activeMembers)} />
          <Row label="Total group savings" value={money(a.totalGroupSavingsUgx)} />
          <Row label="Total loans outstanding" value={money(a.totalLoansOutstandingUgx)} />
          <Row label="Repayments this month" value={money(a.totalRepaymentsThisMonthUgx)} />
          <Row label="Total group funds" value={money(a.totalMoneyInBooksUgx)} />
          <Row label="Cash in box" value={money(a.cashInBoxUgx)} />
          <Row label="Meeting attendance" value={count(a.meetingAttendancePercent, '%')} />
          <Row label="Loans due (next 30 days)" value={count(a.loansDueCount)} color="#a16207" />
          <Row label="Loans overdue" value={count(a.loansOverdueCount)} color="#b91c1c" />
          <Text style={styles.small}>Group figures updated: {dateLabel(a.groupFiguresUpdatedAt)}</Text>
        </View>

        {data.members ? (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Members (tap for passbook)</Text>
            {data.members.map((member) => {
              const look = STATUS_STYLE[member.loanStatus ?? 'none'] ?? STATUS_STYLE.none;
              return (
              <View
                key={member.memberNumber}
                style={[styles.member, { backgroundColor: look.bg, borderLeftColor: look.color, borderLeftWidth: 4, paddingLeft: 8 }]}
              >
                <TouchableOpacity onPress={() => toggleMember(member.memberNumber)}>
                  <Text style={styles.memberName}>
                    {member.memberName} • {member.memberNumber}
                    {member.phone ? ` • ${member.phone}` : ''}
                  </Text>
                  <Text style={[styles.small, { color: look.color, fontWeight: '700' }]}>{look.text}</Text>
                  <Text style={[styles.small, member.loanStatus === 'overdue' ? { color: '#b91c1c', fontWeight: '700' } : null]}>
                    Savings {money(member.savingsUgx)} • Loan {money(member.loanBalanceUgx)}
                    {member.loanBalanceUgx > 0 ? ` • ${member.loanStatus === 'overdue' ? 'OVERDUE' : 'Due'} ${member.loanDueDate ? dateLabel(member.loanDueDate) : '-'}` : ''}
                  </Text>
                </TouchableOpacity>
                {openMember === member.memberNumber ? (
                  passbookError ? (
                    <Text style={styles.error}>{passbookError}</Text>
                  ) : passbook ? (
                    passbook.transactions.slice(0, 60).map((tx, index) => (
                      <Text key={`${tx.transactionDate}-${index}`} style={styles.tx}>
                        {dateLabel(String(tx.transactionDate))} • {typeLabel(tx.transactionType)} • {money(tx.amountUgx)}
                      </Text>
                    ))
                  ) : (
                    <ActivityIndicator color="#16a34a" />
                  )
                ) : null}
              </View>
              );
            })}
          </View>
        ) : null}

        <View style={styles.card}>
          <Text style={styles.cardTitle}>Advise Chairman</Text>
          <TextInput
            style={styles.input}
            value={note}
            onChangeText={setNote}
            multiline
            maxLength={1000}
            placeholder="Advise Chairman: ..."
          />
          <TouchableOpacity style={[styles.primary, (sending || !note.trim()) && styles.disabled]} disabled={sending || !note.trim()} onPress={sendAdvice}>
            <Text style={styles.primaryText}>Send advice</Text>
          </TouchableOpacity>
          {data.advice.map((item, index) => (
            <Text key={`${item.createdAt}-${index}`} style={styles.tx}>
              {dateLabel(item.createdAt)} • {item.note}
            </Text>
          ))}
        </View>

        <TouchableOpacity style={styles.secondary} onPress={signOut}>
          <Text style={styles.secondaryText}>Sign out</Text>
        </TouchableOpacity>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f8fafc' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: '#f8fafc' },
  content: { padding: 18, paddingBottom: 48 },
  title: { fontSize: 24, fontWeight: '800', color: '#0f172a' },
  sub: { color: '#64748b', marginTop: 2, marginBottom: 12, fontSize: 13 },
  error: { color: '#b91c1c', fontWeight: '700', marginVertical: 10, lineHeight: 20 },
  card: { backgroundColor: '#fff', borderColor: '#e2e8f0', borderWidth: 1, borderRadius: 12, padding: 12, marginBottom: 12 },
  cardTitle: { fontWeight: '800', color: '#0f172a', fontSize: 15, marginBottom: 8 },
  row: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 7, borderBottomColor: '#f1f5f9', borderBottomWidth: 1 },
  rowLabel: { color: '#475569', flex: 1, fontSize: 14 },
  rowValue: { color: '#0f172a', fontWeight: '700', fontSize: 14 },
  small: { color: '#94a3b8', fontSize: 11, marginTop: 6 },
  member: { paddingVertical: 8, borderTopColor: '#f1f5f9', borderTopWidth: 1 },
  memberName: { color: '#0f172a', fontWeight: '700', fontSize: 14 },
  tx: { color: '#334155', fontSize: 12, paddingVertical: 3 },
  input: { borderColor: '#cbd5e1', borderWidth: 1, borderRadius: 10, padding: 10, minHeight: 70, textAlignVertical: 'top', color: '#0f172a' },
  primary: { backgroundColor: '#16a34a', borderRadius: 12, paddingVertical: 13, marginTop: 10 },
  primaryText: { color: '#fff', textAlign: 'center', fontWeight: '800', fontSize: 15 },
  secondary: { backgroundColor: '#fff', borderColor: '#16a34a', borderWidth: 1.5, borderRadius: 12, paddingVertical: 13, marginTop: 8 },
  secondaryText: { color: '#166534', textAlign: 'center', fontWeight: '700', fontSize: 15 },
  disabled: { opacity: 0.5 },
});
