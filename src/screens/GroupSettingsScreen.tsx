import React, { useCallback, useState } from 'react';
import { SafeAreaView, ScrollView, StyleSheet, Text, TouchableOpacity } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';

import type { RootStackParamList } from '../../App';
import { getLocalSupervisorConfig } from '../services/supervisorLocal';
import { countNewAdvice, getAdviceSeenAt, getSupervisorAdminState } from '../services/supervisorApi';

type Props = NativeStackScreenProps<RootStackParamList, 'GroupSettings'>;

export default function GroupSettingsScreen({ navigation, route }: Props) {
  const { groupId } = route.params;
  const [supervisorEnabled, setSupervisorEnabled] = useState(false);
  const [newAdvice, setNewAdvice] = useState(0);

  useFocusEffect(
    useCallback(() => {
      let active = true;
      getLocalSupervisorConfig(groupId)
        .then((config) => {
          if (active) setSupervisorEnabled(config.enabled);
          if (!config.enabled) return undefined;
          // Quietly check for new advice from the supervisor (needs internet; no error if offline).
          return getSupervisorAdminState().then(async (state) => {
            const seen = await getAdviceSeenAt(groupId);
            if (active) setNewAdvice(countNewAdvice(state.advice, seen));
          });
        })
        .catch(() => undefined);
      return () => {
        active = false;
      };
    }, [groupId]),
  );

  return (
    <SafeAreaView style={styles.container}>
      <ScrollView contentContainerStyle={styles.content}>
        <Text style={styles.title}>Settings</Text>

        {/* The Supervisor menu only exists when the group answered "Yes" in Setup Rules. */}
        {supervisorEnabled ? (
          <TouchableOpacity style={styles.item} onPress={() => navigation.navigate('SupervisorSettings', { groupId })}>
            <Text style={styles.itemTitle}>Supervisor</Text>
            <Text style={styles.itemDesc}>Share the supervisor link, allow or block access, change what he sees.</Text>
            {newAdvice > 0 ? (
              <Text style={styles.newAdvice}>
                {newAdvice} new {newAdvice === 1 ? 'advice' : 'advice notes'} from the supervisor
              </Text>
            ) : null}
          </TouchableOpacity>
        ) : null}

        <TouchableOpacity style={styles.item} onPress={() => navigation.navigate('SupportAccessLog', { groupId })}>
          <Text style={styles.itemTitle}>Support Access Log</Text>
          <Text style={styles.itemDesc}>See when Ebadsave support viewed your group. Export your own group data.</Text>
        </TouchableOpacity>

        <TouchableOpacity style={styles.back} onPress={() => navigation.goBack()}>
          <Text style={styles.backText}>Back</Text>
        </TouchableOpacity>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f8fafc' },
  content: { padding: 18 },
  title: { fontSize: 24, fontWeight: '800', color: '#0f172a', marginBottom: 14 },
  item: { backgroundColor: '#fff', borderColor: '#e2e8f0', borderWidth: 1, borderRadius: 12, padding: 16, marginBottom: 12 },
  itemTitle: { fontSize: 17, fontWeight: '800', color: '#166534' },
  itemDesc: { color: '#64748b', fontSize: 13, marginTop: 4, lineHeight: 18 },
  newAdvice: { color: '#b91c1c', fontWeight: '800', fontSize: 13, marginTop: 6 },
  back: { backgroundColor: '#fff', borderColor: '#16a34a', borderWidth: 1.5, borderRadius: 12, paddingVertical: 13, marginTop: 8 },
  backText: { color: '#166534', textAlign: 'center', fontWeight: '700', fontSize: 15 },
});
