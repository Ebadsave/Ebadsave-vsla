import { cur } from '../utils/currency';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  SafeAreaView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  confirmAllHistoricalRecords,
  getHistoricalMigrationDrafts,
  getHistoricalMigrationImports,
  getMembersByGroupId,
  verifyHistoricalChairpersonPin,
  type HistoricalMigrationDraft,
} from '../database/database';
// ONE source for the group totals: the same function Home uses.
import { getHistoricalGroupTotals, type HistoricalChecklistTotals } from '../database/historicalTotals';
import { ACTIVE_GROUP_STORAGE_KEY } from './HomeScreen';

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
    reset: (state: { index: number; routes: Array<{ name: string; params?: any }> }) => void;
  };
};

type Member = {
  id: number;
  full_name: string;
  member_number: string;
  role?: string | null;
  assigned_roles?: string | null;
};

type MemberSummary = {
  savings: number; prev: number; curr: number; fines: number; insurance: number;
  paid: number; loanDueDate: string; overdue: boolean; count: number; failed: number;
};

const LOAD_TIMEOUT_MS = 10000;

const formatDDMMYYYY = (iso: string) => {
  if (!iso || iso.length < 10) return iso;
  const parts = iso.slice(0, 10).split('-');
  return parts[2] + '-' + parts[1] + '-' + parts[0];
};

const formatTime = (iso: string) => {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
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

// Every historical record carries a # tag (its draft id). Records that failed
// validation or posting are flagged so they can be found, corrected and reported.
const tagOf = (d: any) => '#' + d.id;
const isFailed = (d: any) =>
  d.status === 'needs_correction' ||
  !!(d.validation_error && String(d.validation_error).trim());

const CATEGORY_FIELD: Record<string, 'savings' | 'prev' | 'curr' | 'fines' | 'insurance'> = {
  savings: 'savings',
  previous_loan_balance: 'prev',
  loan_issued: 'curr',
  fine: 'fines',
  insurance: 'insurance',
};

/**
 * One pass over the drafts of ONE member. Same rule as the SQL totals:
 * for each category only the drafts of that member's LATEST import are added up.
 */
function summariseMember(list: any[]): MemberSummary {
  const latestImport: Record<string, number> = {};
  for (const d of list) {
    if (!CATEGORY_FIELD[d.category]) continue;
    const id = getImportId(d);
    if (id > (latestImport[d.category] ?? 0)) latestImport[d.category] = id;
  }
  const out: MemberSummary = {
    savings: 0, prev: 0, curr: 0, fines: 0, insurance: 0, paid: 0,
    loanDueDate: '', overdue: false, count: list.length, failed: 0,
  };
  for (const d of list) {
    const field = CATEGORY_FIELD[d.category];
    if (field && getImportId(d) === latestImport[d.category]) out[field] += toAmount(d.amount);
    if (d.category === 'previous_loan_balance' && d.loan_due_date) out.loanDueDate = d.loan_due_date;
    if (isFailed(d)) out.failed += 1;
  }
  out.paid = Math.max(0, out.prev - out.curr);
  out.overdue = isOverdue(out.loanDueDate, out.curr);
  return out;
}

const EMPTY_TOTALS: HistoricalChecklistTotals = {
  members: 0, records: 0, savings: 0, previousLoan: 0, currentLoan: 0, paid: 0, fines: 0, insurance: 0,
};

export default function HistoricalMigrationReviewScreen({
  route,
  navigation,
}: Props) {
  const { groupId, executiveMemberId, bookName } = route.params;

  const [loading, setLoading] = useState(true);
  const [slowLoad, setSlowLoad] = useState(false);
  const [members, setMembers] = useState<Member[]>([]);
  const [drafts, setDrafts] = useState<HistoricalMigrationDraft[]>([]);
  const [totals, setTotals] = useState<HistoricalChecklistTotals>(EMPTY_TOTALS);
  const [showPin, setShowPin] = useState(false);
  const [pinVisible, setPinVisible] = useState(false);
  const [pin, setPin] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [confirmedUntil, setConfirmedUntil] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<'confirm' | 'edit'>('confirm');
  const [expandedMembers, setExpandedMembers] = useState<Record<number, boolean>>({});
  const [confirmationLedger, setConfirmationLedger] = useState<{
    imported: number;
    failed: Array<{ hash: number; reason: string }>;
  } | null>(null);
  const loadToken = useRef(0);

  const CONFIRM_KEY = 'hm_confirm_' + groupId;
  const TRUST_MINUTES = 2;

  const load = useCallback(async () => {
    const token = ++loadToken.current;
    setLoading(true);
    setSlowLoad(false);
    // Never leave the person on an endless spinner: after 10 seconds offer Retry.
    const timer = setTimeout(() => {
      if (token === loadToken.current) setSlowLoad(true);
    }, LOAD_TIMEOUT_MS);
    try {
      // Everything that does not depend on another result is fetched together.
      const [loadedMembers, loadedImports, groupTotals] = await Promise.all([
        getMembersByGroupId(groupId),
        getHistoricalMigrationImports(groupId),
        getHistoricalGroupTotals(groupId), // ONE SQL query, latest intake only
      ]);
      const draftLists = await Promise.all(
        (loadedImports as any[]).map((imp) => getHistoricalMigrationDrafts(imp.id, groupId)),
      );
      const allDrafts = ([] as HistoricalMigrationDraft[]).concat(...draftLists);
      const sorted = (loadedMembers as Member[]).slice().sort((a, b) => a.full_name.localeCompare(b.full_name));
      if (token !== loadToken.current) return;
      setMembers(sorted);
      setDrafts(allDrafts);
      setTotals(groupTotals);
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
      Alert.alert('Could not load', e && e.message ? e.message : 'Try again.');
    } finally {
      clearTimeout(timer);
      if (token === loadToken.current) {
        setLoading(false);
        setSlowLoad(false);
      }
    }
  }, [groupId, CONFIRM_KEY]);

  useFocusEffect(useCallback(() => { void load(); }, [load]));

  // Clear the 2-minute trust banner automatically when it expires.
  useEffect(() => {
    if (!confirmedUntil) return;
    const ms = new Date(confirmedUntil).getTime() - Date.now();
    if (ms <= 0) {
      setConfirmedUntil(null);
      void AsyncStorage.removeItem(CONFIRM_KEY);
      return;
    }
    const timer = setTimeout(() => {
      setConfirmedUntil(null);
      void AsyncStorage.removeItem(CONFIRM_KEY);
    }, ms);
    return () => clearTimeout(timer);
  }, [confirmedUntil, CONFIRM_KEY]);

  // Group the drafts by member ONCE, then summarise each member ONCE.
  const draftsByMember = useMemo(() => {
    const map = new Map<number, any[]>();
    for (const d of drafts as any[]) {
      const key = Number(d.member_id);
      const list = map.get(key);
      if (list) list.push(d); else map.set(key, [d]);
    }
    return map;
  }, [drafts]);

  const summaries = useMemo(() => {
    const map = new Map<number, MemberSummary>();
    for (const m of members) map.set(Number(m.id), summariseMember(draftsByMember.get(Number(m.id)) ?? []));
    return map;
  }, [members, draftsByMember]);

  // Safety net: the per-member cards must add up to the SQL group totals.
  const cardsAddUp = useMemo(() => {
    let s = 0; let p = 0; let c = 0;
    summaries.forEach((v) => { s += v.savings; p += v.prev; c += v.curr; });
    return s === totals.savings && p === totals.previousLoan && c === totals.currentLoan;
  }, [summaries, totals]);

  const memberOf = (memberId: any) => members.find((m) => Number(m.id) === Number(memberId));

  const pendingCount = useMemo(
    () => drafts.filter((d: any) => d.status !== 'approved' && d.status !== 'rejected').length,
    [drafts],
  );

  // Records that failed validation or posting: not yet on the books, need correction.
  const failedDrafts = useMemo(
    () => drafts
      .filter((d: any) => d.status !== 'approved' && d.status !== 'rejected' && isFailed(d))
      .slice()
      .sort((a: any, b: any) => Number(a.id) - Number(b.id)),
    [drafts],
  );

  // Home must show the same totals: remember the group, then start Home fresh.
  const goHome = async () => {
    try {
      await AsyncStorage.setItem(ACTIVE_GROUP_STORAGE_KEY, String(groupId));
    } catch {
      // Home falls back to the first active group.
    }
    navigation.reset({ index: 0, routes: [{ name: 'Home', params: { groupId } }] });
  };

  const onConfirmPress = () => {
    if (pendingCount === 0) {
      // Everything is already on the books: nothing to approve, go straight to Home.
      void goHome();
      return;
    }
    setPendingAction('confirm');
    setPin('');
    setPinVisible(false);
    setShowPin(true);
  };

  // Editing ALWAYS needs the Chairperson PIN, even while records are confirmed.
  const onEditPress = () => {
    setPendingAction('edit');
    setPin('');
    setPinVisible(false);
    setShowPin(true);
  };

  const confirmWithPin = async () => {
    if (verifying) return;
    const entered = pin.trim();
    if (!/^[0-9]{6,12}$/.test(entered)) {
      Alert.alert('Invalid PIN', 'Enter the Chairperson 6–12 digit PIN.');
      return;
    }

    const chairperson = members.find((member) => {
      const roles = [member.role ?? '', ...(member.assigned_roles ?? '').split(',')]
        .map((role) => role.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' '));
      return roles.includes('chairperson') || roles.includes('chairman') || roles.includes('chair');
    });

    // Historical record editing and confirmation belong to the Chairperson.
    const chairpersonMemberId = Number(chairperson?.id ?? 0);
    if (!chairpersonMemberId || !groupId) {
      Alert.alert(
        'Chairperson not found',
        'No active Chairperson member was found in this group. Check the member role, then return to Historical Records.',
        [{ text: 'OK', style: 'cancel' }],
      );
      return;
    }

    setVerifying(true);
    try {
      // Historical-record authorization is separate from app-opening
      // authorization. It checks this group's Chairperson PIN directly and does
      // not require the multi-member app-access session.
      let confirmationResult: Awaited<ReturnType<typeof confirmAllHistoricalRecords>> | null = null;
      if (pendingAction === 'confirm') {
        confirmationResult = await confirmAllHistoricalRecords({
          group_id: groupId,
          chairperson_member_id: chairpersonMemberId,
          pin: entered,
        });
        if (confirmationResult?.success === false) {
          throw new Error(confirmationResult.reason || 'Historical records could not be confirmed.');
        }
      } else {
        const auth = await verifyHistoricalChairpersonPin(groupId, chairpersonMemberId, entered);
        if (auth.success === false) {
          const messages: Record<string, string> = {
            not_chairperson: 'This member is not the Chairperson.',
            no_pin: 'The Chairperson has not set a PIN.',
            invalid_passcode: 'Enter a valid 6–12 digit Chairperson PIN.',
            incorrect_passcode: 'Incorrect Chairperson PIN.',
            locked: 'Too many failed attempts. Try again after the lockout period.',
            member_not_found: 'Chairperson member was not found.',
            member_inactive: 'The Chairperson account is not active.',
            wrong_group: 'The Chairperson does not belong to this group.',
          };
          throw new Error(messages[auth.reason] || 'Chairperson authorization failed.');
        }
      }

      setShowPin(false);
      setPin('');
      setPinVisible(false);

      if (pendingAction === 'edit') {
        navigation.navigate('HistoricalMigration', { groupId, executiveMemberId, bookName });
        return;
      }

      const importedCount = confirmationResult?.success === true ? confirmationResult.approved_drafts : 0;
      const failedRecords = confirmationResult?.success === true ? confirmationResult.failed_records : [];
      setConfirmationLedger({ imported: importedCount, failed: failedRecords });
      await load();

      // The Chairperson PIN confirmation IS the approval step (there is no separate
      // approval screen in this app). Everything is on the books: reset to Home so
      // it reads the same totals. If any record failed, stay so the # records can be fixed.
      if (failedRecords.length === 0) {
        await goHome();
      }
    } catch (e: any) {
      Alert.alert('Failed', e?.message || String(e));
    } finally {
      setVerifying(false);
    }
  };

  if (loading) {
    return (
      <SafeAreaView style={styles.center}>
        <ActivityIndicator size="large" color="#16a34a" />
        <Text style={styles.help}>Loading {members.length > 0 ? members.length : ''} members...</Text>
        {slowLoad && (
          <>
            <Text style={styles.help}>Still loading? Tap Retry.</Text>
            <TouchableOpacity style={styles.retryButton} onPress={() => { void load(); }}>
              <Text style={styles.retryText}>Retry</Text>
            </TouchableOpacity>
          </>
        )}
      </SafeAreaView>
    );
  }

  const maxBar = Math.max(totals.savings, totals.previousLoan, totals.currentLoan, totals.paid, 1);
  const bar = (label: string, value: number, color: string) => (
    <View style={styles.barRow} key={label}>
      <Text style={styles.barLabel}>{label}</Text>
      <View style={styles.barTrack}>
        <View style={[styles.barFill, { width: `${Math.max(2, (value / maxBar) * 100)}%`, backgroundColor: color }]} />
      </View>
      <Text style={styles.barValue}>{value.toLocaleString()}</Text>
    </View>
  );
  const loanDelta = totals.previousLoan - totals.currentLoan;
  const graphCaption =
    loanDelta > 0
      ? `Graph: Previous Loan ${totals.previousLoan.toLocaleString()} -> Current Loan ${totals.currentLoan.toLocaleString()} = Decreasing by ${loanDelta.toLocaleString()} (Paid)`
      : loanDelta < 0
        ? `Graph: Previous Loan ${totals.previousLoan.toLocaleString()} -> Current Loan ${totals.currentLoan.toLocaleString()} = Increasing by ${Math.abs(loanDelta).toLocaleString()}`
        : `Graph: Previous Loan ${totals.previousLoan.toLocaleString()} -> Current Loan ${totals.currentLoan.toLocaleString()} = No change`;

  const header = (
    <View>
      <TouchableOpacity onPress={() => navigation.goBack()} style={styles.back}>
        <Text style={styles.backText}>‹ Back</Text>
      </TouchableOpacity>
      <View style={styles.header}>
        <Text style={styles.kicker}>EBADSAVE VSLA</Text>
        <Text style={styles.title}>Check All Records</Text>
        <Text style={styles.sub}>{bookName || 'Old Book'} - Summary of all members</Text>
      </View>
      {confirmedUntil ? (
        <View style={styles.confirmedBox}>
          <Text style={styles.confirmedText}>CONFIRMED - Trust rests until {formatTime(confirmedUntil)}</Text>
          <Text style={styles.help}>Trust lasts {TRUST_MINUTES} minutes. New or edited records still need the Chairperson PIN.</Text>
        </View>
      ) : (
        <View style={styles.notice}>
          <Text style={styles.noticeText}>Not confirmed yet. Check all members, then Confirm with Chairperson PIN.</Text>
        </View>
      )}
      {failedDrafts.length > 0 && (
        <View style={styles.failBox}>
          <Text style={styles.failTitle}># Records to correct ({failedDrafts.length})</Text>
          <Text style={styles.failHelp}>
            These records are not on the books yet. Quote the # tag when reporting an error, correct the record, then confirm again.
          </Text>
          {failedDrafts.map((d: any) => {
            const fm = memberOf(d.member_id);
            return (
              <View key={d.id} style={styles.failRow}>
                <Text style={styles.failTag}>{tagOf(d)}</Text>
                <View style={{ flex: 1 }}>
                  <Text style={styles.failName}>
                    {fm ? fm.full_name : 'Group record'}{fm ? ' · ' + fm.member_number : ''}
                  </Text>
                  <Text style={styles.failMeta}>
                    {String(d.category).replace(/_/g, ' ')} · {formatDDMMYYYY(d.transaction_date)} · {cur()} {toAmount(d.amount).toLocaleString()}
                  </Text>
                  <Text style={styles.recordError}>
                    {d.validation_error ? String(d.validation_error) : 'Needs correction.'}
                  </Text>
                </View>
              </View>
            );
          })}
          <TouchableOpacity onPress={onEditPress} style={styles.failButton}>
            <Text style={styles.primaryText}>CORRECT # RECORDS (CHAIRPERSON PIN)</Text>
          </TouchableOpacity>
        </View>
      )}
      <View style={styles.summaryCard}>
        <Text style={styles.summaryTitle}>Group Totals - Latest Intake Only</Text>
        <View style={styles.detailRow}><Text style={styles.rowLabel}>Members</Text><Text style={styles.rowValue}>{totals.members}</Text></View>
        <View style={styles.detailRow}><Text style={styles.rowLabel}>Total Savings</Text><Text style={styles.rowValue}>{cur()} {totals.savings.toLocaleString()}</Text></View>
        <View style={styles.detailRow}><Text style={styles.rowLabel}>Total Previous Loan</Text><Text style={styles.rowValue}>{cur()} {totals.previousLoan.toLocaleString()}</Text></View>
        <View style={styles.detailRow}><Text style={styles.rowLabel}>Total Current Loan</Text><Text style={styles.rowValue}>{cur()} {totals.currentLoan.toLocaleString()}</Text></View>
        <View style={styles.detailRow}><Text style={styles.rowLabel}>Total Paid</Text><Text style={styles.rowValue}>{cur()} {totals.paid.toLocaleString()}</Text></View>
        <View style={styles.detailRow}><Text style={styles.rowLabel}>Total Fines</Text><Text style={styles.rowValue}>{cur()} {totals.fines.toLocaleString()}</Text></View>
        <View style={styles.detailRow}><Text style={styles.rowLabel}>Total Insurance</Text><Text style={styles.rowValue}>{cur()} {totals.insurance.toLocaleString()}</Text></View>
      </View>
      <View style={styles.graphCard}>
        <Text style={styles.graphTitle}>Increasing or decreasing?</Text>
        {bar('Savings', totals.savings, '#16a34a')}
        {bar('Previous Loan', totals.previousLoan, '#2563eb')}
        {bar('Current Loan', totals.currentLoan, '#f59e0b')}
        {bar('Paid', totals.paid, '#0d9488')}
        <Text style={styles.graphCaption}>{graphCaption}</Text>
      </View>
      <TouchableOpacity
        style={styles.manualButton}
        onPress={() => navigation.navigate('ManualFundEntries', { groupId, executiveMemberId })}
      >
        <Text style={styles.manualButtonText}>ENTER OTHER FUNDS MANUALLY</Text>
      </TouchableOpacity>
      {confirmationLedger && (
        <View style={styles.ledgerCard}>
          <Text style={styles.ledgerTitle}>Historical Import Ledger</Text>
          <View style={styles.detailRow}>
            <Text style={styles.rowLabel}>Records imported successfully</Text>
            <Text style={styles.rowValue}>{confirmationLedger.imported}</Text>
          </View>
          <View style={styles.detailRow}>
            <Text style={styles.rowLabel}>Records failed</Text>
            <Text style={styles.rowValue}>{confirmationLedger.failed.length}</Text>
          </View>
          {confirmationLedger.failed.map((item) => {
            const fd: any = drafts.find((d: any) => Number(d.id) === Number(item.hash));
            const fm = fd ? memberOf(fd.member_id) : undefined;
            return (
              <View key={item.hash} style={styles.recordLine}>
                <Text style={styles.recordHashFailed}>#{item.hash} — FAILED</Text>
                {fd ? (
                  <Text style={styles.recordText}>
                    {fm ? fm.full_name + ' · ' : ''}{String(fd.category).replace(/_/g, ' ')} · {cur()} {toAmount(fd.amount).toLocaleString()}
                  </Text>
                ) : null}
                <Text style={styles.recordError}>{item.reason}</Text>
              </View>
            );
          })}
          {confirmationLedger.failed.length === 0 && (
            <Text style={styles.help}>All eligible records were imported successfully.</Text>
          )}
        </View>
      )}
    </View>
  );

  const footer = (
    <View>
      {!showPin ? (
        <TouchableOpacity onPress={onConfirmPress} style={[styles.primary, { backgroundColor: pendingCount === 0 ? '#94a3b8' : '#16a34a' }]}>
          <Text style={styles.primaryText}>{pendingCount === 0 ? 'ALL RECORDS CONFIRMED' : 'CONFIRM ' + pendingCount + ' RECORD(S)'}</Text>
        </TouchableOpacity>
      ) : (
        <View style={styles.pinCard}>
          <Text style={styles.pinTitle}>{pendingAction === 'edit' ? 'Chairperson PIN required to edit' : 'Chairperson PIN required to confirm'}</Text>
          <Text style={styles.label}>Chairperson PIN (6–12 digits)</Text>
          <View style={styles.pinInputRow}>
            <TextInput value={pin} onChangeText={(value) => setPin(value.replace(/[^0-9]/g, '').slice(0, 12))} style={styles.pinInput} placeholder="Enter Chairperson PIN" placeholderTextColor="#94a3b8" keyboardType="number-pad" secureTextEntry={!pinVisible} maxLength={12} editable={!verifying} autoCorrect={false} />
            <TouchableOpacity onPress={() => setPinVisible(!pinVisible)} style={styles.eyeButton} disabled={verifying}>
              <Text style={styles.eyeText}>{pinVisible ? '🙈 Hide' : '👁 Show'}</Text>
            </TouchableOpacity>
          </View>
          <TouchableOpacity disabled={verifying} onPress={() => { void confirmWithPin(); }} style={[styles.primary, verifying && styles.disabled]}>
            {verifying ? <ActivityIndicator color="#ffffff" /> : <Text style={styles.primaryText}>{pendingAction === 'edit' ? 'UNLOCK EDITING' : 'CONFIRM WITH PIN'}</Text>}
          </TouchableOpacity>
          <TouchableOpacity disabled={verifying} onPress={() => { setShowPin(false); setPin(''); setPinVisible(false); }} style={styles.secondary}>
            <Text style={styles.secondaryText}>Cancel</Text>
          </TouchableOpacity>
        </View>
      )}
      <Text style={styles.sourceFooter}>
        Source: SQLite historical_migration_drafts, Latest Intake Only, Members counted: {totals.members}
        {cardsAddUp ? '' : ' | WARNING: member cards do not add up to the totals'}
      </Text>
    </View>
  );

  const renderMember = ({ item: m }: { item: Member }) => {
    const s = summaries.get(Number(m.id)) as MemberSummary;
    const open = expandedMembers[m.id] ?? s.failed > 0;
    const memberDrafts = open
      ? (draftsByMember.get(Number(m.id)) ?? []).slice().sort((a: any, b: any) => Number(a.id) - Number(b.id))
      : [];
    return (
      <View style={[styles.draftCard, s.overdue && styles.overdueCard, s.failed > 0 && styles.failedCard]}>
        <TouchableOpacity
          activeOpacity={0.75}
          onPress={() => setExpandedMembers((current) => ({ ...current, [m.id]: !(current[m.id] ?? s.failed > 0) }))}
        >
          <View style={styles.detailRow}>
            <Text style={styles.groupTitle}>{m.full_name}</Text>
            <Text style={styles.smallText}>{open ? 'Hide records ▲' : 'View records ▼'}</Text>
            {s.overdue && <Text style={styles.overdueText}>OVERDUE</Text>}
          </View>
          <Text style={styles.groupCode}>{m.member_number} - {s.count} records</Text>
          {s.failed > 0 && (
            <Text style={styles.memberFailBadge}># {s.failed} record(s) to correct</Text>
          )}
        </TouchableOpacity>
        <View style={styles.detailRow}><Text style={styles.rowLabel}>Savings</Text><Text style={styles.rowValue}>{cur()} {s.savings.toLocaleString()}</Text></View>
        <View style={styles.detailRow}><Text style={styles.rowLabel}>Previous Loan</Text><Text style={styles.rowValue}>{cur()} {s.prev.toLocaleString()}</Text></View>
        <View style={styles.detailRow}><Text style={styles.rowLabel}>Current Loan</Text><Text style={s.overdue ? styles.overdueText : styles.rowValue}>{cur()} {s.curr.toLocaleString()}</Text></View>
        {s.loanDueDate !== '' && (
          <View style={styles.detailRow}><Text style={styles.rowLabel}>Loan Due Date</Text><Text style={s.overdue ? styles.overdueText : styles.rowValue}>{formatDDMMYYYY(s.loanDueDate)}</Text></View>
        )}
        <View style={styles.detailRow}><Text style={styles.rowLabel}>Amount Paid</Text><Text style={styles.rowValue}>{cur()} {s.paid.toLocaleString()}</Text></View>
        <View style={styles.detailRow}><Text style={styles.rowLabel}>Fines</Text><Text style={styles.rowValue}>{cur()} {s.fines.toLocaleString()}</Text></View>
        <View style={styles.detailRow}><Text style={styles.rowLabel}>Insurance</Text><Text style={styles.rowValue}>{cur()} {s.insurance.toLocaleString()}</Text></View>
        {open && (
          <View style={styles.memberRecords}>
            <Text style={styles.recordsTitle}>Entered records for {m.full_name}</Text>
            {memberDrafts.map((d: any) => {
              const bad = isFailed(d);
              return (
                <View key={d.id} style={[styles.recordLine, bad && styles.recordLineFailed]}>
                  <View style={styles.tagRow}>
                    <Text style={bad ? styles.recordHashFailed : styles.recordHash}>{tagOf(d)}</Text>
                    {bad && <Text style={styles.failedPill}>FAILED</Text>}
                  </View>
                  <Text style={styles.recordText}>{String(d.category).replace(/_/g, ' ')} · {formatDDMMYYYY(d.transaction_date)} · {cur()} {toAmount(d.amount).toLocaleString()}</Text>
                  <Text style={styles.recordStatus}>Status: {d.status}</Text>
                  {!!d.validation_error && (
                    <Text style={styles.recordError}>Error {tagOf(d)}: {d.validation_error}</Text>
                  )}
                </View>
              );
            })}
            {memberDrafts.length === 0 && (
              <Text style={styles.help}>No historical records have been entered for this member.</Text>
            )}
          </View>
        )}
        <View style={styles.row}>
          <TouchableOpacity onPress={onEditPress} style={styles.smallButton}>
            <Text style={styles.smallText}>Edit</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  };

  return (
    <SafeAreaView style={styles.safe}>
      <KeyboardAvoidingView style={styles.keyboardArea} behavior={Platform.OS === 'ios' ? 'padding' : 'height'} keyboardVerticalOffset={Platform.OS === 'ios' ? 12 : 0}>
        <FlatList
          data={members}
          keyExtractor={(m) => String(m.id)}
          renderItem={renderMember}
          extraData={{ expandedMembers, summaries, draftsByMember }}
          ListHeaderComponent={header}
          ListFooterComponent={footer}
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
          showsVerticalScrollIndicator={true}
          initialNumToRender={20}
          maxToRenderPerBatch={20}
          windowSize={10}
          removeClippedSubviews={true}
        />
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#f3f6f4' },
  keyboardArea: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  content: { flexGrow: 1, padding: 13, paddingBottom: 110 },
  back: { paddingVertical: 10 },
  backText: { color: '#166534', fontWeight: '500', fontSize: 13 },
  header: { backgroundColor: '#14532d', borderRadius: 16, padding: 17, marginBottom: 16 },
  kicker: { color: '#bbf7d0', fontSize: 10, fontWeight: '500' },
  title: { color: '#fff', fontSize: 19, fontWeight: '700', lineHeight: 25, marginTop: 7 },
  sub: { color: '#f0fdf4', fontSize: 12, lineHeight: 18, marginTop: 7 },
  label: { fontSize: 13, fontWeight: '600', color: '#334155', marginTop: 12, marginBottom: 8 },
  groupTitle: { flex: 1, fontSize: 17, fontWeight: '600', lineHeight: 23, color: '#111827' },
  groupCode: { fontSize: 12, fontWeight: '400', color: '#64748b', marginTop: 5 },
  detailRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', columnGap: 8, rowGap: 4, marginTop: 8 },
  rowLabel: { flex: 1, fontSize: 12, fontWeight: '500', color: '#334155' },
  rowValue: { fontSize: 12, fontWeight: '600', color: '#111827', textAlign: 'right', flexShrink: 0 },
  summaryCard: { backgroundColor: '#eff6ff', borderWidth: 1, borderColor: '#93c5fd', borderRadius: 10, padding: 13, marginTop: 14 },
  summaryTitle: { fontSize: 13, fontWeight: '700', color: '#1e3a8a', marginBottom: 5 },
  draftCard: { backgroundColor: '#fff', borderWidth: 1, borderColor: '#dbe4dc', borderRadius: 10, padding: 13, marginTop: 10 },
  failedCard: { borderColor: '#dc2626', borderWidth: 2 },
  memberFailBadge: { alignSelf: 'flex-start', marginTop: 6, backgroundColor: '#dc2626', color: '#fff', fontSize: 11, fontWeight: '800', paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6, overflow: 'hidden' },
  memberRecords: { marginTop: 12, padding: 10, backgroundColor: '#f8fafc', borderRadius: 8, borderWidth: 1, borderColor: '#e2e8f0' },
  recordsTitle: { fontSize: 12, fontWeight: '700', color: '#334155', marginBottom: 6 },
  recordLine: { paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: '#e2e8f0' },
  recordLineFailed: { backgroundColor: '#fef2f2', paddingHorizontal: 6, borderRadius: 6 },
  tagRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  recordHash: { fontSize: 12, fontWeight: '800', color: '#1d4ed8' },
  recordHashFailed: { fontSize: 12, fontWeight: '900', color: '#b91c1c' },
  failedPill: { backgroundColor: '#dc2626', color: '#fff', fontSize: 10, fontWeight: '900', paddingHorizontal: 6, paddingVertical: 2, borderRadius: 5, overflow: 'hidden' },
  recordText: { fontSize: 12, color: '#334155', marginTop: 3 },
  recordStatus: { fontSize: 11, color: '#64748b', marginTop: 2 },
  recordError: { fontSize: 11, color: '#b91c1c', marginTop: 3, lineHeight: 16 },
  failBox: { backgroundColor: '#fef2f2', borderWidth: 2, borderColor: '#dc2626', borderRadius: 12, padding: 13, marginBottom: 12 },
  failTitle: { fontSize: 15, fontWeight: '900', color: '#b91c1c' },
  failHelp: { fontSize: 12, color: '#7f1d1d', lineHeight: 18, marginTop: 4, marginBottom: 4 },
  failRow: { flexDirection: 'row', gap: 8, paddingVertical: 8, borderTopWidth: 1, borderTopColor: '#fecaca' },
  failTag: { minWidth: 52, height: 26, lineHeight: 26, textAlign: 'center', backgroundColor: '#dc2626', color: '#fff', fontSize: 12, fontWeight: '900', borderRadius: 6, overflow: 'hidden', paddingHorizontal: 6 },
  failName: { fontSize: 13, fontWeight: '800', color: '#111827' },
  failMeta: { fontSize: 11, color: '#64748b', marginTop: 2 },
  failButton: { minHeight: 46, backgroundColor: '#b91c1c', borderRadius: 10, alignItems: 'center', justifyContent: 'center', marginTop: 10, paddingHorizontal: 12, paddingVertical: 10 },
  ledgerCard: { backgroundColor: '#fff7ed', borderWidth: 1, borderColor: '#fdba74', borderRadius: 10, padding: 13, marginTop: 12 },
  ledgerTitle: { fontSize: 14, fontWeight: '800', color: '#9a3412', marginBottom: 6 },
  overdueCard: { borderColor: '#dc2626', borderWidth: 1, backgroundColor: '#fef2f2' },
  overdueText: { fontSize: 12, fontWeight: '700', color: '#dc2626' },
  row: { flexDirection: 'row', gap: 8, marginTop: 12 },
  smallButton: { flex: 1, backgroundColor: '#dbeafe', padding: 12, borderRadius: 8, alignItems: 'center' },
  smallText: { color: '#1d4ed8', fontWeight: '600', fontSize: 12 },
  primary: { minHeight: 52, backgroundColor: '#16a34a', borderRadius: 11, alignItems: 'center', justifyContent: 'center', marginTop: 16, paddingHorizontal: 14, paddingVertical: 12 },
  primaryText: { color: '#fff', fontSize: 13, fontWeight: '700', textAlign: 'center' },
  secondary: { minHeight: 46, padding: 12, alignItems: 'center', justifyContent: 'center', marginTop: 5 },
  secondaryText: { color: '#475569', fontWeight: '600', fontSize: 14 },
  notice: { backgroundColor: '#fef3c7', borderColor: '#f59e0b', borderWidth: 1, borderRadius: 10, padding: 12, marginBottom: 10 },
  noticeText: { color: '#92400e', fontSize: 12, lineHeight: 18 },
  confirmedBox: { backgroundColor: '#f0fdf4', borderColor: '#86efac', borderWidth: 1, borderRadius: 10, padding: 12, marginBottom: 10 },
  confirmedText: { fontSize: 12, fontWeight: '700', color: '#166534', lineHeight: 18 },
  help: { fontSize: 12, color: '#64748b', lineHeight: 18, marginTop: 8 },
  pinCard: { backgroundColor: '#fff', borderWidth: 1, borderColor: '#86efac', borderRadius: 12, padding: 14, marginTop: 16, marginBottom: 20 },
  pinTitle: { fontSize: 16, fontWeight: '700', color: '#14532d' },
  pinInputRow: { flexDirection: 'row', alignItems: 'center', borderWidth: 1, borderColor: '#cbd5e1', borderRadius: 10, backgroundColor: '#fff', minHeight: 52 },
  pinInput: { flex: 1, minWidth: 0, minHeight: 50, paddingHorizontal: 12, fontSize: 17, color: '#111827', letterSpacing: 3 },
  eyeButton: { paddingHorizontal: 12, paddingVertical: 13, borderLeftWidth: 1, borderLeftColor: '#e2e8f0' },
  eyeText: { fontSize: 12, fontWeight: '700', color: '#166534' },
  disabled: { opacity: 0.55 },
  graphCard: { backgroundColor: '#fff', borderWidth: 1, borderColor: '#dbe4dc', borderRadius: 10, padding: 13, marginTop: 12 },
  graphTitle: { fontSize: 13, fontWeight: '700', color: '#14532d', marginBottom: 8 },
  barRow: { flexDirection: 'row', alignItems: 'center', marginTop: 8 },
  barLabel: { width: 96, fontSize: 11, fontWeight: '600', color: '#334155' },
  barTrack: { flex: 1, height: 14, backgroundColor: '#e2e8f0', borderRadius: 7, overflow: 'hidden' },
  barFill: { height: 14, borderRadius: 7 },
  barValue: { width: 92, fontSize: 11, fontWeight: '600', color: '#111827', textAlign: 'right' },
  graphCaption: { fontSize: 12, fontWeight: '700', color: '#166534', marginTop: 12, lineHeight: 18 },
  sourceFooter: { fontSize: 10, color: '#94a3b8', textAlign: 'center', marginTop: 14 },
  retryButton: { marginTop: 14, backgroundColor: '#16a34a', borderRadius: 10, paddingHorizontal: 22, paddingVertical: 12 },
  retryText: { color: '#fff', fontWeight: '700', fontSize: 14 },
  manualButton: { minHeight: 46, backgroundColor: '#fff', borderWidth: 1.5, borderColor: '#16a34a', borderRadius: 10, alignItems: 'center', justifyContent: 'center', marginTop: 12, paddingHorizontal: 12, paddingVertical: 10 },
  manualButtonText: { color: '#166534', fontSize: 13, fontWeight: '700', textAlign: 'center' },
});
