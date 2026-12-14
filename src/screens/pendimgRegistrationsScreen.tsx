import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator, Alert, Pressable, RefreshControl, SafeAreaView, ScrollView,
  StyleSheet, Text, TextInput, View,
} from 'react-native';
import {
  approveRemoteMemberRegistration, CloudflareApiError, getPendingMemberRegistrations,
  rejectRemoteMemberRegistration, type PendingMemberRegistration,
} from '../services/cloudflareApi';

type Props = { navigation: any };

export default function PendingRegistrationsScreen({ navigation }: Props) {
  const [items, setItems] = useState<PendingMemberRegistration[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [message, setMessage] = useState('');
  const [workingId, setWorkingId] = useState<string | null>(null);
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  // Member numbers created in this visit, so the chairman can read them out to members.
  const [approved, setApproved] = useState<Array<{ name: string; memberNumber: string }>>([]);

  const explain = (error: unknown) => {
    if (error instanceof CloudflareApiError) {
      if (error.status === 401 || error.code === 'missing_access_token') {
        return 'The administrator session has expired or is missing. Open "Set up this group’s administrator" and sign in, then come back.';
      }
      if (error.status === 403) return 'Only the group administrator can review pending members.';
    }
    return error instanceof Error ? error.message : 'Something went wrong.';
  };

  const load = useCallback(async (refresh = false) => {
    if (refresh) setRefreshing(true); else setLoading(true);
    try {
      setItems(await getPendingMemberRegistrations());
      setMessage('');
    } catch (error) {
      setMessage(explain(error));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const approve = async (item: PendingMemberRegistration) => {
    if (workingId) return;
    setWorkingId(item.applicationId);
    try {
      const { memberNumber } = await approveRemoteMemberRegistration(item.applicationId);
      setApproved((current) => [{ name: item.fullName, memberNumber }, ...current]);
      setItems((current) => current.filter((x) => x.applicationId !== item.applicationId));
      Alert.alert(
        'Member approved',
        `${item.fullName} now has a cloud account.\n\nMember Number: ${memberNumber}\n\nGive this number to the member. They sign in with it and the PIN they chose.`,
      );
    } catch (error) {
      Alert.alert('Not approved', explain(error));
    } finally {
      setWorkingId(null);
    }
  };

  const reject = async (item: PendingMemberRegistration) => {
    if (workingId) return;
    if (!reason.trim()) {
      Alert.alert('Reason needed', 'Write a short reason for rejecting this application.');
      return;
    }
    setWorkingId(item.applicationId);
    try {
      await rejectRemoteMemberRegistration(item.applicationId, reason.trim());
      setItems((current) => current.filter((x) => x.applicationId !== item.applicationId));
      setRejectingId(null);
      setReason('');
    } catch (error) {
      Alert.alert('Not rejected', explain(error));
    } finally {
      setWorkingId(null);
    }
  };

  return (
    <SafeAreaView style={styles.safe}>
      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void load(true)} tintColor="#16a34a" />}
      >
        <Text style={styles.title}>Pending members</Text>
        <Text style={styles.subtitle}>
          Members who registered remotely appear here. Approving creates their cloud account. Pull down to refresh.
        </Text>

        {approved.length > 0 ? (
          <View style={styles.approvedCard}>
            <Text style={styles.approvedTitle}>Approved just now — give these Member Numbers to the members</Text>
            {approved.map((a) => (
              <Text key={a.memberNumber} style={styles.approvedLine}>{a.name}: {a.memberNumber}</Text>
            ))}
          </View>
        ) : null}

        {loading ? <ActivityIndicator size="large" color="#16a34a" /> : null}
        {message ? <Text style={styles.error}>{message}</Text> : null}
        {!loading && !message && items.length === 0 ? (
          <View style={styles.card}><Text style={styles.empty}>No pending applications.</Text></View>
        ) : null}

        {items.map((item) => {
          const working = workingId === item.applicationId;
          return (
            <View key={item.applicationId} style={styles.card}>
              <Text style={styles.name}>{item.fullName}</Text>
              <Text style={styles.line}>{item.gender}, age {item.age}</Text>
              <Text style={styles.line}>{item.cell}, {item.district}</Text>
              {item.phone ? <Text style={styles.line}>Phone: {item.phone}</Text> : null}
              {item.nextOfKin ? <Text style={styles.line}>Next of kin: {item.nextOfKin}</Text> : null}
              <Text style={styles.small}>Applied {String(item.createdAt).slice(0, 10)}</Text>

              {rejectingId === item.applicationId ? (
                <View style={{ gap: 8, marginTop: 8 }}>
                  <TextInput
                    style={styles.input}
                    value={reason}
                    onChangeText={setReason}
                    placeholder="Reason for rejecting"
                    placeholderTextColor="#94a3b8"
                    maxLength={300}
                  />
                  <View style={styles.row}>
                    <Pressable style={[styles.danger, working && styles.disabled]} disabled={working} onPress={() => void reject(item)}>
                      {working ? <ActivityIndicator color="#fff" /> : <Text style={styles.primaryText}>Confirm reject</Text>}
                    </Pressable>
                    <Pressable style={styles.outline} onPress={() => { setRejectingId(null); setReason(''); }}>
                      <Text style={styles.outlineText}>Cancel</Text>
                    </Pressable>
                  </View>
                </View>
              ) : (
                <View style={[styles.row, { marginTop: 8 }]}>
                  <Pressable style={[styles.primary, working && styles.disabled]} disabled={working} onPress={() => void approve(item)}>
                    {working ? <ActivityIndicator color="#fff" /> : <Text style={styles.primaryText}>Approve</Text>}
                  </Pressable>
                  <Pressable style={styles.outline} disabled={working} onPress={() => { setRejectingId(item.applicationId); setReason(''); }}>
                    <Text style={styles.outlineText}>Reject</Text>
                  </Pressable>
                </View>
              )}
            </View>
          );
        })}

        <Pressable onPress={() => navigation.goBack()}>
          <Text style={styles.back}>Back</Text>
        </Pressable>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#f8fafc' },
  content: { padding: 20, paddingBottom: 40, gap: 14 },
  title: { fontSize: 24, fontWeight: '800', color: '#166534' },
  subtitle: { fontSize: 14, color: '#475569', lineHeight: 21 },
  card: { backgroundColor: '#fff', borderRadius: 14, borderWidth: 1, borderColor: '#e2e8f0', padding: 14, gap: 4 },
  name: { fontSize: 17, fontWeight: '800', color: '#0f172a' },
  line: { color: '#334155', fontSize: 14 },
  small: { color: '#94a3b8', fontSize: 12, marginTop: 4 },
  empty: { color: '#64748b', textAlign: 'center', paddingVertical: 18 },
  error: { color: '#b91c1c', backgroundColor: '#fef2f2', borderRadius: 10, padding: 12, lineHeight: 20 },
  approvedCard: { backgroundColor: '#f0fdf4', borderColor: '#86efac', borderWidth: 1, borderRadius: 14, padding: 14, gap: 4 },
  approvedTitle: { color: '#166534', fontWeight: '800' },
  approvedLine: { color: '#14532d', fontSize: 15 },
  row: { flexDirection: 'row', gap: 10 },
  primary: { flex: 1, backgroundColor: '#16a34a', borderRadius: 10, paddingVertical: 13, alignItems: 'center' },
  danger: { flex: 1, backgroundColor: '#b91c1c', borderRadius: 10, paddingVertical: 13, alignItems: 'center' },
  primaryText: { color: '#fff', fontWeight: '800' },
  outline: { flex: 1, borderWidth: 1.5, borderColor: '#16a34a', borderRadius: 10, paddingVertical: 12, alignItems: 'center', backgroundColor: '#fff' },
  outlineText: { color: '#166534', fontWeight: '800' },
  input: { borderWidth: 1, borderColor: '#cbd5e1', borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, fontSize: 15, color: '#0f172a', backgroundColor: '#fff' },
  disabled: { opacity: 0.5 },
  back: { color: '#166534', fontWeight: '700', textAlign: 'center', paddingVertical: 8 },
});
