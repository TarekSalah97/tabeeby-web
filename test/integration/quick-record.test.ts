import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness, Client, createApprovedDoctor, createPatient, login, testPhone, type Harness } from '../helpers.js';
import { jpegWithGps } from '../fixtures/images.js';

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.close();
});

const MIN = 60_000;

async function visit(d: { id: string; clinicId: string }, patientId: string | null, o: { minutesAgo?: number; status?: string; walkIn?: string } = {}) {
  const start = new Date(Date.now() - (o.minutesAgo ?? 30) * MIN);
  return (await h.db.query<{ id: string }>(
    `insert into appointments (doctor_id, clinic_id, patient_id, walk_in_name, walk_in_phone, booked_by, starts_at, ends_at, visit_type, fee_egp, status)
     values ($1, $2, $3, $4, case when $4::text is null then null else '+201099990000' end, $5, $6, $7, 'new', 300, $8) returning id`,
    [d.id, d.clinicId, patientId, o.walkIn ?? null, patientId ? 'patient' : 'doctor', start, new Date(start.getTime() + 20 * MIN), o.status ?? 'completed'])).rows[0]!.id;
}

async function profileDoctor() {
  const d = await createApprovedDoctor(h.db, { name: 'Dr. Paper Only' });
  await h.db.query(`update doctors set plan = 'profile' where user_id = $1`, [d.id]);
  const dc = new Client(h.baseUrl);
  await login(dc, d.phone, d.password);
  return { d, dc };
}

async function secretaryFor(dc: Client) {
  await dc.get('/en/dashboard/team');
  const phone = testPhone();
  const added = await dc.post('/en/dashboard/team', { fullName: 'Nour Secretary', phone: '0' + phone.slice(3), access: 'schedule' });
  const link = /value="(http[^"]+\/team\/join\/[A-Za-z0-9_-]+)"/.exec(added.body)![1]!;
  const sc = new Client(h.baseUrl);
  const path = new URL(link.replace(/&amp;/g, '&')).pathname;
  await sc.get(path);
  await sc.post(path, { password: 'Secretary-pass-2026' });
  return sc;
}

test('the secretary of a profile-only doctor types a prescription and tests into a Tabeeby patient’s record', async () => {
  const { d, dc } = await profileDoctor();
  const sc = await secretaryFor(dc);
  const p = await createPatient(h.db);
  const appt = await visit(d, p.id);

  // The doctor's menu has "Tabeeby visits"; the secretary has an "Add to record" button on the schedule.
  const prof = await dc.get('/en/dashboard/profile');
  assert.match(prof.body, /href="\/en\/dashboard\/quick"[^>]*>Tabeeby visits</);
  const day = await sc.get('/en/dashboard');
  assert.match(day.body, new RegExp(`href="/en/dashboard/quick/${appt}"[^>]*>Add to record<`));

  const list = await sc.get('/en/dashboard/quick');
  assert.equal(list.status, 200);
  assert.match(list.body, new RegExp(`/en/dashboard/quick/${appt}"[^>]*>Add to patient’s record<`));
  await sc.get(`/en/dashboard/quick/${appt}`);
  const empty = await sc.post(`/en/dashboard/quick/${appt}`, { rx_medicine: [''], lab_other: '' });
  assert.equal(empty.status, 422);
  assert.match(empty.body, /Add a photo, a medicine or a test first/);

  const saved = await sc.post(`/en/dashboard/quick/${appt}`, {
    rx_medicine: ['Augmentin 1 g'], rx_form: ['tablet'], rx_dose: ['1 tablet'], rx_frequency: ['twice_daily'], rx_timing: [''], rx_duration: ['7 days'], rx_instructions: [''],
    lab_code: ['cbc'],
  });
  assert.equal(saved.status, 303, saved.body.slice(0, 300));
  assert.equal(saved.location, `/en/dashboard/quick/${appt}?ok=quickSaved`);
  const page = await sc.get(saved.location!);
  assert.match(page.body, /Already in the patient’s record/);
  assert.match(page.body, /Augmentin 1 g/);

  // The patient sees it in their health record and can set reminders.
  const pc = new Client(h.baseUrl);
  await login(pc, p.phone, p.password);
  const hr = await pc.get('/en/health-record');
  assert.match(hr.body, /Augmentin 1 g/);
  assert.match(hr.body, /data-testid="set-reminders"/);
  assert.match((await pc.get('/en/health-record?tab=lab')).body, /Complete blood count|CBC/i);
  // The secretary is recorded as the one who added it.
  const who = await h.db.query(`select 1 from audit_log a join users u on u.id = a.actor_user_id where a.action = 'quick_record.add' and u.full_name = 'Nour Secretary'`);
  assert.equal(who.rowCount, 1);
});

test('the doctor adds a photo of the paper; only that patient can open it', async () => {
  const { d, dc } = await profileDoctor();
  const p = await createPatient(h.db);
  const appt = await visit(d, p.id);
  await dc.get(`/en/dashboard/quick/${appt}`);
  const form = new FormData();
  form.append('photos', new Blob([new Uint8Array(jpegWithGps())], { type: 'image/jpeg' }), 'rx.jpg');
  const saved = await dc.postMultipart(`/en/dashboard/quick/${appt}`, form);
  assert.equal(saved.status, 303, saved.body.slice(0, 300));
  assert.match((await dc.get(`/en/dashboard/quick/${appt}`)).body, /1 photo\(s\) of the paper/);

  const pc = new Client(h.baseUrl);
  await login(pc, p.phone, p.password);
  const hr = await pc.get('/en/health-record');
  assert.match(hr.body, /Photos from your doctor/);
  const photoUrl = /href="(\/en\/health-record\/photos\/[0-9a-f-]{36})"/.exec(hr.body)![1]!;
  assert.equal((await pc.get(photoUrl)).status, 200);
  const other = await createPatient(h.db);
  const oc = new Client(h.baseUrl);
  await login(oc, other.phone, other.password);
  assert.equal((await oc.get(photoUrl)).status, 404);
  assert.match((await oc.get('/en/health-record')).body, /No prescriptions yet|haven’t|no prescriptions/i);
});

test('only recent visits by Tabeeby patients, only for doctors without the full system', async () => {
  const { d, dc } = await profileDoctor();
  const p = await createPatient(h.db);
  const walkIn = await visit(d, null, { walkIn: 'Paper Walk-in' });
  const old = await visit(d, p.id, { minutesAgo: 8 * 24 * 60 });
  const future = await visit(d, p.id, { minutesAgo: -180, status: 'confirmed' });
  for (const id of [walkIn, old, future]) assert.equal((await dc.get(`/en/dashboard/quick/${id}`)).status, 404, id);
  const other = await createApprovedDoctor(h.db);
  const theirs = await visit(other, p.id);
  assert.equal((await dc.get(`/en/dashboard/quick/${theirs}`)).status, 404, 'another doctor’s visit');

  // A doctor on the full clinic system with patient files uses the patient file instead.
  const full = await createApprovedDoctor(h.db);
  await h.db.query(`update doctors set records_enabled = true where user_id = $1`, [full.id]);
  const fc = new Client(h.baseUrl);
  await login(fc, full.phone, full.password);
  assert.equal((await fc.get('/en/dashboard/quick')).status, 404);
  // A clinic-plan doctor whose patient files are off gets "Tabeeby visits" too.
  const filesOff = await createApprovedDoctor(h.db);
  const xc = new Client(h.baseUrl);
  await login(xc, filesOff.phone, filesOff.password);
  assert.match((await xc.get('/en/dashboard')).body, /href="\/en\/dashboard\/quick"/);
  assert.equal((await xc.get('/en/dashboard/quick')).status, 200);
});
