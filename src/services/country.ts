import type { Queryable } from '../db/db.js';
import { countryOfPhone, countryOr, tzOf, type CountryCode } from '../domain/country.js';

/** A doctor's country (all their clinics are in it); Egypt if unknown. */
export async function doctorCountry(db: Queryable, doctorId: string): Promise<CountryCode> {
  const { rows } = await db.query<{ country_code: string }>('select country_code from doctors where user_id = $1', [doctorId]);
  return countryOr(rows[0]?.country_code);
}

/** The clock a doctor's bookings and schedule follow. */
export async function doctorTz(db: Queryable, doctorId: string): Promise<string> {
  return tzOf(await doctorCountry(db, doctorId));
}

/** A pharmacy, lab or scan centre's country; Egypt if unknown. */
export async function facilityCountry(db: Queryable, facilityId: string): Promise<CountryCode> {
  const { rows } = await db.query<{ country_code: string }>('select country_code from facilities where user_id = $1', [facilityId]);
  return countryOr(rows[0]?.country_code);
}

/** A patient's own clock (medicine reminders): their phone number's country. */
export async function patientTz(db: Queryable, patientId: string): Promise<string> {
  const { rows } = await db.query<{ phone_e164: string }>('select phone_e164 from users where id = $1', [patientId]);
  return tzOf(countryOfPhone(rows[0]?.phone_e164));
}
