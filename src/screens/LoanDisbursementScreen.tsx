import { getActiveCurrency } from '../utils/currency';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Modal,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useNavigation, useRoute } from '@react-navigation/native';
import {
  createLoanApplication,
  disburseApprovedLoanApplication,
  getFinancialSummary,
  getLoanPolicySettings,
  getMemberLoanBalance,
  getMemberLoanDueDate,
  getMeetingLoanDisbursements,
  getMemberSavings,
  getMembersByGroupId,
  getOpenMeeting,
  getVSLASetupRules,
  refreshLoanApplicationDecision,
  saveLoanGuarantorSignature,
  replaceLoanApplicationGuarantor,
  saveLoanBorrowerSignature,
  type LoanInterestMethod,
  type LoanPolicySettings,
  type VSLASetupRuleRecord,
} from '../database/database';

type RouteParams = {
  groupId?: number;
  meetingId?: number | null;
  executiveMemberId?: number;
  currency?: string;
};

type Member = {
  id: number;
  member_number: string;
  full_name: string;
  status: string;
};
type LoanMember = Member & { balance: number; dueDate: string | null };
type RecentlyDisbursedMember = {
  member_id: number; member_number: string; full_name: string;
  principal_amount: number; due_date: string; issue_date: string;
};

function money(value: number, currency: string): string {
  return `${currency} ${Math.round(value || 0).toLocaleString()}`;
}

function calculatePreview(
  principal: number,
  ratePercent: number,
): { interest: number; total: number; instalment: number } {
  if (principal <= 0 || ratePercent < 0) {
    return { interest: 0, total: 0, instalment: 0 };
  }
  // Disbursement charges only the first month's interest. Later monthly
  // charges are recorded by the recurring meeting-day interest process.
  const interest = principal * ratePercent / 100;
  return { interest, total: principal + interest, instalment: 0 };
}

function formatDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function parseDate(value: string): Date {
  const [year, month, day] = value.split('-').map(Number);
  return new Date(year, month - 1, day);
}

function addDays(date: Date, days: number): Date {
  const result = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  result.setDate(result.getDate() + days);
  return result;
}

function addMonths(date: Date, months: number): Date {
  const result = new Date(date.getFullYear(), date.getMonth(), 1);
  result.setMonth(result.getMonth() + months);
  const lastDay = new Date(result.getFullYear(), result.getMonth() + 1, 0).getDate();
  result.setDate(Math.min(date.getDate(), lastDay));
  return result;
}

function monthsUntilDue(startDate: Date, dueDate: Date): number {
  const monthDifference = (dueDate.getFullYear() - startDate.getFullYear()) * 12
    + dueDate.getMonth() - startDate.getMonth();
  return Math.max(1, monthDifference + (dueDate.getDate() > startDate.getDate() ? 1 : 0));
}

function monthLabel(date: Date): string {
  return date.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
}

function methodLabel(method: LoanInterestMethod, interestPeriod: string): string {
  if (interestPeriod === 'per loan') return 'One-time interest';
  return method === 'declining' ? 'Monthly interest (declining)' : 'Monthly interest (fixed)';
}

export default function LoanDisbursementScreen() {
  const navigation = useNavigation<any>();
  const route = useRoute();
  const params = (route.params ?? {}) as RouteParams;
  const groupId = Number(params.groupId ?? 0);
  const suppliedMeetingId = params.meetingId == null ? null : Number(params.meetingId);
  const [activeMeetingId, setActiveMeetingId] = useState<number | null>(suppliedMeetingId);
  const executiveMemberId = params.executiveMemberId == null ? null : Number(params.executiveMemberId);
  const currency = params.currency?.trim() || getActiveCurrency();

  const [loanFund, setLoanFund] = useState(0);
  const [rules, setRules] = useState<VSLASetupRuleRecord | null>(null);
  const [policy, setPolicy] = useState<LoanPolicySettings | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [ineligibleMembers, setIneligibleMembers] = useState<LoanMember[]>([]);
  const [recentlyDisbursed, setRecentlyDisbursed] = useState<RecentlyDisbursedMember[]>([]);
  const [guarantorMembers, setGuarantorMembers] = useState<Member[]>([]);
  const [selectedGuarantorIds, setSelectedGuarantorIds] = useState<number[]>([]);
  const [signatureFlow, setSignatureFlow] = useState<{ applicationId: number; memberIds: number[]; index: number; requestedAmount: number; borrowerName: string } | null>(null);
  const [guarantorPasscode, setGuarantorPasscode] = useState('');
  const [borrowerPasscode, setBorrowerPasscode] = useState('');
  const [signatureStep, setSignatureStep] = useState<'borrower' | 'guarantor' | 'issue'>('borrower');
  const [replaceGuarantorVisible, setReplaceGuarantorVisible] = useState(false);
  const [signatureSaving, setSignatureSaving] = useState(false);
  const [selectedMemberId, setSelectedMemberId] = useState<number | null>(null);
  const [memberSavings, setMemberSavings] = useState(0);
  const [currentLoanBalance, setCurrentLoanBalance] = useState(0);
  const [amount, setAmount] = useState('');
  const [dueDate, setDueDate] = useState(() => formatDate(addMonths(new Date(), 1)));
  const [calendarMonth, setCalendarMonth] = useState(() => new Date());
  const [calendarVisible, setCalendarVisible] = useState(false);
  const [interestDayOffset, setInterestDayOffset] = useState(30);
  const [interestDayVisible, setInterestDayVisible] = useState(false);
  const [interestCalendarMonth, setInterestCalendarMonth] = useState(() => new Date());
  const [reason, setReason] = useState('Agriculture');
  const [reasonVisible, setReasonVisible] = useState(false);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loanTermsVisible, setLoanTermsVisible] = useState(false);
  const [loanTermsText, setLoanTermsText] = useState('');

  const selectedMember = members.find((member) => member.id === selectedMemberId) ?? null;
  const loanMultiple = Number(rules?.maximum_loan_multiple ?? 3);
  const maximumMemberLoan = Math.max(0, memberSavings * loanMultiple - currentLoanBalance);
  const requestedAmount = Number(amount.replace(/,/g, '').trim());
  const maximumTermMonths = Math.max(1, Number(rules?.maximum_loan_repayment_period ?? 12));
  const parsedDueDate = parseDate(dueDate);
  const periods = monthsUntilDue(new Date(), parsedDueDate);
  const storedInterestCalculator = rules?.loan_interest_calculator === 'standard' ? 'standard' : 'common_vsla';
  const storedInterestMethod: LoanInterestMethod = rules?.loan_interest_method ?? 'fixed';
  const storedInterestPeriod = rules?.loan_interest_period ?? 'per month';
  const oneTimeInterest = storedInterestPeriod === 'per loan';
  const interestMethod: LoanInterestMethod = oneTimeInterest
    ? 'flat'
    : storedInterestCalculator === 'common_vsla'
      ? 'declining'
      : storedInterestMethod === 'declining' ? 'declining' : 'flat';
  // Repayments remain flexible; the member selects a final repayment date within the saved maximum term.
  const interestRate = Number(rules?.loan_interest_percentage ?? 0);
  const interestPeriod = oneTimeInterest ? 'per loan' : 'per month';
  const effectivePeriodCount = periods;
  const minimumDueDate = formatDate(addMonths(new Date(), 0));
  const maximumDueDate = formatDate(addMonths(new Date(), maximumTermMonths));
  const preview = useMemo(
    () => calculatePreview(requestedAmount, interestRate),
    [requestedAmount, interestRate],
  );
  const estimatedInterestDate = formatDate(addDays(new Date(), interestDayOffset));
  const estimatedInterestDateLabel = parseDate(estimatedInterestDate).toLocaleDateString(undefined, {
    day: 'numeric', month: 'long', year: 'numeric',
  });

  const loadData = useCallback(async () => {
    if (!groupId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const [summary, setup, loanPolicy, groupMembers, openMeeting] = await Promise.all([
        getFinancialSummary(groupId),
        getVSLASetupRules(groupId),
        getLoanPolicySettings(groupId),
        getMembersByGroupId(groupId),
        getOpenMeeting(groupId),
      ]);
      // The standalone Home-screen entry does not pass a meeting ID.
      // Resolve the group's open meeting here; loans still require an open meeting.
      const resolvedMeetingId = suppliedMeetingId != null
        ? (Number(openMeeting?.id) === suppliedMeetingId ? suppliedMeetingId : null)
        : (openMeeting?.id != null ? Number(openMeeting.id) : null);
      setActiveMeetingId(resolvedMeetingId);
      setLoanFund(Number(summary.loanFund ?? 0));
      setRules(setup);
      setPolicy(loanPolicy);
      const activeMembers = (groupMembers as Member[]).filter(
        (member) => member.status?.toLowerCase() === 'active',
      );
      setGuarantorMembers(activeMembers);
      const eligibility = await Promise.all(activeMembers.map(async (member) => {
        const [balance, dueDate] = await Promise.all([
          getMemberLoanBalance(groupId, member.id),
          getMemberLoanDueDate(groupId, member.id),
        ]);
        return { member, balance: Number(balance?.balance ?? 0), dueDate };
      }));
      const eligibleMembers = eligibility.filter((item) => item.balance <= 0).map((item) => item.member);
      const membersWithLoans = eligibility
        .filter((item) => item.balance > 0)
        .map((item) => ({ ...item.member, balance: item.balance, dueDate: item.dueDate }));
      setMembers(eligibleMembers);
      setIneligibleMembers(membersWithLoans);
      const recent = resolvedMeetingId
        ? await getMeetingLoanDisbursements(groupId, resolvedMeetingId)
        : [];
      setRecentlyDisbursed(recent);
      if (selectedMemberId !== null && !eligibleMembers.some((member) => member.id === selectedMemberId)) {
        setSelectedMemberId(null);
        setMemberSavings(0);
        setCurrentLoanBalance(0);
      }
    } catch (error) {
      Alert.alert('Loan Disbursement', error instanceof Error ? error.message : 'Unable to load the saved Setup Rules.');
    } finally {
      setLoading(false);
    }
  }, [groupId, selectedMemberId, suppliedMeetingId]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  useEffect(() => {
    const maxMonths = Math.max(1, Number(rules?.maximum_loan_repayment_period ?? 12));
    const latestAllowed = formatDate(addMonths(new Date(), maxMonths));
    if (dueDate > latestAllowed) setDueDate(latestAllowed);
    if (dueDate <= formatDate(new Date())) setDueDate(formatDate(addMonths(new Date(), 1)));
  }, [rules, dueDate]);

  const handleMemberSelect = async (memberId: number) => {
    if (!groupId || saving) return;
    setSelectedMemberId(memberId);
    setSelectedGuarantorIds([]);
    setAmount('');
    try {
      const [savings, loan] = await Promise.all([
        getMemberSavings(groupId, memberId),
        getMemberLoanBalance(groupId, memberId),
      ]);
      if (Number(loan?.balance ?? 0) > 0) {
        setSelectedMemberId(null);
        setMemberSavings(0);
        setCurrentLoanBalance(Number(loan.balance));
        Alert.alert('Member Not Eligible', 'This member has an outstanding loan and cannot receive another loan until it is fully repaid.');
        await loadData();
        return;
      }
      setMemberSavings(Number(savings ?? 0));
      setCurrentLoanBalance(0);
    } catch (error) {
      setMemberSavings(0);
      setCurrentLoanBalance(0);
      Alert.alert('Member Savings', error instanceof Error ? error.message : 'Unable to load this member’s savings and loan balance.');
    }
  };

  const submitLoan = async () => {
    if (!groupId) {
      Alert.alert('Missing Group', 'The selected group could not be found.');
      return;
    }
    if (!activeMeetingId) {
      Alert.alert('Meeting Required', 'Start or select the current meeting before requesting a loan.');
      return;
    }
    if (!executiveMemberId) {
      Alert.alert('Executive Required', 'Return to the meeting and open Loan Disbursement using an assigned group executive.');
      return;
    }
    if (!rules) {
      Alert.alert('Setup Rules Required', 'Save the group’s loan rules in Setup Rules before continuing.');
      return;
    }
    if (!selectedMemberId || !selectedMember) {
      Alert.alert('Select Member', 'Select the member applying for the loan.');
      return;
    }
    if (selectedGuarantorIds.length < 1 || selectedGuarantorIds.length > 3) {
      Alert.alert('Select Guarantors', 'Select 1–3 active members from this VSLA group.');
      return;
    }
    if (selectedGuarantorIds.includes(selectedMemberId)) {
      Alert.alert('Select Guarantors', 'The borrower cannot guarantee their own loan.');
      return;
    }
    if (!Number.isFinite(requestedAmount) || requestedAmount <= 0) {
      Alert.alert('Invalid Amount', 'Enter a loan amount greater than zero.');
      return;
    }
    if (requestedAmount > maximumMemberLoan) {
      Alert.alert('Loan Limit Exceeded', `The member’s additional loan limit is ${money(maximumMemberLoan, currency)} after existing loan balances.`);
      return;
    }
    if (requestedAmount > loanFund) {
      Alert.alert('Insufficient Loan Fund', `Available Loan Fund: ${money(loanFund, currency)}.`);
      return;
    }
    const freshBalance = await getMemberLoanBalance(groupId, selectedMemberId);
    if (Number(freshBalance?.balance ?? 0) > 0) {
      Alert.alert('Member Not Eligible', 'This member has an outstanding loan. Repay it fully before disbursing another loan.');
      await loadData();
      setSelectedMemberId(null);
      return;
    }
    if (dueDate <= formatDate(new Date()) || dueDate > maximumDueDate) {
      Alert.alert('Invalid Repayment Date', `Choose a future repayment date within the maximum term of ${maximumTermMonths} months from Setup Rules.`);
      return;
    }
    const requiredPeriods = effectivePeriodCount;
    if (!Number.isInteger(requiredPeriods) || requiredPeriods < 1 || requiredPeriods > maximumTermMonths) {
      Alert.alert('Invalid Repayment Date', `Choose a repayment date within ${maximumTermMonths} months, as allowed by Setup Rules.`);
      return;
    }
    if (interestPeriod !== 'per loan' &&
        (!Number.isInteger(interestDayOffset) || interestDayOffset < 27 || interestDayOffset > 37)) {
      Alert.alert('Invalid Monthly Interest Date', 'Choose one interest date between 27 and 37 days after the loan issue date.');
      return;
    }
    if (!['Agriculture', 'Business', 'Education', 'Emergency'].includes(reason)) {
      Alert.alert('Reason Required', 'Select a reason for this loan.');
      return;
    }

    const estimate = calculatePreview(requestedAmount, interestRate);
    const interestScheduleSummary = interestPeriod === 'per loan'
      ? 'Interest schedule: one time; no monthly interest date is required.'
      : `First monthly interest date: ${interestDayOffset} days after the actual issue date (estimated ${estimatedInterestDateLabel} if issued today). Subsequent dates repeat monthly from that scheduled date.`;
    // Use an in-app scrollable confirmation instead of Alert.alert. Long loan
    // terms were clipped on smaller Android screens, hiding key dates/amounts.
    setLoanTermsText(
      `Member: ${selectedMember.full_name} (${selectedMember.member_number})\n\nPrincipal: ${money(requestedAmount, currency)}\nInterest method: ${methodLabel(interestMethod, interestPeriod)}\nRate: ${interestRate}% (${interestPeriod === 'per loan' ? 'one time' : 'per month'})\n\n${interestScheduleSummary}\n\nRepayment due date: ${dueDate}\nInitial month interest only: ${money(estimate.interest, currency)}\nBalance after initial interest: ${money(estimate.total, currency)}\n\nRepayments are allowed on any day. Setup Rules set the maximum repayment term.`,
    );
    setLoanTermsVisible(true);
  };

  const createAndProcessApplication = async () => {
    if (!groupId || !activeMeetingId || !executiveMemberId || !selectedMemberId || !rules) {
      Alert.alert('Loan Details Missing', 'Please check the group, meeting, executive, selected member, and saved Setup Rules before continuing.');
      return;
    }
    if (!policy) {
      Alert.alert('Loan Policy Unavailable', 'The group loan policy could not be loaded. Return to the screen and try again. No loan has been created.');
      return;
    }
    const latestMemberBalance = await getMemberLoanBalance(groupId, selectedMemberId);
    if (Number(latestMemberBalance?.balance ?? 0) > 0) {
      Alert.alert('Member Not Eligible', 'This member now has an outstanding loan. Repay it fully before disbursing another loan.');
      setSelectedMemberId(null);
      setMemberSavings(0);
      setCurrentLoanBalance(0);
      await loadData();
      return;
    }
    setSaving(true);
    try {
      const applicationId = await createLoanApplication(
        groupId,
        selectedMemberId,
        activeMeetingId,
        {
          requestedAmount,
          interestMethod,
          interestRate,
          repaymentPeriodCount: effectivePeriodCount,
          repaymentPeriodUnit: 'months',
          requestedDueDate: dueDate,
          interestDayOffset: interestPeriod === 'per loan' ? null : interestDayOffset,
          reason: reason.trim(),
          requestedByMemberId: executiveMemberId,
          guarantorMemberIds: [...selectedGuarantorIds],
        },
      );

      setSignatureFlow({
        applicationId,
        memberIds: [...selectedGuarantorIds],
        index: 0,
        requestedAmount,
        borrowerName: selectedMember?.full_name ?? 'Member',
      });
      setSignatureStep('borrower');
      setBorrowerPasscode('');
      setGuarantorPasscode('');
    } catch (error) {
      Alert.alert('Loan Application Failed', error instanceof Error ? error.message : 'Unable to save or disburse this loan.');
    } finally {
      setSaving(false);
    }
  };

  const issueApprovedLoan = async () => {
    if (!signatureFlow || signatureSaving) return;
    setSignatureSaving(true);
    try {
      const decision = await refreshLoanApplicationDecision(signatureFlow.applicationId);
      if (decision === 'approved') {
        const result = await disburseApprovedLoanApplication(signatureFlow.applicationId, executiveMemberId as number);
        setSignatureFlow(null);
        setSignatureStep('borrower');
        Alert.alert(
          'Loan Disbursed',
          `Loan issued to ${signatureFlow.borrowerName}.\nIssue date: ${result.issueDate}\nPrincipal: ${money(signatureFlow.requestedAmount, currency)}\nInterest charged initially: ${money(result.totalInterest, currency)}\nCurrent balance after initial interest: ${money(result.totalDue, currency)}\nDue date: ${result.dueDate}`,
        );
        setAmount('');
        setReason('Agriculture');
        setDueDate(formatDate(addMonths(new Date(), 1)));
        setSelectedMemberId(null);
        setSelectedGuarantorIds([]);
        setMemberSavings(0);
        setCurrentLoanBalance(0);
        await loadData();
      } else if (decision === 'rejected') {
        setSignatureFlow(null);
        Alert.alert('Loan Rejected', `Loan application #${signatureFlow.applicationId} was rejected.`);
      } else {
        Alert.alert('Approval Pending', 'All required signatures are saved, but the required committee approval is still outstanding. The loan has not been issued.');
      }
    } catch (error) {
      Alert.alert('Loan Issue', error instanceof Error ? error.message : 'Unable to issue this loan.');
    } finally {
      setSignatureSaving(false);
    }
  };

  const confirmGuarantorSignature = async () => {
    if (!signatureFlow || signatureSaving) return;
    if (signatureStep === 'borrower') {
      if (!borrowerPasscode.trim()) { Alert.alert('Borrower PIN Required', 'The borrower must enter their own PIN to sign the loan agreement.'); return; }
      setSignatureSaving(true);
      try {
        const borrower = members.find((member) => member.id === selectedMemberId);
        if (!borrower) throw new Error('Borrower record could not be found.');
        await saveLoanBorrowerSignature(signatureFlow.applicationId, borrower.id, borrowerPasscode.trim());
        setBorrowerPasscode('');
        setSignatureStep('guarantor');
      } catch (error) { Alert.alert('Borrower Signature', error instanceof Error ? error.message : 'Unable to verify borrower PIN.'); }
      finally { setSignatureSaving(false); }
      return;
    }
    if (signatureStep === 'issue') { await issueApprovedLoan(); return; }
    const guarantorId = signatureFlow.memberIds[signatureFlow.index];
    if (!guarantorId || !guarantorPasscode.trim()) {
      Alert.alert('Passcode Required', 'Enter this guarantor’s passcode.');
      return;
    }
    setSignatureSaving(true);
    try {
      await saveLoanGuarantorSignature(
        signatureFlow.applicationId,
        guarantorId,
        signatureFlow.requestedAmount,
        guarantorPasscode.trim(),
      );
      setGuarantorPasscode('');
      if (signatureFlow.index + 1 < signatureFlow.memberIds.length) {
        setSignatureFlow({ ...signatureFlow, index: signatureFlow.index + 1 });
      } else {
        setSignatureStep('issue');
      }
    } catch (error) {
      Alert.alert('Guarantor Signature', error instanceof Error ? error.message : 'Unable to verify this guarantor PIN. Use “Choose another guarantor” if this person cannot sign.');
    } finally {
      setSignatureSaving(false);
    }
  };

  const replaceCurrentGuarantor = async (replacement: Member) => {
    if (!signatureFlow || signatureStep !== 'guarantor' || signatureSaving) return;
    const oldGuarantorId = signatureFlow.memberIds[signatureFlow.index];
    setSignatureSaving(true);
    try {
      await replaceLoanApplicationGuarantor(signatureFlow.applicationId, oldGuarantorId, replacement.id);
      const memberIds = [...signatureFlow.memberIds];
      memberIds[signatureFlow.index] = replacement.id;
      setSignatureFlow({ ...signatureFlow, memberIds });
      setGuarantorPasscode('');
      setReplaceGuarantorVisible(false);
    } catch (error) {
      Alert.alert('Replace Guarantor', error instanceof Error ? error.message : 'Unable to replace this guarantor.');
    } finally {
      setSignatureSaving(false);
    }
  };

  const filteredMembers = members.filter((member) => {
    const query = search.trim().toLowerCase();
    return !query || member.full_name.toLowerCase().includes(query) || member.member_number.toLowerCase().includes(query);
  });

  if (loading) {
    return (
      <SafeAreaView style={styles.container}>
        <View style={styles.centered}>
          <ActivityIndicator size="large" color="#16a34a" />
          <Text style={styles.muted}>Loading group Setup Rules and loan balances…</Text>
        </View>
      </SafeAreaView>
    );
  }

  if (!groupId) {
    return (
      <SafeAreaView style={styles.container}>
        <View style={styles.centered}><Text style={styles.warning}>Group information is missing.</Text></View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.container}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <View style={styles.navigationActions}>
          <TouchableOpacity
            accessibilityRole="button"
            style={styles.backToMeetingButton}
            onPress={() => navigation.goBack()}
            disabled={saving}
          >
            <Text style={styles.backToMeetingText}>← Back to Meeting</Text>
          </TouchableOpacity>
          <TouchableOpacity
            accessibilityRole="button"
            style={styles.homeNavigationButton}
            onPress={() => navigation.navigate('Home')}
            disabled={saving}
          >
            <Text style={styles.homeNavigationText}>⌂ Home</Text>
          </TouchableOpacity>
        </View>

        <Text style={styles.title}>Loan Disbursement</Text>
        <Text style={styles.smallNote}>{activeMeetingId ? `Open meeting #${activeMeetingId}` : "No open meeting — start a meeting before issuing a loan."}</Text>
        <Text style={styles.subtitle}>Loan terms are loaded from the group administrator’s saved Setup Rules.</Text>

        {!executiveMemberId && (
          <View style={styles.warning}>
            <Text style={styles.warningTitle}>Executive authorization required</Text>
            <Text style={styles.warningBody}>The current meeting did not pass an authorized executive member to this screen. Return to the meeting and open Loan Disbursement from the meeting workflow. If no executive is assigned, assign an active member to an executive post in Group Management first. No loan can be disbursed without this authorization.</Text>
          </View>
        )}

        <View style={styles.balanceCard}>
          <Text style={styles.balanceLabel}>Available Loan Fund</Text>
          <Text style={styles.balance}>{money(loanFund, currency)}</Text>
          <Text style={styles.ruleText}>Maximum loan: {loanMultiple}× savings, minus any existing loan balance.</Text>
        </View>

        <View style={styles.rulesCard}>
          <Text style={styles.cardTitle}>Saved Loan Rules</Text>
          <View style={styles.ruleRow}><Text style={styles.ruleName}>Interest method</Text><Text style={styles.ruleValue}>{methodLabel(interestMethod, interestPeriod)}</Text></View>
          <View style={styles.ruleRow}><Text style={styles.ruleName}>Interest rate</Text><Text style={styles.ruleValue}>{interestRate}%</Text></View>
          <View style={styles.ruleRow}><Text style={styles.ruleName}>Interest frequency</Text><Text style={styles.ruleValue}>{interestPeriod === 'per loan' ? 'One time' : 'Monthly'}</Text></View>
          <View style={styles.ruleRow}><Text style={styles.ruleName}>Maximum repayment term</Text><Text style={styles.ruleValue}>{Number(rules?.maximum_loan_repayment_period ?? 12)} months</Text></View>
          <Text style={styles.methodDescription}>
            {interestPeriod === 'per loan'
              ? 'Interest is applied only once to the original loan principal.'
              : interestMethod === 'declining'
                ? 'Monthly interest is recalculated on the remaining balance owed.'
                : 'The same fixed monthly interest charge is based on the original principal.'}
          </Text>
        </View>

        {!selectedMember ? (
          <>
            <Text style={styles.sectionTitle}>Eligible Members to Take Loan ({members.length})</Text>
            <TextInput style={styles.input} value={search} onChangeText={setSearch} placeholder="Search eligible member name or number" placeholderTextColor="#6b7280" editable={!saving} />
            {filteredMembers.length === 0 ? (
              <Text style={styles.emptyText}>No eligible members found.</Text>
            ) : filteredMembers.map((member) => (
              <TouchableOpacity
                key={member.id}
                style={styles.memberButton}
                onPress={() => { void handleMemberSelect(member.id); }}
                disabled={saving}
              >
                <Text style={styles.memberNumber}>{member.member_number}</Text>
                <Text style={styles.memberName}>{member.full_name}</Text>
                <Text style={styles.smallNote}>Tap to open this member’s loan form</Text>
              </TouchableOpacity>
            ))}

            <Text style={styles.sectionTitle}>Ineligible Members — Already Have Loans ({ineligibleMembers.length})</Text>
            {ineligibleMembers.length === 0 ? (
              <Text style={styles.emptyText}>No members currently have an outstanding loan.</Text>
            ) : ineligibleMembers.map((member) => (
              <View key={`ineligible-${member.id}`} style={styles.loanMemberCard}>
                <Text style={styles.memberNumber}>{member.member_number}</Text>
                <Text style={styles.memberName}>{member.full_name}</Text>
                <Text style={styles.infoText}>Outstanding loan: {money(member.balance, currency)}</Text>
                <Text style={styles.infoText}>Due date: {member.dueDate || 'Not recorded'}</Text>
              </View>
            ))}

            <Text style={styles.sectionTitle}>Members Who Just Took a Loan ({recentlyDisbursed.length})</Text>
            {recentlyDisbursed.length === 0 ? (
              <Text style={styles.emptyText}>No loans have been disbursed in this meeting yet.</Text>
            ) : recentlyDisbursed.map((loan) => (
              <View key={`recent-loan-${loan.member_id}`} style={styles.loanMemberCard}>
                <Text style={styles.memberNumber}>{loan.member_number}</Text>
                <Text style={styles.memberName}>{loan.full_name}</Text>
                <Text style={styles.infoText}>Amount taken: {money(Number(loan.principal_amount), currency)}</Text>
                <Text style={styles.infoText}>Due date: {loan.due_date || 'Not recorded'}</Text>
              </View>
            ))}
          </>
        ) : (
          <>
            <TouchableOpacity
              accessibilityRole="button"
              style={styles.backToListButton}
              onPress={() => {
                setSelectedMemberId(null);
                setSelectedGuarantorIds([]);
                setMemberSavings(0);
                setCurrentLoanBalance(0);
                setAmount('');
              }}
              disabled={saving || signatureFlow !== null}
            >
              <Text style={styles.backToListText}>← Back to Eligible Members</Text>
            </TouchableOpacity>
            <Text style={styles.sectionTitle}>Loan Application — {selectedMember.full_name}</Text>
            <View style={styles.memberInfo}>
              <Text style={styles.infoText}>{selectedMember.member_number}</Text>
              <Text style={styles.infoText}>Savings: {money(memberSavings, currency)}</Text>
              <Text style={styles.infoText}>Outstanding loan balance: {money(currentLoanBalance, currency)}</Text>
              <Text style={styles.maximumLoan}>Maximum loan: {money(maximumMemberLoan, currency)}</Text>
            </View>
        <Text style={styles.sectionTitle}>Loan Guarantors</Text>
        <Text style={styles.smallNote}>Select 1–3 active members of this VSLA group.</Text>
        {guarantorMembers.filter((member) => member.id !== selectedMemberId).map((member) => {
          const selected = selectedGuarantorIds.includes(member.id);
          const atLimit = selectedGuarantorIds.length >= 3;
          return (
            <TouchableOpacity
              key={`guarantor-${member.id}`}
              style={[styles.memberButton, selected && styles.selectedMember]}
              disabled={saving || signatureFlow !== null || (!selected && atLimit)}
              onPress={() => setSelectedGuarantorIds((current) => selected
                ? current.filter((id) => id !== member.id)
                : current.length < 3 ? [...current, member.id] : current)}
            >
              <Text style={styles.memberNumber}>{member.member_number}{selected ? '  ✓' : ''}</Text>
              <Text style={styles.memberName}>{member.full_name}</Text>
            </TouchableOpacity>
          );
        })}
        <Text style={styles.smallNote}>Selected: {selectedGuarantorIds.length}/3</Text>

        <Text style={styles.sectionTitle}>Loan Amount ({currency})</Text>
        <TextInput
          style={styles.input}
          value={amount}
          onChangeText={(value) => setAmount(value.replace(/[^0-9.]/g, ''))}
          keyboardType="decimal-pad"
          placeholder="Enter loan amount"
          placeholderTextColor="#6b7280"
          editable={!saving}
        />

        {interestPeriod !== 'per loan' && (
          <>
            <Text style={styles.sectionTitle}>First Monthly Interest Date</Text>
            <TouchableOpacity
              accessibilityRole="button"
              style={styles.datePickerButton}
              onPress={() => { setInterestCalendarMonth(parseDate(estimatedInterestDate)); setInterestDayVisible(true); }}
              disabled={saving}
            >
              <View>
                <Text style={styles.datePickerLabel}>Selected first monthly interest date</Text>
                <Text style={styles.datePickerValue}>{estimatedInterestDateLabel}</Text>
                <Text style={styles.smallNote}>{interestDayOffset} days after issue (estimated)</Text>
                <Text style={styles.smallNote}>Estimated date if issued today: {estimatedInterestDateLabel}</Text>
              </View>
              <Text style={styles.dropdownArrow}>▾</Text>
            </TouchableOpacity>
            <Text style={styles.smallNote}>Choose a calendar date 27–37 days after the expected loan issue date. The date shown above is an estimate; if an application is pending, the schedule starts from the actual disbursement date. Later monthly dates follow this selected date. The final repayment due date below is separate.</Text>
          </>
        )}

        <Text style={styles.sectionTitle}>Repayment Due Date</Text>
        <TouchableOpacity
          accessibilityRole="button"
          style={styles.datePickerButton}
          onPress={() => {
            setCalendarMonth(parseDate(dueDate));
            setCalendarVisible(true);
          }}
          disabled={saving}
        >
          <View>
            <Text style={styles.datePickerLabel}>Final repayment date</Text>
            <Text style={styles.datePickerValue}>{parseDate(dueDate).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })}</Text>
          </View>
          <Text style={styles.dropdownArrow}>▾</Text>
        </TouchableOpacity>
        <Text style={styles.smallNote}>Maximum term from Setup Rules: {maximumTermMonths} month(s). Adjust the date using the calendar. Repayments remain flexible; monthly interest is charged only when each recurring meeting check is due.</Text>

        {Number.isFinite(requestedAmount) && requestedAmount > 0 && Number.isInteger(effectivePeriodCount) && effectivePeriodCount > 0 && effectivePeriodCount <= maximumTermMonths && (
          <View style={styles.previewCard}>
            <Text style={styles.cardTitle}>Estimated Repayment</Text>
            <View style={styles.ruleRow}><Text style={styles.ruleName}>Interest method</Text><Text style={styles.ruleValue}>{methodLabel(interestMethod, interestPeriod)}</Text></View>
            <View style={styles.ruleRow}><Text style={styles.ruleName}>Initial month interest only</Text><Text style={styles.ruleValue}>{money(preview.interest, currency)}</Text></View>
            <View style={styles.ruleRow}><Text style={styles.ruleName}>Balance after initial interest</Text><Text style={styles.totalValue}>{money(preview.total, currency)}</Text></View>
            <Text style={styles.smallNote}>
              Only the first month’s interest is included here. Later monthly interest is charged once per qualifying meeting while the loan remains outstanding; no future months are added at disbursement.
            </Text>
          </View>
        )}

        <Text style={styles.sectionTitle}>Reason</Text>
        <TouchableOpacity
          accessibilityRole="button"
          style={styles.datePickerButton}
          onPress={() => setReasonVisible(true)}
          disabled={saving}
        >
          <Text style={styles.datePickerValue}>{reason}</Text>
          <Text style={styles.dropdownArrow}>▾</Text>
        </TouchableOpacity>

        <TouchableOpacity
          style={[styles.disburseButton, (saving || !selectedMemberId) && styles.disabledButton]}
          onPress={() => { void submitLoan(); }}
          disabled={saving || !selectedMemberId}
        >
          {saving ? <ActivityIndicator color="#ffffff" /> : <Text style={styles.buttonText}>Continue</Text>}
        </TouchableOpacity>
          </>
        )}
        <Modal visible={interestDayVisible} transparent animationType="fade" onRequestClose={() => setInterestDayVisible(false)}>
          <View style={styles.modalBackdrop}>
            <View style={styles.calendarCard}>
              <Text style={styles.cardTitle}>Choose first monthly interest date</Text>
              <Text style={styles.smallNote}>Choose a date between 27 and 37 days after the expected issue date. The date is recalculated from the actual disbursement date when the loan is issued.</Text>
              <View style={styles.calendarHeader}>
                <TouchableOpacity
                  accessibilityRole="button"
                  style={styles.calendarNav}
                  onPress={() => setInterestCalendarMonth((current) => new Date(current.getFullYear(), current.getMonth() - 1, 1))}
                  disabled={formatDate(new Date(interestCalendarMonth.getFullYear(), interestCalendarMonth.getMonth(), 1)) <= formatDate(new Date(addDays(new Date(), 27).getFullYear(), addDays(new Date(), 27).getMonth(), 1))}
                ><Text style={styles.calendarNavText}>‹</Text></TouchableOpacity>
                <Text style={styles.calendarMonth}>{monthLabel(interestCalendarMonth)}</Text>
                <TouchableOpacity
                  accessibilityRole="button"
                  style={styles.calendarNav}
                  onPress={() => setInterestCalendarMonth((current) => new Date(current.getFullYear(), current.getMonth() + 1, 1))}
                  disabled={formatDate(new Date(interestCalendarMonth.getFullYear(), interestCalendarMonth.getMonth(), 1)) >= formatDate(new Date(addDays(new Date(), 37).getFullYear(), addDays(new Date(), 37).getMonth(), 1))}
                ><Text style={styles.calendarNavText}>›</Text></TouchableOpacity>
              </View>
              <View style={styles.calendarGrid}>
                {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((day) => <Text key={day} style={styles.calendarWeekday}>{day}</Text>)}
                {Array.from({ length: new Date(interestCalendarMonth.getFullYear(), interestCalendarMonth.getMonth(), 1).getDay() }, (_, index) => <View key={`interest-blank-${index}`} style={styles.calendarDay} />)}
                {Array.from({ length: new Date(interestCalendarMonth.getFullYear(), interestCalendarMonth.getMonth() + 1, 0).getDate() }, (_, index) => {
                  const day = index + 1;
                  const date = new Date(interestCalendarMonth.getFullYear(), interestCalendarMonth.getMonth(), day);
                  const dateValue = formatDate(date);
                  const minInterestDate = formatDate(addDays(new Date(), 27));
                  const maxInterestDate = formatDate(addDays(new Date(), 37));
                  const disabled = dateValue < minInterestDate || dateValue > maxInterestDate;
                  const selected = dateValue === estimatedInterestDate;
                  return (
                    <TouchableOpacity
                      key={`interest-${dateValue}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected, disabled }}
                      style={[styles.calendarDay, selected && styles.calendarDaySelected, disabled && styles.calendarDayDisabled]}
                      disabled={disabled || saving}
                      onPress={() => {
                        const offset = Math.round((new Date(`${dateValue}T12:00:00`).getTime() - new Date(`${formatDate(new Date())}T12:00:00`).getTime()) / 86400000);
                        setInterestDayOffset(offset);
                        setInterestDayVisible(false);
                      }}
                    ><Text style={[styles.calendarDayText, selected && styles.calendarDayTextSelected, disabled && styles.calendarDayTextDisabled]}>{day}</Text></TouchableOpacity>
                  );
                })}
              </View>
              <Text style={styles.smallNote}>Only eligible dates from {formatDate(addDays(new Date(), 27))} through {formatDate(addDays(new Date(), 37))} can be selected.</Text>
              <TouchableOpacity style={styles.cancelButton} onPress={() => setInterestDayVisible(false)}><Text style={styles.cancelButtonText}>Cancel</Text></TouchableOpacity>
            </View>
          </View>
        </Modal>

        <Modal visible={calendarVisible} transparent animationType="fade" onRequestClose={() => setCalendarVisible(false)}>
          <View style={styles.modalBackdrop}>
            <View style={styles.calendarCard}>
              <Text style={styles.cardTitle}>Choose repayment date</Text>
              <View style={styles.calendarHeader}>
                <TouchableOpacity
                  accessibilityRole="button"
                  style={styles.calendarNav}
                  onPress={() => setCalendarMonth((current) => new Date(current.getFullYear(), current.getMonth() - 1, 1))}
                  disabled={formatDate(new Date(calendarMonth.getFullYear(), calendarMonth.getMonth(), 1)) <= formatDate(new Date(new Date().getFullYear(), new Date().getMonth(), 1))}
                ><Text style={styles.calendarNavText}>‹</Text></TouchableOpacity>
                <Text style={styles.calendarMonth}>{monthLabel(calendarMonth)}</Text>
                <TouchableOpacity
                  accessibilityRole="button"
                  style={styles.calendarNav}
                  onPress={() => setCalendarMonth((current) => new Date(current.getFullYear(), current.getMonth() + 1, 1))}
                  disabled={formatDate(new Date(calendarMonth.getFullYear(), calendarMonth.getMonth(), 1)) >= formatDate(new Date(parseDate(maximumDueDate).getFullYear(), parseDate(maximumDueDate).getMonth(), 1))}
                ><Text style={styles.calendarNavText}>›</Text></TouchableOpacity>
              </View>
              <View style={styles.calendarGrid}>
                {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((day) => <Text key={day} style={styles.calendarWeekday}>{day}</Text>)}
                {Array.from({ length: new Date(calendarMonth.getFullYear(), calendarMonth.getMonth(), 1).getDay() }, (_, index) => <View key={`blank-${index}`} style={styles.calendarDay} />)}
                {Array.from({ length: new Date(calendarMonth.getFullYear(), calendarMonth.getMonth() + 1, 0).getDate() }, (_, index) => {
                  const day = index + 1;
                  const date = new Date(calendarMonth.getFullYear(), calendarMonth.getMonth(), day);
                  const dateValue = formatDate(date);
                  const disabled = dateValue <= minimumDueDate || dateValue > maximumDueDate;
                  const selected = dateValue === dueDate;
                  return (
                    <TouchableOpacity
                      key={dateValue}
                      accessibilityRole="button"
                      accessibilityState={{ selected, disabled }}
                      style={[styles.calendarDay, selected && styles.calendarDaySelected, disabled && styles.calendarDayDisabled]}
                      disabled={disabled || saving}
                      onPress={() => { setDueDate(dateValue); setCalendarVisible(false); }}
                    ><Text style={[styles.calendarDayText, selected && styles.calendarDayTextSelected, disabled && styles.calendarDayTextDisabled]}>{day}</Text></TouchableOpacity>
                  );
                })}
              </View>
              <Text style={styles.smallNote}>Choose a date from tomorrow through {maximumDueDate}.</Text>
              <TouchableOpacity style={styles.cancelButton} onPress={() => setCalendarVisible(false)}><Text style={styles.cancelButtonText}>Cancel</Text></TouchableOpacity>
            </View>
          </View>
        </Modal>

        <Modal visible={loanTermsVisible} transparent animationType="fade" onRequestClose={() => setLoanTermsVisible(false)}>
          <View style={styles.modalBackdrop}>
            <View style={styles.loanTermsCard}>
              <Text style={styles.cardTitle}>Confirm Loan Terms</Text>
              <ScrollView style={styles.loanTermsScroll} contentContainerStyle={{ paddingBottom: 8 }}>
                <Text style={styles.loanTermsText}>{loanTermsText}</Text>
              </ScrollView>
              <View style={styles.loanTermsActions}>
                <TouchableOpacity style={styles.cancelButton} onPress={() => setLoanTermsVisible(false)}>
                  <Text style={styles.cancelButtonText}>CANCEL</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.loanTermsContinue} onPress={() => { setLoanTermsVisible(false); void createAndProcessApplication(); }}>
                  <Text style={styles.buttonText}>CONTINUE</Text>
                </TouchableOpacity>
              </View>
            </View>
          </View>
        </Modal>

        <Modal visible={signatureFlow !== null} transparent animationType="fade" onRequestClose={() => Alert.alert('Loan signatures pending', 'Use BACK to review the previous step, or complete the required confirmations.')}>
          <View style={styles.modalBackdrop}>
            <View style={styles.reasonCard}>
              <Text style={styles.cardTitle}>
                {signatureStep === 'borrower' ? 'Borrower Agreement Signature' : signatureStep === 'guarantor' ? 'Guarantor Confirmation' : 'Review and Issue Loan'}
              </Text>
              {signatureStep === 'borrower' ? (
                <>
                  <Text style={styles.infoText}>{signatureFlow?.borrowerName}</Text>
                  <Text style={styles.smallNote}>The borrower must personally review the loan terms and sign using their own PIN.</Text>
                  <TextInput style={styles.input} value={borrowerPasscode} onChangeText={setBorrowerPasscode} placeholder="Borrower PIN" placeholderTextColor="#6b7280" secureTextEntry keyboardType="number-pad" editable={!signatureSaving} />
                  <TouchableOpacity style={[styles.disburseButton, signatureSaving && styles.disabledButton]} onPress={() => { void confirmGuarantorSignature(); }} disabled={signatureSaving}>
                    <Text style={styles.buttonText}>{signatureSaving ? 'Verifying…' : 'NEXT — GUARANTOR SIGNATURES'}</Text>
                  </TouchableOpacity>
                </>
              ) : signatureStep === 'guarantor' ? (
                <>
                  <Text style={styles.infoText}>{signatureFlow ? guarantorMembers.find((member) => member.id === signatureFlow.memberIds[signatureFlow.index])?.full_name ?? 'Selected guarantor' : ''}</Text>
                  <Text style={styles.smallNote}>{signatureFlow ? `Guarantor ${signatureFlow.index + 1} of ${signatureFlow.memberIds.length}. Each guarantor must enter their own PIN.` : ''}</Text>
                  <TextInput style={styles.input} value={guarantorPasscode} onChangeText={setGuarantorPasscode} placeholder="Guarantor PIN" placeholderTextColor="#6b7280" secureTextEntry keyboardType="number-pad" editable={!signatureSaving} />
                  <TouchableOpacity style={[styles.disburseButton, signatureSaving && styles.disabledButton]} onPress={() => { void confirmGuarantorSignature(); }} disabled={signatureSaving}>
                    <Text style={styles.buttonText}>{signatureSaving ? 'Verifying…' : 'NEXT — CONFIRM GUARANTEE'}</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.replaceButton} disabled={signatureSaving} onPress={() => setReplaceGuarantorVisible(true)}>
                    <Text style={styles.replaceButtonText}>CANNOT SIGN / FORGOT PIN — CHOOSE ANOTHER GUARANTOR</Text>
                  </TouchableOpacity>
                </>
              ) : (
                <>
                  <Text style={styles.infoText}>Borrower: {signatureFlow?.borrowerName}</Text>
                  <Text style={styles.infoText}>Principal: {money(signatureFlow?.requestedAmount ?? 0, currency)}</Text>
                  <Text style={styles.smallNote}>Borrower and all selected guarantors have signed. Continue to check approval and issue the loan. If committee approval is required and still pending, the loan will remain unissued.</Text>
                  <TouchableOpacity style={[styles.disburseButton, signatureSaving && styles.disabledButton]} onPress={() => { void issueApprovedLoan(); }} disabled={signatureSaving}>
                    <Text style={styles.buttonText}>{signatureSaving ? 'Checking approval…' : 'CONTINUE — ISSUE LOAN'}</Text>
                  </TouchableOpacity>
                </>
              )}
              <TouchableOpacity style={styles.cancelButton} disabled={signatureSaving} onPress={() => {
                if (signatureStep === 'issue' && signatureFlow) { setSignatureStep('guarantor'); setSignatureFlow({ ...signatureFlow, index: Math.max(0, signatureFlow.memberIds.length - 1) }); }
                else if (signatureStep === 'guarantor' && signatureFlow && signatureFlow.index > 0) { setSignatureFlow({ ...signatureFlow, index: signatureFlow.index - 1 }); setGuarantorPasscode(''); }
                else if (signatureStep === 'guarantor') { setSignatureStep('borrower'); setGuarantorPasscode(''); }
                else { setBorrowerPasscode(''); setSignatureFlow(null); Alert.alert('Application Saved', 'The loan application remains pending. Reopen it through the loan application records to continue, if that workflow is available.'); }
              }}>
                <Text style={styles.cancelButtonText}>BACK</Text>
              </TouchableOpacity>
            </View>
          </View>
        </Modal>

        <Modal visible={replaceGuarantorVisible} transparent animationType="slide" onRequestClose={() => setReplaceGuarantorVisible(false)}>
          <View style={styles.modalBackdrop}>
            <View style={styles.reasonCard}>
              <Text style={styles.cardTitle}>Select Replacement Guarantor</Text>
              <Text style={styles.smallNote}>Choose an active member who has not already been selected and is not the borrower. The current unsigned guarantor will be replaced.</Text>
              <ScrollView style={{ maxHeight: 320 }}>
                {guarantorMembers.filter((member) => member.id !== selectedMemberId && !signatureFlow?.memberIds.includes(member.id)).map((member) => (
                  <TouchableOpacity key={`replacement-${member.id}`} style={styles.memberButton} disabled={signatureSaving} onPress={() => { void replaceCurrentGuarantor(member); }}>
                    <Text style={styles.memberNumber}>{member.member_number}</Text>
                    <Text style={styles.memberName}>{member.full_name}</Text>
                  </TouchableOpacity>
                ))}
              </ScrollView>
              <TouchableOpacity style={styles.cancelButton} onPress={() => setReplaceGuarantorVisible(false)}><Text style={styles.cancelButtonText}>CANCEL</Text></TouchableOpacity>
            </View>
          </View>
        </Modal>

        <Modal visible={reasonVisible} transparent animationType="fade" onRequestClose={() => setReasonVisible(false)}>
          <View style={styles.modalBackdrop}>
            <View style={styles.reasonCard}>
              <Text style={styles.cardTitle}>Select loan reason</Text>
              {['Agriculture', 'Business', 'Education', 'Emergency'].map((option) => (
                <TouchableOpacity
                  key={option}
                  accessibilityRole="button"
                  accessibilityState={{ selected: reason === option }}
                  style={[styles.reasonOption, reason === option && styles.reasonOptionSelected]}
                  onPress={() => { setReason(option); setReasonVisible(false); }}
                ><Text style={[styles.reasonOptionText, reason === option && styles.reasonOptionTextSelected]}>{option}{reason === option ? '  ✓' : ''}</Text></TouchableOpacity>
              ))}
              <TouchableOpacity style={styles.cancelButton} onPress={() => setReasonVisible(false)}><Text style={styles.cancelButtonText}>Cancel</Text></TouchableOpacity>
            </View>
          </View>
        </Modal>

        {activeMeetingId ? (
          <TouchableOpacity
            accessibilityRole="button"
            style={[styles.disburseButton, { marginTop: 14 }]}
            onPress={() => navigation.navigate('Expenditure', { groupId, meetingId: activeMeetingId })}
            disabled={saving || signatureSaving}
          >
            <Text style={styles.buttonText}>NEXT: EXPENDITURE →</Text>
          </TouchableOpacity>
        ) : null}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f8fafc' },
  content: { padding: 16, paddingBottom: 40 },
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  title: { fontSize: 25, fontWeight: '800', color: '#166534', marginBottom: 5 },
  subtitle: { fontSize: 13, color: '#64748b', marginBottom: 15, lineHeight: 19 },
  balanceCard: { backgroundColor: '#f0fdf4', borderRadius: 14, padding: 16, marginBottom: 14, borderWidth: 1, borderColor: '#bbf7d0' },
  balanceLabel: { fontSize: 14, color: '#374151' },
  balance: { fontSize: 26, fontWeight: '800', color: '#16a34a', marginTop: 4 },
  ruleText: { marginTop: 8, fontSize: 13, color: '#374151', lineHeight: 18 },
  rulesCard: { backgroundColor: '#ffffff', borderRadius: 12, padding: 15, marginBottom: 16, borderWidth: 1, borderColor: '#e2e8f0' },
  previewCard: { backgroundColor: '#f0fdf4', borderRadius: 12, padding: 15, marginTop: 12, borderWidth: 1, borderColor: '#bbf7d0' },
  cardTitle: { fontSize: 15, fontWeight: '800', color: '#166534', marginBottom: 8 },
  ruleRow: { flexDirection: 'row', justifyContent: 'space-between', gap: 12, paddingVertical: 5 },
  ruleName: { color: '#475569', flex: 1, fontSize: 13 },
  ruleValue: { color: '#0f172a', fontSize: 13, fontWeight: '700', textAlign: 'right', flexShrink: 1 },
  totalValue: { color: '#15803d', fontSize: 14, fontWeight: '800', textAlign: 'right', flexShrink: 1 },
  methodDescription: { color: '#475569', fontSize: 12, lineHeight: 18, marginTop: 9, paddingTop: 9, borderTopWidth: 1, borderTopColor: '#e2e8f0' },
  notice: { color: '#92400e', backgroundColor: '#fffbeb', padding: 10, borderRadius: 8, fontSize: 12, lineHeight: 18, marginTop: 10 },
  warning: { color: '#991b1b', backgroundColor: '#fef2f2', padding: 10, borderRadius: 8, fontSize: 12, lineHeight: 18, marginTop: 10 },
  warningTitle: { color: '#991b1b', fontWeight: '800', marginBottom: 5 },
  warningBody: { color: '#991b1b', fontSize: 12, lineHeight: 18 },
  navigationActions: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14, gap: 10 },
  homeNavigationButton: { alignSelf: 'flex-start', backgroundColor: '#16a34a', borderColor: '#16a34a', borderWidth: 1, borderRadius: 9, paddingVertical: 10, paddingHorizontal: 13 },
  homeNavigationText: { color: '#ffffff', fontSize: 14, fontWeight: '800' },
  backToMeetingButton: { alignSelf: 'flex-start', backgroundColor: '#ffffff', borderColor: '#16a34a', borderWidth: 1, borderRadius: 9, paddingVertical: 10, paddingHorizontal: 13, marginBottom: 14 },
  backToMeetingText: { color: '#166534', fontSize: 14, fontWeight: '800' },
  sectionTitle: { fontSize: 16, fontWeight: '800', color: '#166534', marginTop: 12, marginBottom: 8 },
  input: { borderWidth: 1, borderColor: '#cbd5e1', borderRadius: 10, paddingHorizontal: 12, paddingVertical: 12, fontSize: 16, color: '#111827', backgroundColor: '#ffffff' },
  memberButton: { borderWidth: 1, borderColor: '#d1d5db', borderRadius: 10, padding: 13, marginTop: 8, backgroundColor: '#ffffff' },
  loanMemberCard: { borderWidth: 1, borderColor: '#e2e8f0', borderRadius: 10, padding: 13, marginTop: 8, backgroundColor: '#f8fafc' },
  backToListButton: { alignSelf: 'flex-start', borderWidth: 1, borderColor: '#16a34a', borderRadius: 9, paddingVertical: 10, paddingHorizontal: 13, marginTop: 8, marginBottom: 8 },
  backToListText: { color: '#166534', fontSize: 14, fontWeight: '800' },
  selectedMember: { borderColor: '#16a34a', backgroundColor: '#f0fdf4' },
  memberNumber: { fontSize: 13, fontWeight: '800', color: '#16a34a' },
  memberName: { fontSize: 16, fontWeight: '600', color: '#111827', marginTop: 3 },
  memberInfo: { backgroundColor: '#ffffff', borderRadius: 10, padding: 14, marginTop: 10, borderWidth: 1, borderColor: '#d1fae5' },
  infoText: { fontSize: 14, color: '#334155', marginBottom: 4 },
  maximumLoan: { fontSize: 15, fontWeight: '800', color: '#16a34a', marginTop: 5 },
  emptyText: { textAlign: 'center', color: '#6b7280', padding: 20 },
  smallNote: { color: '#64748b', fontSize: 11, lineHeight: 16, marginTop: 8 },
  disburseButton: { backgroundColor: '#16a34a', borderRadius: 10, paddingVertical: 15, alignItems: 'center', marginTop: 24, minHeight: 52, justifyContent: 'center' },
  disabledButton: { opacity: 0.5 },
  buttonText: { color: '#ffffff', fontSize: 15, fontWeight: '800' },
  datePickerButton: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', borderWidth: 1, borderColor: '#cbd5e1', borderRadius: 10, paddingHorizontal: 13, paddingVertical: 13, backgroundColor: '#ffffff' },
  datePickerLabel: { color: '#64748b', fontSize: 12, marginBottom: 4 },
  datePickerValue: { color: '#111827', fontSize: 16, fontWeight: '700' },
  dropdownArrow: { color: '#166534', fontSize: 24, fontWeight: '800', marginLeft: 12 },
  modalBackdrop: { flex: 1, backgroundColor: 'rgba(15, 23, 42, 0.45)', alignItems: 'center', justifyContent: 'center', padding: 18 },
  calendarCard: { width: '100%', maxWidth: 380, backgroundColor: '#ffffff', borderRadius: 16, padding: 16 },
  interestDayCard: { width: '100%', maxWidth: 380, maxHeight: '85%', backgroundColor: '#ffffff', borderRadius: 16, padding: 16 },
  interestDayList: { flexGrow: 0, marginTop: 10 },
  reasonCard: { width: '100%', maxWidth: 360, backgroundColor: '#ffffff', borderRadius: 16, padding: 16 },
  loanTermsCard: { width: '100%', maxWidth: 420, maxHeight: '88%', backgroundColor: '#ffffff', borderRadius: 16, padding: 18 },
  loanTermsScroll: { flexGrow: 0, maxHeight: 480 },
  loanTermsText: { color: '#111827', fontSize: 16, lineHeight: 25 },
  loanTermsActions: { flexDirection: 'row', justifyContent: 'flex-end', alignItems: 'center', gap: 18, borderTopWidth: 1, borderTopColor: '#e5e7eb', marginTop: 12, paddingTop: 8 },
  loanTermsContinue: { backgroundColor: '#0f8f78', borderRadius: 8, paddingHorizontal: 18, paddingVertical: 12 },
  calendarHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 },
  calendarNav: { width: 40, height: 40, borderRadius: 10, backgroundColor: '#f0fdf4', alignItems: 'center', justifyContent: 'center' },
  calendarNavText: { color: '#166534', fontSize: 28, fontWeight: '700', lineHeight: 30 },
  calendarMonth: { color: '#0f172a', fontSize: 16, fontWeight: '800' },
  calendarGrid: { flexDirection: 'row', flexWrap: 'wrap' },
  calendarWeekday: { width: '14.2857%', textAlign: 'center', color: '#64748b', fontSize: 11, fontWeight: '700', paddingVertical: 8 },
  calendarDay: { width: '14.2857%', height: 42, alignItems: 'center', justifyContent: 'center', borderRadius: 9 },
  calendarDaySelected: { backgroundColor: '#16a34a' },
  calendarDayDisabled: { opacity: 0.35 },
  calendarDayText: { color: '#0f172a', fontSize: 14 },
  calendarDayTextSelected: { color: '#ffffff', fontWeight: '800' },
  calendarDayTextDisabled: { color: '#94a3b8' },
  reasonOption: { borderWidth: 1, borderColor: '#e2e8f0', borderRadius: 10, padding: 13, marginBottom: 8, backgroundColor: '#ffffff' },
  reasonOptionSelected: { borderColor: '#16a34a', backgroundColor: '#f0fdf4' },
  reasonOptionText: { color: '#0f172a', fontSize: 15, fontWeight: '600' },
  reasonOptionTextSelected: { color: '#166534', fontWeight: '800' },
  replaceButton: { borderWidth: 1, borderColor: '#dc2626', borderRadius: 10, padding: 12, marginTop: 12, alignItems: 'center' },
  replaceButtonText: { color: '#b91c1c', fontSize: 12, fontWeight: '800', textAlign: 'center' },
  cancelButton: { alignItems: 'center', paddingVertical: 12, marginTop: 8 },
  cancelButtonText: { color: '#64748b', fontSize: 14, fontWeight: '700' },
  muted: { color: '#64748b', marginTop: 10 },
});
