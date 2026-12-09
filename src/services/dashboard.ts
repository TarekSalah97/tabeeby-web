import type { Queryable } from '../db/db.js';
import type { AppointmentStatus } from '../domain/appointmentStatus.js';
import { addDays, zonedToUtc } from '../domain/time.js';

export interface DoctorDayAppointment {
  id: string;
  starts_at: Date;
  ends_at: Date;
  /** First come, first served: booked for the period starts_at–ends_at. */
  queue: boolean;
  arrived_at: Date | null;
  status: AppointmentStatus;
  /** When the visit was marked finished (null if not finished). */
  completed_at: Date | null;
  visit_type: 'new' | 'follow_up' | 'service';
  service_name: string | null;
  service_name_ar: string | null;
  reason: string | null;
  fee_egp: number | null;
  /** Null for phone / walk-in bookings made by the clinic. */
  patient_id: string | null;
  booked_by: 'patient' | 'doctor';
  /** How the patient said they will pay, and their InstaPay reference if any. */
  pay_choice: 'cash' | 'card_clinic' | 'instapay';
  pay_ref: string | null;
  patient_name: string;
  patient_phone: string;
  patient_email: string | null;
  clinic_name: string;
}

export async function doctorDay(db: Queryable, doctorId: string, date: string, tz: string): Promise<DoctorDayAppointment[]> {
  const from = zonedToUtc(date, '00:00', tz);
  const to = zonedToUtc(addDays(date, 1), '00:00', tz);
  return (
    await db.query<DoctorDayAppointment>(
      `select a.id, a.starts_at, a.ends_at, a.queue, a.arrived_at, a.status, a.completed_at, a.visit_type, a.service_name, a.service_name_ar, a.reason, a.fee_egp, a.patient_id, a.booked_by, a.pay_choice, a.pay_ref,
              coalesce(p.full_name, a.walk_in_name) as patient_name, coalesce(p.phone_e164, a.walk_in_phone) as patient_phone,
              p.email as patient_email, c.name as clinic_name
         from appointments a left join users p on p.id = a.patient_id join clinics c on c.id = a.clinic_id
        where a.doctor_id = $1 and a.starts_at >= $2 and a.starts_at < $3
        order by a.starts_at, a.created_at`,
      [doctorId, from, to],
    )
  ).rows;
}

/** Bookings (not cancelled) per local day between two dates, inclusive: for the day row and calendar. */
export async function bookingCountsByDay(db: Queryable, doctorId: string, from: string, to: string, tz: string): Promise<Map<string, number>> {
  const { rows } = await db.query<{ d: string; n: number }>(
    `select to_char(starts_at at time zone $4, 'YYYY-MM-DD') as d, count(*)::int as n
       from appointments
      where doctor_id = $1 and status <> 'cancelled' and starts_at >= $2 and starts_at < $3
      group by 1`,
    [doctorId, zonedToUtc(from, '00:00', tz), zonedToUtc(addDays(to, 1), '00:00', tz), tz],
  );
  return new Map(rows.map((r) => [r.d, r.n]));
}

export async function upcomingWeekCount(db: Queryable, doctorId: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    `select count(*)::int as n from appointments
      where doctor_id = $1 and status = 'confirmed' and starts_at >= now() and starts_at < now() + interval '7 days'`,
    [doctorId],
  );
  return rows[0]?.n ?? 0;
}

export interface UpcomingBooking {
  id: string;
  starts_at: Date;
  ends_at: Date;
  queue: boolean;
  status: AppointmentStatus;
  visit_type: 'new' | 'follow_up' | 'service';
  service_name: string | null;
  service_name_ar: string | null;
  reason: string | null;
  patient_name: string;
  patient_phone: string;
  clinic_name: string;
  booked_by: 'patient' | 'doctor';
}

/** How far ahead the bookings list looks. */
export const UPCOMING_DAYS = 30;

/**
 * The doctor's bookings from today (local) for the next weeks, cancelled ones included so a
 * cancellation the doctor was told about is visible. Read-only list for profile-only doctors.
 */
export async function upcomingBookings(db: Queryable, doctorId: string, today: string, tz: string): Promise<UpcomingBooking[]> {
  const from = zonedToUtc(today, '00:00', tz);
  const to = zonedToUtc(addDays(today, UPCOMING_DAYS), '00:00', tz);
  return (
    await db.query<UpcomingBooking>(
      `select a.id, a.starts_at, a.ends_at, a.queue, a.status, a.visit_type, a.service_name, a.service_name_ar, a.reason, a.booked_by,
              coalesce(p.full_name, a.walk_in_name) as patient_name, coalesce(p.phone_e164, a.walk_in_phone) as patient_phone, c.name as clinic_name
         from appointments a left join users p on p.id = a.patient_id join clinics c on c.id = a.clinic_id
        where a.doctor_id = $1 and a.starts_at >= $2 and a.starts_at < $3 and a.status in ('confirmed', 'arrived', 'in_consultation', 'cancelled')
        order by a.starts_at, a.created_at
        limit 500`,
      [doctorId, from, to],
    )
  ).rows;
}
