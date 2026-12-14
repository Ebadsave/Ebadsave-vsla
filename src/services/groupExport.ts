import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import * as SQLite from 'expo-sqlite';

import { buildRemotePassbookSyncPayload } from '../database/database';

function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value);
  // Stops spreadsheet programs from running a cell that starts with = + - @ as a formula.
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

/**
 * "Export My Group Data": the Chairman creates a CSV of his own group on his own
 * phone and decides who receives it. Nothing is uploaded and Ebadsave support
 * cannot do this for a third party. PINs are never included.
 */
export async function exportMyGroupDataCsv(groupId: number): Promise<{ shared: boolean; uri: string }> {
  const db = await SQLite.openDatabaseAsync('ebadsave_vsla.db');

  try {
    const payload = await buildRemotePassbookSyncPayload(groupId);
    const phoneRows = await db.getAllAsync<{ member_number: string; phone: string | null }>(
      `SELECT member_number, phone FROM members WHERE group_id = ?`,
      groupId,
    );
    const phones = new Map(
      phoneRows.map((row) => [row.member_number.replace(/\s/g, '').toUpperCase(), row.phone ?? ''] as [string, string]),
    );

    const summary = payload.groupSummary;
    const lines: string[] = [];
    lines.push(['Group number', 'Group name', 'Currency', 'Total savings', 'Loans outstanding', 'Active members', 'Exported on'].map(csvCell).join(','));
    lines.push(
      [
        summary.groupNumber,
        summary.groupName,
        summary.currency,
        summary.totalSavingsUgx,
        summary.outstandingLoansUgx,
        summary.activeMembers,
        new Date().toISOString().slice(0, 10),
      ]
        .map(csvCell)
        .join(','),
    );
    lines.push('');
    lines.push(['Member number', 'Name', 'Phone', 'Savings', 'Loan balance', 'Loan due date'].map(csvCell).join(','));
    for (const member of payload.members) {
      const number = String(member.memberNumber);
      lines.push(
        [
          number,
          member.memberName,
          phones.get(number.replace(/\s/g, '').toUpperCase()) ?? '',
          member.totalSavingsUgx,
          member.loanBalanceUgx,
          member.loanDueDate ?? '',
        ]
          .map(csvCell)
          .join(','),
      );
    }
    lines.push('');
    lines.push(['Member number', 'Date', 'Type', 'Amount', 'Description'].map(csvCell).join(','));
    for (const member of payload.members) {
      const transactions = Array.isArray(member.transactions) ? (member.transactions as Array<Record<string, unknown>>) : [];
      for (const tx of transactions) {
        lines.push(
          [member.memberNumber, tx.transactionDate, tx.transactionType, tx.amountUgx, tx.description]
            .map(csvCell)
            .join(','),
        );
      }
    }

    const directory = FileSystem.cacheDirectory || FileSystem.documentDirectory;
    if (!directory) throw new Error('This phone has no storage folder available for the export.');
    const stamp = new Date().toISOString().slice(0, 10);
    const uri = `${directory}ebadsave-group-${String(summary.groupNumber)}-${stamp}.csv`;
    await FileSystem.writeAsStringAsync(uri, lines.join('\n'), { encoding: FileSystem.EncodingType.UTF8 });

    if (await Sharing.isAvailableAsync()) {
      await Sharing.shareAsync(uri, { mimeType: 'text/csv', dialogTitle: 'Export My Group Data' });
      return { shared: true, uri };
    }
    return { shared: false, uri };
  } finally {
    await db.closeAsync();
  }
}
