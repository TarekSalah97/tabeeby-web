/**
 * Countries where clinics and places can be. Each place belongs to one; its bookings, opening
 * hours and prices follow that country's clock and currency.
 */
export const COUNTRY_CODES = ['EG', 'LY'] as const;
export type CountryCode = (typeof COUNTRY_CODES)[number];

export interface CountryInfo {
  /** IANA time zone: Egypt changes its clocks in summer, Libya does not. */
  tz: string;
  currency: 'EGP' | 'LYD';
  /** Country calling code, without "+". */
  dial: string;
}

export const COUNTRIES: Readonly<Record<CountryCode, CountryInfo>> = {
  EG: { tz: 'Africa/Cairo', currency: 'EGP', dial: '20' },
  LY: { tz: 'Africa/Tripoli', currency: 'LYD', dial: '218' },
};

export const isCountryCode = (x: unknown): x is CountryCode => typeof x === 'string' && (COUNTRY_CODES as readonly string[]).includes(x);

/** Unknown or missing → Egypt (every place before Libya was added). */
export const countryOr = (x: string | null | undefined): CountryCode => (isCountryCode(x) ? x : 'EG');

export const tzOf = (c: string | null | undefined): string => COUNTRIES[countryOr(c)].tz;

/** Which country a stored number (+20… / +218…) belongs to. */
export const countryOfPhone = (e164: string | null | undefined): CountryCode => (e164?.startsWith('+218') ? 'LY' : 'EG');

/**
 * SQL for "the time zone of the country in this column", e.g. tzSql('d.country_code'). Built only
 * from the constants above (never from user input), for queries that cover several countries.
 */
export function tzSql(column: string): string {
  if (!/^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/.test(column)) throw new Error('bad column');
  return `(case ${column} ${COUNTRY_CODES.filter((c) => c !== 'EG').map((c) => `when '${c}' then '${COUNTRIES[c].tz}'`).join(' ')} else '${COUNTRIES.EG.tz}' end)`;
}
