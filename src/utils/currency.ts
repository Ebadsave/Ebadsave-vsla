/**
 * Central currency support. No screen or message should type a currency
 * code by hand: use cur() (the active group's currency) or money().
 *
 * The active currency is set whenever a group is loaded (see getGroupById
 * in database/database.ts) and when a group is registered.
 */

export type CurrencyOption = { code: string; name: string };

export const DEFAULT_CURRENCY = 'UGX';

export const CURRENCIES: CurrencyOption[] = [
  // East Africa
  { code: 'UGX', name: 'Uganda Shilling' },
  { code: 'KES', name: 'Kenya Shilling' },
  { code: 'TZS', name: 'Tanzania Shilling' },
  { code: 'RWF', name: 'Rwanda Franc' },
  { code: 'BIF', name: 'Burundi Franc' },
  { code: 'SSP', name: 'South Sudan Pound' },
  { code: 'SOS', name: 'Somali Shilling' },
  { code: 'ETB', name: 'Ethiopian Birr' },
  { code: 'DJF', name: 'Djibouti Franc' },
  { code: 'ERN', name: 'Eritrean Nakfa' },
  // Neighbouring countries
  { code: 'CDF', name: 'Congo Franc' },
  { code: 'SDG', name: 'Sudanese Pound' },
  { code: 'ZMW', name: 'Zambian Kwacha' },
  { code: 'MWK', name: 'Malawi Kwacha' },
  { code: 'MZN', name: 'Mozambique Metical' },
  // Major currencies
  { code: 'USD', name: 'US Dollar' },
  { code: 'EUR', name: 'Euro' },
  { code: 'GBP', name: 'British Pound' },
];

const COUNTRY_CURRENCY: Record<string, string> = {
  uganda: 'UGX', kenya: 'KES', tanzania: 'TZS', rwanda: 'RWF', burundi: 'BIF',
  'south sudan': 'SSP', somalia: 'SOS', ethiopia: 'ETB', djibouti: 'DJF',
  eritrea: 'ERN', 'dr congo': 'CDF', drc: 'CDF', congo: 'CDF',
  'democratic republic of the congo': 'CDF', sudan: 'SDG', zambia: 'ZMW',
  malawi: 'MWK', mozambique: 'MZN', 'united states': 'USD', usa: 'USD',
  'united kingdom': 'GBP', uk: 'GBP', france: 'EUR', germany: 'EUR',
  italy: 'EUR', spain: 'EUR', netherlands: 'EUR', belgium: 'EUR',
};

let activeCurrency = DEFAULT_CURRENCY;

/** Returns a clean upper-case 3-letter code, or the default if invalid. */
export function normalizeCurrency(code: string | null | undefined): string {
  const c = String(code ?? '').trim().toUpperCase();
  return /^[A-Z]{3}$/.test(c) ? c : DEFAULT_CURRENCY;
}

/** Suggests a currency from a typed country name (null if unknown). */
export function currencyForCountry(country: string | null | undefined): string | null {
  const key = String(country ?? '').trim().toLowerCase();
  return COUNTRY_CURRENCY[key] ?? null;
}

export function setActiveCurrency(code: string | null | undefined): void {
  activeCurrency = normalizeCurrency(code);
}

export function getActiveCurrency(): string {
  return activeCurrency;
}

/** Short alias for use inside text: `${cur()} ${amount}` or {cur()} in JSX. */
export const cur = getActiveCurrency;

/** "KES 12,500" in the active group's currency. */
export function money(value: number | string | null | undefined, code?: string): string {
  const n = Number(value);
  const safe = Number.isFinite(n) ? n : 0;
  return `${code ? normalizeCurrency(code) : activeCurrency} ${safe.toLocaleString()}`;
}
