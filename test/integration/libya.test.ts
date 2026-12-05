import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { startHarness, Client, createApprovedDoctor, createPatient, login, firstSlotStart, type Harness } from '../helpers.js';
import { slotsForDoctors } from '../../src/services/availability.js';
import { formatTime } from '../../src/i18n/index.js';

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.close();
});

const districtId = async (slug: string) => String((await h.db.query<{ id: number }>('select id from districts where slug = $1', [slug])).rows[0]!.id);

test('Libya: Tripoli and Benghazi are offered, marked as Libya', async () => {
  const search = (await new Client(h.baseUrl).get('/en/search')).body;
  assert.match(search, /<optgroup label="Tripoli, Libya">[\s\S]*?Gargaresh/);
  assert.match(search, /<optgroup label="Benghazi, Libya">[\s\S]*?Al Fuwayhat/);
  assert.match((await new Client(h.baseUrl).get('/search')).body, /<optgroup label="طرابلس، ليبيا">/);
});

test('Libya: a clinic in Tripoli makes the doctor Libyan (prices in dinar, Libyan numbers), and clinics can’t mix countries', async () => {
  const d = await createApprovedDoctor(h.db);
  const c = new Client(h.baseUrl);
  await login(c, d.phone, d.password);
  await c.get('/en/dashboard/clinics');
  const tripoli = { name: 'Gargaresh Clinic', district: await districtId('gargaresh'), address: 'Gargaresh street 12', fee: '50', followUpDays: '14', active: 'yes', phone: '021 2345678 - 091 234 5678' };
  const moved = await c.post(`/en/dashboard/clinics/${d.clinicId}`, tripoli);
  assert.equal(moved.status, 303, moved.body.slice(0, 400));
  assert.equal((await h.db.query('select country_code from doctors where user_id = $1', [d.id])).rows[0]!.country_code, 'LY');
  const saved = (await h.db.query<{ phone_e164: string; extra_phones: string[] }>('select phone_e164, extra_phones from clinics where id = $1', [d.clinicId])).rows[0]!;
  assert.equal(saved.phone_e164, '+218212345678');
  assert.deepEqual(saved.extra_phones, ['+218912345678']);

  // The dashboard now speaks dinars, and the form shows the numbers back the same way.
  const form = (await c.get('/en/dashboard/clinics')).body;
  assert.match(form, /Consultation fee \(LYD, optional\)/);
  assert.match(form, /value="0212345678 - 0912345678"/);

  // A second clinic in Egypt is refused: one country per doctor.
  const mixed = await c.post('/en/dashboard/clinics', { ...tripoli, name: 'Smouha Clinic', district: await districtId('smouha'), phone: '' });
  assert.equal(mixed.status, 422);
  assert.match(mixed.body, /must be in the same country/);
  assert.equal((await h.db.query('select count(*)::int as n from clinics where doctor_id = $1', [d.id])).rows[0]!.n, 1);

  // Public profile: dinar prices, the place says Libya, Libyan numbers shown the local way.
  const profile = (await new Client(h.baseUrl).get(`/en/doctors/${d.slug}`)).body;
  assert.match(profile, /LYD 50/);
  const egp = profile.match(/.{0,120}EGP.{0,60}/g);
  assert.equal(egp, null, (egp ?? []).join('\n'));
  assert.match(profile, /Gargaresh, Tripoli, Libya/);
  assert.match(profile, /091 234 5678/);
  assert.match((await new Client(h.baseUrl).get(`/doctors/${d.slug}`)).body, /٥٠ د\.ل/);
});

test('Libya: slots follow Tripoli time (an hour apart from Cairo in summer)', async () => {
  const eg = await createApprovedDoctor(h.db);
  const ly = await createApprovedDoctor(h.db, { district: 'gargaresh' });
  await h.db.query("update doctors set country_code = 'LY' where user_id = $1", [ly.id]);
  // Both open at midnight local time every day; on a summer day Cairo is UTC+3, Tripoli UTC+2.
  const slots = await slotsForDoctors(h.db, h.deps.cfg, [eg.id, ly.id], { fromDate: '2027-07-14', days: 1, now: new Date('2027-07-01T00:00:00Z') });
  assert.equal(slots.get(eg.id)![0]!.startsAt.toISOString(), '2027-07-13T21:00:00.000Z');
  assert.equal(slots.get(ly.id)![0]!.startsAt.toISOString(), '2027-07-13T22:00:00.000Z');
});

test('Libya: a Libyan patient signs up with a +218 number and books a Libyan doctor in dinars', async () => {
  const doctor = await createApprovedDoctor(h.db, { district: 'al-fuwayhat' });
  await h.db.query("update doctors set country_code = 'LY' where user_id = $1", [doctor.id]);
  const phone = `+2189${crypto.randomInt(1, 6)}${String(crypto.randomInt(0, 10_000_000)).padStart(7, '0')}`;
  const c = new Client(h.baseUrl);
  await c.get('/en/signup');
  const res = await c.post('/en/signup', { fullName: 'Salem Libyan', phone: '0' + phone.slice(4), password: 'Benghazi-harbour-sunset-27', consent: 'yes' });
  assert.equal(res.status, 303, res.body.slice(0, 500));
  const user = (await h.db.query<{ id: string }>('select id from users where phone_e164 = $1', [phone])).rows[0];
  assert.ok(user, 'stored with +218');
  await h.db.query('update users set phone_verified_at = now() where id = $1', [user.id]);

  const slot = await firstSlotStart(c, doctor.slug);
  const confirm = await c.get(`/en/book?doctor=${doctor.slug}&clinic=${slot.clinic}&start=${encodeURIComponent(slot.start)}`);
  assert.equal(confirm.status, 200);
  assert.match(confirm.body, /LYD 400/);
  assert.ok(confirm.body.includes(formatTime(new Date(slot.start), 'en', 'Africa/Tripoli')));
  const booked = await c.post('/en/book', { clinic: slot.clinic, start: slot.start, reason: '' });
  assert.equal(booked.status, 303, booked.body.slice(0, 300));
  assert.match((await c.get('/en/appointments')).body, /LYD 400/);
});

test('Libya: a lab in Benghazi gets Libyan numbers, dinar prices and refuses an Egyptian branch', async () => {
  const phone = `+2189${crypto.randomInt(1, 6)}${String(crypto.randomInt(0, 10_000_000)).padStart(7, '0')}`;
  const c = new Client(h.baseUrl);
  await c.get('/en/facilities/join');
  const f = new FormData();
  for (const [k, v] of Object.entries({
    kind: 'lab', name: `Benghazi Lab ${crypto.randomBytes(2).toString('hex')}`, licenceNumber: '', contactName: 'Omar Faraj',
    phone: '0' + phone.slice(4), email: `l${crypto.randomBytes(3).toString('hex')}@example.com`, password: 'Benghazi-harbour-sunset-27', consent: 'yes',
  })) f.append(k, v);
  const join = await c.postMultipart('/en/facilities/join', f);
  assert.equal(join.status, 303, join.body.slice(0, 400));
  const id = (await h.db.query<{ user_id: string; country_code: string }>('select f.user_id, f.country_code from facilities f join users u on u.id = f.user_id where u.phone_e164 = $1', [phone])).rows[0]!;
  assert.equal(id.country_code, 'LY');

  const base = { name: 'Main branch', address: 'Venice street, near the square', days: ['0', '1', '2', '3', '4', '5', '6'], opens: '09:00', closes: '22:00', active: 'yes' };
  const ok = await c.post('/en/facility/branches', { ...base, district: await districtId('al-fuwayhat'), phone: '061 1234567' });
  assert.equal(ok.status, 303, ok.body.slice(0, 400));
  assert.equal((await h.db.query('select phone_e164 from facility_branches where facility_id = $1', [id.user_id])).rows[0]!.phone_e164, '+218611234567');
  const egypt = await c.post('/en/facility/branches', { ...base, name: 'Cairo branch', district: await districtId('smouha'), phone: '' });
  assert.equal(egypt.status, 422);
  assert.match(egypt.body, /must be in the same country/);
  assert.match((await c.get('/en/facility/prices')).body, /<span class="input-suffix">LYD<\/span>/);
});
