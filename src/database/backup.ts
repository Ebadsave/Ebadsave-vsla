import * as FileSystem from 'expo-file-system/legacy';
import * as MailComposer from 'expo-mail-composer';
import * as SecureStore from 'expo-secure-store';
import { getCloudflareAccessToken, getCloudflareSessionGroupId } from '../services/cloudflareApi';
import { uploadGroupDatabaseBackupToCloud } from '../screens/backup';
import {
  createDatabaseBackup,
  createGroupDatabaseBackup,
  getAllGroups,
  restoreDatabaseBackup as restoreDatabaseBackupJson,
} from './database';

const MAX_LOCAL_BACKUP_FILES = 2;

const REQUIRED_BACKUP_TABLES = [
  'groups',
  'group_registration_attempts',
  'members',
  'deleted_member_numbers',
  'member_next_of_kin',
  'next_of_kin_change_history',
  'next_of_kin_benefits',
  'group_rules',
  'vsla_setup_rules',
  'group_meetings',
  'member_credentials',
  'member_auth_attempts',
  'member_transaction_signatures',
  'app_access_sessions',
  'app_access_authorizers',
  'meeting_attendance',
  'meeting_closures',
  'financial_accounts',
  'financial_collections',
  'financial_collection_items',
  'financial_transactions',
  'financial_transaction_reversals',
  'receipts',
  'notification_queue',
  'notification_delivery',
  'meeting_audit_records',
  'sync_queue',
  'member_passbook_records',
  'member_statement_records',
  'loan_interest_charges',
] as const;

const AUTO_BACKUP_CONSENT_KEY = 'ebadsave_auto_cloud_backup_consent';
const AUTO_BACKUP_PASSPHRASE_KEY = 'ebadsave_auto_cloud_backup_passphrase';

export async function getAutomaticCloudBackupConsent(): Promise<boolean> {
  return (await SecureStore.getItemAsync(AUTO_BACKUP_CONSENT_KEY)) === 'true';
}

export async function setAutomaticCloudBackupConsent(
  consent: boolean,
): Promise<{ success: boolean; message: string }> {
  try {
    await SecureStore.setItemAsync(AUTO_BACKUP_CONSENT_KEY, consent ? 'true' : 'false');
    return { success: true, message: consent ? 'Automatic Cloudflare backup enabled.' : 'Automatic cloud backup disabled.' };
  } catch (error) {
    return { success: false, message: error instanceof Error ? error.message : 'Could not save backup consent.' };
  }
}

export async function saveAutomaticCloudBackupPassphrase(
  passphrase: string,
): Promise<void> {
  const value = passphrase.trim();
  if (value.length < 12) throw new Error('Cloud backup passphrase must contain at least 12 characters.');
  await SecureStore.setItemAsync(AUTO_BACKUP_PASSPHRASE_KEY, value);
}

export async function runAutomaticCloudBackup(_force = false): Promise<{
  success: boolean;
  skipped: boolean;
  message: string;
  error?: string;
}> {
  try {
    if (!(await getAutomaticCloudBackupConsent())) {
      return { success: true, skipped: true, message: 'Automatic cloud backup is disabled.' };
    }

    const [token, cloudGroupId, passphrase] = await Promise.all([
      getCloudflareAccessToken(),
      getCloudflareSessionGroupId(),
      SecureStore.getItemAsync(AUTO_BACKUP_PASSPHRASE_KEY),
    ]);
    if (!token) throw new Error('Cloudflare administrator session is missing. Sign in again.');
    if (!cloudGroupId) throw new Error('Cloudflare group identity is missing. Sign in again.');
    if (!passphrase || passphrase.length < 12) throw new Error('Automatic backup passphrase is missing. Enter it in Backup & Restore.');

    // The Worker group identity is expected to end in the group's four-digit KYA number.
    const match = cloudGroupId.match(/(\d{4})$/);
    if (!match) throw new Error('Cannot match the Cloudflare account to a local KYA group.');
    const groupNumber = match[1];
    const groups = await getAllGroups();
    const group = groups.find((item) => String(item.group_number).replace(/^KYA\s*/i, '').padStart(4, '0') === groupNumber);
    if (!group) throw new Error(`Local group KYA ${groupNumber} was not found. No backup was uploaded.`);

    const result = await uploadGroupDatabaseBackupToCloud(group.id, passphrase);
    if (!result.success) throw new Error(result.error || result.message || 'Cloudflare did not confirm the upload.');

    return { success: true, skipped: false, message: result.message };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown automatic backup error.';
    return { success: false, skipped: false, message: 'Automatic Cloudflare backup failed; it will be retried.', error: message };
  }
}

export interface BackupFileInfo {
  name: string;
  path: string;
  size: number;
  timestamp: string;
}

interface BackupEnvelope {
  version: 1;
  created_at: string;
  tables: Record<string, unknown[]>;
}

function getDocumentsDirectory(): string {
  const directory = FileSystem.documentDirectory || FileSystem.cacheDirectory;
  if (!directory) throw new Error('Device storage is unavailable. The backup was not saved.');
  return directory;
}

function makeTimestamp(): string {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function parseAndValidateBackup(contents: string): BackupEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    throw new Error('The selected backup is not valid JSON. No data was changed.');
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Invalid backup structure. No data was changed.');
  }

  const backup = parsed as Partial<BackupEnvelope>;
  if (
    backup.version !== 1 ||
    typeof backup.created_at !== 'string' ||
    !backup.tables ||
    typeof backup.tables !== 'object'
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

async function pruneLocalBackupFiles(keep = MAX_LOCAL_BACKUP_FILES): Promise<void> {
  const directory = getDocumentsDirectory();
  const names = await FileSystem.readDirectoryAsync(directory);
  const candidates = names.filter(
    (name) => name.startsWith('ebadsave_backup_') && name.endsWith('.json'),
  );

  const details = await Promise.all(
    candidates.map(async (name) => {
      const path = `${directory}${name}`;
      let createdAt = 0;
      try {
        const contents = await FileSystem.readAsStringAsync(path, {
          encoding: FileSystem.EncodingType.UTF8,
        });
        const parsed = JSON.parse(contents) as { created_at?: string };
        createdAt = parsed.created_at ? new Date(parsed.created_at).getTime() : 0;
      } catch {
        // Invalid/legacy files sort behind valid backups.
      }
      if (!Number.isFinite(createdAt)) createdAt = 0;
      return { name, path, createdAt };
    }),
  );

  details.sort((a, b) => b.createdAt - a.createdAt || b.name.localeCompare(a.name));
  for (const oldBackup of details.slice(Math.max(0, keep))) {
    await FileSystem.deleteAsync(oldBackup.path, { idempotent: true });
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
    const parsed = JSON.parse(json) as BackupEnvelope & {
      group_number?: string | number;
    };
    parseAndValidateBackup(json);
    if (!parsed.group_number) throw new Error('The group backup has no KYA group identity.');

    const fileName = `ebadsave_group_${String(parsed.group_number).replace(/^KYA\s*/i, '')}_${makeTimestamp()}.json`;
    const filePath = `${getDocumentsDirectory()}${fileName}`;
    await FileSystem.writeAsStringAsync(filePath, json, {
      encoding: FileSystem.EncodingType.UTF8,
    });

    const saved = await FileSystem.readAsStringAsync(filePath, {
      encoding: FileSystem.EncodingType.UTF8,
    });
    const verified = JSON.parse(saved) as { group_number?: string | number };
    parseAndValidateBackup(saved);

    if (
      String(verified.group_number ?? '').replace(/^KYA\s*/i, '') !==
      String(parsed.group_number).replace(/^KYA\s*/i, '')
    ) {
      throw new Error('The saved backup group identity did not verify.');
    }

    return {
      success: true,
      message: 'Group-only backup created and verified.',
      filePath,
      fileName,
      groupNumber: String(parsed.group_number),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown group backup error.';
    return { success: false, message: 'Group backup failed.', error: message };
  }
}

export async function exportDatabaseBackup(): Promise<{
  success: boolean;
  message: string;
  filePath?: string;
  fileName?: string;
  error?: string;
}> {
  try {
    const json = await createDatabaseBackup();
    parseAndValidateBackup(json);

    const now = new Date();
    const fileName = `ebadsave_backup_${makeTimestamp()}.json`;
    const filePath = `${getDocumentsDirectory()}${fileName}`;
    await FileSystem.writeAsStringAsync(filePath, json, {
      encoding: FileSystem.EncodingType.UTF8,
    });

    const info = await FileSystem.getInfoAsync(filePath);
    if (!info.exists || !('size' in info) || Number(info.size) <= 0) {
      throw new Error('The backup file could not be verified after saving.');
    }

    // FIXED: this block previously contained a stray "const".
    const savedContents = await FileSystem.readAsStringAsync(filePath, {
      encoding: FileSystem.EncodingType.UTF8,
    });
    parseAndValidateBackup(savedContents);
    await pruneLocalBackupFiles(MAX_LOCAL_BACKUP_FILES);

    return {
      success: true,
      message: `Verified local database backup created at ${now.toLocaleString()}. Only the two newest local backup files are retained.`,
      filePath,
      fileName,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown backup error.';
    return { success: false, message: 'Backup failed.', error: message };
  }
}

export async function emailBackupFile(
  filePath: string,
  fileName: string,
): Promise<{ success: boolean; message: string; error?: string }> {
  try {
    const available = await MailComposer.isAvailableAsync();
    if (!available) {
      return {
        success: false,
        message: 'Email is not available on this device.',
        error: 'EMAIL_NOT_AVAILABLE',
      };
    }

    const info = await FileSystem.getInfoAsync(filePath);
    if (!info.exists) {
      return {
        success: false,
        message: 'The backup file could not be found.',
        error: 'BACKUP_NOT_FOUND',
      };
    }

    const result = await MailComposer.composeAsync({
      subject: `Ebadsave VSLA Backup - ${new Date().toLocaleDateString()}`,
      body: `Please find attached your Ebadsave VSLA backup.\n\nFile: ${fileName}\nCreated: ${new Date().toLocaleString()}\n\nKeep this file safe. Restoring a backup replaces current records with the records in that backup.`,
      attachments: [filePath],
    });

    if (result.status === 'sent') return { success: true, message: 'Backup email sent.' };
    if (result.status === 'saved') return { success: true, message: 'Backup email saved as a draft.' };
    return { success: false, message: 'Email was not sent.', error: result.status };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown email error.';
    return { success: false, message: 'Could not email the backup.', error: message };
  }
}

export async function listBackupFiles(): Promise<BackupFileInfo[]> {
  try {
    const directory = getDocumentsDirectory();
    const names = await FileSystem.readDirectoryAsync(directory);
    const backups = names.filter(
      (name) => name.startsWith('ebadsave_backup_') && name.endsWith('.json'),
    );

    const details = await Promise.all(
      backups.map(async (name) => {
        const path = `${directory}${name}`;
        const info = await FileSystem.getInfoAsync(path);
        let timestamp = 'Unknown';
        try {
          const content = await FileSystem.readAsStringAsync(path, {
            encoding: FileSystem.EncodingType.UTF8,
          });
          const parsed = JSON.parse(content) as { created_at?: string };
          if (parsed.created_at) timestamp = new Date(parsed.created_at).toLocaleString();
        } catch {
          // Keep invalid files visible for identification/removal.
        }
        return {
          name,
          path,
          size: info.exists && 'size' in info ? Number(info.size) : 0,
          timestamp,
        };
      }),
    );

    return details.sort((a, b) => b.name.localeCompare(a.name));
  } catch {
    return [];
  }
}

export async function restoreDatabaseBackup(filePath: string): Promise<{
  success: boolean;
  message: string;
  tablesRestored?: number;
  error?: string;
}> {
  try {
    const info = await FileSystem.getInfoAsync(filePath);
    if (!info.exists) throw new Error('The selected backup file does not exist.');

    const contents = await FileSystem.readAsStringAsync(filePath, {
      encoding: FileSystem.EncodingType.UTF8,
    });
    if (!contents.trim()) {
      throw new Error('The selected backup file is empty. No data was changed.');
    }

    const validated = parseAndValidateBackup(contents);
    await restoreDatabaseBackupJson(JSON.stringify(validated));

    return {
      success: true,
      message: `Backup restored successfully (${REQUIRED_BACKUP_TABLES.length} required tables validated).`,
      tablesRestored: REQUIRED_BACKUP_TABLES.length,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown restore error.';
    return { success: false, message: 'Backup restore failed.', error: message };
  }
}

export async function deleteBackupFile(
  filePath: string,
): Promise<{ success: boolean; message: string; error?: string }> {
  try {
    const info = await FileSystem.getInfoAsync(filePath);
    if (!info.exists) return { success: false, message: 'Backup file not found.' };
    await FileSystem.deleteAsync(filePath, { idempotent: false });
    return { success: true, message: 'Backup file deleted.' };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown deletion error.';
    return { success: false, message: 'Could not delete backup file.', error: message };
  }
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return 'Unknown size';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
