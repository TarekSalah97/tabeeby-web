/**
 * Mobile numbers, stored as E.164:
 * - Egypt: 11 digits locally (01X XXXX XXXX), X = 0 (Vodafone), 1 (e&), 2 (Orange) or 5 (WE).
 * - Libya: 10 digits locally (09X XXX XXXX), X = 1–6 (Al Madar, Libyana, LTT).
 * The two can't be mistaken for each other (01… vs 09…), so one box takes both.
 */
const EG_MOBILE = /^1[0125]\d{8}$/;
const LY_MOBILE = /^9[1-6]\d{7}$/;

/** Arabic-Indic and Eastern Arabic-Indic digits → ASCII, so "٠١٠..." works. */
export function normalizeDigits(input: string): string {
  return input
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
}

/** An Egyptian or Libyan mobile number as typed (with or without 0 / +20 / +218 / 00…), or null. */
export function normalizeMobile(input: string): string | null {
  let digits = normalizeDigits(input).replace(/[\s\-().]/g, '');
  if (digits.startsWith('+')) digits = digits.slice(1);
  else if (digits.startsWith('00')) digits = digits.slice(2);
  else if (digits.startsWith('0')) digits = digits.slice(1);
  if (EG_MOBILE.test(digits)) return '+20' + digits;
  if (LY_MOBILE.test(digits)) return '+218' + digits;
  if (digits.startsWith('20') && EG_MOBILE.test(digits.slice(2))) return '+' + digits;
  if (digits.startsWith('218') && LY_MOBILE.test(digits.slice(3))) return '+' + digits;
  return null;
}

/** Kept for existing callers: takes Libyan mobiles too. */
export const normalizeEgyptMobile = normalizeMobile;

/** True for a stored mobile number of either country. */
export const isMobileE164 = (e164: string): boolean => /^\+201[0125]\d{8}$/.test(e164) || /^\+2189[1-6]\d{7}$/.test(e164);

/** "+201012345678" → "010 1234 5678"; "+218912345678" → "091 234 5678". */
export function formatMobile(e164: string): string {
  if (e164.startsWith('+218')) {
    const local = '0' + e164.slice(4);
    return `${local.slice(0, 3)} ${local.slice(3, 6)} ${local.slice(6)}`;
  }
  const local = '0' + e164.replace(/^\+20/, '');
  return `${local.slice(0, 3)} ${local.slice(3, 7)} ${local.slice(7)}`;
}

export const formatEgyptMobile = formatMobile;

/** Masked for places where the full number is not needed: "010 •••• 5678". */
export function maskEgyptMobile(e164: string): string {
  const f = formatMobile(e164);
  return f.slice(0, 4) + '•••• ' + f.slice(-4);
}
