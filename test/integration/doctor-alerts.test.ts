import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { startHarness, Client, createApprovedDoctor, createPatient, login, firstSlotStart, testPhone, lastEmailCode, type Harness } from '../helpers.js';
import { deliverDoctorAlerts, queueDailyEmails } from '../../src/services/doctorAlerts.js';
import { deliverPending } from '../../src/services/outbox.js';
import { clearVapidCache } from '../../src/services/webPush.js';
import { hashPassword } from '../../src/auth/password.js';

let h: Harness;
before(async () => {
  h = await startHarness();
  clearVapidCache();
});
after(async () => {
  await h.close();
});

function fakeSubscription() {
  const ua = crypto.createECDH('prime256v1');
  ua.generateKeys();
  return { endpoint: `https://fcm.googleapis.com/fcm/send/${crypto.randomBytes(8).toString('hex')}`, p256dh: ua.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') };
}

async function addSecretary(doctorId: string) {
  const phone = testPhone();
  const { rows } = await h.db.query<{ id: string }>(
    `insert into users (role, full_name, phone_e164, password_hash, phone_verified_at) values ('assistant', 'Mona Secretary', $1, $2, now()) returning id`,
    [phone, await hashPassword('secretary-password-1')],
  );
  await h.db.query(`insert into doctor_assistants (user_id, doctor_id, access, joined_at) values ($1, $2, 'schedule', now())`, [rows[0]!.id, doctorId]);
  return { id: rows[0]!.id, phone, password: 'secretary-password-1' };
}

test('doctor and secretary get a phone notification for each online booking and patient cancellation', async () => {
  const d = await createApprovedDoctor(h.db, { name: 'Dr. Alert Owner' });
  const dc = new Client(h.baseUrl);
  await login(dc, d.phone, d.password);

  // The page and the menu item.
  const page = await dc.get('/en/dashboard/notifications');
  assert.equal(page.status, 200);
  assert.match(page.body, /No device gets notifications yet/);
  assert.match(page.body, /data-testid="alert-email"/);
  assert.match((await dc.get('/en/dashboard')).body, /href="\/en\/dashboard\/notifications"/);
  assert.match((await dc.get('/en/dashboard')).body, /data-push-nudge hidden/);

  // Only real push services are accepted.
  assert.equal((await dc.post('/en/dashboard/notifications/subscribe', { ...fakeSubscription(), endpoint: 'https://evil.example/hook' })).status, 422);
  const phone = fakeSubscription();
  assert.equal((await dc.post('/en/dashboard/notifications/subscribe', phone)).status, 200);
  assert.match((await dc.get('/en/dashboard/notifications')).body, /reach 1 of your devices/);

  // Test notification.
  h.push.sent = [];
  assert.match((await dc.post('/en/dashboard/notifications/test', {})).location!, /ok=alertTestSent/);
  assert.equal(h.push.sent.length, 1);
  assert.match(h.push.sent[0]!.payload.url, /\/en\/dashboard\/notifications$/);

  // A secretary turns them on from their own account (saved under their account, not the doctor's).
  const s = await addSecretary(d.id);
  const sc = new Client(h.baseUrl);
  await login(sc, s.phone, s.password);
  const sPage = await sc.get('/en/dashboard/notifications');
  assert.equal(sPage.status, 200);
  assert.doesNotMatch(sPage.body, /data-testid="alert-email"/, 'the morning email is the doctor’s setting');
  const sPhone = fakeSubscription();
  assert.equal((await sc.post('/en/dashboard/notifications/subscribe', sPhone)).status, 200);
  assert.equal((await h.db.query('select 1 from push_subscriptions where user_id = $1', [s.id])).rows.length, 1);
  assert.equal((await sc.post('/en/dashboard/notifications/email', { dailyEmail: 'yes' })).status, 403);

  // A patient books online.
  const p = await createPatient(h.db);
  await h.db.query(`update users set full_name = 'Yasmin Farouk' where id = $1`, [p.id]);
  const pc = new Client(h.baseUrl);
  await login(pc, p.phone, p.password);
  const slot = await firstSlotStart(pc, d.slug);
  await pc.get(`/en/book?doctor=${d.slug}&clinic=${slot.clinic}&start=${encodeURIComponent(slot.start)}`);
  const booked = await pc.post('/en/book', { clinic: slot.clinic, start: slot.start, visitType: 'new' });
  assert.equal(booked.status, 303);
  h.push.sent = [];
  assert.equal(await deliverDoctorAlerts(h.deps), 2);
  assert.equal(await deliverDoctorAlerts(h.deps), 0, 'sent once');
  const byEndpoint = new Map(h.push.sent.map((m) => [m.endpoint, m.payload]));
  const doc = byEndpoint.get(phone.endpoint)!;
  assert.equal(doc.title, 'New booking on Tabeeby', 'in the language the doctor uses the site in');
  assert.match(doc.body, /Yasmin Farouk/);
  assert.match(doc.body, /Test Clinic/);
  assert.match(doc.url, /^\/en\/dashboard\?date=\d{4}-\d{2}-\d{2}$/);
  assert.ok(byEndpoint.get(sPhone.endpoint), 'secretary too');

  // The patient cancels: both hear about it. A doctor's own booking or cancellation sends nothing.
  const appt = (await h.db.query<{ id: string }>('select id from appointments where patient_id = $1', [p.id])).rows[0]!.id;
  assert.equal((await pc.post(`/en/appointments/${appt}/cancel`, {})).status, 303);
  h.push.sent = [];
  assert.equal(await deliverDoctorAlerts(h.deps), 2);
  assert.equal(h.push.sent[0]!.payload.title, 'Booking cancelled by the patient');

  // Profile-only doctor: their notification opens the bookings list; secretary still gets the schedule.
  await h.db.query(`update doctors set plan = 'profile' where user_id = $1`, [d.id]);
  const slot2 = await firstSlotStart(pc, d.slug, 30);
  await pc.get(`/en/book?doctor=${d.slug}&clinic=${slot2.clinic}&start=${encodeURIComponent(slot2.start)}`);
  assert.equal((await pc.post('/en/book', { clinic: slot2.clinic, start: slot2.start, visitType: 'new' })).status, 303);
  h.push.sent = [];
  await deliverDoctorAlerts(h.deps);
  const urls = new Map(h.push.sent.map((m) => [m.endpoint, m.payload.url]));
  assert.equal(urls.get(phone.endpoint), '/en/dashboard/bookings');
  assert.match(urls.get(sPhone.endpoint)!, /^\/en\/dashboard\?date=/);
  assert.equal((await dc.get('/en/dashboard/notifications')).status, 200, 'open on the profile-only plan');

  // The profile-only doctor sees who booked (the cancelled one too, marked), with a number to call.
  const list = await dc.get('/en/dashboard/bookings');
  assert.equal(list.status, 200);
  assert.equal((list.body.match(/data-testid="upc-item"/g) ?? []).length, 2);
  assert.match(list.body, /Yasmin Farouk/);
  assert.match(list.body, /is-cancelled/);
  assert.match(list.body, new RegExp(`href="tel:\\${p.phone}"`));
  assert.match(list.body, /href="\/en\/dashboard\/bookings" aria-current="page"/, 'in the menu');
  assert.equal((await sc.get('/en/dashboard/bookings')).status, 200, 'the secretary may open it too');
  assert.doesNotMatch((await new Client(h.baseUrl).get('/en/dashboard/bookings')).body, /Yasmin/);

  // Nobody with notifications off gets anything queued.
  const quiet = await createApprovedDoctor(h.db);
  const slot3 = await firstSlotStart(pc, quiet.slug);
  await pc.get(`/en/book?doctor=${quiet.slug}&clinic=${slot3.clinic}&start=${encodeURIComponent(slot3.start)}`);
  assert.equal((await pc.post('/en/book', { clinic: slot3.clinic, start: slot3.start, visitType: 'new' })).status, 303);
  assert.equal((await h.db.query('select 1 from push_outbox where user_id = $1', [quiet.id])).rows.length, 0);

  // Another doctor can't remove this doctor's devices.
  const other = await createApprovedDoctor(h.db);
  const oc = new Client(h.baseUrl);
  await login(oc, other.phone, other.password);
  await oc.post('/en/dashboard/notifications/unsubscribe', { endpoint: phone.endpoint });
  assert.equal((await h.db.query('select 1 from push_subscriptions where endpoint = $1', [phone.endpoint])).rows.length, 1);
  await dc.post('/en/dashboard/notifications/unsubscribe', { endpoint: phone.endpoint });
  assert.equal((await h.db.query('select 1 from push_subscriptions where endpoint = $1', [phone.endpoint])).rows.length, 0);

  // Patients can't open the page.
  assert.equal((await pc.get('/en/dashboard/notifications')).status, 403);
});

test('morning email: once a day, from 7am local time, only on days with visits, no patient names', async () => {
  const realNow = h.deps.now;
  try {
    const d = await createApprovedDoctor(h.db, { name: 'Dr. Morning Mail' });
    const email = `morning-${crypto.randomBytes(3).toString('hex')}@example.com`;
    await h.db.query('update users set email = $2 where id = $1', [d.id, email]);
    const p = await createPatient(h.db);
    await h.db.query(`update users set full_name = 'Secret Name' where id = $1`, [p.id]);
    // Two visits on 15 Dec 2026 (Cairo), at 10:00 and 13:00 local.
    for (const at of ['2026-12-15T08:00:00Z', '2026-12-15T11:00:00Z']) {
      await h.db.query(
        `insert into appointments (doctor_id, clinic_id, patient_id, starts_at, ends_at, visit_type, fee_egp) values ($1, $2, $3, $4, $4::timestamptz + interval '30 minutes', 'new', 400)`,
        [d.id, d.clinicId, p.id, at],
      );
    }
    const mails = () => h.email.sent.filter((m) => m.to === email);

    h.deps.now = () => new Date('2026-12-15T04:30:00Z'); // 06:30 Cairo: too early
    await queueDailyEmails(h.deps);
    await deliverPending(h.db, h.sms, 50, h.email);
    assert.equal(mails().length, 0);

    h.deps.now = () => new Date('2026-12-15T05:05:00Z'); // 07:05 Cairo
    await queueDailyEmails(h.deps);
    await queueDailyEmails(h.deps);
    await deliverPending(h.db, h.sms, 50, h.email);
    assert.equal(mails().length, 1, 'once');
    const m = mails()[0]!;
    assert.match(m.subject, /٢/, 'Arabic by default');
    assert.match(m.text, /Test Clinic: ٢/);
    assert.match(m.text, /\/dashboard\/notifications/);
    assert.doesNotMatch(m.text, /Secret Name/);

    // A day without visits: nothing. Turned off: nothing.
    h.deps.now = () => new Date('2026-12-16T05:05:00Z');
    await queueDailyEmails(h.deps);
    await deliverPending(h.db, h.sms, 50, h.email);
    assert.equal(mails().length, 1);

    const dc = new Client(h.baseUrl);
    await login(dc, d.phone, d.password);
    assert.match((await dc.post('/en/dashboard/notifications/email', {})).location!, /ok=alertSaved/);
    assert.equal((await h.db.query<{ daily_email: boolean }>('select daily_email from doctors where user_id = $1', [d.id])).rows[0]!.daily_email, false);
    await h.db.query(
      `insert into appointments (doctor_id, clinic_id, patient_id, starts_at, ends_at, visit_type, fee_egp) values ($1, $2, $3, '2026-12-17T08:00:00Z', '2026-12-17T08:30:00Z', 'new', 400)`,
      [d.id, d.clinicId, p.id],
    );
    h.deps.now = () => new Date('2026-12-17T05:05:00Z');
    await queueDailyEmails(h.deps);
    await deliverPending(h.db, h.sms, 50, h.email);
    assert.equal(mails().length, 1);
  } finally {
    h.deps.now = realNow;
  }
});

test('a doctor adds or changes the email only with a code sent to the new address', async () => {
  const d = await createApprovedDoctor(h.db, { name: 'Dr. New Mail' });
  const dc = new Client(h.baseUrl);
  await login(dc, d.phone, d.password);
  assert.match((await dc.get('/en/dashboard/notifications')).body, /Add your email/);

  const addr = `new-${crypto.randomBytes(3).toString('hex')}@example.com`;
  assert.match((await dc.post('/en/dashboard/notifications/email-change', { email: 'not-an-email' })).location!, /error=guest.emailInvalid/);
  const sent = await dc.post('/en/dashboard/notifications/email-change', { email: addr });
  const codeId = /code=([0-9a-f-]{36})/.exec(sent.location!)![1]!;
  assert.equal((await h.db.query<{ email: string | null }>('select email from users where id = $1', [d.id])).rows[0]!.email, null, 'nothing saved yet');
  assert.match((await dc.get(`/en/dashboard/notifications?code=${codeId}`)).body, /data-testid="email-code"/);

  // Another doctor can't use this code.
  const other = await createApprovedDoctor(h.db);
  const oc = new Client(h.baseUrl);
  await login(oc, other.phone, other.password);
  const code = await lastEmailCode(h, addr);
  assert.doesNotMatch((await oc.get(`/en/dashboard/notifications?code=${codeId}`)).body, /data-testid="email-code"/);
  assert.match((await oc.post('/en/dashboard/notifications/email-confirm', { codeId, code })).location!, /error=emailCode.expired/);

  // A wrong code doesn't save it; the right one does, as confirmed.
  assert.match((await dc.post('/en/dashboard/notifications/email-confirm', { codeId, code: code === '000000' ? '111111' : '000000' })).location!, /error=emailCode.invalid/);
  assert.match((await dc.post('/en/dashboard/notifications/email-confirm', { codeId, code })).location!, /ok=emailConfirmed/);
  const row = (await h.db.query<{ email: string; confirmed: boolean }>('select email, email_verified_at is not null as confirmed from users where id = $1', [d.id])).rows[0]!;
  assert.deepEqual(row, { email: addr, confirmed: true });
  assert.match((await dc.get('/en/dashboard/notifications')).body, /Confirmed/);
  // Used once.
  assert.match((await dc.post('/en/dashboard/notifications/email-confirm', { codeId, code })).location!, /error=emailCode.expired/);

  // Someone else's address can't be taken.
  assert.match((await oc.post('/en/dashboard/notifications/email-change', { email: addr })).location!, /error=alert.email.taken/);
  // Secretaries can't change the doctor's email.
  const s = await addSecretary(d.id);
  const sc = new Client(h.baseUrl);
  await login(sc, s.phone, s.password);
  assert.equal((await sc.post('/en/dashboard/notifications/email-change', { email: 'x@example.com' })).status, 403);
});
