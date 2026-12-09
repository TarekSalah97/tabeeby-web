import { html, attrIf } from '../html.js';
import type { Ctx } from '../../http/context.js';
import { href } from '../../http/context.js';
import { csrfField, icon } from '../components.js';
import { formatNumber, type MessageKey } from '../../i18n/index.js';
import type { OwnDoctor } from '../../services/doctors.js';
import { shell } from './dashboard.js';

export interface NotificationsView {
  /** This person's devices with notifications on (the doctor's, or the secretary's own). */
  phones: number;
  vapidKey: string;
  /** Doctor only: the morning email. Secretaries don't see it. */
  email?: { on: boolean; address: string | null; available: boolean };
  notice?: { kind: 'success' | 'error'; key: MessageKey };
}

/** Booking notifications for the practice: phone notifications for everyone, the morning email for the doctor. */
export function notificationsPage(ctx: Ctx, doctor: OwnDoctor, v: NotificationsView) {
  const content = html`<header class="stack-sm">
      <h1>${ctx.t('alert.title')}</h1>
      <p class="muted">${ctx.t('alert.lead')}</p>
    </header>
    <section class="panel stack" id="phone" data-testid="alert-push">
      <h2>${icon.bell}${ctx.t('alert.phone.title')}</h2>
      <p class="small">${ctx.t('alert.phone.what')}</p>
      <p class="small" data-testid="alert-phones">${v.phones ? ctx.t('alert.phone.on', { n: formatNumber(v.phones, ctx.locale) }) : ctx.t('alert.phone.off')}</p>
      <div class="push-controls" data-push data-key="${v.vapidKey}"
           data-subscribe="${href(ctx, '/dashboard/notifications/subscribe')}" data-unsubscribe="${href(ctx, '/dashboard/notifications/unsubscribe')}">
        ${csrfField(ctx)}
        <p class="small muted" data-push-status hidden></p>
        <div class="row-wrap">
          <button class="btn btn-primary" type="button" data-push-on hidden>${icon.bell}${ctx.t('med.phone.turnOn')}</button>
          <button class="btn btn-ghost" type="button" data-push-off hidden>${ctx.t('med.phone.turnOff')}</button>
        </div>
        <p class="small muted" data-push-unsupported hidden>${ctx.t('alert.phone.unsupported')}</p>
        <noscript><p class="small">${ctx.t('alert.phone.noscript')}</p></noscript>
      </div>
      ${v.phones
        ? html`<form method="post" action="${href(ctx, '/dashboard/notifications/test')}" class="inline-form">${csrfField(ctx)}
            <button class="btn btn-outline btn-sm" type="submit">${ctx.t('med.phone.test')}</button></form>`
        : ''}
      <details class="small"><summary>${ctx.t('med.phone.iphoneTitle')}</summary><p>${ctx.t('alert.phone.iphone')}</p></details>
      <p class="hint">${ctx.t('alert.phone.team')}</p>
    </section>
    ${v.email
      ? html`<section class="panel stack" data-testid="alert-email">
          <h2>${ctx.t('alert.email.title')}</h2>
          <p class="small">${ctx.t('alert.email.what')}</p>
          ${!v.email.address
            ? html`<p class="small muted">${ctx.t('alert.email.noAddress')}</p>`
            : html`<p class="small">${ctx.t('alert.email.to')} <bdi dir="ltr">${v.email.address}</bdi></p>
                ${v.email.available ? '' : html`<p class="small muted">${ctx.t('alert.email.unavailable')}</p>`}
                <form method="post" action="${href(ctx, '/dashboard/notifications/email')}" class="stack-sm">${csrfField(ctx)}
                  <label class="check"><input type="checkbox" name="dailyEmail" value="yes"${attrIf(v.email.on, 'checked')}> <span>${ctx.t('alert.email.toggle')}</span></label>
                  <div><button class="btn btn-ghost btn-sm" type="submit">${ctx.t('common.save')}</button></div>
                </form>`}
        </section>`
      : ''}`;
  return shell(ctx, doctor, 'notify', content, v.notice);
}
