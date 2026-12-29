import { cur } from '../utils/currency';
import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  ToastAndroid,
  Platform,
  View,
} from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';

import type { RootStackParamList } from '../../App';
import {
  applyMeetingDayLoanInterest,
  approveMeetingSummary,
  closeMeeting,
  getGroupById,
  getMeetingCashReconciliation,
  getMembersByGroupId,
  getOpenMeeting,
  verifyMemberPasscode,
} from '../database/database';
import { getExecutivePost, sendMeetingClosingSms } from '../services/meetingSms';
import MeetingSmsModal from '../components/MeetingSmsModal';
import SyncAfterMeetingModal from '../components/SyncAfterMeetingModal';
import { notifySyncChanged } from '../services/passbookSync';
import { exportDatabaseBackup, runAutomaticCloudBackup } from '../database/backup';
import { sendSupervisorSmsAfterMeeting } from '../services/supervisorSms';
import { prepareClosingSummary, promptShareSummary } from '../services/MeetingBroadcast';
import BackButton from '../components/BackButton';

type Props = NativeStackScreenProps<RootStackParamList, 'CloseMeeting'>;

type BackupReceipt = {
  meetingId: number;
  createdAt: string;
  filePath: string;
  fileName: string;
  fileSize: number;
};

type CashCheck = {
  expectedCash: number;
  difference: number;
  balanced: boolean;
  openingCash: number;
  todaysNetCash: number;
};

const money = (value: number) => `${cur()} ${Number(value || 0).toLocaleString()}`;

export default function CloseMeetingScreen({ route, navigation }: Props) {
  const { groupId, executiveMemberId, meetingId } = route.params;
  const [loading, setLoading] = useState(true);
  const [groupName, setGroupName] = useState('Ebadsave VSLA Group');
  const [meeting, setMeeting] = useState<any | null>(null);
  const [step, setStep] = useState(0);
  const [cashInBox, setCashInBox] = useState('');
  const [cashCheck, setCashCheck] = useState<CashCheck | null>(null);
  const [backupReceipt, setBackupReceipt] = useState<BackupReceipt | null>(null);
  const [checkingCash, setCheckingCash] = useState(false);
  const [creatingBackup, setCreatingBackup] = useState(false);
  const [closing, setClosing] = useState(false);

  // FIX: Signer is now selectable, not locked to route param
  const [executives, setExecutives] = useState<any[]>([]);
  const [selectedExecutiveId, setSelectedExecutiveId] = useState<number>(Number(executiveMemberId));
  const [executiveName, setExecutiveName] = useState('');
  const [executivePost, setExecutivePost] = useState('Executive');
  const [pin, setPin] = useState('');
  const [signing, setSigning] = useState(false);
  const [signed, setSigned] = useState(false);
  const [smsJob, setSmsJob] = useState<{ cashInBox: number; summary: Awaited<ReturnType<typeof prepareClosingSummary>> } | null>(null);

  const selectExecutive = useCallback((id: number, allMembers: any[]) => {
    const exec = allMembers.find((m) => Number(m.id) === Number(id));
    setSelectedExecutiveId(Number(id));
    if (exec) {
      setExecutiveName(exec.full_name);
      setExecutivePost(getExecutivePost(exec));
    }
    setSigned(false);
    setPin('');
  }, []);

  const [syncPrompt, setSyncPrompt] = useState<{ summary: Awaited<ReturnType<typeof prepareClosingSummary>> | null } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [group, openMeeting, members] = await Promise.all([
        getGroupById(groupId),
        getOpenMeeting(groupId),
        getMembersByGroupId(groupId),
      ]);
      if (group?.group_name) setGroupName(group.group_name);
      // Show all members as possible signers - Chairman chooses who is present.
      // If your members have role/is_executive, filter here. For now show all.
      setExecutives(members);
      selectExecutive(Number(executiveMemberId), members);
      if (!openMeeting || Number(openMeeting.id) !== Number(meetingId)) {
        setMeeting(null);
        throw new Error('This meeting is not currently open. Return to the meeting page and refresh it.');
      }
      setMeeting(openMeeting);
    } catch (error) {
      Alert.alert('Close Meeting', error instanceof Error ? error.message : 'Unable to load the open meeting.');
    } finally {
      setLoading(false);
    }
  }, [groupId, meetingId, executiveMemberId, selectExecutive]);

  useEffect(() => { void load(); }, [load]);

  const handleCheckCash = async () => {
    const cleaned = cashInBox.replace(/,/g, '').trim();
    const amount = Number(cleaned);
    if (!cleaned || !Number.isFinite(amount) || amount < 0) {
      Alert.alert('Cash Required', 'Enter the actual amount of cash in the box.');
      return;
    }
    try {
      setCheckingCash(true);
      const interestResult = await applyMeetingDayLoanInterest(groupId, meetingId);
      const result = await getMeetingCashReconciliation(meetingId, amount);
      setSigned(false);
      setCashCheck({ expectedCash: result.expectedCash, difference: result.difference, balanced: result.balanced, openingCash: result.openingCash, todaysNetCash: result.todaysNetCash });
      setBackupReceipt(null);
      if (result.balanced) {
        const interestMessage = interestResult.chargedMembers > 0
          ? ` Monthly interest was recorded for ${interestResult.chargedMembers} member(s), total ${money(interestResult.totalInterest)}.`
          : '';
        Alert.alert('Cash Verified', `Cash matches the expected amount. Continue to create the meeting backup.${interestMessage}`);
      } else {
        Alert.alert('Cash Does Not Balance', `Expected ${money(result.expectedCash)} but counted ${money(amount)}. Correct the difference before continuing.`);
      }
    } catch (error) {
      setCashCheck(null);
      Alert.alert('Unable to Check Cash', error instanceof Error ? error.message : 'Cash reconciliation could not be calculated.');
    } finally {
      setCheckingCash(false);
    }
  };

  const handleCreateBackup = async () => {
    if (!cashCheck?.balanced) {
      Alert.alert('Check Cash First', 'Cash must balance before a closing backup can be created.');
      return;
    }
    try {
      setCreatingBackup(true);
      setBackupReceipt(null);
      const result = await exportDatabaseBackup();
      if (!result.success || !result.filePath || !result.fileName) {
        throw new Error(result.error || result.message || 'A verified backup could not be created.');
      }
      const info = await FileSystem.getInfoAsync(result.filePath);
      if (!info.exists || !('size' in info) || Number(info.size) <= 0) {
        throw new Error('The backup file is missing or empty. The meeting remains open.');
      }
      const contents = await FileSystem.readAsStringAsync(result.filePath, { encoding: FileSystem.EncodingType.UTF8 });
      const parsed = JSON.parse(contents) as { version?: number; created_at?: string; tables?: Record<string, unknown> };
      const backedUpMeetings = parsed.tables?.group_meetings;
      if (
        parsed.version !== 1 ||
        typeof parsed.created_at !== 'string' ||
        !Array.isArray(backedUpMeetings) ||
        !backedUpMeetings.some((row: any) => Number(row?.id) === Number(meetingId) && row?.status === 'open')
      ) {
        throw new Error('The backup does not contain this meeting in its open state. The meeting remains open.');
      }
      setBackupReceipt({
        meetingId,
        createdAt: parsed.created_at,
        filePath: result.filePath,
        fileName: result.fileName,
        fileSize: Number(info.size),
      });
      Alert.alert('Backup Verified', 'The saved backup has been read and verified. You may continue to close the meeting.');
    } catch (error) {
      setBackupReceipt(null);
      Alert.alert('Backup Failed', error instanceof Error ? error.message : 'The backup could not be verified.');
    } finally {
      setCreatingBackup(false);
    }
  };

  const verifyBackupBeforeClose = async () => {
    if (!backupReceipt || Number(backupReceipt.meetingId) !== Number(meetingId)) {
      throw new Error('A verified backup for this meeting is required.');
    }
    const info = await FileSystem.getInfoAsync(backupReceipt.filePath);
    if (!info.exists || !('size' in info) || Number(info.size) <= 0 || Number(info.size) !== backupReceipt.fileSize) {
      throw new Error('The backup file is missing or has changed. Create a new backup before closing.');
    }
    const contents = await FileSystem.readAsStringAsync(backupReceipt.filePath, { encoding: FileSystem.EncodingType.UTF8 });
    const parsed = JSON.parse(contents) as { version?: number; created_at?: string; tables?: Record<string, unknown> };
    const meetings = parsed.tables?.group_meetings;
    if (parsed.version !== 1 || !Array.isArray(meetings) || !meetings.some((row: any) => Number(row?.id) === Number(meetingId) && row?.status === 'open')) {
      throw new Error('The backup no longer verifies for this open meeting. Create a new backup.');
    }
    return JSON.stringify({ ...backupReceipt, verified: true, verifiedAtClose: new Date().toISOString() });
  };

  const handleSign = async () => {
    try {
      setSigning(true);
      // FIX: use selectedExecutiveId, not fixed prop
      const result = await verifyMemberPasscode(selectedExecutiveId, groupId, pin.trim(), { requirePhone: false });
      if (!result.success) {
        const reasons: Record<string, string> = {
          invalid_passcode: 'Enter the 6 to 12 digit PIN.',
          not_activated: 'This executive has not set a PIN yet. Choose another executive.',
          locked: 'Too many wrong attempts. Try again in 15 minutes or choose another executive.',
          incorrect_passcode: 'Incorrect PIN.',
        };
        const code =
          (result as any).reason ??
          (result as any).code ??
          (result as any).errorCode ??
          (result as any).error ??
          (result as any).message ??
          'incorrect_passcode';
        Alert.alert('Signature Failed', reasons[code] ?? 'The executive could not be verified.');
        return;
      }
      setSigned(true);
      setPin('');
    } catch (error) {
      Alert.alert('Signature Failed', error instanceof Error ? error.message : 'The PIN could not be checked.');
    } finally {
      setSigning(false);
    }
  };

  const handleCloseMeeting = () => {
    if (!meeting || !cashCheck?.balanced || !backupReceipt || !signed) {
      Alert.alert('Closing Requirements', 'Cash must balance, a verified backup must exist and the executive must sign with their PIN before closing.');
      return;
    }
    Alert.alert('Close Meeting', 'Cash has been checked and the backup verified. Close this meeting now?', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Close Meeting',
        style: 'destructive',
        onPress: async () => {
          try {
            setClosing(true);
            const cashAmount = Number(cashInBox.replace(/,/g, '').trim());
            const latestCashCheck = await getMeetingCashReconciliation(meetingId, cashAmount);
            if (!latestCashCheck.balanced) throw new Error('Cash no longer balances. Recheck the cash before closing.');
            const receipt = await verifyBackupBeforeClose();

            // Closing summary for Bluetooth sharing (box, savings, expenses, members present).
            // Built before closing from the same figures the cash check used; null if it fails.
            const closingSummary = await prepareClosingSummary(groupId, meetingId, cashAmount);

            // 1. Close FIRST: only fast local database work happens before the screen is released.
            await closeMeeting(meetingId, selectedExecutiveId, cashAmount, true, receipt);
            await approveMeetingSummary(meetingId, selectedExecutiveId).catch(() => undefined);
            notifySyncChanged();

            // 2. Cloud backup runs in the background; it can never block or fail the closed meeting.
            void (async () => {
              try {
                const cloud = await runAutomaticCloudBackup(true);
                if (cloud.success && !cloud.skipped) toast('Cloud backup uploaded.');
                else if (!cloud.success) toast(`Cloud backup failed (${cloud.error || cloud.message}); retry from Data Backup & Restore.`);
              } catch { /* retried later */ }
            })();

            // 3. Ask before sending member SMS. finishAfterSms() runs when that window closes.
            setSmsJob({ cashInBox: cashAmount, summary: closingSummary });
          } catch (error) {
            Alert.alert('Unable to Close Meeting', error instanceof Error ? error.message : 'The meeting could not be closed.');
          } finally {
            setClosing(false);
          }
        },
      },
    ]);
  };

  const toast = (text: string) => {
    if (Platform.OS === 'android') ToastAndroid.show(text, ToastAndroid.LONG);
    else console.log('[CloseMeeting]', text);
  };

  const finishAfterSms = (report: string) => {
    const summary = smsJob?.summary;
    setSmsJob(null);
    toast(report);
    // Supervisor SMS goes after the member SMS (only one SMS run at a time).
    void sendSupervisorSmsAfterMeeting({ groupId, meetingId })
      .then((status) => { if (status.trim()) toast(status.trim()); })
      .catch(() => undefined); // retried later
    setSyncPrompt({ summary: summary ?? null });
  };

  const finishAfterSync = () => {
    const summary = syncPrompt?.summary;
    setSyncPrompt(null);
    navigation.navigate('Home');
    if (summary) void promptShareSummary(summary);
  };

  const goNext = () => {
    if (step === 0) {
      if (!cashCheck?.balanced) {
        Alert.alert('Cash Check Required', 'Check and balance the cash before moving to backup.');
        return;
      }
      setStep(1);
      return;
    }
    if (step === 1) {
      if (!backupReceipt) {
        Alert.alert('Backup Required', 'Create and verify the backup before moving to final closure.');
        return;
      }
      setStep(2);
      return;
    }
    if (step === 2) {
      if (!signed) {
        Alert.alert('Signature Required', 'The executive must enter their PIN to sign the meeting summary.');
        return;
      }
      setStep(3);
    }
  };

  if (loading) {
    return <SafeAreaView style={styles.safe}><View style={styles.center}><ActivityIndicator size="large" color="#16a34a" /><Text style={styles.muted}>Loading meeting details...</Text></View><BackButton /></SafeAreaView>;
  }

  if (!meeting) {
    return <SafeAreaView style={styles.safe}><View style={styles.center}><Text style={styles.title}>No Open Meeting</Text><TouchableOpacity style={styles.secondaryButton} onPress={() => navigation.goBack()}><Text style={styles.secondaryText}>Back</Text></TouchableOpacity></View></SafeAreaView>;
  }

  return (
    <SafeAreaView style={styles.safe}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <View style={styles.header}>
          <Text style={styles.title}>Close Meeting</Text>
          <Text style={styles.subtitle}>{groupName}</Text>
          <Text style={styles.subtitle}>Meeting #{meeting.meeting_number ?? meeting.id}</Text>
        </View>
        <View style={styles.stepBar}><Text style={[styles.stepText, step === 0 && styles.activeStep]}>1. Cash</Text><Text style={[styles.stepText, step === 1 && styles.activeStep]}>2. Backup</Text><Text style={[styles.stepText, step === 2 && styles.activeStep]}>3. Sign</Text><Text style={[styles.stepText, step === 3 && styles.activeStep]}>4. Close</Text></View>

        {step === 0 && <View style={styles.card}>
          <Text style={styles.sectionTitle}>Step 1 — Check Cash in the Box</Text>
          <Text style={styles.body}>Count the actual cash physically available and enter the amount below. The app compares it with expected cash from recorded transactions.</Text>
          <Text style={styles.label}>Actual cash in box ({cur()})</Text>
          <TextInput value={cashInBox} onChangeText={(value) => { setCashInBox(value); setCashCheck(null); setBackupReceipt(null); setSigned(false); }} keyboardType="decimal-pad" placeholder="0" placeholderTextColor="#9ca3af" style={styles.input} />
          <TouchableOpacity style={styles.primaryButton} onPress={() => void handleCheckCash()} disabled={checkingCash}>
            {checkingCash ? <ActivityIndicator color="#fff" /> : <Text style={styles.primaryText}>Check Cash</Text>}
          </TouchableOpacity>
          {cashCheck && <View style={cashCheck.balanced ? styles.goodBox : styles.badBox}>
            <Text style={styles.resultTitle}>{cashCheck.balanced ? '✓ CASH BALANCES' : '✗ CASH DOES NOT BALANCE'}</Text>
            <Text style={styles.body}>Opening cash carried forward: {money(cashCheck.openingCash)}</Text>
            <Text style={styles.body}>Today's net cash (collections less loans given and expenses): {money(cashCheck.todaysNetCash)}</Text>
            <Text style={styles.body}>Expected: {money(cashCheck.expectedCash)}</Text>
            <Text style={styles.body}>Difference: {money(Math.abs(cashCheck.difference))}</Text>
          </View>}
        </View>}

        {step === 1 && <View style={styles.card}>
          <Text style={styles.sectionTitle}>Step 2 — Create and Verify Backup</Text>
          <Text style={styles.body}>This step is available only after the cash check passes. The backup must exist, be readable, and contain this meeting in its open state.</Text>
          <TouchableOpacity style={styles.primaryButton} onPress={() => void handleCreateBackup()} disabled={creatingBackup || !cashCheck?.balanced}>
            {creatingBackup ? <ActivityIndicator color="#fff" /> : <Text style={styles.primaryText}>{backupReceipt ? 'Create New Verified Backup' : 'Create and Verify Backup'}</Text>}
          </TouchableOpacity>
          {backupReceipt && <View style={styles.goodBox}><Text style={styles.resultTitle}>✓ BACKUP VERIFIED</Text><Text style={styles.body}>{backupReceipt.fileName}</Text><Text style={styles.body}>Size: {backupReceipt.fileSize.toLocaleString()} bytes</Text></View>}
        </View>}

        {step === 2 && <View style={styles.card}>
          <Text style={styles.sectionTitle}>Step 3 — Executive Signature</Text>
          <Text style={styles.body}>Chairman, choose who is present to sign. If one person has no PIN / forgot PIN, choose another.</Text>
          <Text style={styles.label}>Choose Signer</Text>
          {executives.map((m) => (
            <TouchableOpacity
              key={m.id}
              style={[styles.signerButton, Number(m.id) === Number(selectedExecutiveId) && styles.signerSelected]}
              onPress={() => selectExecutive(Number(m.id), executives)}
            >
              <Text style={[styles.signerText, Number(m.id) === Number(selectedExecutiveId) && styles.signerTextSelected]}>
                {Number(m.id) === Number(selectedExecutiveId) ? '✓ ' : ''}{m.full_name} - {getExecutivePost(m)}
              </Text>
            </TouchableOpacity>
          ))}
          <Text style={styles.body}>Selected: {executiveName || 'Executive'} ({executivePost})</Text>
          {signed ? <View style={styles.goodBox}><Text style={styles.resultTitle}>✓ SIGNED</Text><Text style={styles.body}>{executiveName}, {executivePost}</Text></View> : <>
            <Text style={styles.label}>Executive PIN for {executiveName}</Text>
            <TextInput value={pin} onChangeText={setPin} keyboardType="number-pad" secureTextEntry maxLength={12} placeholder="••••••" placeholderTextColor="#9ca3af" style={styles.input} />
            <TouchableOpacity style={styles.primaryButton} onPress={() => void handleSign()} disabled={signing || pin.length < 6}>
              {signing ? <ActivityIndicator color="#fff" /> : <Text style={styles.primaryText}>Sign Summary</Text>}
            </TouchableOpacity>
          </>}
        </View>}

        {step === 3 && <View style={styles.card}>
          <Text style={styles.sectionTitle}>Step 4 — Close Meeting</Text>
          <Text style={styles.body}>The app will recheck cash, verify the backup, close the meeting, then ask you to send each member their SMS from this phone's SIM (no internet needed). If a check fails, the meeting stays open.</Text>
          <View style={styles.goodBox}><Text style={styles.resultTitle}>✓ Cash balanced</Text><Text style={styles.body}>✓ Backup verified</Text><Text style={styles.body}>✓ Signed by {executiveName}, {executivePost}</Text></View>
          <TouchableOpacity style={[styles.primaryButton, closing && styles.disabled]} onPress={handleCloseMeeting} disabled={closing}>
            {closing ? <ActivityIndicator color="#fff" /> : <Text style={styles.primaryText}>Close Meeting</Text>}
          </TouchableOpacity>
        </View>}

        <View style={styles.footerButtons}>
          <TouchableOpacity style={styles.secondaryButton} onPress={() => step === 0 ? navigation.goBack() : setStep((current) => current - 1)} disabled={closing}><Text style={styles.secondaryText}>Back</Text></TouchableOpacity>
          {step < 3 && <TouchableOpacity style={[styles.primaryButton, styles.nextButton, ((step === 0 && !cashCheck?.balanced) || (step === 1 && !backupReceipt) || (step === 2 && !signed)) && styles.disabled]} onPress={goNext} disabled={(step === 0 && !cashCheck?.balanced) || (step === 1 && !backupReceipt) || (step === 2 && !signed)}><Text style={styles.primaryText}>Next</Text></TouchableOpacity>}
        </View>
      </ScrollView>
      {smsJob && (
        <MeetingSmsModal
          groupId={groupId}
          heading="Meeting closed"
          sendSms={(limit, onProgress) => sendMeetingClosingSms({
            groupId, meetingId, executiveMemberId: selectedExecutiveId, cashInBox: smsJob.cashInBox, limit, onProgress,
          })}
          onFinish={finishAfterSms}
        />
      )}
      {syncPrompt ? <SyncAfterMeetingModal groupId={groupId} onDone={finishAfterSync} /> : null}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#f5f7f5' },
  content: { padding: 16, paddingBottom: 36 },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: 24 },
  header: { backgroundColor: '#16a34a', borderRadius: 14, padding: 18, marginBottom: 14 },
  title: { color: '#fff', fontSize: 24, fontWeight: '800' },
  subtitle: { color: '#fff', marginTop: 5, opacity: 0.92 },
  stepBar: { flexDirection: 'row', justifyContent: 'space-between', backgroundColor: '#fff', borderRadius: 10, padding: 12, marginBottom: 14 },
  stepText: { color: '#6b7280', fontWeight: '700', fontSize: 12 },
  activeStep: { color: '#16a34a' },
  card: { backgroundColor: '#fff', borderRadius: 14, padding: 16, marginBottom: 14, elevation: 2 },
  sectionTitle: { color: '#111827', fontSize: 18, fontWeight: '800', marginBottom: 10 },
  body: { color: '#4b5563', fontSize: 14, lineHeight: 20, marginBottom: 8 },
  label: { color: '#374151', fontWeight: '700', marginTop: 8, marginBottom: 7 },
  input: { borderWidth: 1, borderColor: '#d1d5db', borderRadius: 10, padding: 13, fontSize: 18, color: '#111827' },
  primaryButton: { backgroundColor: '#16a34a', borderRadius: 10, minHeight: 48, paddingHorizontal: 16, alignItems: 'center', justifyContent: 'center', marginTop: 14 },
  primaryText: { color: '#fff', fontWeight: '800', fontSize: 15 },
  secondaryButton: { borderColor: '#16a34a', borderWidth: 1.5, borderRadius: 10, minHeight: 48, paddingHorizontal: 22, alignItems: 'center', justifyContent: 'center', marginTop: 14 },
  secondaryText: { color: '#166534', fontWeight: '800' },
  footerButtons: { flexDirection: 'row', gap: 10, justifyContent: 'space-between' },
  nextButton: { flex: 1 },
  disabled: { opacity: 0.45 },
  goodBox: { backgroundColor: '#f0fdf4', borderRadius: 10, padding: 12, marginTop: 12 },
  badBox: { backgroundColor: '#fef2f2', borderRadius: 10, padding: 12, marginTop: 12 },
  resultTitle: { color: '#166534', fontWeight: '900', marginBottom: 6 },
  muted: { color: '#6b7280', marginTop: 10 },
  signerButton: { borderWidth: 1, borderColor: '#d1d5db', borderRadius: 10, padding: 12, marginBottom: 8 },
  signerSelected: { borderColor: '#16a34a', backgroundColor: '#f0fdf4', borderWidth: 2 },
  signerText: { color: '#374151', fontWeight: '700', fontSize: 14 },
  signerTextSelected: { color: '#166534' },
});
