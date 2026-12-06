/**
 * The location link a clinic, pharmacy, lab or scan centre adds for a branch: any web link they
 * choose (a map app's Share link, their own site, a social page…), or plain coordinates
 * ("31.2001, 29.9187"), which become a map link.
 *
 * Only real web addresses are kept (never javascript:, data: and the like, which could run code in
 * a patient's browser), always as https. Returns null for an empty value, or 'invalid'.
 */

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
  // "www.example.com/x" → https://…; another scheme (javascript:, data:…) is refused.
  if (/^[a-z][a-z0-9+.-]*:/i.test(text) && !/^https?:\/\//i.test(text)) return 'invalid';
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return 'invalid';
  }
  if (url.username || url.password) return 'invalid';
  // A web address has a dot in its name ("example.com"), not just a word.
  if (!/^[^.\s]+(\.[^.\s]+)+$/.test(url.hostname)) return 'invalid';
  url.protocol = 'https:';
  const out = url.toString();
  return out.length > 500 ? 'invalid' : out;
}
