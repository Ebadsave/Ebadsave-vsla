// Supervisor link + Ebadsave support access.
//
// Supervisor: a read-only viewer assigned to ONE group by the Chairman.
// Support:    App Owner / Support PIN-protected group exports.
//
// Supervisors remain read-only. Support exports are private to the support console;
// the Chairman app has no Support Activity or export-history screen.

import {
  createSupervisorPinVerifier,
  verifySupervisorPin,
  type AuthD1Database,
} from './auth';

export interface SupervisorEnv {
  DB: AuthD1Database;
  PIN_PEPPER: string;
  /** "Name:secretKey,Name2:secretKey2" - designated Ebadsave support staff. */
  SUPPORT_STAFF?: string;
  /** Exactly six-digit PIN reserved for the App Owner / Ebadsave Support console. */
  SUPPORT_ADMIN_PIN?: string;
  /** Optional override, e.g. "https://ebadsave.cloud/supervisor". */
  SUPERVISOR_LINK_BASE?: string;
}

export type AdminClaims = { sub: string; groupId: string; role: string };

const DEFAULT_LINK_BASE = 'https://ebadsave.cloud/supervisor';
const LINK_TTL_DAYS = 90;
const SESSION_TTL_SECONDS = 12 * 60 * 60;
const MIN_REPORT_GROUPS = 10;

const MSG_WITHDRAWN = 'Access Withdrawn by Chairman';
const MSG_BLOCKED = 'Access Blocked by Chairman. Contact your group.';

/* ------------------------------------------------------------------ helpers */

function reply(data: Record<string, unknown>, status = 200): Response {
  const body: Record<string, unknown> =
    typeof data.error === 'string'
      ? { ok: false, code: data.error, httpStatus: status, message: data.error.replace(/_/g, ' '), ...data }
      : data;
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const contentType = request.headers.get('content-type') ?? '';
    if (!contentType.toLowerCase().includes('application/json')) return null;
    const body: unknown = await request.json();
    return typeof body === 'object' && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function randomToken(byteLength = 32): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function constantTimeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  let difference = x.length ^ y.length;
  const length = Math.max(x.length, y.length);
  for (let i = 0; i < length; i++) difference |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return difference === 0;
}

function randomPin(): string {
  const value = new Uint32Array(1);
  // Rejection sampling keeps all 10,000 PINs equally likely.
  const limit = Math.floor(0x100000000 / 10000) * 10000;
  do {
    crypto.getRandomValues(value);
  } while (value[0] >= limit);
  return String(value[0] % 10000).padStart(4, '0');
}

/** Returns an error message when a Chairman-chosen PIN is not acceptable, otherwise null. */
function pinProblem(pin: string): string | null {
  if (!/^\d{4}$/.test(pin)) return 'The PIN must be exactly 4 digits.';
  if (/^(\d)\1{3}$/.test(pin) || '0123456789'.includes(pin) || '9876543210'.includes(pin)) {
    return 'That PIN is too easy to guess (like 1111 or 1234). Choose another.';
  }
  return null;
}

function phoneKey(phone: string): string {
  return phone.replace(/\D/g, '').slice(-9);
}

function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().replace(/\s+/g, ' ');
  return cleaned.length > 0 && cleaned.length <= max ? cleaned : null;
}

function sqlTimeToMs(value: string | null): number {
  if (!value) return 0;
  const parsed = Date.parse(`${value.replace(' ', 'T')}${/[zZ]|[+-]\d\d:?\d\d$/.test(value) ? '' : 'Z'}`);
  return Number.isFinite(parsed) ? parsed : 0;
}

let tablesReady = false;

async function ensureTables(env: SupervisorEnv): Promise<void> {
  if (tablesReady) return;
  const statements = [
    `CREATE TABLE IF NOT EXISTS supervisor_access (
      group_id TEXT PRIMARY KEY, group_number TEXT NOT NULL, full_name TEXT NOT NULL,
      phone TEXT NOT NULL, phone_key TEXT NOT NULL, organisation TEXT NOT NULL DEFAULT '',
      access_level TEXT NOT NULL DEFAULT 'aggregated' CHECK (access_level IN ('aggregated', 'detailed')),
      show_phones INTEGER NOT NULL DEFAULT 0 CHECK (show_phones IN (0, 1)),
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'blocked', 'withdrawn')),
      pin_hash TEXT, pin_salt TEXT, link_token_hash TEXT, token_expires_at TEXT,
      failed_attempts INTEGER NOT NULL DEFAULT 0, locked_until TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')))`,
    `CREATE INDEX IF NOT EXISTS idx_supervisor_access_phone ON supervisor_access (phone_key)`,
    `CREATE TABLE IF NOT EXISTS supervisor_sessions (
      token_hash TEXT PRIMARY KEY, group_id TEXT NOT NULL, expires_at INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
    `CREATE TABLE IF NOT EXISTS supervisor_snapshots (
      group_id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now')))`,
    `CREATE TABLE IF NOT EXISTS supervisor_advice (
      id INTEGER PRIMARY KEY AUTOINCREMENT, group_id TEXT NOT NULL, note TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
    `CREATE TABLE IF NOT EXISTS supervisor_view_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, group_id TEXT NOT NULL, channel TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
    `CREATE TABLE IF NOT EXISTS support_access_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, group_id TEXT, group_number TEXT,
      staff_name TEXT NOT NULL, mode TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
    `CREATE INDEX IF NOT EXISTS idx_support_log_group ON support_access_log (group_id, created_at DESC)`,
    `CREATE TABLE IF NOT EXISTS support_admin_sessions (token_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, last_seen INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')))` ,
    `CREATE TABLE IF NOT EXISTS support_admin_login_attempts (ip_key TEXT PRIMARY KEY, failed_count INTEGER NOT NULL DEFAULT 0, locked_until INTEGER NOT NULL DEFAULT 0)`,
    // Same as migration 0011, so an un-migrated D1 keeps working.
    `CREATE TABLE IF NOT EXISTS group_member_roster (
      group_id TEXT NOT NULL, member_number TEXT NOT NULL, member_name TEXT NOT NULL,
      total_savings_ugx INTEGER NOT NULL DEFAULT 0, loan_balance_ugx INTEGER NOT NULL DEFAULT 0,
      loan_due_date TEXT, batch_id TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (group_id, member_number))`,
  ];
  for (const sql of statements) await env.DB.prepare(sql).run();
  try { await env.DB.prepare(`ALTER TABLE support_admin_sessions ADD COLUMN last_seen INTEGER NOT NULL DEFAULT 0`).run(); } catch { /* column already exists */ }
  // SMS settings + sent-SMS log (migration 0009 does the same; this keeps an un-migrated D1 working).
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS supervisor_sms_sent (
      sms_id TEXT PRIMARY KEY, group_id TEXT NOT NULL,
      sms_type TEXT NOT NULL CHECK (sms_type IN ('meeting', 'alert')), phone TEXT NOT NULL,
      sent_at TEXT NOT NULL, received_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  ).run();
  for (const column of ['send_meeting_sms', 'send_alert_sms']) {
    try {
      await env.DB.prepare(`ALTER TABLE supervisor_access ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 1`).run();
    } catch {
      // Column already exists.
    }
  }
  tablesReady = true;
}

type AccessRow = {
  group_id: string;
  group_number: string;
  full_name: string;
  phone: string;
  phone_key: string;
  organisation: string;
  access_level: 'aggregated' | 'detailed';
  show_phones: number;
  status: 'active' | 'blocked' | 'withdrawn';
  pin_hash: string | null;
  pin_salt: string | null;
  link_token_hash: string | null;
  token_expires_at: string | null;
  failed_attempts: number;
  locked_until: string | null;
  updated_at: string;
  send_meeting_sms?: number;
  send_alert_sms?: number;
};

async function loadAccess(env: SupervisorEnv, groupId: string): Promise<AccessRow | null> {
  return env.DB.prepare(`SELECT * FROM supervisor_access WHERE group_id = ? LIMIT 1`)
    .bind(groupId)
    .first<AccessRow>();
}

function linkBase(env: SupervisorEnv): string {
  const base = (env.SUPERVISOR_LINK_BASE || DEFAULT_LINK_BASE).replace(/\/+$/, '');
  return base;
}

function buildLink(env: SupervisorEnv, groupNumber: string, token: string): string {
  return `${linkBase(env)}/${groupNumber}-${token}`;
}

function publicConfig(row: AccessRow) {
  return {
    groupNumber: row.group_number,
    fullName: row.full_name,
    phone: row.phone,
    organisation: row.organisation,
    accessLevel: row.access_level,
    showPhones: row.show_phones === 1,
    status: row.status,
    linkExpiresAt: row.token_expires_at,
    hasLink: Boolean(row.link_token_hash),
    sendMeetingSms: row.send_meeting_sms !== 0,
    sendAlertSms: row.send_alert_sms !== 0,
    updatedAt: row.updated_at,
  };
}

function plusDaysSql(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString().replace('T', ' ').slice(0, 19);
}

/* ------------------------------------------------------- supervisor: viewing */

type Resolved =
  | { ok: true; access: AccessRow; channel: 'link' | 'app' }
  | { ok: false; response: Response };

function statusBlock(access: AccessRow): Response | null {
  if (access.status === 'withdrawn') {
    return reply({ error: 'access_withdrawn', message: MSG_WITHDRAWN }, 403);
  }
  if (access.status === 'blocked') {
    return reply({ error: 'access_blocked', message: MSG_BLOCKED }, 403);
  }
  return null;
}

const MAX_PIN_ATTEMPTS = 5;
const LOCKED_BODY = {
  error: 'link_locked',
  message: 'Too many wrong PIN attempts. This link is locked for 15 minutes. Try again later.',
  retryAfterSeconds: 900,
};

/** Failed attempts that still count: a lock that has run out starts again from zero. */
function attemptsSoFar(access: AccessRow): number {
  if (access.locked_until && sqlTimeToMs(access.locked_until) <= Date.now()) return 0;
  return Number(access.failed_attempts || 0);
}

function lockedResponse(access: AccessRow): Response | null {
  if (access.locked_until && sqlTimeToMs(access.locked_until) > Date.now()) return reply(LOCKED_BODY, 423);
  return null;
}

async function resolveSupervisor(request: Request, env: SupervisorEnv): Promise<Resolved> {
  const link = request.headers.get('x-supervisor-link');

  if (link) {
    const dash = link.indexOf('-');
    const code = dash > 0 ? link.slice(0, dash) : '';
    const token = dash > 0 ? link.slice(dash + 1) : '';
    if (!/^\d{4}$/.test(code) || token.length < 20 || token.length > 100) {
      return { ok: false, response: reply({ error: 'invalid_link', message: 'This link is not valid.' }, 401) };
    }
    const access = await loadAccess(env, `kya-${code}`);
    const tokenHash = await sha256Hex(token);
    if (!access || !access.link_token_hash || !constantTimeEqual(tokenHash, access.link_token_hash)) {
      return { ok: false, response: reply({ error: 'invalid_link', message: 'This link is not valid.' }, 401) };
    }
    const blocked = statusBlock(access);
    if (blocked) return { ok: false, response: blocked };
    if (sqlTimeToMs(access.token_expires_at) <= Date.now()) {
      return {
        ok: false,
        response: reply({ error: 'link_expired', message: 'This link has expired. Ask the Chairman for a new link.' }, 401),
      };
    }

    // The link alone never opens anything: the supervisor must also enter the PIN
    // the Chairman gave them. 5 wrong PINs lock the link for 15 minutes.
    const pinLocked = lockedResponse(access);
    if (pinLocked) return { ok: false, response: pinLocked };
    const pin = (request.headers.get('x-supervisor-pin') ?? '').trim();
    if (!/^\d{4}$/.test(pin)) {
      return {
        ok: false,
        response: reply({ error: 'pin_required', message: 'Enter the 4-digit PIN the Chairman gave you.' }, 401),
      };
    }
    if (!env.PIN_PEPPER || env.PIN_PEPPER.length < 32) {
      return { ok: false, response: reply({ error: 'server_pin_pepper_not_configured' }, 500) };
    }
    const pinOk =
      Boolean(access.pin_hash && access.pin_salt) &&
      (await verifySupervisorPin(pin, access.pin_hash as string, access.pin_salt as string, env.PIN_PEPPER));
    if (!pinOk) {
      const attempts = attemptsSoFar(access) + 1;
      await env.DB.prepare(
        `UPDATE supervisor_access
         SET failed_attempts = ?, locked_until = CASE WHEN ? >= ${MAX_PIN_ATTEMPTS} THEN datetime('now', '+15 minutes') ELSE NULL END
         WHERE group_id = ?`,
      )
        .bind(Math.min(attempts, MAX_PIN_ATTEMPTS), attempts, access.group_id)
        .run();
      if (attempts >= MAX_PIN_ATTEMPTS) {
        return { ok: false, response: reply(LOCKED_BODY, 423) };
      }
      const left = MAX_PIN_ATTEMPTS - attempts;
      return {
        ok: false,
        response: reply(
          { error: 'wrong_pin', message: `Wrong PIN. ${left} ${left === 1 ? 'try' : 'tries'} left before the link is locked for 15 minutes.` },
          401,
        ),
      };
    }
    if (Number(access.failed_attempts || 0) > 0 || access.locked_until) {
      await env.DB.prepare(`UPDATE supervisor_access SET failed_attempts = 0, locked_until = NULL WHERE group_id = ?`)
        .bind(access.group_id)
        .run();
    }
    return { ok: true, access, channel: 'link' };
  }

  const authorization = request.headers.get('authorization') ?? '';
  if (authorization.startsWith('Bearer ')) {
    const tokenHash = await sha256Hex(authorization.slice(7).trim());
    const session = await env.DB.prepare(
      `SELECT group_id AS groupId, expires_at AS expiresAt FROM supervisor_sessions WHERE token_hash = ? LIMIT 1`,
    )
      .bind(tokenHash)
      .first<{ groupId: string; expiresAt: number }>();
    if (session && session.expiresAt > Math.floor(Date.now() / 1000)) {
      const access = await loadAccess(env, session.groupId);
      if (access) {
        const blocked = statusBlock(access);
        if (blocked) return { ok: false, response: blocked };
        return { ok: true, access, channel: 'app' };
      }
    }
  }

  return { ok: false, response: reply({ error: 'unauthorized', message: 'Please sign in again.' }, 401) };
}

type Snapshot = {
  repaymentsThisMonthUgx?: number;
  totalInBooksUgx?: number;
  cashInBoxUgx?: number | null;
  attendancePercent?: number | null;
  loansOutstandingCount?: number;
  loansDueCount?: number;
  loansOverdueCount?: number;
  memberPhones?: Record<string, string>;
  /** Every member who has a loan, sent by the Chairman's phone (not only members with a cloud passbook). */
  loans?: SnapshotLoan[];
  builtAt?: string;
};

type SnapshotLoan = {
  memberNumber: string;
  memberName: string;
  savingsUgx: number;
  loanBalanceUgx: number;
  loanDueDate: string | null;
};

type LoanStatus = 'overdue' | 'due' | 'running' | 'none';

/** overdue = due date has passed; due = falls in the next 30 days; running = later or no date. */
function loanStatusOf(balance: number, dueDate: string | null, now = new Date()): LoanStatus {
  if (!(balance > 0)) return 'none';
  const due = typeof dueDate === 'string' ? dueDate.slice(0, 10) : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) return 'running';
  const today = now.toISOString().slice(0, 10);
  const limit = new Date(now.getTime() + 30 * 86_400_000).toISOString().slice(0, 10);
  if (due < today) return 'overdue';
  if (due <= limit) return 'due';
  return 'running';
}

function parseSnapshot(raw: string | null | undefined): Snapshot | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === 'object' && value !== null ? (value as Snapshot) : null;
  } catch {
    return null;
  }
}

async function loadSummary(env: SupervisorEnv, groupId: string) {
  return env.DB.prepare(
    `SELECT group_number AS groupNumber, group_name AS groupName, currency,
            total_savings_ugx AS totalSavingsUgx, outstanding_loans_ugx AS outstandingLoansUgx,
            registered_members AS registeredMembers, active_members AS activeMembers,
            updated_at AS updatedAt
     FROM passbook_group_summaries WHERE group_id = ? LIMIT 1`,
  )
    .bind(groupId)
    .first<{
      groupNumber: string;
      groupName: string;
      currency: string;
      totalSavingsUgx: number;
      outstandingLoansUgx: number;
      registeredMembers: number;
      activeMembers: number;
      updatedAt: string;
    }>();
}

async function loadSnapshotRow(env: SupervisorEnv, groupId: string) {
  return env.DB.prepare(`SELECT data, updated_at AS updatedAt FROM supervisor_snapshots WHERE group_id = ? LIMIT 1`)
    .bind(groupId)
    .first<{ data: string; updatedAt: string }>();
}

async function supervisorView(request: Request, env: SupervisorEnv): Promise<Response> {
  const resolved = await resolveSupervisor(request, env);
  if (!resolved.ok) return resolved.response;
  const { access, channel } = resolved;

  const summary = await loadSummary(env, access.group_id);
  // Nothing is shown until the group has synced at least once.
  if (!summary) {
    return reply({ error: 'group_not_synced', message: 'This group has not synced yet. Nothing to show.' }, 409);
  }
  const snapshotRow = await loadSnapshotRow(env, access.group_id);
  const snapshot = parseSnapshot(snapshotRow?.data);

  // One log line per 30 minutes per channel keeps the log readable.
  const lastView = await env.DB.prepare(
    `SELECT created_at AS createdAt FROM supervisor_view_log
     WHERE group_id = ? AND channel = ? ORDER BY id DESC LIMIT 1`,
  )
    .bind(access.group_id, channel)
    .first<{ createdAt: string }>();
  if (!lastView || Date.now() - sqlTimeToMs(lastView.createdAt) > 30 * 60_000) {
    await env.DB.prepare(`INSERT INTO supervisor_view_log (group_id, channel) VALUES (?, ?)`)
      .bind(access.group_id, channel)
      .run();
  }

  const aggregated = {
    groupName: summary.groupName,
    groupNumber: summary.groupNumber,
    currency: summary.currency,
    activeMembers: summary.activeMembers,
    totalGroupSavingsUgx: summary.totalSavingsUgx,
    totalLoansOutstandingUgx: summary.outstandingLoansUgx,
    totalRepaymentsThisMonthUgx: snapshot?.repaymentsThisMonthUgx ?? null,
    totalMoneyInBooksUgx: snapshot?.totalInBooksUgx ?? null,
    cashInBoxUgx: snapshot?.cashInBoxUgx ?? null,
    meetingAttendancePercent: snapshot?.attendancePercent ?? null,
    loansDueCount: snapshot?.loansDueCount ?? null,
    loansOverdueCount: snapshot?.loansOverdueCount ?? null,
    groupFiguresUpdatedAt: summary.updatedAt,
    detailsUpdatedAt: snapshotRow?.updatedAt ?? null,
  };

  let members: unknown[] | undefined;
  if (access.access_level === 'detailed') {
    const rows = await env.DB.prepare(
      `SELECT member_number AS memberNumber, member_name AS memberName,
              total_savings_ugx AS savingsUgx, loan_balance_ugx AS loanBalanceUgx,
              loan_due_date AS loanDueDate
       FROM passbook_accounts WHERE group_id = ? ORDER BY member_number LIMIT 500`,
    )
      .bind(access.group_id)
      .all<{
        memberNumber: string;
        memberName: string;
        savingsUgx: number;
        loanBalanceUgx: number;
        loanDueDate: string | null;
      }>();
    const phones = access.show_phones === 1 ? snapshot?.memberPhones ?? {} : {};
    const keyOf = (n: string) => n.replace(/\s/g, '').toUpperCase();

    // Everyone with a cloud passbook, then every loan holder from the phone's snapshot
    // (loan holders without a cloud passbook are still listed; their passbook is just not synced).
    const merged = new Map<string, Record<string, unknown>>();
    for (const row of rows.results ?? []) {
      merged.set(keyOf(row.memberNumber), { ...row, hasPassbook: true });
    }
    for (const loan of snapshot?.loans ?? []) {
      const key = keyOf(loan.memberNumber);
      const existing = merged.get(key);
      merged.set(key, {
        memberNumber: loan.memberNumber,
        memberName: loan.memberName,
        // The phone's snapshot is the newest source for loan figures.
        savingsUgx: loan.savingsUgx,
        loanBalanceUgx: loan.loanBalanceUgx,
        loanDueDate: loan.loanDueDate,
        hasPassbook: existing ? true : false,
      });
    }
    const order: Record<LoanStatus, number> = { overdue: 0, due: 1, running: 2, none: 3 };
    const mappedMembers: Array<Record<string, unknown> & { memberNumber: string; loanStatus: LoanStatus }> =
      Array.from(merged.values()).map((row) => ({
        ...row,
        memberNumber: String(row.memberNumber ?? ''),
        loanStatus: loanStatusOf(Number(row.loanBalanceUgx) || 0, (row.loanDueDate as string | null) ?? null),
        // Phone numbers only travel when the Chairman ticked "Show Phone Numbers".
        ...(access.show_phones === 1 ? { phone: phones[keyOf(String(row.memberNumber))] ?? null } : {}),
      }));
    members = mappedMembers.sort(
      (a, b) =>
        order[a.loanStatus] - order[b.loanStatus] ||
        a.memberNumber.localeCompare(b.memberNumber),
    );
  }

  const advice = await env.DB.prepare(
    `SELECT note, created_at AS createdAt FROM supervisor_advice WHERE group_id = ? ORDER BY id DESC LIMIT 20`,
  )
    .bind(access.group_id)
    .all<{ note: string; createdAt: string }>();

  return reply({
    ok: true,
    viewOnly: true,
    accessLevel: access.access_level,
    showPhones: access.show_phones === 1,
    supervisorName: access.full_name,
    organisation: access.organisation,
    aggregated,
    ...(members ? { members } : {}),
    advice: advice.results ?? [],
  });
}

async function supervisorPassbook(request: Request, env: SupervisorEnv, url: URL): Promise<Response> {
  const resolved = await resolveSupervisor(request, env);
  if (!resolved.ok) return resolved.response;
  const { access } = resolved;

  if (access.access_level !== 'detailed') {
    return reply({ error: 'detailed_access_not_allowed', message: 'The Chairman has not allowed detailed access.' }, 403);
  }

  const memberNumber = (url.searchParams.get('member') ?? '').toUpperCase().replace(/\s/g, '');
  if (!/^KYA\d{7}$/.test(memberNumber)) return reply({ error: 'invalid_member_number' }, 400);

  const account = await env.DB.prepare(
    `SELECT member_number AS memberNumber, member_name AS memberName,
            total_savings_ugx AS savingsUgx, loan_balance_ugx AS loanBalanceUgx, loan_due_date AS loanDueDate
     FROM passbook_accounts
     WHERE group_id = ? AND UPPER(REPLACE(member_number, ' ', '')) = ? LIMIT 1`,
  )
    .bind(access.group_id, memberNumber)
    .first();
  if (!account) return reply({ error: 'member_not_found' }, 404);

  const transactions = await env.DB.prepare(
    `SELECT transaction_type AS transactionType, amount_ugx AS amountUgx, description,
            transaction_date AS transactionDate
     FROM passbook_transactions
     WHERE group_id = ? AND UPPER(REPLACE(member_number, ' ', '')) = ?
     ORDER BY transaction_date DESC LIMIT 300`,
  )
    .bind(access.group_id, memberNumber)
    .all();

  return reply({ ok: true, viewOnly: true, passbook: { ...account, transactions: transactions.results ?? [] } });
}

async function supervisorAdvice(request: Request, env: SupervisorEnv): Promise<Response> {
  const resolved = await resolveSupervisor(request, env);
  if (!resolved.ok) return resolved.response;
  const body = await readBody(request);
  const note = body ? cleanText(body.note, 1000) : null;
  if (!note) return reply({ error: 'advice_note_required', message: 'Write a short advice note (max 1000 characters).' }, 400);

  const recent = await env.DB.prepare(
    `SELECT COUNT(*) AS total FROM supervisor_advice
     WHERE group_id = ? AND created_at > datetime('now', '-1 hour')`,
  )
    .bind(resolved.access.group_id)
    .first<{ total: number }>();
  if (Number(recent?.total ?? 0) >= 20) return reply({ error: 'too_many_notes' }, 429);

  await env.DB.prepare(`INSERT INTO supervisor_advice (group_id, note) VALUES (?, ?)`)
    .bind(resolved.access.group_id, note)
    .run();
  return reply({ ok: true }, 201);
}

async function supervisorLogin(request: Request, env: SupervisorEnv): Promise<Response> {
  if (!env.PIN_PEPPER || env.PIN_PEPPER.length < 32) {
    return reply({ error: 'server_pin_pepper_not_configured' }, 500);
  }
  const body = await readBody(request);
  if (!body || typeof body.phone !== 'string' || typeof body.pin !== 'string') {
    return reply({ error: 'phone_and_pin_required', message: 'Enter your phone number and 4-digit PIN.' }, 400);
  }
  const key = phoneKey(body.phone);
  if (key.length < 9 || !/^\d{4}$/.test(body.pin)) {
    return reply({ error: 'invalid_credentials', message: 'Phone number or PIN is not correct.' }, 401);
  }

  const rows = await env.DB.prepare(`SELECT * FROM supervisor_access WHERE phone_key = ? LIMIT 10`)
    .bind(key)
    .all<AccessRow>();
  const candidates = rows.results ?? [];

  const open = candidates.filter((row) => sqlTimeToMs(row.locked_until) <= Date.now());
  if (candidates.length > 0 && open.length === 0) {
    return reply({ error: 'account_locked', message: 'Too many wrong attempts. Try again in 15 minutes.', retryAfterSeconds: 900 }, 423);
  }

  for (const row of open) {
    if (!row.pin_hash || !row.pin_salt) continue;
    if (!(await verifySupervisorPin(body.pin, row.pin_hash, row.pin_salt, env.PIN_PEPPER))) continue;

    const blocked = statusBlock(row);
    if (blocked) return blocked;

    const token = randomToken(32);
    await env.DB.prepare(`DELETE FROM supervisor_sessions WHERE expires_at < ?`)
      .bind(Math.floor(Date.now() / 1000))
      .run();
    await env.DB.prepare(`INSERT INTO supervisor_sessions (token_hash, group_id, expires_at) VALUES (?, ?, ?)`)
      .bind(await sha256Hex(token), row.group_id, Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS)
      .run();
    await env.DB.prepare(`UPDATE supervisor_access SET failed_attempts = 0, locked_until = NULL WHERE group_id = ?`)
      .bind(row.group_id)
      .run();
    return reply({
      ok: true,
      tokenType: 'Bearer',
      accessToken: token,
      expiresIn: SESSION_TTL_SECONDS,
      groupNumber: row.group_number,
    });
  }

  for (const row of open) {
    const attempts = attemptsSoFar(row) + 1;
    await env.DB.prepare(
      `UPDATE supervisor_access
       SET failed_attempts = ?, locked_until = CASE WHEN ? >= 5 THEN datetime('now', '+15 minutes') ELSE NULL END
       WHERE group_id = ?`,
    )
      .bind(Math.min(attempts, 5), attempts, row.group_id)
      .run();
  }
  return reply({ error: 'invalid_credentials', message: 'Phone number or PIN is not correct.' }, 401);
}

/* ---------------------------------------------------- Chairman (admin) side */

function groupNumberOf(groupId: string): string {
  return groupId.replace(/^kya-/i, '');
}

async function adminConfig(env: SupervisorEnv, claims: AdminClaims): Promise<Response> {
  const row = await loadAccess(env, claims.groupId);
  if (!row) return reply({ ok: true, configured: false });

  const views = await env.DB.prepare(
    `SELECT channel, created_at AS createdAt FROM supervisor_view_log
     WHERE group_id = ? ORDER BY id DESC LIMIT 10`,
  )
    .bind(claims.groupId)
    .all<{ channel: string; createdAt: string }>();
  const advice = await env.DB.prepare(
    `SELECT note, created_at AS createdAt FROM supervisor_advice
     WHERE group_id = ? ORDER BY id DESC LIMIT 20`,
  )
    .bind(claims.groupId)
    .all<{ note: string; createdAt: string }>();

  return reply({
    ok: true,
    configured: true,
    config: publicConfig(row),
    viewLog: views.results ?? [],
    advice: advice.results ?? [],
  });
}

async function issueCredentials(
  env: SupervisorEnv,
  groupId: string,
  row: { group_number: string },
  chosenPin?: string,
) {
  const token = randomToken(32);
  const pin = chosenPin ?? randomPin();
  const verifier = await createSupervisorPinVerifier(pin, env.PIN_PEPPER);
  return {
    token,
    pin,
    tokenHash: await sha256Hex(token),
    expiresAt: plusDaysSql(LINK_TTL_DAYS),
    verifier,
    link: buildLink(env, row.group_number, token),
    groupId,
  };
}

async function adminSave(request: Request, env: SupervisorEnv, claims: AdminClaims): Promise<Response> {
  if (!env.PIN_PEPPER || env.PIN_PEPPER.length < 32) {
    return reply({ error: 'server_pin_pepper_not_configured' }, 500);
  }
  const body = await readBody(request);
  const fullName = body ? cleanText(body.fullName, 120) : null;
  const phone = body ? cleanText(body.phone, 30) : null;
  const organisation = body && body.organisation ? cleanText(body.organisation, 120) : '';
  const accessLevel = body?.accessLevel === 'detailed' ? 'detailed' : 'aggregated';
  const showPhones = accessLevel === 'detailed' && body?.showPhones === true ? 1 : 0;

  if (!fullName || !phone || organisation === null || phoneKey(phone).length < 9) {
    return reply(
      { error: 'supervisor_name_and_phone_required', message: 'Supervisor full name and a valid phone number are required.' },
      400,
    );
  }

  // The Chairman may choose the supervisor's PIN; if left empty one is generated.
  const chosenPin = typeof body?.pin === 'string' && body.pin.trim() !== '' ? body.pin.trim() : undefined;
  if (chosenPin) {
    const problem = pinProblem(chosenPin);
    if (problem) return reply({ error: 'invalid_pin', message: problem }, 400);
  }

  const groupNumber = groupNumberOf(claims.groupId);
  const existing = await loadAccess(env, claims.groupId);
  const isNewPerson =
    !existing ||
    existing.status === 'withdrawn' ||
    body?.changeSupervisor === true ||
    existing.phone_key !== phoneKey(phone);

  if (!isNewPerson && existing) {
    await env.DB.prepare(
      `UPDATE supervisor_access
       SET full_name = ?, phone = ?, organisation = ?, access_level = ?, show_phones = ?, updated_at = datetime('now')
       WHERE group_id = ?`,
    )
      .bind(fullName, phone, organisation, accessLevel, showPhones, claims.groupId)
      .run();
    const updated = await loadAccess(env, claims.groupId);
    return reply({ ok: true, config: updated ? publicConfig(updated) : null });
  }

  // New / changed supervisor: the old link, PIN and every open session die here.
  const creds = await issueCredentials(env, claims.groupId, { group_number: groupNumber }, chosenPin);
  await env.DB.prepare(
    `INSERT INTO supervisor_access
       (group_id, group_number, full_name, phone, phone_key, organisation, access_level, show_phones, status,
        pin_hash, pin_salt, link_token_hash, token_expires_at, failed_attempts, locked_until, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, 0, NULL, datetime('now'), datetime('now'))
     ON CONFLICT(group_id) DO UPDATE SET
       full_name = excluded.full_name, phone = excluded.phone, phone_key = excluded.phone_key,
       organisation = excluded.organisation, access_level = excluded.access_level,
       show_phones = excluded.show_phones, status = 'active',
       pin_hash = excluded.pin_hash, pin_salt = excluded.pin_salt,
       link_token_hash = excluded.link_token_hash, token_expires_at = excluded.token_expires_at,
       failed_attempts = 0, locked_until = NULL, updated_at = datetime('now')`,
  )
    .bind(
      claims.groupId,
      groupNumber,
      fullName,
      phone,
      phoneKey(phone),
      organisation,
      accessLevel,
      showPhones,
      creds.verifier.pinHash,
      creds.verifier.pinSalt,
      creds.tokenHash,
      creds.expiresAt,
    )
    .run();
  await env.DB.prepare(`DELETE FROM supervisor_sessions WHERE group_id = ?`).bind(claims.groupId).run();

  const saved = await loadAccess(env, claims.groupId);
  return reply(
    {
      ok: true,
      config: saved ? publicConfig(saved) : null,
      // Shown to the Chairman once. Only hashes are stored.
      credentials: { link: creds.link, pin: creds.pin, linkExpiresAt: creds.expiresAt },
    },
    201,
  );
}

async function adminAction(request: Request, env: SupervisorEnv, claims: AdminClaims): Promise<Response> {
  const body = await readBody(request);
  const action = body && typeof body.action === 'string' ? body.action : '';
  const row = await loadAccess(env, claims.groupId);
  if (!row) return reply({ error: 'supervisor_not_configured', message: 'No supervisor is set up for this group.' }, 404);

  const touch = (set: string, ...values: unknown[]) =>
    env.DB.prepare(`UPDATE supervisor_access SET ${set}, updated_at = datetime('now') WHERE group_id = ?`)
      .bind(...values, claims.groupId)
      .run();

  switch (action) {
    case 'block':
      if (row.status === 'withdrawn') return reply({ error: 'already_withdrawn' }, 409);
      await touch(`status = 'blocked'`);
      // Sessions are also deleted so a blocked supervisor is signed out at once.
      await env.DB.prepare(`DELETE FROM supervisor_sessions WHERE group_id = ?`).bind(claims.groupId).run();
      break;

    case 'allow':
      if (row.status === 'withdrawn') {
        return reply({ error: 'already_withdrawn', message: 'Access was withdrawn. Set up the supervisor again.' }, 409);
      }
      await touch(`status = 'active'`);
      break;

    case 'withdraw':
      // The link and every session stop working immediately. The old link token and
      // PIN hash are kept ONLY so the old link/login can say "Access Withdrawn by
      // Chairman"; they never open any data again.
      await touch(`status = 'withdrawn'`);
      await env.DB.prepare(`DELETE FROM supervisor_sessions WHERE group_id = ?`).bind(claims.groupId).run();
      await env.DB.prepare(`DELETE FROM supervisor_snapshots WHERE group_id = ?`).bind(claims.groupId).run();
      break;

    case 'set_access': {
      const level = body?.accessLevel === 'detailed' ? 'detailed' : 'aggregated';
      await touch(level === 'aggregated' ? `access_level = 'aggregated', show_phones = 0` : `access_level = 'detailed'`);
      break;
    }

    case 'set_show_phones': {
      if (row.access_level !== 'detailed') {
        return reply({ error: 'detailed_access_required', message: 'Phone numbers can only be shown with Detailed access.' }, 409);
      }
      await touch(`show_phones = ?`, body?.showPhones === true ? 1 : 0);
      break;
    }

    case 'set_sms': {
      const meetingSms = typeof body?.sendMeetingSms === 'boolean' ? body.sendMeetingSms : row.send_meeting_sms !== 0;
      const alertSms = typeof body?.sendAlertSms === 'boolean' ? body.sendAlertSms : row.send_alert_sms !== 0;
      await touch(`send_meeting_sms = ?, send_alert_sms = ?`, meetingSms ? 1 : 0, alertSms ? 1 : 0);
      break;
    }

    case 'resend_link':
    case 'refresh_link': {
      if (row.status === 'withdrawn') return reply({ error: 'already_withdrawn' }, 409);
      const token = randomToken(32);
      const expiresAt = plusDaysSql(LINK_TTL_DAYS);
      await touch(`link_token_hash = ?, token_expires_at = ?`, await sha256Hex(token), expiresAt);
      return reply({
        ok: true,
        config: publicConfig({ ...row, token_expires_at: expiresAt, link_token_hash: 'set' }),
        credentials: { link: buildLink(env, row.group_number, token), linkExpiresAt: expiresAt },
      });
    }

    case 'resend_pin': {
      if (row.status === 'withdrawn') return reply({ error: 'already_withdrawn' }, 409);
      const chosen = typeof body?.pin === 'string' && body.pin.trim() !== '' ? body.pin.trim() : null;
      if (chosen) {
        const problem = pinProblem(chosen);
        if (problem) return reply({ error: 'invalid_pin', message: problem }, 400);
      }
      const pin = chosen ?? randomPin();
      const verifier = await createSupervisorPinVerifier(pin, env.PIN_PEPPER);
      await touch(`pin_hash = ?, pin_salt = ?, failed_attempts = 0, locked_until = NULL`, verifier.pinHash, verifier.pinSalt);
      await env.DB.prepare(`DELETE FROM supervisor_sessions WHERE group_id = ?`).bind(claims.groupId).run();
      return reply({ ok: true, credentials: { pin } });
    }

    default:
      return reply({ error: 'unknown_action' }, 400);
  }

  const updated = await loadAccess(env, claims.groupId);
  return reply({ ok: true, config: updated ? publicConfig(updated) : null });
}

function intOrNull(value: unknown, max = 1_000_000_000_000): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max ? value : null;
}

async function adminSnapshot(request: Request, env: SupervisorEnv, claims: AdminClaims): Promise<Response> {
  const row = await loadAccess(env, claims.groupId);
  if (!row || row.status === 'withdrawn') {
    return reply({ error: 'supervisor_not_configured', message: 'No supervisor is set up for this group.' }, 404);
  }
  const body = await readBody(request);
  if (!body) return reply({ error: 'invalid_snapshot' }, 400);

  const percent = body.attendancePercent === null ? null : intOrNull(body.attendancePercent, 100);
  const snapshot: Snapshot = {
    repaymentsThisMonthUgx: intOrNull(body.repaymentsThisMonthUgx) ?? 0,
    totalInBooksUgx: intOrNull(body.totalInBooksUgx) ?? 0,
    cashInBoxUgx: body.cashInBoxUgx === null ? null : intOrNull(body.cashInBoxUgx),
    attendancePercent: percent,
    loansOutstandingCount: intOrNull(body.loansOutstandingCount, 100000) ?? 0,
    loansDueCount: intOrNull(body.loansDueCount, 100000) ?? 0,
    loansOverdueCount: intOrNull(body.loansOverdueCount, 100000) ?? 0,
    builtAt: new Date().toISOString(),
  };

  // Phone numbers are stored only while the Chairman allows them.
  if (row.access_level === 'detailed' && row.show_phones === 1 && body.memberPhones && typeof body.memberPhones === 'object') {
    const phones: Record<string, string> = {};
    for (const [key, value] of Object.entries(body.memberPhones as Record<string, unknown>).slice(0, 500)) {
      if (/^KYA\d{7}$/.test(key) && typeof value === 'string' && value.length <= 30) phones[key] = value;
    }
    snapshot.memberPhones = phones;
  }

  // Every loan holder (Detailed access only; Aggregated supervisors never receive names).
  if (row.access_level === 'detailed' && Array.isArray(body.loans)) {
    const loans: SnapshotLoan[] = [];
    for (const item of (body.loans as unknown[]).slice(0, 500)) {
      if (typeof item !== 'object' || item === null) continue;
      const l = item as Record<string, unknown>;
      const memberNumber = typeof l.memberNumber === 'string' ? l.memberNumber.trim().slice(0, 30) : '';
      const memberName = typeof l.memberName === 'string' ? l.memberName.trim().slice(0, 120) : '';
      const balance = intOrNull(l.loanBalanceUgx);
      if (!memberNumber || !memberName || balance === null || balance <= 0) continue;
      const due = typeof l.loanDueDate === 'string' && /^\d{4}-\d{2}-\d{2}/.test(l.loanDueDate) ? l.loanDueDate.slice(0, 10) : null;
      loans.push({ memberNumber, memberName, savingsUgx: intOrNull(l.savingsUgx) ?? 0, loanBalanceUgx: balance, loanDueDate: due });
    }
    snapshot.loans = loans;
  }

  await env.DB.prepare(
    `INSERT INTO supervisor_snapshots (group_id, data, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(group_id) DO UPDATE SET data = excluded.data, updated_at = datetime('now')`,
  )
    .bind(claims.groupId, JSON.stringify(snapshot))
    .run();
  return reply({ ok: true });
}


/* -------------------------------------------------------------- member roster */
// The FULL active member list (with or without a PIN), used by the Support RAW export.
// Each upload replaces the group's previous list. No PINs, phones or transactions.
async function adminRoster(request: Request, env: SupervisorEnv, claims: AdminClaims): Promise<Response> {
  const body = await readBody(request);
  if (!body || !Array.isArray(body.members) || body.members.length === 0 || body.members.length > 2000) {
    return reply({ error: 'invalid_roster', message: 'Send between 1 and 2000 members.' }, 400);
  }

  const batchId = crypto.randomUUID();
  const rows = new Map<string, ReturnType<AuthD1Database['prepare']>>();
  const rejected: Array<{ memberNumber: string; reason: string }> = [];
  for (const item of body.members as unknown[]) {
    const m = (typeof item === 'object' && item !== null ? item : {}) as Record<string, unknown>;
    const memberNumber = typeof m.memberNumber === 'string' ? m.memberNumber.replace(/\s/g, '').toUpperCase().slice(0, 30) : '';
    const memberName = typeof m.memberName === 'string' ? m.memberName.trim().slice(0, 120) : '';
    if (!memberNumber || !memberName || rows.has(memberNumber)) {
      rejected.push({ memberNumber: memberNumber || '(blank)', reason: rows.has(memberNumber) ? 'duplicate' : 'missing number or name' });
      continue;
    }
    const due = typeof m.loanDueDate === 'string' && /^\d{4}-\d{2}-\d{2}/.test(m.loanDueDate) ? m.loanDueDate.slice(0, 10) : null;
    rows.set(memberNumber, env.DB.prepare(
      `INSERT INTO group_member_roster
       (group_id, member_number, member_name, total_savings_ugx, loan_balance_ugx, loan_due_date, batch_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(claims.groupId, memberNumber, memberName,
      intOrNull(m.totalSavingsUgx) ?? 0, intOrNull(m.loanBalanceUgx) ?? 0, due, batchId));
  }

  // One batch is one transaction: the old list stays if any insert fails.
  // The D1 binding has batch(); the shared auth type only declares prepare().
  const db = env.DB as AuthD1Database & { batch(statements: unknown[]): Promise<unknown> };
  await db.batch([
    env.DB.prepare(`DELETE FROM group_member_roster WHERE group_id = ?`).bind(claims.groupId),
    ...rows.values(),
  ]);
  return reply({ ok: true, rosterCount: rows.size, rejected });
}

/* ------------------------------------------------------------- supervisor SMS */
// The SMS themselves are built and sent OFFLINE by the Chairman's phone (SIM), so the
// app works with no internet. When the phone gets internet it uploads a record of what
// it sent, and the Worker only logs it here. Nothing in this log carries figures.

function ddmmyyyy(date: Date): string {
  const d = String(date.getUTCDate()).padStart(2, '0');
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${d}-${m}-${date.getUTCFullYear()}`;
}

async function adminSmsLog(request: Request, env: SupervisorEnv, claims: AdminClaims): Promise<Response> {
  const body = await readBody(request);
  if (!body || !Array.isArray(body.entries) || body.entries.length > 50) {
    return reply({ error: 'invalid_sms_log', message: 'Send up to 50 SMS records.' }, 400);
  }
  const access = await loadAccess(env, claims.groupId);
  const phone = access?.phone ?? 'unknown';
  const code = groupNumberOf(claims.groupId);
  const accepted: string[] = [];

  for (const entry of body.entries as unknown[]) {
    if (typeof entry !== 'object' || entry === null) continue;
    const item = entry as Record<string, unknown>;
    const id = typeof item.id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(item.id) ? item.id : null;
    const type = item.type === 'meeting' || item.type === 'alert' ? item.type : null;
    const sentAtMs = typeof item.sentAt === 'string' ? Date.parse(item.sentAt) : NaN;
    if (!id || !type || !Number.isFinite(sentAtMs)) continue;

    const sentAt = new Date(sentAtMs);
    const result = await env.DB.prepare(
      `INSERT OR IGNORE INTO supervisor_sms_sent (sms_id, group_id, sms_type, phone, sent_at) VALUES (?, ?, ?, ?, ?)`,
    )
      .bind(id, claims.groupId, type, phone, sentAt.toISOString())
      .run();
    // Re-sent records are accepted again (so the phone stops retrying) but logged once.
    if (Number(result.meta?.changes ?? 0) === 1) {
      console.log(
        `Supervisor SMS sent to ${phone} for Group ${code} on ${ddmmyyyy(sentAt)} - Type: ${type === 'meeting' ? 'Meeting' : 'Alert'}`,
      );
    }
    accepted.push(id);
  }
  return reply({ ok: true, accepted });
}

/* --------------------------------------------------------- Ebadsave support */

function resolveSupportStaff(request: Request, env: SupervisorEnv): string | null {
  const presented = request.headers.get('x-support-key') ?? '';
  if (presented.length < 24 || !env.SUPPORT_STAFF) return null;
  let matched: string | null = null;
  for (const entry of env.SUPPORT_STAFF.split(',')) {
    const colon = entry.indexOf(':');
    if (colon < 1) continue;
    const name = entry.slice(0, colon).trim();
    const key = entry.slice(colon + 1).trim();
    if (key.length < 24 || !name) continue;
    // No early exit: every entry is compared.
    if (constantTimeEqual(presented, key)) matched = name;
  }
  return matched;
}

async function supportView(request: Request, env: SupervisorEnv): Promise<Response> {
  const staff = resolveSupportStaff(request, env);
  if (!staff) return reply({ error: 'support_unauthorized' }, 401);

  const body = await readBody(request);
  const digits =
    body && typeof body.groupNumber === 'string' ? body.groupNumber.replace(/^KYA\s*/i, '').trim() : '';
  const mode = body?.mode === 'raw' ? 'raw' : 'aggregated';
  const reason = body ? cleanText(body.reason, 200) : null;

  if (!/^\d{4}$/.test(digits)) return reply({ error: 'invalid_group_number' }, 400);
  if (mode === 'raw' && (!reason || reason.length < 5)) {
    return reply({ error: 'reason_required', message: 'Enter the Bug / Support Ticket # before viewing raw data.' }, 400);
  }

  const groupId = `kya-${digits}`;
  const summary = await loadSummary(env, groupId);
  if (!summary) return reply({ error: 'group_not_found_or_not_synced' }, 404);

  // The access is logged BEFORE any data leaves the Worker.
  await env.DB.prepare(
    `INSERT INTO support_access_log (group_id, group_number, staff_name, mode, reason)
     VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(groupId, digits, staff, mode, reason ?? 'Aggregated report')
    .run();

  const snapshot = parseSnapshot((await loadSnapshotRow(env, groupId))?.data);
  const aggregated = {
    groupNumber: summary.groupNumber,
    currency: summary.currency,
    registeredMembers: summary.registeredMembers,
    activeMembers: summary.activeMembers,
    totalSavingsUgx: summary.totalSavingsUgx,
    totalLoansOutstandingUgx: summary.outstandingLoansUgx,
    totalRepaymentsThisMonthUgx: snapshot?.repaymentsThisMonthUgx ?? null,
    attendancePercent: snapshot?.attendancePercent ?? null,
    loansOverdueCount: snapshot?.loansOverdueCount ?? null,
    updatedAt: summary.updatedAt,
  };

  if (mode === 'aggregated') {
    return reply({ ok: true, readOnly: true, mode, aggregated });
  }

  // Raw: names, savings, loans and history for debugging. Never PINs, never phones.
  const members = await env.DB.prepare(
    `SELECT member_number AS memberNumber, member_name AS memberName, total_savings_ugx AS savingsUgx,
            loan_balance_ugx AS loanBalanceUgx, loan_due_date AS loanDueDate, updated_at AS updatedAt
     FROM passbook_accounts WHERE group_id = ? ORDER BY member_number LIMIT 500`,
  )
    .bind(groupId)
    .all();

  const memberNumber =
    body && typeof body.memberNumber === 'string' ? body.memberNumber.toUpperCase().replace(/\s/g, '') : '';
  const history = /^KYA\d{7}$/.test(memberNumber)
    ? await env.DB.prepare(
        `SELECT transaction_type AS transactionType, amount_ugx AS amountUgx, description,
                transaction_date AS transactionDate
         FROM passbook_transactions
         WHERE group_id = ? AND UPPER(REPLACE(member_number, ' ', '')) = ?
         ORDER BY transaction_date DESC LIMIT 200`,
      )
        .bind(groupId, memberNumber)
        .all()
    : null;

  return reply({
    ok: true,
    readOnly: true,
    mode,
    aggregated,
    members: members.results ?? [],
    history: history?.results ?? null,
  });
}

async function supportReport(request: Request, env: SupervisorEnv): Promise<Response> {
  const staff = resolveSupportStaff(request, env);
  if (!staff) return reply({ error: 'support_unauthorized' }, 401);

  const body = await readBody(request);
  const district = body && body.district ? cleanText(body.district, 120) : null;

  const rows = await env.DB.prepare(
    `SELECT s.group_id AS groupId, s.active_members AS members, s.total_savings_ugx AS savings,
            sn.data AS snapshot
     FROM passbook_group_summaries s
     JOIN production_group_registry r ON r.group_id = s.group_id
     LEFT JOIN supervisor_snapshots sn ON sn.group_id = s.group_id
     WHERE r.status = 'active' AND (? IS NULL OR LOWER(r.district) = LOWER(?))`,
  )
    .bind(district, district)
    .all<{ groupId: string; members: number; savings: number; snapshot: string | null }>();

  const groups = rows.results ?? [];

  // Anonymity rule: fewer than 10 groups can never be reported, so no single
  // group can be picked out of the numbers.
  if (groups.length < MIN_REPORT_GROUPS) {
    return reply(
      {
        error: 'minimum_10_groups',
        message: `A report needs at least ${MIN_REPORT_GROUPS} groups. Only ${groups.length} match.`,
        groupsFound: groups.length,
      },
      422,
    );
  }

  let members = 0;
  let savings = 0;
  let outstanding = 0;
  let overdue = 0;
  for (const group of groups) {
    members += Number(group.members) || 0;
    savings += Number(group.savings) || 0;
    const snap = parseSnapshot(group.snapshot);
    outstanding += snap?.loansOutstandingCount ?? 0;
    overdue += snap?.loansOverdueCount ?? 0;
  }

  await env.DB.prepare(
    `INSERT INTO support_access_log (group_id, group_number, staff_name, mode, reason) VALUES (NULL, NULL, ?, 'report', ?)`,
  )
    .bind(staff, `Aggregated anonymized report${district ? `: ${district}` : ''}`)
    .run();

  return reply({
    ok: true,
    anonymized: true,
    area: district ?? 'All districts',
    groups: groups.length,
    members,
    totalSavingsUgx: savings,
    averageSavingsPerGroupUgx: Math.round(savings / groups.length),
    averageSavingsPerMemberUgx: members > 0 ? Math.round(savings / members) : null,
    repaymentRatePercent: outstanding > 0 ? Math.round((1 - overdue / outstanding) * 100) : null,
    note: 'Aggregated and anonymized. No names, phone numbers or single group can be identified.',
  });
}

/* ----------------------------------------------------- App Owner / Support export console */

const SUPPORT_SESSION_TTL_SECONDS = 30 * 60;
const SUPPORT_IDLE_TTL_SECONDS = 10 * 60;

function supportAdminToken(request: Request): string {
  const header = request.headers.get('authorization') ?? '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

async function requireSupportAdmin(request: Request, env: SupervisorEnv): Promise<boolean> {
  const token = supportAdminToken(request);
  if (token.length < 32) return false;
  const hash = await sha256Hex(token);
  const now = Math.floor(Date.now() / 1000);
  const session = await env.DB.prepare(
    `SELECT token_hash, last_seen AS lastSeen FROM support_admin_sessions WHERE token_hash = ? AND expires_at > ? LIMIT 1`,
  ).bind(hash, now).first<{ token_hash: string; lastSeen: number }>();
  if (!session || (Number(session.lastSeen) > 0 && now - Number(session.lastSeen) >= SUPPORT_IDLE_TTL_SECONDS)) {
    if (session) await env.DB.prepare(`DELETE FROM support_admin_sessions WHERE token_hash = ?`).bind(hash).run();
    return false;
  }
  await env.DB.prepare(`UPDATE support_admin_sessions SET last_seen = ? WHERE token_hash = ?`).bind(now, hash).run();
  return true;
}

async function supportAdminLogin(request: Request, env: SupervisorEnv): Promise<Response> {
  const configuredPin = env.SUPPORT_ADMIN_PIN ?? '';
  if (!/^\d{6}$/.test(configuredPin)) {
    return reply({ error: 'support_pin_not_configured', message: 'The App Owner must configure SUPPORT_ADMIN_PIN (exactly 6 digits) in Cloudflare Secrets.' }, 503);
  }
  const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
  const ipKey = await sha256Hex(ip);
  const attempt = await env.DB.prepare(
    `SELECT failed_count AS failedCount, locked_until AS lockedUntil FROM support_admin_login_attempts WHERE ip_key = ? LIMIT 1`,
  ).bind(ipKey).first<{ failedCount: number; lockedUntil: number }>();
  const now = Math.floor(Date.now() / 1000);
  if (attempt && Number(attempt.lockedUntil) > now) {
    return reply({ error: 'support_login_locked', message: 'Too many incorrect PIN attempts. Try again in 30 minutes.' }, 429);
  }
  const body = await readBody(request);
  const pin = typeof body?.pin === 'string' ? body.pin : '';
  if (!/^\d{6}$/.test(pin) || !constantTimeEqual(pin, configuredPin)) {
    const failures = Number(attempt?.failedCount ?? 0) + 1;
    await env.DB.prepare(
      `INSERT INTO support_admin_login_attempts (ip_key, failed_count, locked_until) VALUES (?, ?, ?) ON CONFLICT(ip_key) DO UPDATE SET failed_count = excluded.failed_count, locked_until = excluded.locked_until`,
    ).bind(ipKey, failures >= 3 ? 0 : failures, failures >= 3 ? now + 1800 : 0).run();
    return reply({ error: 'invalid_support_pin', message: 'Incorrect Support PIN.' }, 401);
  }
  await env.DB.prepare(`DELETE FROM support_admin_login_attempts WHERE ip_key = ?`).bind(ipKey).run();
  const token = randomToken(32);
  await env.DB.prepare(`INSERT INTO support_admin_sessions (token_hash, expires_at, last_seen) VALUES (?, ?, ?)`)
    .bind(await sha256Hex(token), now + SUPPORT_SESSION_TTL_SECONDS, now).run();
  return reply({ ok: true, accessToken: token, expiresIn: SUPPORT_SESSION_TTL_SECONDS });
}

async function supportAdminGroups(request: Request, env: SupervisorEnv): Promise<Response> {
  if (!(await requireSupportAdmin(request, env))) return reply({ error: 'support_unauthorized', message: 'Sign in with the App Owner / Support PIN.' }, 401);
  const rows = await env.DB.prepare(
    `SELECT r.group_id AS groupId, r.group_number AS groupNumber, r.group_name AS groupName,
            r.district, r.country, r.status,
            COALESCE(s.registered_members, 0) AS totalMembers,
            COALESCE(s.total_savings_ugx, 0) AS totalSavingsUgx,
            COALESCE(s.outstanding_loans_ugx, 0) AS totalLoansUgx
     FROM production_group_registry r
     LEFT JOIN passbook_group_summaries s ON s.group_id = r.group_id
     ORDER BY r.group_number ASC`,
  ).all<Record<string, unknown>>();
  return reply({ ok: true, groups: rows.results ?? [] });
}

function pdfSafe(value: unknown, max = 90): string {
  const raw = value === null || value === undefined ? '' : String(value);
  return raw.normalize('NFKD').replace(/[^\x20-\x7E]/g, '?').replace(/[\\()]/g, '\\$&').slice(0, max);
}

function pdfText(x: number, y: number, size: number, value: unknown): string {
  return `BT /F1 ${size} Tf 0 g 1 0 0 1 ${x} ${y} Tm (${pdfSafe(value)}) Tj ET\n`;
}

// Cut before escaping so a long name never runs into the next column.
function pdfClip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 2)}..` : value;
}

function buildWatermarkedPdf(pages: string[][], generatedAt: string): Uint8Array {
  const objects: string[] = [];
  const pageIds: number[] = [];
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  for (let i = 0; i < pages.length; i++) {
    const pageId = 4 + i * 2;
    const contentId = pageId + 1;
    pageIds.push(pageId);
    let stream = 'q 0.91 g BT /F1 64 Tf 0.707 0.707 -0.707 0.707 125 345 Tm (EBADSAVE) Tj ET Q\n';
    stream += pages[i].join('');
    stream += `BT /F1 8 Tf 0 g 1 0 0 1 42 28 Tm (Data generated by EBADSAVE | ${pdfSafe(generatedAt, 50)}) Tj ET\n`;
    const length = new TextEncoder().encode(stream).length;
    objects[pageId] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`;
    objects[contentId] = `<< /Length ${length} >>\nstream\n${stream}endstream`;
  }
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;
  let pdf = '%PDF-1.4\n%EBADSAVE\n';
  const offsets: number[] = [0];
  for (let i = 1; i < objects.length; i++) {
    offsets[i] = new TextEncoder().encode(pdf).length;
    pdf += `${i} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefOffset = new TextEncoder().encode(pdf).length;
  pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < objects.length; i++) pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  return new TextEncoder().encode(pdf);
}

/** One report listing EVERY registered group with its details (one block per group). */
async function supportAdminGroupsExport(request: Request, env: SupervisorEnv): Promise<Response> {
  if (!(await requireSupportAdmin(request, env))) return reply({ error: 'support_unauthorized', message: 'Sign in with the App Owner / Support PIN.' }, 401);
  const rows = await env.DB.prepare(
    `SELECT r.group_number AS groupNumber, r.group_name AS groupName, r.district, r.country, r.status,
            r.registered_at AS registeredAt,
            (SELECT p.member_name FROM group_admin_profiles p WHERE p.group_id = r.group_id ORDER BY p.created_at LIMIT 1) AS adminName,
            s.registered_members AS registeredMembers, s.active_members AS activeMembers,
            s.total_savings_ugx AS savings, s.outstanding_loans_ugx AS loans,
            s.available_loan_fund_ugx AS loanFund, s.insurance_fund_ugx AS insurance,
            s.fines_fund_ugx AS fines, s.updated_at AS lastSync
     FROM production_group_registry r
     LEFT JOIN passbook_group_summaries s ON s.group_id = r.group_id
     ORDER BY r.group_number ASC`,
  ).all<Record<string, string | number | null>>();
  const groups = rows.results ?? [];
  const now = new Date();
  const generatedAt = `${new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Kampala', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(now)} EAT`;
  const perPage = 7;
  const pageCount = Math.max(1, Math.ceil(groups.length / perPage));
  const pages: string[][] = [];
  for (let page = 0; page < pageCount; page++) {
    const content: string[] = [];
    content.push(pdfText(42, 805, 16, 'EBADSAVE - ALL REGISTERED GROUPS'));
    content.push(pdfText(42, 787, 9, `Groups listed: ${groups.length} | Page ${page + 1} of ${pageCount}`));
    groups.slice(page * perPage, (page + 1) * perPage).forEach((g, index) => {
      const top = 760 - index * 100;
      content.push(pdfText(42, top, 11, `KYA ${g.groupNumber} - ${g.groupName}`));
      content.push(pdfText(42, top - 16, 8, `District: ${g.district} | Country: ${g.country} | Status: ${g.status}`));
      content.push(pdfText(42, top - 30, 8, `Admin: ${g.adminName ?? '-'} | Registered: ${String(g.registeredAt ?? '-').slice(0, 10)}`));
      if (g.lastSync === null) {
        content.push(pdfText(42, top - 44, 8, 'Not synchronised yet: no member or money totals in the cloud.'));
      } else {
        content.push(pdfText(42, top - 44, 8, `Members: ${g.registeredMembers} registered, ${g.activeMembers} active | Last sync (UTC): ${g.lastSync}`));
        content.push(pdfText(42, top - 58, 8, `Savings: ${g.savings} | Loans: ${g.loans} | Loan fund: ${g.loanFund}`));
        content.push(pdfText(42, top - 72, 8, `Insurance: ${g.insurance} | Fines: ${g.fines}`));
      }
      content.push('0.35 w 42 ' + (top - 82) + ' m 553 ' + (top - 82) + ' l S\n');
    });
    pages.push(content);
  }
  return new Response(buildWatermarkedPdf(pages, generatedAt) as unknown as BodyInit, {
    status: 200,
    headers: {
      'content-type': 'application/pdf',
      'content-disposition': 'attachment; filename="ebadsave-all-groups.pdf"',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

async function supportAdminExport(request: Request, env: SupervisorEnv): Promise<Response> {
  if (!(await requireSupportAdmin(request, env))) return reply({ error: 'support_unauthorized', message: 'Sign in with the App Owner / Support PIN.' }, 401);
  const body = await readBody(request);
  const groupId = typeof body?.groupId === 'string' ? body.groupId : '';
  const type = body?.type === 'raw' ? 'raw' : body?.type === 'aggregated' ? 'aggregated' : '';
  if (!/^kya-\d{4}$/i.test(groupId) || !type) return reply({ error: 'invalid_export_request' }, 400);

  const group = await env.DB.prepare(
    `SELECT group_number AS groupNumber, group_name AS groupName, district, country FROM production_group_registry WHERE LOWER(group_id) = LOWER(?) LIMIT 1`,
  ).bind(groupId).first<{ groupNumber: number; groupName: string; district: string; country: string }>();
  if (!group) return reply({ error: 'group_not_found' }, 404);

  const summary = await loadSummary(env, groupId);
  const transaction = await env.DB.prepare(
    `SELECT MAX(transaction_date) AS lastMeetingDate FROM passbook_transactions WHERE group_id = ?`,
  ).bind(groupId).first<{ lastMeetingDate: string | null }>();
  const snapshot = parseSnapshot((await loadSnapshotRow(env, groupId))?.data);
  const phoneMap = snapshot?.memberPhones ?? {};
  const now = new Date();
  const localDateParts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Kampala', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const datePart = (type: string) => localDateParts.find((part) => part.type === type)?.value ?? '';
  const today = `${datePart('year')}-${datePart('month')}-${datePart('day')}`;
  // RAW lists EVERY active member: synced passbook accounts plus the roster uploaded
  // during Remote Passbook Synchronisation (members without a PIN / cloud account yet).
  type RawRow = { memberNumber: string; name: string; savings: number; loan: number; dueDate: string | null };
  const accountRows = await env.DB.prepare(
    `SELECT member_number AS memberNumber, member_name AS name, total_savings_ugx AS savings,
            loan_balance_ugx AS loan, loan_due_date AS dueDate
     FROM passbook_accounts WHERE group_id = ? LIMIT 2000`,
  ).bind(groupId).all<RawRow>();
  let rosterRows: RawRow[] = [];
  try {
    const roster = await env.DB.prepare(
      `SELECT member_number AS memberNumber, member_name AS name, total_savings_ugx AS savings,
              loan_balance_ugx AS loan, loan_due_date AS dueDate
       FROM group_member_roster WHERE group_id = ? LIMIT 2000`,
    ).bind(groupId).all<RawRow>();
    rosterRows = roster.results ?? [];
  } catch {
    rosterRows = []; // migration 0011 not applied yet
  }
  const memberKey = (value: string) => String(value ?? '').replace(/\s/g, '').toUpperCase();
  const merged = new Map<string, { row: RawRow; synced: boolean }>();
  rosterRows.forEach((row) => merged.set(memberKey(row.memberNumber), { row, synced: false }));
  (accountRows.results ?? []).forEach((row) => {
    const key = memberKey(row.memberNumber);
    // An old cloud account of a member who is no longer active must not be listed.
    if (rosterRows.length === 0 || merged.has(key)) merged.set(key, { row, synced: true });
  });
  const rawMembers = Array.from(merged.entries())
    .map(([key, { row, synced }]) => {
      const due = row.dueDate ? String(row.dueDate).slice(0, 10) : '';
      const loan = Number(row.loan) || 0;
      const overdueDays = due && due < today && loan > 0
        ? Math.floor((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${due}T00:00:00Z`)) / 86400000)
        : 0;
      return {
        memberNumber: key,
        name: row.name,
        savings: Number(row.savings) || 0,
        loan,
        dueDate: due || '-',
        overdueDays,
        status: synced ? 'Synced' : 'Not Synced Yet',
        phone: (phoneMap as Record<string, string> | undefined)?.[key] ?? '',
      };
    })
    .sort((x, y) => x.name.localeCompare(y.name, undefined, { sensitivity: 'base' }));

  // RAW must equal AGGREGATED: never export a RAW file that disagrees with Total Members.
  // RAW lists active members only, so Total Members is the ACTIVE count.
  const expectedMembers = Number(summary?.activeMembers ?? 0);
  if (type === 'raw' && expectedMembers > 0 && rawMembers.length !== expectedMembers) {
    return reply({
      error: 'raw_aggregated_mismatch',
      message: `Warning: RAW lists ${rawMembers.length} members but AGGREGATED Total Members is ${expectedMembers}. Ask the Chairman to run Remote Passbook Synchronisation again, then retry. File not exported.`,
    }, 409);
  }
  const overdueMembers = rawMembers.filter((row) => row.overdueDays > 0 && row.loan > 0);
  const totalOverdueAmount = overdueMembers.reduce((sum, row) => sum + row.loan, 0);
  const generatedAt = `${new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Kampala', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(now)} EAT`;
  const pages: string[][] = [];

  if (type === 'raw') {
    const rowsPerPage = 27;
    const pageCount = Math.max(1, Math.ceil(rawMembers.length / rowsPerPage));
    for (let page = 0; page < pageCount; page++) {
      const content: string[] = [];
      content.push(pdfText(42, 805, 16, `EBADSAVE - RAW DATA - KYA ${group.groupNumber}`));
      content.push(pdfText(42, 787, 9, `${group.groupName} | ${group.district}, ${group.country}`));
      content.push(pdfText(42, 765, 9, 'Member-by-member analysis data'));
      content.push(pdfText(42, 740, 8, 'Member No.'));
      content.push(pdfText(100, 740, 8, 'Name'));
      content.push(pdfText(170, 740, 8, 'Savings'));
      content.push(pdfText(230, 740, 8, 'Loan'));
      content.push(pdfText(285, 740, 8, 'Due Date'));
      content.push(pdfText(340, 740, 8, 'Overdue Days'));
      content.push(pdfText(400, 740, 8, 'Status'));
      content.push(pdfText(480, 740, 8, 'Phone'));
      content.push('0.55 w 42 732 m 553 732 l S\n');
      const chunk = rawMembers.slice(page * rowsPerPage, (page + 1) * rowsPerPage);
      chunk.forEach((row, index) => {
        const y = 714 - index * 24;
        content.push(pdfText(42, y, 7, row.memberNumber));
        content.push(pdfText(100, y, 7, pdfClip(row.name, 17)));
        content.push(pdfText(170, y, 7, row.savings));
        content.push(pdfText(230, y, 7, row.loan));
        content.push(pdfText(285, y, 7, row.dueDate));
        content.push(pdfText(345, y, 7, row.overdueDays));
        content.push(pdfText(400, y, 7, row.status));
        content.push(pdfText(480, y, 7, row.phone));
      });
      content.push(pdfText(42, 48, 8, `Members listed: ${rawMembers.length} | Page ${page + 1} of ${pageCount}`));
      pages.push(content);
    }
  } else {
    const content: string[] = [];
    content.push(pdfText(42, 805, 16, `EBADSAVE - AGGREGATED DATA - KYA ${group.groupNumber}`));
    content.push(pdfText(42, 787, 9, `${group.groupName} | ${group.district}, ${group.country}`));
    const metrics: Array<[string, unknown]> = [
      ['Total Members', summary?.activeMembers ?? rawMembers.length],
      ['Total Savings', summary?.totalSavingsUgx ?? 0],
      ['Total Loans', summary?.outstandingLoansUgx ?? rawMembers.reduce((sum, row) => sum + row.loan, 0)],
      ['Loans Overdue Count', overdueMembers.length],
      ['Total Overdue Amount', totalOverdueAmount],
      ['Last Meeting Date', transaction?.lastMeetingDate ?? 'Not available'],
    ];
    metrics.forEach(([label, value], index) => {
      const y = 735 - index * 48;
      content.push(pdfText(55, y, 11, label));
      content.push(pdfText(330, y, 11, value));
      content.push('0.35 w 50 ' + (y - 14) + ' m 545 ' + (y - 14) + ' l S\n');
    });
    content.push(pdfText(55, 390, 8, 'This report contains group totals only. No member names or phone numbers are included.'));
    pages.push(content);
  }

  const pdf = buildWatermarkedPdf(pages, generatedAt);
  const filename = `ebadsave-${type}-KYA-${group.groupNumber}-${today}.pdf`;
  return new Response(pdf as unknown as BodyInit, {
    status: 200,
    headers: {
      'content-type': 'application/pdf',
      'content-disposition': `attachment; filename="${filename}"`,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

const SUPPORT_ADMIN_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ebadsave App Admin / Support</title><style>
*{box-sizing:border-box}body{font-family:system-ui,sans-serif;margin:0;background:#f1f5f9;color:#0f172a}header{background:#166534;color:#fff;padding:18px}main{max-width:900px;margin:24px auto;padding:0 14px}.card{background:#fff;border:1px solid #e2e8f0;border-radius:14px;padding:18px;margin-bottom:14px}h1{font-size:20px;margin:0}h2{font-size:17px;margin:0 0 12px}input,select,button{font:inherit;padding:12px;border-radius:9px;border:1px solid #cbd5e1;width:100%;margin:6px 0}button{background:#16a34a;color:white;border:0;font-weight:700;cursor:pointer}button:disabled{opacity:.5}.group{border-top:1px solid #e2e8f0;padding:12px 0}.muted{color:#64748b;font-size:13px}.error{color:#b91c1c}.hidden{display:none}.row{display:grid;grid-template-columns:1fr 1fr;gap:10px}@media(max-width:600px){.row{grid-template-columns:1fr}}
</style></head><body><header><h1>EBADSAVE — App Admin / Support</h1></header><main><section id="login" class="card"><h2>Support PIN</h2><p class="muted">Restricted to the App Owner and authorised Ebadsave Support staff.</p><input id="pin" type="password" inputmode="numeric" autocomplete="current-password" maxlength="6" placeholder="Enter 6-digit Admin PIN"><button id="signIn">Sign in</button><p id="loginError" class="error"></p></section><section id="console" class="hidden"><div class="card"><h2>All registered groups</h2><p class="muted">Choose an export type for a group before downloading. Exports are watermarked and timestamped. Raw phone numbers appear only where the group has shared them with Ebadsave Cloud.</p><button id="allGroups">Download ALL groups with details (PDF)</button><button id="refresh">Refresh groups</button><div id="groups"></div></div></section></main><script>
(function(){let token='';const $=id=>document.getElementById(id);async function api(path,options){const response=await fetch(path,Object.assign({headers:Object.assign({'content-type':'application/json','authorization':'Bearer '+token},options&&options.headers||{})},options||{}));if(!response.ok){let message='Request failed';try{message=(await response.json()).message||message}catch(e){}throw new Error(message)}return response}
let idleTimer=0;function logout(){token='';$('console').classList.add('hidden');$('login').classList.remove('hidden');$('pin').value='';$('loginError').textContent='Session expired. Sign in again.';}function touch(){if(!token)return;clearTimeout(idleTimer);idleTimer=setTimeout(logout,10*60*1000)}['click','keydown','touchstart','scroll'].forEach(name=>document.addEventListener(name,touch,{passive:true}));$('signIn').onclick=async()=>{ $('loginError').textContent='';try{const r=await fetch('/v1/support/admin/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({pin:$('pin').value})});const data=await r.json();if(!r.ok)throw new Error(data.message||'Sign in failed');token=data.accessToken;$('login').classList.add('hidden');$('console').classList.remove('hidden');touch();loadGroups()}catch(e){$('loginError').textContent=e.message}};
async function loadGroups(){const box=$('groups');box.textContent='Loading groups…';try{const r=await api('/v1/support/admin/groups');const data=await r.json();box.innerHTML='';(data.groups||[]).forEach(g=>{const item=document.createElement('div');item.className='group';const title=document.createElement('strong');title.textContent='KYA '+g.groupNumber+' — '+g.groupName;const detail=document.createElement('p');detail.className='muted';detail.textContent=[g.district,g.country,g.status,'Members: '+g.totalMembers].join(' · ');const row=document.createElement('div');row.className='row';const select=document.createElement('select');select.innerHTML='<option value="raw">A) RAW DATA — member rows</option><option value="aggregated">B) AGGREGATED DATA — group summary only</option>';const button=document.createElement('button');button.textContent='Download PDF';button.onclick=()=>download(g.groupId,select.value,button);row.append(select,button);item.append(title,detail,row);box.append(item)})}catch(e){box.textContent=e.message}}
async function download(groupId,type,button){button.disabled=true;button.textContent='Preparing…';try{const r=await api('/v1/support/admin/export',{method:'POST',body:JSON.stringify({groupId,type})});const blob=await r.blob();const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download='ebadsave-'+type+'-export.pdf';document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),30000)}catch(e){alert(e.message)}finally{button.disabled=false;button.textContent='Download PDF'}}$('refresh').onclick=loadGroups;$('allGroups').onclick=async()=>{const b=$('allGroups');b.disabled=true;try{const r=await api('/v1/support/admin/groups-export');const url=URL.createObjectURL(await r.blob());const a=document.createElement('a');a.href=url;a.download='ebadsave-all-groups.pdf';document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),30000)}catch(e){alert(e.message)}finally{b.disabled=false}};})();
</script></body></html>`;

/* --------------------------------------------------------- supervisor web page */

const PAGE_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Ebadsave Supervisor</title>
<style>
body{font-family:system-ui,sans-serif;margin:0;background:#f8fafc;color:#0f172a}
header{background:#16a34a;color:#fff;padding:16px}h1{margin:0;font-size:20px}
main{padding:16px;max-width:760px;margin:auto}
.card{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:14px;margin-bottom:12px}
.row{display:flex;justify-content:space-between;padding:6px 0;border-bottom:1px solid #f1f5f9}
.row:last-child{border:0}.lbl{color:#475569}.val{font-weight:700}
button{background:#16a34a;color:#fff;border:0;border-radius:8px;padding:10px 14px;font-size:15px}
textarea{width:100%;box-sizing:border-box;min-height:70px;border:1px solid #cbd5e1;border-radius:8px;padding:8px}
.err{color:#b91c1c;font-weight:700}.small{color:#64748b;font-size:12px}
.mem{padding:8px 8px;border-bottom:1px solid #f1f5f9;cursor:pointer;border-left:4px solid transparent}
.memtop{display:flex;justify-content:space-between;align-items:flex-start;gap:8px}
.badge{display:inline-block;font-size:11px;font-weight:700;border-radius:999px;padding:2px 8px;white-space:nowrap;margin-right:4px}
.legend{margin:4px 0 8px}
.val.st-over,.badge.st-over{color:#b91c1c}.val.st-due,.badge.st-due{color:#a16207}
.badge.st-over{background:#fee2e2}.badge.st-due{background:#fef9c3}.badge.st-run{background:#dcfce7;color:#15803d}.badge.st-none{background:#f1f5f9;color:#475569}
.small.od{color:#b91c1c;font-weight:700}.mem.st-over-row{border-left-color:#dc2626;background:#fef2f2}.mem.st-due-row{border-left-color:#eab308;background:#fefce8}.mem.st-run-row{border-left-color:#16a34a}
</style></head><body>
<header><h1>Ebadsave Supervisor View</h1><div class="small" style="color:#dcfce7">View only</div></header>
<main id="app"><div class="card">Loading…</div></main>
<script>
(function(){
var app=document.getElementById('app');
var code=location.pathname.replace(/^\\/supervisor\\//,'');var bearer=null;var pin=null;
function el(t,c,x){var e=document.createElement(t);if(c)e.className=c;if(x!==undefined)e.textContent=x;return e;}
function money(n){return n===null||n===undefined?'-':Number(n).toLocaleString()+' UGX';}
function num(n,s){return n===null||n===undefined?'-':String(n)+(s||'');}
function fd(v){if(!v)return '-';var m=/^(\\d{4})-(\\d{2})-(\\d{2})(?:[ T](\\d{2}):(\\d{2}))?/.exec(String(v));if(!m)return String(v);return m[3]+'/'+m[2]+'/'+m[1]+(m[4]?' '+m[4]+':'+m[5]:'');}
function label(t){var s=String(t||'').replace(/_/g,' ').trim();return s.charAt(0).toUpperCase()+s.slice(1);}
function api(path,opt){opt=opt||{};var h=bearer?{'authorization':'Bearer '+bearer}:{'x-supervisor-link':code,'x-supervisor-pin':pin||''};
 opt.headers=Object.assign(h,opt.headers||{});
 return fetch(path,opt).then(function(r){return r.json().then(function(j){return {s:r.status,j:j};});});}
function row(card,l,v,cls){var r=el('div','row');r.appendChild(el('span','lbl',l));r.appendChild(el('span','val'+(cls?' '+cls:''),v));card.appendChild(r);}
function fail(m){app.textContent='';var c=el('div','card');c.appendChild(el('div','err',m));app.appendChild(c);}
var INPUT='width:100%;box-sizing:border-box;padding:10px;margin:6px 0;border:1px solid #cbd5e1;border-radius:8px;font-size:16px';
function showPin(msg){app.textContent='';var c=el('div','card');c.appendChild(el('h2','','Enter your PIN'));
 c.appendChild(el('div','small','The Chairman gave you a 4-digit PIN for this link.'));
 var n=el('input');n.type='password';n.setAttribute('inputmode','numeric');n.maxLength=4;n.placeholder='4-digit PIN';n.style.cssText=INPUT;
 var b=el('button','','Open');var m=el('div','err',msg||'');
 function go(){m.textContent='';if(!/^\\d{4}$/.test(n.value)){m.textContent='Enter the 4-digit PIN.';return;}pin=n.value;start();}
 b.onclick=go;n.onkeydown=function(e){if(e.key==='Enter')go();};
 c.appendChild(n);c.appendChild(b);c.appendChild(m);app.appendChild(c);n.focus();}
function showLogin(){app.textContent='';var c=el('div','card');c.appendChild(el('h2','','Supervisor sign in'));
 var p=el('input');p.type='tel';p.placeholder='Phone number';p.style.cssText=INPUT;
 var n=el('input');n.type='password';n.setAttribute('inputmode','numeric');n.maxLength=4;n.placeholder='4-digit PIN';n.style.cssText=INPUT;
 var b=el('button','','Sign in');var m=el('div','err');
 b.onclick=function(){m.textContent='';
  fetch('/v1/supervisor/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({phone:p.value,pin:n.value})})
   .then(function(r){return r.json();}).then(function(j){
    if(!j.ok){m.textContent=j.message||'Phone number or PIN is not correct.';return;}
    if(String(j.groupNumber)!==code){m.textContent='This login is for a different group.';return;}
    bearer=j.accessToken;start();
   }).catch(function(){m.textContent='Could not reach Ebadsave. Check your internet connection.';});};
 c.appendChild(p);c.appendChild(n);c.appendChild(b);c.appendChild(m);app.appendChild(c);}
var STATUS={overdue:['Overdue','st-over'],due:['Due soon','st-due'],running:['Running','st-run'],none:['No loan','st-none']};
function start(){api('/v1/supervisor/view').then(function(res){
 if(!res.j.ok){
  var e=res.j.error;
  if(!bearer&&(e==='pin_required'||e==='wrong_pin'||e==='link_locked')){pin=null;showPin(e==='pin_required'?'':res.j.message);return;}
  fail(res.j.message||'Could not open this page.');return;}
 var d=res.j.aggregated;app.textContent='';
 var c=el('div','card');c.appendChild(el('h2','',d.groupName+' (KYA '+d.groupNumber+')'));
 row(c,'Active members',num(d.activeMembers));
 row(c,'Total group savings',money(d.totalGroupSavingsUgx));
 row(c,'Total loans outstanding',money(d.totalLoansOutstandingUgx));
 row(c,'Repayments this month',money(d.totalRepaymentsThisMonthUgx));
 row(c,'Total group funds',money(d.totalMoneyInBooksUgx));
 row(c,'Cash in box',money(d.cashInBoxUgx));
 row(c,'Meeting attendance',num(d.meetingAttendancePercent,'%'));
 row(c,'Loans due (next 30 days)',num(d.loansDueCount),'st-due');
 row(c,'Loans overdue',num(d.loansOverdueCount),'st-over');
 c.appendChild(el('div','small','Group figures updated: '+fd(d.groupFiguresUpdatedAt)));
 app.appendChild(c);
 if(res.j.members){
  var m=el('div','card');m.appendChild(el('h3','','Members (tap for passbook)'));
  var lg=el('div','small legend');
  [['overdue'],['due'],['running']].forEach(function(k){var s=el('span','badge '+STATUS[k[0]][1],STATUS[k[0]][0]);lg.appendChild(s);});
  m.appendChild(lg);
  res.j.members.forEach(function(x){
   var st=STATUS[x.loanStatus]||STATUS.none;
   var r=el('div','mem '+st[1]+'-row');
   var t=x.memberName+' - '+x.memberNumber+(x.phone?' - '+x.phone:'');
   var top=el('div','memtop');top.appendChild(el('div','val',t));top.appendChild(el('span','badge '+st[1],st[0]));r.appendChild(top);
   r.appendChild(el('div',x.loanStatus==='overdue'?'small od':'small','Savings '+money(x.savingsUgx)+' | Loan '+money(x.loanBalanceUgx)+(x.loanBalanceUgx>0?' | '+(x.loanStatus==='overdue'?'OVERDUE ':'Due ')+fd(x.loanDueDate):'')));
   var box=el('div','small');r.appendChild(box);
   r.onclick=function(){
    if(x.hasPassbook===false){box.textContent='Passbook not synced yet.';return;}
    box.textContent='Loading…';
    api('/v1/supervisor/passbook?member='+encodeURIComponent(x.memberNumber)).then(function(p){
     box.textContent='';
     if(!p.j.ok){box.textContent=p.j.message||'Not available';return;}
     p.j.passbook.transactions.slice(0,50).forEach(function(tx){
      box.appendChild(el('div','',fd(String(tx.transactionDate).slice(0,10))+' '+label(tx.transactionType)+' '+money(tx.amountUgx)));});
    });};
   m.appendChild(r);});
  app.appendChild(m);}
 var a=el('div','card');a.appendChild(el('h3','','Advise Chairman'));
 var ta=el('textarea');ta.maxLength=1000;ta.placeholder='Advise Chairman: ...';a.appendChild(ta);
 var b=el('button','','Send advice');var st=el('div','small');
 b.onclick=function(){if(!ta.value.trim())return;
  api('/v1/supervisor/advice',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({note:ta.value})})
   .then(function(r){st.textContent=r.j.ok?'Sent to the Chairman.':(r.j.message||'Not sent');if(r.j.ok)ta.value='';});};
 a.appendChild(b);a.appendChild(st);app.appendChild(a);
}).catch(function(){fail('Could not reach Ebadsave. Check your internet connection.');});}
if(/^\\d{4}$/.test(code))showLogin();else showPin();
})();
</script></body></html>`;

function supervisorPage(method = 'GET'): Response {
  return new Response(method === 'HEAD' ? null : PAGE_HTML, {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      // Always open in the browser, never save as a file.
      'content-disposition': 'inline',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      // The link token is in the URL path, so it must never leak to other sites.
      'content-security-policy':
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'",
    },
  });
}

/* ------------------------------------------------------------------- routers */

/** Routes that do not use the group JWT. Returns null when the path is not ours. */
export async function handleSupervisorSupportPublic(
  request: Request,
  env: SupervisorEnv,
  url: URL,
): Promise<Response | null> {
  const path = url.pathname;
  const isOurs =
    path === '/supervisor' ||
    path === '/support-admin' ||
    path.startsWith('/supervisor/') ||
    (path.startsWith('/v1/supervisor/') && !path.startsWith('/v1/supervisor/admin/')) ||
    (path.startsWith('/v1/support/admin/') && path !== '/v1/support/admin/log') ||
    (path.startsWith('/v1/support/') && !path.startsWith('/v1/support/admin/'));
  if (!isOurs) return null;

  // Any /supervisor or /supervisor/* page request must answer with the HTML page
  // (never JSON), otherwise phones offer it as a download.
  if (path === '/support-admin') {
    return new Response(request.method === 'HEAD' ? null : SUPPORT_ADMIN_HTML, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'" } });
  }
  if (path === '/supervisor' || path.startsWith('/supervisor/')) {
    return supervisorPage(request.method === 'HEAD' ? 'HEAD' : 'GET');
  }

  await ensureTables(env);

  if (path === '/v1/supervisor/login' && request.method === 'POST') return supervisorLogin(request, env);
  if (path === '/v1/supervisor/view' && request.method === 'GET') return supervisorView(request, env);
  if (path === '/v1/supervisor/passbook' && request.method === 'GET') return supervisorPassbook(request, env, url);
  if (path === '/v1/supervisor/advice' && request.method === 'POST') return supervisorAdvice(request, env);
  if (path === '/v1/support/admin/login' && request.method === 'POST') return supportAdminLogin(request, env);
  if (path === '/v1/support/admin/groups' && request.method === 'GET') return supportAdminGroups(request, env);
  if (path === '/v1/support/admin/groups-export' && request.method === 'GET') return supportAdminGroupsExport(request, env);
  if (path === '/v1/support/admin/export' && request.method === 'POST') return supportAdminExport(request, env);
  if (path === '/v1/support/view' && request.method === 'POST') return supportView(request, env);
  if (path === '/v1/support/report' && request.method === 'POST') return supportReport(request, env);
  return reply({ error: 'not_found' }, 404);
}

/** Chairman routes. Call only after the JWT has been verified. */
export async function handleSupervisorAdmin(
  request: Request,
  env: SupervisorEnv,
  url: URL,
  claims: AdminClaims,
): Promise<Response | null> {
  const path = url.pathname;
  if (!path.startsWith('/v1/supervisor/admin/') && !path.startsWith('/v1/support/admin/')) return null;
  if (claims.role !== 'admin') return reply({ error: 'admin_required' }, 403);

  await ensureTables(env);

  if (path === '/v1/supervisor/admin/config' && request.method === 'GET') return adminConfig(env, claims);
  if (path === '/v1/supervisor/admin/save' && request.method === 'POST') return adminSave(request, env, claims);
  if (path === '/v1/supervisor/admin/action' && request.method === 'POST') return adminAction(request, env, claims);
  if (path === '/v1/supervisor/admin/snapshot' && request.method === 'POST') return adminSnapshot(request, env, claims);
  if (path === '/v1/supervisor/admin/sms-log' && request.method === 'POST') return adminSmsLog(request, env, claims);
  if (path === '/v1/supervisor/admin/roster' && request.method === 'POST') return adminRoster(request, env, claims);
  return reply({ error: 'not_found' }, 404);
}
