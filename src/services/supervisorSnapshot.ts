import * as SQLite from 'expo-sqlite';

import { buildRemotePassbookSyncPayload, getFinancialSummary } from '../database/database';
import type { SupervisorSnapshotInput } from './supervisorApi';

/**
 * Builds the aggregate figures a supervisor sees. Read-only: this opens its own
 * connection to the app database and only runs SELECT statements.
 */
export async function buildSupervisorSnapshot(
  groupId: number,
  options: { includePhones: boolean },
): Promise<SupervisorSnapshotInput> {
  const db = await SQLite.openDatabaseAsync('ebadsave_vsla.db');

  try {
    const [payload, financial] = await Promise.all([
      buildRemotePassbookSyncPayload(groupId),
      getFinancialSummary(groupId),
    ]);

    const today = new Date();
    const todayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    const inThirty = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 30);
    const limitKey = `${inThirty.getFullYear()}-${String(inThirty.getMonth() + 1).padStart(2, '0')}-${String(inThirty.getDate()).padStart(2, '0')}`;

    let loansOutstandingCount = 0;
    let loansDueCount = 0;
    let loansOverdueCount = 0;
    const loans: NonNullable<SupervisorSnapshotInput['loans']> = [];

    for (const member of payload.members) {
      const balance = Number(member.loanBalanceUgx) || 0;
      if (balance <= 0) continue;
      loansOutstandingCount += 1;
      const due = typeof member.loanDueDate === 'string' ? member.loanDueDate.slice(0, 10) : '';
      // Every member with a loan is listed for the supervisor, whether or not they have a cloud passbook.
      loans.push({
        memberNumber: String(member.memberNumber),
        memberName: String(member.memberName),
        savingsUgx: Math.max(0, Math.round(Number(member.totalSavingsUgx) || 0)),
        loanBalanceUgx: Math.round(balance),
        loanDueDate: /^\d{4}-\d{2}-\d{2}$/.test(due) ? due : null,
      });
      if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) continue;
      if (due < todayKey) loansOverdueCount += 1;
      else if (due <= limitKey) loansDueCount += 1;
    }

    const monthKey = todayKey.slice(0, 7);
    const repayments = await db.getFirstAsync<{ total: number }>(
      `SELECT COALESCE(SUM(ABS(amount)), 0) AS total
       FROM financial_transactions
       WHERE group_id = ? AND reversed = 0 AND transaction_type = 'loan_repayment'
         AND substr(created_at, 1, 7) = ?`,
      groupId,
      monthKey,
    );

    // Attendance over the group's last 6 meetings. Present and late both count as attended.
    const attendance = await db.getAllAsync<{ attendance_status: string }>(
      `SELECT a.attendance_status
       FROM meeting_attendance a
       JOIN (
         SELECT id FROM group_meetings WHERE group_id = ? ORDER BY meeting_date DESC, id DESC LIMIT 6
       ) m ON m.id = a.meeting_id
       WHERE a.group_id = ? AND LOWER(a.attendance_status) <> 'pending'`,
      groupId,
      groupId,
    );
    const attended = attendance.filter((row) =>
      ['present', 'late'].includes(String(row.attendance_status).toLowerCase()),
    ).length;
    const attendancePercent =
      attendance.length > 0 ? Math.round((attended / attendance.length) * 100) : null;

    const closure = await db.getFirstAsync<{ cash_at_hand: number | null }>(
      `SELECT c.cash_at_hand
       FROM meeting_closures c
       JOIN group_meetings m ON m.id = c.meeting_id
       WHERE m.group_id = ?
       ORDER BY c.closed_at DESC LIMIT 1`,
      groupId,
    );

    const snapshot: SupervisorSnapshotInput = {
      repaymentsThisMonthUgx: Math.max(0, Math.round(Number(repayments?.total) || 0)),
      totalInBooksUgx: Math.max(0, Math.round(Number(financial.fundBalance) || 0)),
      cashInBoxUgx:
        closure && closure.cash_at_hand !== null && Number.isFinite(Number(closure.cash_at_hand))
          ? Math.max(0, Math.round(Number(closure.cash_at_hand)))
          : null,
      attendancePercent,
      loansOutstandingCount,
      loansDueCount,
      loansOverdueCount,
      loans,
    };

    if (options.includePhones) {
      const phones = await db.getAllAsync<{ member_number: string; phone: string | null }>(
        `SELECT member_number, phone FROM members
         WHERE group_id = ? AND status = 'active' AND phone IS NOT NULL AND TRIM(phone) <> ''`,
        groupId,
      );
      const map: Record<string, string> = {};
      for (const row of phones) {
        map[row.member_number.replace(/\s/g, '').toUpperCase()] = String(row.phone).trim();
      }
      snapshot.memberPhones = map;
    }

    return snapshot;
  } finally {
    await db.closeAsync();
  }
}
