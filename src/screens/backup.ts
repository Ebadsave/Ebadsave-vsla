import *  as FileSystem from 'expo-file-system/legacy';
import * as Crypto from 'expo-crypto';
import * as CryptoJS from 'crypto-js';
import {
  createGroupDatabaseBackup,
  restoreGroupDatabaseBackup,
} from '../database/database';
import { CLOUDFLARE_API_BASE_URL } from '../config/cloudflare';
import { pbkdf2Sha256 } from '../services/fastPbkdf2';
import {
  clearCloudflareSession,
  getCloudflareAccessToken,
  getCloudflareSessionGroupId,
  saveCloudflareSession,
} from '../services/cloudflareApi';

const REQUIRED_BACKUP_TABLES = [
  'groups', 'group_registration_attempts', 'members', 'deleted_member_numbers',
  'member_next_of_kin', 'next_of_kin_change_history', 'next_of_kin_benefits',
  'group_rules', 'vsla_setup_rules', 'group_meetings', 'member_credentials',
  'member_auth_attempts', 'member_transaction_signatures', 'app_access_sessions',
  'app_access_authorizers', 'meeting_attendance', 'meeting_closures',
  'financial_accounts', 'financial_collections', 'financial_collection_items',
  'financial_transactions', 'financial_transaction_reversals', 'receipts',
  'notification_queue', 'notification_delivery', 'meeting_audit_records',
  'sync_queue', 'member_passbook_records', 'member_statement_records',
  'loan_interest_charges',
] as const;

const CLOUD_BACKUP_VERSION = 1;
const PBKDF2_ITERATIONS = 120_000;

export type BackupProgress = (percent: number, label: string) => void;

// Reports the percentage, then waits a moment so the screen can draw it before the next heavy step.
async function report(onProgress: BackupProgress | undefined, percent: number, label: string): Promise<void> {
  if (!onProgress) return;
  onProgress(percent, label);
  await new Promise<void>((resolve) => setTimeout(resolve, 30));
}

// Maps one key step (0 to 1) onto its share of the whole bar.
function keyProgress(onProgress: BackupProgress | undefined, from: number, to: number, label: string) {
  return (fraction: number) => onProgress?.(Math.round(from + (to - from) * fraction), label);
}

export interface CloudBackupFileInfo {
  objectId: string;
  name: string;
  createdAt: string;
  backupCreatedAt: string;
  fileUrl: string;
  vaultId: string;
  bytes?: number;
}

interface BackupEnvelope {
  version: 1;
  created_at: string;
  tables: Record<string, unknown[]>;
  group_number?: string | number;
}

interface EncryptedCloudEnvelope {
  format: 'EBADSAVE_ENCRYPTED_CLOUD_BACKUP';
  version: 1;
  created_at: string;
  salt: string;
  iv: string;
  ciphertext: string;
  mac: string;
}

interface JwtPayload {
  sub?: string;
  groupId?: string;
  role?: string;
  exp?: number;
}

function getDocumentsDirectory(): string {
  const directory = FileSystem.documentDirectory || FileSystem.cacheDirectory;
  if (!directory) {
    throw new Error('Device storage is unavailable. The backup was not saved.');
  }
  return directory;
}

function makeTimestamp(): string {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function normalizeGroupNumber(input: string): string {
  const digits = String(input || '').replace(/\D/g, '');
  if (digits.length >= 4) {
    return `KYA${digits.slice(-4)}`;
  }
  return String(input || '').trim().toUpperCase();
}

function parseAndValidateBackup(contents: string): BackupEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    throw new Error('The backup is not valid JSON. No data was changed.');
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Invalid backup structure. No data was changed.');
  }

  const backup = parsed as Partial<BackupEnvelope>;
  if (
    backup.version !== 1 ||
    typeof backup.created_at !== 'string' ||
    !backup.tables ||
    typeof backup.tables !== 'object' ||
    Array.isArray(backup.tables)
  ) {
    throw new Error('This is not a supported Ebadsave VSLA backup. No data was changed.');
  }

  const missing = REQUIRED_BACKUP_TABLES.filter(
    (table) => !Array.isArray(backup.tables?.[table]),
  );
  if (missing.length) {
    throw new Error(
      `The backup is incomplete. Missing or invalid tables: ${missing.join(', ')}. No data was changed.`,
    );
  }

  return backup as BackupEnvelope;
}

function requirePassphrase(passphrase: string): string {
  const normalized = passphrase.trim();
  if (normalized.length < 12) {
    throw new Error('Use a cloud backup passphrase with at least 12 characters.');
  }
  return normalized;
}

function randomBytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function deriveEncryptionKey(
  passphrase: string,
  saltHex: string,
  onFraction?: (fraction: number) => void,
): Promise<CryptoJS.lib.WordArray> {
  return pbkdf2Sha256(passphrase, CryptoJS.enc.Hex.parse(saltHex), PBKDF2_ITERATIONS, onFraction);
}

function deriveAuthenticationKey(
  passphrase: string,
  saltHex: string,
  onFraction?: (fraction: number) => void,
): Promise<CryptoJS.lib.WordArray> {
  return pbkdf2Sha256(
    passphrase,
    CryptoJS.enc.Utf8.parse(`Ebadsave-HMAC:${saltHex}`),
    PBKDF2_ITERATIONS,
    onFraction,
  );
}

function authenticatedPayload(envelope: Omit<EncryptedCloudEnvelope, 'mac'>): string {
  return [
    envelope.format,
    envelope.version,
    envelope.created_at,
    envelope.salt,
    envelope.iv,
    envelope.ciphertext,
  ].join('|');
}

function constantTimeEquals(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

async function encryptBackupForCloud(
  contents: string,
  passphraseInput: string,
  onProgress?: BackupProgress,
): Promise<EncryptedCloudEnvelope> {
  const passphrase = requirePassphrase(passphraseInput);
  const salt = randomBytesToHex(await Crypto.getRandomBytesAsync(16));
  const iv = randomBytesToHex(await Crypto.getRandomBytesAsync(16));
  await report(onProgress, 5, 'Securing backup');
  const key = await deriveEncryptionKey(passphrase, salt, keyProgress(onProgress, 5, 40, 'Securing backup'));
  await report(onProgress, 40, 'Encrypting records');

  const encrypted = CryptoJS.AES.encrypt(contents, key, {
    iv: CryptoJS.enc.Hex.parse(iv),
    mode: CryptoJS.mode.CBC,
    padding: CryptoJS.pad.Pkcs7,
  });

  const backup = parseAndValidateBackup(contents);
  const unsignedEnvelope: Omit<EncryptedCloudEnvelope, 'mac'> = {
    format: 'EBADSAVE_ENCRYPTED_CLOUD_BACKUP',
    version: CLOUD_BACKUP_VERSION as 1,
    created_at: backup.created_at,
    salt,
    iv,
    ciphertext: encrypted.toString(),
  };

  await report(onProgress, 45, 'Sealing backup');
  return {
    ...unsignedEnvelope,
    mac: CryptoJS.HmacSHA256(
      authenticatedPayload(unsignedEnvelope),
      await deriveAuthenticationKey(passphrase, salt, keyProgress(onProgress, 45, 80, 'Sealing backup')),
    ).toString(CryptoJS.enc.Hex),
  };
}

function validateEncryptedEnvelope(
  value: unknown,
): asserts value is EncryptedCloudEnvelope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('The downloaded cloud backup is not a valid encrypted file.');
  }

  const envelope = value as Partial<EncryptedCloudEnvelope>;
  if (
    envelope.format !== 'EBADSAVE_ENCRYPTED_CLOUD_BACKUP' ||
    envelope.version !== CLOUD_BACKUP_VERSION
  ) {
    throw new Error('This is not a supported encrypted Ebadsave cloud backup.');
  }

  if (
    typeof envelope.created_at !== 'string' ||
    typeof envelope.salt !== 'string' ||
    !/^[0-9a-f]{32}$/i.test(envelope.salt) ||
    typeof envelope.iv !== 'string' ||
    !/^[0-9a-f]{32}$/i.test(envelope.iv) ||
    typeof envelope.ciphertext !== 'string' ||
    envelope.ciphertext.length === 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(envelope.ciphertext) ||
    envelope.ciphertext.length % 4 !== 0 ||
    typeof envelope.mac !== 'string' ||
    !/^[0-9a-f]{64}$/i.test(envelope.mac)
  ) {
    throw new Error(
      'The downloaded cloud backup is damaged or incomplete. Its encryption metadata is invalid.',
    );
  }

  // AES-CBC ciphertext must contain complete 16-byte blocks.
  const ciphertextBytes = CryptoJS.enc.Base64.parse(envelope.ciphertext).sigBytes;
  if (ciphertextBytes < 16 || ciphertextBytes % 16 !== 0) {
    throw new Error(
      'The downloaded cloud backup is damaged or incomplete. Its encrypted data has an invalid length.',
    );
  }
}

async function decryptCloudBackup(
  encryptedContents: string,
  passphraseInput: string,
  onProgress?: BackupProgress,
): Promise<string> {
  const passphrase = requirePassphrase(passphraseInput);
  let parsedEnvelope: unknown;

  try {
    parsedEnvelope = JSON.parse(encryptedContents);
  } catch {
    throw new Error(
      'The downloaded cloud backup is not valid JSON. The file may be damaged or incomplete.',
    );
  }

  validateEncryptedEnvelope(parsedEnvelope);
  const envelope = parsedEnvelope;

  const unsignedEnvelope: Omit<EncryptedCloudEnvelope, 'mac'> = {
    format: envelope.format,
    version: envelope.version,
    created_at: envelope.created_at,
    salt: envelope.salt,
    iv: envelope.iv,
    ciphertext: envelope.ciphertext,
  };

  const expectedMac = CryptoJS.HmacSHA256(
    authenticatedPayload(unsignedEnvelope),
    await deriveAuthenticationKey(passphrase, envelope.salt, keyProgress(onProgress, 10, 45, 'Checking passphrase')),
  ).toString(CryptoJS.enc.Hex);

  if (!constantTimeEquals(expectedMac.toLowerCase(), envelope.mac.toLowerCase())) {
    // Version 1 has no independent passphrase verifier. A failed MAC therefore
    // cannot conclusively distinguish a wrong passphrase from modified data.
    throw new Error(
      'Backup verification failed. The passphrase may be incorrect, or the cloud backup may have been altered.',
    );
  }

  await report(onProgress, 45, 'Unlocking backup');
  let plaintext = '';
  try {
    plaintext = CryptoJS.AES.decrypt(
      envelope.ciphertext,
      await deriveEncryptionKey(passphrase, envelope.salt, keyProgress(onProgress, 45, 80, 'Unlocking backup')),
      {
        iv: CryptoJS.enc.Hex.parse(envelope.iv),
        mode: CryptoJS.mode.CBC,
        padding: CryptoJS.pad.Pkcs7,
      },
    ).toString(CryptoJS.enc.Utf8);
  } catch {
    throw new Error(
      'The backup passed its authentication check but could not be decoded. The encrypted file may be damaged.',
    );
  }

  if (!plaintext) {
    throw new Error(
      'The backup passed its authentication check but contains no readable data.',
    );
  }

  parseAndValidateBackup(plaintext);
  return plaintext;
}

function decodeJwtPayload(token: string): JwtPayload {
  try {
    const payloadPart = token.split('.')[1];
    if (!payloadPart) throw new Error('Missing token payload');
    const normalized = payloadPart.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    const decoded = globalThis.atob(padded);
    return JSON.parse(decodeURIComponent(
      Array.from(decoded, (character) =>
        `%${character.charCodeAt(0).toString(16).padStart(2, '0')}`,
      ).join(''),
    )) as JwtPayload;
  } catch {
    throw new Error('The cloud returned an unreadable login token.');
  }
}

async function cloudflareBinaryRequest(
  path: string,
  method: 'GET' | 'POST',
  body?: Uint8Array,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  const token = await getCloudflareAccessToken();
  if (!token) throw new Error('Sign in to the cloud before performing this operation.');

  const response = await fetch(`${CLOUDFLARE_API_BASE_URL}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...extraHeaders,
    },
    body: body ? (body as any) : undefined,
  });

  if (response.status === 401) {
    // The saved sign-in is no longer accepted (it lasts 7 days). Remove it so
    // the app asks the administrator to sign in again.
    await clearCloudflareSession();
    throw new Error(
      'Your cloud sign-in has expired. Sign in again as group administrator, then retry. Nothing on this phone was changed.',
    );
  }

  if (!response.ok) {
    let message = `Cloud request failed (${response.status}).`;
    try {
      const payload = await response.json() as { error?: string; message?: string };
      if (payload.message) message = payload.message;
      else if (payload.error) message = payload.error;
    } catch {
      // Keep the HTTP status message when the response is not JSON.
    }
    throw new Error(message);
  }
  return response;
}

// The key that opens this group's cloud backups, worked out from the passphrase and
// group number, so no administrator sign-in is needed.
const accessKeys = new Map<string, string>();

async function openBackupHeaders(passphraseInput: string, groupNumber: string): Promise<Record<string, string>> {
  const passphrase = requirePassphrase(passphraseInput);
  const cacheKey = `${groupNumber}|${passphrase}`;
  let accessKey = accessKeys.get(cacheKey);
  if (!accessKey) {
    const derived = await pbkdf2Sha256(
      passphrase,
      CryptoJS.enc.Utf8.parse(`Ebadsave-backup-access:${groupNumber}`),
      PBKDF2_ITERATIONS,
    );
    accessKey = derived.toString(CryptoJS.enc.Hex);
    accessKeys.set(cacheKey, accessKey);
  }
  return { 'x-group-number': groupNumber, 'x-backup-key': accessKey };
}

async function openBackupRequest(
  path: string,
  method: 'GET' | 'POST',
  headers: Record<string, string>,
  body?: Uint8Array,
): Promise<Response> {
  const response = await fetch(`${CLOUDFLARE_API_BASE_URL}/v1/open-backups${path}`, {
    method,
    headers,
    body: body ? (body as any) : undefined,
  });
  if (!response.ok) {
    throw new Error(
      response.status === 401
        ? 'The cloud has not been updated for backup without sign-in yet. Redeploy the Cloudflare Worker.'
        : `Cloud request failed (${response.status}).`,
    );
  }
  return response;
}

function utf8ToBytes(value: string): Uint8Array {
  const wordArray = CryptoJS.enc.Utf8.parse(value);
  const bytes = new Uint8Array(wordArray.sigBytes);
  for (let index = 0; index < wordArray.sigBytes; index += 1) {
    bytes[index] = (wordArray.words[index >>> 2] >>> (24 - (index % 4) * 8)) & 0xff;
  }
  return bytes;
}

async function assertCloudflareGroupMatches(groupNumber: string): Promise<string> {
  const cloudGroupId = await getCloudflareSessionGroupId();
  if (!cloudGroupId) throw new Error('Cloud group session is missing. Sign in again.');
  const match = cloudGroupId.match(/(\d{4})$/);
  if (!match || match[1] !== groupNumber) {
    throw new Error('The signed-in cloud administrator does not belong to this group.');
  }
  return cloudGroupId;
}

function bytesToUtf8(bytes: Uint8Array): string {
  try {
    const words: number[] = [];
    for (let index = 0; index < bytes.length; index += 1) {
      words[index >>> 2] = (words[index >>> 2] || 0) |
        (bytes[index] << (24 - (index % 4) * 8));
    }
    return CryptoJS.enc.Utf8.stringify(
      CryptoJS.lib.WordArray.create(words, bytes.length),
    );
  } catch {
    throw new Error(
      'The downloaded cloud backup is not valid UTF-8. The file may be damaged or incomplete.',
    );
  }
}

export async function signInCloudflareBackupAdmin(
  memberName: string,
  memberNumber: string,
  pin: string,
): Promise<void> {
  const normalizedName = memberName.trim().replace(/\s+/g, ' ');
  const normalizedMemberNumber = memberNumber.trim().toUpperCase().replace(/\s+/g, '');

  if (!normalizedName) {
    throw new Error('Enter the administrator full name.');
  }
  if (!/^KYA\d{7}$/.test(normalizedMemberNumber)) {
    throw new Error('Enter a valid administrator member number, for example KYA2010001.');
  }
  if (!/^\d{6,12}$/.test(pin)) {
    throw new Error('Administrator PIN must contain 6–12 digits.');
  }

  const response = await fetch(`${CLOUDFLARE_API_BASE_URL}/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      memberName: normalizedName,
      memberNumber: normalizedMemberNumber,
      pin,
    }),
  });

  const payload = await response.json() as {
    accessToken?: string;
    error?: string;
    message?: string;
  };

  if (!response.ok || !payload.accessToken) {
    throw new Error(
      payload.message || payload.error || `Cloud sign-in failed (${response.status}).`,
    );
  }

  const claims = decodeJwtPayload(payload.accessToken);
  if (claims.role !== 'admin' || !claims.groupId) {
    throw new Error('This account is not authorized as a group administrator.');
  }

  await saveCloudflareSession(payload.accessToken, claims.groupId);
}

export async function signOutCloudflareBackupAdmin(): Promise<void> {
  const token = await getCloudflareAccessToken();
  if (token) {
    try {
      await fetch(`${CLOUDFLARE_API_BASE_URL}/v1/auth/logout`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });
    } finally {
      await clearCloudflareSession();
    }
  } else {
    await clearCloudflareSession();
  }
}

export async function exportGroupDatabaseBackup(groupId: number): Promise<{
  success: boolean;
  message: string;
  filePath?: string;
  fileName?: string;
  groupNumber?: string;
  error?: string;
}> {
  try {
    const json = await createGroupDatabaseBackup(groupId);
    const parsed = parseAndValidateBackup(json);
    if (!parsed.group_number) throw new Error('The group backup has no KYA group identity.');

    const groupNumber = String(parsed.group_number).replace(/^KYA\s*/i, '');
    const fileName = `ebadsave_group_${groupNumber}_${makeTimestamp()}.json`;
    const filePath = `${getDocumentsDirectory()}${fileName}`;

    await FileSystem.writeAsStringAsync(filePath, json, {
      encoding: FileSystem.EncodingType.UTF8,
    });

    const saved = await FileSystem.readAsStringAsync(filePath, {
      encoding: FileSystem.EncodingType.UTF8,
    });
    parseAndValidateBackup(saved);

    return {
      success: true,
      message: 'Group-only backup created and verified locally.',
      filePath,
      fileName,
      groupNumber: `KYA ${groupNumber}`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown group backup error.';
    return { success: false, message: 'Group backup failed.', error: message };
  }
}

export async function uploadGroupDatabaseBackupToCloud(
  groupId: number,
  passphrase: string,
  onProgress?: BackupProgress,
): Promise<{ success: boolean; message: string; error?: string }> {
  try {
    await report(onProgress, 1, 'Reading records');
    const json = await createGroupDatabaseBackup(groupId);
    const backup = parseAndValidateBackup(json);
    if (!backup.group_number) throw new Error('The group backup has no KYA group identity.');

    const groupNumber = String(backup.group_number).replace(/^KYA\s*/i, '');
    if (!/^\d{4}$/.test(groupNumber)) throw new Error('The group number in the backup is invalid.');

    const envelope = await encryptBackupForCloud(json, passphrase, onProgress);
    await report(onProgress, 80, 'Packing backup');
    const bytes = utf8ToBytes(JSON.stringify(envelope));

    await report(onProgress, 85, 'Backing up to cloud');
    const response = await openBackupRequest('', 'POST', {
      ...(await openBackupHeaders(passphrase, groupNumber)),
      'content-type': 'application/octet-stream',
    }, bytes);

    const result = await response.json() as { backupId?: string; bytes?: number };
    if (!result.backupId) throw new Error('The cloud did not confirm the backup upload.');
    if (typeof result.bytes === 'number' && result.bytes !== bytes.byteLength) {
      throw new Error(
        'The cloud confirmed an unexpected backup size. The uploaded backup may be incomplete.',
      );
    }

    await report(onProgress, 100, 'Backup complete');
    return {
      success: true,
      message: `Encrypted group backup uploaded and confirmed by the cloud (${result.bytes ?? bytes.length} bytes).`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown cloud backup error.';
    return { success: false, message: 'Cloud backup failed.', error: message };
  }
}

export async function listCloudGroupBackups(
  passphrase: string,
  groupNumberInput: string,
): Promise<{
  success: boolean;
  message: string;
  backups: CloudBackupFileInfo[];
  error?: string;
}> {
  try {
    const normalizedGroup = normalizeGroupNumber(groupNumberInput);
    if (!/^KYA\d{4}$/.test(normalizedGroup)) {
      throw new Error('Enter a valid group number, for example 2010 or KYA2010.');
    }

    const requestedGroupNumber = normalizedGroup.slice(3);
    type Listed = { backupId: string; bytes?: number; createdAt: string };
    const response = await openBackupRequest('', 'GET', await openBackupHeaders(passphrase, requestedGroupNumber));
    const found: Array<Listed & { objectId: string }> = (
      (await response.json() as { backups?: Listed[] }).backups ?? []
    ).map((item) => ({ ...item, objectId: `open:${item.backupId}` }));

    // Backups made earlier with an administrator sign-in are added when that
    // sign-in is still valid. Without it they are simply left out.
    try {
      await assertCloudflareGroupMatches(requestedGroupNumber);
      const earlier = await cloudflareBinaryRequest('/v1/backups', 'GET');
      const payload = await earlier.json() as { backups?: Listed[] };
      found.push(...(payload.backups ?? []).map((item) => ({
        ...item,
        // Stored as UTC without a zone.
        createdAt: item.createdAt.includes('T') ? item.createdAt : `${item.createdAt.replace(' ', 'T')}Z`,
        objectId: item.backupId,
      })));
    } catch {
      // No administrator session for this group.
    }
    found.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

    const backups = found.map((item) => ({
      objectId: item.objectId,
      name: `${normalizedGroup} — encrypted cloud backup`,
      createdAt: item.createdAt,
      backupCreatedAt: item.createdAt,
      fileUrl: '',
      vaultId: '',
      bytes: item.bytes,
    }));

    return {
      success: true,
      message: backups.length
        ? `${backups.length} cloud backup(s) found.`
        : 'No cloud backups found. Check the group number and passphrase.',
      backups,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown cloud list error.';
    return { success: false, message: 'Could not list cloud backups.', backups: [], error: message };
  }
}

export async function restoreCloudGroupDatabaseBackup(
  backup: CloudBackupFileInfo,
  passphrase: string,
  expectedGroupNumber: string,
  onProgress?: BackupProgress,
): Promise<{ success: boolean; message: string; error?: string }> {
  try {
    const normalizedGroup = normalizeGroupNumber(expectedGroupNumber);
    if (!/^KYA\d{4}$/.test(normalizedGroup)) {
      throw new Error('Enter a valid group number, for example 2010 or KYA2010.');
    }

    await report(onProgress, 1, 'Downloading backup');
    const response = backup.objectId.startsWith('open:')
      ? await openBackupRequest(
        `/${encodeURIComponent(backup.objectId.slice(5))}`,
        'GET',
        await openBackupHeaders(passphrase, normalizedGroup.slice(3)),
      )
      : await cloudflareBinaryRequest(`/v1/backups/${encodeURIComponent(backup.objectId)}`, 'GET');

    const encryptedBytes = new Uint8Array(await response.arrayBuffer());
    if (encryptedBytes.byteLength === 0) {
      throw new Error('The cloud returned an empty backup file. No data was changed.');
    }

    // The list endpoint records the original upload size. Compare it before
    // decoding so truncated or unexpectedly modified downloads are detected.
    if (
      typeof backup.bytes === 'number' &&
      backup.bytes > 0 &&
      encryptedBytes.byteLength !== backup.bytes
    ) {
      throw new Error(
        `The downloaded backup is incomplete: expected ${backup.bytes} bytes but received ${encryptedBytes.byteLength} bytes. No data was changed.`,
      );
    }

    await report(onProgress, 10, 'Checking passphrase');
    const encryptedContents = bytesToUtf8(encryptedBytes);
    const plaintext = await decryptCloudBackup(encryptedContents, passphrase, onProgress);
    await report(onProgress, 80, 'Checking records');
    const parsed = parseAndValidateBackup(plaintext);

    const actualGroup = normalizeGroupNumber(String(parsed.group_number ?? ''));
    const expectedGroupNumberOnly = normalizedGroup.slice(3);
    if (actualGroup !== normalizedGroup) {
      throw new Error('The downloaded backup belongs to a different group. No data was changed.');
    }

    await report(onProgress, 85, 'Writing records');
    await restoreGroupDatabaseBackup(plaintext, expectedGroupNumberOnly, (done, total) => {
      onProgress?.(85 + Math.floor((14 * done) / Math.max(1, total)), 'Writing records');
    });
    await report(onProgress, 100, 'Restore complete');
    return {
      success: true,
      message: `Group ${normalizedGroup} was restored and its backup integrity was verified.`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown cloud recovery error.';
    return { success: false, message: 'Group recovery failed.', error: message };
  }
}
