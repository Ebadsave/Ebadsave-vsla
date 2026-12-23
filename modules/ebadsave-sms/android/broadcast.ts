// Advert to phone contacts (native side: Broadcast.kt, PhoneContacts.kt). Android only.
// Nothing here touches the group database: contacts never become members.
import { requireOptionalNativeModule } from 'expo';
import { PermissionsAndroid } from 'react-native';

export type Contact = { id: string; name: string; phone: string };
export type BroadcastStatus = {
  active: boolean; stopped: boolean; sending: boolean;
  sent: number; failed: number; unconfirmed: number; waiting: number; noNumber: number;
  batch: number; batches: number; nextAt: number; problem: string;
};

type Native = {
  listContacts(): Promise<string>;
  startBroadcast(request: string): Promise<'ok' | 'busy' | 'empty' | 'not_scheduled'>;
  getBroadcast(): Promise<string>;
  stopBroadcast(): Promise<void>;
};

const native = requireOptionalNativeModule<Native>('EbadsaveSms');
const need = (): Native => {
  if (!native?.startBroadcast) throw new Error('This app build cannot broadcast. Install the new APK.');
  return native;
};

const ask = async (permission: Parameters<typeof PermissionsAndroid.request>[0]) =>
  (await PermissionsAndroid.request(permission)) === PermissionsAndroid.RESULTS.GRANTED;

export async function loadContacts(): Promise<Contact[] | null> {
  const api = need();
  if (!(await ask(PermissionsAndroid.PERMISSIONS.READ_CONTACTS))) return null;
  return JSON.parse(await api.listContacts()) as Contact[];
}

export const allowSms = () => ask(PermissionsAndroid.PERMISSIONS.SEND_SMS);

export const startBroadcast = (request: {
  message: string; subId: number; noNumber: number; recipients: { name: string; phone: string }[];
}) => need().startBroadcast(JSON.stringify(request));

export async function getBroadcast(): Promise<BroadcastStatus | null> {
  if (!native?.getBroadcast) return null;
  const raw = await native.getBroadcast();
  return raw ? (JSON.parse(raw) as BroadcastStatus) : null;
}

export const stopBroadcast = () => need().stopBroadcast();
