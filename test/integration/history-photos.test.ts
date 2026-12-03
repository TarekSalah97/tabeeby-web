import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness, Client, createApprovedDoctor, login, type Harness } from '../helpers.js';
import { jpegWithGps } from '../fixtures/images.js';

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.close();
});

async function doctorWithFile() {
  const d = await createApprovedDoctor(h.db);
  await h.db.query('update doctors set records_enabled = true where user_id = $1', [d.id]);
  await h.db.query('update users set phone_verified_at = now() where id = $1', [d.id]);
  const rec = (await h.db.query<{ id: string }>(
    `insert into patient_records (doctor_id, full_name, phone_e164, consent_at) values ($1, 'Paper Patient', '+201011112222', now()) returning id`, [d.id])).rows[0]!.id;
  const c = new Client(h.baseUrl);
  await login(c, d.phone, d.password);
  return { d, c, rec };
}
const upload = async (c: Client, rec: string, n = 1) => {
  await c.get(`/en/dashboard/patients/${rec}`);
  const form = new FormData();
  for (let i = 0; i < n; i++) form.append('photos', new Blob([new Uint8Array(jpegWithGps())], { type: 'image/jpeg' }), `h${i}.jpg`);
  return c.postMultipart(`/en/dashboard/patients/${rec}/history-photos`, form);
};

test('paper history: with the setting on, the latest sheet opens first in the patient file', async () => {
  const { c, rec, d } = await doctorWithFile();
  // Setting on the Plan page.
  const plan = await c.get('/en/dashboard/plan');
  assert.match(plan.body, /I write the patient’s history on paper/);
  assert.equal((await c.post('/en/dashboard/plan/paper-history', { paperHistory: 'yes' })).status, 303);
  assert.equal((await h.db.query<{ paper_history: boolean }>('select paper_history from doctors where user_id = $1', [d.id])).rows[0]!.paper_history, true);

  const empty = await c.get(`/en/dashboard/patients/${rec}`);
  assert.match(empty.body, /No photo of the history yet/);
  assert.equal((await upload(c, rec)).status, 303);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await upload(c, rec)).status, 303);
  const file = await c.get(`/en/dashboard/patients/${rec}`);
  // The history comes before the typed details, newest sheet shown big, both as thumbnails.
  assert.ok(file.body.indexOf('id="history"') < file.body.indexOf('Personal'), 'history first');
  const ids = (await h.db.query<{ id: string }>('select id from record_history_photos where record_id = $1 order by created_at desc', [rec])).rows.map((r) => r.id);
  assert.match(file.body, new RegExp(`<figure class="hist-main"><a href="/en/dashboard/history-photos/${ids[0]}"`));
  assert.equal((file.body.match(/class="hist-thumb[ "]/g) ?? []).length, 2);
  // Picking an older one shows it big.
  assert.match((await c.get(`/en/dashboard/patients/${rec}?h=${ids[1]}`)).body, new RegExp(`<figure class="hist-main"><a href="/en/dashboard/history-photos/${ids[1]}"`));
  // The photo opens for the doctor only.
  assert.equal((await c.get(`/en/dashboard/history-photos/${ids[0]}`)).status, 200);
  const other = await doctorWithFile();
  assert.equal((await other.c.get(`/en/dashboard/history-photos/${ids[0]}`)).status, 404);
  assert.equal((await upload(other.c, rec)).status, 404, 'cannot add to another doctor’s file');
  // Remove.
  await c.get(`/en/dashboard/patients/${rec}`);
  assert.equal((await c.post(`/en/dashboard/history-photos/${ids[0]}/remove`, {})).status, 303);
  assert.equal((await c.get(`/en/dashboard/history-photos/${ids[0]}`)).status, 404);
});

test('paper history: with the setting off, photos still show, below the typed details; non-photos are refused', async () => {
  const { c, rec } = await doctorWithFile();
  assert.equal((await upload(c, rec)).status, 303);
  const file = await c.get(`/en/dashboard/patients/${rec}`);
  assert.ok(file.body.indexOf('id="history"') > file.body.indexOf('Personal'), 'history after the details');
  await c.get(`/en/dashboard/patients/${rec}`);
  const form = new FormData();
  form.append('photos', new Blob([new TextEncoder().encode('not an image')], { type: 'image/jpeg' }), 'x.jpg');
  const bad = await c.postMultipart(`/en/dashboard/patients/${rec}/history-photos`, form);
  assert.equal(bad.status, 303);
  assert.match(bad.location ?? '', /error=vphoto\.invalid/);
});

test('paper doctors: the visit notes are a photo (typing optional); a photo-only visit saves and shows the photo first', async () => {
  const { c, rec, d } = await doctorWithFile();
  await h.db.query('update doctors set paper_history = true where user_id = $1', [d.id]);
  const page = await c.get(`/en/dashboard/patients/${rec}/visits/new`);
  assert.match(page.body, /Visit notes \(photo\)/);
  assert.match(page.body, /Or type the notes instead/);
  // A non-photo stops the save; nothing is written.
  const bad = new FormData();
  bad.append('photos', new Blob([new TextEncoder().encode('nope')], { type: 'image/jpeg' }), 'x.jpg');
  const refused = await c.postMultipart(`/en/dashboard/patients/${rec}/visits`, bad);
  assert.equal(refused.status, 422);
  assert.equal((await h.db.query('select 1 from encounters where record_id = $1', [rec])).rowCount, 0);
  // A photo alone is enough.
  await c.get(`/en/dashboard/patients/${rec}/visits/new`);
  const form = new FormData();
  form.append('photos', new Blob([new Uint8Array(jpegWithGps())], { type: 'image/jpeg' }), 'notes.jpg');
  const saved = await c.postMultipart(`/en/dashboard/patients/${rec}/visits`, form);
  assert.equal(saved.status, 303, saved.body.slice(0, 300));
  const visit = await c.get(saved.location!);
  assert.match(visit.body, /Visit notes \(photo\)/);
  assert.match(visit.body, /<figure class="hist-main"><a href="\/en\/dashboard\/visit-photos\//);
  assert.doesNotMatch(visit.body, /<dt>Chief complaint<\/dt>/, 'no empty typed rows');
  assert.match((await c.get(`/en/dashboard/patients/${rec}`)).body, /Notes on paper \(1 photo\(s\)\)/);
});

test('doctors who type: the form is unchanged and an empty visit is still refused', async () => {
  const { c, rec } = await doctorWithFile();
  const page = await c.get(`/en/dashboard/patients/${rec}/visits/new`);
  assert.doesNotMatch(page.body, /Visit notes \(photo\)/);
  const empty = await c.post(`/en/dashboard/patients/${rec}/visits`, { complaint: '' });
  assert.equal(empty.status, 422);
  assert.match(empty.body, /Nothing to save yet/);
});
