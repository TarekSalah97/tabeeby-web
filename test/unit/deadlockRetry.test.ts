import { test } from 'node:test';
import assert from 'node:assert/strict';
import { retryOnDeadlock, PgError } from '../../src/db/db.js';

const deadlock = () => new PgError({ C: '40P01', M: 'deadlock detected' });

test('a deadlocked booking is tried once more; other errors and a second deadlock are not hidden', async () => {
  let calls = 0;
  assert.equal(await retryOnDeadlock(async () => (++calls === 1 ? Promise.reject(deadlock()) : 'booked')), 'booked');
  assert.equal(calls, 2);

  calls = 0;
  await assert.rejects(retryOnDeadlock(async () => { calls++; throw deadlock(); }), /deadlock/);
  assert.equal(calls, 2, 'retried only once');

  calls = 0;
  await assert.rejects(retryOnDeadlock(async () => { calls++; throw new PgError({ C: '23P01', M: 'overlap' }); }), /overlap/);
  assert.equal(calls, 1, 'a normal "slot taken" is not retried');
});
