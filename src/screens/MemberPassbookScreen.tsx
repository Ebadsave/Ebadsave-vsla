import { cur } from '../utils/currency';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator, Alert, BackHandler, Linking, RefreshControl, SafeAreaView, ScrollView,
  StyleSheet, Text, TouchableOpacity, View, useWindowDimensions,
} from 'react-native';
import {
  CloudflareApiError, getMyRemotePassbook, signOutMemberSession,
  type RemoteMemberPassbook, type RemotePassbookTransaction,
} from '../services/cloudflareApi';
import { DATA_STORAGE_NOTICE } from '../config/legal';
import { useFocusEffect } from '@react-navigation/native';

type Props = { navigation: any };

// Support contact (hard-coded on purpose).
const SUPPORT_PHONE_DISPLAY = '+256 702 99 7315';
const SUPPORT_PHONE_DIGITS = '256702997315';

function money(amount: number) {
  const value = Number.isFinite(amount) ? amount : 0;
  return `${cur()} ${value.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
}

/** The server stores the sync time in UTC without a zone mark; show it in phone time. */
function lastSyncLabel(value: string | null | undefined) {
  if (!value) return 'Not available';
  const date = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(value) ? value : `${value.replace(' ', 'T')}Z`);
  if (Number.isNaN(date.getTime())) return value;
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(date.getDate())}-${two(date.getMonth() + 1)}-${date.getFullYear()} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** All dates in the passbook are shown as DD-MM-YYYY (day, month, year). */
function dateLabel(value: string | null | undefined) {
  if (!value) return 'Not recorded';
  const match = value.slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return value.slice(0, 10);
  return `${match[3]}-${match[2]}-${match[1]}`;
}

/** Whole days a loan is past its due date (0 or less = not overdue yet).
 * Uses the phone's local calendar day. */
function daysOverdue(dueIso: string | null | undefined) {
  const match = dueIso ? dueIso.slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/) : null;
  if (!match) return 0;
  const now = new Date();
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const due = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Math.floor((today - due) / 86400000);
}

function contactSupport() {
  Alert.alert('Contact support', SUPPORT_PHONE_DISPLAY, [
    { text: 'Call', onPress: () => { void Linking.openURL(`tel:+${SUPPORT_PHONE_DIGITS}`); } },
    {
      text: 'WhatsApp',
      onPress: () => {
        Linking.openURL(`whatsapp://send?phone=${SUPPORT_PHONE_DIGITS}`).catch(() => {
          void Linking.openURL(`https://wa.me/${SUPPORT_PHONE_DIGITS}`);
        });
      },
    },
    { text: 'Cancel', style: 'cancel' },
  ]);
}

// Internal reference added by Historical Migration, e.g. "HIST-MIG-4-4-281".
const INTERNAL_REF = /\s*[—–-]\s*HIST-MIG-[\w-]+\s*$/i;

function transactionLabel(item: RemotePassbookTransaction) {
  const raw = item.description?.trim() || item.transactionType.replace(/_/g, ' ');
  return raw.replace(INTERNAL_REF, '').trim() || raw;
}

// Transactions are grouped by their type name, as synced by the group
// administrator. Only this member's own rows ever reach this screen.
function isSavings(item: RemotePassbookTransaction) {
  return /saving/i.test(item.transactionType);
}
function isRepayment(item: RemotePassbookTransaction) {
  return /repay/i.test(item.transactionType);
}
/** One row per member written by the administrator's sync: shares, profit per
 * share and the member's profit. It is a calculation, not a payment. */
function isProfitSummary(item: RemotePassbookTransaction) {
  return item.transactionType === 'profit_summary';
}
type ProfitSummary = {
  shares: number; totalShares: number; profitPerShare: number;
  profit: number; savings: number; payable: boolean; shareOutDate: string | null;
  loanDue: number; finesDue: number;
};
function parseProfitSummary(item: RemotePassbookTransaction | undefined): ProfitSummary | null {
  if (!item) return null;
  try {
    const raw = JSON.parse(item.description ?? '{}') as Record<string, unknown>;
    const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
    return {
      shares: num(raw.sh), totalShares: num(raw.ts), profitPerShare: num(raw.pps),
      profit: num(raw.p), savings: num(raw.sv), payable: raw.pay === 1,
      shareOutDate: typeof raw.d === 'string' ? raw.d : null,
      loanDue: num(raw.ln), finesDue: num(raw.fn),
    };
  } catch {
    return null;
  }
}
function isProfitShare(item: RemotePassbookTransaction) {
  return (
    !isProfitSummary(item) &&
    /(share|profit|dividend)/i.test(item.transactionType) &&
    !/(repay|loan)/i.test(item.transactionType)
  );
}
/** A loan that was issued (or brought forward from the old book) is money the
 * member OWES. It is not something the member paid in a meeting. */
function isLoanIssued(item: RemotePassbookTransaction) {
  return /loan[_\s-]*(issued|disburse)/i.test(item.transactionType);
}
function sumOf(items: RemotePassbookTransaction[]) {
  return items.reduce(
    (total, item) => total + (Number.isFinite(item.amountUgx) ? item.amountUgx : 0),
    0,
  );
}

/** Reads the figures that Historical Migration writes into the loan description:
 * "Current / Balance Loan: UGX 330715. Original Previous Loan INCLUDING INTEREST: UGX 412000.
 *  Amount Paid: UGX 81285. Due: 12-12-2026." */
function parseBroughtForwardLoan(item: RemotePassbookTransaction) {
  const text = item.description ?? '';
  const number = (label: RegExp) => {
    const match = text.match(label);
    return match ? Number(match[1].replace(/,/g, '')) : null;
  };
  const dueMatch = text.match(/Due:\s*(\d{1,2})-(\d{1,2})-(\d{4})/i);
  const dueIso = dueMatch
    ? `${dueMatch[3]}-${dueMatch[2].padStart(2, '0')}-${dueMatch[1].padStart(2, '0')}`
    : null;
  return {
    original: number(/INCLUDING INTEREST:\s*[A-Za-z]*\s*([\d,]+(?:\.\d+)?)/i),
    alreadyPaid: number(/Amount Paid:\s*[A-Za-z]*\s*([\d,]+(?:\.\d+)?)/i),
    dueIso,
  };
}

function TransactionList({
  items,
  emptyText,
}: {
  items: RemotePassbookTransaction[];
  emptyText: string;
}) {
  return (
    <View style={styles.historyCard}>
      {items.length === 0 ? (
        <Text style={styles.empty}>{emptyText}</Text>
      ) : (
        items.map((item, index) => (
          <View
            key={`${item.transactionId}-${index}`}
            style={[styles.transaction, index > 0 && styles.transactionBorder]}
          >
            <View style={styles.transactionText}>
              <Text style={styles.transactionTitle}>{transactionLabel(item)}</Text>
              <Text style={styles.transactionDate}>{dateLabel(item.transactionDate)}</Text>
            </View>
            <Text style={styles.transactionAmount}>{money(item.amountUgx)}</Text>
          </View>
        ))
      )}
    </View>
  );
}

function Row({ label, value, danger }: { label: string; value: string; danger?: boolean }) {
  return (
    <View style={styles.dateRow}>
      <Text style={styles.dateLabel}>{label}</Text>
      <Text style={[styles.dateValue, danger && styles.dangerText]}>{value}</Text>
    </View>
  );
}

export default function MemberPassbookScreen({ navigation }: Props) {
  const { width } = useWindowDimensions();
  const compact = width < 380;
  const horizontalPadding = width < 360 ? 12 : width < 600 ? 16 : 24;
  const [data, setData] = useState<RemoteMemberPassbook | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async (refresh = false) => {
    if (refresh) setRefreshing(true); else setLoading(true);
    try {
      const result = await getMyRemotePassbook();
      setData(result);
    } catch (error) {
      if (error instanceof CloudflareApiError && error.status === 401) {
        setData(null);
        Alert.alert('Session expired', 'Please sign in again to access your remote passbook.');
        navigation.replace('MemberPassbookLogin');
      } else {
        Alert.alert('Passbook unavailable', error instanceof Error ? error.message : 'Could not load your remote passbook.');
        if (!refresh) setData(null);
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [navigation]);

  useEffect(() => { void load(); }, [load]);

  // Back always works: previous screen, or Welcome when there is none.
  const goBack = useCallback(() => {
    if (navigation.canGoBack()) navigation.goBack();
    else navigation.replace('Welcome');
  }, [navigation]);
  useFocusEffect(useCallback(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => { goBack(); return true; });
    return () => subscription.remove();
  }, [goBack]));

  const signOut = async () => {
    try {
      await signOutMemberSession();
    } catch {
      // The local token is cleared by signOutMemberSession even if the network is unavailable.
    }
    navigation.replace('MemberPassbookLogin');
  };

  const sections = useMemo(() => {
    const everything = data?.transactions ?? [];
    const profitSummary = parseProfitSummary(everything.find(isProfitSummary));
    // The summary row is a calculation; it never appears in payment lists.
    const all = everything.filter((item) => !isProfitSummary(item));
    const savings = all.filter(isSavings);
    const repayments = all.filter(isRepayment);
    const profitShare = all.filter(isProfitShare);
    const loansIssued = all.filter(isLoanIssued);
    // "Everything I paid" lists only money the member actually paid.
    const paid = all.filter((item) => !isLoanIssued(item) && !/payout|retained|written_off/i.test(item.transactionType) && !/written off/i.test(item.description ?? ''));
    // The newest loan row carries the old-book figures and due date.
    const broughtForward = loansIssued.length ? parseBroughtForwardLoan(loansIssued[0]) : null;
    return {
      all,
      paid,
      savings,
      repayments,
      profitShare,
      loansIssued,
      broughtForward,
      profitSummary,
      totalRepaid: sumOf(repayments),
    };
  }, [data]);

  if (loading && !data) {
    return <SafeAreaView style={styles.center}><ActivityIndicator size="large" color="#16a34a" /><Text style={styles.loadingText}>Loading your remote passbook…</Text><TouchableOpacity style={styles.loadingBack} onPress={goBack}><Text style={styles.backText}>‹ Back</Text></TouchableOpacity></SafeAreaView>;
  }
  if (!data) {
    return <SafeAreaView style={styles.center}>
      <Text style={styles.errorTitle}>Remote passbook could not be loaded</Text>
      <TouchableOpacity style={styles.primaryButton} onPress={() => void load()}><Text style={styles.primaryText}>Try again</Text></TouchableOpacity>
      <TouchableOpacity onPress={() => void signOut()}><Text style={styles.backText}>Sign out</Text></TouchableOpacity>
      <TouchableOpacity style={styles.loadingBack} onPress={goBack}><Text style={styles.backText}>‹ Back</Text></TouchableOpacity>
    </SafeAreaView>;
  }

  const group = data.groupSummary ?? null;
  // Use the synced due date; for passbooks synced before the fix, fall back to the
  // due date written in the brought-forward loan entry.
  const dueDate = data.loanDueDate || (data.loanBalanceUgx > 0 ? sections.broughtForward?.dueIso ?? null : null);
  // Overdue flag: an unpaid balance and a due date that is already in the past.
  const overdueDays = data.loanBalanceUgx > 0 ? daysOverdue(dueDate) : 0;
  const isOverdue = overdueDays > 0;

  return (
    <SafeAreaView style={styles.safe}>
      <ScrollView contentContainerStyle={[styles.content, { paddingHorizontal: horizontalPadding }]} refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void load(true)} tintColor="#16a34a" />}>
        <View style={[styles.header, { paddingHorizontal: horizontalPadding, paddingTop: compact ? 16 : 22, paddingBottom: compact ? 18 : 25 }]}>
          <View style={styles.headerTop}>
            <TouchableOpacity onPress={goBack} accessibilityRole="button" hitSlop={12}><Text style={styles.signOut}>‹ Back</Text></TouchableOpacity>
            <Text style={styles.brand}>Ebadsave VSLA</Text>
            <TouchableOpacity onPress={() => void signOut()}><Text style={styles.signOut}>Sign out</Text></TouchableOpacity>
          </View>
          <Text style={styles.tagline}>My remote personal passbook</Text>
          <Text adjustsFontSizeToFit numberOfLines={2} minimumFontScale={0.72} style={[styles.memberName, compact && styles.memberNameCompact]}>{data.memberName}</Text>
          <Text style={styles.memberMeta}>Member No. {data.memberNumber}</Text>
          {group ? <Text style={styles.memberMeta}>{group.groupName}</Text> : null}
        </View>

        <Text style={{ color: '#0f172a', fontSize: 14, fontWeight: '900', textAlign: 'center', paddingVertical: 8 }}>
          Last updated: {lastSyncLabel(data.updatedAt)}
        </Text>
        <Text style={[styles.sectionTitle, compact && styles.sectionTitleCompact]}>My financial summary</Text>
        <View style={[styles.amountCard, compact && styles.compactCard]}>
          <Text style={styles.cardLabel}>My Total Savings</Text>
          <Text style={[styles.cardValue, { color: '#166534' }]}>{money(data.totalSavingsUgx)}</Text>
        </View>
        <View style={[styles.amountCard, compact && styles.compactCard]}>
          <Text style={styles.cardLabel}>My Profit (at last update)</Text>
          <Text style={[styles.cardValue, { color: '#166534' }]}>{sections.profitSummary ? money(sections.profitSummary.profit) : 'Not synced yet'}</Text>
        </View>
        <View style={[styles.datesCard, compact && styles.compactCard]}>
          <Text style={styles.sectionTitleInside}>My profit per share</Text>
          {sections.profitSummary ? (
            <>
              <Row label="My shares" value={sections.profitSummary.shares.toLocaleString()} />
              <Row label="Group total shares" value={sections.profitSummary.totalShares.toLocaleString()} />
              <Row label="Profit per share" value={money(sections.profitSummary.profitPerShare)} />
              <Row
                label={sections.profitSummary.payable ? 'Allocated profit (eligible for share-out)' : 'Allocated profit (locked)'}
                value={money(sections.profitSummary.profit)}
              />
              <Row label="My savings + profit" value={money(sections.profitSummary.savings + sections.profitSummary.profit)} />
              <Row label="Less unpaid loan" value={money(sections.profitSummary.loanDue)} />
              <Row label="Less unpaid fines" value={money(sections.profitSummary.finesDue)} />
              <Row
                label="I should take"
                value={money(Math.max(0, sections.profitSummary.savings + sections.profitSummary.profit - sections.profitSummary.loanDue - sections.profitSummary.finesDue))}
              />
              <Text style={styles.updated}>
                {sections.profitSummary.payable
                  ? 'Share-out date reached. This is an allocation, not proof of payment. Actual payout must be recorded separately.'
                  : sections.profitSummary.shareOutDate
                    ? `Profit is allocated to you but locked until share-out day (${dateLabel(sections.profitSummary.shareOutDate)}). No early withdrawal is allowed.`
                    : 'Profit is allocated to you but locked. The group must set a share-out date before payout eligibility begins.'}
              </Text>
            </>
          ) : (
            <Text style={styles.empty}>Profit per share has not been synced by the administrator yet.</Text>
          )}
        </View>
        <View style={[styles.amountCard, compact && styles.compactCard, isOverdue && styles.overdueCard]}>
          <Text style={styles.cardLabel}>My Unpaid Loan Balance</Text>
          <Text style={[styles.cardValue, { color: '#b91c1c' }]}>{money(data.loanBalanceUgx)}</Text>
          {isOverdue ? (
            <View style={styles.overdueBadge}>
              <Text style={styles.overdueBadgeText}>
                OVERDUE · {overdueDays} {overdueDays === 1 ? 'day' : 'days'} past due date ({dateLabel(dueDate)})
              </Text>
            </View>
          ) : null}
        </View>
        <View style={[styles.amountCard, compact && styles.compactCard]}>
          <Text style={styles.cardLabel}>My Loan Repayments Made (in the app)</Text>
          <Text style={[styles.cardValue, { color: '#0f172a' }]}>{money(sections.totalRepaid)}</Text>
        </View>

        <View style={[styles.datesCard, compact && styles.compactCard]}>
          <Text style={styles.sectionTitleInside}>My loan</Text>
          <Row label="Loan due date" value={dateLabel(dueDate)} danger={isOverdue} />
          {isOverdue ? (
            <Row label="Status" value={`OVERDUE by ${overdueDays} ${overdueDays === 1 ? 'day' : 'days'}`} danger />
          ) : null}
          {sections.broughtForward?.original != null ? (
            <Row label="Loan from the old book (with interest)" value={money(sections.broughtForward.original)} />
          ) : null}
          {sections.broughtForward?.alreadyPaid != null ? (
            <Row label="Already paid before the app" value={money(sections.broughtForward.alreadyPaid)} />
          ) : null}
        </View>

        <Text style={[styles.sectionTitle, compact && styles.sectionTitleCompact]}>My savings history</Text>
        <TransactionList items={sections.savings} emptyText="No savings have been synced yet." />

        <Text style={[styles.sectionTitle, compact && styles.sectionTitleCompact]}>My loan repayments</Text>
        <TransactionList items={sections.repayments} emptyText="No loan repayments have been synced yet." />

        <Text style={[styles.sectionTitle, compact && styles.sectionTitleCompact]}>My profit / share-out</Text>
        <TransactionList items={sections.profitShare} emptyText="No profit or share-out has been synced yet." />

        <Text style={[styles.sectionTitle, compact && styles.sectionTitleCompact]}>Everything I paid in meetings</Text>
        <TransactionList items={sections.paid} emptyText="No remote transactions have been synced yet." />

        <Text style={[styles.sectionTitle, compact && styles.sectionTitleCompact]}>Group totals</Text>
        {group ? (
          <View style={[styles.datesCard, compact && styles.compactCard]}>
            <Text style={styles.sectionTitleInside}>
              {group.groupName} · {group.reportingPeriod}
            </Text>
            <Row label="Total group savings" value={money(group.totalSavingsUgx)} />
            <Row label="Money available in the group box (loan fund)" value={money(group.availableLoanFundUgx)} />
            <Row label="Loans currently out" value={money(group.outstandingLoansUgx)} />
            <Row label="Insurance fund" value={money(group.insuranceFundUgx)} />
            <Row label="Fines fund" value={money(group.finesFundUgx)} />
            <Row label="Group expenditure" value={money(group.totalExpenditureUgx)} />
            <Row label="Registered members" value={String(group.registeredMembers)} />
            <Row label="Active members" value={String(group.activeMembers)} />
            <Text style={styles.updated}>Group figures updated: {dateLabel(group.updatedAt)}</Text>
          </View>
        ) : (
          <View style={styles.historyCard}>
            <Text style={styles.empty}>Group totals have not been synced by the administrator yet.</Text>
          </View>
        )}

        <Text style={styles.footerNote}>
          {DATA_STORAGE_NOTICE} Contact support:{' '}
          <Text style={styles.phoneLink} onPress={contactSupport} accessibilityRole="link">{SUPPORT_PHONE_DISPLAY}</Text>
        </Text>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#f8fafc' }, content: { paddingBottom: 20, width: '100%', maxWidth: 760, alignSelf: 'center' },
  center: { flex: 1, backgroundColor: '#f8fafc', alignItems: 'center', justifyContent: 'center', padding: 24 },
  loadingText: { color: '#475569', marginTop: 12 }, errorTitle: { color: '#0f172a', fontSize: 19, fontWeight: '800', marginBottom: 18, textAlign: 'center' },
  header: { backgroundColor: '#16a34a', paddingHorizontal: 22, paddingTop: 22, paddingBottom: 25, borderBottomLeftRadius: 24, borderBottomRightRadius: 24 },
  headerTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }, brand: { color: '#fff', fontSize: 21, fontWeight: '900' }, signOut: { color: '#fff', fontWeight: '800', textDecorationLine: 'underline' },
  tagline: { color: '#dcfce7', marginTop: 4, fontSize: 13 }, memberName: { color: '#fff', fontSize: 22, fontWeight: '900', marginTop: 14, flexShrink: 1 }, memberNameCompact: { fontSize: 18, marginTop: 10 }, memberMeta: { color: '#f0fdf4', marginTop: 5, fontSize: 13 },
  sectionTitle: { color: '#0f172a', fontSize: 17, fontWeight: '900', marginTop: 18, marginBottom: 8 }, sectionTitleCompact: { fontSize: 15, marginTop: 14, marginBottom: 6 },
  amountCard: { backgroundColor: '#fff', marginBottom: 7, padding: 12, borderRadius: 15, borderWidth: 1, borderColor: '#e2e8f0' }, cardLabel: { color: '#64748b', fontSize: 12, fontWeight: '700' }, cardValue: { fontSize: 19, fontWeight: '900', marginTop: 6 },
  overdueCard: { borderColor: '#b91c1c', borderWidth: 2, backgroundColor: '#fef2f2' },
  overdueBadge: { alignSelf: 'flex-start', backgroundColor: '#b91c1c', borderRadius: 8, paddingHorizontal: 10, paddingVertical: 5, marginTop: 8 },
  overdueBadgeText: { color: '#fff', fontSize: 11, fontWeight: '900' },
  dangerText: { color: '#b91c1c' },
  datesCard: { backgroundColor: '#fff', marginTop: 7, paddingHorizontal: 12, paddingBottom: 8, borderRadius: 15, borderWidth: 1, borderColor: '#e2e8f0' }, sectionTitleInside: { color: '#0f172a', fontSize: 14, fontWeight: '900', marginTop: 16, marginBottom: 10 }, dateRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 9, gap: 8 }, dateLabel: { color: '#64748b', fontSize: 12, flexShrink: 1 }, dateValue: { color: '#0f172a', fontSize: 12, fontWeight: '800' },
  historyCard: { backgroundColor: '#fff', borderRadius: 15, borderWidth: 1, borderColor: '#e2e8f0', paddingHorizontal: 14 }, transaction: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 10, gap: 8 }, transactionBorder: { borderTopWidth: 1, borderTopColor: '#e2e8f0' }, transactionText: { flex: 1 }, transactionTitle: { color: '#0f172a', fontSize: 12, fontWeight: '800' }, transactionDate: { color: '#64748b', fontSize: 11, marginTop: 4 }, transactionAmount: { color: '#166534', fontWeight: '900', fontSize: 12 }, empty: { color: '#64748b', textAlign: 'center', paddingVertical: 22 },
  footerNote: { color: '#64748b', textAlign: 'center', fontSize: 10, marginHorizontal: 8, marginTop: 18, lineHeight: 16 }, updated: { color: '#94a3b8', textAlign: 'center', fontSize: 10, marginTop: 7 },
  phoneLink: { color: '#166534', fontWeight: '900', textDecorationLine: 'underline' },
  compactCard: { padding: 10, marginBottom: 6 }, loadingBack: { paddingVertical: 14, paddingHorizontal: 20, marginTop: 8 }, primaryButton: { backgroundColor: '#16a34a', paddingVertical: 13, paddingHorizontal: 28, borderRadius: 12, marginBottom: 18 }, primaryText: { color: '#fff', fontWeight: '800' }, backText: { color: '#166534', fontWeight: '700' },
});

