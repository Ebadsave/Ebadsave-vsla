import AsyncStorage from '@react-native-async-storage/async-storage';

import { getAppDatabase, getVSLASetupRules } from '../database/database';

export type SupervisorAccessLevel = 'aggregated' | 'detailed';

/** Supervisor details the Chairman typed in Setup Rules / Settings. Kept on the phone. */
export type LocalSupervisorConfig = {
  enabled: boolean;
  fullName: string;
  phone: string;
  organisation: string;
  accessLevel: SupervisorAccessLevel;
  showPhones: boolean;
  /** Last status the phone knew (Allow / Block / Withdraw). Missing = allowed. */
  status?: 'active' | 'blocked' | 'withdrawn';
  /** Chairman's SMS switches. Missing = ON. Used offline, so they live on the phone. */
  sendMeetingSms?: boolean;
  sendAlertSms?: boolean;
};

export const EMPTY_SUPERVISOR_CONFIG: LocalSupervisorConfig = {
  enabled: false,
  fullName: '',
  phone: '',
  organisation: '',
  accessLevel: 'aggregated',
  showPhones: false,
  status: 'active',
  sendMeetingSms: true,
  sendAlertSms: true,
};

/** Old storage (before backups carried it). Only read once, to move the data into the database. */
const legacyKeyFor = (groupId: number) => `@ebadsave/supervisor-config/v1/${groupId}`;

function parseConfig(raw: string): LocalSupervisorConfig {
  const parsed = JSON.parse(raw) as Partial<LocalSupervisorConfig>;
  const accessLevel: SupervisorAccessLevel = parsed.accessLevel === 'detailed' ? 'detailed' : 'aggregated';
  return {
    enabled: parsed.enabled === true,
    fullName: typeof parsed.fullName === 'string' ? parsed.fullName : '',
    phone: typeof parsed.phone === 'string' ? parsed.phone : '',
    organisation: typeof parsed.organisation === 'string' ? parsed.organisation : '',
    accessLevel,
    showPhones: accessLevel === 'detailed' && parsed.showPhones === true,
    status: parsed.status === 'blocked' || parsed.status === 'withdrawn' ? parsed.status : 'active',
    sendMeetingSms: parsed.sendMeetingSms !== false,
    sendAlertSms: parsed.sendAlertSms !== false,
  };
}

/**
 * The supervisor setup is stored in the group's Setup Rules row (SQLite), which is part of every
 * backup. After a backup is restored on a new phone it is already there: no need to set it up again.
 */
export async function getLocalSupervisorConfig(groupId: number): Promise<LocalSupervisorConfig> {
  try {
    await getVSLASetupRules(groupId); // makes sure the Setup Rules row exists
    const db = await getAppDatabase();
    const row = await db.getFirstAsync<{ supervisor_config: string | null }>(
      `SELECT supervisor_config FROM vsla_setup_rules WHERE group_id = ? LIMIT 1`,
      groupId,
    );
    if (row?.supervisor_config) return parseConfig(row.supervisor_config);

    // One-time move from the old phone-only storage.
    const legacy = await AsyncStorage.getItem(legacyKeyFor(groupId));
    if (legacy) {
      const config = parseConfig(legacy);
      await saveLocalSupervisorConfig(groupId, config);
      return config;
    }
    return { ...EMPTY_SUPERVISOR_CONFIG };
  } catch {
    return { ...EMPTY_SUPERVISOR_CONFIG };
  }
}

export async function saveLocalSupervisorConfig(
  groupId: number,
  config: LocalSupervisorConfig,
): Promise<void> {
  const safe: LocalSupervisorConfig = {
    ...config,
    fullName: config.fullName.trim(),
    phone: config.phone.trim(),
    organisation: config.organisation.trim(),
    showPhones: config.accessLevel === 'detailed' && config.showPhones,
  };
  await getVSLASetupRules(groupId);
  const db = await getAppDatabase();
  await db.runAsync(
    `UPDATE vsla_setup_rules SET supervisor_config = ? WHERE group_id = ?`,
    JSON.stringify(safe),
    groupId,
  );
}

/** Returns an error message, or null when the supervisor form is complete. */
export function validateSupervisorConfig(config: LocalSupervisorConfig): string | null {
  if (!config.enabled) return null;
  if (config.fullName.trim().length < 2) return 'Enter the supervisor’s full name.';
  if (config.phone.replace(/\D/g, '').length < 9) return 'Enter a valid supervisor phone number.';
  return null;
}
