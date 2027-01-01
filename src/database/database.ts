import { genderCode, youthCode } from '../utils/demographics';
import { normalizePhone, phoneExample, phoneLocalExample } from '../utils/phone';
import { cur, setActiveCurrency, normalizeCurrency, currencyForCountry, DEFAULT_CURRENCY } from '../utils/currency';
import { cloudflareRequest } from '../services/cloudflareApi';
import { CLOUDFLARE_ENDPOINTS } from '../config/cloudflare';
import * as SQLite from 'expo-sqlite';
import * as FileSystem from 'expo-file-system/legacy';
import * as Crypto from 'expo-crypto';
import { guardDatabase, unguarded } from '../subscription/readOnlyGuard';
import { exportBillingRows, importBillingRows } from '../subscription/billingRecord';
function generateLocalId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

export type GroupRecord = {
  id: number;
  group_number: number;
  group_name: string;
  district: string;
  country: string;
  currency: string;
  status: string;
  created_at: string;
  last_activity_at: string;
  /** Legacy local column retained for existing database compatibility. */
  firebase_registration_id?: string | null;
  cloudflare_group_id?: string | null;
  onboarding_mode?: 'new' | 'existing';
  onboarding_locked?: number;
  onboarding_locked_at?: string | null;
};

export type MemberRecord = {
  id: number;
  group_id: number;
  member_number: string;
  full_name: string;
  gender: string;
  age: number;
  phone: string | null;
  cell: string;
  district: string;
  photo_uri: string | null;
  role: string;
  is_super_user: number;
  assigned_roles: string;
  status: string;
  created_at: string;
};

export type NextOfKinRecord = {
  id: number;
  member_id: number;
  slot: number;
  name: string | null;
  phone: string | null;
  gender: string | null;
  benefit_received: number;
  locked: number;
  created_at: string;
  updated_at: string;
};

export type GroupRuleRecord = {
  id: number;
  group_id: number;
  article_number: number;
  title: string;
  content: string;
  effective_days: number;
  updated_at: string;
};

export type VSLASetupRuleRecord = {
  id: number;
  group_id: number;
  share_value: number;
  minimum_shares_per_meeting: number;
  maximum_shares_per_meeting: number;
  maximum_loan_multiple: number;
  loan_interest_percentage: number;
  loan_interest_method: LoanInterestMethod;
  loan_repayment_amount_mode: LoanRepaymentAmountMode;
  loan_repayment_period_mode: LoanRepaymentPeriodMode;
  loan_interest_calculator: LoanInterestCalculator;
  loan_interest_period: string;
  maximum_loan_repayment_period: number;
  social_fund_contribution: number;
  insurance_contribution_amount: number;
  insurance_repayment_period_months: number;
  insurance_replenishment_amount: number;
  absence_fine: number;
  late_fine: number;
  non_saving_fine: number;
  non_loan_repayment_fine: number;
  non_insurance_contribution: number;
  allow_social_fund_for_loans: number;
  allow_external_fund_for_loans: number;
  allow_fines_for_loans: number;
  allow_other_income_for_loans: number;
  meeting_frequency: string;
  meeting_start_date: string | null;
  cycle_duration_months: number;
  leadership_term_months: number;
  share_out_enabled: number; // Legacy field retained for compatibility; no longer controlled in Setup Rules.
  share_out_date: string | null;
  share_out_methodology: 'by_shares' | 'equal' | 'hybrid';
  created_at: string;
  updated_at: string;
};
export async function getMemberSavings(
  groupId: number,
  memberId: number,
): Promise<number> {
  const db = await getDatabase();

  const result =
    await db.getFirstAsync<{ total: number }>(
      `SELECT COALESCE(SUM(amount), 0) AS total
       FROM financial_transactions
       WHERE group_id = ?
       AND member_id = ?
       AND account_type = 'savings'
       AND transaction_type IN ('savings_contribution', 'cycle_payout', 'cycle_retained')
       AND reversed = 0`,
      groupId,
      memberId,
    );

  // Existing groups can use a verified opening balance when their old books
  // cannot be completely reconstructed. When actual historical savings lines
  // have been imported, those lines are the source of truth and the opening
  // total is not added again.
  const opening = await db.getFirstAsync<{ amount: number }>(
    `SELECT CASE WHEN EXISTS (
       SELECT 1 FROM historical_transaction_imports
       WHERE group_id = ? AND member_id = ? AND historical_type = 'savings' AND COALESCE(is_deleted, 0) = 0
     ) THEN 0 ELSE COALESCE((
       SELECT opening_savings FROM member_opening_balances
       WHERE group_id = ? AND member_id = ? LIMIT 1
     ), 0) END AS amount`,
    groupId, memberId, groupId, memberId,
  );

  return Number(result?.total ?? 0) + Number(opening?.amount ?? 0);
}
/** Same figures as getMemberSavings(), for the whole group in two queries. */
export async function getGroupMemberSavings(groupId: number): Promise<Map<number, number>> {
  const db = await getDatabase();
  const saved = await db.getAllAsync<{ member_id: number; total: number }>(
    `SELECT member_id, COALESCE(SUM(amount), 0) AS total
     FROM financial_transactions
     WHERE group_id = ? AND member_id IS NOT NULL
       AND account_type = 'savings'
       AND transaction_type IN ('savings_contribution', 'cycle_payout', 'cycle_retained')
       AND reversed = 0
     GROUP BY member_id`,
    groupId,
  );
  const opening = await db.getAllAsync<{ member_id: number; amount: number }>(
    `SELECT o.member_id, COALESCE(o.opening_savings, 0) AS amount
     FROM member_opening_balances o
     WHERE o.group_id = ?
       AND NOT EXISTS (
         SELECT 1 FROM historical_transaction_imports h
         WHERE h.group_id = o.group_id AND h.member_id = o.member_id
           AND h.historical_type = 'savings' AND COALESCE(h.is_deleted, 0) = 0
       )`,
    groupId,
  );
  const totals = new Map<number, number>();
  for (const row of saved) totals.set(Number(row.member_id), Number(row.total) || 0);
  for (const row of opening) {
    const id = Number(row.member_id);
    totals.set(id, (totals.get(id) ?? 0) + (Number(row.amount) || 0));
  }
  return totals;
}

const EXECUTIVE_POSTS = [
  'Chairperson',
  'Vice Chair',
  'Secretary',
  'Treasurer',
  'Money Counter',
  'Key Keeper',
] as const;

function canonicalExecutivePost(role: string): string | null {
  const value = normalizeText(role).toLowerCase();

  if (!value || value === 'all' || value === 'member') {
    return null;
  }

  if (value === 'chair' || value === 'chairperson') return 'Chairperson';
  if (value === 'vice chair' || value === 'vice-chair' || value === 'vice chairperson') return 'Vice Chair';
  if (value === 'secretary') return 'Secretary';
  if (value === 'treasurer') return 'Treasurer';
  if (value === 'money counter' || value === 'money counters') return 'Money Counter';
  if (value === 'key keeper' || value === 'key keepers') return 'Key Keeper';

  return normalizeText(role);
}

export async function getOccupiedExecutivePosts(
  groupId: number,
  excludeMemberId?: number,
): Promise<Record<string, number>> {
  const db = await getDatabase();

  const members = await db.getAllAsync<{
    id: number;
    assigned_roles: string | null;
  }>(
    `SELECT id, assigned_roles
     FROM members
     WHERE group_id = ?
     AND status = 'active'
     AND id != COALESCE(?, -1)`,
    groupId,
    excludeMemberId ?? null,
  );

  const occupied: Record<string, number> = {};

  for (const member of members) {
    for (const rawRole of (member.assigned_roles || '').split(',')) {
      const post = canonicalExecutivePost(rawRole);
      if (post && EXECUTIVE_POSTS.includes(post as (typeof EXECUTIVE_POSTS)[number])) {
        occupied[post] = member.id;
      }
    }
  }

  return occupied;
}

// Members added since the app started: their post and PIN can be saved even while read-only.
const justAddedMembers = new Set<number>();

export async function updateMemberRoles(
  memberId: number,
  isSuperUser: boolean,
  assignedRoles: string[],
): Promise<void> {
  let db = await getDatabase();
  if (justAddedMembers.has(memberId)) db = unguarded(db);

  const cleanRoles = Array.from(
    new Set(
      (assignedRoles ?? [])
        .map((role) => canonicalExecutivePost(role))
        .filter((role): role is string => Boolean(role)),
    ),
  );

  if (isSuperUser && !cleanRoles.includes('Chairperson')) {
    cleanRoles.unshift('Chairperson');
  }

  const member =
    await db.getFirstAsync<{
      id: number;
      group_id: number;
      status: string;
    }>(
      `SELECT id, group_id, status
       FROM members
       WHERE id = ?
       LIMIT 1`,
      memberId,
    );

  if (!member) {
    throw new Error('Member not found.');
  }

  if (member.status !== 'active') {
    throw new Error(
      'Only an active member can be assigned an executive role.',
    );
  }

  /* Every executive post belongs to one member only. */
  const occupied = await getOccupiedExecutivePosts(
    member.group_id,
    memberId,
  );

  const alreadyAssignedElsewhere = cleanRoles.find(
    (post) => occupied[post] !== undefined,
  );

  if (alreadyAssignedElsewhere) {
    throw new Error(
      `${alreadyAssignedElsewhere} is already assigned to another member.`,
    );
  }

  const role = cleanRoles.length > 0
    ? 'executive'
    : 'member';

  await db.runAsync(
    `UPDATE members
     SET role = ?,
         is_super_user = ?,
         assigned_roles = ?
     WHERE id = ?`,
    role,
    isSuperUser ? 1 : 0,
    cleanRoles.join(','),
    memberId,
  );
}

export type VSLASetupRuleUpdates = {
  shareValue?: number;
  minimumSharesPerMeeting?: number;
  maximumSharesPerMeeting?: number;
  maximumLoanMultiple?: number;
  loanInterestPercentage?: number;
  loanInterestMethod?: LoanInterestMethod;
  loanRepaymentAmountMode?: LoanRepaymentAmountMode;
  loanRepaymentPeriodMode?: LoanRepaymentPeriodMode;
  loanInterestCalculator?: LoanInterestCalculator;
  loanInterestPeriod?: string;
  maximumLoanRepaymentPeriod?: number;
  socialFundContribution?: number;
  insuranceContributionAmount?: number;
  insuranceRepaymentPeriodMonths?: number;
  insuranceReplenishmentAmount?: number;
  absenceFine?: number;
  lateFine?: number;
  nonSavingFine?: number;
  nonLoanRepaymentFine?: number;
  nonInsuranceContribution?: number;
  allowSocialFundForLoans?: boolean | number;
  allowExternalFundForLoans?: boolean | number;
  allowFinesForLoans?: boolean | number;
  allowOtherIncomeForLoans?: boolean | number;
  meetingFrequency?: string;
  meetingStartDate?: string | null;
  cycleDurationMonths?: number;
  leadershipTermMonths?: number;
  shareOutDate?: string | null;
  shareOutMethodology?: 'by_shares' | 'equal' | 'hybrid';
};
export type SyncQueueRecord = {
  id: number;
  collection_name: string;
  record_id: string;
  data_json: string;
  synced: number;
  created_at: string;
};

/* ============================================================
   FINANCIAL TYPES
   ============================================================ */

export type FinancialAccountType =
  | 'savings'
  | 'loan_fund'
  | 'loan_repayment'
  | 'social_fund'
  | 'fines'
  | 'external_fund'
  | 'expenditure_fund'
  | 'insurance_fund';

export type FinancialAccountRecord = {
  id: number;
  group_id: number;
  account_type: FinancialAccountType;
  balance: number;
  created_at: string;
  updated_at: string;
};

export type FinancialTransactionRecord = {
  id: number;
  group_id: number;
  account_type: FinancialAccountType;
  amount: number;
  reason: string;
  member_id: number | null;
  meeting_id: number | null;
  collection_id?: number | null;
  transaction_type: string;
  reversed_transaction_id?: number | null;
  reversed?: number;
  repayment_principal?: number;
  repayment_interest?: number;
  created_at: string;
};

export type FinancialSummary = {
  savings: number;
  loanFund: number;
  loanRepayment: number;
  socialFund: number;
  fines: number;
  externalFund: number;
  expenditureFund: number;
  insuranceFund: number;
  fundBalance: number;
};

export type MeetingTransactionSummary = {
  savings: number;
  fines: number;
  loanRepayment: number;
  socialFund: number;
  externalFund: number;
  externalRepaid: number;
  otherIncome: number;
  directLoanFundIncome: number;
  loanDisbursement: number;
  loanFundCollections: number;
  totalCollected: number;
  miscellaneousExpense: number;
  loanFund: number;
  insuranceFund: number;
  transactionCount: number;
};

export type FinancialCollectionRecord = {
  id: number;
  group_id: number;
  meeting_id: number | null;
  member_id: number | null;
  total_amount: number;
  status: string;
  confirmation_code: string;
  created_at: string;
  confirmed_at: string | null;
};

export type FinancialCollectionItem = {
  id: number;
  collection_id: number;
  account_type: FinancialAccountType;
  amount: number;
  reason: string;
  transaction_id: number | null;
};

export type FinancialCollectionCorrectionRecord = {
  id: number;
  group_id: number;
  meeting_id: number;
  collection_id: number;
  collection_item_id: number;
  original_transaction_id: number;
  replacement_transaction_id: number | null;
  original_amount: number;
  corrected_amount: number;
  editor_member_id: number;
  reason: string;
  corrected_at: string;
};

export type MemberPassbookRecord = {
  id: number;
  group_id: number;
  member_id: number;
  meeting_id: number | null;
  transaction_id: number | null;
  entry_type: string;
  amount: number;
  balance_after: number;
  description: string;
  created_at: string;
};

export type MemberStatementRecord = {
  id: number;
  meeting_id: number;
  member_id: number;
  individual_total_savings: number;
  individual_loan_balance: number;
  individual_loan_due_date: string | null;
  created_at: string;
};

export type ReceiptRecord = {
  id: number;
  group_id: number;
  member_id: number | null;
  meeting_id: number | null;
  collection_id: number | null;
  transaction_id: number | null;
  receipt_number: string;
  amount: number;
  description: string;
  created_at: string;
};

/* ============================================================
   MEETING TYPES
   ============================================================ */

export type GroupMeetingRecord = {
  id: number;
  group_id: number;
  meeting_number: number;
  cycle_number: number;
  meeting_date: string;
  opened_at: string | null;
  closed_at: string | null;
  status: string;
  created_at: string;
  summary_approved: number;
  summary_approved_by: number | null;
  summary_approved_at: string | null;
  previous_meeting_reviewed: number;
  previous_meeting_editable: number;
  loan_fund_at_start: number;
  insurance_fund_at_start: number;
};

export type MeetingSummaryRecord = {
  meeting_id: number;
  meeting_number: number;
  cycle_number: number;
  meeting_date: string;
  opened_at: string | null;
  closed_at: string | null;
  status: string;
  total_savings: number;
  loan_fund: number;
  group_fund: number;
  insurance_fund: number;
  summary_approved: number;
  previous_meeting_editable?: number;
  cash_at_hand?: number | null;
  cash_expected?: number | null;
  cash_balanced?: number;
  reconciliation_note?: string;
};

export type MeetingAuditRecord = {
  id: number;
  group_id: number;
  cycle_number: number;
  meeting_id: number;
  meeting_number: number;
  action: string;
  actor_member_id: number | null;
  details: string;
  created_at: string;
};

/* ============================================================
   DATABASE CONSTANTS
   ============================================================ */

const dbPromise = SQLite.openDatabaseAsync(
  'ebadsave_vsla.db',
);

const TEST_GROUP_START = 2000;
const TEST_GROUP_END = 2009;
const GROUP_START = 2010;
const GROUP_END = 9090;

const now = (): string =>
  new Date().toISOString();

const normalizeText = (
  value: string | null | undefined,
): string => {
  return (value ?? '').trim();
};

/* ============================================================
   PASSCODE
   ============================================================ */

const isValidPasscode = (
  code: string,
): boolean => {
  return /^[0-9]{6,12}$/.test(code);
};

async function hashPasscode(
  passcode: string,
  salt: string,
): Promise<string> {
  return Crypto.digestStringAsync(
    Crypto.CryptoDigestAlgorithm.SHA256,
    `${salt}:${passcode}`,
  );
}

/* ============================================================
   GROUP NUMBER HELPERS
   ============================================================ */

function parseGroupNumber(
  value: number | string | null | undefined,
): number {
  if (typeof value === 'number') {
    return value;
  }

  const text = normalizeText(value);

  const match = text.match(
    /KYA\s*(\d{4})/i,
  );

  if (match) {
    return Number(match[1]);
  }

  const numeric = Number(text);

  return Number.isFinite(numeric)
    ? numeric
    : 0;
}

const GROUP_SELECT = `
  SELECT
    id,
    CAST(
      CASE
        WHEN UPPER(CAST(group_number AS TEXT)) LIKE 'KYA%'
        THEN REPLACE(
          UPPER(CAST(group_number AS TEXT)),
          'KYA',
          ''
        )
        ELSE CAST(group_number AS TEXT)
      END
      AS INTEGER
    ) AS group_number,
    group_name,
    district,
    country,
    status,
    created_at,
    last_activity_at,
    back4app_registration_id
  FROM groups
`;

/* ============================================================
   FINANCIAL HELPERS
   ============================================================ */

const FINANCIAL_ACCOUNT_TYPES: FinancialAccountType[] = [
  'savings',
  'loan_fund',
  'loan_repayment',
  'social_fund',
  'fines',
  'external_fund',
  'expenditure_fund',
  'insurance_fund',
];

function isFinancialAccountType(
  value: string,
): value is FinancialAccountType {
  return FINANCIAL_ACCOUNT_TYPES.includes(
    value as FinancialAccountType,
  );
}

export type TotalFundBreakdown = {
  previousBox: number;
  cashInBox: number;
  loanFund: number;
  loansOut: number;
  totalFund: number;
  hasPreviousBoxCount: boolean;
};

/**
 * Canonical group fund formula used by Home and Financial Summary.
 *
 * Cash in Box = physical cash, including funds the group has chosen to keep
 * separate, less loan principal issued and expenditure.
 * Loan Fund = the portion eligible for lending under the group's Setup Rules;
 * collected loan interest is profit and is excluded from returned principal.
 * Total Fund = Cash in Box + outstanding loans (principal + interest).
 * Insurance is deliberately excluded.
 */
/* Heavy totals are remembered until something is written to the database, so
   moving between screens does not add up every member's loan again. */
const resultCache = new Map<string, { db: unknown; version: string; value: unknown }>();

async function dataVersion(db: SQLite.SQLiteDatabase): Promise<string> {
  const row = await db.getFirstAsync<{ n: number; v: number }>(
    'SELECT total_changes() AS n, (SELECT data_version FROM pragma_data_version) AS v',
  );
  return `${row?.n}:${row?.v}`;
}

async function cachedUntilWrite<T>(
  key: string,
  prepare: (db: SQLite.SQLiteDatabase) => Promise<void>,
  compute: () => Promise<T>,
): Promise<T> {
  const db = await getDatabase();
  // getDatabase() hands out a new guard wrapper each time; compare the real handle.
  const handle = await databaseReadyPromise;
  const hit = resultCache.get(key);
  if (hit && hit.db === handle && hit.version === await dataVersion(db)) return hit.value as T;
  await prepare(db);
  const before = await dataVersion(db);
  const value = await compute();
  // Do not remember a result if data changed while it was being worked out.
  if (before === await dataVersion(db)) resultCache.set(key, { db: handle, version: before, value });
  return value;
}

async function prepareTotals(db: SQLite.SQLiteDatabase, groupId: number): Promise<void> {
  await migrateHistoricalLoanRepaymentSplits(db);
  await recalculateFinancialAccountsForGroup(db, groupId);
}

export async function getTotalFund(groupId: number): Promise<TotalFundBreakdown> {
  return cachedUntilWrite(`fund:${groupId}`, (db) => prepareTotals(db, groupId), () => computeTotalFund(groupId));
}

async function computeTotalFund(groupId: number): Promise<TotalFundBreakdown> {
  const db = await getDatabase();

  const [boxRow, manualRows, accountRows, issuedRow, directIncomeRow, paidFinesRow, members] =
    await Promise.all([
      db.getFirstAsync<{ amount: number }>(
        `SELECT amount FROM manual_fund_entries
         WHERE group_id = ? AND is_deleted = 0 AND category = 'cash_in_box_count'
         ORDER BY id DESC LIMIT 1`,
        groupId,
      ),
      db.getAllAsync<{ category: string; total: number }>(
        `SELECT category, COALESCE(SUM(amount), 0) AS total
         FROM manual_fund_entries
         WHERE group_id = ? AND is_deleted = 0
           AND category IN ('other_income', 'expenditure')
         GROUP BY category`,
        groupId,
      ),
      db.getAllAsync<{ account_type: string; balance: number }>(
        `SELECT account_type, balance FROM financial_accounts WHERE group_id = ?`,
        groupId,
      ),
      db.getFirstAsync<{ total: number }>(
        `SELECT COALESCE(SUM(ABS(ft.amount)), 0) AS total
         FROM financial_transactions ft
         WHERE ft.group_id = ? AND ft.account_type = 'loan_fund'
           AND ft.transaction_type = 'loan_issued' AND ft.reversed = 0
           AND ${HISTORICAL_SUPERSEDED_TRANSACTION_FILTER}`,
        groupId,
      ),
      db.getFirstAsync<{ total: number }>(
        `SELECT COALESCE(SUM(ft.amount), 0) AS total
         FROM financial_transactions ft
         LEFT JOIN financial_transactions original
           ON ft.transaction_type = 'reversal'
          AND original.id = ft.reversed_transaction_id
         WHERE ft.group_id = ? AND ft.account_type = 'loan_fund'
           AND CASE WHEN ft.transaction_type = 'reversal'
                    THEN COALESCE(original.transaction_type, 'reversal')
                    ELSE ft.transaction_type END IN (
                      'loan_fund',
                      'loan_fund_collection',
                      'loan_fund_collection_correction',
                      'income'
                    )
           AND ft.reversed = 0`,
        groupId,
      ),
      db.getFirstAsync<{ total: number }>(
        `SELECT COALESCE(SUM(ft.amount), 0) AS total
         FROM financial_transactions ft
         LEFT JOIN financial_transactions original
           ON ft.transaction_type = 'reversal'
          AND original.id = ft.reversed_transaction_id
         WHERE ft.group_id = ? AND ft.account_type = 'fines'
           AND CASE WHEN ft.transaction_type = 'reversal'
                    THEN COALESCE(original.transaction_type, 'reversal')
                    ELSE ft.transaction_type END = 'fine_payment'
           AND ft.reversed = 0
           AND ${HISTORICAL_SUPERSEDED_TRANSACTION_FILTER}`,
        groupId,
      ),
      db.getAllAsync<{ id: number }>(
        `SELECT id FROM members WHERE group_id = ?`,
        groupId,
      ),
    ]);

  const accounts: Record<string, number> = {};
  for (const row of accountRows) accounts[row.account_type] = Number(row.balance) || 0;
  const manual: Record<string, number> = {};
  for (const row of manualRows) manual[row.category] = Number(row.total) || 0;

  const setup = await getVSLASetupRules(groupId);
  const socialFundForLoans =
    Number(setup?.allow_social_fund_for_loans ?? 0) === 1
      ? accounts.social_fund || 0
      : 0;
  const externalFundForLoans =
    Number(setup?.allow_external_fund_for_loans ?? 0) === 1
      ? accounts.external_fund || 0
      : 0;
  const finesForLoans =
    Number(setup?.allow_fines_for_loans ?? 1) === 1
      ? Number(paidFinesRow?.total) || 0
      : 0;
  const otherIncomeForLoans =
    Number(setup?.allow_other_income_for_loans ?? 1) === 1
      ? manual.other_income || 0
      : 0;

  // Each member's outstanding balance is principal + accrued interest -
  // repayments. Keep interest in Loans Out: it is owed by the member and is
  // group profit. It is NOT deducted from Cash in Box when a loan is issued.
  let loansOut = 0;
  for (const member of members) {
    const memberLoan = await getMemberLoanBalance(groupId, Number(member.id));
    const principalAndInterestOutstanding = Number(memberLoan.balance) || 0;
    loansOut += Math.max(0, principalAndInterestOutstanding);
  }

  const previousBox = Number(boxRow?.amount) || 0;
  const savings = accounts.savings || 0;
  // Full repayments remain cash in the box; only principal returns to the lending pool.
  const repayments = accounts.loan_repayment || 0;
  const principalRepaymentsRow = await db.getFirstAsync<{ total: number }>(
    `SELECT COALESCE(SUM(ft.repayment_principal), 0) AS total
     FROM financial_transactions ft
     WHERE group_id = ? AND account_type = 'loan_repayment'
       AND transaction_type = 'loan_repayment' AND reversed = 0
       AND ${HISTORICAL_SUPERSEDED_TRANSACTION_FILTER}`,
    groupId,
  );
  const principalRepayments = Number(principalRepaymentsRow?.total) || 0;
  const paidFines = Number(paidFinesRow?.total) || 0;
  const income =
    (accounts.external_fund || 0) +
    (Number(directIncomeRow?.total) || 0) +
    (manual.other_income || 0);
  // expenditure_fund is stored as a negative account balance (for example,
  // a 20,000 expense is stored as -20,000), so subtracting it yields the
  // positive ledger expenditure amount before combining it with manual entries.
  const expenditure =
    (manual.expenditure || 0) -
    (accounts.expenditure_fund || 0);
  const loanIssuedPrincipal = Number(issuedRow?.total) || 0;

  const cashBeforeShareOut =
    previousBox +
    savings +
    repayments +
    paidFines +
    income +
    (accounts.social_fund || 0) -
    loanIssuedPrincipal -
    expenditure;
  const profitPaidOut = await getProfitPaidOut(db, groupId);
  const cashInBox = cashBeforeShareOut - profitPaidOut;

  // Loan Fund is the portion of the group's cash eligible for lending.
  // Separate fines, social fund, external funds and other income remain in
  // Cash in Box / Total Fund but are excluded from the lending pool.
  const loanFund = Math.max(
    0,
    previousBox +
      savings +
      principalRepayments +
      finesForLoans +
      socialFundForLoans +
      externalFundForLoans +
      otherIncomeForLoans +
      (Number(directIncomeRow?.total) || 0) -
      loanIssuedPrincipal -
      expenditure -
      (await getProfitPaidOut(db, groupId, true)),
  );

  return {
    previousBox,
    cashInBox,
    loanFund,
    loansOut,
    totalFund: cashInBox + loansOut,
    hasPreviousBoxCount: boxRow !== null,
  };
}

/* ============================================================
   DATABASE MIGRATION HELPER
   ============================================================ */

async function addColumnIfMissing(
  db: SQLite.SQLiteDatabase,
  table: string,
  column: string,
  definition: string,
): Promise<void> {
  const columns =
    await db.getAllAsync<{ name: string }>(
      `PRAGMA table_info(${table});`,
    );

  if (
    !columns.some(
      (item) => item.name === column,
    )
  ) {
    await db.execAsync(
      `ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`,
    );
  }
}

async function addMemberRoleColumns(): Promise<void> {
  const db = await dbPromise;

  const columns = await db.getAllAsync<{
    name: string;
  }>(
    `PRAGMA table_info(members)`,
  );

  const columnNames = columns.map(
    (column) => column.name,
  );

  if (!columnNames.includes('is_super_user')) {
    await db.execAsync(`
      ALTER TABLE members
      ADD COLUMN is_super_user INTEGER NOT NULL DEFAULT 0;
    `);
  }

  if (!columnNames.includes('assigned_roles')) {
    await db.execAsync(`
      ALTER TABLE members
      ADD COLUMN assigned_roles TEXT NOT NULL DEFAULT '';
    `);
  }
}

/* ============================================================
   FINANCIAL ACCOUNT CREATION
   ============================================================ */

async function ensureFinancialAccountsForGroup(
  db: SQLite.SQLiteDatabase,
  groupId: number,
): Promise<void> {
  db = unguarded(db); // housekeeping: also runs while read-only
  const timestamp = now();

  for (const accountType of FINANCIAL_ACCOUNT_TYPES) {
    await db.runAsync(
      `INSERT OR IGNORE INTO financial_accounts (
        group_id,
        account_type,
        balance,
        created_at,
        updated_at
      )
      VALUES (?, ?, 0, ?, ?)`,
      groupId,
      accountType,
      timestamp,
      timestamp,
    );
  }
}

async function ensureFinancialAccountsForAllGroups(
  db: SQLite.SQLiteDatabase,
): Promise<void> {
  const groups =
    await db.getAllAsync<{ id: number }>(
      `SELECT id FROM groups`,
    );

  for (const group of groups) {
    await ensureFinancialAccountsForGroup(
      db,
      group.id,
    );
  }
}

/* ============================================================
   DEFAULT VSLA RULES
   ============================================================ */

async function createDefaultVSLASetupRules(
  db: SQLite.SQLiteDatabase,
  groupId: number,
): Promise<void> {
  db = unguarded(db); // housekeeping: also runs while read-only
  const timestamp = now();

  await db.runAsync(
    `INSERT OR IGNORE INTO vsla_setup_rules (
      group_id,
      share_value,
      minimum_shares_per_meeting,
      maximum_shares_per_meeting,
      maximum_loan_multiple,
      loan_interest_percentage,
      loan_interest_method,
      loan_repayment_amount_mode,
      loan_repayment_period_mode,
      loan_interest_calculator,
      loan_interest_period,
      maximum_loan_repayment_period,
      social_fund_contribution,
      insurance_contribution_amount,
      absence_fine,
      late_fine,
      non_saving_fine,
      non_loan_repayment_fine,
      non_insurance_contribution,
      meeting_frequency,
      cycle_duration_months,
      leadership_term_months,
      share_out_enabled,
      share_out_methodology,
      created_at,
      updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    groupId,
    1000,
    1,
    5,
    3,
    5,
    'fixed',
    'flexible',
    'flexible',
    'common_vsla',
    'per month',
    12,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    'weekly',
    12,
    12,
    1,
    'by_shares',
    timestamp,
    timestamp,
  );
}
/* ============================================================
   GROUP DORMANCY
   ============================================================ */

async function refreshGroupDormancy(
  db: SQLite.SQLiteDatabase,
): Promise<void> {
  db = unguarded(db); // housekeeping: also runs while read-only
  const cutoff = new Date();

  cutoff.setDate(
    cutoff.getDate() - 90,
  );

  await db.runAsync(
    `UPDATE groups
     SET status = 'dormant'
     WHERE status = 'active'
     AND last_activity_at < ?`,
    cutoff.toISOString(),
  );
}

/* ============================================================
   NEXT OF KIN AUTOMATIC APPLICATIONS
   ============================================================ */

async function applyDueNextOfKinChanges(
  db: SQLite.SQLiteDatabase,
): Promise<void> {
  db = unguarded(db); // housekeeping: also runs while read-only
  const pending =
    await db.getAllAsync<{
      id: number;
      member_id: number;
      slot: number;
      action: string;
      new_name: string | null;
      new_phone: string | null;
      new_gender: string | null;
    }>(
      `SELECT
        id,
        member_id,
        slot,
        action,
        new_name,
        new_phone,
        new_gender
       FROM next_of_kin_change_history
       WHERE applied = 0
       AND effective_at <= ?
       ORDER BY id ASC`,
      now(),
    );

  for (const change of pending) {
    // Once Slot 1 or Slot 2 has paid out a benefit, its contact is permanent.
    // Discard any older scheduled edit that would otherwise change a locked slot.
    if (change.slot === 1 || change.slot === 2) {
      const currentKin = await db.getFirstAsync<{ locked: number; benefit_received: number }>(
        `SELECT locked, benefit_received
         FROM member_next_of_kin
         WHERE member_id = ? AND slot = ?
         LIMIT 1`,
        change.member_id,
        change.slot,
      );
      if (Number(currentKin?.locked ?? 0) === 1 || Number(currentKin?.benefit_received ?? 0) === 1) {
        await db.runAsync(
          `UPDATE next_of_kin_change_history SET applied = 1 WHERE id = ?`,
          change.id,
        );
        continue;
      }
    }

    if (change.action === 'delete') {
      await db.runAsync(
        `UPDATE member_next_of_kin
         SET
           name = NULL,
           phone = NULL,
           gender = NULL,
           updated_at = ?
         WHERE member_id = ?
         AND slot = ?`,
        now(),
        change.member_id,
        change.slot,
      );
    } else {
      await db.runAsync(
        `UPDATE member_next_of_kin
         SET
           name = ?,
           phone = ?,
           gender = ?,
           updated_at = ?
         WHERE member_id = ?
         AND slot = ?`,
        change.new_name,
        change.new_phone,
        change.new_gender,
        now(),
        change.member_id,
        change.slot,
      );
    }

    await db.runAsync(
      `UPDATE next_of_kin_change_history
       SET applied = 1
       WHERE id = ?`,
      change.id,
    );
  }
}

async function applyDueNextOfKinBenefits(
  db: SQLite.SQLiteDatabase,
): Promise<void> {
  db = unguarded(db); // housekeeping: also runs while read-only
  const pending =
    await db.getAllAsync<{
      id: number;
      member_id: number;
      slot: number;
    }>(
      `SELECT id, member_id, slot
       FROM next_of_kin_benefits
       WHERE status = 'pending'
       AND effective_at <= ?
       ORDER BY id ASC`,
      now(),
    );

  for (const benefit of pending) {
    await db.runAsync(
      `UPDATE next_of_kin_benefits
       SET status = 'received'
       WHERE id = ?`,
      benefit.id,
    );

    if (benefit.slot === 3) {
      // Slot 3 is an open recurring benefit slot for active members.
      await db.runAsync(
        `UPDATE member_next_of_kin
         SET benefit_received = 0, locked = 0, updated_at = ?
         WHERE member_id = ? AND slot = 3`,
        now(),
        benefit.member_id,
      );
    } else {
      await db.runAsync(
        `UPDATE member_next_of_kin
         SET benefit_received = 1, locked = 1, updated_at = ?
         WHERE member_id = ? AND slot = ?`,
        now(),
        benefit.member_id,
        benefit.slot,
      );
    }
  }
}

/* ============================================================
   DATABASE INITIALIZATION
   ============================================================ */

let databaseReadyPromise: Promise<SQLite.SQLiteDatabase> | null = null;

/**
 * Every query function calls getDatabase(). The schema creation and migrations
 * below are ~1,300 lines of SQL, and they used to run again on EVERY call, so a
 * single screen could run them hundreds of times (this is why pages took minutes).
 * They now run ONCE per app launch; every later call returns the ready database.
 */
async function getDatabase(): Promise<SQLite.SQLiteDatabase> {
  if (!databaseReadyPromise) {
    databaseReadyPromise = initializeDatabaseSchema().catch((error) => {
      databaseReadyPromise = null; // allow a retry after a failed start
      throw error;
    });
  }
  // READ-ONLY lock: while the subscription is overdue, every write through this handle is refused.
  return guardDatabase(await databaseReadyPromise);
}

async function initializeDatabaseSchema(): Promise<SQLite.SQLiteDatabase> {
  const db = await dbPromise;

  await db.execAsync(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;

    CREATE TABLE IF NOT EXISTS groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_number TEXT NOT NULL,
      group_name TEXT NOT NULL,
      district TEXT NOT NULL DEFAULT '',
      country TEXT NOT NULL DEFAULT '',
currency TEXT NOT NULL DEFAULT 'UGX',
status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL,
      last_activity_at TEXT NOT NULL,
      firebase_registration_id TEXT,
      cloudflare_group_id TEXT,
      back4app_registration_id TEXT,
      onboarding_mode TEXT NOT NULL DEFAULT 'new' CHECK (onboarding_mode IN ('new', 'existing')),
      onboarding_locked INTEGER NOT NULL DEFAULT 0 CHECK (onboarding_locked IN (0, 1)),
      onboarding_locked_at TEXT
    );

    CREATE TABLE IF NOT EXISTS member_opening_balances (
      member_id INTEGER PRIMARY KEY,
      group_id INTEGER NOT NULL,
      opening_shares INTEGER,
      share_value REAL,
      opening_savings REAL,
      opening_loan_balance REAL NOT NULL DEFAULT 0,
      loan_due_date TEXT,
      saved_at TEXT NOT NULL,
      FOREIGN KEY (member_id) REFERENCES members(id),
      FOREIGN KEY (group_id) REFERENCES groups(id)
    );

    CREATE TABLE IF NOT EXISTS onboarding_balance_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      member_id INTEGER,
      action TEXT NOT NULL,
      details TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (member_id) REFERENCES members(id)
    );

    CREATE TABLE IF NOT EXISTS group_registration_attempts (
      id TEXT PRIMARY KEY,
      group_name TEXT NOT NULL,
      district TEXT NOT NULL,
      country TEXT NOT NULL,
      group_number INTEGER,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS members (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      member_number TEXT NOT NULL,
      full_name TEXT NOT NULL,
      gender TEXT NOT NULL DEFAULT '',
      age INTEGER NOT NULL DEFAULT 0,
      phone TEXT,
      cell TEXT NOT NULL DEFAULT '',
      district TEXT NOT NULL DEFAULT '',
      photo_uri TEXT,
      role TEXT NOT NULL DEFAULT 'member',
      is_super_user INTEGER NOT NULL DEFAULT 0,
      assigned_roles TEXT NOT NULL DEFAULT 'member',
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL,
      FOREIGN KEY (group_id) REFERENCES groups(id)
    );

    CREATE TABLE IF NOT EXISTS deleted_member_numbers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      member_number TEXT NOT NULL,
      deleted_at TEXT NOT NULL,
      FOREIGN KEY (group_id) REFERENCES groups(id)
    );

    CREATE TABLE IF NOT EXISTS member_next_of_kin (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      member_id INTEGER NOT NULL,
      slot INTEGER NOT NULL,
      name TEXT,
      phone TEXT,
      gender TEXT,
      benefit_received INTEGER NOT NULL DEFAULT 0,
      locked INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(member_id, slot),
      FOREIGN KEY (member_id) REFERENCES members(id)
    );

    CREATE TABLE IF NOT EXISTS next_of_kin_change_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      member_id INTEGER NOT NULL,
      slot INTEGER NOT NULL,
      action TEXT NOT NULL,
      old_name TEXT,
      old_phone TEXT,
      old_gender TEXT,
      new_name TEXT,
      new_phone TEXT,
      new_gender TEXT,
      reason TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      effective_at TEXT NOT NULL,
      applied INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (member_id) REFERENCES members(id)
    );

    CREATE TABLE IF NOT EXISTS next_of_kin_benefits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      member_id INTEGER NOT NULL,
      slot INTEGER NOT NULL,
      benefit_amount REAL NOT NULL DEFAULT 0,
      reason TEXT NOT NULL,
      benefit_date TEXT NOT NULL,
      effective_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      FOREIGN KEY (member_id) REFERENCES members(id)
    );

    CREATE TABLE IF NOT EXISTS group_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      article_number INTEGER NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      effective_days INTEGER NOT NULL DEFAULT 30,
      updated_at TEXT NOT NULL,
      UNIQUE(group_id, article_number),
      FOREIGN KEY (group_id) REFERENCES groups(id)
    );

    CREATE TABLE IF NOT EXISTS vsla_setup_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL UNIQUE,
      share_value REAL NOT NULL DEFAULT 1000,
      minimum_shares_per_meeting INTEGER NOT NULL DEFAULT 1,
      maximum_shares_per_meeting INTEGER NOT NULL DEFAULT 5,
      maximum_loan_multiple REAL NOT NULL DEFAULT 3,
      loan_interest_percentage REAL NOT NULL DEFAULT 5,
      loan_interest_method TEXT NOT NULL DEFAULT 'fixed' CHECK (loan_interest_method IN ('fixed', 'flat', 'declining')),
      loan_interest_period TEXT NOT NULL DEFAULT 'per month',
      maximum_loan_repayment_period INTEGER NOT NULL DEFAULT 12,
      social_fund_contribution REAL NOT NULL DEFAULT 0,
      insurance_contribution_amount REAL NOT NULL DEFAULT 0,
      insurance_repayment_period_months INTEGER NOT NULL DEFAULT 1,
      insurance_replenishment_amount REAL NOT NULL DEFAULT 0,
      absence_fine REAL NOT NULL DEFAULT 0,
      late_fine REAL NOT NULL DEFAULT 0,
      non_saving_fine REAL NOT NULL DEFAULT 0,
      non_loan_repayment_fine REAL NOT NULL DEFAULT 0,
      non_insurance_contribution REAL NOT NULL DEFAULT 0,
      allow_social_fund_for_loans INTEGER NOT NULL DEFAULT 0,
      allow_external_fund_for_loans INTEGER NOT NULL DEFAULT 0,
      allow_fines_for_loans INTEGER NOT NULL DEFAULT 1,
      allow_other_income_for_loans INTEGER NOT NULL DEFAULT 1,
      meeting_frequency TEXT NOT NULL DEFAULT 'weekly',
      meeting_start_date TEXT,
      cycle_duration_months INTEGER NOT NULL DEFAULT 12,
      leadership_term_months INTEGER NOT NULL DEFAULT 12,
      share_out_enabled INTEGER NOT NULL DEFAULT 1,
      share_out_date TEXT,
      share_out_methodology TEXT NOT NULL DEFAULT 'by_shares',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (group_id) REFERENCES groups(id)
    );

    CREATE TABLE IF NOT EXISTS group_meetings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      meeting_number INTEGER NOT NULL,
      cycle_number INTEGER NOT NULL DEFAULT 1,
      meeting_date TEXT NOT NULL,
      opened_at TEXT,
      closed_at TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      created_at TEXT NOT NULL,
      summary_approved INTEGER NOT NULL DEFAULT 0,
      summary_approved_by INTEGER,
      summary_approved_at TEXT,
      previous_meeting_reviewed INTEGER NOT NULL DEFAULT 0,
      previous_meeting_editable INTEGER NOT NULL DEFAULT 0,
      loan_fund_at_start REAL NOT NULL DEFAULT 0,
      insurance_fund_at_start REAL NOT NULL DEFAULT 0,
      UNIQUE(group_id, meeting_number),
      FOREIGN KEY (group_id) REFERENCES groups(id)
    );

    CREATE TABLE IF NOT EXISTS insurance_replenishment_obligations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      payout_transaction_id INTEGER NOT NULL,
      payout_meeting_id INTEGER NOT NULL,
      member_id INTEGER NOT NULL,
      required_amount REAL NOT NULL,
      due_date TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (payout_transaction_id) REFERENCES financial_transactions(id),
      FOREIGN KEY (payout_meeting_id) REFERENCES group_meetings(id),
      FOREIGN KEY (member_id) REFERENCES members(id)
    );
    CREATE TABLE IF NOT EXISTS insurance_replenishment_payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      obligation_id INTEGER NOT NULL,
      group_id INTEGER NOT NULL,
      member_id INTEGER NOT NULL,
      meeting_id INTEGER NOT NULL,
      transaction_id INTEGER NOT NULL,
      amount REAL NOT NULL,
      paid_at TEXT NOT NULL,
      FOREIGN KEY (obligation_id) REFERENCES insurance_replenishment_obligations(id),
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (member_id) REFERENCES members(id),
      FOREIGN KEY (meeting_id) REFERENCES group_meetings(id),
      FOREIGN KEY (transaction_id) REFERENCES financial_transactions(id)
    );
    CREATE TABLE IF NOT EXISTS insurance_payout_clearance_pending (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      member_id INTEGER NOT NULL,
      attempted_at TEXT NOT NULL,
      outstanding_at_attempt REAL NOT NULL,
      UNIQUE(group_id, member_id),
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (member_id) REFERENCES members(id)
    );
    CREATE TABLE IF NOT EXISTS insurance_payout_clearance_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      member_id INTEGER NOT NULL,
      payout_transaction_id INTEGER NOT NULL,
      cleared_amount REAL NOT NULL,
      cleared_at TEXT NOT NULL,
      audit_color TEXT NOT NULL DEFAULT 'red',
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (member_id) REFERENCES members(id),
      FOREIGN KEY (payout_transaction_id) REFERENCES financial_transactions(id)
    );
    CREATE INDEX IF NOT EXISTS idx_insurance_replenishment_group_member
      ON insurance_replenishment_obligations(group_id, member_id);
    CREATE INDEX IF NOT EXISTS idx_insurance_replenishment_payment_obligation
      ON insurance_replenishment_payments(obligation_id);
    CREATE INDEX IF NOT EXISTS idx_insurance_clearance_audit_group
      ON insurance_payout_clearance_audit(group_id, member_id);
    CREATE TABLE IF NOT EXISTS member_credentials (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      member_id INTEGER NOT NULL UNIQUE,
      salt TEXT NOT NULL,
      passcode_hash TEXT,
      phone_eligible INTEGER NOT NULL DEFAULT 0,
      failed_attempts INTEGER NOT NULL DEFAULT 0,
      locked_until TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (member_id) REFERENCES members(id)
    );

    CREATE TABLE IF NOT EXISTS member_auth_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      member_id INTEGER NOT NULL,
      success INTEGER NOT NULL DEFAULT 0,
      attempted_at TEXT NOT NULL,
      FOREIGN KEY (member_id) REFERENCES members(id)
    );

    CREATE TABLE IF NOT EXISTS member_transaction_signatures (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      member_id INTEGER NOT NULL,
      transaction_type TEXT NOT NULL,
      transaction_id INTEGER,
      signed_at TEXT NOT NULL,
      FOREIGN KEY (member_id) REFERENCES members(id)
    );

    CREATE TABLE IF NOT EXISTS app_access_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      meeting_id INTEGER,
      opened_at TEXT NOT NULL,
      closed_at TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (meeting_id) REFERENCES group_meetings(id)
    );

    CREATE TABLE IF NOT EXISTS app_access_authorizers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL,
      member_id INTEGER NOT NULL,
      authorizer_role TEXT NOT NULL,
      authorized_at TEXT NOT NULL,
      UNIQUE(session_id, member_id),
      FOREIGN KEY (session_id) REFERENCES app_access_sessions(id),
      FOREIGN KEY (member_id) REFERENCES members(id)
    );

    CREATE TABLE IF NOT EXISTS meeting_postponements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      original_meeting_date TEXT NOT NULL,
      rescheduled_meeting_date TEXT NOT NULL,
      reason TEXT NOT NULL,
      authorized_by_member_id INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      protected_loan_count INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (authorized_by_member_id) REFERENCES members(id),
      UNIQUE(group_id, original_meeting_date)
    );

    CREATE TABLE IF NOT EXISTS meeting_attendance (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      meeting_id INTEGER NOT NULL,
      group_id INTEGER NOT NULL,
      member_id INTEGER NOT NULL,
      attendance_status TEXT NOT NULL DEFAULT 'pending',
      marked_at TEXT,
      marked_by INTEGER,
      notes TEXT NOT NULL DEFAULT '',
      UNIQUE(meeting_id, member_id),
      FOREIGN KEY (meeting_id) REFERENCES group_meetings(id),
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (member_id) REFERENCES members(id),
      FOREIGN KEY (marked_by) REFERENCES members(id)
    );

    CREATE TABLE IF NOT EXISTS meeting_closures (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      meeting_id INTEGER NOT NULL,
      closed_at TEXT NOT NULL,
      total_savings REAL NOT NULL DEFAULT 0,
      loan_fund REAL NOT NULL DEFAULT 0,
      group_fund REAL NOT NULL DEFAULT 0,
      insurance_fund REAL NOT NULL DEFAULT 0,
      cash_at_hand REAL,
      cash_expected REAL,
      cash_balanced INTEGER NOT NULL DEFAULT 0,
      reconciliation_note TEXT NOT NULL DEFAULT '',
      FOREIGN KEY (meeting_id) REFERENCES group_meetings(id)
    );

    CREATE TABLE IF NOT EXISTS financial_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      account_type TEXT NOT NULL,
      balance REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(group_id, account_type),
      FOREIGN KEY (group_id) REFERENCES groups(id)
    );

    CREATE TABLE IF NOT EXISTS financial_collections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      meeting_id INTEGER,
      member_id INTEGER,
      total_amount REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      confirmation_code TEXT NOT NULL,
      created_at TEXT NOT NULL,
      confirmed_at TEXT,
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (meeting_id) REFERENCES group_meetings(id),
      FOREIGN KEY (member_id) REFERENCES members(id)
    );

    CREATE TABLE IF NOT EXISTS financial_collection_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      collection_id INTEGER NOT NULL,
      account_type TEXT NOT NULL,
      amount REAL NOT NULL,
      reason TEXT NOT NULL,
      transaction_id INTEGER,
      FOREIGN KEY (collection_id) REFERENCES financial_collections(id),
      FOREIGN KEY (transaction_id) REFERENCES financial_transactions(id)
    );

    CREATE TABLE IF NOT EXISTS financial_collection_corrections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      meeting_id INTEGER NOT NULL,
      collection_id INTEGER NOT NULL,
      collection_item_id INTEGER NOT NULL,
      original_transaction_id INTEGER NOT NULL,
      replacement_transaction_id INTEGER,
      original_amount REAL NOT NULL,
      corrected_amount REAL NOT NULL,
      editor_member_id INTEGER NOT NULL,
      reason TEXT NOT NULL,
      corrected_at TEXT NOT NULL,
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (meeting_id) REFERENCES group_meetings(id),
      FOREIGN KEY (collection_id) REFERENCES financial_collections(id),
      FOREIGN KEY (collection_item_id) REFERENCES financial_collection_items(id),
      FOREIGN KEY (original_transaction_id) REFERENCES financial_transactions(id),
      FOREIGN KEY (replacement_transaction_id) REFERENCES financial_transactions(id),
      FOREIGN KEY (editor_member_id) REFERENCES members(id)
    );

    CREATE TABLE IF NOT EXISTS financial_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      account_type TEXT NOT NULL,
      amount REAL NOT NULL,
      reason TEXT NOT NULL,
      member_id INTEGER,
      meeting_id INTEGER,
      collection_id INTEGER,
      transaction_type TEXT NOT NULL,
      reversed_transaction_id INTEGER,
      reversed INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (member_id) REFERENCES members(id),
      FOREIGN KEY (meeting_id) REFERENCES group_meetings(id)
    );

    CREATE TABLE IF NOT EXISTS share_out_allocations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      cycle_number INTEGER NOT NULL DEFAULT 1,
      member_id INTEGER NOT NULL,
      shares INTEGER NOT NULL,
      savings REAL NOT NULL,
      profit REAL NOT NULL,
      share_out_date TEXT NOT NULL,
      loan_deducted REAL NOT NULL DEFAULT 0,
      fines_deducted REAL NOT NULL DEFAULT 0,
      net_paid REAL NOT NULL DEFAULT 0,
      retained_shares INTEGER NOT NULL DEFAULT 0,
      retained_amount REAL NOT NULL DEFAULT 0,
      written_off REAL NOT NULL DEFAULT 0,
      is_leaving INTEGER NOT NULL DEFAULT 0,
      paid_at TEXT,
      paid_by_member_id INTEGER,
      UNIQUE (group_id, cycle_number, member_id),
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (member_id) REFERENCES members(id)
    );

    CREATE TABLE IF NOT EXISTS share_cycles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      cycle_number INTEGER NOT NULL,
      min_retained_shares INTEGER NOT NULL DEFAULT 0,
      last_tx_id INTEGER NOT NULL,
      last_manual_id INTEGER NOT NULL,
      locked_tx_id INTEGER NOT NULL DEFAULT 0,
      locked_manual_id INTEGER NOT NULL DEFAULT 0,
      election_meeting_id INTEGER,
      closed_at TEXT,
      UNIQUE (group_id, cycle_number),
      FOREIGN KEY (group_id) REFERENCES groups(id)
    );

    CREATE TABLE IF NOT EXISTS historical_transaction_imports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      member_id INTEGER NOT NULL,
      transaction_id INTEGER NOT NULL UNIQUE,
      historical_type TEXT NOT NULL CHECK (historical_type IN ('savings', 'loan_disbursement', 'loan_repayment')),
      amount REAL NOT NULL CHECK (amount > 0),
      transaction_date TEXT NOT NULL,
      share_count INTEGER,
      share_value REAL,
      loan_due_date TEXT,
      historical_interest REAL NOT NULL DEFAULT 0,
      source_reference TEXT NOT NULL COLLATE NOCASE,
      source_notes TEXT NOT NULL DEFAULT '',
      imported_at TEXT NOT NULL,
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (member_id) REFERENCES members(id),
      FOREIGN KEY (transaction_id) REFERENCES financial_transactions(id),
      UNIQUE (group_id, source_reference)
    );
    CREATE INDEX IF NOT EXISTS idx_historical_imports_member_date
      ON historical_transaction_imports(group_id, member_id, transaction_date, id);

    CREATE TABLE IF NOT EXISTS historical_migration_imports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      evidence_type TEXT NOT NULL CHECK (evidence_type IN ('manual','pdf','image','audio','video')),
      evidence_name TEXT NOT NULL DEFAULT '',
      evidence_uri TEXT NOT NULL DEFAULT '',
      source_reference TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending_review' CHECK (status IN ('pending_review','processing','needs_correction','awaiting_verification','approved','rejected')),
      created_by_member_id INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (created_by_member_id) REFERENCES members(id)
    );
    CREATE INDEX IF NOT EXISTS idx_historical_migration_imports_group_status
      ON historical_migration_imports(group_id, status, created_at DESC);

    CREATE TABLE IF NOT EXISTS historical_migration_drafts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      import_id INTEGER NOT NULL,
      group_id INTEGER NOT NULL,
      member_id INTEGER,
      member_name TEXT NOT NULL DEFAULT '',
      member_number TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL CHECK (category IN ('savings','loan_issued','loan_repayment','previous_loan_balance','insurance','fine','group_income','group_expense','other')),
      transaction_date TEXT NOT NULL,
      amount REAL NOT NULL CHECK (amount >= 0),
      loan_issued_plus_interest REAL,
      loan_issued_date TEXT,
      loan_due_date TEXT,
      loan_balance_date TEXT,
      is_opening_balance INTEGER NOT NULL DEFAULT 0 CHECK (is_opening_balance IN (0,1)),
      description TEXT NOT NULL DEFAULT '',
      source_reference TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','needs_correction','awaiting_verification','approved','rejected')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (import_id) REFERENCES historical_migration_imports(id) ON DELETE CASCADE,
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (member_id) REFERENCES members(id)
    );
    CREATE INDEX IF NOT EXISTS idx_historical_migration_drafts_import
      ON historical_migration_drafts(import_id, id);
    CREATE INDEX IF NOT EXISTS idx_historical_migration_drafts_group_date
      ON historical_migration_drafts(group_id, transaction_date, id);

    CREATE TABLE IF NOT EXISTS historical_migration_approvals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      import_id INTEGER NOT NULL,
      draft_id INTEGER NOT NULL UNIQUE,
      approved_by_member_id INTEGER NOT NULL,
      verified_member_id INTEGER,
      confirmed_member_number TEXT NOT NULL DEFAULT '',
      posting_kind TEXT NOT NULL,
      posted_transaction_id INTEGER,
      posted_loan_balance_id INTEGER,
      source_reference TEXT NOT NULL DEFAULT '',
      approved_at TEXT NOT NULL,
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (import_id) REFERENCES historical_migration_imports(id),
      FOREIGN KEY (draft_id) REFERENCES historical_migration_drafts(id),
      FOREIGN KEY (approved_by_member_id) REFERENCES members(id),
      FOREIGN KEY (verified_member_id) REFERENCES members(id),
      FOREIGN KEY (posted_transaction_id) REFERENCES financial_transactions(id),
      FOREIGN KEY (posted_loan_balance_id) REFERENCES historical_member_loan_balances(id)
    );
    CREATE INDEX IF NOT EXISTS idx_historical_migration_approvals_group_date
      ON historical_migration_approvals(group_id, approved_at DESC);

    CREATE TABLE IF NOT EXISTS historical_migration_closures (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL UNIQUE,
      signed_off_by_member_id INTEGER NOT NULL,
      signed_off_at TEXT NOT NULL,
      closure_date TEXT NOT NULL,
      active_member_count INTEGER NOT NULL DEFAULT 0,
      approved_import_count INTEGER NOT NULL DEFAULT 0,
      approved_draft_count INTEGER NOT NULL DEFAULT 0,
      rejected_import_count INTEGER NOT NULL DEFAULT 0,
      verified_group_cash REAL NOT NULL DEFAULT 0 CHECK (verified_group_cash >= 0),
      verified_insurance_fund REAL NOT NULL DEFAULT 0 CHECK (verified_insurance_fund >= 0),
      verified_fines_fund REAL NOT NULL DEFAULT 0 CHECK (verified_fines_fund >= 0),
      verified_outstanding_loans REAL NOT NULL DEFAULT 0 CHECK (verified_outstanding_loans >= 0),
      paper_ledgers_reviewed INTEGER NOT NULL CHECK (paper_ledgers_reviewed = 1),
      member_balances_reviewed INTEGER NOT NULL CHECK (member_balances_reviewed = 1),
      group_funds_reconciled INTEGER NOT NULL CHECK (group_funds_reconciled = 1),
      unresolved_items_resolved INTEGER NOT NULL CHECK (unresolved_items_resolved = 1),
      rejected_items_reviewed INTEGER NOT NULL CHECK (rejected_items_reviewed = 1),
      final_backup_completed INTEGER NOT NULL CHECK (final_backup_completed = 1),
      closure_notes TEXT NOT NULL,
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (signed_off_by_member_id) REFERENCES members(id)
    );
    CREATE INDEX IF NOT EXISTS idx_historical_migration_closures_signed_off
      ON historical_migration_closures(group_id, signed_off_at DESC);

    CREATE TABLE IF NOT EXISTS historical_extra_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT, group_id INTEGER NOT NULL, member_id INTEGER, transaction_id INTEGER,
      entry_type TEXT NOT NULL CHECK (entry_type IN ('fine', 'insurance', 'external_loan')),
      amount REAL NOT NULL CHECK (amount > 0), transaction_date TEXT NOT NULL, fine_reason TEXT NOT NULL DEFAULT '',
      lender_name TEXT NOT NULL DEFAULT '', interest_amount REAL NOT NULL DEFAULT 0, due_date TEXT,
      source_reference TEXT NOT NULL DEFAULT '', source_notes TEXT NOT NULL DEFAULT '', is_deleted INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, edited_at TEXT, edited_by_member_id INTEGER, back4app_object_id TEXT,
      FOREIGN KEY (group_id) REFERENCES groups(id), FOREIGN KEY (member_id) REFERENCES members(id),
      FOREIGN KEY (transaction_id) REFERENCES financial_transactions(id)
    );
    CREATE INDEX IF NOT EXISTS idx_historical_extra_group_date ON historical_extra_entries(group_id, transaction_date, id);

    -- Imported loan balances are snapshots of what a member still owes.
    -- They are not loan-issuance or repayment cash transactions.
    CREATE TABLE IF NOT EXISTS historical_member_loan_balances (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      member_id INTEGER NOT NULL,
      balance REAL NOT NULL CHECK (balance >= 0),
      loan_issued_plus_interest REAL,
      loan_issued_date TEXT,
      loan_due_date TEXT,
      book_entry_date TEXT,
      transaction_date TEXT NOT NULL,
      source_reference TEXT NOT NULL COLLATE NOCASE,
      source_notes TEXT NOT NULL DEFAULT '',
      is_deleted INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      edited_at TEXT,
      edited_by_member_id INTEGER,
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (member_id) REFERENCES members(id),
      FOREIGN KEY (edited_by_member_id) REFERENCES members(id),
      UNIQUE (group_id, source_reference)
    );
    CREATE INDEX IF NOT EXISTS idx_historical_loan_balances_member_date
      ON historical_member_loan_balances(group_id, member_id, transaction_date DESC, id DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_historical_loan_balances_member_day_active
      ON historical_member_loan_balances(group_id, member_id, transaction_date) WHERE is_deleted = 0;

    CREATE TABLE IF NOT EXISTS financial_transaction_reversals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      original_transaction_id INTEGER NOT NULL UNIQUE,
      reversal_transaction_id INTEGER NOT NULL,
      reason TEXT NOT NULL,
      reversed_by INTEGER,
      created_at TEXT NOT NULL,
      FOREIGN KEY (original_transaction_id)
        REFERENCES financial_transactions(id),
      FOREIGN KEY (reversal_transaction_id)
        REFERENCES financial_transactions(id),
      FOREIGN KEY (reversed_by)
        REFERENCES members(id)
    );
    CREATE TABLE IF NOT EXISTS receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      meeting_id INTEGER,
      member_id INTEGER,
      receipt_number TEXT NOT NULL,
      receipt_type TEXT NOT NULL,
      amount REAL NOT NULL DEFAULT 0,
      details TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (meeting_id) REFERENCES group_meetings(id),
      FOREIGN KEY (member_id) REFERENCES members(id)
    );

    CREATE TABLE IF NOT EXISTS notification_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      member_id INTEGER,
      notification_type TEXT NOT NULL,
      priority TEXT NOT NULL DEFAULT 'normal',
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      created_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      last_attempt_at TEXT,
      fallback_used INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (member_id) REFERENCES members(id)
    );

    CREATE TABLE IF NOT EXISTS notification_delivery (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      notification_id INTEGER NOT NULL,
      channel TEXT NOT NULL,
      delivered_at TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      error_message TEXT,
      FOREIGN KEY (notification_id) REFERENCES notification_queue(id)
    );

    CREATE TABLE IF NOT EXISTS meeting_audit_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      cycle_number INTEGER NOT NULL,
      meeting_id INTEGER NOT NULL,
      meeting_number INTEGER NOT NULL,
      action TEXT NOT NULL,
      actor_member_id INTEGER,
      details TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (meeting_id) REFERENCES group_meetings(id),
      FOREIGN KEY (actor_member_id) REFERENCES members(id)
    );

    CREATE TABLE IF NOT EXISTS sync_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      collection_name TEXT NOT NULL,
      record_id TEXT NOT NULL,
      data_json TEXT NOT NULL,
      synced INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS member_passbook_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      member_id INTEGER NOT NULL,
      meeting_id INTEGER,
      transaction_id INTEGER,
      entry_type TEXT NOT NULL,
      amount REAL NOT NULL DEFAULT 0,
      balance_after REAL NOT NULL DEFAULT 0,
      description TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (member_id) REFERENCES members(id),
      FOREIGN KEY (meeting_id) REFERENCES group_meetings(id),
      FOREIGN KEY (transaction_id) REFERENCES financial_transactions(id)
    );

    CREATE TABLE IF NOT EXISTS member_statement_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      meeting_id INTEGER NOT NULL,
      member_id INTEGER NOT NULL,
      individual_total_savings REAL NOT NULL DEFAULT 0,
      individual_loan_balance REAL NOT NULL DEFAULT 0,
      individual_loan_due_date TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(meeting_id, member_id),
      FOREIGN KEY (meeting_id) REFERENCES group_meetings(id),
      FOREIGN KEY (member_id) REFERENCES members(id)
    );

    CREATE TABLE IF NOT EXISTS loan_interest_charges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id INTEGER NOT NULL,
  member_id INTEGER NOT NULL,
  loan_month TEXT NOT NULL,
  opening_balance REAL NOT NULL,
  interest_percentage REAL NOT NULL,
  interest_amount REAL NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(member_id, loan_month),
  FOREIGN KEY (group_id) REFERENCES groups(id),
  FOREIGN KEY (member_id) REFERENCES members(id)
);


    CREATE TABLE IF NOT EXISTS meeting_loan_interest_charges (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      member_id INTEGER NOT NULL,
      meeting_id INTEGER NOT NULL,
      charge_date TEXT NOT NULL,
      scheduled_interest_date TEXT,
      opening_balance REAL NOT NULL,
      interest_percentage REAL NOT NULL,
      interest_method TEXT NOT NULL CHECK (interest_method IN ('fixed', 'flat', 'declining')),
      interest_amount REAL NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(group_id, member_id, meeting_id),
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (member_id) REFERENCES members(id),
      FOREIGN KEY (meeting_id) REFERENCES group_meetings(id)
    );

    CREATE INDEX IF NOT EXISTS idx_meeting_interest_member_date
      ON meeting_loan_interest_charges(group_id, member_id, charge_date);


    /* Persistent loan contracts and advanced-loan workflow. These tables are
       additive so existing member and transaction records remain untouched. */
    CREATE TABLE IF NOT EXISTS loan_policy_settings (
      group_id INTEGER PRIMARY KEY,
      default_interest_method TEXT NOT NULL DEFAULT 'fixed'
        CHECK (default_interest_method IN ('fixed', 'flat', 'declining')),
      require_committee_approval INTEGER NOT NULL DEFAULT 0 CHECK (require_committee_approval IN (0, 1)),
      minimum_committee_approvals INTEGER NOT NULL DEFAULT 2 CHECK (minimum_committee_approvals >= 1),
      require_guarantor INTEGER NOT NULL DEFAULT 0 CHECK (require_guarantor IN (0, 1)),
      allow_member_savings_deduction INTEGER NOT NULL DEFAULT 0 CHECK (allow_member_savings_deduction IN (0, 1)),
      allow_guarantor_deduction INTEGER NOT NULL DEFAULT 0 CHECK (allow_guarantor_deduction IN (0, 1)),
      updated_at TEXT NOT NULL,
      FOREIGN KEY (group_id) REFERENCES groups(id)
    );

    CREATE TABLE IF NOT EXISTS loan_committee_members (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      member_id INTEGER NOT NULL,
      assigned_by_member_id INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
      assigned_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(group_id, member_id),
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (member_id) REFERENCES members(id),
      FOREIGN KEY (assigned_by_member_id) REFERENCES members(id)
    );

    CREATE TABLE IF NOT EXISTS loan_applications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      member_id INTEGER NOT NULL,
      meeting_id INTEGER,
      requested_amount REAL NOT NULL CHECK (requested_amount > 0),
      interest_method TEXT NOT NULL DEFAULT 'fixed'
        CHECK (interest_method IN ('fixed', 'flat', 'declining')),
      interest_rate REAL NOT NULL DEFAULT 0 CHECK (interest_rate >= 0),
      repayment_period_count INTEGER NOT NULL DEFAULT 1 CHECK (repayment_period_count > 0),
      repayment_period_unit TEXT NOT NULL DEFAULT 'months'
        CHECK (repayment_period_unit IN ('weeks', 'months')),
      requested_due_date TEXT,
      requested_interest_day_offset INTEGER,
      reason TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'approved', 'rejected', 'disbursed', 'cancelled')),
      requested_by_member_id INTEGER,
      reviewed_at TEXT,
      disbursed_transaction_id INTEGER UNIQUE,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (member_id) REFERENCES members(id),
      FOREIGN KEY (meeting_id) REFERENCES group_meetings(id),
      FOREIGN KEY (requested_by_member_id) REFERENCES members(id),
      FOREIGN KEY (disbursed_transaction_id) REFERENCES financial_transactions(id)
    );

    CREATE TABLE IF NOT EXISTS loan_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      member_id INTEGER NOT NULL,
      application_id INTEGER UNIQUE,
      disbursement_transaction_id INTEGER NOT NULL UNIQUE,
      meeting_id INTEGER,
      principal_amount REAL NOT NULL CHECK (principal_amount > 0),
      interest_method TEXT NOT NULL DEFAULT 'fixed'
        CHECK (interest_method IN ('fixed', 'flat', 'declining')),
      interest_rate REAL NOT NULL DEFAULT 0 CHECK (interest_rate >= 0),
      interest_period TEXT NOT NULL DEFAULT 'per month',
      monthly_recalculation_enabled INTEGER NOT NULL DEFAULT 0 CHECK (monthly_recalculation_enabled IN (0, 1)),
      repayment_period_count INTEGER NOT NULL DEFAULT 1 CHECK (repayment_period_count > 0),
      repayment_period_unit TEXT NOT NULL DEFAULT 'months'
        CHECK (repayment_period_unit IN ('weeks', 'months')),
      issue_date TEXT NOT NULL,
      due_date TEXT NOT NULL,
      interest_anchor_date TEXT,
      interest_day_offset INTEGER,
      total_interest REAL NOT NULL DEFAULT 0,
      total_due REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'paid', 'frozen', 'cancelled')),
      reason TEXT NOT NULL DEFAULT '',
      created_by_member_id INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (member_id) REFERENCES members(id),
      FOREIGN KEY (application_id) REFERENCES loan_applications(id),
      FOREIGN KEY (disbursement_transaction_id) REFERENCES financial_transactions(id),
      FOREIGN KEY (meeting_id) REFERENCES group_meetings(id),
      FOREIGN KEY (created_by_member_id) REFERENCES members(id)
    );

    CREATE TABLE IF NOT EXISTS loan_interest_schedule_dates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      application_id INTEGER,
      loan_id INTEGER,
      period_number INTEGER NOT NULL CHECK (period_number >= 1),
      scheduled_date TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(application_id, period_number),
      UNIQUE(loan_id, period_number),
      FOREIGN KEY (application_id) REFERENCES loan_applications(id) ON DELETE CASCADE,
      FOREIGN KEY (loan_id) REFERENCES loan_records(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_loan_interest_schedule_date
      ON loan_interest_schedule_dates(loan_id, scheduled_date);

    CREATE TABLE IF NOT EXISTS loan_repayment_schedule (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      loan_id INTEGER NOT NULL,
      installment_number INTEGER NOT NULL,
      due_date TEXT NOT NULL,
      principal_due REAL NOT NULL DEFAULT 0,
      interest_due REAL NOT NULL DEFAULT 0,
      principal_paid REAL NOT NULL DEFAULT 0,
      interest_paid REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'partial', 'paid', 'overdue')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(loan_id, installment_number),
      FOREIGN KEY (loan_id) REFERENCES loan_records(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS loan_contract_interest_charges (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      loan_id INTEGER NOT NULL,
      member_id INTEGER NOT NULL,
      meeting_id INTEGER NOT NULL,
      charge_date TEXT NOT NULL,
      opening_balance REAL NOT NULL,
      interest_percentage REAL NOT NULL,
      interest_method TEXT NOT NULL CHECK (interest_method IN ('fixed', 'flat', 'declining')),
      interest_amount REAL NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(loan_id, meeting_id),
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (loan_id) REFERENCES loan_records(id) ON DELETE CASCADE,
      FOREIGN KEY (member_id) REFERENCES members(id),
      FOREIGN KEY (meeting_id) REFERENCES group_meetings(id)
    );
    CREATE INDEX IF NOT EXISTS idx_contract_interest_loan_date
      ON loan_contract_interest_charges(loan_id, charge_date);

    CREATE TABLE IF NOT EXISTS loan_guarantors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      application_id INTEGER NOT NULL,
      group_id INTEGER NOT NULL,
      guarantor_member_id INTEGER NOT NULL,
      guarantee_amount REAL NOT NULL CHECK (guarantee_amount > 0),
      signature_method TEXT NOT NULL DEFAULT 'member_passcode',
      passcode_verified INTEGER NOT NULL DEFAULT 0 CHECK (passcode_verified IN (0, 1)),
      signed_at TEXT,
      status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'released', 'called')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(application_id, guarantor_member_id),
      FOREIGN KEY (application_id) REFERENCES loan_applications(id) ON DELETE CASCADE,
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (guarantor_member_id) REFERENCES members(id)
    );

    CREATE TABLE IF NOT EXISTS loan_committee_approvals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      application_id INTEGER NOT NULL,
      group_id INTEGER NOT NULL,
      approver_member_id INTEGER NOT NULL,
      decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
      note TEXT NOT NULL DEFAULT '',
      passcode_verified INTEGER NOT NULL DEFAULT 0 CHECK (passcode_verified IN (0, 1)),
      decided_at TEXT NOT NULL,
      UNIQUE(application_id, approver_member_id),
      FOREIGN KEY (application_id) REFERENCES loan_applications(id) ON DELETE CASCADE,
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (approver_member_id) REFERENCES members(id)
    );

    CREATE TABLE IF NOT EXISTS loan_deductions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      loan_id INTEGER NOT NULL,
      group_id INTEGER NOT NULL,
      source_type TEXT NOT NULL CHECK (source_type IN ('member_savings', 'guarantor')),
      source_member_id INTEGER NOT NULL,
      amount REAL NOT NULL CHECK (amount > 0),
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'applied', 'cancelled', 'reversed')),
      reason TEXT NOT NULL DEFAULT '',
      requested_by_member_id INTEGER,
      applied_transaction_id INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (loan_id) REFERENCES loan_records(id) ON DELETE CASCADE,
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (source_member_id) REFERENCES members(id),
      FOREIGN KEY (requested_by_member_id) REFERENCES members(id),
      FOREIGN KEY (applied_transaction_id) REFERENCES financial_transactions(id)
    );

    CREATE TABLE IF NOT EXISTS loan_emergency_freezes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      member_id INTEGER,
      reason TEXT NOT NULL,
      authorized_by_member_id INTEGER NOT NULL,
      authorized_at TEXT NOT NULL,
      ended_by_member_id INTEGER,
      ended_at TEXT,
      end_reason TEXT,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'ended')),
      created_at TEXT NOT NULL,
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (member_id) REFERENCES members(id),
      FOREIGN KEY (authorized_by_member_id) REFERENCES members(id),
      FOREIGN KEY (ended_by_member_id) REFERENCES members(id)
    );

    CREATE TABLE IF NOT EXISTS loan_audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      loan_id INTEGER,
      actor_member_id INTEGER,
      event_type TEXT NOT NULL,
      details_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (loan_id) REFERENCES loan_records(id),
      FOREIGN KEY (actor_member_id) REFERENCES members(id)
    );


      

    CREATE INDEX IF NOT EXISTS idx_members_group
      ON members(group_id);

    CREATE INDEX IF NOT EXISTS idx_members_status
      ON members(status);

    CREATE INDEX IF NOT EXISTS idx_groups_status
      ON groups(status);

    CREATE INDEX IF NOT EXISTS idx_kin_member
      ON member_next_of_kin(member_id);

    CREATE INDEX IF NOT EXISTS idx_kin_history_member
      ON next_of_kin_change_history(member_id);

    CREATE INDEX IF NOT EXISTS idx_auth_attempt_member
      ON member_auth_attempts(member_id);

    CREATE INDEX IF NOT EXISTS idx_notifications_status
      ON notification_queue(status);

    CREATE INDEX IF NOT EXISTS idx_financial_accounts_group
      ON financial_accounts(group_id);

    CREATE INDEX IF NOT EXISTS idx_financial_transactions_group
      ON financial_transactions(group_id);

    CREATE INDEX IF NOT EXISTS idx_financial_transactions_account
      ON financial_transactions(group_id, account_type);

    CREATE INDEX IF NOT EXISTS idx_financial_transactions_member
      ON financial_transactions(member_id);

    CREATE INDEX IF NOT EXISTS idx_passbook_member
      ON member_passbook_records(member_id);

    CREATE INDEX IF NOT EXISTS idx_meeting_audit_group
      ON meeting_audit_records(group_id, meeting_number);

    CREATE INDEX IF NOT EXISTS idx_meeting_audit_cycle
      ON meeting_audit_records(group_id, cycle_number);

    CREATE TABLE IF NOT EXISTS rotating_fund_settings (
      group_id INTEGER PRIMARY KEY,
      base_amount REAL NOT NULL CHECK(base_amount > 0),
      payout_timing TEXT NOT NULL CHECK(payout_timing IN ('same_day','next_meeting')),
      winners_per_meeting INTEGER NOT NULL DEFAULT 1 CHECK(winners_per_meeting BETWEEN 1 AND 4),
      contribution_frequency TEXT NOT NULL DEFAULT 'per_meeting' CHECK(contribution_frequency IN ('per_meeting','monthly')),
      fine_amount REAL NOT NULL DEFAULT 0 CHECK(fine_amount >= 0),
      updated_at TEXT NOT NULL,
      FOREIGN KEY (group_id) REFERENCES groups(id)
    );
    CREATE TABLE IF NOT EXISTS rotating_fund_pots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      cycle_id INTEGER,
      meeting_id INTEGER NOT NULL,
      member_id INTEGER NOT NULL,
      base_pot REAL NOT NULL,
      topup_total REAL NOT NULL DEFAULT 0,
      winner_status TEXT NOT NULL DEFAULT 'TAKEN',
      selected_at TEXT NOT NULL,
      payout_status TEXT NOT NULL DEFAULT 'PENDING',
      paid_at TEXT,
      ticket_no TEXT,
      signature_name TEXT,
      signed_at TEXT,
      UNIQUE(meeting_id, member_id),
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (meeting_id) REFERENCES group_meetings(id),
      FOREIGN KEY (member_id) REFERENCES members(id)
    );
    CREATE TABLE IF NOT EXISTS rotating_fund_topups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      pot_id INTEGER NOT NULL,
      giver_member_id INTEGER NOT NULL,
      amount REAL NOT NULL CHECK(amount > 0),
      created_at TEXT NOT NULL,
      refunded_amount REAL NOT NULL DEFAULT 0,
      refunded_at TEXT,
      ticket_no TEXT,
      signature_name TEXT,
      refund_ticket_no TEXT,
      refund_signature_name TEXT,
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (pot_id) REFERENCES rotating_fund_pots(id),
      FOREIGN KEY (giver_member_id) REFERENCES members(id)
    );
    CREATE TABLE IF NOT EXISTS rotating_fund_cycles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      cycle_number INTEGER NOT NULL,
      base_amount REAL NOT NULL CHECK(base_amount > 0),
      payout_timing TEXT NOT NULL CHECK(payout_timing IN ('same_day','next_meeting')),
      winners_per_meeting INTEGER NOT NULL CHECK(winners_per_meeting BETWEEN 1 AND 4),
      contribution_frequency TEXT NOT NULL CHECK(contribution_frequency IN ('per_meeting','monthly')),
      fine_amount REAL NOT NULL DEFAULT 0 CHECK(fine_amount >= 0),
      started_at TEXT NOT NULL,
      ended_at TEXT,
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK(status IN ('ACTIVE','COMPLETED')),
      UNIQUE(group_id, cycle_number),
      FOREIGN KEY (group_id) REFERENCES groups(id)
    );
    CREATE TABLE IF NOT EXISTS rotating_fund_participants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      cycle_id INTEGER NOT NULL,
      group_id INTEGER NOT NULL,
      member_id INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK(status IN ('ACTIVE','OPT_OUT_REQUESTED')),
      joined_at TEXT NOT NULL,
      opt_out_requested_at TEXT,
      UNIQUE(cycle_id, member_id),
      FOREIGN KEY (cycle_id) REFERENCES rotating_fund_cycles(id),
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (member_id) REFERENCES members(id)
    );
    CREATE TABLE IF NOT EXISTS rotating_fund_payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      cycle_id INTEGER NOT NULL,
      group_id INTEGER NOT NULL,
      member_id INTEGER NOT NULL,
      meeting_id INTEGER,
      period_key TEXT NOT NULL,
      payment_type TEXT NOT NULL CHECK(payment_type IN ('CONTRIBUTION','FINE')),
      fine_id INTEGER,
      amount REAL NOT NULL CHECK(amount > 0),
      ticket_no TEXT NOT NULL UNIQUE,
      signature_name TEXT NOT NULL,
      paid_at TEXT NOT NULL,
      FOREIGN KEY (cycle_id) REFERENCES rotating_fund_cycles(id),
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (member_id) REFERENCES members(id)
    );
    CREATE TABLE IF NOT EXISTS rotating_fund_fines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      cycle_id INTEGER NOT NULL,
      group_id INTEGER NOT NULL,
      member_id INTEGER NOT NULL,
      meeting_id INTEGER,
      period_key TEXT NOT NULL,
      amount REAL NOT NULL CHECK(amount > 0),
      ticket_no TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'UNPAID' CHECK(status IN ('UNPAID','PAID')),
      created_at TEXT NOT NULL,
      paid_at TEXT,
      UNIQUE(cycle_id, member_id, period_key),
      FOREIGN KEY (cycle_id) REFERENCES rotating_fund_cycles(id),
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (member_id) REFERENCES members(id)
    );
    CREATE TABLE IF NOT EXISTS rotating_fund_declines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      cycle_id INTEGER NOT NULL,
      group_id INTEGER NOT NULL,
      meeting_id INTEGER NOT NULL,
      member_id INTEGER NOT NULL,
      ticket_no TEXT NOT NULL UNIQUE,
      reason TEXT NOT NULL DEFAULT '',
      declined_at TEXT NOT NULL,
      UNIQUE(cycle_id, meeting_id, member_id),
      FOREIGN KEY (cycle_id) REFERENCES rotating_fund_cycles(id),
      FOREIGN KEY (group_id) REFERENCES groups(id),
      FOREIGN KEY (meeting_id) REFERENCES group_meetings(id),
      FOREIGN KEY (member_id) REFERENCES members(id)
    );
    CREATE INDEX IF NOT EXISTS idx_rotating_pots_group_meeting ON rotating_fund_pots(group_id, meeting_id);
    CREATE INDEX IF NOT EXISTS idx_rotating_topups_pot ON rotating_fund_topups(pot_id);
    CREATE INDEX IF NOT EXISTS idx_rotating_payments_cycle_period ON rotating_fund_payments(cycle_id, period_key, member_id);
    CREATE TRIGGER IF NOT EXISTS rotating_fund_payments_no_update
      BEFORE UPDATE ON rotating_fund_payments BEGIN SELECT RAISE(ABORT, 'Rotating-fund payment audit records are permanent.'); END;
    CREATE TRIGGER IF NOT EXISTS rotating_fund_fines_ticket_immutable
      BEFORE UPDATE OF cycle_id, group_id, member_id, meeting_id, period_key, amount, ticket_no, created_at ON rotating_fund_fines
      BEGIN SELECT RAISE(ABORT, 'Rotating-fund fine ticket details are permanent.'); END;
    CREATE TRIGGER IF NOT EXISTS rotating_fund_declines_no_update
      BEFORE UPDATE ON rotating_fund_declines BEGIN SELECT RAISE(ABORT, 'Rotating-fund decline audit records are permanent.'); END;
    CREATE TRIGGER IF NOT EXISTS rotating_fund_topups_amount_immutable
      BEFORE UPDATE OF group_id, pot_id, giver_member_id, amount, created_at, ticket_no, signature_name ON rotating_fund_topups
      BEGIN SELECT RAISE(ABORT, 'Rotating-fund top-up details are permanent.'); END;
    CREATE TRIGGER IF NOT EXISTS rotating_fund_pots_ticket_immutable
      BEFORE UPDATE OF group_id, cycle_id, meeting_id, member_id, base_pot, selected_at, ticket_no ON rotating_fund_pots
      BEGIN SELECT RAISE(ABORT, 'Rotating-fund winner ticket details are permanent.'); END;
    CREATE TRIGGER IF NOT EXISTS rotating_fund_payout_signature_immutable
      BEFORE UPDATE OF signature_name, signed_at ON rotating_fund_pots
      WHEN OLD.signature_name IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'Winner payout acknowledgement is permanent.'); END;
    CREATE TRIGGER IF NOT EXISTS rotating_fund_paid_status_immutable
      BEFORE UPDATE OF payout_status, paid_at ON rotating_fund_pots
      WHEN OLD.payout_status = 'PAID'
      BEGIN SELECT RAISE(ABORT, 'A recorded winner payout cannot be changed.'); END;
    CREATE TRIGGER IF NOT EXISTS rotating_fund_settings_locked
      BEFORE UPDATE ON rotating_fund_settings
      WHEN EXISTS (SELECT 1 FROM rotating_fund_cycles WHERE group_id = OLD.group_id AND status = 'ACTIVE')
      BEGIN SELECT RAISE(ABORT, 'Rotating-fund settings are locked until the cycle is completed.'); END;
    CREATE TRIGGER IF NOT EXISTS rotating_fund_cycle_rules_locked
      BEFORE UPDATE OF cycle_number, base_amount, payout_timing, winners_per_meeting, contribution_frequency, fine_amount, started_at ON rotating_fund_cycles
      WHEN OLD.status = 'ACTIVE'
      BEGIN SELECT RAISE(ABORT, 'Rotating-fund rules are locked until the cycle is completed.'); END;
    CREATE TRIGGER IF NOT EXISTS rotating_fund_participant_identity_locked
      BEFORE UPDATE OF cycle_id, group_id, member_id, joined_at ON rotating_fund_participants
      BEGIN SELECT RAISE(ABORT, 'Rotating-fund enrolment identity is permanent.'); END;
    CREATE TRIGGER IF NOT EXISTS insurance_replenishment_obligation_no_update
      BEFORE UPDATE ON insurance_replenishment_obligations
      BEGIN SELECT RAISE(ABORT, 'Insurance replenishment obligations are permanent.'); END;
    CREATE TRIGGER IF NOT EXISTS insurance_replenishment_obligation_no_delete
      BEFORE DELETE ON insurance_replenishment_obligations
      BEGIN SELECT RAISE(ABORT, 'Insurance replenishment obligations are permanent.'); END;
    CREATE TRIGGER IF NOT EXISTS insurance_replenishment_payment_no_update
      BEFORE UPDATE ON insurance_replenishment_payments
      BEGIN SELECT RAISE(ABORT, 'Insurance replenishment payment audit records are permanent.'); END;
    CREATE TRIGGER IF NOT EXISTS insurance_replenishment_payment_no_delete
      BEFORE DELETE ON insurance_replenishment_payments
      BEGIN SELECT RAISE(ABORT, 'Insurance replenishment payment audit records are permanent.'); END;
    CREATE TRIGGER IF NOT EXISTS insurance_payout_clearance_audit_no_update
      BEFORE UPDATE ON insurance_payout_clearance_audit
      BEGIN SELECT RAISE(ABORT, 'Insurance payout clearance audit records are permanent.'); END;
    CREATE TRIGGER IF NOT EXISTS insurance_payout_clearance_audit_no_delete
      BEFORE DELETE ON insurance_payout_clearance_audit
      BEGIN SELECT RAISE(ABORT, 'Insurance payout clearance audit records are permanent.'); END;
  `);

  // Additive previous-loan detail migration; existing rows are preserved.
  // Supervisor setup (who, phone, access level, Allow/Block, SMS switches) lives in the Setup Rules row
  // so every backup and restore carries it to a new phone automatically.
  await addColumnIfMissing(db, 'vsla_setup_rules', 'supervisor_config', 'TEXT');
  await addColumnIfMissing(db, 'vsla_setup_rules', 'insurance_repayment_period_months', 'INTEGER NOT NULL DEFAULT 1');
  await addColumnIfMissing(db, 'vsla_setup_rules', 'insurance_replenishment_amount', 'REAL NOT NULL DEFAULT 0');
  await addColumnIfMissing(db, 'historical_migration_drafts', 'loan_issued_plus_interest', 'REAL');
  await addColumnIfMissing(db, 'historical_migration_drafts', 'loan_issued_date', 'TEXT');
  await addColumnIfMissing(db, 'historical_migration_drafts', 'loan_due_date', 'TEXT');
  await addColumnIfMissing(db, 'historical_migration_drafts', 'loan_balance_date', 'TEXT');
  await addColumnIfMissing(db, 'historical_migration_drafts', 'validation_error', "TEXT NOT NULL DEFAULT ''");
  await addColumnIfMissing(db, 'historical_member_loan_balances', 'loan_issued_plus_interest', 'REAL');
  await addColumnIfMissing(db, 'historical_member_loan_balances', 'loan_issued_date', 'TEXT');
  await addColumnIfMissing(db, 'historical_member_loan_balances', 'loan_due_date', 'TEXT');
  await addColumnIfMissing(db, 'historical_member_loan_balances', 'book_entry_date', 'TEXT');
  await addColumnIfMissing(db, 'rotating_fund_settings', 'contribution_frequency', "TEXT NOT NULL DEFAULT 'per_meeting'");
  await addColumnIfMissing(db, 'rotating_fund_settings', 'fine_amount', 'REAL NOT NULL DEFAULT 0');
  await addColumnIfMissing(db, 'rotating_fund_topups', 'ticket_no', 'TEXT');
  await addColumnIfMissing(db, 'rotating_fund_topups', 'signature_name', 'TEXT');
  await addColumnIfMissing(db, 'rotating_fund_topups', 'refund_ticket_no', 'TEXT');
  await addColumnIfMissing(db, 'rotating_fund_topups', 'refund_signature_name', 'TEXT');
  await addColumnIfMissing(db, 'rotating_fund_pots', 'cycle_id', 'INTEGER');
  await addColumnIfMissing(db, 'rotating_fund_pots', 'ticket_no', 'TEXT');
  await addColumnIfMissing(db, 'rotating_fund_pots', 'signature_name', 'TEXT');
  await addColumnIfMissing(db, 'rotating_fund_pots', 'signed_at', 'TEXT');
  await addColumnIfMissing(db, 'loan_records', 'ticket_no', 'TEXT');
  await db.execAsync(`
    DROP TRIGGER IF EXISTS rotating_fund_pots_ticket_immutable;
    CREATE TRIGGER rotating_fund_pots_ticket_immutable
      BEFORE UPDATE OF group_id, cycle_id, meeting_id, member_id, base_pot, selected_at, ticket_no ON rotating_fund_pots
      BEGIN SELECT RAISE(ABORT, 'Rotating-fund winner ticket details are permanent.'); END;
    DROP TRIGGER IF EXISTS rotating_fund_topups_amount_immutable;
    CREATE TRIGGER rotating_fund_topups_amount_immutable
      BEFORE UPDATE OF group_id, pot_id, giver_member_id, amount, created_at, ticket_no, signature_name ON rotating_fund_topups
      BEGIN SELECT RAISE(ABORT, 'Rotating-fund top-up details are permanent.'); END;
  `);

  // Indexes for historical import and member/category lookups used by Check All Records / Home.
  // Other incomes, box counts and expenditures that are NOT in the old book are entered
  // by hand here (never calculated from savings or loans).
  await db.execAsync(`
    CREATE INDEX IF NOT EXISTS idx_hist_drafts_latest
      ON historical_migration_drafts(group_id, member_id, category, import_id);

    CREATE TABLE IF NOT EXISTS manual_fund_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      amount REAL NOT NULL CHECK (amount >= 0),
      category TEXT NOT NULL CHECK (category IN ('other_income','cash_in_box_count','used_box','expenditure')),
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      created_by_member_id INTEGER,
      meeting_id INTEGER,
      is_deleted INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (group_id) REFERENCES groups(id)
    );
    CREATE INDEX IF NOT EXISTS idx_manual_fund_entries_group
      ON manual_fund_entries(group_id, category, is_deleted, id);
    CREATE INDEX IF NOT EXISTS idx_hist_drafts_group_member
      ON historical_migration_drafts(group_id, member_id, id);
    CREATE INDEX IF NOT EXISTS idx_hist_drafts_group_status
      ON historical_migration_drafts(group_id, status, member_id);
    CREATE INDEX IF NOT EXISTS idx_hist_approvals_tx
      ON historical_migration_approvals(group_id, posted_transaction_id);
    CREATE INDEX IF NOT EXISTS idx_hist_approvals_loan_balance
      ON historical_migration_approvals(group_id, posted_loan_balance_id);

    -- Audit trail of every correction. Never summed into any total.
    CREATE TABLE IF NOT EXISTS historical_corrections_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      member_id INTEGER NOT NULL,
      member_number TEXT NOT NULL DEFAULT '',
      draft_id INTEGER,
      action TEXT NOT NULL CHECK (action IN ('edit','delete','add')),
      field_changed TEXT NOT NULL,
      old_value TEXT NOT NULL DEFAULT '',
      new_value TEXT NOT NULL DEFAULT '',
      difference REAL NOT NULL DEFAULT 0,
      correction_reason TEXT NOT NULL,
      chairperson_id INTEGER NOT NULL,
      corrected_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_hist_corrections_group_member
      ON historical_corrections_log(group_id, member_id, id);

    -- The 2-minute window that starts after a correct Chairperson PIN.
    CREATE TABLE IF NOT EXISTS historical_correction_trust (
      group_id INTEGER PRIMARY KEY,
      chairperson_member_id INTEGER NOT NULL,
      trusted_until TEXT NOT NULL
    );
  `);

  // A corrected or voided draft keeps its row (for audit) but is never counted.
  await addColumnIfMissing(db, 'historical_migration_drafts', 'is_correction', 'INTEGER NOT NULL DEFAULT 0');
  await addColumnIfMissing(db, 'historical_migration_drafts', 'replaces_draft_id', 'INTEGER');
  await addColumnIfMissing(db, 'historical_migration_drafts', 'corrected_at', 'TEXT');
  await addColumnIfMissing(db, 'historical_migration_drafts', 'corrected_by_chairperson_id', 'INTEGER');
  await addColumnIfMissing(db, 'historical_migration_drafts', 'correction_reason', "TEXT NOT NULL DEFAULT ''");
  await addColumnIfMissing(db, 'historical_migration_drafts', 'previous_value', 'REAL');
  await addColumnIfMissing(db, 'historical_migration_drafts', 'voided_at', 'TEXT');
  await addColumnIfMissing(db, 'historical_migration_drafts', 'voided_by_chairperson_id', 'INTEGER');

  /* ==========================================================
     EXISTING DATABASE MIGRATIONS
     ========================================================== */

  // Backfill slot 3 for members created before slot 3 was introduced.
  await db.runAsync(
    `INSERT INTO member_next_of_kin (
      member_id, slot, name, phone, gender,
      benefit_received, locked, created_at, updated_at
    )
    SELECT m.id, 3, NULL, NULL, NULL, 0, 0, ?, ?
    FROM members m
    WHERE NOT EXISTS (
      SELECT 1 FROM member_next_of_kin k
      WHERE k.member_id = m.id AND k.slot = 3
    )`,
    now(),
    now(),
  );
  await addColumnIfMissing(
    db,
    'groups',
    'currency',
    "TEXT NOT NULL DEFAULT 'UGX'",
  );
  
  await addColumnIfMissing(
    db,
    'members',
    'gender',
    "TEXT NOT NULL DEFAULT ''",
  );

  await addColumnIfMissing(
    db,
    'members',
    'age',
    'INTEGER NOT NULL DEFAULT 0',
  );

  await addColumnIfMissing(
    db,
    'members',
    'cell',
    "TEXT NOT NULL DEFAULT ''",
  );

  await addColumnIfMissing(
    db,
    'members',
    'district',
    "TEXT NOT NULL DEFAULT ''",
  );

  await addColumnIfMissing(
    db,
    'members',
    'photo_uri',
    'TEXT',
  );

  await addColumnIfMissing(
    db,
    'members',
    'role',
    "TEXT NOT NULL DEFAULT 'member'",
  );

  await addMemberRoleColumns();

  await addColumnIfMissing(
    db,
    'group_meetings',
    'meeting_number',
    'INTEGER NOT NULL DEFAULT 1',
  );

  await addColumnIfMissing(
    db,
    'group_meetings',
    'cycle_number',
    'INTEGER NOT NULL DEFAULT 1',
  );

  await addColumnIfMissing(
    db,
    'group_meetings',
    'summary_approved',
    'INTEGER NOT NULL DEFAULT 0',
  );

  await addColumnIfMissing(
    db,
    'group_meetings',
    'summary_approved_by',
    'INTEGER',
  );

  await addColumnIfMissing(
    db,
    'group_meetings',
    'summary_approved_at',
    'TEXT',
  );

  await addColumnIfMissing(
    db,
    'group_meetings',
    'previous_meeting_reviewed',
    'INTEGER NOT NULL DEFAULT 0',
  );

  await addColumnIfMissing(
    db,
    'group_meetings',
    'previous_meeting_editable',
    'INTEGER NOT NULL DEFAULT 0',
  );

  await addColumnIfMissing(
    db,
    'group_meetings',
    'loan_fund_at_start',
    'REAL NOT NULL DEFAULT 0',
  );

  await addColumnIfMissing(
    db,
    'group_meetings',
    'insurance_fund_at_start',
    'REAL NOT NULL DEFAULT 0',
  );

  await addColumnIfMissing(
    db,
    'meeting_closures',
    'insurance_fund',
    'REAL NOT NULL DEFAULT 0',
  );

  await addColumnIfMissing(
    db,
    'meeting_closures',
    'backup_completed',
    'INTEGER NOT NULL DEFAULT 0',
  );

  await addColumnIfMissing(
    db,
    'meeting_closures',
    'backup_created_at',
    'TEXT',
  );

  await addColumnIfMissing(
    db,
    'vsla_setup_rules',
    'non_insurance_contribution',
    'REAL NOT NULL DEFAULT 0',
  );

  await addColumnIfMissing(
    db,
    'vsla_setup_rules',
    'insurance_contribution_amount',
    'REAL NOT NULL DEFAULT 0',
  );

  await addColumnIfMissing(
    db,
    'vsla_setup_rules',
    'allow_social_fund_for_loans',
    'INTEGER NOT NULL DEFAULT 0',
  );

  await addColumnIfMissing(
    db,
    'vsla_setup_rules',
    'allow_external_fund_for_loans',
    'INTEGER NOT NULL DEFAULT 0',
  );

  // Default to the existing accounting treatment for previously installed groups.
  await addColumnIfMissing(
    db,
    'vsla_setup_rules',
    'allow_fines_for_loans',
    'INTEGER NOT NULL DEFAULT 1',
  );

  await addColumnIfMissing(
    db,
    'vsla_setup_rules',
    'allow_other_income_for_loans',
    'INTEGER NOT NULL DEFAULT 1',
  );

  await addColumnIfMissing(
    db,
    'vsla_setup_rules',
    'share_out_methodology',
    "TEXT NOT NULL DEFAULT 'by_shares'",
  );

  await addColumnIfMissing(
    db,
    'vsla_setup_rules',
    'share_out_date',
    'TEXT',
  );

  // Persist the group's selected interest method without changing existing loan contracts.
  await addColumnIfMissing(
    db,
    'vsla_setup_rules',
    'loan_interest_method',
    "TEXT NOT NULL DEFAULT 'fixed'",
  );

  await addColumnIfMissing(
    db,
    'vsla_setup_rules',
    'loan_repayment_amount_mode',
    "TEXT NOT NULL DEFAULT 'flexible'",
  );

  await addColumnIfMissing(
    db,
    'vsla_setup_rules',
    'loan_repayment_period_mode',
    "TEXT NOT NULL DEFAULT 'flexible'",
  );

  await addColumnIfMissing(
    db,
    'vsla_setup_rules',
    'loan_interest_calculator',
    "TEXT NOT NULL DEFAULT 'common_vsla'",
  );

  // Snapshot the group's loan rules on each application/contract so changing
  // Setup Rules later does not silently change loans already requested.
  await addColumnIfMissing(db, 'loan_applications', 'interest_calculator', "TEXT NOT NULL DEFAULT 'standard'");
  await addColumnIfMissing(db, 'loan_applications', 'interest_period', "TEXT NOT NULL DEFAULT 'per month'");
  await addColumnIfMissing(db, 'loan_applications', 'repayment_amount_mode', "TEXT NOT NULL DEFAULT 'flexible'");
  await addColumnIfMissing(db, 'loan_applications', 'repayment_period_mode', "TEXT NOT NULL DEFAULT 'flexible'");
  await addColumnIfMissing(db, 'loan_records', 'interest_calculator', "TEXT NOT NULL DEFAULT 'standard'");
  await addColumnIfMissing(db, 'loan_records', 'repayment_amount_mode', "TEXT NOT NULL DEFAULT 'flexible'");
  await addColumnIfMissing(db, 'loan_records', 'repayment_period_mode', "TEXT NOT NULL DEFAULT 'flexible'");
  await addColumnIfMissing(db, 'loan_records', 'monthly_recalculation_enabled', 'INTEGER NOT NULL DEFAULT 0');
  await addColumnIfMissing(db, 'loan_applications', 'requested_interest_day_offset', 'INTEGER');
  await addColumnIfMissing(db, 'loan_applications', 'borrower_passcode_verified', 'INTEGER NOT NULL DEFAULT 0');
  await addColumnIfMissing(db, 'loan_applications', 'borrower_signed_at', 'TEXT');
  await addColumnIfMissing(db, 'loan_records', 'interest_anchor_date', 'TEXT');
  await addColumnIfMissing(db, 'loan_records', 'interest_day_offset', 'INTEGER');
  await addColumnIfMissing(db, 'loan_contract_interest_charges', 'scheduled_interest_date', 'TEXT');
  // Enforce one calculation per scheduled monthly period, even if the app opens
  // more than one meeting after the same interest date.
  await db.execAsync(`CREATE UNIQUE INDEX IF NOT EXISTS idx_contract_interest_schedule_once
    ON loan_contract_interest_charges(loan_id, scheduled_interest_date)
    WHERE scheduled_interest_date IS NOT NULL;`);

  await addColumnIfMissing(
    db,
    'vsla_setup_rules',
    'meeting_start_date',
    'TEXT',
  );

  await addColumnIfMissing(
    db,
    'financial_transactions',
    'collection_id',
    'INTEGER',
  );

  await addColumnIfMissing(
    db,
    'financial_transactions',
    'reversed_transaction_id',
    'INTEGER',
  );

  await addColumnIfMissing(
    db,
    'financial_transactions',
    'reversed',
    'INTEGER NOT NULL DEFAULT 0',
  );
  await addColumnIfMissing(db, 'financial_transactions', 'reversal_reason', "TEXT NOT NULL DEFAULT ''");
  // Preserve the principal/interest composition of every repayment ledger row.
  await addColumnIfMissing(db, 'financial_transactions', 'repayment_principal', 'REAL NOT NULL DEFAULT 0');
  await addColumnIfMissing(db, 'financial_transactions', 'repayment_interest', 'REAL NOT NULL DEFAULT 0');
  await addColumnIfMissing(db, 'groups', 'loan_repayment_split_migrated_at', 'TEXT');
  await addColumnIfMissing(db, 'loan_repayment_schedule', 'is_voided', 'INTEGER NOT NULL DEFAULT 0');
  await addColumnIfMissing(db, 'loan_interest_schedule_dates', 'is_voided', 'INTEGER NOT NULL DEFAULT 0');
  await addColumnIfMissing(db, 'loan_contract_interest_charges', 'is_voided', 'INTEGER NOT NULL DEFAULT 0');
  await addColumnIfMissing(db, 'meeting_loan_interest_charges', 'is_voided', 'INTEGER NOT NULL DEFAULT 0');
  await addColumnIfMissing(db, 'loan_interest_charges', 'is_voided', 'INTEGER NOT NULL DEFAULT 0');
  // Store the one-time cleanup marker on groups so it is preserved by the
  // existing group backup/restore flow without changing backup code.
  await addColumnIfMissing(db, 'groups', 'old_meeting_data_cleared_at', 'TEXT');
  await addColumnIfMissing(db, 'groups', 'old_meeting_data_clear_transactions', 'INTEGER NOT NULL DEFAULT 0');
  await addColumnIfMissing(db, 'groups', 'old_meeting_data_clear_loans', 'INTEGER NOT NULL DEFAULT 0');
  await addColumnIfMissing(db, 'historical_transaction_imports', 'is_deleted', 'INTEGER NOT NULL DEFAULT 0');
  await addColumnIfMissing(db, 'historical_transaction_imports', 'edited_at', 'TEXT');
  await addColumnIfMissing(db, 'historical_transaction_imports', 'edited_by_member_id', 'INTEGER');
  await db.runAsync(
    `UPDATE financial_transactions SET transaction_type = 'fine_payment'
     WHERE account_type = 'fines' AND transaction_type = 'fine'
       AND id IN (SELECT transaction_id FROM historical_extra_entries
                  WHERE entry_type = 'fine' AND transaction_id IS NOT NULL)`,
  );

  await db.execAsync(`
    CREATE TRIGGER IF NOT EXISTS lock_closed_cycle_transactions
    BEFORE UPDATE OF amount, reversed, member_id ON financial_transactions
    WHEN EXISTS (SELECT 1 FROM share_cycles c WHERE c.group_id = OLD.group_id AND c.closed_at IS NOT NULL AND OLD.id <= c.locked_tx_id)
    BEGIN SELECT RAISE(ABORT, 'This record belongs to a closed cycle and is locked.'); END;

    CREATE TRIGGER IF NOT EXISTS lock_closed_cycle_manual_entries
    BEFORE UPDATE OF amount, is_deleted ON manual_fund_entries
    WHEN EXISTS (SELECT 1 FROM share_cycles c WHERE c.group_id = OLD.group_id AND c.closed_at IS NOT NULL AND OLD.id <= c.locked_manual_id)
    BEGIN SELECT RAISE(ABORT, 'This record belongs to a closed cycle and is locked.'); END;
  `);

  await migrateHistoricalLoanRepaymentSplits(db);

  await ensureFinancialAccountsForAllGroups(db);

  const groups =
    await db.getAllAsync<{ id: number }>(
      `SELECT id FROM groups`,
    );

    for (const group of groups) {
    await createDefaultVSLASetupRules(
      db,
      group.id,
    );
  }

  await refreshGroupDormancy(db);

  await addColumnIfMissing(db, 'groups', 'firebase_registration_id', 'TEXT'); // legacy column; no longer used for registration
  await addColumnIfMissing(db, 'groups', 'cloudflare_group_id', 'TEXT');
  await addColumnIfMissing(db, 'groups', 'back4app_registration_id', 'TEXT');
  await addColumnIfMissing(db, 'groups', 'onboarding_mode', "TEXT NOT NULL DEFAULT 'new'");
  await addColumnIfMissing(db, 'groups', 'onboarding_locked', 'INTEGER NOT NULL DEFAULT 0');
  await addColumnIfMissing(db, 'groups', 'onboarding_locked_at', 'TEXT');

  // No meeting-based lock exists any more: re-open any group locked by the old rule.
  await db.runAsync(
    `UPDATE groups SET onboarding_locked = 0, onboarding_locked_at = NULL WHERE onboarding_locked = 1`,
  );

  await addColumnIfMissing(db, 'meeting_postponements', 'frozen_loans_json', "TEXT NOT NULL DEFAULT '[]'");
  await addColumnIfMissing(db, 'meeting_postponements', 'loans_unfrozen_at', 'TEXT');
  // Loan Freeze Rule: period_end = last cancelled date, freeze_until = last frozen date.
  await addColumnIfMissing(db, 'meeting_postponements', 'period_end', 'TEXT');
  await addColumnIfMissing(db, 'meeting_postponements', 'freeze_until', 'TEXT');
  await addColumnIfMissing(db, 'meeting_closures', 'cash_at_hand', 'REAL');
  await addColumnIfMissing(db, 'meeting_closures', 'cash_expected', 'REAL');
  await addColumnIfMissing(db, 'meeting_closures', 'cash_balanced', 'INTEGER NOT NULL DEFAULT 0');
  await addColumnIfMissing(db, 'meeting_closures', 'reconciliation_note', "TEXT NOT NULL DEFAULT ''");
  await addColumnIfMissing(db, 'financial_collection_items', 'is_corrected', 'INTEGER NOT NULL DEFAULT 0');

  /*
   * Existing meetings from an older database did not have
   * meeting numbers. Give them permanent sequential numbers.
   */
  for (const group of groups) {
    const meetings =
      await db.getAllAsync<{
        id: number;
        meeting_number: number;
      }>(
        `SELECT id, meeting_number
         FROM group_meetings
         WHERE group_id = ?
         ORDER BY id ASC`,
        group.id,
      );

    let number = 1;

    for (const meeting of meetings) {
      await db.runAsync(
        `UPDATE group_meetings
         SET meeting_number = ?
         WHERE id = ?`,
        number,
        meeting.id,
      );

      number += 1;
    }
  }

  // Speed: the per-member and per-meeting look-ups that screens repeat.
  await db.execAsync(`
    CREATE INDEX IF NOT EXISTS idx_speed_tx_group_member
      ON financial_transactions(group_id, member_id, account_type);
    CREATE INDEX IF NOT EXISTS idx_speed_tx_meeting
      ON financial_transactions(meeting_id);
    CREATE INDEX IF NOT EXISTS idx_speed_loans_member
      ON loan_records(group_id, member_id);
    CREATE INDEX IF NOT EXISTS idx_speed_schedule_loan
      ON loan_repayment_schedule(loan_id);
    CREATE INDEX IF NOT EXISTS idx_speed_interest_member
      ON loan_interest_charges(group_id, member_id);
    CREATE INDEX IF NOT EXISTS idx_speed_meeting_interest_member
      ON meeting_loan_interest_charges(group_id, member_id);
    CREATE INDEX IF NOT EXISTS idx_speed_history_member
      ON historical_transaction_imports(group_id, member_id, historical_type);
  `);

  return db;
}

/* ============================================================
   HISTORICAL PASSBOOK / LOAN-BOOK IMPORT
   ============================================================ */

export type HistoricalFinancialType = 'savings' | 'loan_disbursement' | 'loan_repayment';

export type HistoricalFinancialTransactionInput = {
  member_id: number;
  historical_type: HistoricalFinancialType;
  amount: number;
  transaction_date: string; // YYYY-MM-DD, as written in the physical book
  source_reference: string; // unique group-wide reference, e.g. PBOOK-04-LINE-02
  source_notes?: string;
  share_count?: number | null;
  share_value?: number | null;
  loan_due_date?: string | null;
  historical_interest?: number | null;
};

export type HistoricalFinancialTransactionRecord = {
  id: number;
  group_id: number;
  member_id: number;
  member_name: string;
  member_number: string;
  transaction_id: number;
  historical_type: HistoricalFinancialType;
  amount: number;
  transaction_date: string;
  share_count: number | null;
  share_value: number | null;
  loan_due_date: string | null;
  historical_interest: number;
  source_reference: string;
  source_notes: string;
  imported_at: string;
};

function validIsoDateOnly(value: string | null | undefined): boolean {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T12:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/**
 * LEGACY HISTORICAL IMPORTS ARE READ-ONLY.
 *
 * Keep historical_transaction_imports and its existing rows in place because
 * member balances, summaries, passbooks and backups still depend on them.
 * New historical ledger entries must go through the replacement review and
 * approval workflow. Do not write to this legacy table from this API.
 */
export async function recordHistoricalFinancialTransaction(
  groupId: number,
  input: HistoricalFinancialTransactionInput,
): Promise<number> {
  void groupId;
  void input;
  throw new Error('The old historical import function is disabled. Use the new historical ledger review and approval process.');

  // Retained below for source-history only; unreachable while legacy imports
  // are disabled. Existing rows remain available to read-only calculations.
  const db = await getDatabase();
  const type = input.historical_type;
  const amount = Number(input.amount);
  const sourceReference = normalizeText(input.source_reference);
  const notes = normalizeText(input.source_notes);
  const transactionDate = normalizeText(input.transaction_date);
  const shareCount = input.share_count == null ? null : Number(input.share_count);
  const shareValue = input.share_value == null ? null : Number(input.share_value);
  const dueDate = normalizeText(input.loan_due_date || '') || null;
  const historicalInterest = Number(input.historical_interest ?? 0);

  if (!Number.isInteger(groupId) || groupId <= 0) throw new Error('Select a valid group.');
  if (!Number.isInteger(input.member_id) || input.member_id <= 0) throw new Error('Select a valid member.');
  if (!['savings', 'loan_disbursement', 'loan_repayment'].includes(type)) throw new Error('Select a valid historical transaction type.');
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('Amount must be greater than zero.');
  if (!validIsoDateOnly(transactionDate)) throw new Error('Transaction date must be a real date in YYYY-MM-DD format.');
  const localNow = new Date();
  const localToday = `${localNow.getFullYear()}-${String(localNow.getMonth() + 1).padStart(2, '0')}-${String(localNow.getDate()).padStart(2, '0')}`;
  if (transactionDate > localToday) throw new Error('A historical transaction date cannot be in the future.');
  // The physical-book reference is optional in the illiterate-friendly UI; retain an internal unique ID for audit and duplicate-safe storage.
  const storedSourceReference = sourceReference || `AUTO-${groupId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  if (storedSourceReference.length > 120) throw new Error('The internal reference must be 120 characters or fewer.');
  if (!Number.isFinite(historicalInterest) || historicalInterest < 0) throw new Error('Historical interest must be zero or greater.');
  if (dueDate && !validIsoDateOnly(dueDate)) throw new Error('Loan due date must be a real date in YYYY-MM-DD format.');

  if (type === 'savings') {
    if (!Number.isInteger(shareCount) || Number(shareCount) < 1) throw new Error('For a historical savings entry, enter the whole number of shares recorded in the book.');
    if (!Number.isFinite(shareValue) || Number(shareValue) <= 0) throw new Error('Enter the share value that applied on that historical date.');
    const expectedAmount = Number(shareCount) * Number(shareValue);
    if (Math.abs(expectedAmount - amount) > 0.01) {
      throw new Error(`The amount in the book should match shares × historical share value (${expectedAmount.toLocaleString()}). Check the entry before importing.`);
    }
  } else if (shareCount != null || shareValue != null) {
    throw new Error('Share count and share value should only be entered for savings entries.');
  }

  const member = await db.getFirstAsync<{ id: number; group_id: number; full_name: string }>(
    `SELECT id, group_id, full_name FROM members WHERE id = ? AND group_id = ? LIMIT 1`,
    input.member_id, groupId,
  );
  if (!member) throw new Error('The selected member does not belong to this group.');
  const duplicate = await db.getFirstAsync<{ id: number }>(
    `SELECT id FROM historical_transaction_imports WHERE group_id = ? AND source_reference = ? COLLATE NOCASE LIMIT 1`,
    groupId, storedSourceReference,
  );
  if (duplicate) throw new Error('That internal entry reference already exists. Refresh the records and try again.');

  const accountType: FinancialAccountType = type === 'savings'
    ? 'savings'
    : type === 'loan_disbursement' ? 'loan_fund' : 'loan_repayment';
  const transactionType = type === 'savings'
    ? 'savings_contribution'
    : type === 'loan_disbursement' ? 'loan_issued' : 'loan_repayment';
  const signedAmount = type === 'loan_disbursement' ? -Math.abs(amount) : amount;
  // Noon UTC prevents the date-only book date shifting to the previous/next day
  // when viewed on devices in different time zones.
  const ledgerDate = `${transactionDate}T12:00:00.000Z`;
  const timestamp = now();
  let transactionId = 0;

  await db.withTransactionAsync(async () => {
    const duplicateInside = await db.getFirstAsync<{ id: number }>(
      `SELECT id FROM historical_transaction_imports WHERE group_id = ? AND source_reference = ? COLLATE NOCASE LIMIT 1`,
      groupId, storedSourceReference,
    );
    if (duplicateInside) throw new Error('That internal entry reference already exists. Refresh the records and try again.');

    await ensureFinancialAccountsForGroup(db, groupId);
    const inserted = await db.runAsync(
      `INSERT INTO financial_transactions (
        group_id, account_type, amount, reason, member_id, meeting_id,
        collection_id, transaction_type, reversed_transaction_id, reversed, created_at
      ) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, NULL, 0, ?)`,
      groupId, accountType, signedAmount,
      `Historical ${type.replace('_', ' ')} — ${storedSourceReference}${notes ? ` — ${notes}` : ''}`,
      input.member_id, transactionType, ledgerDate,
    );
    transactionId = inserted.lastInsertRowId;

    await db.runAsync(
      `UPDATE financial_accounts SET balance = balance + ?, updated_at = ? WHERE group_id = ? AND account_type = ?`,
      signedAmount, timestamp, groupId, accountType,
    );

    await db.runAsync(
      `INSERT INTO historical_transaction_imports (
        group_id, member_id, transaction_id, historical_type, amount, transaction_date,
        share_count, share_value, loan_due_date, historical_interest,
        source_reference, source_notes, imported_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      groupId, input.member_id, transactionId, type, amount, transactionDate,
      type === 'savings' ? shareCount : null,
      type === 'savings' ? shareValue : null,
      type === 'loan_disbursement' ? dueDate : null,
      type === 'loan_disbursement' ? historicalInterest : 0,
      storedSourceReference, notes, timestamp,
    );

    await addPassbookEntry(
      db, groupId, input.member_id, null, transactionId,
      type === 'savings' ? 'savings_contribution' : type === 'loan_disbursement' ? 'loan_issued' : 'loan_repayment',
      amount,
      `Historical ${type.replace('_', ' ')} — ${storedSourceReference}${notes ? ` — ${notes}` : ''}`,
      ledgerDate,
    );

    // Backdated passbook rows change the chronological running balance.
    // Rebuild the member's displayed running balances in date order rather than
    // leaving later entries with balances calculated before this import.
    const passbookRows = await db.getAllAsync<{ id: number; amount: number }>(
      `SELECT id, amount FROM member_passbook_records
       WHERE group_id = ? AND member_id = ? ORDER BY created_at ASC, id ASC`,
      groupId, input.member_id,
    );
    let runningPassbookBalance = 0;
    for (const row of passbookRows) {
      runningPassbookBalance += Number(row.amount) || 0;
      await db.runAsync(`UPDATE member_passbook_records SET balance_after = ? WHERE id = ?`, runningPassbookBalance, row.id);
    }

    await db.runAsync(`UPDATE groups SET last_activity_at = ? WHERE id = ?`, timestamp, groupId);
  });

  return transactionId;
}

export async function getHistoricalFinancialTransactions(
  groupId: number,
  limit = 100,
): Promise<HistoricalFinancialTransactionRecord[]> {
  const db = await getDatabase();
  const safeLimit = Math.max(1, Math.min(500, Math.floor(Number(limit) || 100)));
  return db.getAllAsync<HistoricalFinancialTransactionRecord>(
    `SELECT h.*, m.full_name AS member_name, m.member_number
     FROM historical_transaction_imports h
     JOIN members m ON m.id = h.member_id AND m.group_id = h.group_id
     WHERE h.group_id = ? AND COALESCE(h.is_deleted, 0) = 0
     ORDER BY h.transaction_date DESC, h.id DESC
     LIMIT ?`,
    groupId, safeLimit,
  );
}

export type HistoricalFinancialSummary = {
  records: number;
  savings: number;
  loanDisbursements: number;
  loanRepayments: number;
  recordedHistoricalInterest: number;
  fines: number;
  insurance: number;
  externalLoans: number;
  /** Previous Loan total, taken from the latest confirmed historical rows. */
  loanBalances?: number;
};

export type HistoricalAmounts = {
  savings: number; previousLoan: number; currentLoan: number;
  paid: number; fines: number; insurance: number;
};

/**
 * Old-book totals. The top-level amounts use the latest CONFIRMED row per
 * member/category (status 'approved'); `posted` uses the latest non-rejected
 * row, including entries not yet confirmed. Voided/deleted rows are never counted.
 */
export type HistoricalChecklistTotals = HistoricalAmounts & {
  members: number;
  records: number;          // every counted row (confirmed + posted)
  confirmedRecords: number;
  postedRecords: number;    // typed in, NOT yet confirmed
  allConfirmed: boolean;    // there are records and none is waiting for confirmation
  // PENDING only when records exist but NONE is confirmed yet.
  historicalPending: boolean;
  posted: HistoricalAmounts;
  // Same numbers everywhere: external loans, Fund Balance and its parts.
  totalPaid: number;        // = previousLoan - currentLoan
  externalLoans: number;
  cashInBox: number | null; // null until the box has been counted (Loan Fund PENDING)
  loanFundPending: boolean;
  fundBalance: number | null;
  fund: FundBreakdown;
  // Entries that sit in the books but NOT in Check All Records. They are never counted.
  orphanEntries: number;
};

type TotalsScope = 'confirmed' | 'posted';

/**
 * For each member and historical category, count only that member's latest
 * row in the selected scope. Confirmed totals use approved rows only; posted
 * totals also include the latest row still awaiting confirmation. Rejected
 * rows are void and can never win the latest-row selection.
 */
async function sumLatestHistoricalDrafts(
  db: SQLite.SQLiteDatabase, groupId: number, scope: TotalsScope,
): Promise<HistoricalAmounts> {
  const inScope = scope === 'confirmed' ? "d.status = 'approved'" : "d.status <> 'rejected'";
  const newerInScope = scope === 'confirmed' ? "newer.status = 'approved'" : "newer.status <> 'rejected'";
  const rows = await db.getAllAsync<{ category: string; total: number }>(
    `SELECT d.category AS category, COALESCE(SUM(d.amount), 0) AS total
     FROM historical_migration_drafts d
     JOIN members m
       ON m.id = d.member_id AND m.group_id = ?
     WHERE d.group_id = ? AND d.member_id IS NOT NULL
       AND d.category IN ('savings','previous_loan_balance','loan_issued','fine','insurance')
       AND ${inScope}
       AND NOT EXISTS (
         SELECT 1 FROM historical_migration_drafts newer
         WHERE newer.group_id = d.group_id
           AND newer.member_id = d.member_id
           AND newer.category = d.category
           AND ${newerInScope}
           AND (newer.import_id > d.import_id
             OR (newer.import_id = d.import_id AND newer.id > d.id))
       )
     GROUP BY d.category`,
    groupId, groupId,
  );
  const by: Record<string, number> = {};
  for (const r of rows) by[r.category] = Number(r.total) || 0;
  const previousLoan = by.previous_loan_balance ?? 0;
  const currentLoan = by.loan_issued ?? 0;
  return {
    savings: by.savings ?? 0,
    previousLoan,
    currentLoan,
    paid: Math.max(0, previousLoan - currentLoan),
    fines: by.fine ?? 0,
    insurance: by.insurance ?? 0,
  };
}

export async function getHistoricalChecklistTotals(groupId: number): Promise<HistoricalChecklistTotals> {
  const db = await getDatabase();
  const confirmed = await sumLatestHistoricalDrafts(db, groupId, 'confirmed');
  const posted = await sumLatestHistoricalDrafts(db, groupId, 'posted');
  const memberRow = await db.getFirstAsync<{ c: number }>(
    `SELECT COUNT(*) AS c FROM members WHERE group_id = ? AND status = 'active'`, groupId,
  );
  const counts = await db.getFirstAsync<{ confirmed: number; waiting: number }>(
    `SELECT COALESCE(SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END), 0) AS confirmed,
            COALESCE(SUM(CASE WHEN status NOT IN ('approved','rejected') THEN 1 ELSE 0 END), 0) AS waiting
     FROM historical_migration_drafts WHERE group_id = ?`, groupId,
  );
  const confirmedRecords = Number(counts?.confirmed) || 0;
  const postedRecords = Number(counts?.waiting) || 0;
  const records = confirmedRecords + postedRecords;
  const fund = await getFundBreakdown(groupId, confirmed);
  const orphans = await db.getFirstAsync<{ legacy: number; extras: number; snapshots: number }>(
    `SELECT
       (SELECT COUNT(*) FROM historical_transaction_imports h
         WHERE h.group_id = ?1 AND COALESCE(h.is_deleted, 0) = 0) AS legacy,
       (SELECT COUNT(*) FROM historical_extra_entries e
         WHERE e.group_id = ?1 AND e.is_deleted = 0 AND e.entry_type IN ('fine', 'insurance')
           AND NOT EXISTS (SELECT 1 FROM historical_migration_approvals a
                           WHERE a.group_id = e.group_id AND a.posted_transaction_id = e.transaction_id)) AS extras,
       (SELECT COUNT(*) FROM historical_member_loan_balances b
         WHERE b.group_id = ?1 AND b.is_deleted = 0
           AND NOT EXISTS (SELECT 1 FROM historical_migration_approvals a
                           WHERE a.group_id = b.group_id AND a.posted_loan_balance_id = b.id)) AS snapshots`,
    groupId,
  );
  return {
    ...confirmed,
    members: Number(memberRow?.c) || 0,
    records, confirmedRecords, postedRecords,
    allConfirmed: records > 0 && postedRecords === 0,
    historicalPending: records > 0 && confirmedRecords === 0,
    posted,
    totalPaid: confirmed.paid,
    externalLoans: fund.externalLoan,
    cashInBox: fund.cashInBox,
    loanFundPending: fund.loanFundPending,
    fundBalance: fund.fundBalance,
    fund,
    orphanEntries: (Number(orphans?.legacy) || 0) + (Number(orphans?.extras) || 0) + (Number(orphans?.snapshots) || 0),
  };
}

/** Name used in the project brief. Same function, same numbers, everywhere. */
export const getHistoricalGroupTotals = getHistoricalChecklistTotals;

/* ============================================================
   MANUAL FUND ENTRIES (other incomes / box count / expenditure)
   ============================================================ */

export type ManualFundCategory = 'other_income' | 'cash_in_box_count' | 'used_box' | 'expenditure';

export type ManualFundEntry = {
  id: number; group_id: number; title: string; amount: number;
  category: ManualFundCategory; note: string; created_at: string;
  created_by_member_id: number | null; meeting_id: number | null; is_deleted: number;
};

export async function addManualFundEntry(input: {
  group_id: number; title: string; amount: number; category: ManualFundCategory;
  note?: string; created_by_member_id?: number | null; meeting_id?: number | null;
}): Promise<number> {
  const amount = Number(input.amount);
  const title = String(input.title ?? '').trim();
  if (!title) throw new Error('Enter a title for this entry.');
  if (!Number.isFinite(amount) || amount < 0) throw new Error('Enter a valid amount.');
  const db = await getDatabase();
  const res = await db.runAsync(
    `INSERT INTO manual_fund_entries (group_id, title, amount, category, note, created_at, created_by_member_id, meeting_id, is_deleted)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    input.group_id, title, amount, input.category, String(input.note ?? '').trim(), now(),
    input.created_by_member_id ?? null, input.meeting_id ?? null,
  );
  return Number(res.lastInsertRowId);
}

export async function getManualFundEntries(groupId: number): Promise<ManualFundEntry[]> {
  const db = await getDatabase();
  return db.getAllAsync<ManualFundEntry>(
    `SELECT * FROM manual_fund_entries WHERE group_id = ? AND is_deleted = 0 ORDER BY id DESC`, groupId,
  );
}

export async function deleteManualFundEntry(groupId: number, id: number): Promise<void> {
  const db = await getDatabase();
  await db.runAsync(`UPDATE manual_fund_entries SET is_deleted = 1 WHERE id = ? AND group_id = ?`, id, groupId);
}

export type FundBreakdown = {
  loanFundPending: boolean;       // true until a box cash count has been entered
  cashInBox: number | null;       // latest cash_in_box_count (a new count REPLACES the old one)
  income: number;                 // manual other income + confirmed old-book "other money received"
  externalLoan: number;           // external funds still owed (received less repaid)
  expenditure: number;            // manual expenditure + confirmed old-book "money spent"
  usedBox: number;                // shown for information, NOT part of the formula
  loanFund: number | null;        // eligible lending pool after Setup Rules and expenditure.
  currentLoan: number;
  finesFund: number;
  insuranceFund: number;          // kept SEPARATE: it is not part of Fund Balance
  fundBalance: number | null;     // null while pending
};

/**
 * Fund Balance = Cash in Box + Current Loan + External Loan + Income + Fines - Expenditure
 * Insurance stays separate (shown on its own, never added in).
 * It is PENDING until the cash in the box has been counted.
 */
export async function getFundBreakdown(
  groupId: number,
  hist: HistoricalAmounts,
): Promise<FundBreakdown> {
  const db = await getDatabase();
  const manual = await db.getAllAsync<{ category: string; total: number }>(
    `SELECT category, COALESCE(SUM(amount), 0) AS total
     FROM manual_fund_entries
     WHERE group_id = ? AND is_deleted = 0 AND category IN ('other_income','expenditure','used_box')
     GROUP BY category`, groupId,
  );
  // Old-book "Other money received" / "Money spent" that have been CONFIRMED.
  const recorded = await db.getAllAsync<{ category: string; total: number }>(
    `SELECT category, COALESCE(SUM(amount), 0) AS total
     FROM historical_migration_drafts
     WHERE group_id = ? AND status = 'approved' AND category IN ('group_income','group_expense')
     GROUP BY category`, groupId,
  );
  const by: Record<string, number> = {};
  for (const r of manual) by[r.category] = Number(r.total) || 0;
  for (const r of recorded) by[r.category] = Number(r.total) || 0;
  const otherIncomeLedger = await db.getFirstAsync<{ total: number }>(
    `SELECT COALESCE(SUM(amount), 0) AS total FROM financial_transactions
     WHERE group_id = ? AND account_type = 'loan_fund' AND transaction_type = 'income' AND reversed = 0`,
    groupId,
  );
  const income = (by.other_income ?? 0) + (by.group_income ?? 0) + (Number(otherIncomeLedger?.total) || 0);
  const expenditure = (by.expenditure ?? 0) + (by.group_expense ?? 0);
  const externalLoan = (await getExternalFundStatus(groupId)).outstanding;
  const usedBox = by.used_box ?? 0;
  const totalFund = await getTotalFund(groupId);
  const cashInBox = totalFund.cashInBox;
  const pending = !totalFund.hasPreviousBoxCount;
  return {
    loanFundPending: pending, cashInBox, income, externalLoan, expenditure, usedBox,
    loanFund: totalFund.loanFund, currentLoan: totalFund.loansOut, finesFund: hist.fines,
    insuranceFund: hist.insurance, fundBalance: totalFund.totalFund,
  };
}

/* ============================================================
   HISTORICAL CORRECTIONS (Chairperson PIN, 2-minute trust)
   A wrong entry can be corrected at ANY time, even after it was confirmed.
   The corrected row is updated in place (or voided and replaced), the posted
   ledger is adjusted to match, and one audit row is written. Voided rows have
   status 'rejected' and are never counted in any total.
   ============================================================ */

export type CorrectionReasonCode = 'typing_error' | 'wrong_member' | 'wrong_amount' | 'double_entry' | 'other';

export const CORRECTION_REASONS: Array<{ code: CorrectionReasonCode; label: string }> = [
  { code: 'typing_error', label: 'Typing error' },
  { code: 'wrong_member', label: 'Wrong member' },
  { code: 'wrong_amount', label: 'Wrong amount' },
  { code: 'double_entry', label: 'Double entry' },
  { code: 'other', label: 'Other' },
];

const CORRECTION_TRUST_MS = 2 * 60 * 1000;

export type HistoricalCorrectionLogRow = {
  id: number; group_id: number; member_id: number; member_number: string;
  draft_id: number | null; action: 'edit' | 'delete' | 'add'; field_changed: string;
  old_value: string; new_value: string; difference: number; correction_reason: string;
  chairperson_id: number; corrected_at: string;
};

export type HistoricalUnlockResult =
  | { success: true; trusted_until: string }
  | Extract<HistoricalChairpersonPinResult, { success: false }>;

/** Starts (or restarts) the 2-minute window for the Chairperson who just proved the PIN. */
export async function grantHistoricalCorrectionTrust(groupId: number, chairpersonMemberId: number): Promise<string> {
  const db = await getDatabase();
  const until = new Date(Date.now() + CORRECTION_TRUST_MS).toISOString();
  await db.runAsync(
    `INSERT INTO historical_correction_trust (group_id, chairperson_member_id, trusted_until)
     VALUES (?, ?, ?)
     ON CONFLICT(group_id) DO UPDATE SET
       chairperson_member_id = excluded.chairperson_member_id,
       trusted_until = excluded.trusted_until`,
    groupId, chairpersonMemberId, until,
  );
  return until;
}

/** Reuses the existing Chairperson PIN check. A wrong PIN changes nothing. */
export async function unlockHistoricalCorrections(
  groupId: number, chairpersonMemberId: number, pin: string,
): Promise<HistoricalUnlockResult> {
  const auth = await verifyHistoricalChairpersonPin(groupId, chairpersonMemberId, pin);
  if (auth.success === false) return auth;
  const trusted_until = await grantHistoricalCorrectionTrust(groupId, chairpersonMemberId);
  return { success: true, trusted_until };
}

export async function getHistoricalCorrectionTrust(
  groupId: number,
): Promise<{ chairperson_member_id: number; trusted_until: string } | null> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<{ chairperson_member_id: number; trusted_until: string }>(
    'SELECT chairperson_member_id, trusted_until FROM historical_correction_trust WHERE group_id = ? LIMIT 1', groupId,
  );
  if (!row || new Date(row.trusted_until).getTime() <= Date.now()) return null;
  return { chairperson_member_id: Number(row.chairperson_member_id), trusted_until: row.trusted_until };
}

async function requireCorrectionTrust(groupId: number): Promise<number> {
  const trust = await getHistoricalCorrectionTrust(groupId);
  if (!trust) throw new Error('Correction Requires Chairperson Approval. Enter the Chairperson PIN first.');
  return trust.chairperson_member_id;
}

function buildCorrectionReason(code: CorrectionReasonCode, text: string): string {
  const entry = CORRECTION_REASONS.find((r) => r.code === code);
  if (!entry) throw new Error('Select the reason for the correction.');
  const detail = String(text ?? '').trim();
  if (!detail) throw new Error('Please explain the correction.');
  return `${entry.label}: ${detail}`;
}

type CorrectionDraftRow = HistoricalMigrationDraft & { member_id: number };
type CorrectionApprovalRow = {
  id: number; posting_kind: string;
  posted_transaction_id: number | null; posted_loan_balance_id: number | null;
};

async function writeCorrectionLog(db: SQLite.SQLiteDatabase, row: {
  group_id: number; member_id: number; member_number: string; draft_id: number | null;
  action: 'edit' | 'delete' | 'add'; field_changed: string; old_value: string; new_value: string;
  difference: number; reason: string; chairperson_id: number; at: string;
}): Promise<void> {
  await db.runAsync(
    `INSERT INTO historical_corrections_log
       (group_id, member_id, member_number, draft_id, action, field_changed, old_value, new_value,
        difference, correction_reason, chairperson_id, corrected_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.group_id, row.member_id, row.member_number, row.draft_id, row.action, row.field_changed,
    row.old_value, row.new_value, row.difference, row.reason, row.chairperson_id, row.at,
  );
}

const CATEGORY_LABEL: Record<string, string> = {
  savings: 'Savings', previous_loan_balance: 'Previous Loan', loan_issued: 'Current Loan',
  fine: 'Fines', insurance: 'Insurance',
};

/**
 * Historical migration postings are retained for audit. When a newer row for
 * the same member/category is approved, only that latest approved row remains
 * active in calculated financial balances; ordinary live transactions remain
 * additive and untouched.
 */
const HISTORICAL_SUPERSEDED_TRANSACTION_FILTER = `NOT EXISTS (
  SELECT 1
  FROM historical_migration_approvals hma
  JOIN historical_migration_drafts hmd
    ON hmd.id = hma.draft_id AND hmd.group_id = hma.group_id
  WHERE hma.group_id = ft.group_id
    AND hma.posted_transaction_id = ft.id
    AND hmd.member_id IS NOT NULL
    AND hmd.category IN ('savings','loan_issued','fine','insurance')
    AND EXISTS (
      SELECT 1 FROM historical_migration_drafts newer
      WHERE newer.group_id = hmd.group_id
        AND newer.member_id = hmd.member_id
        AND newer.category = hmd.category
        AND newer.status = 'approved'
        AND (newer.import_id > hmd.import_id
          OR (newer.import_id = hmd.import_id AND newer.id > hmd.id))
    )
)`;

async function getApprovalForDraft(db: SQLite.SQLiteDatabase, draftId: number): Promise<CorrectionApprovalRow | null> {
  return db.getFirstAsync<CorrectionApprovalRow>(
    `SELECT id, posting_kind, posted_transaction_id, posted_loan_balance_id
     FROM historical_migration_approvals WHERE draft_id = ? LIMIT 1`, draftId,
  );
}

/** Changes the amount of ONE draft and, if it was confirmed, the ledger posting made from it. */
async function applyDraftAmountChange(
  db: SQLite.SQLiteDatabase, groupId: number, draft: CorrectionDraftRow,
  approval: CorrectionApprovalRow | null, newAmount: number, chairId: number, reason: string, at: string,
): Promise<void> {
  const oldAmount = Number(draft.amount);
  if (approval) {
    if (approval.posting_kind === 'opening_savings_balance') {
      await db.runAsync(
        'UPDATE member_opening_balances SET opening_savings = ? WHERE group_id = ? AND member_id = ?',
        newAmount, groupId, draft.member_id,
      );
    } else if (approval.posting_kind === 'loan_balance_snapshot' && approval.posted_loan_balance_id) {
      await db.runAsync(
        `UPDATE historical_member_loan_balances
         SET balance = ?, loan_issued_plus_interest = ?, edited_at = ?, edited_by_member_id = ?
         WHERE id = ?`,
        newAmount, newAmount, at, chairId, approval.posted_loan_balance_id,
      );
    } else if (approval.posting_kind === 'financial_transaction' && approval.posted_transaction_id) {
      const isIssue = draft.category === 'loan_issued';
      const oldSigned = isIssue ? -oldAmount : oldAmount;
      const newSigned = isIssue ? -newAmount : newAmount;
      const tx = await db.getFirstAsync<{ account_type: string }>(
        'SELECT account_type FROM financial_transactions WHERE id = ?', approval.posted_transaction_id,
      );
      await db.runAsync('UPDATE financial_transactions SET amount = ? WHERE id = ?', newSigned, approval.posted_transaction_id);
      if (tx) {
        await db.runAsync(
          'UPDATE financial_accounts SET balance = balance + ?, updated_at = ? WHERE group_id = ? AND account_type = ?',
          newSigned - oldSigned, at, groupId, tx.account_type,
        );
      }
      const pb = await db.getFirstAsync<{ id: number; amount: number }>(
        'SELECT id, amount FROM member_passbook_records WHERE transaction_id = ? LIMIT 1', approval.posted_transaction_id,
      );
      if (pb) {
        const pbNew = isIssue ? newAmount : newSigned;
        await db.runAsync('UPDATE member_passbook_records SET amount = ? WHERE id = ?', pbNew, pb.id);
        await db.runAsync(
          'UPDATE member_passbook_records SET balance_after = balance_after + ? WHERE member_id = ? AND id >= ?',
          pbNew - Number(pb.amount), draft.member_id, pb.id,
        );
      }
      await db.runAsync('UPDATE historical_extra_entries SET amount = ? WHERE transaction_id = ?', newAmount, approval.posted_transaction_id);
    }
  }
  await db.runAsync(
    `UPDATE historical_migration_drafts
     SET amount = ?,
         loan_issued_plus_interest = CASE WHEN category = 'previous_loan_balance' THEN ? ELSE loan_issued_plus_interest END,
         previous_value = ?, is_correction = 1, corrected_at = ?, corrected_by_chairperson_id = ?,
         correction_reason = ?, updated_at = ?
     WHERE id = ? AND group_id = ?`,
    newAmount, newAmount, oldAmount, at, chairId, reason, at, draft.id, groupId,
  );
}

/** Removes ONE draft from every total: ledger posting reversed, row voided (status 'rejected'). */
async function voidDraft(
  db: SQLite.SQLiteDatabase, groupId: number, draft: CorrectionDraftRow,
  approval: CorrectionApprovalRow | null, chairId: number, reason: string, at: string,
): Promise<void> {
  const oldAmount = Number(draft.amount);
  if (approval) {
    if (approval.posting_kind === 'opening_savings_balance') {
      await db.runAsync(
        'UPDATE member_opening_balances SET opening_savings = 0 WHERE group_id = ? AND member_id = ?',
        groupId, draft.member_id,
      );
    } else if (approval.posting_kind === 'loan_balance_snapshot' && approval.posted_loan_balance_id) {
      await db.runAsync(
        'UPDATE historical_member_loan_balances SET is_deleted = 1, edited_at = ?, edited_by_member_id = ? WHERE id = ?',
        at, chairId, approval.posted_loan_balance_id,
      );
    } else if (approval.posting_kind === 'financial_transaction' && approval.posted_transaction_id) {
      const isIssue = draft.category === 'loan_issued';
      const oldSigned = isIssue ? -oldAmount : oldAmount;
      const tx = await db.getFirstAsync<{ account_type: string }>(
        'SELECT account_type FROM financial_transactions WHERE id = ?', approval.posted_transaction_id,
      );
      await db.runAsync('UPDATE financial_transactions SET reversed = 1 WHERE id = ?', approval.posted_transaction_id);
      if (tx) {
        await db.runAsync(
          'UPDATE financial_accounts SET balance = balance - ?, updated_at = ? WHERE group_id = ? AND account_type = ?',
          oldSigned, at, groupId, tx.account_type,
        );
      }
      const pb = await db.getFirstAsync<{ id: number; amount: number }>(
        'SELECT id, amount FROM member_passbook_records WHERE transaction_id = ? LIMIT 1', approval.posted_transaction_id,
      );
      if (pb) {
        await db.runAsync(
          'UPDATE member_passbook_records SET balance_after = balance_after - ? WHERE member_id = ? AND id > ?',
          Number(pb.amount), draft.member_id, pb.id,
        );
        await db.runAsync('DELETE FROM member_passbook_records WHERE id = ?', pb.id);
      }
      await db.runAsync('UPDATE historical_extra_entries SET is_deleted = 1 WHERE transaction_id = ?', approval.posted_transaction_id);
    }
  }
  await db.runAsync(
    `UPDATE historical_migration_drafts
     SET status = 'rejected', validation_error = '', previous_value = ?, voided_at = ?,
         voided_by_chairperson_id = ?, correction_reason = ?, updated_at = ?
     WHERE id = ? AND group_id = ?`,
    oldAmount, at, chairId, reason, at, draft.id, groupId,
  );
}

type CorrectableCategory = 'savings' | 'previous_loan_balance' | 'loan_issued' | 'fine' | 'insurance';

/** Writes a NEW confirmed draft (is_correction = 1) and posts it to the ledger like a normal confirmation. */
async function insertConfirmedCorrection(
  db: SQLite.SQLiteDatabase, groupId: number,
  member: { id: number; member_number: string; full_name: string },
  input: {
    category: CorrectableCategory; amount: number; import_id: number; transaction_date: string;
    loan_issued_date?: string | null; loan_due_date?: string | null; loan_balance_date?: string | null;
    replaces_draft_id?: number | null;
  },
  chairId: number, reason: string, at: string,
): Promise<number> {
  await ensureFinancialAccountsForGroup(db, groupId);
  const amount = input.amount;
  const isPrev = input.category === 'previous_loan_balance';
  const ins = await db.runAsync(
    `INSERT INTO historical_migration_drafts
       (import_id, group_id, member_id, member_name, member_number, category, transaction_date, amount,
        loan_issued_plus_interest, loan_issued_date, loan_due_date, loan_balance_date, is_opening_balance,
        description, source_reference, status, created_at, updated_at,
        is_correction, replaces_draft_id, corrected_at, corrected_by_chairperson_id, correction_reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, '', 'approved', ?, ?, 1, ?, ?, ?, ?)`,
    input.import_id, groupId, member.id, member.full_name, member.member_number, input.category,
    input.transaction_date, amount, isPrev ? amount : null, isPrev ? (input.loan_issued_date ?? input.transaction_date) : null,
    isPrev ? (input.loan_due_date ?? null) : null, isPrev ? (input.loan_balance_date ?? input.transaction_date) : null,
    `Correction by Chairperson - ${reason}`, at, at,
    input.replaces_draft_id ?? null, at, chairId, reason,
  );
  const draftId = Number(ins.lastInsertRowId);
  const sourceReference = `HIST-CORR-${groupId}-${input.import_id}-D${draftId}`;
  const description = `Corrected historical ${input.category.replace(/_/g, ' ')}`;
  const ledgerReason = `${description} - ${sourceReference}`;
  const ledgerDate = `${input.transaction_date}T12:00:00.000Z`;
  let postingKind = 'financial_transaction';
  let transactionId: number | null = null;
  let loanBalanceId: number | null = null;

  if (isPrev) {
    postingKind = 'loan_balance_snapshot';
    const snapDate = input.loan_balance_date ?? input.transaction_date;
    const snap = await db.runAsync(
      `INSERT INTO historical_member_loan_balances
         (group_id, member_id, balance, loan_issued_plus_interest, loan_issued_date, loan_due_date,
          book_entry_date, transaction_date, source_reference, source_notes, is_deleted, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      groupId, member.id, amount, amount, input.loan_issued_date ?? input.transaction_date,
      input.loan_due_date ?? null, input.transaction_date, snapDate, sourceReference.slice(0, 120), ledgerReason, at,
    );
    loanBalanceId = Number(snap.lastInsertRowId);
  } else {
    let accountType: FinancialAccountType;
    let transactionType: string;
    let signed = amount;
    switch (input.category) {
      case 'savings': accountType = 'savings'; transactionType = 'savings_contribution'; break;
      case 'loan_issued': accountType = 'loan_fund'; transactionType = 'loan_issued'; signed = -amount; break;
      case 'insurance': accountType = 'insurance_fund'; transactionType = 'insurance_contribution'; break;
      default: accountType = 'fines'; transactionType = 'fine_payment'; break;
    }
    const tx = await db.runAsync(
      `INSERT INTO financial_transactions (group_id, account_type, amount, reason, member_id, meeting_id, collection_id, transaction_type, reversed_transaction_id, reversed, created_at)
       VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, NULL, 0, ?)`,
      groupId, accountType, signed, ledgerReason, member.id, transactionType, ledgerDate,
    );
    transactionId = Number(tx.lastInsertRowId);
    await db.runAsync(
      'UPDATE financial_accounts SET balance = balance + ?, updated_at = ? WHERE group_id = ? AND account_type = ?',
      signed, at, groupId, accountType,
    );
    if (input.category === 'fine' || input.category === 'insurance') {
      await db.runAsync(
        `INSERT INTO historical_extra_entries
           (group_id, member_id, transaction_id, entry_type, amount, transaction_date, fine_reason, lender_name, interest_amount, due_date, source_reference, source_notes, is_deleted, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, '', 0, NULL, ?, ?, 0, ?)`,
        groupId, member.id, transactionId, input.category, amount, input.transaction_date,
        input.category === 'fine' ? 'other' : '', sourceReference, ledgerReason, at,
      );
    }
    const passbookAmount = input.category === 'loan_issued' ? amount : signed;
    const passbookType = input.category === 'fine' ? 'fine' : transactionType;
    await addPassbookEntry(db, groupId, member.id, null, transactionId, passbookType, passbookAmount, ledgerReason, ledgerDate);
  }

  await db.runAsync(
    `INSERT INTO historical_migration_approvals
       (group_id, import_id, draft_id, approved_by_member_id, verified_member_id, confirmed_member_number,
        posting_kind, posted_transaction_id, posted_loan_balance_id, source_reference, approved_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    groupId, input.import_id, draftId, chairId, member.id, member.member_number.toUpperCase(),
    postingKind, transactionId, loanBalanceId, sourceReference, at,
  );
  return draftId;
}

async function loadCorrectionMember(db: SQLite.SQLiteDatabase, groupId: number, memberId: number) {
  const member = await db.getFirstAsync<{ id: number; member_number: string; full_name: string }>(
    `SELECT id, member_number, full_name FROM members WHERE id = ? AND group_id = ? LIMIT 1`, memberId, groupId,
  );
  if (!member) throw new Error('The member does not belong to this group.');
  return member;
}

function todayIsoDate(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export type MemberCorrectionInput = {
  group_id: number;
  member_id: number;
  // Only fields that are present are compared with the current value.
  savings?: number;
  previous_loan?: number;
  current_loan?: number;
  fines?: number;
  insurance?: number;
  loan_due_date?: string; // yyyy-mm-dd
  reason_code: CorrectionReasonCode;
  reason_text: string;
};

export type MemberCorrectionResult = {
  changes: Array<{ field: string; old_value: number | string; new_value: number | string; difference: number }>;
};

/**
 * EDIT: corrects the member's CURRENT entries in place. This correction
 * workflow intentionally targets the latest import; ordinary new imports remain additive.
 * The old figure is stored in previous_value and the audit log.
 */
export async function correctMemberHistoricalRecords(input: MemberCorrectionInput): Promise<MemberCorrectionResult> {
  const groupId = input.group_id;
  await assertHistoricalMigrationOpen(groupId);
  const chairId = await requireCorrectionTrust(groupId);
  const reason = buildCorrectionReason(input.reason_code, input.reason_text);
  const db = await getDatabase();
  const member = await loadCorrectionMember(db, groupId, input.member_id);

  const wanted: Array<{ category: CorrectableCategory; label: string; value: number | undefined }> = [
    { category: 'savings', label: 'Savings', value: input.savings },
    { category: 'previous_loan_balance', label: 'Previous Loan', value: input.previous_loan },
    { category: 'loan_issued', label: 'Current Loan', value: input.current_loan },
    { category: 'fine', label: 'Fines', value: input.fines },
    { category: 'insurance', label: 'Insurance', value: input.insurance },
  ];
  for (const w of wanted) {
    if (w.value !== undefined && (!Number.isFinite(w.value) || w.value < 0)) {
      throw new Error(`Enter a valid amount for ${w.label}.`);
    }
  }
  if (input.loan_due_date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(input.loan_due_date)) {
    throw new Error('Enter the due date as a valid date.');
  }

  const result: MemberCorrectionResult = { changes: [] };
  const at = now();

  await db.withTransactionAsync(async () => {
    for (const w of wanted) {
      if (w.value === undefined) continue;
      // Current entry = the rows of the member's latest import for this category (voided rows excluded).
      const rows = await db.getAllAsync<CorrectionDraftRow>(
        `SELECT * FROM historical_migration_drafts
         WHERE group_id = ? AND member_id = ? AND category = ? AND status <> 'rejected'
           AND import_id = (SELECT MAX(import_id) FROM historical_migration_drafts
                            WHERE group_id = ? AND member_id = ? AND category = ? AND status <> 'rejected')
         ORDER BY id ASC`,
        groupId, member.id, w.category, groupId, member.id, w.category,
      );
      if (rows.length > 1) {
        throw new Error(`${member.full_name} has ${rows.length} ${w.label} entries. Use DELETE WRONG ENTRY to remove the wrong one first.`);
      }
      const current = rows[0] ?? null;
      const oldAmount = current ? Number(current.amount) : 0;
      if (current && oldAmount === w.value) continue;
      if (!current && w.value === 0) continue;

      if (current) {
        const approval = await getApprovalForDraft(db, current.id);
        await applyDraftAmountChange(db, groupId, current, approval, w.value, chairId, reason, at);
        await writeCorrectionLog(db, {
          group_id: groupId, member_id: member.id, member_number: member.member_number, draft_id: current.id,
          action: 'edit', field_changed: w.label, old_value: String(oldAmount), new_value: String(w.value),
          difference: w.value - oldAmount, reason, chairperson_id: chairId, at,
        });
      } else {
        const imp = await db.getFirstAsync<{ id: number }>(
          'SELECT id FROM historical_migration_imports WHERE group_id = ? ORDER BY id DESC LIMIT 1', groupId,
        );
        if (!imp) throw new Error('No historical book exists for this group.');
        const newId = await insertConfirmedCorrection(db, groupId, member, {
          category: w.category, amount: w.value, import_id: Number(imp.id), transaction_date: todayIsoDate(),
        }, chairId, reason, at);
        await writeCorrectionLog(db, {
          group_id: groupId, member_id: member.id, member_number: member.member_number, draft_id: newId,
          action: 'add', field_changed: w.label, old_value: '0', new_value: String(w.value),
          difference: w.value, reason, chairperson_id: chairId, at,
        });
      }
      result.changes.push({ field: w.label, old_value: oldAmount, new_value: w.value, difference: w.value - oldAmount });
    }

    if (input.loan_due_date !== undefined) {
      const prev = await db.getFirstAsync<CorrectionDraftRow>(
        `SELECT * FROM historical_migration_drafts
         WHERE group_id = ? AND member_id = ? AND category = 'previous_loan_balance' AND status <> 'rejected'
         ORDER BY import_id DESC, id DESC LIMIT 1`, groupId, member.id,
      );
      if (prev && String(prev.loan_due_date ?? '').slice(0, 10) !== input.loan_due_date) {
        const oldDue = String(prev.loan_due_date ?? '').slice(0, 10);
        await db.runAsync(
          `UPDATE historical_migration_drafts SET loan_due_date = ?, is_correction = 1, corrected_at = ?,
             corrected_by_chairperson_id = ?, correction_reason = ?, updated_at = ? WHERE id = ? AND group_id = ?`,
          input.loan_due_date, at, chairId, reason, at, prev.id, groupId,
        );
        const approval = await getApprovalForDraft(db, prev.id);
        if (approval?.posted_loan_balance_id) {
          await db.runAsync(
            'UPDATE historical_member_loan_balances SET loan_due_date = ?, edited_at = ?, edited_by_member_id = ? WHERE id = ?',
            input.loan_due_date, at, chairId, approval.posted_loan_balance_id,
          );
        }
        await writeCorrectionLog(db, {
          group_id: groupId, member_id: member.id, member_number: member.member_number, draft_id: prev.id,
          action: 'edit', field_changed: 'Loan Due Date', old_value: oldDue, new_value: input.loan_due_date,
          difference: 0, reason, chairperson_id: chairId, at,
        });
        result.changes.push({ field: 'Loan Due Date', old_value: oldDue, new_value: input.loan_due_date, difference: 0 });
      }
    }
    if (result.changes.length === 0) throw new Error('Nothing was changed. Enter a different value to correct.');
    await db.runAsync('UPDATE groups SET last_activity_at = ? WHERE id = ?', at, groupId);
  });
  return result;
}

export type DeletedHistoricalEntry = {
  member_id: number; category: string; import_id: number; amount: number;
  transaction_date: string; loan_due_date: string | null;
};

/** DELETE WRONG ENTRY: voids one entry completely. It is no longer counted anywhere. */
export async function deleteWrongHistoricalEntry(input: {
  group_id: number; draft_id: number; reason_code: CorrectionReasonCode; reason_text: string;
}): Promise<DeletedHistoricalEntry> {
  const groupId = input.group_id;
  await assertHistoricalMigrationOpen(groupId);
  const chairId = await requireCorrectionTrust(groupId);
  const reason = buildCorrectionReason(input.reason_code, input.reason_text);
  const db = await getDatabase();
  const draft = await db.getFirstAsync<CorrectionDraftRow>(
    `SELECT * FROM historical_migration_drafts WHERE id = ? AND group_id = ? LIMIT 1`, input.draft_id, groupId,
  );
  if (!draft || draft.member_id == null) throw new Error('That entry could not be found.');
  if (draft.status === 'rejected') throw new Error('That entry was already removed.');
  const member = await loadCorrectionMember(db, groupId, Number(draft.member_id));
  const at = now();
  await db.withTransactionAsync(async () => {
    const approval = await getApprovalForDraft(db, draft.id);
    await voidDraft(db, groupId, draft, approval, chairId, reason, at);
    await writeCorrectionLog(db, {
      group_id: groupId, member_id: member.id, member_number: member.member_number, draft_id: draft.id,
      action: 'delete', field_changed: CATEGORY_LABEL[draft.category] ?? draft.category,
      old_value: String(draft.amount), new_value: '0', difference: -Number(draft.amount),
      reason, chairperson_id: chairId, at,
    });
    await db.runAsync('UPDATE groups SET last_activity_at = ? WHERE id = ?', at, groupId);
  });
  return {
    member_id: member.id, category: draft.category, import_id: Number(draft.import_id),
    amount: Number(draft.amount), transaction_date: draft.transaction_date, loan_due_date: draft.loan_due_date ?? null,
  };
}

/** ENTER CORRECT ENTRY: saves the right value as a confirmed correction (only valid right after a delete). */
export async function addCorrectedHistoricalEntry(input: {
  group_id: number; member_id: number; category: CorrectableCategory; amount: number;
  import_id?: number; transaction_date?: string; loan_due_date?: string | null;
  reason_code: CorrectionReasonCode; reason_text: string; replaces_draft_id?: number | null;
}): Promise<number> {
  const groupId = input.group_id;
  await assertHistoricalMigrationOpen(groupId);
  const chairId = await requireCorrectionTrust(groupId);
  const reason = buildCorrectionReason(input.reason_code, input.reason_text);
  if (!Number.isFinite(input.amount) || input.amount < 0) throw new Error('Enter a valid amount.');
  const db = await getDatabase();
  const member = await loadCorrectionMember(db, groupId, input.member_id);
  const date = input.transaction_date && /^\d{4}-\d{2}-\d{2}/.test(input.transaction_date)
    ? input.transaction_date.slice(0, 10) : todayIsoDate();
  if (date > todayIsoDate()) throw new Error('The date cannot be in the future.');
  const existing = await db.getFirstAsync<{ c: number }>(
    `SELECT COUNT(*) AS c FROM historical_migration_drafts
     WHERE group_id = ? AND member_id = ? AND category = ? AND status <> 'rejected'`,
    groupId, member.id, input.category,
  );
  if (Number(existing?.c) > 0) {
    throw new Error('This member already has a current entry here. Use EDIT to correct it, or delete the wrong entry first.');
  }
  let importId = input.import_id ?? 0;
  if (!importId) {
    const imp = await db.getFirstAsync<{ id: number }>(
      'SELECT id FROM historical_migration_imports WHERE group_id = ? ORDER BY id DESC LIMIT 1', groupId,
    );
    importId = Number(imp?.id ?? 0);
  }
  if (!importId) throw new Error('No historical book exists for this group.');
  const at = now();
  let newId = 0;
  await db.withTransactionAsync(async () => {
    newId = await insertConfirmedCorrection(db, groupId, member, {
      category: input.category, amount: input.amount, import_id: importId, transaction_date: date,
      loan_due_date: input.loan_due_date ?? null, replaces_draft_id: input.replaces_draft_id ?? null,
    }, chairId, reason, at);
    await writeCorrectionLog(db, {
      group_id: groupId, member_id: member.id, member_number: member.member_number, draft_id: newId,
      action: 'add', field_changed: CATEGORY_LABEL[input.category] ?? input.category, old_value: '0',
      new_value: String(input.amount), difference: input.amount, reason, chairperson_id: chairId, at,
    });
    await db.runAsync('UPDATE groups SET last_activity_at = ? WHERE id = ?', at, groupId);
  });
  return newId;
}

/** Audit only. This list is never added into any total. */
export async function getHistoricalCorrectionsLog(groupId: number, memberId?: number): Promise<HistoricalCorrectionLogRow[]> {
  const db = await getDatabase();
  if (memberId !== undefined) {
    return db.getAllAsync<HistoricalCorrectionLogRow>(
      'SELECT * FROM historical_corrections_log WHERE group_id = ? AND member_id = ? ORDER BY id DESC', groupId, memberId,
    );
  }
  return db.getAllAsync<HistoricalCorrectionLogRow>(
    'SELECT * FROM historical_corrections_log WHERE group_id = ? ORDER BY id DESC', groupId,
  );
}

export async function getHistoricalFinancialSummary(
  groupId: number,
): Promise<HistoricalFinancialSummary> {
  const db = await getDatabase();
  const checklist = await getHistoricalChecklistTotals(groupId);
  const extras = await db.getFirstAsync<{ externalLoans: number }>(
    `SELECT COALESCE(SUM(CASE WHEN entry_type = 'external_loan' THEN amount ELSE 0 END), 0) AS externalLoans
     FROM historical_extra_entries WHERE group_id = ? AND is_deleted = 0`, groupId,
  );
  return {
    records: checklist.records,
    savings: checklist.posted.savings,
    loanDisbursements: checklist.posted.currentLoan,
    loanRepayments: 0,
    recordedHistoricalInterest: 0,
    fines: checklist.posted.fines,
    insurance: checklist.posted.insurance,
    externalLoans: Number(extras?.externalLoans ?? 0),
    loanBalances: checklist.posted.previousLoan,
  };
}

export type HistoricalOutsideChecklist = {
  legacy: Array<{ id: number; transaction_id: number; member_id: number; member_name: string; historical_type: string; amount: number; transaction_date: string }>;
  extras: Array<{ id: number; member_name: string; entry_type: string; amount: number; transaction_date: string }>;
  snapshots: Array<{ id: number; member_name: string; balance: number; transaction_date: string }>;
};

/** Entries that are in the books but are NOT part of the checklist (manual or old-system entries). */
export async function getHistoricalOutsideChecklist(groupId: number): Promise<HistoricalOutsideChecklist> {
  const db = await getDatabase();
  const legacy = await db.getAllAsync<HistoricalOutsideChecklist['legacy'][number]>(
    `SELECT h.id, h.transaction_id, h.member_id, COALESCE(m.full_name, '') AS member_name,
            h.historical_type, h.amount, h.transaction_date
     FROM historical_transaction_imports h
     LEFT JOIN members m ON m.id = h.member_id
     WHERE h.group_id = ? AND COALESCE(h.is_deleted, 0) = 0
     ORDER BY h.transaction_date, h.id`, groupId,
  );
  const extras = await db.getAllAsync<HistoricalOutsideChecklist['extras'][number]>(
    `SELECT e.id, COALESCE(m.full_name, '') AS member_name, e.entry_type, e.amount, e.transaction_date
     FROM historical_extra_entries e
     LEFT JOIN members m ON m.id = e.member_id
     WHERE e.group_id = ? AND e.is_deleted = 0 AND e.entry_type IN ('fine', 'insurance')
       AND NOT EXISTS (
         SELECT 1 FROM historical_migration_approvals a
         WHERE a.group_id = e.group_id AND a.posted_transaction_id = e.transaction_id)
     ORDER BY e.transaction_date, e.id`, groupId,
  );
  const snapshots = await db.getAllAsync<HistoricalOutsideChecklist['snapshots'][number]>(
    `SELECT h.id, COALESCE(m.full_name, '') AS member_name, h.balance, h.transaction_date
     FROM historical_member_loan_balances h
     LEFT JOIN members m ON m.id = h.member_id
     WHERE h.group_id = ? AND h.is_deleted = 0
       AND NOT EXISTS (
         SELECT 1 FROM historical_migration_approvals a
         WHERE a.group_id = h.group_id AND a.posted_loan_balance_id = h.id)
     ORDER BY h.transaction_date, h.id`, groupId,
  );
  return { legacy, extras, snapshots };
}

/**
 * Removes (marks deleted and reverses in the ledger, nothing is erased) every
 * entry that is not in the checklist, so the books follow Check All Records.
 * Safe to run again: already removed entries are skipped.
 */
export async function removeHistoricalEntriesOutsideChecklist(
  groupId: number, chairpersonMemberId: number,
): Promise<{ legacy: number; extras: number; snapshots: number }> {
  await requireHistoricalChairperson(groupId, chairpersonMemberId);
  const outside = await getHistoricalOutsideChecklist(groupId);
  const db = await getDatabase();
  let legacyCount = 0; let extraCount = 0; let snapshotCount = 0;

  for (const row of outside.legacy) {
    const timestamp = now();
    await db.withTransactionAsync(async () => {
      await db.runAsync(
        `UPDATE historical_transaction_imports SET is_deleted = 1, edited_at = ?, edited_by_member_id = ?
         WHERE id = ? AND group_id = ? AND COALESCE(is_deleted, 0) = 0`,
        timestamp, chairpersonMemberId, row.id, groupId,
      );
      await db.runAsync('UPDATE financial_transactions SET reversed = 1 WHERE id = ? AND group_id = ?', row.transaction_id, groupId);
      await db.runAsync(
        'UPDATE member_passbook_records SET amount = 0, description = ? WHERE transaction_id = ? AND group_id = ?',
        `REMOVED on ${timestamp.slice(0, 10)}: not in Check All Records`, row.transaction_id, groupId,
      );
      await rebuildHistoricalPassbookBalance(db, groupId, Number(row.member_id));
    });
    legacyCount += 1;
  }
  for (const row of outside.extras) {
    await softDeleteHistoricalEntry(groupId, 'extra', row.id, chairpersonMemberId);
    extraCount += 1;
  }
  for (const row of outside.snapshots) {
    await softDeleteHistoricalLoanBalanceEntry(groupId, row.id, chairpersonMemberId);
    snapshotCount += 1;
  }
  return { legacy: legacyCount, extras: extraCount, snapshots: snapshotCount };
}

export async function canManageHistoricalEntries(groupId: number, memberId: number): Promise<boolean> {
  try { await requireHistoricalChairperson(groupId, memberId); return true; } catch { return false; }
}

export type HistoricalExtraType = 'fine' | 'insurance' | 'external_loan';
export type HistoricalExtraInput = {
  member_id?: number | null;
  entry_type: HistoricalExtraType;
  amount: number;
  transaction_date: string;
  fine_reason?: 'late' | 'absent' | 'other' | '';
  lender_name?: string;
  interest_amount?: number;
  due_date?: string | null;
  source_reference?: string;
  source_notes?: string;
};
export type HistoricalExtraRecord = {
  id: number; group_id: number; member_id: number | null; member_name: string; member_number: string;
  transaction_id: number | null; entry_type: HistoricalExtraType; amount: number; transaction_date: string;
  fine_reason: string; lender_name: string; interest_amount: number; due_date: string | null;
  source_reference: string; source_notes: string; is_deleted: number; created_at: string;
  edited_at: string | null; back4app_object_id: string | null;
};
export type HistoricalEditInput = {
  amount: number; transaction_date: string; fine_reason?: string; lender_name?: string;
  interest_amount?: number; due_date?: string | null; source_notes?: string;
};

function validateHistoricalDate(value: string | null | undefined, field = 'Transaction date'): void {
  if (!validIsoDateOnly(value)) throw new Error(`${field} must be a real date in YYYY-MM-DD format.`);
}

async function requireHistoricalChairperson(groupId: number, memberId: number): Promise<void> {
  const db = await getDatabase();
  const member = await db.getFirstAsync<{ group_id: number; status: string; assigned_roles: string | null; role: string | null }>(
    'SELECT group_id, status, assigned_roles, role FROM members WHERE id = ? AND group_id = ? LIMIT 1', memberId, groupId,
  );
  const roles = [member?.role || '', ...(member?.assigned_roles || '').split(',')]
    .map((role) => role.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' '));
  const isChairperson = roles.includes('chairperson') || roles.includes('chairman') || roles.includes('chair');
  if (!member || member.status !== 'active' || !isChairperson) {
    throw new Error('Only the active Chairperson can edit or delete historical entries.');
  }
}

export type HistoricalLoanBalanceRecord = {
  id: number; group_id: number; member_id: number; member_name: string; member_number: string;
  balance: number; transaction_date: string; source_reference: string; source_notes: string;
  is_deleted: number; created_at: string; edited_at: string | null; edited_by_member_id: number | null;
};

export type HistoricalLoanBalanceInput = {
  member_id: number; balance: number; transaction_date: string; source_reference?: string; source_notes?: string;
};

export async function getHistoricalLoanBalanceEntries(
  groupId: number, limit = 10000,
): Promise<HistoricalLoanBalanceRecord[]> {
  const db = await getDatabase();
  const safeLimit = Math.max(1, Math.min(10000, Math.floor(Number(limit) || 10000)));
  return db.getAllAsync<HistoricalLoanBalanceRecord>(
    `SELECT h.*, m.full_name AS member_name, m.member_number
     FROM historical_member_loan_balances h
     JOIN members m ON m.id = h.member_id
     WHERE h.group_id = ? AND h.is_deleted = 0
       AND NOT EXISTS (
         SELECT 1 FROM historical_migration_approvals a1
         JOIN historical_migration_drafts d1 ON d1.id = a1.draft_id
         JOIN historical_migration_approvals a2 ON a2.group_id = a1.group_id AND a2.posted_loan_balance_id IS NOT NULL
         JOIN historical_migration_drafts d2 ON d2.id = a2.draft_id
         WHERE a1.posted_loan_balance_id = h.id
           AND d2.member_id = d1.member_id
           AND d2.category = 'previous_loan_balance'
           AND d2.import_id > d1.import_id
       )
     ORDER BY h.transaction_date DESC, h.id DESC
     LIMIT ?`,
    groupId, safeLimit,
  );
}

/** Save the exact outstanding loan balance as a snapshot; this is not a repayment. */
export async function recordHistoricalLoanBalance(
  groupId: number, input: HistoricalLoanBalanceInput,
): Promise<number> {
  const db = await getDatabase();
  const memberId = Number(input.member_id);
  const balance = Number(input.balance);
  const date = normalizeText(input.transaction_date);
  if (!Number.isInteger(groupId) || groupId <= 0) throw new Error('Select a valid group.');
  if (!Number.isInteger(memberId) || memberId <= 0) throw new Error('Choose a member first.');
  if (!Number.isFinite(balance) || balance < 0) throw new Error('Loan balance must be zero or greater.');
  validateHistoricalDate(date);
  const today = new Date();
  const todayIso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  if (date > todayIso) throw new Error('A historical balance date cannot be in the future.');
  const member = await db.getFirstAsync<{ id: number }>(
    'SELECT id FROM members WHERE id = ? AND group_id = ? LIMIT 1', memberId, groupId,
  );
  if (!member) throw new Error('The selected member does not belong to this group.');
  const duplicate = await db.getFirstAsync<{ id: number }>(
    'SELECT id FROM historical_member_loan_balances WHERE group_id = ? AND member_id = ? AND transaction_date = ? AND is_deleted = 0 LIMIT 1',
    groupId, memberId, date,
  );
  if (duplicate) throw new Error('This member already has a historical loan balance recorded for this date. Search and edit the existing record instead.');
  const reference = normalizeText(input.source_reference) || `AUTO-BALANCE-${groupId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  if (reference.length > 120) throw new Error('The internal reference must be 120 characters or fewer.');
  const timestamp = now();
  const result = await db.runAsync(
    `INSERT INTO historical_member_loan_balances
      (group_id, member_id, balance, transaction_date, source_reference, source_notes, is_deleted, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
    groupId, memberId, balance, date, reference, normalizeText(input.source_notes || ''), timestamp,
  );
  await db.runAsync('UPDATE groups SET last_activity_at = ? WHERE id = ?', timestamp, groupId);
  return Number(result.lastInsertRowId);
}

export async function editHistoricalLoanBalanceEntry(
  groupId: number, entryId: number, input: HistoricalLoanBalanceInput, editorMemberId: number,
): Promise<void> {
  await requireHistoricalChairperson(groupId, editorMemberId);
  const db = await getDatabase();
  const memberId = Number(input.member_id);
  const balance = Number(input.balance);
  const date = normalizeText(input.transaction_date);
  if (!Number.isFinite(balance) || balance < 0) throw new Error('Loan balance must be zero or greater.');
  validateHistoricalDate(date);
  const today = new Date();
  const todayIso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  if (date > todayIso) throw new Error('A historical balance date cannot be in the future.');
  const member = await db.getFirstAsync<{ id: number }>(
    'SELECT id FROM members WHERE id = ? AND group_id = ? LIMIT 1', memberId, groupId,
  );
  if (!member) throw new Error('The selected member does not belong to this group.');
  const current = await db.getFirstAsync<any>(
    'SELECT * FROM historical_member_loan_balances WHERE id = ? AND group_id = ? AND is_deleted = 0 LIMIT 1', entryId, groupId,
  );
  if (!current) throw new Error('This loan balance entry is no longer available. Refresh the list.');
  const duplicate = await db.getFirstAsync<{ id: number }>(
    'SELECT id FROM historical_member_loan_balances WHERE group_id = ? AND member_id = ? AND transaction_date = ? AND is_deleted = 0 AND id <> ? LIMIT 1',
    groupId, memberId, date, entryId,
  );
  if (duplicate) throw new Error('This member already has a historical loan balance recorded for this date.');
  const timestamp = now();
  const audit = `Edited on ${timestamp.slice(0, 10)} by ${editorMemberId}; previous balance ${current.balance}; previous date ${current.transaction_date}.`;
  const notes = [normalizeText(input.source_notes || current.source_notes || ''), audit].filter(Boolean).join(' | ');
  await db.runAsync(
    `UPDATE historical_member_loan_balances
     SET member_id = ?, balance = ?, transaction_date = ?, source_notes = ?, edited_at = ?, edited_by_member_id = ?
     WHERE id = ? AND group_id = ?`,
    memberId, balance, date, notes, timestamp, editorMemberId, entryId, groupId,
  );
}

export async function softDeleteHistoricalLoanBalanceEntry(
  groupId: number, entryId: number, chairpersonMemberId: number,
): Promise<void> {
  await requireHistoricalChairperson(groupId, chairpersonMemberId);
  const db = await getDatabase();
  const timestamp = now();
  const result = await db.runAsync(
    `UPDATE historical_member_loan_balances SET is_deleted = 1, edited_at = ?, edited_by_member_id = ?
     WHERE id = ? AND group_id = ? AND is_deleted = 0`,
    timestamp, chairpersonMemberId, entryId, groupId,
  );
  if (Number(result.changes) === 0) throw new Error('This loan balance entry is already deleted or does not exist.');
}

export async function getHistoricalExtraEntries(groupId: number, limit = 100): Promise<HistoricalExtraRecord[]> {
  const db = await getDatabase();
  const safeLimit = Math.max(1, Math.min(500, Math.floor(Number(limit) || 100)));
  return db.getAllAsync<HistoricalExtraRecord>(
    `SELECT e.*, COALESCE(m.full_name, '') AS member_name, COALESCE(m.member_number, '') AS member_number
     FROM historical_extra_entries e LEFT JOIN members m ON m.id = e.member_id AND m.group_id = e.group_id
     WHERE e.group_id = ? AND e.is_deleted = 0 ORDER BY e.transaction_date DESC, e.id DESC LIMIT ?`, groupId, safeLimit,
  );
}

/**
 * Historical records stay open through the FIRST meeting, so records the
 * admin has confirmed can still be entered after meeting 1 is closed. They
 * lock permanently once the SECOND meeting is closed. (Existing-group
 * opening balances still lock at the first meeting, as before.)
 */
// Historical records are never locked by meeting closure.
export async function isHistoricalSetupLocked(_groupId: number): Promise<boolean> {
  return false;
}

export async function recordHistoricalExtraEntry(groupId: number, input: HistoricalExtraInput): Promise<{ id: number; cloudSynced: boolean }> {
  const db = await getDatabase();
  const amount = Number(input.amount); const date = normalizeText(input.transaction_date);
  if (!Number.isInteger(groupId) || groupId <= 0) throw new Error('Select a valid group.');
  if (!['fine', 'insurance', 'external_loan'].includes(input.entry_type)) throw new Error('Select a valid entry type.');
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('Amount must be greater than zero.');
  validateHistoricalDate(date);
  const dueDate = normalizeText(input.due_date || '') || null;
  if (dueDate) validateHistoricalDate(dueDate, 'Due date');
  const interest = Number(input.interest_amount ?? 0);
  if (!Number.isFinite(interest) || interest < 0) throw new Error('Interest must be zero or greater.');
  if (input.entry_type === 'external_loan' && !normalizeText(input.lender_name)) throw new Error('Enter the external lender name.');
  if (input.entry_type !== 'external_loan' && input.member_id == null) throw new Error('Select a member.');
  if (input.member_id != null) {
    const member = await db.getFirstAsync<{ id: number }>('SELECT id FROM members WHERE id = ? AND group_id = ? LIMIT 1', input.member_id, groupId);
    if (!member) throw new Error('The selected member does not belong to this group.');
  }
  const timestamp = now();
  const sourceReference = normalizeText(input.source_reference || '') || `AUTO-${groupId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  let id = 0;
  await db.withTransactionAsync(async () => {
    await ensureFinancialAccountsForGroup(db, groupId);
    const accountType: FinancialAccountType = input.entry_type === 'fine' ? 'fines' : input.entry_type === 'insurance' ? 'insurance_fund' : 'external_fund';
    const transactionType = input.entry_type === 'fine' ? 'fine_payment' : input.entry_type === 'insurance' ? 'insurance_contribution' : 'external_loan_received';
    const transaction = await db.runAsync(
      `INSERT INTO financial_transactions (group_id, account_type, amount, reason, member_id, meeting_id, collection_id, transaction_type, reversed_transaction_id, reversed, created_at) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, NULL, 0, ?)`,
      groupId, accountType, amount, input.entry_type === 'fine' ? `Historical fine: ${input.fine_reason || 'other'}` : input.entry_type === 'insurance' ? 'Historical insurance contribution' : `External group loan from ${normalizeText(input.lender_name)}`,
      input.member_id ?? null, transactionType, `${date}T12:00:00.000Z`,
    );
    await db.runAsync('UPDATE financial_accounts SET balance = balance + ?, updated_at = ? WHERE group_id = ? AND account_type = ?', amount, timestamp, groupId, accountType);
    const result = await db.runAsync(
      `INSERT INTO historical_extra_entries (group_id, member_id, transaction_id, entry_type, amount, transaction_date, fine_reason, lender_name, interest_amount, due_date, source_reference, source_notes, is_deleted, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      groupId, input.member_id ?? null, transaction.lastInsertRowId, input.entry_type, amount, date, normalizeText(input.fine_reason || ''), normalizeText(input.lender_name || ''), interest, dueDate, sourceReference, normalizeText(input.source_notes || ''), timestamp,
    );
    id = result.lastInsertRowId;
    if (input.member_id != null) await addPassbookEntry(db, groupId, input.member_id, null, transaction.lastInsertRowId, input.entry_type === 'fine' ? 'fine' : 'insurance_contribution', amount, input.entry_type === 'fine' ? `Fine: ${input.fine_reason || 'other'}` : 'Insurance contribution', `${date}T12:00:00.000Z`);
    await db.runAsync('UPDATE groups SET last_activity_at = ? WHERE id = ?', timestamp, groupId);
  });
  // Historical entries are stored safely in local SQLite. Remote backup is
  // handled by the existing Cloudflare backup workflow, not a legacy provider.
  return { id, cloudSynced: false };
}

export async function editHistoricalEntry(groupId: number, entryKind: 'standard' | 'extra', entryId: number, input: HistoricalEditInput, editorMemberId: number): Promise<void> {
  // Legacy standard imports are preserved for reading but cannot be edited.
  if (entryKind === 'standard') {
    throw new Error('Editing through the old historical import system is disabled. Existing records are preserved.');
  }

  await requireHistoricalChairperson(groupId, editorMemberId);
  const db = await getDatabase();
  const amount = Number(input.amount);
  const date = normalizeText(input.transaction_date);
  const timestamp = now();
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('Amount must be greater than zero.');
  validateHistoricalDate(date);

  await db.withTransactionAsync(async () => {
    const row = await db.getFirstAsync<any>(
      'SELECT * FROM historical_extra_entries WHERE id = ? AND group_id = ? AND is_deleted = 0 LIMIT 1',
      entryId, groupId,
    );
    if (!row) throw new Error('This entry is no longer available. Refresh the list.');

    const dueDate = normalizeText(input.due_date || '') || null;
    if (dueDate) validateHistoricalDate(dueDate, 'Due date');
    const interest = Number(input.interest_amount ?? row.interest_amount ?? 0);
    if (!Number.isFinite(interest) || interest < 0) throw new Error('Interest must be zero or greater.');
    const audit = `Edited on ${timestamp.slice(0, 10)} by ${editorMemberId}; previous amount ${row.amount}; previous date ${row.transaction_date}.`;
    const accountType: FinancialAccountType = row.entry_type === 'fine' ? 'fines' : row.entry_type === 'insurance' ? 'insurance_fund' : 'external_fund';

    await db.runAsync(
      'UPDATE historical_extra_entries SET amount = ?, transaction_date = ?, fine_reason = ?, lender_name = ?, interest_amount = ?, due_date = ?, source_notes = ?, edited_at = ?, edited_by_member_id = ? WHERE id = ? AND group_id = ?',
      amount, date, normalizeText(input.fine_reason || row.fine_reason || ''), normalizeText(input.lender_name || row.lender_name || ''), interest, dueDate,
      [normalizeText(input.source_notes || row.source_notes || ''), audit].filter(Boolean).join(' | '), timestamp, editorMemberId, entryId, groupId,
    );
    await db.runAsync(
      'UPDATE financial_transactions SET amount = ?, created_at = ?, reason = ? WHERE id = ? AND group_id = ?',
      amount, `${date}T12:00:00.000Z`, `${row.entry_type} (edited on ${timestamp.slice(0, 10)})`, row.transaction_id, groupId,
    );
    await db.runAsync(
      'UPDATE financial_accounts SET balance = balance + ?, updated_at = ? WHERE group_id = ? AND account_type = ?',
      amount - Number(row.amount), timestamp, groupId, accountType,
    );
    if (row.member_id != null) {
      await db.runAsync(
        'UPDATE member_passbook_records SET amount = ?, created_at = ?, description = ? WHERE transaction_id = ? AND group_id = ?',
        amount, `${date}T12:00:00.000Z`, `${row.entry_type} (edited on ${timestamp.slice(0, 10)})`, row.transaction_id, groupId,
      );
    }
  });
}

export async function softDeleteHistoricalEntry(groupId: number, entryKind: 'standard' | 'extra', entryId: number, chairpersonMemberId: number): Promise<void> {
  // Legacy standard imports are preserved for reading but cannot be deleted.
  if (entryKind === 'standard') {
    throw new Error('Deleting through the old historical import system is disabled. Existing records are preserved.');
  }

  await requireHistoricalChairperson(groupId, chairpersonMemberId);
  const db = await getDatabase();
  const timestamp = now();
  await db.withTransactionAsync(async () => {
    const row = await db.getFirstAsync<any>(
      'SELECT * FROM historical_extra_entries WHERE id = ? AND group_id = ? AND is_deleted = 0 LIMIT 1',
      entryId, groupId,
    );
    if (!row) throw new Error('This entry is already deleted or does not exist.');
    const accountType: FinancialAccountType = row.entry_type === 'fine' ? 'fines' : row.entry_type === 'insurance' ? 'insurance_fund' : 'external_fund';
    await db.runAsync(
      'UPDATE historical_extra_entries SET is_deleted = 1, edited_at = ?, edited_by_member_id = ? WHERE id = ? AND group_id = ?',
      timestamp, chairpersonMemberId, entryId, groupId,
    );
    await db.runAsync('UPDATE financial_transactions SET reversed = 1 WHERE id = ? AND group_id = ?', row.transaction_id, groupId);
    await db.runAsync(
      'UPDATE financial_accounts SET balance = balance - ?, updated_at = ? WHERE group_id = ? AND account_type = ?',
      Number(row.amount), timestamp, groupId, accountType,
    );
    if (row.member_id != null) {
      await db.runAsync(
        'UPDATE member_passbook_records SET amount = 0, description = ? WHERE transaction_id = ? AND group_id = ?',
        `DELETED on ${timestamp.slice(0, 10)} by admin ${chairpersonMemberId}`, row.transaction_id, groupId,
      );
      await rebuildHistoricalPassbookBalance(db, groupId, Number(row.member_id));
    }
  });
}

async function rebuildHistoricalPassbookBalance(db: SQLite.SQLiteDatabase, groupId: number, memberId: number): Promise<void> {
  const rows = await db.getAllAsync<{ id: number; amount: number }>('SELECT id, amount FROM member_passbook_records WHERE group_id = ? AND member_id = ? ORDER BY created_at ASC, id ASC', groupId, memberId);
  let balance = 0;
  for (const row of rows) { balance += Number(row.amount) || 0; await db.runAsync('UPDATE member_passbook_records SET balance_after = ? WHERE id = ?', balance, row.id); }
}

/** The number of known/estimated shares for share-based cycle distribution. */
export async function getMemberShareOutBasis(
  groupId: number,
  memberId: number,
): Promise<{ savings: number; shares: number; sharesEstimated: boolean }> {
  const db = await getDatabase();
  const savings = await getMemberSavings(groupId, memberId);
  const opening = await db.getFirstAsync<{ opening_shares: number | null }>(
    `SELECT opening_shares FROM member_opening_balances WHERE group_id = ? AND member_id = ? LIMIT 1`,
    groupId, memberId,
  );
  const imported = await db.getFirstAsync<{ shares: number; count: number }>(
    `SELECT COALESCE(SUM(share_count), 0) AS shares, COUNT(*) AS count
     FROM historical_transaction_imports WHERE group_id = ? AND member_id = ? AND historical_type = 'savings' AND COALESCE(is_deleted, 0) = 0`,
    groupId, memberId,
  );
  const settings = await getVSLASetupRules(groupId);
  const currentShareValue = Number(settings?.share_value ?? 0);
  const unimportedSavings = await db.getFirstAsync<{ amount: number }>(
    `SELECT COALESCE(SUM(ft.amount), 0) AS amount
     FROM financial_transactions ft
     LEFT JOIN historical_transaction_imports h ON h.transaction_id = ft.id
     WHERE ft.group_id = ? AND ft.member_id = ? AND ft.account_type = 'savings'
       AND ft.transaction_type = 'savings_contribution' AND ft.reversed = 0
       AND h.id IS NULL`,
    groupId, memberId,
  );
  const hasHistoricalShares = Number(imported?.count ?? 0) > 0;
  const openingShares = hasHistoricalShares ? 0 : Number(opening?.opening_shares ?? 0);
  const rawEstimatedShares = currentShareValue > 0
    ? Number(unimportedSavings?.amount ?? 0) / currentShareValue
    : 0;
  const roundedEstimatedShares = Math.round(rawEstimatedShares);
  const sharesEstimated = Math.abs(rawEstimatedShares - roundedEstimatedShares) > 0.001 || Number(unimportedSavings?.amount ?? 0) > 0;
  return {
    savings,
    shares: Number(imported?.shares ?? 0) + openingShares + roundedEstimatedShares,
    sharesEstimated,
  };
}

/* ============================================================
   PROFIT PER SHARE
   Total Profit = Loan Interest + Fines + Social Fund + Other Income - Expenses
   Loan losses and interest/fines recovered from members' money apply only
   from share-out day; running loans are not losses.
   Profit Per Share = Total Profit / Total Shares
   Member Profit = Member Shares x Profit Per Share
   Allocations are visible before share-out day but remain locked.
   Eligibility begins on/after the configured share-out date; allocation
   records are not payment records.
   ============================================================ */

export type ProfitPerShareMember = {
  memberId: number;
  memberNumber: string;
  memberName: string;
  shares: number;
  sharesEstimated: boolean;
  savings: number;
  profit: number;
  savingsPlusProfit: number;
  /** Set once this member has received the share-out. */
  paidAt: string | null;
  loanDeducted: number;
  finesDeducted: number;
  netPaid: number;
  retainedShares: number;
  retainedAmount: number;
  leaving: boolean;
  loanDue: number;
  finesDue: number;
  /** Loan and fines this member's savings and profit cannot cover. */
  writtenOff: number;
};

export type ProfitPerShareSummary = {
  groupId: number;
  currency: string;
  shareValue: number;
  shareOutDate: string | null;
  /** True only when a share-out date is set and today is on or after it. */
  isShareOutDay: boolean;
  loanInterest: number;
  fines: number;
  /** Social fund shared out as profit this cycle. */
  socialFund: number;
  otherIncome: number;
  expenses: number;
  /** Raw result of the formula; negative means the group made a net loss. */
  totalProfit: number;
  totalShares: number;
  methodology: 'by_shares' | 'equal' | 'hybrid';
  /** True once the first member has been paid: the allocation no longer changes. */
  allocationLocked: boolean;
  cycleNumber: number;
  /** Loan interest and fines taken from members' money at this share-out. */
  recoveredAtShareOut: number;
  /** Loans and interest that cannot be recovered; they reduce everyone's profit. */
  loanLoss: number;
  fundBalance: number;
  totalSavings: number;
  externalBorrowed: number;
  /** True when losses are bigger than profit, so the share-out cannot run. */
  lossExceedsProfit: boolean;
  /** Shares the group voted that each continuing member must leave. */
  minRetainedShares: number;
  /** 0 when there are no shares or the group made no profit. */
  profitPerShare: number;
  members: ProfitPerShareMember[];
  calculatedAt: string;
};

/**
 * Splits `total` (whole currency units) across weights so that the parts add
 * up exactly to `total` (largest-remainder method, ties broken by index).
 */
export function allocateByWeight(total: number, weights: number[]): number[] {
  const sumWeights = weights.reduce((a, b) => a + b, 0);
  if (!(total > 0) || !(sumWeights > 0)) return weights.map(() => 0);
  const whole = Math.round(total);
  const raw = weights.map((w) => (whole * w) / sumWeights);
  const parts = raw.map((r) => Math.floor(r));
  let remaining = whole - parts.reduce((a, b) => a + b, 0);
  const order = raw
    .map((r, index) => ({ index, remainder: r - Math.floor(r) }))
    .sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  for (let i = 0; remaining > 0 && order.length > 0; i = (i + 1) % order.length) {
    parts[order[i].index] += 1;
    remaining -= 1;
  }
  return parts;
}

export async function getGroupProfitPerShare(groupId: number): Promise<ProfitPerShareSummary> {
  const now_ = new Date();
  const summary = await cachedUntilWrite(
    // Share-out day changes the figures, so the date is part of the key.
    `profit:${groupId}:${now_.getFullYear()}-${now_.getMonth()}-${now_.getDate()}`,
    (db) => prepareTotals(db, groupId),
    () => computeGroupProfitPerShare(groupId),
  );
  // Screens get their own copy so they cannot alter the remembered figures.
  return { ...summary, members: summary.members.map((m) => ({ ...m })) };
}

async function computeGroupProfitPerShare(groupId: number): Promise<ProfitPerShareSummary> {
  const db = await getDatabase();
  const group = await db.getFirstAsync<{ currency: string | null }>(
    `SELECT currency FROM groups WHERE id = ? LIMIT 1`, groupId,
  );
  if (!group) throw new Error('Group was not found.');
  const rules = await getVSLASetupRules(groupId);

  const members = await db.getAllAsync<{ id: number; member_number: string; full_name: string; status: string }>(
    `SELECT id, member_number, full_name, status FROM members WHERE group_id = ? ORDER BY id`, groupId,
  );

  // Only money recorded since the previous cycle was frozen belongs to this one.
  const previousCycle = await db.getFirstAsync<{ cycle_number: number; last_tx_id: number; last_manual_id: number }>(
    'SELECT cycle_number, last_tx_id, last_manual_id FROM share_cycles WHERE group_id = ? AND closed_at IS NOT NULL ORDER BY cycle_number DESC LIMIT 1',
    groupId,
  );
  const cycleNumber = Number(previousCycle?.cycle_number ?? 0) + 1;
  const afterTx = Number(previousCycle?.last_tx_id ?? 0);
  const afterManual = Number(previousCycle?.last_manual_id ?? 0);
  const currentCycle = await db.getFirstAsync<{ min_retained_shares: number }>(
    'SELECT min_retained_shares FROM share_cycles WHERE group_id = ? AND cycle_number = ?', groupId, cycleNumber,
  );
  // Debts taken out of the previous share-out are not this cycle's income.
  const inCycle = `ft.id > ${afterTx} AND ft.reason NOT IN ('Loan deducted at share-out', 'Fine deducted at share-out', 'Written off as loss at share-out')`;

  // 1) Interest actually received, recorded as the interest component of each
  // repayment. This is authoritative; do not estimate it from the remaining
  // loan balance because that can misstate profit when repayments are flexible.
  const collectedInterestRow = await db.getFirstAsync<{ total: number }>(
    `SELECT COALESCE(SUM(ft.repayment_interest), 0) AS total
     FROM financial_transactions ft
     WHERE ft.group_id = ? AND ft.account_type = 'loan_repayment'
       AND ft.transaction_type = 'loan_repayment' AND ft.reversed = 0
       AND ${inCycle}
       AND ${HISTORICAL_SUPERSEDED_TRANSACTION_FILTER}`,
    groupId,
  );
  const loanInterest = Number(collectedInterestRow?.total || 0);

  // 2) Fines that members have actually paid.
  const finesRow = await db.getFirstAsync<{ total: number }>(
    `SELECT COALESCE(SUM(ft.amount), 0) AS total
     FROM financial_transactions ft
     LEFT JOIN financial_transactions original
       ON ft.transaction_type = 'reversal' AND original.id = ft.reversed_transaction_id
     WHERE ft.group_id = ? AND ft.account_type = 'fines'
       AND CASE WHEN ft.transaction_type = 'reversal'
                THEN COALESCE(original.transaction_type, 'reversal')
                ELSE ft.transaction_type END = 'fine_payment'
       AND ft.reversed = 0
       AND ${inCycle}
       AND ${HISTORICAL_SUPERSEDED_TRANSACTION_FILTER}`,
    groupId,
  );

  // 3) Other income: manual "other income" entries plus income posted to the
  // loan fund. External-fund money is a loan the group must repay, not income.
  const manualRows = await db.getAllAsync<{ category: string; total: number }>(
    `SELECT category, COALESCE(SUM(amount), 0) AS total
     FROM manual_fund_entries
     WHERE group_id = ? AND is_deleted = 0 AND category IN ('other_income', 'expenditure')
       AND id > ${afterManual}
     GROUP BY category`,
    groupId,
  );
  const manual: Record<string, number> = {};
  for (const row of manualRows) manual[row.category] = Number(row.total) || 0;
  const directIncomeRow = await db.getFirstAsync<{ total: number }>(
    `SELECT COALESCE(SUM(ft.amount), 0) AS total
     FROM financial_transactions ft
     WHERE ft.group_id = ? AND ft.account_type = 'loan_fund'
       AND ft.transaction_type = 'income' AND ft.reversed = 0 AND ft.id > ${afterTx}`,
    groupId,
  );
  // Confirmed old-book "Other money received" is posted to the external fund.
  const oldBookIncomeRow = await db.getFirstAsync<{ total: number }>(
    `SELECT COALESCE(SUM(ft.amount), 0) AS total
     FROM financial_transactions ft
     WHERE ft.group_id = ? AND ft.reversed = 0 AND ft.id > ${afterTx}
       AND ft.id IN (
         SELECT a.posted_transaction_id FROM historical_migration_approvals a
         JOIN historical_migration_drafts d ON d.id = a.draft_id
         WHERE d.category = 'group_income' AND a.posted_transaction_id IS NOT NULL
       )`,
    groupId,
  );
  const otherIncome = (manual.other_income || 0) + (Number(directIncomeRow?.total) || 0)
    + (Number(oldBookIncomeRow?.total) || 0);

  // 4) Expenses, exactly as Total Fund counts them (expenditure_fund is a
  // negative balance, manual expenditure entries are positive).
  const expenseAccount = await db.getFirstAsync<{ balance: number }>(
    `SELECT balance FROM financial_accounts WHERE group_id = ? AND account_type = 'expenditure_fund' LIMIT 1`,
    groupId,
  );
  const cycleExpense = await db.getFirstAsync<{ total: number }>(
    `SELECT COALESCE(SUM(amount), 0) AS total FROM financial_transactions
     WHERE group_id = ? AND account_type = 'expenditure_fund' AND reversed = 0 AND id > ?`,
    groupId, afterTx,
  );
  const expenseBalance = cycleNumber === 1 ? Number(expenseAccount?.balance) || 0 : Number(cycleExpense?.total) || 0;
  const expenses = Math.max(0, (manual.expenditure || 0) - expenseBalance);

  // Shares per active member (existing share basis: imported history,
  // opening shares and app-entered savings / share value).
  // Anyone who still owes money is part of the share-out, active or not.
  const debts = new Map<number, { loan: number; interest: number; fines: number }>();
  for (const m of members) {
    const id = Number(m.id);
    const loan = await getMemberLoanBalance(groupId, id);
    const fines = await getMemberOutstandingFineTotal(groupId, id);
    const collected = await db.getFirstAsync<{ total: number }>(
      `SELECT COALESCE(SUM(repayment_interest), 0) AS total FROM financial_transactions
       WHERE group_id = ? AND member_id = ? AND account_type = 'loan_repayment'
         AND transaction_type = 'loan_repayment' AND reversed = 0`, groupId, id,
    );
    const balance = Number(loan.balance) || 0;
    const interest = Math.min(balance, Math.max(0, Number(loan.interest || 0) - Number(collected?.total || 0)));
    debts.set(id, { loan: balance, interest, fines });
  }
  // Shares = member's savings / share value from Setup Rules.
  const shareValue = Number(rules?.share_value ?? 0);
  const savingsById = new Map<number, number>();
  for (const m of members) savingsById.set(Number(m.id), await getMemberSavings(groupId, Number(m.id)));
  const active = members.filter((m) => {
    const d = debts.get(Number(m.id))!;
    return m.status === 'active' || (savingsById.get(Number(m.id)) ?? 0) > 0.5 || d.loan > 0.5 || d.fines > 0.5;
  });
  const basis = active.map((m) => ({ savings: savingsById.get(Number(m.id)) ?? 0 }));
  const shares = basis.map((b) => (shareValue > 0 ? Math.max(0, Math.round((b.savings / shareValue) * 100) / 100) : 0));
  const totalShares = Math.round(shares.reduce((a, b) => a + b, 0) * 100) / 100;

  // Profit = Fund Balance (cash in box + loans out) - Total Savings, the same
  // two figures shown on Database Status. Money borrowed from outside is in the
  // box but must be paid back, so it is not profit.
  const socialRow = await db.getFirstAsync<{ balance: number }>(
    `SELECT balance FROM financial_accounts WHERE group_id = ? AND account_type = 'social_fund' LIMIT 1`,
    groupId,
  );
  const socialFund = Math.max(0, Number(socialRow?.balance) || 0);
  const fund = await getTotalFund(groupId);
  const groupSavings = Number((await getFinancialAccount(groupId, 'savings'))?.balance) || 0;
  const externalBorrowed = Math.max(
    0,
    (Number((await getFinancialAccount(groupId, 'external_fund'))?.balance) || 0) - (Number(oldBookIncomeRow?.total) || 0),
  );
  const cashProfit = Math.round(fund.totalFund - groupSavings - externalBorrowed);
  const methodology = rules?.share_out_methodology === 'equal' || rules?.share_out_methodology === 'hybrid'
    ? rules.share_out_methodology : 'by_shares';
  let interest: number[] = [];
  if (methodology === 'hybrid') {
    const paidRows = await db.getAllAsync<{ member_id: number; total: number }>(
      `SELECT ft.member_id, COALESCE(SUM(ft.repayment_interest), 0) AS total
       FROM financial_transactions ft
       WHERE ft.group_id = ? AND ft.account_type = 'loan_repayment'
         AND ft.transaction_type = 'loan_repayment' AND ft.reversed = 0
         AND ${inCycle}
         AND ${HISTORICAL_SUPERSEDED_TRANSACTION_FILTER}
       GROUP BY ft.member_id`,
      groupId,
    );
    const interestByMember = new Map(paidRows.map((r) => [Number(r.member_id), Number(r.total) || 0]));
    interest = active.map((m) => interestByMember.get(Number(m.id)) ?? 0);
  }
  const allocate = (pool: number): number[] => {
    if (methodology === 'equal') return allocateByWeight(pool, active.map(() => 1));
    if (methodology === 'by_shares') return allocateByWeight(pool, shares);
    const interestPool = interest.some((v) => v > 0) ? Math.round(pool / 2) : 0;
    const byShares = allocateByWeight(Math.round(pool) - interestPool, shares);
    const byInterest = allocateByWeight(interestPool, interest);
    return byShares.map((v, i) => v + byInterest[i]);
  };

  const today = new Date();
  const todayIso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const shareOutDate = rules?.share_out_date ? String(rules.share_out_date) : null;
  const isShareOutDay = !!shareOutDate && todayIso >= shareOutDate;

  // From share-out day only:
  // savings + profit cancels each member's loan (interest first), then fines.
  // Unpaid loans (with interest) are already inside the Fund Balance, so what
  // cannot be recovered is a loss. Unpaid fines are not, so fines recovered are
  // income. Both change the profit, so repeat until it settles.
  let totalProfit = cashProfit;
  let profits = allocate(Math.max(0, totalProfit));
  let recovered = 0;
  let loanLoss = 0;
  for (let round = 0; isShareOutDay && round < 100; round += 1) {
    recovered = 0;
    loanLoss = 0;
    active.forEach((m, i) => {
      const d = debts.get(Number(m.id))!;
      const available = Math.round(Number(basis[i].savings) || 0) + profits[i];
      const fromInterest = Math.min(available, d.interest);
      const fromPrincipal = Math.min(available - fromInterest, d.loan - d.interest);
      const fromFines = Math.min(available - fromInterest - fromPrincipal, d.fines);
      recovered += fromFines;
      loanLoss += d.loan - fromInterest - fromPrincipal;
    });
    const next = Math.round(cashProfit + recovered - loanLoss);
    if (next === Math.round(totalProfit)) break;
    totalProfit = next;
    profits = allocate(Math.max(0, totalProfit));
  }
  const payableProfit = totalProfit > 0 ? totalProfit : 0;
  const profitPerShare = totalShares > 0 ? payableProfit / totalShares : 0;

  const summary: ProfitPerShareSummary = {
    groupId,
    methodology,
    allocationLocked: false,
    recoveredAtShareOut: 0,
    loanLoss: 0,
    lossExceedsProfit: false,
    fundBalance: Math.round(fund.totalFund),
    totalSavings: Math.round(groupSavings),
    externalBorrowed: Math.round(externalBorrowed),
    cycleNumber,
    minRetainedShares: Number(currentCycle?.min_retained_shares ?? 0),
    currency: group.currency || 'UGX',
    shareValue: Number(rules?.share_value ?? 0),
    shareOutDate,
    isShareOutDay,
    loanInterest: Math.round(loanInterest),
    fines: Math.round(Number(finesRow?.total || 0)),
    socialFund: Math.round(socialFund),
    otherIncome: Math.round(otherIncome),
    expenses: Math.round(expenses),
    totalProfit: Math.round(totalProfit),
    totalShares,
    profitPerShare,
    members: active.map((m, i) => {
      const savings = Math.round(Number(basis[i].savings) || 0);
      return {
        memberId: Number(m.id),
        memberNumber: m.member_number,
        memberName: m.full_name,
        shares: shares[i],
        sharesEstimated: false,
        savings,
        profit: profits[i],
        savingsPlusProfit: savings + profits[i],
        paidAt: null,
        loanDeducted: 0,
        finesDeducted: 0,
        netPaid: 0,
        retainedShares: 0,
        retainedAmount: 0,
        leaving: false,
        loanDue: 0,
        finesDue: 0,
        writtenOff: 0,
      };
    }),
    calculatedAt: new Date().toISOString(),
  };
  summary.recoveredAtShareOut = Math.round(recovered);
  summary.loanLoss = Math.round(loanLoss);
  summary.lossExceedsProfit = loanLoss > 0 && totalProfit < 0;
  for (const m of summary.members) {
    const d = debts.get(m.memberId)!;
    m.loanDue = d.loan;
    m.finesDue = d.fines;
    m.writtenOff = isShareOutDay ? Math.max(0, d.loan + d.fines - m.savingsPlusProfit) : 0;
  }

  const locked = await db.getAllAsync<{
    member_id: number; shares: number; savings: number; profit: number;
    loan_deducted: number; fines_deducted: number; net_paid: number; paid_at: string | null;
    retained_shares: number; retained_amount: number; is_leaving: number; written_off: number;
  }>('SELECT * FROM share_out_allocations WHERE group_id = ? AND cycle_number = ?', groupId, cycleNumber);
  if (locked.length === 0) return summary;

  const byId = new Map(members.map((m) => [Number(m.id), m]));
  summary.allocationLocked = true;
  const distributed = await db.getFirstAsync<{ total: number }>(
    `SELECT COALESCE(SUM(amount), 0) AS total FROM financial_transactions
     WHERE group_id = ? AND account_type = 'social_fund' AND transaction_type = 'social_fund_distributed'
       AND reversed = 0 AND id > ?`,
    groupId, afterTx,
  );
  summary.socialFund = Math.round(-Number(distributed?.total || 0));
  summary.members = locked.map((r) => {
    const m = byId.get(Number(r.member_id));
    return {
      memberId: Number(r.member_id),
      memberNumber: m?.member_number ?? '',
      memberName: m?.full_name ?? 'Member',
      shares: Number(r.shares),
      sharesEstimated: false,
      savings: Number(r.savings),
      profit: Number(r.profit),
      savingsPlusProfit: Number(r.savings) + Number(r.profit),
      paidAt: r.paid_at,
      loanDeducted: Number(r.loan_deducted),
      finesDeducted: Number(r.fines_deducted),
      netPaid: Number(r.net_paid),
      retainedShares: Number(r.retained_shares),
      retainedAmount: Number(r.retained_amount),
      leaving: Number(r.is_leaving) === 1,
      loanDue: 0,
      finesDue: 0,
      writtenOff: Number(r.written_off),
    };
  });
  for (const m of summary.members) {
    const d = debts.get(m.memberId);
    if (!m.paidAt) {
      m.loanDue = d?.loan ?? 0;
      m.finesDue = d?.fines ?? 0;
      m.writtenOff = Math.max(0, m.loanDue + m.finesDue - m.savingsPlusProfit);
    }
  }
  summary.lossExceedsProfit = false;
  summary.totalShares = summary.members.reduce((a, m) => a + m.shares, 0);
  const allocated = summary.members.reduce((a, m) => a + m.profit, 0);
  summary.totalProfit = allocated;
  summary.profitPerShare = summary.totalShares > 0 ? allocated / summary.totalShares : 0;
  return summary;
}

/**
 * Money that must not count as being in the box: profit paid out, plus the
 * written-off debts (they are cleared in the books without any cash coming in).
 * Written-off interest never entered the loan fund, so it is left out there.
 */
async function getProfitPaidOut(db: SQLite.SQLiteDatabase, groupId: number, forLoanFund = false): Promise<number> {
  const row = await db.getFirstAsync<{ total: number }>(
    `SELECT COALESCE(SUM(amount), 0) AS total FROM financial_transactions
     WHERE group_id = ? AND account_type = 'share_out' AND reversed = 0
       AND transaction_type IN ('profit_payout', 'social_moved_to_profit', 'loss_written_off'${forLoanFund ? '' : ", 'loss_written_off_interest'"})`,
    groupId,
  );
  return Number(row?.total) || 0;
}

/**
 * Pays one member: savings + profit - unpaid loan - unpaid fines - shares left
 * for the next cycle. Refused before the share-out date, without the
 * Chairperson's PIN, twice, or if the box is short.
 */
export async function payMemberShareOut(
  groupId: number,
  memberId: number,
  chairpersonMemberId: number,
  pin: string,
  choice: { leaving: boolean; retainedShares: number; minRetainedShares: number },
): Promise<{ loanDeducted: number; finesDeducted: number; retainedAmount: number; netPaid: number }> {
  const check = await verifyHistoricalChairpersonPin(groupId, chairpersonMemberId, pin);
  if (check.success !== true) throw new Error('Enter the PIN of the active Chairperson.');

  const summary = await getGroupProfitPerShare(groupId);
  if (summary.lossExceedsProfit) {
    throw new Error('Loan losses are bigger than the profit. The group must first agree how to cover the difference.');
  }
  if (!summary.isShareOutDay || !summary.shareOutDate) {
    throw new Error('Payment is locked until the share-out date set in Setup Rules.');
  }
  const row = summary.members.find((m) => m.memberId === memberId);
  if (!row) throw new Error('This member is not part of this share-out.');
  if (row.paidAt) throw new Error('This member has already been paid.');

  const loan = await getMemberLoanBalance(groupId, memberId);
  const gross = row.savings + row.profit;
  const loanDeducted = Math.max(0, Math.min(gross, Number(loan.balance) || 0));
  const fines = await getMemberOutstandingFineTotal(groupId, memberId);
  const finesDeducted = Math.max(0, Math.min(gross - loanDeducted, fines));
  const available = gross - loanDeducted - finesDeducted;
  const minShares = summary.allocationLocked ? summary.minRetainedShares : choice.minRetainedShares;
  if (!Number.isInteger(minShares) || minShares < 0) throw new Error('Enter the number of shares the group voted to leave.');
  const loanShort = Math.max(0, (Number(loan.balance) || 0) - loanDeducted);
  const fineShort = Math.max(0, fines - finesDeducted);
  const writtenOff = loanShort + fineShort > 0.5 ? loanShort + fineShort : 0;
  // A defaulter is out of the next cycle unless the group agrees to readmit them.
  const leaving = choice.leaving || writtenOff > 0;
  let retainedShares = 0;
  if (!leaving) {
    if (!(summary.shareValue > 0)) throw new Error('Set the share value in Setup Rules first.');
    const most = Math.max(0, Math.floor(available / summary.shareValue));
    const least = Math.min(minShares, most);
    retainedShares = choice.retainedShares;
    if (!Number.isInteger(retainedShares) || retainedShares < least || retainedShares > most) {
      throw new Error(`Shares to leave must be from ${least} to ${most} for this member.`);
    }
  }
  const retainedAmount = retainedShares * summary.shareValue;
  const netPaid = available - retainedAmount;
  const fund = await getTotalFund(groupId);
  if (netPaid > fund.cashInBox + 0.5) {
    throw new Error(`Not enough cash in the box. Needed ${Math.round(netPaid).toLocaleString()}, available ${Math.round(fund.cashInBox).toLocaleString()}.`);
  }

  const db = await getDatabase();
  await ensureFinancialAccountsForGroup(db, groupId);
  const timestamp = now();
  await db.execAsync('BEGIN TRANSACTION;');
  try {
    // The first payment freezes every member's allocation.
    if (!summary.allocationLocked) {
      await db.runAsync(
        `INSERT INTO share_cycles (group_id, cycle_number, min_retained_shares, last_tx_id, last_manual_id)
         VALUES (?, ?, ?,
           (SELECT COALESCE(MAX(id), 0) FROM financial_transactions),
           (SELECT COALESCE(MAX(id), 0) FROM manual_fund_entries))`,
        groupId, summary.cycleNumber, minShares,
      );
      for (const m of summary.members) {
        await db.runAsync(
          `INSERT INTO share_out_allocations (group_id, cycle_number, member_id, shares, savings, profit, share_out_date)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          groupId, summary.cycleNumber, m.memberId, m.shares, m.savings, m.profit, summary.shareOutDate,
        );
      }
      // The social fund is now part of the profit. The two rows cancel in the
      // box total; the cash leaves only as each member's profit is paid.
      if (summary.socialFund > 0) {
        for (const [accountType, type] of [
          ['social_fund', 'social_fund_distributed'],
          ['share_out', 'social_moved_to_profit'],
        ] as const) {
          await db.runAsync(
            `INSERT INTO financial_transactions (
              group_id, account_type, amount, reason, member_id, meeting_id,
              transaction_type, reversed_transaction_id, reversed, created_at
            ) VALUES (?, ?, ?, 'Social fund shared as profit', NULL, NULL, ?, NULL, 0, ?)`,
            groupId, accountType, -summary.socialFund, type, timestamp,
          );
        }
      }
    }
    if (loanDeducted > 0) {
      await recordLoanRepayment(groupId, memberId, loanDeducted, null, 'Loan deducted at share-out', true);
    }
    let interestLost = 0;
    if (writtenOff > 0 && loanShort > 0) {
      const writeOffId = await recordLoanRepayment(groupId, memberId, loanShort, null, 'Written off as loss at share-out', true);
      const split = await db.getFirstAsync<{ repayment_interest: number }>(
        'SELECT repayment_interest FROM financial_transactions WHERE id = ?', writeOffId,
      );
      interestLost = Number(split?.repayment_interest) || 0;
    }
    for (const [accountType, type, amount, reason] of [
      ['fines', 'fine_payment', finesDeducted, 'Fine deducted at share-out'],
      ['savings', 'cycle_payout', -row.savings, 'Savings returned at share-out'],
      ['share_out', 'profit_payout', row.profit, 'Profit paid at share-out'],
      ['savings', 'cycle_retained', retainedAmount, 'Shares left for the next cycle'],
      ['fines', 'fine_payment', writtenOff > 0 ? fineShort : 0, 'Written off as loss at share-out'],
      ['share_out', 'loss_written_off', writtenOff > 0 ? writtenOff - interestLost : 0, 'Written off as loss at share-out'],
      ['share_out', 'loss_written_off_interest', interestLost, 'Written off as loss at share-out'],
    ] as const) {
      if (!amount) continue;
      const result = await db.runAsync(
        `INSERT INTO financial_transactions (
          group_id, account_type, amount, reason, member_id, meeting_id,
          transaction_type, reversed_transaction_id, reversed, created_at
        ) VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, 0, ?)`,
        groupId, accountType, amount, reason, memberId, type, timestamp,
      );
      await addPassbookEntry(db, groupId, memberId, null, result.lastInsertRowId, type, amount, reason, timestamp);
    }
    const marked = await db.runAsync(
      `UPDATE share_out_allocations SET loan_deducted = ?, fines_deducted = ?, net_paid = ?, paid_at = ?, paid_by_member_id = ?,
         retained_shares = ?, retained_amount = ?, is_leaving = ?, written_off = ?
       WHERE group_id = ? AND cycle_number = ? AND member_id = ? AND paid_at IS NULL`,
      loanDeducted, finesDeducted, netPaid, timestamp, chairpersonMemberId,
      retainedShares, retainedAmount, leaving ? 1 : 0, writtenOff, groupId, summary.cycleNumber, memberId,
    );
    if (marked.changes !== 1) throw new Error('This member has already been paid.');
    await recalculateFinancialAccountsForGroup(db, groupId);
    await db.execAsync('COMMIT;');
  } catch (error) {
    await db.execAsync('ROLLBACK;');
    throw error;
  }
  return { loanDeducted, finesDeducted, retainedAmount, netPaid };
}

export type ShareOutLoss = { cycleNumber: number; memberName: string; amount: number };

/** Debts written off at every share-out, newest cycle first. */
export async function getShareOutLosses(groupId: number): Promise<ShareOutLoss[]> {
  const db = await getDatabase();
  return db.getAllAsync<ShareOutLoss>(
    `SELECT a.cycle_number AS cycleNumber, m.full_name AS memberName, a.written_off AS amount
     FROM share_out_allocations a JOIN members m ON m.id = a.member_id
     WHERE a.group_id = ? AND a.written_off > 0
     ORDER BY a.cycle_number DESC, m.full_name`,
    groupId,
  );
}

export type ShareOutBox = {
  /** Shares members left for the next cycle, including extra ones. */
  sharesLeft: number;
  /** Savings added after the share-out started. */
  topUps: number;
  insurance: number;
  /** Anything else not shared out, such as other income. */
  other: number;
  total: number;
};

/** The cash that must still be in the box after the share-out. */
export async function getShareOutBox(groupId: number): Promise<ShareOutBox> {
  const fund = await getTotalFund(groupId);
  const db = await getDatabase();
  const cycle = await db.getFirstAsync<{ cycle_number: number; last_tx_id: number }>(
    'SELECT cycle_number, last_tx_id FROM share_cycles WHERE group_id = ? ORDER BY cycle_number DESC LIMIT 1',
    groupId,
  );
  const left = await db.getFirstAsync<{ total: number }>(
    'SELECT COALESCE(SUM(retained_amount), 0) AS total FROM share_out_allocations WHERE group_id = ? AND cycle_number = ?',
    groupId, Number(cycle?.cycle_number ?? 0),
  );
  const added = await db.getFirstAsync<{ total: number }>(
    `SELECT COALESCE(SUM(amount), 0) AS total FROM financial_transactions
     WHERE group_id = ? AND account_type = 'savings' AND transaction_type = 'savings_contribution'
       AND reversed = 0 AND id > ?`,
    groupId, Number(cycle?.last_tx_id ?? 0),
  );
  const insuranceRow = await db.getFirstAsync<{ balance: number }>(
    `SELECT balance FROM financial_accounts WHERE group_id = ? AND account_type = 'insurance_fund' LIMIT 1`,
    groupId,
  );
  const sharesLeft = Math.round(Number(left?.total) || 0);
  const topUps = Math.round(Number(added?.total) || 0);
  const insurance = Math.max(0, Math.round(Number(insuranceRow?.balance) || 0));
  // Insurance is kept apart from Cash in Box, but it is in the same box.
  const total = Math.round(fund.cashInBox) + insurance;
  return { sharesLeft, topUps, insurance, other: total - sharesLeft - topUps - insurance, total };
}

/**
 * Closes a fully paid cycle: leavers become inactive, every executive term
 * expires, the newly elected executives are recorded and the next share-out
 * date is set.
 */
export async function startNewCycle(
  groupId: number,
  chairpersonMemberId: number,
  pin: string,
  elected: Record<string, number>,
  nextShareOutDate: string,
  cashCounted: number,
  /** Written-off members the group has agreed to take back. */
  readmitted: number[] = [],
): Promise<number> {
  const check = await verifyHistoricalChairpersonPin(groupId, chairpersonMemberId, pin);
  if (check.success !== true) throw new Error('Enter the PIN of the active Chairperson.');

  const summary = await getGroupProfitPerShare(groupId);
  if (!summary.allocationLocked || summary.members.some((m) => !m.paidAt)) {
    throw new Error('Pay every member before starting the new cycle.');
  }
  const parsed = new Date(`${nextShareOutDate}T00:00:00`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(nextShareOutDate) || Number.isNaN(parsed.getTime()) || parsed.getTime() <= Date.now()) {
    throw new Error('Enter the next share-out date as YYYY-MM-DD, in the future.');
  }

  const posts = Object.entries(elected).filter(([, id]) => !!id);
  const ids = posts.map(([, id]) => id);
  if (!elected.Chairperson || posts.length < 2) throw new Error('Elect a Chairperson and at least one other executive.');
  if (new Set(ids).size !== ids.length) throw new Error('Each executive post needs a different member.');

  const leavers = new Set(summary.members
    .filter((m) => m.leaving && !(m.writtenOff > 0 && readmitted.includes(m.memberId)))
    .map((m) => m.memberId));
  const everyone = await (await getDatabase()).getAllAsync<{ id: number; full_name: string }>(
    'SELECT id, full_name FROM members WHERE group_id = ?', groupId,
  );
  for (const m of everyone) {
    const loan = await getMemberLoanBalance(groupId, Number(m.id));
    const fines = await getMemberOutstandingFineTotal(groupId, Number(m.id));
    if (loan.balance > 0.5 || fines > 0.5) {
      throw new Error(`${m.full_name} still has an open loan or fine. Settle it before starting the new cycle.`);
    }
  }
  const box = await getShareOutBox(groupId);
  if (!Number.isFinite(cashCounted) || Math.abs(cashCounted - box.total) >= 1) {
    throw new Error(`The cash counted must be ${box.total.toLocaleString()}: shares left ${box.sharesLeft.toLocaleString()}, top-ups ${box.topUps.toLocaleString()}, insurance ${box.insurance.toLocaleString()}, other ${box.other.toLocaleString()}.`);
  }
  const meeting = await getOpenMeeting(groupId);
  if (!meeting) throw new Error('Open the election meeting first, then start the new cycle.');
  const active = new Set((await getMembersByGroupId(groupId)).map((m) => Number(m.id)));
  if (ids.some((id) => !active.has(id) || leavers.has(id))) throw new Error('Executives must be members who are continuing.');

  const db = await getDatabase();
  const credential = await db.getFirstAsync<{ n: number }>(
    'SELECT COUNT(*) AS n FROM member_credentials WHERE member_id = ? AND passcode_hash IS NOT NULL', elected.Chairperson,
  );
  if (!Number(credential?.n)) throw new Error('The new Chairperson needs a PIN first. Set it in Add Members.');

  await db.execAsync('BEGIN TRANSACTION;');
  try {
    for (const id of leavers) {
      await db.runAsync("UPDATE members SET status = 'inactive' WHERE id = ? AND group_id = ?", id, groupId);
    }
    await db.runAsync(
      "UPDATE members SET role = 'member', is_super_user = 0, assigned_roles = '' WHERE group_id = ?", groupId,
    );
    for (const [post, id] of posts) {
      await db.runAsync(
        "UPDATE members SET role = 'executive', is_super_user = ?, assigned_roles = ? WHERE id = ? AND group_id = ?",
        post === 'Chairperson' ? 1 : 0, post, id, groupId,
      );
    }
    await db.runAsync(
      'UPDATE vsla_setup_rules SET share_out_date = ?, updated_at = ? WHERE group_id = ?',
      nextShareOutDate, now(), groupId,
    );
    await db.runAsync(
      `UPDATE share_cycles SET closed_at = ?, election_meeting_id = ?,
         locked_tx_id = (SELECT COALESCE(MAX(id), 0) FROM financial_transactions),
         locked_manual_id = (SELECT COALESCE(MAX(id), 0) FROM manual_fund_entries)
       WHERE group_id = ? AND cycle_number = ?`,
      now(), meeting.id, groupId, summary.cycleNumber,
    );
    await db.execAsync('COMMIT;');
  } catch (error) {
    await db.execAsync('ROLLBACK;');
    throw error;
  }
  return summary.cycleNumber + 1;
}

/* ============================================================
   BACKUP / RESTORE
   ============================================================ */

export type EbadsaveBackup = {
  version: 1;
  created_at: string;
  tables: Record<string, unknown[]>;
};

const BACKUP_TABLES = [
  'groups', 'group_registration_attempts', 'members', 'member_opening_balances', 'onboarding_balance_audit',
  'deleted_member_numbers', 'member_next_of_kin', 'next_of_kin_change_history', 'next_of_kin_benefits', 'group_rules',
  'vsla_setup_rules', 'group_meetings', 'meeting_postponements', 'member_credentials',
  'member_auth_attempts', 'member_transaction_signatures', 'app_access_sessions',
  'app_access_authorizers', 'meeting_attendance', 'meeting_closures',
  'financial_accounts', 'financial_collections', 'financial_collection_items',
  'financial_transactions', 'insurance_replenishment_obligations', 'insurance_replenishment_payments',
  'insurance_payout_clearance_pending', 'insurance_payout_clearance_audit',
  'historical_transaction_imports', 'historical_extra_entries', 'historical_member_loan_balances', 'historical_migration_imports', 'historical_migration_drafts', 'historical_migration_approvals', 'historical_migration_closures', 'manual_fund_entries', 'historical_corrections_log', 'financial_transaction_reversals', 'receipts',
  'notification_queue', 'notification_delivery', 'meeting_audit_records',
  'sync_queue', 'member_passbook_records', 'member_statement_records',
  'loan_interest_charges', 'meeting_loan_interest_charges', 'loan_policy_settings', 'loan_committee_members', 'loan_applications',
  'loan_records', 'loan_repayment_schedule', 'loan_contract_interest_charges', 'loan_guarantors',
  'loan_committee_approvals', 'loan_deductions',
  'loan_emergency_freezes', 'loan_audit_log',
  'rotating_fund_settings', 'rotating_fund_pots', 'rotating_fund_topups', 'rotating_fund_cycles', 'rotating_fund_participants', 'rotating_fund_payments', 'rotating_fund_fines', 'rotating_fund_declines',
  'share_out_allocations', 'share_cycles',
] as const;

export async function createDatabaseBackup(): Promise<string> {
  const db = await getDatabase();
  const tables: Record<string, unknown[]> = {};
  for (const table of BACKUP_TABLES) {
    tables[table] = await db.getAllAsync(`SELECT * FROM ${table}`);
  }
  tables.app_billing_record = await exportBillingRows(db);
  return JSON.stringify({ version: 1, created_at: now(), tables } satisfies EbadsaveBackup);
}

/**
 * Create a group-specific backup without changing local data.
 * Rows are selected through the group's id and its member IDs. The output
 * retains the source table schemas/columns but includes only this group's rows.
 */
export async function createGroupDatabaseBackup(groupId: number): Promise<string> {
  if (!Number.isInteger(groupId) || groupId <= 0) {
    throw new Error('A valid local group ID is required for group backup.');
  }

  const db = await getDatabase();
  const group = await db.getFirstAsync<{ id: number; group_number: string | number }>(
    'SELECT id, group_number FROM groups WHERE id = ? LIMIT 1',
    groupId,
  );
  if (!group) throw new Error('The selected group does not exist on this device.');

  const members = await db.getAllAsync<{ id: number }>(
    'SELECT id FROM members WHERE group_id = ?',
    groupId,
  );
  const memberIds = members.map((member) => Number(member.id));
  const memberSet = new Set(memberIds);
  const tables: Record<string, unknown[]> = {};

  // Table-to-owner mappings are explicit. Unknown tables are included only if
  // empty, so adding a table cannot accidentally leak other groups' data.
  const groupTables = new Set([
    'group_registration_attempts', 'group_rules', 'vsla_setup_rules',
    'group_meetings', 'meeting_postponements', 'financial_accounts', 'financial_collections',
    'financial_collection_items', 'financial_transactions',
    'insurance_replenishment_obligations', 'insurance_replenishment_payments',
    'insurance_payout_clearance_pending', 'insurance_payout_clearance_audit',
    'financial_transaction_reversals', 'receipts', 'notification_queue',
    'notification_delivery', 'meeting_audit_records', 'sync_queue',
    'member_passbook_records', 'member_statement_records',
    'loan_interest_charges', 'meeting_loan_interest_charges',
    'loan_policy_settings', 'loan_committee_members', 'loan_applications',
    'loan_records', 'loan_repayment_schedule', 'loan_contract_interest_charges',
    'loan_guarantors', 'loan_committee_approvals', 'loan_deductions',
    'loan_emergency_freezes', 'loan_audit_log', 'member_opening_balances',
    'rotating_fund_settings', 'rotating_fund_pots', 'rotating_fund_topups', 'rotating_fund_cycles', 'rotating_fund_participants', 'rotating_fund_payments', 'rotating_fund_fines', 'rotating_fund_declines',
    'onboarding_balance_audit', 'historical_transaction_imports',
    'historical_extra_entries', 'historical_member_loan_balances',
    'historical_migration_imports', 'historical_migration_drafts', 'historical_migration_approvals', 'historical_migration_closures',
    'manual_fund_entries', 'historical_corrections_log', 'share_out_allocations', 'share_cycles',
  ]);
  const memberTables = new Set([
    'deleted_member_numbers', 'member_next_of_kin', 'next_of_kin_change_history',
    'next_of_kin_benefits', 'member_credentials', 'member_auth_attempts',
    'member_transaction_signatures', 'app_access_sessions',
    'app_access_authorizers', 'meeting_attendance', 'meeting_closures',
  ]);

  const schemaCache = new Map<string, Set<string>>();
  for (const table of BACKUP_TABLES) {
    const columns = await db.getAllAsync<{ name: string }>(`PRAGMA table_info("${table}")`);
    const columnNames = new Set<string>(columns.map((column) => String(column.name)));
    schemaCache.set(table, columnNames);

    if (table === 'groups') {
      tables[table] = await db.getAllAsync('SELECT * FROM groups WHERE id = ?', groupId);
      continue;
    }
    if (table === 'members') {
      tables[table] = await db.getAllAsync('SELECT * FROM members WHERE group_id = ?', groupId);
      continue;
    }

    // Registration attempts do not store group_id. Include only attempts whose
    // assigned group_number matches this group's KYA number; never include
    // unrelated pending registrations in a group-only backup.
    if (table === 'group_registration_attempts') {
      tables[table] = await db.getAllAsync(
        'SELECT * FROM group_registration_attempts WHERE CAST(group_number AS TEXT) = ?',
        String(group.group_number),
      );
      continue;
    }

    // meeting_closures has no group_id or member_id column. Its ownership is
    // inherited through meeting_id -> group_meetings.group_id.
    if (table === 'meeting_closures') {
      tables[table] = await db.getAllAsync(
        `SELECT mc.*
         FROM meeting_closures mc
         INNER JOIN group_meetings gm ON gm.id = mc.meeting_id
         WHERE gm.group_id = ?`,
        groupId,
      );
      continue;
    }

    // loan_repayment_schedule has no group_id or member_id column. Its
    // ownership is inherited through loan_id -> loan_records.group_id.
    if (table === 'loan_repayment_schedule') {
      tables[table] = await db.getAllAsync(
        `SELECT lrs.*
         FROM loan_repayment_schedule lrs
         INNER JOIN loan_records lr ON lr.id = lrs.loan_id
         WHERE lr.group_id = ?`,
        groupId,
      );
      continue;
    }

    // financial_transaction_reversals has no group_id column. Its ownership is
    // inherited from the transaction it reverses (financial_transactions.group_id,
    // the same owner as that transaction's meeting). Mapped explicitly, never skipped.
    if (table === 'financial_transaction_reversals') {
      tables[table] = await db.getAllAsync(
        `SELECT ftr.*
         FROM financial_transaction_reversals ftr
         INNER JOIN financial_transactions ft ON ft.id = ftr.original_transaction_id
         WHERE ft.group_id = ?`,
        groupId,
      );
      continue;
    }

    if (groupTables.has(table) && columnNames.has('group_id')) {
      tables[table] = await db.getAllAsync(`SELECT * FROM "${table}" WHERE group_id = ?`, groupId);
      continue;
    }
    if (memberTables.has(table) && columnNames.has('member_id')) {
      const allRows = await db.getAllAsync<Record<string, unknown>>(`SELECT * FROM "${table}"`);
      tables[table] = allRows.filter((row) => memberSet.has(Number(row.member_id)));
      continue;
    }
    if (memberTables.has(table) && columnNames.has('group_id')) {
      tables[table] = await db.getAllAsync(`SELECT * FROM "${table}" WHERE group_id = ?`, groupId);
      continue;
    }

    // Fail closed: never silently omit rows from a table whose ownership cannot
    // be established. This prevents producing an incomplete group backup.
    const unclassifiedCount = await db.getFirstAsync<{ count: number }>(`SELECT COUNT(*) AS count FROM "${table}"`);
    if (Number(unclassifiedCount?.count ?? 0) > 0) {
      throw new Error(`Cannot safely create a group backup: ownership for table ${table} is not mapped.`);
    }
    tables[table] = [];
  }

  tables.app_billing_record = await exportBillingRows(db);
  const payload = {
    version: 1 as const,
    created_at: now(),
    group_number: String(group.group_number).replace(/^KYA\s*/i, ''),
    group_id: groupId,
    tables,
  };
  return JSON.stringify(payload);
}

/**
 * Inserts restored rows, preparing each statement once per table instead of once
 * per row. The caller owns the transaction.
 */
async function insertBackupRows(
  db: SQLite.SQLiteDatabase,
  table: string,
  rows: Record<string, unknown>[],
  onRow?: () => void,
): Promise<void> {
  let statement: SQLite.SQLiteStatement | null = null;
  let preparedColumns = '';
  try {
    for (const row of rows) {
      const keys = Object.keys(row);
      if (!keys.length) continue;
      const columns = keys.map((key) => `"${key}"`).join(', ');
      if (!statement || columns !== preparedColumns) {
        await statement?.finalizeAsync();
        statement = null;
        statement = await db.prepareAsync(
          `INSERT INTO "${table}" (${columns}) VALUES (${keys.map(() => '?').join(', ')})`,
        );
        preparedColumns = columns;
      }
      await statement.executeAsync(keys.map((key) => row[key] as any));
      onRow?.();
    }
  } finally {
    await statement?.finalizeAsync();
  }
}

/**
 * Restore one validated group snapshot transactionally. It deletes/replaces
 * only rows belonging to the target group/member IDs, never the whole DB.
 */
/**
 * Restore a group snapshot only onto a genuinely empty local database.
 *
 * The snapshot preserves source primary/foreign keys. Restoring into a database
 * that already has records would require remapping every foreign-key reference;
 * until that mapping is implemented and tested, this function refuses to merge
 * or replace groups. No existing group or member data is deleted.
 */
export async function restoreGroupDatabaseBackup(
  backup: string,
  expectedGroupNumber: string | number,
  onRows?: (done: number, total: number) => void,
): Promise<void> {
  let parsed: (EbadsaveBackup & { group_number?: string | number; group_id?: number });
  try {
    parsed = JSON.parse(backup) as EbadsaveBackup & {
      group_number?: string | number;
      group_id?: number;
    };
  } catch {
    throw new Error('The group backup is not valid JSON. No local data was changed.');
  }

  const normalizeGroupNumber = (value: string | number) =>
    String(value).replace(/^KYA\s*/i, '').trim();
  const expected = normalizeGroupNumber(expectedGroupNumber);
  const actual = normalizeGroupNumber(parsed?.group_number ?? '');
  if (!parsed || parsed.version !== 1 || !parsed.tables || !expected || actual !== expected) {
    throw new Error('Backup group identity does not match the requested KYA group. No local data was changed.');
  }

  const optionalNewTables = new Set(['insurance_replenishment_obligations', 'insurance_replenishment_payments', 'insurance_payout_clearance_pending', 'insurance_payout_clearance_audit', 'historical_migration_imports', 'historical_migration_drafts', 'historical_migration_approvals', 'historical_migration_closures', 'manual_fund_entries', 'historical_corrections_log', 'rotating_fund_settings', 'rotating_fund_pots', 'rotating_fund_topups', 'rotating_fund_cycles', 'rotating_fund_participants', 'rotating_fund_payments', 'rotating_fund_fines', 'rotating_fund_declines']);
  for (const table of BACKUP_TABLES) {
    if (!Array.isArray(parsed.tables[table])) {
      if (optionalNewTables.has(table)) parsed.tables[table] = [];
      else throw new Error(`Group backup is missing table ${table}. No local data was changed.`);
    }
  }

  const incomingGroups = parsed.tables.groups as Record<string, unknown>[];
  if (incomingGroups.length !== 1) {
    throw new Error('The backup must contain exactly one group record. No local data was changed.');
  }
  const backupGroup = incomingGroups[0];
  if (normalizeGroupNumber(String(backupGroup.group_number ?? '')) !== expected) {
    throw new Error('The group record inside the backup does not match its group identity. No local data was changed.');
  }

  const db = await getDatabase();
  // Refuse restore if any backed-up table already contains data. This is stricter
  // than checking groups alone and prevents primary-key/FK collisions or merges.
  for (const table of BACKUP_TABLES) {
    const count = await db.getFirstAsync<{ count: number }>(`SELECT COUNT(*) AS count FROM "${table}"`);
    if (Number(count?.count ?? 0) > 0) {
      throw new Error(
        'This phone already has local records. To protect existing groups, this restore was stopped without changing data. Use a clean app database for this recovery.',
      );
    }
  }

  // Validate the snapshot's internal ownership before inserting anything.
  const groupId = Number(backupGroup.id);
  if (!Number.isInteger(groupId) || groupId <= 0) {
    throw new Error('The backup group ID is invalid. No local data was changed.');
  }
  const memberRows = parsed.tables.members as Record<string, unknown>[];
  const memberIds = new Set<number>();
  for (const member of memberRows) {
    const id = Number(member.id);
    if (!Number.isInteger(id) || id <= 0 || Number(member.group_id) !== groupId) {
      throw new Error('The backup contains an invalid member/group relationship. No local data was changed.');
    }
    if (memberIds.has(id)) throw new Error('The backup contains duplicate member IDs. No local data was changed.');
    memberIds.add(id);
  }

  const groupOwnedTables = new Set([
    'group_registration_attempts', 'group_rules', 'vsla_setup_rules', 'group_meetings', 'meeting_postponements',
    'financial_accounts', 'financial_collections', 'financial_collection_items',
    'financial_transactions', 'insurance_replenishment_obligations', 'insurance_replenishment_payments',
    'insurance_payout_clearance_pending', 'insurance_payout_clearance_audit',
    'financial_transaction_reversals', 'receipts',
    'notification_queue', 'notification_delivery', 'meeting_audit_records', 'sync_queue',
    'member_passbook_records', 'member_statement_records', 'loan_interest_charges',
    'meeting_loan_interest_charges', 'loan_policy_settings', 'loan_committee_members',
    'loan_applications', 'loan_records', 'loan_repayment_schedule',
    'loan_contract_interest_charges', 'loan_guarantors', 'loan_committee_approvals',
    'loan_deductions', 'loan_emergency_freezes', 'loan_audit_log',
    'member_opening_balances', 'onboarding_balance_audit', 'historical_transaction_imports',
    'historical_extra_entries', 'historical_member_loan_balances',
    'historical_migration_imports', 'historical_migration_drafts', 'historical_migration_approvals', 'historical_migration_closures',
    'manual_fund_entries', 'historical_corrections_log',
    'rotating_fund_settings', 'rotating_fund_pots', 'rotating_fund_topups', 'rotating_fund_cycles', 'rotating_fund_participants', 'rotating_fund_payments', 'rotating_fund_fines', 'rotating_fund_declines',
    'share_out_allocations', 'share_cycles',
  ]);
  const backupMeetingIds = new Set(
    (parsed.tables.group_meetings as Record<string, unknown>[]).map((meeting) => Number(meeting.id)),
  );
  const backupLoanIds = new Set(
    (parsed.tables.loan_records as Record<string, unknown>[]).map((loan) => Number(loan.id)),
  );
  const backupTransactionIds = new Set(
    (parsed.tables.financial_transactions as Record<string, unknown>[]).map((tx) => Number(tx.id)),
  );
  const memberOwnedTables = new Set([
    'deleted_member_numbers', 'member_next_of_kin', 'next_of_kin_change_history',
    'next_of_kin_benefits', 'member_credentials', 'member_auth_attempts',
    'member_transaction_signatures', 'app_access_sessions', 'app_access_authorizers',
    'meeting_attendance', 'meeting_closures',
  ]);
  for (const table of BACKUP_TABLES) {
    if (table === 'groups') continue;
    const rows = Array.isArray(parsed.tables[table]) ? parsed.tables[table] as Record<string, unknown>[] : [];
    const columns = await db.getAllAsync<{ name: string }>(`PRAGMA table_info("${table}")`);
    const names = new Set(columns.map((column) => column.name));
    for (const row of rows) {
      if (table === 'meeting_closures' && !backupMeetingIds.has(Number(row.meeting_id))) {
        throw new Error('Backup table meeting_closures contains a closure for a meeting outside this group. No local data was changed.');
      }
      if (table === 'loan_repayment_schedule' && !backupLoanIds.has(Number(row.loan_id))) {
        throw new Error('Backup table loan_repayment_schedule contains a repayment schedule for a loan outside this group. No local data was changed.');
      }
      if (table === 'financial_transaction_reversals' && !backupTransactionIds.has(Number(row.original_transaction_id))) {
        throw new Error('Backup table financial_transaction_reversals contains a reversal for a transaction outside this group. No local data was changed.');
      }
      if (table === 'historical_migration_closures' && !memberIds.has(Number(row.signed_off_by_member_id))) {
        throw new Error('Backup historical migration closure refers to an unknown sign-off member. No local data was changed.');
      }
      if (groupOwnedTables.has(table) && names.has('group_id') && Number(row.group_id) !== groupId) {
        throw new Error(`Backup table ${table} contains a row for another group. No local data was changed.`);
      }
      if (memberOwnedTables.has(table) && names.has('group_id') && Number(row.group_id) !== groupId) {
        throw new Error(`Backup table ${table} contains a row for another group. No local data was changed.`);
      }
      if (memberOwnedTables.has(table) && names.has('member_id') && !memberIds.has(Number(row.member_id))) {
        throw new Error(`Backup table ${table} contains a row for an unknown member. No local data was changed.`);
      }
    }
  }

  const totalRows = BACKUP_TABLES.reduce((sum, table) => sum + (parsed.tables[table]?.length ?? 0), 0);
  let doneRows = 0;
  const onRow = () => {
    doneRows += 1;
    if (doneRows % 100 === 0 || doneRows === totalRows) onRows?.(doneRows, totalRows);
  };

  await db.execAsync('BEGIN TRANSACTION;');
  try {
    for (const table of BACKUP_TABLES) {
      const rows = Array.isArray(parsed.tables[table]) ? parsed.tables[table] as Record<string, unknown>[] : [];
      await insertBackupRows(db, table, rows, onRow);
    }
    await importBillingRows(db, parsed.tables.app_billing_record);
    await db.execAsync('COMMIT;');
  } catch (error) {
    await db.execAsync('ROLLBACK;');
    throw error;
  }

  const restoredGroup = await db.getFirstAsync<{ id: number }>(
    'SELECT id FROM groups WHERE CAST(group_number AS TEXT) = ? OR CAST(group_number AS TEXT) = ? LIMIT 1',
    expected,
    `KYA ${expected}`,
  );
  if (restoredGroup) {
    await ensureFinancialAccountsForAllGroups(db);
    await recalculateFinancialAccountsForGroup(db, restoredGroup.id);
    await activateMembersWithoutCredentials(restoredGroup.id);
  }
}

export async function restoreDatabaseBackup(backup: string): Promise<void> {
  const parsed = JSON.parse(backup) as EbadsaveBackup;
  if (!parsed || parsed.version !== 1 || !parsed.tables) {
    throw new Error('Invalid Ebadsave backup file.');
  }
  const db = await getDatabase();
  await db.execAsync('BEGIN TRANSACTION;');
  try {
    for (const table of [...BACKUP_TABLES].reverse()) {
      await db.runAsync(`DELETE FROM ${table}`);
    }
    for (const table of BACKUP_TABLES) {
      const rows = Array.isArray(parsed.tables[table]) ? parsed.tables[table] as Record<string, unknown>[] : [];
      await insertBackupRows(db, table, rows);
    }
    await importBillingRows(db, parsed.tables.app_billing_record);
    await db.execAsync('COMMIT;');
    await ensureFinancialAccountsForAllGroups(db);
    for (const group of await db.getAllAsync<{ id: number }>('SELECT id FROM groups')) {
      await recalculateFinancialAccountsForGroup(db, group.id);
    }
    await activateMembersWithoutCredentials();
  } catch (error) {
    await db.execAsync('ROLLBACK;');
    throw error;
  }
}

/* ============================================================
   DATABASE COMPATIBILITY
   ============================================================ */

export async function initializeDatabase(): Promise<void> {
  await getDatabase();
  try {
    await activateMembersWithoutCredentials();
  } catch (error) {
    console.warn('Member activation check failed', error);
  }
}

export async function initDatabase(): Promise<void> {
  await initializeDatabase();
}

/* ============================================================
   GROUP FUNCTIONS
   ============================================================ */

export async function getAllGroups(): Promise<GroupRecord[]> {
  const db = await getDatabase();

  return db.getAllAsync<GroupRecord>(
    `${GROUP_SELECT}
     ORDER BY
       CASE WHEN status = 'active' THEN 0 ELSE 1 END,
       group_number ASC,
       id ASC`,
  );
}

export async function getActiveGroup(): Promise<GroupRecord | null> {
  const db = await getDatabase();

  return db.getFirstAsync<GroupRecord>(
    `${GROUP_SELECT}
     WHERE status = 'active'
     ORDER BY id ASC
     LIMIT 1`,
  );
}

async function findNextAvailableGroupNumber(
  db: SQLite.SQLiteDatabase,
  rangeStart: number = GROUP_START,
  rangeEnd: number = GROUP_END,
): Promise<number> {
  await refreshGroupDormancy(db);

  const groups =
    await db.getAllAsync<{
      group_number: string | number;
      status: string;
      last_activity_at: string;
    }>(
      `SELECT group_number, status, last_activity_at
       FROM groups`,
    );

  const reservedNumbers = new Set<number>();
  const dormantCutoff = new Date();
  dormantCutoff.setDate(
    dormantCutoff.getDate() - 90,
  );

  for (const group of groups) {
    const number = parseGroupNumber(group.group_number);

    if (
      number < rangeStart ||
      number > rangeEnd
    ) {
      continue;
    }

    if (rangeStart === TEST_GROUP_START) {
      // Test numbers may be reused after a test group is deleted.
      if (group.status !== 'deleted') {
        reservedNumbers.add(number);
      }
      continue;
    }

    // Production numbers remain reserved while active.
    // Dormant numbers become available only after 90 days.
    // Deleted production groups remain reserved.
    if (group.status === 'active') {
      reservedNumbers.add(number);
      continue;
    }

    if (group.status === 'dormant') {
      const lastActivity = new Date(
        group.last_activity_at,
      );

      if (lastActivity > dormantCutoff) {
        reservedNumbers.add(number);
      }
    }
  }

  for (
    let number = rangeStart;
    number <= rangeEnd;
    number += 1
  ) {
    if (!reservedNumbers.has(number)) {
      return number;
    }
  }

  throw new Error(
    'No group number is currently available in this range.',
  );
}

export async function createGroup(
  groupName: string,
  district: string,
  country: string,
  isTestGroup: boolean = false,
  reservedGroupNumber?: number,
  cloudflareGroupId?: string,
  currency?: string,
): Promise<number> {
  if (!isTestGroup && (!Number.isInteger(reservedGroupNumber) || reservedGroupNumber! < GROUP_START || reservedGroupNumber! > GROUP_END)) {
    throw new Error('A cloud-reserved production group number is required.');
  }

  const db = await getDatabase();

  const cleanName =
    normalizeText(groupName);

  const cleanDistrict =
    normalizeText(district);

  const cleanCountry =
    normalizeText(country);

  if (!cleanName) {
    throw new Error('Group name is required.');
  }

  if (!cleanDistrict) {
    throw new Error('District is required.');
  }

  if (!cleanCountry) {
    throw new Error('Country is required.');
  }

  const groupNumber = isTestGroup
    ? await findNextAvailableGroupNumber(db, TEST_GROUP_START, TEST_GROUP_END)
    : reservedGroupNumber!;

  if (!isTestGroup) {
    const duplicate = await db.getFirstAsync<{ id: number }>(
      'SELECT id FROM groups WHERE CAST(group_number AS INTEGER) = ? LIMIT 1',
      groupNumber,
    );
    if (duplicate) throw new Error(`KYA ${groupNumber} is already stored on this device. Contact support to reconcile this registration.`);
  }

  const timestamp = now();

  // The group's currency is chosen at registration (default: the country's
  // usual currency, otherwise UGX). It is locked after the first record.
  const groupCurrency = normalizeCurrency(
    currency || currencyForCountry(cleanCountry) || DEFAULT_CURRENCY,
  );

  const result =
    await db.runAsync(
      `INSERT INTO groups (
        group_number,
        group_name,
        district,
        country,
        currency,
        status,
        created_at,
        last_activity_at,
        cloudflare_group_id
      )
      VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
      groupNumber,
      cleanName,
      cleanDistrict,
      cleanCountry,
      groupCurrency,
      timestamp,
      timestamp,
      cloudflareGroupId ?? null,
    );

  const groupId =
    result.lastInsertRowId;

  await ensureFinancialAccountsForGroup(
    db,
    groupId,
  );

  await insertDefaultConstitution(
    db,
    groupId,
  );

  await createDefaultVSLASetupRules(
    db,
    groupId,
  );

  return groupId;
}

export async function registerGroup(input: {
  groupName: string;
  district: string;
  country: string;
  currency?: string;
  isTestGroup?: boolean;
}): Promise<GroupRecord> {
  if (input.isTestGroup === true) {
    const groupId = await createGroup(
      input.groupName,
      input.district,
      input.country,
      true,
      undefined,
      undefined,
      input.currency,
    );
    const testGroup = await getGroupById(groupId);
    if (!testGroup) throw new Error('Test group was created but could not be loaded.');
    return testGroup;
  }

  return registerGroupWithCloudflare(input);
}

export async function registerGroupWithCloudflare(input: {
  groupName: string;
  district: string;
  country: string;
  currency?: string;
}): Promise<GroupRecord> {
  const groupName = normalizeText(input.groupName);
  const district = normalizeText(input.district);
  const country = normalizeText(input.country);
  if (!groupName || !district || !country) throw new Error('Group name, district and country are required.');

  // Cloudflare is the sole authority for production KYA allocation.
  const reservation = await cloudflareRequest<{ ok: boolean; groupNumber: number; groupId: string }>(
    CLOUDFLARE_ENDPOINTS.registerGroup,
    { method: 'POST', body: { groupName, district, country } },
  );
  if (!reservation.ok || !Number.isInteger(reservation.groupNumber) || !reservation.groupId) {
    throw new Error('The cloud did not return a valid production group reservation.');
  }

  const groupId = await createGroup(groupName, district, country, false, reservation.groupNumber, reservation.groupId, input.currency);
  const group = await getGroupById(groupId);
  if (!group) throw new Error('The cloud reserved the group number, but the local group could not be loaded. Contact support; do not register again.');
  return group;
}

export async function deleteGroup(
  groupId: number,
): Promise<GroupRecord> {
  const db = await getDatabase();

  const group = await getGroupById(groupId);

  if (!group) {
    throw new Error('Group not found.');
  }

  if (group.status === 'deleted') {
    return group;
  }

  await db.runAsync(
    `UPDATE groups
     SET status = 'deleted'
     WHERE id = ?`,
    groupId,
  );

  const deletedGroup = await getGroupById(groupId);

  if (!deletedGroup) {
    throw new Error(
      'Group was deleted but could not be loaded.',
    );
  }

  return deletedGroup;
}

export async function undoDeleteGroup(
  groupId: number,
): Promise<GroupRecord> {
  const db = await getDatabase();

  const group = await getGroupById(groupId);

  if (!group) {
    throw new Error('Group not found.');
  }

  if (group.status !== 'deleted') {
    return group;
  }

  const timestamp = now();

  await db.runAsync(
    `UPDATE groups
     SET status = 'active',
         last_activity_at = ?
     WHERE id = ?`,
    timestamp,
    groupId,
  );

  const restoredGroup = await getGroupById(groupId);

  if (!restoredGroup) {
    throw new Error(
      'Group was restored but could not be loaded.',
    );
  }

  return restoredGroup;
}

export async function recordGroupActivity(
  groupId: number,
): Promise<void> {
  const db = unguarded(await getDatabase()); // only a timestamp

  await db.runAsync(
    `UPDATE groups
     SET
       status = 'active',
       last_activity_at = ?
     WHERE id = ?`,
    now(),
    groupId,
  );
}

export async function getGroupOnboardingLock(groupId: number): Promise<{
  onboarding_mode: 'new' | 'existing';
  onboarding_locked: boolean;
  onboarding_locked_at: string | null;
}> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<{
    onboarding_mode: 'new' | 'existing';
    onboarding_locked: number;
    onboarding_locked_at: string | null;
  }>(
    `SELECT onboarding_mode, onboarding_locked, onboarding_locked_at
     FROM groups WHERE id = ? LIMIT 1`,
    groupId,
  );

  if (!row) throw new Error('Group not found.');
  return {
    onboarding_mode: row.onboarding_mode,
    onboarding_locked: false,
    onboarding_locked_at: null,
  };
}

export async function setGroupOnboardingMode(
  groupId: number,
  mode: 'new' | 'existing',
): Promise<void> {
  const db = await getDatabase();
  const group = await db.getFirstAsync<{
    onboarding_locked: number;
  }>(
    `SELECT onboarding_locked FROM groups WHERE id = ? LIMIT 1`,
    groupId,
  );
  if (!group) throw new Error('Group not found.');
  await db.runAsync(
    `UPDATE groups SET onboarding_mode = ? WHERE id = ?`,
    mode,
    groupId,
  );
}

export type MemberOpeningBalanceRecord = {
  member_id: number;
  group_id: number;
  opening_shares: number | null;
  share_value: number | null;
  opening_savings: number | null;
  opening_loan_balance: number;
  loan_due_date: string | null;
  saved_at: string;
};

export async function getMemberOpeningBalances(
  groupId: number,
): Promise<MemberOpeningBalanceRecord[]> {
  const db = await getDatabase();
  return db.getAllAsync<MemberOpeningBalanceRecord>(
    `SELECT member_id, group_id, opening_shares, share_value,
            opening_savings, opening_loan_balance, loan_due_date, saved_at
     FROM member_opening_balances
     WHERE group_id = ?
     ORDER BY member_id ASC`,
    groupId,
  );
}

export type MemberOpeningBalanceInput = {
  member_id: number;
  opening_shares: number | null;
  share_value: number | null;
  opening_savings: number | null;
  opening_loan_balance: number;
  loan_due_date: string | null;
};

export async function saveMemberOpeningBalances(
  groupId: number,
  entries: MemberOpeningBalanceInput[],
): Promise<void> {
  const db = await getDatabase();
  const timestamp = now();

  const group = await db.getFirstAsync<{ onboarding_locked: number }>(
    `SELECT onboarding_locked FROM groups WHERE id = ? LIMIT 1`,
    groupId,
  );
  if (!group) throw new Error('Group not found.');

  for (const entry of entries) {
    const values = [entry.opening_shares, entry.share_value, entry.opening_savings, entry.opening_loan_balance];
    if (values.some((value) => value !== null && (!Number.isFinite(Number(value)) || Number(value) < 0))) {
      throw new Error('Opening balances must be non-negative valid numbers.');
    }
    if (entry.opening_shares !== null && !Number.isInteger(entry.opening_shares)) {
      throw new Error('Opening shares must be a whole number.');
    }
  }

  await db.withTransactionAsync(async () => {
    const currentGroup = await db.getFirstAsync<{ onboarding_locked: number }>(
      `SELECT onboarding_locked FROM groups WHERE id = ? LIMIT 1`,
      groupId,
    );
    if (!currentGroup) throw new Error('Group not found.');

    for (const entry of entries) {
      const member = await db.getFirstAsync<{ id: number }>(
        `SELECT id FROM members WHERE id = ? AND group_id = ? AND status = 'active' LIMIT 1`,
        entry.member_id,
        groupId,
      );
      if (!member) throw new Error(`Member ${entry.member_id} does not belong to this group or is inactive.`);

      await db.runAsync(
        `INSERT INTO member_opening_balances
          (member_id, group_id, opening_shares, share_value, opening_savings,
           opening_loan_balance, loan_due_date, saved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(member_id) DO UPDATE SET
           group_id = excluded.group_id,
           opening_shares = excluded.opening_shares,
           share_value = excluded.share_value,
           opening_savings = excluded.opening_savings,
           opening_loan_balance = excluded.opening_loan_balance,
           loan_due_date = excluded.loan_due_date,
           saved_at = excluded.saved_at`,
        entry.member_id,
        groupId,
        entry.opening_shares,
        entry.share_value,
        entry.opening_savings,
        entry.opening_loan_balance,
        entry.loan_due_date,
        timestamp,
      );

      await db.runAsync(
        `INSERT INTO onboarding_balance_audit
          (group_id, member_id, action, details, created_at)
         VALUES (?, ?, 'opening_balance_saved', ?, ?)`,
        groupId,
        entry.member_id,
        JSON.stringify({
          opening_shares: entry.opening_shares,
          share_value: entry.share_value,
          opening_savings: entry.opening_savings,
          opening_loan_balance: entry.opening_loan_balance,
          loan_due_date: entry.loan_due_date,
        }),
        timestamp,
      );
    }
  });
}

export async function getGroupById(
  groupId: number,
): Promise<GroupRecord | null> {
  const db = await getDatabase();

  const group = await db.getFirstAsync<GroupRecord>(
    `${GROUP_SELECT}
     WHERE id = ?
     LIMIT 1`,
    groupId,
  );
  // Every screen shows amounts in the group's own currency.
  if (group) setActiveCurrency(group.currency);
  return group;
}

/**
 * Changes a group's currency ONLY while the group has no money records at
 * all (no meetings, transactions, loans or historical entries). After the
 * first record the currency is locked so old amounts never change meaning.
 */
export async function setGroupCurrency(groupId: number, currency: string): Promise<void> {
  const code = String(currency ?? '').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) throw new Error('Choose a valid 3-letter currency code, for example UGX or KES.');
  const db = await getDatabase();
  const used = async (sql: string) =>
    Number((await db.getFirstAsync<{ c: number }>(sql, groupId))?.c ?? 0) > 0;
  const locked =
    (await used('SELECT COUNT(*) AS c FROM group_meetings WHERE group_id = ?')) ||
    (await used('SELECT COUNT(*) AS c FROM financial_transactions WHERE group_id = ?')) ||
    (await used('SELECT COUNT(*) AS c FROM historical_migration_imports WHERE group_id = ?')) ||
    (await used('SELECT COUNT(*) AS c FROM member_opening_balances WHERE group_id = ?')) ||
    (await used('SELECT COUNT(*) AS c FROM loan_records WHERE group_id = ?'));
  if (locked) {
    throw new Error('The currency is locked because this group already has records. It cannot be changed.');
  }
  await db.runAsync('UPDATE groups SET currency = ? WHERE id = ?', code, groupId);
  setActiveCurrency(code);
}

export async function updateGroup(
  groupId: number,
  groupName: string,
  district: string,
  country: string,
): Promise<GroupRecord> {
  const db = await getDatabase();

  const cleanName =
    normalizeText(groupName);

  const cleanDistrict =
    normalizeText(district);

  const cleanCountry =
    normalizeText(country);

  if (!cleanName) {
    throw new Error('Group name is required.');
  }

  if (!cleanDistrict) {
    throw new Error('District is required.');
  }

  if (!cleanCountry) {
    throw new Error('Country is required.');
  }

  const existingGroup =
    await getGroupById(groupId);

  if (!existingGroup) {
    throw new Error('Group not found.');
  }

  const timestamp = now();

  await db.runAsync(
    `UPDATE groups
     SET
       group_name = ?,
       district = ?,
       country = ?,
       last_activity_at = ?
     WHERE id = ?`,
    cleanName,
    cleanDistrict,
    cleanCountry,
    timestamp,
    groupId,
  );

  await db.runAsync(
    `UPDATE group_rules
     SET
       content = ?,
       updated_at = ?
     WHERE group_id = ?
     AND article_number = 1`,
    `This group shall operate as ${cleanName}, located in ${cleanDistrict}, ${cleanCountry}, under the unique group number KYA ${existingGroup.group_number}. Its purpose is to encourage members to save together, grow together, access appropriate financial services, support one another, and improve the financial wellbeing of members.`,
    timestamp,
    groupId,
  );

  const updatedGroup =
    await getGroupById(groupId);

  if (!updatedGroup) {
    throw new Error(
      'Group was updated but could not be loaded.',
    );
  }

  return updatedGroup;
}

/* ============================================================
   CONSTITUTION
   ============================================================ */

async function insertDefaultConstitution(
  db: SQLite.SQLiteDatabase,
  groupId: number,
): Promise<void> {
  const groupIdentity = await db.getFirstAsync<{
    group_number: string | number;
    group_name: string;
    district: string;
    country: string;
  }>(
    `SELECT group_number, group_name, district, country FROM groups WHERE id = ? LIMIT 1`,
    groupId,
  );
  const articleOne = groupIdentity
    ? `This group shall operate as ${groupIdentity.group_name}, located in ${groupIdentity.district}, ${groupIdentity.country}, under the unique group number KYA ${parseGroupNumber(groupIdentity.group_number)}. Its purpose is to encourage members to save together, grow together, access appropriate financial services, support one another, and improve the financial wellbeing of members.`
    : 'This group shall operate under its registered group name and unique KYA number. Its purpose is to encourage members to save together, grow together, access appropriate financial services, support one another, and improve the financial wellbeing of members.';

  const articles: Array<
    [number, string, string]
  > = [
    [
      1,
      'Name and Purpose',
      articleOne,
    ],
    [
      2,
      'Membership',
      'Membership shall be open to eligible persons who accept this constitution, follow group rules, contribute regularly, attend meetings, and participate in group activities.',
    ],
    [
      3,
      'Contributions',
      'Members shall make regular savings contributions according to the amount and schedule approved by the group. All contributions shall be properly recorded.',
    ],
    [
      4,
      'Loans',
      'Members may apply for loans subject to group approval and the availability of funds. The default maximum loan amount shall be three times the member savings, unless the group approves another limit through an amendment.',
    ],
    [
      5,
      'Meetings and Attendance',
      'Members shall attend scheduled meetings on time and participate in group activities. Members who are absent or late without an acceptable reason may be subject to penalties approved by the group.',
    ],
    [
      6,
      'Leadership',
      'The group shall have a Chair, Vice Chair, Secretary, Treasurer, two Money Counters, three Key Keepers, and a Supervisor. Leaders shall perform their duties honestly and in the interests of the group.',
    ],
    [
      7,
      'Welfare, and Insurance Fund',
      'The group may maintain welfare and insurance funds to support members during qualifying emergencies, approved welfare needs, and other circumstances agreed upon by members.',
    ],
    [
      8,
      'Penalties and Fines',
      'Members who fail to follow approved group rules may be required to pay penalties or fines. All fines shall be recorded and allocated to the group fines fund.',
    ],
    [
      9,
      'Sharing and Dissolution',
      'Savings, profits, and other group funds shall be shared according to approved group rules. If the group is dissolved, all outstanding obligations shall first be settled before the remaining funds are distributed.',
    ],
    [
      10,
      'Amendments',
      'This constitution may be amended when members approve proposed changes according to the agreed voting procedure. Approved amendments shall be recorded as part of the group constitution.',
    ],
    [
      11,
      'Executive expire period',
      'The executive committee shall serve for the period agreed by the members. At the end of the approved period, elections or approved replacements shall take place according to group rules.',
    ],
    [
      12,
      'Interest percentage and period of loan',
      'The group shall determine the applicable loan interest percentage and repayment period. These terms shall be approved by members and recorded in the group rules before loans are issued.',
    ],
  ];

  const timestamp = now();

  for (const article of articles) {
    await db.runAsync(
      `INSERT OR IGNORE INTO group_rules (
        group_id,
        article_number,
        title,
        content,
        effective_days,
        updated_at
      )
      VALUES (?, ?, ?, ?, 30, ?)`,
      groupId,
      article[0],
      article[1],
      article[2],
      timestamp,
    );
  }
}

export async function getGroupRules(
  groupId: number,
): Promise<GroupRuleRecord[]> {
  const db = await getDatabase();

  return db.getAllAsync<GroupRuleRecord>(
    `SELECT *
     FROM group_rules
     WHERE group_id = ?
     ORDER BY article_number ASC`,
    groupId,
  );
}

/* ============================================================
   VSLA SETUP RULE FUNCTIONS
   ============================================================ */

export async function getVSLASetupRules(
  groupId: number,
): Promise<VSLASetupRuleRecord | null> {
  const db = await getDatabase();

  let rules =
    await db.getFirstAsync<VSLASetupRuleRecord>(
      `SELECT *
       FROM vsla_setup_rules
       WHERE group_id = ?
       LIMIT 1`,
      groupId,
    );

  if (!rules) {
    await createDefaultVSLASetupRules(
      db,
      groupId,
    );

    rules =
      await db.getFirstAsync<VSLASetupRuleRecord>(
        `SELECT *
         FROM vsla_setup_rules
         WHERE group_id = ?
         LIMIT 1`,
        groupId,
      );
  }

  return rules ?? null;
}

export type MeetingDayInterestResult = {
  meetingId: number;
  meetingDate: string;
  checkedMembers: number;
  chargedMembers: number;
  totalInterest: number;
  skippedByPeriod: boolean;
  message: string;
};

function dateOnly(value: string | null | undefined): string | null {
  if (!value) return null;
  const match = String(value).match(/^(\d{4}-\d{2}-\d{2})/);
  if (!match) return null;
  return match[1];
}

function formatLocalDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function addDaysToDateOnly(value: string, days: number): string {
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return date.toISOString().slice(0, 10);
}

/** Add months from the original anchor, clamping only when a month is shorter. */
function addMonthsToDateOnly(anchorDate: string, months: number): string {
  const [year, month, day] = anchorDate.split('-').map(Number);
  const firstOfTarget = new Date(Date.UTC(year, month - 1 + months, 1));
  const targetYear = firstOfTarget.getUTCFullYear();
  const targetMonth = firstOfTarget.getUTCMonth();
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const targetDay = Math.min(day, lastDay);
  return `${targetYear}-${String(targetMonth + 1).padStart(2, '0')}-${String(targetDay).padStart(2, '0')}`;
}

function monthOffsetBetweenDates(anchorDate: string, laterDate: string): number {
  const [ay, am] = anchorDate.split('-').map(Number);
  const [ly, lm] = laterDate.split('-').map(Number);
  return (ly - ay) * 12 + (lm - am);
}

function daysBetweenDates(fromDate: string, toDate: string): number {
  const [fy, fm, fd] = fromDate.split('-').map(Number);
  const [ty, tm, td] = toDate.split('-').map(Number);
  const from = Date.UTC(fy, fm - 1, fd);
  const to = Date.UTC(ty, tm - 1, td);
  return Math.floor((to - from) / 86400000);
}

type FrozenLoan = { memberId: number; loanId: number | null; originalDueDate: string; newDueDate: string };
type LoanFreezeWindow = FrozenLoan & { frozenFrom: string; frozenTo: string };

/** Every loan moved by a cancelled meeting or No Meeting period, oldest first. */
async function getLoanFreezeWindows(db: SQLite.SQLiteDatabase, groupId: number): Promise<LoanFreezeWindow[]> {
  const rows = await db.getAllAsync<{ original_meeting_date: string; rescheduled_meeting_date: string; freeze_until: string | null; frozen_loans_json: string | null }>(
    `SELECT original_meeting_date, rescheduled_meeting_date, freeze_until, frozen_loans_json
     FROM meeting_postponements WHERE group_id = ? ORDER BY date(original_meeting_date), id`,
    groupId,
  );
  const windows: LoanFreezeWindow[] = [];
  for (const row of rows) {
    let items: FrozenLoan[] = [];
    try { items = JSON.parse(row.frozen_loans_json || '[]'); } catch { items = []; }
    for (const item of items) {
      if (!item.newDueDate) continue;
      windows.push({ ...item, frozenFrom: row.original_meeting_date, frozenTo: row.freeze_until || row.rescheduled_meeting_date });
    }
  }
  return windows;
}

/** No interest for a date inside the freeze, or on the new due date itself. */
function isDateFrozen(windows: LoanFreezeWindow[], date: string): boolean {
  return windows.some((w) => (date >= w.frozenFrom && date <= w.frozenTo) || date === w.newDueDate);
}

function frozenDaysBetween(windows: LoanFreezeWindow[], fromDate: string, toDate: string): number {
  return windows.reduce((total, w) => {
    const start = w.frozenFrom > fromDate ? w.frozenFrom : fromDate;
    const end = w.frozenTo < toDate ? w.frozenTo : toDate;
    return total + Math.max(0, daysBetweenDates(start, end));
  }, 0);
}

/** What to show a member whose loan was moved. Null when the current loan was never moved. */
export async function getMemberLoanFreeze(
  groupId: number,
  memberId: number,
): Promise<{ originalDueDate: string; frozenFrom: string; frozenTo: string; newDueDate: string } | null> {
  const db = await getDatabase();
  if ((await getMemberLoanBalance(groupId, memberId)).balance <= 0) return null;
  const contract = await db.getFirstAsync<{ id: number }>(
    `SELECT id FROM loan_records WHERE group_id = ? AND member_id = ? AND status IN ('active', 'frozen')
     ORDER BY issue_date DESC, id DESC LIMIT 1`,
    groupId, memberId,
  );
  const mine = (await getLoanFreezeWindows(db, groupId)).filter((w) =>
    Number(w.memberId) === memberId && (contract ? Number(w.loanId) === Number(contract.id) : w.loanId === null));
  if (!mine.length) return null;
  const first = mine[0];
  const last = mine[mine.length - 1];
  return { originalDueDate: first.originalDueDate, frozenFrom: last.frozenFrom, frozenTo: last.frozenTo, newDueDate: last.newDueDate };
}

/**
 * Applies monthly interest at most once for each contract's scheduled interest
 * date. New contracts use the date selected on Loan Disbursement; old contracts
 * without that saved anchor retain their historical meeting-day cadence.
 */
export async function applyMeetingDayLoanInterest(
  groupId: number,
  meetingId: number,
): Promise<MeetingDayInterestResult> {
  const db = await getDatabase();
  const meeting = await db.getFirstAsync<{ id: number; group_id: number; meeting_date: string; status: string }>(
    `SELECT id, group_id, meeting_date, status FROM group_meetings WHERE id = ? AND group_id = ? LIMIT 1`,
    meetingId, groupId,
  );
  if (!meeting) throw new Error('Cannot apply meeting interest: meeting not found for this group.');
  if (String(meeting.status).toLowerCase() !== 'open') {
    throw new Error('Meeting interest can only be applied to an open meeting.');
  }

  const meetingDate = dateOnly(meeting.meeting_date);
  if (!meetingDate) throw new Error('The meeting date is not valid.');
  const setup = await getVSLASetupRules(groupId);
  const legacyPeriod = String(setup?.loan_interest_period ?? 'per month').trim().toLowerCase();
  const legacyPercentage = Number(setup?.loan_interest_percentage ?? 0);
  const legacyMethod: LoanInterestMethod = setup?.loan_interest_method ?? 'fixed';

  const members = await db.getAllAsync<{ id: number }>(
    `SELECT id FROM members WHERE group_id = ? AND LOWER(TRIM(status)) = 'active' ORDER BY id`,
    groupId,
  );
  let checkedMembers = 0;
  let chargedMembers = 0;
  let totalInterest = 0;
  let skippedLegacyByPeriod = legacyPeriod !== 'per month';
  const freezeWindows = await getLoanFreezeWindows(db, groupId);

  for (const member of members) {
    // Newly-created monthly contracts are charged from the loan's saved terms,
    // not today's Setup Rules, so later rule edits do not change existing loans.
    const contractLoans = await db.getAllAsync<{
      id: number;
      principal_amount: number;
      interest_method: LoanInterestMethod;
      interest_rate: number;
      interest_period: string;
      issue_date: string;
      due_date: string;
      interest_anchor_date: string | null;
      interest_day_offset: number | null;
      status: string;
      monthly_recalculation_enabled: number;
    }>(
      `SELECT id, principal_amount, interest_method, interest_rate, interest_period,
              issue_date, due_date, interest_anchor_date, interest_day_offset, status, monthly_recalculation_enabled
       FROM loan_records
       WHERE group_id = ? AND member_id = ? AND status IN ('active', 'frozen')
       ORDER BY issue_date ASC, id ASC`,
      groupId, member.id,
    );

    if (contractLoans.length > 0) {
      checkedMembers += 1;
      let memberCharged = false;

      for (const loan of contractLoans) {
        if (Number(loan.monthly_recalculation_enabled ?? 0) !== 1 ||
            loan.status !== 'active' ||
            String(loan.interest_period).trim().toLowerCase() !== 'per month' ||
            !['flat', 'declining'].includes(loan.interest_method)) {
          continue;
        }
        const rate = Number(loan.interest_rate);
        if (!Number.isFinite(rate) || rate <= 0) continue;

        const alreadyCharged = await db.getFirstAsync<{ id: number }>(
          `SELECT id FROM loan_contract_interest_charges WHERE loan_id = ? AND meeting_id = ? AND is_voided = 0 LIMIT 1`,
          loan.id, meetingId,
        );
        if (alreadyCharged) continue;

        const frozen = freezeWindows.filter((w) => Number(w.loanId) === Number(loan.id));
        if (isDateFrozen(frozen, meetingDate)) continue;

        let scheduledInterestDate: string | null = null;
        const explicitDateCount = await db.getFirstAsync<{ count: number }>(
          `SELECT COUNT(*) AS count FROM loan_interest_schedule_dates WHERE loan_id = ? AND is_voided = 0`, loan.id,
        );
        if (Number(explicitDateCount?.count ?? 0) > 0) {
          // Period 1 interest is included in the Day-1 disbursement amount.
          // Later saved dates are charged once, at the first open meeting on/after each date.
          const savedDates = await db.getAllAsync<{ scheduled_date: string }>(
            `SELECT d.scheduled_date
             FROM loan_interest_schedule_dates d
             WHERE d.loan_id = ? AND d.is_voided = 0 AND d.period_number > 1
               AND d.scheduled_date <= ?
               AND NOT EXISTS (
                 SELECT 1 FROM loan_contract_interest_charges c
                 WHERE c.loan_id = d.loan_id AND c.scheduled_interest_date = d.scheduled_date AND c.is_voided = 0
               )
             ORDER BY d.period_number ASC`,
            loan.id, dateOnly(loan.due_date) ?? loan.due_date,
          );
          // Dates that fell inside a freeze are waived, not charged later.
          const nextSavedDate = savedDates.find((row) => !isDateFrozen(frozen, dateOnly(row.scheduled_date) ?? ''));
          if (!nextSavedDate) continue;
          scheduledInterestDate = dateOnly(nextSavedDate.scheduled_date);
          if (!scheduledInterestDate || meetingDate < scheduledInterestDate) continue;
        } else {
          const interestAnchorDate = dateOnly(loan.interest_anchor_date);
          if (interestAnchorDate) {
            // Legacy loans without saved per-period dates retain their original anchor-based cadence.
            const latestScheduled = await db.getFirstAsync<{ scheduled_interest_date: string | null }>(
              `SELECT MAX(scheduled_interest_date) AS scheduled_interest_date
               FROM loan_contract_interest_charges
               WHERE loan_id = ? AND scheduled_interest_date IS NOT NULL AND is_voided = 0`,
              loan.id,
            );
            const lastScheduledDate = dateOnly(latestScheduled?.scheduled_interest_date);
            const monthsAfterAnchor = lastScheduledDate
              ? Math.max(0, monthOffsetBetweenDates(interestAnchorDate, lastScheduledDate) + 1)
              : 0;
            let months = monthsAfterAnchor;
            scheduledInterestDate = addMonthsToDateOnly(interestAnchorDate, months);
            while (isDateFrozen(frozen, scheduledInterestDate)) scheduledInterestDate = addMonthsToDateOnly(interestAnchorDate, ++months);
            if (meetingDate < scheduledInterestDate) continue;
            const alreadyForScheduledDate = await db.getFirstAsync<{ id: number }>(
              `SELECT id FROM loan_contract_interest_charges
               WHERE loan_id = ? AND scheduled_interest_date = ? AND is_voided = 0 LIMIT 1`,
              loan.id, scheduledInterestDate,
            );
            if (alreadyForScheduledDate) continue;
          } else {
          // Legacy contracts created before the saved date selector keep their
          // prior 27–35 day cadence; the selected-date rule applies to new loans.
          const priorCharge = await db.getFirstAsync<{ charge_date: string | null }>(
            `SELECT MAX(charge_date) AS charge_date
             FROM loan_contract_interest_charges WHERE loan_id = ? AND is_voided = 0`,
            loan.id,
          );
          const referenceDate = dateOnly(priorCharge?.charge_date) ?? dateOnly(loan.issue_date);
          if (!referenceDate) continue;
          const elapsedDays = daysBetweenDates(referenceDate, meetingDate) - frozenDaysBetween(frozen, referenceDate, meetingDate);
          if (elapsedDays < 27 || elapsedDays > 35) continue;
          }
        }

        const outstanding = await db.getFirstAsync<{ balance: number }>(
          `SELECT COALESCE(SUM(
              MAX(0, principal_due - principal_paid) + MAX(0, interest_due - interest_paid)
            ), 0) AS balance
           FROM loan_repayment_schedule WHERE loan_id = ? AND is_voided = 0`,
          loan.id,
        );
        const outstandingBalance = Math.max(0, Number(outstanding?.balance ?? 0));
        if (outstandingBalance <= 0) continue;

        // Fixed monthly interest uses the original principal every month.
        // Declining monthly interest uses the actual remaining amount owed,
        // including previously accrued interest that has not yet been repaid.
        const interestBasis = loan.interest_method === 'flat'
          ? Number(loan.principal_amount)
          : outstandingBalance;
        const interestAmount = Number((interestBasis * rate / 100).toFixed(2));
        if (!Number.isFinite(interestAmount) || interestAmount <= 0) continue;

        const nextInstallment = await db.getFirstAsync<{ id: number; interest_due: number }>(
          `SELECT id, interest_due FROM loan_repayment_schedule
           WHERE loan_id = ? AND is_voided = 0
             AND (principal_paid + 0.000001 < principal_due OR interest_paid + 0.000001 < interest_due)
           ORDER BY due_date ASC, installment_number ASC LIMIT 1`,
          loan.id,
        );
        if (!nextInstallment) continue;

        await db.execAsync('BEGIN TRANSACTION;');
        try {
          const inserted = await db.runAsync(
            `INSERT OR IGNORE INTO loan_contract_interest_charges (
              group_id, loan_id, member_id, meeting_id, charge_date, scheduled_interest_date,
              opening_balance, interest_percentage, interest_method, interest_amount, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            groupId, loan.id, member.id, meetingId, meetingDate, scheduledInterestDate,
            interestBasis, rate, loan.interest_method, interestAmount, now(),
          );

          if (Number(inserted.changes ?? 0) === 1) {
            await db.runAsync(
              `UPDATE loan_repayment_schedule
               SET interest_due = interest_due + ?, updated_at = ? WHERE id = ?`,
              interestAmount, now(), nextInstallment.id,
            );
            await db.runAsync(
              `UPDATE loan_records
               SET total_interest = total_interest + ?, total_due = total_due + ?, updated_at = ?
               WHERE id = ? AND status = 'active'`,
              interestAmount, interestAmount, now(), loan.id,
            );
            await db.execAsync('COMMIT;');
            totalInterest += interestAmount;
            if (!memberCharged) {
              chargedMembers += 1;
              memberCharged = true;
            }
          } else {
            await db.execAsync('ROLLBACK;');
          }
        } catch (error) {
          await db.execAsync('ROLLBACK;');
          throw error;
        }
      }
      // Do not fall through to the legacy member-level calculation for contract borrowers.
      continue;
    }

    // Keep compatibility for old loans without a saved loan contract.
    if (legacyPeriod !== 'per month' || !Number.isFinite(legacyPercentage) || legacyPercentage <= 0) continue;
    const alreadyForMeeting = await db.getFirstAsync<{ id: number }>(
      `SELECT id FROM meeting_loan_interest_charges WHERE group_id = ? AND member_id = ? AND meeting_id = ? AND is_voided = 0 LIMIT 1`,
      groupId, member.id, meetingId,
    );
    if (alreadyForMeeting) continue;

    const issued = await db.getFirstAsync<{ total: number; latest_date: string | null }>(
      `SELECT COALESCE(SUM(ABS(amount)), 0) AS total, MAX(substr(created_at, 1, 10)) AS latest_date
       FROM financial_transactions
       WHERE group_id = ? AND member_id = ? AND account_type = 'loan_fund'
         AND transaction_type = 'loan_issued' AND reversed = 0`,
      groupId, member.id,
    );
    const repayments = await db.getFirstAsync<{ total: number }>(
      `SELECT COALESCE(SUM(amount), 0) AS total FROM financial_transactions
       WHERE group_id = ? AND member_id = ? AND account_type = 'loan_repayment'
         AND transaction_type = 'loan_repayment' AND reversed = 0`,
      groupId, member.id,
    );
    const originalPrincipal = Math.max(0, Number(issued?.total ?? 0));
    const outstandingPrincipal = Math.max(0, originalPrincipal - Number(repayments?.total ?? 0));
    if (originalPrincipal <= 0 || outstandingPrincipal <= 0) continue;
    checkedMembers += 1;

    const priorLegacyCharge = await db.getFirstAsync<{ charge_date: string | null }>(
      `SELECT MAX(substr(created_at, 1, 10)) AS charge_date FROM loan_interest_charges WHERE group_id = ? AND member_id = ? AND is_voided = 0`,
      groupId, member.id,
    );
    const priorMeetingCharge = await db.getFirstAsync<{ charge_date: string | null }>(
      `SELECT MAX(charge_date) AS charge_date FROM meeting_loan_interest_charges WHERE group_id = ? AND member_id = ? AND is_voided = 0`,
      groupId, member.id,
    );
    const referenceDates = [
      dateOnly(issued?.latest_date),
      dateOnly(priorLegacyCharge?.charge_date),
      dateOnly(priorMeetingCharge?.charge_date),
    ].filter((value): value is string => Boolean(value)).sort();
    const referenceDate = referenceDates.length ? referenceDates[referenceDates.length - 1] : null;
    if (!referenceDate) continue;

    // Days inside a freeze do not count towards the monthly window.
    const frozen = freezeWindows.filter((w) => w.loanId === null && Number(w.memberId) === Number(member.id));
    if (isDateFrozen(frozen, meetingDate)) continue;
    const days = daysBetweenDates(referenceDate, meetingDate) - frozenDaysBetween(frozen, referenceDate, meetingDate);
    if (days < 27 || days > 35) continue;

    // The old 'fixed' method remains a one-time charge for legacy loans.
    if (legacyMethod === 'fixed') {
      const anyPriorInterest = await db.getFirstAsync<{ count: number }>(
        `SELECT
           (SELECT COUNT(*) FROM loan_interest_charges
             WHERE group_id = ? AND member_id = ? AND is_voided = 0 AND substr(created_at, 1, 10) >= ?)
           + (SELECT COUNT(*) FROM meeting_loan_interest_charges
             WHERE group_id = ? AND member_id = ? AND is_voided = 0 AND charge_date >= ?)
           AS count`,
        groupId, member.id, dateOnly(issued?.latest_date) ?? meetingDate,
        groupId, member.id, dateOnly(issued?.latest_date) ?? meetingDate,
      );
      if (Number(anyPriorInterest?.count ?? 0) > 0) continue;
    }

    const accumulatedMeetingInterest = await db.getFirstAsync<{ total: number }>(
      `SELECT COALESCE(SUM(interest_amount), 0) AS total
       FROM meeting_loan_interest_charges WHERE group_id = ? AND member_id = ? AND is_voided = 0`,
      groupId, member.id,
    );
    const compoundBalance = outstandingPrincipal + Number(accumulatedMeetingInterest?.total ?? 0);
    const interestBasis = legacyMethod === 'declining'
      ? compoundBalance
      : legacyMethod === 'flat'
        ? originalPrincipal + Number(accumulatedMeetingInterest?.total ?? 0)
        : originalPrincipal;
    const interestAmount = Number((interestBasis * legacyPercentage / 100).toFixed(2));
    if (!Number.isFinite(interestAmount) || interestAmount <= 0) continue;

    const insertion = await db.runAsync(
      `INSERT OR IGNORE INTO meeting_loan_interest_charges (
        group_id, member_id, meeting_id, charge_date, opening_balance,
        interest_percentage, interest_method, interest_amount, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      groupId, member.id, meetingId, meetingDate, interestBasis, legacyPercentage, legacyMethod, interestAmount, now(),
    );
    if (Number(insertion.changes ?? 0) > 0) {
      chargedMembers += 1;
      totalInterest += interestAmount;
    }
  }

  return {
    meetingId,
    meetingDate,
    checkedMembers,
    chargedMembers,
    totalInterest: Number(totalInterest.toFixed(2)),
    skippedByPeriod: skippedLegacyByPeriod && chargedMembers === 0,
    message: chargedMembers > 0
      ? `Monthly interest recorded for ${chargedMembers} member(s): ${totalInterest.toLocaleString()} in group currency.`
      : skippedLegacyByPeriod
        ? `No legacy monthly interest was applied because this group selected “${legacyPeriod}”. Existing monthly contracts continue using their saved terms.`
        : 'No monthly interest was due. A contract charge is considered 27–35 days after the loan issue or previous monthly charge.',
  };
}
export async function applyMonthlyLoanInterest(
  groupId: number,
  memberId: number,
): Promise<number> {
  const db = await getDatabase();

  const setup = await getVSLASetupRules(groupId);

  const contractLoan = await db.getFirstAsync<{ id: number }>(
    `SELECT id FROM loan_records WHERE group_id = ? AND member_id = ? AND status IN ('active', 'frozen') LIMIT 1`,
    groupId, memberId,
  );
  if (contractLoan) return 0;

  const interestPercentage =
    Number.isFinite(setup?.loan_interest_percentage)
      ? setup!.loan_interest_percentage
      : 5;

  const issued = await db.getFirstAsync<{ total: number }>(
    `SELECT COALESCE(SUM(ABS(amount)), 0) AS total
     FROM financial_transactions
     WHERE group_id = ?
       AND member_id = ?
       AND transaction_type = 'loan_issued'
       AND reversed = 0`,
    groupId,
    memberId,
  );

  const repayments = await db.getFirstAsync<{ total: number }>(
    `SELECT COALESCE(SUM(amount), 0) AS total
     FROM financial_transactions
     WHERE group_id = ?
       AND member_id = ?
       AND transaction_type = 'loan_repayment'
       AND reversed = 0`,
    groupId,
    memberId,
  );

  const principal = issued?.total ?? 0;
  const paid = repayments?.total ?? 0;

  if (principal <= 0) {
    return 0;
  }

  const currentBalance = Math.max(
    0,
    principal - paid,
  );

  if (currentBalance <= 0) {
    return 0;
  }

  const nowDate = new Date();

  const monthKey =
    `${nowDate.getFullYear()}-${String(
      nowDate.getMonth() + 1,
    ).padStart(2, '0')}`;

  const alreadyCharged =
    await db.getFirstAsync<{ id: number }>(
      `SELECT id
       FROM loan_interest_charges
       WHERE group_id = ?
       AND member_id = ? AND is_voided = 0
       AND loan_month = ?
       LIMIT 1`,
      groupId,
      memberId,
      monthKey,
    );

  if (alreadyCharged) {
    return 0;
  }

  const interest =
    currentBalance *
    (interestPercentage / 100);

  if (interest <= 0) {
    return 0;
  }

  const timestamp = now();

  await db.runAsync(
    `INSERT INTO loan_interest_charges (
      group_id,
      member_id,
      loan_month,
      opening_balance,
      interest_percentage,
      interest_amount,
      created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?)`,
    groupId,
    memberId,
    monthKey,
    currentBalance,
    interestPercentage,
    interest,
    timestamp,
  );

  return interest;
  }

export async function updateVSLASetupRules(
  groupId: number,
  data: VSLASetupRuleUpdates,
): Promise<VSLASetupRuleRecord> {
  const db = await getDatabase();

  const group =
    await getGroupById(groupId);

  if (!group) {
    throw new Error('Group not found.');
  }

  let current =
    await getVSLASetupRules(groupId);

  if (!current) {
    throw new Error(
      'VSLA setup rules could not be created.',
    );
  }

  const shareValue =
    data.shareValue ??
    current.share_value;

  const minimumShares =
    data.minimumSharesPerMeeting ??
    current.minimum_shares_per_meeting;

  const maximumShares =
    data.maximumSharesPerMeeting ??
    current.maximum_shares_per_meeting;

  const maximumLoanMultiple =
    data.maximumLoanMultiple ??
    current.maximum_loan_multiple;

  const loanInterestPercentage =
    data.loanInterestPercentage ??
    current.loan_interest_percentage;

  const loanInterestMethod =
    data.loanInterestMethod ??
    current.loan_interest_method ??
    'fixed';

  if (!['fixed', 'flat', 'declining'].includes(loanInterestMethod)) {
    throw new Error('Choose Fixed, Flat, or Declining interest.');
  }

  const loanRepaymentAmountMode =
    data.loanRepaymentAmountMode ??
    current.loan_repayment_amount_mode ??
    'flexible';

  const loanRepaymentPeriodMode =
    data.loanRepaymentPeriodMode ??
    current.loan_repayment_period_mode ??
    'flexible';

  const loanInterestCalculator =
    data.loanInterestCalculator ??
    current.loan_interest_calculator ??
    'common_vsla';

  if (!['flexible', 'fixed'].includes(loanRepaymentAmountMode)) {
    throw new Error('Choose flexible or fixed repayment amount.');
  }
  if (!['flexible', 'fixed'].includes(loanRepaymentPeriodMode)) {
    throw new Error('Choose flexible or fixed repayment period.');
  }
  if (!['standard', 'common_vsla'].includes(loanInterestCalculator)) {
    throw new Error('Choose Standard or Common VSLA interest calculator.');
  }

  const loanInterestPeriod =
    normalizeText(
      data.loanInterestPeriod ??
        current.loan_interest_period,
    );

  const maximumLoanRepaymentPeriod =
    data.maximumLoanRepaymentPeriod ??
    current.maximum_loan_repayment_period;

  const socialFundContribution =
    data.socialFundContribution ??
    current.social_fund_contribution;

  const insuranceContributionAmount =
    data.insuranceContributionAmount !== undefined
      ? Number(data.insuranceContributionAmount)
      : Number(current.insurance_contribution_amount ?? 0);

  const insuranceReplenishmentAmount = data.insuranceReplenishmentAmount !== undefined
    ? Number(data.insuranceReplenishmentAmount)
    : Number(current.insurance_replenishment_amount ?? 0);
  if (!Number.isFinite(insuranceReplenishmentAmount) || insuranceReplenishmentAmount < 0) {
    throw new Error('Insurance replenishment amount cannot be negative.');
  }

  const insuranceRepaymentPeriodMonths = data.insuranceRepaymentPeriodMonths !== undefined
    ? Number(data.insuranceRepaymentPeriodMonths)
    : Number(current.insurance_repayment_period_months ?? 1);
  if (![1, 2, 3, 4, 6].includes(insuranceRepaymentPeriodMonths)) {
    throw new Error('Insurance repayment period must be 1, 2, 3, 4, or 6 months.');
  }

  const absenceFine =
    data.absenceFine ??
    current.absence_fine;

  const lateFine =
    data.lateFine ??
    current.late_fine;

  const nonSavingFine =
    data.nonSavingFine ??
    current.non_saving_fine;

  const nonLoanRepaymentFine =
    data.nonLoanRepaymentFine !== undefined
      ? Number(data.nonLoanRepaymentFine)
      : Number(current.non_loan_repayment_fine ?? 0);

  const nonInsuranceContribution =
    data.nonInsuranceContribution !== undefined
      ? Number(data.nonInsuranceContribution)
      : Number(current.non_insurance_contribution ?? 0);

  const allowSocialFundForLoans =
    data.allowSocialFundForLoans === undefined
      ? Number(current.allow_social_fund_for_loans ?? 0)
      : data.allowSocialFundForLoans ? 1 : 0;

  const allowExternalFundForLoans =
    data.allowExternalFundForLoans === undefined
      ? Number(current.allow_external_fund_for_loans ?? 0)
      : data.allowExternalFundForLoans ? 1 : 0;

  const allowFinesForLoans =
    data.allowFinesForLoans === undefined
      ? Number(current.allow_fines_for_loans ?? 1)
      : data.allowFinesForLoans ? 1 : 0;

  const allowOtherIncomeForLoans =
    data.allowOtherIncomeForLoans === undefined
      ? Number(current.allow_other_income_for_loans ?? 1)
      : data.allowOtherIncomeForLoans ? 1 : 0;

  const meetingFrequency =
    normalizeText(
      data.meetingFrequency ??
        current.meeting_frequency,
    );

  const meetingStartDate =
    data.meetingStartDate !== undefined
      ? data.meetingStartDate
      : current.meeting_start_date;

  const cycleDurationMonths =
    data.cycleDurationMonths ??
    current.cycle_duration_months;

  const leadershipTermMonths =
    data.leadershipTermMonths ??
    current.leadership_term_months;

  const shareOutDate =
    data.shareOutDate !== undefined
      ? data.shareOutDate
      : current.share_out_date;

  const shareOutMethodology =
    data.shareOutMethodology ??
    (['by_shares', 'equal', 'hybrid'].includes(current.share_out_methodology)
      ? current.share_out_methodology
      : 'by_shares');

  if (!['by_shares', 'equal', 'hybrid'].includes(shareOutMethodology)) {
    throw new Error('Select a valid share-out methodology.');
  }

  if (shareOutDate !== null && shareOutDate !== undefined) {
    const dateMatch = String(shareOutDate).match(/^(\d{4})-(\d{2})-(\d{2})$/);
    const year = dateMatch ? Number(dateMatch[1]) : 0;
    const month = dateMatch ? Number(dateMatch[2]) : 0;
    const day = dateMatch ? Number(dateMatch[3]) : 0;
    const parsed = dateMatch ? new Date(year, month - 1, day) : new Date(Number.NaN);
    if (!dateMatch || Number.isNaN(parsed.getTime()) || parsed.getFullYear() !== year || parsed.getMonth() !== month - 1 || parsed.getDate() !== day) {
      throw new Error('Share-Out Day must be a valid calendar date in YYYY-MM-DD format.');
    }
  }

  if (
    !Number.isFinite(shareValue) ||
    shareValue <= 0
  ) {
    throw new Error(
      'Share value must be greater than zero.',
    );
  }

  if (
    !Number.isInteger(minimumShares) ||
    minimumShares < 1
  ) {
    throw new Error(
      'Minimum shares per meeting must be at least 1.',
    );
  }

  if (
    !Number.isInteger(maximumShares) ||
    maximumShares < minimumShares
  ) {
    throw new Error(
      'Maximum shares per meeting cannot be less than the minimum.',
    );
  }

  if (
    !Number.isFinite(maximumLoanMultiple) ||
    maximumLoanMultiple <= 0
  ) {
    throw new Error(
      'Maximum loan multiple must be greater than zero.',
    );
  }

  if (
    !Number.isFinite(
      loanInterestPercentage,
    ) ||
    loanInterestPercentage < 0
  ) {
    throw new Error(
      'Loan interest percentage cannot be negative.',
    );
  }

  if (!loanInterestPeriod) {
    throw new Error(
      'Loan interest period is required.',
    );
  }

  if (
    !Number.isInteger(
      maximumLoanRepaymentPeriod,
    ) ||
    maximumLoanRepaymentPeriod <= 0
  ) {
    throw new Error(
      'Maximum loan repayment period must be greater than zero.',
    );
  }

  if (
    !Number.isFinite(
      socialFundContribution,
    ) ||
    socialFundContribution < 0
  ) {
    throw new Error(
      'Social fund contribution cannot be negative.',
    );
  }

  if (
    !Number.isFinite(insuranceContributionAmount) ||
    insuranceContributionAmount < 0
  ) {
    throw new Error(
      'Insurance contribution per meeting cannot be negative.',
    );
  }

  if (
    !Number.isFinite(absenceFine) ||
    absenceFine < 0
  ) {
    throw new Error(
      'Absence fine cannot be negative.',
    );
  }

  if (
    !Number.isFinite(lateFine) ||
    lateFine < 0
  ) {
    throw new Error(
      'Late fine cannot be negative.',
    );
  }

  if (
    !Number.isFinite(nonSavingFine) ||
    nonSavingFine < 0
  ) {
    throw new Error(
      'Non-saving fine cannot be negative.',
    );
  }

  if (
    !Number.isFinite(nonLoanRepaymentFine) ||
    nonLoanRepaymentFine < 0
  ) {
    throw new Error(
      'Non-loan repayment fine cannot be negative.',
    );
  }

  if (
    !Number.isFinite(nonInsuranceContribution) ||
    nonInsuranceContribution < 0
  ) {
    throw new Error(
      'Non-insurance contribution cannot be negative.',
    );
  }

  const isLegacyMonthlyWeekdayRule = /^(first|second|third|fourth|last)_(sunday|monday|tuesday|wednesday|thursday|friday|saturday)$/.test(meetingFrequency);
  const isWeeklyRule = /^weekly_(sunday|monday|tuesday|wednesday|thursday|friday|saturday)$/.test(meetingFrequency);
  const isTwiceDatesRule = /^twice_dates_(\d{1,2})_(\d{1,2})$/.test(meetingFrequency);
  const isTwiceWeekdayRule = /^twice_rules_(first|second|third|fourth|last)_(sunday|monday|tuesday|wednesday|thursday|friday|saturday)_(first|second|third|fourth|last)_(sunday|monday|tuesday|wednesday|thursday|friday|saturday)$/.test(meetingFrequency);
  const isMonthlyDateRule = /^monthly_date_(\d{1,2})$/.test(meetingFrequency);
  const isMonthlyWeekdayRule = /^monthly_rule_(first|second|third|fourth|last)_(sunday|monday|tuesday|wednesday|thursday|friday|saturday)$/.test(meetingFrequency);
  if (!['weekly', 'biweekly', 'monthly'].includes(meetingFrequency) && !isLegacyMonthlyWeekdayRule && !isWeeklyRule && !isTwiceDatesRule && !isTwiceWeekdayRule && !isMonthlyDateRule && !isMonthlyWeekdayRule) {
    throw new Error('Choose a valid weekly, twice-a-month, or monthly meeting schedule.');
  }
  if (isTwiceDatesRule || isMonthlyDateRule) {
    const numbers = meetingFrequency.match(/\d+/g)?.map(Number) ?? [];
    const days = isTwiceDatesRule ? numbers.slice(-2) : numbers.slice(-1);
    if (days.some((day) => !Number.isInteger(day) || day < 1 || day > 31) || (isTwiceDatesRule && days[0] === days[1])) {
      throw new Error('Meeting dates must be between 1 and 31, and twice-monthly dates must differ.');
    }
  }

  if (isLegacyMonthlyWeekdayRule) {
    if (!meetingStartDate || !/^\d{4}-\d{2}-\d{2}$/.test(meetingStartDate)) {
      throw new Error('Choose a date for the selected monthly weekday rule.');
    }
    const selectedDate = new Date(`${meetingStartDate}T00:00:00`);
    const match = meetingFrequency.match(/^(first|second|third|fourth|last)_(sunday|monday|tuesday|wednesday|thursday|friday|saturday)$/)!;
    const weekdayMap: Record<string, number> = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };
    const lastDay = new Date(selectedDate.getFullYear(), selectedDate.getMonth() + 1, 0).getDate();
    const occurrence = Math.floor((selectedDate.getDate() - 1) / 7) + 1;
    const isLast = selectedDate.getDate() + 7 > lastDay;
    const ordinalMatches = match[1] === 'last' ? isLast : occurrence === ({ first: 1, second: 2, third: 3, fourth: 4 } as Record<string, number>)[match[1]];
    if (Number.isNaN(selectedDate.getTime()) || selectedDate.getDay() !== weekdayMap[match[2]] || !ordinalMatches) {
      throw new Error('The selected schedule date does not match the monthly weekday rule.');
    }
  }

  if (
    !Number.isInteger(
      cycleDurationMonths,
    ) ||
    cycleDurationMonths <= 0
  ) {
    throw new Error(
      'Cycle duration must be greater than zero.',
    );
  }

  if (
    !Number.isInteger(
      leadershipTermMonths,
    ) ||
    leadershipTermMonths <= 0
  ) {
    throw new Error(
      'Leadership term must be greater than zero.',
    );
  }

  const timestamp = now();

  await db.runAsync(
    `UPDATE vsla_setup_rules
     SET
       share_value = ?,
       minimum_shares_per_meeting = ?,
       maximum_shares_per_meeting = ?,
       maximum_loan_multiple = ?,
       loan_interest_percentage = ?,
       loan_interest_method = ?,
       loan_repayment_amount_mode = ?,
       loan_repayment_period_mode = ?,
       loan_interest_calculator = ?,
       loan_interest_period = ?,
       maximum_loan_repayment_period = ?,
       social_fund_contribution = ?,
       insurance_contribution_amount = ?,
       insurance_repayment_period_months = ?,
       insurance_replenishment_amount = ?,
       absence_fine = ?,
       late_fine = ?,
       non_insurance_contribution = ?,
       non_saving_fine = ?,
       non_loan_repayment_fine = ?,
       allow_social_fund_for_loans = ?,
       allow_external_fund_for_loans = ?,
       allow_fines_for_loans = ?,
       allow_other_income_for_loans = ?,
       meeting_frequency = ?,
       meeting_start_date = ?,
       cycle_duration_months = ?,
       leadership_term_months = ?,
       share_out_date = ?,
       share_out_methodology = ?,
       updated_at = ?
     WHERE group_id = ?`,
    shareValue,
    minimumShares,
    maximumShares,
    maximumLoanMultiple,
    loanInterestPercentage,
    loanInterestMethod,
    loanRepaymentAmountMode,
    loanRepaymentPeriodMode,
    loanInterestCalculator,
    loanInterestPeriod,
    maximumLoanRepaymentPeriod,
    socialFundContribution,
    insuranceContributionAmount,
    insuranceRepaymentPeriodMonths,
    insuranceReplenishmentAmount,
    absenceFine,
    lateFine,
    nonInsuranceContribution,
    nonSavingFine,
    nonLoanRepaymentFine,
    allowSocialFundForLoans,
    allowExternalFundForLoans,
    allowFinesForLoans,
    allowOtherIncomeForLoans,
    meetingFrequency,
    meetingStartDate,
    cycleDurationMonths,
    leadershipTermMonths,
    shareOutDate ?? null,
    shareOutMethodology,
    timestamp,
    groupId,
  );

  current =
    await getVSLASetupRules(groupId);

  if (!current) {
    throw new Error(
      'VSLA setup rules were updated but could not be loaded.',
    );
  }

  return current;
}

/* ============================================================
   MEMBERS
   ============================================================ */

/** Counts every saved member row, including inactive members. This is used
 * to decide whether a group is still a member-free draft. */
export async function getGroupMemberCount(groupId: number): Promise<number> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<{ member_count: number }>(
    `SELECT COUNT(*) AS member_count FROM members WHERE group_id = ?`,
    groupId,
  );
  return Number(row?.member_count ?? 0);
}

export async function getMembersByGroupId(
  groupId: number,
): Promise<MemberRecord[]> {
  const db = await getDatabase();

  return db.getAllAsync<MemberRecord>(
    `SELECT
      id,
      group_id,
      member_number,
      full_name,
      gender,
      age,
      phone,
      cell,
      district,
      photo_uri,
      role,
      is_super_user,
      assigned_roles,
      status,
      created_at
     FROM members
     WHERE group_id = ?
     AND status = 'active'
     ORDER BY member_number ASC`,
    groupId,
  );
}

export async function updateMemberRole(
  memberId: number,
  role: string,
): Promise<void> {
  const db = await getDatabase();

  await db.runAsync(
    `UPDATE members
     SET role = ?
     WHERE id = ?`,
    role,
    memberId,
  );
}
/**
 * Selects a random, unused three-digit member suffix within this group.
 * Existing and deleted numbers are both reserved, so a member number is
 * never repeated or recycled within the same group.
 */
async function getRandomMemberSuffix(
  db: SQLite.SQLiteDatabase,
  groupId: number,
): Promise<number> {
  const members = await db.getAllAsync<{ member_number: string }>(
    `SELECT member_number FROM members WHERE group_id = ?`,
    groupId,
  );

  const deleted = await db.getAllAsync<{ member_number: string }>(
    `SELECT member_number FROM deleted_member_numbers WHERE group_id = ?`,
    groupId,
  );

  const used = new Set<number>();

  for (const item of [...members, ...deleted]) {
    const match = item.member_number.match(/(\d{3})$/);
    if (match) used.add(Number(match[1]));
  }

  const available: number[] = [];
  for (let suffix = 1; suffix <= 999; suffix += 1) {
    if (!used.has(suffix)) available.push(suffix);
  }

  if (available.length === 0) {
    throw new Error('This group has reached the 999-member number limit.');
  }

  // Random selection from the unused suffixes; no sequential allocation.
  return available[Math.floor(Math.random() * available.length)];
}

function createMemberNumber(
  groupNumber: number,
  randomSuffix: number,
): string {
  return `KYA${String(groupNumber).padStart(4, '0')}${String(randomSuffix).padStart(3, '0')}`;
}

export type RequiredMemberNextOfKin = {
  slot: 1 | 2;
  name: string;
  phone: string;
  gender?: string | null;
};

export async function registerMember(
  groupId: number,
  fullName: string,
  gender = '',
  age = 0,
  phone = '',
  cell = '',
  district = '',
  nextOfKin: RequiredMemberNextOfKin[] = [],
  photoUri: string | null = null,
): Promise<number> {
  const db = await getDatabase();

  const name =
    normalizeText(fullName);

  if (!name) {
    throw new Error('Full name is required.');
  }

  const duplicateName =
    await db.getFirstAsync<{ id: number }>(
      `SELECT id
       FROM members
       WHERE group_id = ?
       AND status = 'active'
       AND LOWER(TRIM(full_name)) = LOWER(TRIM(?))
       LIMIT 1`,
      groupId,
      name,
    );

  if (duplicateName) {
    throw new Error(
      'A member with this name is already registered in this group.',
    );
  }

  if (!normalizeText(gender)) {
    throw new Error('Gender is required.');
  }

  if (
    !Number.isFinite(age) ||
    age <= 0
  ) {
    throw new Error('A valid age is required.');
  }

  if (!normalizeText(cell)) {
    throw new Error('Cell is required.');
  }

  if (!normalizeText(district)) {
    throw new Error('District is required.');
  }

  const kin1 = Array.isArray(nextOfKin) ? nextOfKin.find((item) => item.slot === 1) : undefined;
  const kin2 = Array.isArray(nextOfKin) ? nextOfKin.find((item) => item.slot === 2) : undefined;
  // Next-of-kin contacts are managed separately from member registration.
  // If contacts are supplied by an older caller, validate both; otherwise
  // register the member with empty Slots 1 and 2 for later completion.
  if (Array.isArray(nextOfKin) && nextOfKin.length > 0 && (
    !kin1 || !normalizeText(kin1.name) || !normalizeText(kin1.phone) ||
    !kin2 || !normalizeText(kin2.name) || !normalizeText(kin2.phone)
  )) {
    throw new Error('Provide both next-of-kin contacts with names and phone numbers, or leave both empty.');
  }

  const group =
    await getGroupById(groupId);

  if (!group) {
    throw new Error('Group not found.');
  }

  const randomSuffix = await getRandomMemberSuffix(db, groupId);

  const memberNumber = createMemberNumber(
    group.group_number,
    randomSuffix,
  );

  const timestamp = now();

  const result =
    await db.runAsync(
      `INSERT INTO members (
        group_id,
        member_number,
        full_name,
        gender,
        age,
        phone,
        cell,
        district,
        photo_uri,
        role,
        is_super_user,
        assigned_roles,
        status,
        created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'member', 0, 'member', 'active', ?)`,
      groupId,
      memberNumber,
      name,
      normalizeText(gender),
      age,
      normalizeText(phone) || null,
      normalizeText(cell),
      normalizeText(district),
      photoUri,
      timestamp,
    );

  const memberId =
    result.lastInsertRowId;

  await db.runAsync(
    `INSERT INTO member_next_of_kin (
      member_id,
      slot,
      name,
      phone,
      gender,
      benefit_received,
      locked,
      created_at,
      updated_at
    )
    VALUES
      (?, 1, ?, ?, ?, 0, 0, ?, ?),
      (?, 2, ?, ?, ?, 0, 0, ?, ?),
      (?, 3, NULL, NULL, NULL, 0, 0, ?, ?)`,
    memberId,
    normalizeText(kin1?.name ?? '') || null,
    normalizeText(kin1?.phone ?? '') || null,
    normalizeText(kin1?.gender ?? '') || null,
    timestamp,
    timestamp,
    memberId,
    normalizeText(kin2?.name ?? '') || null,
    normalizeText(kin2?.phone ?? '') || null,
    normalizeText(kin2?.gender ?? '') || null,
    timestamp,
    timestamp,
    memberId,
    timestamp,
    timestamp,
  );

  const salt =
    generateLocalId();

  await db.runAsync(
    `INSERT INTO member_credentials (
      member_id,
      salt,
      passcode_hash,
      phone_eligible,
      created_at,
      updated_at
    )
    VALUES (?, ?, NULL, ?, ?, ?)`,
    memberId,
    salt,
    normalizeText(phone) ? 1 : 0,
    timestamp,
    timestamp,
  );

  await recordGroupActivity(groupId);
  justAddedMembers.add(Number(memberId));

  return memberId;
}

export async function updateMember(
  memberId: number,
  data: {
    fullName?: string;
    gender?: string;
    age?: number;
    phone?: string;
    cell?: string;
    district?: string;
    photoUri?: string | null;
  },
): Promise<void> {
  const db = await getDatabase();

  const current =
    await db.getFirstAsync<MemberRecord>(
      `SELECT *
       FROM members
       WHERE id = ?
       LIMIT 1`,
      memberId,
    );

  if (!current) {
    throw new Error('Member not found.');
  }

  const fullName =
    data.fullName ?? current.full_name;

  const gender =
    data.gender ?? current.gender;

  const age =
    data.age ?? current.age;

  const phone =
    data.phone ??
    current.phone ??
    '';

  const cell =
    data.cell ?? current.cell;

  const district =
    data.district ?? current.district;

  const photoUri =
    data.photoUri === undefined
      ? current.photo_uri
      : data.photoUri;

  const normalizedFullName =
    normalizeText(fullName);

  if (!normalizedFullName) {
    throw new Error('Full name is required.');
  }

  const duplicateName =
    await db.getFirstAsync<{ id: number }>(
      `SELECT id
       FROM members
       WHERE group_id = ?
       AND status = 'active'
       AND id != ?
       AND LOWER(TRIM(full_name)) = LOWER(TRIM(?))
       LIMIT 1`,
      current.group_id,
      memberId,
      normalizedFullName,
    );

  if (duplicateName) {
    throw new Error(
      'A member with this name is already registered in this group.',
    );
  }

  if (!normalizeText(gender)) {
    throw new Error('Gender is required.');
  }

  if (
    !Number.isFinite(age) ||
    age <= 0
  ) {
    throw new Error('A valid age is required.');
  }

  if (!normalizeText(cell)) {
    throw new Error('Cell is required.');
  }

  if (!normalizeText(district)) {
    throw new Error('District is required.');
  }

  await db.runAsync(
    `UPDATE members
     SET
       full_name = ?,
       gender = ?,
       age = ?,
       phone = ?,
       cell = ?,
       district = ?,
       photo_uri = ?
     WHERE id = ?`,
    normalizedFullName,
    normalizeText(gender),
    age,
    normalizeText(phone) || null,
    normalizeText(cell),
    normalizeText(district),
    photoUri,
    memberId,
  );

  await db.runAsync(
    `UPDATE member_credentials
     SET
       phone_eligible = ?,
       updated_at = ?
     WHERE member_id = ?`,
    normalizeText(phone) ? 1 : 0,
    now(),
    memberId,
  );
}

export async function deleteMember(
  memberId: number,
  reason: string,
): Promise<void> {
  const db = await getDatabase();

  const member =
    await db.getFirstAsync<MemberRecord>(
      `SELECT *
       FROM members
       WHERE id = ?
       LIMIT 1`,
      memberId,
    );

  if (!member) {
    throw new Error('Member not found.');
  }

  if (!normalizeText(reason)) {
    throw new Error(
      'A reason is required when deleting a member.',
    );
  }

  const timestamp = now();

  await db.runAsync(
    `UPDATE members
     SET status = 'deleted'
     WHERE id = ?`,
    memberId,
  );

  await db.runAsync(
    `INSERT INTO deleted_member_numbers (
      group_id,
      member_number,
      deleted_at
    )
    VALUES (?, ?, ?)`,
    member.group_id,
    member.member_number,
    timestamp,
  );

  await recordGroupActivity(
    member.group_id,
  );
}

/* ============================================================
   NEXT OF KIN
   ============================================================ */

export async function getNextOfKin(
  memberId: number,
): Promise<NextOfKinRecord[]> {
  const db = await getDatabase();

  await applyDueNextOfKinChanges(db);
  await applyDueNextOfKinBenefits(db);

  return db.getAllAsync<NextOfKinRecord>(
    `SELECT *
     FROM member_next_of_kin
     WHERE member_id = ?
     ORDER BY slot ASC`,
    memberId,
  );
}

async function getKin(
  db: SQLite.SQLiteDatabase,
  memberId: number,
  slot: number,
): Promise<NextOfKinRecord | null> {
  return db.getFirstAsync<NextOfKinRecord>(
    `SELECT *
     FROM member_next_of_kin
     WHERE member_id = ?
     AND slot = ?
     LIMIT 1`,
    memberId,
    slot,
  );
}

function validateKinSlot(
  slot: number,
): void {
  if (slot !== 1 && slot !== 2 && slot !== 3) {
    throw new Error(
      'Next-of-kin slot must be 1, 2, or 3.',
    );
  }
}

async function assertNoPendingKinChange(
  db: SQLite.SQLiteDatabase,
  memberId: number,
  slot: number,
): Promise<void> {
  const pending =
    await db.getFirstAsync<{ id: number }>(
      `SELECT id
       FROM next_of_kin_change_history
       WHERE member_id = ?
       AND slot = ?
       AND applied = 0
       LIMIT 1`,
      memberId,
      slot,
    );

  if (pending) {
    throw new Error(
      'There is already a pending next-of-kin change for this slot.',
    );
  }
}

async function assertNoPendingKinBenefit(
  db: SQLite.SQLiteDatabase,
  memberId: number,
  slot: number,
): Promise<void> {
  const pending =
    await db.getFirstAsync<{ id: number }>(
      `SELECT id
       FROM next_of_kin_benefits
       WHERE member_id = ?
       AND slot = ?
       AND status = 'pending'
       LIMIT 1`,
      memberId,
      slot,
    );

  if (pending) {
    throw new Error(
      'This next-of-kin slot has a pending benefit and cannot be changed.',
    );
  }
}

export async function requestNextOfKinChange(
  memberId: number,
  slot: number,
  name: string | null,
  phone: string | null,
  gender: string | null,
  reason: string,
  effectiveDays = 30,
): Promise<number> {
  const db = await getDatabase();

  validateKinSlot(slot);

  if (!normalizeText(reason)) {
    throw new Error(
      'A reason is required for every next-of-kin change.',
    );
  }

  if (!normalizeText(name) || !normalizeText(phone)) {
    throw new Error('Enter the replacement next-of-kin name and phone number.');
  }

  await applyDueNextOfKinChanges(db);
  await applyDueNextOfKinBenefits(db);

  const kin =
    await getKin(db, memberId, slot);

  if (!kin) {
    throw new Error(
      'Next-of-kin slot not found.',
    );
  }

  if (
    (slot === 1 || slot === 2) &&
    (Number(kin.locked) === 1 || Number(kin.benefit_received) === 1)
  ) {
    throw new Error(`Slot ${slot} is permanently locked because a benefit has already been paid through it. It cannot be edited, replaced, or reused.`);
  }

  // Slots 1 and 2 may be edited only before their first payout. Once paid,
  // neither the UI nor any direct database call can reopen or replace them.
  await assertNoPendingKinChange(
    db,
    memberId,
    slot,
  );

  await assertNoPendingKinBenefit(
    db,
    memberId,
    slot,
  );

  const effectiveDate =
    new Date();

  effectiveDate.setDate(
    effectiveDate.getDate() +
      Math.max(0, effectiveDays),
  );

  const result =
    await db.runAsync(
      `INSERT INTO next_of_kin_change_history (
        member_id,
        slot,
        action,
        old_name,
        old_phone,
        old_gender,
        new_name,
        new_phone,
        new_gender,
        reason,
        requested_at,
        effective_at,
        applied
      )
      VALUES (?, ?, 'update', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      memberId,
      slot,
      kin.name,
      kin.phone,
      kin.gender,
      normalizeText(name) || null,
      normalizeText(phone) || null,
      normalizeText(gender) || null,
      normalizeText(reason),
      now(),
      effectiveDate.toISOString(),
    );

  return result.lastInsertRowId;
}

export async function requestNextOfKinDeletion(
  memberId: number,
  slot: number,
  reason: string,
  effectiveDays = 30,
): Promise<number> {
  const db = await getDatabase();

  validateKinSlot(slot);

  if (slot === 1 || slot === 2) {
    throw new Error('Next-of-kin Slots 1 and 2 are required. Replace a contact instead of deleting it.');
  }

  if (!normalizeText(reason)) {
    throw new Error(
      'A reason is required when deleting a next of kin.',
    );
  }

  await applyDueNextOfKinChanges(db);
  await applyDueNextOfKinBenefits(db);

  const kin =
    await getKin(db, memberId, slot);

  if (!kin) {
    throw new Error(
      'Next-of-kin slot not found.',
    );
  }

  if (
    kin.locked === 1 ||
    kin.benefit_received === 1
  ) {
    throw new Error(
      'This next-of-kin slot is locked because benefits have been received.',
    );
  }

  await assertNoPendingKinChange(
    db,
    memberId,
    slot,
  );

  await assertNoPendingKinBenefit(
    db,
    memberId,
    slot,
  );

  const effectiveDate =
    new Date();

  effectiveDate.setDate(
    effectiveDate.getDate() +
      Math.max(0, effectiveDays),
  );

  const result =
    await db.runAsync(
      `INSERT INTO next_of_kin_change_history (
        member_id,
        slot,
        action,
        old_name,
        old_phone,
        old_gender,
        new_name,
        new_phone,
        new_gender,
        reason,
        requested_at,
        effective_at,
        applied
      )
      VALUES (?, ?, 'delete', ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, 0)`,
      memberId,
      slot,
      kin.name,
      kin.phone,
      kin.gender,
      normalizeText(reason),
      now(),
      effectiveDate.toISOString(),
    );

  return result.lastInsertRowId;
}

export async function recordNextOfKinBenefit(
  memberId: number,
  slot: number,
  amount: number,
  reason: string,
  effectiveDays = 30,
): Promise<number> {
  // Compatibility wrapper for older callers. Insurance payouts are immediate,
  // fund-backed transactions and always require a contribution in the open meeting.
  void effectiveDays;
  validateKinSlot(slot);

  const db = await getDatabase();
  const member = await db.getFirstAsync<{ group_id: number; status: string }>(
    `SELECT group_id, status FROM members WHERE id = ? LIMIT 1`,
    memberId,
  );
  if (!member || String(member.status).toLowerCase() !== 'active') {
    throw new Error('Insurance benefits are available only to active members.');
  }

  const meeting = await getOpenMeeting(Number(member.group_id));
  if (!meeting) {
    throw new Error('Open a group meeting before recording an insurance benefit.');
  }

  return recordInsuranceKinBenefit(
    Number(member.group_id),
    memberId,
    slot as 1 | 2 | 3,
    amount,
    reason,
    meeting.id,
  );
}


/** Result shared by the two permanent cleanup actions. */
export type PermanentGroupCleanupResult = {
  deleted_rows: number;
  preserved_members: number;
  reset_historical_drafts?: number;
};

/**
 * Delete a selected set of group-owned rows and all FK-dependent child rows.
 * Uses rowid sets so child tables without group_id (collection items, etc.) are
 * included. Only tables explicitly seeded by the caller are selected initially.
 */
async function permanentlyDeleteSeededRows(
  db: SQLite.SQLiteDatabase,
  seedQueries: Array<{ table: string; where: string; params: any[] }>,
): Promise<number> {
  const tableRows = await db.getAllAsync<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
  );
  const tables: string[] = tableRows.map((row) => String(row.name));
  const tableSet = new Set(tables);
  const selected = new Map<string, Set<number>>();
  const foreignKeys = new Map<string, Array<{ table: string; from: string; to: string }>>();
  for (const table of tables) {
    selected.set(table, new Set<number>());
    const fks = await db.getAllAsync<{ table: string; from: string; to: string }>(`PRAGMA foreign_key_list("${table}")`);
    foreignKeys.set(table, fks.filter((fk) => tableSet.has(fk.table)));
  }

  for (const seed of seedQueries) {
    if (!tableSet.has(seed.table)) continue;
    const columns = await db.getAllAsync<{ name: string }>(`PRAGMA table_info("${seed.table}")`);
    const names = new Set(columns.map((column) => column.name));
    const rows = await db.getAllAsync<{ __rowid: number }>(
      `SELECT rowid AS __rowid FROM "${seed.table}" WHERE ${seed.where}`,
      ...seed.params,
    );
    const set = selected.get(seed.table)!;
    rows.forEach((row) => set.add(Number(row.__rowid)));
  }

  // Expand the selected set through FK relationships, preserving unrelated
  // rows (including historical pipeline drafts/imports).
  let changed = true;
  while (changed) {
    changed = false;
    for (const child of tables) {
      const childSet = selected.get(child)!;
      const childColumns = await db.getAllAsync<{ name: string }>(`PRAGMA table_info("${child}")`);
      const columnNames = new Set(childColumns.map((column) => column.name));
      for (const fk of foreignKeys.get(child) || []) {
        if (!columnNames.has(fk.from)) continue;
        const parentIds = Array.from(selected.get(fk.table) || []);
        for (let i = 0; i < parentIds.length; i += 350) {
          const part = parentIds.slice(i, i + 350);
          if (!part.length) continue;
          const marks = part.map(() => '?').join(',');
          const historicalProtection = child === 'financial_transactions'
            ? ` AND NOT EXISTS (SELECT 1 FROM historical_transaction_imports h WHERE h.transaction_id = "financial_transactions".id)
                AND NOT EXISTS (SELECT 1 FROM historical_migration_approvals a WHERE a.posted_transaction_id = "financial_transactions".id)
                AND NOT EXISTS (SELECT 1 FROM historical_extra_entries e WHERE e.transaction_id = "financial_transactions".id)`
            : '';
          const found = await db.getAllAsync<{ __rowid: number }>(
            `SELECT rowid AS __rowid FROM "${child}" WHERE "${fk.from}" IN (${marks})${historicalProtection}`, ...part,
          );
          for (const row of found) {
            const id = Number(row.__rowid);
            if (!childSet.has(id)) { childSet.add(id); changed = true; }
          }
        }
      }
    }
  }

  const remaining = new Set<string>(tables.filter((table) => (selected.get(table)?.size || 0) > 0));
  const ordered: string[] = [];
  while (remaining.size) {
    let progressed = false;
    for (const table of Array.from(remaining)) {
      const hasChild = tables.some((child) => remaining.has(child)
        && (foreignKeys.get(child) || []).some((fk) => fk.table === table));
      if (!hasChild) { ordered.push(table); remaining.delete(table); progressed = true; }
    }
    if (!progressed) { ordered.push(...Array.from(remaining)); break; }
  }

  let deleted = 0;
  await db.execAsync('PRAGMA defer_foreign_keys = ON;');
  for (const table of ordered) {
    const ids = Array.from(selected.get(table) || []);
    for (let i = 0; i < ids.length; i += 350) {
      const part = ids.slice(i, i + 350);
      const marks = part.map(() => '?').join(',');
      const result = await db.runAsync(`DELETE FROM "${table}" WHERE rowid IN (${marks})`, ...part);
      deleted += Number(result.changes || 0);
    }
  }
  return deleted;
}

/**
 * Historical cleanup: removes old-book postings and every Home/ledger row
 * created by those postings, but retains the imports and drafts. Existing
 * approval rows are cleared and approved drafts are returned to the approval
 * queue, allowing the chairperson/secretary/treasurer workflow to post them
 * again after duplicate legacy postings have been removed.
 */
export async function deleteHistoricalRecordsPermanently(
  groupId: number,
): Promise<PermanentGroupCleanupResult> {
  const db = await getDatabase();
  const group = await db.getFirstAsync<{ id: number }>('SELECT id FROM groups WHERE id = ? LIMIT 1', groupId);
  if (!group) throw new Error('Group not found.');
  const members = await db.getFirstAsync<{ count: number }>('SELECT COUNT(*) AS count FROM members WHERE group_id = ?', groupId);
  let deleted = 0;
  let resetDrafts = 0;
  await db.execAsync('BEGIN TRANSACTION;');
  try {
    const reset = await db.runAsync(
      `UPDATE historical_migration_drafts
       SET status = 'awaiting_verification', validation_error = '', updated_at = ?
       WHERE group_id = ? AND status = 'approved'`, now(), groupId,
    );
    resetDrafts = Number(reset.changes || 0);
    await db.runAsync(
      `UPDATE historical_migration_imports SET status = 'awaiting_verification', updated_at = ?
       WHERE group_id = ? AND status = 'approved'`, now(), groupId,
    );
    // Remove the old approval rows and their unique(draft_id) lock. The draft
    // itself remains, ready to be approved and posted afresh.
    await db.runAsync('DELETE FROM historical_migration_closures WHERE group_id = ?', groupId);

    const seeds: Array<{ table: string; where: string; params: any[] }> = [
      { table: 'historical_transaction_imports', where: 'group_id = ?', params: [groupId] },
      { table: 'historical_extra_entries', where: 'group_id = ?', params: [groupId] },
      { table: 'historical_member_loan_balances', where: 'group_id = ?', params: [groupId] },
      { table: 'member_opening_balances', where: 'group_id = ?', params: [groupId] },
      { table: 'onboarding_balance_audit', where: 'group_id = ?', params: [groupId] },
      { table: 'financial_transactions', where: `group_id = ? AND (
        id IN (SELECT transaction_id FROM historical_transaction_imports WHERE group_id = ?)
        OR id IN (SELECT transaction_id FROM historical_extra_entries WHERE group_id = ?)
        OR id IN (SELECT posted_transaction_id FROM historical_migration_approvals WHERE group_id = ? AND posted_transaction_id IS NOT NULL)
      )`, params: [groupId, groupId, groupId, groupId] },
      { table: 'historical_corrections_log', where: 'group_id = ?', params: [groupId] },
      { table: 'historical_correction_trust', where: 'group_id = ?', params: [groupId] },
      ];
    deleted = await permanentlyDeleteSeededRows(db, seeds);
    // Remove approval links for every retained draft, including approvals
    // that had no posting id; this releases the UNIQUE(draft_id) lock.
    await db.runAsync('DELETE FROM historical_migration_approvals WHERE group_id = ?', groupId);
    // Rebuild account balances from the records that remain.
    await recalculateFinancialAccountsForGroup(db, groupId);
    await db.execAsync('COMMIT;');
  } catch (error) {
    try { await db.execAsync('ROLLBACK;'); } catch { /* preserve original error */ }
    throw error;
  }
  return { deleted_rows: deleted, preserved_members: Number(members?.count || 0), reset_historical_drafts: resetDrafts };
}

/** Permanently deletes meeting activity while excluding historical postings. */
export async function deleteMeetingRecordsPermanently(
  groupId: number,
): Promise<PermanentGroupCleanupResult> {
  const db = await getDatabase();
  const group = await db.getFirstAsync<{ id: number }>('SELECT id FROM groups WHERE id = ? LIMIT 1', groupId);
  if (!group) throw new Error('Group not found.');
  const members = await db.getFirstAsync<{ count: number }>('SELECT COUNT(*) AS count FROM members WHERE group_id = ?', groupId);
  const meetingTables = [
    'group_meetings', 'meeting_postponements', 'meeting_attendance', 'financial_collections',
    'financial_collection_corrections', 'meeting_audit_records', 'meeting_loan_interest_charges',
    'receipts',
  ];
  const seeds: Array<{ table: string; where: string; params: any[] }> = [];
  for (const table of meetingTables) seeds.push({ table, where: table === 'receipts' ? 'group_id = ? AND meeting_id IS NOT NULL' : 'group_id = ?', params: [groupId] });
  seeds.push(
    { table: 'financial_transactions', where: `group_id = ? AND (
      meeting_id IS NOT NULL OR id IN (
        SELECT disbursement_transaction_id FROM loan_records WHERE group_id = ? AND meeting_id IS NOT NULL
        UNION SELECT disbursed_transaction_id FROM loan_applications WHERE group_id = ? AND meeting_id IS NOT NULL AND disbursed_transaction_id IS NOT NULL
      )
    )
      AND NOT EXISTS (SELECT 1 FROM historical_transaction_imports h WHERE h.transaction_id = financial_transactions.id)
      AND NOT EXISTS (SELECT 1 FROM historical_migration_approvals a WHERE a.posted_transaction_id = financial_transactions.id)
      AND NOT EXISTS (SELECT 1 FROM historical_extra_entries e WHERE e.transaction_id = financial_transactions.id)`, params: [groupId, groupId, groupId] },
    { table: 'loan_interest_charges', where: `group_id = ? AND EXISTS (
      SELECT 1 FROM loan_records lr WHERE lr.group_id = loan_interest_charges.group_id
        AND lr.member_id = loan_interest_charges.member_id AND lr.meeting_id IS NOT NULL
        AND loan_interest_charges.loan_month >= substr(lr.issue_date, 1, 7)
        AND loan_interest_charges.loan_month <= substr(lr.due_date, 1, 7)
    )`, params: [groupId] },
    { table: 'manual_fund_entries', where: 'group_id = ? AND meeting_id IS NOT NULL', params: [groupId] },
    { table: 'financial_collection_items', where: 'collection_id IN (SELECT id FROM financial_collections WHERE group_id = ?)', params: [groupId] },
  );
  let deleted = 0;
  await db.execAsync('BEGIN TRANSACTION;');
  try {
    deleted = await permanentlyDeleteSeededRows(db, seeds);
    // Remove any meeting-only snapshots/statement caches. Recreated naturally
    // from live records by the normal app flows.
    for (const table of ['member_statement_records', 'member_passbook_records']) {
      const cols = await db.getAllAsync<{ name: string }>(`PRAGMA table_info("${table}")`);
      const names = new Set(cols.map((c) => c.name));
      if (names.has('group_id') && names.has('meeting_id')) {
        await db.runAsync(`DELETE FROM "${table}" WHERE group_id = ? AND meeting_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM historical_migration_approvals a WHERE a.posted_transaction_id = "${table}".transaction_id)`, groupId);
      }
    }
    await recalculateFinancialAccountsForGroup(db, groupId);
    await db.execAsync('COMMIT;');
  } catch (error) {
    try { await db.execAsync('ROLLBACK;'); } catch { /* preserve original error */ }
    throw error;
  }
  return { deleted_rows: deleted, preserved_members: Number(members?.count || 0) };
}

export type HomeDashboardSummary = FinancialSummary & {
  /** Cash physically in the box: the figure sent in meeting messages. */
  moneyInBox: number;
  loansOut: number;
  outstandingFines: number;
  members: number;
  currency: string;
  openMeetingId: number | null;
  lastClosedMeetingId: number | null;
  // Old-book (historical) figures, from the same function Check All Records uses.
  historical: HistoricalChecklistTotals;
  totalPaid: number;
  // true = Home shows the old-book totals (no meeting has sat yet).
  baselineMode: boolean;
  // true = old-book entries exist but NONE is confirmed yet: Home shows PENDING.
  historicalPending: boolean;
  loanFundPending: boolean;
  fundBreakdown: FundBreakdown | null;
};

/**
 * One-time, audit-preserving cleanup of meeting activity that existed before
 * the group's fresh migration cycle. Rows are retained; financial transactions
 * are reversed and old loan records/schedules/interest are marked void.
 * The per-group log prevents a second tap from voiding future meetings.
 */
export type ClearOldMeetingDataResult = {
  already_cleared: boolean;
  transactions_reversed: number;
  loans_cancelled: number;
};

export async function clearOldMeetingTransactions(
  groupId: number,
): Promise<ClearOldMeetingDataResult> {
  const db = await getDatabase();
  const group = await db.getFirstAsync<{ id: number }>(
    'SELECT id FROM groups WHERE id = ? LIMIT 1', groupId,
  );
  if (!group) throw new Error('Group not found.');

  const previous = await db.getFirstAsync<{
    old_meeting_data_cleared_at: string | null;
    old_meeting_data_clear_transactions: number;
    old_meeting_data_clear_loans: number;
  }>(
    `SELECT old_meeting_data_cleared_at, old_meeting_data_clear_transactions,
            old_meeting_data_clear_loans FROM groups WHERE id = ? LIMIT 1`,
    groupId,
  );
  if (previous?.old_meeting_data_cleared_at) {
    return {
      already_cleared: true,
      transactions_reversed: Number(previous.old_meeting_data_clear_transactions) || 0,
      loans_cancelled: Number(previous.old_meeting_data_clear_loans) || 0,
    };
  }

  const timestamp = now();
  const reversalReason = 'Cleared old meeting data before fresh migration';
  await db.execAsync('BEGIN TRANSACTION;');
  try {
    // Re-check inside the transaction so the action remains one-time per group.
    const raced = await db.getFirstAsync<{
      old_meeting_data_cleared_at: string | null;
      old_meeting_data_clear_transactions: number;
      old_meeting_data_clear_loans: number;
    }>(
      `SELECT old_meeting_data_cleared_at, old_meeting_data_clear_transactions,
              old_meeting_data_clear_loans FROM groups WHERE id = ? LIMIT 1`,
      groupId,
    );
    if (raced?.old_meeting_data_cleared_at) {
      await db.execAsync('COMMIT;');
      return {
        already_cleared: true,
        transactions_reversed: Number(raced.old_meeting_data_clear_transactions) || 0,
        loans_cancelled: Number(raced.old_meeting_data_clear_loans) || 0,
      };
    }

    // Historical migration postings and historical fine/insurance entries are
    // explicitly excluded, even if a legacy row happens to carry a meeting_id.
    const transactionCount = await db.getFirstAsync<{ count: number }>(
      `SELECT COUNT(*) AS count
       FROM financial_transactions ft
       WHERE ft.group_id = ? AND ft.meeting_id IS NOT NULL AND ft.reversed = 0
         AND NOT EXISTS (SELECT 1 FROM historical_transaction_imports h WHERE h.transaction_id = ft.id)
         AND NOT EXISTS (SELECT 1 FROM historical_migration_approvals a WHERE a.posted_transaction_id = ft.id)
         AND NOT EXISTS (SELECT 1 FROM historical_extra_entries e WHERE e.transaction_id = ft.id)`,
      groupId,
    );
    const loanCount = await db.getFirstAsync<{ count: number }>(
      `SELECT COUNT(*) AS count
       FROM loan_records lr
       WHERE lr.group_id = ? AND lr.meeting_id IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM historical_transaction_imports h
           WHERE h.transaction_id = lr.disbursement_transaction_id
         )
         AND NOT EXISTS (
           SELECT 1 FROM historical_migration_approvals a
           WHERE a.posted_transaction_id = lr.disbursement_transaction_id
         )`,
      groupId,
    );

    await db.runAsync(
      `UPDATE financial_transactions AS ft
       SET reversed = 1, reversal_reason = ?
       WHERE ft.group_id = ? AND ft.meeting_id IS NOT NULL AND ft.reversed = 0
         AND NOT EXISTS (SELECT 1 FROM historical_transaction_imports h WHERE h.transaction_id = ft.id)
         AND NOT EXISTS (SELECT 1 FROM historical_migration_approvals a WHERE a.posted_transaction_id = ft.id)
         AND NOT EXISTS (SELECT 1 FROM historical_extra_entries e WHERE e.transaction_id = ft.id)`,
      reversalReason, groupId,
    );

    await db.runAsync(
      `UPDATE loan_records
       SET status = 'cancelled', updated_at = ?
       WHERE group_id = ? AND meeting_id IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM historical_transaction_imports h
           WHERE h.transaction_id = loan_records.disbursement_transaction_id
         )
         AND NOT EXISTS (
           SELECT 1 FROM historical_migration_approvals a
           WHERE a.posted_transaction_id = loan_records.disbursement_transaction_id
         )`,
      timestamp, groupId,
    );

    // Keep schedule and interest rows for audit, but prevent them being used by
    // future repayment and interest calculations.
    await db.runAsync(
      `UPDATE loan_repayment_schedule SET is_voided = 1, updated_at = ?
       WHERE loan_id IN (
         SELECT lr.id FROM loan_records lr
         WHERE lr.group_id = ? AND lr.meeting_id IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM historical_transaction_imports h WHERE h.transaction_id = lr.disbursement_transaction_id)
           AND NOT EXISTS (SELECT 1 FROM historical_migration_approvals a WHERE a.posted_transaction_id = lr.disbursement_transaction_id)
       )`,
      timestamp, groupId,
    );
    await db.runAsync(
      `UPDATE loan_interest_schedule_dates SET is_voided = 1
       WHERE loan_id IN (
         SELECT lr.id FROM loan_records lr
         WHERE lr.group_id = ? AND lr.meeting_id IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM historical_transaction_imports h WHERE h.transaction_id = lr.disbursement_transaction_id)
           AND NOT EXISTS (SELECT 1 FROM historical_migration_approvals a WHERE a.posted_transaction_id = lr.disbursement_transaction_id)
       )`,
      groupId,
    );
    await db.runAsync(
      `UPDATE loan_contract_interest_charges SET is_voided = 1
       WHERE group_id = ? AND loan_id IN (
         SELECT lr.id FROM loan_records lr
         WHERE lr.group_id = ? AND lr.meeting_id IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM historical_transaction_imports h WHERE h.transaction_id = lr.disbursement_transaction_id)
           AND NOT EXISTS (SELECT 1 FROM historical_migration_approvals a WHERE a.posted_transaction_id = lr.disbursement_transaction_id)
       )`,
      groupId, groupId,
    );
    // This table has meeting_id/member_id but no loan_id. Void only charges
    // whose meeting and member match a qualifying cancelled old meeting loan.
    // Historical loan disbursements are excluded by the same checks used above.
    await db.runAsync(
      `UPDATE meeting_loan_interest_charges AS mic
       SET is_voided = 1
       WHERE mic.group_id = ?
         AND EXISTS (
           SELECT 1
           FROM loan_records lr
           WHERE lr.group_id = mic.group_id
             AND lr.meeting_id = mic.meeting_id
             AND lr.member_id = mic.member_id
             AND lr.meeting_id IS NOT NULL
             AND NOT EXISTS (
               SELECT 1 FROM historical_transaction_imports h
               WHERE h.transaction_id = lr.disbursement_transaction_id
             )
             AND NOT EXISTS (
               SELECT 1 FROM historical_migration_approvals a
               WHERE a.posted_transaction_id = lr.disbursement_transaction_id
             )
         )`,
      groupId,
    );

    // This legacy monthly table has no loan_id or meeting_id. Match by member
    // and the loan's issue/due month window, and exclude historical loans.
    await db.runAsync(
      `UPDATE loan_interest_charges AS lic
       SET is_voided = 1
       WHERE lic.group_id = ?
         AND EXISTS (
           SELECT 1
           FROM loan_records lr
           WHERE lr.group_id = lic.group_id
             AND lr.member_id = lic.member_id
             AND lr.meeting_id IS NOT NULL
             AND lic.loan_month >= substr(lr.issue_date, 1, 7)
             AND lic.loan_month <= substr(lr.due_date, 1, 7)
             AND NOT EXISTS (
               SELECT 1 FROM historical_transaction_imports h
               WHERE h.transaction_id = lr.disbursement_transaction_id
             )
             AND NOT EXISTS (
               SELECT 1 FROM historical_migration_approvals a
               WHERE a.posted_transaction_id = lr.disbursement_transaction_id
             )
         )`,
      groupId,
    );

    const transactionsReversed = Number(transactionCount?.count) || 0;
    const loansCancelled = Number(loanCount?.count) || 0;
    await db.runAsync(
      `UPDATE groups
       SET old_meeting_data_cleared_at = ?,
           old_meeting_data_clear_transactions = ?,
           old_meeting_data_clear_loans = ?
       WHERE id = ?`,
      timestamp, transactionsReversed, loansCancelled, groupId,
    );

    // Rebuild account balances from active transactions plus eligible opening
    // savings. getHomeDashboardSummary then reads the same canonical totals.
    await recalculateFinancialAccountsForGroup(db, groupId);
    await db.execAsync('COMMIT;');
    return {
      already_cleared: false,
      transactions_reversed: transactionsReversed,
      loans_cancelled: loansCancelled,
    };
  } catch (error) {
    await db.execAsync('ROLLBACK;');
    throw error;
  }
}

export async function getHomeDashboardSummary(
  groupId: number,
): Promise<HomeDashboardSummary> {
  const db = await getDatabase();
  const group = await getGroupById(groupId);
  if (!group) throw new Error('Group not found.');
  const members = await db.getFirstAsync<{ count: number }>(
    `SELECT COUNT(*) AS count FROM members WHERE group_id = ? AND status = 'active'`,
    groupId,
  );
  const open = await getOpenMeeting(groupId);
  const closed = await getLastConcludedMeeting(groupId);

  // Old-book totals come from the SAME function as Check All Records,
  // and count CONFIRMED records only. Live Home balances are recalculated by
  // getFinancialSummary/getTotalFund from financial_transactions WHERE
  // reversed = 0, plus eligible member_opening_balances. Reversed old-meeting
  // rows remain stored for audit but cannot contribute to Home totals.
  const historical = await getHistoricalChecklistTotals(groupId);
  const meetingRow = await db.getFirstAsync<{ c: number }>(
    'SELECT COUNT(*) AS c FROM group_meetings WHERE group_id = ?', groupId,
  );
  // Until the first meeting sits, Home reads the old book (confirmed) and nothing else.
  const baselineMode = historical.records > 0 && Number(meetingRow?.c) === 0;
  const totalFund = await getTotalFund(groupId);
  const insuranceAccount = await getFinancialAccount(groupId, 'insurance_fund');

  // Total Paid = loans paid in the old book + every repayment made in the app.
  // Old-book repayment rows are left out here so they are not counted twice.
  const appRepaid = await db.getFirstAsync<{ total: number }>(
    `SELECT COALESCE(SUM(ft.amount), 0) AS total
     FROM financial_transactions ft
     WHERE ft.group_id = ? AND ft.account_type = 'loan_repayment'
       AND ft.transaction_type = 'loan_repayment' AND ft.reversed = 0
       AND NOT EXISTS (SELECT 1 FROM historical_migration_approvals a
                       WHERE a.group_id = ft.group_id AND a.posted_transaction_id = ft.id)
       AND NOT EXISTS (SELECT 1 FROM historical_transaction_imports h
                       WHERE h.transaction_id = ft.id)`,
    groupId,
  );

  const common = {
    moneyInBox: moneyInBox(totalFund, insuranceAccount?.balance),
    members: Number(members?.count) || 0,
    currency: group.currency || 'UGX',
    openMeetingId: open?.id ?? null,
    lastClosedMeetingId: closed?.id ?? null,
    historical,
    totalPaid: historical.paid + (Number(appRepaid?.total) || 0),
  };

  if (baselineMode) {
    // Historical and live ledger views use the same posted financial accounts.
    // Unconfirmed drafts are not posted into these accounts.
    const financial = await getFinancialSummary(groupId);
    const historicalPending = historical.historicalPending;
    const breakdown = historical.fund;
    const loanFundPending = breakdown.loanFundPending;
    return {
      savings: financial.savings,
      loanFund: totalFund.loanFund,
      loanRepayment: financial.loanRepayment,
      socialFund: financial.socialFund,
      fines: financial.fines,
      externalFund: financial.externalFund,
      expenditureFund: financial.expenditureFund,
      insuranceFund: financial.insuranceFund,
      fundBalance: totalFund.totalFund,
      loansOut: totalFund.loansOut,
      outstandingFines: 0,
      ...common,
      baselineMode: true,
      historicalPending,
      loanFundPending,
      fundBreakdown: breakdown,
    };
  }

  const financial = await getFinancialSummary(groupId);

  const loansOut = totalFund.loansOut;
  const fineTotals = await db.getFirstAsync<{ assessed: number; paid: number }>(
    `SELECT
       COALESCE(SUM(CASE WHEN transaction_type = 'fine' THEN amount ELSE 0 END), 0) AS assessed,
       COALESCE(SUM(CASE WHEN transaction_type = 'fine_payment' THEN amount ELSE 0 END), 0) AS paid
     FROM financial_transactions
     WHERE group_id = ? AND account_type = 'fines' AND reversed = 0`, groupId,
  );
  const outstandingFines = Math.max(0, Number(fineTotals?.assessed ?? 0) - Number(fineTotals?.paid ?? 0));
  return {
    ...financial,
    // One canonical formula shared with Financial Summary.
    fundBalance: totalFund.totalFund,
    loanFund: totalFund.loanFund,
    loansOut,
    outstandingFines,
    ...common,
    baselineMode: false,
    historicalPending: false,
    loanFundPending: false,
    fundBreakdown: null,
  };
}

export async function getGroupCurrency(groupId: number): Promise<string> {
  const group = await getGroupById(groupId);
  return group?.currency || 'UGX';
}

/* ============================================================
   FINANCIAL ACCOUNTS
   ============================================================ */

export async function getFinancialAccounts(
  groupId: number,
): Promise<FinancialAccountRecord[]> {
  const db = await getDatabase();

  await ensureFinancialAccountsForGroup(
    db,
    groupId,
  );

  return db.getAllAsync<FinancialAccountRecord>(
    `SELECT
      id,
      group_id,
      account_type,
      balance,
      created_at,
      updated_at
     FROM financial_accounts
     WHERE group_id = ?
     ORDER BY
       CASE account_type
         WHEN 'savings' THEN 1
         WHEN 'loan_fund' THEN 2
         WHEN 'loan_repayment' THEN 3
         WHEN 'social_fund' THEN 4
         WHEN 'fines' THEN 5
         WHEN 'external_fund' THEN 6
         WHEN 'expenditure_fund' THEN 7
         WHEN 'insurance_fund' THEN 8
         ELSE 99
       END`,
    groupId,
  );
}

export async function getFinancialAccount(
  groupId: number,
  accountType: FinancialAccountType,
): Promise<FinancialAccountRecord | null> {
  const db = await getDatabase();

  await ensureFinancialAccountsForGroup(
    db,
    groupId,
  );

  return db.getFirstAsync<FinancialAccountRecord>(
    `SELECT *
     FROM financial_accounts
     WHERE group_id = ?
     AND account_type = ?
     LIMIT 1`,
    groupId,
    accountType,
  );
}

/* ============================================================
   PASSBOOK HELPER
   ============================================================ */

async function addPassbookEntry(
  db: SQLite.SQLiteDatabase,
  groupId: number,
  memberId: number,
  meetingId: number | null,
  transactionId: number | null,
  entryType: string,
  amount: number,
  description: string,
  createdAt: string = now(),
): Promise<void> {
  const previous =
    await db.getFirstAsync<{
      balance: number;
    }>(
      `SELECT balance_after AS balance
       FROM member_passbook_records
       WHERE member_id = ?
       ORDER BY id DESC
       LIMIT 1`,
      memberId,
    );

  const balanceAfter =
    (previous?.balance ?? 0) +
    amount;

  await db.runAsync(
    `INSERT INTO member_passbook_records (
      group_id,
      member_id,
      meeting_id,
      transaction_id,
      entry_type,
      amount,
      balance_after,
      description,
      created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    groupId,
    memberId,
    meetingId,
    transactionId,
    entryType,
    amount,
    balanceAfter,
    description,
    createdAt,
  );
}

export async function getMemberPassbook(
  memberId: number,
): Promise<MemberPassbookRecord[]> {
  const db = await getDatabase();

  return db.getAllAsync<MemberPassbookRecord>(
    `SELECT *
     FROM member_passbook_records
     WHERE member_id = ?
     ORDER BY created_at ASC, id ASC`,
    memberId,
  );
}

export type MemberPassbookLoginResult = {
  memberId: number;
  groupId: number;
  memberNumber: string;
  memberName: string;
  groupNumber: number;
  groupName: string;
  currency: string;
};

export type MemberPassbookActivity = {
  id: number;
  account_type: string;
  amount: number;
  reason: string;
  transaction_type: string;
  created_at: string;
};

/**
 * Local-device passbook login foundation. This verifies the member number and
 * the existing salted passcode hash against this device's SQLite database.
 * It is NOT remote authentication; a secure server-backed flow is required
 * before a member can sign in from a different phone.
 */
export async function authenticateMemberPassbook(
  memberNumber: string,
  passcode: string,
): Promise<MemberPassbookLoginResult | null> {
  const cleanNumber = normalizeText(memberNumber).toUpperCase();
  if (!cleanNumber || !isValidPasscode(passcode)) return null;

  const db = await getDatabase();
  const member = await db.getFirstAsync<{
    id: number;
    group_id: number;
    member_number: string;
    full_name: string;
    status: string;
    group_number: number;
    group_name: string;
    currency: string;
  }>(
    `SELECT m.id, m.group_id, m.member_number, m.full_name, m.status,
            g.group_number, g.group_name, g.currency
     FROM members m
     JOIN groups g ON g.id = m.group_id
     WHERE UPPER(TRIM(m.member_number)) = ?
     LIMIT 1`,
    cleanNumber,
  );

  if (!member || member.status !== 'active') return null;
  const verified = await verifyMemberPasscode(
    Number(member.id), Number(member.group_id), passcode,
    { requirePhone: false },
  );
  if (!verified.success) return null;

  return {
    memberId: Number(member.id),
    groupId: Number(member.group_id),
    memberNumber: member.member_number,
    memberName: member.full_name,
    groupNumber: Number(member.group_number),
    groupName: member.group_name,
    currency: member.currency || 'UGX',
  };
}

export async function getMemberPassbookDashboardData(
  memberId: number,
  groupId: number,
): Promise<{
  memberNumber: string;
  memberName: string;
  groupNumber: number;
  groupName: string;
  currency: string;
  personalSavings: number;
  loanAmount: number;
  loanBalance: number;
  loanIssueDate: string | null;
  loanDueDate: string | null;
  personalFines: number;
  insuranceContributions: number;
  groupSavings: number;
  groupLoanFund: number;
  groupInsuranceBalance: number;
  activity: MemberPassbookActivity[];
}> {
  const db = await getDatabase();
  const member = await db.getFirstAsync<{
    member_number: string; full_name: string; group_number: number;
    group_name: string; currency: string;
  }>(
    `SELECT m.member_number, m.full_name, g.group_number, g.group_name, g.currency
     FROM members m JOIN groups g ON g.id = m.group_id
     WHERE m.id = ? AND m.group_id = ? AND m.status = 'active' LIMIT 1`,
    memberId, groupId,
  );
  if (!member) throw new Error('Member passbook was not found. Please sign in again.');

  const [personalSavings, loan, loanIssueDate, loanDueDate, fines, insurance, groupSummary, activity, loanIssued] = await Promise.all([
    getMemberSavings(groupId, memberId),
    getMemberLoanBalance(groupId, memberId),
    getMemberLoanIssueDate(groupId, memberId),
    getMemberLoanDueDate(groupId, memberId),
    getMemberFines(groupId, memberId),
    db.getFirstAsync<{ total: number }>(
      `SELECT COALESCE(SUM(amount), 0) AS total FROM financial_transactions
       WHERE group_id = ? AND member_id = ? AND account_type = 'insurance_fund'
         AND transaction_type = 'insurance_contribution' AND reversed = 0`, groupId, memberId,
    ),
    getFinancialSummary(groupId),
    db.getAllAsync<MemberPassbookActivity>(
      `SELECT id, account_type, amount, reason, transaction_type, created_at
       FROM financial_transactions
       WHERE group_id = ? AND member_id = ? AND reversed = 0
       ORDER BY created_at DESC, id DESC LIMIT 100`, groupId, memberId,
    ),
    db.getFirstAsync<{ total: number }>(
      `SELECT COALESCE(SUM(ABS(amount)), 0) AS total FROM financial_transactions
       WHERE group_id = ? AND member_id = ? AND account_type = 'loan_fund'
         AND transaction_type = 'loan_issued' AND reversed = 0`, groupId, memberId,
    ),
  ]);
  const personalFines = fines.reduce((sum, fine) => sum + Number(fine.outstanding_amount || 0), 0);

  return {
    memberNumber: member.member_number,
    memberName: member.full_name,
    groupNumber: Number(member.group_number),
    groupName: member.group_name,
    currency: member.currency || 'UGX',
    personalSavings,
    loanAmount: Number(loanIssued?.total || 0),
    loanBalance: Number(loan.balance || 0),
    loanIssueDate,
    loanDueDate,
    personalFines,
    insuranceContributions: Number(insurance?.total || 0),
    groupSavings: Number(groupSummary.savings || 0),
    // Approved definition: cash currently available to issue as new loans.
    groupLoanFund: Number(groupSummary.loanFund || 0),
    groupInsuranceBalance: Number(groupSummary.insuranceFund || 0),
    activity,
  };
}

/** Build a Cloudflare passbook snapshot from the existing SQLite ledger.
 * The administrator's authenticated sync action uploads this snapshot; amounts
 * are derived here from the app's canonical financial helpers and ledger rows.
 */
export async function buildRemotePassbookSyncPayload(groupId: number): Promise<{
  groupSummary: Record<string, string | number>;
  members: Array<Record<string, unknown>>;
}> {
  const db = await getDatabase();
  const group = await db.getFirstAsync<{ group_number: number; group_name: string; currency: string }>(
    `SELECT group_number, group_name, currency FROM groups WHERE id = ? LIMIT 1`, groupId,
  );
  if (!group) throw new Error('Group was not found.');
  const members = await db.getAllAsync<{ id: number; member_number: string; full_name: string; status: string; gender: string; age: number }>(
    `SELECT id, member_number, full_name, status, gender, age FROM members WHERE group_id = ? ORDER BY id`, groupId,
  );
  const financial = await getFinancialSummary(groupId);
  // Profit per share travels to each member's passbook as one summary row
  // (type 'profit_summary'). A failure here must never block the sync.
  let profitSummary: ProfitPerShareSummary | null = null;
  try { profitSummary = await getGroupProfitPerShare(groupId); } catch { profitSummary = null; }
  const activeMembers = members.filter((m) => m.status === 'active');
  let outstandingLoansUgx = 0;
  const memberSnapshots: Array<Record<string, unknown>> = [];
  for (const member of activeMembers) {
    const [savings, loan, dueDate, txs] = await Promise.all([
      getMemberSavings(groupId, Number(member.id)),
      getMemberLoanBalance(groupId, Number(member.id)),
      getMemberLoanDueDate(groupId, Number(member.id)),
      db.getAllAsync<{ id: number; transaction_type: string; amount: number; reason: string; created_at: string }>(
        `SELECT id, transaction_type, amount, reason, created_at FROM financial_transactions
         WHERE group_id = ? AND member_id = ? AND reversed = 0 ORDER BY created_at DESC, id DESC LIMIT 500`,
        groupId, Number(member.id),
      ),
    ]);
    outstandingLoansUgx += Math.max(0, Number(loan.balance || 0));
    memberSnapshots.push({
      memberNumber: member.member_number,
      memberName: member.full_name,
      // Only the Support member list uses these (women, male and youth % in the anonymous report).
      gender: genderCode(member.gender),
      youth: youthCode(member.age),
      totalSavingsUgx: Math.max(0, Math.round(savings)),
      loanBalanceUgx: Math.max(0, Math.round(loan.balance || 0)),
      loanDueDate: dueDate,
      transactions: [
        ...(() => {
          const row = profitSummary?.members.find((p) => p.memberId === Number(member.id));
          if (!profitSummary || !row) return [];
          return [{
            transactionId: `PPS-${groupId}-${member.id}`,
            transactionType: 'profit_summary',
            amountUgx: Math.max(0, Math.round(row.profit)),
            // Kept under the Worker's 240-character description limit.
            description: JSON.stringify({
              v: 1, sh: row.shares, ts: profitSummary.totalShares,
              pps: Math.round(profitSummary.profitPerShare * 100) / 100,
              p: row.profit, sv: row.savings,
              pay: profitSummary.isShareOutDay ? 1 : 0, d: profitSummary.shareOutDate,
              ln: Math.round(row.paidAt ? row.loanDeducted : row.loanDue),
              fn: Math.round(row.paidAt ? row.finesDeducted : row.finesDue),
            }),
            transactionDate: new Date().toISOString(),
          }];
        })(),
        ...txs.map((tx) => ({
          transactionId: String(tx.id), transactionType: tx.transaction_type,
          amountUgx: Math.max(0, Math.round(Math.abs(Number(tx.amount) || 0))),
          description: tx.reason || '', transactionDate: tx.created_at,
        })),
      ],
    });
  }
  const now = new Date();
  const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const previousDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const previousMonth = `${previousDate.getFullYear()}-${String(previousDate.getMonth() + 1).padStart(2, '0')}`;
  const expenditureRows = await db.getAllAsync<{ period: string; total: number }>(
    `SELECT substr(created_at, 1, 7) AS period, COALESCE(SUM(ABS(amount)), 0) AS total
     FROM financial_transactions
     WHERE group_id = ? AND reversed = 0 AND account_type = 'expenditure_fund'
     GROUP BY substr(created_at, 1, 7)`, groupId,
  );
  const expenditureByMonth = new Map(expenditureRows.map((r) => [r.period, Math.round(Number(r.total) || 0)]));
  const registeredCount = members.length;
  return {
    groupSummary: {
      groupNumber: String(group.group_number), groupName: group.group_name,
      currency: group.currency || 'UGX',
      totalSavingsUgx: Math.max(0, Math.round(financial.savings)),
      // financial.loanFund is the reconciled cash balance available in the loan account.
      availableLoanFundUgx: Math.max(0, Math.round(financial.loanFund)),
      outstandingLoansUgx: Math.max(0, Math.round(outstandingLoansUgx)),
      insuranceFundUgx: Math.max(0, Math.round(financial.insuranceFund)),
      finesFundUgx: Math.max(0, Math.round(financial.fines)),
      registeredMembers: registeredCount, activeMembers: activeMembers.length,
      totalExpenditureUgx: expenditureByMonth.get(currentMonth) || 0,
      previousPeriodExpenditureUgx: expenditureByMonth.get(previousMonth) || 0,
      reportingPeriod: currentMonth, previousReportingPeriod: previousMonth,
    },
    members: memberSnapshots,
  };
}

/** Stored PIN check values (salt + hash, never the PIN itself) of the active
 * members who have set a PIN, keyed by member id. Read only: used by the remote
 * passbook sync so those members can sign in with the same PIN. */
export async function getMemberPasscodeVerifiers(
  groupId: number,
): Promise<Map<number, { salt: string; hash: string }>> {
  const db = await getDatabase();
  const rows = await db.getAllAsync<{ id: number; salt: string; passcode_hash: string }>(
    `SELECT m.id, c.salt, c.passcode_hash
     FROM members m
     JOIN member_credentials c ON c.member_id = m.id
     WHERE m.group_id = ? AND m.status = 'active'
       AND COALESCE(c.passcode_hash, '') <> '' AND COALESCE(c.salt, '') <> ''`,
    groupId,
  );
  return new Map(rows.map((r) => [Number(r.id), { salt: r.salt, hash: r.passcode_hash }]));
}

export type CloudActivationMember = {
  id: number;
  member_number: string;
  full_name: string;
  has_pin: boolean;
};

/** Active members of a group, with whether each already has a local PIN.
 * Only members with a PIN can be given a cloud account. */
export async function listMembersForCloudActivation(
  groupId: number,
): Promise<CloudActivationMember[]> {
  const db = await getDatabase();
  const rows = await db.getAllAsync<{
    id: number;
    member_number: string;
    full_name: string;
    passcode_hash: string | null;
  }>(
    `SELECT m.id, m.member_number, m.full_name, c.passcode_hash
     FROM members m
     LEFT JOIN member_credentials c ON c.member_id = m.id
     WHERE m.group_id = ? AND m.status = 'active'
     ORDER BY m.member_number, m.id`,
    groupId,
  );

  return rows.map((row) => ({
    id: Number(row.id),
    member_number: row.member_number,
    full_name: row.full_name,
    has_pin: Boolean(row.passcode_hash),
  }));
}

/* ============================================================
   FINANCIAL TRANSACTIONS
   ============================================================ */

export async function recordFinancialIncome(
  groupId: number,
  accountType: FinancialAccountType,
  amount: number,
  reason: string,
  memberId: number | null = null,
  meetingId: number | null = null,
  transactionType = 'income',
  collectionId: number | null = null,
): Promise<number> {
  const db = await getDatabase();

  if (
    !Number.isFinite(amount) ||
    amount <= 0
  ) {
    throw new Error(
      'Financial amount must be greater than zero.',
    );
  }

  if (!normalizeText(reason)) {
    throw new Error(
      'A reason is required for every financial transaction.',
    );
  }

  await ensureFinancialAccountsForGroup(
    db,
    groupId,
  );

  const timestamp = now();

  const result =
    await db.runAsync(
      `INSERT INTO financial_transactions (
        group_id,
        account_type,
        amount,
        reason,
        member_id,
        meeting_id,
        collection_id,
        transaction_type,
        reversed_transaction_id,
        reversed,
        created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?)`,
      groupId,
      accountType,
      amount,
      normalizeText(reason),
      memberId,
      meetingId,
      collectionId,
      normalizeText(transactionType),
      timestamp,
    );

  const transactionId =
    result.lastInsertRowId;

  await db.runAsync(
    `UPDATE financial_accounts
     SET
       balance = balance + ?,
       updated_at = ?
     WHERE group_id = ?
     AND account_type = ?`,
    amount,
    timestamp,
    groupId,
    accountType,
  );

  if (memberId !== null) {
    await addPassbookEntry(
      db,
      groupId,
      memberId,
      meetingId,
      transactionId,
      transactionType,
      amount,
      reason,
    );
  }

  await recordGroupActivity(groupId);

  return transactionId;
}

export async function recordFinancialExpense(
  groupId: number,
  accountType: FinancialAccountType,
  amount: number,
  reason: string,
  memberId: number | null = null,
  meetingId: number | null = null,
  transactionType = 'expenditure',
  collectionId: number | null = null,
): Promise<number> {
  const db = await getDatabase();

  if (
    !Number.isFinite(amount) ||
    amount <= 0
  ) {
    throw new Error(
      'Expenditure amount must be greater than zero.',
    );
  }

  if (!normalizeText(reason)) {
    throw new Error(
      'A reason is required for every expenditure.',
    );
  }

  await ensureFinancialAccountsForGroup(
    db,
    groupId,
  );

  const negativeAmount =
    -Math.abs(amount);

  const timestamp = now();

  const result =
    await db.runAsync(
      `INSERT INTO financial_transactions (
        group_id,
        account_type,
        amount,
        reason,
        member_id,
        meeting_id,
        collection_id,
        transaction_type,
        reversed_transaction_id,
        reversed,
        created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?)`,
      groupId,
      accountType,
      negativeAmount,
      normalizeText(reason),
      memberId,
      meetingId,
      collectionId,
      normalizeText(transactionType),
      timestamp,
    );

  const transactionId =
    result.lastInsertRowId;

  await db.runAsync(
    `UPDATE financial_accounts
     SET
       balance = balance + ?,
       updated_at = ?
     WHERE group_id = ?
     AND account_type = ?`,
    negativeAmount,
    timestamp,
    groupId,
    accountType,
  );

  if (memberId !== null) {
    await addPassbookEntry(
      db,
      groupId,
      memberId,
      meetingId,
      transactionId,
      transactionType,
      negativeAmount,
      reason,
    );
  }

  await recordGroupActivity(groupId);

  return transactionId;
}

/* ============================================================
   FINANCIAL COLLECTION
   ============================================================ */

export async function createFinancialCollection(
  groupId: number,
  memberId: number | null,
  meetingId: number | null,
  payments: Array<{
    accountType: FinancialAccountType;
    amount: number;
    reason?: string;
  }>,
): Promise<FinancialCollectionRecord> {
  const db = await getDatabase();

  if (payments.length === 0) {
    throw new Error(
      'At least one payment is required.',
    );
  }

  for (const payment of payments) {
    if (
      !isFinancialAccountType(
        payment.accountType,
      )
    ) {
      throw new Error(
        'Invalid financial account type.',
      );
    }

    if (
      !Number.isFinite(payment.amount) ||
      payment.amount <= 0
    ) {
      throw new Error(
        'Every payment amount must be greater than zero.',
      );
    }
  }

  // Fine entries in a member collection are payments against fines that
  // were already assessed automatically. They must never create a new fine.
  const finePaymentTotal = payments
    .filter((payment) => payment.accountType === 'fines')
    .reduce((total, payment) => total + payment.amount, 0);

  if (finePaymentTotal > 0) {
    if (memberId === null) {
      throw new Error('A fine payment must belong to a member.');
    }

    const outstandingFineTotal = await getMemberOutstandingFineTotal(
      groupId,
      memberId,
    );

    if (outstandingFineTotal <= 0) {
      throw new Error('This member has no outstanding fine to pay.');
    }

    if (finePaymentTotal > outstandingFineTotal) {
      throw new Error(
        `Fine payment cannot exceed the member's outstanding fine balance of ${outstandingFineTotal.toLocaleString()}.`,
      );
    }
  }

  const insurancePayments = payments.filter((payment) => payment.accountType === 'insurance_fund');
  if (insurancePayments.length > 0) {
    if (insurancePayments.length > 1) {
      throw new Error('Record only one insurance contribution per member per meeting.');
    }
    if (memberId === null) {
      throw new Error('An insurance contribution must belong to a member.');
    }
    await assertInsuranceContributionAllowed(
      db, groupId, memberId, insurancePayments[0].amount, meetingId, true,
    );
  }

  const totalAmount =
    payments.reduce(
      (total, payment) =>
        total + payment.amount,
      0,
    );

  const confirmationCode =
    generateLocalId()
      .replace(/-/g, '')
      .slice(0, 10)
      .toUpperCase();

  const timestamp = now();

  const result =
    await db.runAsync(
      `INSERT INTO financial_collections (
        group_id,
        meeting_id,
        member_id,
        total_amount,
        status,
        confirmation_code,
        created_at
      )
      VALUES (?, ?, ?, ?, 'confirmed', ?, ?)`,
      groupId,
      meetingId,
      memberId,
      totalAmount,
      confirmationCode,
      timestamp,
    );

  const collectionId =
    result.lastInsertRowId;

  for (const payment of payments) {
    const reason =
      normalizeText(payment.reason) ||
      payment.accountType;

    const transactionId =
      await recordFinancialIncome(
        groupId,
        payment.accountType,
        payment.amount,
        reason,
        memberId,
        meetingId,
        payment.accountType === 'insurance_fund'
          ? 'insurance_contribution'
          : payment.accountType === 'fines'
            ? 'fine_payment'
            : `${payment.accountType}_collection`,
        collectionId,
      );

    await db.runAsync(
      `INSERT INTO financial_collection_items (
        collection_id,
        account_type,
        amount,
        reason,
        transaction_id
      )
      VALUES (?, ?, ?, ?, ?)`,
      collectionId,
      payment.accountType,
      payment.amount,
      reason,
      transactionId,
    );
  }

  await db.runAsync(
    `UPDATE financial_collections
     SET confirmed_at = ?
     WHERE id = ?`,
    timestamp,
    collectionId,
  );

  const collection =
    await db.getFirstAsync<FinancialCollectionRecord>(
      `SELECT *
       FROM financial_collections
       WHERE id = ?`,
      collectionId,
    );

  if (!collection) {
    throw new Error(
      'Financial collection could not be loaded.',
    );
  }

  return collection;
}

export async function getFinancialCollection(
  collectionId: number,
): Promise<FinancialCollectionRecord | null> {
  const db = await getDatabase();

  return db.getFirstAsync<FinancialCollectionRecord>(
    `SELECT *
     FROM financial_collections
     WHERE id = ?
     LIMIT 1`,
    collectionId,
  );
}

export async function getFinancialCollectionItems(
  collectionId: number,
): Promise<FinancialCollectionItem[]> {
  const db = await getDatabase();

  return db.getAllAsync<FinancialCollectionItem>(
    `SELECT *
     FROM financial_collection_items
     WHERE collection_id = ?
     ORDER BY id ASC`,
    collectionId,
  );
}

/**
 * Correct one collection item from a previously closed meeting.
 * The original transaction is reversed rather than deleted, a replacement
 * transaction is recorded when the corrected amount is greater than zero,
 * and every correction is retained in an append-only audit table.
 * Current/open meetings are deliberately not editable through this function.
 */
export async function correctHistoricalFinancialCollectionItem(
  collectionItemId: number,
  correctedAmount: number,
  editorMemberId: number,
  reason: string,
): Promise<FinancialCollectionCorrectionRecord> {
  const db = await getDatabase();
  const correctionReason = normalizeText(reason);

  if (!Number.isInteger(collectionItemId) || collectionItemId <= 0) {
    throw new Error('A valid collection item is required.');
  }
  if (!Number.isFinite(correctedAmount) || correctedAmount < 0) {
    throw new Error('The corrected amount must be zero or greater.');
  }
  if (!Number.isInteger(editorMemberId) || editorMemberId <= 0) {
    throw new Error('The editor must be identified for the audit history.');
  }
  if (!correctionReason) {
    throw new Error('A reason is required for every historical correction.');
  }

  const item = await db.getFirstAsync<FinancialCollectionItem & {
    group_id: number;
    meeting_id: number | null;
    member_id: number | null;
    collection_status: string;
    meeting_status: string | null;
    transaction_reversed: number | null;
  }>(
    `SELECT fci.*, fc.group_id, fc.meeting_id, fc.member_id,
            fc.status AS collection_status, gm.status AS meeting_status,
            ft.reversed AS transaction_reversed
     FROM financial_collection_items fci
     JOIN financial_collections fc ON fc.id = fci.collection_id
     LEFT JOIN group_meetings gm ON gm.id = fc.meeting_id
     LEFT JOIN financial_transactions ft ON ft.id = fci.transaction_id
     WHERE fci.id = ? LIMIT 1`,
    collectionItemId,
  );
  if (!item) throw new Error('The collection item could not be found.');
  if (item.meeting_id === null || item.meeting_status !== 'closed') {
    throw new Error('Only collections from previously recorded, closed meetings can be corrected.');
  }
  if (!item.transaction_id || item.transaction_reversed === 1) {
    throw new Error('The collection has no active original transaction to correct.');
  }
  const editor = await db.getFirstAsync<{ id: number; group_id: number }>(
    `SELECT id, group_id FROM members WHERE id = ? LIMIT 1`,
    editorMemberId,
  );
  if (!editor || editor.group_id !== item.group_id) {
    throw new Error('The editor must be a member of the same group.');
  }

  const originalTransactionId = item.transaction_id;
  const originalAmount = Number(item.amount);
  const timestamp = now();
  let replacementTransactionId: number | null = null;

  await db.withTransactionAsync(async () => {
    // Reverse the prior entry and retain it in the ledger; never delete it.
    await reverseFinancialTransaction(
      originalTransactionId,
      `Historical collection correction: ${correctionReason}`,
      editorMemberId,
    );

    if (correctedAmount > 0) {
      replacementTransactionId = await recordFinancialIncome(
        item.group_id,
        item.account_type,
        correctedAmount,
        `Corrected historical collection: ${correctionReason}`,
        item.member_id,
        item.meeting_id,
        `${item.account_type}_collection_correction`,
        item.collection_id,
      );
    }

    await db.runAsync(
      `UPDATE financial_collection_items
       SET amount = ?, reason = ?, transaction_id = ?, is_corrected = 1
       WHERE id = ?`,
      correctedAmount,
      `Corrected: ${correctionReason}`,
      replacementTransactionId,
      collectionItemId,
    );
    await db.runAsync(
      `UPDATE financial_collections
       SET total_amount = MAX(0, total_amount - ? + ?)
       WHERE id = ?`,
      originalAmount,
      correctedAmount,
      item.collection_id,
    );
    await db.runAsync(
      `INSERT INTO financial_collection_corrections (
        group_id, meeting_id, collection_id, collection_item_id,
        original_transaction_id, replacement_transaction_id,
        original_amount, corrected_amount, editor_member_id, reason, corrected_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      item.group_id,
      item.meeting_id,
      item.collection_id,
      collectionItemId,
      originalTransactionId,
      replacementTransactionId,
      originalAmount,
      correctedAmount,
      editorMemberId,
      correctionReason,
      timestamp,
    );
  });

  const saved = await db.getFirstAsync<FinancialCollectionCorrectionRecord>(
    `SELECT * FROM financial_collection_corrections
     WHERE collection_item_id = ? AND corrected_at = ?
     ORDER BY id DESC LIMIT 1`,
    collectionItemId,
    timestamp,
  );
  if (!saved) throw new Error('Correction was not saved to the audit history.');
  return saved;
}

export async function getFinancialCollectionCorrectionHistory(
  collectionItemId: number,
): Promise<FinancialCollectionCorrectionRecord[]> {
  const db = await getDatabase();
  return db.getAllAsync<FinancialCollectionCorrectionRecord>(
    `SELECT * FROM financial_collection_corrections
     WHERE collection_item_id = ?
     ORDER BY corrected_at ASC, id ASC`,
    collectionItemId,
  );
}

/* ============================================================
   BASIC FINANCIAL OPERATIONS
   ============================================================ */

export async function recordSavings(
  groupId: number,
  memberId: number,
  amount: number,
  meetingId: number | null = null,
): Promise<number> {
  const db = await getDatabase();

  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Savings amount must be greater than zero.');
  }

  const member = await db.getFirstAsync<{
    id: number;
    status: string;
  }>(
    `SELECT id, status
     FROM members
     WHERE id = ?
     AND group_id = ?
     LIMIT 1`,
    memberId,
    groupId,
  );

  if (!member) {
    throw new Error('Member was not found in this group.');
  }

  if (member.status.toLowerCase() !== 'active') {
    throw new Error('Only an active member can save.');
  }

  /* Always attach savings to the currently open meeting when the
     savings screen does not pass a meeting id. This prevents savings
     from being recorded without a meeting reference. */
  let activeMeetingId = meetingId;

  if (activeMeetingId === null) {
    const openMeeting = await getOpenMeeting(groupId);
    activeMeetingId = openMeeting?.id ?? null;
  }

  if (activeMeetingId === null) {
    throw new Error('No open meeting is available for recording savings.');
  }

  const meeting = await db.getFirstAsync<{
    id: number;
    status: string;
    group_id: number;
  }>(
    `SELECT id, status, group_id
     FROM group_meetings
     WHERE id = ?
     AND group_id = ?
     LIMIT 1`,
    activeMeetingId,
    groupId,
  );

  if (!meeting || meeting.status !== 'open') {
    throw new Error('Savings can only be recorded during an open meeting.');
  }

  /*
   * Enforce the group's saved maximum shares for this specific meeting.
   * The limit is cumulative across all savings entries for this member in
   * this meeting, so splitting a contribution into several transactions
   * cannot bypass the rule. Reversed transactions are excluded.
   */
  const setupRules = await getVSLASetupRules(groupId);
  const shareValue = Number(setupRules?.share_value ?? 0);
  const maximumShares = Number(setupRules?.maximum_shares_per_meeting ?? 0);

  if (!Number.isFinite(shareValue) || shareValue <= 0) {
    throw new Error('The group share value is not configured correctly. Please check Setup Rules.');
  }
  if (!Number.isFinite(maximumShares) || maximumShares <= 0) {
    throw new Error('The maximum shares per meeting is not configured correctly. Please check Setup Rules.');
  }

  const maximumAmount = shareValue * maximumShares;
  const savedThisMeeting = await db.getFirstAsync<{ total: number | null }>(
    `SELECT COALESCE(SUM(amount), 0) AS total
     FROM financial_transactions
     WHERE group_id = ?
       AND member_id = ?
       AND meeting_id = ?
       AND account_type = 'savings'
       AND transaction_type IN ('savings_contribution', 'cycle_payout', 'cycle_retained')
       AND reversed = 0`,
    groupId,
    memberId,
    activeMeetingId,
  );

  const alreadySaved = Number(savedThisMeeting?.total ?? 0);
  const remainingAllowance = Math.max(0, maximumAmount - alreadySaved);
  const proposedTotal = alreadySaved + amount;

  if (proposedTotal > maximumAmount + 0.000001) {
    const money = (value: number) => `${cur()} ${Math.round(value).toLocaleString()}`;
    throw new Error(
      `Maximum savings reached for this meeting. The group allows ${maximumShares} shares (${money(maximumAmount)}) per meeting. ` +
      `This member has already saved ${money(alreadySaved)} and can save only ${money(remainingAllowance)} more in this meeting.`,
    );
  }

  /*
   * Savings are independent of attendance. A member may save even when
   * marked absent. Roll call still starts the meeting and remains available
   * for fines, records and other meeting rules.
   */

  return recordFinancialIncome(
    groupId,
    'savings',
    amount,
    'Member savings contribution',
    memberId,
    activeMeetingId,
    'savings_contribution',
  );
}

export async function recordLoanFund(
  groupId: number,
  amount: number,
  reason: string,
  meetingId: number | null = null,
): Promise<number> {
  return recordFinancialIncome(
    groupId,
    'loan_fund',
    amount,
    reason,
    null,
    meetingId,
    'loan_fund',
  );
}

async function requireMemberPresentForLoan(
  db: SQLite.SQLiteDatabase,
  groupId: number,
  memberId: number,
  meetingId: number | null,
): Promise<void> {
  if (meetingId === null) {
    throw new Error('A meeting is required before a loan can be requested or issued.');
  }

  const meeting = await db.getFirstAsync<{
    id: number;
    group_id: number;
    status: string;
  }>(
    `SELECT id, group_id, status
     FROM group_meetings
     WHERE id = ?
     AND group_id = ?
     LIMIT 1`,
    meetingId,
    groupId,
  );

  if (!meeting || meeting.status !== 'open') {
    throw new Error('Loan requests can only be made during an open meeting.');
  }

  const attendance = await db.getFirstAsync<{
    attendance_status: string;
  }>(
    `SELECT attendance_status
     FROM meeting_attendance
     WHERE meeting_id = ?
     AND member_id = ?
     LIMIT 1`,
    meetingId,
    memberId,
  );

  if (!attendance || !['present', 'late'].includes(attendance.attendance_status.toLowerCase())) {
    throw new Error('A member must be present or late in roll call before requesting a loan.');
  }
}

export async function issueLoan(
  groupId: number,
  memberId: number,
  amount: number,
  reason = 'Loan issued to member',
  meetingId: number | null = null,
  dueDate: string | null = null,
): Promise<number> {
  const db = await getDatabase();

  if (
    !Number.isFinite(amount) ||
    amount <= 0
  ) {
    throw new Error(
      'Loan amount must be greater than zero.',
    );
  }

  if (await isLoanDisbursementFrozen(groupId, memberId)) {
    throw new Error('Loan disbursement is frozen by the Chairperson.');
  }
  const policy = await getLoanPolicySettings(groupId);
  if (Number(policy.require_committee_approval) || Number(policy.require_guarantor)) {
    throw new Error('This group requires the advanced loan application workflow. Use the approved application disbursement process.');
  }

  await requireMemberPresentForLoan(
    db,
    groupId,
    memberId,
    meetingId,
  );

  const account =
    await getFinancialAccount(
      groupId,
      'loan_fund',
    );

  if (!account) {
    throw new Error(
      'Loan Fund account was not found.',
    );
  }

  if (account.balance < amount) {
    throw new Error(
      'Insufficient Loan Fund balance.',
    );
  }

  const timestamp = now();

  const result =
    await db.runAsync(
      `INSERT INTO financial_transactions (
        group_id,
        account_type,
        amount,
        reason,
        member_id,
        meeting_id,
        transaction_type,
        created_at
      )
      VALUES (?, 'loan_fund', ?, ?, ?, ?, 'loan_issued', ?)`,
      groupId,
      -Math.abs(amount),
      normalizeText(reason),
      memberId,
      meetingId,
      timestamp,
    );

  const transactionId =
    result.lastInsertRowId;

  await db.runAsync(
    `UPDATE financial_accounts
     SET
       balance = balance - ?,
       updated_at = ?
     WHERE group_id = ?
       AND account_type = 'loan_fund'`,
    amount,
    timestamp,
    groupId,
  );

  await addPassbookEntry(
    db,
    groupId,
    memberId,
    meetingId,
    transactionId,
    'loan_issued',
    amount,
    reason,
  );

  // Legacy loans accrue meeting-day interest only after the 27–35 day eligibility window.

  await recordGroupActivity(groupId);

  return transactionId;
}

/* ============================================================
   ADVANCED LOAN DATABASE SUPPORT
   ============================================================ */

export type LoanInterestMethod = 'fixed' | 'flat' | 'declining';
export type LoanRepaymentAmountMode = 'flexible' | 'fixed';
export type LoanRepaymentPeriodMode = 'flexible' | 'fixed';
export type LoanInterestCalculator = 'standard' | 'common_vsla';
export type LoanRepaymentPeriodUnit = 'weeks' | 'months';
export type LoanContractInput = {
  interestMethod: LoanInterestMethod;
  interestRate: number;
  repaymentPeriodCount: number;
  repaymentPeriodUnit: LoanRepaymentPeriodUnit;
  dueDate?: string | null;
  /** Days after issue for the first monthly interest calculation (27–37). */
  interestDayOffset?: number | null;
  createdByMemberId?: number | null;
  applicationId?: number | null;
};

export type LoanContractRecord = {
  id: number;
  group_id: number;
  member_id: number;
  disbursement_transaction_id: number;
  meeting_id: number | null;
  principal_amount: number;
  interest_method: LoanInterestMethod;
  interest_rate: number;
  interest_period: string;
  monthly_recalculation_enabled: number;
  repayment_period_count: number;
  repayment_period_unit: LoanRepaymentPeriodUnit;
  issue_date: string;
  due_date: string;
  interest_anchor_date?: string | null;
  interest_day_offset?: number | null;
  total_interest: number;
  total_due: number;
  status: string;
  reason: string;
  created_by_member_id: number | null;
  created_at: string;
  updated_at: string;
};

function loanDateForPeriod(issueDate: Date, period: number, unit: LoanRepaymentPeriodUnit): string {
  const date = new Date(issueDate.getTime());
  if (unit === 'weeks') {
    date.setDate(date.getDate() + period * 7);
  } else {
    const targetDay = date.getDate();
    date.setDate(1);
    date.setMonth(date.getMonth() + period);
    const lastDay = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
    date.setDate(Math.min(targetDay, lastDay));
  }
  return date.toISOString().slice(0, 10);
}

function calculateLoanInterestSchedule(
  principal: number,
  rate: number,
  periods: number,
  method: LoanInterestMethod,
  interestPeriod: string = 'per month',
  cycleDurationMonths: number = 12,
): Array<{ principalDue: number; interestDue: number }> {
  if (!Number.isFinite(principal) || principal <= 0 ||
      !Number.isFinite(rate) || rate < 0 ||
      !Number.isInteger(periods) || periods < 1) {
    throw new Error('Loan terms are invalid for interest calculation.');
  }

  const principalPerPeriod = principal / periods;
  const fixedTotal = principal * rate / 100;
  const rows: Array<{ principalDue: number; interestDue: number }> = [];
  const cycleLength = Math.max(1, Math.floor(cycleDurationMonths || 12));
  let remaining = principal;

  for (let index = 0; index < periods; index += 1) {
    const principalDue = index === periods - 1
      ? remaining
      : Math.min(remaining, principalPerPeriod);
    let interestDue = 0;

    if (method === 'fixed') {
      // One loan-level charge spread evenly over the repayment schedule.
      interestDue = fixedTotal / periods;
    } else {
      const chargeThisPeriod =
        interestPeriod === 'per loan'
          ? index === 0
          : interestPeriod === 'per cycle'
            ? index % cycleLength === 0
            : index === 0; // Monthly contracts accrue later months from the real unpaid balance at meetings.

      if (chargeThisPeriod) {
        interestDue = method === 'flat'
          ? principal * rate / 100
          : remaining * rate / 100;
      }
    }

    rows.push({ principalDue, interestDue });
    remaining = Math.max(0, remaining - principalDue);
  }

  return rows;
}

async function addLoanAudit(
  db: SQLite.SQLiteDatabase,
  groupId: number,
  loanId: number | null,
  actorMemberId: number | null,
  eventType: string,
  details: Record<string, unknown>,
): Promise<void> {
  await db.runAsync(
    `INSERT INTO loan_audit_log (group_id, loan_id, actor_member_id, event_type, details_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    groupId, loanId, actorMemberId, eventType, JSON.stringify(details), now(),
  );
}

/**
 * Atomically disburses an approved application, records the loan contract and
 * installment schedule, updates the Loan Fund and member passbook, and marks
 * the application disbursed. This is the safe write path for the advanced flow.
 */
export async function disburseApprovedLoanApplication(
  applicationId: number,
  executiveMemberId: number,
): Promise<{ loanId: number; transactionId: number; issueDate: string; dueDate: string; totalInterest: number; totalDue: number }> {
  const db = await getDatabase();
  let application = await db.getFirstAsync<{
    id: number; group_id: number; member_id: number; meeting_id: number | null;
    requested_amount: number; interest_method: LoanInterestMethod; interest_rate: number;
    repayment_period_count: number; repayment_period_unit: LoanRepaymentPeriodUnit;
    requested_due_date: string | null; requested_interest_day_offset?: number | null;
    reason: string; status: string;
    disbursed_transaction_id: number | null;
    interest_calculator?: LoanInterestCalculator; interest_period?: string;
    repayment_amount_mode?: LoanRepaymentAmountMode; repayment_period_mode?: LoanRepaymentPeriodMode;
  }>('SELECT * FROM loan_applications WHERE id = ? LIMIT 1', applicationId);
  if (!application) throw new Error('Loan application not found.');
  if (application.status === 'disbursed' || application.disbursed_transaction_id) throw new Error('This loan application has already been disbursed.');
  if (application.status === 'rejected' || application.status === 'cancelled') throw new Error(`This application is ${application.status} and cannot be disbursed.`);

  let decision = application.status as 'pending' | 'approved' | 'rejected';
  if (decision === 'pending') decision = await refreshLoanApplicationDecision(applicationId);
  application = await db.getFirstAsync<{
    id: number; group_id: number; member_id: number; meeting_id: number | null;
    requested_amount: number; interest_method: LoanInterestMethod; interest_rate: number;
    repayment_period_count: number; repayment_period_unit: LoanRepaymentPeriodUnit;
    requested_due_date: string | null; requested_interest_day_offset?: number | null;
    reason: string; status: string;
    disbursed_transaction_id: number | null;
    interest_calculator?: LoanInterestCalculator; interest_period?: string;
    repayment_amount_mode?: LoanRepaymentAmountMode; repayment_period_mode?: LoanRepaymentPeriodMode;
  }>('SELECT * FROM loan_applications WHERE id = ? LIMIT 1', applicationId);
  if (!application) throw new Error('Loan application not found.');
  if (decision !== 'approved' || application.status !== 'approved') throw new Error('The loan application has not satisfied its approval requirements.');

  const policy = await getLoanPolicySettings(application.group_id);
  if (Number(policy.require_committee_approval)) {
    const approvals = await db.getFirstAsync<{ count: number }>(
      `SELECT COUNT(*) AS count FROM loan_committee_approvals WHERE application_id = ? AND decision = 'approved' AND passcode_verified = 1`, applicationId,
    );
    if (Number(approvals?.count ?? 0) < Number(policy.minimum_committee_approvals)) throw new Error('The required number of loan committee approvals has not been reached.');
  }
  const guarantorStatus = await db.getFirstAsync<{ total: number; verified: number }>(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN passcode_verified = 1 THEN 1 ELSE 0 END) AS verified
     FROM loan_guarantors WHERE application_id = ? AND status = 'active'`, applicationId,
  );
  const totalSelectedGuarantors = Number(guarantorStatus?.total ?? 0);
  const verifiedSelectedGuarantors = Number(guarantorStatus?.verified ?? 0);
  if (totalSelectedGuarantors > 0 && verifiedSelectedGuarantors !== totalSelectedGuarantors) {
    throw new Error('Every selected guarantor must confirm with their own passcode before disbursement.');
  }
  if (Number(policy.require_guarantor) && (totalSelectedGuarantors < 1 || verifiedSelectedGuarantors < 1)) {
    throw new Error('A verified guarantor signature is required before disbursement.');
  }
  if (await isLoanDisbursementFrozen(application.group_id, application.member_id)) throw new Error('Loan disbursement is frozen by the Chairperson.');

  const executive = await db.getFirstAsync<{ group_id: number; status: string; assigned_roles: string | null; is_super_user: number | null }>(
    'SELECT group_id, status, assigned_roles, is_super_user FROM members WHERE id = ? LIMIT 1', executiveMemberId,
  );
  const executiveRoles = (executive?.assigned_roles || '').split(',').map((role: string) => canonicalExecutivePost(role));
  if (!executive || Number(executive.group_id) !== application.group_id || executive.status !== 'active' || (!Number(executive.is_super_user) && !executiveRoles.some((role) => role && EXECUTIVE_POSTS.includes(role as (typeof EXECUTIVE_POSTS)[number])))) {
    throw new Error('An active group executive must authorize loan disbursement.');
  }
  if (application.meeting_id == null) throw new Error('The application must be linked to a meeting.');
  await requireMemberPresentForLoan(db, application.group_id, application.member_id, application.meeting_id);

  const setup = await getVSLASetupRules(application.group_id);
  const savings = await getMemberSavings(application.group_id, application.member_id);
  const currentLoan = await getMemberLoanBalance(application.group_id, application.member_id);
  const maximumAdditionalLoan = Math.max(0, savings * Number(setup?.maximum_loan_multiple ?? 3) - currentLoan.balance);
  if (application.requested_amount > maximumAdditionalLoan) throw new Error(`The member's current additional loan limit is ${maximumAdditionalLoan.toLocaleString()}. Reassess this application before disbursing.`);

  const account = await db.getFirstAsync<{ balance: number }>(
    `SELECT balance FROM financial_accounts WHERE group_id = ? AND account_type = 'loan_fund' LIMIT 1`, application.group_id,
  );
  if (!account || Number(account.balance) < Number(application.requested_amount)) throw new Error('The Loan Fund no longer has enough available money.');

  const timestamp = now();
  const issueDate = new Date(timestamp);
  const storedInterestCalculator: LoanInterestCalculator =
    application.interest_calculator === 'common_vsla' ? 'common_vsla' : 'standard';
  const storedInterestMethod = application.interest_method;
  const storedInterestPeriod = normalizeText(application.interest_period) || normalizeText(setup?.loan_interest_period) || 'per month';
  const oneTimeInterest = storedInterestPeriod === 'per loan' ||
    (storedInterestCalculator === 'standard' && storedInterestMethod === 'fixed');
  const interestCalculator: LoanInterestCalculator = 'standard';
  const contractInterestMethod: LoanInterestMethod = oneTimeInterest
    ? 'flat'
    : storedInterestCalculator === 'common_vsla'
      ? 'declining'
      : storedInterestMethod === 'declining' ? 'declining' : 'flat';
  const contractInterestPeriod = oneTimeInterest ? 'per loan' : 'per month';
  const contractAmountMode: LoanRepaymentAmountMode =
    application.repayment_amount_mode === 'fixed' ? 'fixed' : (setup?.loan_repayment_amount_mode === 'fixed' ? 'fixed' : 'flexible');
  const contractPeriodMode: LoanRepaymentPeriodMode =
    application.repayment_period_mode === 'fixed' ? 'fixed' : (setup?.loan_repayment_period_mode === 'fixed' ? 'fixed' : 'flexible');
  const schedule = calculateLoanInterestSchedule(
    Number(application.requested_amount), Number(application.interest_rate),
    Number(application.repayment_period_count), contractInterestMethod,
    contractInterestPeriod, Number(setup?.cycle_duration_months ?? 12),
  );
  const totalInterest = schedule.reduce((sum, item) => sum + item.interestDue, 0);
  const dueDate = application.requested_due_date || loanDateForPeriod(issueDate, Number(application.repayment_period_count), application.repayment_period_unit);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate) || Number.isNaN(new Date(`${dueDate}T00:00:00`).getTime())) throw new Error('The loan due date is invalid.');
  const interestDayOffset = contractInterestPeriod === 'per month'
    ? Number(application.requested_interest_day_offset ?? 30)
    : null;
  if (interestDayOffset !== null && (!Number.isInteger(interestDayOffset) || interestDayOffset < 27 || interestDayOffset > 37)) {
    throw new Error('The selected monthly interest date must be 27–37 days after the loan issue date. Reopen the loan application and choose a valid day.');
  }
  const interestAnchorDate = interestDayOffset === null
    ? null
    : addDaysToDateOnly(formatLocalDate(issueDate), interestDayOffset);

  await db.execAsync('BEGIN TRANSACTION;');
  try {
    const tx = await db.runAsync(
      `INSERT INTO financial_transactions (group_id, account_type, amount, reason, member_id, meeting_id, transaction_type, created_at)
       VALUES (?, 'loan_fund', ?, ?, ?, ?, 'loan_issued', ?)`,
      application.group_id, -Math.abs(Number(application.requested_amount)), normalizeText(application.reason),
      application.member_id, application.meeting_id, timestamp,
    );
    const transactionId = tx.lastInsertRowId;
    const accountUpdate = await db.runAsync(
      `UPDATE financial_accounts SET balance = balance - ?, updated_at = ? WHERE group_id = ? AND account_type = 'loan_fund' AND balance >= ?`,
      Number(application.requested_amount), timestamp, application.group_id, Number(application.requested_amount),
    );
    if (accountUpdate.changes !== 1) throw new Error('The Loan Fund balance changed. Refresh and try again.');

    const contract = await db.runAsync(
      `INSERT INTO loan_records (
        group_id, member_id, application_id, disbursement_transaction_id, meeting_id, principal_amount,
        interest_method, interest_rate, interest_period, repayment_period_count, repayment_period_unit,
        issue_date, due_date, interest_anchor_date, interest_day_offset,
        total_interest, total_due, status, reason, created_by_member_id,
        interest_calculator, repayment_amount_mode, repayment_period_mode,
        monthly_recalculation_enabled, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?)`,
      application.group_id, application.member_id, applicationId, transactionId, application.meeting_id,
      Number(application.requested_amount), contractInterestMethod, Number(application.interest_rate),
      contractInterestPeriod,
      Number(application.repayment_period_count), application.repayment_period_unit,
      timestamp, dueDate, interestAnchorDate, interestDayOffset,
      totalInterest, Number(application.requested_amount) + totalInterest,
      normalizeText(application.reason), executiveMemberId,
      interestCalculator, contractAmountMode, contractPeriodMode,
      contractInterestPeriod === 'per month' ? 1 : 0, timestamp, timestamp,
    );
    const loanId = contract.lastInsertRowId;
    await db.runAsync('UPDATE loan_records SET ticket_no = ? WHERE id = ?', `LOAN-${String(loanId).padStart(7, '0')}`, loanId);
    await db.runAsync(
      `UPDATE loan_interest_schedule_dates SET loan_id = ? WHERE application_id = ? AND loan_id IS NULL`,
      loanId, applicationId,
    );
    for (let index = 0; index < schedule.length; index += 1) {
      const item = schedule[index];
      await db.runAsync(
        `INSERT INTO loan_repayment_schedule (loan_id, installment_number, due_date, principal_due, interest_due, principal_paid, interest_paid, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, 0, 'pending', ?, ?)`,
        loanId, index + 1,
        index === schedule.length - 1 ? dueDate : loanDateForPeriod(issueDate, index + 1, application.repayment_period_unit),
        item.principalDue, item.interestDue, timestamp, timestamp,
      );
    }
    await addPassbookEntry(db, application.group_id, application.member_id, application.meeting_id, transactionId, 'loan_issued', Number(application.requested_amount), application.reason || 'Loan issued', timestamp);
    const applicationUpdate = await db.runAsync(
      `UPDATE loan_applications SET status = 'disbursed', disbursed_transaction_id = ?, reviewed_at = COALESCE(reviewed_at, ?), updated_at = ? WHERE id = ? AND status = 'approved'`,
      transactionId, timestamp, timestamp, applicationId,
    );
    if (applicationUpdate.changes !== 1) throw new Error('The application status changed. The disbursement was cancelled.');
    await addLoanAudit(db, application.group_id, loanId, executiveMemberId, 'loan_disbursed', {
      applicationId, transactionId, principal: Number(application.requested_amount),
      interestCalculator, interestMethod: contractInterestMethod, interestRate: Number(application.interest_rate),
      interestPeriod: contractInterestPeriod, repaymentAmountMode: contractAmountMode, repaymentPeriodMode: contractPeriodMode,
      repaymentPeriodCount: Number(application.repayment_period_count), repaymentPeriodUnit: application.repayment_period_unit,
      interestDayOffset, interestAnchorDate, dueDate, totalInterest,
      totalDue: Number(application.requested_amount) + totalInterest,
    });
    await db.runAsync('UPDATE groups SET status = \'active\', last_activity_at = ? WHERE id = ?', timestamp, application.group_id);
    await db.execAsync('COMMIT;');
    return {
      loanId,
      transactionId,
      issueDate: formatLocalDate(issueDate),
      dueDate,
      totalInterest,
      totalDue: Number(application.requested_amount) + totalInterest,
    };
  } catch (error) {
    await db.execAsync('ROLLBACK;');
    throw error;
  }
}

/**
 * Saves the repayment terms and a dated installment schedule for an existing
 * loan_issued transaction. Interest rates are per repayment period:
 * fixed = one-time interest on original principal; flat = rate on original
 * principal every period; declining = rate on each period's opening balance.
 * This function records contract metadata only; callers must not treat a
 * pending loan application as disbursed cash.
 */
export async function createLoanContract(
  groupId: number,
  memberId: number,
  disbursementTransactionId: number,
  meetingId: number | null,
  principalAmount: number,
  reason: string,
  terms: LoanContractInput,
): Promise<number> {
  const db = await getDatabase();
  if (!Number.isFinite(principalAmount) || principalAmount <= 0) throw new Error('Loan principal must be greater than zero.');
  if (await isLoanDisbursementFrozen(groupId, memberId)) throw new Error('Loan disbursement is frozen by the Chairperson.');
  if (terms.applicationId == null) throw new Error('Every advanced loan contract must be linked to its approved loan application.');
  if (!['fixed', 'flat', 'declining'].includes(terms.interestMethod)) throw new Error('Choose a supported loan interest method.');
  if (!Number.isFinite(terms.interestRate) || terms.interestRate < 0) throw new Error('Interest rate cannot be negative.');
  if (!Number.isInteger(terms.repaymentPeriodCount) || terms.repaymentPeriodCount < 1 || terms.repaymentPeriodCount > 120) throw new Error('Repayment period must be between 1 and 120 periods.');
  if (!['weeks', 'months'].includes(terms.repaymentPeriodUnit)) throw new Error('Choose weeks or months for the repayment period.');

  const transaction = await db.getFirstAsync<{ id: number; group_id: number; member_id: number; transaction_type: string; reversed: number; amount: number; reason: string; meeting_id: number | null }>(
    `SELECT id, group_id, member_id, transaction_type, reversed, amount, reason, meeting_id
     FROM financial_transactions WHERE id = ? LIMIT 1`, disbursementTransactionId,
  );
  if (!transaction || Number(transaction.group_id) !== groupId || Number(transaction.member_id) !== memberId || transaction.transaction_type !== 'loan_issued' || Number(transaction.reversed) === 1) {
    throw new Error('A valid, unreversed loan disbursement transaction is required before saving loan terms.');
  }
  if (Math.abs(Number(transaction.amount)) !== Math.abs(principalAmount)) throw new Error('Loan contract principal must match the recorded disbursement amount.');
  const existing = await db.getFirstAsync<{ id: number }>(`SELECT id FROM loan_records WHERE disbursement_transaction_id = ? LIMIT 1`, disbursementTransactionId);
  if (existing) throw new Error('Repayment terms have already been saved for this loan.');
  let applicationDueDate: string | null = null;
  let applicationRules: {
    interest_calculator?: LoanInterestCalculator;
    interest_period?: string;
    repayment_amount_mode?: LoanRepaymentAmountMode;
    repayment_period_mode?: LoanRepaymentPeriodMode;
    interest_method?: LoanInterestMethod;
    interest_rate?: number;
    repayment_period_count?: number;
    repayment_period_unit?: LoanRepaymentPeriodUnit;
    requested_interest_day_offset?: number | null;
  } | null = null;
  if (terms.applicationId != null) {
    const application = await db.getFirstAsync<{
      group_id: number; member_id: number; status: string; requested_amount: number; requested_due_date: string | null;
      interest_calculator?: LoanInterestCalculator; interest_period?: string;
      repayment_amount_mode?: LoanRepaymentAmountMode; repayment_period_mode?: LoanRepaymentPeriodMode;
      interest_method?: LoanInterestMethod; interest_rate?: number;
      repayment_period_count?: number; repayment_period_unit?: LoanRepaymentPeriodUnit;
      requested_interest_day_offset?: number | null;
    }>(
      'SELECT group_id, member_id, status, requested_amount, requested_due_date, requested_interest_day_offset, interest_calculator, interest_period, repayment_amount_mode, repayment_period_mode, interest_method, interest_rate, repayment_period_count, repayment_period_unit FROM loan_applications WHERE id = ? LIMIT 1',
      terms.applicationId,
    );
    if (!application || Number(application.group_id) !== groupId || Number(application.member_id) !== memberId) throw new Error('Loan application does not match this borrower and group.');
    if (application.status !== 'approved') throw new Error('The loan application must be approved before disbursement.');
    if (Math.abs(Number(application.requested_amount) - principalAmount) > 0.0001) throw new Error('Disbursed principal must match the approved application amount.');
    applicationDueDate = application.requested_due_date;
    applicationRules = application;
  }

  const timestamp = now();
  const issueDate = new Date(timestamp);
  const storedInterestCalculator: LoanInterestCalculator =
    applicationRules?.interest_calculator === 'common_vsla' ? 'common_vsla' : 'standard';
  const storedInterestMethod: LoanInterestMethod = applicationRules?.interest_method ?? terms.interestMethod;
  const storedInterestPeriod = normalizeText(applicationRules?.interest_period) || 'per month';
  const oneTimeInterest = storedInterestPeriod === 'per loan' ||
    (storedInterestCalculator === 'standard' && storedInterestMethod === 'fixed');
  const interestCalculator: LoanInterestCalculator = 'standard';
  const contractInterestMethod: LoanInterestMethod = oneTimeInterest
    ? 'flat'
    : storedInterestCalculator === 'common_vsla'
      ? 'declining'
      : storedInterestMethod === 'declining' ? 'declining' : 'flat';
  const contractInterestRate = Number(applicationRules?.interest_rate ?? terms.interestRate);
  const contractInterestPeriod = oneTimeInterest ? 'per loan' : 'per month';
  const contractAmountMode: LoanRepaymentAmountMode =
    applicationRules?.repayment_amount_mode === 'fixed' ? 'fixed' : 'flexible';
  const contractPeriodMode: LoanRepaymentPeriodMode =
    applicationRules?.repayment_period_mode === 'fixed' ? 'fixed' : 'flexible';
  const contractPeriods = Number(applicationRules?.repayment_period_count ?? terms.repaymentPeriodCount);
  const contractUnit: LoanRepaymentPeriodUnit = applicationRules?.repayment_period_unit ?? terms.repaymentPeriodUnit;
  const schedule = calculateLoanInterestSchedule(
    principalAmount, contractInterestRate, contractPeriods, contractInterestMethod,
    contractInterestPeriod, 12,
  );
  const totalInterest = schedule.reduce((sum, item) => sum + item.interestDue, 0);
  const dueDate = terms.dueDate || applicationDueDate || loanDateForPeriod(issueDate, contractPeriods, contractUnit);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate) || Number.isNaN(new Date(`${dueDate}T00:00:00`).getTime())) throw new Error('Enter a valid due date in YYYY-MM-DD format.');
  const rawInterestOffset = terms.interestDayOffset ?? applicationRules?.requested_interest_day_offset ?? 30;
  const interestDayOffset = contractInterestPeriod === 'per month' ? Number(rawInterestOffset) : null;
  if (interestDayOffset !== null && (!Number.isInteger(interestDayOffset) || interestDayOffset < 27 || interestDayOffset > 37)) {
    throw new Error('The selected monthly interest date must be 27–37 days after the loan issue date.');
  }
  const interestAnchorDate = interestDayOffset === null ? null : addDaysToDateOnly(formatLocalDate(issueDate), interestDayOffset);

  await db.execAsync('BEGIN TRANSACTION;');
  try {
    const inserted = await db.runAsync(
      `INSERT INTO loan_records (
        group_id, member_id, application_id, disbursement_transaction_id, meeting_id, principal_amount,
        interest_method, interest_rate, interest_period, repayment_period_count,
        repayment_period_unit, issue_date, due_date, interest_anchor_date, interest_day_offset,
        total_interest, total_due, status, reason, created_by_member_id,
        interest_calculator, repayment_amount_mode, repayment_period_mode,
        monthly_recalculation_enabled, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?)`,
      groupId, memberId, terms.applicationId ?? null, disbursementTransactionId, meetingId, principalAmount,
      contractInterestMethod, contractInterestRate, contractInterestPeriod,
      contractPeriods, contractUnit, timestamp, dueDate, interestAnchorDate, interestDayOffset,
      totalInterest, principalAmount + totalInterest, normalizeText(reason),
      terms.createdByMemberId ?? null, interestCalculator, contractAmountMode, contractPeriodMode,
      contractInterestPeriod === 'per month' ? 1 : 0, timestamp, timestamp,
    );
    const loanId = inserted.lastInsertRowId;
    await db.runAsync('UPDATE loan_records SET ticket_no = ? WHERE id = ?', `LOAN-${String(loanId).padStart(7, '0')}`, loanId);
    for (let index = 0; index < schedule.length; index += 1) {
      const item = schedule[index];
      await db.runAsync(
        `INSERT INTO loan_repayment_schedule (
          loan_id, installment_number, due_date, principal_due, interest_due,
          principal_paid, interest_paid, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 0, 0, 'pending', ?, ?)`,
        loanId, index + 1, index === schedule.length - 1 ? dueDate : loanDateForPeriod(issueDate, index + 1, contractUnit),
        item.principalDue, item.interestDue, timestamp, timestamp,
      );
    }
    await addLoanAudit(db, groupId, loanId, terms.createdByMemberId ?? null, 'loan_terms_created', {
      disbursementTransactionId, principalAmount, interestCalculator,
      interestMethod: contractInterestMethod, interestRate: contractInterestRate,
      interestPeriod: contractInterestPeriod, repaymentAmountMode: contractAmountMode,
      repaymentPeriodMode: contractPeriodMode, repaymentPeriodCount: contractPeriods,
      repaymentPeriodUnit: contractUnit, dueDate, totalInterest,
      interestDayOffset, interestAnchorDate,
    });
    if (terms.applicationId != null) {
      await db.runAsync(
        `UPDATE loan_applications SET status = 'disbursed', disbursed_transaction_id = ?, updated_at = ? WHERE id = ? AND status = 'approved'`,
        disbursementTransactionId, timestamp, terms.applicationId,
      );
    }
    await db.execAsync('COMMIT;');
    return loanId;
  } catch (error) {
    await db.execAsync('ROLLBACK;');
    throw error;
  }
}

export type LoanPolicySettings = {
  group_id: number;
  default_interest_method: LoanInterestMethod;
  require_committee_approval: number;
  minimum_committee_approvals: number;
  require_guarantor: number;
  allow_member_savings_deduction: number;
  allow_guarantor_deduction: number;
  updated_at: string;
};

export async function getLoanPolicySettings(groupId: number): Promise<LoanPolicySettings> {
  const db = await getDatabase();
  const existing = await db.getFirstAsync<LoanPolicySettings>('SELECT * FROM loan_policy_settings WHERE group_id = ? LIMIT 1', groupId);
  if (existing) return existing;
  const timestamp = now();
  await unguarded(db).runAsync('INSERT OR IGNORE INTO loan_policy_settings (group_id, updated_at) VALUES (?, ?)', groupId, timestamp);
  return (await db.getFirstAsync<LoanPolicySettings>('SELECT * FROM loan_policy_settings WHERE group_id = ? LIMIT 1', groupId))!;
}

export async function updateLoanPolicySettings(
  groupId: number,
  chairpersonMemberId: number,
  passcode: string,
  settings: Partial<Omit<LoanPolicySettings, 'group_id' | 'updated_at'>>,
): Promise<LoanPolicySettings> {
  const db = await getDatabase();
  const verification = await verifyMemberPasscode(chairpersonMemberId, groupId, passcode);
  if (!verification.success) throw new Error('Chairperson passcode could not be verified.');
  const chair = await db.getFirstAsync<{ assigned_roles: string | null; is_super_user: number | null; status: string }>(
    'SELECT assigned_roles, is_super_user, status FROM members WHERE id = ? AND group_id = ? LIMIT 1', chairpersonMemberId, groupId,
  );
  const chairRoles = (chair?.assigned_roles || '').split(',').map((value: string) => value.trim().toLowerCase());
  if (!chair || chair.status !== 'active' || (!Number(chair.is_super_user) && !chairRoles.includes('chairperson'))) throw new Error('Only the assigned Chairperson can change loan policy settings.');
  const current = await getLoanPolicySettings(groupId);
  const method = settings.default_interest_method ?? current.default_interest_method;
  const requiredApprovals = settings.minimum_committee_approvals ?? current.minimum_committee_approvals;
  if (!['fixed', 'flat', 'declining'].includes(method)) throw new Error('Invalid default interest method.');
  if (!Number.isInteger(requiredApprovals) || requiredApprovals < 1 || requiredApprovals > 20) throw new Error('Minimum committee approvals must be between 1 and 20.');
  const timestamp = now();
  await db.runAsync(
    `UPDATE loan_policy_settings SET default_interest_method = ?, require_committee_approval = ?,
      minimum_committee_approvals = ?, require_guarantor = ?, allow_member_savings_deduction = ?,
      allow_guarantor_deduction = ?, updated_at = ? WHERE group_id = ?`,
    method,
    settings.require_committee_approval ?? current.require_committee_approval,
    requiredApprovals,
    settings.require_guarantor ?? current.require_guarantor,
    settings.allow_member_savings_deduction ?? current.allow_member_savings_deduction,
    settings.allow_guarantor_deduction ?? current.allow_guarantor_deduction,
    timestamp, groupId,
  );
  await addLoanAudit(db, groupId, null, chairpersonMemberId, 'loan_policy_updated', {
    defaultInterestMethod: method,
    requireCommitteeApproval: settings.require_committee_approval ?? current.require_committee_approval,
    minimumCommitteeApprovals: requiredApprovals,
    requireGuarantor: settings.require_guarantor ?? current.require_guarantor,
    allowMemberSavingsDeduction: settings.allow_member_savings_deduction ?? current.allow_member_savings_deduction,
    allowGuarantorDeduction: settings.allow_guarantor_deduction ?? current.allow_guarantor_deduction,
  });
  return (await getLoanPolicySettings(groupId));
}

export type LoanApplicationInput = {
  requestedAmount: number;
  interestMethod: LoanInterestMethod;
  interestRate: number;
  repaymentPeriodCount: number;
  repaymentPeriodUnit: LoanRepaymentPeriodUnit;
  requestedDueDate?: string | null;
  /** Number of days after the actual issue date for the first monthly interest calculation (27–37). */
  interestDayOffset?: number | null;
  /** Explicit meeting-aligned interest dates shown on the New Loan screen. */
  interestDates?: Array<{ label?: string; date: string }>;
  /** Guarantors selected before their individual passcode signatures are collected. */
  guarantorMemberIds?: number[];
  reason: string;
  requestedByMemberId?: number | null;
};

export async function createLoanApplication(
  groupId: number,
  memberId: number,
  meetingId: number,
  input: LoanApplicationInput,
): Promise<number> {
  const db = await getDatabase();
  const setup = await getVSLASetupRules(groupId);
  if (!setup) throw new Error('Save the group loan Setup Rules before creating a loan application.');

  // Saved group rules are authoritative for all new applications. Normalize legacy
  // saved values to the new One-time / Monthly interest choices. The new UI always
  // persists the standard calculator, while these fallbacks preserve older groups.
  const storedInterestCalculator: LoanInterestCalculator =
    setup.loan_interest_calculator === 'standard' ? 'standard' : 'common_vsla';
  const storedInterestMethod: LoanInterestMethod = setup.loan_interest_method ?? input.interestMethod;
  const storedInterestPeriod = normalizeText(setup.loan_interest_period) || 'per month';
  const oneTimeInterest = storedInterestPeriod === 'per loan' ||
    (storedInterestCalculator === 'standard' && storedInterestMethod === 'fixed');
  const interestCalculator: LoanInterestCalculator = 'standard';
  const interestMethod: LoanInterestMethod = oneTimeInterest
    ? 'flat'
    : storedInterestCalculator === 'common_vsla'
      ? 'declining'
      : storedInterestMethod === 'declining' ? 'declining' : 'flat';
  const interestRate = Number(setup.loan_interest_percentage ?? input.interestRate);
  const interestPeriod = oneTimeInterest ? 'per loan' : 'per month';
  const requestedInterestDayOffset = interestPeriod === 'per month'
    ? Number(input.interestDayOffset ?? 30)
    : null;
  const repaymentAmountMode: LoanRepaymentAmountMode = 'flexible';
  const repaymentPeriodMode: LoanRepaymentPeriodMode = 'flexible';
  const maximumPeriod = Math.max(1, Number(setup.maximum_loan_repayment_period ?? 12));
  const repaymentPeriodCount = input.repaymentPeriodCount;
  const repaymentPeriodUnit: LoanRepaymentPeriodUnit = input.repaymentPeriodUnit;

  if (!Number.isFinite(input.requestedAmount) || input.requestedAmount <= 0) throw new Error('Requested loan amount must be greater than zero.');
  if (!['fixed', 'flat', 'declining'].includes(interestMethod)) throw new Error('Choose a supported interest method in Setup Rules.');
  if (!Number.isFinite(interestRate) || interestRate < 0) throw new Error('Interest rate cannot be negative.');
  if (!Number.isInteger(repaymentPeriodCount) || repaymentPeriodCount < 1 || repaymentPeriodCount > maximumPeriod) throw new Error(`Repayment period must be between 1 and ${maximumPeriod} months, as allowed by Setup Rules.`);
  if (!['weeks', 'months'].includes(repaymentPeriodUnit)) throw new Error('Choose weeks or months.');
  if (!['per month', 'per cycle', 'per loan'].includes(interestPeriod)) throw new Error('Choose a supported interest period in Setup Rules.');
  if (requestedInterestDayOffset !== null && (!Number.isInteger(requestedInterestDayOffset) || requestedInterestDayOffset < 27 || requestedInterestDayOffset > 37)) {
    throw new Error('Choose a monthly interest date between 27 and 37 days after the loan issue date.');
  }
  if (input.requestedDueDate && (!/^\d{4}-\d{2}-\d{2}$/.test(input.requestedDueDate) || Number.isNaN(new Date(`${input.requestedDueDate}T00:00:00`).getTime()))) throw new Error('Enter a valid due date in YYYY-MM-DD format.');
  await requireMemberPresentForLoan(db, groupId, memberId, meetingId);
  const freeze = await isLoanDisbursementFrozen(groupId, memberId);
  if (freeze) throw new Error('Loan applications are currently frozen by the Chairperson.');
  const savings = await getMemberSavings(groupId, memberId);
  const currentLoan = await getMemberLoanBalance(groupId, memberId);
  const maximumAdditionalLoan = Math.max(0, savings * Number(setup?.maximum_loan_multiple ?? 3) - currentLoan.balance);
  if (input.requestedAmount > maximumAdditionalLoan) throw new Error(`Requested amount exceeds the member's additional loan limit of ${maximumAdditionalLoan.toLocaleString()}.`);
  const fund = await getFinancialAccount(groupId, 'loan_fund');
  if (!fund || Number(fund.balance) < input.requestedAmount) throw new Error('The Loan Fund does not have enough available money for this application.');
  const policy = await getLoanPolicySettings(groupId);
  const selectedGuarantorIds = input.guarantorMemberIds;
  if (selectedGuarantorIds !== undefined) {
    if (!Array.isArray(selectedGuarantorIds) || selectedGuarantorIds.length < 1 || selectedGuarantorIds.length > 3) {
      throw new Error('Select between 1 and 3 guarantors.');
    }
    if (selectedGuarantorIds.some((id) => !Number.isInteger(id)) || new Set(selectedGuarantorIds).size !== selectedGuarantorIds.length) {
      throw new Error('Guarantors must be valid, unique members.');
    }
    if (selectedGuarantorIds.includes(memberId)) throw new Error('The borrower cannot guarantee their own loan.');
    for (const guarantorId of selectedGuarantorIds) {
      const guarantor = await db.getFirstAsync<{ id: number; group_id: number; status: string }>(
        'SELECT id, group_id, status FROM members WHERE id = ? LIMIT 1', guarantorId,
      );
      if (!guarantor || Number(guarantor.group_id) !== groupId || guarantor.status !== 'active') {
        throw new Error('Every guarantor must be an active member of the borrower’s VSLA group.');
      }
    }
  }
  if (input.requestedByMemberId != null) {
    const requester = await db.getFirstAsync<{ group_id: number; status: string; assigned_roles: string | null; is_super_user: number | null }>(
      'SELECT group_id, status, assigned_roles, is_super_user FROM members WHERE id = ? LIMIT 1', input.requestedByMemberId,
    );
    if (!requester || Number(requester.group_id) !== groupId || requester.status !== 'active') throw new Error('The person submitting the application must be an active member of this group.');
    if (input.requestedByMemberId !== memberId) {
      const roles = (requester.assigned_roles || '').split(',').map((role: string) => canonicalExecutivePost(role));
      if (!Number(requester.is_super_user) && !roles.some((role) => role && EXECUTIVE_POSTS.includes(role as (typeof EXECUTIVE_POSTS)[number]))) throw new Error('Only the borrower or an active group executive can submit this loan application.');
    }
  }
  const submittedInterestDates = Array.isArray(input.interestDates) ? input.interestDates : [];
  if (submittedInterestDates.length > 0) {
    if (submittedInterestDates.length !== repaymentPeriodCount) {
      throw new Error('The saved interest-date count must match the selected loan term.');
    }
    let previousDate = '';
    for (const item of submittedInterestDates) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(item.date) || Number.isNaN(new Date(`${item.date}T12:00:00`).getTime())) {
        throw new Error('One of the scheduled interest dates is invalid.');
      }
      if (previousDate && item.date <= previousDate) throw new Error('Interest dates must be in ascending order.');
      previousDate = item.date;
    }
  }

  const timestamp = now();
  const result = await db.runAsync(
    `INSERT INTO loan_applications (
      group_id, member_id, meeting_id, requested_amount, interest_method, interest_rate,
      repayment_period_count, repayment_period_unit, requested_due_date, requested_interest_day_offset,
      reason, status, requested_by_member_id, interest_calculator, interest_period,
      repayment_amount_mode, repayment_period_mode, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)`,
    groupId, memberId, meetingId, input.requestedAmount, interestMethod, interestRate,
    repaymentPeriodCount, repaymentPeriodUnit, input.requestedDueDate ?? null,
    requestedInterestDayOffset,
    normalizeText(input.reason), input.requestedByMemberId ?? null,
    interestCalculator, interestPeriod, repaymentAmountMode, repaymentPeriodMode, timestamp, timestamp,
  );
  if (selectedGuarantorIds) {
    for (const guarantorId of selectedGuarantorIds) {
      await db.runAsync(
        `INSERT INTO loan_guarantors (application_id, group_id, guarantor_member_id, guarantee_amount, signature_method, passcode_verified, signed_at, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'member_passcode', 0, NULL, 'active', ?, ?)`,
        result.lastInsertRowId, groupId, guarantorId, input.requestedAmount, timestamp, timestamp,
      );
    }
  }
  await addLoanAudit(db, groupId, null, input.requestedByMemberId ?? null, 'loan_application_created', {
    applicationId: result.lastInsertRowId, memberId, requestedAmount: input.requestedAmount,
    interestMethod, interestRate: input.interestRate,
    interestDayOffset: requestedInterestDayOffset,
    repaymentPeriodCount: input.repaymentPeriodCount, repaymentPeriodUnit: input.repaymentPeriodUnit,
    interestDates: submittedInterestDates.map((item) => item.date),
    guarantorMemberIds: selectedGuarantorIds ?? [],
    committeeApprovalRequired: Boolean(policy.require_committee_approval),
    guarantorRequired: Boolean(policy.require_guarantor),
  });
  for (let index = 0; index < submittedInterestDates.length; index += 1) {
    await db.runAsync(
      `INSERT INTO loan_interest_schedule_dates (application_id, loan_id, period_number, scheduled_date, created_at)
       VALUES (?, NULL, ?, ?, ?)`,
      result.lastInsertRowId, index + 1, submittedInterestDates[index].date, timestamp,
    );
  }
  return result.lastInsertRowId;
}

export async function getLoanApplication(applicationId: number): Promise<Record<string, unknown> | null> {
  const db = await getDatabase();
  return (await db.getFirstAsync<Record<string, unknown>>('SELECT * FROM loan_applications WHERE id = ? LIMIT 1', applicationId)) ?? null;
}

export async function getLoanApplicationGuarantors(applicationId: number): Promise<Array<Record<string, unknown>>> {
  const db = await getDatabase();
  return db.getAllAsync(`SELECT g.*, m.full_name, m.member_number FROM loan_guarantors g JOIN members m ON m.id = g.guarantor_member_id WHERE g.application_id = ? ORDER BY g.created_at`, applicationId);
}

export async function getLoanApplicationApprovals(applicationId: number): Promise<Array<Record<string, unknown>>> {
  const db = await getDatabase();
  return db.getAllAsync(`SELECT a.*, m.full_name, m.member_number FROM loan_committee_approvals a JOIN members m ON m.id = a.approver_member_id WHERE a.application_id = ? ORDER BY a.decided_at`, applicationId);
}

export async function refreshLoanApplicationDecision(applicationId: number): Promise<'pending' | 'approved' | 'rejected'> {
  const db = await getDatabase();
  const application = await db.getFirstAsync<{ id: number; group_id: number; member_id: number; status: string }>('SELECT id, group_id, member_id, status FROM loan_applications WHERE id = ? LIMIT 1', applicationId);
  if (!application) throw new Error('Loan application not found.');
  if (application.status !== 'pending') return application.status as 'approved' | 'rejected';
  const policy = await getLoanPolicySettings(application.group_id);
  const approvals = await db.getFirstAsync<{ count: number }>(`SELECT COUNT(*) AS count FROM loan_committee_approvals WHERE application_id = ? AND decision = 'approved' AND passcode_verified = 1`, applicationId);
  const rejected = await db.getFirstAsync<{ count: number }>(`SELECT COUNT(*) AS count FROM loan_committee_approvals WHERE application_id = ? AND decision = 'rejected' AND passcode_verified = 1`, applicationId);
  const guarantors = await db.getFirstAsync<{ total: number; verified: number }>(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN passcode_verified = 1 THEN 1 ELSE 0 END) AS verified
     FROM loan_guarantors WHERE application_id = ? AND status = 'active'`, applicationId,
  );
  const totalGuarantors = Number(guarantors?.total ?? 0);
  const verifiedGuarantors = Number(guarantors?.verified ?? 0);
  const borrowerSignature = await db.getFirstAsync<{ borrower_passcode_verified: number }>(
    'SELECT borrower_passcode_verified FROM loan_applications WHERE id = ? LIMIT 1', applicationId,
  );
  const borrowerSignatureMet = Number(borrowerSignature?.borrower_passcode_verified ?? 0) === 1;
  const guarantorRequirementsMet = totalGuarantors > 0
    ? verifiedGuarantors === totalGuarantors
    : !Number(policy.require_guarantor);
  let status: 'pending' | 'approved' | 'rejected' = 'pending';
  if (Number(rejected?.count ?? 0) > 0) status = 'rejected';
  else if (borrowerSignatureMet && (!Number(policy.require_committee_approval) || Number(approvals?.count ?? 0) >= Number(policy.minimum_committee_approvals)) && guarantorRequirementsMet) status = 'approved';
  if (status !== 'pending') {
    const timestamp = now();
    await db.runAsync('UPDATE loan_applications SET status = ?, reviewed_at = ?, updated_at = ? WHERE id = ? AND status = \'pending\'', status, timestamp, timestamp, applicationId);
    await addLoanAudit(db, application.group_id, null, null, 'loan_application_decided', { applicationId, status, approvals: Number(approvals?.count ?? 0), guarantors: totalGuarantors, verifiedGuarantors });
  }
  return status;
}

export async function getLoanContract(loanId: number): Promise<LoanContractRecord | null> {
  const db = await getDatabase();
  return (await db.getFirstAsync<LoanContractRecord>('SELECT * FROM loan_records WHERE id = ? LIMIT 1', loanId)) ?? null;
}

export async function getLoanRepaymentSchedule(loanId: number): Promise<Array<Record<string, unknown>>> {
  const db = await getDatabase();
  return db.getAllAsync(`SELECT * FROM loan_repayment_schedule WHERE loan_id = ? AND is_voided = 0 ORDER BY installment_number`, loanId);
}

export async function saveLoanBorrowerSignature(
  applicationId: number,
  borrowerMemberId: number,
  passcode: string,
): Promise<void> {
  const db = await getDatabase();
  const application = await db.getFirstAsync<{ id: number; group_id: number; member_id: number; status: string }>(
    'SELECT id, group_id, member_id, status FROM loan_applications WHERE id = ? LIMIT 1', applicationId,
  );
  if (!application) throw new Error('Loan application not found.');
  if (application.status !== 'pending') throw new Error('This loan application is no longer awaiting signatures.');
  if (borrowerMemberId !== application.member_id) throw new Error('Only the borrower can sign this loan agreement.');
  const verification = await verifyMemberPasscode(borrowerMemberId, application.group_id, passcode);
  if (!verification.success) throw new Error('Borrower passcode could not be verified.');
  const timestamp = now();
  await db.runAsync(
    `UPDATE loan_applications SET borrower_passcode_verified = 1, borrower_signed_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'`,
    timestamp, timestamp, applicationId,
  );
  await addLoanAudit(db, application.group_id, null, borrowerMemberId, 'borrower_signed_loan_agreement', { applicationId, signatureMethod: 'member_passcode' });
  await refreshLoanApplicationDecision(applicationId);
}

export async function saveLoanGuarantorSignature(
  applicationId: number,
  guarantorMemberId: number,
  guaranteeAmount: number,
  passcode: string,
): Promise<number> {
  const db = await getDatabase();
  const application = await db.getFirstAsync<{ id: number; group_id: number; member_id: number; status: string }>(
    'SELECT id, group_id, member_id, status FROM loan_applications WHERE id = ? LIMIT 1', applicationId,
  );
  if (!application) throw new Error('Loan application not found.');
  if (application.status !== 'pending') {
    const alreadySigned = await db.getFirstAsync<{ passcode_verified: number }>(
      `SELECT passcode_verified FROM loan_guarantors WHERE application_id = ? AND guarantor_member_id = ? AND status = 'active' LIMIT 1`, applicationId, guarantorMemberId,
    );
    if (Number(alreadySigned?.passcode_verified ?? 0) === 1) return 0;
    throw new Error('This loan application is no longer awaiting guarantor signatures.');
  }
  if (guarantorMemberId === application.member_id) throw new Error('The borrower cannot guarantee their own loan.');
  if (!Number.isFinite(guaranteeAmount) || guaranteeAmount <= 0) throw new Error('Guarantee amount must be greater than zero.');
  const guarantor = await db.getFirstAsync<{ id: number; group_id: number; status: string }>(
    'SELECT id, group_id, status FROM members WHERE id = ? LIMIT 1', guarantorMemberId,
  );
  if (!guarantor || Number(guarantor.group_id) !== application.group_id || guarantor.status !== 'active') throw new Error('Choose an active guarantor from the same group.');
  const existing = await db.getFirstAsync<{ id: number; status: string }>(
    'SELECT id, status FROM loan_guarantors WHERE application_id = ? AND guarantor_member_id = ? LIMIT 1', applicationId, guarantorMemberId,
  );
  const selectedCount = await db.getFirstAsync<{ count: number }>(
    `SELECT COUNT(*) AS count FROM loan_guarantors WHERE application_id = ? AND status = 'active'`, applicationId,
  );
  if (Number(selectedCount?.count ?? 0) > 0 && !existing) {
    throw new Error('Only the guarantors selected for this loan may sign it.');
  }
  if (existing && existing.status !== 'active') throw new Error('This guarantor is no longer selected for this loan.');
  const verification = await verifyMemberPasscode(guarantorMemberId, application.group_id, passcode);
  if (!verification.success) throw new Error('Guarantor passcode could not be verified. Ask the guarantor to check their passcode.');

  const timestamp = now();
  if (existing) {
    await db.runAsync(
      `UPDATE loan_guarantors SET guarantee_amount = ?, passcode_verified = 1, signed_at = ?, status = 'active', updated_at = ? WHERE id = ?`,
      guaranteeAmount, timestamp, timestamp, existing.id,
    );
    await addLoanAudit(db, application.group_id, null, guarantorMemberId, 'guarantor_signature_updated', { applicationId, guarantorMemberId, guaranteeAmount });
    await refreshLoanApplicationDecision(applicationId);
    return existing.id;
  }
  const result = await db.runAsync(
    `INSERT INTO loan_guarantors (application_id, group_id, guarantor_member_id, guarantee_amount, signature_method, passcode_verified, signed_at, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'member_passcode', 1, ?, 'active', ?, ?)`,
    applicationId, application.group_id, guarantorMemberId, guaranteeAmount, timestamp, timestamp, timestamp,
  );
  await addLoanAudit(db, application.group_id, null, guarantorMemberId, 'guarantor_signed', { applicationId, guarantorMemberId, guaranteeAmount, signatureMethod: 'member_passcode' });
  await refreshLoanApplicationDecision(applicationId);
  return result.lastInsertRowId;
}

export async function replaceLoanApplicationGuarantor(
  applicationId: number,
  oldGuarantorMemberId: number,
  newGuarantorMemberId: number,
): Promise<void> {
  const db = await getDatabase();
  if (oldGuarantorMemberId === newGuarantorMemberId) throw new Error('Choose a different replacement guarantor.');
  const application = await db.getFirstAsync<{ id: number; group_id: number; member_id: number; status: string }>(
    'SELECT id, group_id, member_id, status FROM loan_applications WHERE id = ? LIMIT 1', applicationId,
  );
  if (!application) throw new Error('Loan application not found.');
  if (application.status !== 'pending') throw new Error('Only a pending loan application can have a guarantor replaced.');
  if (newGuarantorMemberId === application.member_id) throw new Error('The borrower cannot guarantee their own loan.');
  const oldGuarantor = await db.getFirstAsync<{ id: number; guarantee_amount: number; passcode_verified: number; status: string }>(
    `SELECT id, guarantee_amount, passcode_verified, status FROM loan_guarantors WHERE application_id = ? AND guarantor_member_id = ? LIMIT 1`,
    applicationId, oldGuarantorMemberId,
  );
  if (!oldGuarantor || oldGuarantor.status !== 'active') throw new Error('The selected guarantor is no longer active on this application.');
  if (Number(oldGuarantor.passcode_verified) === 1) throw new Error('A guarantor who has already signed cannot be replaced.');
  const replacement = await db.getFirstAsync<{ id: number; group_id: number; status: string }>(
    'SELECT id, group_id, status FROM members WHERE id = ? LIMIT 1', newGuarantorMemberId,
  );
  if (!replacement || Number(replacement.group_id) !== Number(application.group_id) || replacement.status !== 'active') {
    throw new Error('Choose an active member from the same VSLA group.');
  }
  const alreadySelected = await db.getFirstAsync<{ id: number }>(
    `SELECT id FROM loan_guarantors WHERE application_id = ? AND guarantor_member_id = ? AND status = 'active' LIMIT 1`,
    applicationId, newGuarantorMemberId,
  );
  if (alreadySelected) throw new Error('This member is already selected as a guarantor.');
  const timestamp = now();
  await db.runAsync(
    `UPDATE loan_guarantors SET status = 'released', updated_at = ? WHERE id = ? AND passcode_verified = 0`,
    timestamp, oldGuarantor.id,
  );
  await db.runAsync(
    `INSERT INTO loan_guarantors (application_id, group_id, guarantor_member_id, guarantee_amount, signature_method, passcode_verified, signed_at, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'member_passcode', 0, NULL, 'active', ?, ?)`,
    applicationId, application.group_id, newGuarantorMemberId, Number(oldGuarantor.guarantee_amount), timestamp, timestamp,
  );
  await addLoanAudit(db, application.group_id, null, newGuarantorMemberId, 'loan_guarantor_replaced', {
    applicationId, replacedMemberId: oldGuarantorMemberId, replacementMemberId: newGuarantorMemberId,
  });
  await refreshLoanApplicationDecision(applicationId);
}

export async function assignLoanCommitteeMember(
  groupId: number,
  chairpersonMemberId: number,
  passcode: string,
  targetMemberId: number,
  assigned: boolean,
): Promise<void> {
  const db = await getDatabase();
  const verification = await verifyMemberPasscode(chairpersonMemberId, groupId, passcode);
  if (!verification.success) throw new Error('Chairperson passcode could not be verified.');
  const chair = await db.getFirstAsync<{ assigned_roles: string | null; is_super_user: number | null; status: string }>(
    'SELECT assigned_roles, is_super_user, status FROM members WHERE id = ? AND group_id = ? LIMIT 1', chairpersonMemberId, groupId,
  );
  const roles = (chair?.assigned_roles || '').split(',').map((value: string) => value.trim().toLowerCase());
  if (!chair || chair.status !== 'active' || (!Number(chair.is_super_user) && !roles.includes('chairperson'))) throw new Error('Only the assigned Chairperson can manage the loan committee.');
  const target = await db.getFirstAsync<{ group_id: number; status: string }>('SELECT group_id, status FROM members WHERE id = ? LIMIT 1', targetMemberId);
  if (!target || Number(target.group_id) !== groupId || target.status !== 'active') throw new Error('Loan committee members must be active members of this group.');
  const timestamp = now();
  if (assigned) {
    await db.runAsync(
      `INSERT INTO loan_committee_members (group_id, member_id, assigned_by_member_id, status, assigned_at, updated_at)
       VALUES (?, ?, ?, 'active', ?, ?)
       ON CONFLICT(group_id, member_id) DO UPDATE SET status = 'active', assigned_by_member_id = excluded.assigned_by_member_id, assigned_at = excluded.assigned_at, updated_at = excluded.updated_at`,
      groupId, targetMemberId, chairpersonMemberId, timestamp, timestamp,
    );
  } else {
    await db.runAsync("UPDATE loan_committee_members SET status = 'inactive', updated_at = ? WHERE group_id = ? AND member_id = ?", timestamp, groupId, targetMemberId);
  }
  await addLoanAudit(db, groupId, null, chairpersonMemberId, assigned ? 'loan_committee_member_assigned' : 'loan_committee_member_removed', { targetMemberId });
}

export async function getLoanCommitteeMembers(groupId: number): Promise<Array<Record<string, unknown>>> {
  const db = await getDatabase();
  return db.getAllAsync(
    `SELECT cm.*, m.full_name, m.member_number FROM loan_committee_members cm
     JOIN members m ON m.id = cm.member_id
     WHERE cm.group_id = ? AND cm.status = 'active' AND m.status = 'active'
     ORDER BY m.full_name COLLATE NOCASE`, groupId,
  );
}

export async function recordLoanCommitteeDecision(
  applicationId: number,
  approverMemberId: number,
  decision: 'approved' | 'rejected',
  passcode: string,
  note = '',
): Promise<number> {
  const db = await getDatabase();
  const application = await db.getFirstAsync<{ id: number; group_id: number; member_id: number; status: string }>(
    'SELECT id, group_id, member_id, status FROM loan_applications WHERE id = ? LIMIT 1', applicationId,
  );
  if (!application) throw new Error('Loan application not found.');
  if (application.status !== 'pending') throw new Error('Only pending loan applications can receive committee decisions.');
  if (approverMemberId === application.member_id) throw new Error('The borrower cannot approve their own loan.');
  if (!['approved', 'rejected'].includes(decision)) throw new Error('Choose approve or reject.');
  const committeeMember = await db.getFirstAsync<{ id: number }>(
    `SELECT id FROM loan_committee_members WHERE group_id = ? AND member_id = ? AND status = 'active' LIMIT 1`,
    application.group_id, approverMemberId,
  );
  if (!committeeMember) throw new Error('Only a currently assigned loan committee member can approve or reject this application.');
  const verification = await verifyMemberPasscode(approverMemberId, application.group_id, passcode);
  if (!verification.success) throw new Error('Approver passcode could not be verified.');
  const member = await db.getFirstAsync<{ status: string; group_id: number }>('SELECT status, group_id FROM members WHERE id = ? LIMIT 1', approverMemberId);
  if (!member || Number(member.group_id) !== application.group_id || member.status !== 'active') throw new Error('Approver must be an active member of the same group.');
  const timestamp = now();
  const existing = await db.getFirstAsync<{ id: number }>('SELECT id FROM loan_committee_approvals WHERE application_id = ? AND approver_member_id = ? LIMIT 1', applicationId, approverMemberId);
  if (existing) {
    await db.runAsync('UPDATE loan_committee_approvals SET decision = ?, note = ?, passcode_verified = 1, decided_at = ? WHERE id = ?', decision, normalizeText(note), timestamp, existing.id);
    await addLoanAudit(db, application.group_id, null, approverMemberId, 'committee_decision_updated', { applicationId, decision, note: normalizeText(note) });
    await refreshLoanApplicationDecision(applicationId);
    return existing.id;
  }
  const result = await db.runAsync(
    `INSERT INTO loan_committee_approvals (application_id, group_id, approver_member_id, decision, note, passcode_verified, decided_at)
     VALUES (?, ?, ?, ?, ?, 1, ?)`,
    applicationId, application.group_id, approverMemberId, decision, normalizeText(note), timestamp,
  );
  await addLoanAudit(db, application.group_id, null, approverMemberId, 'committee_decision_recorded', { applicationId, decision, note: normalizeText(note) });
  await refreshLoanApplicationDecision(applicationId);
  return result.lastInsertRowId;
}

export async function createLoanDeductionRequest(
  loanId: number,
  sourceType: 'member_savings' | 'guarantor',
  sourceMemberId: number,
  amount: number,
  requestedByMemberId: number,
  reason: string,
): Promise<number> {
  const db = await getDatabase();
  const loan = await getLoanContract(loanId);
  if (!loan) throw new Error('Loan contract not found.');
  if (!['member_savings', 'guarantor'].includes(sourceType)) throw new Error('Invalid loan deduction source.');
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('Deduction amount must be greater than zero.');
  const policy = await getLoanPolicySettings(loan.group_id);
  if (sourceType === 'member_savings' && !Number(policy.allow_member_savings_deduction)) throw new Error('This group has not enabled deductions from member savings.');
  if (sourceType === 'guarantor' && !Number(policy.allow_guarantor_deduction)) throw new Error('This group has not enabled guarantor deductions.');
  const requester = await db.getFirstAsync<{ group_id: number; status: string }>('SELECT group_id, status FROM members WHERE id = ? LIMIT 1', requestedByMemberId);
  if (!requester || Number(requester.group_id) !== loan.group_id || requester.status !== 'active') throw new Error('The person requesting the deduction must be an active member of this group.');
  const source = await db.getFirstAsync<{ group_id: number; status: string }>('SELECT group_id, status FROM members WHERE id = ? LIMIT 1', sourceMemberId);
  if (!source || Number(source.group_id) !== loan.group_id || source.status !== 'active') throw new Error('Deduction source must be an active member of the same group.');
  if (sourceType === 'member_savings' && sourceMemberId !== loan.member_id) throw new Error('Savings deductions can only be requested from the borrower unless a separate guarantor recovery is authorized.');
  if (sourceType === 'guarantor') {
    const guarantor = await db.getFirstAsync<{ id: number; guarantee_amount: number }>(
      `SELECT g.id, g.guarantee_amount FROM loan_guarantors g
       JOIN loan_records lr ON lr.application_id = g.application_id
       WHERE lr.id = ? AND g.guarantor_member_id = ? AND g.status = 'active' AND g.passcode_verified = 1 LIMIT 1`,
      loanId, sourceMemberId,
    );
    if (!guarantor) throw new Error('A verified active guarantor signature is required before requesting a guarantor deduction.');
    if (amount > Number(guarantor.guarantee_amount)) throw new Error('The requested deduction exceeds this guarantor’s signed guarantee amount.');
  }
  const timestamp = now();
  const result = await db.runAsync(
    `INSERT INTO loan_deductions (loan_id, group_id, source_type, source_member_id, amount, status, reason, requested_by_member_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
    loanId, loan.group_id, sourceType, sourceMemberId, amount, normalizeText(reason), requestedByMemberId, timestamp, timestamp,
  );
  await addLoanAudit(db, loan.group_id, loanId, requestedByMemberId, 'loan_deduction_requested', { sourceType, sourceMemberId, amount, reason: normalizeText(reason) });
  return result.lastInsertRowId;
}

export async function setChairpersonEmergencyLoanFreeze(
  groupId: number,
  chairpersonMemberId: number,
  passcode: string,
  reason: string,
  memberId: number | null = null,
): Promise<number> {
  const db = await getDatabase();
  if (!reason.trim()) throw new Error('A reason is required for an emergency loan freeze.');
  const verification = await verifyMemberPasscode(chairpersonMemberId, groupId, passcode);
  if (!verification.success) throw new Error('Chairperson passcode could not be verified.');
  const chair = await db.getFirstAsync<{ assigned_roles: string | null; is_super_user: number | null; status: string }>(
    'SELECT assigned_roles, is_super_user, status FROM members WHERE id = ? AND group_id = ? LIMIT 1', chairpersonMemberId, groupId,
  );
  const roles = (chair?.assigned_roles || '').split(',').map((value) => value.trim().toLowerCase());
  if (!chair || chair.status !== 'active' || (!Number(chair.is_super_user) && !roles.includes('chairperson'))) throw new Error('Only the assigned Chairperson can authorize an emergency loan freeze.');
  if (memberId !== null) {
    const target = await db.getFirstAsync<{ group_id: number; status: string }>('SELECT group_id, status FROM members WHERE id = ? LIMIT 1', memberId);
    if (!target || Number(target.group_id) !== groupId || target.status !== 'active') throw new Error('Choose an active member from this group for an individual freeze.');
  }
  const timestamp = now();
  const result = await db.runAsync(
    `INSERT INTO loan_emergency_freezes (group_id, member_id, reason, authorized_by_member_id, authorized_at, status, created_at)
     VALUES (?, ?, ?, ?, ?, 'active', ?)`,
    groupId, memberId, normalizeText(reason), chairpersonMemberId, timestamp, timestamp,
  );
  await addLoanAudit(db, groupId, null, chairpersonMemberId, 'emergency_loan_freeze_started', { memberId, reason: normalizeText(reason) });
  return result.lastInsertRowId;
}

export async function endChairpersonEmergencyLoanFreeze(
  freezeId: number,
  chairpersonMemberId: number,
  passcode: string,
  reason: string,
): Promise<void> {
  const db = await getDatabase();
  const freeze = await db.getFirstAsync<{ id: number; group_id: number; status: string }>('SELECT id, group_id, status FROM loan_emergency_freezes WHERE id = ? LIMIT 1', freezeId);
  if (!freeze || freeze.status !== 'active') throw new Error('No active emergency loan freeze was found.');
  if (!reason.trim()) throw new Error('A reason is required to end the freeze.');
  const verification = await verifyMemberPasscode(chairpersonMemberId, freeze.group_id, passcode);
  if (!verification.success) throw new Error('Chairperson passcode could not be verified.');
  const chair = await db.getFirstAsync<{ assigned_roles: string | null; is_super_user: number | null; status: string }>('SELECT assigned_roles, is_super_user, status FROM members WHERE id = ? AND group_id = ? LIMIT 1', chairpersonMemberId, freeze.group_id);
  const roles = (chair?.assigned_roles || '').split(',').map((value) => value.trim().toLowerCase());
  if (!chair || chair.status !== 'active' || (!Number(chair.is_super_user) && !roles.includes('chairperson'))) throw new Error('Only the assigned Chairperson can end an emergency loan freeze.');
  const timestamp = now();
  await db.runAsync('UPDATE loan_emergency_freezes SET status = \'ended\', ended_by_member_id = ?, ended_at = ?, end_reason = ? WHERE id = ? AND status = \'active\'', chairpersonMemberId, timestamp, normalizeText(reason), freezeId);
  await addLoanAudit(db, freeze.group_id, null, chairpersonMemberId, 'emergency_loan_freeze_ended', { freezeId, reason: normalizeText(reason) });
}

export async function getActiveLoanFreezes(groupId: number): Promise<Array<Record<string, unknown>>> {
  const db = await getDatabase();
  return db.getAllAsync(
    `SELECT f.*, target.full_name AS target_member_name, chair.full_name AS chairperson_name
     FROM loan_emergency_freezes f
     LEFT JOIN members target ON target.id = f.member_id
     JOIN members chair ON chair.id = f.authorized_by_member_id
     WHERE f.group_id = ? AND f.status = 'active' ORDER BY f.authorized_at DESC`, groupId,
  );
}

export async function isLoanDisbursementFrozen(groupId: number, memberId?: number): Promise<boolean> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<{ id: number }>(
    `SELECT id FROM loan_emergency_freezes
     WHERE group_id = ? AND status = 'active'
       AND (member_id IS NULL OR member_id = ?)
     LIMIT 1`, groupId, memberId ?? -1,
  );
  return Boolean(row);
}

/**
 * One-time, idempotent migration for repayment transactions created before
 * principal/interest components were stored on each ledger row. It replays
 * repayments in chronological order against the original installment schedule
 * (interest first, then principal), and uses legacy loan interest records only
 * for amounts not represented by a schedule.
 */
async function migrateHistoricalLoanRepaymentSplits(db: SQLite.SQLiteDatabase): Promise<void> {
  db = unguarded(db); // housekeeping: also runs while read-only
  const groups = await db.getAllAsync<{ id: number }>(
    `SELECT id FROM groups WHERE loan_repayment_split_migrated_at IS NULL ORDER BY id`,
  );
  for (const group of groups) {
    await db.execAsync('BEGIN TRANSACTION;');
    try {
      const members = await db.getAllAsync<{ member_id: number }>(
        `SELECT DISTINCT member_id FROM financial_transactions
         WHERE group_id = ? AND account_type = 'loan_repayment'
           AND transaction_type = 'loan_repayment' AND reversed = 0
           AND member_id IS NOT NULL ORDER BY member_id`, group.id,
      );
      for (const member of members) {
        const memberId = Number(member.member_id);
        const schedule = await db.getAllAsync<{
          id: number; issue_date: string; due_date: string;
          interest_due: number; principal_due: number;
        }>(
          `SELECT s.id, lr.issue_date, s.due_date, s.interest_due, s.principal_due
           FROM loan_repayment_schedule s
           JOIN loan_records lr ON lr.id = s.loan_id
           JOIN financial_transactions disbursement ON disbursement.id = lr.disbursement_transaction_id
           WHERE lr.group_id = ? AND lr.member_id = ? AND lr.status <> 'cancelled'
             AND disbursement.reversed = 0 AND s.is_voided = 0
           ORDER BY lr.issue_date ASC, s.due_date ASC, s.installment_number ASC, s.id ASC`,
          group.id, memberId,
        );
        const scheduleInterest = schedule.reduce((sum, row) => sum + Math.max(0, Number(row.interest_due) || 0), 0);
        const schedulePrincipal = schedule.reduce((sum, row) => sum + Math.max(0, Number(row.principal_due) || 0), 0);

        const totalInterestRow = await db.getFirstAsync<{ total: number }>(
          `SELECT
             COALESCE((SELECT SUM(lic.interest_amount) FROM loan_interest_charges lic
               WHERE lic.group_id = ? AND lic.member_id = ? AND lic.is_voided = 0), 0)
             + COALESCE((SELECT SUM(lr.total_interest) FROM loan_records lr
               JOIN financial_transactions d ON d.id = lr.disbursement_transaction_id
               WHERE lr.group_id = ? AND lr.member_id = ? AND lr.status <> 'cancelled' AND d.reversed = 0), 0)
             + COALESCE((SELECT SUM(mlic.interest_amount) FROM meeting_loan_interest_charges mlic
               WHERE mlic.group_id = ? AND mlic.member_id = ? AND mlic.is_voided = 0), 0)
             + COALESCE((SELECT SUM(hi.historical_interest) FROM historical_transaction_imports hi
               WHERE hi.group_id = ? AND hi.member_id = ? AND hi.historical_type = 'loan_disbursement'
                 AND COALESCE(hi.is_deleted, 0) = 0), 0) AS total`,
          group.id, memberId, group.id, memberId, group.id, memberId, group.id, memberId,
        );
        const issuedRow = await db.getFirstAsync<{ total: number }>(
          `SELECT COALESCE(SUM(ABS(amount)), 0) AS total FROM financial_transactions
           WHERE group_id = ? AND member_id = ? AND account_type = 'loan_fund'
             AND transaction_type = 'loan_issued' AND reversed = 0`, group.id, memberId,
        );
        const openingRow = await db.getFirstAsync<{ total: number }>(
          `SELECT COALESCE(opening_loan_balance, 0) AS total FROM member_opening_balances
           WHERE group_id = ? AND member_id = ? LIMIT 1`, group.id, memberId,
        );
        const legacyInterest = Math.max(0, (Number(totalInterestRow?.total) || 0) - scheduleInterest);
        const legacyPrincipal = Math.max(0, (Number(issuedRow?.total) || 0) + (Number(openingRow?.total) || 0) - schedulePrincipal);
        let remainingLegacyInterest = legacyInterest;
        let remainingLegacyPrincipal = legacyPrincipal;
        const remainingSchedule = schedule.map(row => ({
          id: Number(row.id),
          issueDate: String(row.issue_date || '').slice(0, 10),
          interest: Math.max(0, Number(row.interest_due) || 0),
          principal: Math.max(0, Number(row.principal_due) || 0),
        }));
        const repayments = await db.getAllAsync<{ id: number; amount: number; created_at: string }>(
          `SELECT id, amount, created_at FROM financial_transactions
           WHERE group_id = ? AND member_id = ? AND account_type = 'loan_repayment'
             AND transaction_type = 'loan_repayment' AND reversed = 0
           ORDER BY created_at ASC, id ASC`, group.id, memberId,
        );
        for (const repayment of repayments) {
          let remaining = Math.max(0, Number(repayment.amount) || 0);
          let interestPaid = 0;
          let principalPaid = 0;
          const paymentDate = String(repayment.created_at || '').slice(0, 10);
          for (const item of remainingSchedule) {
            if (remaining <= 0.000001) break;
            if (item.issueDate && paymentDate && item.issueDate > paymentDate) continue;
            const interestPart = Math.min(remaining, item.interest);
            item.interest -= interestPart;
            remaining -= interestPart;
            interestPaid += interestPart;
            const principalPart = Math.min(remaining, item.principal);
            item.principal -= principalPart;
            remaining -= principalPart;
            principalPaid += principalPart;
          }
          if (remaining > 0.000001) {
            const legacyInterestPart = Math.min(remaining, remainingLegacyInterest);
            remainingLegacyInterest -= legacyInterestPart;
            remaining -= legacyInterestPart;
            interestPaid += legacyInterestPart;
            const legacyPrincipalPart = Math.min(remaining, remainingLegacyPrincipal);
            remainingLegacyPrincipal -= legacyPrincipalPart;
            remaining -= legacyPrincipalPart;
            principalPaid += legacyPrincipalPart;
          }
          // A repayment can include a small legacy overpayment/rounding residue.
          // Preserve the ledger total and classify any such residue as principal,
          // never as unverified profit.
          if (remaining > 0.000001) principalPaid += remaining;
          await db.runAsync(
            `UPDATE financial_transactions SET repayment_principal = ?, repayment_interest = ? WHERE id = ?`,
            principalPaid, interestPaid, repayment.id,
          );
        }
      }
      // Unassigned group-level repayments cannot be attributed to a member's
      // loan interest; retain them as principal rather than inventing profit.
      await db.runAsync(
        `UPDATE financial_transactions
         SET repayment_principal = amount, repayment_interest = 0
         WHERE group_id = ? AND account_type = 'loan_repayment'
           AND transaction_type = 'loan_repayment' AND reversed = 0 AND member_id IS NULL`,
        group.id,
      );
      await db.runAsync(
        `UPDATE groups SET loan_repayment_split_migrated_at = ? WHERE id = ?`, now(), group.id,
      );
      await db.execAsync('COMMIT;');
    } catch (error) {
      await db.execAsync('ROLLBACK;');
      throw error;
    }
  }
}

export async function recordLoanRepayment(
  groupId: number,
  memberId: number,
  amount: number,
  meetingId: number | null = null,
  reason = 'Loan repayment',
  // Set only by the share-out payment, which runs its own transaction and
  // deducts whatever is owed, not a fixed instalment.
  forShareOut = false,
): Promise<number> {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Loan repayment amount must be a number greater than zero.');
  }

  const db = await getDatabase();
  if (!normalizeText(reason)) throw new Error('A reason is required for every financial transaction.');
  await migrateHistoricalLoanRepaymentSplits(db);
  await ensureFinancialAccountsForGroup(db, groupId);
  const timestamp = now();
  if (!forShareOut) await db.execAsync('BEGIN TRANSACTION;');
  try {
    // Re-check the current balance inside the transaction to reduce the risk
    // of recording a payment against a stale screen balance.
    const loan = await getMemberLoanBalance(groupId, memberId);
    if (loan.balance <= 0) {
      throw new Error('This member has no outstanding loan. Loan repayment cannot be recorded.');
    }
    if (amount > loan.balance + 0.000001) {
      throw new Error(
        `Loan repayment cannot exceed the member's outstanding loan balance of ${loan.balance.toLocaleString()}.`,
      );
    }

    const nextInstallment = await db.getFirstAsync<{
      principal_due: number; principal_paid: number; interest_due: number; interest_paid: number;
      repayment_amount_mode: LoanRepaymentAmountMode | null;
    }>(
      `SELECT s.principal_due, s.principal_paid, s.interest_due, s.interest_paid,
              lr.repayment_amount_mode
       FROM loan_repayment_schedule s
       JOIN loan_records lr ON lr.id = s.loan_id
       WHERE lr.group_id = ? AND lr.member_id = ? AND lr.status = 'active' AND s.is_voided = 0
         AND (s.principal_paid + 0.000001 < s.principal_due OR s.interest_paid + 0.000001 < s.interest_due)
       ORDER BY s.due_date ASC, lr.issue_date ASC, s.installment_number ASC
       LIMIT 1`,
      groupId, memberId,
    );
    // A loan keeps the repayment rule saved when it was disbursed, even if
    // the administrator later changes Setup Rules for future loans.
    if (!forShareOut && nextInstallment?.repayment_amount_mode === 'fixed') {
      const installmentOutstanding = Math.max(0,
        Number(nextInstallment.principal_due) - Number(nextInstallment.principal_paid) +
        Number(nextInstallment.interest_due) - Number(nextInstallment.interest_paid));
      const requiredPayment = Math.min(installmentOutstanding, loan.balance);
      if (Math.abs(amount - requiredPayment) > 0.01) {
        throw new Error(`This loan requires a fixed instalment of ${requiredPayment.toLocaleString()}. Enter that amount to record the repayment.`);
      }
    }

    const result = await db.runAsync(
      `INSERT INTO financial_transactions (
        group_id, account_type, amount, reason, member_id, meeting_id,
        transaction_type, reversed_transaction_id, reversed, created_at,
        repayment_principal, repayment_interest
      ) VALUES (?, 'loan_repayment', ?, ?, ?, ?, 'loan_repayment', NULL, 0, ?, 0, 0)`,
      groupId, amount, normalizeText(reason), memberId, meetingId, timestamp,
    );
    const transactionId = result.lastInsertRowId;
    await db.runAsync(
      `UPDATE financial_accounts SET balance = balance + ?, updated_at = ?
       WHERE group_id = ? AND account_type = 'loan_repayment'`,
      amount, timestamp, groupId,
    );
    await addPassbookEntry(db, groupId, memberId, meetingId, transactionId, 'loan_repayment', amount, reason, timestamp);

    // Apply the payment to the oldest scheduled installments first, interest then principal.
    let remainingPayment = amount;
    let repaymentInterest = 0;
    let repaymentPrincipal = 0;
    const installments = await db.getAllAsync<{
      id: number; loan_id: number; interest_due: number; interest_paid: number;
      principal_due: number; principal_paid: number; due_date: string; installment_number: number;
    }>(
      `SELECT s.id, s.loan_id, s.interest_due, s.interest_paid, s.principal_due, s.principal_paid, s.due_date, s.installment_number
       FROM loan_repayment_schedule s
       JOIN loan_records lr ON lr.id = s.loan_id
       WHERE lr.group_id = ? AND lr.member_id = ? AND lr.status = 'active' AND s.is_voided = 0
         AND (s.interest_paid < s.interest_due OR s.principal_paid < s.principal_due)
       ORDER BY s.due_date ASC, lr.issue_date ASC, s.installment_number ASC`,
      groupId, memberId,
    );
    const affectedLoanIds = new Set<number>();
    for (const installment of installments) {
      if (remainingPayment <= 0) break;
      let interestPaid = Number(installment.interest_paid) || 0;
      let principalPaid = Number(installment.principal_paid) || 0;
      const interestOutstanding = Math.max(0, Number(installment.interest_due) - interestPaid);
      const interestPayment = Math.min(remainingPayment, interestOutstanding);
      interestPaid += interestPayment;
      repaymentInterest += interestPayment;
      remainingPayment -= interestPayment;
      const principalOutstanding = Math.max(0, Number(installment.principal_due) - principalPaid);
      const principalPayment = Math.min(remainingPayment, principalOutstanding);
      principalPaid += principalPayment;
      repaymentPrincipal += principalPayment;
      remainingPayment -= principalPayment;
      const fullyPaid = interestPaid + 0.000001 >= Number(installment.interest_due)
        && principalPaid + 0.000001 >= Number(installment.principal_due);
      const partiallyPaid = interestPaid > 0 || principalPaid > 0;
      await db.runAsync(
        `UPDATE loan_repayment_schedule SET interest_paid = ?, principal_paid = ?, status = ?, updated_at = ? WHERE id = ?`,
        interestPaid, principalPaid, fullyPaid ? 'paid' : partiallyPaid ? 'partial' : 'pending', timestamp, installment.id,
      );
      affectedLoanIds.add(Number(installment.loan_id));
    }
    for (const loanId of affectedLoanIds) {
      const unpaid = await db.getFirstAsync<{ count: number }>(
        `SELECT COUNT(*) AS count FROM loan_repayment_schedule
         WHERE loan_id = ? AND is_voided = 0 AND (interest_paid + 0.000001 < interest_due OR principal_paid + 0.000001 < principal_due)`, loanId,
      );
      if (Number(unpaid?.count ?? 0) === 0) {
        await db.runAsync(`UPDATE loan_records SET status = 'paid', updated_at = ? WHERE id = ? AND status IN ('active', 'frozen')`, timestamp, loanId);
      }
    }
    if (remainingPayment > 0.000001) {
      const previouslyCollected = await db.getFirstAsync<{ total: number }>(
        `SELECT COALESCE(SUM(repayment_interest), 0) AS total FROM financial_transactions
         WHERE group_id = ? AND member_id = ? AND account_type = 'loan_repayment'
           AND transaction_type = 'loan_repayment' AND reversed = 0 AND id <> ?`,
        groupId, memberId, transactionId,
      );
      const interestStillOwed = Math.max(0, Number(loan.interest || 0) - Number(previouslyCollected?.total || 0) - repaymentInterest);
      const interestPart = Math.min(remainingPayment, interestStillOwed);
      repaymentInterest += interestPart;
      remainingPayment -= interestPart;
      repaymentPrincipal += remainingPayment;
      remainingPayment = 0;
    }
    await db.runAsync(
      `UPDATE financial_transactions SET repayment_principal = ?, repayment_interest = ? WHERE id = ?`,
      repaymentPrincipal, repaymentInterest, transactionId,
    );
    await db.runAsync("UPDATE groups SET status = 'active', last_activity_at = ? WHERE id = ?", timestamp, groupId);
    if (!forShareOut) await db.execAsync('COMMIT;');
    return transactionId;
  } catch (error) {
    if (!forShareOut) await db.execAsync('ROLLBACK;');
    throw error;
  }
}

/**
 * Returns the final repayment due date for a member's current active/frozen
 * loan contract. Legacy loans without a loan_records entry return null.
 */
/**
 * Returns the issue date of the member's most recent loan.
 * Uses the loan contract first, then imported historical disbursements,
 * and finally the original ledger transaction timestamp for legacy loans.
 */
export async function getMemberLoanIssueDate(
  groupId: number,
  memberId: number,
): Promise<string | null> {
  const db = await getDatabase();

  const contract = await db.getFirstAsync<{ issue_date: string | null }>(
    `SELECT issue_date
     FROM loan_records
     WHERE group_id = ? AND member_id = ?
       AND status IN ('active', 'frozen', 'paid')
     ORDER BY issue_date DESC, id DESC
     LIMIT 1`,
    groupId,
    memberId,
  );
  if (contract?.issue_date) return dateOnly(contract.issue_date) ?? contract.issue_date;

  const historical = await db.getFirstAsync<{ transaction_date: string | null }>(
    `SELECT transaction_date
     FROM historical_transaction_imports
     WHERE group_id = ? AND member_id = ?
       AND historical_type = 'loan_disbursement'
       AND COALESCE(is_deleted, 0) = 0
     ORDER BY transaction_date DESC, id DESC
     LIMIT 1`,
    groupId,
    memberId,
  );
  if (historical?.transaction_date) return dateOnly(historical.transaction_date) ?? historical.transaction_date;

  const ledger = await db.getFirstAsync<{ created_at: string | null }>(
    `SELECT created_at
     FROM financial_transactions
     WHERE group_id = ? AND member_id = ?
       AND transaction_type = 'loan_issued'
       AND reversed = 0
     ORDER BY created_at DESC, id DESC
     LIMIT 1`,
    groupId,
    memberId,
  );
  if (!ledger?.created_at) return null;
  return dateOnly(ledger.created_at) ?? ledger.created_at;
}

/** Returns every non-reversed loan disbursed during the selected meeting. */
export async function getMeetingLoanDisbursements(
  groupId: number,
  meetingId: number,
): Promise<Array<{
  member_id: number;
  member_number: string;
  full_name: string;
  principal_amount: number;
  due_date: string;
  issue_date: string;
}>> {
  const db = await getDatabase();
  return db.getAllAsync<{
    member_id: number;
    member_number: string;
    full_name: string;
    principal_amount: number;
    due_date: string;
    issue_date: string;
  }>(
    `SELECT
       lr.member_id,
       m.member_number,
       m.full_name,
       lr.principal_amount,
       lr.due_date,
       substr(lr.issue_date, 1, 10) AS issue_date
     FROM loan_records lr
     INNER JOIN members m
       ON m.id = lr.member_id AND m.group_id = lr.group_id
     INNER JOIN financial_transactions ft
       ON ft.id = lr.disbursement_transaction_id AND ft.group_id = lr.group_id
     WHERE lr.group_id = ?
       AND lr.meeting_id = ?
       AND lr.status <> 'cancelled'
       AND COALESCE(ft.reversed, 0) = 0
     ORDER BY lr.issue_date DESC, lr.id DESC`,
    groupId,
    meetingId,
  );
}

export async function getMemberLoanDueDate(
  groupId: number,
  memberId: number,
): Promise<string | null> {
  const db = await getDatabase();
  const contract = await db.getFirstAsync<{ due_date: string | null }>(
    `SELECT due_date
     FROM loan_records
     WHERE group_id = ? AND member_id = ? AND status IN ('active', 'frozen')
     ORDER BY issue_date DESC, id DESC
     LIMIT 1`,
    groupId,
    memberId,
  );
  // Contract loan dates are moved in place when a meeting is postponed.
  if (contract?.due_date) return contract.due_date;

  return applyMeetingPostponements(db, groupId, await getRecordedLoanDueDate(db, groupId, memberId));
}

/**
 * Loans without a contract (old book, onboarding, statements) keep their recorded
 * date untouched; postponements are applied only when the date is read.
 */
async function applyMeetingPostponements(
  db: SQLite.SQLiteDatabase,
  groupId: number,
  recordedDate: string | null,
): Promise<string | null> {
  let dueDate = recordedDate ? dateOnly(recordedDate) : null;
  if (!dueDate) return recordedDate;
  const postponements = await db.getAllAsync<{ original_meeting_date: string; period_end: string | null; rescheduled_meeting_date: string }>(
    `SELECT original_meeting_date, period_end, rescheduled_meeting_date FROM meeting_postponements
     WHERE group_id = ? ORDER BY date(original_meeting_date) ASC`,
    groupId,
  );
  for (const row of postponements) {
    if (dueDate >= row.original_meeting_date && dueDate <= (row.period_end || row.original_meeting_date)) {
      dueDate = row.rescheduled_meeting_date;
    }
  }
  return dueDate;
}

async function getRecordedLoanDueDate(
  db: SQLite.SQLiteDatabase,
  groupId: number,
  memberId: number,
): Promise<string | null> {
  const outstanding = await getMemberLoanBalance(groupId, memberId);
  if (outstanding.balance > 0) {
    const historicalLoan = await db.getFirstAsync<{ loan_due_date: string | null }>(
      `SELECT loan_due_date FROM historical_transaction_imports
       WHERE group_id = ? AND member_id = ? AND historical_type = 'loan_disbursement'
         AND loan_due_date IS NOT NULL
       ORDER BY transaction_date DESC, id DESC LIMIT 1`,
      groupId, memberId,
    );
    if (historicalLoan?.loan_due_date) return historicalLoan.loan_due_date;
    // Historical Migration stores the old book's due date with the posted
    // loan-balance snapshot (and any Loan Due Date correction updates it there).
    const migratedLoan = await db.getFirstAsync<{ loan_due_date: string | null }>(
      `SELECT loan_due_date FROM historical_member_loan_balances
       WHERE group_id = ? AND member_id = ? AND is_deleted = 0
         AND loan_due_date IS NOT NULL AND TRIM(loan_due_date) <> ''
       ORDER BY transaction_date DESC, id DESC LIMIT 1`,
      groupId, memberId,
    );
    if (migratedLoan?.loan_due_date) return migratedLoan.loan_due_date;
  } else {
    const recordedLoanLedger = await db.getFirstAsync<{ count: number }>(
      `SELECT COUNT(*) AS count FROM financial_transactions
       WHERE group_id = ? AND member_id = ? AND reversed = 0
         AND transaction_type IN ('loan_issued', 'loan_repayment')`,
      groupId, memberId,
    );
    const openingLoan = await db.getFirstAsync<{ amount: number }>(
      `SELECT COALESCE(opening_loan_balance, 0) AS amount
       FROM member_opening_balances WHERE group_id = ? AND member_id = ? LIMIT 1`,
      groupId, memberId,
    );
    // Do not return stale statement/opening due dates after a tracked balance
    // has been cleared. Legacy statement-only members remain supported below.
    if (Number(recordedLoanLedger?.count ?? 0) > 0 || Number(openingLoan?.amount ?? 0) > 0) return null;
  }

  // Older loans may have a due date saved in a member statement rather than
  // a loan contract record. Use that only when the last statement still had
  // an outstanding loan balance.
  const statement = await db.getFirstAsync<{
    individual_loan_due_date: string | null;
    individual_loan_balance: number;
  }>(
    `SELECT individual_loan_due_date, individual_loan_balance
     FROM member_statement_records
     WHERE member_id = ?
     ORDER BY id DESC
     LIMIT 1`,
    memberId,
  );
  if (Number(statement?.individual_loan_balance ?? 0) > 0 && statement?.individual_loan_due_date) {
    return statement.individual_loan_due_date;
  }

  // Onboarded existing loans can store their due date with their opening balance.
  const opening = await db.getFirstAsync<{
    loan_due_date: string | null;
    opening_loan_balance: number;
  }>(
    `SELECT loan_due_date, opening_loan_balance
     FROM member_opening_balances
     WHERE group_id = ? AND member_id = ?
     LIMIT 1`,
    groupId,
    memberId,
  );
  if (Number(opening?.opening_loan_balance ?? 0) > 0 && opening?.loan_due_date) {
    return opening.loan_due_date;
  }

  return null;
}

export async function getMemberLoanBalance(
  groupId: number,
  memberId: number,
): Promise<{
  principal: number;
  interest: number;
  balance: number;
}> {
  const db = await getDatabase();

  // A historical balance is the final amount owed on that date, not a repayment.
  // It replaces all earlier/opening loan figures; only later digital-cycle activity
  // is added to or deducted from that snapshot.
  const migrationSnapshot = await db.getFirstAsync<{ balance: number; transaction_date: string }>(
    `SELECT b.balance, b.transaction_date
     FROM historical_member_loan_balances b
     JOIN historical_migration_approvals a
       ON a.posted_loan_balance_id = b.id AND a.group_id = b.group_id
     JOIN historical_migration_drafts d ON d.id = a.draft_id AND d.group_id = a.group_id
     WHERE b.group_id = ? AND b.member_id = ? AND b.is_deleted = 0
       AND d.category = 'previous_loan_balance' AND d.status = 'approved'
       AND NOT EXISTS (
         SELECT 1 FROM historical_migration_drafts newer
         WHERE newer.group_id = d.group_id AND newer.member_id = d.member_id
           AND newer.category = 'previous_loan_balance' AND newer.status = 'approved'
           AND (newer.import_id > d.import_id
             OR (newer.import_id = d.import_id AND newer.id > d.id))
       )
     ORDER BY d.import_id DESC, d.id DESC LIMIT 1`,
    groupId, memberId,
  );
  const snapshot = migrationSnapshot ?? await db.getFirstAsync<{ balance: number; transaction_date: string }>(
    `SELECT balance, transaction_date
     FROM historical_member_loan_balances
     WHERE group_id = ? AND member_id = ? AND is_deleted = 0
       AND NOT EXISTS (
         SELECT 1 FROM historical_migration_approvals a
         WHERE a.group_id = historical_member_loan_balances.group_id
           AND a.posted_loan_balance_id = historical_member_loan_balances.id
       )
     ORDER BY transaction_date DESC, id DESC
     LIMIT 1`,
    groupId, memberId,
  );
  if (snapshot) {
    // The old book's "Current Loan" is posted to the ledger as a loan_issued row
    // (via Historical Migration approval). It is what the member STILL OWES
    // (Previous Loan - amount already paid), not a new loan, so it must replace
    // the Previous Loan snapshot instead of being added on top of it.
    const bookCurrent = await db.getFirstAsync<{ total: number; last_date: string | null }>(
      `SELECT COALESCE(SUM(ABS(ft.amount)), 0) AS total, MAX(substr(ft.created_at, 1, 10)) AS last_date
       FROM financial_transactions ft
       JOIN historical_migration_approvals a ON a.posted_transaction_id = ft.id AND a.group_id = ft.group_id
       JOIN historical_migration_drafts d ON d.id = a.draft_id
       WHERE ft.group_id = ? AND ft.member_id = ? AND ft.account_type = 'loan_fund'
         AND ft.transaction_type = 'loan_issued' AND ft.reversed = 0
         AND d.category = 'loan_issued'
         AND NOT EXISTS (
           SELECT 1 FROM historical_migration_drafts newer
           WHERE newer.group_id = d.group_id AND newer.member_id = d.member_id
             AND newer.category = 'loan_issued' AND newer.status = 'approved'
             AND (newer.import_id > d.import_id
               OR (newer.import_id = d.import_id AND newer.id > d.id))
         )`,
      groupId, memberId,
    );
    const hasBookCurrent = Number(bookCurrent?.total || 0) > 0 && !!bookCurrent?.last_date;
    const snapshotDate = hasBookCurrent && (bookCurrent!.last_date as string) > snapshot.transaction_date
      ? (bookCurrent!.last_date as string)
      : snapshot.transaction_date;
    const baseBalance = hasBookCurrent ? Number(bookCurrent!.total) : Number(snapshot.balance || 0);
    const issuedAfter = await db.getFirstAsync<{ total: number }>(
      `SELECT COALESCE(SUM(ABS(amount)), 0) AS total
       FROM financial_transactions
       WHERE group_id = ? AND member_id = ? AND account_type = 'loan_fund'
         AND transaction_type = 'loan_issued' AND reversed = 0
         AND substr(created_at, 1, 10) > ?
         AND NOT EXISTS (
           SELECT 1 FROM historical_migration_approvals a
           JOIN historical_migration_drafts d ON d.id = a.draft_id AND d.group_id = a.group_id
           WHERE a.group_id = financial_transactions.group_id
             AND a.posted_transaction_id = financial_transactions.id
             AND d.category = 'loan_issued'
             AND EXISTS (
               SELECT 1 FROM historical_migration_drafts newer
               WHERE newer.group_id = d.group_id AND newer.member_id = d.member_id
                 AND newer.category = 'loan_issued' AND newer.status = 'approved'
                 AND (newer.import_id > d.import_id
                   OR (newer.import_id = d.import_id AND newer.id > d.id))
             )
         )`,
      groupId, memberId, snapshotDate,
    );
    const repaymentsAfter = await db.getFirstAsync<{ total: number }>(
      `SELECT COALESCE(SUM(amount), 0) AS total
       FROM financial_transactions
       WHERE group_id = ? AND member_id = ? AND account_type = 'loan_repayment'
         AND transaction_type = 'loan_repayment' AND reversed = 0
         AND substr(created_at, 1, 10) > ?`,
      groupId, memberId, snapshotDate,
    );
    const interestAfter = await db.getFirstAsync<{ total: number }>(
      `SELECT
         COALESCE((SELECT SUM(lic.interest_amount) FROM loan_interest_charges lic
           WHERE lic.group_id = ? AND lic.member_id = ? AND lic.is_voided = 0 AND substr(lic.created_at, 1, 10) > ?), 0)
         + COALESCE((SELECT SUM(lr.total_interest) FROM loan_records lr
           JOIN financial_transactions lft ON lft.id = lr.disbursement_transaction_id
           WHERE lr.group_id = ? AND lr.member_id = ? AND lr.status != 'cancelled'
             AND lft.reversed = 0 AND lr.issue_date > ?), 0)
         + COALESCE((SELECT SUM(mlic.interest_amount) FROM meeting_loan_interest_charges mlic
           WHERE mlic.group_id = ? AND mlic.member_id = ? AND mlic.is_voided = 0 AND mlic.charge_date > ?), 0)
         + COALESCE((SELECT SUM(hi.historical_interest) FROM historical_transaction_imports hi
           WHERE hi.group_id = ? AND hi.member_id = ? AND hi.historical_type = 'loan_disbursement'
             AND COALESCE(hi.is_deleted, 0) = 0 AND hi.transaction_date > ?), 0) AS total`,
      groupId, memberId, snapshotDate,
      groupId, memberId, snapshotDate,
      groupId, memberId, snapshotDate,
      groupId, memberId, snapshotDate,
    );
    const principal = baseBalance + Number(issuedAfter?.total || 0);
    const interest = Number(interestAfter?.total || 0);
    const paid = Number(repaymentsAfter?.total || 0);
    return { principal, interest, balance: Math.max(0, principal + interest - paid) };
  }

  const issued = await db.getFirstAsync<{ total: number }>(
    `SELECT COALESCE(SUM(ABS(amount)), 0) AS total
     FROM financial_transactions
     WHERE group_id = ?
       AND member_id = ?
       AND account_type = 'loan_fund'
       AND transaction_type = 'loan_issued'
       AND reversed = 0
       AND NOT EXISTS (
         SELECT 1 FROM historical_migration_approvals a
         JOIN historical_migration_drafts d ON d.id = a.draft_id AND d.group_id = a.group_id
         WHERE a.group_id = financial_transactions.group_id
           AND a.posted_transaction_id = financial_transactions.id
           AND d.category = 'loan_issued'
           AND EXISTS (
             SELECT 1 FROM historical_migration_drafts newer
             WHERE newer.group_id = d.group_id AND newer.member_id = d.member_id
               AND newer.category = 'loan_issued' AND newer.status = 'approved'
               AND (newer.import_id > d.import_id
                 OR (newer.import_id = d.import_id AND newer.id > d.id))
           )
       )`,
    groupId,
    memberId,
  );

  const repayments = await db.getFirstAsync<{ total: number }>(
    `SELECT COALESCE(SUM(amount), 0) AS total
     FROM financial_transactions
     WHERE group_id = ?
       AND member_id = ?
       AND account_type = 'loan_repayment'
       AND transaction_type = 'loan_repayment'
       AND reversed = 0`,
    groupId,
    memberId,
  );

  const interestCharges =
    await db.getFirstAsync<{ total: number }>(
      `SELECT
         COALESCE((SELECT SUM(lic.interest_amount) FROM loan_interest_charges lic
           WHERE lic.group_id = ? AND lic.member_id = ? AND lic.is_voided = 0), 0)
         + COALESCE((SELECT SUM(lr.total_interest) FROM loan_records lr
           JOIN financial_transactions lft ON lft.id = lr.disbursement_transaction_id
           WHERE lr.group_id = ? AND lr.member_id = ? AND lr.status != 'cancelled' AND lft.reversed = 0), 0)
         + COALESCE((SELECT SUM(mlic.interest_amount) FROM meeting_loan_interest_charges mlic
           WHERE mlic.group_id = ? AND mlic.member_id = ? AND mlic.is_voided = 0), 0)
         + COALESCE((SELECT SUM(hi.historical_interest) FROM historical_transaction_imports hi
           WHERE hi.group_id = ? AND hi.member_id = ? AND hi.historical_type = 'loan_disbursement' AND COALESCE(hi.is_deleted, 0) = 0), 0)
         AS total`,
      groupId, memberId, groupId, memberId, groupId, memberId, groupId, memberId,
    );

  const openingPrincipal = await db.getFirstAsync<{ amount: number }>(
    `SELECT CASE WHEN EXISTS (
       SELECT 1 FROM historical_transaction_imports
       WHERE group_id = ? AND member_id = ? AND historical_type = 'loan_disbursement'
     ) THEN 0 ELSE COALESCE((
       SELECT opening_loan_balance FROM member_opening_balances
       WHERE group_id = ? AND member_id = ? LIMIT 1
     ), 0) END AS amount`,
    groupId, memberId, groupId, memberId,
  );
  const principal = Number(issued?.total ?? 0) + Number(openingPrincipal?.amount ?? 0);
  const paid = repayments?.total ?? 0;
  const interest = interestCharges?.total ?? 0;

  const balance = Math.max(
    0,
    principal + interest - paid,
  );

  return {
    principal,
    interest,
    balance,
  };
  }

export async function recordSocialFund(
  groupId: number,
  amount: number,
  meetingId: number | null = null,
  memberId: number | null = null,
  reason = 'Social fund contribution',
): Promise<number> {
  return recordFinancialIncome(
    groupId,
    'social_fund',
    amount,
    reason,
    memberId,
    meetingId,
    'social_fund_contribution',
  );
}

export type MemberFineRecord = {
  id: number;
  group_id: number;
  member_id: number;
  meeting_id: number | null;
  fine_type: string;
  original_amount: number;
  amount_paid: number;
  outstanding_amount: number;
  created_at: string;
};

/**
 * Records a fine as a liability only. A recorded fine is NOT money received
 * by the group until the member actually pays it.
 */
export async function recordFine(
  groupId: number,
  amount: number,
  reason: string,
  memberId: number | null = null,
  meetingId: number | null = null,
): Promise<number> {
  if (memberId === null) {
    throw new Error(
      'A fine must be recorded against an individual member.',
    );
  }

  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Fine amount must be greater than zero.');
  }

  const db = await getDatabase();

  const member = await db.getFirstAsync<{
    id: number;
    group_id: number;
    status: string;
  }>(
    `SELECT id, group_id, status
     FROM members
     WHERE id = ?
     LIMIT 1`,
    memberId,
  );

  if (!member || member.group_id !== groupId) {
    throw new Error(
      'The selected fine member does not belong to this group.',
    );
  }

  if (String(member.status).toLowerCase() !== 'active') {
    throw new Error(
      'A fine can only be recorded against an active member.',
    );
  }

  if (!normalizeText(reason)) {
    throw new Error('A fine type is required.');
  }

  const timestamp = now();

  const normalizedReason = normalizeText(reason);
  const result = await db.runAsync(
    `INSERT INTO financial_transactions (
      group_id,
      account_type,
      amount,
      reason,
      member_id,
      meeting_id,
      collection_id,
      transaction_type,
      reversed_transaction_id,
      reversed,
      created_at
    )
    VALUES (?, 'fines', ?, ?, ?, ?, NULL, 'fine', NULL, 0, ?)`,
    groupId,
    amount,
    normalizedReason,
    memberId,
    meetingId,
    timestamp,
  );

  // An assessed fine is a liability for the member, not cash received.
  // Keep it in the member passbook with the same assessment timestamp.
  await addPassbookEntry(
    db,
    groupId,
    memberId,
    meetingId,
    result.lastInsertRowId,
    'fine_assessed',
    -amount,
    normalizedReason,
  );

  await recordGroupActivity(groupId);

  return result.lastInsertRowId;
}

/**
 * Returns every fine recorded for a member, including fines from previous
 * and current meetings. Payments are allocated FIFO across the member's
 * outstanding fines so each fine can display amount paid and outstanding.
 */
export async function getMemberFines(
  groupId: number,
  memberId: number,
): Promise<MemberFineRecord[]> {
  const db = await getDatabase();

  const fines = await db.getAllAsync<{
    id: number;
    group_id: number;
    member_id: number;
    meeting_id: number | null;
    amount: number;
    reason: string;
    created_at: string;
  }>(
    `SELECT id, group_id, member_id, meeting_id, amount, reason, created_at
     FROM financial_transactions
     WHERE group_id = ?
       AND member_id = ?
       AND account_type = 'fines'
       AND transaction_type = 'fine'
       AND reversed = 0
     ORDER BY id ASC`,
    groupId,
    memberId,
  );

  const payments = await db.getFirstAsync<{ total: number }>(
    `SELECT COALESCE(SUM(amount), 0) AS total
     FROM financial_transactions
     WHERE group_id = ?
       AND member_id = ?
       AND account_type = 'fines'
       AND transaction_type = 'fine_payment'
       AND reversed = 0`,
    groupId,
    memberId,
  );

  let remainingPayment = Math.max(0, Number(payments?.total) || 0);

  return fines.map((fine) => {
    const originalAmount = Math.max(0, Number(fine.amount) || 0);
    const amountPaid = Math.min(originalAmount, remainingPayment);
    remainingPayment = Math.max(0, remainingPayment - amountPaid);

    return {
      id: fine.id,
      group_id: fine.group_id,
      member_id: fine.member_id,
      meeting_id: fine.meeting_id,
      fine_type: fine.reason,
      original_amount: originalAmount,
      amount_paid: amountPaid,
      outstanding_amount: Math.max(0, originalAmount - amountPaid),
      created_at: fine.created_at,
    };
  });
}

export async function getMemberOutstandingFineTotal(
  groupId: number,
  memberId: number,
): Promise<number> {
  const fines = await getMemberFines(groupId, memberId);
  return fines.reduce((total, fine) => total + fine.outstanding_amount, 0);
}

/**
 * Records actual fine money received from the member. It can never exceed
 * the member's currently outstanding recorded fines.
 */
export async function recordFinePayment(
  groupId: number,
  memberId: number,
  amount: number,
  meetingId: number | null = null,
): Promise<number> {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Fine payment must be greater than zero.');
  }

  const outstanding = await getMemberOutstandingFineTotal(
    groupId,
    memberId,
  );

  if (outstanding <= 0) {
    throw new Error('This member has no outstanding fine to pay.');
  }

  if (amount > outstanding) {
    throw new Error(
      `Fine payment cannot exceed the member's outstanding fine balance of ${outstanding.toLocaleString()}.`,
    );
  }

  return recordFinancialIncome(
    groupId,
    'fines',
    amount,
    'Fine payment',
    memberId,
    meetingId,
    'fine_payment',
  );
}

export async function recordExternalFund(
  groupId: number,
  amount: number,
  reason: string,
  meetingId: number | null = null,
): Promise<number> {
  return recordFinancialIncome(
    groupId,
    'external_fund',
    amount,
    reason,
    null,
    meetingId,
    'external_fund',
  );
}

/** Income that is not a donation or an external loan: joins the Loan Fund and is shared as profit. */
export async function recordOtherIncome(
  groupId: number,
  amount: number,
  source: string,
  meetingId: number,
): Promise<number> {
  return recordFinancialIncome(groupId, 'loan_fund', amount, source, null, meetingId, 'income');
}

export type ExternalFundStatus = {
  received: number;
  repaid: number;
  /** Still owed by the group as a whole. */
  outstanding: number;
  repayments: Array<{ id: number; amount: number; reason: string; meeting_id: number | null; created_at: string }>;
};

/** Returnable outside money of the whole group. Old-book "other money received" is not owed. */
export async function getExternalFundStatus(groupId: number): Promise<ExternalFundStatus> {
  const db = await getDatabase();
  const balance = await db.getFirstAsync<{ total: number }>(
    `SELECT COALESCE(SUM(ft.amount), 0) AS total FROM financial_transactions ft
     WHERE ft.group_id = ? AND ft.account_type = 'external_fund' AND ft.reversed = 0
       AND ${HISTORICAL_SUPERSEDED_TRANSACTION_FILTER}
       AND ft.id NOT IN (
         SELECT a.posted_transaction_id FROM historical_migration_approvals a
         JOIN historical_migration_drafts d ON d.id = a.draft_id
         WHERE d.category = 'group_income' AND a.posted_transaction_id IS NOT NULL
       )`,
    groupId,
  );
  const rows = await db.getAllAsync<ExternalFundStatus['repayments'][number]>(
    `SELECT id, -amount AS amount, reason, meeting_id, created_at FROM financial_transactions
     WHERE group_id = ? AND account_type = 'external_fund'
       AND transaction_type = 'external_repayment' AND reversed = 0
     ORDER BY id DESC`,
    groupId,
  );
  const repaid = rows.reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
  const outstanding = Math.max(0, Number(balance?.total) || 0);
  return { received: outstanding + repaid, repaid, outstanding, repayments: rows };
}

export async function recordExternalRepayment(
  groupId: number,
  amount: number,
  paidTo: string,
  meetingId: number,
): Promise<number> {
  const { outstanding } = await getExternalFundStatus(groupId);
  if (amount > outstanding + 0.0001) {
    throw new Error(`Only ${cur()} ${outstanding.toLocaleString()} is still owed.`);
  }
  const { cashInBox } = await getTotalFund(groupId);
  if (amount > cashInBox + 0.0001) {
    throw new Error(`There is only ${cur()} ${Math.max(0, cashInBox).toLocaleString()} in the box.`);
  }
  return recordFinancialExpense(groupId, 'external_fund', amount, paidTo, null, meetingId, 'external_repayment');
}

export async function recordExpenditure(
  groupId: number,
  amount: number,
  reason: string,
  meetingId: number | null = null,
): Promise<number> {
  return recordFinancialExpense(
    groupId,
    'expenditure_fund',
    amount,
    reason,
    null,
    meetingId,
    'expenditure',
  );
}

async function requireOpenInsuranceMeeting(
  db: SQLite.SQLiteDatabase,
  groupId: number,
  meetingId: number | null,
): Promise<void> {
  if (!Number.isInteger(meetingId) || Number(meetingId) <= 0) {
    throw new Error('Open a group meeting before recording an insurance contribution or benefit.');
  }
  const meeting = await db.getFirstAsync<{ group_id: number; status: string }>(
    `SELECT group_id, status FROM group_meetings WHERE id = ? LIMIT 1`,
    meetingId,
  );
  if (!meeting || Number(meeting.group_id) !== groupId || String(meeting.status).toLowerCase() !== 'open') {
    throw new Error('Insurance contributions and benefits can only be recorded against this group’s open meeting.');
  }
}

async function getAgreedInsuranceContribution(
  db: SQLite.SQLiteDatabase,
  groupId: number,
): Promise<number> {
  const rules = await db.getFirstAsync<{ insurance_contribution_amount: number }>(
    `SELECT insurance_contribution_amount FROM vsla_setup_rules WHERE group_id = ? LIMIT 1`,
    groupId,
  );
  const amount = Number(rules?.insurance_contribution_amount ?? 0);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Set the agreed Insurance Contribution per Member per Meeting in Setup Rules before collecting insurance.');
  }
  return amount;
}

async function assertInsuranceContributionAllowed(
  db: SQLite.SQLiteDatabase,
  groupId: number,
  memberId: number,
  amount: number,
  meetingId: number | null,
  checkDuplicate: boolean,
): Promise<void> {
  await requireOpenInsuranceMeeting(db, groupId, meetingId);
  const member = await db.getFirstAsync<{ group_id: number; status: string }>(
    `SELECT group_id, status FROM members WHERE id = ? LIMIT 1`,
    memberId,
  );
  if (!member || Number(member.group_id) !== groupId || String(member.status).toLowerCase() !== 'active') {
    throw new Error('Only active members of this group can pay insurance contributions.');
  }
  const agreedAmount = await getAgreedInsuranceContribution(db, groupId);
  if (!Number.isFinite(amount) || Math.abs(amount - agreedAmount) > 0.0001) {
    throw new Error(`The agreed insurance contribution for this meeting is ${agreedAmount.toLocaleString()}. Record that exact amount.`);
  }
  if (checkDuplicate) {
    const existing = await db.getFirstAsync<{ id: number }>(
      `SELECT id FROM financial_transactions
       WHERE group_id = ? AND member_id = ? AND meeting_id = ?
         AND account_type = 'insurance_fund'
         AND transaction_type = 'insurance_contribution'
         AND reversed = 0 LIMIT 1`,
      groupId, memberId, meetingId,
    );
    if (existing) {
      throw new Error('This member has already paid the insurance contribution for this meeting. The next contribution is due at the next meeting.');
    }
  }
}

async function assertMemberInsuranceEligible(
  db: SQLite.SQLiteDatabase,
  groupId: number,
  memberId: number,
  meetingId: number | null,
): Promise<void> {
  await requireOpenInsuranceMeeting(db, groupId, meetingId);
  const member = await db.getFirstAsync<{ group_id: number; status: string }>(
    `SELECT group_id, status FROM members WHERE id = ? LIMIT 1`,
    memberId,
  );
  if (!member || Number(member.group_id) !== groupId || String(member.status).toLowerCase() !== 'active') {
    throw new Error('Insurance benefits are available only to active members of this group.');
  }
  const requiredKin = await db.getFirstAsync<{ completed: number }>(
    `SELECT COUNT(*) AS completed
     FROM member_next_of_kin
     WHERE member_id = ? AND slot IN (1, 2)
       AND TRIM(COALESCE(name, '')) <> ''
       AND TRIM(COALESCE(phone, '')) <> ''`,
    memberId,
  );
  if (Number(requiredKin?.completed ?? 0) !== 2) {
    throw new Error('This member must have both required next-of-kin contacts (Slots 1 and 2, each with a name and phone number) completed before any insurance benefit can be disbursed.');
  }

  const outstanding = await getInsuranceReplenishmentBalance(groupId, memberId, db);
  if (outstanding > 0.0001) {
    throw new Error(`This member still owes ${outstanding.toLocaleString()} in insurance replenishment. The outstanding amount must be fully cleared at the time of payout before the benefit can be disbursed.`);
  }
}

async function getInsuranceReplenishmentBalance(
  groupId: number,
  memberId: number,
  dbOverride?: SQLite.SQLiteDatabase,
): Promise<number> {
  const db = dbOverride ?? await getDatabase();
  const row = await db.getFirstAsync<{ outstanding: number }>(
    `SELECT COALESCE(SUM(o.required_amount - COALESCE(p.paid_amount, 0)), 0) AS outstanding
     FROM insurance_replenishment_obligations o
     LEFT JOIN (
       SELECT p.obligation_id, SUM(p.amount) AS paid_amount
       FROM insurance_replenishment_payments p
       INNER JOIN financial_transactions ft ON ft.id = p.transaction_id
       WHERE ft.reversed = 0
       GROUP BY p.obligation_id
     ) p ON p.obligation_id = o.id
     INNER JOIN financial_transactions payout_tx ON payout_tx.id = o.payout_transaction_id AND payout_tx.reversed = 0
     WHERE o.group_id = ? AND o.member_id = ?`,
    groupId, memberId,
  );
  return Math.max(0, Number(row?.outstanding ?? 0));
}

export async function beginInsurancePayoutAttempt(groupId: number, memberId: number): Promise<number> {
  const db = await getDatabase();
  const outstanding = await getInsuranceReplenishmentBalance(groupId, memberId, db);
  if (outstanding <= 0.0001) return 0;
  await db.runAsync(
    `INSERT INTO insurance_payout_clearance_pending (group_id, member_id, attempted_at, outstanding_at_attempt)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(group_id, member_id) DO UPDATE SET outstanding_at_attempt = MAX(insurance_payout_clearance_pending.outstanding_at_attempt, excluded.outstanding_at_attempt)`,
    groupId, memberId, now(), outstanding,
  );
  return outstanding;
}

export type InsuranceReplenishmentStatus = {
  required_amount: number;
  paid_amount: number;
  outstanding_amount: number;
  due_date: string;
  payout_date: string;
  payout_meeting_id: number;
  obligation_id: number;
};

export async function getInsuranceReplenishmentStatus(
  groupId: number,
  memberId: number,
): Promise<InsuranceReplenishmentStatus[]> {
  const db = await getDatabase();
  return db.getAllAsync<InsuranceReplenishmentStatus>(
    `SELECT o.id AS obligation_id, o.required_amount,
       COALESCE((SELECT SUM(p.amount) FROM insurance_replenishment_payments p INNER JOIN financial_transactions ft ON ft.id = p.transaction_id WHERE p.obligation_id = o.id AND ft.reversed = 0), 0) AS paid_amount,
       MAX(0, o.required_amount - COALESCE((SELECT SUM(p.amount) FROM insurance_replenishment_payments p INNER JOIN financial_transactions ft ON ft.id = p.transaction_id WHERE p.obligation_id = o.id AND ft.reversed = 0), 0)) AS outstanding_amount,
       o.due_date, o.created_at AS payout_date, o.payout_meeting_id
     FROM insurance_replenishment_obligations o
     INNER JOIN financial_transactions payout_tx ON payout_tx.id = o.payout_transaction_id AND payout_tx.reversed = 0
     WHERE o.group_id = ? AND o.member_id = ?
     ORDER BY o.id ASC`,
    groupId, memberId,
  );
}

export type InsurancePayoutClearanceAuditRecord = {
  id: number;
  member_id: number;
  member_name: string;
  member_number: string;
  payout_transaction_id: number;
  cleared_amount: number;
  cleared_at: string;
  audit_color: 'red';
};

export async function getInsurancePayoutClearanceAudit(
  groupId: number,
): Promise<InsurancePayoutClearanceAuditRecord[]> {
  const db = await getDatabase();
  return db.getAllAsync<InsurancePayoutClearanceAuditRecord>(
    `SELECT a.id, a.member_id, m.full_name AS member_name, m.member_number,
       a.payout_transaction_id, a.cleared_amount, a.cleared_at, a.audit_color
     FROM insurance_payout_clearance_audit a
     INNER JOIN members m ON m.id = a.member_id
     WHERE a.group_id = ?
     ORDER BY a.id DESC`, groupId,
  );
}

export async function recordInsuranceReplenishmentPayment(
  groupId: number,
  memberId: number,
  amount: number,
  meetingId: number,
): Promise<number> {
  const db = await getDatabase();
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('Enter a repayment amount greater than zero.');
  await requireOpenInsuranceMeeting(db, groupId, meetingId);
  const member = await db.getFirstAsync<{ status: string; group_id: number }>(
    'SELECT status, group_id FROM members WHERE id = ? LIMIT 1', memberId,
  );
  if (!member || Number(member.group_id) !== groupId || String(member.status).toLowerCase() !== 'active') {
    throw new Error('Only active members of this group can repay insurance replenishment.');
  }
  const obligations = await db.getAllAsync<{ id: number; required_amount: number; paid_amount: number; payout_meeting_id: number }>(
    `SELECT o.id, o.required_amount,
       COALESCE((SELECT SUM(p.amount) FROM insurance_replenishment_payments p INNER JOIN financial_transactions ft ON ft.id = p.transaction_id WHERE p.obligation_id = o.id AND ft.reversed = 0), 0) AS paid_amount,
       o.payout_meeting_id
     FROM insurance_replenishment_obligations o
     INNER JOIN financial_transactions payout_tx ON payout_tx.id = o.payout_transaction_id AND payout_tx.reversed = 0
     WHERE o.group_id = ? AND o.member_id = ? AND o.payout_meeting_id < ?
       AND o.required_amount > COALESCE((SELECT SUM(p.amount) FROM insurance_replenishment_payments p INNER JOIN financial_transactions ft ON ft.id = p.transaction_id WHERE p.obligation_id = o.id AND ft.reversed = 0), 0)
     ORDER BY o.id ASC`, groupId, memberId, meetingId,
  );
  if (!obligations.length) throw new Error('This member has no outstanding insurance replenishment balance.');
  let outstanding = obligations.reduce((sum, item) => sum + Number(item.required_amount) - Number(item.paid_amount), 0);
  if (amount > outstanding + 0.0001) throw new Error(`Repayment cannot exceed the outstanding balance of ${outstanding.toLocaleString()}.`);
  if (!obligations.some((item) => Number(meetingId) > Number(item.payout_meeting_id))) {
    throw new Error('Insurance replenishment starts at the next meeting after the benefit payout.');
  }

  await db.execAsync('BEGIN TRANSACTION;');
  try {
    const transactionId = await recordFinancialIncome(
      groupId, 'insurance_fund', amount, 'Insurance replenishment repayment', memberId, meetingId, 'insurance_replenishment',
    );
    let remaining = amount;
    for (const obligation of obligations) {
      if (remaining <= 0.0001) break;
      const due = Number(obligation.required_amount) - Number(obligation.paid_amount);
      const allocated = Math.min(due, remaining);
      if (allocated <= 0) continue;
      await db.runAsync(
        `INSERT INTO insurance_replenishment_payments
          (obligation_id, group_id, member_id, meeting_id, transaction_id, amount, paid_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        obligation.id, groupId, memberId, meetingId, transactionId, allocated, now(),
      );
      remaining -= allocated;
    }
    await db.execAsync('COMMIT;');
    return transactionId;
  } catch (error) {
    await db.execAsync('ROLLBACK;').catch(() => undefined);
    throw error;
  }
}

async function createInsuranceReplenishmentObligations(
  db: SQLite.SQLiteDatabase,
  groupId: number,
  payoutTransactionId: number,
  meetingId: number,
): Promise<void> {
  const setup = await db.getFirstAsync<{ insurance_replenishment_amount: number; insurance_repayment_period_months: number }>(
    'SELECT insurance_replenishment_amount, insurance_repayment_period_months FROM vsla_setup_rules WHERE group_id = ? LIMIT 1', groupId,
  );
  const fixedAmount = Number(setup?.insurance_replenishment_amount ?? 0);
  if (!Number.isFinite(fixedAmount) || fixedAmount <= 0) {
    throw new Error('Set the fixed insurance replenishment amount per active member in Setup Rules before disbursing an insurance benefit.');
  }
  const periodMonths = [1, 2, 3, 4, 6].includes(Number(setup?.insurance_repayment_period_months))
    ? Number(setup?.insurance_repayment_period_months) : 1;
  const payoutMeeting = await db.getFirstAsync<{ meeting_date: string }>(
    'SELECT meeting_date FROM group_meetings WHERE id = ? LIMIT 1', meetingId,
  );
  const due = new Date(`${payoutMeeting?.meeting_date ?? new Date().toISOString().slice(0, 10)}T12:00:00`);
  const originalDay = due.getDate();
  due.setDate(1);
  due.setMonth(due.getMonth() + periodMonths);
  const lastDayOfTargetMonth = new Date(due.getFullYear(), due.getMonth() + 1, 0).getDate();
  due.setDate(Math.min(originalDay, lastDayOfTargetMonth));
  const dueDate = `${due.getFullYear()}-${String(due.getMonth() + 1).padStart(2, '0')}-${String(due.getDate()).padStart(2, '0')}`;
  const activeMembers = await db.getAllAsync<{ id: number }>(
    `SELECT id FROM members WHERE group_id = ? AND LOWER(status) = 'active' ORDER BY id ASC`, groupId,
  );
  for (const member of activeMembers) {
    await db.runAsync(
      `INSERT INTO insurance_replenishment_obligations
        (group_id, payout_transaction_id, payout_meeting_id, member_id, required_amount, due_date, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      groupId, payoutTransactionId, meetingId, member.id, fixedAmount, dueDate, now(),
    );
  }
}

export type InsuranceContributionStatus = {
  member_id: number;
  contribution_amount: number;
  contributed: boolean;
};

export async function getInsuranceContributionStatus(
  groupId: number,
  meetingId: number,
): Promise<InsuranceContributionStatus[]> {
  const db = await getDatabase();
  const requiredAmount = await getAgreedInsuranceContribution(db, groupId);
  const rows = await db.getAllAsync<{ member_id: number; contribution_amount: number }>(
    `SELECT m.id AS member_id,
            COALESCE(SUM(CASE WHEN ft.reversed = 0 THEN ft.amount ELSE 0 END), 0) AS contribution_amount
     FROM members m
     LEFT JOIN financial_transactions ft
       ON ft.group_id = m.group_id
       AND ft.member_id = m.id
       AND ft.meeting_id = ?
       AND ft.account_type = 'insurance_fund'
       AND ft.transaction_type = 'insurance_contribution'
     WHERE m.group_id = ? AND LOWER(m.status) = 'active'
     GROUP BY m.id
     ORDER BY m.id ASC`,
    meetingId,
    groupId,
  );
  return rows.map((row) => ({
    member_id: Number(row.member_id),
    contribution_amount: Number(row.contribution_amount ?? 0),
    contributed: Number(row.contribution_amount ?? 0) + 0.0001 >= requiredAmount,
  }));
}

export async function recordInsuranceContribution(
  groupId: number,
  memberId: number,
  amount: number,
  meetingId: number | null = null,
): Promise<number> {
  const db = await getDatabase();
  await assertInsuranceContributionAllowed(db, groupId, memberId, amount, meetingId, true);

  await db.execAsync('BEGIN TRANSACTION;');
  try {
    const transactionId = await recordFinancialIncome(
      groupId,
      'insurance_fund',
      amount,
      'Insurance contribution',
      memberId,
      meetingId,
      'insurance_contribution',
    );
    await db.execAsync('COMMIT;');
    return transactionId;
  } catch (error) {
    await db.execAsync('ROLLBACK;').catch(() => undefined);
    throw error;
  }
}

async function recordInsurancePayout(
  groupId: number,
  memberId: number,
  amount: number,
  reason: string,
  meetingId: number | null,
  beneficiaryLabel: string,
  kinSlot?: 1 | 2 | 3,
): Promise<number> {
  const db = await getDatabase();
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Insurance benefit amount must be greater than zero.');
  }
  const cleanReason = normalizeText(reason);
  if (!cleanReason) throw new Error('A reason is required for every insurance benefit.');

  await assertMemberInsuranceEligible(db, groupId, memberId, meetingId);
  const account = await getFinancialAccount(groupId, 'insurance_fund');
  if (!account) throw new Error('Insurance Fund account was not found.');
  if (Number(account.balance) + 0.0001 < amount) {
    throw new Error('Insufficient Insurance Fund balance.');
  }
  const member = await db.getFirstAsync<{ full_name: string }>(
    `SELECT full_name FROM members WHERE id = ? LIMIT 1`,
    memberId,
  );
  const group = await db.getFirstAsync<{ group_name: string; currency: string }>(
    `SELECT group_name, currency FROM groups WHERE id = ? LIMIT 1`,
    groupId,
  );
  const timestamp = now();

  await db.execAsync('BEGIN TRANSACTION;');
  try {
    const transactionId = await recordFinancialExpense(
      groupId,
      'insurance_fund',
      amount,
      cleanReason,
      memberId,
      meetingId,
      'insurance_benefit',
    );
    const pendingClearance = await db.getFirstAsync<{ id: number; outstanding_at_attempt: number }>(
      'SELECT id, outstanding_at_attempt FROM insurance_payout_clearance_pending WHERE group_id = ? AND member_id = ? LIMIT 1',
      groupId, memberId,
    );
    if (pendingClearance) {
      await db.runAsync(
        `INSERT INTO insurance_payout_clearance_audit
          (group_id, member_id, payout_transaction_id, cleared_amount, cleared_at, audit_color)
         VALUES (?, ?, ?, ?, ?, 'red')`,
        groupId, memberId, transactionId, Number(pendingClearance.outstanding_at_attempt), now(),
      );
    }
    // A different member may have been attempted earlier. Only the current
    // beneficiary's successful clearance is audited; other pending attempts
    // are discarded when this payout completes.
    await db.runAsync('DELETE FROM insurance_payout_clearance_pending WHERE group_id = ?', groupId);
    await createInsuranceReplenishmentObligations(db, groupId, transactionId, Number(meetingId));

    if (kinSlot !== undefined) {
      await db.runAsync(
        `INSERT INTO next_of_kin_benefits (
          member_id, slot, benefit_amount, reason, benefit_date, effective_at, status
        ) VALUES (?, ?, ?, ?, ?, ?, 'received')`,
        memberId, kinSlot, amount, cleanReason, timestamp, timestamp,
      );
      if (kinSlot === 3) {
        await db.runAsync(
          `UPDATE member_next_of_kin SET benefit_received = 0, locked = 0, updated_at = ? WHERE member_id = ? AND slot = 3`,
          timestamp, memberId,
        );
      } else {
        await db.runAsync(
          `UPDATE member_next_of_kin SET benefit_received = 1, locked = 1, updated_at = ? WHERE member_id = ? AND slot = ?`,
          timestamp, memberId, kinSlot,
        );
      }
    }

    const currency = normalizeText(group?.currency ?? '') || 'UGX';
    const message = `Executive insurance disbursement for ${member?.full_name ?? 'a group member'}; beneficiary: ${beneficiaryLabel}; amount: ${currency} ${amount.toLocaleString()}; reason: ${cleanReason}. Every active member now has a fixed insurance replenishment obligation due within the setup-defined repayment period.`;
    // member_id = NULL marks this as a group-wide notification in the existing queue.
    await queueNotification(
      groupId,
      null,
      'insurance_benefit_disbursed',
      'Insurance Benefit Disbursed',
      message,
      'high',
    );

    await db.execAsync('COMMIT;');
    return transactionId;
  } catch (error) {
    await db.execAsync('ROLLBACK;').catch(() => undefined);
    throw error;
  }
}

/**
 * Legacy slot-4 member benefit calls are intentionally blocked.
 * Slot 4 now represents an executive-authorized lump-sum transfer to another
 * group, never a direct payout to an individual member.
 */
export async function recordInsuranceBenefit(
  groupId: number,
  memberId: number,
  amount: number,
  reason: string,
  meetingId: number | null = null,
  beneficiaryLabel = 'Slot 4 — Group-to-group benefit',
): Promise<number> {
  void groupId;
  void memberId;
  void amount;
  void reason;
  void meetingId;
  void beneficiaryLabel;
  throw new Error('Slot 4 is reserved for executive-authorized whole-sum disbursements to another group. Use recordInsuranceGroupBenefit. Individual member benefits must use next-of-kin Slots 1, 2, or 3.');
}

export async function recordInsuranceGroupBenefit(
  groupId: number,
  recipientGroupName: string,
  amount: number,
  reason: string,
  meetingId: number | null,
  executiveMemberId: number,
): Promise<number> {
  const db = await getDatabase();
  const targetGroup = normalizeText(recipientGroupName);
  const cleanReason = normalizeText(reason);

  if (!targetGroup) throw new Error('Enter the name of the other group receiving the Slot 4 insurance benefit.');
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('Insurance group disbursement amount must be greater than zero.');
  if (!cleanReason) throw new Error('A reason is required for every insurance group disbursement.');

  await requireOpenInsuranceMeeting(db, groupId, meetingId);
  const replenishmentRule = await db.getFirstAsync<{ insurance_replenishment_amount: number }>(
    'SELECT insurance_replenishment_amount FROM vsla_setup_rules WHERE group_id = ? LIMIT 1', groupId,
  );
  if (Number(replenishmentRule?.insurance_replenishment_amount ?? 0) <= 0) {
    throw new Error('Set the fixed insurance replenishment amount per active member in Setup Rules before a Slot 4 disbursement.');
  }

  const group = await db.getFirstAsync<{ group_name: string; currency: string }>(
    `SELECT group_name, currency FROM groups WHERE id = ? LIMIT 1`,
    groupId,
  );
  if (!group) throw new Error('Group not found.');
  if (targetGroup.toLowerCase() === normalizeText(group.group_name).toLowerCase()) {
    throw new Error('Slot 4 is for disbursing a whole-sum benefit to another group, not the current group itself.');
  }

  const executive = await db.getFirstAsync<{
    id: number; group_id: number; status: string; role: string | null;
    assigned_roles: string | null; is_super_user: number | null; full_name: string;
  }>(
    `SELECT id, group_id, status, role, assigned_roles, is_super_user, full_name
     FROM members WHERE id = ? LIMIT 1`,
    executiveMemberId,
  );
  const executiveRoles = (executive?.assigned_roles || '')
    .split(',')
    .map((role: string) => canonicalExecutivePost(role));
  const authorizedExecutive = Boolean(
    executive &&
    Number(executive.group_id) === groupId &&
    String(executive.status).toLowerCase() === 'active' &&
    (
      String(executive.role || '').trim().toLowerCase() === 'executive' ||
      Number(executive.is_super_user) === 1 ||
      executiveRoles.some((role) => role && EXECUTIVE_POSTS.includes(role as (typeof EXECUTIVE_POSTS)[number]))
    )
  );
  if (!authorizedExecutive || !executive) {
    throw new Error('Only an active executive of this group can authorize a Slot 4 group-to-group disbursement.');
  }

  const currency = normalizeText(group.currency || '') || 'UGX';
  const transactionReason = `Slot 4 group-to-group insurance benefit to ${targetGroup}. Reason: ${cleanReason}. Authorized by ${executive.full_name}.`;
  await db.execAsync('BEGIN TRANSACTION;');
  try {
    // Re-check the available balance inside the transaction so simultaneous
    // payouts cannot each spend the same available balance.
    const account = await getFinancialAccount(groupId, 'insurance_fund');
    if (!account) throw new Error('Insurance Fund account was not found.');
    if (Number(account.balance) + 0.0001 < amount) throw new Error('Insufficient Insurance Fund balance.');

    const transactionId = await recordFinancialExpense(
      groupId,
      'insurance_fund',
      amount,
      transactionReason,
      null,
      meetingId,
      'insurance_benefit',
    );
    await createInsuranceReplenishmentObligations(db, groupId, transactionId, Number(meetingId));
    // A different beneficiary was paid. Pending checks for other members are
    // discarded; their repayment balances remain untouched.
    await db.runAsync('DELETE FROM insurance_payout_clearance_pending WHERE group_id = ?', groupId);

    const message = `Executive Slot 4 insurance disbursement from ${group.group_name} to ${targetGroup}; amount: ${currency} ${amount.toLocaleString()}; reason: ${cleanReason}; authorized by: ${executive.full_name}. This is a whole-sum group-to-group benefit and is not an individual member payout. Every active member receives the fixed replenishment obligation, payable from the next meeting. Individual benefit eligibility is checked only at payout.`;
    await queueNotification(
      groupId,
      null,
      'insurance_group_benefit_disbursed',
      'Slot 4 Insurance Fund Disbursement',
      message,
      'high',
    );

    await db.execAsync('COMMIT;');
    return transactionId;
  } catch (error) {
    await db.execAsync('ROLLBACK;').catch(() => undefined);
    throw error;
  }
}

export async function recordInsuranceKinBenefit(
  groupId: number,
  memberId: number,
  slot: 1 | 2 | 3,
  amount: number,
  reason: string,
  meetingId: number | null = null,
): Promise<number> {
  const db = await getDatabase();
  if (![1, 2, 3].includes(slot)) throw new Error('Choose next-of-kin slot 1, 2, or 3.');
  const kin = await getKin(db, memberId, slot);
  if (!kin || !normalizeText(kin.name)) {
    throw new Error(`Add a named next-of-kin beneficiary to slot ${slot} before disbursing the benefit.`);
  }
  if (slot !== 3 && (Number(kin.locked) === 1 || Number(kin.benefit_received) === 1)) {
    throw new Error(`Slot ${slot} is permanently locked because a benefit has already been paid through it. It cannot be edited, replaced, or reused.`);
  }
  await assertNoPendingKinBenefit(db, memberId, slot);
  return recordInsurancePayout(
    groupId,
    memberId,
    amount,
    reason,
    meetingId,
    `Slot ${slot} next of kin — ${kin.name}`,
    slot,
  );
}

/* ============================================================
   TRANSACTION REVERSAL
   ============================================================ */

export async function reverseFinancialTransaction(
  transactionId: number,
  reason: string,
  reversedByMemberId: number | null = null,
): Promise<number> {
  const payoutRow = await (await getDatabase()).getFirstAsync<{ n: number }>(
    `SELECT COUNT(*) AS n FROM financial_transactions ft
     WHERE ft.id = ? AND (ft.transaction_type IN ('cycle_payout', 'profit_payout', 'cycle_retained', 'loss_written_off', 'loss_written_off_interest', 'social_fund_distributed', 'social_moved_to_profit')
       OR ft.reason IN ('Loan deducted at share-out', 'Fine deducted at share-out', 'Written off as loss at share-out'))`,
    transactionId,
  );
  if (Number(payoutRow?.n) > 0) throw new Error('Share-out payments cannot be reversed here.');
  const db = await getDatabase();

  if (!normalizeText(reason)) {
    throw new Error(
      'A reason is required to reverse a transaction.',
    );
  }

  // Serialize undo operations. A second tap waits for the first operation,
  // then sees that the original transaction has already been reversed.
  await db.execAsync('BEGIN IMMEDIATE;');

  try {
    const original =
      await db.getFirstAsync<FinancialTransactionRecord>(
        `SELECT *
         FROM financial_transactions
         WHERE id = ?
         LIMIT 1`,
        transactionId,
      );

    if (!original) {
      throw new Error(
        'Financial transaction not found.',
      );
    }

    if (Number(original.reversed) === 1) {
      throw new Error(
        'This transaction has already been reversed.',
      );
    }

    const existing =
      await db.getFirstAsync<{ id: number }>(
        `SELECT id
         FROM financial_transaction_reversals
         WHERE original_transaction_id = ?
         LIMIT 1`,
        transactionId,
      );

    if (existing) {
      throw new Error(
        'This transaction already has a reversal.',
      );
    }

    const timestamp = now();

    // The original row is marked reversed below. The paired reversal row is
    // an audit/passbook record only, so it must also be excluded from active
    // financial totals. Otherwise summaries count the inverse a second time.
    const reversal =
      await db.runAsync(
        `INSERT INTO financial_transactions (
          group_id,
          account_type,
          amount,
          reason,
          member_id,
          meeting_id,
          collection_id,
          transaction_type,
          reversed_transaction_id,
          reversed,
          created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, 'reversal', ?, 1, ?)`,
        original.group_id,
        original.account_type,
        -Number(original.amount),
        normalizeText(reason),
        original.member_id,
        original.meeting_id,
        original.collection_id ?? null,
        transactionId,
        timestamp,
      );

    const reversalId = reversal.lastInsertRowId;

    const updateOriginal = await db.runAsync(
      `UPDATE financial_transactions
       SET reversed = 1
       WHERE id = ? AND reversed = 0`,
      transactionId,
    );

    if (Number(updateOriginal.changes ?? 0) !== 1) {
      throw new Error(
        'This transaction has already been reversed.',
      );
    }

    // Update the live account exactly once. Recalculation also excludes both
    // rows (original + audit reversal), so this adjustment is not repeated.
    await db.runAsync(
      `UPDATE financial_accounts
       SET balance = balance - ?,
           updated_at = ?
       WHERE group_id = ?
         AND account_type = ?`,
      Number(original.amount),
      timestamp,
      original.group_id,
      original.account_type,
    );

    await db.runAsync(
      `INSERT INTO financial_transaction_reversals (
        original_transaction_id,
        reversal_transaction_id,
        reason,
        reversed_by,
        created_at
      )
      VALUES (?, ?, ?, ?, ?)`,
      transactionId,
      reversalId,
      normalizeText(reason),
      reversedByMemberId,
      timestamp,
    );

    if (original.member_id !== null) {
      await addPassbookEntry(
        db,
        original.group_id,
        original.member_id,
        original.meeting_id,
        reversalId,
        'reversal',
        -Number(original.amount),
        reason,
      );
    }

    await recordGroupActivity(original.group_id);

    await db.execAsync('COMMIT;');
    return reversalId;
  } catch (error) {
    try {
      await db.execAsync('ROLLBACK;');
    } catch {
      // Preserve the original failure if rollback itself is unavailable.
    }
    throw error;
  }
}

export async function undoFinancialTransaction(
  transactionId: number,
  reversedByMemberId: number | null = null,
  reason = 'Transaction undone',
): Promise<number> {
  return reverseFinancialTransaction(transactionId, reason, reversedByMemberId);
}

export async function getUndoableMeetingTransactions(
  meetingId: number,
): Promise<FinancialTransactionRecord[]> {
  const db = await getDatabase();
  return db.getAllAsync<FinancialTransactionRecord>(
    `SELECT * FROM financial_transactions
     WHERE meeting_id = ? AND reversed = 0
     AND transaction_type <> 'reversal'
     ORDER BY id DESC`,
    meetingId,
  );
}

/* ============================================================
   FINANCIAL SUMMARY / TRANSACTIONS
   ============================================================ */

export async function getMeetingTransactionSummary(
  meetingId: number,
): Promise<MeetingTransactionSummary> {
  const db = await getDatabase();
  await migrateHistoricalLoanRepaymentSplits(db);

  const meeting = await db.getFirstAsync<{ group_id: number }>(
    `SELECT group_id FROM group_meetings WHERE id = ? LIMIT 1`,
    meetingId,
  );
  const setup = meeting
    ? await getVSLASetupRules(meeting.group_id)
    : null;
  const allowSocialFundForLoans =
    Number(setup?.allow_social_fund_for_loans ?? 0) === 1;
  const allowExternalFundForLoans =
    Number(setup?.allow_external_fund_for_loans ?? 0) === 1;
  const allowFinesForLoans =
    Number(setup?.allow_fines_for_loans ?? 1) === 1;
  const allowOtherIncomeForLoans =
    Number(setup?.allow_other_income_for_loans ?? 1) === 1;

  const rows = await db.getAllAsync<{
    account_type: string;
    transaction_type: string;
    original_transaction_type: string | null;
    amount: number;
    repayment_principal: number | null;
    member_id: number | null;
  }>(
    `SELECT
       ft.account_type,
       ft.transaction_type,
       original.transaction_type AS original_transaction_type,
       ft.amount,
       ft.repayment_principal,
       ft.member_id
     FROM financial_transactions ft
     LEFT JOIN financial_transactions original
       ON ft.transaction_type = 'reversal'
      AND original.id = ft.reversed_transaction_id
     WHERE ft.meeting_id = ? AND ft.reversed = 0`,
    meetingId,
  );

  let savings = 0;
  let fines = 0;
  let loanRepayment = 0;
  let loanRepaymentPrincipal = 0;
  let socialFund = 0;
  let externalFund = 0;
  let externalRepaid = 0;
  const otherIncomeRow = meeting
    ? await db.getFirstAsync<{ total: number }>(
        `SELECT COALESCE(SUM(amount), 0) AS total
         FROM manual_fund_entries
         WHERE meeting_id = ? AND group_id = ? AND is_deleted = 0
           AND category = 'other_income'`,
        meetingId,
        meeting.group_id,
      )
    : null;
  const otherIncome = Number(otherIncomeRow?.total) || 0;
  let directLoanFundIncome = 0;
  let loanDisbursement = 0;
  let miscellaneousExpense = 0;
  let insuranceFund = 0;
  let totalCollected = otherIncome;

  for (const row of rows) {
    const amount = Number(row.amount) || 0;
    const effectiveType = row.transaction_type === 'reversal'
      ? (row.original_transaction_type || 'reversal')
      : row.transaction_type;

    if (row.account_type === 'savings' && effectiveType !== 'reversal' && effectiveType !== 'loan_issued') {
      savings += amount;
      totalCollected += amount;
    }

    // A fine assessment is not cash collected. Fine-payment reversals
    // are mapped to their original transaction type and subtract normally.
    if (
      row.account_type === 'fines' &&
      row.member_id !== null &&
      effectiveType === 'fine_payment'
    ) {
      fines += amount;
      totalCollected += amount;
    }

    if (
      row.account_type === 'loan_repayment' &&
      effectiveType === 'loan_repayment'
    ) {
      loanRepayment += amount;
      loanRepaymentPrincipal += Number(row.repayment_principal ?? 0) || 0;
      totalCollected += amount;
    }

    if (row.account_type === 'social_fund' && effectiveType !== 'reversal') {
      socialFund += amount;
      totalCollected += amount;
    }

    if (row.account_type === 'external_fund' && effectiveType === 'external_repayment') {
      // Repayments are stored negative; they are money out, not a collection.
      externalRepaid -= amount;
    } else if (row.account_type === 'external_fund' && effectiveType !== 'reversal') {
      externalFund += amount;
      totalCollected += amount;
    }

    if (
      row.account_type === 'loan_fund' &&
      effectiveType === 'loan_issued'
    ) {
      // Loan disbursements are negative. A positive reversal reduces the
      // net disbursement amount rather than being counted as a collection.
      loanDisbursement -= amount;
    } else if (
      row.account_type === 'loan_fund' &&
      effectiveType !== 'reversal' &&
      effectiveType !== 'loan_issued'
    ) {
      directLoanFundIncome += amount;
      totalCollected += amount;
    }

    if (row.account_type === 'insurance_fund') {
      insuranceFund += amount;
      if (effectiveType === 'insurance_contribution') {
        totalCollected += amount;
      }
    }

    if (
      row.account_type === 'expenditure_fund' &&
      effectiveType === 'expenditure'
    ) {
      // Expenses are negative; a reversal offsets the original expense.
      miscellaneousExpense -= amount;
    }
  }

  // Insurance remains separate. Social Fund and External Fund collections
  // enter the Loan Fund only when the group's Setup Rules explicitly allow it.
  // Loan disbursements reduce the available Loan Fund.
  const loanFundCollections =
    savings +
    (allowFinesForLoans ? fines : 0) +
    loanRepaymentPrincipal +
    (allowSocialFundForLoans ? socialFund : 0) +
    (allowExternalFundForLoans ? externalFund : 0) +
    (allowOtherIncomeForLoans ? otherIncome : 0) +
    directLoanFundIncome;
  const loanFund = Math.max(
    0,
    loanFundCollections - loanDisbursement - (allowExternalFundForLoans ? externalRepaid : 0),
  );

  return {
    savings,
    fines,
    loanRepayment,
    socialFund,
    externalFund,
    externalRepaid,
    otherIncome,
    directLoanFundIncome,
    loanDisbursement,
    loanFundCollections,
    totalCollected,
    miscellaneousExpense,
    loanFund,
    insuranceFund,
    transactionCount: rows.length,
  };
}

async function recalculateFinancialAccountsForGroup(
  db: SQLite.SQLiteDatabase,
  groupId: number,
): Promise<void> {
  db = unguarded(db); // housekeeping: also runs while read-only
  await ensureFinancialAccountsForGroup(db, groupId);

  // Older app versions left reversal rows active (reversed = 0). The original
  // transaction was already marked reversed, so counting that inverse row
  // applied a second deduction. Reversal rows are audit/passbook records and
  // must never be included as active financial transactions.
  await db.runAsync(
    `UPDATE financial_transactions
     SET reversed = 1
     WHERE group_id = ?
       AND transaction_type = 'reversal'
       AND reversed = 0`,
    groupId,
  );

  const totals = await db.getAllAsync<{
    account_type: string;
    transaction_type: string;
    total: number;
  }>(
    `SELECT ft.account_type, ft.transaction_type, COALESCE(SUM(ft.amount), 0) AS total
     FROM financial_transactions ft
     WHERE ft.group_id = ? AND ft.reversed = 0
       AND ${HISTORICAL_SUPERSEDED_TRANSACTION_FILTER}
     GROUP BY ft.account_type, ft.transaction_type`,
    groupId,
  );

  const balances: Record<FinancialAccountType, number> = {
    savings: 0,
    loan_fund: 0,
    loan_repayment: 0,
    social_fund: 0,
    fines: 0,
    external_fund: 0,
    expenditure_fund: 0,
    insurance_fund: 0,
  };

  for (const row of totals) {
    const value = Number(row.total) || 0;
    if (row.account_type === 'savings') balances.savings += value;
    if (row.account_type === 'loan_repayment') balances.loan_repayment += value;
    if (row.account_type === 'social_fund') balances.social_fund += value;
    if (
      row.account_type === 'fines' &&
      row.transaction_type === 'fine_payment'
    ) {
      balances.fines += value;
    }
    if (row.account_type === 'external_fund') balances.external_fund += value;
    if (row.account_type === 'expenditure_fund') balances.expenditure_fund += value;
    if (row.account_type === 'insurance_fund') balances.insurance_fund += value;
    if (row.account_type === 'loan_fund' && row.transaction_type !== 'loan_issued') balances.loan_fund += value;
  }

  // Opening group balance = the group's total savings on the day it started
  // using Ebadsave (the sum of the members' opening savings). It is part of
  // Total Savings and of the Loan Fund. A member whose old savings lines were
  // imported one by one is not counted twice.
  const openingSavings = await db.getFirstAsync<{ total: number }>(
    `SELECT COALESCE(SUM(o.opening_savings), 0) AS total
     FROM member_opening_balances o
     WHERE o.group_id = ?
       AND NOT EXISTS (
         SELECT 1 FROM historical_transaction_imports h
         WHERE h.group_id = o.group_id AND h.member_id = o.member_id
           AND h.historical_type = 'savings' AND COALESCE(h.is_deleted, 0) = 0
       )
       AND NOT EXISTS (
         SELECT 1
         FROM historical_migration_approvals a
         JOIN historical_migration_drafts d ON d.id = a.draft_id AND d.group_id = a.group_id
         WHERE a.group_id = o.group_id AND a.verified_member_id = o.member_id
           AND a.posting_kind = 'opening_savings_balance'
           AND d.category = 'savings' AND d.status = 'approved'
           AND EXISTS (
             SELECT 1 FROM historical_migration_drafts newer
             WHERE newer.group_id = d.group_id AND newer.member_id = d.member_id
               AND newer.category = 'savings' AND newer.status = 'approved'
               AND (newer.import_id > d.import_id
                 OR (newer.import_id = d.import_id AND newer.id > d.id))
           )
       )`,
    groupId,
  );
  balances.savings += Number(openingSavings?.total) || 0;

  // Loan Fund follows the agreed formula: savings + paid fines + permitted
  // collections + repayment principal (not interest) - loan disbursements.
  // Insurance is separate. Expenditure Fund is also tracked separately and
  // is not subtracted from the Loan Fund formula.
  const issued = await db.getFirstAsync<{ total: number }>(
    `SELECT COALESCE(SUM(ABS(amount)), 0) AS total
     FROM financial_transactions
     WHERE group_id = ? AND account_type = 'loan_fund'
       AND transaction_type = 'loan_issued' AND reversed = 0`,
    groupId,
  );
  const issuedAmount = Number(issued?.total) || 0;

  const setup = await getVSLASetupRules(groupId);
  const allowSocialFundForLoans =
    Number(setup?.allow_social_fund_for_loans ?? 0) === 1;
  const allowExternalFundForLoans =
    Number(setup?.allow_external_fund_for_loans ?? 0) === 1;
  const allowFinesForLoans =
    Number(setup?.allow_fines_for_loans ?? 1) === 1;
  const allowOtherIncomeForLoans =
    Number(setup?.allow_other_income_for_loans ?? 1) === 1;
  const otherIncomeRow = await db.getFirstAsync<{ total: number }>(
    `SELECT COALESCE(SUM(amount), 0) AS total
     FROM manual_fund_entries
     WHERE group_id = ? AND is_deleted = 0 AND category = 'other_income'`,
    groupId,
  );
  const otherIncome = Number(otherIncomeRow?.total) || 0;

  const principalRepayments = await db.getFirstAsync<{ total: number }>(
    `SELECT COALESCE(SUM(ft.repayment_principal), 0) AS total
     FROM financial_transactions ft
     WHERE group_id = ? AND account_type = 'loan_repayment'
       AND transaction_type = 'loan_repayment' AND reversed = 0
       AND ${HISTORICAL_SUPERSEDED_TRANSACTION_FILTER}`,
    groupId,
  );
  balances.loan_fund = Math.max(
    0,
    balances.savings +
      (allowFinesForLoans ? balances.fines : 0) +
      (allowSocialFundForLoans ? balances.social_fund : 0) +
      (allowExternalFundForLoans ? balances.external_fund : 0) +
      (allowOtherIncomeForLoans ? otherIncome : 0) +
      balances.loan_fund +
      (Number(principalRepayments?.total) || 0) -
      issuedAmount -
      (await getProfitPaidOut(db, groupId, true)),
  );

  const timestamp = now();
  for (const accountType of FINANCIAL_ACCOUNT_TYPES) {
    await db.runAsync(
      `UPDATE financial_accounts
       SET balance = ?, updated_at = ?
       WHERE group_id = ? AND account_type = ? AND balance IS NOT ?`,
      balances[accountType], timestamp, groupId, accountType, balances[accountType],
    );
  }
}

export async function getFinancialSummary(
  groupId: number,
): Promise<FinancialSummary> {
  const db = await getDatabase();

  await recalculateFinancialAccountsForGroup(db, groupId);

  const rows =
    await db.getAllAsync<{
      account_type: string;
      balance: number;
    }>(
      `SELECT account_type, balance
       FROM financial_accounts
       WHERE group_id = ?`,
      groupId,
    );

  const balances: Record<
    FinancialAccountType,
    number
  > = {
    savings: 0,
    loan_fund: 0,
    loan_repayment: 0,
    social_fund: 0,
    fines: 0,
    external_fund: 0,
    expenditure_fund: 0,
    insurance_fund: 0,
  };

  for (const row of rows) {
    if (
      isFinancialAccountType(
        row.account_type,
      )
    ) {
      balances[row.account_type] =
        Number(row.balance) || 0;
    }
  }

  const partial = {
    savings: balances.savings,
    loanFund: balances.loan_fund,
    loanRepayment: balances.loan_repayment,
    socialFund: balances.social_fund,
    fines: balances.fines,
    externalFund: balances.external_fund,
    expenditureFund: balances.expenditure_fund,
    insuranceFund: balances.insurance_fund,
  };

  const totalFund = await getTotalFund(groupId);
  return {
    ...partial,
    loanFund: totalFund.loanFund,
    fundBalance: totalFund.totalFund,
  };
}

export async function getFinancialTransactions(
  groupId: number,
): Promise<FinancialTransactionRecord[]> {
  const db = await getDatabase();

  return db.getAllAsync<FinancialTransactionRecord>(
    `SELECT *
     FROM financial_transactions
     WHERE group_id = ?
     ORDER BY created_at DESC, id DESC`,
    groupId,
  );
}

export async function getFinancialTransactionsByAccount(
  groupId: number,
  accountType: string,
): Promise<FinancialTransactionRecord[]> {
  const db = await getDatabase();

  return db.getAllAsync<FinancialTransactionRecord>(
    `SELECT *
     FROM financial_transactions
     WHERE group_id = ?
     AND account_type = ?
     ORDER BY created_at DESC, id DESC`,
    groupId,
    accountType,
  );
}

/* ============================================================
   RECEIPTS
   ============================================================ */

export async function createReceipt(
  groupId: number,
  memberId: number | null,
  meetingId: number | null,
  collectionId: number | null,
  transactionId: number | null,
  amount: number,
  description: string,
): Promise<ReceiptRecord> {
  const db = await getDatabase();

  if (
    !Number.isFinite(amount) ||
    amount <= 0
  ) {
    throw new Error(
      'Receipt amount must be greater than zero.',
    );
  }

  if (!normalizeText(description)) {
    throw new Error(
      'Receipt description is required.',
    );
  }

  const receiptNumber =
    `KYA-R-${Date.now()}-${Math.floor(
      Math.random() * 1000,
    )}`;

  const result =
    await db.runAsync(
      `INSERT INTO receipts (
        group_id,
        member_id,
        meeting_id,
        collection_id,
        transaction_id,
        receipt_number,
        amount,
        description,
        created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      groupId,
      memberId,
      meetingId,
      collectionId,
      transactionId,
      receiptNumber,
      amount,
      normalizeText(description),
      now(),
    );

  const receipt =
    await db.getFirstAsync<ReceiptRecord>(
      `SELECT *
       FROM receipts
       WHERE id = ?`,
      result.lastInsertRowId,
    );

  if (!receipt) {
    throw new Error(
      'Receipt could not be created.',
    );
  }

  return receipt;
}

export async function getReceipt(
  receiptId: number,
): Promise<ReceiptRecord | null> {
  const db = await getDatabase();

  return db.getFirstAsync<ReceiptRecord>(
    `SELECT *
     FROM receipts
     WHERE id = ?
     LIMIT 1`,
    receiptId,
  );
}

/* ============================================================
   NOTIFICATIONS / FALLBACK
   ============================================================ */

export async function queueNotification(
  groupId: number,
  memberId: number | null,
  notificationType: string,
  title: string,
  message: string,
  priority = 'normal',
): Promise<number> {
  const db = await getDatabase();

  const result =
    await db.runAsync(
      `INSERT INTO notification_queue (
        group_id,
        member_id,
        notification_type,
        priority,
        title,
        message,
        created_at,
        status,
        attempts,
        fallback_used
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, 0)`,
      groupId,
      memberId,
      notificationType,
      priority,
      normalizeText(title),
      normalizeText(message),
      now(),
    );

  return result.lastInsertRowId;
}

export async function markNotificationDelivered(
  notificationId: number,
  channel: string,
): Promise<void> {
  const db = await getDatabase();

  await db.runAsync(
    `INSERT INTO notification_delivery (
      notification_id,
      channel,
      delivered_at,
      status
    )
    VALUES (?, ?, ?, 'delivered')`,
    notificationId,
    channel,
    now(),
  );

  await db.runAsync(
    `UPDATE notification_queue
     SET status = 'delivered'
     WHERE id = ?`,
    notificationId,
  );
}

export async function markNotificationFailed(
  notificationId: number,
  channel: string,
  errorMessage = '',
): Promise<void> {
  const db = await getDatabase();

  await db.runAsync(
    `INSERT INTO notification_delivery (
      notification_id,
      channel,
      delivered_at,
      status,
      error_message
    )
    VALUES (?, ?, NULL, 'failed', ?)`,
    notificationId,
    channel,
    errorMessage,
  );

  await db.runAsync(
    `UPDATE notification_queue
     SET
       attempts = attempts + 1,
       last_attempt_at = ?,
       status = 'fallback'
     WHERE id = ?`,
    now(),
    notificationId,
  );

  await db.runAsync(
    `UPDATE notification_queue
     SET fallback_used = 1
     WHERE id = ?`,
    notificationId,
  );
}

export async function getPendingNotifications(
  groupId: number,
): Promise<any[]> {
  const db = await getDatabase();

  return db.getAllAsync(
    `SELECT *
     FROM notification_queue
     WHERE group_id = ?
     AND status IN ('pending', 'fallback')
     ORDER BY
       CASE priority
         WHEN 'high' THEN 1
         WHEN 'normal' THEN 2
         ELSE 3
       END,
       id ASC`,
    groupId,
  );
}

/* ============================================================
   MEETING HELPERS
   ============================================================ */

async function getNextMeetingNumber(
  db: SQLite.SQLiteDatabase,
  groupId: number,
): Promise<number> {
  const row =
    await db.getFirstAsync<{
      maximum: number | null;
    }>(
      `SELECT MAX(meeting_number) AS maximum
       FROM group_meetings
       WHERE group_id = ?`,
      groupId,
    );

  return (row?.maximum ?? 0) + 1;
}

async function getCycleNumberForMeeting(
  db: SQLite.SQLiteDatabase,
  groupId: number,
  meetingNumber: number,
): Promise<number> {
  const rules =
    await getVSLASetupRules(groupId);

  const frequency = String(rules?.meeting_frequency ?? '').toLowerCase();
  const meetingsPerCycle = frequency.startsWith('twice_')
    ? 24
    : frequency.includes('monthly')
      ? 12
      : frequency.includes('weekly')
        ? 52
        : frequency === 'biweekly'
          ? 26
          : 1;

  return (
    Math.floor(
      (meetingNumber - 1) /
        meetingsPerCycle,
    ) + 1
  );
}

async function addMeetingAudit(
  db: SQLite.SQLiteDatabase,
  groupId: number,
  meetingId: number,
  meetingNumber: number,
  cycleNumber: number,
  action: string,
  actorMemberId: number | null,
  details = '',
): Promise<void> {
  await db.runAsync(
    `INSERT INTO meeting_audit_records (
      group_id,
      cycle_number,
      meeting_id,
      meeting_number,
      action,
      actor_member_id,
      details,
      created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    groupId,
    cycleNumber,
    meetingId,
    meetingNumber,
    action,
    actorMemberId,
    normalizeText(details),
    now(),
  );
}

/* ============================================================
   MEETINGS
   ============================================================ */

export async function getOpenMeeting(
  groupId: number,
): Promise<GroupMeetingRecord | null> {
  const db = await getDatabase();

  return db.getFirstAsync<GroupMeetingRecord>(
    `SELECT *
     FROM group_meetings
     WHERE group_id = ?
     AND status = 'open'
     ORDER BY meeting_number DESC
     LIMIT 1`,
    groupId,
  );
}

/**
 * Records one cancelled meeting date, or a No Meeting period (periodEnd given).
 * Loans due on that date / inside that period move to the next meeting date.
 * One date: interest is frozen until the next meeting date. Period: frozen only
 * during the period. The loan is due on the next meeting date, with no extra grace.
 * The freeze is date based, so it ends by itself.
 */
export async function postponeMeetingDate(
  groupId: number,
  authorizedByMemberId: number,
  originalMeetingDate: string,
  rescheduledMeetingDate: string,
  reason: string,
  passcode: string,
  periodEndDate?: string,
): Promise<{ postponementId: number; protectedLoanCount: number; daysPostponed: number; frozenLoanCount: number; newRepaymentDate: string }> {
  const db = await getDatabase();
  const originalDate = dateOnly(originalMeetingDate);
  const newDate = dateOnly(rescheduledMeetingDate);
  const cleanReason = normalizeText(reason);
  if (!originalDate || !newDate) throw new Error('Enter both meeting dates in YYYY-MM-DD format.');
  const originalParsed = new Date(`${originalDate}T00:00:00.000Z`);
  const newParsed = new Date(`${newDate}T00:00:00.000Z`);
  if (!Number.isFinite(originalParsed.getTime()) || originalParsed.toISOString().slice(0, 10) !== originalDate ||
      !Number.isFinite(newParsed.getTime()) || newParsed.toISOString().slice(0, 10) !== newDate) {
    throw new Error('One or both meeting dates are not valid calendar dates.');
  }
  const periodEnd = periodEndDate === undefined ? originalDate : dateOnly(periodEndDate);
  if (!periodEnd || new Date(`${periodEnd}T00:00:00.000Z`).toISOString().slice(0, 10) !== periodEnd) {
    throw new Error('Enter the end of the No Meeting period in YYYY-MM-DD format.');
  }
  if (periodEnd < originalDate) throw new Error('The No Meeting period cannot end before it starts.');
  if (newDate <= periodEnd) throw new Error('The next meeting date must be after the cancelled date or period.');
  const freezeUntil = periodEndDate === undefined ? newDate : periodEnd;
  if (!cleanReason) throw new Error('A reason for postponing the meeting is required.');

  const actor = await db.getFirstAsync<{ status: string; role: string | null; assigned_roles: string | null; is_super_user: number | null }>(
    `SELECT status, role, assigned_roles, is_super_user FROM members WHERE id = ? AND group_id = ? LIMIT 1`,
    authorizedByMemberId, groupId,
  );
  const roles = (actor?.assigned_roles || '').split(',').map((value) => value.trim().toLowerCase()).filter(Boolean);
  if (!actor || String(actor.status).toLowerCase() !== 'active' ||
      (!(Number(actor.is_super_user) === 1) && String(actor.role || '').toLowerCase() !== 'executive' && roles.length === 0)) {
    throw new Error('Only an active group executive can record a meeting postponement.');
  }
  const openMeeting = await getOpenMeeting(groupId);
  if (openMeeting) throw new Error('Close the currently open meeting before postponing another meeting date.');

  const daysPostponed = daysBetweenDates(originalDate, newDate);
  const existing = await db.getFirstAsync<{ id: number }>(
    `SELECT id FROM meeting_postponements WHERE group_id = ?
       AND original_meeting_date <= ? AND COALESCE(period_end, original_meeting_date) >= ? LIMIT 1`,
    groupId, periodEnd, originalDate,
  );
  if (existing) throw new Error('A meeting in these dates has already been cancelled.');

  // The executive must SIGN with their own PIN. Nothing below runs (no freeze, no date change) unless it is correct.
  const signature = await verifyMemberPasscode(authorizedByMemberId, groupId, passcode);
  if (!signature.success) throw new Error('Executive PIN could not be verified. The meeting was NOT postponed.');
  if (signature.memberRole !== 'executive') throw new Error('Only an executive can sign a meeting postponement. The meeting was NOT postponed.');

  await db.execAsync('BEGIN TRANSACTION;');
  try {
    const affectedLoans = await db.getAllAsync<{ id: number; due_date: string; member_id: number }>(
      `SELECT id, due_date, member_id FROM loan_records
       WHERE group_id = ? AND status IN ('active', 'frozen')
         AND (date(due_date) BETWEEN date(?) AND date(?) OR id IN (
           SELECT loan_id FROM loan_repayment_schedule
           WHERE date(due_date) BETWEEN date(?) AND date(?) AND is_voided = 0
             AND (principal_paid + 0.000001 < principal_due OR interest_paid + 0.000001 < interest_due)
         ))`,
      groupId, originalDate, periodEnd, originalDate, periodEnd,
    );
    const frozenLoans: FrozenLoan[] = [];
    for (const loan of affectedLoans) {
      const loanId = Number(loan.id);
      const dueDate = dateOnly(loan.due_date) ?? originalDate;

      const instalments = await db.getAllAsync<{ id: number; due_date: string; status: string; principal_paid: number; interest_paid: number }>(
        `SELECT id, due_date, status, principal_paid, interest_paid FROM loan_repayment_schedule
         WHERE loan_id = ? AND date(due_date) BETWEEN date(?) AND date(?) AND is_voided = 0
           AND (principal_paid + 0.000001 < principal_due OR interest_paid + 0.000001 < interest_due)
         ORDER BY due_date`,
        loanId, originalDate, periodEnd,
      );
      for (const item of instalments) {
        const nextStatus = item.status === 'overdue'
          ? ((Number(item.principal_paid) + Number(item.interest_paid)) > 0 ? 'partial' : 'pending')
          : item.status;
        await db.runAsync(
          `UPDATE loan_repayment_schedule SET due_date = ?, status = ?, updated_at = ? WHERE id = ?`,
          newDate, nextStatus, now(), item.id,
        );
      }

      // The final date moves when it falls in the cancelled dates, or before the next meeting date.
      const finalMoves = dueDate >= originalDate && dueDate < newDate;
      if (finalMoves) {
        await db.runAsync(`UPDATE loan_records SET due_date = ?, updated_at = ? WHERE id = ?`, newDate, now(), loanId);
      }
      const originalDueDate = finalMoves ? dueDate : (dateOnly(instalments[0]?.due_date) ?? originalDate);
      frozenLoans.push({ memberId: Number(loan.member_id), loanId, originalDueDate, newDueDate: newDate });

      await addLoanAudit(db, groupId, loanId, authorizedByMemberId, 'loan_frozen_meeting_postponed', {
        originalMeetingDate: originalDate, periodEnd, nextMeetingDate: newDate, previousDueDate: originalDueDate, reason: cleanReason,
      });
    }

    // Old-book loans have no contract. Their recorded date is left as written and
    // moves when read (applyMeetingPostponements) once this row is saved.
    const contractMembers = await db.getAllAsync<{ member_id: number }>(
      `SELECT DISTINCT member_id FROM loan_records WHERE group_id = ? AND status IN ('active', 'frozen')`,
      groupId,
    );
    const hasContract = new Set(contractMembers.map((row) => Number(row.member_id)));
    const activeMembers = await db.getAllAsync<{ id: number }>(
      `SELECT id FROM members WHERE group_id = ? AND LOWER(status) = 'active'`,
      groupId,
    );
    for (const member of activeMembers) {
      const memberId = Number(member.id);
      if (hasContract.has(memberId)) continue;
      const due = dateOnly(await getMemberLoanDueDate(groupId, memberId));
      if (due && due >= originalDate && due <= periodEnd && (await getMemberLoanBalance(groupId, memberId)).balance > 0) {
        frozenLoans.push({ memberId, loanId: null, originalDueDate: due, newDueDate: newDate });
      }
    }
    const protectedLoanCount = frozenLoans.length;

    const inserted = await db.runAsync(
      `INSERT INTO meeting_postponements (
        group_id, original_meeting_date, rescheduled_meeting_date, reason,
        authorized_by_member_id, created_at, protected_loan_count, frozen_loans_json, period_end, freeze_until
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      groupId, originalDate, newDate, cleanReason, authorizedByMemberId, now(), protectedLoanCount,
      JSON.stringify(frozenLoans), periodEnd, freezeUntil,
    );
    const postponementId = Number(inserted.lastInsertRowId);
    await db.runAsync(
      `INSERT INTO member_transaction_signatures (member_id, transaction_type, transaction_id, signed_at)
       VALUES (?, 'meeting_postponement', ?, ?)`,
      authorizedByMemberId, postponementId, now(),
    );
    await db.execAsync('COMMIT;');
    return {
      postponementId,
      protectedLoanCount,
      daysPostponed,
      frozenLoanCount: protectedLoanCount,
      newRepaymentDate: newDate,
    };
  } catch (error) {
    await db.execAsync('ROLLBACK;');
    throw error;
  }
}

export async function getLastConcludedMeeting(
  groupId: number,
): Promise<GroupMeetingRecord | null> {
  const db = await getDatabase();

  return db.getFirstAsync<GroupMeetingRecord>(
    `SELECT *
     FROM group_meetings
     WHERE group_id = ?
     AND status = 'closed'
     ORDER BY meeting_number DESC
     LIMIT 1`,
    groupId,
  );
}

export async function getMeetingByNumber(
  groupId: number,
  meetingNumber: number,
): Promise<GroupMeetingRecord | null> {
  const db = await getDatabase();

  return db.getFirstAsync<GroupMeetingRecord>(
    `SELECT *
     FROM group_meetings
     WHERE group_id = ?
     AND meeting_number = ?
     LIMIT 1`,
    groupId,
    meetingNumber,
  );
}

export async function getMeetingSummary(
  meetingId: number,
): Promise<MeetingSummaryRecord | null> {
  const db = await getDatabase();

  return db.getFirstAsync<MeetingSummaryRecord>(
    `SELECT
      gm.id AS meeting_id,
      gm.meeting_number,
      gm.cycle_number,
      gm.meeting_date,
      gm.opened_at,
      gm.closed_at,
      gm.status,
      COALESCE(mc.total_savings, 0)
        AS total_savings,
      COALESCE(mc.loan_fund, 0)
        AS loan_fund,
      COALESCE(mc.group_fund, 0)
        AS group_fund,
      COALESCE(mc.insurance_fund, 0)
        AS insurance_fund,
      gm.summary_approved,
      COALESCE(gm.previous_meeting_editable, 0) AS previous_meeting_editable
     FROM group_meetings gm
     LEFT JOIN meeting_closures mc
       ON mc.meeting_id = gm.id
     WHERE gm.id = ?
     ORDER BY mc.id DESC
     LIMIT 1`,
    meetingId,
  );
}

/* ============================================================
   PREVIOUS MEETING REVIEW
   ============================================================ */

export async function getPreviousMeetingReviewMode(
  groupId: number,
): Promise<{
  meeting: GroupMeetingRecord | null;
  mode: 'none' | 'read_only' | 'read_edit';
}> {
  const db = await getDatabase();

  const meeting =
    await getLastConcludedMeeting(groupId);

  if (!meeting) {
    return {
      meeting: null,
      mode: 'none',
    };
  }

  return {
    meeting,
    mode:
      meeting.previous_meeting_editable === 1
        ? 'read_edit'
        : 'read_only',
  };
}

export async function markPreviousMeetingReviewed(
  meetingId: number,
  editable = true,
): Promise<void> {
  const db = await getDatabase();

  const meeting =
    await db.getFirstAsync<GroupMeetingRecord>(
      `SELECT *
       FROM group_meetings
       WHERE id = ?
       LIMIT 1`,
      meetingId,
    );

  if (!meeting) {
    throw new Error('Meeting not found.');
  }

  if (meeting.status !== 'closed') {
    throw new Error(
      'Only a concluded meeting can be reviewed.',
    );
  }

  await db.runAsync(
    `UPDATE group_meetings
     SET
       previous_meeting_reviewed = 1,
       previous_meeting_editable = ?
     WHERE id = ?`,
    editable ? 1 : 0,
    meetingId,
  );
}

export async function lockPreviousMeetingForNewMeeting(
  meetingId: number,
): Promise<void> {
  const db = await getDatabase();

  await db.runAsync(
    `UPDATE group_meetings
     SET
       previous_meeting_editable = 0
     WHERE id = ?
     AND status = 'closed'`,
    meetingId,
  );
}

/* ============================================================
   APPROVE MEETING SUMMARY
   ============================================================ */

export async function approveMeetingSummary(
  meetingId: number,
  executiveMemberId: number,
): Promise<void> {
  const db = await getDatabase();

  const meeting =
    await db.getFirstAsync<GroupMeetingRecord>(
      `SELECT *
       FROM group_meetings
       WHERE id = ?
       LIMIT 1`,
      meetingId,
    );

  if (!meeting) {
    throw new Error('Meeting not found.');
  }

  if (meeting.status !== 'closed') {
    throw new Error(
      'Only a concluded meeting can have its summary approved.',
    );
  }

  const executive =
    await db.getFirstAsync<{
      id: number;
      role: string;
      status: string;
    }>(
      `SELECT id, role, status
       FROM members
       WHERE id = ?
       AND group_id = ?
       LIMIT 1`,
      executiveMemberId,
      meeting.group_id,
    );

  if (!executive) {
    throw new Error(
      'Executive member was not found in this group.',
    );
  }

  if (
    executive.status !== 'active' ||
    executive.role.toLowerCase() !==
      'executive'
  ) {
    throw new Error(
      'Only an active executive can approve the meeting summary.',
    );
  }

  const timestamp = now();

  await db.runAsync(
    `UPDATE group_meetings
     SET
       summary_approved = 1,
       summary_approved_by = ?,
       summary_approved_at = ?
     WHERE id = ?`,
    executiveMemberId,
    timestamp,
    meetingId,
  );

  await addMeetingAudit(
    db,
    meeting.group_id,
    meeting.id,
    meeting.meeting_number,
    meeting.cycle_number,
    'summary_approved',
    executiveMemberId,
  );
}

/* ============================================================
   AUTOMATIC MEMBER FINES
   ============================================================

   Assessed fines are member liabilities only. They do NOT increase the
   group's cash/fines balance until the member actually pays the fine.
*/

async function hasAutomaticFine(
  db: SQLite.SQLiteDatabase,
  groupId: number,
  memberId: number,
  meetingId: number,
  reason: string,
): Promise<boolean> {
  const existing = await db.getFirstAsync<{ id: number }>(
    `SELECT id
     FROM financial_transactions
     WHERE group_id = ?
       AND member_id = ?
       AND meeting_id = ?
       AND account_type = 'fines'
       AND transaction_type = 'fine'
       AND reason = ?
       AND reversed = 0
     LIMIT 1`,
    groupId, memberId, meetingId, reason,
  );
  return Boolean(existing);
}

async function addAutomaticFineIfNeeded(
  groupId: number, memberId: number, meetingId: number,
  amount: number, reason: string,
): Promise<void> {
  if (!Number.isFinite(amount) || amount <= 0) return;
  const db = await getDatabase();
  if (await hasAutomaticFine(db, groupId, memberId, meetingId, reason)) return;
  await recordFine(groupId, amount, reason, memberId, meetingId);
}

async function applyAutomaticAttendanceFine(
  groupId: number, memberId: number, meetingId: number,
  attendanceStatus: 'present' | 'late' | 'absent',
): Promise<void> {
  const setup = await getVSLASetupRules(groupId);
  if (attendanceStatus === 'late') {
    await addAutomaticFineIfNeeded(groupId, memberId, meetingId, Number(setup?.late_fine ?? 0), 'Late attendance fine');
  }
  if (attendanceStatus === 'absent') {
    await addAutomaticFineIfNeeded(groupId, memberId, meetingId, Number(setup?.absence_fine ?? 0), 'Absence fine');
  }
}

async function applyAutomaticMeetingActivityFines(
  groupId: number, meetingId: number,
): Promise<void> {
  const db = await getDatabase();
  const setup = await getVSLASetupRules(groupId);
  if (!setup) return;

  const members = await db.getAllAsync<{ id: number }>(
    `SELECT id FROM members WHERE group_id = ? AND status = 'active' ORDER BY id ASC`,
    groupId,
  );

  for (const member of members) {
    const savings = await db.getFirstAsync<{ total: number }>(
      `SELECT COALESCE(SUM(amount), 0) AS total
       FROM financial_transactions
       WHERE group_id = ? AND member_id = ? AND meeting_id = ?
         AND account_type = 'savings' AND transaction_type IN ('savings_contribution', 'cycle_payout', 'cycle_retained') AND reversed = 0`,
      groupId, member.id, meetingId,
    );

    if (Number(setup.non_saving_fine) > 0 && Number(savings?.total ?? 0) <= 0) {
      await addAutomaticFineIfNeeded(groupId, member.id, meetingId, Number(setup.non_saving_fine), 'Non-saving fine');
    }

    const currentMeeting = await db.getFirstAsync<{ meeting_number: number }>(
      `SELECT meeting_number FROM group_meetings WHERE id = ? LIMIT 1`,
      meetingId,
    );

    const priorLoan = await db.getFirstAsync<{ issued: number; repaid: number }>(
      `SELECT
         COALESCE(SUM(CASE WHEN t.transaction_type = 'loan_issued' THEN ABS(t.amount) ELSE 0 END), 0) AS issued,
         COALESCE(SUM(CASE WHEN t.transaction_type = 'loan_repayment' THEN t.amount ELSE 0 END), 0) AS repaid
       FROM financial_transactions t
       LEFT JOIN group_meetings gm ON gm.id = t.meeting_id
       WHERE t.group_id = ?
         AND t.member_id = ?
         AND t.reversed = 0
         AND (gm.meeting_number < ? OR t.meeting_id IS NULL)`,
      groupId, member.id, Number(currentMeeting?.meeting_number ?? 0),
    );

    const priorLoanBalance = Math.max(
      0,
      Number(priorLoan?.issued ?? 0) - Number(priorLoan?.repaid ?? 0),
    );

    const repayment = await db.getFirstAsync<{ total: number }>(
      `SELECT COALESCE(SUM(amount), 0) AS total
       FROM financial_transactions
       WHERE group_id = ? AND member_id = ? AND meeting_id = ?
         AND account_type = 'loan_repayment' AND transaction_type = 'loan_repayment' AND reversed = 0`,
      groupId, member.id, meetingId,
    );

    if (Number(setup.non_loan_repayment_fine) > 0 && priorLoanBalance > 0 && Number(repayment?.total ?? 0) <= 0) {
      await addAutomaticFineIfNeeded(groupId, member.id, meetingId, Number(setup.non_loan_repayment_fine), 'Non-loan-repayment fine');
    }

    const insurance = await db.getFirstAsync<{ total: number }>(
      `SELECT COALESCE(SUM(amount), 0) AS total
       FROM financial_transactions
       WHERE group_id = ? AND member_id = ? AND meeting_id = ?
         AND account_type = 'insurance_fund' AND transaction_type = 'insurance_contribution' AND reversed = 0`,
      groupId, member.id, meetingId,
    );

    if (
      Number(setup.insurance_contribution_amount ?? 0) > 0 &&
      Number(setup.non_insurance_contribution) > 0 &&
      Number(insurance?.total ?? 0) < Number(setup.insurance_contribution_amount)
    ) {
      await addAutomaticFineIfNeeded(groupId, member.id, meetingId, Number(setup.non_insurance_contribution), 'Non-insurance-contribution fine');
    }
  }
}

/* ============================================================
   MEETING ROLL CALL / ATTENDANCE
   ============================================================ */

export type MeetingAttendanceRecord = {
  id: number;
  meeting_id: number;
  group_id: number;
  member_id: number;
  member_number: string;
  full_name: string;
  attendance_status: string;
  marked_at: string | null;
  marked_by: number | null;
  notes: string;
};

async function initializeMeetingRollCall(
  db: SQLite.SQLiteDatabase,
  groupId: number,
  meetingId: number,
): Promise<void> {
  const members = await db.getAllAsync<{ id: number }>(
    `SELECT id
     FROM members
     WHERE group_id = ?
     AND status = 'active'
     ORDER BY id ASC`,
    groupId,
  );

  for (const member of members) {
    await db.runAsync(
      `INSERT OR IGNORE INTO meeting_attendance (
        meeting_id, group_id, member_id, attendance_status, marked_at, marked_by, notes
      )
      VALUES (?, ?, ?, 'pending', NULL, NULL, '')`,
      meetingId,
      groupId,
      member.id,
    );
  }
}

export async function getMeetingRollCall(
  meetingId: number,
): Promise<MeetingAttendanceRecord[]> {
  const db = await getDatabase();

  return db.getAllAsync<MeetingAttendanceRecord>(
    `SELECT
       a.id,
       a.meeting_id,
       a.group_id,
       a.member_id,
       m.member_number,
       m.full_name,
       a.attendance_status,
       a.marked_at,
       a.marked_by,
       a.notes
     FROM meeting_attendance a
     INNER JOIN members m ON m.id = a.member_id
     WHERE a.meeting_id = ?
     ORDER BY m.full_name COLLATE NOCASE ASC`,
    meetingId,
  );
}

export async function recordMeetingAttendance(
  meetingId: number,
  memberId: number,
  attendanceStatus: 'present' | 'late' | 'absent',
  markedBy: number | null = null,
  notes = '',
): Promise<void> {
  const db = await getDatabase();
  const status = attendanceStatus.toLowerCase();

  if (!['present', 'late', 'absent'].includes(status)) {
    throw new Error('Invalid attendance status.');
  }

  const meeting = await db.getFirstAsync<{
    id: number;
    group_id: number;
    status: string;
  }>(
    `SELECT id, group_id, status
     FROM group_meetings
     WHERE id = ?
     LIMIT 1`,
    meetingId,
  );

  if (!meeting) {
    throw new Error('Meeting not found.');
  }

  if (meeting.status !== 'open') {
    throw new Error('Roll call can only be changed while the meeting is open.');
  }

  const member = await db.getFirstAsync<{ id: number }>(
    `SELECT id
     FROM members
     WHERE id = ?
     AND group_id = ?
     AND status = 'active'
     LIMIT 1`,
    memberId,
    meeting.group_id,
  );

  if (!member) {
    throw new Error('Active member was not found in this group.');
  }

  await db.runAsync(
    `INSERT INTO meeting_attendance (
      meeting_id, group_id, member_id, attendance_status, marked_at, marked_by, notes
    )
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(meeting_id, member_id) DO UPDATE SET
      attendance_status = excluded.attendance_status,
      marked_at = excluded.marked_at,
      marked_by = excluded.marked_by,
      notes = excluded.notes`,
    meetingId,
    meeting.group_id,
    memberId,
    status,
    now(),
    markedBy,
    normalizeText(notes),
  );

  await applyAutomaticAttendanceFine(
    meeting.group_id,
    memberId,
    meetingId,
    status as 'present' | 'late' | 'absent',
  );
}

export async function getMeetingAttendanceStatuses(
  meetingId: number,
): Promise<Array<{ member_id: number; attendance_status: string }>> {
  const db = await getDatabase();
  return db.getAllAsync<{ member_id: number; attendance_status: string }>(
    `SELECT member_id, attendance_status
     FROM meeting_attendance
     WHERE meeting_id = ?`,
    meetingId,
  );
}

export async function isMeetingRollCallComplete(
  meetingId: number,
): Promise<boolean> {
  const db = await getDatabase();

  const pending = await db.getFirstAsync<{ count: number }>(
    `SELECT COUNT(*) AS count
     FROM meeting_attendance
     WHERE meeting_id = ?
     AND attendance_status = 'pending'`,
    meetingId,
  );

  return (pending?.count ?? 0) === 0;
}

/* ============================================================
   START NEW MEETING
   ============================================================ */

export async function startNewMeeting(
  groupId: number,
  executiveMemberId: number,
): Promise<number> {
  const db = await getDatabase();

  const group =
    await getGroupById(groupId);

  if (!group) {
    throw new Error('Group not found.');
  }

  /*
   * Resolve the executive from the member record. Older databases
   * may have the executive role stored in assigned_roles or
   * is_super_user without the legacy role column being updated.
   * Accept all three representations so existing groups can start
   * meetings without losing their executive assignments.
   */
  let executive =
    await db.getFirstAsync<{
      id: number;
      role: string | null;
      status: string;
      is_super_user: number;
      assigned_roles: string;
    }>(
      `SELECT
        id,
        role,
        status,
        is_super_user,
        assigned_roles
       FROM members
       WHERE id = ?
       AND group_id = ?
       LIMIT 1`,
      executiveMemberId,
      groupId,
    );

  if (!executive) {
    /* If the screen did not pass an executive id, find one safely. */
    executive =
      await db.getFirstAsync<{
        id: number;
        role: string | null;
        status: string;
        is_super_user: number;
        assigned_roles: string;
      }>(
        `SELECT
          id,
          role,
          status,
          is_super_user,
          assigned_roles
         FROM members
         WHERE group_id = ?
         AND LOWER(TRIM(status)) = 'active'
         AND (
           LOWER(TRIM(COALESCE(role, ''))) = 'executive'
           OR COALESCE(is_super_user, 0) = 1
           OR LOWER(TRIM(COALESCE(assigned_roles, ''))) IN (
             'chairperson', 'chair', 'vice chair', 'vice chairperson',
             'secretary', 'treasurer', 'money counter', 'money counters',
             'key keeper', 'key keepers', 'supervisor'
           )
         )
         ORDER BY id ASC
         LIMIT 1`,
        groupId,
      );
  }

  if (!executive) {
    throw new Error(
      'No active executive member is assigned to this group.',
    );
  }

  const executiveRoles =
    (executive.assigned_roles || '')
      .split(',')
      .map((role) => normalizeText(role).toLowerCase())
      .filter(Boolean);

  const isExecutive =
    executive.status.trim().toLowerCase() === 'active' &&
    (
      (executive.role || '').trim().toLowerCase() === 'executive' ||
      Number(executive.is_super_user) === 1 ||
      executiveRoles.length > 0
    );

  if (!isExecutive) {
    throw new Error(
      'Only an active executive can start a meeting.',
    );
  }

  /* Keep the legacy role field synchronized for future screens. */
  if ((executive.role || '').trim().toLowerCase() !== 'executive') {
    await db.runAsync(
      `UPDATE members
       SET role = 'executive'
       WHERE id = ?`,
      executive.id,
    );
  }

  /* Use the actual resolved executive id for the audit record. */
  executiveMemberId = executive.id;

  const openMeeting =
    await getOpenMeeting(groupId);

  if (openMeeting) {
    throw new Error(
      'A meeting is already open for this group.',
    );
  }

  const today = formatLocalDate(new Date());
  const pendingPostponement = await db.getFirstAsync<{ rescheduled_meeting_date: string }>(
    `SELECT rescheduled_meeting_date FROM meeting_postponements
     WHERE group_id = ? AND date(original_meeting_date) <= date(?) AND date(rescheduled_meeting_date) > date(?)
     ORDER BY date(rescheduled_meeting_date) DESC LIMIT 1`, groupId, today, today,
  );
  if (pendingPostponement) {
    throw new Error(`There is no meeting until ${pendingPostponement.rescheduled_meeting_date}. The group cannot open one before that date.`);
  }

  const previousMeeting =
    await getLastConcludedMeeting(groupId);

  if (
    previousMeeting &&
    previousMeeting.summary_approved !== 1
  ) {
    throw new Error(
      'The previous meeting summary must be approved before a new meeting can start.',
    );
  }

  /*
   * The old meeting becomes permanently read-only once
   * the new meeting starts.
   */
  if (previousMeeting) {
    await lockPreviousMeetingForNewMeeting(
      previousMeeting.id,
    );
  }

  const meetingNumber =
    await getNextMeetingNumber(
      db,
      groupId,
    );

  const cycleNumber =
    await getCycleNumberForMeeting(
      db,
      groupId,
      meetingNumber,
    );

  const loanFund =
    await getFinancialAccount(
      groupId,
      'loan_fund',
    );

  const insuranceFund =
    await getFinancialAccount(
      groupId,
      'insurance_fund',
    );

  const timestamp = now();

  const result =
    await db.runAsync(
      `INSERT INTO group_meetings (
        group_id,
        meeting_number,
        cycle_number,
        meeting_date,
        opened_at,
        closed_at,
        status,
        created_at,
        summary_approved,
        previous_meeting_reviewed,
        previous_meeting_editable,
        loan_fund_at_start,
        insurance_fund_at_start
      )
      VALUES (?, ?, ?, ?, ?, NULL, 'open', ?, 0, ?, 0, ?, ?)`,
      groupId,
      meetingNumber,
      cycleNumber,
      timestamp,
      timestamp,
      timestamp,
      previousMeeting ? 1 : 0,
      loanFund?.balance ?? 0,
      insuranceFund?.balance ?? 0,
    );

  const meetingId =
    result.lastInsertRowId;

  /* Every meeting opens with a roll call. */
  await initializeMeetingRollCall(
    db,
    groupId,
    meetingId,
  );

  await recordGroupActivity(groupId);

  await addMeetingAudit(
    db,
    groupId,
    meetingId,
    meetingNumber,
    cycleNumber,
    'meeting_started',
    executiveMemberId,
    `Loan Fund at start: ${loanFund?.balance ?? 0}; Insurance Fund at start: ${insuranceFund?.balance ?? 0}`,
  );

  /*
   * Pre-App authorization is intentionally NOT repeated here.
   * The existing app-access authorization remains a separate
   * process and is not part of starting every meeting.
   */

  return meetingId;
}

/* ============================================================
   MEETING FUND SNAPSHOT
   ============================================================ */

export async function getMeetingStartingFunds(
  meetingId: number,
): Promise<{
  loanFund: number;
  insuranceFund: number;
}> {
  const db = await getDatabase();

  const meeting =
    await db.getFirstAsync<{
      loan_fund_at_start: number;
      insurance_fund_at_start: number;
    }>(
      `SELECT
        loan_fund_at_start,
        insurance_fund_at_start
       FROM group_meetings
       WHERE id = ?
       LIMIT 1`,
      meetingId,
    );

  if (!meeting) {
    throw new Error('Meeting not found.');
  }

  return {
    loanFund:
      Number(
        meeting.loan_fund_at_start,
      ) || 0,
    insuranceFund:
      Number(
        meeting.insurance_fund_at_start,
      ) || 0,
  };
}

/* ============================================================
   MEMBER INDIVIDUAL STATEMENTS
   ============================================================ */

export async function createMemberStatement(
  meetingId: number,
  memberId: number,
  totalSavings: number,
  loanBalance: number,
  loanDueDate: string | null,
): Promise<number> {
  const db = await getDatabase();

  const meeting =
    await db.getFirstAsync<{
      id: number;
      group_id: number;
    }>(
      `SELECT id, group_id
       FROM group_meetings
       WHERE id = ?
       LIMIT 1`,
      meetingId,
    );

  if (!meeting) {
    throw new Error('Meeting not found.');
  }

  const existing =
    await db.getFirstAsync<{
      id: number;
    }>(
      `SELECT id
       FROM member_statement_records
       WHERE meeting_id = ?
       AND member_id = ?
       LIMIT 1`,
      meetingId,
      memberId,
    );

  if (existing) {
    await db.runAsync(
      `UPDATE member_statement_records
       SET
         individual_total_savings = ?,
         individual_loan_balance = ?,
         individual_loan_due_date = ?,
         created_at = ?
       WHERE id = ?`,
      totalSavings,
      loanBalance,
      loanDueDate,
      now(),
      existing.id,
    );

    return existing.id;
  }

  const result =
    await db.runAsync(
      `INSERT INTO member_statement_records (
        meeting_id,
        member_id,
        individual_total_savings,
        individual_loan_balance,
        individual_loan_due_date,
        created_at
      )
      VALUES (?, ?, ?, ?, ?, ?)`,
      meetingId,
      memberId,
      totalSavings,
      loanBalance,
      loanDueDate,
      now(),
    );

  return result.lastInsertRowId;
}

export async function getMemberStatement(
  meetingId: number,
  memberId: number,
): Promise<MemberStatementRecord | null> {
  const db = await getDatabase();

  return db.getFirstAsync<MemberStatementRecord>(
    `SELECT *
     FROM member_statement_records
     WHERE meeting_id = ?
     AND member_id = ?
     LIMIT 1`,
    meetingId,
    memberId,
  );
}

export async function getMeetingMemberStatements(
  meetingId: number,
): Promise<MemberStatementRecord[]> {
  const db = await getDatabase();

  return db.getAllAsync<MemberStatementRecord>(
    `SELECT *
     FROM member_statement_records
     WHERE meeting_id = ?
     ORDER BY member_id ASC`,
    meetingId,
  );
}

/** One formula for Home, meeting messages and Close Meeting. */
function moneyInBox(fund: TotalFundBreakdown, insuranceBalance?: number): number {
  return Math.max(0, Number(fund.cashInBox || 0) + Number(insuranceBalance || 0));
}

/* ============================================================
   MEETING CLOSURE
   ============================================================ */

export async function getMeetingCashReconciliation(
  meetingId: number,
  cashAtHand: number,
): Promise<{
  expectedCash: number;
  cashAtHand: number;
  difference: number;
  balanced: boolean;
  openingCash: number;
  todaysNetCash: number;
}> {
  if (!Number.isFinite(cashAtHand) || cashAtHand < 0) {
    throw new Error('Cash at hand must be zero or greater.');
  }
  const db = await getDatabase();
  const meeting = await db.getFirstAsync<{ group_id: number }>(
    `SELECT group_id FROM group_meetings WHERE id = ? LIMIT 1`,
    meetingId,
  );
  if (!meeting) throw new Error('Meeting not found.');

  /*
   * Expected cash in the box =
   *   Opening cash carried forward (previous box count + everything recorded
   *   in earlier meetings)
   *   + today's savings + loan repayments (which include interest paid)
   *   + fines paid + other funds collected
   *   - loans given - expenses.
   *
   * The total is taken from the same canonical Cash in Box formula that Home
   * uses (getTotalFund), so Close Meeting and Home can never disagree. It also
   * refreshes the account balances first. Insurance is physically in the box,
   * so its balance is added (Home keeps it separate).
   * Opening cash is then shown as that total minus today's net movement.
   */
  const lifetime = await getTotalFund(meeting.group_id);
  const insuranceAccount = await getFinancialAccount(meeting.group_id, 'insurance_fund');
  const expectedCash = moneyInBox(lifetime, insuranceAccount?.balance);

  const summary = await getMeetingTransactionSummary(meetingId);
  const manualExpenseRow = await db.getFirstAsync<{ total: number }>(
    `SELECT COALESCE(SUM(amount), 0) AS total
     FROM manual_fund_entries
     WHERE meeting_id = ? AND group_id = ? AND is_deleted = 0
       AND category = 'expenditure'`,
    meetingId,
    meeting.group_id,
  );
  const todaysNetCash =
    summary.savings +
    summary.loanRepayment +
    summary.fines +
    summary.socialFund +
    summary.externalFund +
    summary.otherIncome +
    summary.directLoanFundIncome +
    summary.insuranceFund -
    summary.loanDisbursement -
    summary.miscellaneousExpense -
    summary.externalRepaid -
    (Number(manualExpenseRow?.total) || 0);
  const openingCash = Number((expectedCash - todaysNetCash).toFixed(2));

  const difference = Number((cashAtHand - expectedCash).toFixed(2));
  return {
    expectedCash,
    cashAtHand,
    difference,
    balanced: Math.abs(difference) < 0.01,
    openingCash,
    todaysNetCash: Number(todaysNetCash.toFixed(2)),
  };
}

/** Closed meetings saved after `since` (ISO time): those not yet in the remote passbooks. */
export async function countClosedMeetingsSince(groupId: number, since: string): Promise<number> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<{ count: number }>(
    `SELECT COUNT(*) AS count FROM group_meetings
     WHERE group_id = ? AND status = 'closed' AND COALESCE(closed_at, '') > ?`,
    groupId, since,
  );
  return Number(row?.count ?? 0);
}

export async function closeMeeting(
  meetingId: number,
  executiveMemberId: number,
  cashAtHand?: number | null,
  backupCompleted?: boolean,
  backupCreatedAt?: string,
): Promise<void> {
  const db = await getDatabase();

  const meeting =
    await db.getFirstAsync<GroupMeetingRecord>(
      `SELECT *
       FROM group_meetings
       WHERE id = ?
       LIMIT 1`,
      meetingId,
    );

  if (!meeting) {
    throw new Error('Meeting not found.');
  }

  if (meeting.status !== 'open') {
    throw new Error(
      'Only an open meeting can be closed.',
    );
  }

  if (!backupCompleted || !backupCreatedAt) {
    throw new Error(
      'A successful, verified database backup file is required before the meeting can be closed.',
    );
  }

  // The database layer independently verifies the on-device backup receipt.
  // A UI boolean or timestamp alone is not proof that a real backup exists.
  let backupReceipt: {
    meetingId?: number;
    createdAt?: string;
    filePath?: string;
    fileName?: string;
    fileSize?: number;
    verified?: boolean;
    verifiedAtClose?: string;
  };
  try {
    backupReceipt = JSON.parse(backupCreatedAt) as typeof backupReceipt;
  } catch {
    throw new Error(
      'The backup receipt is invalid. Create and verify a new backup before closing the meeting.',
    );
  }

  if (
    !backupReceipt ||
    backupReceipt.verified !== true ||
    Number(backupReceipt.meetingId) !== Number(meetingId) ||
    typeof backupReceipt.createdAt !== 'string' ||
    !Number.isFinite(Date.parse(backupReceipt.createdAt)) ||
    typeof backupReceipt.verifiedAtClose !== 'string' ||
    !Number.isFinite(Date.parse(backupReceipt.verifiedAtClose)) ||
    typeof backupReceipt.filePath !== 'string' ||
    !backupReceipt.filePath.startsWith(FileSystem.documentDirectory || FileSystem.cacheDirectory || '\0') ||
    typeof backupReceipt.fileName !== 'string' ||
    !backupReceipt.fileName.startsWith('ebadsave_backup_') ||
    !backupReceipt.fileName.endsWith('.json') ||
    !Number.isFinite(backupReceipt.fileSize) ||
    Number(backupReceipt.fileSize) <= 0
  ) {
    throw new Error(
      'The backup receipt does not match this meeting or a valid backup file. Create a new verified backup before closing.',
    );
  }

  const backupInfo = await FileSystem.getInfoAsync(backupReceipt.filePath);
  if (
    !backupInfo.exists ||
    !('size' in backupInfo) ||
    Number(backupInfo.size) <= 0 ||
    Number(backupInfo.size) !== Number(backupReceipt.fileSize)
  ) {
    throw new Error(
      'The verified backup file is missing or has changed. Create a new backup before closing the meeting.',
    );
  }

  let savedBackup: {
    version?: number;
    created_at?: string;
    tables?: Record<string, unknown>;
  };
  try {
    const backupContents = await FileSystem.readAsStringAsync(backupReceipt.filePath, {
      encoding: FileSystem.EncodingType.UTF8,
    });
    savedBackup = JSON.parse(backupContents) as typeof savedBackup;
  } catch {
    throw new Error(
      'The saved backup cannot be read or is not valid JSON. Create a new backup before closing the meeting.',
    );
  }

  const backedUpMeetings = savedBackup.tables?.group_meetings;
  if (
    savedBackup.version !== 1 ||
    typeof savedBackup.created_at !== 'string' ||
    !Number.isFinite(Date.parse(savedBackup.created_at)) ||
    !Array.isArray(backedUpMeetings) ||
    !backedUpMeetings.some((row: any) =>
      Number(row?.id) === Number(meetingId) && row?.status === 'open'
    )
  ) {
    throw new Error(
      'The saved backup does not contain this meeting in its open state. Create a new verified backup before closing.',
    );
  }

  const cashAmount = Number(cashAtHand);

  if (!Number.isFinite(cashAmount) || cashAmount < 0) {
    throw new Error('Cash in box must be entered and must be zero or greater.');
  }

  const executive =
    await db.getFirstAsync<{
      id: number;
      role: string;
      status: string;
    }>(
      `SELECT id, role, status
       FROM members
       WHERE id = ?
       AND group_id = ?
       LIMIT 1`,
      executiveMemberId,
      meeting.group_id,
    );

  if (
    !executive ||
    executive.status !== 'active' ||
    executive.role.toLowerCase() !==
      'executive'
  ) {
    throw new Error(
      'Only an active executive can close the meeting.',
    );
  }

  /*
   * Loan Fund closing calculation:
   * previous Loan Fund balance + savings + paid fines + all other
   * Loan Fund collections - loan disbursements.
   * Insurance remains a separate fund and is not added to Loan Fund.
   */
  await applyAutomaticMeetingActivityFines(
    meeting.group_id,
    meetingId,
  );

  /*
   * Use the canonical lifetime Loan Fund calculation used by the Home
   * dashboard and loan-disbursement screen. Rebuilding a separate balance
   * from the previous closure can drift when historical transactions are
   * corrected or reversed.
   */
  const lifetimeSummary =
    await getFinancialSummary(
      meeting.group_id,
    );
  const closingLoanFund = Number(lifetimeSummary.loanFund) || 0;

  const timestamp = now();
  const reconciliation = await getMeetingCashReconciliation(
    meetingId,
    cashAmount,
  );

  if (!reconciliation.balanced) {
    throw new Error(
      `Cash does not balance. Expected ${cur()} ${reconciliation.expectedCash.toLocaleString()}, but cash in box is ${cur()} ${reconciliation.cashAtHand.toLocaleString()}. Difference: ${cur()} ${Math.abs(reconciliation.difference).toLocaleString()}.`,
    );
  }

  await db.runAsync(
    `INSERT INTO meeting_closures (
      meeting_id,
      closed_at,
      total_savings,
      loan_fund,
      group_fund,
      insurance_fund,
      cash_at_hand,
      cash_expected,
      cash_balanced,
      reconciliation_note,
      backup_completed,
      backup_created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    meetingId,
    timestamp,
    lifetimeSummary.savings,
    closingLoanFund,
    lifetimeSummary.fundBalance,
    lifetimeSummary.insuranceFund,
    reconciliation?.cashAtHand ?? null,
    reconciliation?.expectedCash ?? null,
    reconciliation.balanced ? 1 : 0,
    'Cash at hand balances with the calculated closing cash.',
    1,
    backupCreatedAt,
  );

  await db.runAsync(
    `UPDATE group_meetings
     SET
       status = 'closed',
       closed_at = ?,
       previous_meeting_editable = 1
     WHERE id = ?`,
    timestamp,
    meetingId,
  );

  await addMeetingAudit(
    db,
    meeting.group_id,
    meeting.id,
    meeting.meeting_number,
    meeting.cycle_number,
    'meeting_closed',
    executiveMemberId,
  );

  await recordGroupActivity(
    meeting.group_id,
  );
}

/* ============================================================
   MEETING AUDIT
   ============================================================ */

export async function getMeetingAuditRecords(
  groupId: number,
): Promise<MeetingAuditRecord[]> {
  const db = await getDatabase();

  return db.getAllAsync<MeetingAuditRecord>(
    `SELECT *
     FROM meeting_audit_records
     WHERE group_id = ?
     ORDER BY meeting_number ASC, id ASC`,
    groupId,
  );
}

export async function getMeetingAuditForCycle(
  groupId: number,
  cycleNumber: number,
): Promise<MeetingAuditRecord[]> {
  const db = await getDatabase();

  return db.getAllAsync<MeetingAuditRecord>(
    `SELECT *
     FROM meeting_audit_records
     WHERE group_id = ?
     AND cycle_number = ?
     ORDER BY meeting_number ASC, id ASC`,
    groupId,
    cycleNumber,
  );
}

export async function getAllMeetings(
  groupId: number,
): Promise<GroupMeetingRecord[]> {
  const db = await getDatabase();

  return db.getAllAsync<GroupMeetingRecord>(
    `SELECT *
     FROM group_meetings
     WHERE group_id = ?
     ORDER BY meeting_number ASC`,
    groupId,
  );
}

/* ============================================================
   PRE-APP AUTHORIZATION
   ============================================================ */

export async function addAppAccessAuthorizer(
  sessionId: number,
  memberId: number,
  authorizerRole: string,
): Promise<void> {
  const db = await getDatabase();

  if (!normalizeText(authorizerRole)) {
    throw new Error(
      'Authorizer role is required.',
    );
  }

  await db.runAsync(
    `INSERT OR IGNORE INTO app_access_authorizers (
      session_id,
      member_id,
      authorizer_role,
      authorized_at
    )
    VALUES (?, ?, ?, ?)`,
    sessionId,
    memberId,
    normalizeText(authorizerRole),
    now(),
  );
}

export async function isPreAppAuthorized(
  sessionId: number,
): Promise<boolean> {
  const db = await getDatabase();

  const rows =
    await db.getAllAsync<{
      authorizer_role: string;
    }>(
      `SELECT authorizer_role
       FROM app_access_authorizers
       WHERE session_id = ?`,
      sessionId,
    );

  const executives =
    rows.filter(
      (row) =>
        row.authorizer_role
          .toLowerCase()
          .includes('executive'),
    ).length;

  const ordinary =
    rows.filter(
      (row) =>
        row.authorizer_role
          .toLowerCase()
          .includes('member') ||
        row.authorizer_role
          .toLowerCase()
          .includes('ordinary'),
    ).length;

  return executives >= 2 && ordinary >= 1;
}


/**
 * Insurance benefit availability for individual member/next-of-kin benefits.
 * Slots 1 and 2 permanently lock after payout; Slot 3 remains reusable.
 * Slot 4 is a group-to-group disbursement and is not a member benefit slot.
 */
export async function getInsuranceBenefitAvailability(
  memberId: number,
): Promise<{
  memberActive: boolean;
  memberBenefitOpen: boolean;
  slots: Array<{
    slot: number;
    open: boolean;
    locked: boolean;
    benefitReceived: boolean;
  }>;
}> {
  const db = await getDatabase();
  await applyDueNextOfKinChanges(db);
  await applyDueNextOfKinBenefits(db);

  const member = await db.getFirstAsync<{ status: string }>(
    `SELECT status FROM members WHERE id = ? LIMIT 1`,
    memberId,
  );

  const memberActive =
    !!member && String(member.status).toLowerCase() === 'active';

  const kin = await db.getAllAsync<NextOfKinRecord>(
    `SELECT * FROM member_next_of_kin
     WHERE member_id = ? AND slot IN (1, 2, 3)
     ORDER BY slot ASC`,
    memberId,
  );

  const slots = [1, 2, 3].map((slot) => {
    const item = kin.find((k) => Number(k.slot) === slot);
    const locked = slot === 3 ? false : Number(item?.locked ?? 0) === 1;
    const benefitReceived =
      slot === 3 ? false : Number(item?.benefit_received ?? 0) === 1;

    return {
      slot,
      open: memberActive && !locked && !benefitReceived,
      locked,
      benefitReceived,
    };
  });

  return {
    memberActive,
    memberBenefitOpen: false,
    slots,
  };
}

/* ============================================================
   SUPERVISOR REPORTS — READ ONLY
   ============================================================

   These functions read the local SQLite data. A secure cross-phone
   Supervisor link will be added through a backend/hosting layer later.
*/

export type SupervisorDetailedMemberReport = {
  member_id: number;
  member_number: string;
  full_name: string;
  gender: string;
  age: number;
  phone: string | null;
  cell: string;
  district: string;
  role: string;
  assigned_roles: string;
  attendance_present: number;
  attendance_late: number;
  attendance_absent: number;
  total_savings: number;
  loan_balance: number;
  loan_due_date: string | null;
  insurance_contributions: number;
  fines_assessed: number;
  fines_paid: number;
  fines_outstanding: number;
};

export type SupervisorAggregatedReport = {
  group: GroupRecord;
  rules: VSLASetupRuleRecord | null;
  member_count: number;
  active_member_count: number;
  present_count: number;
  late_count: number;
  absent_count: number;
  total_savings: number;
  total_loan_fund: number;
  total_loan_repayment: number;
  total_loan_balance: number;
  total_insurance_fund: number;
  total_fines_assessed: number;
  total_fines_paid: number;
  total_fines_outstanding: number;
  detailed_members: SupervisorDetailedMemberReport[];
  generated_at: string;
};

export async function getSupervisorDetailedReport(
  groupId: number,
): Promise<SupervisorDetailedMemberReport[]> {
  const db = await getDatabase();
  const members = await db.getAllAsync<{
    id: number; member_number: string; full_name: string; gender: string;
    age: number; phone: string | null; cell: string; district: string;
    role: string; assigned_roles: string;
  }>(
    `SELECT id, member_number, full_name, gender, age, phone, cell, district, role, assigned_roles
     FROM members WHERE group_id = ? AND status = 'active' ORDER BY member_number ASC`,
    groupId,
  );

  const report: SupervisorDetailedMemberReport[] = [];
  for (const member of members) {
    const attendance = await db.getFirstAsync<{ present: number; late: number; absent: number }>(
      `SELECT
         COALESCE(SUM(CASE WHEN attendance_status = 'present' THEN 1 ELSE 0 END), 0) AS present,
         COALESCE(SUM(CASE WHEN attendance_status = 'late' THEN 1 ELSE 0 END), 0) AS late,
         COALESCE(SUM(CASE WHEN attendance_status = 'absent' THEN 1 ELSE 0 END), 0) AS absent
       FROM meeting_attendance WHERE group_id = ? AND member_id = ?`,
      groupId, member.id,
    );
    const savings = await db.getFirstAsync<{ total: number }>(
      `SELECT COALESCE(SUM(amount), 0) AS total FROM financial_transactions
       WHERE group_id = ? AND member_id = ? AND account_type = 'savings'
       AND transaction_type IN ('savings_contribution', 'cycle_payout', 'cycle_retained') AND reversed = 0`,
      groupId, member.id,
    );
    const loan = await getMemberLoanBalance(groupId, member.id);
    const insurance = await db.getFirstAsync<{ total: number }>(
      `SELECT COALESCE(SUM(amount), 0) AS total FROM financial_transactions
       WHERE group_id = ? AND member_id = ? AND account_type = 'insurance_fund'
       AND transaction_type = 'insurance_contribution' AND reversed = 0`,
      groupId, member.id,
    );
    const fines = await getMemberFines(groupId, member.id);
    const statement = await db.getFirstAsync<{ individual_loan_due_date: string | null }>(
      `SELECT individual_loan_due_date FROM member_statement_records
       WHERE member_id = ? ORDER BY id DESC LIMIT 1`,
      member.id,
    );

    report.push({
      member_id: member.id,
      member_number: member.member_number,
      full_name: member.full_name,
      gender: member.gender,
      age: member.age,
      phone: member.phone,
      cell: member.cell,
      district: member.district,
      role: member.role,
      assigned_roles: member.assigned_roles,
      attendance_present: Number(attendance?.present ?? 0),
      attendance_late: Number(attendance?.late ?? 0),
      attendance_absent: Number(attendance?.absent ?? 0),
      total_savings: Number(savings?.total ?? 0),
      loan_balance: Number(loan.balance ?? 0),
      loan_due_date: statement?.individual_loan_due_date ?? null,
      insurance_contributions: Number(insurance?.total ?? 0),
      fines_assessed: fines.reduce((sum, fine) => sum + fine.original_amount, 0),
      fines_paid: fines.reduce((sum, fine) => sum + fine.amount_paid, 0),
      fines_outstanding: fines.reduce((sum, fine) => sum + fine.outstanding_amount, 0),
    });
  }
  return report;
}

export async function getSupervisorAggregatedReport(
  groupId: number,
): Promise<SupervisorAggregatedReport> {
  const group = await getGroupById(groupId);
  if (!group) throw new Error('Group not found.');

  const db = await getDatabase();
  const rules = await getVSLASetupRules(groupId);
  const detailed = await getSupervisorDetailedReport(groupId);
  const summary = await getFinancialSummary(groupId);
  const attendance = await db.getFirstAsync<{ present: number; late: number; absent: number }>(
    `SELECT
       COALESCE(SUM(CASE WHEN attendance_status = 'present' THEN 1 ELSE 0 END), 0) AS present,
       COALESCE(SUM(CASE WHEN attendance_status = 'late' THEN 1 ELSE 0 END), 0) AS late,
       COALESCE(SUM(CASE WHEN attendance_status = 'absent' THEN 1 ELSE 0 END), 0) AS absent
     FROM meeting_attendance WHERE group_id = ?`,
    groupId,
  );
  const memberCount = await db.getFirstAsync<{ count: number }>(
    `SELECT COUNT(*) AS count FROM members WHERE group_id = ?`, groupId,
  );

  return {
    group,
    rules,
    member_count: Number(memberCount?.count ?? 0),
    active_member_count: detailed.length,
    present_count: Number(attendance?.present ?? 0),
    late_count: Number(attendance?.late ?? 0),
    absent_count: Number(attendance?.absent ?? 0),
    total_savings: detailed.reduce((sum, m) => sum + m.total_savings, 0),
    total_loan_fund: summary.loanFund,
    total_loan_repayment: summary.loanRepayment,
    total_loan_balance: detailed.reduce((sum, m) => sum + m.loan_balance, 0),
    total_insurance_fund: summary.insuranceFund,
    total_fines_assessed: detailed.reduce((sum, m) => sum + m.fines_assessed, 0),
    total_fines_paid: detailed.reduce((sum, m) => sum + m.fines_paid, 0),
    total_fines_outstanding: detailed.reduce((sum, m) => sum + m.fines_outstanding, 0),
    detailed_members: detailed,
    generated_at: now(),
  };
}

/* ============================================================
   MEMBER PASSCODE ACTIVATION AND PRE-APP AUTHORIZATION
   ============================================================ */

export type MemberPasscodeVerificationResult =
  | {
      success: true;
      memberId: number;
      groupId: number;
      memberRole: 'executive' | 'ordinary';
    }
  | {
      success: false;
      reason:
        | 'invalid_passcode'
        | 'member_not_found'
        | 'member_inactive'
        | 'wrong_group'
        | 'phone_required'
        | 'not_activated'
        | 'locked'
        | 'incorrect_passcode';
    };

export type AppAccessProgress = {
  sessionId: number;
  groupId: number;
  executiveCount: number;
  ordinaryCount: number;
  totalCount: number;
  authorized: boolean;
};

const APP_AUTH_MAX_FAILED_ATTEMPTS = 5;
const APP_AUTH_LOCK_MINUTES = 15;

/**
 * Returns the number in international form (+2547...), or null if it is
 * not a valid East African / neighbouring-country number. `country` is the
 * group's country, used to read local numbers such as 0712345678.
 */
function normalizeGroupPhoneNumber(
  phone: string | null | undefined,
  country?: string | null,
): string | null {
  const result = normalizePhone(normalizeText(phone), country);
  return result ? result : null;
}

async function getGroupCountryById(
  db: SQLite.SQLiteDatabase,
  groupId: number,
): Promise<string> {
  const row = await db.getFirstAsync<{ country: string | null }>(
    'SELECT country FROM groups WHERE id = ? LIMIT 1',
    groupId,
  );
  return normalizeText(row?.country ?? '');
}

function isMemberExecutive(member: {
  role: string | null;
  is_super_user: number | null;
  assigned_roles: string | null;
}): boolean {
  if (Number(member.is_super_user ?? 0) === 1) return true;

  const role = normalizeText(member.role).toLowerCase();
  if (role === 'executive' || role === 'admin') return true;

  return (member.assigned_roles ?? '')
    .split(',')
    .some((rawRole) => {
      const canonical = canonicalExecutivePost(rawRole);
      return Boolean(
        canonical &&
        EXECUTIVE_POSTS.includes(
          canonical as (typeof EXECUTIVE_POSTS)[number],
        ),
      );
    });
}

/**
 * Assigns or replaces a member's personal 6–12 digit PIN.
 *
 * Members without phone numbers may still have a passcode credential,
 * but phone_eligible remains 0 and they cannot authorize app access.
 * Phone numbers are normalized locally; ownership verification is
 * intentionally not performed, per the agreed product requirement.
 */
export async function setMemberPasscode(
  memberId: number,
  passcode: string,
): Promise<{ memberId: number; phoneEligible: boolean }> {
  if (!isValidPasscode(passcode)) {
    throw new Error(
      'PIN must contain 6–12 digits.',
    );
  }

  let db = await getDatabase();
  if (justAddedMembers.has(memberId)) db = unguarded(db);
  const member = await db.getFirstAsync<{
    id: number;
    phone: string | null;
    status: string;
  }>(
    `SELECT id, phone, status
     FROM members
     WHERE id = ?
     LIMIT 1`,
    memberId,
  );

  if (!member) throw new Error('Member not found.');
  if (member.status !== 'active') {
    throw new Error('Only an active member can set a passcode.');
  }

  const rawPhone = normalizeText(member.phone);
  const memberGroupRow = await db.getFirstAsync<{ group_id: number }>(
    'SELECT group_id FROM members WHERE id = ? LIMIT 1',
    memberId,
  );
  const groupCountry = await getGroupCountryById(db, Number(memberGroupRow?.group_id ?? 0));
  const normalizedPhone = normalizeGroupPhoneNumber(rawPhone, groupCountry);

  if (rawPhone && !normalizedPhone) {
    throw new Error(
      `Enter a valid phone number, such as ${phoneLocalExample(groupCountry)} or ${phoneExample(groupCountry)}.`,
    );
  }

  if (normalizedPhone && normalizedPhone !== member.phone) {
    await db.runAsync(
      `UPDATE members SET phone = ? WHERE id = ?`,
      normalizedPhone,
      memberId,
    );
  }

  const randomBytes = await Crypto.getRandomBytesAsync(16);
  const salt = Array.from(randomBytes as Uint8Array)
    .map((byte: number) => byte.toString(16).padStart(2, '0'))
    .join('');
  const passcodeHash = await hashPasscode(passcode, salt);
  const timestamp = now();
  const phoneEligible = normalizedPhone !== null ? 1 : 0;

  await db.runAsync(
    `INSERT INTO member_credentials (
       member_id, salt, passcode_hash, phone_eligible,
       failed_attempts, locked_until, created_at, updated_at
     )
     VALUES (?, ?, ?, ?, 0, NULL, ?, ?)
     ON CONFLICT(member_id) DO UPDATE SET
       salt = excluded.salt,
       passcode_hash = excluded.passcode_hash,
       phone_eligible = excluded.phone_eligible,
       failed_attempts = 0,
       locked_until = NULL,
       updated_at = excluded.updated_at`,
    memberId,
    salt,
    passcodeHash,
    phoneEligible,
    timestamp,
    timestamp,
  );

  return {
    memberId,
    phoneEligible: phoneEligible === 1,
  };
}

/**
 * Activates every member that has no credential record yet (old data,
 * restored backups, imports, members added before PINs existed).
 * Activation does NOT require a PIN: the record is created with a NULL
 * passcode_hash, so the member counts as activated "without PIN" until a
 * PIN is set. Safe to call repeatedly. Optionally limited to one group.
 */
export async function activateMembersWithoutCredentials(
  groupId?: number,
): Promise<number> {
  const db = await getDatabase();
  const timestamp = now();
  const result = await db.runAsync(
    `INSERT INTO member_credentials (
       member_id, salt, passcode_hash, phone_eligible,
       failed_attempts, locked_until, created_at, updated_at
     )
     SELECT
       m.id,
       lower(hex(randomblob(16))),
       NULL,
       CASE WHEN TRIM(COALESCE(m.phone, '')) <> '' THEN 1 ELSE 0 END,
       0, NULL, ?, ?
     FROM members m
     WHERE NOT EXISTS (
       SELECT 1 FROM member_credentials c WHERE c.member_id = m.id
     )
     ${groupId ? 'AND m.group_id = ?' : ''}`,
    ...(groupId ? [timestamp, timestamp, groupId] : [timestamp, timestamp]),
  );
  // Rows that exist but have an empty salt cannot hash a PIN later; repair.
  await db.runAsync(
    `UPDATE member_credentials
     SET salt = lower(hex(randomblob(16))), updated_at = ?
     WHERE salt IS NULL OR salt = ''`,
    timestamp,
  );
  return Number(result.changes ?? 0);
}

export type HistoricalChairpersonPinResult =
  | { success: true }
  | {
      success: false;
      reason:
        | 'not_chairperson'
        | 'no_pin'
        | 'invalid_passcode'
        | 'incorrect_passcode'
        | 'locked'
        | 'member_not_found'
        | 'member_inactive'
        | 'wrong_group';
    };

/**
 * STRICT RULE: confirming or editing historical records requires the
 * active Chairperson (Chairperson, Chairman, or Chair role) AND that
 * member's own correct 6–12 digit PIN. Other leadership positions are not substitutes.
 */
export async function verifyHistoricalChairpersonPin(
  groupId: number,
  memberId: number,
  pin: string,
): Promise<HistoricalChairpersonPinResult> {
  const db = await getDatabase();
  const m = await db.getFirstAsync<{
    group_id: number;
    status: string;
    role: string | null;
    is_super_user: number | null;
    assigned_roles: string | null;
    passcode_hash: string | null;
  }>(
    `SELECT m.group_id, m.status, m.role, m.is_super_user, m.assigned_roles,
            c.passcode_hash
     FROM members m
     LEFT JOIN member_credentials c ON c.member_id = m.id
     WHERE m.id = ? LIMIT 1`,
    memberId,
  );
  if (!m) return { success: false, reason: 'member_not_found' };
  if (Number(m.group_id) !== Number(groupId)) return { success: false, reason: 'wrong_group' };
  if (m.status !== 'active') return { success: false, reason: 'member_inactive' };

  const roles = [m.role ?? '', ...(m.assigned_roles ?? '').split(',')]
    .map((r) => r.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' '));
  const isChairperson =
    roles.includes('chairperson') || roles.includes('chairman') || roles.includes('chair');
  if (!isChairperson) return { success: false, reason: 'not_chairperson' };

  if (!m.passcode_hash) return { success: false, reason: 'no_pin' };

  const v = await verifyMemberPasscode(memberId, groupId, pin, { requirePhone: false });
  if (v.success === false) {
    if (v.reason === 'not_activated') return { success: false, reason: 'no_pin' };
    if (v.reason === 'phone_required') return { success: false, reason: 'incorrect_passcode' };
    return { success: false, reason: v.reason };
  }
  return { success: true };
}

/**
 * Verifies a passcode for a member of the requested group.
 * Five failed attempts cause a 15-minute lockout.
 */
export async function verifyMemberPasscode(
  memberId: number,
  groupId: number,
  passcode: string,
  options: { requirePhone?: boolean } = {},
): Promise<MemberPasscodeVerificationResult> {
  if (!isValidPasscode(passcode)) {
    return { success: false, reason: 'invalid_passcode' };
  }

  const db = await getDatabase();
  const row = await db.getFirstAsync<{
    member_id: number;
    group_id: number;
    member_status: string;
    phone: string | null;
    role: string | null;
    is_super_user: number | null;
    assigned_roles: string | null;
    salt: string | null;
    passcode_hash: string | null;
    phone_eligible: number | null;
    failed_attempts: number | null;
    locked_until: string | null;
  }>(
    `SELECT
       m.id AS member_id,
       m.group_id,
       m.status AS member_status,
       m.phone,
       m.role,
       m.is_super_user,
       m.assigned_roles,
       c.salt,
       c.passcode_hash,
       c.phone_eligible,
       c.failed_attempts,
       c.locked_until
     FROM members m
     LEFT JOIN member_credentials c ON c.member_id = m.id
     WHERE m.id = ?
     LIMIT 1`,
    memberId,
  );

  if (!row) return { success: false, reason: 'member_not_found' };

  if (Number(row.group_id) !== Number(groupId)) {
    return { success: false, reason: 'wrong_group' };
  }

  if (row.member_status !== 'active') {
    return { success: false, reason: 'member_inactive' };
  }

  if (options.requirePhone !== false) {
    const normalizedPhone = normalizeGroupPhoneNumber(
      row.phone,
      await getGroupCountryById(db, Number(row.group_id)),
    );
    if (!normalizedPhone || Number(row.phone_eligible ?? 0) !== 1) {
      return { success: false, reason: 'phone_required' };
    }
  }

  if (!row.salt || !row.passcode_hash) {
    return { success: false, reason: 'not_activated' };
  }

  if (row.locked_until) {
    const lockTime = new Date(row.locked_until).getTime();
    if (Number.isFinite(lockTime) && lockTime > Date.now()) {
      return { success: false, reason: 'locked' };
    }
  }

  const timestamp = now();
  const expectedHash = await hashPasscode(passcode, row.salt);

  if (expectedHash !== row.passcode_hash) {
    const failedAttempts = Number(row.failed_attempts ?? 0) + 1;
    const lockUntil =
      failedAttempts >= APP_AUTH_MAX_FAILED_ATTEMPTS
        ? new Date(
            Date.now() + APP_AUTH_LOCK_MINUTES * 60 * 1000,
          ).toISOString()
        : null;

    await db.runAsync(
      `UPDATE member_credentials
       SET failed_attempts = ?, locked_until = ?, updated_at = ?
       WHERE member_id = ?`,
      failedAttempts,
      lockUntil,
      timestamp,
      memberId,
    );

    await db.runAsync(
      `INSERT INTO member_auth_attempts (member_id, success, attempted_at)
       VALUES (?, 0, ?)`,
      memberId,
      timestamp,
    );

    return { success: false, reason: 'incorrect_passcode' };
  }

  await db.runAsync(
    `UPDATE member_credentials
     SET failed_attempts = 0, locked_until = NULL, updated_at = ?
     WHERE member_id = ?`,
    timestamp,
    memberId,
  );

  await db.runAsync(
    `INSERT INTO member_auth_attempts (member_id, success, attempted_at)
     VALUES (?, 1, ?)`,
    memberId,
    timestamp,
  );

  return {
    success: true,
    memberId,
    groupId: Number(row.group_id),
    memberRole: isMemberExecutive(row) ? 'executive' : 'ordinary',
  };
}

/**
 * Starts a fresh app-opening authorization session. Old open sessions for
 * the same group are closed, so a previous opening cannot be reused.
 */
export async function createAppAccessSession(
  groupId: number,
): Promise<number> {
  const db = await getDatabase();
  const group = await db.getFirstAsync<{ id: number; status: string }>(
    `SELECT id, status FROM groups WHERE id = ? LIMIT 1`,
    groupId,
  );

  if (!group || !['active', 'registered'].includes(String(group.status).toLowerCase())) {
    throw new Error('Select a registered active group.');
  }

  const timestamp = now();
  await db.runAsync(
    `UPDATE app_access_sessions
     SET status = 'closed', closed_at = ?
     WHERE group_id = ? AND status = 'open'`,
    timestamp,
    groupId,
  );

  const result = await db.runAsync(
    `INSERT INTO app_access_sessions (
       group_id, meeting_id, opened_at, closed_at, status
     )
     VALUES (?, NULL, ?, NULL, 'open')`,
    groupId,
    timestamp,
  );

  return Number(result.lastInsertRowId);
}

/**
 * Verifies a member's passcode and records their authorization only if
 * the member is eligible, belongs to the session's group, is distinct,
 * and fills one of the required roles. Required: two executives and one
 * ordinary member.
 */
export async function authorizeMemberForAppAccess(
  sessionId: number,
  memberId: number,
  passcode: string,
): Promise<AppAccessProgress> {
  const db = await getDatabase();
  const session = await db.getFirstAsync<{
    id: number;
    group_id: number;
    status: string;
  }>(
    `SELECT id, group_id, status
     FROM app_access_sessions
     WHERE id = ?
     LIMIT 1`,
    sessionId,
  );

  if (!session || session.status !== 'open') {
    throw new Error('App authorization session is not open.');
  }

  const alreadyAuthorized = await db.getFirstAsync<{ id: number }>(
    `SELECT id
     FROM app_access_authorizers
     WHERE session_id = ? AND member_id = ?
     LIMIT 1`,
    sessionId,
    memberId,
  );

  if (alreadyAuthorized) {
    throw new Error('This member has already authorized this opening.');
  }

  const verification = await verifyMemberPasscode(
    memberId,
    Number(session.group_id),
    passcode,
  );

  if (verification.success === false) {
    const messages: Record<
      Exclude<MemberPasscodeVerificationResult, { success: true }>['reason'],
      string
    > = {
      invalid_passcode: 'Enter a PIN containing 6–12 digits.',
      member_not_found: 'Member not found.',
      member_inactive: 'Only active members can authorize the app.',
      wrong_group: 'This member belongs to a different group.',
      phone_required: 'A registered phone number is required for authorization.',
      not_activated: 'This member has not activated a passcode.',
      locked: 'Too many failed attempts. Try again after the lockout period.',
      incorrect_passcode: 'Incorrect passcode.',
    };
    throw new Error(messages[verification.reason]);
  }

  const authorizers = await db.getAllAsync<{
    member_id: number;
    authorizer_role: string;
  }>(
    `SELECT member_id, authorizer_role
     FROM app_access_authorizers
     WHERE session_id = ?`,
    sessionId,
  );

  const executiveCount = authorizers.filter(
    (item) => item.authorizer_role === 'executive',
  ).length;
  const ordinaryCount = authorizers.filter(
    (item) => item.authorizer_role === 'ordinary',
  ).length;

  if (verification.memberRole === 'executive' && executiveCount >= 2) {
    throw new Error('Two executive members have already authorized this opening.');
  }

  if (verification.memberRole === 'ordinary' && ordinaryCount >= 1) {
    throw new Error('An ordinary member has already authorized this opening.');
  }

  const timestamp = now();
  await db.runAsync(
    `INSERT INTO app_access_authorizers (
       session_id, member_id, authorizer_role, authorized_at
     )
     VALUES (?, ?, ?, ?)`,
    sessionId,
    memberId,
    verification.memberRole,
    timestamp,
  );

  return getAppAccessProgress(sessionId);
}

/**
 * Returns true only when this group has a currently open app-access session
 * authorised by exactly two executives and one ordinary active member.
 */
export async function hasValidAppAccessAuthorization(
  groupId: number,
): Promise<boolean> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<{
    executive_count: number;
    ordinary_count: number;
    total_count: number;
  }>(
    `SELECT
       COALESCE(SUM(CASE WHEN m.id IS NOT NULL AND a.authorizer_role = 'executive' THEN 1 ELSE 0 END), 0) AS executive_count,
       COALESCE(SUM(CASE WHEN m.id IS NOT NULL AND a.authorizer_role = 'ordinary' THEN 1 ELSE 0 END), 0) AS ordinary_count,
       COUNT(m.id) AS total_count
     FROM app_access_sessions s
     LEFT JOIN app_access_authorizers a ON a.session_id = s.id
     LEFT JOIN members m ON m.id = a.member_id AND m.status = 'active'
     WHERE s.group_id = ? AND s.status = 'open'
     GROUP BY s.id
     ORDER BY s.id DESC
     LIMIT 1`,
    groupId,
  );

  return Number(row?.executive_count ?? 0) === 2 &&
    Number(row?.ordinary_count ?? 0) === 1 &&
    Number(row?.total_count ?? 0) === 3;
}

export async function getAppAccessProgress(
  sessionId: number,
): Promise<AppAccessProgress> {
  const db = await getDatabase();
  const session = await db.getFirstAsync<{
    id: number;
    group_id: number;
    status: string;
  }>(
    `SELECT id, group_id, status
     FROM app_access_sessions
     WHERE id = ?
     LIMIT 1`,
    sessionId,
  );

  if (!session) throw new Error('App authorization session not found.');

  const counts = await db.getFirstAsync<{
    executive_count: number;
    ordinary_count: number;
    total_count: number;
  }>(
    `SELECT
       COALESCE(SUM(CASE WHEN authorizer_role = 'executive' THEN 1 ELSE 0 END), 0) AS executive_count,
       COALESCE(SUM(CASE WHEN authorizer_role = 'ordinary' THEN 1 ELSE 0 END), 0) AS ordinary_count,
       COUNT(*) AS total_count
     FROM app_access_authorizers
     WHERE session_id = ?`,
    sessionId,
  );

  const executiveCount = Number(counts?.executive_count ?? 0);
  const ordinaryCount = Number(counts?.ordinary_count ?? 0);
  const totalCount = Number(counts?.total_count ?? 0);

  return {
    sessionId,
    groupId: Number(session.group_id),
    executiveCount,
    ordinaryCount,
    totalCount,
    authorized:
      session.status === 'open' &&
      executiveCount === 2 &&
      ordinaryCount === 1 &&
      totalCount === 3,
  };
}

export async function closeAppAccessSession(
  sessionId: number,
): Promise<void> {
  const db = await getDatabase();
  await db.runAsync(
    `UPDATE app_access_sessions
     SET status = 'closed', closed_at = ?
     WHERE id = ? AND status = 'open'`,
    now(),
    sessionId,
  );
}


/* ============================================================
   HISTORICAL LEDGER MIGRATION — STEP 2 (DRAFTS ONLY)
   These records are isolated from financial_transactions. Nothing
   affects member/group balances until the later approval/posting stage.
   ============================================================ */

export type HistoricalMigrationEvidenceType = 'manual' | 'pdf' | 'image' | 'audio' | 'video';
export type HistoricalMigrationStatus = 'pending_review' | 'processing' | 'needs_correction' | 'awaiting_verification' | 'approved' | 'rejected';
export type HistoricalMigrationCategory = 'savings' | 'loan_issued' | 'loan_repayment' | 'previous_loan_balance' | 'insurance' | 'fine' | 'group_income' | 'group_expense' | 'other';

export type HistoricalMigrationImport = {
  id: number; group_id: number; evidence_type: HistoricalMigrationEvidenceType;
  evidence_name: string; evidence_uri: string; source_reference: string; notes: string;
  status: HistoricalMigrationStatus; created_by_member_id: number | null;
  created_at: string; updated_at: string; draft_count?: number;
};

export type HistoricalMigrationDraft = {
  id: number; import_id: number; group_id: number; member_id: number | null;
  member_name: string; member_number: string; category: HistoricalMigrationCategory;
  transaction_date: string; amount: number; is_opening_balance: number;
  loan_issued_plus_interest: number | null; loan_issued_date: string | null;
  loan_due_date: string | null; loan_balance_date: string | null;
  description: string; source_reference: string; status: string;
  validation_error?: string;
  is_correction?: number; replaces_draft_id?: number | null; corrected_at?: string | null;
  corrected_by_chairperson_id?: number | null; correction_reason?: string;
  previous_value?: number | null; voided_at?: string | null; voided_by_chairperson_id?: number | null;
  created_at: string; updated_at: string;
};

async function assertHistoricalMigrationOpen(groupId: number): Promise<void> {
  const db = await getDatabase();
  const closure = await db.getFirstAsync<{ id: number }>(
    'SELECT id FROM historical_migration_closures WHERE group_id = ? LIMIT 1', groupId,
  );
  if (closure) {
    throw new Error('Historical migration has been formally closed for this group. Existing approved records remain available, but new historical imports and changes are locked.');
  }
}

export async function createHistoricalMigrationImport(input: {
  group_id: number; evidence_type: HistoricalMigrationEvidenceType; evidence_name?: string;
  evidence_uri?: string; source_reference?: string; notes?: string; created_by_member_id?: number | null;
}): Promise<number> {
  await assertHistoricalMigrationOpen(input.group_id);
  const db = await getDatabase();
  const group = await db.getFirstAsync<{ id: number }>('SELECT id FROM groups WHERE id = ? LIMIT 1', input.group_id);
  if (!group) throw new Error('The selected group could not be found.');
  const timestamp = now();
  const result = await db.runAsync(
    `INSERT INTO historical_migration_imports
      (group_id, evidence_type, evidence_name, evidence_uri, source_reference, notes, status, created_by_member_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending_review', ?, ?, ?)`,
    input.group_id, input.evidence_type, normalizeText(input.evidence_name || ''), normalizeText(input.evidence_uri || ''),
    normalizeText(input.source_reference || ''), normalizeText(input.notes || ''), input.created_by_member_id ?? null, timestamp, timestamp,
  );
  return Number(result.lastInsertRowId);
}

export async function getHistoricalMigrationImports(groupId: number): Promise<HistoricalMigrationImport[]> {
  const db = await getDatabase();
  return db.getAllAsync<HistoricalMigrationImport>(
    `SELECT i.*, (SELECT COUNT(*) FROM historical_migration_drafts d WHERE d.import_id = i.id) AS draft_count
     FROM historical_migration_imports i WHERE i.group_id = ? ORDER BY i.created_at DESC, i.id DESC`, groupId,
  );
}

export async function updateHistoricalMigrationImportStatus(
  groupId: number, importId: number, status: Exclude<HistoricalMigrationStatus, 'approved'>, notes?: string,
): Promise<void> {
  if (!['pending_review','processing','needs_correction','awaiting_verification','rejected'].includes(status)) throw new Error('Invalid import status.');
  await assertHistoricalMigrationOpen(groupId);
  const db = await getDatabase();
  const row = await db.getFirstAsync<{ id: number; status: string }>(
    'SELECT id, status FROM historical_migration_imports WHERE id = ? AND group_id = ? LIMIT 1', importId, groupId,
  );
  if (!row) throw new Error('Historical import was not found.');
  if (row.status === 'approved') throw new Error('Approved imports are locked.');
  await db.runAsync(
    `UPDATE historical_migration_imports SET status = ?, notes = CASE WHEN ? = '' THEN notes ELSE ? END, updated_at = ?
     WHERE id = ? AND group_id = ?`,
    status, normalizeText(notes || ''), normalizeText(notes || ''), now(), importId, groupId,
  );
}

export async function createHistoricalMigrationDraft(input: {
  import_id: number; group_id: number; member_id?: number | null; category: HistoricalMigrationCategory;
  transaction_date: string; amount: number; is_opening_balance?: boolean; description?: string; source_reference?: string;
  loan_issued_plus_interest?: number | null; loan_issued_date?: string | null;
  loan_due_date?: string | null; loan_balance_date?: string | null;
}): Promise<number> {
  await assertHistoricalMigrationOpen(input.group_id);
  const db = await getDatabase();
  const imp = await db.getFirstAsync<{ id: number; status: string }>(
    'SELECT id, status FROM historical_migration_imports WHERE id = ? AND group_id = ? LIMIT 1', input.import_id, input.group_id,
  );
  if (!imp) throw new Error('Select a valid evidence import first.');
  if (!['pending_review','processing','needs_correction'].includes(imp.status)) throw new Error('This import is not open for draft editing.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.transaction_date)) throw new Error('Enter the original transaction date as YYYY-MM-DD.');
  const date = new Date(`${input.transaction_date}T12:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0,10) !== input.transaction_date) throw new Error('The original transaction date is invalid.');
  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || amount < 0) throw new Error('Amount must be zero or greater.');
  if (input.category === 'previous_loan_balance') {
    const issued = Number(input.loan_issued_plus_interest);
    if (!Number.isFinite(issued) || issued <= 0) throw new Error('Enter a valid original loan amount including interest. The amount must be greater than zero.');
    if (!validIsoDateOnly(input.loan_issued_date)) throw new Error('Enter a valid loan issue date as YYYY-MM-DD.');
    if (!validIsoDateOnly(input.loan_due_date)) throw new Error('Enter a valid loan due date as YYYY-MM-DD.');
    if (!validIsoDateOnly(input.loan_balance_date || input.transaction_date)) throw new Error('Enter a valid loan balance date as YYYY-MM-DD.');
  }
  if (input.member_id != null) {
    const member = await db.getFirstAsync<{ id: number; full_name: string; member_number: string }>(
      'SELECT id, full_name, member_number FROM members WHERE id = ? AND group_id = ? LIMIT 1', input.member_id, input.group_id,
    );
    if (!member) throw new Error('The selected member does not belong to this group.');
    const result = await db.runAsync(
      `INSERT INTO historical_migration_drafts (import_id, group_id, member_id, member_name, member_number, category, transaction_date, amount, loan_issued_plus_interest, loan_issued_date, loan_due_date, loan_balance_date, is_opening_balance, description, source_reference, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
      input.import_id, input.group_id, member.id, member.full_name, member.member_number, input.category, input.transaction_date,
      amount, input.category === 'previous_loan_balance' ? (input.loan_issued_plus_interest ?? null) : null,
      input.category === 'previous_loan_balance' ? (input.loan_issued_date ?? null) : null,
      input.category === 'previous_loan_balance' ? (input.loan_due_date ?? null) : null,
      input.category === 'previous_loan_balance' ? (input.loan_balance_date ?? input.transaction_date) : null,
      input.is_opening_balance ? 1 : 0, normalizeText(input.description || ''), normalizeText(input.source_reference || ''), now(), now(),
    );
    return Number(result.lastInsertRowId);
  }
  if (['savings','loan_issued','loan_repayment','previous_loan_balance','fine','insurance'].includes(input.category)) {
    throw new Error('Choose the member for this transaction category.');
  }
  const result = await db.runAsync(
    `INSERT INTO historical_migration_drafts (import_id, group_id, member_id, member_name, member_number, category, transaction_date, amount, is_opening_balance, description, source_reference, status, created_at, updated_at)
     VALUES (?, ?, NULL, '', '', ?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
    input.import_id, input.group_id, input.category, input.transaction_date, amount, input.is_opening_balance ? 1 : 0,
    normalizeText(input.description || ''), normalizeText(input.source_reference || ''), now(), now(),
  );
  return Number(result.lastInsertRowId);
}

export async function getHistoricalMigrationDrafts(importId: number, groupId: number): Promise<HistoricalMigrationDraft[]> {
  const db = await getDatabase();
  return db.getAllAsync<HistoricalMigrationDraft>(
    `SELECT * FROM historical_migration_drafts WHERE import_id = ? AND group_id = ? ORDER BY transaction_date, id`, importId, groupId,
  );
}

export async function updateHistoricalMigrationDraft(input: {
  id: number; import_id: number; group_id: number; member_id?: number | null; category: HistoricalMigrationCategory;
  transaction_date: string; amount: number; is_opening_balance?: boolean; description?: string; source_reference?: string;
  loan_issued_plus_interest?: number | null; loan_issued_date?: string | null;
  loan_due_date?: string | null; loan_balance_date?: string | null;
}): Promise<void> {
  await assertHistoricalMigrationOpen(input.group_id);
  const db = await getDatabase();
  const imp = await db.getFirstAsync<{ status: string }>(
    'SELECT status FROM historical_migration_imports WHERE id = ? AND group_id = ? LIMIT 1', input.import_id, input.group_id,
  );
  if (!imp || !['pending_review','processing','needs_correction'].includes(imp.status)) throw new Error('This import is closed or awaiting verification.');
  const date = new Date(`${input.transaction_date}T12:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.transaction_date) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0,10) !== input.transaction_date) throw new Error('Enter a valid original date as YYYY-MM-DD.');
  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || amount < 0) throw new Error('Amount must be zero or greater.');
  if (input.category === 'previous_loan_balance') {
    const issued = Number(input.loan_issued_plus_interest);
    if (!Number.isFinite(issued) || issued <= 0) throw new Error('Enter a valid original loan amount including interest. The amount must be greater than zero.');
    if (!validIsoDateOnly(input.loan_issued_date)) throw new Error('Enter a valid loan issue date as YYYY-MM-DD.');
    if (!validIsoDateOnly(input.loan_due_date)) throw new Error('Enter a valid loan due date as YYYY-MM-DD.');
    if (!validIsoDateOnly(input.loan_balance_date || input.transaction_date)) throw new Error('Enter a valid loan balance date as YYYY-MM-DD.');
  }
  let memberName = '', memberNumber = '';
  if (input.member_id != null) {
    const member = await db.getFirstAsync<{ full_name: string; member_number: string }>(
      'SELECT full_name, member_number FROM members WHERE id = ? AND group_id = ? LIMIT 1', input.member_id, input.group_id,
    );
    if (!member) throw new Error('The selected member does not belong to this group.');
    memberName = member.full_name; memberNumber = member.member_number;
  } else if (['savings','loan_issued','loan_repayment','previous_loan_balance','fine','insurance'].includes(input.category)) {
    throw new Error('Choose the member for this transaction category.');
  }
  const result = await db.runAsync(
    `UPDATE historical_migration_drafts SET member_id = ?, member_name = ?, member_number = ?, category = ?, transaction_date = ?, amount = ?, loan_issued_plus_interest = ?, loan_issued_date = ?, loan_due_date = ?, loan_balance_date = ?, is_opening_balance = ?, description = ?, source_reference = ?, status = 'draft', validation_error = '', updated_at = ?
     WHERE id = ? AND import_id = ? AND group_id = ? AND status != 'approved'`,
    input.member_id ?? null, memberName, memberNumber, input.category, input.transaction_date, amount,
    input.category === 'previous_loan_balance' ? (input.loan_issued_plus_interest ?? null) : null,
    input.category === 'previous_loan_balance' ? (input.loan_issued_date ?? null) : null,
    input.category === 'previous_loan_balance' ? (input.loan_due_date ?? null) : null,
    input.category === 'previous_loan_balance' ? (input.loan_balance_date ?? input.transaction_date) : null,
    input.is_opening_balance ? 1 : 0, normalizeText(input.description || ''), normalizeText(input.source_reference || ''), now(), input.id, input.import_id, input.group_id,
  );
  if (result.changes === 0) throw new Error('Draft was not updated. It may be locked or no longer exist.');
}

export async function deleteHistoricalMigrationDraft(id: number, importId: number, groupId: number): Promise<void> {
  await assertHistoricalMigrationOpen(groupId);
  const db = await getDatabase();
  const imp = await db.getFirstAsync<{ status: string }>(
    'SELECT status FROM historical_migration_imports WHERE id = ? AND group_id = ? LIMIT 1', importId, groupId,
  );
  if (!imp || !['pending_review','processing','needs_correction'].includes(imp.status)) throw new Error('This import is closed or awaiting verification.');
  await db.runAsync("DELETE FROM historical_migration_drafts WHERE id = ? AND import_id = ? AND group_id = ? AND status != 'approved'", id, importId, groupId);
}

export async function setHistoricalMigrationDraftsAwaitingVerification(importId: number, groupId: number): Promise<void> {
  await assertHistoricalMigrationOpen(groupId);
  const db = await getDatabase();
  const count = await db.getFirstAsync<{ count: number }>(
    'SELECT COUNT(*) AS count FROM historical_migration_drafts WHERE import_id = ? AND group_id = ?', importId, groupId,
  );
  if (!Number(count?.count || 0)) throw new Error('Add at least one transaction draft before submitting for verification.');
  await db.withTransactionAsync(async () => {
    await db.runAsync("UPDATE historical_migration_drafts SET status = 'awaiting_verification', updated_at = ? WHERE import_id = ? AND group_id = ? AND status != 'approved'", now(), importId, groupId);
    await db.runAsync("UPDATE historical_migration_imports SET status = 'awaiting_verification', updated_at = ? WHERE id = ? AND group_id = ? AND status != 'approved'", now(), importId, groupId);
  });
}

/* ============================================================
   HISTORICAL LEDGER MIGRATION — STEP 3
   Member verification, validation and administrator approval.
   Posting and approval audit are atomic and idempotent per draft.
   ============================================================ */

export async function returnHistoricalMigrationImportForCorrection(
  groupId: number, importId: number, reviewerMemberId: number, reason = 'Returned by administrator for correction.',
): Promise<void> {
  await requireHistoricalChairperson(groupId, reviewerMemberId);
  await assertHistoricalMigrationOpen(groupId);
  const db = await getDatabase();
  const row = await db.getFirstAsync<{ status: string; notes: string }>(
    'SELECT status, notes FROM historical_migration_imports WHERE id = ? AND group_id = ? LIMIT 1', importId, groupId,
  );
  if (!row) throw new Error('Historical import was not found.');
  if (row.status !== 'awaiting_verification') throw new Error('Only an import awaiting verification can be returned for correction.');
  const timestamp = now();
  const auditNote = `${normalizeText(reason)} (${timestamp})`;
  await db.withTransactionAsync(async () => {
    await db.runAsync(
      "UPDATE historical_migration_drafts SET status = 'needs_correction', updated_at = ? WHERE import_id = ? AND group_id = ? AND status = 'awaiting_verification'",
      timestamp, importId, groupId,
    );
    await db.runAsync(
      "UPDATE historical_migration_imports SET status = 'needs_correction', notes = ?, updated_at = ? WHERE id = ? AND group_id = ?",
      [normalizeText(row.notes || ''), auditNote].filter(Boolean).join(' | '), timestamp, importId, groupId,
    );
  });
}

export type HistoricalMigrationApprovalResult = {
  import_id: number;
  approved_drafts: number;
  posted_transactions: number;
  saved_opening_balances: number;
  saved_loan_snapshots: number;
};

export async function approveHistoricalMigrationImport(input: {
  group_id: number;
  import_id: number;
  approver_member_id: number;
  confirmed_member_numbers: Record<number, string>;
  evidence_reviewed: boolean;
  amounts_reviewed: boolean;
  draft_ids?: number[];
}): Promise<HistoricalMigrationApprovalResult> {
  const { group_id: groupId, import_id: importId, approver_member_id: approverId } = input;
  await requireHistoricalChairperson(groupId, approverId);
  await assertHistoricalMigrationOpen(groupId);
  if (input.evidence_reviewed !== true || input.amounts_reviewed !== true) {
    throw new Error('Confirm that the original ledger evidence and every amount/date have been reviewed before approval.');
  }

  const db = await getDatabase();
  const timestamp = now();
  const result: HistoricalMigrationApprovalResult = {
    import_id: importId, approved_drafts: 0, posted_transactions: 0,
    saved_opening_balances: 0, saved_loan_snapshots: 0,
  };

  await db.withTransactionAsync(async () => {
    const existingClosure = await db.getFirstAsync<{ id: number }>(
      'SELECT id FROM historical_migration_closures WHERE group_id = ? LIMIT 1', groupId,
    );
    if (existingClosure) throw new Error('Historical migration has already been closed for this group.');
    const imp = await db.getFirstAsync<{
      id: number; group_id: number; status: string; evidence_name: string; source_reference: string;
    }>(
      'SELECT id, group_id, status, evidence_name, source_reference FROM historical_migration_imports WHERE id = ? AND group_id = ? LIMIT 1',
      importId, groupId,
    );
    if (!imp) throw new Error('The selected historical import does not belong to this group.');
    if (imp.status !== 'awaiting_verification') throw new Error('Only imports awaiting verification can be approved.');

    const selectedDraftIds = Array.from(new Set((input.draft_ids ?? []).map(Number).filter((id) => Number.isInteger(id) && id > 0)));
    const draftFilter = selectedDraftIds.length
      ? ` AND id IN (${selectedDraftIds.map(() => '?').join(',')})`
      : '';
    const drafts = await db.getAllAsync<HistoricalMigrationDraft>(
      `SELECT * FROM historical_migration_drafts WHERE import_id = ? AND group_id = ? AND status <> 'rejected'${draftFilter} ORDER BY transaction_date ASC, id ASC`,
      importId, groupId, ...selectedDraftIds,
    );
    if (!drafts.length) throw new Error('There are no transaction drafts to approve.');
    if (selectedDraftIds.length && drafts.length !== selectedDraftIds.length) {
      throw new Error('One or more selected HASH records do not belong to this import or are no longer available.');
    }

    const today = new Date();
    const todayIso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    const memberRequired = new Set(['savings','loan_issued','loan_repayment','previous_loan_balance','fine','insurance']);
    const supported = new Set(['savings','loan_issued','loan_repayment','previous_loan_balance','fine','insurance','group_income','group_expense']);

    // Validate the entire batch before the first financial write.
    const verifiedMembers = new Map<number, { id: number; member_number: string; full_name: string }>();
    for (const draft of drafts) {
      if (draft.status !== 'awaiting_verification') throw new Error(`Draft #${draft.id} is not awaiting verification.`);
      if (!supported.has(draft.category)) throw new Error(`Draft #${draft.id} uses category "${draft.category}". Select a supported financial category before approval.`);
      if (!validIsoDateOnly(draft.transaction_date) || draft.transaction_date > todayIso) throw new Error(`Draft #${draft.id} has an invalid or future transaction date.`);
      const amount = Number(draft.amount);
      if (!Number.isFinite(amount) || amount < 0 || (draft.category !== 'previous_loan_balance' && amount <= 0)) {
        throw new Error(`Draft #${draft.id} has an invalid amount.`);
      }
      if (draft.category === 'previous_loan_balance') {
        const issued = Number(draft.loan_issued_plus_interest);
        if (!Number.isFinite(issued) || issued < 0 ||
            !validIsoDateOnly(draft.loan_issued_date) ||
            !validIsoDateOnly(draft.loan_due_date) ||
            !validIsoDateOnly(draft.loan_balance_date || draft.transaction_date)) {
          throw new Error(`Draft #${draft.id} is missing a valid original loan amount or loan date.`);
        }
      }
      if (draft.is_opening_balance === 1 && draft.category !== 'savings') {
        throw new Error(`Draft #${draft.id}: the opening-balance flag is only valid for a savings opening balance. Previous loan balances use their own snapshot category.`);
      }
      const priorApproval = await db.getFirstAsync<{ id: number }>(
        'SELECT id FROM historical_migration_approvals WHERE draft_id = ? LIMIT 1', draft.id,
      );
      if (priorApproval) throw new Error(`Draft #${draft.id} has already been approved and cannot be posted again.`);
      if (memberRequired.has(draft.category)) {
        if (!draft.member_id) throw new Error(`Draft #${draft.id} requires a member.`);
        const member = await db.getFirstAsync<{ id: number; member_number: string; full_name: string }>(
          'SELECT id, member_number, full_name FROM members WHERE id = ? AND group_id = ? LIMIT 1',
          draft.member_id, groupId,
        );
        if (!member) throw new Error(`The member on draft #${draft.id} does not belong to this group.`);
        const typedNumber = normalizeText(input.confirmed_member_numbers[draft.id] || '').toUpperCase();
        if (!typedNumber || typedNumber !== normalizeText(member.member_number).toUpperCase()) {
          throw new Error(`Verify the member number for ${member.full_name} on draft #${draft.id}. Enter the exact number shown in the member register.`);
        }
        if (draft.member_number && normalizeText(draft.member_number).toUpperCase() !== normalizeText(member.member_number).toUpperCase()) {
          throw new Error(`Draft #${draft.id} has a member-number mismatch. Return to Step 2 and correct the member before approval.`);
        }
        verifiedMembers.set(draft.id, member);
      } else if (draft.member_id != null) {
        const member = await db.getFirstAsync<{ id: number; member_number: string; full_name: string }>(
          'SELECT id, member_number, full_name FROM members WHERE id = ? AND group_id = ? LIMIT 1',
          draft.member_id, groupId,
        );
        if (!member) throw new Error(`The optional member on draft #${draft.id} does not belong to this group.`);
        verifiedMembers.set(draft.id, member);
      }
    }

    await ensureFinancialAccountsForGroup(db, groupId);

    for (const draft of drafts) {
      const amount = Number(draft.amount);
      const member = verifiedMembers.get(draft.id) || null;
      const sourceReference = normalizeText(draft.source_reference || imp.source_reference || '')
        || `HIST-MIG-${groupId}-${importId}-${draft.id}`;
      const description = normalizeText(draft.description || '') || `Historical ${draft.category.replace(/_/g, ' ')}`;
      const reason = `${description} — ${sourceReference}`;
      const ledgerDate = `${draft.transaction_date}T12:00:00.000Z`;
      let postingKind = 'financial_transaction';
      let transactionId: number | null = null;
      let loanBalanceId: number | null = null;

      if (draft.category === 'savings' && draft.is_opening_balance === 1) {
        postingKind = 'opening_savings_balance';
        const existing = await db.getFirstAsync<{ opening_savings: number | null }>(
          'SELECT opening_savings FROM member_opening_balances WHERE group_id = ? AND member_id = ? LIMIT 1',
          groupId, member!.id,
        );
        if (existing && existing.opening_savings != null && Number(existing.opening_savings) !== 0) {
          throw new Error(`Member ${member!.member_number} already has an opening savings balance. Reconcile it before approving this new opening balance.`);
        }
        if (existing) {
          await db.runAsync(
            'UPDATE member_opening_balances SET opening_savings = ?, saved_at = ? WHERE group_id = ? AND member_id = ?',
            amount, timestamp, groupId, member!.id,
          );
        } else {
          await db.runAsync(
            `INSERT INTO member_opening_balances (member_id, group_id, opening_shares, share_value, opening_savings, opening_loan_balance, loan_due_date, saved_at)
             VALUES (?, ?, NULL, NULL, ?, 0, NULL, ?)`,
            member!.id, groupId, amount, timestamp,
          );
        }
        result.saved_opening_balances += 1;
      } else if (draft.category === 'previous_loan_balance') {
        postingKind = 'loan_balance_snapshot';
        const snapshotDate = draft.loan_balance_date || draft.transaction_date;
        const duplicateDate = await db.getFirstAsync<{ id: number }>(
          'SELECT id FROM historical_member_loan_balances WHERE group_id = ? AND member_id = ? AND transaction_date = ? AND is_deleted = 0 LIMIT 1',
          groupId, member!.id, snapshotDate,
        );
        if (duplicateDate) throw new Error(`Member ${member!.member_number} already has a loan balance snapshot on ${snapshotDate}. Reconcile the existing snapshot first.`);
        const inserted = await db.runAsync(
          `INSERT INTO historical_member_loan_balances (group_id, member_id, balance, loan_issued_plus_interest, loan_issued_date, loan_due_date, book_entry_date, transaction_date, source_reference, source_notes, is_deleted, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
          groupId, member!.id, amount, draft.loan_issued_plus_interest ?? null,
          draft.loan_issued_date ?? null, draft.loan_due_date ?? null, draft.transaction_date,
          snapshotDate, `${sourceReference}-D${draft.id}`.slice(0, 120), reason, timestamp,
        );
        loanBalanceId = Number(inserted.lastInsertRowId);
        result.saved_loan_snapshots += 1;
      } else {
        let accountType: FinancialAccountType;
        let transactionType: string;
        let signedAmount = amount;
        switch (draft.category) {
          case 'savings': accountType = 'savings'; transactionType = 'savings_contribution'; break;
          case 'loan_issued': accountType = 'loan_fund'; transactionType = 'loan_issued'; signedAmount = -amount; break;
          case 'loan_repayment': accountType = 'loan_repayment'; transactionType = 'loan_repayment'; break;
          case 'insurance': accountType = 'insurance_fund'; transactionType = 'insurance_contribution'; break;
          case 'fine': accountType = 'fines'; transactionType = 'fine_payment'; break;
          case 'group_income': accountType = 'external_fund'; transactionType = 'external_fund'; break;
          case 'group_expense': accountType = 'expenditure_fund'; transactionType = 'expenditure'; signedAmount = -amount; break;
          default: throw new Error(`Unsupported financial category on draft #${draft.id}.`);
        }
        const inserted = await db.runAsync(
          `INSERT INTO financial_transactions (group_id, account_type, amount, reason, member_id, meeting_id, collection_id, transaction_type, reversed_transaction_id, reversed, created_at)
           VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, NULL, 0, ?)`,
          groupId, accountType, signedAmount, reason, member?.id ?? null, transactionType, ledgerDate,
        );
        transactionId = Number(inserted.lastInsertRowId);
        if (draft.category === 'loan_repayment') {
          // Re-run the chronological split migration when the next financial
          // summary is requested, including this newly approved backdated row.
          await db.runAsync('UPDATE groups SET loan_repayment_split_migrated_at = NULL WHERE id = ?', groupId);
        }
        await db.runAsync(
          'UPDATE financial_accounts SET balance = balance + ?, updated_at = ? WHERE group_id = ? AND account_type = ?',
          signedAmount, timestamp, groupId, accountType,
        );
        if (draft.category === 'fine' || draft.category === 'insurance') {
          await db.runAsync(
            `INSERT INTO historical_extra_entries
              (group_id, member_id, transaction_id, entry_type, amount, transaction_date, fine_reason, lender_name, interest_amount, due_date, source_reference, source_notes, is_deleted, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, '', 0, NULL, ?, ?, 0, ?)`,
            groupId, member?.id ?? null, transactionId, draft.category, amount, draft.transaction_date,
            draft.category === 'fine' ? (description || 'other') : '', sourceReference, reason, timestamp,
          );
        }
        if (member) {
          // The member passbook records loan issued as a positive amount in the existing app convention.
          const passbookAmount = draft.category === 'loan_issued' ? amount : signedAmount;
          const passbookType = draft.category === 'fine'
            ? 'fine'
            : (draft.category === 'group_income' || draft.category === 'group_expense')
              ? 'historical_group_transaction'
              : transactionType;
          await addPassbookEntry(db, groupId, member.id, null, transactionId, passbookType, passbookAmount, reason, ledgerDate);
        }
        result.posted_transactions += 1;
      }

      await db.runAsync(
        `INSERT INTO historical_migration_approvals
          (group_id, import_id, draft_id, approved_by_member_id, verified_member_id, confirmed_member_number,
           posting_kind, posted_transaction_id, posted_loan_balance_id, source_reference, approved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        groupId, importId, draft.id, approverId, member?.id ?? null,
        member ? normalizeText(input.confirmed_member_numbers[draft.id]).toUpperCase() : '',
        postingKind, transactionId, loanBalanceId, sourceReference, timestamp,
      );
      await db.runAsync(
        "UPDATE historical_migration_drafts SET status = 'approved', updated_at = ? WHERE id = ? AND import_id = ? AND group_id = ?",
        timestamp, draft.id, importId, groupId,
      );
      result.approved_drafts += 1;
    }

    const remainingDrafts = await db.getFirstAsync<{ count: number }>(
      "SELECT COUNT(*) AS count FROM historical_migration_drafts WHERE import_id = ? AND group_id = ? AND status NOT IN ('approved','rejected')",
      importId, groupId,
    );
    if (Number(remainingDrafts?.count ?? 0) === 0) {
      await db.runAsync(
        "UPDATE historical_migration_imports SET status = 'approved', updated_at = ? WHERE id = ? AND group_id = ?",
        timestamp, importId, groupId,
      );
    }
    await db.runAsync('UPDATE groups SET last_activity_at = ? WHERE id = ?', timestamp, groupId);
  });

  return result;
}


export type ConfirmAllHistoricalResult =
  | {
      success: true;
      already_confirmed: boolean;
      imports_approved: number;
      approved_drafts: number;
      posted_transactions: number;
      saved_opening_balances: number;
      saved_loan_snapshots: number;
      superseded_skipped: number;
      failed_records: Array<{ hash: number; reason: string }>;
    }
  | Extract<HistoricalChairpersonPinResult, { success: false }>;

/**
 * "CONFIRM ALL RECORDS": the ONLY path that moves reviewed historical
 * drafts into the real ledger (financial accounts, member passbooks, loan
 * snapshots) so they appear on the Home screen.
 *
 * Rule: the active Chairperson with the correct PIN only (checked here, inside the
 * same call, so it cannot be bypassed from the screen).
 *
 * Every approved import remains in the ledger. New imports are additive:
 * records from earlier imports are never superseded or rejected merely
 * because a later import contains the same member/category. Each draft is
 * posted once, guarded by its approval status and approval audit row.
 */
export async function confirmAllHistoricalRecords(input: {
  group_id: number;
  chairperson_member_id: number;
  pin: string;
}): Promise<ConfirmAllHistoricalResult> {
  const { group_id: groupId, chairperson_member_id: chairpersonId } = input;

  const auth = await verifyHistoricalChairpersonPin(groupId, chairpersonId, input.pin);
  if (auth.success === false) return auth;

  await assertHistoricalMigrationOpen(groupId);
  const db = await getDatabase();

  const imports = await db.getAllAsync<{ id: number }>(
    "SELECT id FROM historical_migration_imports WHERE group_id = ? AND status NOT IN ('approved','rejected') ORDER BY id ASC",
    groupId,
  );
  const totals = {
    success: true as const,
    already_confirmed: false,
    imports_approved: 0,
    approved_drafts: 0,
    posted_transactions: 0,
    saved_opening_balances: 0,
    saved_loan_snapshots: 0,
    superseded_skipped: 0,
    failed_records: [] as Array<{ hash: number; reason: string }>,
  };
  if (!imports.length) return { ...totals, already_confirmed: true };

  const importIds = imports.map((i) => Number(i.id));
  const drafts = await db.getAllAsync<HistoricalMigrationDraft>(
    `SELECT * FROM historical_migration_drafts
     WHERE group_id = ? AND import_id IN (${importIds.map(() => '?').join(',')})
       AND status NOT IN ('approved','rejected')
     ORDER BY import_id ASC, id ASC`,
    groupId, ...importIds,
  );

  // All pending drafts from every open import are eligible. Previously
  // approved drafts are excluded by the query above, so confirming again is
  // idempotent and cannot post an earlier record twice.
  const toPost = drafts;
  const timestamp = now();
  totals.superseded_skipped = 0;

  const memberNumbers = new Map<number, string>();
  for (const m of await db.getAllAsync<{ id: number; member_number: string }>(
    'SELECT id, member_number FROM members WHERE group_id = ?', groupId,
  )) memberNumbers.set(Number(m.id), String(m.member_number));

  for (const importId of importIds) {
    const mine = toPost.filter((d) => Number(d.import_id) === importId);
    if (!mine.length) {
      await db.runAsync(
        "UPDATE historical_migration_imports SET status = 'rejected', updated_at = ? WHERE id = ? AND group_id = ? AND status <> 'approved'",
        timestamp, importId, groupId,
      );
      continue;
    }

    for (const draft of mine) {
      try {
        // The approval function expects the import to be awaiting verification.
        await db.runAsync(
          "UPDATE historical_migration_drafts SET status = 'awaiting_verification', validation_error = '', updated_at = ? WHERE id = ? AND import_id = ? AND group_id = ? AND status NOT IN ('approved','rejected')",
          now(), draft.id, importId, groupId,
        );
        await db.runAsync(
          "UPDATE historical_migration_imports SET status = 'awaiting_verification', updated_at = ? WHERE id = ? AND group_id = ? AND status <> 'approved'",
          now(), importId, groupId,
        );

        const confirmed: Record<number, string> = {};
        if (draft.member_id != null) {
          confirmed[Number(draft.id)] = memberNumbers.get(Number(draft.member_id)) ?? '';
        }

        const result = await approveHistoricalMigrationImport({
          group_id: groupId,
          import_id: importId,
          approver_member_id: chairpersonId,
          confirmed_member_numbers: confirmed,
          evidence_reviewed: true,
          amounts_reviewed: true,
          draft_ids: [Number(draft.id)],
        });
        totals.approved_drafts += result.approved_drafts;
        totals.posted_transactions += result.posted_transactions;
        totals.saved_opening_balances += result.saved_opening_balances;
        totals.saved_loan_snapshots += result.saved_loan_snapshots;
      } catch (error: any) {
        const reason = String(error?.message || error || 'This record could not be imported.');
        totals.failed_records.push({ hash: Number(draft.id), reason });
        await db.runAsync(
          "UPDATE historical_migration_drafts SET status = 'needs_correction', validation_error = ?, updated_at = ? WHERE id = ? AND import_id = ? AND group_id = ? AND status <> 'approved'",
          reason, now(), draft.id, importId, groupId,
        );
        await db.runAsync(
          "UPDATE historical_migration_imports SET status = 'needs_correction', updated_at = ? WHERE id = ? AND group_id = ? AND status <> 'approved'",
          now(), importId, groupId,
        );
      }
    }

    const remaining = await db.getFirstAsync<{ count: number }>(
      "SELECT COUNT(*) AS count FROM historical_migration_drafts WHERE import_id = ? AND group_id = ? AND status NOT IN ('approved','rejected')",
      importId, groupId,
    );
    if (Number(remaining?.count ?? 0) === 0) {
      await db.runAsync(
        "UPDATE historical_migration_imports SET status = 'approved', updated_at = ? WHERE id = ? AND group_id = ?",
        now(), importId, groupId,
      );
      totals.imports_approved += 1;
    } else {
      await db.runAsync(
        "UPDATE historical_migration_imports SET status = 'needs_correction', updated_at = ? WHERE id = ? AND group_id = ? AND status <> 'approved'",
        now(), importId, groupId,
      );
    }
  }

  return totals;
}

/* ============================================================
   HISTORICAL LEDGER MIGRATION — STEP 4
   Read-only reconciliation report. This does not post, reverse,
   edit or delete financial records.
   ============================================================ */

export type HistoricalMigrationReconciliation = {
  imports: {
    total: number;
    approved: number;
    rejected: number;
    awaiting_verification: number;
    pending_or_correction: number;
  };
  drafts: {
    total: number;
    approved: number;
    unapproved: number;
    approved_value: number;
  };
  categories: Array<{
    category: string;
    total_count: number;
    approved_count: number;
    approved_amount: number;
    opening_savings_amount: number;
  }>;
  recent_approvals: Array<{
    draft_id: number;
    category: string;
    transaction_date: string;
    amount: number;
    member_name: string;
    member_number: string;
    approver_name: string;
    source_reference: string;
    posting_kind: string;
    approved_at: string;
  }>;
};

export async function getHistoricalMigrationReconciliation(
  groupId: number,
): Promise<HistoricalMigrationReconciliation> {
  const db = await getDatabase();
  const importCounts = await db.getFirstAsync<{
    total: number; approved: number; rejected: number;
    awaiting_verification: number; pending_or_correction: number;
  }>(
    `SELECT COUNT(*) AS total,
      COALESCE(SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END), 0) AS approved,
      COALESCE(SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END), 0) AS rejected,
      COALESCE(SUM(CASE WHEN status = 'awaiting_verification' THEN 1 ELSE 0 END), 0) AS awaiting_verification,
      COALESCE(SUM(CASE WHEN status IN ('pending_review','processing','needs_correction') THEN 1 ELSE 0 END), 0) AS pending_or_correction
     FROM historical_migration_imports WHERE group_id = ?`,
    groupId,
  );
  const draftCounts = await db.getFirstAsync<{
    total: number; approved: number; unapproved: number; approved_value: number;
  }>(
    `SELECT COUNT(*) AS total,
      COALESCE(SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END), 0) AS approved,
      COALESCE(SUM(CASE WHEN status != 'approved' THEN 1 ELSE 0 END), 0) AS unapproved,
      COALESCE(SUM(CASE WHEN status = 'approved' AND category NOT IN ('previous_loan_balance') THEN amount ELSE 0 END), 0) AS approved_value
     FROM historical_migration_drafts WHERE group_id = ?`,
    groupId,
  );
  const categoryRows = await db.getAllAsync<{
    category: string; total_count: number; approved_count: number;
    approved_amount: number; opening_savings_amount: number;
  }>(
    `SELECT category,
      COUNT(*) AS total_count,
      COALESCE(SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END), 0) AS approved_count,
      COALESCE(SUM(CASE WHEN status = 'approved' AND category != 'previous_loan_balance' THEN amount ELSE 0 END), 0) AS approved_amount,
      COALESCE(SUM(CASE WHEN status = 'approved' AND category = 'savings' AND is_opening_balance = 1 THEN amount ELSE 0 END), 0) AS opening_savings_amount
     FROM historical_migration_drafts WHERE group_id = ? GROUP BY category ORDER BY category`,
    groupId,
  );
  const recentApprovals = await db.getAllAsync<{
    draft_id: number; category: string; transaction_date: string; amount: number;
    member_name: string; member_number: string; approver_name: string;
    source_reference: string; posting_kind: string; approved_at: string;
  }>(
    `SELECT d.id AS draft_id, d.category, d.transaction_date, d.amount,
      COALESCE(m.full_name, d.member_name, 'Group transaction') AS member_name,
      COALESCE(m.member_number, d.member_number, '') AS member_number,
      approver.full_name AS approver_name, a.source_reference, a.posting_kind, a.approved_at
     FROM historical_migration_approvals a
     JOIN historical_migration_drafts d ON d.id = a.draft_id AND d.group_id = a.group_id
     LEFT JOIN members m ON m.id = a.verified_member_id AND m.group_id = a.group_id
     JOIN members approver ON approver.id = a.approved_by_member_id
     WHERE a.group_id = ? ORDER BY a.approved_at DESC, a.id DESC LIMIT 100`,
    groupId,
  );
  return {
    imports: {
      total: Number(importCounts?.total || 0),
      approved: Number(importCounts?.approved || 0),
      rejected: Number(importCounts?.rejected || 0),
      awaiting_verification: Number(importCounts?.awaiting_verification || 0),
      pending_or_correction: Number(importCounts?.pending_or_correction || 0),
    },
    drafts: {
      total: Number(draftCounts?.total || 0),
      approved: Number(draftCounts?.approved || 0),
      unapproved: Number(draftCounts?.unapproved || 0),
      approved_value: Number(draftCounts?.approved_value || 0),
    },
    categories: categoryRows.map((row) => ({
      category: row.category,
      total_count: Number(row.total_count || 0),
      approved_count: Number(row.approved_count || 0),
      approved_amount: Number(row.approved_amount || 0),
      opening_savings_amount: Number(row.opening_savings_amount || 0),
    })),
    recent_approvals: recentApprovals.map((row) => ({
      ...row,
      draft_id: Number(row.draft_id),
      amount: Number(row.amount || 0),
    })),
  };
}

export async function getHistoricalMigrationApprovalHistory(
  groupId: number,
  importId: number,
): Promise<Array<{
  draft_id: number; approved_by_member_id: number; approver_name: string;
  verified_member_id: number | null; confirmed_member_number: string;
  posting_kind: string; posted_transaction_id: number | null;
  posted_loan_balance_id: number | null; source_reference: string; approved_at: string;
}>> {
  const db = await getDatabase();
  return db.getAllAsync<{
    draft_id: number; approved_by_member_id: number; approver_name: string;
    verified_member_id: number | null; confirmed_member_number: string;
    posting_kind: string; posted_transaction_id: number | null;
    posted_loan_balance_id: number | null; source_reference: string; approved_at: string;
  }>(
    `SELECT a.draft_id, a.approved_by_member_id, approver.full_name AS approver_name,
            a.verified_member_id, a.confirmed_member_number, a.posting_kind,
            a.posted_transaction_id, a.posted_loan_balance_id, a.source_reference, a.approved_at
     FROM historical_migration_approvals a
     JOIN members approver ON approver.id = a.approved_by_member_id
     WHERE a.group_id = ? AND a.import_id = ? ORDER BY a.id ASC`,
    groupId, importId,
  );
}

/* ============================================================
   HISTORICAL LEDGER MIGRATION — STEP 5 (FINAL)
   One-time, immutable group sign-off. This closes historical imports only;
   it does not stop normal ongoing digital VSLA transactions.
   ============================================================ */

export type HistoricalMigrationClosure = {
  id: number;
  group_id: number;
  signed_off_by_member_id: number;
  signed_off_by_name: string;
  signed_off_by_number: string;
  signed_off_at: string;
  closure_date: string;
  active_member_count: number;
  approved_import_count: number;
  approved_draft_count: number;
  rejected_import_count: number;
  verified_group_cash: number;
  verified_insurance_fund: number;
  verified_fines_fund: number;
  verified_outstanding_loans: number;
  paper_ledgers_reviewed: number;
  member_balances_reviewed: number;
  group_funds_reconciled: number;
  unresolved_items_resolved: number;
  rejected_items_reviewed: number;
  final_backup_completed: number;
  closure_notes: string;
};

export type HistoricalMigrationClosureStatus = {
  closed: boolean;
  closure: HistoricalMigrationClosure | null;
  active_member_count: number;
  total_imports: number;
  approved_imports: number;
  rejected_imports: number;
  unresolved_imports: number;
  total_drafts: number;
  approved_drafts: number;
  unapproved_drafts: number;
};

export async function getHistoricalMigrationClosureStatus(
  groupId: number,
): Promise<HistoricalMigrationClosureStatus> {
  const db = await getDatabase();
  const [closure, members, imports, drafts] = await Promise.all([
    db.getFirstAsync<HistoricalMigrationClosure>(
      `SELECT c.*, m.full_name AS signed_off_by_name, m.member_number AS signed_off_by_number
       FROM historical_migration_closures c
       JOIN members m ON m.id = c.signed_off_by_member_id
       WHERE c.group_id = ? LIMIT 1`, groupId,
    ),
    db.getFirstAsync<{ count: number }>(
      "SELECT COUNT(*) AS count FROM members WHERE group_id = ? AND status = 'active'", groupId,
    ),
    db.getFirstAsync<{
      total: number; approved: number; rejected: number; unresolved: number;
    }>(
      `SELECT COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END),0) AS approved,
        COALESCE(SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END),0) AS rejected,
        COALESCE(SUM(CASE WHEN status IN ('pending_review','processing','needs_correction','awaiting_verification') THEN 1 ELSE 0 END),0) AS unresolved
       FROM historical_migration_imports WHERE group_id = ?`, groupId,
    ),
    db.getFirstAsync<{ total: number; approved: number; unapproved: number }>(
      `SELECT COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN d.status = 'approved' THEN 1 ELSE 0 END),0) AS approved,
        COALESCE(SUM(CASE WHEN d.status != 'approved' AND i.status != 'rejected' THEN 1 ELSE 0 END),0) AS unapproved
       FROM historical_migration_drafts d
       JOIN historical_migration_imports i ON i.id = d.import_id AND i.group_id = d.group_id
       WHERE d.group_id = ?`, groupId,
    ),
  ]);
  return {
    closed: !!closure,
    closure: closure ? {
      ...closure,
      active_member_count: Number(closure.active_member_count || 0),
      approved_import_count: Number(closure.approved_import_count || 0),
      approved_draft_count: Number(closure.approved_draft_count || 0),
      rejected_import_count: Number(closure.rejected_import_count || 0),
      verified_group_cash: Number(closure.verified_group_cash || 0),
      verified_insurance_fund: Number(closure.verified_insurance_fund || 0),
      verified_fines_fund: Number(closure.verified_fines_fund || 0),
      verified_outstanding_loans: Number(closure.verified_outstanding_loans || 0),
    } : null,
    active_member_count: Number(members?.count || 0),
    total_imports: Number(imports?.total || 0),
    approved_imports: Number(imports?.approved || 0),
    rejected_imports: Number(imports?.rejected || 0),
    unresolved_imports: Number(imports?.unresolved || 0),
    total_drafts: Number(drafts?.total || 0),
    approved_drafts: Number(drafts?.approved || 0),
    unapproved_drafts: Number(drafts?.unapproved || 0),
  };
}

export async function closeHistoricalMigration(input: {
  group_id: number;
  signed_off_by_member_id: number;
  verified_group_cash: number;
  verified_insurance_fund: number;
  verified_fines_fund: number;
  verified_outstanding_loans: number;
  paper_ledgers_reviewed: boolean;
  member_balances_reviewed: boolean;
  group_funds_reconciled: boolean;
  unresolved_items_resolved: boolean;
  rejected_items_reviewed: boolean;
  final_backup_completed: boolean;
  closure_notes: string;
}): Promise<number> {
  const groupId = Number(input.group_id);
  const signerId = Number(input.signed_off_by_member_id);
  await requireHistoricalChairperson(groupId, signerId);
  const confirmations = [
    input.paper_ledgers_reviewed,
    input.member_balances_reviewed,
    input.group_funds_reconciled,
    input.unresolved_items_resolved,
    input.rejected_items_reviewed,
    input.final_backup_completed,
  ];
  if (confirmations.some((value) => value !== true)) {
    throw new Error('Complete all six migration sign-off checks before closing the historical migration.');
  }
  const values = [
    input.verified_group_cash,
    input.verified_insurance_fund,
    input.verified_fines_fund,
    input.verified_outstanding_loans,
  ].map(Number);
  if (values.some((value) => !Number.isFinite(value) || value < 0)) {
    throw new Error(`Enter valid non-negative ${cur()} figures for cash, insurance, fines and outstanding loans.`);
  }
  const notes = normalizeText(input.closure_notes || '');
  if (notes.length < 12) throw new Error('Enter a sign-off note of at least 12 characters describing the final ledger comparison.');

  const db = await getDatabase();
  const timestamp = now();
  const date = timestamp.slice(0, 10);
  let closureId = 0;
  await db.withTransactionAsync(async () => {
    const alreadyClosed = await db.getFirstAsync<{ id: number }>(
      'SELECT id FROM historical_migration_closures WHERE group_id = ? LIMIT 1', groupId,
    );
    if (alreadyClosed) throw new Error('Historical migration has already been closed. The sign-off is permanent.');
    const unresolved = await db.getFirstAsync<{ count: number }>(
      `SELECT COUNT(*) AS count FROM historical_migration_imports
       WHERE group_id = ? AND status IN ('pending_review','processing','needs_correction','awaiting_verification')`, groupId,
    );
    const unapproved = await db.getFirstAsync<{ count: number }>(
      `SELECT COUNT(*) AS count FROM historical_migration_drafts d
       JOIN historical_migration_imports i ON i.id = d.import_id AND i.group_id = d.group_id
       WHERE d.group_id = ? AND d.status != 'approved' AND i.status != 'rejected'`, groupId,
    );
    const approvedDrafts = await db.getFirstAsync<{ count: number }>(
      "SELECT COUNT(*) AS count FROM historical_migration_drafts WHERE group_id = ? AND status = 'approved'", groupId,
    );
    const approvedImports = await db.getFirstAsync<{ count: number }>(
      "SELECT COUNT(*) AS count FROM historical_migration_imports WHERE group_id = ? AND status = 'approved'", groupId,
    );
    const rejectedImports = await db.getFirstAsync<{ count: number }>(
      "SELECT COUNT(*) AS count FROM historical_migration_imports WHERE group_id = ? AND status = 'rejected'", groupId,
    );
    const activeMembers = await db.getFirstAsync<{ count: number }>(
      "SELECT COUNT(*) AS count FROM members WHERE group_id = ? AND status = 'active'", groupId,
    );
    const unresolvedCount = Number(unresolved?.count || 0);
    const unapprovedCount = Number(unapproved?.count || 0);
    const approvedDraftCount = Number(approvedDrafts?.count || 0);
    const activeMemberCount = Number(activeMembers?.count || 0);
    if (unresolvedCount > 0) throw new Error(`Resolve all pending, processing, correction and awaiting-verification imports first. ${unresolvedCount} import(s) remain unresolved.`);
    if (unapprovedCount > 0) throw new Error(`Approve or reject every remaining draft before closure. ${unapprovedCount} draft(s) remain unapproved.`);
    if (approvedDraftCount === 0) throw new Error('No historical transaction drafts have been approved. Complete the ledger migration before signing it off.');
    if (activeMemberCount === 0) throw new Error('This group has no active members to verify.');
    const inserted = await db.runAsync(
      `INSERT INTO historical_migration_closures (
        group_id, signed_off_by_member_id, signed_off_at, closure_date,
        active_member_count, approved_import_count, approved_draft_count, rejected_import_count,
        verified_group_cash, verified_insurance_fund, verified_fines_fund, verified_outstanding_loans,
        paper_ledgers_reviewed, member_balances_reviewed, group_funds_reconciled,
        unresolved_items_resolved, rejected_items_reviewed, final_backup_completed, closure_notes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 1, 1, 1, 1, ?)`,
      groupId, signerId, timestamp, date, activeMemberCount,
      Number(approvedImports?.count || 0), approvedDraftCount, Number(rejectedImports?.count || 0),
      values[0], values[1], values[2], values[3], notes,
    );
    closureId = Number(inserted.lastInsertRowId);
  });
  return closureId;
}


/** Shared SQLite handle for small service modules (e.g. SMS history). */
export async function getAppDatabase(): Promise<SQLite.SQLiteDatabase> {
  return getDatabase();
}

/** Read-only financial overview used by the Savings & Loans dashboard. */
export async function getSavingsLoansOverview(groupId: number) {
  const db = await getDatabase();
  const members = await db.getAllAsync<any>(
    `SELECT id, member_number, full_name, status FROM members
     WHERE group_id = ? AND LOWER(COALESCE(status, 'active')) = 'active'
     ORDER BY full_name COLLATE NOCASE`, groupId,
  );
  const savings = await db.getAllAsync<any>(
    `SELECT t.id, t.member_id, t.amount, t.reason, t.created_at, t.meeting_id
     FROM financial_transactions t
     WHERE t.group_id = ? AND t.account_type = 'savings' AND t.transaction_type IN ('savings_contribution','cycle_payout','cycle_retained')
       AND t.reversed = 0 AND t.member_id IS NOT NULL
     ORDER BY t.created_at DESC, t.id DESC`, groupId,
  );
  const loans = await db.getAllAsync<any>(
    `SELECT lr.id, lr.member_id, lr.principal_amount, lr.total_interest, lr.total_due,
            lr.issue_date, lr.due_date, lr.status, lr.reason,
            COALESCE((SELECT SUM(s.principal_due + s.interest_due - s.principal_paid - s.interest_paid)
              FROM loan_repayment_schedule s WHERE s.loan_id = lr.id AND s.is_voided = 0),
              CASE WHEN lr.status = 'paid' THEN 0 ELSE lr.total_due END) AS outstanding,
            COALESCE((SELECT SUM(s.principal_paid + s.interest_paid)
              FROM loan_repayment_schedule s WHERE s.loan_id = lr.id AND s.is_voided = 0), 0) AS repaid
     FROM loan_records lr WHERE lr.group_id = ? AND lr.status != 'cancelled'
     ORDER BY lr.issue_date DESC, lr.id DESC`, groupId,
  );
  const loanTransactions = await db.getAllAsync<any>(
    `SELECT id, member_id, amount, reason, transaction_type, created_at
     FROM financial_transactions WHERE group_id = ? AND reversed = 0
       AND transaction_type IN ('loan_issued','loan_repayment')
     ORDER BY created_at DESC, id DESC`, groupId,
  );
  const loanInterest = await db.getAllAsync<any>(
    `SELECT member_id, interest_amount AS amount, created_at AS charged_at, 'Monthly interest' AS source
       FROM loan_interest_charges WHERE group_id = ?
     UNION ALL
     SELECT member_id, interest_amount AS amount, charge_date AS charged_at, 'Meeting interest' AS source
       FROM meeting_loan_interest_charges WHERE group_id = ?
     UNION ALL
     SELECT member_id, interest_amount AS amount, charge_date AS charged_at, 'Loan contract interest' AS source
       FROM loan_contract_interest_charges WHERE group_id = ?
     ORDER BY charged_at DESC`, groupId, groupId, groupId,
  );
  const insurance = await db.getAllAsync<any>(
    `SELECT id, member_id, amount, reason, transaction_type, created_at
     FROM financial_transactions WHERE group_id = ? AND account_type = 'insurance_fund'
       AND reversed = 0 ORDER BY created_at DESC, id DESC`, groupId,
  );
  const insuranceBalance = await db.getFirstAsync<any>(
    `SELECT balance FROM financial_accounts WHERE group_id = ? AND account_type = 'insurance_fund' LIMIT 1`, groupId,
  );
  const pots = await db.getAllAsync<any>(
    `SELECT p.id, p.member_id, p.base_pot, p.topup_total, p.selected_at, p.payout_status,
            p.paid_at, p.ticket_no, p.winner_status
     FROM rotating_fund_pots p WHERE p.group_id = ?
     ORDER BY p.selected_at DESC, p.id DESC`, groupId,
  );
  const topups = await db.getAllAsync<any>(
    `SELECT t.id, t.pot_id, t.giver_member_id, t.amount, t.created_at,
            t.refunded_amount, t.refunded_at, t.ticket_no, t.refund_ticket_no,
            p.member_id AS winner_member_id, p.paid_at AS winner_paid_at, p.payout_status,
            CASE WHEN COALESCE(t.refunded_amount, 0) >= t.amount - 0.0001
                       AND t.refunded_at IS NOT NULL AND COALESCE(t.refund_ticket_no, '') <> ''
                  THEN 'CLEARED' ELSE 'PENDING' END AS clearance_status
     FROM rotating_fund_topups t JOIN rotating_fund_pots p ON p.id = t.pot_id
     WHERE t.group_id = ? ORDER BY t.created_at DESC, t.id DESC`, groupId,
  );
  return {
    members,
    savings,
    loans,
    loanTransactions,
    loanInterest,
    insurance,
    insuranceBalance: Number(insuranceBalance?.balance ?? 0),
    pots,
    topups,
  };
}

/* Previous-meeting transaction review: all transaction actions are surfaced,
 * and corrections are append-only (reverse original + replacement). */
export type PreviousMeetingFinancialTransaction = FinancialTransactionRecord & {
  member_name: string | null;
  member_number: string | null;
  meeting_status: string;
  summary_approved: number;
};

export async function getPreviousMeetingFinancialTransactions(
  meetingId: number,
): Promise<PreviousMeetingFinancialTransaction[]> {
  const db = await getDatabase();
  return db.getAllAsync<PreviousMeetingFinancialTransaction>(
    `SELECT ft.*, m.name AS member_name, m.member_number,
            gm.status AS meeting_status, COALESCE(gm.summary_approved, 0) AS summary_approved
     FROM financial_transactions ft
     JOIN group_meetings gm ON gm.id = ft.meeting_id
     LEFT JOIN members m ON m.id = ft.member_id
     WHERE ft.meeting_id = ? AND ft.transaction_type <> 'reversal'
       AND ft.reversed_transaction_id IS NULL
     ORDER BY ft.created_at ASC, ft.id ASC`, meetingId,
  );
}

export async function correctPreviousMeetingFinancialTransaction(
  transactionId: number,
  correctedAmount: number,
  editorMemberId: number,
  reason: string,
): Promise<number | null> {
  const db = await getDatabase();
  const correctionReason = normalizeText(reason);
  if (!Number.isFinite(correctedAmount) || correctedAmount < 0) throw new Error('Enter a valid amount of zero or greater.');
  if (!correctionReason) throw new Error('A reason for correction is required.');
  const original = await db.getFirstAsync<FinancialTransactionRecord & { meeting_status: string; previous_meeting_editable: number; summary_approved: number }>(
    `SELECT ft.*, gm.status AS meeting_status,
            COALESCE(gm.previous_meeting_editable, 0) AS previous_meeting_editable,
            COALESCE(gm.summary_approved, 0) AS summary_approved
     FROM financial_transactions ft JOIN group_meetings gm ON gm.id = ft.meeting_id
     WHERE ft.id = ? LIMIT 1`, transactionId,
  );
  if (!original) throw new Error('Transaction not found.');
  if (original.meeting_status !== 'closed') throw new Error('Only a concluded meeting can be edited.');
  if (original.previous_meeting_editable !== 1 || original.summary_approved === 1) throw new Error('This previous meeting is locked.');
  if (original.reversed === 1 || original.transaction_type === 'reversal') throw new Error('This transaction has already been reversed.');
  const editor = await db.getFirstAsync<{id:number; group_id:number; status:string}>(`SELECT id, group_id, status FROM members WHERE id = ?`, editorMemberId);
  if (!editor || editor.group_id !== original.group_id || editor.status !== 'active') throw new Error('An active member of this group must be identified as editor.');
  if (['cycle_payout','profit_payout','cycle_retained','loss_written_off','loss_written_off_interest','social_fund_distributed','social_moved_to_profit'].includes(original.transaction_type)) throw new Error('This protected share-out transaction cannot be edited here.');

  await reverseFinancialTransaction(transactionId, `Previous meeting correction: ${correctionReason}`, editorMemberId);
  let replacementId: number | null = null;
  if (correctedAmount > 0) {
    const replacementReason = `${original.reason} (corrected: ${correctionReason})`;
    replacementId = original.amount >= 0
      ? await recordFinancialIncome(original.group_id, original.account_type, correctedAmount, replacementReason, original.member_id, original.meeting_id, original.transaction_type, original.collection_id ?? null)
      : await recordFinancialExpense(original.group_id, original.account_type, correctedAmount, replacementReason, original.member_id, original.meeting_id, original.transaction_type, original.collection_id ?? null);
  }
  if (original.collection_id != null) {
    const item = await db.getFirstAsync<{id:number; amount:number}>(`SELECT id, amount FROM financial_collection_items WHERE transaction_id = ?`, transactionId);
    if (item) {
      await db.runAsync(`UPDATE financial_collection_items SET amount = ?, transaction_id = ? WHERE id = ?`, correctedAmount, replacementId, item.id);
      await db.runAsync(`UPDATE financial_collections SET total_amount = COALESCE((SELECT SUM(amount) FROM financial_collection_items WHERE collection_id = ?), 0) WHERE id = ?`, original.collection_id, original.collection_id);
    }
  }
  return replacementId;
}
