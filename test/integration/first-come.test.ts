import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness, Client, createApprovedDoctor, createPatient, login, type Harness } from '../helpers.js';
import { addDays, todayIn, zonedToUtc } from '../../src/domain/time.js';

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.close();
});

const TZ = 'Africa/Cairo';

/** The first period chip on the profile: its booking link's start. */
function firstPeriod(body: string): string | null {
  const m = /<a class="slot period" href="[^"]*start=([^"&]+)"/.exec(body.replace(/&amp;/g, '&'));
  return m ? decodeURIComponent(m[1]!) : null;
}

test('first come, first served: the doctor turns it on per clinic; patients book a period with a limit; seen by arrival', async () => {
  const d = await createApprovedDoctor(h.db, { name: 'Dr. Queue Clinic' });
  // Tomorrow only: one period 16:00–20:00 (Cairo).
  const day = addDays(todayIn(TZ, new Date()), 1);
  const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
  await h.db.query('delete from schedule_rules where clinic_id = $1', [d.clinicId]);
  await h.db.query(`insert into schedule_rules (clinic_id, weekday, start_time, end_time, slot_minutes) values ($1, $2, '16:00', '20:00', 15)`, [d.clinicId, weekday]);

  const dc = new Client(h.baseUrl);
  await login(dc, d.phone, d.password);
  await dc.get('/en/dashboard/clinics');
  const district = (await h.db.query<{ district_id: number }>('select district_id from clinics where id = $1', [d.clinicId])).rows[0]!.district_id;
  const form = { name: 'Test Clinic', district: String(district), address: 'Test street 1', fee: '400', phone: '', active: 'yes', followUpDays: '14' };
  const noMax = await dc.post(`/en/dashboard/clinics/${d.clinicId}`, { ...form, queueMode: 'yes', queueMax: '' });
  assert.equal(noMax.status, 422);
  assert.match(noMax.body, /how many patients can book each period/);
  assert.equal((await dc.post(`/en/dashboard/clinics/${d.clinicId}`, { ...form, queueMode: 'yes', queueMax: '2' })).status, 303);
  assert.match((await dc.get('/en/dashboard/clinics')).body, /name="queueMode" value="yes" checked/);

  // The profile says so and offers the period with its places.
  const visitor = new Client(h.baseUrl);
  let profile = await visitor.get(`/en/doctors/${d.slug}?date=${day}`);
  assert.match(profile.body, /data-testid="clinic-queue"/);
  assert.match(profile.body, /2 places left/);
  const start = firstPeriod(profile.body)!;
  assert.equal(start, zonedToUtc(day, '16:00', TZ).toISOString());

  const book = async (p: { phone: string; password: string }) => {
    const c = new Client(h.baseUrl);
    await login(c, p.phone, p.password);
    const confirm = await c.get(`/en/book?doctor=${d.slug}&clinic=${d.clinicId}&start=${encodeURIComponent(start)}`);
    return { c, confirm, res: await c.post('/en/book', { clinic: d.clinicId, start, visitType: 'new' }) };
  };
  const [p1, p2, p3] = [await createPatient(h.db), await createPatient(h.db), await createPatient(h.db)];
  const b1 = await book(p1);
  assert.match(b1.confirm.body, /data-testid="book-queue"/);
  assert.match(b1.confirm.body, /in the order they arrive/);
  assert.equal(b1.res.status, 303);
  const b2 = await book(p2);
  assert.equal(b2.res.status, 303, 'period bookings may overlap each other');
  // Full: no longer offered, and refused.
  profile = await visitor.get(`/en/doctors/${d.slug}?date=${day}`);
  assert.notEqual(firstPeriod(profile.body), start, 'the full period is no longer offered');
  const b3 = await book(p3);
  assert.match(b3.res.location ?? b3.res.body, /slotUnavailable|no longer available/, 'refused');
  const rows = (await h.db.query<{ queue: boolean; starts_at: Date; ends_at: Date }>('select queue, starts_at, ends_at from appointments where doctor_id = $1', [d.id])).rows;
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.queue && r.ends_at.toISOString() === zonedToUtc(day, '20:00', TZ).toISOString()));

  // The patient's list shows the period and how it works.
  const list = await b1.c.get('/en/appointments');
  assert.match(list.body, /data-testid="appt-queue"/);
  assert.match(list.body, /Come any time in this period/);

  // The clinic can still add someone (the limit is for online booking).
  const cb = await dc.post('/en/dashboard/book', { clinic: d.clinicId, date: day, start, name: 'Walk In', phone: '01012345679', visitType: 'new' });
  assert.equal(cb.status, 303);
  assert.equal((await h.db.query('select 1 from appointments where doctor_id = $1 and queue', [d.id])).rows.length, 3);

  // Arrival order decides the turn, not booking order.
  const ids = (await h.db.query<{ id: string; patient_id: string | null }>('select id, patient_id from appointments where doctor_id = $1', [d.id])).rows;
  const id1 = ids.find((r) => r.patient_id === p1.id)!.id;
  const id2 = ids.find((r) => r.patient_id === p2.id)!.id;
  await h.db.query(`update appointments set status = 'arrived', arrived_at = now() - interval '10 minutes' where id = $1`, [id2]);
  await h.db.query(`update appointments set status = 'arrived', arrived_at = now() - interval '5 minutes' where id = $1`, [id1]);
  const sched = await dc.get(`/en/dashboard?date=${day}`);
  assert.match(sched.body, /data-testid="queue-cell"/);
  const pos2 = sched.body.indexOf(`/appointments/${id2}/`);
  const pos1 = sched.body.indexOf(`/appointments/${id1}/`);
  assert.ok(pos2 > 0 && pos1 > pos2, 'who arrived first is listed first');
  assert.match(sched.body, /No\. 1/);
  assert.match(sched.body, /No\. 2/);
});
