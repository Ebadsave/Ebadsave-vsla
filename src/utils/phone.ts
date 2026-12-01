/**
 * Phone numbers for East Africa and its neighbours. Numbers are stored in
 * international (E.164) form, e.g. +256772123456, +254712345678.
 * A member may be typed either in international form (+254...) or in the
 * local form of the group's country (0712345678). Nothing is tied to one
 * country: add a line to PHONE_RULES to support another.
 */

export type PhoneRule = {
  iso: string;
  country: string;
  dial: string;      // country calling code, no plus
  lengths: number[]; // allowed digits AFTER the country code
  trunk: string;     // local prefix dropped in international form ('' = none)
};

export const PHONE_RULES: PhoneRule[] = [
  { iso: 'UG', country: 'Uganda', dial: '256', lengths: [9], trunk: '0' },
  { iso: 'KE', country: 'Kenya', dial: '254', lengths: [9], trunk: '0' },
  { iso: 'TZ', country: 'Tanzania', dial: '255', lengths: [9], trunk: '0' },
  { iso: 'RW', country: 'Rwanda', dial: '250', lengths: [9], trunk: '0' },
  { iso: 'BI', country: 'Burundi', dial: '257', lengths: [8], trunk: '' },
  { iso: 'SS', country: 'South Sudan', dial: '211', lengths: [9], trunk: '0' },
  { iso: 'CD', country: 'DR Congo', dial: '243', lengths: [9], trunk: '0' },
  { iso: 'ET', country: 'Ethiopia', dial: '251', lengths: [9], trunk: '0' },
  { iso: 'SO', country: 'Somalia', dial: '252', lengths: [8, 9], trunk: '' },
  { iso: 'SD', country: 'Sudan', dial: '249', lengths: [9], trunk: '0' },
  { iso: 'ZM', country: 'Zambia', dial: '260', lengths: [9], trunk: '0' },
  { iso: 'MW', country: 'Malawi', dial: '265', lengths: [9], trunk: '0' },
  { iso: 'MZ', country: 'Mozambique', dial: '258', lengths: [9], trunk: '' },
  { iso: 'DJ', country: 'Djibouti', dial: '253', lengths: [8], trunk: '' },
  { iso: 'ER', country: 'Eritrea', dial: '291', lengths: [7], trunk: '' },
];

const COUNTRY_ALIASES: Record<string, string> = {
  'drc': 'CD', 'dr congo': 'CD', 'congo': 'CD', 'democratic republic of the congo': 'CD',
  'democratic republic of congo': 'CD', 'tanzania, united republic of': 'TZ',
  'united republic of tanzania': 'TZ',
};

export function phoneRuleForCountry(country: string | null | undefined): PhoneRule | null {
  const key = String(country ?? '').trim().toLowerCase();
  if (!key) return null;
  const alias = COUNTRY_ALIASES[key];
  return (
    PHONE_RULES.find((r) => r.iso === alias || r.country.toLowerCase() === key || r.iso.toLowerCase() === key) ??
    null
  );
}

/**
 * Returns the number in E.164 form (+2547...), '' for an empty value, or
 * null when it is not a valid number for the supported countries.
 * `country` (the group's country) is used only to read local numbers.
 */
export function normalizePhone(raw: string | null | undefined, country?: string | null): string | null {
  const compact = String(raw ?? '').trim().replace(/[\s().-]/g, '');
  if (!compact) return '';

  let digits = '';
  let international = false;
  if (compact.startsWith('+')) { digits = compact.slice(1); international = true; }
  else if (compact.startsWith('00')) { digits = compact.slice(2); international = true; }
  else digits = compact;
  if (!/^[0-9]+$/.test(digits)) return null;

  const byDialLongestFirst = [...PHONE_RULES].sort((a, b) => b.dial.length - a.dial.length);
  const matchInternational = (d: string): string | null => {
    for (const r of byDialLongestFirst) {
      if (d.startsWith(r.dial) && r.lengths.includes(d.length - r.dial.length)) return `+${d}`;
    }
    return null;
  };

  if (international) return matchInternational(digits);

  const rule = phoneRuleForCountry(country);
  if (rule) {
    let national = digits;
    if (rule.trunk && digits.startsWith(rule.trunk)) national = digits.slice(rule.trunk.length);
    if (rule.lengths.includes(national.length)) return `+${rule.dial}${national}`;
  }
  // Country code typed without the plus (e.g. 254712345678).
  return matchInternational(digits);
}

export function isValidPhone(raw: string | null | undefined, country?: string | null): boolean {
  return normalizePhone(raw, country) !== null;
}

/** Example for placeholders / messages, e.g. +254712345678. */
export function phoneExample(country?: string | null): string {
  const rule = phoneRuleForCountry(country) ?? PHONE_RULES[0];
  const len = rule.lengths[0];
  return `+${rule.dial}7${'12345678'.slice(0, len - 1)}`;
}

export function phoneLocalExample(country?: string | null): string {
  const rule = phoneRuleForCountry(country) ?? PHONE_RULES[0];
  const len = rule.lengths[0];
  return `${rule.trunk}7${'12345678'.slice(0, len - 1)}`;
}

export function supportedPhoneCountriesText(): string {
  return PHONE_RULES.map((r) => `${r.country} +${r.dial}`).join(', ');
  }
