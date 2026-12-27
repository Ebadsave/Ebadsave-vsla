// READ-ONLY lock. While the subscription is overdue the database refuses every INSERT / UPDATE /
// DELETE (and DROP) except for the few tables needed to log in, keep logs and back up. Reading
// is never blocked, so the group can still SEE savings, loans and members.
import { isReadOnlyNow } from './lockState';

export const READ_ONLY_MESSAGE =
  'SUBSCRIBE AND YOU OPEN. The app is read-only: you can view everything and add members, but you cannot save, lend or edit until the subscription is paid.';

// Tables that may still change while locked (sign-in, SMS log, backup receipts, cloud caches).
const ALLOWED_WHILE_LOCKED = new Set([
  'app_access_sessions',
  'app_access_authorizers',
  'member_auth_attempts',
  'sms_history',
  'sms_credit',
  'sync_queue',
  'meeting_backup_receipts',
  'member_passbook_records',
  'member_statement_records',
  'app_billing_record',
  'member_credentials', // signing in updates it, and new members get a PIN
]);

const START_WRITE = /^(insert\s+(?:or\s+\w+\s+)?into|replace\s+into|update\s+(?:or\s+\w+\s+)?|delete\s+from|drop\s+table\s+(?:if\s+exists\s+)?)\s*["`[]?([a-z_][a-z0-9_]*)/i;
const ANY_WRITE = /\b(insert\s+(?:or\s+\w+\s+)?into|replace\s+into|delete\s+from|drop\s+table\s+(?:if\s+exists\s+)?)\s*["`[]?([a-z_][a-z0-9_]*)/i;

// Adding members stays open while locked: new rows only, never edits or deletes.
const INSERT_WHILE_LOCKED = new Set(['members', 'member_next_of_kin']);

function blockedTable(sql: string): string | null {
  const clean = sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, ' ');
  for (const raw of clean.split(';')) {
    const statement = raw.trim();
    if (!statement) continue;
    let match = statement.match(START_WRITE);
    // "WITH x AS (...) INSERT ..." and similar
    if (!match && /^with\b/i.test(statement)) match = statement.match(ANY_WRITE) ?? statement.match(/\bupdate\s+["`[]?([a-z_][a-z0-9_]*)/i);
    if (!match) continue;
    const table = (match[2] ?? match[1] ?? '').toLowerCase();
    const addingMember = INSERT_WHILE_LOCKED.has(table) && /^insert\b/i.test(statement);
    if (!ALLOWED_WHILE_LOCKED.has(table) && !addingMember) return table || 'unknown';
  }
  return null;
}

function assertWritable(sql: unknown): void {
  if (typeof sql !== 'string' || !isReadOnlyNow()) return;
  if (blockedTable(sql) !== null) throw new Error(READ_ONLY_MESSAGE);
}

const GUARDED_METHODS = new Set(['runAsync', 'execAsync', 'prepareAsync', 'runSync', 'execSync', 'prepareSync']);
const proxies = new WeakMap<object, object>();
const originals = new WeakMap<object, object>();

/**
 * For the app's own housekeeping (recalculating totals, filling in default rows) that runs while
 * a screen is loading. Never use it for something the person typed, except for a member just added.
 */
export function unguarded<T extends object>(db: T): T {
  return (originals.get(db) as T | undefined) ?? db;
}

/** Wraps the expo-sqlite database so writes are refused while the app is locked. */
export function guardDatabase<T extends object>(db: T): T {
  const existing = proxies.get(db);
  if (existing) return existing as T;
  const proxy = new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      if (typeof prop === 'string' && GUARDED_METHODS.has(prop)) {
        return (...args: unknown[]) => {
          assertWritable(args[0]);
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return (value as (...a: unknown[]) => unknown).bind(target);
    },
  });
  proxies.set(db, proxy);
  originals.set(proxy, db);
  return proxy as T;
}

// Exposed for tests.
export const __test = { blockedTable };
