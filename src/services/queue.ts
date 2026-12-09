import type { Deps } from '../http/context.js';
import type { AppointmentStatus } from '../domain/appointmentStatus.js';
import { addDays, todayIn, toZoned, zonedToUtc } from '../domain/time.js';
import { estimateQueue, type QueueEstimate, type QueueVisit } from '../domain/queueEstimate.js';
import { notFound } from '../http/errors.js';
import { tzOf } from '../domain/country.js';

/*
 * The patient's live place in the queue for a visit today.
 * Privacy: the patient sees only counts and times of other visits, never who they are.
 * Every query is scoped by the signed-in patient's id.
 */

export interface LiveVisit {
  id: string;
  startsAt: Date;
  status: AppointmentStatus;
  doctorName: string;
  doctorSlug: string;
  clinicName: string;
  clinicPhone: string | null;
  clinicPhones: string[];
  /** Null when the visit is not today (tracking starts on the day). */
  estimate: QueueEstimate | null;
  isToday: boolean;
  /** The clinic's clock (its country's). */
  tz: string;
  /**
   * The clinic has marked someone today (arrived, with the doctor, finished or no-show). Until then
   * nobody is updating the queue, so no wait estimate is shown (it would only grow, and be wrong).
   */
  tracking: boolean;
  /** Profile-only doctor: the clinic may also have patients booked outside Tabeeby. */
  approximate: boolean;
  /** First come, first served period (startsAt–endsAt). */
  queue: boolean;
  endsAt: Date;
}

function dayBounds(tz: string, day: string): [Date, Date] {
  return [zonedToUtc(day, '00:00', tz), zonedToUtc(addDays(day, 1), '00:00', tz)];
}

interface OwnRow {
  id: string;
  starts_at: Date;
  status: AppointmentStatus;
  doctor_id: string;
  clinic_id: string;
  doctor_name: string;
  doctor_slug: string;
  clinic_name: string;
  clinic_phone: string | null;
  clinic_phones: string[];
  doctor_country: string;
  plan: string;
  queue: boolean;
  ends_at: Date;
}

const OWN_SELECT = `select a.id, a.starts_at, a.ends_at, a.queue, a.status, a.doctor_id, a.clinic_id, u.full_name as doctor_name, d.slug as doctor_slug, d.country_code as doctor_country, d.plan,
        c.name as clinic_name, c.phone_e164 as clinic_phone, array_remove(array[c.phone_e164] || c.extra_phones, null) as clinic_phones
   from appointments a join doctors d on d.user_id = a.doctor_id join users u on u.id = a.doctor_id join clinics c on c.id = a.clinic_id`;

async function withEstimate(deps: Deps, own: OwnRow): Promise<LiveVisit> {
  const tz = tzOf(own.doctor_country);
  const now = deps.now();
  const today = todayIn(tz, now);
  const day = toZoned(own.starts_at, tz).date;
  const isToday = day === today;
  let estimate: QueueEstimate | null = null;
  let tracking = false;
  if (isToday) {
    const [from, to] = dayBounds(tz, day);
    const { rows } = await deps.db.query<{
      id: string;
      starts_at: Date;
      ends_at: Date;
      status: AppointmentStatus;
      consult_started_at: Date | null;
      completed_at: Date | null;
      queue: boolean;
      arrived_at: Date | null;
    }>(
      `select id, starts_at, ends_at, status, consult_started_at, completed_at, queue, arrived_at from appointments
        where doctor_id = $1 and clinic_id = $2 and starts_at >= $3 and starts_at < $4 and status <> 'cancelled'
        order by starts_at`,
      [own.doctor_id, own.clinic_id, from, to],
    );
    const visits: QueueVisit[] = rows.map((r) => ({
      id: r.id,
      startsAt: r.starts_at,
      endsAt: r.ends_at,
      status: r.status,
      consultStartedAt: r.consult_started_at,
      completedAt: r.completed_at,
      queue: r.queue,
      arrivedAt: r.arrived_at,
    }));
    // First come, first served: the clinic's usual visit length guides the wait until today's pace is known.
    const usual = own.queue
      ? (await deps.db.query<{ m: number | null }>('select min(slot_minutes)::int as m from schedule_rules where clinic_id = $1', [own.clinic_id])).rows[0]?.m ?? undefined
      : undefined;
    estimate = estimateQueue(visits, own.id, now, { visitMinutes: usual });
    tracking = visits.some((v) => v.status !== 'confirmed');
  }
  return {
    id: own.id,
    startsAt: own.starts_at,
    status: own.status,
    doctorName: own.doctor_name,
    doctorSlug: own.doctor_slug,
    clinicName: own.clinic_name,
    clinicPhone: own.clinic_phone,
    clinicPhones: own.clinic_phones,
    estimate,
    isToday,
    tz,
    tracking,
    approximate: own.plan === 'profile',
    queue: own.queue,
    endsAt: own.ends_at,
  };
}

/** The patient's visits today that are still ahead of them (booked, arrived or inside). */
export async function todaysLiveVisits(deps: Deps, patientId: string): Promise<LiveVisit[]> {
  // Wide enough for "today" in every country; each visit is then checked on its clinic's clock.
  const now = deps.now().getTime();
  const { rows } = await deps.db.query<OwnRow>(
    `${OWN_SELECT} where a.patient_id = $1 and a.starts_at >= $2 and a.starts_at < $3 and a.status in ('confirmed', 'arrived', 'in_consultation') order by a.starts_at`,
    [patientId, new Date(now - 86400_000), new Date(now + 2 * 86400_000)],
  );
  return (await Promise.all(rows.map((r) => withEstimate(deps, r)))).filter((v) => v.isToday);
}

/** One visit of this patient, with the live estimate when it is today. */
export async function liveVisit(deps: Deps, patientId: string, appointmentId: string): Promise<LiveVisit> {
  const { rows } = await deps.db.query<OwnRow>(`${OWN_SELECT} where a.id = $1 and a.patient_id = $2`, [appointmentId, patientId]);
  if (!rows[0]) throw notFound();
  return withEstimate(deps, rows[0]);
}
