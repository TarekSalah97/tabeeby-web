import type { Queryable } from '../db/db.js';
import type { Config } from '../config.js';
import { computeSlots, periodKey, type Interval, type ScheduleRule, type Slot } from '../domain/availability.js';
import { todayIn, addDays, zonedToUtc } from '../domain/time.js';
import { tzOf } from '../domain/country.js';

type SlotOpts = { fromDate?: string; days: number; now: Date; clinicId?: string; ignoreAppointments?: boolean; noPeriodLimit?: boolean };

/**
 * Loads rules and busy time for several doctors (three queries per country, no N+1) and computes
 * their bookable slots, each on their own country's clock. `fromDate` is a date in that clock.
 */
export async function slotsForDoctors(
  db: Queryable,
  cfg: Pick<Config, 'BOOKING_MIN_LEAD_MINUTES'>,
  doctorIds: string[],
  opts: SlotOpts,
): Promise<Map<string, Slot[]>> {
  const result = new Map<string, Slot[]>();
  if (!doctorIds.length) return result;
  const { rows } = await db.query<{ user_id: string; country_code: string }>('select user_id, country_code from doctors where user_id = any($1::uuid[])', [doctorIds]);
  const byTz = new Map<string, string[]>();
  for (const id of doctorIds) {
    const tz = tzOf(rows.find((r) => r.user_id === id)?.country_code);
    byTz.set(tz, [...(byTz.get(tz) ?? []), id]);
  }
  for (const [tz, ids] of byTz) for (const [id, slots] of await slotsInZone(db, cfg, tz, ids, opts)) result.set(id, slots);
  return result;
}

async function slotsInZone(
  db: Queryable,
  cfg: Pick<Config, 'BOOKING_MIN_LEAD_MINUTES'>,
  tz: string,
  doctorIds: string[],
  opts: SlotOpts,
): Promise<Map<string, Slot[]>> {
  const result = new Map<string, Slot[]>();
  const fromDate = opts.fromDate ?? todayIn(tz, opts.now);
  const windowStart = zonedToUtc(fromDate, '00:00', tz);
  const windowEnd = zonedToUtc(addDays(fromDate, opts.days), '00:00', tz);

  const [rules, appts, blocks] = await Promise.all([
    db.query<{ doctor_id: string; clinic_id: string; weekday: number; start_time: string; end_time: string; slot_minutes: number; queue_max: number | null }>(
      `select c.doctor_id, r.clinic_id, r.weekday, to_char(r.start_time, 'HH24:MI') as start_time,
              to_char(r.end_time, 'HH24:MI') as end_time, r.slot_minutes, case when c.queue_mode then c.queue_max end as queue_max
         from schedule_rules r join clinics c on c.id = r.clinic_id
        where c.doctor_id = any($1::uuid[]) and c.is_active and ($2::uuid is null or c.id = $2)`,
      [doctorIds, opts.clinicId ?? null],
    ),
    db.query<{ doctor_id: string; clinic_id: string; starts_at: Date; ends_at: Date }>(
      // Written to match the no-overlap index (doctor, time range) so only the window is read,
      // not the doctor's whole history (same result as starts_at < $3 and ends_at > $2).
      `select doctor_id, clinic_id, starts_at, ends_at from appointments
        where doctor_id = any($1::uuid[]) and status <> 'cancelled'
          and tstzrange(starts_at, ends_at, '[)') && tstzrange($2::timestamptz, $3::timestamptz, '[)')`,
      [doctorIds, windowStart, windowEnd],
    ),
    db.query<{ doctor_id: string; starts_at: Date; ends_at: Date }>(
      `select doctor_id, starts_at, ends_at from schedule_blocks
        where doctor_id = any($1::uuid[]) and starts_at < $3 and ends_at > $2`,
      [doctorIds, windowStart, windowEnd],
    ),
  ]);

  const rulesBy = new Map<string, ScheduleRule[]>();
  for (const r of rules.rows) {
    const list = rulesBy.get(r.doctor_id) ?? [];
    list.push({ clinicId: r.clinic_id, weekday: r.weekday, startTime: r.start_time, endTime: r.end_time, slotMinutes: r.slot_minutes, queueMax: r.queue_max });
    rulesBy.set(r.doctor_id, list);
  }
  // First come, first served: every live booking inside a period counts towards its places
  // (including bookings made by time before the clinic switched).
  const periodCounts = new Map<string, number>();
  if (!opts.ignoreAppointments && !opts.noPeriodLimit) {
    for (const rs of rulesBy.values()) {
      for (const r of rs) {
        if (!r.queueMax) continue;
        for (let i = 0; i < opts.days; i++) {
          const date = addDays(fromDate, i);
          const start = zonedToUtc(date, r.startTime, tz);
          const end = zonedToUtc(date, r.endTime, tz).getTime();
          const n = appts.rows.filter((a) => a.clinic_id === r.clinicId && a.starts_at.getTime() >= start.getTime() && a.starts_at.getTime() < end).length;
          if (n) periodCounts.set(periodKey(r.clinicId, start), n);
        }
      }
    }
  }
  const blocksBy = new Map<string, Interval[]>();
  for (const b of blocks.rows) blocksBy.set(b.doctor_id, [...(blocksBy.get(b.doctor_id) ?? []), { start: b.starts_at, end: b.ends_at }]);
  const busyBy = new Map<string, Interval[]>();
  // ignoreAppointments: the slots the doctor would offer if nobody had booked (used to find fully booked days).
  for (const b of [...(opts.ignoreAppointments ? [] : appts.rows), ...blocks.rows]) {
    const list = busyBy.get(b.doctor_id) ?? [];
    list.push({ start: b.starts_at, end: b.ends_at });
    busyBy.set(b.doctor_id, list);
  }
  for (const id of doctorIds) {
    result.set(
      id,
      computeSlots({
        rules: rulesBy.get(id) ?? [],
        busy: busyBy.get(id) ?? [],
        fromDate,
        days: opts.days,
        tz,
        now: opts.now,
        minLeadMinutes: cfg.BOOKING_MIN_LEAD_MINUTES,
        blocks: blocksBy.get(id) ?? [],
        periodCounts,
      }),
    );
  }
  return result;
}
