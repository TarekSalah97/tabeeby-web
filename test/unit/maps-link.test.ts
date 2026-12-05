import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeMapsUrl } from '../../src/domain/mapsLink.js';

test('maps links: real Google Maps links are kept as https', () => {
  assert.equal(normalizeMapsUrl(''), null);
  assert.equal(normalizeMapsUrl('https://maps.app.goo.gl/AbC123xyz'), 'https://maps.app.goo.gl/AbC123xyz');
  assert.equal(normalizeMapsUrl('maps.app.goo.gl/AbC123xyz'), 'https://maps.app.goo.gl/AbC123xyz');
  assert.equal(normalizeMapsUrl('http://www.google.com/maps/place/Nile+Pharmacy/@31.2,29.9,17z'), 'https://www.google.com/maps/place/Nile+Pharmacy/@31.2,29.9,17z');
  assert.equal(normalizeMapsUrl('https://www.google.com.eg/maps?q=31.2,29.9'), 'https://www.google.com.eg/maps?q=31.2,29.9');
  assert.equal(normalizeMapsUrl('https://maps.google.com/?q=31.2,29.9'), 'https://maps.google.com/?q=31.2,29.9');
  assert.equal(normalizeMapsUrl('https://goo.gl/maps/xyz'), 'https://goo.gl/maps/xyz');
});

test('maps links: anything else is refused', () => {
  for (const bad of [
    'javascript:alert(1)', 'https://evil.com/maps', 'https://google.com.evil.com/maps', 'https://www.google.com/search?q=x',
    'https://maps.app.goo.gl/', 'https://user:pw@maps.app.goo.gl/x', 'https://maps.app.goo.gl:8443/x', 'ftp://maps.google.com/x',
    'https://goo.gl/xyz', 'not a link at all', 'https://' + 'a'.repeat(600),
  ]) assert.equal(normalizeMapsUrl(bad), 'invalid', bad);
});

test('maps links: other map apps are accepted too', () => {
  for (const [given, kept] of [
    ['https://maps.apple.com/?ll=31.2001,29.9187&q=Clinic', 'https://maps.apple.com/?ll=31.2001,29.9187&q=Clinic'],
    ['https://maps.apple/p/AbC.xyz', 'https://maps.apple/p/AbC.xyz'],
    ['https://waze.com/ul/hsv8tx1234', 'https://waze.com/ul/hsv8tx1234'],
    ['https://ul.waze.com/ul?ll=31.2%2C29.9&navigate=yes', 'https://ul.waze.com/ul?ll=31.2%2C29.9&navigate=yes'],
    ['https://www.waze.com/live-map/directions?to=ll.31.2%2C29.9', 'https://www.waze.com/live-map/directions?to=ll.31.2%2C29.9'],
    ['https://www.petalmaps.com/place/?poiId=123', 'https://www.petalmaps.com/place/?poiId=123'],
    ['https://www.openstreetmap.org/#map=18/31.2/29.9', 'https://www.openstreetmap.org/#map=18/31.2/29.9'],
    ['https://osm.org/go/xyz', 'https://osm.org/go/xyz'],
    ['https://www.bing.com/maps?cp=31.2~29.9', 'https://www.bing.com/maps?cp=31.2~29.9'],
    ['https://share.here.com/l/31.2,29.9', 'https://share.here.com/l/31.2,29.9'],
    ['https://yandex.com/maps/-/CDabc', 'https://yandex.com/maps/-/CDabc'],
  ] as const) assert.equal(normalizeMapsUrl(given), kept, given);
});

test('maps links: plain coordinates become a map link', () => {
  const want = 'https://www.google.com/maps/search/?api=1&query=31.2001,29.9187';
  assert.equal(normalizeMapsUrl('31.2001, 29.9187'), want);
  assert.equal(normalizeMapsUrl('31.2001,29.9187'), want);
  assert.equal(normalizeMapsUrl('٣١٫٢٠٠١، ٢٩٫٩١٨٧'), want);
  assert.equal(normalizeMapsUrl('95.1, 29.9'), 'invalid');
});

test('maps links: non-map pages of the same companies are refused', () => {
  for (const bad of ['https://www.bing.com/search?q=x', 'https://yandex.com/search?text=x', 'https://www.openstreetmap.org/', 'https://waze.com', 'https://maps.apple.com/', 'https://evil.com/?q=31.2,29.9', 'https://petalmaps.com.evil.io/x'])
    assert.equal(normalizeMapsUrl(bad), 'invalid', bad);
});
