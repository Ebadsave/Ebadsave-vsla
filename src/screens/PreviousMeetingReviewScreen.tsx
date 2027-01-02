import React, { useCallback, useEffect, useState } from 'react';
import { Alert, SafeAreaView, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View, ActivityIndicator } from 'react-native';
import { NativeStackScreenProps } from '@react-navigation/native-stack';
import { cur } from '../utils/currency';
import { RootStackParamList } from '../../App';
import { approveMeetingSummary, correctPreviousMeetingFinancialTransaction, getMeetingSummary, getPreviousMeetingFinancialTransactions, PreviousMeetingFinancialTransaction } from '../database/database';

type Props = NativeStackScreenProps<RootStackParamList, 'PreviousMeetingReview'>;
type Draft = { amount: string; reason: string };
const money = (n: number) => `${cur()} ${Number(n || 0).toLocaleString('en-US')}`;
const label = (s: string) => String(s || 'Transaction').replace(/[_-]/g, ' ').toUpperCase();

export default function PreviousMeetingReviewScreen({ route, navigation }: Props) {
  const { meetingId, executiveMemberId } = route.params;
  const readOnly = (route.params as { readOnly?: boolean }).readOnly === true;
  const [items, setItems] = useState<PreviousMeetingFinancialTransaction[]>([]);
  const [drafts, setDrafts] = useState<Record<number, Draft>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState<number | null>(null);
  const [approved, setApproved] = useState(false);
  const [editable, setEditable] = useState(false);
  const [approving, setApproving] = useState(false);

  const load = useCallback(async () => {
    try {
      setLoading(true);
      const [rows, summary] = await Promise.all([getPreviousMeetingFinancialTransactions(meetingId), getMeetingSummary(meetingId)]);
      setApproved(summary?.summary_approved === 1);
      setEditable(summary?.previous_meeting_editable === 1);
      setItems(rows);
      setDrafts(Object.fromEntries(rows.map(row => [row.id, { amount: String(Math.abs(Number(row.amount))), reason: '' }])));
    } catch (e) { Alert.alert('Unable to load meeting', e instanceof Error ? e.message : 'Please try again.'); }
    finally { setLoading(false); }
  }, [meetingId]);
  useEffect(() => { void load(); }, [load]);

  const save = (item: PreviousMeetingFinancialTransaction) => {
    const draft = drafts[item.id];
    const amount = Number(String(draft?.amount ?? '').replace(/,/g, '').trim());
    if (!Number.isFinite(amount) || amount < 0) { Alert.alert('Invalid amount', 'Enter a valid amount of zero or greater.'); return; }
    if (!draft?.reason.trim()) { Alert.alert('Reason required', 'Explain why this transaction is being corrected.'); return; }
    Alert.alert('Confirm correction', `Change ${money(Math.abs(item.amount))} to ${money(amount)}? The original transaction will remain in the audit history.`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Save correction', onPress: async () => {
        try { setSaving(item.id); await correctPreviousMeetingFinancialTransaction(item.id, amount, executiveMemberId, draft.reason.trim()); await load(); Alert.alert('Saved', 'The correction has been recorded.'); }
        catch (e) { Alert.alert('Correction failed', e instanceof Error ? e.message : 'The correction could not be saved.'); }
        finally { setSaving(null); }
      } },
    ]);
  };

  const approve = () => Alert.alert('Approve previous meeting?', 'The meeting will lock when the new meeting starts.', [
    { text: 'Cancel', style: 'cancel' },
    { text: 'Approve', onPress: async () => {
      try { setApproving(true); await approveMeetingSummary(meetingId, executiveMemberId); await load(); Alert.alert('Approved', 'You can now start the new meeting.'); }
      catch (e) { Alert.alert('Approval failed', e instanceof Error ? e.message : 'Could not approve meeting.'); }
      finally { setApproving(false); }
    } },
  ]);

  if (loading) return <SafeAreaView style={styles.container}><ActivityIndicator size="large" color="#16a34a" /></SafeAreaView>;
  const locked = !editable;
  return <SafeAreaView style={styles.container}><ScrollView contentContainerStyle={styles.content}>
    <Text style={styles.title}>Previous Meeting Records</Text>
    <Text style={styles.note}>Review all recorded financial transactions. Corrections preserve the original transaction and audit history.</Text>
    {locked ? <Text style={styles.locked}>This meeting is locked. Editing is unavailable.</Text>
      : readOnly ? <Text style={styles.open}>View only. Use Read & Edit to correct errors.</Text>
      : <Text style={styles.open}>Editing is open until the new meeting starts.</Text>}
    {items.length === 0 ? <Text style={styles.empty}>No financial transactions were recorded for this meeting. You can still review and approve the meeting summary.</Text> : null}
    {items.map(item => {
      const draft = drafts[item.id] || { amount: String(Math.abs(item.amount)), reason: '' };
      const unavailable = locked || item.reversed === 1 || ['cycle_payout','profit_payout','cycle_retained','loss_written_off','loss_written_off_interest','social_fund_distributed','social_moved_to_profit'].includes(item.transaction_type);
      return <View key={item.id} style={styles.card}>
        <Text style={styles.member}>{item.member_name || 'Group transaction'}{item.member_number ? ` · ${item.member_number}` : ''}</Text>
        <Text style={styles.category}>{label(item.transaction_type)} · {label(item.account_type)}</Text>
        <Text style={styles.original}>{item.reason}</Text><Text style={styles.original}>Recorded amount: {money(Math.abs(item.amount))}</Text>
        {item.reversed === 1 ? <Text style={styles.unavailable}>Already reversed; retained for audit.</Text> : readOnly ? null : <>
          <Text style={styles.label}>Correct amount</Text>
          <TextInput style={styles.input} value={draft.amount} editable={!unavailable && saving !== item.id} keyboardType="decimal-pad" onChangeText={value => setDrafts(prev => ({ ...prev, [item.id]: { ...draft, amount: value } }))} />
          <Text style={styles.label}>Reason for correction (required)</Text>
          <TextInput style={[styles.input, styles.reason]} value={draft.reason} editable={!unavailable && saving !== item.id} multiline placeholder="Explain the correction" onChangeText={value => setDrafts(prev => ({ ...prev, [item.id]: { ...draft, reason: value } }))} />
          <TouchableOpacity style={[styles.button, unavailable && styles.disabled]} disabled={unavailable || saving === item.id} onPress={() => save(item)}>{saving === item.id ? <ActivityIndicator color="#fff" /> : <Text style={styles.buttonText}>Save correction</Text>}</TouchableOpacity>
          {unavailable && !locked ? <Text style={styles.unavailable}>This protected transaction cannot be edited here.</Text> : null}
        </>}
      </View>;
    })}
    {!locked && !approved ? <TouchableOpacity style={[styles.approve, approving && styles.disabled]} disabled={approving} onPress={approve}>{approving ? <ActivityIndicator color="#fff" /> : <Text style={styles.buttonText}>Approve Previous Meeting</Text>}</TouchableOpacity> : null}
    <TouchableOpacity style={styles.back} onPress={() => navigation.goBack()}><Text style={styles.backText}>Back to meeting</Text></TouchableOpacity>
  </ScrollView></SafeAreaView>;
}
const styles = StyleSheet.create({ container:{flex:1,backgroundColor:'#f4f7f5'},content:{padding:16,paddingBottom:32},title:{fontSize:22,fontWeight:'800',color:'#123b25',marginBottom:8},note:{color:'#46564c',lineHeight:20,marginBottom:14},locked:{color:'#991b1b',backgroundColor:'#fee2e2',padding:12,borderRadius:8,marginBottom:12,fontWeight:'700'},open:{color:'#166534',backgroundColor:'#dcfce7',padding:12,borderRadius:8,marginBottom:12,fontWeight:'700'},empty:{backgroundColor:'#fff',color:'#475569',padding:16,borderRadius:10,lineHeight:21},card:{backgroundColor:'#fff',borderRadius:12,padding:14,marginBottom:12,borderWidth:1,borderColor:'#dce7df'},member:{fontSize:16,fontWeight:'800',color:'#14291c'},category:{color:'#15803d',fontSize:12,fontWeight:'800',marginTop:5},original:{color:'#475569',marginTop:8},label:{color:'#263b2d',fontWeight:'700',marginTop:8,marginBottom:5},input:{borderWidth:1,borderColor:'#cbd5d1',borderRadius:8,paddingHorizontal:11,paddingVertical:10,color:'#111827',backgroundColor:'#fff',fontSize:16},reason:{minHeight:72,textAlignVertical:'top'},button:{backgroundColor:'#16a34a',padding:13,borderRadius:8,alignItems:'center',marginTop:12},approve:{backgroundColor:'#166534',padding:15,borderRadius:9,alignItems:'center',marginTop:10},disabled:{backgroundColor:'#94a3b8'},buttonText:{color:'#fff',fontWeight:'800'},unavailable:{color:'#991b1b',fontSize:12,marginTop:8},back:{alignItems:'center',padding:14},backText:{color:'#166534',fontWeight:'800'} });
