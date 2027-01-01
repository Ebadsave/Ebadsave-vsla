import React, { useCallback, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Modal, SafeAreaView, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import { getSavingsLoansOverview } from '../database/database';

type Props = { route?: { params?: { groupId?: number; currency?: string } } };
type Tab = 'Savings' | 'Loans' | 'Rotating Fund' | 'Insurance Funds';
const tabs: Tab[] = ['Savings', 'Loans', 'Rotating Fund', 'Insurance Funds'];
const money = (currency: string, amount: number) => `${currency || 'UGX'} ${Number(amount || 0).toLocaleString()}`;
const date = (value: string) => value ? String(value).slice(0, 10) : 'Date not recorded';

export default function SavingsLoansOverviewScreen({ route }: Props) {
  const groupId = Number(route?.params?.groupId || 0);
  const currency = route?.params?.currency || 'UGX';
  const [tab, setTab] = useState<Tab>('Savings');
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<any>(null);
  const navigation = useNavigation();
  const loadRequest = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++loadRequest.current;
    if (!groupId) { setLoading(false); return; }
    try {
      setLoading(true);
      const result = await getSavingsLoansOverview(groupId);
      if (requestId === loadRequest.current) setData(result);
    }
    catch (e) { console.error('Savings & Loans overview failed:', e); }
    finally { if (requestId === loadRequest.current) setLoading(false); }
  }, [groupId]);
  useFocusEffect(useCallback(() => { load(); return () => { loadRequest.current += 1; }; }, [load]));

  const members = data?.members || [];
  const savingsByMember = useMemo(() => {
    const map: Record<number, number> = {};
    (data?.savings || []).forEach((x: any) => { map[x.member_id] = (map[x.member_id] || 0) + Number(x.amount || 0); });
    return map;
  }, [data]);
  const totalSavings = (Object.values(savingsByMember) as number[]).reduce<number>((a, b) => a + b, 0);
  const loansByMember = useMemo(() => {
    const map: Record<number, any[]> = {};
    (data?.loans || []).forEach((x: any) => { (map[x.member_id] ||= []).push(x); });
    return map;
  }, [data]);
  const memberName = (id: number) => members.find((m: any) => Number(m.id) === Number(id))?.full_name || 'Member record';
  const memberNo = (id: number) => members.find((m: any) => Number(m.id) === Number(id))?.member_number || '';
  const isOverdue = (loan: any) => Number(loan.outstanding || 0) > 0.0001 && String(loan.due_date || '') < new Date().toISOString().slice(0, 10);

  const openMember = (member: any) => setSelected(member);
  const renderLine = (label: string, value: string, warning = false) => (
    <View style={styles.detailLine} key={label}><Text style={styles.muted}>{label}</Text><Text style={[styles.detailValue, warning && styles.warning]}>{value}</Text></View>
  );

  const renderSavings = () => {
    const sorted = [...members].sort((a: any, b: any) => (savingsByMember[b.id] || 0) - (savingsByMember[a.id] || 0));
    return <>
      <View style={styles.summary}><Text style={styles.summaryLabel}>Total group savings</Text><Text style={styles.summaryValue}>{money(currency, totalSavings)}</Text></View>
      {sorted.map((m: any, i: number) => <TouchableOpacity key={m.id} style={styles.memberRow} onPress={() => openMember(m)}>
        <View style={styles.rank}><Text style={styles.rankText}>{i + 1}</Text></View><View style={styles.memberInfo}><Text style={styles.memberName} numberOfLines={2}>{m.full_name}</Text><Text style={styles.muted} numberOfLines={1}>{m.member_number}</Text></View><Text style={styles.amount}>{money(currency, savingsByMember[m.id] || 0)}</Text>
      </TouchableOpacity>)}
    </>;
  };

  const renderLoans = () => {
    const categories = [
      { title: 'Overdue Loans', filter: (m: any) => (loansByMember[m.id] || []).some(isOverdue) },
      { title: 'Active Loans', filter: (m: any) => (loansByMember[m.id] || []).some((l: any) => Number(l.outstanding || 0) > 0.0001 && !isOverdue(l)) },
      { title: 'Cleared Loans', filter: (m: any) => (loansByMember[m.id] || []).length > 0 && (loansByMember[m.id] || []).every((l: any) => Number(l.outstanding || 0) <= 0.0001) },
      { title: 'No Loan', filter: (m: any) => !(loansByMember[m.id] || []).length },
    ];
    return categories.map(cat => {
      const rows = members.filter(cat.filter);
      return <View key={cat.title} style={styles.loanCategory}><View style={styles.categoryHeader}><Text style={styles.categoryTitle}>{cat.title}</Text><View style={styles.countPill}><Text style={styles.countText}>{rows.length}</Text></View></View>{rows.length === 0 ? <Text style={styles.emptyCategory}>No members in this category.</Text> : rows.map((m: any) => {
        const loans = loansByMember[m.id] || [];
        const outstanding = loans.reduce((sum: number, l: any) => sum + Math.max(0, Number(l.outstanding || 0)), 0);
        return <TouchableOpacity key={m.id} style={styles.memberRow} onPress={() => openMember(m)}><View style={styles.memberInfo}><Text style={styles.memberName} numberOfLines={2}>{m.full_name}</Text><Text style={styles.muted} numberOfLines={1}>{m.member_number} · {loans.length} loan(s)</Text></View><Text style={[styles.amount, loans.some(isOverdue) && styles.warning]} numberOfLines={2}>{money(currency, outstanding)}</Text></TouchableOpacity>;
      })}</View>;
    });
  };

  const renderRotating = () => {
    const pots = (data?.pots || []).filter((p: any) => String(p.payout_status || '').toUpperCase() === 'PAID');
    return <>
      <View style={styles.summary}><Text style={styles.summaryLabel}>Members who received / were selected for a fund</Text><Text style={styles.summaryValue}>{pots.length}</Text></View>
      {pots.map((p: any) => <TouchableOpacity key={p.id} style={styles.memberRow} onPress={() => openMember(members.find((m: any) => m.id === p.member_id) || { id: p.member_id, full_name: memberName(p.member_id), member_number: memberNo(p.member_id) })}>
        <View style={styles.memberInfo}><Text style={styles.memberName} numberOfLines={2}>{memberName(p.member_id)}</Text><Text style={styles.muted}>{date(p.selected_at)} · {String(p.payout_status || 'PENDING').toUpperCase()}</Text></View><Text style={styles.amount}>{money(currency, Number(p.base_pot || 0) + Number(p.topup_total || 0))}</Text>
      </TouchableOpacity>)}
      {!pots.length && <Text style={styles.empty}>No rotating-fund payouts are recorded yet.</Text>}
    </>;
  };

  const renderInsurance = () => {
    const rows = members.map((m: any) => {
      const tx = (data?.insurance || []).filter((x: any) => Number(x.member_id) === Number(m.id));
      const contributed = tx.filter((x: any) => x.transaction_type === 'insurance_contribution').reduce((s: number, x: any) => s + Number(x.amount || 0), 0);
      const benefited = tx.some((x: any) => x.transaction_type === 'insurance_benefit' || x.transaction_type === 'insurance_benefit_disbursed');
      return { ...m, contributed, benefited, count: tx.length };
    }).sort((a: any, b: any) => b.contributed - a.contributed);
    return <>
      <View style={styles.summary}><Text style={styles.summaryLabel}>Insurance funds currently recorded in the books</Text><Text style={styles.summaryValue}>{money(currency, data?.insuranceBalance || 0)}</Text></View>
      {rows.map((m: any) => <TouchableOpacity key={m.id} style={styles.memberRow} onPress={() => openMember(m)}><View style={styles.memberInfo}><Text style={styles.memberName} numberOfLines={2}>{m.full_name}</Text><Text style={styles.muted}>{m.benefited ? 'Benefited' : 'Not yet benefited'} · {m.count} record(s)</Text></View><Text style={styles.amount}>{money(currency, m.contributed)}</Text></TouchableOpacity>)}
    </>;
  };

  const renderMemberDetails = () => {
    if (!selected) return null;
    const id = selected.id;
    const memberSavings = (data?.savings || []).filter((x: any) => Number(x.member_id) === Number(id));
    const memberLoans = loansByMember[id] || [];
    const memberLoanTransactions = (data?.loanTransactions || []).filter((x: any) => Number(x.member_id) === Number(id));
    const memberInterest = (data?.loanInterest || []).filter((x: any) => Number(x.member_id) === Number(id));
    const memberInsurance = (data?.insurance || []).filter((x: any) => Number(x.member_id) === Number(id));
    const memberPots = (data?.pots || []).filter((x: any) => Number(x.member_id) === Number(id) && String(x.payout_status || '').toUpperCase() === 'PAID');
    const memberTopups = (data?.topups || []).filter((x: any) => Number(x.giver_member_id) === Number(id));
    const contributing = (data?.topups || []).filter((x: any) => memberPots.some((p: any) => p.id === x.pot_id));
    return <Modal visible transparent animationType="slide" onRequestClose={() => setSelected(null)}><View style={styles.modalShade}><View style={styles.modalCard}><View style={styles.modalHeader}><View><Text style={styles.modalTitle}>{selected.full_name}</Text><Text style={styles.muted}>{selected.member_number || ''}</Text></View><TouchableOpacity onPress={() => setSelected(null)}><Text style={styles.close}>Close</Text></TouchableOpacity></View><ScrollView>
      <Text style={styles.categoryTitle}>Savings history</Text>{memberSavings.length ? memberSavings.map((x: any) => renderLine(date(x.created_at), money(currency, x.amount))) : <Text style={styles.empty}>No savings transactions recorded.</Text>}
      <Text style={styles.categoryTitle}>Complete loan history</Text>{memberLoans.length ? memberLoans.map((l: any) => <View key={l.id} style={styles.historyCard}>{renderLine('Loan issued', money(currency, l.principal_amount))}{renderLine('Issue date', date(l.issue_date))}{renderLine('Due date', date(l.due_date), isOverdue(l))}{renderLine('Interest charged', money(currency, l.total_interest))}{renderLine('Total due', money(currency, l.total_due))}{renderLine('Repaid', money(currency, l.repaid))}{renderLine(isOverdue(l) ? 'OVERDUE BALANCE' : 'Outstanding balance', money(currency, Math.max(0, l.outstanding)), isOverdue(l))}{renderLine('Status', isOverdue(l) ? 'OVERDUE' : l.status)}</View>) : <Text style={styles.empty}>No loan history recorded.</Text>}
      {memberLoanTransactions.length > 0 && <><Text style={styles.categoryTitle}>Loan transaction history</Text>{memberLoanTransactions.map((x: any) => renderLine(`${x.transaction_type === 'loan_issued' ? 'Loan issued' : 'Repayment'} · ${date(x.created_at)}`, money(currency, x.amount)))}</>}
      {memberInterest.length > 0 && <><Text style={styles.categoryTitle}>Interest charged history</Text>{memberInterest.map((x: any, i: number) => renderLine(`${x.source} · ${date(x.charged_at)} · ${i + 1}`, money(currency, x.amount)))}</>}
      <Text style={styles.categoryTitle}>Rotating fund received</Text>{memberPots.length ? memberPots.map((p: any) => <View key={p.id} style={styles.historyCard}>{renderLine('Date', date(p.selected_at))}{renderLine('Fund amount', money(currency, Number(p.base_pot || 0) + Number(p.topup_total || 0)))}{renderLine('Payout status', p.payout_status || 'PENDING')}{contributing.filter((x: any) => x.pot_id === p.id).map((x: any) => renderLine(`Top-up from ${memberName(x.giver_member_id)} · ${date(x.created_at)}`, `${money(currency, x.amount)} · ${x.clearance_status}`, x.clearance_status !== 'CLEARED'))}</View>) : <Text style={styles.empty}>No rotating-fund payout recorded.</Text>}
      {memberTopups.length > 0 && <><Text style={styles.categoryTitle}>Top-ups contributed by this member</Text>{memberTopups.map((x: any) => <View key={x.id} style={styles.historyCard}>{renderLine(`For ${memberName(x.winner_member_id)} · ${date(x.created_at)}`, money(currency, x.amount))}{renderLine('Clearance', x.clearance_status, x.clearance_status !== 'CLEARED')}</View>)}</>}
      <Text style={styles.categoryTitle}>Insurance contribution history</Text>{memberInsurance.length ? memberInsurance.map((x: any) => renderLine(`${date(x.created_at)} · ${x.transaction_type === 'insurance_contribution' ? 'Contribution' : 'Benefit'}`, money(currency, x.amount))) : <Text style={styles.empty}>No insurance transactions recorded.</Text>}
      {renderLine('Cumulative contributions', money(currency, memberInsurance.filter((x: any) => x.transaction_type === 'insurance_contribution').reduce((s: number, x: any) => s + Number(x.amount || 0), 0)))}
      {renderLine('Benefit status', memberInsurance.some((x: any) => x.transaction_type === 'insurance_benefit' || x.transaction_type === 'insurance_benefit_disbursed') ? 'Benefited' : 'Not yet benefited')}
    </ScrollView></View></View></Modal>;
  };

  return <SafeAreaView style={styles.container}><View style={styles.header}><TouchableOpacity onPress={() => navigation.goBack()} style={{ paddingVertical: 8, alignSelf: 'flex-start' }}><Text style={styles.close}>‹ Back</Text></TouchableOpacity><Text style={styles.title}>Savings & Loans</Text><Text style={styles.subtitle}>Read-only group financial records</Text></View>
    <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.tabs}>{tabs.map(t => <TouchableOpacity key={t} onPress={() => setTab(t)} style={[styles.tab, tab === t && styles.activeTab]}><Text style={[styles.tabText, tab === t && styles.activeTabText]}>{t}</Text></TouchableOpacity>)}</ScrollView>
    {loading && !data ? <View style={styles.loading}><ActivityIndicator size="large" color="#16a34a" /></View> : <ScrollView contentContainerStyle={styles.content}>{tab === 'Savings' ? renderSavings() : tab === 'Loans' ? renderLoans() : tab === 'Rotating Fund' ? renderRotating() : renderInsurance()}</ScrollView>}
    {renderMemberDetails()}
  </SafeAreaView>;
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f8fafc' },
  header: { paddingHorizontal: 18, paddingTop: 10, paddingBottom: 16, backgroundColor: '#fff' },
  title: { color: '#15803d', fontSize: 25, fontWeight: '800', letterSpacing: -0.4 },
  subtitle: { color: '#64748b', marginTop: 4, fontSize: 14 },
  tabs: { flexGrow: 0, backgroundColor: '#fff', paddingHorizontal: 12, paddingBottom: 12 },
  tab: { paddingVertical: 11, paddingHorizontal: 15, borderRadius: 20, marginRight: 8, backgroundColor: '#f1f5f9' },
  activeTab: { backgroundColor: '#15803d' },
  tabText: { color: '#334155', fontWeight: '700', fontSize: 14 },
  activeTabText: { color: '#fff' },
  content: { paddingHorizontal: 14, paddingTop: 14, paddingBottom: 26 },
  summary: { backgroundColor: '#fff', borderRadius: 14, padding: 18, marginBottom: 14, borderWidth: 1, borderColor: '#e2e8f0' },
  summaryLabel: { color: '#64748b', fontWeight: '700', fontSize: 14 },
  summaryValue: { color: '#0f172a', fontSize: 25, fontWeight: '900', marginTop: 7, letterSpacing: -0.3 },
  memberRow: { backgroundColor: '#fff', paddingHorizontal: 14, paddingVertical: 15, minHeight: 70, borderRadius: 12, marginBottom: 9, flexDirection: 'row', alignItems: 'center', borderWidth: 1, borderColor: '#e2e8f0', gap: 10 },
  rank: { width: 32, height: 32, borderRadius: 16, backgroundColor: '#dcfce7', alignItems: 'center', justifyContent: 'center', marginRight: 2, flexShrink: 0 },
  rankText: { color: '#15803d', fontWeight: '900', fontSize: 14 },
  memberInfo: { flex: 1, minWidth: 0 },
  memberName: { color: '#0f172a', fontWeight: '800', fontSize: 14, lineHeight: 19 },
  muted: { color: '#64748b', fontSize: 12, marginTop: 4 },
  amount: { color: '#0f172a', fontWeight: '800', fontSize: 14, lineHeight: 19, textAlign: 'right', flexShrink: 0, maxWidth: '44%' },
  loanCategory: { backgroundColor: '#fff', borderRadius: 13, borderWidth: 1, borderColor: '#e2e8f0', padding: 11, marginBottom: 13 },
  categoryHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 3, paddingTop: 2, paddingBottom: 7 },
  categoryTitle: { color: '#15803d', fontSize: 16, fontWeight: '900', marginTop: 13, marginBottom: 8 },
  countPill: { minWidth: 30, height: 28, borderRadius: 14, paddingHorizontal: 9, backgroundColor: '#dcfce7', alignItems: 'center', justifyContent: 'center' },
  countText: { color: '#166534', fontWeight: '900', fontSize: 13 },
  emptyCategory: { color: '#64748b', fontSize: 13, paddingHorizontal: 4, paddingVertical: 12 },
  empty: { color: '#64748b', padding: 12, fontStyle: 'italic', fontSize: 13 },
  warning: { color: '#dc2626' },
  loading: { flex: 1, justifyContent: 'center', alignItems: 'center' },
  modalShade: { flex: 1, backgroundColor: 'rgba(15,23,42,0.45)', justifyContent: 'flex-end' },
  modalCard: { backgroundColor: '#fff', borderTopLeftRadius: 18, borderTopRightRadius: 18, padding: 18, height: '88%' },
  modalHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingBottom: 10 },
  modalTitle: { color: '#0f172a', fontSize: 20, fontWeight: '800' },
  close: { color: '#16a34a', fontWeight: '800', padding: 8 },
  detailLine: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: '#f1f5f9', gap: 12 },
  detailValue: { color: '#0f172a', fontWeight: '700', textAlign: 'right', flexShrink: 1 },
  historyCard: { borderWidth: 1, borderColor: '#e2e8f0', borderRadius: 10, paddingHorizontal: 10, paddingVertical: 4, marginBottom: 10 },
});
