import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness, Client, createApprovedDoctor, login, type Harness } from '../helpers.js';

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.close();
});

test('positions: the workplace is optional; the position still counts towards experience', async () => {
  const d = await createApprovedDoctor(h.db);
  const c = new Client(h.baseUrl);
  await login(c, d.phone, d.password);
  const form = (await c.get('/en/dashboard/profile')).body;
  assert.match(form, /Workplace \(optional\)/);
  assert.doesNotMatch(form, /name="posWorkplace" maxlength="160" required/);

  const year = new Date().getUTCFullYear();
  const res = await c.post('/en/dashboard/profile/positions', { posTitle: 'Consultant cardiologist', posWorkplace: '', posStart: String(year - 8), posEnd: '' });
  assert.equal(res.status, 303, res.body.slice(0, 300));
  const row = (await h.db.query<{ workplace: string | null }>('select workplace from doctor_positions where doctor_id = $1', [d.id])).rows[0]!;
  assert.equal(row.workplace, null);

  // Shown without an empty workplace, and the years count.
  const dash = (await c.get('/en/dashboard/profile')).body;
  assert.match(dash, /<strong>Consultant cardiologist<\/strong><span class="muted"><span dir="ltr">/);
  const profile = (await new Client(h.baseUrl).get(`/en/doctors/${d.slug}`)).body;
  assert.match(profile, /<strong>Consultant cardiologist<\/strong><\/span>/);
  assert.match(profile, /\b[78] years? of experience|\b[78] years?\b/i);

  // A position still needs its title and start year.
  const bad = await c.post('/en/dashboard/profile/positions', { posTitle: '', posWorkplace: 'Hospital', posStart: String(year - 2), posEnd: '' });
  assert.equal(bad.status, 422);
  assert.match(bad.body, /the workplace is optional/);
});

test('doctors: the public profile button shows on the profile pages, not on the day schedule', async () => {
  const d = await createApprovedDoctor(h.db);
  const c = new Client(h.baseUrl);
  await login(c, d.phone, d.password);
  assert.match((await c.get('/en/dashboard/profile')).body, new RegExp(`class="btn btn-outline dash-public-phone" href="/en/doctors/${d.slug}"`));
  assert.doesNotMatch((await c.get('/en/dashboard')).body, /dash-public-phone/);
});
