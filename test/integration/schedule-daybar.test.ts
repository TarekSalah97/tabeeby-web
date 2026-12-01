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

test('the schedule day bar: two weeks of days with booking counts, and a month calendar for any date', async () => {
  const d = await createApprovedDoctor(h.db);
  await h.db.query('update users set phone_verified_at = now() where id = $1', [d.id]);
  const p = await createPatient(h.db);
  const today = todayIn('Africa/Cairo', new Date());
  const in2 = addDays(today, 2);
  const in40 = addDays(today, 40);
  // Two bookings in two days, one cancelled (not counted), one in 40 days.
  const book = async (date: string, time: string, status = 'confirmed') => {
    const start = zonedToUtc(date, time, 'Africa/Cairo');
    await h.db.query(
      `insert into appointments (doctor_id, clinic_id, patient_id, starts_at, ends_at, visit_type, fee_egp, status) values ($1, $2, $3, $4, $5, 'new', 300, $6)`,
      [d.id, d.clinicId, p.id, start, new Date(start.getTime() + 20 * 60_000), status]);
  };
  await book(in2, '10:00');
  await book(in2, '11:00');
  await book(in2, '12:00', 'cancelled');
  await book(in40, '10:00');

  const c = new Client(h.baseUrl);
  await login(c, d.phone, d.password);
  const page = await c.get('/en/dashboard');
  assert.equal(page.status, 200);
  const chips = [...page.body.matchAll(/class="day-chip[^"]*" href="([^"]*)" aria-label="([^"]*)"/g)];
  assert.equal(chips.length, 14, 'two weeks of days');
  assert.match(page.body, /class="day-chip[^"]*is-selected[^"]*"[^>]*aria-current="date"/);
  const chipFor = (date: string) => chips.find(([, link]) => (link ?? "").includes(`date=${date}`));
  assert.match(chipFor(in2)![2]!, /2 booking\(s\)/, 'cancelled bookings are not counted');
  assert.match(chipFor(addDays(today, 1))![2]!, /no bookings/);

  // Tapping a day opens it; the day row moves with it.
  const day = await c.get(`/en/dashboard?date=${in2}`);
  assert.match(day.body, new RegExp(`href="/en/dashboard\\?date=${in2}" aria-label="[^"]*" aria-current="date"`));

  // "Choose a date": ?cal opens the calendar on that month, with counts on days that have bookings.
  const month = in40.slice(0, 7);
  const cal = await c.get(`/en/dashboard?cal=${month}`);
  assert.match(cal.body, /<details class="day-picker" id="day-picker" open>/);
  assert.match(cal.body, new RegExp(`href="/en/dashboard\\?date=${in40}" aria-label="[^"]*1 booking\\(s\\)"`));
  assert.doesNotMatch((await c.get('/en/dashboard?cal=2026-13')).body, /id="day-picker" open/, 'a wrong month is ignored');
});
