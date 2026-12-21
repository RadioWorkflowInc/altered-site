// The Altered Radio Network Affiliation Agreement, as structured terms.
// One source for the application page, the completed-agreement view and the approval email.
// Wording carried over from the earlier site's agreement, updated for the current clock
// (3 network minutes and 6 local minutes each hour) and the show's name.
import crypto from 'node:crypto';
import { config } from './config.js';

// Bump this when the wording changes. Each signed agreement records the version it was signed under.
export const AGREEMENT_VERSION = '2026-12';
export const AGREEMENT_TITLE = 'Altered with Fletcher Ford — Radio Network Affiliation Agreement';

export const STATION_TERMS = [
  'Station will accept internet cloud download of the one-hour weekly program "Altered with Fletcher Ford" (the "Program") through the Network\'s affiliate portal.',
  "Station will air each week's Program as produced by the Network, in its entirety, at least one time each week on each station covered by this Agreement, in the air day and time stated for that station (or such other regular weekly slot as Station and Network confirm in writing).",
  'Station will clear all network inventory embedded in the Program (3 minutes per hour). These minutes are sold by, and belong to, the Network. Station may sell and insert local commercials in the 6 minutes of local inventory provided each hour.',
  'Station will not edit, alter, or excerpt Program content, imaging, or branding except to insert local inventory in the breaks provided. Program content remains the property of the Network.',
  'Monthly affidavits are NOT required, but Station will provide airing confirmation as reasonably requested by the Network.',
  'This Agreement applies to any heirs, successors, or subsequent owners of Station.'
];

export const NETWORK_TERMS = [
  "Network will provide the complete, ready-to-air one-hour Program by 5:00 PM Eastern Time each Friday, via the Network's affiliate portal or cloud delivery, at no charge. This is a 100% barter arrangement — no cash fees in either direction.",
  "Market exclusivity: while this Agreement is active, the Network will not affiliate with another station in Station's market as identified above.",
  'Network guarantees Station right of first refusal on future network products.'
];

export const GENERAL_TERMS = [
  "Either party may cancel this Agreement with 30 days' written notice to the other party (email suffices).",
  'This Agreement may be amended only by written mutual consent of both parties.',
  "Electronic execution: Station executes this Agreement on screen with the signature and typed name and title of an authorized representative; the Network records the signer's name, title, date, time, and IP address. THIS AGREEMENT IS NOT BINDING UNTIL APPROVED BY THE NETWORK — approval is recorded in the Network's affiliate system, activates Station's portal access, and is confirmed to Station."
];

export const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** "alteredradio.com · info@alteredradio.com · phone" (phone only when one is set). */
export function networkContact() {
  return ['alteredradio.com', 'info@alteredradio.com', config.networkPhone].filter(Boolean).join(' · ');
}

export const TERMS_UNAVAILABLE_MESSAGE =
  'The original agreement text and Network contact displayed at signing are not available for this record. Current agreement terms are not shown because they cannot be verified as the copy signed.';

const isPlainObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const isNonEmptyStr = (v) => typeof v === 'string' && v.trim().length > 0;
const isClauseList = (v) => Array.isArray(v) && v.length > 0 && v.every(isNonEmptyStr);
const SHA256_RE = /^sha256:[0-9a-f]{64}$/;

/** Stable SHA-256 content identifier over the full server-issued agreement presentation. */
export function termsHash(t) {
  const canonical = JSON.stringify({
    version: t.version,
    title: t.title,
    network_contact: t.network_contact,
    station_terms: t.station_terms,
    network_terms: t.network_terms,
    general_terms: t.general_terms
  });
  return 'sha256:' + crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/** Allowlisted server-issued terms snapshot with its content identifier. */
export function currentTermsSnapshot(source) {
  const raw = source || {
    version: AGREEMENT_VERSION,
    title: AGREEMENT_TITLE,
    network_contact: networkContact(),
    station_terms: STATION_TERMS,
    network_terms: NETWORK_TERMS,
    general_terms: GENERAL_TERMS
  };
  if (!isPlainObj(raw) || !isNonEmptyStr(raw.version) || !isNonEmptyStr(raw.title) || !isNonEmptyStr(raw.network_contact) ||
      !isClauseList(raw.station_terms) || !isClauseList(raw.network_terms) || !isClauseList(raw.general_terms)) {
    throw new Error('Agreement terms source is invalid.');
  }
  const core = {
    version: raw.version,
    title: raw.title,
    network_contact: raw.network_contact,
    station_terms: [...raw.station_terms],
    network_terms: [...raw.network_terms],
    general_terms: [...raw.general_terms]
  };
  return { ...core, content_hash: termsHash(core) };
}

/** Validates a persisted agreement's terms snapshot; returns null for legacy, partial, malformed or mismatched records. */
export function verifiedTermsSnapshot(agreement) {
  if (!isPlainObj(agreement)) return null;
  const t = agreement.terms;
  if (!isPlainObj(t)) return null;
  if (!isNonEmptyStr(t.version) || !isNonEmptyStr(t.title) || !isNonEmptyStr(t.network_contact)) return null;
  if (!isClauseList(t.station_terms) || !isClauseList(t.network_terms) || !isClauseList(t.general_terms)) return null;
  if (typeof t.content_hash !== 'string' || !SHA256_RE.test(t.content_hash)) return null;
  if (!isNonEmptyStr(agreement.version) || agreement.version !== t.version) return null;
  const core = {
    version: t.version,
    title: t.title,
    network_contact: t.network_contact,
    station_terms: [...t.station_terms],
    network_terms: [...t.network_terms],
    general_terms: [...t.general_terms]
  };
  if (termsHash(core) !== t.content_hash) return null;
  return { ...core, content_hash: t.content_hash };
}

export function agreementTerms(source) {
  return { ...currentTermsSnapshot(source), days: DAYS, positions: POSITIONS };
}

const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
const isEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const TIME = /^(1[0-2]|[1-9]):[0-5]\d (AM|PM)$/;
// Accepts "9:00 AM", "9:00am", "09:00 PM", "9 am", "9.30pm" and returns "9:00 AM" style, or '' when it is not a time.
export function normalTime(v) {
  const m = /^\s*(\d{1,2})(?:\s*[:.]\s*(\d{2}))?\s*([AaPp])\.?\s*[Mm]\.?\s*$/.exec(String(v == null ? '' : v));
  if (!m) return '';
  const h = Number(m[1]), min = m[2] || '00';
  if (h < 1 || h > 12 || Number(min) > 59) return '';
  return `${h}:${min} ${m[3].toUpperCase()}M`;
}
export const POSITIONS = ['Owner', 'General Manager', 'Operations Manager', 'Program Director', 'Music Director', 'Traffic Director',
  'Production Director', 'Sales Manager', 'Chief Engineer', 'Office Manager', 'On-Air Host', 'Other'];
const MAX_CONTACTS = 6;
const MAX_SIGNATURE = 60 * 1024; // characters of the data URL
const PNG = /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/;

function contact(c, position) {
  c = c || {};
  return { position: str(c.position, 60) || position || '', name: str(c.name, 80), email: str(c.email, 254).toLowerCase(), phone: str(c.phone, 40) };
}
// Every contact on an application is complete: who they are, what they do, and how to reach them.
function contactError(c, who) {
  if (!c.name) return `Enter the name of ${who}.`;
  if (!c.position) return `Choose the position of ${who}.`;
  if (!isEmail(c.email)) return `Enter a valid email address for ${who}.`;
  if (c.phone.replace(/\D/g, '').length < 7) return `Enter a phone number for ${who}.`;
  return '';
}

/**
 * Checks an affiliate application and its signature. Returns { error, code? } or { application }.
 * `ip`, `now`, and the persisted terms snapshot come from the server, never from the caller.
 */
export function parseApplication(b, { ip, now, terms } = {}) {
  b = isPlainObj(b) ? b : {};
  const current = currentTermsSnapshot(terms);
  const a = {
    station_name: str(b.station_name, 80), licensee: str(b.licensee, 120), address: str(b.address, 200),
    city: str(b.city, 80), website: str(b.website, 200),
    air_day: str(b.air_day, 10), air_time: normalTime(b.air_time),
    program_director: contact(b.program_director, 'Program Director'), traffic_director: contact(b.traffic_director, 'Traffic Director'),
    contacts: [], additional_stations: [],
    // How the station wants each week's show: 'portal' (log in and download) or 'ftp' (its automation pulls it).
    delivery_method: b.delivery_method === 'ftp' ? 'ftp' : 'portal'
  };
  if (!a.station_name) return { error: 'Enter the station name.' };
  if (!a.licensee) return { error: 'Enter the licensee (the company that holds the station license).' };
  if (!a.city) return { error: 'Enter the city of license.' };
  if (!a.address) return { error: 'Enter the company address.' };
  if (!a.website) return { error: 'Enter the station website.' };
  if (!DAYS.includes(a.air_day)) return { error: 'Choose the day the show will air.' };
  if (!TIME.test(a.air_time)) return { error: 'Choose the time the show will air.' };
  for (const [who, c] of [['your programming contact', a.program_director], ['your traffic contact', a.traffic_director]]) {
    const e = contactError(c, who);
    if (e) return { error: e };
  }
  const people = Array.isArray(b.contacts) ? b.contacts : [];
  if (people.length > MAX_CONTACTS) return { error: `List up to ${MAX_CONTACTS} additional contacts.` };
  for (const x of people) {
    const c = contact(x);
    const e = contactError(c, c.name || 'each additional contact');
    if (e) return { error: e };
    a.contacts.push(c);
  }
  const more = Array.isArray(b.additional_stations) ? b.additional_stations : [];
  if (more.length > 10) return { error: 'List up to 10 additional stations. Email us about larger groups.' };
  for (const m of more) {
    const s = { call_letters: str(m && m.call_letters, 20).toUpperCase(), station_name: str(m && m.station_name, 80), city: str(m && m.city, 80),
      market: str(m && m.market, 80), air_day: str(m && m.air_day, 10), air_time: normalTime(m && m.air_time) };
    if (!s.call_letters && !s.station_name && !s.city && !s.market) continue; // an empty row
    if (!s.call_letters || !s.station_name || !s.city || !s.market) return { error: 'Each additional station needs call letters, station name, city of license and market.' };
    if (!DAYS.includes(s.air_day) || !TIME.test(s.air_time)) return { error: `Enter the air day and time for ${s.call_letters}.` };
    a.additional_stations.push(s);
  }
  const signed_name = str(b.signed_name, 80), signed_title = str(b.signed_title, 80), signature = String(b.signature || '');
  if (b.agree !== true) return { error: 'Tick the box to agree to the affiliation agreement.' };
  if (!signed_name || !signed_title) return { error: 'Type the name and title of the person signing.' };
  if (!signature) return { error: 'Sign in the signature box.' };
  if (signature.length > MAX_SIGNATURE || !PNG.test(signature)) return { error: 'The signature could not be read. Clear it and sign again.' };
  const sentVersion = typeof b.agreement_version === 'string' ? b.agreement_version.trim() : '';
  const sentHash = typeof b.agreement_hash === 'string' ? b.agreement_hash.trim() : '';
  if (sentVersion !== current.version || sentHash !== current.content_hash) {
    return {
      error: 'The agreement was updated while this page was open. Reload or review the updated agreement, sign again, and tick the box to agree.',
      code: 'agreement_stale'
    };
  }
  a.agreement = {
    version: current.version,
    terms: {
      version: current.version,
      title: current.title,
      network_contact: current.network_contact,
      station_terms: [...current.station_terms],
      network_terms: [...current.network_terms],
      general_terms: [...current.general_terms],
      content_hash: current.content_hash
    },
    signed_name,
    signed_title,
    signed_at: new Date(now).toISOString(),
    ip: String(ip || ''),
    signature
  };
  return { application: a };
}

const fmt = (iso) => {
  const d = typeof iso === 'string' && iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime())
    ? d.toLocaleString('en-US', { dateStyle: 'long', timeStyle: 'short', timeZone: config.timeZone })
    : null;
};

function recordedVersionOf(g) {
  const top = isNonEmptyStr(g.version) ? g.version.trim() : null;
  const nested = isPlainObj(g.terms) && isNonEmptyStr(g.terms.version) ? g.terms.version.trim() : null;
  if (top && nested && top !== nested) return null;
  return top;
}

/** The completed agreement as the station and the show team see it (no password data). */
export function agreementView(s) {
  if (!s || !s.agreement) return null;
  const g = isPlainObj(s.agreement) ? s.agreement : {};
  const snap = verifiedTermsSnapshot(s.agreement);
  const base = {
    station: {
      call_letters: s.call_letters || '', station_name: s.station_name || '', licensee: s.licensee || '', address: s.address || '',
      city: s.city || '', market: s.market || '', air_day: s.air_day || '', air_time: s.air_time || '',
      additional_stations: Array.isArray(s.additional_stations) ? s.additional_stations.filter(isPlainObj).map((x) => ({ ...x })) : []
    },
    signed_name: typeof g.signed_name === 'string' ? g.signed_name : '',
    signed_title: typeof g.signed_title === 'string' ? g.signed_title : '',
    signed_at: typeof g.signed_at === 'string' ? g.signed_at : null,
    signature: typeof g.signature === 'string' ? g.signature : '',
    approved: !!s.approved,
    approved_at: s.approved_at || null
  };
  if (!snap) {
    return {
      terms_available: false,
      terms_unavailable_reason: TERMS_UNAVAILABLE_MESSAGE,
      version: recordedVersionOf(g),
      content_hash: null,
      title: null,
      network_contact: null,
      station_terms: null,
      network_terms: null,
      general_terms: null,
      ...base
    };
  }
  return {
    terms_available: true,
    version: snap.version,
    content_hash: snap.content_hash,
    title: snap.title,
    network_contact: snap.network_contact,
    station_terms: snap.station_terms,
    network_terms: snap.network_terms,
    general_terms: snap.general_terms,
    ...base
  };
}

/** Plain-text rendering of the completed agreement, for the approval email. */
export function completedAgreementText(s) {
  if (!s || !s.agreement) return '';
  const g = isPlainObj(s.agreement) ? s.agreement : {};
  const snap = verifiedTermsSnapshot(s.agreement);
  const signedName = typeof g.signed_name === 'string' ? g.signed_name.trim() : '';
  const signedTitle = typeof g.signed_title === 'string' ? g.signed_title.trim() : '';
  const who = [signedName, signedTitle].filter(Boolean).join(', ');
  const signedWhen = fmt(g.signed_at);
  const approvedWhen = fmt(s.approved_at);
  const hasValidSig = typeof g.signature === 'string' && PNG.test(g.signature);
  const sigNote = hasValidSig ? ' (signature on file)' : '';
  if (!snap) {
    const recordedVersion = recordedVersionOf(g);
    const signedLine = signedWhen
      ? `Signed electronically on ${signedWhen}${sigNote}\n`
      : (hasValidSig ? 'Signed electronically (signature on file)\n' : '');
    return `AFFILIATION AGREEMENT RECORD — ORIGINAL COPY UNAVAILABLE

${TERMS_UNAVAILABLE_MESSAGE}

STATION: ${s.call_letters || ''}${s.station_name ? ` (${s.station_name})` : ''}${s.licensee ? `, licensee ${s.licensee}` : ''}
${who ? `FOR STATION: ${who}\n` : ''}${signedLine}
FOR NETWORK: Altered with Fletcher Ford${approvedWhen ? `\nApproved and countersigned on ${approvedWhen}` : ''}

${recordedVersion ? `Recorded agreement version: ${recordedVersion} (original copy unavailable)` : 'Recorded agreement version: unavailable'}
`;
  }
  const extra = Array.isArray(s.additional_stations) ? s.additional_stations.filter(isPlainObj) : [];
  const more = extra.length ? `\nADDITIONAL STATIONS COVERED BY THIS AGREEMENT:\n${extra.map((x) =>
    `- ${x.call_letters}${x.station_name ? ` (${x.station_name})` : ''}, licensed to ${x.city}, serving the ${x.market} market, airing ${x.air_day}s at ${x.air_time}`).join('\n')}\n` : '';
  const list = (t) => t.map((x, i) => `${i + 1}. ${x}`).join('\n');
  const signedLine = signedWhen
    ? `Signed electronically on ${signedWhen}${sigNote}`
    : (hasValidSig ? 'Signed electronically (signature on file)' : 'Signed electronically');
  return `${snap.title.toUpperCase()}

NOW COMES Altered with Fletcher Ford ("NETWORK" — ${snap.network_contact}) and ${s.licensee}${s.address ? `, whose address is ${s.address}` : ''}, licensee of radio station ${s.call_letters}${s.station_name ? ` (${s.station_name})` : ''}, licensed to ${s.city}, serving the ${s.market} market ("STATION").

AIR DAY AND TIME: ${s.air_day}s at ${s.air_time} (Station local time)
${more}
STATION AGREES TO THE FOLLOWING:
${list(snap.station_terms)}

NETWORK AGREES TO THE FOLLOWING:
${list(snap.network_terms)}

GENERAL TERMS:
${list(snap.general_terms)}

FOR STATION: ${who}
${signedLine}

FOR NETWORK: Altered with Fletcher Ford${approvedWhen ? `\nApproved and countersigned on ${approvedWhen}` : ''}

Agreement version ${snap.version}
`;
}
