import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Modal, StyleSheet, Text, TouchableOpacity, View } from 'react-native';

import { getSavedSim, listSims, saveSim, simLabel, type Sim } from '../../modules/ebadsave-sms/sim';
import { countSmsRecipients, type SmsRunResult } from '../services/meetingSms';

type Props = {
  groupId: number;
  /** Small line at the top, e.g. "Meeting opened". */
  heading: string;
  /** Sends the meeting SMS (opening or closing). `limit` is used for the test run. */
  sendSms: (limit: number | undefined, onProgress: (done: number, total: number) => void) => Promise<SmsRunResult>;
  /** Called when the user leaves this window. The report is a one-line result. */
  onFinish: (report: string) => void;
};

const TEST_SIZE = 2;

export default function MeetingSmsModal({ groupId, heading, sendSms, onFinish }: Props) {
  const [total, setTotal] = useState<number | null>(null);
  const [sims, setSims] = useState<Sim[]>([]);
  const [sim, setSim] = useState<Sim | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [result, setResult] = useState<(SmsRunResult & { test: boolean }) | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    void (async () => {
      try {
        const found = await listSims();
        const saved = await getSavedSim();
        setSims(found);
        setSim(found.find((s) => s.slot === saved?.slot) ?? null);
        setTotal(await countSmsRecipients(groupId));
      } catch (e) {
        setTotal(0);
        setError(e instanceof Error ? e.message : 'Could not load the members.');
      }
    })();
  }, [groupId]);

  const send = async (chosen: Sim | null, limit?: number) => {
    setError('');
    setResult(null);
    setProgress({ done: 0, total: limit ? Math.min(limit, total ?? limit) : total ?? 0 });
    try {
      if (chosen) {
        await saveSim(chosen);
        setSim(chosen);
      }
      const run = await sendSms(limit, (done, count) => setProgress({ done, total: count }));
      setResult({ ...run, test: !!limit });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not send the SMS.');
    } finally {
      setProgress(null);
    }
  };

  const delivered = result ? result.sent + result.skipped : 0;
  const report = result
    ? `Member SMS: ${delivered} sent, ${result.failed} failed.`
    : 'Member SMS were not sent.';

  const button = (label: string, onPress: () => void, secondary = false) => (
    <TouchableOpacity key={label} style={[styles.button, secondary && styles.secondary]} onPress={onPress}>
      <Text style={[styles.buttonText, secondary && styles.secondaryText]}>{label}</Text>
    </TouchableOpacity>
  );

  // Send buttons: the saved SIM only; otherwise one button per SIM.
  const sendButtons = (prefix: string, limit?: number, secondary = false) => {
    if (sim) return button(`${prefix}${simLabel(sim)}`, () => void send(sim, limit), secondary);
    if (sims.length > 0) return sims.map((s) => button(`${prefix}${simLabel(s)}`, () => void send(s, limit), secondary));
    return button(`${prefix}default SIM`, () => void send(null, limit), secondary);
  };

  return (
    <Modal visible transparent animationType="fade" onRequestClose={() => undefined}>
      <View style={styles.shade}>
        <View style={styles.card}>
          <Text style={styles.small}>{heading}</Text>
          {total === null ? <ActivityIndicator size="large" color="#16a34a" /> : progress ? (
            <>
              <ActivityIndicator size="large" color="#16a34a" />
              <Text style={styles.title}>Sending {Math.min(progress.done + 1, progress.total)}/{progress.total}...</Text>
              <Text style={styles.body}>Keep the app open until this finishes.</Text>
            </>
          ) : result ? (
            <>
              <Text style={styles.title}>Done, {delivered} sent{result.failed > 0 ? `, ${result.failed} failed` : ''}</Text>
              {result.permissionDenied && <Text style={styles.warn}>Allow SMS in phone Settings, Apps, Ebadsave VSLA, Permissions.</Text>}
              {result.failed > 0 && !result.permissionDenied && <Text style={styles.warn}>Check network and SMS balance. A message that timed out may still arrive.</Text>}
              {result.noPhone > 0 && <Text style={styles.body}>{result.noPhone} member(s) have no valid phone number.</Text>}
              {result.test && total > TEST_SIZE && sendButtons(`Send remaining with `)}
              {result.failed > 0 && button('Retry failed', () => void send(sim, result.test ? TEST_SIZE : undefined), true)}
              {button('Finish', () => onFinish(report), true)}
            </>
          ) : total === 0 ? (
            <>
              <Text style={styles.title}>No member has a valid phone number</Text>
              {!!error && <Text style={styles.warn}>{error}</Text>}
              {button('Finish', () => onFinish(report))}
            </>
          ) : (
            <>
              <Text style={styles.title}>Send SMS to {total} members?</Text>
              {!!error && <Text style={styles.warn}>{error}</Text>}
              {sendButtons(sim || sims.length === 0 ? 'Send with ' : '')}
              {total > TEST_SIZE && sendButtons(`Test ${TEST_SIZE} first: `, TEST_SIZE, true)}
              {sim && sims.length > 1 && button('Change SIM', () => setSim(null), true)}
              {button('Do not send', () => onFinish(report), true)}
            </>
          )}
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  shade: { flex: 1, backgroundColor: 'rgba(0,0,0,0.6)', justifyContent: 'center', padding: 20 },
  card: { backgroundColor: '#fff', borderRadius: 14, padding: 20, gap: 10 },
  small: { color: '#6b7280', textAlign: 'center' },
  title: { fontSize: 20, fontWeight: '700', color: '#111827', textAlign: 'center' },
  body: { color: '#374151', textAlign: 'center' },
  warn: { color: '#b91c1c', textAlign: 'center' },
  button: { backgroundColor: '#16a34a', borderRadius: 10, padding: 14, alignItems: 'center' },
  buttonText: { color: '#fff', fontWeight: '700', fontSize: 16 },
  secondary: { backgroundColor: '#fff', borderWidth: 1, borderColor: '#16a34a' },
  secondaryText: { color: '#166534' },
});
