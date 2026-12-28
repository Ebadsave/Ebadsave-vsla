import React, { useCallback, useEffect, useState } from 'react';
import { Alert, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { SafeAreaView } from 'react-native-safe-area-context';

import { ACTIVE_GROUP_STORAGE_KEY } from '../screens/HomeScreen';
import {
  formatSyncTime, getSyncStatus, subscribeSync, syncGroupPassbooks, type SyncStatus,
} from '../services/passbookSync';

/** Screens used by members, supervisors or before a group is opened. */
const HIDDEN = new Set([
  'Onboarding', 'Welcome', 'CreateGroupStart', 'PersonalAccount', 'PersonalLogin', 'RemoteRegistration',
  'MemberPassbookLogin', 'MemberPassbook', 'SupervisorLogin', 'SupervisorDashboard', 'PreAppAuthorization',
]);

export default function SyncStatusBar({ routeName }: { routeName?: string }) {
  const [groupId, setGroupId] = useState<number | null>(null);
  const [status, setStatus] = useState<SyncStatus | null>(null);

  const refresh = useCallback(async () => {
    try {
      const id = Number(await AsyncStorage.getItem(ACTIVE_GROUP_STORAGE_KEY));
      if (!id) { setStatus(null); return; }
      setGroupId(id);
      setStatus(await getSyncStatus(id));
    } catch {
      setStatus(null);
    }
  }, []);

  useEffect(() => { void refresh(); return subscribeSync(() => { void refresh(); }); }, [refresh, routeName]);

  if (!routeName || HIDDEN.has(routeName) || !status || !groupId) return null;
  const ok = !!status.syncedAt && status.pendingMeetings === 0;
  const text = status.syncing ? 'Syncing passbooks…'
    : ok ? `Synced - ${formatSyncTime(status.syncedAt!)}`
      : status.pendingMeetings > 0
        ? `NOT SYNCED - ${status.pendingMeetings} Meeting${status.pendingMeetings === 1 ? '' : 's'} Pending - waiting to sync`
        : 'NOT SYNCED - never synced from this phone';

  const sync = () => {
    void syncGroupPassbooks(groupId)
      .then((r) => Alert.alert('Sync Success!', `${r.updated} passbooks updated.`))
      .catch((error) => Alert.alert('Not synced', error instanceof Error ? error.message : 'Please try again.'));
  };

  return (
    <SafeAreaView edges={['bottom']} style={ok ? styles.green : styles.red}>
      <View style={styles.row}>
        <Text style={styles.text}>{text}</Text>
        {!ok && !status.syncing ? (
          <TouchableOpacity style={styles.button} onPress={sync}>
            <Text style={styles.buttonText}>Sync last meeting</Text>
          </TouchableOpacity>
        ) : null}
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  green: { backgroundColor: '#15803d' },
  red: { backgroundColor: '#b91c1c' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingVertical: 8 },
  text: { flex: 1, color: '#fff', fontSize: 13, fontWeight: '800' },
  button: { backgroundColor: '#fff', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 8 },
  buttonText: { color: '#b91c1c', fontSize: 13, fontWeight: '900' },
});
