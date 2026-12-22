// SIM choice and confirmed sending (native side: SimSms.kt). Android only.
import { requireOptionalNativeModule } from 'expo';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { PermissionsAndroid, Platform } from 'react-native';

export type Sim = { subId: number; slot: number; name: string };
export type SimOutcome = 'sent' | 'no_permission' | 'no_service' | 'radio_off' | 'failed' | 'unconfirmed';

type NativeSim = {
  listSims(): Promise<string>;
  sendSmsOnSim(phone: string, text: string, subId: number): Promise<SimOutcome>;
  setKeepAwake(on: boolean): string;
};

const native = requireOptionalNativeModule<NativeSim>('EbadsaveSms');
const SIM_KEY = '@ebadsave/sms-sim';

export const simLabel = (sim: { name: string; slot: number }) => `${sim.name} SIM ${sim.slot + 1}`;

/** Lists the SIMs, asking for the phone permission the first time. */
export async function listSims(): Promise<Sim[]> {
  if (!native || Platform.OS !== 'android') return [];
  try {
    await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.READ_PHONE_STATE);
    return JSON.parse(await native.listSims()) as Sim[];
  } catch {
    return [];
  }
}

export async function getSavedSim(): Promise<{ slot: number; name: string } | null> {
  try {
    const raw = await AsyncStorage.getItem(SIM_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export async function saveSim(sim: Sim): Promise<void> {
  await AsyncStorage.setItem(SIM_KEY, JSON.stringify({ slot: sim.slot, name: sim.name }));
}

/**
 * Subscription id to send with. -1 = phone's default SIM (nothing chosen yet).
 * null = the chosen SIM is not available, so nothing should be sent from another line.
 */
export async function resolveSubId(): Promise<number | null> {
  const saved = await getSavedSim();
  if (!saved) return -1;
  const sim = (await listSims()).find((s) => s.slot === saved.slot);
  return sim ? sim.subId : null;
}

export async function sendSmsOnSim(phone: string, text: string, subId: number): Promise<SimOutcome> {
  if (!native) return 'failed';
  try {
    return await native.sendSmsOnSim(phone, text, subId);
  } catch {
    return 'failed';
  }
}

export function setKeepAwake(on: boolean): void {
  try {
    native?.setKeepAwake(on);
  } catch {
    /* the screen may sleep; sending still works */
  }
}
