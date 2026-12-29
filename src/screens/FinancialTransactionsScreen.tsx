import { getActiveCurrency } from '../utils/currency';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useFocusEffect, useNavigation, useRoute } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';

import { RootStackParamList } from '../../App';

import {
  getMemberFines,
  getMemberSavings,
  getMeetingAttendanceStatuses,
  getUndoableMeetingTransactions,
  reverseFinancialTransaction,
  getMemberLoanBalance,
  getMembersByGroupId,
  getOpenMeeting,
  getVSLASetupRules,
  recordFinePayment,
  recordInsuranceContribution,
  recordLoanRepayment,
  recordSavings,
  recordSocialFund,
  type MemberFineRecord,
  type VSLASetupRuleRecord,
  getGroupProfitPerShare,
} from '../database/database';

type NavigationProp = NativeStackNavigationProp<RootStackParamList>;

interface RouteParams {
  groupId?: number;
  meetingId?: number | null;
  executiveMemberId?: number;
  currency?: string;
}

interface MemberItem {
  id: number;
  member_number: string;
  full_name: string;
  status: string;
  role?: string | null;
}

function parseAmount(value: string): number {
  const cleaned = value.replace(/,/g, '').trim();

  if (!cleaned) {
    return 0;
  }

  const amount = Number(cleaned);

  return Number.isFinite(amount) ? amount : 0;
}

function formatMoney(value: number): string {
  return Number(value || 0).toLocaleString();
}

function formatDate(value: string): string {
  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return value;
  }

  return date.toLocaleDateString();
}

export default function FinancialTransactionsScreen() {
  const navigation = useNavigation<NavigationProp>();
  const route = useRoute();

  const params = (route.params ?? {}) as RouteParams;

  const groupId = Number(params.groupId ?? 0);

  const suppliedMeetingId =
    params.meetingId === undefined || params.meetingId === null
      ? null
      : Number(params.meetingId);

  const currency = params.currency?.trim() || getActiveCurrency();
  const executiveMemberId = params.executiveMemberId == null ? undefined : Number(params.executiveMemberId);

  const [meetingId, setMeetingId] = useState<number | null>(
    suppliedMeetingId,
  );

  const [members, setMembers] = useState<MemberItem[]>([]);
  const [selectedMemberId, setSelectedMemberId] =
    useState<number | null>(null);

  const [setupRules, setSetupRules] =
    useState<VSLASetupRuleRecord | null>(null);

  const [loanBalance, setLoanBalance] = useState(0);
  const [memberFines, setMemberFines] = useState<MemberFineRecord[]>([]);

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [endingMeeting, setEndingMeeting] = useState(false);
  const [memberSavings, setMemberSavings] = useState<Record<number, { total: number; today: number }>>({});
  const [meetingTransactions, setMeetingTransactions] = useState<any[]>([]);
  const [undoingTransactionIds, setUndoingTransactionIds] = useState<number[]>([]);
  const undoInFlightRef = React.useRef<Set<number>>(new Set());

  const [screen, setScreen] = useState<'list' | 'member' | 'totals'>('list');
  const [searchText, setSearchText] = useState('');
  const [attendanceStatuses, setAttendanceStatuses] = useState<Record<number, string>>({});
  const [doneMemberIds, setDoneMemberIds] = useState<Record<number, boolean>>({});
  const [groupSavings, setGroupSavings] = useState(0);
  const [groupMemberCount, setGroupMemberCount] = useState(0);
  const [listScrollOffset, setListScrollOffset] = useState(0);
  const listScrollRef = React.useRef<ScrollView>(null);
  const memberFinancialLoadRequest = React.useRef(0);
  // Each load gets a number; leaving the screen or starting again cancels older ones.
  const screenLoadRequest = React.useRef(0);

  const [shares, setShares] = useState('');
  const [loanRepayment, setLoanRepayment] = useState('');
  const [socialFund, setSocialFund] = useState('');
  const [insurance, setInsurance] = useState('');
  const [finePayment, setFinePayment] = useState('');



  const selectedMember = useMemo(
    () =>
      members.find(
        (member) => member.id === selectedMemberId,
      ) ?? null,
    [members, selectedMemberId],
  );

  const [memberProfit, setMemberProfit] = useState(0);

  // Allocated profit for the member whose passbook card is open.
  useEffect(() => {
    let active = true;
    setMemberProfit(0);
    if (screen === 'member' && selectedMemberId !== null) {
      getGroupProfitPerShare(groupId)
        .then((summary) => {
          if (active) setMemberProfit(summary.members.find((m) => m.memberId === selectedMemberId)?.profit ?? 0);
        })
        .catch((error) => console.warn('Could not calculate member profit:', error));
    }
    return () => { active = false; };
  }, [groupId, screen, selectedMemberId, meetingTransactions]);

  const todayCollectionTotals = useMemo(() => {
    const totals = {
      savings: 0,
      repayment: 0,
      social: 0,
      insurance: 0,
      finePayment: 0,
    };

    for (const transaction of meetingTransactions) {
      const transactionType = String(transaction.transaction_type || '');
      const isPayment = /(savings|repayment|social|insurance|fine_payment)/i.test(transactionType);
      if (!isPayment) continue;

      const amount = Math.abs(Number(transaction.amount) || 0);
      if (/(savings)/i.test(transactionType)) totals.savings += amount;
      else if (/(repayment)/i.test(transactionType)) totals.repayment += amount;
      else if (/(social)/i.test(transactionType)) totals.social += amount;
      else if (/(insurance)/i.test(transactionType)) totals.insurance += amount;
      else if (/(fine_payment)/i.test(transactionType)) totals.finePayment += amount;
    }

    return {
      ...totals,
      grandTotal: totals.savings + totals.repayment + totals.social + totals.insurance + totals.finePayment,
    };
  }, [meetingTransactions]);

  const shareValue = Number(
    setupRules?.share_value ?? 0,
  );

  const minimumShares = Number(
    setupRules?.minimum_shares_per_meeting ?? 0,
  );

  const maximumShares = Number(
    setupRules?.maximum_shares_per_meeting ?? 0,
  );

  const shareCount = Math.max(
    0,
    parseAmount(shares),
  );

  const savingsAmount =
    shareCount * shareValue;

  const loanAmount = Math.max(
    0,
    parseAmount(loanRepayment),
  );

  const socialAmount = Math.max(
    0,
    parseAmount(socialFund),
  );

  const insuranceAmount = Math.max(
    0,
    parseAmount(insurance),
  );

  const finePaymentAmount = Math.max(
    0,
    parseAmount(finePayment),
  );

  const outstandingFineTotal =
    memberFines.reduce(
      (total, fine) =>
        total + Number(fine.outstanding_amount || 0),
      0,
    );

  const totalPayment =
    savingsAmount +
    loanAmount +
    socialAmount +
    insuranceAmount +
    finePaymentAmount;


  const loadMemberFinancialData = useCallback(
    async (memberId: number) => {
      const requestId = ++memberFinancialLoadRequest.current;
      const [loan, fines] = await Promise.all([
        getMemberLoanBalance(groupId, memberId),
        getMemberFines(groupId, memberId),
      ]);

      // Do not let an earlier member's slower query overwrite the new selection.
      if (requestId !== memberFinancialLoadRequest.current) return;

      setLoanBalance(Number(loan.balance) || 0);
      setMemberFines(fines);
    },
    [groupId],
  );

  const loadData = useCallback(async () => {
    const requestId = ++screenLoadRequest.current;
    const cancelled = () => requestId !== screenLoadRequest.current;

    if (!groupId) {
      setLoading(false);
      return;
    }

    setLoading(true);

    try {
      let activeMeetingId =
        suppliedMeetingId;

      if (activeMeetingId === null) {
        const openMeeting =
          await getOpenMeeting(groupId);

        activeMeetingId =
          openMeeting?.id ?? null;
      }

      if (activeMeetingId === null) {
        throw new Error(
          'No open meeting is available. Start the meeting first.',
        );
      }

      const [memberRows, rules, attendanceRows] = await Promise.all([
        getMembersByGroupId(groupId),
        getVSLASetupRules(groupId),
        getMeetingAttendanceStatuses(activeMeetingId),
      ]);
      if (cancelled()) return;

      const activeMembers =
        (memberRows as MemberItem[])
          .filter(
            (member) =>
              member.status
                ?.toLowerCase() ===
              'active',
          )
          .sort((a, b) =>
            a.full_name.localeCompare(
              b.full_name,
              undefined,
              {
                sensitivity: 'base',
              },
            ),
          );

      const nextAttendance: Record<number, string> = {};
      for (const attendance of attendanceRows) {
        nextAttendance[Number(attendance.member_id)] =
          String(attendance.attendance_status || '').toLowerCase();
      }

      // Read savings a few members at a time so Back can stop the load part-way.
      const savingsRows: (readonly [number, number])[] = [];
      for (let start = 0; start < activeMembers.length; start += 8) {
        const batch = await Promise.all(
          activeMembers.slice(start, start + 8).map(async (member) => [member.id, await getMemberSavings(groupId, member.id)] as const),
        );
        if (cancelled()) return;
        savingsRows.push(...batch);
      }
      const undoableTransactions = await getUndoableMeetingTransactions(activeMeetingId);
      if (cancelled()) return;

      // Restore payment ticks from the meeting's current undoable transactions.
      // Rebuild from scratch so reversed/undone transactions no longer show a tick.
      const transactionDoneUpdates: Record<number, boolean> = {};
      for (const transaction of undoableTransactions as any[]) {
        const transactionType = String(transaction.transaction_type || '');
        const isPayment = /(savings|repayment|social|insurance|fine_payment)/i.test(transactionType);
        if (isPayment && transaction.member_id != null) {
          const memberId = Number(transaction.member_id);
          if (Number.isFinite(memberId)) {
            transactionDoneUpdates[memberId] = true;
          }
        }
      }
      setDoneMemberIds(transactionDoneUpdates);

      const today = new Date();
      const savingsByMember: Record<number, { total: number; today: number }> = {};
      for (const [memberId, total] of savingsRows) {
        savingsByMember[memberId] = { total: Number(total) || 0, today: 0 };
      }
      for (const transaction of undoableTransactions as any[]) {
        if (
          Number(transaction.meeting_id) === Number(activeMeetingId) &&
          transaction.account_type === 'savings' &&
          transaction.transaction_type === 'savings_contribution' &&
          Number(transaction.reversed || 0) === 0 &&
          transaction.member_id != null &&
          typeof transaction.created_at === 'string' &&
          new Date(transaction.created_at).toDateString() === today.toDateString()
        ) {
          const id = Number(transaction.member_id);
          if (savingsByMember[id]) savingsByMember[id].today += Number(transaction.amount) || 0;
        }
      }
      setMemberSavings(savingsByMember);
      setMeetingTransactions(undoableTransactions as any[]);
      setMeetingId(activeMeetingId);
      setMembers(activeMembers);
      setSetupRules(rules);
      setAttendanceStatuses(nextAttendance);
      // Group savings is the sum of the already-loaded member savings values.
      // This avoids running the full Home dashboard/loan-balance calculation
      // just to open the collection screen.
      setGroupSavings(savingsRows.reduce((sum, [, total]) => sum + (Number(total) || 0), 0));
      setGroupMemberCount(activeMembers.length);

    } catch (error) {
      if (cancelled()) return;
      Alert.alert(
        'Financial Transactions',
        error instanceof Error
          ? error.message
          : 'Unable to load financial transactions.',
      );
    } finally {
      if (!cancelled()) setLoading(false);
    }
  }, [
    groupId,
    suppliedMeetingId,
  ]);

  useEffect(() => {
    void loadData();
    return () => {
      screenLoadRequest.current += 1;
      memberFinancialLoadRequest.current += 1;
    };
  }, [loadData]);

  // Refresh the meeting ledger whenever this screen becomes active again,
  // including after returning from Loan Disbursement.
  useFocusEffect(
    useCallback(() => {
      let active = true;
      if (meetingId !== null) {
        getUndoableMeetingTransactions(meetingId)
          .then((rows) => {
            if (active) setMeetingTransactions(rows as any[]);
          })
          .catch((error) => {
            console.warn('Could not refresh meeting transactions:', error);
          });
      }
      return () => {
        active = false;
      };
    }, [meetingId]),
  );

  const selectMember = async (memberId: number) => {
    setSelectedMemberId(memberId);
    setScreen('member');
    setShares('');
    setLoanRepayment('');
    setSocialFund('');
    setInsurance('');
    setFinePayment('');
    setLoanBalance(0);
    setMemberFines([]);

    if (meetingId) {
      // loadMemberFinancialData takes the next number.
      const requestId = memberFinancialLoadRequest.current + 1;
      try {
        await loadMemberFinancialData(memberId);
      } catch (error) {
        // Ignore a failure from a member who is no longer being opened.
        if (requestId !== memberFinancialLoadRequest.current) return;
        Alert.alert(
          'Member details',
          error instanceof Error
            ? error.message
            : 'Unable to load member financial details.',
        );
      }
    }
  };

  const presentMembers = useMemo(
    () => members.filter((member) => {
      const status = attendanceStatuses[member.id];
      return status === 'present' || status === 'late';
    }),
    [members, attendanceStatuses],
  );

  const absentMembers = useMemo(
    () => members.filter((member) => {
      const status = attendanceStatuses[member.id];
      return status !== 'present' && status !== 'late';
    }),
    [members, attendanceStatuses],
  );

  const filteredPresentMembers = useMemo(() => {
    const query = searchText.trim().toLowerCase();
    if (!query) return presentMembers;
    return presentMembers.filter((member) =>
      `${member.full_name} ${member.member_number}`.toLowerCase().includes(query),
    );
  }, [presentMembers, searchText]);

  const filteredAbsentMembers = useMemo(() => {
    const query = searchText.trim().toLowerCase();
    if (!query) return absentMembers;
    return absentMembers.filter((member) =>
      `${member.full_name} ${member.member_number}`.toLowerCase().includes(query),
    );
  }, [absentMembers, searchText]);

  const returnToMemberList = () => {
    if (saving || endingMeeting) return;
    setScreen('list');
    setSelectedMemberId(null);
    setShares('');
    setLoanRepayment('');
    setSocialFund('');
    setInsurance('');
    setFinePayment('');
  };

  useEffect(() => {
    if (screen === 'list') {
      listScrollRef.current?.scrollTo({ y: listScrollOffset, animated: false });
    }
  }, [screen]);

  const validateShares = (): boolean => {
    if (shareCount <= 0) {
      return true;
    }

    if (shareValue <= 0) {
      Alert.alert(
        'Share value missing',
        'The group share value has not been configured.',
      );

      return false;
    }

    if (
      shareCount < minimumShares
    ) {
      Alert.alert(
        'Savings below minimum',
        `This meeting requires at least ${formatMoney(
          minimumShares,
        )} share(s).`,
      );

      return false;
    }

    if (
      maximumShares > 0 &&
      shareCount > maximumShares
    ) {
      Alert.alert(
        'Savings above maximum',
        `This meeting allows a maximum of ${formatMoney(
          maximumShares,
        )} share(s).`,
      );

      return false;
    }

    return true;
  };

  const submitFinancialTransaction =
    async () => {
      if (!meetingId) {
        Alert.alert(
          'Meeting not started',
          'Start the meeting before recording payments.',
        );

        return;
      }

      if (!selectedMemberId) {
        Alert.alert(
          'Member required',
          'Select the member making this payment.',
        );

        return;
      }

      if (!validateShares()) {
        return;
      }

      if (
        loanAmount > loanBalance
      ) {
        Alert.alert(
          'Loan repayment too high',
          `The member's outstanding loan balance is ${currency} ${formatMoney(
            loanBalance,
          )}.`,
        );

        return;
      }

      if (
        finePaymentAmount >
        outstandingFineTotal
      ) {
        Alert.alert(
          'Fine payment too high',
          `The member's outstanding fines total is ${currency} ${formatMoney(
            outstandingFineTotal,
          )}.`,
        );

        return;
      }

      if (totalPayment <= 0) {
        Alert.alert(
          'Payment required',
          'Enter at least one financial payment for this member.',
        );

        return;
      }

      setSaving(true);

      const errors: string[] = [];
      const successfulPayments: string[] =
        [];

      if (savingsAmount > 0) {
        try {
          await recordSavings(
            groupId,
            selectedMemberId,
            savingsAmount,
            meetingId,
          );

          successfulPayments.push(
            'Savings',
          );

          setShares('');
        } catch (error) {
          errors.push(
            `Savings: ${
              error instanceof Error
                ? error.message
                : 'failed'
            }`,
          );
        }
      }

      if (loanAmount > 0) {
        try {
          await recordLoanRepayment(
            groupId,
            selectedMemberId,
            loanAmount,
            meetingId,
            'Loan repayment',
          );

          successfulPayments.push(
            'Loan repayment',
          );

          setLoanRepayment('');
        } catch (error) {
          errors.push(
            `Loan repayment: ${
              error instanceof Error
                ? error.message
                : 'failed'
            }`,
          );
        }
      }

      if (socialAmount > 0) {
        try {
          await recordSocialFund(
            groupId,
            socialAmount,
            meetingId,
            selectedMemberId,
            'Social fund contribution',
          );

          successfulPayments.push(
            'Social Fund',
          );

          setSocialFund('');
        } catch (error) {
          errors.push(
            `Social Fund: ${
              error instanceof Error
                ? error.message
                : 'failed'
            }`,
          );
        }
      }

      if (insuranceAmount > 0) {
        try {
          await recordInsuranceContribution(
            groupId,
            selectedMemberId,
            insuranceAmount,
            meetingId,
          );

          successfulPayments.push(
            'Insurance',
          );

          setInsurance('');
        } catch (error) {
          errors.push(
            `Insurance: ${
              error instanceof Error
                ? error.message
                : 'failed'
            }`,
          );
        }
      }

      if (finePaymentAmount > 0) {
        try {
          await recordFinePayment(
            groupId,
            selectedMemberId,
            finePaymentAmount,
            meetingId,
          );

          successfulPayments.push(
            'Fine payment',
          );

          setFinePayment('');
        } catch (error) {
          errors.push(
            `Fine payment: ${
              error instanceof Error
                ? error.message
                : 'failed'
            }`,
          );
        }
      }

      // Update this member and the group totals locally. Savings transactions
      // are recorded by recordFinancialIncome() as POSITIVE amounts, and
      // getMemberSavings() sums those positive amounts. Add the saved amount
      // to both displayed totals immediately; do not subtract it.
      const savedMemberId = Number(selectedMemberId);
      const savedSavings = successfulPayments.includes('Savings');
      const savedRepayment = successfulPayments.includes('Loan repayment');
      const savedFine = successfulPayments.includes('Fine payment');

      if (savedSavings) {
        setMemberSavings((current) => {
          const previous = current[savedMemberId] ?? { total: 0, today: 0 };
          return {
            ...current,
            [savedMemberId]: {
              // recordFinancialIncome() stores savings as positive amounts,
              // matching the SUM(amount) used by getMemberSavings().
              total: previous.total + savingsAmount,
              today: previous.today + savingsAmount,
            },
          };
        });
        setGroupSavings((current) => current + savingsAmount);
      }
      if (savedRepayment) {
        setLoanBalance((current) => Math.max(0, current - loanAmount));
      }
      if (savedFine) {
        setMemberFines((current) => {
          let remaining = finePaymentAmount;
          return current.map((fine) => {
            const outstanding = Math.max(0, Number(fine.outstanding_amount) || 0);
            const applied = Math.min(outstanding, remaining);
            remaining -= applied;
            return {
              ...fine,
              outstanding_amount: outstanding - applied,
              amount_paid: (Number(fine.amount_paid) || 0) + applied,
            };
          });
        });
      }

      if (successfulPayments.length > 0) {
        setDoneMemberIds((current) => ({ ...current, [savedMemberId]: true }));
        try {
          const currentMeetingTransactions = await getUndoableMeetingTransactions(meetingId);
          setMeetingTransactions(currentMeetingTransactions as any[]);
        } catch (refreshError) {
          console.warn('Could not refresh current meeting transaction list:', refreshError);
        }
      }

      setSaving(false);

      if (errors.length > 0) {
        Alert.alert(
          'Some payments failed',
          [
            successfulPayments.length > 0
              ? `Saved: ${successfulPayments.join(
                  ', ',
                )}`
              : '',
            `Failed:\n${errors.join('\n')}`,
          ]
            .filter(Boolean)
            .join('\n\n'),
        );

        return;
      }

      // Refresh the member's real outstanding loan balance from SQLite after
      // the repayment is saved. Keep this member's page open so the secretary
      // can review the new balance before explicitly tapping Next Member.
      let remainingLoanBalance = loanBalance;
      if (savedRepayment) {
        try {
          const latestLoan = await getMemberLoanBalance(groupId, savedMemberId);
          remainingLoanBalance = Math.max(0, Number(latestLoan?.balance ?? 0));
          setLoanBalance(remainingLoanBalance);
        } catch (refreshError) {
          console.warn('Could not refresh the member loan balance:', refreshError);
          remainingLoanBalance = Math.max(0, loanBalance - loanAmount);
          setLoanBalance(remainingLoanBalance);
        }
      }

      Alert.alert(
        'Transactions Saved',
        [
          `Member: ${selectedMember?.full_name ?? ''}`,
          `Total paid: ${currency} ${formatMoney(totalPayment)}`,
          `Loan repayment: ${currency} ${formatMoney(savedRepayment ? loanAmount : 0)}`,
          `Remaining loan balance: ${currency} ${formatMoney(remainingLoanBalance)}`,
          '',
          'Tap Next Member to continue to the next member.',
        ].join('\\n'),
      );
    };


  const goToNextMember = () => {
    if (!selectedMemberId || saving || endingMeeting) return;
    const currentIndex = presentMembers.findIndex((member) => member.id === selectedMemberId);
    const nextMember = currentIndex >= 0 ? presentMembers[currentIndex + 1] : undefined;
    if (!nextMember) {
      setSelectedMemberId(null);
      setScreen('totals');
      return;
    }
    void selectMember(nextMember.id);
  };

  const handleNextScreen = () => {
    if (!meetingId) {
      Alert.alert(
        'Meeting not available',
        'There is no open meeting to continue.',
      );

      return;
    }

    navigation.navigate('LoanDisbursement', {
      groupId,
      meetingId,
      executiveMemberId,
      currency,
    });
  };

  const handleBack = () => {
    if (saving || endingMeeting) {
      return;
    }

    navigation.goBack();
  };

  const handleEndMeeting = () => {
    if (!meetingId) {
      Alert.alert('Meeting not available', 'There is no open meeting to close.');
      return;
    }
    const executive = members.find((member) => member.status?.toLowerCase() === 'active' && member.role?.toLowerCase() === 'executive');
    if (!executive) {
      Alert.alert('Executive Required', 'An active executive member is required to close the meeting.');
      return;
    }
    navigation.navigate('CloseMeeting', { groupId, executiveMemberId: executive.id, meetingId });
  };

  const handleUndoTransaction = (transaction: any) => {
    const transactionId = Number(transaction.id);
    if (!Number.isInteger(transactionId) || transactionId <= 0 || undoInFlightRef.current.has(transactionId)) {
      return;
    }

    Alert.alert(
      'Undo transaction?',
      `Reverse ${String(transaction.transaction_type || 'transaction').replace(/_/g, ' ')} of ${currency} ${formatMoney(Math.abs(Number(transaction.amount) || 0))}? The original record will remain in the audit history.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Undo',
          style: 'destructive',
          onPress: async () => {
            // Lock synchronously before starting the async database operation.
            // This prevents rapid taps or duplicate alert callbacks undoing twice.
            if (undoInFlightRef.current.has(transactionId)) return;
            undoInFlightRef.current.add(transactionId);
            setUndoingTransactionIds((current) => [...current, transactionId]);

            try {
              await reverseFinancialTransaction(
                transactionId,
                'Transaction reversed by group executive through Financial Transactions',
                null,
              );

              const reversedAmount = Math.abs(Number(transaction.amount) || 0);
              const memberId = transaction.member_id == null ? null : Number(transaction.member_id);
              const isSavings = transaction.account_type === 'savings' && transaction.transaction_type === 'savings_contribution';
              const transactionDate = typeof transaction.created_at === 'string' ? new Date(transaction.created_at) : null;
              const isToday = !!transactionDate && !Number.isNaN(transactionDate.getTime()) && transactionDate.toDateString() === new Date().toDateString();

              // One successful reversal changes each displayed savings total once.
              // The database reversal marks the original transaction reversed;
              // do not apply another deduction after refreshing the screen.
              if (isSavings && memberId !== null) {
                setMemberSavings((current) => {
                  const previous = current[memberId] ?? { total: 0, today: 0 };
                  return {
                    ...current,
                    [memberId]: {
                      total: Math.max(0, previous.total - reversedAmount),
                      today: isToday ? Math.max(0, previous.today - reversedAmount) : previous.today,
                    },
                  };
                });
                setGroupSavings((current) => Math.max(0, current - reversedAmount));
              }

              const remainingTransactions = meetingTransactions.filter((item) => Number(item.id) !== transactionId);
              setMeetingTransactions(remainingTransactions);
              if (memberId !== null) {
                const stillHasPayment = remainingTransactions.some((item) =>
                  Number(item.member_id) === memberId && /(savings|repayment|social|insurance|fine_payment)/i.test(String(item.transaction_type || '')),
                );
                if (!stillHasPayment) {
                  setDoneMemberIds((current) => {
                    const next = { ...current };
                    delete next[memberId];
                    return next;
                  });
                }
              }

              // Refresh only this meeting's undo list; do not reload member totals
              // and deduct the same amount a second time.
              try {
                const refreshedTransactions = await getUndoableMeetingTransactions(Number(meetingId));
                setMeetingTransactions(refreshedTransactions as any[]);
              } catch {
                // The successful reversal and local totals remain applied even
                // if refreshing the optional undo list fails.
              }
              Alert.alert('Transaction reversed', 'The transaction was reversed. Member and group savings were reduced once.');
            } catch (error) {
              Alert.alert('Unable to undo', error instanceof Error ? error.message : 'The transaction could not be reversed.');
            } finally {
              undoInFlightRef.current.delete(transactionId);
              setUndoingTransactionIds((current) => current.filter((id) => id !== transactionId));
            }
          },
        },
      ],
    );
  };

  if (!groupId) {
    return (
      <SafeAreaView
        style={styles.safeArea}
      >
        <View style={styles.centered}>
          <Text style={styles.errorText}>
            Group information is missing.
          </Text>
        </View>
      </SafeAreaView>
    );
  }

  if (loading) {
    return (
      <SafeAreaView
        style={styles.safeArea}
      >
        <View style={styles.centered}>
          <ActivityIndicator
            size="large"
            color="#16a34a"
          />

          <Text style={styles.loadingText}>
            Loading financial transactions...
          </Text>

          <TouchableOpacity style={styles.backButton} onPress={handleBack}>
            <Text style={styles.backButtonText}>Back</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  if (!meetingId) {
    return (
      <SafeAreaView
        style={styles.safeArea}
      >
        <View style={styles.centered}>
          <Text style={styles.title}>
            Financial Transactions
          </Text>

          <Text style={styles.emptyText}>
            Start a meeting before recording payments.
          </Text>

          <TouchableOpacity
            style={styles.backButton}
            onPress={handleBack}
          >
            <Text
              style={styles.backButtonText}
            >
              Back
            </Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  const currentIndex = selectedMemberId === null
    ? -1
    : presentMembers.findIndex((member) => member.id === selectedMemberId);

  const hasNextMember = currentIndex >= 0;
  const isLastPresentMember = currentIndex >= 0 && currentIndex === presentMembers.length - 1;

  return (
    <SafeAreaView
      style={styles.safeArea}
    >
      <ScrollView
        ref={screen === 'list' ? listScrollRef : undefined}
        contentContainerStyle={styles.container}
        keyboardShouldPersistTaps="handled"
        onScroll={screen === 'list' ? (event) => setListScrollOffset(event.nativeEvent.contentOffset.y) : undefined}
        scrollEventThrottle={16}
      >
        {screen === 'list' ? (
          <>
            <View style={styles.header}>
              <Text style={styles.headerTitle}>Savings - Please record money collected today</Text>
              <Text style={styles.headerSubtitle}>Meeting #{meetingId}</Text>
            </View>

            <TextInput
              style={styles.searchInput}
              value={searchText}
              onChangeText={setSearchText}
              placeholder="Search member..."
              placeholderTextColor="#888"
              autoCapitalize="none"
            />

            <View style={styles.memberSavingsCard}>
              <Text style={styles.sectionTitle}>Present Members</Text>
              {filteredPresentMembers.length === 0 ? (
                <Text style={styles.emptyText}>
                  {presentMembers.length === 0
                    ? 'No members are marked Present or Late for this meeting.'
                    : 'No matching member found.'}
                </Text>
              ) : filteredPresentMembers.map((member) => (
                <TouchableOpacity
                  key={member.id}
                  style={styles.memberListRow}
                  onPress={() => void selectMember(member.id)}
                  disabled={saving || endingMeeting}
                >
                  <View style={styles.memberAvatar}>
                    <Text style={styles.memberAvatarText}>👤</Text>
                  </View>
                  <View style={styles.memberListIdentity}>
                    <Text style={styles.memberSavingsName}>{member.full_name}</Text>
                    <Text style={styles.memberSavingsNumber}>{member.member_number}</Text>
                  </View>
                  {doneMemberIds[member.id] ? (
                    <Text style={styles.completedTick}>✓</Text>
                  ) : null}
                  <Text style={styles.memberListArrow}>›</Text>
                </TouchableOpacity>
              ))}
            </View>

            <View style={styles.memberSavingsCard}>
              <Text style={styles.sectionTitle}>Absent / Not Marked</Text>
              {filteredAbsentMembers.length === 0 ? (
                <Text style={styles.emptyText}>
                  {absentMembers.length === 0
                    ? 'No absent or unmarked members.'
                    : 'No matching member found.'}
                </Text>
              ) : filteredAbsentMembers.map((member) => {
                const attendance = attendanceStatuses[member.id] || '';
                const paid = Boolean(doneMemberIds[member.id]);
                const statusLabel = attendance === 'absent' ? 'Absent' : 'Not marked';
                return (
                  <TouchableOpacity
                    key={member.id}
                    style={styles.memberListRow}
                    onPress={() => void selectMember(member.id)}
                    disabled={saving || endingMeeting}
                  >
                    <View style={styles.memberAvatar}>
                      <Text style={styles.memberAvatarText}>👤</Text>
                    </View>
                    <View style={styles.memberListIdentity}>
                      <Text style={styles.memberSavingsName}>{member.full_name}</Text>
                      <Text style={styles.memberSavingsNumber}>{member.member_number}</Text>
                      <Text style={styles.courtesyStatusText}>
                        {paid ? (attendance === 'absent' ? 'Absent but Paid' : 'Not marked but Paid') : `${statusLabel} - Courtesy Payment`}
                      </Text>
                    </View>
                    {paid ? (
                      <Text style={styles.courtesyCompletedTick}>✓</Text>
                    ) : null}
                    <Text style={styles.memberListArrow}>›</Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            <View style={styles.memberSavingsCard}>
              <Text style={styles.sectionTitle}>Transactions This Meeting</Text>
              {meetingTransactions.length === 0 ? (
                <Text style={styles.emptyText}>No transactions available to undo.</Text>
              ) : (
                <ScrollView style={styles.transactionRecordsBox} nestedScrollEnabled showsVerticalScrollIndicator>
                  {meetingTransactions.map((transaction) => {
                    const member = members.find((item) => item.id === Number(transaction.member_id));
                    return (
                      <View key={transaction.id} style={styles.transactionUndoRow}>
                        <View style={styles.transactionUndoDetails}>
                          <Text style={styles.memberSavingsName} numberOfLines={2}>{member?.full_name ?? 'Group transaction'}</Text>
                          <Text style={styles.memberSavingsNumber} numberOfLines={2}>{String(transaction.transaction_type).replace(/_/g, ' ')}</Text>
                          <Text style={styles.transactionAmount}>{currency} {formatMoney(Math.abs(Number(transaction.amount) || 0))}</Text>
                        </View>
                        <TouchableOpacity style={styles.undoButton} onPress={() => handleUndoTransaction(transaction)} disabled={saving || endingMeeting || undoingTransactionIds.includes(Number(transaction.id))}>
                          <Text style={styles.undoButtonText}>Undo</Text>
                        </TouchableOpacity>
                      </View>
                    );
                  })}
                </ScrollView>
              )}
            </View>

            <TouchableOpacity
              style={[styles.nextButton, (saving || endingMeeting) && styles.disabledButton]}
              onPress={() => setScreen('totals')}
              disabled={saving || endingMeeting}
            >
              <Text style={styles.nextButtonText}>Next: This Meeting</Text>
            </TouchableOpacity>

            <TouchableOpacity style={styles.endMeetingButton} onPress={handleEndMeeting} disabled={saving || endingMeeting}>
              <Text style={styles.endMeetingText}>Close Meeting</Text>
            </TouchableOpacity>

            <TouchableOpacity style={styles.backButton} onPress={handleBack} disabled={saving || endingMeeting}>
              <Text style={styles.backButtonText}>Back</Text>
            </TouchableOpacity>
          </>
        ) : screen === 'totals' ? (
          <>
            <View style={styles.header}>
              <Text style={styles.headerTitle}>This Meeting</Text>
              <Text style={styles.headerSubtitle}>Today's Collections - Meeting #{meetingId}</Text>
            </View>

            <View style={styles.memberSavingsCard}>
              <Text style={styles.sectionTitle}>Today's Collections - Meeting #{meetingId}</Text>
              <View style={styles.infoRow}>
                <Text style={styles.infoLabel}>Savings</Text>
                <Text style={styles.infoValue}>{currency} {formatMoney(todayCollectionTotals.savings)}</Text>
              </View>
              <View style={styles.infoRow}>
                <Text style={styles.infoLabel}>Loan Repayment</Text>
                <Text style={styles.infoValue}>{currency} {formatMoney(todayCollectionTotals.repayment)}</Text>
              </View>
              <View style={styles.infoRow}>
                <Text style={styles.infoLabel}>Social Fund</Text>
                <Text style={styles.infoValue}>{currency} {formatMoney(todayCollectionTotals.social)}</Text>
              </View>
              <View style={styles.infoRow}>
                <Text style={styles.infoLabel}>Insurance</Text>
                <Text style={styles.infoValue}>{currency} {formatMoney(todayCollectionTotals.insurance)}</Text>
              </View>
              <View style={styles.infoRow}>
                <Text style={styles.infoLabel}>Fine Payment</Text>
                <Text style={styles.infoValue}>{currency} {formatMoney(todayCollectionTotals.finePayment)}</Text>
              </View>
              <View style={[styles.infoRow, { borderTopWidth: 1, borderTopColor: '#e5e7eb', marginTop: 6, paddingTop: 12 }]}>
                <Text style={[styles.infoLabel, { fontWeight: '900', color: '#166534' }]}>Total Savings Collected This Meeting</Text>
                <Text style={[styles.infoValue, { fontSize: 17, color: '#166534' }]}>{currency} {formatMoney(todayCollectionTotals.savings)}</Text>
              </View>
              <View style={styles.infoRow}>
                <Text style={styles.infoLabel}>Total Loan Repayments This Meeting</Text>
                <Text style={styles.infoValue}>{currency} {formatMoney(todayCollectionTotals.repayment)}</Text>
              </View>
              <View style={styles.infoRow}>
                <Text style={styles.infoLabel}>Current Total Group Savings</Text>
                <Text style={styles.infoValue}>{currency} {formatMoney(groupSavings)}</Text>
              </View>
              <View style={[styles.infoRow, { borderTopWidth: 1, borderTopColor: '#e5e7eb', marginTop: 6, paddingTop: 12 }]}>
                <Text style={[styles.infoLabel, { fontWeight: '900', color: '#166534' }]}>Grand Total Collected This Meeting</Text>
                <Text style={[styles.infoValue, { fontSize: 17, color: '#166534' }]}>{currency} {formatMoney(todayCollectionTotals.grandTotal)}</Text>
              </View>
            </View>

            <View style={styles.memberSavingsCard}>
              <Text style={styles.sectionTitle}>Every Transaction This Meeting</Text>
              {meetingTransactions.length === 0 ? (
                <Text style={styles.emptyText}>No transactions have been recorded for this meeting.</Text>
              ) : meetingTransactions.map((transaction, index) => {
                const transactionMember = members.find((member) => Number(member.id) === Number(transaction.member_id));
                const transactionLabel = String(transaction.transaction_type || transaction.account_type || 'Transaction')
                  .replace(/_/g, ' ')
                  .replace(/\\b\\w/g, (letter: string) => letter.toUpperCase());
                const transactionAmount = Number(transaction.amount) || 0;
                return (
                  <View key={transaction.id ?? `${transaction.member_id}-${transaction.transaction_type}-${index}`} style={styles.memberSavingsRow}>
                    <View style={styles.memberSavingsIdentity}>
                      <Text style={styles.memberSavingsName}>{transactionMember?.full_name || 'Group transaction'}</Text>
                      <Text style={styles.memberSavingsNumber}>
                        {transactionMember?.member_number ? `${transactionMember.member_number} • ` : ''}{transactionLabel}
                      </Text>
                      {transaction.created_at ? <Text style={styles.memberSavingsNumber}>{formatDate(transaction.created_at)}</Text> : null}
                      {transaction.reason ? <Text style={styles.memberSavingsNumber}>{transaction.reason}</Text> : null}
                    </View>
                    <View style={styles.memberSavingsAmounts}>
                      <Text style={styles.memberSavingsTotal}>
                        {transactionAmount < 0 ? '−' : ''}{currency} {formatMoney(Math.abs(transactionAmount))}
                      </Text>
                    </View>
                  </View>
                );
              })}
            </View>

            <TouchableOpacity
              style={[styles.nextButton, (saving || endingMeeting) && styles.disabledButton]}
              onPress={handleNextScreen}
              disabled={saving || endingMeeting}
            >
              <Text style={styles.nextButtonText}>Next: Loan Disbursement</Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={styles.backButton}
              onPress={() => setScreen('list')}
              disabled={saving || endingMeeting}
            >
              <Text style={styles.backButtonText}>Back to Transactions</Text>
            </TouchableOpacity>
          </>
        ) : selectedMember ? (
          <>
            <View style={styles.memberPageHeader}>
              <TouchableOpacity onPress={returnToMemberList} style={styles.memberPageBack}>
                <Text style={styles.memberPageBackText}>‹ Back</Text>
              </TouchableOpacity>
              <View style={styles.memberPageHeaderTitle}>
                <Text style={styles.memberPageName}>{selectedMember.full_name} - Savings</Text>
                <Text style={styles.memberSavingsNumber}>{selectedMember.member_number}</Text>
              </View>
              <Text style={styles.memberAvatarText}>👤</Text>
            </View>

            <View style={styles.progressCard}>
              <Text style={styles.progressTitle}>Savings Progress</Text>
              <View style={styles.infoRow}>
                <Text style={styles.infoLabel}>Total Savings</Text>
                <Text style={styles.infoValue}>{currency} {formatMoney(memberSavings[selectedMember.id]?.total ?? 0)}</Text>
              </View>
              <View style={styles.infoRow}>
                <Text style={styles.infoLabel}>Profit</Text>
                <Text style={styles.profitValue}>+{currency} {formatMoney(memberProfit)}</Text>
              </View>
              <View style={styles.progressTotalRow}>
                <Text style={styles.progressTotalLabel}>Savings + Profit</Text>
                <Text style={styles.progressTotalValue}>{currency} {formatMoney((memberSavings[selectedMember.id]?.total ?? 0) + memberProfit)}</Text>
              </View>
              <View style={styles.groupStats}>
                <View style={styles.groupStatItem}>
                  <Text style={styles.groupStatLabel}>Total Group Saved</Text>
                  <Text style={styles.groupStatValue}>{currency} {formatMoney(groupSavings)}</Text>
                </View>
                <View style={styles.groupStatItem}>
                  <Text style={styles.groupStatLabel}>Total Group Members</Text>
                  <Text style={styles.groupStatValue}>{formatMoney(groupMemberCount)}</Text>
                </View>
              </View>
            </View>

            <View style={styles.card}>
              <Text style={styles.sectionTitle}>NEW SAVINGS</Text>
              <Text style={styles.fieldLabel}>New Shares</Text>
              <TextInput
                style={styles.input}
                value={shares}
                onChangeText={setShares}
                placeholder="Enter shares"
                placeholderTextColor="#888"
                keyboardType="numeric"
                editable={!saving}
              />
              <View style={styles.infoRow}>
                <Text style={styles.infoLabel}>Share value</Text>
                <Text style={styles.infoValue}>{currency} {formatMoney(shareValue)}</Text>
              </View>
              <View style={styles.infoRow}>
                <Text style={styles.infoLabel}>New Savings</Text>
                <Text style={styles.newSavingsValue}>{currency} {formatMoney(savingsAmount)}</Text>
              </View>
              <Text style={styles.helperText}>
                Minimum shares: {formatMoney(minimumShares)}
                {maximumShares > 0 ? ` • Maximum: ${formatMoney(maximumShares)}` : ''}
              </Text>
            </View>

            <View style={styles.balanceCard}>
              <Text style={styles.balanceLabel}>Outstanding Loan Balance</Text>
              <Text style={styles.balanceAmount}>{currency} {formatMoney(loanBalance)}</Text>
            </View>

            <View style={styles.card}>
              <Text style={styles.sectionTitle}>Loan Repayment</Text>
              <TextInput style={styles.input} value={loanRepayment} onChangeText={setLoanRepayment} placeholder="Enter repayment amount" placeholderTextColor="#888" keyboardType="numeric" editable={!saving} />
            </View>

            <View style={styles.card}>
              <Text style={styles.sectionTitle}>Social Fund</Text>
              <TextInput style={styles.input} value={socialFund} onChangeText={setSocialFund} placeholder="Enter social fund contribution" placeholderTextColor="#888" keyboardType="numeric" editable={!saving} />
            </View>

            <View style={styles.card}>
              <Text style={styles.sectionTitle}>Insurance</Text>
              <TextInput style={styles.input} value={insurance} onChangeText={setInsurance} placeholder="Enter insurance contribution" placeholderTextColor="#888" keyboardType="numeric" editable={!saving} />
            </View>

            <View style={styles.card}>
              <Text style={styles.sectionTitle}>Existing Fines</Text>
              {memberFines.length === 0 ? (
                <Text style={styles.emptyText}>No outstanding fines for this member.</Text>
              ) : (
                <>
                  {memberFines.map((fine, index) => (
                    <View key={fine.id ?? `${fine.fine_type}-${index}`} style={styles.fineRow}>
                      <View style={styles.fineDetails}>
                        <Text style={styles.fineType}>{fine.fine_type}</Text>
                        {'fine_date' in fine && typeof fine.fine_date === 'string' ? <Text style={styles.fineDate}>{formatDate(fine.fine_date)}</Text> : null}
                      </View>
                      <Text style={styles.fineAmount}>{currency} {formatMoney(Number(fine.outstanding_amount || 0))}</Text>
                    </View>
                  ))}
                  <View style={styles.totalRow}>
                    <Text style={styles.totalLabel}>Outstanding fines</Text>
                    <Text style={styles.totalValue}>{currency} {formatMoney(outstandingFineTotal)}</Text>
                  </View>
                </>
              )}
              {outstandingFineTotal > 0 ? (
                <>
                  <Text style={styles.fieldLabel}>Fine payment</Text>
                  <TextInput style={styles.input} value={finePayment} onChangeText={setFinePayment} placeholder="Enter fine payment" placeholderTextColor="#888" keyboardType="numeric" editable={!saving} />
                </>
              ) : null}
            </View>

            <View style={styles.card}>
              <Text style={styles.sectionTitle}>Automatic Fines</Text>
              <Text style={styles.helperText}>Fines are assessed automatically from attendance, savings, insurance and loan-repayment rules. Only actual fine payments can be entered manually here.</Text>
            </View>

            <View style={styles.summaryCard}>
              <Text style={styles.sectionTitle}>Payment Summary</Text>
              {[
                ['Savings', savingsAmount],
                ['Loan repayment', loanAmount],
                ['Social', socialAmount],
                ['Insurance', insuranceAmount],
                ['Fine', finePaymentAmount],
              ].map(([label, amount]) => (
                <View style={styles.infoRow} key={String(label)}>
                  <Text style={styles.infoLabel}>{label}</Text>
                  <Text style={styles.infoValue}>{currency} {formatMoney(Number(amount))}</Text>
                </View>
              ))}
              <View style={styles.totalRow}>
                <Text style={styles.totalLabel}>Total Payment</Text>
                <Text style={styles.totalValue}>{currency} {formatMoney(totalPayment)}</Text>
              </View>
            </View>

            <TouchableOpacity
              style={[styles.primaryButton, saving && styles.disabledButton]}
              onPress={() => void submitFinancialTransaction()}
              disabled={saving || endingMeeting || !selectedMember}
            >
              {saving ? <ActivityIndicator color="#ffffff" /> : <Text style={styles.primaryButtonText}>Save Financial Transaction</Text>}
            </TouchableOpacity>

            <TouchableOpacity
              style={[styles.nextMemberButton, !hasNextMember && styles.disabledOutlineButton]}
              onPress={goToNextMember}
              disabled={!hasNextMember || saving || endingMeeting}
            >
              <Text style={styles.nextMemberText}>{isLastPresentMember ? 'Meeting Summary' : 'Next Member >'}</Text>
            </TouchableOpacity>
          </>
        ) : (
          <View style={styles.centered}>
            <Text style={styles.emptyText}>Select a member from the list.</Text>
            <TouchableOpacity style={styles.backButton} onPress={returnToMemberList}>
              <Text style={styles.backButtonText}>Back to members</Text>
            </TouchableOpacity>
          </View>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: '#f5f7f5',
  },

  container: {
    padding: 16,
    paddingBottom: 40,
  },

  centered: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },

  header: {
    backgroundColor: '#16a34a',
    borderRadius: 14,
    padding: 18,
    marginBottom: 14,
  },

  headerTitle: {
    color: '#ffffff',
    fontSize: 22,
    fontWeight: '800',
  },

  headerSubtitle: {
    color: '#ffffff',
    opacity: 0.9,
    marginTop: 4,
    fontSize: 14,
  },


  title: {
    fontSize: 22,
    fontWeight: '800',
    color: '#222222',
    marginBottom: 12,
  },

  card: {
    backgroundColor: '#ffffff',
    borderRadius: 14,
    padding: 16,
    marginBottom: 14,
    elevation: 2,
  },

  balanceCard: {
    backgroundColor: '#e8f5e9',
    borderRadius: 14,
    padding: 16,
    marginBottom: 14,
    borderWidth: 1,
    borderColor: '#bbf7d0',
  },

  balanceLabel: {
    color: '#166534',
    fontSize: 14,
    fontWeight: '600',
  },

  balanceAmount: {
    color: '#15803d',
    fontSize: 24,
    fontWeight: '800',
    marginTop: 5,
  },

  summaryCard: {
    backgroundColor: '#ffffff',
    borderRadius: 14,
    padding: 16,
    marginBottom: 14,
    borderWidth: 1,
    borderColor: '#16a34a',
  },

  cashReconciliationCard: {
    backgroundColor: '#ffffff',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#d1d5db',
    padding: 14,
    marginTop: 8,
    marginBottom: 14,
  },

  cashInput: {
    minHeight: 48,
    borderWidth: 1,
    borderColor: '#9ca3af',
    borderRadius: 10,
    backgroundColor: '#ffffff',
    paddingHorizontal: 12,
    marginTop: 12,
    color: '#111827',
    fontSize: 16,
  },

  sectionTitle: {
    fontSize: 18,
    fontWeight: '800',
    color: '#222222',
    marginBottom: 12,
  },

  fieldLabel: {
    fontSize: 14,
    fontWeight: '700',
    color: '#444444',
    marginBottom: 7,
    marginTop: 8,
  },

  input: {
    borderWidth: 1,
    borderColor: '#cccccc',
    borderRadius: 10,
    paddingHorizontal: 13,
    paddingVertical: 12,
    fontSize: 16,
    color: '#222222',
    backgroundColor: '#ffffff',
  },

  disabledInput: {
    backgroundColor: '#eeeeee',
    color: '#666666',
  },

  selector: {
    minHeight: 48,
    borderWidth: 1,
    borderColor: '#cccccc',
    borderRadius: 10,
    paddingHorizontal: 13,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#ffffff',
  },

  selectorText: {
    flex: 1,
    color: '#222222',
    fontSize: 15,
    fontWeight: '600',
  },

  placeholderText: {
    flex: 1,
    color: '#888888',
    fontSize: 15,
  },

  arrow: {
    marginLeft: 10,
    color: '#16a34a',
    fontWeight: '800',
  },

  optionsBox: {
    borderWidth: 1,
    borderColor: '#dddddd',
    borderRadius: 10,
    marginTop: 6,
    overflow: 'hidden',
    backgroundColor: '#ffffff',
  },

  option: {
    paddingHorizontal: 13,
    paddingVertical: 13,
    borderBottomWidth: 1,
    borderBottomColor: '#eeeeee',
  },

  optionText: {
    color: '#222222',
    fontSize: 15,
  },

  memberSummary: {
    marginTop: 12,
    padding: 12,
    backgroundColor: '#f0fdf4',
    borderRadius: 10,
  },

  memberName: {
    fontSize: 16,
    fontWeight: '800',
    color: '#166534',
  },

  memberNumber: {
    fontSize: 13,
    color: '#555555',
    marginTop: 3,
  },

  infoRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 7,
  },

  infoLabel: {
    color: '#555555',
    fontSize: 14,
  },

  infoValue: {
    color: '#222222',
    fontSize: 15,
    fontWeight: '700',
  },

  helperText: {
    color: '#777777',
    fontSize: 12,
    lineHeight: 18,
    marginTop: 7,
  },

  fineRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#eeeeee',
  },

  fineDetails: {
    flex: 1,
    paddingRight: 10,
  },

  fineType: {
    color: '#333333',
    fontSize: 14,
    fontWeight: '700',
  },

  fineDate: {
    color: '#888888',
    fontSize: 12,
    marginTop: 3,
  },

  fineAmount: {
    color: '#dc2626',
    fontSize: 14,
    fontWeight: '800',
  },

  totalRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 12,
    paddingTop: 12,
    borderTopWidth: 1,
    borderTopColor: '#dddddd',
  },

  totalLabel: {
    color: '#222222',
    fontSize: 16,
    fontWeight: '800',
  },

  totalValue: {
    color: '#16a34a',
    fontSize: 17,
    fontWeight: '900',
  },

  primaryButton: {
    minHeight: 52,
    borderRadius: 12,
    backgroundColor: '#16a34a',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
    marginBottom: 12,
  },

  primaryButtonText: {
    color: '#ffffff',
    fontSize: 16,
    fontWeight: '800',
  },

  secondaryButton: {
    minHeight: 48,
    borderRadius: 10,
    backgroundColor: '#15803d',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
    marginTop: 14,
  },

  secondaryButtonText: {
    color: '#ffffff',
    fontSize: 15,
    fontWeight: '800',
  },

  nextMemberButton: {
    minHeight: 50,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#16a34a',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
    marginBottom: 12,
    backgroundColor: '#ffffff',
  },

  nextMemberText: {
    color: '#16a34a',
    fontSize: 16,
    fontWeight: '800',
  },

  disabledOutlineButton: {
    borderColor: '#cccccc',
    backgroundColor: '#eeeeee',
  },

  disabledOutlineText: {
    color: '#888888',
  },

  nextButton: {
    minHeight: 50,
    borderRadius: 12,
    backgroundColor: '#2563eb',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
    marginBottom: 12,
  },

  nextButtonText: {
    color: '#ffffff',
    fontSize: 16,
    fontWeight: '800',
  },

  backButton: {
    minHeight: 48,
    borderRadius: 10,
    backgroundColor: '#ffffff',
    borderWidth: 1,
    borderColor: '#cccccc',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
    marginBottom: 12,
  },

  backButtonText: {
    color: '#444444',
    fontSize: 15,
    fontWeight: '700',
  },

  memberSavingsCard: {
    backgroundColor: '#ffffff',
    borderRadius: 14,
    padding: 14,
    marginBottom: 14,
    elevation: 1,
  },
  memberSavingsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#e5e7eb',
    gap: 10,
  },
  memberSavingsIdentity: { flex: 1 },
  memberSavingsAmounts: { alignItems: 'flex-end' },
  memberSavingsName: { color: '#111827', fontSize: 14, fontWeight: '800' },
  memberSavingsNumber: { color: '#6b7280', fontSize: 12, marginTop: 3 },
  memberSavingsTotal: { color: '#166534', fontWeight: '800', fontSize: 14 },
  memberSavingsToday: { color: '#dc2626', fontWeight: '800', fontSize: 13, marginTop: 3 },
  transactionRecordsBox: { maxHeight: 280, borderWidth: 1, borderColor: '#d1d5db', borderRadius: 10, paddingHorizontal: 10, backgroundColor: '#f9fafb' },
  transactionUndoRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: '#e5e7eb', gap: 8, width: '100%' },
  transactionUndoDetails: { flex: 1 },
  transactionAmount: { color: '#111827', fontSize: 13, fontWeight: '700', marginTop: 3 },
  undoButton: { backgroundColor: '#fee2e2', borderRadius: 8, paddingHorizontal: 13, paddingVertical: 9 },
  undoButtonText: { color: '#b91c1c', fontWeight: '800' },
  endMeetingButton: {
    minHeight: 50,
    borderRadius: 12,
    backgroundColor: '#dc2626',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
    marginBottom: 10,
  },

  endMeetingText: {
    color: '#ffffff',
    fontSize: 16,
    fontWeight: '800',
  },

  disabledButton: {
    opacity: 0.55,
  },

  emptyText: {
    color: '#777777',
    fontSize: 14,
    lineHeight: 20,
  },

  searchInput: {
    minHeight: 48,
    borderWidth: 1,
    borderColor: '#d1d5db',
    borderRadius: 12,
    backgroundColor: '#ffffff',
    paddingHorizontal: 14,
    color: '#111827',
    fontSize: 15,
    marginBottom: 14,
  },
  memberListRow: {
    minHeight: 66,
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#edf0ed',
    gap: 10,
  },
  memberAvatar: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#fff4d8',
  },
  memberAvatarText: {
    fontSize: 20,
  },
  memberListIdentity: {
    flex: 1,
  },
  completedTick: {
    color: '#16a34a',
    fontSize: 25,
    fontWeight: '900',
    marginHorizontal: 4,
  },
  courtesyCompletedTick: {
    color: '#d69e00',
    fontSize: 25,
    fontWeight: '900',
    marginHorizontal: 4,
  },
  courtesyStatusText: {
    color: '#a16207',
    fontSize: 12,
    fontWeight: '700',
    marginTop: 3,
  },
  memberListArrow: {
    color: '#222222',
    fontSize: 28,
    paddingHorizontal: 5,
  },
  memberPageHeader: {
    minHeight: 66,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#fff0c8',
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 9,
    marginBottom: 14,
    gap: 8,
  },
  memberPageBack: {
    paddingVertical: 8,
    paddingRight: 4,
  },
  memberPageBackText: {
    color: '#166534',
    fontSize: 15,
    fontWeight: '800',
  },
  memberPageHeaderTitle: {
    flex: 1,
  },
  memberPageName: {
    color: '#273449',
    fontSize: 16,
    fontWeight: '800',
  },
  progressCard: {
    backgroundColor: '#ffffff',
    borderRadius: 14,
    padding: 16,
    marginBottom: 14,
    borderWidth: 1,
    borderColor: '#dce8e0',
    elevation: 2,
  },
  progressTitle: {
    color: '#166b70',
    fontSize: 19,
    fontWeight: '900',
    textAlign: 'center',
    marginBottom: 12,
  },
  profitValue: {
    color: '#0d9488',
    fontSize: 15,
    fontWeight: '800',
  },
  progressTotalRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    borderTopWidth: 1,
    borderTopColor: '#e5e7eb',
    paddingTop: 12,
    marginTop: 8,
  },
  progressTotalLabel: {
    color: '#334155',
    fontSize: 15,
    fontWeight: '800',
  },
  progressTotalValue: {
    color: '#0d9488',
    fontSize: 18,
    fontWeight: '900',
  },
  groupStats: {
    borderTopWidth: 1,
    borderTopColor: '#edf0ed',
    marginTop: 14,
    paddingTop: 10,
  },
  groupStatItem: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 5,
  },
  groupStatLabel: {
    color: '#64748b',
    fontSize: 13,
    fontWeight: '600',
  },
  groupStatValue: {
    color: '#166534',
    fontSize: 14,
    fontWeight: '900',
  },
  newSavingsValue: {
    color: '#0d9488',
    fontSize: 17,
    fontWeight: '900',
  },

  errorText: {
    color: '#dc2626',
    fontSize: 16,
    textAlign: 'center',
  },

  loadingText: {
    marginTop: 12,
    color: '#555555',
    fontSize: 15,
  },
});
