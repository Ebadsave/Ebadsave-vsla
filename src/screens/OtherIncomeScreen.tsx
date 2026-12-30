import React, { useCallback, useState } from 'react';
import {
  Alert, SafeAreaView, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View,
} from 'react-native';
import { useFocusEffect, useRoute } from '@react-navigation/native';

import {
  getOpenMeeting,
  getTotalFund,
  getUndoableMeetingTransactions,
  recordOtherIncome,
  reverseFinancialTransaction,
} from '../database/database';
import { getActiveCurrency } from '../utils/currency';

type Props = { navigation: any };
type Entry = { id: number; amount: number; reason: string };

/**
 * Money the group keeps: donations, or income from other sources (sales, rent).
 * It is added to the Loan Fund and is shared out as profit. Entered as one
 * amount for the whole group.
 */
export default function OtherIncomeScreen({ navigation }: Props) {
  const route = useRoute();
  const params = (route.params || {}) as {
    groupId?: number;
    executiveMemberId?: number;
    currency?: string;
  };
  const groupId = Number(params.groupId ?? 0);
  const isDonation = route.name === 'Donations';
  const title = isDonation ? 'Donations' : 'Other Income';
  const currency = params.currency?.trim() || getActiveCurrency();

  const [meetingId, setMeetingId] = useState<number | null>(null);
  const [loanFund, setLoanFund] = useState(0);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [amount, setAmount] = useState('');
  const [source, setSource] = useState('');
  const [saving, setSaving] = useState(false);

  const money = (value: number) => `${currency} ${Number(value || 0).toLocaleString()}`;

  const load = useCallback(async () => {
    if (!groupId) return;
    try {
      const meeting = await getOpenMeeting(groupId);
      setMeetingId(meeting?.id ?? null);
      setLoanFund((await getTotalFund(groupId)).loanFund);
      const rows = meeting ? await getUndoableMeetingTransactions(meeting.id) : [];
      setEntries(rows.filter((r) => r.account_type === 'loan_fund' && r.transaction_type === 'income'
        && r.reason.startsWith('Donation: ') === isDonation));
    } catch (error) {
      Alert.alert(title, error instanceof Error ? error.message : 'Unable to load.');
    }
  }, [groupId, isDonation, title]);

  useFocusEffect(useCallback(() => { void load(); }, [load]));

  const save = async () => {
    if (saving) return;
    const value = Number(amount.replace(/,/g, '').trim());
    if (!meetingId) {
      Alert.alert('Meeting not started', 'Start the meeting before recording income.');
      return;
    }
    if (!Number.isFinite(value) || value <= 0) {
      Alert.alert('Invalid amount', 'Enter an amount greater than zero.');
      return;
    }
    if (!source.trim()) {
      Alert.alert('Source required', 'Enter where this money came from.');
      return;
    }
    setSaving(true);
    try {
      await recordOtherIncome(groupId, value, isDonation ? `Donation: ${source.trim()}` : source.trim(), meetingId);
      setAmount('');
      setSource('');
      await load();
      Alert.alert('Saved', `${money(value)} has been added to the Loan Fund.`);
    } catch (error) {
      Alert.alert('Unable to save', error instanceof Error ? error.message : 'Unable to record the income.');
    } finally {
      setSaving(false);
    }
  };

  const remove = (entry: Entry) => {
    Alert.alert('Undo this entry?', `${entry.reason} - ${money(entry.amount)}`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Undo',
        style: 'destructive',
        onPress: async () => {
          try {
            await reverseFinancialTransaction(entry.id, `${title} entered wrongly`, params.executiveMemberId ?? null);
          } catch (error) {
            Alert.alert('Unable to undo', error instanceof Error ? error.message : 'Try again.');
          }
          await load();
        },
      },
    ]);
  };

  return (
    <SafeAreaView style={styles.safe}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <TouchableOpacity onPress={() => navigation.goBack()} style={styles.back}>
          <Text style={styles.backText}>‹ Back</Text>
        </TouchableOpacity>

        <Text style={styles.title}>{title}</Text>
        <Text style={styles.sub}>
          {isDonation
            ? 'A gift that is NOT to be returned. If it must be returned, use External Funds / Loans.'
            : 'Money the group earned, for example from selling beans or renting out a house.'}
          {' '}Enter the whole sum for the group. It is added to the Loan Fund and shared at share-out.
        </Text>

        <View style={styles.card}>
          <Text style={styles.cardLabel}>Loan Fund now</Text>
          <Text style={styles.cardValue}>{money(loanFund)}</Text>
        </View>

        <Text style={styles.label}>Amount</Text>
        <TextInput
          style={styles.input}
          value={amount}
          onChangeText={setAmount}
          placeholder="Enter amount"
          keyboardType="numeric"
          editable={!saving}
        />

        <Text style={styles.label}>{isDonation ? 'Donor' : 'Source of income'}</Text>
        <TextInput
          style={styles.input}
          value={source}
          onChangeText={setSource}
          placeholder={isDonation ? 'Name of donor' : 'e.g. Sale of beans, house rent'}
          editable={!saving}
        />

        <TouchableOpacity
          style={[styles.button, saving && styles.disabled]}
          onPress={() => void save()}
          disabled={saving}
        >
          <Text style={styles.buttonText}>{saving ? 'Saving...' : isDonation ? 'Add Donation' : 'Add Income'}</Text>
        </TouchableOpacity>

        {entries.length > 0 ? <Text style={styles.label}>Recorded in this meeting</Text> : null}
        {entries.map((entry) => (
          <View key={entry.id} style={styles.row}>
            <View style={styles.rowText}>
              <Text style={styles.rowSource}>{entry.reason}</Text>
              <Text style={styles.rowAmount}>{money(entry.amount)}</Text>
            </View>
            <TouchableOpacity onPress={() => remove(entry)} style={styles.undo}>
              <Text style={styles.undoText}>Undo</Text>
            </TouchableOpacity>
          </View>
        ))}
        <View style={{ height: 24 }} />
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#ffffff' },
  content: { padding: 16 },
  back: { paddingVertical: 8 },
  backText: { color: '#166534', fontWeight: '700', fontSize: 16 },
  title: { fontSize: 24, fontWeight: '800', color: '#14532d', marginTop: 8 },
  sub: { fontSize: 15, color: '#475569', marginTop: 6 },
  card: { marginTop: 16, padding: 18, borderRadius: 12, backgroundColor: '#f0fdf4', borderWidth: 1, borderColor: '#bbf7d0' },
  cardLabel: { fontSize: 14, color: '#374151' },
  cardValue: { marginTop: 6, fontSize: 24, fontWeight: '800', color: '#166534' },
  label: { marginTop: 18, marginBottom: 7, fontSize: 15, fontWeight: '600', color: '#374151' },
  input: { borderWidth: 1, borderColor: '#d1d5db', borderRadius: 10, paddingHorizontal: 14, paddingVertical: 12, fontSize: 16, color: '#111827' },
  button: { marginTop: 22, backgroundColor: '#166534', borderRadius: 10, paddingVertical: 15, alignItems: 'center' },
  disabled: { opacity: 0.6 },
  buttonText: { color: '#ffffff', fontSize: 16, fontWeight: '700' },
  row: { flexDirection: 'row', alignItems: 'center', borderBottomWidth: 1, borderBottomColor: '#e5e7eb', paddingVertical: 10 },
  rowText: { flex: 1, paddingRight: 10 },
  rowSource: { fontSize: 15, color: '#111827' },
  rowAmount: { fontSize: 16, fontWeight: '700', color: '#166534', marginTop: 2 },
  undo: { paddingVertical: 8, paddingHorizontal: 12 },
  undoText: { color: '#b91c1c', fontWeight: '700' },
});
