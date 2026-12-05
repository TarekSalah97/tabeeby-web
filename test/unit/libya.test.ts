import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeMobile, formatMobile, isMobileE164 } from '../../src/domain/phone.js';
import { parsePhoneList, phonesForForm, formatPhone, mobileFirst } from '../../src/domain/branchPhones.js';
import { countryOfPhone, tzOf, tzSql } from '../../src/domain/country.js';
import { computeSlots } from '../../src/domain/availability.js';
import { zonedToUtc } from '../../src/domain/time.js';

test('Libyan mobiles: every common way of writing one', () => {
  for (const input of ['0912345678', '912345678', '+218912345678', '00218912345678', '218912345678', '091 234 5678', '٠٩١٢٣٤٥٦٧٨']) {
    assert.equal(normalizeMobile(input), '+218912345678', input);
  }
  assert.equal(normalizeMobile('0942345678'), '+218942345678');
  // Egyptian numbers are unchanged.
  assert.equal(normalizeMobile('01012345678'), '+201012345678');
  // Not mobiles: a Tripoli landline, a wrong prefix, wrong lengths.
  for (const bad of ['0212345678', '0972345678', '091234567', '09123456789']) assert.equal(normalizeMobile(bad), null, bad);
  assert.equal(formatMobile('+218912345678'), '091 234 5678');
  assert.ok(isMobileE164('+218912345678'));
  assert.equal(countryOfPhone('+218912345678'), 'LY');
  assert.equal(countryOfPhone('+201012345678'), 'EG');
});

test('contact numbers are read in the place’s own country', () => {
  // The same digits are a Libyan landline in Tripoli and an Egyptian landline in Egypt.
  assert.deepEqual(parsePhoneList('0212345678', 'LY'), ['+218212345678']);
  assert.deepEqual(parsePhoneList('0212345678', 'EG'), ['+20212345678']);
  // Mobiles of both countries in a Libyan clinic; an explicit +20 / +218 always wins.
  assert.deepEqual(parsePhoneList('0912345678 - 01012345678', 'LY'), ['+218912345678', '+201012345678']);
  assert.deepEqual(parsePhoneList('+218912345678', 'EG'), ['+218912345678']);
  assert.equal(parsePhoneList('0912', 'LY'), 'invalid');
  // Shown back in the form so that saving again keeps the same numbers.
  assert.equal(phonesForForm('+218212345678', ['+201012345678'], 'LY'), '0212345678 - +201012345678');
  assert.equal(phonesForForm('+218912345678', [], 'EG'), '+218912345678');
  assert.equal(formatPhone('+218212345678'), '021 2345678');
  assert.equal(formatPhone('+218912345678'), '091 234 5678');
  assert.deepEqual(mobileFirst(['+218212345678', '+218912345678']), { main: '+218912345678', extra: ['+218212345678'] });
});

test('Libya keeps one clock all year; Egypt moves its clocks in summer', () => {
  assert.equal(tzOf('LY'), 'Africa/Tripoli');
  assert.equal(tzOf('EG'), 'Africa/Cairo');
  // 10:00 on a summer day is an hour apart in the two countries, and the same in winter.
  const summerLy = zonedToUtc('2026-07-15', '10:00', tzOf('LY'));
  const summerEg = zonedToUtc('2026-07-15', '10:00', tzOf('EG'));
  assert.equal(summerLy.getTime() - summerEg.getTime(), 3600_000);
  assert.equal(zonedToUtc('2026-01-15', '10:00', tzOf('LY')).getTime(), zonedToUtc('2026-01-15', '10:00', tzOf('EG')).getTime());
  assert.match(tzSql('d.country_code'), /when 'LY' then 'Africa\/Tripoli'.*else 'Africa\/Cairo'/);
  assert.throws(() => tzSql("x'; drop table users; --"));
});

test('a Libyan clinic opening at 09:00 in summer offers 09:00 Tripoli time (07:00 UTC)', () => {
  const slots = computeSlots({
    rules: [{ clinicId: 'c', weekday: 3, startTime: '09:00', endTime: '10:00', slotMinutes: 30 }],
    busy: [], fromDate: '2026-07-15', days: 1, tz: tzOf('LY'), now: new Date('2026-07-14T00:00:00Z'), minLeadMinutes: 0,
  });
  assert.equal(slots[0]?.startsAt.toISOString(), '2026-07-15T07:00:00.000Z');
});
