import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness, Client, createApprovedDoctor, createPatient, login, testPhone, firstSlotStart, type Harness } from '../helpers.js';
import { todayIn, zonedToUtc } from '../../src/domain/time.js';

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.close();
});

const MIN = 60_000;
/** A time "now-ish" inside today's Cairo date. */
function anchor(): Date {
  const day = todayIn('Africa/Cairo', new Date());
  const lo = zonedToUtc(day, '02:00', 'Africa/Cairo').getTime();
  const hi = zonedToUtc(day, '21:00', 'Africa/Cairo').getTime();
  return new Date(Math.min(hi, Math.max(lo, Date.now())));
}

async function profileOnlyDoctor() {
  const d = await createApprovedDoctor(h.db, { name: 'Dr. Profile Only' });
  const dc = new Client(h.baseUrl);
  await login(dc, d.phone, d.password);
  const planPage = await dc.get('/en/dashboard/plan');
  assert.match(planPage.body, /Profile only/);
  assert.match(planPage.body, /Profile \+ clinic management system/);
  const saved = await dc.post('/en/dashboard/plan', { plan: 'profile' });
  assert.equal(saved.status, 303);
  return { d, dc };
}

test('profile only: the doctor sees only the profile pages; everything else is closed on the server too', async () => {
  const { dc } = await profileOnlyDoctor();
  const home = await dc.get('/en/dashboard');
  assert.equal(home.status, 303);
  assert.equal(home.location, '/en/dashboard/profile');

  const profile = await dc.get('/en/dashboard/profile');
  assert.equal(profile.status, 200);
  for (const hidden of ['/en/dashboard/patients"', '/en/dashboard/messages"', '/en/dashboard/insights"', '/en/dashboard/results"', '/en/dashboard/income"']) {
    assert.ok(!profile.body.includes(`href="${hidden}`), `menu should not link ${hidden}`);
  }
  assert.match(profile.body, /href="\/en\/dashboard\/team"[^>]*>Secretary</);
  assert.match(profile.body, /href="\/en\/dashboard\/plan"/);
  for (const path of ['/en/dashboard/clinics', '/en/dashboard/hours', '/en/dashboard/team', '/en/dashboard/plan']) {
    assert.equal((await dc.get(path)).status, 200, path);
  }
  for (const path of ['/en/dashboard/patients', '/en/dashboard/messages', '/en/dashboard/insights', '/en/dashboard/income', '/en/dashboard/book', '/en/dashboard/results']) {
    const r = await dc.get(path);
    assert.equal(r.status, 303, path);
    assert.equal(r.location, '/en/dashboard/profile', path);
  }
  await dc.get('/en/dashboard/profile');
  assert.equal((await dc.post('/en/dashboard/patients', { fullName: 'X', consent: 'yes' })).status, 403);
});

test('profile only: the secretary runs the live queue (arrived → with the doctor → finished) and sees no patient files', async () => {
  const { d, dc } = await profileOnlyDoctor();
  const team = await dc.get('/en/dashboard/team');
  assert.doesNotMatch(team.body, /name="access" value="files"/, 'no patient-files access to offer');
  const phone = testPhone();
  const added = await dc.post('/en/dashboard/team', { fullName: 'Sara Secretary', phone: '0' + phone.slice(3), access: 'files' });
  assert.equal(added.status, 200, added.body.slice(0, 300));
  const link = /value="(http[^"]+\/team\/join\/[A-Za-z0-9_-]+)"/.exec(added.body)![1]!;
  const sc = new Client(h.baseUrl);
  const path = new URL(link.replace(/&amp;/g, '&')).pathname;
  await sc.get(path);
  assert.equal((await sc.post(path, { password: 'Secretary-pass-2026' })).status, 303);
  const sid = (await h.db.query<{ id: string; access: string }>(
    'select u.id, a.access from users u join doctor_assistants a on a.user_id = u.id where u.phone_e164 = $1', [phone])).rows[0]!;
  assert.equal(sid.access, 'schedule', 'saved as schedule-only even though "files" was sent');
  // Even a stored "files" access gives no files while the doctor is on profile only.
  await h.db.query(`update doctor_assistants set access = 'files' where user_id = $1`, [sid.id]);
  assert.equal((await sc.get('/en/dashboard/patients')).status, 403);

  // A patient booked for today; the secretary moves them through the visit.
  const me = await createPatient(h.db);
  const t = anchor();
  const appt = (await h.db.query<{ id: string }>(
    `insert into appointments (doctor_id, clinic_id, patient_id, starts_at, ends_at, visit_type, fee_egp) values ($1, $2, $3, $4, $5, 'new', 400) returning id`,
    [d.id, d.clinicId, me.id, t, new Date(t.getTime() + 20 * MIN)])).rows[0]!.id;
  const day = await sc.get('/en/dashboard');
  assert.equal(day.status, 200);
  assert.doesNotMatch(day.body, /\/file"/, 'no "patient file" buttons');
  const pc = new Client(h.baseUrl);
  await login(pc, me.phone, me.password);
  // Nobody ahead: after check-in the patient is next; then they are with the doctor.
  for (const [to, shown] of [['arrived', /You&#39;re next/], ['in_consultation', /With the doctor/]] as const) {
    await sc.get('/en/dashboard');
    const moved = await sc.post(`/en/dashboard/appointments/${appt}/status`, { to });
    assert.equal(moved.status, 303, to);
    assert.doesNotMatch(moved.location ?? '', /error=/, `${to}: ${moved.location}`);
    const wait = await pc.get(`/en/appointments/${appt}/wait`);
    assert.match(wait.body, new RegExp(`aria-current="step"><span class="queue-dot" aria-hidden="true"></span>${shown.source}`), to);
    if (to === 'arrived') assert.match(wait.body, /<li class="done">[^]*?Checked in/);
  }
  await sc.get('/en/dashboard');
  assert.equal((await sc.post(`/en/dashboard/appointments/${appt}/status`, { to: 'completed' })).status, 303);
  const done = (await h.db.query<{ status: string; arrived_at: Date; consult_started_at: Date; completed_at: Date }>(
    'select status, arrived_at, consult_started_at, completed_at from appointments where id = $1', [appt])).rows[0]!;
  assert.equal(done.status, 'completed');
  assert.ok(done.arrived_at && done.consult_started_at && done.completed_at);
});

test('profile only: patients are not offered InstaPay; switching back brings the clinic system and patient files', async () => {
  const { d, dc } = await profileOnlyDoctor();
  await h.db.query(`update doctors set instapay_address = 'dr@instapay' where user_id = $1`, [d.id]);
  const p = await createPatient(h.db);
  const pc = new Client(h.baseUrl);
  await login(pc, p.phone, p.password);
  const slot = await firstSlotStart(new Client(h.baseUrl), d.slug);
  const booking = await pc.get(`/en/book?clinic=${slot.clinic}&start=${encodeURIComponent(slot.start)}`);
  assert.equal(booking.status, 200);
  assert.doesNotMatch(booking.body, /value="instapay"/);

  await dc.get('/en/dashboard/plan');
  const back = await dc.post('/en/dashboard/plan', { plan: 'clinic' });
  assert.equal(back.location, '/en/dashboard?ok=planClinic');
  assert.equal((await dc.get('/en/dashboard')).status, 200);
  assert.equal((await dc.get('/en/dashboard/patients')).status, 200);
  const row = (await h.db.query<{ plan: string; records_enabled: boolean }>('select plan, records_enabled from doctors where user_id = $1', [d.id])).rows[0]!;
  assert.deepEqual(row, { plan: 'clinic', records_enabled: true });
  assert.match((await pc.get(`/en/book?clinic=${slot.clinic}&start=${encodeURIComponent(slot.start)}`)).body, /value="instapay"/);
  assert.equal((await dc.post('/en/dashboard/plan', { plan: 'something' })).status, 303);
  assert.equal((await h.db.query<{ plan: string }>('select plan from doctors where user_id = $1', [d.id])).rows[0]!.plan, 'clinic');
});
