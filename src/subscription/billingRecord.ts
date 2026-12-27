// A copy of what has been paid, kept inside the database so that it travels with every backup.
// Uninstalling the app removes the phone's billing store; restoring a backup brings it back.
import CryptoJS from 'crypto-js';
import type * as SQLite from 'expo-sqlite';

import { UNLOCK_SECRET } from './config';

export type BillingRecord = {
  trialStart: number;
  /** Paid-until date keyed by group id. */
  paid: Record<string, number>;
  usedTx: string[];
};

const TABLE = 'app_billing_record';

const sign = (data: string) => CryptoJS.HmacSHA256(data, UNLOCK_SECRET).toString(CryptoJS.enc.Hex);

async function ensureTable(db: SQLite.SQLiteDatabase): Promise<void> {
  await db.execAsync(`CREATE TABLE IF NOT EXISTS ${TABLE} (id INTEGER PRIMARY KEY, data TEXT NOT NULL, sig TEXT NOT NULL)`);
}

/** Returns null for a row that was edited by hand. */
function decode(row: unknown): BillingRecord | null {
  const r = row as { data?: string; sig?: string } | null | undefined;
  if (!r?.data || r.sig !== sign(r.data)) return null;
  try {
    return JSON.parse(r.data) as BillingRecord;
  } catch {
    return null;
  }
}

/** Never goes backwards: earliest trial start, latest paid dates, every used Transaction ID. */
export function mergeRecords(a: BillingRecord | null, b: BillingRecord): BillingRecord {
  if (!a) return b;
  const starts = [a.trialStart, b.trialStart].filter((t) => t > 0);
  const paid = { ...a.paid };
  for (const [id, until] of Object.entries(b.paid)) paid[id] = Math.max(paid[id] ?? 0, until);
  return {
    trialStart: starts.length ? Math.min(...starts) : 0,
    paid,
    usedTx: Array.from(new Set([...a.usedTx, ...b.usedTx])).slice(-400),
  };
}

export async function exportBillingRows(db: SQLite.SQLiteDatabase): Promise<unknown[]> {
  await ensureTable(db);
  return db.getAllAsync(`SELECT * FROM ${TABLE}`);
}

export async function readBillingRecord(db: SQLite.SQLiteDatabase): Promise<BillingRecord | null> {
  await ensureTable(db);
  return decode(await db.getFirstAsync(`SELECT * FROM ${TABLE} WHERE id = 1`));
}

export async function saveBillingRecord(db: SQLite.SQLiteDatabase, record: BillingRecord): Promise<void> {
  const before = await readBillingRecord(db);
  const data = JSON.stringify(mergeRecords(before, record));
  if (before && JSON.stringify(before) === data) return;
  await db.runAsync(`INSERT OR REPLACE INTO ${TABLE} (id, data, sig) VALUES (1, ?, ?)`, data, sign(data));
}

/** Used by both restores. Old backups without a record are simply skipped. */
export async function importBillingRows(db: SQLite.SQLiteDatabase, rows: unknown): Promise<void> {
  const record = Array.isArray(rows) ? decode(rows[0]) : null;
  if (record) await saveBillingRecord(db, record);
}
