import { normalizeDigits, isMobileE164 } from './phone.js';
import { COUNTRIES, type CountryCode } from './country.js';
import { dateFormatter } from '../i18n/intlCache.js';

/** Most contact numbers one field can hold (a clinic, a place, a branch, a patient file). */
export const MAX_PHONES = 10;

/**
 * Several contact numbers typed in one box, separated by dashes (as people write them), commas,
 * slashes or new lines: "01012345678 - 034567890". Mobiles and landlines; Arabic digits work.
 * Numbers without +20 / +218 are read as numbers of the place's own country (an Egyptian and a
 * Libyan landline can look the same); a mobile of the other country is recognised by its shape
 * where it can't be a local number.
 * Returns the numbers in order without repeats, or 'invalid' if any part isn't a phone number.
 */
export function parsePhoneList(raw: string, country: CountryCode = 'EG'): string[] | 'invalid' {
  const parts = normalizeDigits(raw)
    .split(/[-–—,،/;|\n]+/)
    .map((p) => p.replace(/[\s().]/g, ''))
    .filter(Boolean);
  const out: string[] = [];
  for (const part of parts) {
    const e164 = onePhone(part, country);
    if (!e164) return 'invalid';
    if (!out.includes(e164)) out.push(e164);
  }
  return out.length > MAX_PHONES ? 'invalid' : out;
}

const EG_NATIONAL = /^\d{8,10}$/;
const LY_NATIONAL = /^[2-9]\d{7,8}$/;

/** One number (already without spaces) → +20… / +218…, or null. */
export function onePhone(part: string, country: CountryCode = 'EG'): string | null {
  const intl = /^(?:\+|00)(20|218)(\d+)$/.exec(part);
  if (intl) {
    const [, code, rest] = intl as unknown as [string, string, string];
    const national = rest.replace(/^0/, '');
    if (code === '218') return LY_NATIONAL.test(national) ? `+218${national}` : null;
    return EG_NATIONAL.test(national) ? `+20${national}` : null;
  }
  if (!/^\d+$/.test(part)) return null;
  const national = part.replace(/^0/, '');
  if (country === 'LY') {
    if (LY_NATIONAL.test(national)) return `+218${national}`;
    if (/^1[0125]\d{8}$/.test(national)) return `+20${national}`; // an Egyptian mobile
    return null;
  }
  return EG_NATIONAL.test(national) ? `+20${national}` : null;
}

/** 010 1234 5678 / 091 234 5678 for mobiles; 03 4567890 / 021 2345678 for landlines. */
export function formatEgyptPhone(e164: string): string {
  if (e164.startsWith('+218')) {
    const local = '0' + e164.slice(4);
    return /^09/.test(local) ? `${local.slice(0, 3)} ${local.slice(3, 6)} ${local.slice(6)}` : `${local.slice(0, 3)} ${local.slice(3)}`;
  }
  const local = '0' + e164.replace(/^\+20/, '');
  if (/^01\d{9}$/.test(local)) return `${local.slice(0, 3)} ${local.slice(3, 7)} ${local.slice(7)}`;
  const area = /^0(2|3)/.test(local) ? 2 : 3; // Cairo 02, Alexandria 03; others 3-digit codes
  return `${local.slice(0, area)} ${local.slice(area)}`;
}

export const formatPhone = formatEgyptPhone;

/** "9:00 AM" / "٩:٠٠ ص" from "09:00". */
export function format12h(hhmm: string, locale: 'ar' | 'en'): string {
  const [h, m] = hhmm.split(':').map(Number);
  return dateFormatter(locale === 'ar' ? 'ar-EG' : 'en-US', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'UTC' })
    .format(new Date(Date.UTC(2000, 0, 1, h ?? 0, m ?? 0)));
}

export const parseBranchPhones = parsePhoneList;

/** All of a record's numbers, main first. */
export const allPhones = (main: string | null, extra: readonly string[] | null | undefined): string[] =>
  [main, ...(extra ?? [])].filter((x): x is string => !!x);

/**
 * As typed back into a form: "01012345678 - 034567890". Numbers of another country keep their
 * +20 / +218, so saving the form again reads them the same way.
 */
export const phonesForForm = (main: string | null, extra: readonly string[] | null | undefined, country: CountryCode = 'EG'): string =>
  allPhones(main, extra)
    .map((x) => (x.startsWith(`+${COUNTRIES[country].dial}`) ? '0' + x.slice(COUNTRIES[country].dial.length + 1) : x))
    .join(' - ');

/** A patient file needs a mobile as its main number (it links to the patient's account). */
export function mobileFirst(list: string[]): { main: string | null; extra: string[] } {
  const i = list.findIndex(isMobileE164);
  if (i < 0) return { main: null, extra: list };
  return { main: list[i]!, extra: list.filter((_, k) => k !== i) };
}
