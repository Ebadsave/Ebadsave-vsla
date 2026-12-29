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
  deleteHistoricalRecordsPermanently,
  deleteMeetingRecordsPermanently,
  getGroupById,
  getGroupOnboardingLock,
  getMembersByGroupId,
  getOpenMeeting,
  getHomeDashboardSummary,
  postponeMeetingDate,
  verifyHistoricalChairpersonPin,
} from '../database/database';
import { sendPostponementSms, type PostponementSmsParams } from '../services/postponementSms';
import BackButton from '../components/BackButton';
import { startTap } from '../utils/latestTap';

type Props = NativeStackScreenProps<RootStackParamList, 'GroupManagement'>;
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

  const [postponeOpen, setPostponeOpen] = useState(false);
  const localToday = (() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })();
  const [postponeOriginalDate, setPostponeOriginalDate] = useState(localToday);
  const [postponeNewDate, setPostponeNewDate] = useState('');
  const [postponeReason, setPostponeReason] = useState('');
  const [noMeetingPeriod, setNoMeetingPeriod] = useState(false);
  const [postponeEndDate, setPostponeEndDate] = useState('');
  const [postponing, setPostponing] = useState(false);
  const [postponePin, setPostponePin] = useState('');
  const [postponeProgress, setPostponeProgress] = useState('');

  const [deleteSheetVisible, setDeleteSheetVisible] = useState(false);
  const [deleteAction, setDeleteAction] = useState<'historical' | 'meetings'>('historical');
  const [chairperson, setChairperson] = useState<MemberForApproval | null>(null);
  const [chairpersonPin, setChairpersonPin] = useState('');
  const [showChairpersonPin, setShowChairpersonPin] = useState(false);
  const [deleting, setDeleting] = useState(false);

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

  const runPostponementSms = async (details: PostponementSmsParams) => {
    const result = await sendPostponementSms(details, (done, total) => setPostponeProgress(`Sending SMS ${done}/${total}...`));
    const lines = [
      `Members: ${result.sent > 0 || result.skipped > 0 ? `${result.sent + result.skipped} sent` : 'none sent'}${result.failed > 0 ? `, ${result.failed} failed` : ''}${result.noPhone > 0 ? `, ${result.noPhone} without a valid phone` : ''}.`,
      result.supervisor === 'sent' ? 'Supervisor: sent.' : result.supervisor === 'failed' ? 'Supervisor: failed.' : 'Supervisor: not set up.',
    ];
    if (result.permissionDenied) lines.push('SMS permission was refused, so nothing could be sent.');
    return { result, text: lines.join('\n') };
  };

  const handlePostponeMeeting = () => {
    if (postponing) return;
    if (!executiveMemberId) {
      Alert.alert('Executive Required', 'Assign an active executive before postponing a meeting.');
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(postponeOriginalDate) || !/^\d{4}-\d{2}-\d{2}$/.test(postponeNewDate)) {
      Alert.alert('Meeting Dates', 'Enter both dates using YYYY-MM-DD format.');
      return;
    }
    if (noMeetingPeriod && !/^\d{4}-\d{2}-\d{2}$/.test(postponeEndDate)) {
      Alert.alert('Check Dates', 'Enter the end of the period as YYYY-MM-DD.');
      return;
    }
    if (!postponeReason.trim()) {
      Alert.alert('Reason Required', 'Enter why there is no meeting.');
      return;
    }
    if (!postponePin.trim()) {
      Alert.alert('Executive Signature Required', 'The executive must enter their PIN to sign this postponement. Nothing changes until it is signed.');
      return;
    }
    Alert.alert(
      noMeetingPeriod ? 'Confirm No Meeting Period' : 'Confirm Cancelled Meeting',
      `${noMeetingPeriod ? `No meetings from ${postponeOriginalDate} to ${postponeEndDate}` : `Cancel the meeting of ${postponeOriginalDate}`}. Next meeting: ${postponeNewDate}. Loans due ${noMeetingPeriod ? 'in this period' : 'that day'} must be cleared on ${postponeNewDate}. Their interest is frozen ${noMeetingPeriod ? 'during the period only' : 'until then'}. All active members and the supervisor will be sent an SMS.`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Sign & Confirm', style: 'destructive', onPress: () => { void (async () => {
          try {
            setPostponing(true);
            setPostponeProgress('Signing...');
            // Throws (and changes nothing) when the PIN is wrong.
            const result = await postponeMeetingDate(groupId, executiveMemberId, postponeOriginalDate, postponeNewDate, postponeReason, postponePin.trim(), noMeetingPeriod ? postponeEndDate : undefined);
            setPostponePin('');
            const details: PostponementSmsParams = {
              groupId,
              postponementId: result.postponementId,
              originalDate: postponeOriginalDate,
              newDate: postponeNewDate,
              repaymentDate: result.newRepaymentDate,
              reason: postponeReason,
              periodEnd: noMeetingPeriod ? postponeEndDate : undefined,
            };
            let smsText = '';
            let failed = 0;
            try {
              const sms = await runPostponementSms(details);
              smsText = `\n\n${sms.text}`;
              failed = sms.result.failed + (sms.result.supervisor === 'failed' ? 1 : 0);
            } catch (smsError) {
              smsText = '\n\nSMS could not be sent this time.';
              failed = 1;
            }
            const frozenPeriod = noMeetingPeriod ? `${postponeOriginalDate} to ${postponeEndDate}` : `${postponeOriginalDate} to ${postponeNewDate}`;
            const message = `Signed. Next meeting: ${postponeNewDate}.\n\nLoans moved: ${result.frozenLoanCount}\nOriginal due: ${noMeetingPeriod ? `${postponeOriginalDate} to ${postponeEndDate}` : postponeOriginalDate}\nFrozen period: ${frozenPeriod}\nNew due date: ${result.newRepaymentDate}\nMust be cleared on ${result.newRepaymentDate}.${smsText}`;
            setPostponeReason('');
            setPostponeNewDate('');
            setPostponeEndDate('');
            setPostponeOpen(false);
            if (failed > 0) {
              Alert.alert('No Meeting Saved', message, [
                { text: 'Close', style: 'cancel' },
                { text: 'Retry failed SMS', onPress: () => { void (async () => {
                  try {
                    setPostponing(true);
                    const retry = await runPostponementSms(details);
                    Alert.alert('Postponement SMS', retry.text);
                  } catch (retryError) {
                    Alert.alert('Postponement SMS', retryError instanceof Error ? retryError.message : 'SMS could not be sent.');
                  } finally {
                    setPostponing(false);
                    setPostponeProgress('');
                  }
                })(); } },
              ]);
            } else {
              Alert.alert('No Meeting Saved', message);
            }
          } catch (error) {
            Alert.alert('Unable to Save', error instanceof Error ? error.message : 'The change could not be saved.');
          } finally {
            setPostponing(false);
            setPostponeProgress('');
          }
        })(); } },
      ],
    );
  };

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

  const openProfitPerShare = () => {
    navigation.navigate('ProfitPerShare', { groupId, executiveMemberId });
  };

  const openRotatingFund = () => {
    navigation.navigate('RotatingFund', { groupId, executiveMemberId, currency: dashboardSummary?.currency || 'UGX' });
  };

  const openMemberCollection = async () => {
    if (!executiveMemberId) {
      Alert.alert('Executive Required', 'Assign an active executive before opening Member Collection.');
      return;
    }
    const isLatestTap = startTap();
    const meeting = await getOpenMeeting(groupId);
    if (!isLatestTap() || !navigation.isFocused()) return;
    if (!meeting) {
      Alert.alert('No Current Meeting', 'Start a meeting before collecting member savings.');
      return;
    }
    navigation.navigate('FinancialTransactions', { groupId, meetingId: meeting.id, executiveMemberId });
  };

  const openMiscellaneousTransactions = () => {
    navigation.navigate('MiscellaneousTransactions', { groupId, executiveMemberId });
  };

  const formatMoney = (value: number | null | undefined) =>
    `${dashboardSummary?.currency || 'UGX'} ${Number(value || 0).toLocaleString()}`;




  const closeDeleteSheet = () => {
    setDeleteSheetVisible(false);
    setChairperson(null);
    setChairpersonPin('');
    setShowChairpersonPin(false);
  };

  const openDeleteSheet = async (action: 'historical' | 'meetings') => {
    try {
      const members = await getMembersByGroupId(groupId);
      const chair = members.find((member) => {
        const roles = memberRoles(member);
        return roles.includes('chairperson') || roles.includes('chairman') || roles.includes('chair');
      });
      if (!chair) {
        Alert.alert('Chairperson Required', 'Assign an active Chairperson before deleting old financial data. Nothing was deleted.');
        return;
      }
      setDeleteAction(action);
      setChairperson({ id: chair.id, full_name: chair.full_name, role: chair.role, assigned_roles: chair.assigned_roles });
      setChairpersonPin('');
      setDeleteSheetVisible(true);
    } catch (error) {
      Alert.alert('Unable to Continue', error instanceof Error ? error.message : 'Could not load the Chairperson.');
    }
  };

  const verifyAndDelete = async () => {
    if (!chairperson) return;
    if (!chairpersonPin.trim()) {
      Alert.alert('PIN Required', 'Enter the Chairperson PIN to permanently delete the selected records.');
      return;
    }
    Alert.alert(
      deleteAction === 'historical' ? 'Permanently Delete Historical Records?' : 'Permanently Delete Meeting Records?',
      deleteAction === 'historical'
        ? 'This removes old posted historical transactions and their Home/ledger balances. Historical imports and drafts stay in the approval pipeline. Previously approved drafts are returned to awaiting verification so the Chairperson and Secretary or Treasurer can approve and post them again. This cannot be undone.'
        : 'This permanently removes meeting records, meeting transactions, meeting loans and their Home/ledger balances. Historical imports and approval-pipeline records are preserved. This cannot be undone.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'DELETE PERMANENTLY', style: 'destructive', onPress: () => { void performDelete(); } },
      ],
    );
  };

  const performDelete = async () => {
    if (!chairperson) return;
    setDeleting(true);
    try {
      const verification = await verifyHistoricalChairpersonPin(groupId, chairperson.id, chairpersonPin.trim());
      if (!verification.success) {
        Alert.alert('Verification Failed', 'The Chairperson PIN is incorrect or the Chairperson is not authorised. Nothing was deleted.');
        return;
      }
      const result = deleteAction === 'historical'
        ? await deleteHistoricalRecordsPermanently(groupId)
        : await deleteMeetingRecordsPermanently(groupId);
      closeDeleteSheet();
      await loadManagementState();
      Alert.alert(
        'Deletion Complete',
        deleteAction === 'historical'
          ? `Historical postings deleted. ${result.reset_historical_drafts || 0} approved records returned to the approval pipeline. Home totals have been refreshed.`
          : 'Meeting records and their posted balances have been permanently deleted. Historical approval-pipeline records remain. Home totals have been refreshed.',
      );
    } catch (error) {
      console.error('Permanent old-data deletion failed:', error);
      Alert.alert('Delete Failed', error instanceof Error ? error.message : 'The database could not complete the deletion. No partial deletion was committed.');
    } finally {
      setDeleting(false);
    }
  };

  if (loading) {
    return (
      <SafeAreaView style={styles.container}>
        <View style={styles.loadingContainer}>
          <ActivityIndicator size="large" color="#16a34a" />
          <Text style={styles.loadingText}>Loading group management...</Text>
        </View>
      <BackButton /></SafeAreaView>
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
              <Text style={styles.statusLine}>Total Paid: {formatMoney(dashboardSummary.totalPaid)}</Text>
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
          style={styles.deleteOldDataButton}
          onPress={() => { void openDeleteSheet('historical'); }}
          activeOpacity={0.85}
        >
          <Text style={styles.deleteOldDataTitle}>DELETE HISTORICAL RECORDS</Text>
          <Text style={styles.deleteOldDataDescription}>
            Remove old posted historical data and Home totals. Keep all historical imports and drafts in the approval pipeline so they can be approved and posted again. Chairperson PIN required.
          </Text>
        </TouchableOpacity>

        <TouchableOpacity
          style={[styles.deleteOldDataButton, styles.deleteMeetingDataButton]}
          onPress={() => { void openDeleteSheet('meetings'); }}
          activeOpacity={0.85}
        >
          <Text style={styles.deleteOldDataTitle}>DELETE MEETING RECORDS</Text>
          <Text style={styles.deleteOldDataDescription}>
            Remove meeting transactions, meeting loans and their Home totals. Historical imports and approval-pipeline records remain. Chairperson PIN required.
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

        <TouchableOpacity style={styles.menuButton} onPress={openRotatingFund} activeOpacity={0.85}>
          <View style={styles.iconCircle}><Text style={styles.iconText}>R</Text></View>
          <View style={styles.menuTextArea}>
            <Text style={styles.menuTitle}>Rotating Fund & Spin Payout</Text>
            <Text style={styles.menuDescription}>Manage cycle rules, member enrolment, contributions, fines, spins, payouts and permanent audit tickets.</Text>
          </View>
          <Text style={styles.arrow}>›</Text>
        </TouchableOpacity>

        <TouchableOpacity style={styles.menuButton} onPress={openProfitPerShare} activeOpacity={0.85}>
          <View style={styles.iconCircle}><Text style={styles.iconText}>★</Text></View>
          <View style={styles.menuTextArea}>
            <Text style={styles.menuTitle}>Profit Per Share</Text>
            <Text style={styles.menuDescription}>Total shares, total profit, profit per share and each member's profit. Paid on share-out day only.</Text>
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

        <TouchableOpacity style={styles.menuButton} onPress={() => navigation.navigate('GroupAnnouncement', { groupId })} activeOpacity={0.85}>
          <View style={styles.iconCircle}><Text style={styles.iconText}>✉</Text></View>
          <View style={styles.menuTextArea}>
            <Text style={styles.menuTitle}>Announcement SMS</Text>
            <Text style={styles.menuDescription}>Write one message and send it to all members.</Text>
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

        <TouchableOpacity style={styles.postponeMenuButton} onPress={() => setPostponeOpen((open) => !open)} activeOpacity={0.85}>
          <View style={styles.postponeIconCircle}><Text style={styles.postponeIconText}>!</Text></View>
          <View style={styles.menuTextArea}>
            <Text style={styles.postponeMenuTitle}>Cancel Meeting / No Meeting</Text>
            <Text style={styles.postponeMenuDescription}>Holiday, disaster or emergency. The executive signs with their PIN; loans due then move to the next meeting date, and members and supervisor get an SMS.</Text>
          </View>
          <Text style={styles.postponeArrow}>{postponeOpen ? '⌄' : '›'}</Text>
        </TouchableOpacity>

        {postponeOpen && (
          <View style={styles.postponeCard}>
            <TouchableOpacity onPress={() => setNoMeetingPeriod((value) => !value)} style={[styles.postponeInput, { justifyContent: 'center' }]}>
              <Text>{noMeetingPeriod ? '☑' : '☐'} No Meeting for a whole period</Text>
            </TouchableOpacity>
            <Text style={styles.postponeLabel}>{noMeetingPeriod ? 'Period starts (YYYY-MM-DD)' : 'Cancelled meeting date (YYYY-MM-DD)'}</Text>
            <TextInput value={postponeOriginalDate} onChangeText={setPostponeOriginalDate} placeholder="2026-12-20" style={styles.postponeInput} autoCapitalize="none" />
            {noMeetingPeriod && (
              <>
                <Text style={styles.postponeLabel}>Period ends (YYYY-MM-DD)</Text>
                <TextInput value={postponeEndDate} onChangeText={setPostponeEndDate} placeholder="2027-01-05" style={styles.postponeInput} autoCapitalize="none" />
              </>
            )}
            <Text style={styles.postponeLabel}>Next meeting date (YYYY-MM-DD)</Text>
            <TextInput value={postponeNewDate} onChangeText={setPostponeNewDate} placeholder="2026-12-27" style={styles.postponeInput} autoCapitalize="none" />
            <Text style={styles.postponeLabel}>Reason</Text>
            <TextInput value={postponeReason} onChangeText={setPostponeReason} placeholder="Public holiday, disaster, emergency..." style={[styles.postponeInput, styles.postponeReasonInput]} multiline />
            <Text style={styles.postponeLabel}>Executive signature: enter your PIN</Text>
            <TextInput value={postponePin} onChangeText={setPostponePin} placeholder="Executive PIN" style={styles.postponeInput} secureTextEntry keyboardType="number-pad" maxLength={12} autoCapitalize="none" />
            <TouchableOpacity style={[styles.postponeButton, postponing && { opacity: 0.6 }]} onPress={handlePostponeMeeting} disabled={postponing}>
              {postponing ? <View style={{ flexDirection: 'row', alignItems: 'center' }}><ActivityIndicator color="#ffffff" /><Text style={[styles.postponeButtonText, { marginLeft: 8 }]}>{postponeProgress || 'Working...'}</Text></View> : <Text style={styles.postponeButtonText}>Sign & Confirm</Text>}
            </TouchableOpacity>
          </View>
        )}

        <TouchableOpacity style={styles.backButton} onPress={() => navigation.goBack()} activeOpacity={0.8}>
          <Text style={styles.backButtonText}>Back</Text>
        </TouchableOpacity>
      </ScrollView>

      <Modal visible={deleteSheetVisible} transparent animationType="slide" onRequestClose={closeDeleteSheet}>
        <KeyboardAvoidingView style={styles.modalOverlay} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
          <View style={styles.clearSheet}>
            <View style={styles.sheetHandle} />
            <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.sheetContent}>
              <Text style={styles.sheetTitle}>{deleteAction === 'historical' ? 'Delete Historical Records' : 'Delete Meeting Records'}</Text>
              <Text style={styles.sheetDescription}>
                {deleteAction === 'historical'
                  ? 'Permanently delete old historical postings and the duplicate records blocking re-approval. Historical imports and drafts remain. Approved drafts return to awaiting verification so the Chairperson and Secretary or Treasurer can approve and post them again.'
                  : 'Permanently delete meeting transactions, meetings, loans and their related Home/ledger balances. Historical imports, drafts and their approval pipeline are not deleted.'}
                {' '}The group, member names/numbers, roles, PIN credentials and setup rules remain. This cannot be undone.
              </Text>
              <Text style={styles.approverLabel}>Chairperson: {chairperson?.full_name || 'Not assigned'}</Text>
              <View style={styles.pinRow}>
                <TextInput
                  style={styles.pinInput}
                  value={chairpersonPin}
                  onChangeText={setChairpersonPin}
                  placeholder="Chairperson PIN"
                  keyboardType="number-pad"
                  secureTextEntry={!showChairpersonPin}
                  maxLength={12}
                />
                <TouchableOpacity style={styles.eyeButton} onPress={() => setShowChairpersonPin((value) => !value)}>
                  <Text style={styles.eyeText}>{showChairpersonPin ? 'Hide' : 'Show'}</Text>
                </TouchableOpacity>
              </View>
              <Text style={styles.warningText}>This cannot be undone. Only the Chairperson's correct PIN can authorise deletion.</Text>
              <TouchableOpacity style={[styles.permanentDeleteButton, deleting && styles.disabledVerifyButton]} onPress={verifyAndDelete} disabled={deleting}>
                {deleting ? <ActivityIndicator color="#ffffff" /> : <Text style={styles.verifyButtonText}>{deleteAction === 'historical' ? 'VERIFY PIN & DELETE HISTORICAL' : 'VERIFY PIN & DELETE MEETINGS'}</Text>}
              </TouchableOpacity>
              <TouchableOpacity style={styles.cancelButton} onPress={closeDeleteSheet} disabled={deleting}>
                <Text style={styles.cancelButtonText}>Cancel</Text>
              </TouchableOpacity>
            </ScrollView>
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  postponeMenuButton: { flexDirection: 'row', alignItems: 'center', backgroundColor: '#fef2f2', borderWidth: 2, borderColor: '#dc2626', borderRadius: 14, padding: 14, marginTop: 4, marginBottom: 12 },
  postponeIconCircle: { width: 38, height: 38, borderRadius: 19, backgroundColor: '#dc2626', alignItems: 'center', justifyContent: 'center', marginRight: 12 },
  postponeIconText: { color: '#ffffff', fontSize: 20, fontWeight: '900' },
  postponeMenuTitle: { color: '#b91c1c', fontSize: 16, fontWeight: '800' },
  postponeMenuDescription: { color: '#991b1b', fontSize: 12, lineHeight: 17, marginTop: 3 },
  postponeArrow: { color: '#dc2626', fontSize: 26, fontWeight: '800', marginLeft: 8 },
  postponeCard: { marginBottom: 14, padding: 14, borderRadius: 12, backgroundColor: '#fef2f2', borderWidth: 1, borderColor: '#fca5a5' },
  postponeLabel: { color: '#374151', fontSize: 12, fontWeight: '700', marginTop: 8, marginBottom: 5 },
  postponeInput: { borderWidth: 1, borderColor: '#d1d5db', borderRadius: 8, backgroundColor: '#ffffff', minHeight: 44, paddingHorizontal: 11, color: '#111827', fontSize: 15 },
  postponeReasonInput: { minHeight: 66, textAlignVertical: 'top', paddingTop: 10 },
  postponeButton: { marginTop: 12, backgroundColor: '#dc2626', borderRadius: 9, paddingVertical: 13, alignItems: 'center' },
  postponeButtonText: { color: '#ffffff', fontSize: 14, fontWeight: '800' },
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
  deleteOldDataButton: { borderRadius: 12, padding: 18, marginTop: 2, marginBottom: 14, backgroundColor: '#b91c1c', borderWidth: 2, borderColor: '#991b1b', alignItems: 'center' },
  deleteOldDataTitle: { color: '#ffffff', fontSize: 17, fontWeight: '900', textAlign: 'center' },
  deleteMeetingDataButton: { backgroundColor: '#7f1d1d', borderColor: '#7f1d1d' },
  deleteOldDataDescription: { color: '#fee2e2', fontSize: 13, lineHeight: 19, marginTop: 7, textAlign: 'center' },
  permanentDeleteButton: { backgroundColor: '#b91c1c', borderRadius: 10, paddingVertical: 15, paddingHorizontal: 10, alignItems: 'center', justifyContent: 'center' },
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
