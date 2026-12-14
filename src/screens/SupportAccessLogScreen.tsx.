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
import { DATA_STORAGE_NOTICE, SUPPORT_ACCESS_SUMMARY } from '../config/legal';
import { exportMyGroupDataCsv } from '../services/groupExport';
import { describeError, getSupportAccessLog, type SupportLogEntry } from '../services/supervisorApi';

type Props = NativeStackScreenProps<RootStackParamList, 'SupportAccessLog'>;

function dateLabel(value: string): string {
  const day = value.slice(0, 10).split('-');
  return day.length === 3 ? `${day[2]}-${day[1]}-${day[0]}` : value;
}

export default function SupportAccessLogScreen({ navigation, route }: Props) {
  const { groupId } = route.params;
  const [views, setViews] = useState<SupportLogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [exporting, setExporting] = useState(false);

  useFocusEffect(
    useCallback(() => {
      let active = true;
      (async () => {
        setLoading(true);
        try {
          const rows = await getSupportAccessLog();
          if (active) {
            setViews(rows);
            setError('');
          }
        } catch (e) {
          if (active) setError(describeError(e));
        } finally {
          if (active) setLoading(false);
        }
      })();
      return () => {
        active = false;
      };
    }, []),
  );

  const exportData = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const result = await exportMyGroupDataCsv(groupId);
      if (!result.shared) {
        Alert.alert('Export saved', 'The CSV file was created on this phone, but sharing is not available here.');
      }
    } catch (e) {
      Alert.alert('Export failed', describeError(e));
    } finally {
      setExporting(false);
    }
  };

  return (
    <SafeAreaView style={styles.container}>
      <ScrollView contentContainerStyle={styles.content}>
        <Text style={styles.title}>Support Access Log</Text>
        <Text style={styles.note}>{DATA_STORAGE_NOTICE}</Text>
        <Text style={styles.note}>{SUPPORT_ACCESS_SUMMARY}</Text>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>Last 10 support views of your group</Text>
          {loading ? <ActivityIndicator color="#16a34a" /> : null}
          {error ? <Text style={styles.warn}>{error}</Text> : null}
          {!loading && !error && views.length === 0 ? (
            <Text style={styles.empty}>Ebadsave support has not viewed your group.</Text>
          ) : null}
          {views.map((view, index) => (
            <Text key={`${view.createdAt}-${index}`} style={styles.item}>
              Support {view.staffName} viewed your group on {dateLabel(view.createdAt)}, Reason: {view.reason}
              {view.mode === 'aggregated' ? ' (totals only)' : ''}
            </Text>
          ))}
        </View>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>Your data</Text>
          <Text style={styles.note}>
            If an NGO or bank needs your group’s records, you create the file yourself and you decide who receives it.
            Ebadsave support never exports your raw data for anyone else.
          </Text>
          <TouchableOpacity style={[styles.primary, exporting && styles.disabled]} disabled={exporting} onPress={exportData}>
            <Text style={styles.primaryText}>{exporting ? 'Preparing…' : 'Export My Group Data'}</Text>
          </TouchableOpacity>
        </View>

        <TouchableOpacity style={styles.secondary} onPress={() => navigation.goBack()}>
          <Text style={styles.secondaryText}>Back</Text>
        </TouchableOpacity>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f8fafc' },
  content: { padding: 18, paddingBottom: 48 },
  title: { fontSize: 24, fontWeight: '800', color: '#0f172a', marginBottom: 8 },
  note: { color: '#475569', fontSize: 13, lineHeight: 19, marginBottom: 10 },
  warn: { color: '#b45309', fontSize: 13, marginVertical: 6 },
  card: { backgroundColor: '#fff', borderColor: '#e2e8f0', borderWidth: 1, borderRadius: 12, padding: 12, marginTop: 12 },
  cardTitle: { fontWeight: '800', color: '#0f172a', fontSize: 15, marginBottom: 8 },
  empty: { color: '#64748b', fontSize: 13 },
  item: { color: '#334155', fontSize: 13, lineHeight: 19, paddingVertical: 5, borderTopColor: '#f1f5f9', borderTopWidth: 1 },
  primary: { backgroundColor: '#16a34a', borderRadius: 12, paddingVertical: 14, marginTop: 4 },
  primaryText: { color: '#fff', textAlign: 'center', fontWeight: '800', fontSize: 16 },
  secondary: { backgroundColor: '#fff', borderColor: '#16a34a', borderWidth: 1.5, borderRadius: 12, paddingVertical: 13, marginTop: 16 },
  secondaryText: { color: '#166534', textAlign: 'center', fontWeight: '700', fontSize: 15 },
  disabled: { opacity: 0.5 },
});
