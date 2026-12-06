/**
 * ONE place for the old-book (historical) group totals.
 *
 * Home, Check All Records and the graph must all call getHistoricalGroupTotals().
 * The SQL lives in database.ts (getHistoricalChecklistTotals) so that Home's
 * dashboard summary can use it without a circular import.
 *
 * Rule: for every active member and category, ONLY the latest import counts.
 *   Total Paid = Total Previous Loan - Total Current Loan   (calculated, never typed)
 */
export {
  getHistoricalGroupTotals,
  getHistoricalChecklistTotals,
  getFundBreakdown,
  addManualFundEntry,
  getManualFundEntries,
  deleteManualFundEntry,
  type HistoricalChecklistTotals,
  type FundBreakdown,
  type ManualFundEntry,
  type ManualFundCategory,
} from './database';
