/**
 * ONE place for the old-book (historical) group totals and corrections.
 *
 * Home, Check All Records, the graph and the Grand Total footer must all call
 * getHistoricalGroupTotals(). The SQL lives in database.ts (so Home's dashboard
 * summary can use it without a circular import).
 *
 * Rules:
 *  - Top-level amounts = latest CONFIRMED row per member and category.
 *  - `posted` = the same rule over everything typed in (confirmed or not).
 *  - Voided / deleted / replaced rows (status 'rejected') are never counted.
 *  - Total Paid = Total Previous Loan - Total Current Loan (calculated).
 */
export {
  getHistoricalGroupTotals,
  getHistoricalChecklistTotals,
  getFundBreakdown,
  addManualFundEntry,
  getManualFundEntries,
  deleteManualFundEntry,
  // corrections (Chairperson PIN + 2-minute trust)
  unlockHistoricalCorrections,
  grantHistoricalCorrectionTrust,
  getHistoricalCorrectionTrust,
  correctMemberHistoricalRecords,
  deleteWrongHistoricalEntry,
  addCorrectedHistoricalEntry,
  getHistoricalCorrectionsLog,
  CORRECTION_REASONS,
  type HistoricalAmounts,
  type HistoricalChecklistTotals,
  type FundBreakdown,
  type ManualFundEntry,
  type ManualFundCategory,
  type CorrectionReasonCode,
  type HistoricalCorrectionLogRow,
  type MemberCorrectionInput,
  type DeletedHistoricalEntry,
} from './database';
