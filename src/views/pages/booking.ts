import { smsEnabled } from '../../config.js';
import { tzOf, type CountryCode } from '../../domain/country.js';
import { userTz } from '../../http/context.js';
import { callButtons } from '../components.js';
import { html, attrIf, type SafeHtml } from '../html.js';
import type { Ctx } from '../../http/context.js';
import { href } from '../../http/context.js';
import { layout } from '../layout.js';
import { alert, consentField, csrfField, directionsHref, icon, input, statusChip, starRow, errorSummary, visitLabel, periodText } from '../components.js';
import type { FieldErrors } from '../../services/accounts.js';
import { formatDate, formatTime, formatShortDate, type MessageKey } from '../../i18n/index.js';
import type { BookingTarget, PatientAppointment } from '../../services/booking.js';
import type { PatientWaitlistEntry } from '../../services/waitlist.js';
import type { ReviewTarget } from '../../services/reviews.js';
import { MAX_REVIEW_COMMENT } from '../../services/reviews.js';
import { zonedToUtc } from '../../domain/time.js';
import { money } from './public.js';
import { paidChip } from './payments.js';
import { canReport, ISSUE_CATEGORIES, type IssueTarget } from '../../services/reliability.js';
import type { VisitType, Visit } from '../../domain/visitPricing.js';
import { serviceName, type ClinicService } from '../../services/clinicServices.js';
import type { LiveVisit } from '../../services/queue.js';
import { queueCard } from './queue.js';

/**
 * "What is the visit for?" — shown when the clinic offers services besides the consultation.
 * The consultation option shows the price the server decided (new or follow-up).
 */
function visitChoice(ctx: Ctx, consult: Visit, services: ClinicService[], chosen: string, country: CountryCode): SafeHtml {
  if (!services.length) return html``;
  const option = (value: string, label: string, fee: number | null, note?: string) =>
    html`<label class="visit-option"><input type="radio" name="service" value="${value}"${attrIf(chosen === value, 'checked')}>
      <span class="stack-sm"><strong dir="auto">${label}</strong>${note ? html`<span class="small muted">${note}</span>` : ''}</span>
      <span class="visit-price">${money(ctx, fee, country)}</span></label>`;
  return html`<fieldset class="stack-sm"><legend class="label">${ctx.t('svc.whatFor')}</legend>
    ${option('', ctx.t(consult.type === 'follow_up' ? 'book.followUp' : 'svc.consultation'), consult.fee, consult.type === 'follow_up' ? ctx.t('svc.followUpNote') : undefined)}
    ${services.map((s) => option(s.id, serviceName(s, ctx.locale), s.price_egp))}
    <p class="hint">${ctx.t('doctor.payAtClinic')}</p>
  </fieldset>`;
}

/**
 * How the patient will pay. Cash and card at the clinic are always there; InstaPay when the
 * doctor has an InstaPay address; online card, Fawry and wallets are shown as coming soon.
 */
function payChoice(ctx: Ctx, target: BookingTarget, fee: number | null, chosen: string): SafeHtml {
  const current = chosen || 'cash';
  const option = (value: string, ic: SafeHtml, title: string, note: string) =>
    html`<label class="pay-option"><input type="radio" name="pay" value="${value}"${attrIf(current === value, 'checked')}>
      <span class="pay-icon" aria-hidden="true">${ic}</span>
      <span class="stack-sm"><strong>${title}</strong><span class="small muted">${note}</span></span></label>`;
  return html`<fieldset class="stack-sm pay-choice"><legend class="label">${ctx.t('payopt.title')}</legend>
    ${option('cash', icon.cash, ctx.t('payopt.cash'), ctx.t('payopt.cashNote'))}
    ${option('card_clinic', icon.card, ctx.t('payopt.card_clinic'), ctx.t('payopt.card_clinicNote'))}
    ${target.instapayAddress && fee !== null
      ? option('instapay', icon.instapay, ctx.t('payopt.instapay'), ctx.t('payopt.instapayNote', { fee: money(ctx, fee, target.country), address: target.instapayAddress }))
      : ''}
    <div class="pay-option disabled" aria-disabled="true"><span class="pay-icon" aria-hidden="true">${icon.wallet}</span>
      <span class="stack-sm"><strong>${ctx.t('payopt.online')}</strong><span class="small muted">${ctx.t('payopt.onlineNote')}</span></span>
      <span class="pill small">${ctx.t('payopt.soon')}</span></div>
    <p class="hint pay-secure">${icon.lock} ${ctx.t('payopt.secure')}</p>
  </fieldset>`;
}

/** Price row: the follow-up price is explained so the patient knows why it is lower. */
function feeRow(ctx: Ctx, target: BookingTarget, visit: { type: VisitType; fee: number | null }): SafeHtml {
  const followUp = visit.type === 'follow_up';
  return html`<div><dt>${ctx.t(followUp ? 'book.feeFollowUp' : 'book.fee')}</dt><dd>${visit.fee === null ? money(ctx, null) : html`${money(ctx, visit.fee, target.country)} · ${ctx.t('doctor.payAtClinic')}`}${
    followUp ? html`<br><span class="muted small">${ctx.t('book.followUpApplies', { days: target.followUpDays })}</span>` : ''
  }</dd></div>`;
}

export function confirmPage(
  ctx: Ctx,
  target: BookingTarget,
  visit: Visit,
  o: { error?: MessageKey; reason?: string; services?: ClinicService[]; serviceId?: string; pay?: string },
): SafeHtml {
  const services = o.services ?? [];
  const tz = tzOf(target.country);
  const body = html`<div class="container page narrow">
    <div class="panel stack">
      <h1>${ctx.t('book.title')}</h1>
      ${o.error ? alert('error', ctx.t(o.error)) : ''}
      <dl class="summary">
        <div><dt>${ctx.t('book.with')}</dt><dd><a href="${href(ctx, `/doctors/${target.doctorSlug}`)}">${target.doctorName}</a></dd></div>
        <div><dt>${ctx.t('book.when')}</dt><dd>${formatDate(target.startsAt, ctx.locale, tz)} · ${target.queue ? periodText(ctx, target, tz) : formatTime(target.startsAt, ctx.locale, tz)}</dd></div>
        ${target.queue ? html`<div data-testid="book-queue"><dt>${ctx.t('fcfs.badge')}</dt><dd>${ctx.t('fcfs.confirmNote')}</dd></div>` : ''}
        <div><dt>${ctx.t('book.where')}</dt><dd>${target.clinicName}<br><span class="muted">${target.clinicAddress}</span></dd></div>
        ${services.length ? '' : feeRow(ctx, target, visit)}
      </dl>
      <form method="post" action="${href(ctx, '/book')}" class="stack">
        ${csrfField(ctx)}
        <input type="hidden" name="clinic" value="${target.clinicId}">
        <input type="hidden" name="start" value="${target.startsAt.toISOString()}">
        ${visitChoice(ctx, visit, services, o.serviceId ?? '', target.country)}
        <div class="field">
          <label for="reason">${ctx.t('book.reason')} <span class="muted">(${ctx.t('common.optional')})</span></label>
          <textarea id="reason" name="reason" maxlength="200" rows="3" aria-describedby="reason-hint">${o.reason ?? ''}</textarea>
          <p class="hint" id="reason-hint">${ctx.t('book.reasonHint')}</p>
        </div>
        ${payChoice(ctx, target, visit.fee, o.pay ?? '')}
        <button class="btn btn-primary btn-lg btn-block" type="submit">${ctx.t('book.confirm')}</button>
        <p class="hint center">${ctx.t('book.cancelPolicy', { hours: ctx.deps.cfg.CANCEL_CUTOFF_HOURS })}</p>
      </form>
    </div>
  </div>`;
  return layout(ctx, { title: `${ctx.t('book.title')} — ${ctx.t('brand')}`, body, noindex: true });
}

export function appointmentsPage(
  ctx: Ctx,
  list: PatientAppointment[],
  waitlist: PatientWaitlistEntry[],
  o: { notice?: MessageKey; error?: MessageKey; needsPassword?: boolean; issues?: Map<string, { status: 'open' | 'resolved'; note: string | null }>; live?: LiveVisit[] },
): SafeHtml {
  const tz = userTz(ctx);
  /** Each visit on its clinic's clock. */
  const at = (a: PatientAppointment) => tzOf(a.doctor_country);
  const now = ctx.deps.now().getTime();
  // Today's visits stay "upcoming" while the patient is still waiting, even after the booked minute has passed.
  const liveIds = new Set((o.live ?? []).map((v) => v.id));
  const upcoming = list
    .filter((a) => liveIds.has(a.id) || (a.starts_at.getTime() >= now && (a.status === 'confirmed' || a.status === 'arrived')))
    .reverse();
  const past = list.filter((a) => !upcoming.includes(a));
  const district = (a: PatientAppointment) => (ctx.locale === 'ar' ? a.district_ar : a.district_en);

  const upcomingRow = (a: PatientAppointment) => html`<li class="appt-card">
    <div class="appt-when"><strong>${formatDate(a.starts_at, ctx.locale, at(a))}</strong><span class="appt-time">${a.queue ? periodText(ctx, { startsAt: a.starts_at, endsAt: a.ends_at }, at(a)) : formatTime(a.starts_at, ctx.locale, at(a))}</span></div>
    <div class="stack-sm">
      ${a.queue ? html`<span class="queue-badge" data-testid="appt-queue">${ctx.t('fcfs.badge')}</span><span class="small muted">${ctx.t('fcfs.comeAnyTime')}</span>` : ''}
      <span><a href="${href(ctx, `/doctors/${a.doctor_slug}`)}" dir="auto"><strong>${a.doctor_name}</strong></a> · <span dir="auto">${a.clinic_name}</span></span>
      <span class="muted" dir="auto">${a.clinic_address} · ${district(a)} · ${a.visit_type !== 'new' ? html`<bdi>${visitLabel(ctx, a)}</bdi> · ` : ''}${money(ctx, a.fee_egp, a.doctor_country)}</span>
      ${a.paid_amount !== null && a.paid_method ? paidChip(ctx, { amount: a.paid_amount, method: a.paid_method }, href(ctx, `/appointments/${a.id}/receipt`)) : ''}
      ${a.pay_choice === 'instapay' && a.paid_amount === null && (a.status === 'confirmed' || a.status === 'arrived')
        ? html`<form method="post" action="${href(ctx, `/appointments/${a.id}/pay-ref`)}" class="pay-ref stack-sm">${csrfField(ctx)}
            <span class="small"><strong>${ctx.t('payopt.instapay')}</strong> · ${a.instapay_address ? ctx.t('payopt.sendTo', { fee: money(ctx, a.fee_egp, a.doctor_country), address: a.instapay_address }) : ''}</span>
            <div class="row-wrap"><label class="sr-only" for="ref-${a.id}">${ctx.t('payopt.refLabel')}</label>
              <input id="ref-${a.id}" name="ref" maxlength="40" value="${a.pay_ref ?? ''}" placeholder="${ctx.t('payopt.refLabel')}" dir="ltr" autocomplete="off">
              <button class="btn btn-outline btn-sm" type="submit">${ctx.t('payopt.refSave')}</button></div></form>`
        : ''}
      <div>${statusChip(ctx, a.status)}</div>
    </div>
    <div class="appt-actions">
      <a class="btn btn-primary" href="${a.clinic_maps_url ?? directionsHref(a.clinic_address, a.district_en)}" target="_blank" rel="noopener noreferrer">${icon.directions}${ctx.t('doctor.directions')}</a>
      ${callButtons(ctx, a.clinic_phones)}
      ${a.status === 'confirmed'
        ? html`<form method="post" action="${href(ctx, `/appointments/${a.id}/cancel`)}" class="inline-form">${csrfField(ctx)}
            <button class="btn btn-ghost" type="submit">${ctx.t('appts.cancel')}</button></form>`
        : ''}
    </div>
  </li>`;

  // Reporting a problem with a recent visit (doctor absent, overcharged, wrongly marked as missed…).
  const issueLine = (a: PatientAppointment) => {
    const issue = o.issues?.get(a.id);
    if (issue) {
      return issue.status === 'open'
        ? html`<span class="chip">${ctx.t('issue.reportedChip')}</span>`
        : html`<span class="small"><span class="chip status-confirmed">${ctx.t('issue.resolvedChip')}</span> <bdi class="muted">${issue.note ?? ''}</bdi></span>`;
    }
    return canReport(a, ctx.deps.now()) ? html`<a class="small" href="${href(ctx, `/appointments/${a.id}/issue`)}">${ctx.t('issue.report')}</a>` : '';
  };

  const pastRow = (a: PatientAppointment) => html`<li class="appt-row">
    <div class="stack-sm">
      <strong>${formatDate(a.starts_at, ctx.locale, at(a))} · ${a.queue ? periodText(ctx, { startsAt: a.starts_at, endsAt: a.ends_at }, at(a)) : formatTime(a.starts_at, ctx.locale, at(a))}</strong>
      <span><a href="${href(ctx, `/doctors/${a.doctor_slug}`)}" dir="auto">${a.doctor_name}</a> · <span dir="auto">${a.clinic_name}</span></span>
      <div class="row-wrap">${statusChip(ctx, a.status)}${a.my_rating ? starRow(ctx, a.my_rating) : ''}</div>
      ${a.paid_amount !== null && a.paid_method ? paidChip(ctx, { amount: a.paid_amount, method: a.paid_method }, href(ctx, `/appointments/${a.id}/receipt`)) : ''}
      ${a.pay_choice === 'instapay' && a.paid_amount === null && (a.status === 'confirmed' || a.status === 'arrived')
        ? html`<form method="post" action="${href(ctx, `/appointments/${a.id}/pay-ref`)}" class="pay-ref stack-sm">${csrfField(ctx)}
            <span class="small"><strong>${ctx.t('payopt.instapay')}</strong> · ${a.instapay_address ? ctx.t('payopt.sendTo', { fee: money(ctx, a.fee_egp, a.doctor_country), address: a.instapay_address }) : ''}</span>
            <div class="row-wrap"><label class="sr-only" for="ref-${a.id}">${ctx.t('payopt.refLabel')}</label>
              <input id="ref-${a.id}" name="ref" maxlength="40" value="${a.pay_ref ?? ''}" placeholder="${ctx.t('payopt.refLabel')}" dir="ltr" autocomplete="off">
              <button class="btn btn-outline btn-sm" type="submit">${ctx.t('payopt.refSave')}</button></div></form>`
        : ''}
      ${issueLine(a)}
    </div>
    <div class="appt-actions">
      ${a.status === 'completed'
        ? html`<a class="btn ${a.my_rating ? 'btn-ghost' : 'btn-outline'}" href="${href(ctx, `/appointments/${a.id}/review`)}">${icon.star}${ctx.t(a.my_rating ? 'review.edit' : 'review.rate')}</a>`
        : ''}
      <a class="btn btn-primary" href="${href(ctx, `/doctors/${a.doctor_slug}`, { clinic: a.clinic_id })}#book-title">${icon.repeat}${ctx.t('appts.bookAgain')}</a>
    </div>
  </li>`;

  const waitRow = (w: PatientWaitlistEntry) => {
    const day = formatShortDate(zonedToUtc(w.wanted_date, '12:00', tz), ctx.locale, tz);
    return html`<li class="appt-row${w.status === 'notified' ? ' highlight' : ''}">
      <div class="stack-sm">
        <strong>${day}</strong>
        <span dir="auto">${w.doctor_name} · ${w.clinic_name}</span>
        <span class="${w.status === 'notified' ? 'avail' : 'muted'}">${ctx.t(w.status === 'notified' ? 'waitlist.opened' : 'waitlist.waiting')}</span>
      </div>
      <div class="appt-actions">
        ${w.status === 'notified' ? html`<a class="btn btn-primary" href="${href(ctx, `/doctors/${w.doctor_slug}`, { clinic: w.clinic_id, date: w.wanted_date })}#book-title">${ctx.t('waitlist.bookNow')}</a>` : ''}
        <form method="post" action="${href(ctx, `/waitlist/${w.id}/leave`)}" class="inline-form">${csrfField(ctx)}
          <button class="btn btn-ghost" type="submit">${ctx.t('waitlist.leave')}</button></form>
      </div>
    </li>`;
  };

  const body = html`<div class="container page narrow stack-lg">
    <div class="row-between"><h1>${ctx.t('appts.title')}</h1>
      <div class="row-wrap"><a class="btn btn-primary" href="${href(ctx, '/search')}">${icon.search}${ctx.t('appts.findDoctor')}</a>
      <a class="btn btn-outline" href="${href(ctx, '/symptom-checker')}">${ctx.t('nav.symptomChecker')}</a>
      <a class="btn btn-outline" href="${href(ctx, '/health-record')}">${ctx.t('appts.myDocs')}</a></div></div>
    ${o.notice ? alert('success', ctx.t(o.notice)) : ''}
    ${o.error ? alert('error', ctx.t(o.error)) : ''}
    ${ctx.user && !ctx.user.phoneVerified && ctx.deps.cfg.SMS_PROVIDER !== 'none' ? alert('warning', html`<a href="${href(ctx, '/verify-phone')}">${ctx.t('book.verifyFirst')}</a>`) : ''}
    ${o.needsPassword
      ? html`<div class="alert alert-info row-between" role="status"><span>${ctx.t('password.setPrompt')}</span>
          <a class="btn btn-primary btn-sm" href="${href(ctx, '/account/password')}">${ctx.t('password.setButton')}</a></div>`
      : ''}
    ${o.live?.length ? html`<div class="stack">${o.live.map((v) => queueCard(ctx, v))}</div>` : ''}
    <section class="stack"><h2>${ctx.t('appts.upcoming')}</h2>
      ${upcoming.length ? html`<ul class="appt-list">${upcoming.map(upcomingRow)}</ul>`
        : html`<div class="empty"><p>${ctx.t('appts.none')}</p><a class="btn btn-primary btn-lg" href="${href(ctx, '/search')}">${ctx.t('appts.findDoctor')}</a></div>`}
    </section>
    ${waitlist.length ? html`<section class="stack"><h2>${ctx.t('waitlist.myTitle')}</h2><ul class="appt-list">${waitlist.map(waitRow)}</ul></section>` : ''}
    ${past.length ? html`<section class="stack"><h2>${ctx.t('appts.past')}</h2><ul class="appt-list">${past.map(pastRow)}</ul></section>` : ''}
  </div>`;
  return layout(ctx, { title: `${ctx.t('appts.title')} — ${ctx.t('brand')}`, body, noindex: true });
}

export function reviewPage(ctx: Ctx, t: ReviewTarget, o: { error?: MessageKey; rating?: number | null; comment?: string }): SafeHtml {
  const tz = userTz(ctx);
  const rating = o.rating ?? t.rating ?? 0;
  const comment = o.comment ?? t.comment ?? '';
  const body = html`<div class="container page narrow">
    <div class="panel stack">
      <h1>${ctx.t(t.rating ? 'review.editTitle' : 'review.title')}</h1>
      <p class="lead-sm" dir="auto">${t.doctor_name} · ${t.clinic_name} · ${formatDate(t.starts_at, ctx.locale, tz)}</p>
      ${o.error ? alert('error', ctx.t(o.error)) : ''}
      <form method="post" action="${href(ctx, `/appointments/${t.appointment_id}/review`)}" class="stack">
        ${csrfField(ctx)}
        <fieldset class="stack-sm">
          <legend class="label">${ctx.t('review.ratingLabel')}</legend>
          <div class="star-input">${[5, 4, 3, 2, 1].map(
            (n) => html`<input type="radio" id="rating-${String(n)}" name="rating" value="${String(n)}"${rating === n ? html` checked` : ''} required>
              <label for="rating-${String(n)}" title="${ctx.t('reviews.stars', { n })}">${icon.star}<span class="sr-only">${ctx.t('reviews.stars', { n })}</span></label>`,
          )}</div>
        </fieldset>
        <div class="field">
          <label for="comment">${ctx.t('review.commentLabel')} <span class="muted">(${ctx.t('common.optional')})</span></label>
          <textarea id="comment" name="comment" rows="4" maxlength="${String(MAX_REVIEW_COMMENT)}" aria-describedby="comment-hint" dir="auto">${comment}</textarea>
          <p class="hint" id="comment-hint">${ctx.t('review.commentHint')}</p>
        </div>
        <button class="btn btn-primary btn-lg btn-block" type="submit">${ctx.t('review.submit')}</button>
        <a class="btn btn-ghost btn-block" href="${href(ctx, '/appointments')}">${ctx.t('common.back')}</a>
      </form>
    </div>
  </div>`;
  return layout(ctx, { title: `${ctx.t('review.title')} — ${ctx.t('brand')}`, body, noindex: true });
}

/** Booking for someone without an account: details + consent, then an emailed code. */
export function guestConfirmPage(
  ctx: Ctx,
  target: BookingTarget,
  o: { values?: Record<string, string>; errors?: FieldErrors; error?: MessageKey; services?: ClinicService[] },
): SafeHtml {
  const tz = tzOf(target.country);
  const v = o.values ?? {};
  const bookUrl = href(ctx, '/book', { doctor: target.doctorSlug, clinic: target.clinicId, start: target.startsAt.toISOString() });
  const hasAccountError = o.errors?.['phone'] === 'guest.phoneHasAccount' || o.errors?.['email'] === 'guest.emailHasAccount';
  const body = html`<div class="container page narrow">
    <div class="panel stack">
      <h1>${ctx.t('book.title')}</h1>
      <dl class="summary">
        <div><dt>${ctx.t('book.with')}</dt><dd><a href="${href(ctx, `/doctors/${target.doctorSlug}`)}">${target.doctorName}</a></dd></div>
        <div><dt>${ctx.t('book.when')}</dt><dd>${formatDate(target.startsAt, ctx.locale, tz)} · ${target.queue ? periodText(ctx, target, tz) : formatTime(target.startsAt, ctx.locale, tz)}</dd></div>
        ${target.queue ? html`<div data-testid="book-queue"><dt>${ctx.t('fcfs.badge')}</dt><dd>${ctx.t('fcfs.confirmNote')}</dd></div>` : ''}
        <div><dt>${ctx.t('book.where')}</dt><dd>${target.clinicName}<br><span class="muted">${target.clinicAddress}</span></dd></div>
        ${o.services?.length ? '' : feeRow(ctx, target, { type: 'new', fee: target.fee })}
      </dl>
      <div class="have-account row-between">
        <span>${ctx.t('guest.haveAccount')}</span>
        <a class="btn btn-outline" href="${href(ctx, '/login', { next: bookUrl })}">${ctx.t('nav.signIn')}</a>
      </div>
      <h2 class="h3">${ctx.t('guest.title')}</h2>
      <p class="muted">${ctx.t('guest.lead')}</p>
      ${o.error ? alert('error', ctx.t(o.error)) : ''}
      ${hasAccountError
        ? alert('warning', html`${ctx.t('guest.signInInstead')} <a href="${href(ctx, '/login', { next: bookUrl })}">${ctx.t('nav.signIn')}</a>`)
        : o.errors && Object.keys(o.errors).length
          ? errorSummary(ctx, o.errors)
          : ''}
      <form method="post" action="${href(ctx, '/book/guest')}" class="stack" novalidate>
        ${csrfField(ctx)}
        <input type="hidden" name="clinic" value="${target.clinicId}">
        <input type="hidden" name="start" value="${target.startsAt.toISOString()}">
        ${visitChoice(ctx, { type: 'new', fee: target.fee }, o.services ?? [], v['service'] ?? '', target.country)}
        ${input(ctx, { name: 'fullName', label: ctx.t('auth.fullName'), value: v['fullName'], autocomplete: 'name', maxlength: 120, errors: o.errors, required: true })}
        ${input(ctx, { name: 'phone', label: ctx.t('auth.phone'), type: 'tel', value: v['phone'], autocomplete: 'tel-national', inputmode: 'tel', hint: ctx.t('auth.phoneHint'), errors: o.errors, required: true })}
        ${input(ctx, { name: 'email', label: ctx.t('guest.email'), type: 'email', value: v['email'], autocomplete: 'email', inputmode: 'email', hint: ctx.t('guest.emailHint'), maxlength: 254, errors: o.errors, required: true })}
        <div class="field">
          <label for="reason">${ctx.t('book.reason')} <span class="muted">(${ctx.t('common.optional')})</span></label>
          <textarea id="reason" name="reason" maxlength="200" rows="3" aria-describedby="reason-hint">${v['reason'] ?? ''}</textarea>
          <p class="hint" id="reason-hint">${ctx.t('book.reasonHint')}</p>
        </div>
        ${payChoice(ctx, target, target.fee, v['pay'] ?? '')}
        ${smsEnabled(ctx.deps.cfg)
          ? html`<fieldset class="stack-sm"><legend class="label">${ctx.t('guest.codeBy')}</legend>
              <div class="row-wrap">
                <label class="check"><input type="radio" name="codeBy" value="email"${attrIf(v['codeBy'] !== 'sms', 'checked')}> <span>${ctx.t('guest.codeByEmail')}</span></label>
                <label class="check"><input type="radio" name="codeBy" value="sms"${attrIf(v['codeBy'] === 'sms', 'checked')}> <span>${ctx.t('guest.codeBySms')}</span></label>
              </div></fieldset>`
          : ''}
        ${consentField(ctx, o.errors)}
        <button class="btn btn-primary btn-lg btn-block" type="submit">${ctx.t('guest.sendCode')}</button>
        <p class="hint center">${ctx.t('book.cancelPolicy', { hours: ctx.deps.cfg.CANCEL_CUTOFF_HOURS })}</p>
      </form>
    </div>
  </div>`;
  return layout(ctx, { title: `${ctx.t('book.title')} — ${ctx.t('brand')}`, body, noindex: true });
}

/** Report a problem with a recent visit; an admin reviews it. */
export function issuePage(ctx: Ctx, t: IssueTarget, o: { values?: { category: string; description: string }; error?: MessageKey }): SafeHtml {
  const tz = userTz(ctx);
  const v = o.values ?? { category: '', description: '' };
  const body = html`<div class="container page narrow">
    <form method="post" action="${href(ctx, `/appointments/${t.id}/issue`)}" class="panel stack" novalidate>
      ${csrfField(ctx)}
      <a class="back-link" href="${href(ctx, '/appointments')}">${ctx.t('appts.title')}</a>
      <h1>${ctx.t('issue.title')}</h1>
      <p class="muted"><bdi>${t.doctor_name}</bdi> · ${t.clinic_name} · ${formatDate(t.starts_at, ctx.locale, tz)} ${formatTime(t.starts_at, ctx.locale, tz)}</p>
      ${o.error ? alert('error', ctx.t(o.error)) : ''}
      <fieldset class="stack-sm"><legend class="label">${ctx.t('issue.what')}</legend>
        <div class="choice-list">${ISSUE_CATEGORIES.map(
          (c) => html`<label class="check"><input type="radio" name="category" value="${c}"${v.category === c ? html` checked` : ''} required><span>${ctx.t(`issue.cat.${c}` as MessageKey)}</span></label>`,
        )}</div>
      </fieldset>
      <div class="field">
        <label for="description">${ctx.t('issue.describeLabel')}</label>
        <textarea id="description" name="description" rows="5" minlength="10" maxlength="1000" required>${v.description}</textarea>
        <p class="hint">${ctx.t('issue.hint')}</p>
      </div>
      <button class="btn btn-primary btn-lg btn-block" type="submit">${ctx.t('issue.send')}</button>
    </form>
  </div>`;
  return layout(ctx, { title: `${ctx.t('issue.title')} — ${ctx.t('brand')}`, body, noindex: true });
}
