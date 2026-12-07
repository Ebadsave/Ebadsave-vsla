import React, { useCallback, useState } from 'react';
import {
  Alert, FlatList, SafeAreaView, StyleSheet, Text, TextInput, TouchableOpacity, View,
} from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { cur } from '../utils/currency';
import {
  addManualFundEntry, deleteManualFundEntry, getFundBreakdown, getHistoricalGroupTotals,
  getManualFundEntries, type FundBreakdown, type ManualFundCategory, type ManualFundEntry,
} from '../database/historicalTotals';

type Props = {
  route: { params: { groupId: number; executiveMemberId?: number; meetingId?: number } };
  navigation: { goBack: () => void };
};

const CATEGORIES: Array<{ key: ManualFundCategory; label: string; help: string }> = [
  { key: 'cash_in_box_count', label: 'Cash counted in box', help: 'Counted at the first meeting. A new count replaces the old one. This is the Cash in Box.' },
  { key: 'other_income', label: 'Other income', help: 'Income that is not in the old book. Added to Fund Balance.' },
  { key: 'expenditure', label: 'Expenditure', help: 'Money spent. Subtracted in Fund Balance (it is not taken off the Cash in Box).' },
  { key: 'used_box', label: 'Used box / other box', help: 'Recorded for information only. Not part of Fund Balance.' },
];

const n = (v: number | null) => (v === null ? 'PENDING' : `${cur()} ${v.toLocaleString()}`);

export default function ManualFundEntriesScreen({ route, navigation }: Props) {
  const { groupId, executiveMemberId, meetingId } = route.params;
  const [entries, setEntries] = useState<ManualFundEntry[]>([]);
  const [breakdown, setBreakdown] = useState<FundBreakdown | null>(null);
  const [oldBookConfirmed, setOldBookConfirmed] = useState(true);
  const [category, setCategory] = useState<ManualFundCategory>('cash_in_box_count');
  const [title, setTitle] = useState('');
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      const [list, hist] = await Promise.all([getManualFundEntries(groupId), getHistoricalGroupTotals(groupId)]);
      setEntries(list);
      setOldBookConfirmed(hist.allConfirmed || hist.records === 0);
      setBreakdown(await getFundBreakdown(groupId, hist));
    } catch (e: any) {
      Alert.alert('Could not load', e?.message || 'Try again.');
    }
  }, [groupId]);

  useFocusEffect(useCallback(() => { void load(); }, [load]));

  const save = async () => {
    if (saving) return;
    setSaving(true);
    try {
      await addManualFundEntry({
        group_id: groupId, title, amount: Number(amount.replace(/,/g, '')), category, note,
        created_by_member_id: executiveMemberId ?? null, meeting_id: meetingId ?? null,
      });
      setTitle(''); setAmount(''); setNote('');
      await load();
    } catch (e: any) {
      Alert.alert('Not saved', e?.message || 'Check the entry and try again.');
    } finally {
      setSaving(false);
    }
  };

  const remove = (e: ManualFundEntry) => {
    Alert.alert('Delete entry?', `${e.title} - ${e.amount.toLocaleString()}`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete', style: 'destructive', onPress: async () => { await deleteManualFundEntry(groupId, e.id); await load(); } },
    ]);
  };

  const header = (
    <View>
      <TouchableOpacity onPress={navigation.goBack}><Text style={s.back}>‹ Back</Text></TouchableOpacity>
      <Text style={s.title}>Enter Other Funds Manually</Text>
      <Text style={s.help}>For money that is NOT in the old book. Nothing here is calculated from savings or loans.</Text>

      {breakdown && (
        <View style={s.card}>
          <Text style={s.cardTitle}>Fund Balance breakdown {breakdown.loanFundPending || !oldBookConfirmed ? '(PENDING)' : ''}</Text>
          {!oldBookConfirmed ? (
            <Text style={s.small}>Old-book records are not all confirmed yet, so loan, insurance and fines below are CONFIRMED amounts only. Home shows PENDING until everything is confirmed.</Text>
          ) : null}
          <Row l="Cash in Box (Loan Fund)" v={n(breakdown.cashInBox)} bold />
          <Row l="+ Current Loan" v={n(breakdown.currentLoan)} />
          <Row l="+ External Loan" v={n(breakdown.externalLoan)} />
          <Row l="+ Income" v={n(breakdown.income)} />
          <Row l="+ Fines" v={n(breakdown.finesFund)} />
          <Row l="- Expenditure" v={n(breakdown.expenditure)} />
          <Row l="= Fund Balance" v={n(breakdown.fundBalance)} bold />
          <Row l="Insurance Fund (separate)" v={n(breakdown.insuranceFund)} />
          <Text style={s.small}>Fund Balance = Cash in Box + Current Loan + External Loan + Income + Fines - Expenditure. Insurance stays separate. Used box (info only): {n(breakdown.usedBox)}</Text>
        </View>
      )}

      <View style={s.card}>
        <Text style={s.cardTitle}>New entry</Text>
        <View style={s.chips}>
          {CATEGORIES.map((c) => (
            <TouchableOpacity key={c.key} onPress={() => setCategory(c.key)} style={[s.chip, category === c.key && s.chipOn]}>
              <Text style={[s.chipText, category === c.key && s.chipTextOn]}>{c.label}</Text>
            </TouchableOpacity>
          ))}
        </View>
        <Text style={s.small}>{CATEGORIES.find((c) => c.key === category)?.help}</Text>
        <TextInput style={s.input} placeholder="Title (e.g. Fundraiser, Stationery)" value={title} onChangeText={setTitle} />
        <TextInput style={s.input} placeholder="Amount" keyboardType="number-pad" value={amount} onChangeText={(v) => setAmount(v.replace(/[^0-9]/g, ''))} />
        <TextInput style={s.input} placeholder="Note (optional)" value={note} onChangeText={setNote} />
        <TouchableOpacity style={[s.save, saving && { opacity: 0.55 }]} onPress={() => { void save(); }} disabled={saving}>
          <Text style={s.saveText}>SAVE ENTRY</Text>
        </TouchableOpacity>
      </View>
      <Text style={s.cardTitle}>Entries</Text>
    </View>
  );

  return (
    <SafeAreaView style={s.safe}>
      <FlatList
        data={entries}
        keyExtractor={(e) => String(e.id)}
        ListHeaderComponent={header}
        ListEmptyComponent={<Text style={s.help}>No manual entries yet.</Text>}
        contentContainerStyle={{ padding: 14, paddingBottom: 60 }}
        renderItem={({ item }) => (
          <View style={s.entry}>
            <View style={{ flex: 1 }}>
              <Text style={s.entryTitle}>{item.title}</Text>
              <Text style={s.small}>{CATEGORIES.find((c) => c.key === item.category)?.label} · {item.created_at.slice(0, 10)}</Text>
            </View>
            <Text style={s.entryAmt}>{cur()} {item.amount.toLocaleString()}</Text>
            <TouchableOpacity onPress={() => remove(item)}><Text style={s.del}>Delete</Text></TouchableOpacity>
          </View>
        )}
      />
    </SafeAreaView>
  );
}

const Row = ({ l, v, bold }: { l: string; v: string; bold?: boolean }) => (
  <View style={s.row}><Text style={[s.rl, bold && s.bold]}>{l}</Text><Text style={[s.rv, bold && s.bold]}>{v}</Text></View>
);

const s = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#f3f6f4' },
  back: { color: '#166534', fontSize: 13, paddingVertical: 8 },
  title: { fontSize: 20, fontWeight: '800', color: '#14532d' },
  help: { fontSize: 12, color: '#64748b', marginTop: 6, lineHeight: 18 },
  small: { fontSize: 11, color: '#64748b', marginTop: 6, lineHeight: 16 },
  card: { backgroundColor: '#fff', borderWidth: 1, borderColor: '#dbe4dc', borderRadius: 10, padding: 13, marginTop: 12 },
  cardTitle: { fontSize: 14, fontWeight: '700', color: '#14532d', marginBottom: 6, marginTop: 4 },
  row: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 6 },
  rl: { flex: 1, fontSize: 12, color: '#334155' },
  rv: { fontSize: 12, fontWeight: '600', color: '#111827' },
  bold: { fontWeight: '800' },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  chip: { borderWidth: 1, borderColor: '#16a34a', borderRadius: 16, paddingHorizontal: 10, paddingVertical: 6 },
  chipOn: { backgroundColor: '#16a34a' },
  chipText: { fontSize: 12, color: '#166534', fontWeight: '600' },
  chipTextOn: { color: '#fff' },
  input: { borderWidth: 1, borderColor: '#cbd5e1', borderRadius: 8, padding: 10, marginTop: 10, fontSize: 14, backgroundColor: '#fff' },
  save: { backgroundColor: '#16a34a', borderRadius: 10, paddingVertical: 13, alignItems: 'center', marginTop: 12 },
  saveText: { color: '#fff', fontWeight: '700', fontSize: 13 },
  entry: { flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: '#fff', borderWidth: 1, borderColor: '#e2e8f0', borderRadius: 10, padding: 12, marginTop: 8 },
  entryTitle: { fontSize: 13, fontWeight: '700', color: '#111827' },
  entryAmt: { fontSize: 12, fontWeight: '700', color: '#111827' },
  del: { color: '#b91c1c', fontSize: 12, fontWeight: '700' },
});
