import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert, FlatList, Linking, SafeAreaView, ScrollView, StyleSheet,
  Text, TextInput, TouchableOpacity, View,
} from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import * as Sharing from 'expo-sharing';

import {
  allowSms, getBroadcast, loadContacts, startBroadcast, stopBroadcast,
  type BroadcastStatus, type Contact,
} from '../../modules/ebadsave-sms/broadcast';
import { listSims, simLabel, type Sim } from '../../modules/ebadsave-sms/sim';
import { normalizePhone } from '../utils/phone';
import { smsLength } from '../utils/smsLength';

const DEFAULT_AD =
  'Happy New Year! Ebadsave keeps savings group records on your phone. https://ebadsave-vsla-cloudflare.info-ebadsave.workers.dev/join/ STOP=opt out';

const clock = (time: number) => {
  const d = new Date(time);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

const PROBLEMS: Record<string, string> = {
  no_service: 'No network signal.',
  radio_off: 'Phone radio is off.',
  no_permission: 'SMS permission is not allowed.',
  failed: 'The network refused an SMS. Check airtime and SIM.',
};

export default function BroadcastScreen({ navigation }: { navigation: { goBack: () => void } }) {
  const [step, setStep] = useState<'contacts' | 'message' | 'progress'>('contacts');
  const [contacts, setContacts] = useState<Contact[] | null>(null);
  const [notice, setNotice] = useState('Loading contacts...');
  const [search, setSearch] = useState('');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [text, setText] = useState(DEFAULT_AD);
  const [sims, setSims] = useState<Sim[]>([]);
  const [sim, setSim] = useState<Sim | null>(null);
  const [status, setStatus] = useState<BroadcastStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [video, setVideo] = useState<{ uri: string; name: string } | null>(null);

  const refresh = useCallback(async () => {
    const current = await getBroadcast();
    setStatus(current);
    return current;
  }, []);

  const openContacts = useCallback(async () => {
    try {
      const found = await loadContacts();
      if (!found) {
        setNotice('Allow Contacts to choose who gets the advert.');
        return;
      }
      setContacts(found);
      setNotice(found.length ? '' : 'No contacts on this phone.');
      const cards = await listSims();
      setSims(cards);
      setSim(cards[0] ?? null);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'Could not read the contacts.');
    }
  }, []);

  const askContacts = useCallback(() => {
    Alert.alert('Phone Contacts', 'Allow Ebadsave to access Phone Contacts?', [
      { text: 'No', style: 'cancel', onPress: () => setNotice('Contacts were not opened.') },
      { text: 'Yes', onPress: () => void openContacts() },
    ]);
  }, [openContacts]);

  useEffect(() => {
    void (async () => {
      const current = await refresh();
      if (current?.active) setStep('progress');
      else askContacts();
    })();
  }, [askContacts, refresh]);

  useEffect(() => {
    if (step !== 'progress') return undefined;
    const timer = setInterval(() => void refresh(), 1500);
    return () => clearInterval(timer);
  }, [step, refresh]);

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return contacts ?? [];
    return (contacts ?? []).filter((c) => c.name.toLowerCase().includes(q) || c.phone.replace(/\s/g, '').includes(q));
  }, [contacts, search]);

  // Valid numbers only, each number once.
  const chosen = useMemo(() => {
    const byPhone = new Map<string, string>();
    let noNumber = 0;
    for (const c of contacts ?? []) {
      if (!picked.has(c.id)) continue;
      const phone = normalizePhone(c.phone, 'Uganda');
      if (!phone) noNumber += 1;
      else if (!byPhone.has(phone)) byPhone.set(phone, c.name);
    }
    return { recipients: [...byPhone].map(([phone, name]) => ({ phone, name })), noNumber };
  }, [contacts, picked]);

  const allShownPicked = shown.length > 0 && shown.every((c) => picked.has(c.id));
  const toggle = (ids: string[], on: boolean) => {
    const next = new Set(picked);
    ids.forEach((id) => (on ? next.add(id) : next.delete(id)));
    setPicked(next);
  };

  const length = smsLength(text);
  const count = chosen.recipients.length;

  const sendSms = async () => {
    setBusy(true);
    try {
      if (!(await allowSms())) {
        Alert.alert('SMS not allowed', 'Allow SMS in phone Settings, Apps, Ebadsave VSLA, Permissions.');
        return;
      }
      const result = await startBroadcast({
        message: text.trim(), subId: sim?.subId ?? -1, noNumber: chosen.noNumber, recipients: chosen.recipients,
      });
      if (result === 'not_scheduled') {
        await stopBroadcast();
        Alert.alert('Could not start', 'Android did not accept the sending job. Try again.');
        return;
      }
      await refresh();
      setStep('progress');
    } catch (e) {
      Alert.alert('Could not start', e instanceof Error ? e.message : 'Try again.');
    } finally {
      setBusy(false);
    }
  };

  const openWhatsApp = async () => {
    try {
      await Linking.openURL(`whatsapp://send?text=${encodeURIComponent(text.trim())}`);
    } catch {
      Alert.alert('WhatsApp', 'WhatsApp could not be opened on this phone.');
    }
  };

  const chooseVideo = async () => {
    try {
      const file = await DocumentPicker.getDocumentAsync({ type: 'video/*', copyToCacheDirectory: true });
      if (!file.canceled) setVideo({ uri: file.assets[0].uri, name: file.assets[0].name });
    } catch {
      Alert.alert('Video', 'Could not open that video.');
    }
  };

  const shareVideo = async () => {
    if (!video) return;
    try {
      await Sharing.shareAsync(video.uri, { mimeType: 'video/mp4', dialogTitle: 'Send video ad' });
    } catch {
      Alert.alert('Video', 'Could not share the video. Choose it again.');
    }
  };

  const confirm = () => {
    Alert.alert(
      'Send advert',
      `You are sending to ${count} phone contacts, not group members. Use WhatsApp Broadcast instead?`,
      [
        { text: 'Yes, WhatsApp', onPress: () => void (video ? shareVideo() : openWhatsApp()) },
        { text: 'Continue with SMS', onPress: () => void sendSms() },
      ],
      { cancelable: true },
    );
  };

  const button = (label: string, onPress: () => void, secondary = false, disabled = false) => (
    <TouchableOpacity
      key={label}
      style={[styles.button, secondary && styles.secondary, disabled && styles.disabled]}
      onPress={onPress}
      disabled={disabled}
    >
      <Text style={[styles.buttonText, secondary && styles.secondaryText]}>{label}</Text>
    </TouchableOpacity>
  );

  if (step === 'progress' && status) {
    return (
      <SafeAreaView style={styles.safe}>
        <ScrollView contentContainerStyle={styles.content}>
          <Text style={styles.title}>Broadcast / Advertise Ebadsave</Text>
          {status.active ? (
            <>
              <Text style={styles.big}>Batch {status.batch}/{status.batches} sent</Text>
              <Text style={styles.body}>
                {status.sent} sent, {status.waiting} waiting
                {status.sending ? ', sending now...' : `, will send at about ${clock(status.nextAt)}`}
              </Text>
              <Text style={styles.note}>You can close the app. Keep the phone on. If it restarts, sending continues.</Text>
            </>
          ) : (
            <Text style={styles.big}>{status.stopped ? 'Stopped. ' : ''}Sent to {status.sent} contacts.</Text>
          )}
          {status.failed > 0 && <Text style={styles.warn}>{status.failed} failed</Text>}
          {status.noNumber > 0 && <Text style={styles.body}>{status.noNumber} had no valid number</Text>}
          {status.unconfirmed > 0 && <Text style={styles.body}>{status.unconfirmed} not confirmed (may still arrive)</Text>}
          {!!PROBLEMS[status.problem] && <Text style={styles.warn}>{PROBLEMS[status.problem]}</Text>}
          {status.active
            ? button('Stop sending', () => Alert.alert('Stop sending?', `${status.waiting} contacts will not get the advert.`, [
              { text: 'No', style: 'cancel' },
              { text: 'Stop', onPress: () => void stopBroadcast().then(refresh) },
            ]), true)
            : button('New advert', () => { setPicked(new Set()); setStep('contacts'); if (!contacts) askContacts(); })}
          {button('Back', () => navigation.goBack(), true)}
        </ScrollView>
      </SafeAreaView>
    );
  }

  if (step === 'message') {
    return (
      <SafeAreaView style={styles.safe}>
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <Text style={styles.title}>Your advert</Text>
          <TextInput value={text} onChangeText={setText} multiline maxLength={459} style={[styles.input, styles.multiline]} />
          <Text style={length.parts > 1 ? styles.warn : styles.note}>
            {length.used}/{length.limit} - {length.parts} SMS each, {count * length.parts} SMS in total
          </Text>
          {sims.length > 1 && sims.map((s) => button(
            `${sim?.subId === s.subId ? '● ' : '○ '}${simLabel(s)}`, () => setSim(s), true,
          ))}
          <Text style={styles.body}>Video ad (WhatsApp only, SMS cannot carry video)</Text>
          {!!video && <Text style={styles.note}>{video.name}</Text>}
          {button(video ? 'Change video' : 'Choose video', () => void chooseVideo(), true)}
          {!!video && button('Send video on WhatsApp', () => void shareVideo(), true)}
          {button(`Send SMS to ${count} contacts`, confirm, false, busy || !text.trim() || count === 0)}
          {button('Back to contacts', () => setStep('contacts'), true)}
        </ScrollView>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safe}>
      <View style={styles.top}>
        <Text style={styles.title}>Broadcast / Advertise Ebadsave</Text>
        {!!notice && <Text style={styles.body}>{notice}</Text>}
        {!contacts && button('Open Phone Contacts', askContacts)}
        {contacts && (
          <>
            <TextInput value={search} onChangeText={setSearch} placeholder="Search name or number" placeholderTextColor="#9ca3af" style={styles.input} />
            {button(allShownPicked ? 'Unselect All' : 'Select All', () => toggle(shown.map((c) => c.id), !allShownPicked), true)}
          </>
        )}
      </View>
      <FlatList
        style={styles.list}
        data={shown}
        extraData={picked}
        keyExtractor={(c) => c.id}
        keyboardShouldPersistTaps="handled"
        renderItem={({ item }) => (
          <TouchableOpacity style={styles.row} onPress={() => toggle([item.id], !picked.has(item.id))}>
            <Text style={styles.tick}>{picked.has(item.id) ? '☑' : '☐'}</Text>
            <View style={styles.flex}>
              <Text style={styles.name}>{item.name}</Text>
              <Text style={styles.note}>{item.phone || 'no number'}</Text>
            </View>
          </TouchableOpacity>
        )}
      />
      <View style={styles.top}>
        {button(`Next: ${picked.size} selected`, () => setStep('message'), false, count === 0)}
        {button('Back', () => navigation.goBack(), true)}
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#f5f7f5' },
  content: { padding: 16, paddingBottom: 36, gap: 10 },
  top: { paddingHorizontal: 16, paddingVertical: 8, gap: 8 },
  list: { flex: 1, backgroundColor: '#fff' },
  flex: { flex: 1 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: '#eee' },
  tick: { fontSize: 24, color: '#16a34a' },
  name: { fontSize: 16, color: '#111827' },
  title: { fontSize: 18, fontWeight: '800', color: '#111827' },
  big: { fontSize: 22, fontWeight: '900', color: '#166534' },
  body: { color: '#374151' },
  note: { color: '#6b7280', fontSize: 12 },
  warn: { color: '#b91c1c' },
  input: { borderWidth: 1, borderColor: '#d1d5db', borderRadius: 10, padding: 10, fontSize: 16, color: '#111827', backgroundColor: '#fff' },
  multiline: { minHeight: 140, textAlignVertical: 'top' },
  button: { backgroundColor: '#16a34a', borderRadius: 10, minHeight: 46, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12 },
  buttonText: { color: '#fff', fontWeight: '800', fontSize: 16 },
  secondary: { backgroundColor: '#fff', borderWidth: 1.5, borderColor: '#16a34a' },
  secondaryText: { color: '#166534' },
  disabled: { opacity: 0.45 },
});
