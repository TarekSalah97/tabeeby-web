import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness, Client, createApprovedDoctor, createPatient, login, firstSlotStart, type Harness } from '../helpers.js';
import { addDays, todayIn } from '../../src/domain/time.js';

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.close();
});

const slotValues = (body: string) => [...body.matchAll(/name="start" value="([^"]+)"/g)].map((m) => m[1]!);

async function doctorClient(opts: Parameters<typeof createApprovedDoctor>[1] = {}) {
  const d = await createApprovedDoctor(h.db, opts);
  const c = new Client(h.baseUrl);
  await login(c, d.phone, d.password);
  await c.get('/en/dashboard/clinics');
  return { d, c };
}

const serviceId = async (clinicId: string, name: string) =>
  (await h.db.query<{ id: string }>('select id from clinic_services where clinic_id = $1 and name = $2', [clinicId, name])).rows[0]!.id;

test('a doctor adds, renames, re-prices and hides services; checks and suggestions', async () => {
  const { d, c } = await doctorClient({ specialty: 'dermatology' });
  const page = await c.get('/en/dashboard/clinics');
  assert.match(page.body, /Other services/);
  assert.match(page.body, /<option value="Laser hair removal session">/, 'suggestions for the specialty');

  assert.equal((await c.post(`/en/dashboard/clinics/${d.clinicId}/services`, { serviceName: 'Laser session', servicePrice: '800' })).status, 303);
  const dup = await c.post(`/en/dashboard/clinics/${d.clinicId}/services`, { serviceName: '  laser   SESSION ', servicePrice: '500' });
  assert.equal(dup.status, 422);
  assert.match(dup.body, /already has a service with this name/);
  assert.equal((await c.post(`/en/dashboard/clinics/${d.clinicId}/services`, { serviceName: 'X', servicePrice: '100' })).status, 422);
  assert.equal((await c.post(`/en/dashboard/clinics/${d.clinicId}/services`, { serviceName: 'Botox', servicePrice: 'free' })).status, 422);
  assert.equal((await c.post(`/en/dashboard/clinics/${d.clinicId}/services`, { serviceName: 'جلسة بلازما', servicePrice: '١٢٠٠' })).status, 303, 'Arabic digits');
  assert.equal((await h.db.query('select price_egp from clinic_services where clinic_id = $1 and name = $2', [d.clinicId, 'جلسة بلازما'])).rows[0]!.price_egp, 1200);

  const laser = await serviceId(d.clinicId, 'Laser session');
  assert.equal((await c.post(`/en/dashboard/services/${laser}`, { serviceName: 'Laser session (full legs)', servicePrice: '950', active: 'yes' })).status, 303);
  const row = (await h.db.query<{ name: string; price_egp: number }>('select name, price_egp from clinic_services where id = $1', [laser])).rows[0]!;
  assert.deepEqual(row, { name: 'Laser session (full legs)', price_egp: 950 });

  // Another doctor cannot add to my clinic or change my service.
  const other = await doctorClient();
  assert.equal((await other.c.post(`/en/dashboard/clinics/${d.clinicId}/services`, { serviceName: 'Hack', servicePrice: '1' })).status, 404);
  assert.equal((await other.c.post(`/en/dashboard/services/${laser}`, { serviceName: 'Hack', servicePrice: '1', active: 'yes' })).status, 404);
  assert.equal((await h.db.query('select price_egp from clinic_services where id = $1', [laser])).rows[0]!.price_egp, 950);

  // Hidden services leave the profile.
  await c.post(`/en/dashboard/services/${laser}`, { serviceName: 'Laser session (full legs)', servicePrice: '950' });
  const profile = await new Client(h.baseUrl).get(`/en/doctors/${d.slug}`);
  assert.doesNotMatch(profile.body, /Laser session/);
  assert.match(profile.body, /جلسة بلازما/);
});

test('a patient books a service: price from the doctor\'s list, name kept on the visit everywhere', async () => {
  const { d, c } = await doctorClient();
  await c.post(`/en/dashboard/clinics/${d.clinicId}/services`, { serviceName: 'Echocardiography', servicePrice: '700' });
  const echo = await serviceId(d.clinicId, 'Echocardiography');
  const p = await createPatient(h.db);
  const pc = new Client(h.baseUrl);
  await login(pc, p.phone, p.password);

  const profile = await pc.get(`/en/doctors/${d.slug}`);
  assert.match(profile.body, /Other services \(1\)/);
  assert.match(profile.body, /Echocardiography/);
  const slot = await firstSlotStart(pc, d.slug);
  const confirm = await pc.get(`/en/book?clinic=${slot.clinic}&start=${encodeURIComponent(slot.start)}`);
  assert.match(confirm.body, /What is the visit for\?/);
  assert.match(confirm.body, new RegExp(`name="service" value="${echo}"`));

  // A service of another clinic, or a made-up id, is refused and nothing is booked.
  const elsewhere = await doctorClient();
  await elsewhere.c.post(`/en/dashboard/clinics/${elsewhere.d.clinicId}/services`, { serviceName: 'Cheap thing', servicePrice: '1' });
  const foreign = await serviceId(elsewhere.d.clinicId, 'Cheap thing');
  const bad = await pc.post('/en/book', { clinic: slot.clinic, start: slot.start, service: foreign });
  assert.equal(bad.status, 409);
  assert.match(bad.body, /no longer offered/);
  assert.equal((await h.db.query('select 1 from appointments where patient_id = $1', [p.id])).rows.length, 0);

  assert.equal((await pc.post('/en/book', { clinic: slot.clinic, start: slot.start, service: echo, fee_egp: '1' })).status, 303);
  const appt = (await h.db.query<{ id: string; visit_type: string; fee_egp: number; service_name: string }>(
    'select id, visit_type, fee_egp, service_name from appointments where patient_id = $1', [p.id])).rows[0]!;
  assert.deepEqual({ ...appt, id: undefined }, { id: undefined, visit_type: 'service', fee_egp: 700, service_name: 'Echocardiography' });

  // A later price change does not change the booked visit.
  await c.post(`/en/dashboard/services/${echo}`, { serviceName: 'Echo', servicePrice: '900', active: 'yes' });
  assert.equal((await h.db.query('select fee_egp from appointments where id = $1', [appt.id])).rows[0]!.fee_egp, 700);
  assert.match((await pc.get('/en/appointments')).body, /Echocardiography/);
  const day = todayIn('Africa/Cairo', new Date(slot.start));
  assert.match((await c.get(`/en/dashboard?date=${day}`)).body, /Echocardiography/);

  // Without a service it is a normal consultation.
  const p2 = await createPatient(h.db);
  const pc2 = new Client(h.baseUrl);
  await login(pc2, p2.phone, p2.password);
  const slot2 = await firstSlotStart(pc2, d.slug);
  await pc2.get(`/en/book?clinic=${slot2.clinic}&start=${encodeURIComponent(slot2.start)}`);
  await pc2.post('/en/book', { clinic: slot2.clinic, start: slot2.start, service: '' });
  assert.equal((await h.db.query('select visit_type from appointments where patient_id = $1', [p2.id])).rows[0]!.visit_type, 'new');
});

test('the clinic books a service by phone at the doctor\'s price', async () => {
  const { d, c } = await doctorClient();
  await c.post(`/en/dashboard/clinics/${d.clinicId}/services`, { serviceName: 'Scaling and polishing', servicePrice: '450' });
  const svc = await serviceId(d.clinicId, 'Scaling and polishing');
  const day = addDays(todayIn('Africa/Cairo', new Date()), 1);
  const page = await c.get(`/en/dashboard/book?date=${day}`);
  assert.match(page.body, new RegExp(`value="svc:${svc}"`));
  const start = slotValues(page.body)[0]!;
  const r = await c.post('/en/dashboard/book', { clinic: d.clinicId, date: day, start, name: 'Mona Walk-in', phone: '01012345679', visitType: `svc:${svc}` });
  assert.equal(r.status, 303);
  const a = (await h.db.query<{ visit_type: string; fee_egp: number; service_name: string }>(
    "select visit_type, fee_egp, service_name from appointments where walk_in_name = 'Mona Walk-in'")).rows[0]!;
  assert.deepEqual(a, { visit_type: 'service', fee_egp: 450, service_name: 'Scaling and polishing' });
});

test('services have Arabic and English names; each page shows its own language; suggestions fill the other', async () => {
  const { d, c } = await doctorClient({ specialty: 'dentistry' });
  await c.post(`/en/dashboard/clinics/${d.clinicId}/services`, { serviceNameAr: 'تبييض الأسنان', serviceName: '', servicePrice: '1500' });
  await c.post(`/en/dashboard/clinics/${d.clinicId}/services`, { serviceNameAr: 'جلسة تلميع خاصة', serviceName: 'Special polish', servicePrice: '400' });
  const rows = (await h.db.query<{ name: string; name_ar: string }>('select name, name_ar from clinic_services where clinic_id = $1 order by price_egp', [d.clinicId])).rows;
  assert.deepEqual(rows, [{ name: 'Special polish', name_ar: 'جلسة تلميع خاصة' }, { name: 'Teeth whitening', name_ar: 'تبييض الأسنان' }]);
  assert.equal((await c.post(`/en/dashboard/clinics/${d.clinicId}/services`, { serviceNameAr: '', serviceName: '', servicePrice: '1' })).status, 422);

  const anon = new Client(h.baseUrl);
  const ar = await anon.get(`/doctors/${d.slug}`);
  assert.match(ar.body, /تبييض الأسنان/);
  assert.doesNotMatch(ar.body, /Teeth whitening/);
  const en = await anon.get(`/en/doctors/${d.slug}`);
  assert.match(en.body, /Teeth whitening/);
  assert.doesNotMatch(en.body, /تبييض الأسنان/);

  // The booking keeps both names; My bookings in Arabic shows the Arabic one.
  const p = await createPatient(h.db);
  const pc = new Client(h.baseUrl);
  await login(pc, p.phone, p.password);
  const slot = await firstSlotStart(pc, d.slug);
  await pc.get(`/book?clinic=${slot.clinic}&start=${encodeURIComponent(slot.start)}`);
  const white = (await h.db.query<{ id: string }>("select id from clinic_services where clinic_id = $1 and name = 'Teeth whitening'", [d.clinicId])).rows[0]!.id;
  await pc.post('/book', { clinic: slot.clinic, start: slot.start, service: white });
  assert.match((await pc.get('/appointments')).body, /تبييض الأسنان/);
  assert.match((await pc.get('/en/appointments')).body, /Teeth whitening/);
});

test('clinic location: a link from any map app (or coordinates) drives the Directions buttons; other sites are refused', async () => {
  const { d, c } = await doctorClient();
  const { rows: dist } = await h.db.query<{ id: number }>("select id from districts where slug = 'smouha'");
  const base = { name: 'Test Clinic', district: String(dist[0]!.id), address: 'Test street 1', fee: '400', active: 'yes' };

  // The form offers the field; a non-map site is refused and nothing changes.
  assert.match((await c.get('/en/dashboard/clinics')).body, /name="mapsUrl"/);
  const bad = await c.post(`/en/dashboard/clinics/${d.clinicId}`, { ...base, mapsUrl: 'https://evil.example/maps' });
  assert.equal(bad.status, 422);
  assert.match(bad.body, /share link from a map app/);
  assert.equal((await h.db.query('select maps_url from clinics where id = $1', [d.clinicId])).rows[0]!.maps_url, null);

  // Waze works; the public profile's Directions buttons open it.
  assert.equal((await c.post(`/en/dashboard/clinics/${d.clinicId}`, { ...base, mapsUrl: 'waze.com/ul/hsv8tx1234' })).status, 303);
  const profile = await new Client(h.baseUrl).get(`/en/doctors/${d.slug}`);
  assert.match(profile.body, /href="https:\/\/waze\.com\/ul\/hsv8tx1234"/);

  // Coordinates become a map link; another doctor can't change this clinic.
  assert.equal((await c.post(`/en/dashboard/clinics/${d.clinicId}`, { ...base, mapsUrl: '31.2001, 29.9187' })).status, 303);
  assert.equal((await h.db.query('select maps_url from clinics where id = $1', [d.clinicId])).rows[0]!.maps_url, 'https://www.google.com/maps/search/?api=1&query=31.2001,29.9187');
  const other = await doctorClient();
  assert.equal((await other.c.post(`/en/dashboard/clinics/${d.clinicId}`, { ...base, mapsUrl: 'https://waze.com/ul/x1' })).status, 404);

  // Emptying the field removes the link; Directions falls back to the address.
  await c.post(`/en/dashboard/clinics/${d.clinicId}`, { ...base, mapsUrl: '' });
  assert.equal((await h.db.query('select maps_url from clinics where id = $1', [d.clinicId])).rows[0]!.maps_url, null);
  assert.match((await new Client(h.baseUrl).get(`/en/doctors/${d.slug}`)).body, /google\.com\/maps\/search\/\?api=1&amp;query=Test%20street%201/);
});
