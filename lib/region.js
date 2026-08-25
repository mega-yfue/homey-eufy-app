/**
 * Where the eufy account is registered, and the country list to choose from.
 *
 * This is not cosmetic and it cannot be recovered from. The SDK resolves the account's server shard
 * **before** login, by posting the country code to `estimate_domain` — an unauthenticated call, so
 * the cloud has no account to look up and answers purely from the country. Login then goes to
 * `app-passport-<shard>.eufy.com` and stays there. A wrong country means the account is looked for on
 * the wrong shard and the sign-in fails with nothing in the error to say why.
 *
 * The list comes from **eufy's own published region file** rather than one maintained here, so it
 * cannot drift from what the vendor actually accepts. Its confirmed shape is
 * `{ data: [{ name, phoneCode, code }] }` — 216 entries — but it is undocumented and can be reshaped
 * without warning, so {@link parseRegions} stays tolerant of the other plausible wrappings.
 * `lib/region-fallback.js` is an offline snapshot for when the file cannot be reached.
 */

import { FALLBACK_REGIONS } from './region-fallback.js';

/** eufy's published list of the regions its accounts can belong to. */
export const REGION_URL = 'https://mysecurity.eufylife.com/region.json';

/** What the SDK itself defaults to, so an unreachable list changes nothing about the outcome. */
export const FALLBACK_COUNTRY = 'US';

/**
 * `phoneCode` is present on every entry and deliberately unused: it is for formatting a phone number,
 * not for routing, and eufy's own values for it are wrong in places (Armenia carries American Samoa's,
 * and the two Virgin Islands' are swapped). Only `code` reaches the SDK.
 */

/** Offline snapshot of eufy's list, used only when the live file cannot be read. */
export const FALLBACK_COUNTRIES = FALLBACK_REGIONS;

/**
 * Field names the two-letter code might arrive under. `code` is the confirmed one; the rest are
 * tolerance for a file that could be reshaped. First hit wins.
 */
const CODE_KEYS = ['code', 'country_code', 'countryCode', 'region_code', 'regionCode', 'alpha2', 'iso', 'id'];
/** Field names the display name might arrive under. `name` is the confirmed one. */
const LABEL_KEYS = ['name', 'country_name', 'countryName', 'region_name', 'regionName', 'label', 'title', 'en'];
/** Keys the list might be wrapped in when the top level is an object rather than an array. */
const WRAPPER_KEYS = ['data', 'regions', 'region', 'list', 'items', 'result', 'countries'];

function firstString(entry, keys) {
  for (const key of keys) {
    const value = entry?.[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

/**
 * Pull an array of entries out of whatever shape the file arrived in.
 *
 * Written tolerantly on purpose: the file is the vendor's, undocumented, and can be reshaped without
 * warning. Anything unrecognised yields an empty list, which falls back rather than throwing during
 * pairing.
 */
function entriesOf(payload) {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === 'object') {
    for (const key of WRAPPER_KEYS) {
      const nested = payload[key];
      if (Array.isArray(nested)) return nested;
      // One more level: `{ data: { regions: [...] } }`.
      if (nested && typeof nested === 'object') {
        for (const inner of WRAPPER_KEYS) if (Array.isArray(nested[inner])) return nested[inner];
      }
    }
    // `{ NL: "Netherlands", US: "United States" }`
    const pairs = Object.entries(payload).filter(([k, v]) => /^[A-Za-z]{2}$/.test(k) && typeof v === 'string');
    if (pairs.length) return pairs.map(([id, label]) => ({ code: id, name: label }));
  }
  return [];
}

/**
 * Normalise eufy's region file into `{ id, label }`, sorted by label.
 *
 * An entry with no usable two-letter code is dropped rather than guessed at; an entry with a code but
 * no name falls back to showing the code, which is still selectable.
 *
 * @param {unknown} payload the parsed JSON
 * @returns {{id: string, label: string}[]} empty when nothing usable was found
 */
export function parseRegions(payload) {
  const seen = new Map();
  for (const entry of entriesOf(payload)) {
    if (!entry || typeof entry !== 'object') continue;
    const rawCode = firstString(entry, CODE_KEYS);
    if (!rawCode || !/^[A-Za-z]{2}$/.test(rawCode)) continue;
    const id = rawCode.toUpperCase();
    if (seen.has(id)) continue;
    seen.set(id, { id, label: firstString(entry, LABEL_KEYS) ?? id });
  }
  return [...seen.values()].sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * eufy's region list, or the offline fallback.
 *
 * Never throws and never returns an empty list: pairing cannot proceed without something to pick.
 *
 * @param {object} [opts]
 * @param {typeof fetch} [opts.fetchImpl] injectable, for tests
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<{countries: {id: string, label: string}[], source: 'eufy'|'fallback'}>}
 */
export async function fetchRegions({ fetchImpl = fetch, timeoutMs = 8000 } = {}) {
  try {
    const res = await fetchImpl(REGION_URL, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const countries = parseRegions(await res.json());
    if (countries.length) return { countries, source: 'eufy' };
  } catch {
    // Fall through — an unreachable or reshaped list must not block pairing.
  }
  return { countries: FALLBACK_COUNTRIES.slice().sort((a, b) => a.label.localeCompare(b.label)), source: 'fallback' };
}

/** Whether a value is a two-letter country code this app is willing to send. */
export function isCountryCode(code) {
  return typeof code === 'string' && /^[A-Za-z]{2}$/.test(code);
}

/** Normalise anything the UI or settings hand over into a code the SDK will accept. */
export function normaliseCountry(code) {
  return isCountryCode(code) ? code.toUpperCase() : FALLBACK_COUNTRY;
}
