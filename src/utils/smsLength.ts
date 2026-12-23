// How a text is billed: 160 characters for one plain SMS (153 per part when longer),
// or 70 (67 per part) when it has emoji or other special characters.
const BASIC = "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
const DOUBLE = '^{}\\[~]|€';

export function smsLength(text: string): { used: number; limit: number; parts: number } {
  const chars = Array.from(text);
  const plain = chars.every((c) => BASIC.includes(c) || DOUBLE.includes(c));
  const used = plain ? chars.reduce((n, c) => n + (DOUBLE.includes(c) ? 2 : 1), 0) : text.length;
  const single = plain ? 160 : 70;
  const multi = plain ? 153 : 67;
  const parts = used <= single ? 1 : Math.ceil(used / multi);
  return { used, limit: parts === 1 ? single : parts * multi, parts };
}
