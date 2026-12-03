import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness, Client, createApprovedDoctor, createPatient, login, type Harness } from '../helpers.js';
import { jpegWithGps } from '../fixtures/images.js';

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.close();
});

const lines = (ls: { medicine: string; form?: string; dose?: string; frequency?: string; duration?: string }[]) => ({
  rx_medicine: ls.map((l) => l.medicine), rx_form: ls.map((l) => l.form ?? ''), rx_dose: ls.map((l) => l.dose ?? ''),
  rx_frequency: ls.map((l) => l.frequency ?? ''), rx_timing: ls.map(() => ''), rx_duration: ls.map((l) => l.duration ?? ''), rx_instructions: ls.map(() => ''),
});

async function doctor() {
  const d = await createApprovedDoctor(h.db);
  await h.db.query('update doctors set records_enabled = true where user_id = $1', [d.id]);
  await h.db.query('update users set phone_verified_at = now() where id = $1', [d.id]);
  const c = new Client(h.baseUrl);
  await login(c, d.phone, d.password);
  return { d, c };
}

test('a doctor sets up a fixed prescription form once (with a photo of the paper) and ticks medicines on a visit', async () => {
  const { d, c } = await doctor();
  await c.get('/en/dashboard/rx-forms/new');
  const form = new FormData();
  form.append('name', 'Chest infection');
  const ls = lines([
    { medicine: 'Augmentin 1 g', form: 'tablet', dose: '1 tablet', frequency: 'twice_daily', duration: '7 days' },
    { medicine: 'Panadol 500 mg', form: 'tablet', dose: '1 tablet', frequency: 'three_daily' },
    { medicine: 'Mucosolvan syrup', form: 'syrup', dose: '5 ml', frequency: 'three_daily' },
  ]);
  for (const [k, vs] of Object.entries(ls)) for (const v of vs) form.append(k, v);
  form.append('photo', new Blob([new Uint8Array(jpegWithGps())], { type: 'image/jpeg' }), 'form.jpg');
  const saved = await c.postMultipart('/en/dashboard/rx-forms', form);
  assert.equal(saved.status, 303, saved.body.slice(0, 400));
  const f = (await h.db.query<{ id: string }>('select id from rx_forms where doctor_id = $1', [d.id])).rows[0]!;
  assert.equal((await c.get(`/en/dashboard/rx-forms/${f.id}/photo`)).status, 200);
  const items = (await h.db.query<{ id: string; medicine: string }>('select id, medicine from rx_form_items where form_id = $1 order by position', [f.id])).rows;
  assert.deepEqual(items.map((i) => i.medicine), ['Augmentin 1 g', 'Panadol 500 mg', 'Mucosolvan syrup']);

  // On a new visit the form shows as tick boxes; tick two, type one more.
  const p = await createPatient(h.db);
  const rec = (await h.db.query<{ id: string }>(
    `insert into patient_records (doctor_id, patient_user_id, full_name, consent_at) values ($1, $2, 'Form Patient', now()) returning id`, [d.id, p.id])).rows[0]!.id;
  const page = await c.get(`/en/dashboard/patients/${rec}/visits/new`);
  assert.match(page.body, /data-testid="rx-forms"/);
  assert.match(page.body, new RegExp(`name="rxform_item" value="${items[0]!.id}"`));
  const visit = await c.post(`/en/dashboard/patients/${rec}/visits`, {
    complaint: 'Cough', rxform_item: [items[0]!.id, items[2]!.id], ...lines([{ medicine: 'Vitamin C 1 g' }]),
  });
  assert.equal(visit.status, 303, visit.body.slice(0, 300));
  const rx = (await h.db.query<{ medicine: string; dose: string | null; frequency: string | null; duration: string | null }>(
    `select i.medicine, i.dose, i.frequency, i.duration from prescription_items i join prescriptions pr on pr.id = i.prescription_id
      join encounters e on e.id = pr.encounter_id where e.record_id = $1 order by i.position`, [rec])).rows;
  assert.deepEqual(rx.map((r) => r.medicine), ['Augmentin 1 g', 'Mucosolvan syrup', 'Vitamin C 1 g'], 'ticked first, then typed; un-ticked left out');
  assert.equal(rx[0]!.duration, '7 days');
  // The patient sees it and can send it to a pharmacy (a normal prescription).
  const pc = new Client(h.baseUrl);
  await login(pc, p.phone, p.password);
  const hr = await pc.get('/en/health-record');
  assert.match(hr.body, /Augmentin 1 g/);
  assert.doesNotMatch(hr.body, /Panadol 500 mg/);
});

test('prescription forms are private to their doctor; ticks of another doctor’s medicines are ignored', async () => {
  const a = await doctor();
  const b = await doctor();
  await a.c.get('/en/dashboard/rx-forms/new');
  assert.equal((await a.c.post('/en/dashboard/rx-forms', { name: 'Mine', ...lines([{ medicine: 'Secret Med 10 mg' }]) })).status, 303);
  const f = (await h.db.query<{ id: string }>('select id from rx_forms where doctor_id = $1', [a.d.id])).rows[0]!;
  const item = (await h.db.query<{ id: string }>('select id from rx_form_items where form_id = $1', [f.id])).rows[0]!;
  assert.equal((await b.c.get(`/en/dashboard/rx-forms/${f.id}`)).status, 404);
  await b.c.get('/en/dashboard/rx-forms');
  assert.equal((await b.c.post(`/en/dashboard/rx-forms/${f.id}/remove`, {})).status, 404);
  const rec = (await h.db.query<{ id: string }>(
    `insert into patient_records (doctor_id, full_name, consent_at) values ($1, 'Other Patient', now()) returning id`, [b.d.id])).rows[0]!.id;
  await b.c.get(`/en/dashboard/patients/${rec}/visits/new`);
  const v = await b.c.post(`/en/dashboard/patients/${rec}/visits`, { complaint: 'x', rxform_item: [item.id], ...lines([{ medicine: '' }]) });
  assert.equal(v.status, 303);
  assert.equal((await h.db.query(`select 1 from prescription_items i join prescriptions p on p.id = i.prescription_id where p.doctor_id = $1`, [b.d.id])).rowCount, 0);
  // Name required, empty form refused, same name refused.
  await a.c.get('/en/dashboard/rx-forms/new');
  assert.equal((await a.c.post('/en/dashboard/rx-forms', { name: '', ...lines([{ medicine: 'X' }]) })).status, 422);
  assert.equal((await a.c.post('/en/dashboard/rx-forms', { name: 'Empty', ...lines([{ medicine: '' }]) })).status, 422);
  assert.match((await a.c.post('/en/dashboard/rx-forms', { name: 'mine', ...lines([{ medicine: 'X' }]) })).body, /already have a form with this name/);
});
