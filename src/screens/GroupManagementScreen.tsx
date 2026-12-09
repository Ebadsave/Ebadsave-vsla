import React, { useCallback, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Modal,
  Platform,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';

import type { RootStackParamList } from '../../App';

import {
  clearHistoricalMigrationAndOtherFunds,
  clearOldMeetingTransactions,
  getGroupById,
  getGroupOnboardingLock,
  getMembersByGroupId,
  getOpenMeeting,
  getHomeDashboardSummary,
  verifyHistoricalChairpersonPin,
  verifyMemberPasscode,
} from '../database/database';

type Props = NativeStackScreenProps<RootStackParamList, 'GroupManagement'>;
type ClearOption = 'meetings' | 'historical';
type MemberForApproval = {
  id: number;
  full_name: string;
  role?: string;
  assigned_roles?: string;
};

const memberRoles = (member: MemberForApproval): string[] =>
  [member.role || '', ...(member.assigned_roles || '').split(',')]
    .map((role) => role.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' '))
    .filter(Boolean);

export default function GroupManagementScreen({ route, navigation }: Props) {
  const { groupId, executiveMemberId } = route.params;

  const [loading, setLoading] = useState(true);
  const [groupName, setGroupName] = useState('');
  const [groupNumber, setGroupNumber] = useState('');
  const [memberCount, setMemberCount] = useState(0);
  const [dashboardSummary, setDashboardSummary] = useState<Awaited<ReturnType<typeof getHomeDashboardSummary>> | null>(null);
  const [onboardingMode, setOnboardingMode] = useState<'new' | 'existing'>('new');
  const [onboardingLocked, setOnboardingLocked] = useState(false);

  const [clearSheetVisible, setClearSheetVisible] = useState(false);
  const [clearStep, setClearStep] = useState<'choose' | 'verify'>('choose');
  const [clearOption, setClearOption] = useState<ClearOption | null>(null);
  const [chairperson, setChairperson] = useState<MemberForApproval | null>(null);
  const [executiveApprover, setExecutiveApprover] = useState<MemberForApproval | null>(null);
  const [chairpersonPin, setChairpersonPin] = useState('');
  const [executivePin, setExecutivePin] = useState('');
  const [showChairpersonPin, setShowChairpersonPin] = useState(false);
  const [showExecutivePin, setShowExecutivePin] = useState(false);
  const [clearing, setClearing] = useState(false);

  const loadManagementState = useCallback(async () => {
    try {
      setLoading(true);
      const group = await getGroupById(groupId);
      if (group) {
        setGroupName(group.group_name || '');
        setGroupNumber(group.group_number !== undefined ? `KYA ${group.group_number}` : '');
      }
      const onboardingState = await getGroupOnboardingLock(groupId);
      setOnboardingMode(onboardingState.onboarding_mode);
      setOnboardingLocked(onboardingState.onboarding_locked);
      const members = await getMembersByGroupId(groupId);
      setMemberCount(Array.isArray(members) ? members.length : 0);
      setDashboardSummary(await getHomeDashboardSummary(groupId));
    } catch (error) {
      console.error('Failed to load group management:', error);
      Alert.alert('Error', error instanceof Error ? error.message : 'Unable to load group management.');
    } finally {
      setLoading(false);
    }
  }, [groupId]);

  useFocusEffect(useCallback(() => { loadManagementState(); }, [loadManagementState]));

  const handleAddMembers = () => navigation.navigate('AddMembers', { groupId });

  const openBackupRestore = () => navigation.navigate('CloudHome');

  const openHistoricalMigration = () => {
    navigation.navigate('HistoricalMigration', { groupId, executiveMemberId });
  };

  const openHistoricalReview = () => {
    navigation.navigate('HistoricalMigrationReview', { groupId, executiveMemberId });
  };

  const openShareOutPreview = () => {
    navigation.navigate('ShareOutCalculation', { groupId, executiveMemberId });
  };

  const openMemberCollection = async () => {
    if (!executiveMemberId) {
      Alert.alert('Executive Required', 'Assign an active executive before opening Member Collection.');
      return;
    }
    const meeting = await getOpenMeeting(groupId);
    if (!meeting) {
      Alert.alert('No Current Meeting', 'Start a meeting before collecting member savings.');
      return;
    }
    navigation.navigate('Savings', { groupId, executiveMemberId, meetingId: meeting.id });
  };

  const openMiscellaneousTransactions = () => {
    navigation.navigate('MiscellaneousTransactions', { groupId, executiveMemberId });
  };

  const formatMoney = (value: number | null | undefined) =>
    `${dashboardSummary?.currency || 'UGX'} ${Number(value || 0).toLocaleString()}`;




  const closeClearSheet = () => {
    setClearSheetVisible(false);
    setClearStep('choose');
    setClearOption(null);
    setChairpersonPin('');
    setExecutivePin('');
    setShowChairpersonPin(false);
    setShowExecutivePin(false);
  };

  const chooseClearOption = async (option: ClearOption) => {
    try {
      const members = await getMembersByGroupId(groupId);
      const chair = members.find((member) => {
        const roles = memberRoles(member);
        return roles.includes('chairperson') || roles.includes('chairman') || roles.includes('chair');
      });
      const secretaryOrTreasurer = members.find((member) => {
        const roles = memberRoles(member);
        return member.id !== chair?.id && roles.includes('secretary');
      }) || members.find((member) =>
        member.id !== chair?.id && memberRoles(member).includes('treasurer'),
      );

      if (!chair) {
        Alert.alert('Chairperson Required', 'No active Chairperson is assigned to this group. No data was cleared.');
        return;
      }
      if (!secretaryOrTreasurer) {
        Alert.alert('Secretary or Treasurer Required', 'No active Secretary or Treasurer is assigned to this group. No data was cleared.');
        return;
      }
      setChairperson({ id: chair.id, full_name: chair.full_name, role: chair.role, assigned_roles: chair.assigned_roles });
      setExecutiveApprover({ id: secretaryOrTreasurer.id, full_name: secretaryOrTreasurer.full_name, role: secretaryOrTreasurer.role, assigned_roles: secretaryOrTreasurer.assigned_roles });
      setClearOption(option);
      setChairpersonPin('');
      setExecutivePin('');
      setClearStep('verify');
    } catch (error) {
      Alert.alert('Unable to Continue', error instanceof Error ? error.message : 'Could not load the group approvers.');
    }
  };

  const verifyAndClear = async () => {
    if (!clearOption || !chairperson || !executiveApprover) return;
    if (!chairpersonPin.trim() || !executivePin.trim()) {
      Alert.alert('Both PINs Required', 'Enter the Chairperson PIN and the Secretary or Treasurer PIN.');
      return;
    }
    setClearing(true);
    try {
      const chairResult = await verifyHistoricalChairpersonPin(groupId, chairperson.id, chairpersonPin.trim());
      const executiveResult = await verifyMemberPasscode(executiveApprover.id, groupId, executivePin.trim(), { requirePhone: false });
      if (!chairResult.success || !executiveResult.success) {
        Alert.alert('Verification Failed', 'One PIN is wrong, not cleared.');
        return;
      }

      if (clearOption === 'meetings') {
        const result = await clearOldMeetingTransactions(groupId);
        if (result.already_cleared) {
          Alert.alert('Already Cleared', 'Old meeting data has already been cleared once for this group.');
        } else {
          Alert.alert('Clear Completed', `${result.transactions_reversed} meeting transactions reversed and ${result.loans_cancelled} loans cancelled. Audit records were retained.`);
        }
      } else {
        const result = await clearHistoricalMigrationAndOtherFunds(groupId);
        if (result.already_cleared) {
          Alert.alert('Already Cleared', 'Historical migration and other fund records have already been cleared once for this group.');
        } else {
          Alert.alert('Clear Completed', `${result.transactions_reversed} financial transactions reversed and ${result.loans_cancelled} loans cancelled. Members, group details and setup rules were kept.`);
        }
      }
      closeClearSheet();
      await loadManagementState();
    } catch (error) {
      console.error('Group data clear failed:', error);
      Alert.alert('Clear Failed', error instanceof Error ? error.message : 'The records were not cleared.');
    } finally {
      setClearing(false);
    }
  };

  if (loading) {
    return (
      <SafeAreaView style={styles.container}>
        <View style={styles.loadingContainer}>
          <ActivityIndicator size="large" color="#16a34a" />
          <Text style={styles.loadingText}>Loading group management...</Text>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.header}>
        <View style={styles.headerInfo}>
          <Text style={styles.headerTitle}>Group Management</Text>
          <Text style={styles.groupName}>{groupName || 'Ebadsave VSLA Group'}</Text>
          {groupNumber ? <Text style={styles.groupNumber}>{groupNumber}</Text> : null}
        </View>
      </View>

      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <View style={styles.infoCard}>
          <Text style={styles.infoLabel}>Registered Members</Text>
          <Text style={styles.infoValue}>{memberCount}</Text>
        </View>

        <View style={[styles.onboardingCard, onboardingLocked && styles.onboardingLockedCard]}>
          <View style={styles.onboardingHeader}>
            <Text style={styles.onboardingTitle}>{onboardingMode === 'existing' ? 'Existing Group Onboarding' : 'New Group Setup'}</Text>
            <View style={[styles.onboardingBadge, onboardingLocked && styles.onboardingBadgeLocked]}>
              <Text style={styles.onboardingBadgeText}>{onboardingLocked ? 'LOCKED' : 'OPEN'}</Text>
            </View>
          </View>
          <Text style={styles.onboardingDescription}>
            {onboardingLocked
              ? 'Opening balances are locked because the second digital meeting has been closed. Use an authorised adjustment with an audit record for any genuine correction.'
              : onboardingMode === 'existing'
                ? 'Existing balances can be entered and verified before the second digital meeting is closed.'
                : 'This group starts with zero opening balances.'}
          </Text>
        </View>



        <View style={styles.statusCard}>
          <Text style={styles.sectionHeading}>Database Status</Text>
          {dashboardSummary ? (
            <>
              <Text style={styles.statusLine}>Total Savings: {formatMoney(dashboardSummary.savings)}</Text>
              <Text style={styles.statusLine}>Loan Fund (Cash in Box): {dashboardSummary.loanFundPending ? 'PENDING' : formatMoney(dashboardSummary.loanFund)}</Text>
              <Text style={styles.statusLine}>Loans Out: {formatMoney(dashboardSummary.loansOut)}</Text>
              <Text style={styles.statusLine}>Fund Balance: {dashboardSummary.loanFundPending ? 'PENDING' : formatMoney(dashboardSummary.fundBalance)}</Text>
              <Text style={styles.statusLine}>Insurance: {formatMoney(dashboardSummary.insuranceFund)}</Text>
              <Text style={styles.statusLine}>Fines: {formatMoney(dashboardSummary.fines)}</Text>
              <Text style={styles.statusLine}>Active Members: {dashboardSummary.members}</Text>
              <Text style={styles.statusNote}>
                {dashboardSummary.historicalPending
                  ? 'Historical records are awaiting confirmation and are not included in Home totals.'
                  : 'Totals are loaded from this group’s local database.'}
              </Text>
            </>
          ) : (
            <Text style={styles.statusLine}>Database totals are not available yet.</Text>
          )}
        </View>

        <Text style={styles.sectionHeading}>Group Management</Text>

        <TouchableOpacity
          style={styles.clearOldDataButton}
          onPress={() => { setClearStep('choose'); setClearSheetVisible(true); }}
          activeOpacity={0.85}
        >
          <Text style={styles.clearOldDataTitle}>Clear Old Data</Text>
          <Text style={styles.clearOldDataDescription}>
            Choose which old records to clear. Chairperson and Secretary/Treasurer PINs are both required.
          </Text>
        </TouchableOpacity>

        <TouchableOpacity style={styles.menuButton} onPress={openBackupRestore} activeOpacity={0.85}>
          <View style={styles.iconCircle}><Text style={styles.iconText}>↻</Text></View>
          <View style={styles.menuTextArea}>
            <Text style={styles.menuTitle}>Backup and Restore</Text>
            <Text style={styles.menuDescription}>Open the group backup and restore tools.</Text>
          </View>
          <Text style={styles.arrow}>›</Text>
        </TouchableOpacity>

        <TouchableOpacity style={styles.menuButton} onPress={handleAddMembers} activeOpacity={0.85}>
          <View style={styles.iconCircle}><Text style={styles.iconText}>+</Text></View>
          <View style={styles.menuTextArea}>
            <Text style={styles.menuTitle}>Add Members</Text>
            <Text style={styles.menuDescription}>Register members and manage executive roles.</Text>
          </View>
          <Text style={styles.arrow}>›</Text>
        </TouchableOpacity>

        <TouchableOpacity style={styles.menuButton} onPress={openHistoricalMigration} activeOpacity={0.85}>
          <View style={styles.iconCircle}><Text style={styles.iconText}>H</Text></View>
          <View style={styles.menuTextArea}>
            <Text style={styles.menuTitle}>Historical Ledger Migration</Text>
            <Text style={styles.menuDescription}>Enter opening balances and old passbook records.</Text>
          </View>
          <Text style={styles.arrow}>›</Text>
        </TouchableOpacity>

        <TouchableOpacity style={styles.menuButton} onPress={openHistoricalReview} activeOpacity={0.85}>
          <View style={styles.iconCircle}><Text style={styles.iconText}>R</Text></View>
          <View style={styles.menuTextArea}>
            <Text style={styles.menuTitle}>Review Historical Records</Text>
            <Text style={styles.menuDescription}>Review saved historical records for this group.</Text>
          </View>
          <Text style={styles.arrow}>›</Text>
        </TouchableOpacity>

        <TouchableOpacity style={styles.menuButton} onPress={openShareOutPreview} activeOpacity={0.85}>
          <View style={styles.iconCircle}><Text style={styles.iconText}>%</Text></View>
          <View style={styles.menuTextArea}>
            <Text style={styles.menuTitle}>Share-out Calculation Preview</Text>
            <Text style={styles.menuDescription}>Preview member share-out calculations.</Text>
          </View>
          <Text style={styles.arrow}>›</Text>
        </TouchableOpacity>

        <TouchableOpacity style={styles.menuButton} onPress={() => void openMemberCollection()} activeOpacity={0.85}>
          <View style={styles.iconCircle}><Text style={styles.iconText}>$</Text></View>
          <View style={styles.menuTextArea}>
            <Text style={styles.menuTitle}>Member Collection</Text>
            <Text style={styles.menuDescription}>Open member savings collection for the current meeting.</Text>
          </View>
          <Text style={styles.arrow}>›</Text>
        </TouchableOpacity>

        <TouchableOpacity style={styles.menuButton} onPress={openMiscellaneousTransactions} activeOpacity={0.85}>
          <View style={styles.iconCircle}><Text style={styles.iconText}>…</Text></View>
          <View style={styles.menuTextArea}>
            <Text style={styles.menuTitle}>Miscellaneous Transactions</Text>
            <Text style={styles.menuDescription}>Record miscellaneous income and expenditure.</Text>
          </View>
          <Text style={styles.arrow}>›</Text>
        </TouchableOpacity>

        <TouchableOpacity style={styles.backButton} onPress={() => navigation.goBack()} activeOpacity={0.8}>
          <Text style={styles.backButtonText}>Back</Text>
        </TouchableOpacity>
      </ScrollView>

      <Modal visible={clearSheetVisible} transparent animationType="slide" onRequestClose={closeClearSheet}>
        <KeyboardAvoidingView style={styles.modalOverlay} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
          <View style={styles.clearSheet}>
            <View style={styles.sheetHandle} />
            <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.sheetContent}>
              {clearStep === 'choose' ? (
                <>
                  <Text style={styles.sheetTitle}>Clear Old Data</Text>
                  <Text style={styles.sheetDescription}>Choose one action. Nothing will be cleared until both authorised PINs are verified.</Text>
                  <TouchableOpacity style={styles.optionButton} onPress={() => chooseClearOption('meetings')}>
                    <Text style={styles.optionTitle}>Clear Old Meeting Data</Text>
                    <Text style={styles.optionDescription}>Reverse old meeting transactions only. Historical Migration records are kept.</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.optionButtonDanger} onPress={() => chooseClearOption('historical')}>
                    <Text style={styles.optionTitle}>Clear Historical Migration Data</Text>
                    <Text style={styles.optionDescription}>Reverse all group financial transactions, clear historical and other fund effects, and zero opening balances. Members and setup rules remain.</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.cancelButton} onPress={closeClearSheet}><Text style={styles.cancelButtonText}>Cancel</Text></TouchableOpacity>
                </>
              ) : (
                <>
                  <Text style={styles.sheetTitle}>Verify Both PINs</Text>
                  <Text style={styles.sheetDescription}>
                    {clearOption === 'meetings' ? 'Clear Old Meeting Data' : 'Clear Historical Migration Data'}
                  </Text>
                  <Text style={styles.approverLabel}>Chairperson: {chairperson?.full_name || 'Not assigned'}</Text>
                  <View style={styles.pinRow}>
                    <TextInput style={styles.pinInput} value={chairpersonPin} onChangeText={setChairpersonPin} placeholder="Chairperson PIN" keyboardType="number-pad" secureTextEntry={!showChairpersonPin} maxLength={12} />
                    <TouchableOpacity style={styles.eyeButton} onPress={() => setShowChairpersonPin((value) => !value)}><Text style={styles.eyeText}>{showChairpersonPin ? 'Hide' : 'Show'}</Text></TouchableOpacity>
                  </View>
                  <Text style={styles.approverLabel}>{(executiveApprover ? memberRoles(executiveApprover).includes('treasurer') : false) ? 'Treasurer' : 'Secretary'}: {executiveApprover?.full_name || 'Not assigned'}</Text>
                  <View style={styles.pinRow}>
                    <TextInput style={styles.pinInput} value={executivePin} onChangeText={setExecutivePin} placeholder="Secretary / Treasurer PIN" keyboardType="number-pad" secureTextEntry={!showExecutivePin} maxLength={12} />
                    <TouchableOpacity style={styles.eyeButton} onPress={() => setShowExecutivePin((value) => !value)}><Text style={styles.eyeText}>{showExecutivePin ? 'Hide' : 'Show'}</Text></TouchableOpacity>
                  </View>
                  <Text style={styles.warningText}>If either PIN is incorrect, no records will be cleared.</Text>
                  <TouchableOpacity style={[styles.verifyButton, clearing && styles.disabledVerifyButton]} onPress={verifyAndClear} disabled={clearing}>
                    {clearing ? <ActivityIndicator color="#ffffff" /> : <Text style={styles.verifyButtonText}>VERIFY &amp; CLEAR</Text>}
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.cancelButton} onPress={() => { setClearStep('choose'); setChairpersonPin(''); setExecutivePin(''); }} disabled={clearing}><Text style={styles.cancelButtonText}>Back to Options</Text></TouchableOpacity>
                </>
              )}
            </ScrollView>
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#ffffff' },
  loadingContainer: { flex: 1, justifyContent: 'center', alignItems: 'center' },
  loadingText: { marginTop: 12, color: '#374151', fontSize: 15 },
  header: { backgroundColor: '#16a34a', paddingHorizontal: 18, paddingVertical: 18 },
  headerInfo: { alignItems: 'flex-start' },
  headerTitle: { color: '#ffffff', fontSize: 24, fontWeight: '800' },
  groupName: { marginTop: 5, color: '#ffffff', fontSize: 16, fontWeight: '600' },
  groupNumber: { marginTop: 3, color: '#dcfce7', fontSize: 13, fontWeight: '700' },
  content: { padding: 18, paddingBottom: 30 },
  sectionHeading: { color: '#111827', fontSize: 18, fontWeight: '800', marginTop: 12, marginBottom: 10 },
  statusCard: { borderWidth: 1, borderColor: '#d1d5db', borderRadius: 12, padding: 15, marginBottom: 18, backgroundColor: '#f9fafb' },
  statusLine: { color: '#374151', fontSize: 13, lineHeight: 21 },
  statusNote: { color: '#166534', fontSize: 12, lineHeight: 18, marginTop: 8 },
  infoCard: { borderWidth: 1, borderColor: '#e5e7eb', borderRadius: 12, padding: 15, marginBottom: 14, backgroundColor: '#ffffff' },
  infoLabel: { color: '#6b7280', fontSize: 13 },
  infoValue: { marginTop: 4, color: '#111827', fontSize: 24, fontWeight: '800' },
  onboardingCard: { borderWidth: 1, borderColor: '#bbf7d0', borderRadius: 12, padding: 15, marginBottom: 14, backgroundColor: '#f0fdf4' },
  onboardingLockedCard: { borderColor: '#fecaca', backgroundColor: '#fef2f2' },
  onboardingHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  onboardingTitle: { flex: 1, color: '#166534', fontSize: 15, fontWeight: '800' },
  onboardingBadge: { borderRadius: 6, paddingHorizontal: 8, paddingVertical: 4, backgroundColor: '#16a34a' },
  onboardingBadgeLocked: { backgroundColor: '#dc2626' },
  onboardingBadgeText: { color: '#ffffff', fontSize: 10, fontWeight: '800' },
  onboardingDescription: { marginTop: 8, color: '#374151', fontSize: 13, lineHeight: 19 },
  currentMeetingCard: { borderWidth: 2, borderColor: '#16a34a', borderRadius: 12, padding: 16, marginBottom: 14, backgroundColor: '#f0fdf4' },
  currentMeetingHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  currentMeetingTitle: { color: '#15803d', fontSize: 18, fontWeight: '800' },
  openBadge: { backgroundColor: '#16a34a', borderRadius: 6, paddingHorizontal: 9, paddingVertical: 5 },
  openBadgeText: { color: '#ffffff', fontSize: 11, fontWeight: '800' },
  currentMeetingNumber: { marginTop: 12, color: '#111827', fontSize: 20, fontWeight: '700' },
  currentMeetingDate: { marginTop: 4, color: '#6b7280', fontSize: 13 },
  currentMeetingDescription: { marginTop: 10, color: '#374151', fontSize: 14, lineHeight: 20 },
  continueButton: { marginTop: 15, backgroundColor: '#16a34a', borderRadius: 8, paddingVertical: 12, alignItems: 'center' },
  continueButtonText: { color: '#ffffff', fontSize: 15, fontWeight: '700' },
  menuButton: { flexDirection: 'row', alignItems: 'center', borderWidth: 1, borderColor: '#e5e7eb', borderRadius: 12, padding: 14, marginBottom: 12, backgroundColor: '#ffffff' },
  disabledMenuButton: { opacity: 0.55 },
  iconCircle: { width: 44, height: 44, borderRadius: 22, backgroundColor: '#dcfce7', justifyContent: 'center', alignItems: 'center' },
  iconText: { color: '#16a34a', fontSize: 25, fontWeight: '700' },
  menuTextArea: { flex: 1, marginLeft: 12 },
  menuTitle: { color: '#111827', fontSize: 17, fontWeight: '700' },
  menuDescription: { marginTop: 3, color: '#6b7280', fontSize: 13, lineHeight: 18 },
  arrow: { marginLeft: 8, color: '#16a34a', fontSize: 30, fontWeight: '400' },
  clearOldDataButton: { borderRadius: 12, padding: 16, marginTop: 2, marginBottom: 12, backgroundColor: '#fff7ed', borderWidth: 1, borderColor: '#fed7aa' },
  clearOldDataTitle: { color: '#9a3412', fontSize: 17, fontWeight: '800' },
  clearOldDataDescription: { color: '#7c2d12', fontSize: 13, lineHeight: 19, marginTop: 4 },
  rulesCard: { marginTop: 8, borderRadius: 12, backgroundColor: '#f9fafb', padding: 15 },
  rulesTitle: { color: '#111827', fontSize: 16, fontWeight: '700', marginBottom: 8 },
  rule: { color: '#4b5563', fontSize: 13, lineHeight: 20, marginTop: 3 },
  backButton: { marginTop: 16, borderWidth: 1, borderColor: '#d1d5db', borderRadius: 9, paddingVertical: 13, alignItems: 'center' },
  backButtonText: { color: '#374151', fontSize: 15, fontWeight: '600' },
  modalOverlay: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.45)' },
  clearSheet: { maxHeight: '92%', backgroundColor: '#ffffff', borderTopLeftRadius: 20, borderTopRightRadius: 20, paddingTop: 10 },
  sheetHandle: { width: 42, height: 5, borderRadius: 3, backgroundColor: '#d1d5db', alignSelf: 'center', marginBottom: 10 },
  sheetContent: { paddingHorizontal: 20, paddingBottom: 28 },
  sheetTitle: { color: '#111827', fontSize: 21, fontWeight: '800', marginBottom: 7 },
  sheetDescription: { color: '#4b5563', fontSize: 14, lineHeight: 20, marginBottom: 16 },
  optionButton: { borderWidth: 1, borderColor: '#d1d5db', borderRadius: 12, padding: 15, marginBottom: 12 },
  optionButtonDanger: { borderWidth: 1, borderColor: '#fecaca', backgroundColor: '#fff7f7', borderRadius: 12, padding: 15, marginBottom: 12 },
  optionTitle: { color: '#111827', fontSize: 16, fontWeight: '800' },
  optionDescription: { color: '#4b5563', fontSize: 13, lineHeight: 19, marginTop: 5 },
  approverLabel: { color: '#374151', fontSize: 13, fontWeight: '700', marginBottom: 6, marginTop: 5 },
  pinRow: { flexDirection: 'row', alignItems: 'center', marginBottom: 12 },
  pinInput: { flex: 1, borderWidth: 1, borderColor: '#d1d5db', borderRadius: 9, paddingHorizontal: 13, paddingVertical: 12, color: '#111827', fontSize: 16 },
  eyeButton: { paddingHorizontal: 12, paddingVertical: 12, marginLeft: 7, borderRadius: 8, backgroundColor: '#f3f4f6' },
  eyeText: { color: '#166534', fontWeight: '700' },
  warningText: { color: '#b91c1c', fontSize: 13, marginTop: 2, marginBottom: 14 },
  verifyButton: { backgroundColor: '#16a34a', borderRadius: 10, paddingVertical: 15, alignItems: 'center', justifyContent: 'center' },
  disabledVerifyButton: { opacity: 0.65 },
  verifyButtonText: { color: '#ffffff', fontSize: 15, fontWeight: '800' },
  cancelButton: { marginTop: 10, borderWidth: 1, borderColor: '#d1d5db', borderRadius: 9, paddingVertical: 13, alignItems: 'center' },
  cancelButtonText: { color: '#374151', fontSize: 14, fontWeight: '700' },
});
