import React from 'react';
import {
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { useRoute } from '@react-navigation/native';

import { getOpenMeeting } from '../database/database';
import { startTap } from '../utils/latestTap';

type Props = { navigation: any };

/**
 * Miscellaneous transactions: money going OUT (Expenditure) and money
 * coming IN that is not savings or loan repayment (Income).
 */
export default function MiscellaneousTransactionsScreen({ navigation }: Props) {
  const route = useRoute();
  const params = (route.params || {}) as {
    groupId?: number;
    executiveMemberId?: number;
    currency?: string;
  };
  const groupId = Number(params.groupId ?? 0);

  const open = async (screen: 'Expenditure' | 'ExternalFunds') => {
    const isLatestTap = startTap();
    let meetingId: number | null = null;
    try {
      const meeting = groupId ? await getOpenMeeting(groupId) : null;
      meetingId = meeting?.id ?? null;
    } catch {
      meetingId = null;
    }
    if (!isLatestTap() || !navigation.isFocused()) return;
    navigation.navigate(screen, {
      groupId,
      executiveMemberId: params.executiveMemberId,
      meetingId,
      currency: params.currency,
    });
  };

  return (
    <SafeAreaView style={styles.safe}>
      <ScrollView contentContainerStyle={styles.content}>
        <TouchableOpacity onPress={() => navigation.goBack()} style={styles.back}>
          <Text style={styles.backText}>‹ Back</Text>
        </TouchableOpacity>

        <Text style={styles.title}>Miscellaneous Transactions</Text>
        <Text style={styles.sub}>Choose what you want to record.</Text>

        <TouchableOpacity style={[styles.card, styles.out]} onPress={() => void open('Expenditure')}>
          <Text style={styles.cardTitle}>Expenditure</Text>
          <Text style={styles.cardText}>Money the group spent (money out).</Text>
        </TouchableOpacity>

        <TouchableOpacity style={[styles.card, styles.in]} onPress={() => void open('ExternalFunds')}>
          <Text style={styles.cardTitle}>Income</Text>
          <Text style={styles.cardText}>Other money the group received, for example a donation or a grant (money in).</Text>
        </TouchableOpacity>
        <View style={{ height: 24 }} />
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#f3f6f4' },
  content: { padding: 16 },
  back: { paddingVertical: 8 },
  backText: { color: '#166534', fontWeight: '700', fontSize: 16 },
  title: { fontSize: 24, fontWeight: '800', color: '#14532d', marginTop: 8 },
  sub: { fontSize: 15, color: '#475569', marginTop: 4, marginBottom: 16 },
  card: { borderRadius: 16, padding: 20, marginBottom: 14 },
  out: { backgroundColor: '#7c2d12' },
  in: { backgroundColor: '#166534' },
  cardTitle: { color: '#ffffff', fontSize: 22, fontWeight: '800' },
  cardText: { color: '#e2e8f0', fontSize: 15, marginTop: 6 },
});
