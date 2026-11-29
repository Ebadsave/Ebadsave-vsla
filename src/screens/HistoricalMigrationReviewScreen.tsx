import React, { useCallback, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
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
import AsyncStorage from '@react-native-async-storage/async-storage';

import {
  getMembersByGroupId,
  getHistoricalMigrationImports,
  getHistoricalMigrationDrafts,
  verifyMemberPasscode,
  type HistoricalMigrationDraft,
} from '../database/database';

type Props = {
  route: {
    params: {
      groupId: number;
      executiveMemberId: number;
      bookName?: string;
    };
  };
  navigation: {
    goBack: () => void;
    navigate: (screen: string, params: any) => void;
  };
};

type Member = {
  id: number;
  full_name: string;
  member_number: string;
};

const formatDDMMYYYY = (iso: string) => {
  if (!iso || iso.length < 10) return iso;
  const parts = iso.slice(0, 10).split('-');
  return parts[2] + '-' + parts[1] + '-' + parts[0];
};

const isOverdue = (isoDate: string, amount: number) => {
  if (!isoDate || amount <= 0) return false;

  const today = new Date();
  today.setHours(0, 0, 0, 0);

  return new Date(isoDate.slice(0, 10) + 'T00:00:00') < today;
};

const toAmount = (v: any) => {
  const n = Number(
    String(v === null || v === undefined ? 0 : v).replace(/,/g, '')
  );

  return isNaN(n) ? 0 : n;
};

const getImportId = (d: any) => {
  if (d.import_id) return Number(d.import_id);
  if (d.importId) return Number(d.importId);
  return 0;
};

const getAmountValue = (d: any) => toAmount(d.amount);

export default function HistoricalMigrationReviewScreen({
  route,
  navigation,
}: Props) {
  const {
    groupId,
    executiveMemberId,
    bookName,
  } = route.params;

  const [loading, setLoading] = useState(true);
  const [members, setMembers] = useState<Member[]>([]);
  const [drafts, setDrafts] = useState<HistoricalMigrationDraft[]>([]);

  const [showPin, setShowPin] = useState(false);
  const [pinVisible, setPinVisible] = useState(false);
  const [pin, setPin] = useState('');
  const [verifying, setVerifying] = useState(false);

  const [confirmedUntil, setConfirmedUntil] =
    useState<string | null>(null);

  const CONFIRM_KEY = 'hm_confirm_' + groupId;
  const TRUST_DAYS = 20;

  // Who are we actually verifying? Show it so Wrong Executive is visible.
  const executive = members.find((m) => m.id === executiveMemberId);

  const load = useCallback(async () => {
    setLoading(true);

    try {
      const loadedMembers: any = await getMembersByGroupId(groupId);

      const loadedImports: any =
        await getHistoricalMigrationImports(groupId);

      const sorted = (loadedMembers as Member[])
        .slice()
        .sort((a, b) => a.full_name.localeCompare(b.full_name));

      setMembers(sorted);

      let allDrafts: HistoricalMigrationDraft[] = [];

      for (let i = 0; i < loadedImports.length; i++) {
        const imp = loadedImports[i];

        const d = await getHistoricalMigrationDrafts(
          imp.id,
          groupId
        );

        allDrafts = allDrafts.concat(d);
      }

      setDrafts(allDrafts);

      const saved = await AsyncStorage.getItem(CONFIRM_KEY);

      if (saved) {
        const until = new Date(saved);

        if (until > new Date()) {
          setConfirmedUntil(saved);
        } else {
          await AsyncStorage.removeItem(CONFIRM_KEY);
          setConfirmedUntil(null);
        }
      } else {
        setConfirmedUntil(null);
      }
    } catch (e: any) {
      Alert.alert(
        'Could not load',
        e && e.message ? e.message : 'Try again.'
      );
    } finally {
      setLoading(false);
    }
  }, [groupId, CONFIRM_KEY]);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load])
  );

  const getLatestAmount = (
    memberId: number,
    category: string
  ) => {
    const list = drafts.filter(
      (d: any) =>
        d.member_id === memberId &&
        d.category === category
    );

    if (list.length === 0) return 0;

    let latestImportId = 0;

    for (let i = 0; i < list.length; i++) {
      const id = getImportId(list[i]);

      if (id > latestImportId) {
        latestImportId = id;
      }
    }

    let total = 0;

    for (let i = 0; i < list.length; i++) {
      if (getImportId(list[i]) === latestImportId) {
        total += getAmountValue(list[i]);
      }
    }

    return total;
  };

  const getMemberSummary = (memberId: number) => {
    const list: any = drafts.filter(
      (d: any) => d.member_id === memberId
    );

    const savings = getLatestAmount(memberId, 'savings');
    const prev = getLatestAmount(memberId, 'previous_loan_balance');
    const curr = getLatestAmount(memberId, 'loan_issued');
    const fines = getLatestAmount(memberId, 'fine');
    const insurance = getLatestAmount(memberId, 'insurance');

    let paid = prev - curr;

    if (paid < 0) paid = 0;

    let loanDueDate = '';

    for (let i = 0; i < list.length; i++) {
      if (
        list[i].category === 'previous_loan_balance' &&
        list[i].loan_due_date
      ) {
        loanDueDate = list[i].loan_due_date;
      }
    }

    const overdue = isOverdue(loanDueDate, curr);

    return {
      savings,
      prev,
      curr,
      fines,
      insurance,
      paid,
      loanDueDate,
      overdue,
      count: list.length,
    };
  };

  let totalSavings = 0;
  let totalPrev = 0;
  let totalCurr = 0;
  let totalFines = 0;
  let totalInsurance = 0;

  for (let i = 0; i < members.length; i++) {
    totalSavings += getLatestAmount(members[i].id, 'savings');

    totalPrev += getLatestAmount(
      members[i].id,
      'previous_loan_balance'
    );

    totalCurr += getLatestAmount(
      members[i].id,
      'loan_issued'
    );

    totalFines += getLatestAmount(members[i].id, 'fine');

    totalInsurance += getLatestAmount(
      members[i].id,
      'insurance'
    );
  }

  let totalPaid = totalPrev - totalCurr;

  if (totalPaid < 0) totalPaid = 0;

  const onConfirmPress = () => {
    if (confirmedUntil) {
      Alert.alert(
        'Already confirmed',
        'Confirmed until ' +
          formatDDMMYYYY(confirmedUntil) +
          '. No PIN needed.'
      );
      return;
    }

    setPin('');
    setPinVisible(false);
    setShowPin(true);
  };

  // Verify the PIN against the existing salted SHA-256 credential.
  const confirmWithPin = async () => {
    if (verifying) return;

    const entered = pin.trim();

    if (!/^[0-9]{6,12}$/.test(entered)) {
      Alert.alert(
        'Invalid PIN',
        'Administrator PIN must contain 6 to 12 digits.'
      );
      return;
    }

    if (!executiveMemberId || !groupId) {
      Alert.alert(
        'Administrator unavailable',
        'Administrator account information is missing. Go back and reopen this page.'
      );
      return;
    }

    setVerifying(true);

    try {
      const result = await verifyMemberPasscode(
        executiveMemberId,
        groupId,
        entered,
        { requirePhone: false }
      );

      // Explicit false comparison fixes TypeScript narrowing.
      if (result.success === false) {
        const reason = result.reason;

        // THE REAL FIX: not_activated means THIS executive has no PIN in DB.
        // It does NOT mean you typed wrong PIN. Show WHO is being checked.
        if (reason === 'not_activated') {
          Alert.alert(
            'No PIN For This Executive',
            `The executive being checked is:\n\n${executive ? executive.full_name : 'Unknown'} (ID ${executiveMemberId}, Group ${groupId})\n\nThis account has NO PIN created in the database.\n\nFix: Log out and log in as the executive who DID create a PIN, OR go to that executive's Profile > Create / Change PIN, then come back here.`
          );
          return;
        }

        const messages: Record<string, string> = {
          invalid_passcode:
            'Enter a PIN containing 6 to 12 digits.',
          member_not_found:
            `Administrator account was not found. (ID ${executiveMemberId}, Group ${groupId})`,
          member_inactive:
            'Administrator account is inactive.',
          wrong_group:
            'Administrator belongs to another group.',
          phone_required:
            'Administrator phone verification is required.',
          locked:
            'Too many incorrect attempts. Try again after 15 minutes.',
          incorrect_passcode:
            'The PIN is incorrect. Enter the current administrator PIN.',
        };

        Alert.alert(
          reason === 'locked'
            ? 'Account temporarily locked'
            : 'Wrong PIN',
          messages[reason] || 'PIN verification failed.'
        );

        return;
      }

      if (result.memberRole !== 'executive') {
        Alert.alert(
          'Not authorized',
          'Only an authorized executive account can confirm these records.'
        );
        return;
      }

      // PIN successfully verified.
      const until = new Date();

      until.setDate(until.getDate() + TRUST_DAYS);

      const confirmationDate = until.toISOString();

      await AsyncStorage.setItem(
        CONFIRM_KEY,
        confirmationDate
      );

      setConfirmedUntil(confirmationDate);
      setShowPin(false);
      setPin('');
      setPinVisible(false);

      Alert.alert(
        'Confirmed',
        'All records confirmed successfully. Trust rests for 20 days until ' +
          formatDDMMYYYY(confirmationDate) +
          '.'
      );
    } catch (e: any) {
      Alert.alert(
        'Verification failed',
        e && e.message
          ? e.message
          : 'Could not verify the administrator PIN. Try again.'
      );
    } finally {
      setVerifying(false);
    }
  };

  if (loading) {
    return (
      <SafeAreaView style={styles.center}>
        <ActivityIndicator size="large" color="#16a34a" />
        <Text style={styles.help}>Loading summary...</Text>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safe}>
      <KeyboardAvoidingView
        style={styles.keyboardArea}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        keyboardVerticalOffset={Platform.OS === 'ios' ? 12 : 0}
      >
        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode={
            Platform.OS === 'ios' ? 'interactive' : 'on-drag'
          }
          showsVerticalScrollIndicator={true}
        >
          <TouchableOpacity
            onPress={() => navigation.goBack()}
            style={styles.back}
          >
            <Text style={styles.backText}>‹ Back</Text>
          </TouchableOpacity>

          <View style={styles.header}>
            <Text style={styles.kicker}>EBADSAVE VSLA</Text>

            <Text style={styles.title}>
              Check All Records
            </Text>

            <Text style={styles.sub}>
              {bookName || 'Old Book'} - Summary of all members
            </Text>
          </View>

          {confirmedUntil ? (
            <View style={styles.confirmedBox}>
              <Text style={styles.confirmedText}>
                CONFIRMED - Trust rests until{' '}
                {formatDDMMYYYY(confirmedUntil)}
              </Text>

              <Text style={styles.help}>
                No PIN needed until that date.
              </Text>
            </View>
          ) : (
            <View style={styles.notice}>
              <Text style={styles.noticeText}>
                Not confirmed yet. Check all members, then Confirm
                with Administrator PIN.
              </Text>
            </View>
          )}

          {/* SHOW WHO WILL BE VERIFIED - prevents Wrong Executive bug */}
          <View style={styles.summaryCard}>
            <Text style={styles.summaryTitle}>
              Verifying As Executive
            </Text>
            <View style={styles.detailRow}>
              <Text style={styles.rowLabel}>Executive</Text>
              <Text style={styles.rowValue}>
                {executive ? executive.full_name : 'Unknown'}
              </Text>
            </View>
            <View style={styles.detailRow}>
              <Text style={styles.rowLabel}>Member ID</Text>
              <Text style={styles.rowValue}>{executiveMemberId}</Text>
            </View>
            <View style={styles.detailRow}>
              <Text style={styles.rowLabel}>Group ID</Text>
              <Text style={styles.rowValue}>{groupId}</Text>
            </View>
            <Text style={styles.help}>
              If this is NOT the executive who created the PIN, log out and log in as the correct executive.
            </Text>
          </View>

          <View style={styles.summaryCard}>
            <Text style={styles.summaryTitle}>
              Group Totals - Latest Intake Only
            </Text>

            <View style={styles.detailRow}>
              <Text style={styles.rowLabel}>Members</Text>
              <Text style={styles.rowValue}>{members.length}</Text>
            </View>

            <View style={styles.detailRow}>
              <Text style={styles.rowLabel}>Total Savings</Text>
              <Text style={styles.rowValue}>
                UGX {totalSavings.toLocaleString()}
              </Text>
            </View>

            <View style={styles.detailRow}>
              <Text style={styles.rowLabel}>Total Previous Loan</Text>
              <Text style={styles.rowValue}>
                UGX {totalPrev.toLocaleString()}
              </Text>
            </View>

            <View style={styles.detailRow}>
              <Text style={styles.rowLabel}>Total Current Loan</Text>
              <Text style={styles.rowValue}>
                UGX {totalCurr.toLocaleString()}
              </Text>
            </View>

            <View style={styles.detailRow}>
              <Text style={styles.rowLabel}>Total Paid</Text>
              <Text style={styles.rowValue}>
                UGX {totalPaid.toLocaleString()}
              </Text>
            </View>

            <View style={styles.detailRow}>
              <Text style={styles.rowLabel}>Total Fines</Text>
              <Text style={styles.rowValue}>
                UGX {totalFines.toLocaleString()}
              </Text>
            </View>

            <View style={styles.detailRow}>
              <Text style={styles.rowLabel}>Total Insurance</Text>
              <Text style={styles.rowValue}>
                UGX {totalInsurance.toLocaleString()}
              </Text>
            </View>
          </View>

          {members.map((m) => {
            const s = getMemberSummary(m.id);

            return (
              <View
                key={m.id}
                style={[
                  styles.draftCard,
                  s.overdue && styles.overdueCard,
                ]}
              >
                <View style={styles.detailRow}>
                  <Text style={styles.groupTitle}>
                    {m.full_name}
                  </Text>

                  {s.overdue && (
                    <Text style={styles.overdueText}>
                      OVERDUE
                    </Text>
                  )}
                </View>

                <Text style={styles.groupCode}>
                  {m.member_number} - {s.count} records
                </Text>

                <View style={styles.detailRow}>
                  <Text style={styles.rowLabel}>Savings</Text>
                  <Text style={styles.rowValue}>
                    UGX {s.savings.toLocaleString()}
                  </Text>
                </View>

                <View style={styles.detailRow}>
                  <Text style={styles.rowLabel}>Previous Loan</Text>
                  <Text style={styles.rowValue}>
                    UGX {s.prev.toLocaleString()}
                  </Text>
                </View>

                <View style={styles.detailRow}>
                  <Text style={styles.rowLabel}>Current Loan</Text>
                  <Text
                    style={
                      s.overdue
                        ? styles.overdueText
                        : styles.rowValue
                    }
                  >
                    UGX {s.curr.toLocaleString()}
                  </Text>
                </View>

                {s.loanDueDate !== '' && (
                  <View style={styles.detailRow}>
                    <Text style={styles.rowLabel}>
                      Loan Due Date
                    </Text>

                    <Text
                      style={
                        s.overdue
                          ? styles.overdueText
                          : styles.rowValue
                      }
                    >
                      {formatDDMMYYYY(s.loanDueDate)}
                    </Text>
                  </View>
                )}

                <View style={styles.detailRow}>
                  <Text style={styles.rowLabel}>Amount Paid</Text>
                  <Text style={styles.rowValue}>
                    UGX {s.paid.toLocaleString()}
                  </Text>
                </View>

                <View style={styles.detailRow}>
                  <Text style={styles.rowLabel}>Fines</Text>
                  <Text style={styles.rowValue}>
                    UGX {s.fines.toLocaleString()}
                  </Text>
                </View>

                <View style={styles.detailRow}>
                  <Text style={styles.rowLabel}>Insurance</Text>
                  <Text style={styles.rowValue}>
                    UGX {s.insurance.toLocaleString()}
                  </Text>
                </View>

                <View style={styles.row}>
                  <TouchableOpacity
                    onPress={() =>
                      navigation.navigate('HistoricalMigration', {
                        groupId,
                        executiveMemberId,
                        bookName,
                      })
                    }
                    style={styles.smallButton}
                  >
                    <Text style={styles.smallText}>Edit</Text>
                  </TouchableOpacity>
                </View>
              </View>
            );
          })}

          {!showPin ? (
            <TouchableOpacity
              onPress={onConfirmPress}
              style={[
                styles.primary,
                {
                  backgroundColor: confirmedUntil
                    ? '#94a3b8'
                    : '#16a34a',
                },
              ]}
            >
              <Text style={styles.primaryText}>
                {confirmedUntil
                  ? 'ALREADY CONFIRMED'
                  : 'CONFIRM ALL RECORDS'}
              </Text>
            </TouchableOpacity>
          ) : (
            <View style={styles.pinCard}>
              <Text style={styles.pinTitle}>
                Administrator Verification
              </Text>

              <Text style={styles.label}>
                Administrator PIN (6–12 digits)
              </Text>

              <View style={styles.pinInputRow}>
                <TextInput
                  value={pin}
                  onChangeText={(value) =>
                    setPin(
                      value.replace(/[^0-9]/g, '').slice(0, 12)
                    )
                  }
                  style={styles.pinInput}
                  placeholder="Enter administrator PIN"
                  placeholderTextColor="#94a3b8"
                  keyboardType="number-pad"
                  secureTextEntry={!pinVisible}
                  maxLength={12}
                  editable={!verifying}
                  autoCorrect={false}
                />

                <TouchableOpacity
                  onPress={() => setPinVisible(!pinVisible)}
                  style={styles.eyeButton}
                  disabled={verifying}
                >
                  <Text style={styles.eyeText}>
                    {pinVisible ? '🙈 Hide' : '👁 Show'}
                  </Text>
                </TouchableOpacity>
              </View>

              <Text style={styles.help}>
                Enter the current PIN belonging to the executive
                account that opened this migration.
              </Text>

              <TouchableOpacity
                disabled={verifying}
                onPress={() => {
                  void confirmWithPin();
                }}
                style={[
                  styles.primary,
                  verifying && styles.disabled,
                ]}
              >
                {verifying ? (
                  <ActivityIndicator color="#ffffff" />
                ) : (
                  <Text style={styles.primaryText}>
                    CONFIRM WITH PIN
                  </Text>
                )}
              </TouchableOpacity>

              <TouchableOpacity
                disabled={verifying}
                onPress={() => {
                  setShowPin(false);
                  setPin('');
                  setPinVisible(false);
                }}
                style={styles.secondary}
              >
                <Text style={styles.secondaryText}>
                  Cancel
                </Text>
              </TouchableOpacity>
            </View>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
    backgroundColor: '#f3f6f4',
  },

  keyboardArea: {
    flex: 1,
  },

  scroll: {
    flex: 1,
  },

  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },

  content: {
    flexGrow: 1,
    padding: 13,
    paddingBottom: 110,
  },

  back: {
    paddingVertical: 10,
  },

  backText: {
    color: '#166534',
    fontWeight: '500',
    fontSize: 13,
  },

  header: {
    backgroundColor: '#14532d',
    borderRadius: 16,
    padding: 17,
    marginBottom: 16,
  },

  kicker: {
    color: '#bbf7d0',
    fontSize: 10,
    fontWeight: '500',
  },

  title: {
    color: '#fff',
    fontSize: 19,
    fontWeight: '700',
    lineHeight: 25,
    marginTop: 7,
  },

  sub: {
    color: '#f0fdf4',
    fontSize: 12,
    lineHeight: 18,
    marginTop: 7,
  },

  label: {
    fontSize: 13,
    fontWeight: '600',
    color: '#334155',
    marginTop: 12,
    marginBottom: 8,
  },

  groupTitle: {
    flex: 1,
    fontSize: 17,
    fontWeight: '600',
    lineHeight: 23,
    color: '#111827',
  },

  groupCode: {
    fontSize: 12,
    fontWeight: '400',
    color: '#64748b',
    marginTop: 5,
  },

  detailRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    flexWrap: 'wrap',
    columnGap: 8,
    rowGap: 4,
    marginTop: 8,
  },

  rowLabel: {
    flex: 1,
    fontSize: 12,
    fontWeight: '500',
    color: '#334155',
  },

  rowValue: {
    fontSize: 12,
    fontWeight: '600',
    color: '#111827',
    textAlign: 'right',
    flexShrink: 0,
  },

  summaryCard: {
    backgroundColor: '#eff6ff',
    borderWidth: 1,
    borderColor: '#93c5fd',
    borderRadius: 10,
    padding: 13,
    marginTop: 14,
  },

  summaryTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: '#1e3a8a',
    marginBottom: 5,
  },

  draftCard: {
    backgroundColor: '#fff',
    borderWidth: 1,
    borderColor: '#dbe4dc',
    borderRadius: 10,
    padding: 13,
    marginTop: 10,
  },

  overdueCard: {
    borderColor: '#dc2626',
    borderWidth: 1,
    backgroundColor: '#fef2f2',
  },

  overdueText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#dc2626',
  },

  row: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 12,
  },

  smallButton: {
    flex: 1,
    backgroundColor: '#dbeafe',
    padding: 12,
    borderRadius: 8,
    alignItems: 'center',
  },

  smallText: {
    color: '#1d4ed8',
    fontWeight: '600',
    fontSize: 12,
  },

  primary: {
    minHeight: 52,
    backgroundColor: '#16a34a',
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 16,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },

  primaryText: {
    color: '#fff',
    fontSize: 13,
    fontWeight: '700',
    textAlign: 'center',
  },

  secondary: {
    minHeight: 46,
    padding: 12,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 5,
  },

  secondaryText: {
    color: '#475569',
    fontWeight: '600',
    fontSize: 14,
  },

  notice: {
    backgroundColor: '#fef3c7',
    borderColor: '#f59e0b',
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    marginBottom: 10,
  },

  noticeText: {
    color: '#92400e',
    fontSize: 12,
    lineHeight: 18,
  },

  confirmedBox: {
    backgroundColor: '#f0fdf4',
    borderColor: '#86efac',
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    marginBottom: 10,
  },

  confirmedText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#166534',
    lineHeight: 18,
  },

  help: {
    fontSize: 12,
    color: '#64748b',
    lineHeight: 18,
    marginTop: 8,
  },

  pinCard: {
    backgroundColor: '#fff',
    borderWidth: 1,
    borderColor: '#86efac',
    borderRadius: 12,
    padding: 14,
    marginTop: 16,
    marginBottom: 20,
  },

  pinTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: '#14532d',
  },

  pinInputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#cbd5e1',
    borderRadius: 10,
    backgroundColor: '#fff',
    minHeight: 52,
  },

  pinInput: {
    flex: 1,
    minWidth: 0,
    minHeight: 50,
    paddingHorizontal: 12,
    fontSize: 17,
    color: '#111827',
    letterSpacing: 3,
  },

  eyeButton: {
    paddingHorizontal: 12,
    paddingVertical: 13,
    borderLeftWidth: 1,
    borderLeftColor: '#e2e8f0',
  },

  eyeText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#166534',
  },

  disabled: {
    opacity: 0.55,
  },
});
