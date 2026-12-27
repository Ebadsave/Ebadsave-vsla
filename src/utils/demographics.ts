/** Reads the gender typed for a member. Older records hold free text such as "F" or "female". */
export function genderCode(value: string | null | undefined): 'F' | 'M' | null {
  const text = String(value ?? '').trim().toLowerCase().replace(/\.$/, '');
  if (['f', 'female', 'femal', 'woman', 'lady', 'omukazi'].includes(text)) return 'F';
  if (['m', 'male', 'man', 'omushaija'].includes(text)) return 'M';
  return null;
}

/** Youth = 18 to 30 years. Null when no age is recorded. */
export function youthCode(age: number | null | undefined): 'Y' | 'N' | null {
  const years = Number(age);
  if (!Number.isFinite(years) || years <= 0) return null;
  return years >= 18 && years <= 30 ? 'Y' : 'N';
}
