import type { Deps } from '../http/context.js';
import type { Db, Queryable } from '../db/db.js';
import { COUNTRY_CODES, COUNTRIES, tzOf } from '../domain/country.js';
import { addDays, todayIn } from '../domain/time.js';
import { translator, formatDateTime, formatDate, formatShortDate, formatTime, formatNumber, type Locale } from '../i18n/index.js';
import { enqueueEmail } from './outbox.js';
import { pushToUser } from './medReminders.js';
import { log, errorFields } from '../log.js';
import { emailEnabled } from '../config.js';
import { audit } from './audit.js';
import { hitRateLimit, LIMITS } from '../auth/rateLimit.js';
import { tooManyRequests } from '../http/errors.js';
import { isUniqueViolation } from '../db/db.js';
import { createEmailCode, consumeEmailCode, newCode, normalizeEmail, pendingEmailCode, EMAIL_CODE_TTL_MINUTES } from './emailCodes.js';
import type { MessageKey } from '../i18n/index.js';

/**
 * Tells a doctor's practice about bookings made on Tabeeby:
 *   - a phone notification to the doctor and each secretary on their team, for every online
 *     booking and every patient cancellation (queued with the booking, sent by the worker);
 *   - a morning email to the doctor with the number of visits that day, per clinic.
 * The email holds no patient names: the sign-up address may never have been confirmed.
 */

export type AlertKind = 'booked' | 'cancelled';

/** A notification older than this is not worth sending (the server was asleep). */
const PUSH_MAX_AGE = '6 hours';
const PUSH_TTL_SECONDS = 6 * 3600;
/** Morning email: sent from this local hour, and not at all after the second one. */
export const DAILY_EMAIL_FROM_HOUR = 7;
export const DAILY_EMAIL_UNTIL_HOUR = 12;

/** Queues the notifications in the caller's transaction, for everyone on the practice who turned them on. */
export async function queueDoctorAlert(tx: Queryable, kind: AlertKind, appointmentId: string): Promise<number> {
  const { rows } = await tx.query<{ starts_at: Date; ends_at: Date; queue: boolean; patient: string | null; clinic: string; country: string; plan: string; user_id: string; locale: Locale; is_doctor: boolean }>(
    `select a.starts_at, a.ends_at, a.queue, coalesce(p.full_name, a.walk_in_name) as patient, c.name as clinic, d.country_code as country, d.plan,
            r.user_id, coalesce(r.locale, 'ar') as locale, r.is_doctor
       from appointments a
       join doctors d on d.user_id = a.doctor_id
       join clinics c on c.id = a.clinic_id
       left join users p on p.id = a.patient_id
       join lateral (
         select u.id as user_id, u.preferred_locale as locale, true as is_doctor from users u where u.id = a.doctor_id and u.status = 'active'
         union all
         select u.id, u.preferred_locale, false from doctor_assistants s join users u on u.id = s.user_id
          where s.doctor_id = a.doctor_id and s.joined_at is not null and u.status = 'active'
       ) r on true
      where a.id = $1
        and exists (select 1 from push_subscriptions ps where ps.user_id = r.user_id)`,
    [appointmentId],
  );
  for (const r of rows) {
    const t = translator(r.locale);
    const prefix = r.locale === 'en' ? '/en' : '';
    // A profile-only doctor has the bookings list instead of the schedule; their secretary has the schedule.
    const day = r.starts_at.toLocaleDateString('en-CA', { timeZone: tzOf(r.country) });
    const url = r.is_doctor && r.plan === 'profile' ? `${prefix}/dashboard/bookings` : `${prefix}/dashboard?date=${day}`;
    const payload = {
      title: t(kind === 'booked' ? 'alert.push.bookedTitle' : 'alert.push.cancelledTitle'),
      body: t('alert.push.body', {
        patient: r.patient ?? '—',
        when: r.queue
          ? t('fcfs.smsWhen', { day: formatShortDate(r.starts_at, r.locale, tzOf(r.country)), from: formatTime(r.starts_at, r.locale, tzOf(r.country)), to: formatTime(r.ends_at, r.locale, tzOf(r.country)) })
          : formatDateTime(r.starts_at, r.locale, tzOf(r.country)),
        clinic: r.clinic,
      }),
      url,
      tag: `appt-${appointmentId}`,
    };
    await tx.query('insert into push_outbox (user_id, payload) values ($1, $2)', [r.user_id, JSON.stringify(payload)]);
  }
  return rows.length;
}

/**
 * Sends queued notifications. Each row is claimed before sending (so two workers never send it
 * twice); a notification lost to a crash is not retried, which is fine for a heads-up.
 */
export async function deliverDoctorAlerts(deps: Deps, batch = 50): Promise<number> {
  if (!deps.push) return 0;
  const { rows } = await deps.db.query<{ id: string; user_id: string; payload: object }>(
    `update push_outbox set sent_at = now()
      where id in (select id from push_outbox where sent_at is null and created_at > now() - interval '${PUSH_MAX_AGE}'
                    order by created_at limit $1 for update skip locked)
      returning id, user_id, payload`,
    [batch],
  );
  let sent = 0;
  for (const r of rows) {
    try {
      sent += await pushToUser(deps.db, deps.push, r.user_id, r.payload, PUSH_TTL_SECONDS);
    } catch (err) {
      log.error('booking notification failed', errorFields(err));
    }
  }
  return sent;
}

export async function purgeDoctorAlerts(db: Db): Promise<void> {
  await db.query(`delete from push_outbox where created_at < now() - interval '2 days'`);
  await db.query(`delete from doctor_daily_emails where day < current_date - 30`);
}

/** Morning email: once per doctor per local day, only on days with visits. */
export async function queueDailyEmails(deps: Deps): Promise<number> {
  const now = deps.now();
  let queued = 0;
  for (const country of COUNTRY_CODES) {
    const tz = COUNTRIES[country].tz;
    const hour = Number(now.toLocaleString('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' }));
    if (hour < DAILY_EMAIL_FROM_HOUR || hour >= DAILY_EMAIL_UNTIL_HOUR) continue;
    const day = todayIn(tz, now);
    const next = addDays(day, 1);
    queued += await deps.db.transaction(async (tx) => {
      const { rows } = await tx.query<{ doctor_id: string; name: string; email: string; locale: Locale; plan: string; clinic: string; n: number; first_at: Date }>(
        `with claimed as (
           insert into doctor_daily_emails (doctor_id, day)
           select d.user_id, $1::date from doctors d join users u on u.id = d.user_id
            where d.country_code = $3 and d.daily_email and d.verification_status = 'approved' and u.status = 'active' and u.email is not null
              and exists (select 1 from appointments a where a.doctor_id = d.user_id and a.status in ('confirmed', 'arrived')
                             and a.starts_at >= ($1::date)::timestamp at time zone $4 and a.starts_at < ($2::date)::timestamp at time zone $4)
           on conflict do nothing
           returning doctor_id)
         select c.doctor_id, u.full_name as name, u.email, coalesce(u.preferred_locale, 'ar') as locale, d.plan,
                cl.name as clinic, count(*)::int as n, min(a.starts_at) as first_at
           from claimed c join users u on u.id = c.doctor_id join doctors d on d.user_id = c.doctor_id
           join appointments a on a.doctor_id = c.doctor_id and a.status in ('confirmed', 'arrived')
                and a.starts_at >= ($1::date)::timestamp at time zone $4 and a.starts_at < ($2::date)::timestamp at time zone $4
           join clinics cl on cl.id = a.clinic_id
          group by c.doctor_id, u.full_name, u.email, u.preferred_locale, d.plan, cl.name
          order by c.doctor_id, min(a.starts_at)`,
        [day, next, country, tz],
      );
      const byDoctor = new Map<string, typeof rows>();
      for (const r of rows) byDoctor.set(r.doctor_id, [...(byDoctor.get(r.doctor_id) ?? []), r]);
      for (const clinics of byDoctor.values()) {
        const d = clinics[0]!;
        const t = translator(d.locale);
        const prefix = d.locale === 'en' ? '/en' : '';
        const total = clinics.reduce((a, c) => a + c.n, 0);
        const lines = clinics.map((c) => t('alert.email.line', { clinic: c.clinic, n: formatNumber(c.n, d.locale), time: formatTime(c.first_at, d.locale, tz) }));
        await enqueueEmail(
          tx,
          d.email,
          t('alert.email.subject', { n: formatNumber(total, d.locale) }),
          t('alert.email.body', {
            name: d.name,
            n: formatNumber(total, d.locale),
            date: formatDate(d.first_at, d.locale, tz),
            lines: lines.join('\n'),
            link: `${deps.cfg.PUBLIC_ORIGIN}${prefix}${d.plan === 'profile' ? '/dashboard/bookings' : '/dashboard'}`,
            settings: `${deps.cfg.PUBLIC_ORIGIN}${prefix}/dashboard/notifications`,
          }),
        );
      }
      return byDoctor.size;
    });
  }
  return queued;
}

export async function setDailyEmail(db: Queryable, doctorId: string, on: boolean): Promise<void> {
  await db.query('update doctors set daily_email = $2 where user_id = $1', [doctorId, on]);
}

export async function notificationSettings(db: Queryable, doctorId: string): Promise<{ dailyEmail: boolean; email: string | null; emailConfirmed: boolean }> {
  const { rows } = await db.query<{ daily_email: boolean; email: string | null; confirmed: boolean }>(
    'select d.daily_email, u.email, u.email_verified_at is not null as confirmed from doctors d join users u on u.id = d.user_id where d.user_id = $1',
    [doctorId],
  );
  return { dailyEmail: rows[0]?.daily_email ?? true, email: rows[0]?.email ?? null, emailConfirmed: !!rows[0]?.confirmed };
}

// ---------------------------------------------------------------- the doctor's email address

/**
 * Step 1 of adding or changing the doctor's email: a code goes to the new address. Nothing
 * changes until the code comes back (a mistyped address must never receive password resets).
 */
export async function requestEmailChange(deps: Deps, doctorId: string, raw: string, locale: Locale, ip: string): Promise<{ codeId: string } | { error: MessageKey }> {
  if (!emailEnabled(deps.cfg)) return { error: 'alert.email.unavailable' };
  const email = normalizeEmail(raw);
  if (!email) return { error: 'guest.emailInvalid' };
  if (!(await hitRateLimit(deps.db, `email-change:${doctorId}`, 5, 60 * 60))) throw tooManyRequests();
  if (!(await hitRateLimit(deps.db, `guest:email:${email}`, LIMITS.emailCodePerAddress.limit, LIMITS.emailCodePerAddress.window))) throw tooManyRequests();
  const taken = await deps.db.query('select 1 from users where email = $1 and id <> $2', [email, doctorId]);
  if (taken.rows.length) return { error: 'alert.email.taken' };
  const code = newCode();
  const t = translator(locale);
  const codeId = await deps.db.transaction(async (tx) => {
    const id = await createEmailCode(tx, email, 'change_email', code, { userId: doctorId });
    await enqueueEmail(tx, email, t('email.codeSubject', { code }), t('alert.email.codeBody', { code, minutes: EMAIL_CODE_TTL_MINUTES }));
    await audit(tx, { actorId: doctorId, action: 'user.email_change_requested', entityType: 'user', entityId: doctorId, ip });
    return id;
  });
  return { codeId };
}

/** The address waiting for its code, for this doctor only. */
export async function pendingEmailChange(db: Queryable, doctorId: string, codeId: string): Promise<string | null> {
  const row = await pendingEmailCode(db, codeId, 'change_email');
  return row && row.payload['userId'] === doctorId ? row.email : null;
}

/** Step 2: the right code saves the address as confirmed. */
export async function confirmEmailChange(deps: Deps, doctorId: string, codeId: string, code: string, ip: string): Promise<MessageKey | null> {
  try {
    return await deps.db.transaction(async (tx) => {
      const pending = await tx.query<{ payload: Record<string, unknown> }>(`select payload from email_codes where id = $1 and purpose = 'change_email'`, [codeId]);
      if (pending.rows[0]?.payload['userId'] !== doctorId) return 'emailCode.expired';
      const checked = await consumeEmailCode(tx, codeId, 'change_email', code);
      if (!checked.ok) return checked.error;
      await tx.query('update users set email = $2, email_verified_at = now(), updated_at = now() where id = $1', [doctorId, checked.row.email]);
      await audit(tx, { actorId: doctorId, action: 'user.email_changed', entityType: 'user', entityId: doctorId, ip });
      return null;
    });
  } catch (e) {
    if (isUniqueViolation(e, 'users_email_key')) return 'alert.email.taken';
    throw e;
  }
}
