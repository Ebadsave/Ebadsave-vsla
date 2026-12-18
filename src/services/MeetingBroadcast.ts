import { Alert } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import AsyncStorage from '@react-native-async-storage/async-storage';

import { cur } from '../utils/currency';
import {
  getAppDatabase,
  getFinancialAccount,
  getGroupById,
  getMeetingCashReconciliation,
  getMeetingRollCall,
  getMeetingTransactionSummary,
} from '../database/database';

/**
 * Meeting summaries that are shared by Bluetooth when a meeting is OPENED and CLOSED.
 *
 * Works 100% offline: the text is built from the phone's own database and written to a small
 * .txt file. The phone's normal share sheet then lists Bluetooth, so the Chairman picks the
 * paired phone (secretary, treasurer, supervisor...). The receiving phone needs no special app.
 * Nothing in here can block or fail a meeting: every function catches its own errors.
 */

export type MeetingSummaryKind = 'OPEN' | 'CLOSED';

export type MeetingBroadcastSummary = {
  kind: MeetingSummaryKind;
  meetingId: number;
  fileName: string;
  title: string;
  text: string;
};

const money = (value: number) => `${cur()} ${Math.round(Number(value) || 0).toLocaleString()}`;

const stamp = () => {
  const now = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(now.getDate())}/${p(now.getMonth() + 1)}/${now.getFullYear()} ${p(now.getHours())}:${p(now.getMinutes())}`;
};

const meetingLabel = (meeting: any) => `Meeting #${meeting?.meeting_number ?? meeting?.id ?? ''}`;

async function loadGroupAndMeeting(groupId: number, meetingId: number) {
  const database = await getAppDatabase();
  const [group, meeting] = await Promise.all([
    getGroupById(groupId),
    database.getFirstAsync<any>(`SELECT * FROM group_meetings WHERE id = ? LIMIT 1`, meetingId),
  ]);
  if (!meeting) throw new Error('Meeting not found.');
  return { database, group: group as any, meeting };
}

/** OPENING summary: the money kept in the box from the previous meeting(s). */
export async function buildOpeningSummary(groupId: number, meetingId: number): Promise<MeetingBroadcastSummary> {
  const { group, meeting } = await loadGroupAndMeeting(groupId, meetingId);
  const recon = await getMeetingCashReconciliation(meetingId, 0);
  const groupName = group?.group_name || 'Ebadsave VSLA Group';

  const lines = [
    'EBADSAVE VSLA - MEETING OPENED',
    `Group: ${groupName}`,
    `${meetingLabel(meeting)}   Date: ${meeting.meeting_date}`,
    `Shared: ${stamp()}`,
    '',
    `Money kept in the box (brought forward): ${money(recon.openingCash)}`,
  ];

  return {
    kind: 'OPEN',
    meetingId,
    fileName: `Ebadsave Meeting ${meeting.meeting_number ?? meeting.id} Opening.txt`,
    title: `${meetingLabel(meeting)} opened`,
    text: lines.join('\n'),
  };
}

/** CLOSING summary: box, savings, expenses and attendance for the day. */
export async function buildClosingSummary(
  groupId: number,
  meetingId: number,
  cashCountedInBox: number,
): Promise<MeetingBroadcastSummary> {
  const { database, group, meeting } = await loadGroupAndMeeting(groupId, meetingId);
  const groupName = group?.group_name || 'Ebadsave VSLA Group';

  const [summary, recon, roll, savingsAccount] = await Promise.all([
    getMeetingTransactionSummary(meetingId),
    getMeetingCashReconciliation(meetingId, cashCountedInBox),
    getMeetingRollCall(meetingId),
    getFinancialAccount(groupId, 'savings').catch(() => null),
  ]);

  // Expenses of the day: expenditure transactions plus manual "expenditure" entries.
  const expenseRows = await database.getAllAsync<{ label: string; amount: number }>(
    `SELECT reason AS label, ABS(amount) AS amount
       FROM financial_transactions
      WHERE meeting_id = ? AND group_id = ? AND reversed = 0
        AND account_type = 'expenditure_fund' AND transaction_type = 'expenditure'
     UNION ALL
     SELECT title AS label, amount
       FROM manual_fund_entries
      WHERE meeting_id = ? AND group_id = ? AND is_deleted = 0 AND category = 'expenditure'`,
    meetingId, groupId, meetingId, groupId,
  );
  const totalExpenses = expenseRows.reduce((sum, row) => sum + (Number(row.amount) || 0), 0);

  const present = roll.filter((r) => r.attendance_status === 'present').length;
  const late = roll.filter((r) => r.attendance_status === 'late').length;
  const absent = roll.filter((r) => r.attendance_status === 'absent').length;
  const membersPresent = present + late;

  const lines = [
    'EBADSAVE VSLA - MEETING CLOSED',
    `Group: ${groupName}`,
    `${meetingLabel(meeting)}   Date: ${meeting.meeting_date}`,
    `Shared: ${stamp()}`,
    '',
    `Members present: ${membersPresent} of ${roll.length}` + (late > 0 ? ` (${late} late)` : ''),
    `Members absent: ${absent}`,
    '',
    `Money in the box at opening: ${money(recon.openingCash)}`,
    `Total money in the box now: ${money(cashCountedInBox)}`,
    '',
    `Money saved today: ${money(summary.savings)}`,
    `Total group savings: ${money(Number((savingsAccount as any)?.balance) || 0)}`,
    '',
    `Loans given today: ${money(summary.loanDisbursement)}`,
    `Loan repayments today: ${money(summary.loanRepayment)}`,
    `Fines paid today: ${money(summary.fines)}`,
    '',
    `Expenses today: ${money(totalExpenses)}`,
  ];
  for (const row of expenseRows) {
    lines.push(`  - ${String(row.label || 'Expense').trim()}: ${money(row.amount)}`);
  }

  return {
    kind: 'CLOSED',
    meetingId,
    fileName: `Ebadsave Meeting ${meeting.meeting_number ?? meeting.id} Closing.txt`,
    title: `${meetingLabel(meeting)} closed`,
    text: lines.join('\n'),
  };
}

/** Writes the summary to a .txt file and opens the share sheet (choose Bluetooth there). */
export async function shareSummaryByBluetooth(summary: MeetingBroadcastSummary): Promise<boolean> {
  try {
    // Keep a copy of the last summary on the phone; useful if sharing is retried later.
    await AsyncStorage.setItem(
      'ebadsave_last_broadcast',
      JSON.stringify({ type: summary.kind, meetingId: summary.meetingId, text: summary.text, at: new Date().toISOString() }),
    ).catch(() => undefined);

    if (!(await Sharing.isAvailableAsync())) {
      Alert.alert('Sharing Not Available', 'This phone cannot open the sharing menu. Turn Bluetooth on and try again.');
      return false;
    }
    const uri = `${FileSystem.cacheDirectory}${summary.fileName.replace(/\s+/g, '_')}`;
    await FileSystem.writeAsStringAsync(uri, summary.text, { encoding: FileSystem.EncodingType.UTF8 });
    await Sharing.shareAsync(uri, {
      mimeType: 'text/plain',
      dialogTitle: `${summary.title} - choose Bluetooth`,
    });
    return true;
  } catch (error) {
    Alert.alert('Could Not Share', error instanceof Error ? error.message : 'The summary could not be shared.');
    return false;
  }
}

/**
 * Shows the summary and asks the Chairman whether to send it now.
 * Resolves when the dialog is dismissed (and after sharing, if chosen), so the caller can carry on.
 */
export function promptShareSummary(summary: MeetingBroadcastSummary): Promise<void> {
  return new Promise((resolve) => {
    Alert.alert(
      summary.kind === 'OPEN' ? 'Meeting Opened' : 'Meeting Closed',
      `${summary.text}\n\nShare this summary by Bluetooth?`,
      [
        { text: 'Skip', style: 'cancel', onPress: () => resolve() },
        { text: 'Share by Bluetooth', onPress: () => { void shareSummaryByBluetooth(summary).finally(resolve); } },
      ],
      { cancelable: false },
    );
  });
}

/** Safe helpers for the screens: never throw, so a summary problem cannot stop a meeting. */
export async function offerOpeningSummary(groupId: number, meetingId: number): Promise<void> {
  try {
    await promptShareSummary(await buildOpeningSummary(groupId, meetingId));
  } catch (error) {
    console.log('[MeetingBroadcast] opening summary skipped', error);
  }
}

export async function prepareClosingSummary(
  groupId: number,
  meetingId: number,
  cashCountedInBox: number,
): Promise<MeetingBroadcastSummary | null> {
  try {
    return await buildClosingSummary(groupId, meetingId, cashCountedInBox);
  } catch (error) {
    console.log('[MeetingBroadcast] closing summary skipped', error);
    return null;
  }
}
