/**
 * The location link a clinic, pharmacy, lab or scan centre pastes for a branch: the "Share" link
 * from any common map app, or plain coordinates ("31.2001, 29.9187").
 *
 * Only known map sites are accepted, always as https, because the link becomes the public
 * "Directions" button: an arbitrary address could send patients to another site.
 * Returns null for an empty value, or 'invalid'.
 */

/** host → the link must start with one of these paths ('' = any path). */
const MAP_SITES: ReadonlyArray<{ host: RegExp; paths: readonly string[] }> = [
  // Google Maps (short share links, maps.google.*, google.com/maps, google.com.eg/maps).
  { host: /^maps\.app\.goo\.gl$/, paths: ['/'] },
  { host: /^goo\.gl$/, paths: ['/maps'] },
  { host: /^maps\.google\.com(\.eg)?$/, paths: [''] },
  { host: /^(www\.)?google\.com(\.eg)?$/, paths: ['/maps'] },
  // Apple Maps.
  { host: /^(maps\.apple\.com|maps\.apple)$/, paths: [''] },
  // Waze.
  { host: /^(www\.|ul\.)?waze\.com$/, paths: [''] },
  // Petal Maps (Huawei phones).
  { host: /^(www\.)?petalmaps\.com$/, paths: [''] },
  // OpenStreetMap.
  { host: /^(www\.)?(openstreetmap\.org|osm\.org)$/, paths: [''] },
  // Bing Maps.
  { host: /^(www\.)?bing\.com$/, paths: ['/maps'] },
  // HERE WeGo.
  { host: /^(wego|share)\.here\.com$/, paths: [''] },
  // Yandex Maps.
  { host: /^(www\.)?yandex\.(com|ru|eu)$/, paths: ['/maps'] },
];

/** "31.2001, 29.9187" (also with Arabic digits or the Arabic comma). */
const COORDS = /^(-?\d{1,2}(?:\.\d+)?)\s*[,،\s]\s*(-?\d{1,3}(?:\.\d+)?)$/;
const ARABIC_DIGITS = /[٠-٩۰-۹]/g;

function coordinatesLink(text: string): string | null | 'invalid' {
  const m = COORDS.exec(text.replace(ARABIC_DIGITS, (d) => String((d.charCodeAt(0) & 0xf) % 10)).replace(/٫/g, '.'));
  if (!m) return null;
  const lat = Number(m[1]);
  const lng = Number(m[2]);
  if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180)) return 'invalid';
  return `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;
}

export function normalizeMapsUrl(raw: string): string | null | 'invalid' {
  const text = raw.trim();
  if (!text) return null;
  if (text.length > 500) return 'invalid';
  const coords = coordinatesLink(text);
  if (coords) return coords;
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return 'invalid';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'invalid';
  if (url.username || url.password || url.port) return 'invalid';
  const host = url.hostname.toLowerCase();
  const site = MAP_SITES.find((s) => s.host.test(host));
  if (!site) return 'invalid';
  const path = url.pathname;
  const pathOk = site.paths.some((p) => p === '' || (p === '/' ? path.length > 1 : path === p || path.startsWith(`${p}/`)));
  // A bare home page (no place in it) is not a location. OpenStreetMap keeps the place after "#".
  if (!pathOk || (path.length <= 1 && !url.search && url.hash.length <= 1)) return 'invalid';
  url.protocol = 'https:';
  return url.toString();
}
