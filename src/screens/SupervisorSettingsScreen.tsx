import React, { useCallback, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  SafeAreaView,
  ScrollView,
  Share,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';

import type { RootStackParamList } from '../../App';
import {
  describeError,
  getAdviceSeenAt,
  getSupervisorAdminState,
  markAdviceSeen,
  pushSupervisorSnapshot,
  runSupervisorAction,
  saveSupervisorToCloud,
  type SupervisorAdminState,
  type SupervisorCredentials,
} from '../services/supervisorApi';
import {
  EMPTY_SUPERVISOR_CONFIG,
  getLocalSupervisorConfig,
  saveLocalSupervisorConfig,
  validateSupervisorConfig,
  type LocalSupervisorConfig,
  type SupervisorAccessLevel,
} from '../services/supervisorLocal';
import { buildSupervisorSnapshot } from '../services/supervisorSnapshot';
import { retryPendingSupervisorSms, syncSupervisorSmsLog } from '../services/supervisorSms';
import BackButton from '../components/BackButton';

type Props = NativeStackScreenProps<RootStackParamList, 'SupervisorSettings'>;

function dateLabel(value: string): string {
  const day = value.slice(0, 10).split('-');
  return day.length === 3 ? `${day[2]}/${day[1]}/${day[0]}` : value;
}

/** DD/MM/YYYY HH:MM from a cloud time such as "2026-12-16 09:05:00". */
function dateTimeLabel(value: string): string {
  const time = value.length >= 16 ? ` ${value.slice(11, 16)}` : '';
  return `${dateLabel(value)}${time}`;
}

export default function SupervisorSettingsScreen({ navigation, route }: Props) {
  const { groupId } = route.params;

  const [form, setForm] = useState<LocalSupervisorConfig>({ ...EMPTY_SUPERVISOR_CONFIG });
  const [cloud, setCloud] = useState<SupervisorAdminState | null>(null);
  const [cloudNote, setCloudNote] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [credentials, setCredentials] = useState<SupervisorCredentials | null>(null);
  const [chosenPin, setChosenPin] = useState('');
  /** Advice newer than this was not yet opened by the Chairman (shown as NEW). */
  const [adviceSeenAt, setAdviceSeenAt] = useState('');
  const adviceBaseline = useRef<string | null>(null);

  const status = cloud?.config?.status ?? null;
  const configured = cloud?.configured === true;

  const refreshCloud = useCallback(async () => {
    try {
      const state = await getSupervisorAdminState();
      setCloud(state);
      setCloudNote('');
      // Remember which advice was already there before this visit, so new notes can be marked NEW.
      // (Only on the first load of a visit, so tapping Refresh does not clear the NEW marks.)
      if (adviceBaseline.current === null) {
        adviceBaseline.current = await getAdviceSeenAt(groupId);
        setAdviceSeenAt(adviceBaseline.current);
      }
      await markAdviceSeen(groupId, state.advice);
      return state;
    } catch (error) {
      setCloudNote(`Could not reach Ebadsave Cloud: ${describeError(error)}`);
      return null;
    }
  }, [groupId]);

  const pushData = useCallback(
    async (config: LocalSupervisorConfig) => {
      const snapshot = await buildSupervisorSnapshot(groupId, {
        includePhones: config.accessLevel === 'detailed' && config.showPhones,
      });
      await pushSupervisorSnapshot(snapshot);
    },
    [groupId],
  );

  useFocusEffect(
    useCallback(() => {
      let active = true;
      (async () => {
        setLoading(true);
        adviceBaseline.current = null;
        const local = await getLocalSupervisorConfig(groupId);
        if (!active) return;
        let merged = local;
        const state = await refreshCloud();
        if (!active) return;
        // The cloud copy wins, so a restored or second phone shows the real setup.
        if (state?.configured && state.config) {
          merged = {
            enabled: true,
            fullName: state.config.fullName,
            phone: state.config.phone,
            organisation: state.config.organisation,
            accessLevel: state.config.accessLevel,
            showPhones: state.config.showPhones,
            status: state.config.status,
            sendMeetingSms: state.config.sendMeetingSms,
            sendAlertSms: state.config.sendAlertSms,
          };
          await saveLocalSupervisorConfig(groupId, merged);
          if (state.config.status === 'active') {
            // Keep the supervisor's figures fresh; failure here is not shown as an error.
            pushData(merged).catch(() => undefined);
          }
        }
        setForm(merged);
        setLoading(false);
        // Offline-first SMS: resend any that failed for lack of signal, and upload the
        // sent-SMS log once there is internet. Both are silent and never an error.
        retryPendingSupervisorSms(groupId)
          .then(() => syncSupervisorSmsLog(groupId))
          .catch(() => undefined);
      })();
      return () => {
        active = false;
      };
    }, [groupId, pushData, refreshCloud]),
  );

  const update = <K extends keyof LocalSupervisorConfig>(key: K, value: LocalSupervisorConfig[K]) =>
    setForm((current) => ({ ...current, [key]: value }));

  const run = async (task: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await task();
    } catch (error) {
      Alert.alert('Not done', describeError(error));
    } finally {
      setBusy(false);
    }
  };

  const shareLink = async (link: string) => {
    await Share.share({
      message: `Ebadsave supervisor link for your group. Open it and enter the PIN I send you separately to view the group (view only):\n${link}`,
    });
  };

  const sharePin = async (pin: string) => {
    await Share.share({
      message: `Your Ebadsave supervisor PIN is ${pin}. Enter it when the supervisor link asks for it, or in the Ebadsave app tap "Supervisor Login" and enter your phone number and this PIN. After 5 wrong tries the link is locked for 15 minutes.`,
    });
  };

  const saveAndIssue = (changeSupervisor: boolean) =>
    run(async () => {
      const problem = validateSupervisorConfig({ ...form, enabled: true });
      if (problem) {
        Alert.alert('Supervisor details', problem);
        return;
      }
      const toSave = { ...form, enabled: true };
      await saveLocalSupervisorConfig(groupId, toSave);
      const result = await saveSupervisorToCloud({
        fullName: toSave.fullName.trim(),
        phone: toSave.phone.trim(),
        organisation: toSave.organisation.trim(),
        accessLevel: toSave.accessLevel,
        showPhones: toSave.showPhones,
        changeSupervisor,
        pin: chosenPin.trim() || undefined,
      });
      setChosenPin('');
      if (result.credentials) setCredentials(result.credentials);
      await refreshCloud();
      await pushData(toSave).catch(() => undefined);
      if (!result.credentials) Alert.alert('Saved', 'Supervisor details were updated.');
    });

  const act = (
    body: Parameters<typeof runSupervisorAction>[0],
    after?: (credentials?: SupervisorCredentials) => void,
  ) =>
    run(async () => {
      const result = await runSupervisorAction(body);
      if (result.credentials) setCredentials((current) => ({ ...(current ?? {}), ...result.credentials }));
      const state = await refreshCloud();
      // The phone keeps its own copy of Allow / Block / Withdraw so SMS rules work offline.
      if (state?.config) {
        const local = await getLocalSupervisorConfig(groupId);
        await saveLocalSupervisorConfig(groupId, { ...local, status: state.config.status });
        setForm((current) => ({ ...current, status: state.config?.status }));
      }
      after?.(result.credentials);
    });

  const setAccessLevel = (level: SupervisorAccessLevel) => {
    if (level === form.accessLevel) return;
    const next = { ...form, accessLevel: level, showPhones: level === 'detailed' ? form.showPhones : false };
    setForm(next);
    if (configured) {
      act({ action: 'set_access', accessLevel: level }, () => {
        saveLocalSupervisorConfig(groupId, { ...next, enabled: true }).catch(() => undefined);
        pushData({ ...next, enabled: true }).catch(() => undefined);
      });
    }
  };

  const setShowPhones = (value: boolean) => {
    const next = { ...form, showPhones: value };
    setForm(next);
    if (configured) {
      act({ action: 'set_show_phones', showPhones: value }, () => {
        saveLocalSupervisorConfig(groupId, { ...next, enabled: true }).catch(() => undefined);
        pushData({ ...next, enabled: true }).catch(() => undefined);
      });
    }
  };

  // Works offline: saved on the phone first, copied to the cloud only when it is reachable.
  const setSmsSwitch = (change: { sendMeetingSms?: boolean; sendAlertSms?: boolean }) => {
    const next = { ...form, ...change };
    setForm(next);
    saveLocalSupervisorConfig(groupId, { ...next, enabled: true }).catch(() => undefined);
    if (configured) runSupervisorAction({ action: 'set_sms', ...change }).catch(() => undefined);
  };

  const confirm = (title: string, message: string, onYes: () => void) =>
    Alert.alert(title, message, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Yes', style: 'destructive', onPress: onYes },
    ]);

  if (loading) {
    return (
      <SafeAreaView style={styles.center}>
        <ActivityIndicator color="#16a34a" />
      <BackButton /></SafeAreaView>
    );
  }

  if (!form.enabled && !configured) {
    return (
      <SafeAreaView style={styles.container}>
        <ScrollView contentContainerStyle={styles.content}>
          <Text style={styles.title}>Supervisor</Text>
          <Text style={styles.note}>
            This group has no external supervisor. To add one, open Setup Rules and answer “Yes” to
            “Does your group have an external supervisor / organisation?”.
          </Text>
          <TouchableOpacity style={styles.secondary} onPress={() => navigation.goBack()}>
            <Text style={styles.secondaryText}>Back</Text>
          </TouchableOpacity>
        </ScrollView>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.container}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={styles.title}>Supervisor</Text>
        <Text style={styles.note}>
          The supervisor can only VIEW this group. He cannot edit, delete, approve loans or add members.
        </Text>

        {cloudNote ? <Text style={styles.warn}>{cloudNote}</Text> : null}

        {configured ? (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>
              Advice from {cloud?.config?.fullName ? cloud.config.fullName : 'the Supervisor'}
            </Text>
            {cloud?.advice.length ? (
              cloud.advice.map((item, index) => (
                <View key={`${item.createdAt}-${index}`} style={styles.listItem}>
                  <Text style={styles.itemDate}>
                    {dateTimeLabel(item.createdAt)}
                    {item.createdAt > adviceSeenAt ? '  •  NEW' : ''}
                  </Text>
                  <Text style={styles.itemText}>{item.note}</Text>
                </View>
              ))
            ) : (
              <Text style={styles.hint}>
                {cloud ? 'No advice from the supervisor yet.' : 'Advice could not be loaded. Check your internet connection and try again.'}
              </Text>
            )}
            <TouchableOpacity onPress={() => refreshCloud()}>
              <Text style={styles.link}>Refresh advice</Text>
            </TouchableOpacity>
          </View>
        ) : null}

        {configured && status ? (
          <View style={[styles.statusBox, status === 'active' ? styles.okBox : styles.badBox]}>
            <Text style={styles.statusText}>
              Status: {status === 'active' ? 'Allowed' : status === 'blocked' ? 'Blocked' : 'Withdrawn'}
              {cloud?.config?.linkExpiresAt && status !== 'withdrawn'
                ? `  •  Link valid until ${dateLabel(cloud.config.linkExpiresAt)}`
                : ''}
            </Text>
          </View>
        ) : null}

        <Text style={styles.label}>Supervisor full name *</Text>
        <TextInput style={styles.input} value={form.fullName} onChangeText={(t) => update('fullName', t)} placeholder="Full name" />

        <Text style={styles.label}>Supervisor phone number *</Text>
        <TextInput
          style={styles.input}
          value={form.phone}
          onChangeText={(t) => update('phone', t)}
          keyboardType="phone-pad"
          placeholder="e.g. 0772123456"
        />

        <Text style={styles.label}>Organisation name (optional)</Text>
        <TextInput style={styles.input} value={form.organisation} onChangeText={(t) => update('organisation', t)} placeholder="Organisation" />

        <Text style={styles.label}>Supervisor PIN (optional, 4 digits)</Text>
        <TextInput
          style={styles.input}
          value={chosenPin}
          onChangeText={(t) => setChosenPin(t.replace(/\D/g, '').slice(0, 4))}
          keyboardType="number-pad"
          maxLength={4}
          secureTextEntry
          placeholder="Leave empty to generate a PIN"
        />
        <Text style={styles.hint}>
          The supervisor must type this PIN to open the link. Send the PIN separately from the link. 5 wrong tries lock the link for 15 minutes.
        </Text>

        <Text style={styles.label}>Access level</Text>
        <View style={styles.pillRow}>
          <TouchableOpacity
            style={[styles.pill, form.accessLevel === 'aggregated' && styles.pillOn]}
            onPress={() => setAccessLevel('aggregated')}
          >
            <Text style={[styles.pillText, form.accessLevel === 'aggregated' && styles.pillTextOn]}>Aggregated Only</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.pill, form.accessLevel === 'detailed' && styles.pillOn]}
            onPress={() => setAccessLevel('detailed')}
          >
            <Text style={[styles.pillText, form.accessLevel === 'detailed' && styles.pillTextOn]}>Detailed</Text>
          </TouchableOpacity>
        </View>
        <Text style={styles.hint}>
          {form.accessLevel === 'aggregated'
            ? 'Totals and counts only. No names, phone numbers or passbooks.'
            : 'Also shows member names, savings, loan balances, due dates and passbook history. PINs are never shown.'}
        </Text>

        {form.accessLevel === 'detailed' ? (
          <View style={styles.switchRow}>
            <Text style={styles.switchLabel}>Show Phone Numbers</Text>
            <Switch value={form.showPhones} onValueChange={setShowPhones} />
          </View>
        ) : null}

        {form.enabled || configured ? (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Supervisor SMS</Text>
            <Text style={styles.hint}>
              Totals only: no names, no phone numbers, no individual savings. Works offline: sent from this phone's SIM when the meeting
              closes. The supervisor sees details through the link or app, never by SMS.
            </Text>
            <View style={styles.switchRow}>
              <Text style={styles.switchLabel}>Send Meeting SMS to Supervisor</Text>
              <Switch
                value={form.sendMeetingSms !== false}
                onValueChange={(value) => setSmsSwitch({ sendMeetingSms: value })}
              />
            </View>
            <View style={styles.switchRow}>
              <Text style={styles.switchLabel}>Send Overdue Alert SMS</Text>
              <Switch
                value={form.sendAlertSms !== false}
                onValueChange={(value) => setSmsSwitch({ sendAlertSms: value })}
              />
            </View>
            <Text style={styles.hint}>Turn both OFF and the supervisor still sees the data through the link or app, just no SMS.</Text>
          </View>
        ) : null}

        <TouchableOpacity style={[styles.primary, busy && styles.disabled]} disabled={busy} onPress={() => saveAndIssue(false)}>
          <Text style={styles.primaryText}>{configured ? 'Save Supervisor Details' : 'Save & Create Supervisor Link'}</Text>
        </TouchableOpacity>

        {configured && status !== 'withdrawn' ? (
          <>
            <TouchableOpacity
              style={[styles.primary, busy && styles.disabled]}
              disabled={busy}
              onPress={() =>
                act({ action: 'resend_link' }, (creds) => {
                  if (creds?.link) shareLink(creds.link).catch(() => undefined);
                })
              }
            >
              <Text style={styles.primaryText}>Share Supervisor Link</Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={[styles.secondary, busy && styles.disabled]}
              disabled={busy}
              onPress={() =>
                act({ action: 'resend_pin', pin: chosenPin.trim() || undefined }, (creds) => {
                  setChosenPin('');
                  if (creds?.pin) sharePin(creds.pin).catch(() => undefined);
                })
              }
            >
              <Text style={styles.secondaryText}>{chosenPin.trim() ? 'Set & Share This PIN' : 'Resend PIN'}</Text>
            </TouchableOpacity>
            <Text style={styles.hint}>
              A new link or PIN replaces the old one. Send the link and the PIN in separate messages (WhatsApp or SMS).
            </Text>

            {status === 'active' ? (
              <TouchableOpacity
                style={[styles.warnButton, busy && styles.disabled]}
                disabled={busy}
                onPress={() => confirm('Block supervisor?', 'The link and login stop working at once.', () => act({ action: 'block' }))}
              >
                <Text style={styles.warnText}>Block</Text>
              </TouchableOpacity>
            ) : (
              <TouchableOpacity style={[styles.secondary, busy && styles.disabled]} disabled={busy} onPress={() => act({ action: 'allow' })}>
                <Text style={styles.secondaryText}>Allow</Text>
              </TouchableOpacity>
            )}

            <TouchableOpacity
              style={[styles.secondary, busy && styles.disabled]}
              disabled={busy}
              onPress={() =>
                confirm(
                  'Change supervisor?',
                  'The supervisor details above become the new supervisor. The old link and PIN stop working and a new link is created.',
                  () => saveAndIssue(true),
                )
              }
            >
              <Text style={styles.secondaryText}>Change Supervisor</Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={[styles.warnButton, busy && styles.disabled]}
              disabled={busy}
              onPress={() =>
                confirm('Withdraw / Remove supervisor?', 'The link and login stop working. The supervisor will see “Access Withdrawn by Chairman”.', () =>
                  act({ action: 'withdraw' }),
                )
              }
            >
              <Text style={styles.warnText}>Withdraw / Remove</Text>
            </TouchableOpacity>
          </>
        ) : null}

        {configured && status === 'active' ? (
          <TouchableOpacity
            style={[styles.secondary, busy && styles.disabled]}
            disabled={busy}
            onPress={() =>
              run(async () => {
                await pushData(form);
                await refreshCloud();
                Alert.alert('Updated', 'The supervisor now sees your latest group figures.');
              })
            }
          >
            <Text style={styles.secondaryText}>Update Supervisor Figures Now</Text>
          </TouchableOpacity>
        ) : null}

        {credentials ? (
          <View style={styles.credBox}>
            <Text style={styles.credTitle}>Send these now (shown once)</Text>
            {credentials.link ? (
              <>
                <Text selectable style={styles.credValue}>{credentials.link}</Text>
                <TouchableOpacity style={styles.secondary} onPress={() => shareLink(credentials.link as string).catch(() => undefined)}>
                  <Text style={styles.secondaryText}>Share Link (WhatsApp / SMS)</Text>
                </TouchableOpacity>
              </>
            ) : null}
            {credentials.pin ? (
              <>
                <Text selectable style={styles.credValue}>PIN: {credentials.pin}</Text>
                <TouchableOpacity style={styles.secondary} onPress={() => sharePin(credentials.pin as string).catch(() => undefined)}>
                  <Text style={styles.secondaryText}>Share PIN (WhatsApp / SMS)</Text>
                </TouchableOpacity>
              </>
            ) : null}
            <TouchableOpacity onPress={() => setCredentials(null)}>
              <Text style={styles.link}>Hide</Text>
            </TouchableOpacity>
          </View>
        ) : null}

        {cloud?.viewLog.length ? (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Supervisor activity</Text>
            {cloud.viewLog.map((item, index) => (
              <Text key={`${item.createdAt}-${index}`} style={styles.itemText}>
                Supervisor viewed group on {dateLabel(item.createdAt)}
              </Text>
            ))}
          </View>
        ) : null}

        <TouchableOpacity style={styles.secondary} onPress={() => navigation.goBack()}>
          <Text style={styles.secondaryText}>Back</Text>
        </TouchableOpacity>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f8fafc' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: '#f8fafc' },
  content: { padding: 18, paddingBottom: 48 },
  title: { fontSize: 24, fontWeight: '800', color: '#0f172a', marginBottom: 6 },
  note: { color: '#475569', fontSize: 14, lineHeight: 20, marginBottom: 14 },
  warn: { color: '#b45309', fontSize: 13, marginBottom: 10 },
  label: { color: '#334155', fontWeight: '700', marginTop: 10, marginBottom: 5 },
  input: { backgroundColor: '#fff', borderColor: '#cbd5e1', borderWidth: 1, borderRadius: 10, padding: 12, fontSize: 16, color: '#0f172a' },
  hint: { color: '#64748b', fontSize: 12, lineHeight: 17, marginTop: 6, marginBottom: 4 },
  pillRow: { flexDirection: 'row', gap: 10 },
  pill: { flex: 1, borderWidth: 1.5, borderColor: '#16a34a', borderRadius: 10, paddingVertical: 12, backgroundColor: '#fff' },
  pillOn: { backgroundColor: '#16a34a' },
  pillText: { textAlign: 'center', color: '#166534', fontWeight: '700' },
  pillTextOn: { color: '#fff' },
  switchRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 8 },
  switchLabel: { color: '#0f172a', fontWeight: '600', fontSize: 15 },
  primary: { backgroundColor: '#16a34a', borderRadius: 12, paddingVertical: 15, marginTop: 14 },
  primaryText: { color: '#fff', textAlign: 'center', fontWeight: '800', fontSize: 16 },
  secondary: { backgroundColor: '#fff', borderColor: '#16a34a', borderWidth: 1.5, borderRadius: 12, paddingVertical: 13, marginTop: 10 },
  secondaryText: { color: '#166534', textAlign: 'center', fontWeight: '700', fontSize: 15 },
  warnButton: { backgroundColor: '#fff', borderColor: '#dc2626', borderWidth: 1.5, borderRadius: 12, paddingVertical: 13, marginTop: 10 },
  warnText: { color: '#b91c1c', textAlign: 'center', fontWeight: '700', fontSize: 15 },
  disabled: { opacity: 0.5 },
  statusBox: { borderRadius: 10, padding: 10, marginBottom: 6 },
  okBox: { backgroundColor: '#dcfce7' },
  badBox: { backgroundColor: '#fee2e2' },
  statusText: { color: '#0f172a', fontWeight: '700', fontSize: 13 },
  credBox: { backgroundColor: '#fffbeb', borderColor: '#f59e0b', borderWidth: 1, borderRadius: 12, padding: 12, marginTop: 14 },
  credTitle: { fontWeight: '800', color: '#92400e', marginBottom: 6 },
  credValue: { color: '#0f172a', fontSize: 14, marginTop: 6 },
  link: { color: '#166534', textAlign: 'center', marginTop: 10, fontWeight: '700' },
  card: { backgroundColor: '#fff', borderColor: '#e2e8f0', borderWidth: 1, borderRadius: 12, padding: 12, marginTop: 16 },
  cardTitle: { fontWeight: '800', color: '#0f172a', marginBottom: 6, fontSize: 15 },
  listItem: { borderTopColor: '#f1f5f9', borderTopWidth: 1, paddingVertical: 6 },
  itemDate: { color: '#94a3b8', fontSize: 11 },
  itemText: { color: '#334155', fontSize: 13, lineHeight: 18, paddingVertical: 2 },
});
