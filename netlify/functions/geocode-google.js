// /netlify/functions/geocode-google.js
// FlexRoute — house-number fallback geocoder (Google Geocoding API).
//
// Why: OpenStreetMap-based geocoders (Photon, Nominatim) have no entry for many house numbers and then only return pieces of
// the street, which can put a stop kilometres from its real position (8200 Birchmount Road, Markham, was placed 3 km south).
// The app calls this ONLY for a stop that Photon/Nominatim could not place on its exact house number, so call volume is small.
//
// Contract:
//   POST /.netlify/functions/geocode-google
//   Body: { query: "<address>", country: "ca" (optional 2-letter), lat, lon (optional bias) }
//   Response (200): { result: { lat, lon, formatted, kind } | null, reason? }
//   `result` is only returned for a precise match (a rooftop point, or interpolated along the street's number range);
//   street-level or approximate answers are returned as null so the app keeps its own pick.
//
// Key: GOOGLE_GEOCODING_API_KEY, else the existing GOOGLE_VISION_API_KEY (the Geocoding API must be enabled on its project
// and allowed by the key's API restrictions). Missing key / API not enabled -> result null, never an error to the driver.

const { isAuthorizedOrigin, logRejected } = require('./_originCheck');

const TIMEOUT_MS = 5000;
const PRECISE = { ROOFTOP: 1, RANGE_INTERPOLATED: 1 };

exports.handler = async function(event) {
  const cors = { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' };
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' } };
  }
  if (event.httpMethod !== 'POST') return { statusCode: 405, headers: cors, body: JSON.stringify({ error: 'Method not allowed', code: 'METHOD' }) };
  if (!isAuthorizedOrigin(event)) {
    logRejected('geocode-google', event);
    return { statusCode: 403, headers: cors, body: JSON.stringify({ error: 'Forbidden', code: 'BAD_ORIGIN' }) };
  }

  let body;
  try { body = JSON.parse(event.body || '{}'); }
  catch (e) { return { statusCode: 400, headers: cors, body: JSON.stringify({ error: 'Invalid JSON', code: 'BAD_JSON' }) }; }

  const query = String(body.query || '').trim();
  if (!query || query.length > 200) return { statusCode: 400, headers: cors, body: JSON.stringify({ error: 'Bad query', code: 'NO_QUERY' }) };

  const key = process.env.GOOGLE_GEOCODING_API_KEY || process.env.GOOGLE_VISION_API_KEY;
  if (!key) return { statusCode: 200, headers: cors, body: JSON.stringify({ result: null, reason: 'no-key' }) };

  const params = new URLSearchParams({ address: query, key: key, language: 'en' });
  const cc = String(body.country || '').toLowerCase();
  if (/^[a-z]{2}$/.test(cc)) params.set('components', 'country:' + cc.toUpperCase());
  const lat = Number(body.lat), lon = Number(body.lon);
  if (isFinite(lat) && isFinite(lon) && body.lat != null && body.lon != null) {
    params.set('bounds', (lat - 0.6) + ',' + (lon - 0.8) + '|' + (lat + 0.6) + ',' + (lon + 0.8));   // a soft bias, not a filter
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  let data;
  try {
    const resp = await fetch('https://maps.googleapis.com/maps/api/geocode/json?' + params.toString(), { signal: ctrl.signal, headers: { 'Accept-Encoding': 'gzip, deflate' } });
    clearTimeout(timer);
    if (!resp.ok) { console.warn('[FlexRoute] geocode-google upstream', resp.status); return { statusCode: 200, headers: cors, body: JSON.stringify({ result: null, reason: 'upstream' }) }; }
    data = await resp.json();
  } catch (e) {
    clearTimeout(timer);
    return { statusCode: 200, headers: cors, body: JSON.stringify({ result: null, reason: 'timeout' }) };
  }

  if (!data || data.status !== 'OK' || !data.results || !data.results.length) {
    // REQUEST_DENIED / OVER_QUERY_LIMIT etc. land here: log for the owner, say nothing to the driver.
    if (data && data.status && data.status !== 'ZERO_RESULTS') console.warn('[FlexRoute] geocode-google status:', data.status, data.error_message || '');
    return { statusCode: 200, headers: cors, body: JSON.stringify({ result: null, reason: (data && data.status) || 'none' }) };
  }
  const r = data.results[0];
  const kind = r.geometry && r.geometry.location_type;
  const hasNumber = (r.address_components || []).some(c => (c.types || []).indexOf('street_number') >= 0);
  if (!PRECISE[kind] || !hasNumber || r.partial_match) {
    return { statusCode: 200, headers: cors, body: JSON.stringify({ result: null, reason: 'not-precise:' + kind }) };
  }
  const loc = r.geometry.location;
  return { statusCode: 200, headers: cors, body: JSON.stringify({ result: { lat: loc.lat, lon: loc.lng, formatted: r.formatted_address || '', kind: kind } }) };
};
