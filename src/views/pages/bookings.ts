import { html } from '../html.js';
import type { Ctx } from '../../http/context.js';
import { userTz } from '../../http/context.js';
import { formatDate, formatTime, formatNumber, type MessageKey } from '../../i18n/index.js';
import { formatEgyptMobile } from '../../domain/phone.js';
import { toZoned } from '../../domain/time.js';
import { statusChip, visitLabel, periodText } from '../components.js';
import type { OwnDoctor } from '../../services/doctors.js';
import { UPCOMING_DAYS, type UpcomingBooking } from '../../services/dashboard.js';
import { shell } from './dashboard.js';

/** Upcoming bookings, grouped by day: who, when, where, and a number to call. Read-only. */
export function bookingsPage(ctx: Ctx, doctor: OwnDoctor, list: UpcomingBooking[], notice?: { kind: 'success' | 'error'; key: MessageKey }) {
  const tz = userTz(ctx);
  const days = new Map<string, UpcomingBooking[]>();
  for (const b of list) {
    const d = toZoned(b.starts_at, tz).date;
    days.set(d, [...(days.get(d) ?? []), b]);
  }
  const active = list.filter((b) => b.status !== 'cancelled').length;
  const content = html`<header class="stack-sm">
      <h1>${ctx.t('upc.title')}</h1>
      <p class="muted">${ctx.t('upc.lead', { days: formatNumber(UPCOMING_DAYS, ctx.locale) })}</p>
      ${list.length ? html`<p class="small" data-testid="upc-count">${ctx.t('upc.count', { n: formatNumber(active, ctx.locale) })}</p>` : ''}
    </header>
    ${list.length
      ? [...days.entries()].map(
          ([, items]) => html`<section class="stack-sm upc-day">
            <h2 class="upc-date">${formatDate(items[0]!.starts_at, ctx.locale, tz)}</h2>
            <ul class="stack-sm">${items.map(
              (b) => html`<li class="panel upc-item${b.status === 'cancelled' ? ' is-cancelled' : ''}" data-testid="upc-item">
                <div class="row-between">
                  <strong class="upc-time">${b.queue ? periodText(ctx, { startsAt: b.starts_at, endsAt: b.ends_at }, tz) : formatTime(b.starts_at, ctx.locale, tz)}</strong>
                  ${b.status === 'cancelled' ? statusChip(ctx, 'cancelled') : html`<span class="small muted">${visitLabel(ctx, b)}</span>`}
                </div>
                <div class="row-between">
                  <span class="stack-sm"><strong dir="auto">${b.patient_name}</strong>
                    <span class="small muted">${b.clinic_name}</span>
                    ${b.reason ? html`<span class="small" dir="auto">${b.reason}</span>` : ''}</span>
                  ${b.patient_phone && b.status !== 'cancelled'
                    ? html`<a class="btn btn-outline btn-sm" dir="ltr" href="tel:${b.patient_phone}">${formatEgyptMobile(b.patient_phone)}</a>`
                    : ''}
                </div>
              </li>`,
            )}</ul>
          </section>`,
        )
      : html`<div class="panel"><p class="muted">${ctx.t('upc.empty')}</p></div>`}`;
  return shell(ctx, doctor, 'bookings', content, notice);
}
