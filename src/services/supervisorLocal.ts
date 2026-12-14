import AsyncStorage from '@react-native-async-storage/async-storage';

export type SupervisorAccessLevel = 'aggregated' | 'detailed';

/** Supervisor details the Chairman typed in Setup Rules / Settings. Kept on the phone. */
export type LocalSupervisorConfig = {
  enabled: boolean;
  fullName: string;
  phone: string;
  organisation: string;
  accessLevel: SupervisorAccessLevel;
  showPhones: boolean;
};

export const EMPTY_SUPERVISOR_CONFIG: LocalSupervisorConfig = {
  enabled: false,
  fullName: '',
  phone: '',
  organisation: '',
  accessLevel: 'aggregated',
  showPhones: false,
};

const keyFor = (groupId: number) => `@ebadsave/supervisor-config/v1/${groupId}`;

export async function getLocalSupervisorConfig(groupId: number): Promise<LocalSupervisorConfig> {
  try {
    const raw = await AsyncStorage.getItem(keyFor(groupId));
    if (!raw) return { ...EMPTY_SUPERVISOR_CONFIG };
    const parsed = JSON.parse(raw) as Partial<LocalSupervisorConfig>;
    const accessLevel: SupervisorAccessLevel = parsed.accessLevel === 'detailed' ? 'detailed' : 'aggregated';
    return {
      enabled: parsed.enabled === true,
      fullName: typeof parsed.fullName === 'string' ? parsed.fullName : '',
      phone: typeof parsed.phone === 'string' ? parsed.phone : '',
      organisation: typeof parsed.organisation === 'string' ? parsed.organisation : '',
      accessLevel,
      showPhones: accessLevel === 'detailed' && parsed.showPhones === true,
    };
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
  await AsyncStorage.setItem(keyFor(groupId), JSON.stringify(safe));
}

/** Returns an error message, or null when the supervisor form is complete. */
export function validateSupervisorConfig(config: LocalSupervisorConfig): string | null {
  if (!config.enabled) return null;
  if (config.fullName.trim().length < 2) return 'Enter the supervisor’s full name.';
  if (config.phone.replace(/\D/g, '').length < 9) return 'Enter a valid supervisor phone number.';
  return null;
}
