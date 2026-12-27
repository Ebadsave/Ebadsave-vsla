// Wraps the whole app. Shows (1) a warning bar while the free period / paid month is ending or
// overdue, and (2) the subscription panel: fee, how to pay, auto-unlock status, the
// [I HAVE PAID - VERIFY] backup button and the backup unlock code.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Modal,
  Platform,
  Pressable,
  SafeAreaView,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { OWNER_NUMBER } from './config';
import {
  applyUnlockCode,
  getCurrentSnapshot,
  getRequestCode,
  markDailyWarningShown,
  openPhoneSettings,
  refreshSubscription,
  requestSmsPermissions,
  shouldShowDailyWarning,
  startSubscriptionWatcher,
  subscribeSubscription,
  takeUnseenPayment,
  verifyPaymentManually,
  type SubSnapshot,
} from './subscriptionService';
import {
  formatDate,
  formatUGX,
  TEXT_DAYS_FINISHED,
  TEXT_NOT_FOUND,
  TEXT_OVERDUE,
  TEXT_PAY_INSTRUCTIONS,
  TEXT_TRIAL_ENDING,
  TEXT_TRIAL_FINISHED,
  TEXT_VERIFIED,
} from './subscriptionLogic';

function bannerFor(snap: SubSnapshot | null): { text: string; color: string } | null {
  if (!snap || !snap.hasGroup) return null;
  const { status, trialRemaining, paidCycle } = snap.info;
  if (status === 'locked') {
    const extraNew = !paidCycle && !!snap.state.openExtra;
    return { text: extraNew ? 'Please subscribe for this group.' : paidCycle ? TEXT_OVERDUE : TEXT_TRIAL_FINISHED, color: '#b91c1c' };
  }
  if (status === 'grace') return { text: TEXT_DAYS_FINISHED, color: '#b45309' };
  if (status === 'trial_ending') return { text: TEXT_TRIAL_ENDING(trialRemaining), color: '#b45309' };
  return null;
}

function headline(snap: SubSnapshot): string {
  const { status, paidCycle, trialRemaining, trialDay, daysLeft, endMs, graceEndMs } = snap.info;
  switch (status) {
    case 'locked':
      if (!paidCycle && snap.state.openExtra) {
        return 'This is an extra group on this phone, so it has no free period. You can add members. Pay to record meetings and money.';
      }
      return paidCycle
        ? `${TEXT_OVERDUE} You can still SEE everything and add members, but you cannot save, lend or edit.`
        : TEXT_TRIAL_FINISHED;
    case 'grace':
      return `${TEXT_DAYS_FINISHED} The app still works fully until ${formatDate(graceEndMs)}, then it becomes read-only.`;
    case 'trial_ending':
      return TEXT_TRIAL_ENDING(trialRemaining);
    case 'trial':
      return `Free period: day ${trialDay} of 30.`;
    case 'active':
      return `Access open until ${formatDate(endMs)} (${daysLeft} days left).`;
    default:
      return 'No group on this phone yet.';
  }
}

export default function SubscriptionGate({ children }: { children: React.ReactNode }) {
  const [snap, setSnap] = useState<SubSnapshot | null>(getCurrentSnapshot());
  const [open, setOpen] = useState(false);
  const autoOpened = useRef('');
  const askedPermissions = useRef(false);

  useEffect(() => {
    const unsubscribe = subscribeSubscription(setSnap);
    startSubscriptionWatcher();
    return unsubscribe;
  }, []);

  const status = snap?.info.status;
  const lastPaymentAt = snap?.state.lastPayment?.at;

  useEffect(() => {
    if (!snap) return;
    let cancelled = false;
    (async () => {
      const unseen = await takeUnseenPayment();
      if (unseen && !cancelled) {
        setOpen(false);
        Alert.alert(TEXT_VERIFIED(unseen.until));
        return;
      }
      if (status === 'locked') {
        const key = `locked:${snap.state.openExtra || 0}`;
        if (autoOpened.current !== key) {
          autoOpened.current = key;
          setOpen(true);
        }
      } else if (status === 'grace' || status === 'trial_ending') {
        if (autoOpened.current !== status && (await shouldShowDailyWarning())) {
          autoOpened.current = status;
          await markDailyWarningShown();
          if (!cancelled) setOpen(true);
        }
      } else if (status === 'active') {
        setOpen((wasOpen) => (autoOpened.current ? false : wasOpen));
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, lastPaymentAt, snap?.state.openExtra]);

  // Auto-unlock only works if SMS permission is already granted BEFORE the payment SMS arrives.
  useEffect(() => {
    if (!open || !snap || askedPermissions.current) return;
    if (Platform.OS !== 'android' || !snap.nativeAvailable) return;
    if (snap.smsPermission.receive && snap.smsPermission.read && snap.smsPermission.send) return;
    askedPermissions.current = true;
    void requestSmsPermissions().then(() => refreshSubscription());
  }, [open, snap]);

  const banner = bannerFor(snap);

  return (
    <View style={styles.root}>
      <View style={styles.content}>{children}</View>
      {banner ? (
        <Pressable style={[styles.banner, { backgroundColor: banner.color }]} onPress={() => setOpen(true)}>
          <Text style={styles.bannerText}>{banner.text}</Text>
          <Text style={styles.bannerSub}>Tap for how to pay</Text>
        </Pressable>
      ) : null}
      {snap ? <Panel visible={open} snap={snap} onClose={() => setOpen(false)} /> : null}
    </View>
  );
}

function Panel({ visible, snap, onClose }: { visible: boolean; snap: SubSnapshot; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; ok: boolean; detail?: string } | null>(null);
  const [showCode, setShowCode] = useState(false);
  const [requestCode, setRequestCode] = useState('');
  const [typedCode, setTypedCode] = useState('');
  const locked = snap.info.locked;
  const perm = snap.smsPermission;
  const autoOn = snap.nativeAvailable && perm.receive && perm.read;

  useEffect(() => {
    if (visible) {
      setMessage(null);
      void getRequestCode().then(setRequestCode);
    }
  }, [visible]);

  const verify = useCallback(async () => {
    setBusy(true);
    setMessage(null);
    try {
      const result = await verifyPaymentManually();
      if (result.kind === 'verified') {
        setMessage({ text: TEXT_VERIFIED(result.until), ok: true });
        setTimeout(onClose, 1800);
      } else if (result.kind === 'no_permission') {
        setMessage({
          text: TEXT_NOT_FOUND,
          ok: false,
          detail: result.neverAskAgain
            ? 'SMS permission is blocked. Open phone Settings > Apps > Ebadsave VSLA > Permissions and allow SMS.'
            : 'The app needs SMS permission to find your MoMo payment message. Tap the button again and allow it.',
        });
      } else {
        setMessage({ text: TEXT_NOT_FOUND, ok: false, detail: result.detail });
      }
    } catch (error) {
      setMessage({ text: TEXT_NOT_FOUND, ok: false, detail: 'Something went wrong while reading the SMS.' });
    } finally {
      setBusy(false);
    }
  }, [onClose]);

  const submitCode = useCallback(async () => {
    setBusy(true);
    try {
      const result = await applyUnlockCode(typedCode);
      if (result.ok && result.until) {
        setMessage({ text: TEXT_VERIFIED(result.until), ok: true });
        setTimeout(onClose, 1800);
      } else {
        setMessage({ text: result.message, ok: false });
      }
    } finally {
      setBusy(false);
    }
  }, [typedCode, onClose]);

  const enableAuto = useCallback(async () => {
    const result = await requestSmsPermissions();
    await refreshSubscription();
    if (!result.allGranted && result.neverAskAgain) openPhoneSettings();
  }, []);

  const fee = snap.fee;

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <SafeAreaView style={styles.panel}>
        <ScrollView contentContainerStyle={styles.panelScroll} keyboardShouldPersistTaps="handled">
          <Text style={[styles.title, locked && { color: '#b91c1c' }]}>
            {locked ? 'SUBSCRIBE AND YOU OPEN' : 'Subscription'}
          </Text>
          <Text style={styles.group}>{snap.groupName}</Text>
          <Text style={styles.headline}>{headline(snap)}</Text>

          <View style={styles.card}>
            <Text style={styles.cardLabel}>Amount to pay</Text>
            <Text style={styles.cardAmount}>{formatUGX(fee.fee)}</Text>
            <Text style={styles.cardSub}>
              {fee.counted} counted {fee.counted === 1 ? 'member' : 'members'} x 500 UGX
            </Text>
            {fee.notCounted.length > 0 ? (
              <View style={{ marginTop: 10 }}>
                <Text style={styles.small}>
                  Not counted yet ({fee.notCounted.length}): a new member is counted only after 25 days and 4 meetings.
                </Text>
                {fee.notCounted.slice(0, 5).map((m, i) => (
                  <Text key={`${m.name}-${i}`} style={styles.smallItem}>
                    • {m.name}: {m.reason}
                  </Text>
                ))}
                {fee.notCounted.length > 5 ? (
                  <Text style={styles.smallItem}>• and {fee.notCounted.length - 5} more</Text>
                ) : null}
              </View>
            ) : null}
          </View>

          <Text style={styles.instructions}>{TEXT_PAY_INSTRUCTIONS(fee.fee)}</Text>
          <Text style={styles.small}>
            Pay to {OWNER_NUMBER} from THIS phone, so the confirmation SMS arrives here. No internet is needed.
          </Text>

          <View style={[styles.autoBox, { borderColor: autoOn ? '#16a34a' : '#b45309' }]}>
            <Text style={[styles.autoTitle, { color: autoOn ? '#166534' : '#92400e' }]}>
              {autoOn ? 'Auto-unlock is ON' : 'Auto-unlock is OFF'}
            </Text>
            <Text style={styles.small}>
              {autoOn
                ? 'After you pay, the app reads the MoMo SMS by itself and opens, even if the app is closed. You do not need to tap anything.'
                : 'Allow SMS permission so the app can unlock itself when your MoMo payment SMS arrives.'}
            </Text>
            {!autoOn && snap.nativeAvailable ? (
              <Pressable style={styles.outlineButton} onPress={enableAuto}>
                <Text style={styles.outlineText}>TURN ON AUTO-UNLOCK</Text>
              </Pressable>
            ) : null}
          </View>

          <Pressable style={[styles.outlineButton, busy && { opacity: 0.6 }]} onPress={verify} disabled={busy}>
            {busy ? <ActivityIndicator color="#166534" /> : <Text style={styles.outlineText}>I HAVE PAID - VERIFY</Text>}
          </Pressable>
          <Text style={styles.small}>
            Backup only. Use it if auto-unlock did not work: your phone was OFF when the MoMo SMS came, the app was
            closed, or SMS permission was denied.
          </Text>

          {message ? (
            <View style={[styles.message, { borderColor: message.ok ? '#16a34a' : '#b91c1c' }]}>
              <Text style={[styles.messageText, { color: message.ok ? '#166534' : '#991b1b' }]}>{message.text}</Text>
              {message.detail ? <Text style={styles.small}>{message.detail}</Text> : null}
            </View>
          ) : null}

          <Pressable onPress={() => setShowCode((v) => !v)}>
            <Text style={styles.link}>{showCode ? 'Hide unlock code' : 'I have an unlock code from the owner'}</Text>
          </Pressable>
          {showCode ? (
            <View style={styles.card}>
              <Text style={styles.cardLabel}>Request code (give this to the owner)</Text>
              <Text style={styles.cardAmount}>{requestCode}</Text>
              <TextInput
                style={styles.input}
                value={typedCode}
                onChangeText={setTypedCode}
                placeholder="XXXX-XXXX"
                autoCapitalize="characters"
                autoCorrect={false}
                maxLength={9}
              />
              <Pressable style={styles.outlineButton} onPress={submitCode} disabled={busy}>
                <Text style={styles.outlineText}>UNLOCK WITH CODE</Text>
              </Pressable>
            </View>
          ) : null}

          <Pressable style={styles.closeButton} onPress={onClose}>
            <Text style={styles.closeText}>{locked ? 'View records / Add members' : 'Close'}</Text>
          </Pressable>
        </ScrollView>
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  content: { flex: 1 },
  banner: { paddingHorizontal: 14, paddingTop: 8, paddingBottom: Platform.OS === 'android' ? 16 : 10 },
  bannerText: { color: '#ffffff', fontWeight: '800', fontSize: 14, textAlign: 'center' },
  bannerSub: { color: '#ffffff', fontSize: 11, textAlign: 'center', opacity: 0.9, marginTop: 2 },
  panel: { flex: 1, backgroundColor: '#f8fafc' },
  panelScroll: {
    padding: 20,
    paddingTop: 20 + (Platform.OS === 'android' ? StatusBar.currentHeight ?? 0 : 0),
    paddingBottom: 40,
  },
  title: { color: '#16a34a', fontSize: 26, fontWeight: '800', textAlign: 'center' },
  group: { color: '#475569', fontSize: 14, textAlign: 'center', marginTop: 4 },
  headline: { color: '#0f172a', fontSize: 16, fontWeight: '700', marginVertical: 14, lineHeight: 22 },
  card: { backgroundColor: '#ffffff', borderRadius: 12, borderWidth: 1, borderColor: '#e2e8f0', padding: 14, marginBottom: 14 },
  cardLabel: { color: '#64748b', fontSize: 12 },
  cardAmount: { color: '#0f172a', fontSize: 28, fontWeight: '800', marginTop: 2 },
  cardSub: { color: '#475569', fontSize: 13, marginTop: 2 },
  instructions: { color: '#0f172a', fontSize: 15, lineHeight: 22, marginBottom: 6 },
  small: { color: '#64748b', fontSize: 12, lineHeight: 18, marginTop: 4 },
  smallItem: { color: '#64748b', fontSize: 12, lineHeight: 18, marginTop: 2 },
  autoBox: { borderWidth: 1.5, borderRadius: 12, padding: 12, marginVertical: 14, backgroundColor: '#ffffff' },
  autoTitle: { fontSize: 15, fontWeight: '800' },
  outlineButton: {
    borderColor: '#16a34a',
    borderWidth: 1.5,
    borderRadius: 12,
    paddingVertical: 14,
    paddingHorizontal: 12,
    alignItems: 'center',
    backgroundColor: '#ffffff',
    marginTop: 10,
  },
  outlineText: { color: '#166534', fontSize: 15, fontWeight: '800' },
  message: { borderWidth: 1.5, borderRadius: 12, padding: 12, marginTop: 14, backgroundColor: '#ffffff' },
  messageText: { fontSize: 15, fontWeight: '800' },
  link: { color: '#166534', textAlign: 'center', fontSize: 14, fontWeight: '700', marginTop: 20, marginBottom: 10 },
  input: {
    borderWidth: 1,
    borderColor: '#cbd5e1',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 18,
    letterSpacing: 2,
    marginTop: 12,
    backgroundColor: '#ffffff',
  },
  closeButton: { backgroundColor: '#16a34a', borderRadius: 12, paddingVertical: 16, marginTop: 18 },
  closeText: { color: '#ffffff', textAlign: 'center', fontSize: 16, fontWeight: '800' },
});
