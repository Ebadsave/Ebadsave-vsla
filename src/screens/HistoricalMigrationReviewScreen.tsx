import { cur } from '../utils/currency';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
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
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  confirmAllHistoricalRecords,
  getHistoricalMigrationDrafts,
  getHistoricalMigrationImports,
  getMembersByGroupId,
  verifyHistoricalChairpersonPin,
  type HistoricalMigrationDraft,
} from '../database/database';
// ONE source for the group totals and corrections: the same functions Home uses.
import {
  CORRECTION_REASONS,
  addCorrectedHistoricalEntry,
  correctMemberHistoricalRecords,
  deleteWrongHistoricalEntry,
  getHistoricalCorrectionTrust,
  getHistoricalCorrectionsLog,
  getHistoricalGroupTotals,
  grantHistoricalCorrectionTrust,
  unlockHistoricalCorrections,
  type CorrectionReasonCode,
  type DeletedHistoricalEntry,
  type HistoricalAmounts,
  type HistoricalChecklistTotals,
  type HistoricalCorrectionLogRow,
} from '../database/historicalTotals';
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
  waiting: number; // entries typed in but not confirmed yet
};

type CorrectionMode = 'edit' | 'delete';
type FormField = 'savings' | 'previous_loan' | 'current_loan' | 'fines' | 'insurance';

const LOAD_TIMEOUT_MS = 8000;

const formatDDMMYYYY = (iso: string) => {
  if (!iso || iso.length < 10) return iso;
  const parts = iso.slice(0, 10).split('-');
  return parts[2] + '-' + parts[1] + '-' + parts[0];
};

const toIsoDate = (ddmmyyyy: string) => {
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(ddmmyyyy.trim());
  if (!m) return '';
  const iso = `${m[3]}-${m[2]}-${m[1]}`;
  const d = new Date(`${iso}T12:00:00.000Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === iso ? iso : '';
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
  const n = Number(String(v === null || v === undefined ? 0 : v).replace(/,/g, ''));
  return isNaN(n) ? 0 : n;
};

const signed = (n: number) => (n > 0 ? '+ ' : n < 0 ? '- ' : '') + cur() + ' ' + Math.abs(n).toLocaleString();

const getImportId = (d: any) => {
  if (d.import_id) return Number(d.import_id);
  if (d.importId) return Number(d.importId);
  return 0;
};

// Every historical record carries a # tag (its draft id).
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

const CATEGORY_LABEL: Record<string, string> = {
  savings: 'Savings',
  previous_loan_balance: 'Previous Loan',
  loan_issued: 'Current Loan',
  fine: 'Fines',
  insurance: 'Insurance',
};

/**
 * One pass over the entries of ONE member. Same rule as the SQL totals: voided
 * rows (status 'rejected') are ignored and only the LATEST import counts.
 */
function summariseMember(all: any[]): MemberSummary {
  const list = all.filter((d) => d.status !== 'rejected');
  const latestImport: Record<string, number> = {};
  for (const d of list) {
    if (!CATEGORY_FIELD[d.category]) continue;
    const id = getImportId(d);
    if (id > (latestImport[d.category] ?? 0)) latestImport[d.category] = id;
  }
  const out: MemberSummary = {
    savings: 0, prev: 0, curr: 0, fines: 0, insurance: 0, paid: 0,
    loanDueDate: '', overdue: false, count: list.length, failed: 0, waiting: 0,
  };
  for (const d of list) {
    const field = CATEGORY_FIELD[d.category];
    if (field && getImportId(d) === latestImport[d.category]) out[field] += toAmount(d.amount);
    if (d.category === 'previous_loan_balance' && d.loan_due_date) out.loanDueDate = d.loan_due_date;
    if (isFailed(d)) out.failed += 1;
    if (d.status !== 'approved') out.waiting += 1;
  }
  out.paid = Math.max(0, out.prev - out.curr);
  out.overdue = isOverdue(out.loanDueDate, out.curr);
  return out;
}

const EMPTY_AMOUNTS: HistoricalAmounts = { savings: 0, previousLoan: 0, currentLoan: 0, paid: 0, fines: 0, insurance: 0 };
const EMPTY_FUND = {
  loanFundPending: true, cashInBox: null, income: 0, externalLoan: 0, expenditure: 0, usedBox: 0,
  loanFund: null, currentLoan: 0, finesFund: 0, insuranceFund: 0, fundBalance: null,
};
const EMPTY_TOTALS: HistoricalChecklistTotals = {
  ...EMPTY_AMOUNTS, members: 0, records: 0, confirmedRecords: 0, postedRecords: 0,
  allConfirmed: false, historicalPending: false, posted: EMPTY_AMOUNTS,
  totalPaid: 0, externalLoans: 0, cashInBox: null, loanFundPending: true, fundBalance: null,
  fund: EMPTY_FUND, orphanEntries: 0,
};

const isChairperson = (member: Member) => {
  const roles = [member.role ?? '', ...(member.assigned_roles ?? '').split(',')]
    .map((role) => role.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' '));
  return roles.includes('chairperson') || roles.includes('chairman') || roles.includes('chair');
};

const PIN_MESSAGES: Record<string, string> = {
  not_chairperson: 'This member is not the Chairperson.',
  no_pin: 'The Chairperson has not set a PIN.',
  invalid_passcode: 'Enter a valid 6–12 digit Chairperson PIN.',
  incorrect_passcode: 'Wrong Chairperson PIN - Correction denied.',
  locked: 'Too many failed attempts. Try again after the lockout period.',
  member_not_found: 'Chairperson member was not found.',
  member_inactive: 'The Chairperson account is not active.',
  wrong_group: 'The Chairperson does not belong to this group.',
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
  const [logs, setLogs] = useState<HistoricalCorrectionLogRow[]>([]);
  const [showPin, setShowPin] = useState(false);
  const [pinVisible, setPinVisible] = useState(false);
  const [pin, setPin] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [trustUntil, setTrustUntil] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<'confirm' | 'edit'>('confirm');
  const [expandedMembers, setExpandedMembers] = useState<Record<number, boolean>>({});
  const [summaryOverrides, setSummaryOverrides] = useState<Record<number, MemberSummary>>({});
  const [confirmationLedger, setConfirmationLedger] = useState<{
    imported: number;
    failed: Array<{ hash: number; reason: string }>;
  } | null>(null);

  // Correction popup (EDIT / DELETE WRONG ENTRY)
  const [corr, setCorr] = useState<null | {
    mode: CorrectionMode; member: Member; stage: 'pin' | 'form' | 'deleted';
  }>(null);
  const [corrPin, setCorrPin] = useState('');
  const [corrBusy, setCorrBusy] = useState(false);
  const [fields, setFields] = useState<Record<FormField, string>>({
    savings: '', previous_loan: '', current_loan: '', fines: '', insurance: '',
  });
  const [dueText, setDueText] = useState('');
  const [reasonCode, setReasonCode] = useState<CorrectionReasonCode | ''>('');
  const [reasonText, setReasonText] = useState('');
  const [selectedDraftId, setSelectedDraftId] = useState<number | null>(null);
  const [deleted, setDeleted] = useState<DeletedHistoricalEntry | null>(null);
  const [entering, setEntering] = useState(false);
  const [newValue, setNewValue] = useState('');
  const [newDue, setNewDue] = useState('');
  const [searchText, setSearchText] = useState('');
  const [jumpLetter, setJumpLetter] = useState('A');
  const [selectedDraftIds, setSelectedDraftIds] = useState<number[]>([]);
  const [deletedQueue, setDeletedQueue] = useState<Array<{ entry: DeletedHistoricalEntry; draftId: number }>>([]);
  const [correctionIndex, setCorrectionIndex] = useState(0);
  const [topVisible, setTopVisible] = useState(false);
  const listRef = useRef<FlatList<Member>>(null);
  const memberPositions = useRef<Record<number, number>>({});

  const loadToken = useRef(0);
  const TRUST_MINUTES = 2;

  const load = useCallback(async () => {
    const token = ++loadToken.current;
    setLoading(true);
    setSlowLoad(false);
    // Never leave the person on an endless spinner: after 8 seconds offer Retry.
    const timer = setTimeout(() => {
      if (token === loadToken.current) setSlowLoad(true);
    }, LOAD_TIMEOUT_MS);
    try {
      // Everything is fetched ONCE, together, then kept in state.
      const [loadedMembers, loadedImports, groupTotals, trust, log] = await Promise.all([
        getMembersByGroupId(groupId),
        getHistoricalMigrationImports(groupId),
        getHistoricalGroupTotals(groupId), // ONE SQL query
        getHistoricalCorrectionTrust(groupId),
        getHistoricalCorrectionsLog(groupId),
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
      setLogs(log);
      setTrustUntil(trust ? trust.trusted_until : null);
    } catch (e: any) {
      Alert.alert('Could not load', e && e.message ? e.message : 'Try again.');
    } finally {
      clearTimeout(timer);
      if (token === loadToken.current) {
        setLoading(false);
        setSlowLoad(false);
      }
    }
  }, [groupId]);

  // Refetch only when the screen gains focus (not on every render).
  useFocusEffect(useCallback(() => { void load(); }, [load]));

  // Clear the 2-minute trust banner automatically when it expires.
  useEffect(() => {
    if (!trustUntil) return;
    const ms = new Date(trustUntil).getTime() - Date.now();
    if (ms <= 0) {
      setTrustUntil(null);
      return;
    }
    const timer = setTimeout(() => setTrustUntil(null), ms);
    return () => clearTimeout(timer);
  }, [trustUntil]);

  // Group the entries by member ONCE, then summarise each member ONCE.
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
    for (const m of members) map.set(Number(m.id), summaryOverrides[Number(m.id)] ?? summariseMember(draftsByMember.get(Number(m.id)) ?? []));
    return map;
  }, [members, draftsByMember, summaryOverrides]);

  const filteredMembers = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    return members.filter((m) => {
      const matches = !q || m.full_name.toLowerCase().includes(q) || String(m.member_number).toLowerCase().includes(q);
      const starts = !jumpLetter || m.full_name.trim().toUpperCase().startsWith(jumpLetter);
      return matches && starts;
    });
  }, [members, searchText, jumpLetter]);

  const letters = useMemo(() => Array.from(new Set(members.map((m) => m.full_name.trim().charAt(0).toUpperCase()).filter(Boolean))).sort(), [members]);

  const logsByMember = useMemo(() => {
    const map = new Map<number, HistoricalCorrectionLogRow[]>();
    for (const row of logs) {
      const list = map.get(Number(row.member_id));
      if (list) list.push(row); else map.set(Number(row.member_id), [row]);
    }
    return map;
  }, [logs]);

  // The amounts shown here: confirmed once everything is confirmed, otherwise what has been typed in (POSTED).
  const view: HistoricalAmounts = totals.allConfirmed ? totals : totals.posted;

  // Safety net: the per-member cards must add up to the SQL group totals.
  const cardsAddUp = useMemo(() => {
    let s = 0; let p = 0; let c = 0;
    summaries.forEach((v) => { s += v.savings; p += v.prev; c += v.curr; });
    return s === view.savings && p === view.previousLoan && c === view.currentLoan;
  }, [summaries, view]);

  const memberOf = (memberId: any) => members.find((m) => Number(m.id) === Number(memberId));

  const adjustGroupTotals = (field: 'savings' | 'previousLoan' | 'currentLoan' | 'fines' | 'insurance', delta: number) => {
    if (!delta) return;
    setTotals((current) => {
      const next: any = { ...current, posted: { ...current.posted } };
      next[field] = Math.max(0, Number((current as any)[field] ?? 0) + delta);
      next.posted[field] = Math.max(0, Number((current.posted as any)[field] ?? 0) + delta);
      next.paid = Math.max(0, Number(next.previousLoan ?? 0) - Number(next.currentLoan ?? 0));
      next.posted.paid = Math.max(0, Number(next.posted.previousLoan ?? 0) - Number(next.posted.currentLoan ?? 0));
      next.totalPaid = next.paid;
      return next;
    });
  };

  const summaryDelta = (before: MemberSummary, after: MemberSummary) => {
    adjustGroupTotals('savings', after.savings - before.savings);
    adjustGroupTotals('previousLoan', after.prev - before.prev);
    adjustGroupTotals('currentLoan', after.curr - before.curr);
    adjustGroupTotals('fines', after.fines - before.fines);
    adjustGroupTotals('insurance', after.insurance - before.insurance);
  };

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

  const chairperson = useMemo(() => members.find(isChairperson) ?? null, [members]);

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
      void goHome();
      return;
    }
    setPendingAction('confirm');
    setPin('');
    setPinVisible(false);
    setShowPin(true);
  };

  // Opening the entry screen to fix records that FAILED needs the Chairperson PIN.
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
    const chair = members.find(isChairperson);
    const chairpersonMemberId = Number(chair?.id ?? 0);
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
          throw new Error(PIN_MESSAGES[auth.reason] || 'Chairperson authorization failed.');
        }
      }

      // Correct PIN: start the 2-minute trust window.
      setTrustUntil(await grantHistoricalCorrectionTrust(groupId, chairpersonMemberId));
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
      // approval screen). Everything is on the books: reset to Home so it reads the
      // same confirmed totals. If any record failed, stay so the # records can be fixed.
      if (failedRecords.length === 0) {
        await goHome();
      }
    } catch (e: any) {
      Alert.alert('Failed', e?.message || String(e));
    } finally {
      setVerifying(false);
    }
  };

  /* ---------------- corrections: EDIT / DELETE WRONG ENTRY ---------------- */

  const trustActive = () => !!trustUntil && new Date(trustUntil).getTime() > Date.now();

  const openCorrection = (mode: CorrectionMode, member: Member) => {
    const s = summaries.get(Number(member.id)) as MemberSummary;
    setFields({
      savings: String(s.savings), previous_loan: String(s.prev), current_loan: String(s.curr),
      fines: String(s.fines), insurance: String(s.insurance),
    });
    setDueText(formatDDMMYYYY(s.loanDueDate));
    setReasonCode('');
    setReasonText('');
    setSelectedDraftId(null);
    setSelectedDraftIds([]);
    setDeletedQueue([]);
    setCorrectionIndex(0);
    setDeleted(null);
    setEntering(false);
    setNewValue('');
    setNewDue('');
    setCorrPin('');
    setCorr({ mode, member, stage: trustActive() ? 'form' : 'pin' });
  };

  const closeCorrection = () => {
    if (corrBusy) return;
    setCorr(null);
    setCorrPin('');
    setDeletedQueue([]);
    setDeleted(null);
    setEntering(false);
    setCorrectionIndex(0);
  };

  const verifyCorrectionPin = async () => {
    if (corrBusy || !corr) return;
    const entered = corrPin.trim();
    if (!/^[0-9]{6,12}$/.test(entered)) {
      Alert.alert('Invalid PIN', 'Enter the Chairperson 6–12 digit PIN.');
      return;
    }
    if (!chairperson) {
      Alert.alert('Chairperson not found', 'No active Chairperson member was found in this group.');
      return;
    }
    setCorrBusy(true);
    try {
      const result = await unlockHistoricalCorrections(groupId, Number(chairperson.id), entered);
      if (result.success === false) {
        // Wrong PIN: correction denied, nothing was changed.
        Alert.alert('Correction denied', PIN_MESSAGES[result.reason] || 'Chairperson authorization failed.');
        return;
      }
      setTrustUntil(result.trusted_until);
      setCorrPin('');
      setCorr((c) => (c ? { ...c, stage: 'form' } : c));
    } catch (e: any) {
      Alert.alert('Failed', e?.message || String(e));
    } finally {
      setCorrBusy(false);
    }
  };

  const handleCorrectionError = (e: any) => {
    const msg = e?.message || String(e);
    if (msg.includes('Correction Requires Chairperson Approval')) {
      // The 2-minute window ended: ask for the PIN again.
      setTrustUntil(null);
      setCorr((c) => (c ? { ...c, stage: 'pin' } : c));
      Alert.alert('PIN required again', 'The 2-minute trust window ended. Enter the Chairperson PIN again.');
      return;
    }
    Alert.alert('Not saved', msg);
  };

  const checkReason = (): boolean => {
    if (!reasonCode) {
      Alert.alert('Reason needed', 'Select the reason for this correction.');
      return false;
    }
    if (!reasonText.trim()) {
      Alert.alert('Reason needed', 'Please explain the correction.');
      return false;
    }
    return true;
  };

  const parseField = (text: string): number => {
    const cleaned = String(text ?? '').replace(/[,\s]/g, '');
    if (!cleaned) return NaN;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : NaN;
  };

  const saveEdit = async () => {
    if (!corr || corrBusy) return;
    const s = summaries.get(Number(corr.member.id)) as MemberSummary;
    if (!checkReason()) return;
    const current: Record<FormField, number> = {
      savings: s.savings, previous_loan: s.prev, current_loan: s.curr, fines: s.fines, insurance: s.insurance,
    };
    const input: Record<string, any> = {
      group_id: groupId, member_id: corr.member.id, reason_code: reasonCode, reason_text: reasonText.trim(),
    };
    for (const key of Object.keys(current) as FormField[]) {
      const n = parseField(fields[key]);
      if (!Number.isFinite(n) || n < 0) {
        Alert.alert('Check amount', 'Enter a valid amount for every field.');
        return;
      }
      if (n !== current[key]) input[key] = n;
    }
    if (dueText.trim() !== formatDDMMYYYY(s.loanDueDate)) {
      const iso = toIsoDate(dueText);
      if (!iso) {
        Alert.alert('Check date', 'Enter the due date as DD-MM-YYYY.');
        return;
      }
      input.loan_due_date = iso;
    }
    setCorrBusy(true);
    try {
      const res = await correctMemberHistoricalRecords(input as any);
      const updatedSummary: MemberSummary = {
        ...s,
        savings: parseField(fields.savings),
        prev: parseField(fields.previous_loan),
        curr: parseField(fields.current_loan),
        fines: parseField(fields.fines),
        insurance: parseField(fields.insurance),
        paid: Math.max(0, parseField(fields.previous_loan) - parseField(fields.current_loan)),
        loanDueDate: dueText.trim() ? (toIsoDate(dueText) || s.loanDueDate) : s.loanDueDate,
        overdue: isOverdue(dueText.trim() ? (toIsoDate(dueText) || s.loanDueDate) : s.loanDueDate, parseField(fields.current_loan)),
      };
      summaryDelta(s, updatedSummary);
      setSummaryOverrides((current) => ({ ...current, [Number(corr.member.id)]: updatedSummary }));
      setCorr(null);
      Alert.alert(
        'Correction saved',
        res.changes.map((c) => `${c.field}: ${c.old_value} -> ${c.new_value}`).join('\n'),
      );
    } catch (e) {
      handleCorrectionError(e);
    } finally {
      setCorrBusy(false);
    }
  };

  const memberEntries = (member: Member) =>
    (draftsByMember.get(Number(member.id)) ?? [])
      .filter((d: any) => d.status !== 'rejected' && !!CATEGORY_LABEL[d.category])
      .slice()
      .sort((a: any, b: any) => Number(a.id) - Number(b.id));

  const askDelete = (ids?: number[]) => {
    if (!corr || corrBusy) return;
    const idsToDelete = ids ?? selectedDraftIds;
    if (idsToDelete.length === 0) {
      Alert.alert('Choose entries', 'Select at least one wrong entry to delete.');
      return;
    }
    if (!checkReason()) return;
    Alert.alert(
      'Delete wrong entry?',
      'Delete all selected WRONG entries? Each one will be recorded in the correction audit and you can enter their replacements together afterward.',
      [
        { text: 'CANCEL', style: 'cancel' },
        { text: 'YES, DELETE WRONG ENTRY', style: 'destructive', onPress: () => { void doDelete(idsToDelete); } },
      ],
    );
  };

  const doDelete = async (idsToDelete: number[] = selectedDraftIds) => {
    if (!corr || idsToDelete.length === 0) return;
    setCorrBusy(true);
    try {
      const targetMemberId = Number(corr.member.id);
      const beforeSummary = summaries.get(targetMemberId) ?? summariseMember([]);
      const targetDrafts = (draftsByMember.get(targetMemberId) ?? []).filter((d: any) => !idsToDelete.includes(Number(d.id)));
      const afterSummary = summariseMember(targetDrafts);
      const deletedItems: Array<{ entry: DeletedHistoricalEntry; draftId: number }> = [];
      for (const draftId of idsToDelete) {
        const entry = await deleteWrongHistoricalEntry({
          group_id: groupId, draft_id: draftId,
          reason_code: reasonCode as CorrectionReasonCode, reason_text: reasonText.trim(),
        });
        deletedItems.push({ entry, draftId });
      }
      setDrafts((current) => current.map((d: any) =>
        idsToDelete.includes(Number(d.id)) ? ({ ...d, status: 'rejected' } as any) : d
      ));
      summaryDelta(beforeSummary, afterSummary);
      setSummaryOverrides((current) => ({ ...current, [targetMemberId]: afterSummary }));
      setDeletedQueue(deletedItems);
      setCorrectionIndex(0);
      setDeleted(deletedItems[0]?.entry ?? null);
      setSelectedDraftIds([]);
      setNewValue('');
      setNewDue(deletedItems[0]?.entry.loan_due_date ? formatDDMMYYYY(deletedItems[0].entry.loan_due_date) : '');
      setEntering(false);
      setCorr((c) => (c ? { ...c, stage: 'deleted' } : c));
    } catch (e) {
      handleCorrectionError(e);
    } finally {
      setCorrBusy(false);
    }
  };

  const saveCorrectEntry = async () => {
    if (!corr || !deleted || corrBusy) return;
    const amount = parseField(newValue);
    if (!Number.isFinite(amount) || amount < 0) {
      Alert.alert('Check amount', 'Enter the correct amount.');
      return;
    }
    let dueIso: string | null = null;
    if (deleted.category === 'previous_loan_balance') {
      dueIso = toIsoDate(newDue) || null;
      if (!dueIso) {
        Alert.alert('Check date', 'Enter the loan due date as DD-MM-YYYY.');
        return;
      }
    }
    setCorrBusy(true);
    try {
      await addCorrectedHistoricalEntry({
        group_id: groupId, member_id: deleted.member_id, category: deleted.category as any, amount,
        import_id: deleted.import_id, transaction_date: deleted.transaction_date.slice(0, 10),
        loan_due_date: dueIso, replaces_draft_id: deletedQueue[correctionIndex]?.draftId ?? selectedDraftId,
        reason_code: reasonCode as CorrectionReasonCode, reason_text: reasonText.trim(),
      });
      const memberId = Number(deleted.member_id);
      const currentSummary = summaries.get(memberId) ?? summariseMember([]);
      const field = CATEGORY_FIELD[deleted.category];
      const latestRemainingImport = Math.max(0, ...(draftsByMember.get(memberId) ?? [])
        .filter((d: any) => d.category === deleted.category && d.status !== 'rejected')
        .map((d: any) => getImportId(d)));
      const shouldCountReplacement = Number(deleted.import_id) >= latestRemainingImport;
      const nextSummary = { ...currentSummary, count: currentSummary.count + 1, waiting: currentSummary.waiting };
      if (field && shouldCountReplacement) (nextSummary as any)[field] += amount;
      nextSummary.paid = Math.max(0, nextSummary.prev - nextSummary.curr);
      if (deleted.category === 'previous_loan_balance' && dueIso) nextSummary.loanDueDate = dueIso;
      nextSummary.overdue = isOverdue(nextSummary.loanDueDate, nextSummary.curr);
      setSummaryOverrides((current) => ({ ...current, [memberId]: nextSummary }));
      const totalField = field === 'prev' ? 'previousLoan' : field === 'curr' ? 'currentLoan' : field;
      if (totalField && shouldCountReplacement) adjustGroupTotals(totalField as any, amount);
      setDrafts((current) => [...current, {
        id: -Date.now(), member_id: memberId, category: deleted.category, amount,
        import_id: deleted.import_id, transaction_date: deleted.transaction_date.slice(0, 10),
        loan_due_date: dueIso, status: 'approved',
      } as any]);
      const nextIndex = correctionIndex + 1;
      if (nextIndex < deletedQueue.length) {
        const next = deletedQueue[nextIndex].entry;
        setCorrectionIndex(nextIndex);
        setDeleted(next);
        setNewValue('');
        setNewDue(next.loan_due_date ? formatDDMMYYYY(next.loan_due_date) : '');
        setEntering(true);
      } else {
        setCorr(null);
        setDeletedQueue([]);
        setDeleted(null);
        setCorrectionIndex(0);
        setEntering(false);
        setExpandedMembers((current) => ({ ...current, [corr.member.id]: true }));
        Alert.alert('Correct entries saved', 'All replacement entries have been entered. The member list was kept in place.');
      }
    } catch (e) {
      handleCorrectionError(e);
    } finally {
      setCorrBusy(false);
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

  const maxBar = Math.max(view.savings, view.previousLoan, view.currentLoan, view.paid, 1);
  const bar = (label: string, value: number, color: string) => (
    <View style={styles.barRow} key={label}>
      <Text style={styles.barLabel}>{label}</Text>
      <View style={styles.barTrack}>
        <View style={[styles.barFill, { width: `${Math.max(2, (value / maxBar) * 100)}%`, backgroundColor: color }]} />
      </View>
      <Text style={styles.barValue}>{value.toLocaleString()}</Text>
    </View>
  );
  const loanDelta = view.previousLoan - view.currentLoan;
  const graphCaption =
    loanDelta > 0
      ? `Graph: Previous Loan ${view.previousLoan.toLocaleString()} -> Current Loan ${view.currentLoan.toLocaleString()} = Decreasing by ${loanDelta.toLocaleString()} (Paid)`
      : loanDelta < 0
        ? `Graph: Previous Loan ${view.previousLoan.toLocaleString()} -> Current Loan ${view.currentLoan.toLocaleString()} = Increasing by ${Math.abs(loanDelta).toLocaleString()}`
        : `Graph: Previous Loan ${view.previousLoan.toLocaleString()} -> Current Loan ${view.currentLoan.toLocaleString()} = No change`;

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
      {trustUntil ? (
        <View style={styles.confirmedBox}>
          <Text style={styles.confirmedText}>CONFIRMED - Trust rests until {formatTime(trustUntil)}</Text>
          <Text style={styles.help}>Trust lasts {TRUST_MINUTES} minutes. After that the Chairperson PIN is needed again for any correction.</Text>
        </View>
      ) : totals.allConfirmed ? (
        <View style={styles.confirmedBox}>
          <Text style={styles.confirmedText}>ALL RECORDS CONFIRMED</Text>
          <Text style={styles.help}>Corrections are still possible. They need the Chairperson PIN.</Text>
        </View>
      ) : (
        <View style={styles.notice}>
          <Text style={styles.noticeText}>
            {pendingCount} record(s) are POSTED but not confirmed yet. Home shows PENDING until they are confirmed. Check all members, then Confirm with the Chairperson PIN.
          </Text>
        </View>
      )}
      {totals.orphanEntries > 0 && (
        <View style={styles.notice}>
          <Text style={styles.noticeText}>
            {totals.orphanEntries} entries in Historical Records are NOT in Check All Records. They are not counted in any total. Open Historical Records and use "Make books match Check All Records" to remove them.
          </Text>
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
        <Text style={styles.summaryTitle}>
          Group Totals - Latest Intake Only ({totals.allConfirmed ? 'CONFIRMED' : 'POSTED, not confirmed'})
        </Text>
        <View style={styles.detailRow}><Text style={styles.rowLabel}>Members</Text><Text style={styles.rowValue}>{totals.members}</Text></View>
        <View style={styles.detailRow}><Text style={styles.rowLabel}>Total Savings</Text><Text style={styles.rowValue}>{cur()} {view.savings.toLocaleString()}</Text></View>
        <View style={styles.detailRow}><Text style={styles.rowLabel}>Total Previous Loan</Text><Text style={styles.rowValue}>{cur()} {view.previousLoan.toLocaleString()}</Text></View>
        <View style={styles.detailRow}><Text style={styles.rowLabel}>Total Current Loan</Text><Text style={styles.rowValue}>{cur()} {view.currentLoan.toLocaleString()}</Text></View>
        <View style={styles.detailRow}><Text style={styles.rowLabel}>Total Paid</Text><Text style={styles.rowValue}>{cur()} {view.paid.toLocaleString()}</Text></View>
        <View style={styles.detailRow}><Text style={styles.rowLabel}>Total Fines</Text><Text style={styles.rowValue}>{cur()} {view.fines.toLocaleString()}</Text></View>
        <View style={styles.detailRow}><Text style={styles.rowLabel}>Total Insurance</Text><Text style={styles.rowValue}>{cur()} {view.insurance.toLocaleString()}</Text></View>
      </View>
      <View style={styles.graphCard}>
        <Text style={styles.graphTitle}>Previous Loan vs Current Loan</Text>
        {bar('Savings', view.savings, '#16a34a')}
        {bar('Previous Loan', view.previousLoan, '#2563eb')}
        {bar('Current Loan', view.currentLoan, '#f59e0b')}
        {bar('Paid', view.paid, '#0d9488')}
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
      <View style={styles.grandTotalCard}>
        <Text style={styles.grandTotalLabel}>Grand Total Savings · {totals.members} Members</Text>
        <Text style={styles.grandTotalValue}>{cur()} {view.savings.toLocaleString()}</Text>
      </View>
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
    const open = expandedMembers[m.id] ?? false;
    const memberDrafts = open
      ? (draftsByMember.get(Number(m.id)) ?? [])
          .filter((d: any) => d.status !== 'rejected')
          .slice()
          .sort((a: any, b: any) => Number(a.id) - Number(b.id))
      : [];
    const badge = s.count === 0 ? 'NO RECORDS' : s.waiting === 0 ? 'CONFIRMED' : 'POSTED';
    const notes = (logsByMember.get(Number(m.id)) ?? []).slice(0, 3);
    return (
      <View style={[styles.draftCard, s.overdue && styles.overdueCard, s.failed > 0 && styles.failedCard]}>
        <TouchableOpacity
          activeOpacity={0.75}
          onPress={() => setExpandedMembers((current) => ({ ...current, [m.id]: !(current[m.id] ?? false) }))}
        >
          <View style={styles.detailRow}>
            <Text style={styles.groupTitle}>{m.full_name}</Text>
            <Text style={styles.smallText}>{open ? 'Hide records ▲' : 'View records ▼'}</Text>
          </View>
          <View style={styles.badgeRow}>
            <Text style={[styles.badge, badge === 'CONFIRMED' ? styles.badgeConfirmed : badge === 'POSTED' ? styles.badgePosted : styles.badgeNone]}>{badge}</Text>
            {s.overdue && <Text style={styles.overdueBadge}>OVERDUE</Text>}
          </View>
          <Text style={styles.groupCode}>{m.member_number} - {s.count} records</Text>
          {s.failed > 0 && (
            <Text style={styles.memberFailBadge}># {s.failed} record(s) to correct</Text>
          )}
        </TouchableOpacity>
        <View style={styles.detailRow}><Text style={styles.rowLabel}>Savings</Text><Text style={styles.rowValue}>{cur()} {s.savings.toLocaleString()}</Text></View>
        <View style={styles.detailRow}><Text style={styles.rowLabel}>Current Loan</Text><Text style={styles.rowValue}>{cur()} {s.curr.toLocaleString()}</Text></View>
        {open && <>
        <View style={styles.detailRow}><Text style={styles.rowLabel}>Previous Loan</Text><Text style={styles.rowValue}>{cur()} {s.prev.toLocaleString()}</Text></View>
        {s.loanDueDate !== '' && (
          <View style={styles.detailRow}><Text style={styles.rowLabel}>Loan Due Date</Text><Text style={s.overdue ? styles.overdueText : styles.rowValue}>{formatDDMMYYYY(s.loanDueDate)}{s.overdue ? '  OVERDUE' : ''}</Text></View>
        )}
        <View style={styles.detailRow}><Text style={styles.rowLabel}>Amount Paid</Text><Text style={styles.rowValue}>{cur()} {s.paid.toLocaleString()}</Text></View>
        <View style={styles.detailRow}><Text style={styles.rowLabel}>Fines</Text><Text style={styles.rowValue}>{cur()} {s.fines.toLocaleString()}</Text></View>
        <View style={styles.detailRow}><Text style={styles.rowLabel}>Insurance</Text><Text style={styles.rowValue}>{cur()} {s.insurance.toLocaleString()}</Text></View>
        {notes.map((n) => (
          <Text key={n.id} style={styles.correctionNote}>
            Corrected on {formatDDMMYYYY(n.corrected_at)} by Chairperson - {n.field_changed}: {n.action === 'delete' ? 'Removed ' : 'Old: '}
            {toAmount(n.old_value) || n.old_value === '0' ? toAmount(n.old_value).toLocaleString() : n.old_value}
            {n.action === 'delete' ? '' : ' -> New: ' + (n.field_changed === 'Loan Due Date' ? n.new_value : toAmount(n.new_value).toLocaleString())}
            {n.field_changed === 'Loan Due Date' ? '' : ' ( ' + (n.difference > 0 ? '+' : '') + n.difference.toLocaleString() + ' )'} - Reason: {n.correction_reason}
          </Text>
        ))}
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
                  <Text style={styles.recordStatus}>Status: {d.status === 'approved' ? 'CONFIRMED' : 'POSTED'}</Text>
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
          <TouchableOpacity onPress={() => openCorrection('edit', m)} style={styles.smallButton}>
            <Text style={styles.smallText}>EDIT</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={() => openCorrection('delete', m)} style={[styles.smallButton, styles.deleteButton]}>
            <Text style={[styles.smallText, styles.deleteText]}>DELETE WRONG ENTRY</Text>
          </TouchableOpacity>
        </View>
        </>}
      </View>
    );
  };

  /* ---------------- correction popup ---------------- */

  const renderReasonBlock = () => (
    <View>
      <Text style={styles.label}>Reason for the correction</Text>
      <View style={styles.chipRow}>
        {CORRECTION_REASONS.map((r) => (
          <TouchableOpacity key={r.code} onPress={() => setReasonCode(r.code)} style={[styles.chip, reasonCode === r.code && styles.chipOn]}>
            <Text style={[styles.chipText, reasonCode === r.code && styles.chipTextOn]}>{r.label}</Text>
          </TouchableOpacity>
        ))}
      </View>
      <TextInput
        value={reasonText}
        onChangeText={setReasonText}
        style={[styles.modalInput, styles.modalMultiline]}
        multiline
        placeholder="Explain the mistake (e.g. typed 100,000 instead of 96,000 - error 4,000)"
        placeholderTextColor="#94a3b8"
        editable={!corrBusy}
      />
    </View>
  );

  const renderEditForm = (member: Member) => {
    const s = summaries.get(Number(member.id)) as MemberSummary;
    const defs: Array<{ key: FormField; label: string; now: number; group: number }> = [
      { key: 'savings', label: 'Savings', now: s.savings, group: view.savings },
      { key: 'previous_loan', label: 'Previous Loan', now: s.prev, group: view.previousLoan },
      { key: 'current_loan', label: 'Current Loan', now: s.curr, group: view.currentLoan },
      { key: 'fines', label: 'Fines', now: s.fines, group: view.fines },
      { key: 'insurance', label: 'Insurance', now: s.insurance, group: view.insurance },
    ];
    const preview: string[] = [];
    let dPrev = 0; let dCurr = 0;
    for (const d of defs) {
      const n = parseField(fields[d.key]);
      const delta = Number.isFinite(n) ? n - d.now : 0;
      if (d.key === 'previous_loan') dPrev = delta;
      if (d.key === 'current_loan') dCurr = delta;
      if (delta !== 0) {
        preview.push(`${d.label} - Old: ${cur()} ${d.group.toLocaleString()} -> New: ${cur()} ${(d.group + delta).toLocaleString()} | Difference: ${signed(delta)}`);
      }
    }
    if (dPrev !== 0 || dCurr !== 0) {
      const newPaid = Math.max(0, (view.previousLoan + dPrev) - (view.currentLoan + dCurr));
      preview.push(`Total Paid - Old: ${cur()} ${view.paid.toLocaleString()} -> New: ${cur()} ${newPaid.toLocaleString()} | Difference: ${signed(newPaid - view.paid)}`);
    }
    return (
      <View>
        <Text style={styles.modalSub}>{member.full_name} · {member.member_number}</Text>
        <Text style={styles.help}>The form shows the WRONG values. Change only what is wrong. Only the corrected value is counted; the old one is kept in the audit log.</Text>
        {defs.map((d) => (
          <View key={d.key}>
            <Text style={styles.label}>{d.label} ({cur()})</Text>
            <TextInput
              value={fields[d.key]}
              onChangeText={(v) => setFields((f) => ({ ...f, [d.key]: v.replace(/[^0-9.,]/g, '') }))}
              style={styles.modalInput}
              keyboardType="decimal-pad"
              editable={!corrBusy}
            />
          </View>
        ))}
        <Text style={styles.label}>Loan Due Date (DD-MM-YYYY)</Text>
        <TextInput value={dueText} onChangeText={setDueText} style={styles.modalInput} placeholder="DD-MM-YYYY" keyboardType="numbers-and-punctuation" editable={!corrBusy} />
        {preview.length > 0 && (
          <View style={styles.previewBox}>
            {preview.map((line) => (<Text key={line} style={styles.previewText}>{line}</Text>))}
          </View>
        )}
        {renderReasonBlock()}
        <TouchableOpacity disabled={corrBusy} onPress={() => { void saveEdit(); }} style={[styles.primary, corrBusy && styles.disabled]}>
          {corrBusy ? <ActivityIndicator color="#ffffff" /> : <Text style={styles.primaryText}>SAVE CORRECTION</Text>}
        </TouchableOpacity>
      </View>
    );
  };

  const renderDeleteForm = (member: Member) => (
    <View>
      <Text style={styles.modalSub}>{member.full_name} · {member.member_number}</Text>
      <Text style={styles.help}>Select every wrong entry to remove. Each selected entry will be deleted and audited separately.</Text>
      {memberEntries(member).map((d: any) => {
        const chosen = selectedDraftIds.includes(Number(d.id));
        return (
          <View key={d.id} style={[styles.entryRow, chosen && styles.entryRowOn]}>
            <TouchableOpacity onPress={() => setSelectedDraftIds((ids) => chosen ? ids.filter((id) => id !== Number(d.id)) : [...ids, Number(d.id)])}>
              <Text style={styles.entryTitle}>{chosen ? '☑' : '☐'}  {tagOf(d)} · {CATEGORY_LABEL[d.category]} · {cur()} {toAmount(d.amount).toLocaleString()}</Text>
              <Text style={styles.recordStatus}>{formatDDMMYYYY(d.transaction_date)} · {d.status === 'approved' ? 'CONFIRMED' : 'POSTED'}</Text>
            </TouchableOpacity>
            <TouchableOpacity disabled={corrBusy} onPress={() => { void askDelete([Number(d.id)]); }} style={styles.entryDeleteButton}>
              <Text style={styles.entryDeleteText}>DELETE THIS ENTRY</Text>
            </TouchableOpacity>
          </View>
        );
      })}
      {memberEntries(member).length === 0 && <Text style={styles.help}>This member has no entries to delete.</Text>}
      {renderReasonBlock()}
      <TouchableOpacity disabled={corrBusy || selectedDraftIds.length === 0} onPress={() => { void askDelete(); }} style={[styles.primary, styles.deletePrimary, (corrBusy || selectedDraftIds.length === 0) && styles.disabled]}>
        {corrBusy ? <ActivityIndicator color="#ffffff" /> : <Text style={styles.primaryText}>DELETE SELECTED ({selectedDraftIds.length})</Text>}
      </TouchableOpacity>
    </View>
  );

  const renderDeleted = () => (
    <View>
      <Text style={styles.confirmedText}>{deletedQueue.length} wrong entr{deletedQueue.length === 1 ? 'y was' : 'ies were'} deleted. Enter the replacement values one by one.</Text>
      {!entering ? (
        <TouchableOpacity onPress={() => setEntering(true)} style={styles.primary}>
          <Text style={styles.primaryText}>ENTER CORRECT ENTRIES - {deletedQueue.length} deleted</Text>
        </TouchableOpacity>
      ) : deleted ? (
        <View>
          <Text style={styles.label}>Correct entry {correctionIndex + 1} of {deletedQueue.length}: {CATEGORY_LABEL[deleted.category] ?? 'amount'} ({cur()})</Text>
          <TextInput value={newValue} onChangeText={(v) => setNewValue(v.replace(/[^0-9.,]/g, ''))} style={styles.modalInput} keyboardType="decimal-pad" editable={!corrBusy} />
          {deleted.category === 'previous_loan_balance' && (
            <View>
              <Text style={styles.label}>Loan Due Date (DD-MM-YYYY)</Text>
              <TextInput value={newDue} onChangeText={setNewDue} style={styles.modalInput} placeholder="DD-MM-YYYY" keyboardType="numbers-and-punctuation" editable={!corrBusy} />
            </View>
          )}
          <TouchableOpacity disabled={corrBusy} onPress={() => { void saveCorrectEntry(); }} style={[styles.primary, corrBusy && styles.disabled]}>
            {corrBusy ? <ActivityIndicator color="#ffffff" /> : <Text style={styles.primaryText}>{correctionIndex + 1 < deletedQueue.length ? 'SAVE AND CONTINUE' : 'DONE - SAVE CORRECT ENTRIES'}</Text>}
          </TouchableOpacity>
        </View>
      ) : null}
    </View>
  );

  const correctionModal = (
    <Modal visible={!!corr} transparent animationType="slide" onRequestClose={closeCorrection}>
      <View style={styles.modalOverlay}>
        <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={styles.modalWrap}>
          <View style={styles.modalCard}>
            <ScrollView keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={true}>
              {corr && corr.stage === 'pin' && (
                <View>
                  <Text style={styles.modalTitle}>Correction Requires Chairperson Approval</Text>
                  <Text style={styles.label}>Enter Chairperson PIN (6-12 digits)</Text>
                  <TextInput
                    value={corrPin}
                    onChangeText={(v) => setCorrPin(v.replace(/[^0-9]/g, '').slice(0, 12))}
                    style={styles.modalInput}
                    placeholder="Chairperson PIN"
                    placeholderTextColor="#94a3b8"
                    keyboardType="number-pad"
                    secureTextEntry
                    maxLength={12}
                    editable={!corrBusy}
                    autoCorrect={false}
                  />
                  <TouchableOpacity disabled={corrBusy} onPress={() => { void verifyCorrectionPin(); }} style={[styles.primary, corrBusy && styles.disabled]}>
                    {corrBusy ? <ActivityIndicator color="#ffffff" /> : <Text style={styles.primaryText}>VERIFY CHAIRPERSON PIN</Text>}
                  </TouchableOpacity>
                </View>
              )}
              {corr && corr.stage === 'form' && (
                <View>
                  <Text style={styles.modalTitle}>{corr.mode === 'edit' ? 'Edit record' : 'Delete wrong entry'}</Text>
                  {trustUntil && <Text style={styles.trustLine}>Trust rests until {formatTime(trustUntil)}</Text>}
                  {corr.mode === 'edit' ? renderEditForm(corr.member) : renderDeleteForm(corr.member)}
                </View>
              )}
              {corr && corr.stage === 'deleted' && (
                <View>
                  <Text style={styles.modalTitle}>Delete wrong entry</Text>
                  {renderDeleted()}
                </View>
              )}
              <TouchableOpacity disabled={corrBusy} onPress={closeCorrection} style={styles.secondary}>
                <Text style={styles.secondaryText}>{corr && corr.stage === 'deleted' ? 'Close' : 'Cancel'}</Text>
              </TouchableOpacity>
            </ScrollView>
          </View>
        </KeyboardAvoidingView>
      </View>
    </Modal>
  );

  return (
    <SafeAreaView style={styles.safe}>
      <KeyboardAvoidingView style={styles.keyboardArea} behavior={Platform.OS === 'ios' ? 'padding' : 'height'} keyboardVerticalOffset={Platform.OS === 'ios' ? 12 : 0}>
        <View style={styles.fixedTools}>
          <Text style={styles.stickyTitle}>Check All Records · {bookName || 'Old Book'}</Text>
          <View style={styles.stickyTotals}>
            <Text style={styles.stickyTotalsTitle}>Group Totals · {totals.allConfirmed ? 'CONFIRMED' : 'POSTED'}</Text>
            <Text style={styles.stickyTotalsLine}>Members {totals.members} · Savings {cur()} {view.savings.toLocaleString()} · Previous Loan {cur()} {view.previousLoan.toLocaleString()}</Text>
            <Text style={styles.stickyTotalsLine}>Current Loan {cur()} {view.currentLoan.toLocaleString()} · Paid {cur()} {view.paid.toLocaleString()} · Fines {cur()} {view.fines.toLocaleString()} · Insurance {cur()} {view.insurance.toLocaleString()}</Text>
          </View>
          <View style={styles.searchRow}>
            <TextInput
              value={searchText}
              onChangeText={setSearchText}
              placeholder="Search member by name..."
              placeholderTextColor="#94a3b8"
              style={styles.searchInput}
              autoCorrect={false}
            />
            {!!searchText && <TouchableOpacity onPress={() => setSearchText('')} style={styles.clearSearch}><Text style={styles.clearSearchText}>×</Text></TouchableOpacity>}
          </View>
          <View style={styles.jumpRow}>
            <Text style={styles.jumpLabel}>Jump A-Z</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled">
              <TouchableOpacity onPress={() => setJumpLetter('')} style={[styles.letterButton, !jumpLetter && styles.letterButtonOn]}><Text style={styles.letterText}>ALL</Text></TouchableOpacity>
              {letters.map((letter) => <TouchableOpacity key={letter} onPress={() => setJumpLetter(letter)} style={[styles.letterButton, jumpLetter === letter && styles.letterButtonOn]}><Text style={styles.letterText}>{letter}</Text></TouchableOpacity>)}
            </ScrollView>
          </View>
        </View>
        <FlatList
          ref={listRef}
          data={filteredMembers}
          keyExtractor={(m) => String(m.id)}
          renderItem={renderMember}
          extraData={{ expandedMembers, summaries, draftsByMember, logsByMember, view, filteredMembers }}
          ListHeaderComponent={header}
          ListFooterComponent={footer}
          onScroll={(event) => setTopVisible(event.nativeEvent.contentOffset.y > 300)}
          scrollEventThrottle={16}
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
          showsVerticalScrollIndicator={true}
          initialNumToRender={15}
          maxToRenderPerBatch={15}
          windowSize={10}
          removeClippedSubviews={true}
        />
      </KeyboardAvoidingView>
      {correctionModal}
      {topVisible && <TouchableOpacity style={styles.topButton} onPress={() => listRef.current?.scrollToOffset({ offset: 0, animated: true })}><Text style={styles.topButtonText}>↑ Top</Text></TouchableOpacity>}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#f3f6f4' },
  keyboardArea: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  content: { flexGrow: 1, padding: 13, paddingBottom: 110 },
  fixedTools: { backgroundColor: '#f3f6f4', paddingHorizontal: 13, paddingTop: 8, paddingBottom: 6, zIndex: 5 },
  stickyTitle: { color: '#14532d', fontSize: 14, fontWeight: '800', marginBottom: 6 },
  stickyTotals: { backgroundColor: '#eff6ff', borderWidth: 1, borderColor: '#93c5fd', borderRadius: 9, padding: 8, marginBottom: 7 },
  stickyTotalsTitle: { color: '#1e3a8a', fontSize: 11, fontWeight: '800' },
  stickyTotalsLine: { color: '#334155', fontSize: 10, marginTop: 3 },
  searchRow: { flexDirection: 'row', alignItems: 'center', backgroundColor: '#fff', borderWidth: 1, borderColor: '#cbd5e1', borderRadius: 10, minHeight: 46 },
  searchInput: { flex: 1, paddingHorizontal: 12, color: '#111827', fontSize: 14, minHeight: 44 },
  clearSearch: { paddingHorizontal: 14, paddingVertical: 8 },
  clearSearchText: { fontSize: 23, color: '#64748b' },
  jumpRow: { flexDirection: 'row', alignItems: 'center', marginTop: 7, gap: 8 },
  jumpLabel: { fontSize: 11, color: '#475569', fontWeight: '700' },
  letterButton: { minWidth: 30, paddingHorizontal: 8, paddingVertical: 6, marginRight: 4, borderRadius: 7, backgroundColor: '#e2e8f0', alignItems: 'center' },
  letterButtonOn: { backgroundColor: '#166534' },
  letterText: { fontSize: 11, color: '#fff', fontWeight: '800' },
  topButton: { position: 'absolute', right: 18, bottom: 24, backgroundColor: '#14532d', paddingHorizontal: 17, paddingVertical: 12, borderRadius: 24, elevation: 5 },
  topButtonText: { color: '#fff', fontWeight: '800' },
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
  grandTotalCard: { backgroundColor: '#14532d', borderRadius: 12, padding: 14, marginTop: 14 },
  grandTotalLabel: { color: '#bbf7d0', fontSize: 12, fontWeight: '700' },
  grandTotalValue: { color: '#ffffff', fontSize: 20, fontWeight: '800', marginTop: 4 },
  badgeRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 6 },
  badge: { fontSize: 10, fontWeight: '800', paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6, overflow: 'hidden', color: '#fff' },
  badgeConfirmed: { backgroundColor: '#16a34a' },
  badgePosted: { backgroundColor: '#d97706' },
  badgeNone: { backgroundColor: '#94a3b8' },
  overdueBadge: { fontSize: 10, fontWeight: '800', paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6, overflow: 'hidden', color: '#fff', backgroundColor: '#dc2626' },
  deleteButton: { backgroundColor: '#fee2e2' },
  deleteText: { color: '#b91c1c' },
  deletePrimary: { backgroundColor: '#b91c1c' },
  correctionNote: { fontSize: 10, color: '#94a3b8', marginTop: 6, lineHeight: 14 },
  modalOverlay: { flex: 1, backgroundColor: 'rgba(15, 23, 42, 0.6)', justifyContent: 'flex-end' },
  modalWrap: { maxHeight: '92%' },
  modalCard: { backgroundColor: '#fff', borderTopLeftRadius: 18, borderTopRightRadius: 18, padding: 16, maxHeight: '100%' },
  modalTitle: { fontSize: 17, fontWeight: '800', color: '#14532d' },
  modalSub: { fontSize: 13, fontWeight: '700', color: '#111827', marginTop: 6 },
  trustLine: { fontSize: 11, color: '#166534', marginTop: 4, fontWeight: '600' },
  modalInput: { borderWidth: 1, borderColor: '#cbd5e1', borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, fontSize: 15, color: '#111827', backgroundColor: '#fff' },
  modalMultiline: { minHeight: 70, textAlignVertical: 'top', marginTop: 8 },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  chip: { borderWidth: 1, borderColor: '#16a34a', borderRadius: 16, paddingHorizontal: 10, paddingVertical: 6 },
  chipOn: { backgroundColor: '#16a34a' },
  chipText: { fontSize: 12, color: '#166534', fontWeight: '600' },
  chipTextOn: { color: '#fff' },
  previewBox: { backgroundColor: '#fffbeb', borderWidth: 1, borderColor: '#fcd34d', borderRadius: 10, padding: 10, marginTop: 12 },
  previewText: { fontSize: 12, color: '#92400e', fontWeight: '700', lineHeight: 18, marginTop: 2 },
  entryRow: { borderWidth: 1, borderColor: '#e2e8f0', borderRadius: 10, padding: 10, marginTop: 8 },
  entryRowOn: { borderColor: '#dc2626', backgroundColor: '#fef2f2' },
  entryTitle: { fontSize: 13, fontWeight: '700', color: '#111827' },
  entryDeleteButton: { alignSelf: 'flex-end', marginTop: 7, backgroundColor: '#fee2e2', borderRadius: 7, paddingHorizontal: 10, paddingVertical: 7 },
  entryDeleteText: { color: '#b91c1c', fontSize: 10, fontWeight: '800' },
});
