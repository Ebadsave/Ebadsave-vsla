import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Modal, StyleSheet, Text, TouchableOpacity, View } from 'react-native';

import { listMembersForCloudActivation } from '../database/database';
import { syncGroupPassbooks, type SyncResult } from '../services/passbookSync';

/** Full screen shown after a meeting is saved. It cannot be swiped or backed away. */
export default function SyncAfterMeetingModal({ groupId, onDone }: { groupId: number; onDone: () => void }) {
  const [count, setCount] = useState<number | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [slow, setSlow] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<SyncResult | null>(null);

  useEffect(() => {
    void listMembersForCloudActivation(groupId).then((m) => setCount(m.length)).catch(() => undefined);
  }, [groupId]);

  useEffect(() => {
    if (!syncing) { setSlow(false); return undefined; }
    const timer = setTimeout(() => setSlow(true), 15_000);
    return () => clearTimeout(timer);
  }, [syncing]);

  const sync = async () => {
    setSyncing(true);
    setError('');
    try {
      setResult(await syncGroupPassbooks(groupId));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Synchronisation failed.');
    } finally {
      setSyncing(false);
    }
  };

  return (
    <Modal visible animationType="none" onRequestClose={() => undefined}>
      <View style={[styles.screen, result ? styles.green : styles.red]}>
        {result ? (
          <>
            <Text style={styles.title}>Sync Success!</Text>
            <Text style={styles.text}>{result.updated} passbooks updated.</Text>
            <Text style={styles.small}>Took {result.seconds.toFixed(1)} seconds.</Text>
            <TouchableOpacity style={styles.button} onPress={onDone}><Text style={styles.greenText}>GO HOME</Text></TouchableOpacity>
          </>
        ) : (
          <>
            <Text style={styles.title}>MEETING SAVED - NOT SYNCED YET.</Text>
            <Text style={styles.text}>Press SYNC NOW to update all {count ?? ''} passbooks.</Text>
            {error ? <Text style={styles.small}>{error}{'\n'}The meeting is saved on this phone. It will sync when internet returns.</Text> : null}
            <TouchableOpacity style={styles.button} disabled={syncing} onPress={() => void sync()}>
              {syncing ? <ActivityIndicator size="large" color="#b91c1c" /> : <Text style={styles.redText}>SYNC NOW</Text>}
            </TouchableOpacity>
            {error || slow ? (
              <TouchableOpacity style={styles.later} onPress={onDone}>
                <Text style={styles.laterText}>Sync later (passbooks stay old)</Text>
              </TouchableOpacity>
            ) : null}
          </>
        )}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, justifyContent: 'center', padding: 24 },
  red: { backgroundColor: '#b91c1c' },
  green: { backgroundColor: '#15803d' },
  title: { color: '#fff', fontSize: 28, fontWeight: '900', textAlign: 'center' },
  text: { color: '#fff', fontSize: 19, fontWeight: '700', textAlign: 'center', marginTop: 16 },
  small: { color: '#fff', fontSize: 14, textAlign: 'center', marginTop: 16, lineHeight: 20 },
  button: { backgroundColor: '#fff', borderRadius: 16, paddingVertical: 28, alignItems: 'center', marginTop: 32 },
  redText: { color: '#b91c1c', fontSize: 30, fontWeight: '900' },
  greenText: { color: '#15803d', fontSize: 26, fontWeight: '900' },
  later: { marginTop: 24, padding: 12, alignItems: 'center' },
  laterText: { color: '#fff', textDecorationLine: 'underline', fontSize: 14 },
});
