import React, { useCallback, useState } from 'react';
import {
  Alert, SafeAreaView, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View,
} from 'react-native';
import { useFocusEffect, useRoute } from '@react-navigation/native';

import {
  getOpenMeeting,
  getExternalFundStatus,
  recordExternalRepayment,
  type ExternalFundStatus,
  reverseFinancialTransaction,
} from '../database/database';
import { getActiveCurrency } from '../utils/currency';

type Props = { navigation: any };
type Entry = ExternalFundStatus['repayments'][number];

/**
 * Returns external money (whole group) and keeps the audit record of every
 * repayment with what is still owed.
 */
export default function RepayExternalScreen({ navigation }: Props) {
  const route = useRoute();
  const params = (route.params || {}) as {
    groupId?: number;
    executiveMemberId?: number;
    currency?: string;
  };
  const groupId = Number(params.groupId ?? 0);
  const currency = params.currency?.trim() || getActiveCurrency();

  const [meetingId, setMeetingId] = useState<number | null>(null);
  const [status, setStatus] = useState<ExternalFundStatus | null>(null);
  const [amount, setAmount] = useState('');
  const [source, setSource] = useState('');
  const [saving, setSaving] = useState(false);

  const money = (value: number) => `${currency} ${Number(value || 0).toLocaleString()}`;

  const load = useCallback(async () => {
    if (!groupId) return;
    try {
      const meeting = await getOpenMeeting(groupId);
      setMeetingId(meeting?.id ?? null);
      setStatus(await getExternalFundStatus(groupId));
    } catch (error) {
      Alert.alert('Repay External Funds', error instanceof Error ? error.message : 'Unable to load.');
    }
  }, [groupId]);

  useFocusEffect(useCallback(() => { void load(); }, [load]));

  const save = async () => {
    if (saving) return;
    const value = Number(amount.replace(/,/g, '').trim());
    if (!meetingId) {
      Alert.alert('Meeting not started', 'Start the meeting before recording a repayment.');
      return;
    }
    if (!Number.isFinite(value) || value <= 0) {
      Alert.alert('Invalid amount', 'Enter an amount greater than zero.');
      return;
    }
    if (!source.trim()) {
      Alert.alert('Name required', 'Enter who is being repaid.');
      return;
    }
    setSaving(true);
    try {
      await recordExternalRepayment(groupId, value, source.trim(), meetingId);
      setAmount('');
      setSource('');
      await load();
      Alert.alert('Saved', `${money(value)} repayment recorded.`);
    } catch (error) {
      Alert.alert('Unable to save', error instanceof Error ? error.message : 'Unable to record the repayment.');
    } finally {
      setSaving(false);
    }
  };

  const remove = (entry: Entry) => {
    Alert.alert('Undo this repayment?', `${entry.reason} - ${money(entry.amount)}`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Undo',
        style: 'destructive',
        onPress: async () => {
          try {
            await reverseFinancialTransaction(entry.id, 'Repayment entered wrongly', params.executiveMemberId ?? null);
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

        <Text style={styles.title}>Repay External Funds</Text>
        <Text style={styles.sub}>Money the group returns to lenders or funders, at any meeting.</Text>

        <View style={styles.card}>
          <Text style={styles.cardLabel}>Still owed by the group</Text>
          <Text style={styles.cardValue}>{money(status?.outstanding ?? 0)}</Text>
          <Text style={styles.cardLabel}>Received: {money(status?.received ?? 0)}</Text>
          <Text style={styles.cardLabel}>Repaid: {money(status?.repaid ?? 0)}</Text>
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

        <Text style={styles.label}>Paid to</Text>
        <TextInput
          style={styles.input}
          value={source}
          onChangeText={setSource}
          placeholder="Name of lender or funder"
          editable={!saving}
        />

        <TouchableOpacity
          style={[styles.button, saving && styles.disabled]}
          onPress={() => void save()}
          disabled={saving}
        >
          <Text style={styles.buttonText}>{saving ? 'Saving...' : 'Record Repayment'}</Text>
        </TouchableOpacity>

        {status?.repayments.length ? <Text style={styles.label}>Repayment record</Text> : null}
        {status?.repayments.map((entry) => (
          <View key={entry.id} style={styles.row}>
            <View style={styles.rowText}>
              <Text style={styles.rowSource}>{entry.reason}</Text>
              <Text style={styles.rowAmount}>{money(entry.amount)}</Text>
              <Text style={styles.cardLabel}>{new Date(entry.created_at).toLocaleDateString('en-GB')}</Text>
            </View>
            {meetingId !== null && entry.meeting_id === meetingId ? (
              <TouchableOpacity onPress={() => remove(entry)} style={styles.undo}>
                <Text style={styles.undoText}>Undo</Text>
              </TouchableOpacity>
            ) : null}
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
