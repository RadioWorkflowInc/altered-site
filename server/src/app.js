import crypto from 'node:crypto';
import { pipeline } from 'node:stream';
import express from 'express';
import multer from 'multer';
import archiver from 'archiver';
import { config } from './config.js';
import { sign, verify, hashPassword, checkPassword, safeEqual, stationId } from './auth.js';
import { sendMail, mailEnabled } from './mail.js';
import { agreementTerms, agreementView, completedAgreementText, parseApplication, verifiedTermsSnapshot } from './agreement.js';
import { ftpBuddyEnabled, provisionStationFtp, pushShowToFtpDrop, revokeStationFtp, rotateStationFtpPassword, setStationFtpStatus } from './ftpbuddy.js';

const SESSION_TTL = 30 * 24 * 3600;
const DOWNLOAD_TTL = 5 * 60;
const RESET_TTL = 60 * 60;
const VERIFY_TTL = 3 * 24 * 3600;
const REGISTER_TTL = 14 * 24 * 3600;
const CURRENT_TTL_MS = 60 * 1000; // how long the public current show is kept in memory
// Per account, on top of the per-address limiter: after 10 wrong passwords a login is locked
// for 15 minutes, doubling for each lock in a row up to a day. Only a trusted device gets past
// a lock (other tries during it are not recorded); a device stops being trusted after 5
// wrong passwords in a row.
const LOGIN_POLICY = { max: 10, lockMs: 15 * 60 * 1000, maxLockMs: 24 * 3600 * 1000, deviceMaxFails: 5 };
const DEVICE_TTL_MS = 90 * 24 * 3600 * 1000, DEVICE_MAX = 10, DEVICE_COOKIE = 'altered_device';
const DELIVERY_MAX_SENDS = 5, DELIVERY_WINDOW_MS = 24 * 3600 * 1000; // confirmation emails per station
const REGISTER_MAX_CONFIRMS = 200, REGISTER_WINDOW_MS = 24 * 3600 * 1000; // sign-up confirmation emails, all callers, per instance
const REGISTER_PER_ADDRESS = 20; // sign-ups per address in REGISTER_WINDOW_MS
const MAX_FILE_BYTES = 30 * 1024 * 1024; // Cloud Run caps a request at 32 MB

const pad2 = (n) => String(n).padStart(2, '0');
export const fileName = (num, n) => `ALT${num}-${pad2(n)}.mp3`;
const fileKey = (num, n) => `shows/${num}/${fileName(num, n)}`;
const isEmail = (s) => typeof s === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) && s.length <= 254;
const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s + 'T00:00:00Z'));

function today() {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', { timeZone: config.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function longDate(iso) {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' }).format(new Date(iso + 'T12:00:00Z'));
}

// Where show notices go: the delivery address only once it has been confirmed.
// (Addresses saved before confirmation existed have no delivery_email_ok and are ignored.)
const deliveryTo = (s) => (s.delivery_email_ok && s.delivery_email) || s.email;
const confirmedDelivery = (s) => (s.delivery_email_ok && s.delivery_email) || null;

function publicStation(s) {
  return {
    id: s.id, email: s.email, call_letters: s.call_letters, market: s.market, format: s.format,
    contact_name: s.contact_name, auto_delivery: !!s.auto_delivery, delivery_email: confirmedDelivery(s), delivery_email_pending: s.delivery_email_pending || null,
    approved: !!s.approved, is_admin: !!s.is_admin, created_at: s.created_at,
    station_name: s.station_name || '', licensee: s.licensee || '', city: s.city || '', air_day: s.air_day || '', air_time: s.air_time || '',
    // The signature image itself is only sent by the agreement routes.
    agreement: s.agreement ? {
      version: typeof s.agreement.version === 'string' ? s.agreement.version : null,
      signed_name: typeof s.agreement.signed_name === 'string' ? s.agreement.signed_name : '',
      signed_title: typeof s.agreement.signed_title === 'string' ? s.agreement.signed_title : '',
      signed_at: typeof s.agreement.signed_at === 'string' ? s.agreement.signed_at : null
    } : null,
    approved_at: s.approved_at || null,
    delivery_method: s.delivery_method || 'portal',
    ftp_host: s.ftp_host || null,
    ftp_username: s.ftp_username || null,
    // Only true once someone at the login address pressed the link in the welcome email
    // (or used a password reset sent there). Older logins never proved it.
    email_verified: s.email_verified === true
  };
}
// What the show team sees about a station: the application as well.
function adminStation(s) {
  return { ...publicStation(s), address: s.address || '', website: s.website || '',
    program_director: s.program_director || null, traffic_director: s.traffic_director || null, contacts: s.contacts || [],
    additional_stations: s.additional_stations || [], signed_ip: s.agreement && typeof s.agreement.ip === 'string' ? s.agreement.ip : null,
    delivery_method: s.delivery_method || 'portal' };
}
function publicShow(s) {
  return {
    number: s.number, title: s.title || '', air_date: s.air_date || null, summary: s.summary || '',
    status: s.status, published_at: s.published_at || null,
    total_seconds: Math.round((s.breaks || []).reduce((t, b) => t + (Number(b.seconds) || 0), 0) * 100) / 100,
    breaks: (s.breaks || []).slice().sort((a, b) => a.n - b.n).map((b) => ({
      n: b.n, title: b.title || '', seconds: Number(b.seconds) || 0, has_file: !!b.has_file, file_name: fileName(s.number, b.n)
    }))
  };
}
function onAir(shows) {
  const t = today();
  return shows.filter((s) => s.status === 'published' && s.air_date && s.air_date <= t)
    .sort((a, b) => (a.air_date < b.air_date ? 1 : -1))[0] || null;
}

// Who the limiter counts. One IPv6 customer normally holds a whole /64 (some a /48), so
// those addresses count as one; IPv4 (and IPv4 mapped into IPv6) count per address.
export function clientKey(ip, v6Bits = 64) {
  ip = String(ip || '').replace(/%.*$/, '');
  if (!ip.includes(':') || /^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(ip)) return ip;
  const [head, tail] = ip.split('::');
  const h = head ? head.split(':') : [], t = tail ? tail.split(':') : [];
  const groups = ip.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return groups.slice(0, v6Bits / 16).map((g) => (parseInt(g, 16) || 0).toString(16)).join(':') + '::/' + v6Bits;
}

// Small in-memory limiter. Per instance, which is enough to blunt password guessing.
// One limiter per route, keyed on the caller only, so other spellings of the same
// path (case, trailing slash) share one count.
// When the table grows past maxKeys, expired entries are swept first; only if it is
// still too big are the least recently seen callers dropped. Live counts are never
// wiped wholesale, and memory stays bounded.
export function limiter(max, windowMs, { maxKeys = 20000, now: clock = Date.now, v6Bits = 64 } = {}) {
  const hits = new Map(); // insertion order = least recently seen first
  let lastPrune = 0;
  const prune = (now) => {
    for (const [key, list] of hits) if (now - list[list.length - 1] >= windowMs) hits.delete(key);
    lastPrune = now;
  };
  // Counts one try for `key`; false once `max` were counted in the window.
  const take = (key) => {
    const now = clock();
    const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
    hits.delete(key); // re-insert so this caller becomes the most recently seen
    if (list.length >= max) { hits.set(key, list); return false; }
    list.push(now); hits.set(key, list);
    if (hits.size > maxKeys) {
      // Sweep at most once a second so a full table does not cost a scan on every request.
      if (now - lastPrune >= 1000) prune(now);
      for (const k of hits.keys()) { if (hits.size <= maxKeys) break; hits.delete(k); }
    }
    return true;
  };
  const mw = (req, res, next) => take(mw.key(req)) ? next() : tooMany(res);
  mw.key = (req) => clientKey(req.ip, v6Bits);
  mw.take = take;
  mw.size = () => hits.size;
  return mw;
}

const tooMany = (res) => res.status(429).json({ error: 'Too many tries. Wait a few minutes and try again.' });

export function createApp({ store, files, registerMaxConfirms = REGISTER_MAX_CONFIRMS, clock = Date.now, requireAgreement = config.requireAgreement, termsSource = null }) {
  const currentTerms = () => (typeof termsSource === 'function' ? termsSource() : termsSource);
  const app = express();
  // Cloud Run has exactly one proxy in front (the Google front end), which appends the
  // real client address to X-Forwarded-For. Trust that one hop only; anything further
  // left in the header was written by the client and is ignored.
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  // ---- CORS: only the website may call this API from a browser ----
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    const any = config.allowedOrigins.includes('*');
    if (origin && (any || config.allowedOrigins.includes(origin))) {
      res.setHeader('Access-Control-Allow-Origin', any ? '*' : origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Max-Age', '600');
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
  });
  app.use(express.json({ limit: '100kb' }));

  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
  const bad = (res, code, error) => res.status(code).json({ error });

  // ---- who is calling ----
  async function stationFrom(token, purpose) {
    const data = verify(token, purpose);
    if (!data) return null;
    const s = await store.getStation(data.sub);
    if (!s || (s.pw_v || 0) !== (data.v || 0)) return null;
    return s;
  }
  const auth = wrap(async (req, res, next) => {
    const h = req.headers.authorization || '';
    const s = await stationFrom(h.startsWith('Bearer ') ? h.slice(7) : '', 'session');
    if (!s) return bad(res, 401, 'Please log in again.');
    req.station = s; next();
  });
  const approved = (req, res, next) => (req.station.approved || req.station.is_admin) ? next() : bad(res, 403, 'Your access is waiting for approval.');
  const admin = (req, res, next) => req.station.is_admin ? next() : bad(res, 403, 'This is for the show team only.');
  // Downloads are browser form posts (so the file streams straight to disk), which cannot set
  // a header. They carry a short-lived token in the form body, never in the address, so it
  // stays out of request logs and browser history.
  const formBody = express.urlencoded({ extended: false, limit: '4kb' });
  const download = wrap(async (req, res, next) => {
    const s = await stationFrom(String((req.body || {}).t || ''), 'download');
    if (!s || !(s.approved || s.is_admin)) return bad(res, 401, 'This download link has expired. Go back to the portal and press download again.');
    req.station = s; next();
  });
  const session = (s) => sign({ sub: s.id, p: 'session', v: s.pw_v || 0 }, SESSION_TTL);

  // Device tokens let a browser that logged in before still log in while strangers' wrong
  // passwords have the login locked. A token is signed, like a login token, for one account
  // and a random value `n`; only a hash of `n` is stored on the account, and removing it there
  // ends the token. Being signed, a token can be checked before anything is read from the
  // store. It is offered as an HttpOnly cookie and also returned in the answer: the pages call
  // this service from another site, where browsers drop its cookies, so the pages keep it
  // next to the login token and send it back with the login.
  const hashDevice = (n) => crypto.createHash('sha256').update(n).digest('hex');
  function deviceFor(id, n = crypto.randomBytes(18).toString('base64url')) {
    return { token: sign({ sub: id, p: 'device', n }, DEVICE_TTL_MS / 1000), entry: { h: hashDevice(n), exp: new Date(Date.now() + DEVICE_TTL_MS).toISOString(), fails: 0 } };
  }
  // The first validly signed device token for account `id` this caller sent (in the body or
  // the cookie), as { h: hash of n, n }, or null. Only one is looked at per request.
  function sentDevice(req, id) {
    const sent = [String((req.body || {}).device || '')];
    for (const part of String(req.headers.cookie || '').split(';')) {
      const [k, v] = part.trim().split('=');
      if (k === DEVICE_COOKIE && v) sent.push(v);
    }
    for (const t of sent) {
      const d = t && t.length <= 2000 ? verify(t, 'device') : null;
      if (d && d.sub === id && typeof d.n === 'string' && d.n.length <= 64) return { h: hashDevice(d.n), n: d.n };
    }
    return null;
  }
  const loggedIn = (res, s, device) => {
    res.setHeader('Set-Cookie', `${DEVICE_COOKIE}=${device}; Max-Age=${DEVICE_TTL_MS / 1000}; Path=/api/login; HttpOnly; Secure; SameSite=Lax`);
    res.json({ token: session(s), station: publicStation(s), device });
  };

  // ---- public ----
  app.get('/api/health', (req, res) => res.type('text').send('ok'));

  // What the public home page may show: the episode on the air now. No files, nothing loaded ahead.
  // Every visitor asks for it, so the answer is kept in memory for a minute and callers that
  // arrive while it is being loaded share one load. Saving or publishing a show drops it.
  let current = { at: 0, value: null, pending: null };
  const forgetCurrent = () => { current = { at: 0, value: null, pending: null }; };
  function currentShow() {
    const c = current;
    if (Date.now() - c.at < CURRENT_TTL_MS) return Promise.resolve(c.value);
    if (!c.pending) {
      c.pending = store.listShows().then((shows) => {
        const s = onAir(shows), p = s && publicShow(s);
        const value = p ? { number: p.number, title: p.title, summary: p.summary, air_date: p.air_date, breaks: p.breaks.map((b) => ({ n: b.n, title: b.title, seconds: b.seconds })) } : null;
        Object.assign(c, { at: Date.now(), value });
        return value;
      }).finally(() => { c.pending = null; });
    }
    return c.pending;
  }
  // The kept copy is per instance: saving a show clears it only on the instance that took
  // the save, so other instances may serve the old answer for up to CURRENT_TTL_MS
  // (plus the browser's max-age below).
  app.get('/api/current-show', limiter(60, 60 * 1000), wrap(async (req, res) => {
    const value = await currentShow();
    res.setHeader('Cache-Control', 'public, max-age=10');
    res.json(value);
  }));

  // Sign-up: 10 per 15 minutes and 20 a day per address (IPv6 per /48 for the day), so one
  // address can use at most a tenth of the daily confirmation emails.
  app.post('/api/register', limiter(10, 15 * 60 * 1000, { now: clock }), limiter(REGISTER_PER_ADDRESS, REGISTER_WINDOW_MS, { now: clock, v6Bits: 48 }), wrap(async (req, res) => {
    const b = req.body || {}, email = str(b.email, 254).toLowerCase(), password = String(b.password || '');
    if (!isEmail(email)) return bad(res, 400, 'Enter a valid email address.');
    if (password.length < 8 || password.length > 200) return bad(res, 400, 'Choose a password of 8 characters or more.');
    const call = str(b.call_letters, 20).toUpperCase(), market = str(b.market, 80);
    if (!call || !market) return bad(res, 400, 'Call letters and market are required.');
    // The affiliation agreement, signed on screen as part of the application. The time and
    // address recorded with the signature are the server's, not anything the page sent.
    let application = null;
    if (b.application || requireAgreement) {
      const parsed = parseApplication(b.application, { ip: req.ip, now: Date.now(), terms: currentTerms() });
      if (parsed.error) return res.status(400).json({ error: parsed.error, ...(parsed.code ? { code: parsed.code } : {}) });
      application = parsed.application;
      if (!str(b.format, 40)) return bad(res, 400, 'Choose your station format.');
      if (!str(b.contact_name, 80)) return bad(res, 400, 'Enter your name.');
    }
    const station = {
      ...(application || {}),
      // Tokens carry pw_v. Starting it at the clock (not 0) means tokens from a login that was
      // deleted earlier never work on a new login at the same address.
      email, password_hash: await hashPassword(password), pw_v: Date.now(),
      call_letters: call, market, format: str(b.format, 40), contact_name: str(b.contact_name, 80),
      auto_delivery: b.auto_delivery !== false, delivery_email: null,
      approved: false, is_admin: false, email_verified: false, created_at: new Date().toISOString()
    };
    const id = stationId(email);
    if (!(await store.createStation(id, station))) return bad(res, 409, 'That email already has a login. Use Log in, or reset the password.');
    // Anyone can type any address here, so the show team hears about the request only once
    // someone at that address confirms it. If the confirmation cannot be emailed, they hear
    // now, with the address marked unverified.
    // The email goes to whatever address was typed, so it carries nothing the caller wrote, and
    // all sign-ups together get only so many a day. Over that, the request is kept (the upload
    // page lists it as unconfirmed) and the show team is told once.
    if (!takeConfirm()) {
      if (!confirms.told) {
        confirms.told = true;
        console.warn(JSON.stringify({ msg: 'sign-up confirmation cap reached', max: registerMaxConfirms }));
        if (config.notifyEmail) await sendMail({ to: config.notifyEmail, subject: 'Altered: too many sign-ups today',
          text: `More than ${registerMaxConfirms} station sign-ups came in to one server instance within a day, so it is not sending confirmation emails for now. Check the new requests on ${config.siteUrl}/upload.html before approving any.` });
      }
      return res.status(201).json({ ok: true, confirm_sent: false });
    }
    const t = sign({ sub: id, p: 'register', e: email, c: station.created_at }, REGISTER_TTL);
    const sent = await sendMail({ to: email, subject: 'Confirm your email for the Altered station portal',
      text: `Someone asked for an Altered with Fletcher Ford station login with this email address.\n\nConfirm within two weeks so the show team can approve it:\n\n${config.siteUrl}/affiliates.html#confirm=${t}\n\nIf you did not ask for this, ignore this email.` });
    if (!sent) await notifyRequest(station, false);
    res.status(201).json({ ok: true, confirm_sent: !!sent });
  }));

  // Sign-up confirmation emails sent in the current window. In memory, so each instance
  // counts its own (the service-wide limit is this times the number of instances).
  let confirms = { since: 0, n: 0, told: false };
  function takeConfirm() {
    const now = Date.now();
    if (now - confirms.since >= REGISTER_WINDOW_MS) confirms = { since: now, n: 0, told: false };
    if (confirms.n >= registerMaxConfirms) return false;
    confirms.n++; return true;
  }

  async function notifyRequest(s, verified) {
    if (!config.notifyEmail) return;
    const note = verified ? 'The station confirmed this email address.' : 'This email address is NOT verified: nobody has proved they can read it.';
    await sendMail({ to: config.notifyEmail, subject: `Altered: ${s.call_letters} (${s.market}) requested access${verified ? '' : ' (email unverified)'}`,
      text: `${s.contact_name || 'Someone'} at ${s.call_letters}, ${s.market} (${s.format || 'format not given'}) requested station access.\nEmail: ${s.email}\n${note}\n\nApprove or decline: ${config.siteUrl}/upload.html` });
  }

  // The link from the sign-up email. No login needed: the signed token is the proof.
  app.post('/api/register/confirm', limiter(20, 15 * 60 * 1000), wrap(async (req, res) => {
    const data = verify(String((req.body || {}).token || ''), 'register');
    const s = data ? await store.getStation(data.sub) : null;
    if (!s || s.email !== data.e || s.created_at !== data.c) return bad(res, 400, 'This confirmation link has expired. Email info@alteredradio.com for help.');
    if (s.email_verified !== true) {
      await store.updateStation(s.id, { email_verified: true });
      if (!s.approved && !s.is_admin) await notifyRequest(s, true);
    }
    res.json({ ok: true, call_letters: s.call_letters });
  }));

  // Login tries are limited per address (IPv6 per /48). A browser that sends a device token
  // this login still trusts is limited per device instead, so neighbours on a shared address
  // cannot use up its tries. A signed token the login no longer trusts (dropped after wrong
  // passwords, pushed out, or from before a reset) is charged to its own count and the
  // address's, so old tokens cannot be used to get more tries or new devices.
  const loginByAddress = limiter(10, 15 * 60 * 1000, { v6Bits: 48 }), loginByDevice = limiter(10, 15 * 60 * 1000);
  app.post('/api/login', wrap(async (req, res) => {
    const b = req.body || {}, email = str(b.email, 254).toLowerCase();
    const id = isEmail(email) ? stationId(email) : null;
    const token = id ? sentDevice(req, id) : null, now = Date.now();
    if (!(token ? loginByDevice.take(token.h) : loginByAddress.take(loginByAddress.key(req)))) return tooMany(res);
    const s = id ? await store.getStation(id) : null;
    const trusted = !!(token && s && (s.devices || []).some((d) => d.h === token.h && Date.parse(d.exp) > now));
    if (token && !trusted && !loginByAddress.take(loginByAddress.key(req))) return tooMany(res);
    // Compare against a dummy hash when the account is missing so timing does not reveal it.
    const ok = await checkPassword(String(b.password || ''), s ? s.password_hash : '$2a$11$C6UzMDM.H6dfI/f/IKcEeO5uYQq9sNnS9Lr7hVY3ZV0JbWcP1W1yS');
    if (!s) return bad(res, 401, 'That email and password do not match.');
    // After too many wrong passwords the account is locked, whichever addresses they came
    // from. During a lock only a browser this login trusts (a device token for this account)
    // may log in. Everyone else gets 429, and their try is not recorded at all, right password
    // or wrong, so nothing about it can be learned from the answer, its timing, or the lock.
    const fresh = deviceFor(s.id);
    const lockedOut = () => bad(res, 429, 'Too many wrong passwords for this login. Try again later, or reset the password.');
    if (Date.parse(s.login_locked_until || 0) > now && !trusted) return lockedOut();
    const r = await store.loginAttempt(s.id, { ok, pwV: s.pw_v || 0, sent: token ? [token.h] : [], policy: LOGIN_POLICY, fresh: fresh.entry, maxDevices: DEVICE_MAX });
    if (r.result === 'locked') return lockedOut();
    if (r.result !== 'ok') return bad(res, 401, 'That email and password do not match.');
    // A device that was used keeps its value and gets a token good for another 90 days.
    loggedIn(res, s, r.device === fresh.entry.h ? fresh.token : deviceFor(s.id, token.n).token);
  }));

  app.post('/api/password/forgot', limiter(5, 15 * 60 * 1000), wrap(async (req, res) => {
    const email = str((req.body || {}).email, 254).toLowerCase();
    if (!mailEnabled() && process.env.NODE_ENV !== 'test') return bad(res, 503, 'Password reset by email is not turned on yet. Email info@alteredradio.com and we will reset it for you.');
    const s = isEmail(email) ? await store.getStation(stationId(email)) : null;
    if (s) {
      const t = sign({ sub: s.id, p: 'reset', v: s.pw_v || 0 }, RESET_TTL);
      await sendMail({ to: s.email, subject: 'Reset your Altered station password',
        text: `Use this link within one hour to choose a new password:\n\n${config.siteUrl}/affiliates.html#reset=${t}\n\nIf you did not ask for this, ignore this email.` });
    }
    res.json({ ok: true }); // same answer whether or not the account exists
  }));

  app.post('/api/password/reset', limiter(10, 15 * 60 * 1000), wrap(async (req, res) => {
    const b = req.body || {}, password = String(b.password || '');
    if (password.length < 8 || password.length > 200) return bad(res, 400, 'Choose a password of 8 characters or more.');
    const s = await stationFrom(String(b.token || ''), 'reset');
    if (!s) return bad(res, 400, 'This reset link has expired. Ask for a new one.');
    const pw_v = (s.pw_v || 0) + 1;
    // The reset link went to the login email, so using it also proves that address and lifts a
    // lock. Browsers trusted under the old password are forgotten; this one is trusted instead.
    const fresh = deviceFor(s.id);
    const patch = { password_hash: await hashPassword(password), pw_v, email_verified: true, login_fails: 0, login_locks: 0, login_locked_until: null, devices: [fresh.entry] };
    await store.updateStation(s.id, patch);
    if (s.email_verified !== true && !s.approved && !s.is_admin) await notifyRequest(s, true);
    loggedIn(res, { ...s, ...patch }, fresh.token);
  }));

  // First-time setup: creates the admin login, once. Guarded by ADMIN_SETUP_KEY.
  // It never touches an existing account, and stops working as soon as an admin exists,
  // so a leaked key cannot take over a station or the show team login.
  app.post('/api/admin/bootstrap', limiter(5, 15 * 60 * 1000), wrap(async (req, res) => {
    const b = req.body || {}, email = str(b.email, 254).toLowerCase(), password = String(b.password || '');
    const audit = (outcome) => console.warn(JSON.stringify({ msg: 'admin setup used', outcome, ip: req.ip }));
    if (!safeEqual(b.key || '', config.adminSetupKey)) { audit('bad key'); return bad(res, 403, 'That setup key is not right.'); }
    // The key was right: tell the show team about every use, refused or not.
    const alert = async (outcome) => {
      audit(outcome);
      const admins = (await store.listStations()).filter((s) => s.is_admin).map((s) => s.email);
      const to = [...new Set([config.notifyEmail, ...admins].filter(Boolean))];
      await sendMail({ to, subject: 'Altered: the admin setup key was used',
        text: `The admin setup key was used on the station portal (${outcome}) at ${new Date().toISOString()} from ${req.ip}.\n\nIf this was not you, rotate ADMIN_SETUP_KEY in Secret Manager.` });
    };
    if ((await store.listStations()).some((s) => s.is_admin)) {
      await alert('refused: an admin login already exists');
      return bad(res, 409, 'The show team login is already set up. Log in, or reset its password.');
    }
    if (!isEmail(email)) return bad(res, 400, 'Enter a valid email address.');
    if (password.length < 8 || password.length > 200) return bad(res, 400, 'Choose a password of 8 characters or more.');
    // Only one setup may run, even across instances: the store hands out this marker once.
    if (!(await store.claim('admin_bootstrap'))) {
      await alert('refused: setup already ran');
      return bad(res, 409, 'The show team login is already set up. Log in, or reset its password.');
    }
    const id = stationId(email), fresh = deviceFor(id);
    let created = false;
    try {
      created = await store.createStation(id, { email, password_hash: await hashPassword(password), pw_v: 0, call_letters: 'ALTERED', market: 'Show team', format: '', contact_name: '', auto_delivery: false, delivery_email: null, approved: true, is_admin: true, created_at: new Date().toISOString(), devices: [fresh.entry] });
    } finally {
      if (!created) await store.release('admin_bootstrap');
    }
    if (!created) {
      await alert('refused: that email already has a station login');
      return bad(res, 409, 'That email already has a station login. Use a different email for the show team.');
    }
    await alert('created the admin login');
    loggedIn(res, await store.getStation(id), fresh.token);
  }));

  // ---- signed-in stations ----
  app.get('/api/me', auth, (req, res) => res.json({ station: publicStation(req.station) }));

  // Approved FTP affiliates can rotate their own FTP Buddy password if they misplace it.
  app.post('/api/me/ftp/rotate', auth, approved, limiter(5, 15 * 60 * 1000), wrap(async (req, res) => {
    const s = req.station;
    if (!ftpBuddyEnabled() || !s.ftp_credential_id) return bad(res, 404, 'No automatic FTP login is active on this station.');
    const ftp_setup = await rotateStationFtpPassword(s.ftp_credential_id);
    res.json({ ftp_setup });
  }));

  // A new delivery address only takes effect once someone at that address confirms it,
  // so a station cannot point the show notices at a third party.
  app.patch('/api/me', auth, limiter(20, 15 * 60 * 1000), wrap(async (req, res) => {
    const b = req.body || {}, patch = {}, s = req.station;
    const done = (extra = {}) => res.json({ station: publicStation({ ...s, ...patch }), confirm_sent: false, ...extra });
    const save = async () => { if (Object.keys(patch).length) await store.updateStation(s.id, patch); };
    if (typeof b.auto_delivery === 'boolean') patch.auto_delivery = b.auto_delivery;
    if (!('delivery_email' in b)) { await save(); return done(); }
    const e = str(b.delivery_email, 254).toLowerCase();
    if (e && !isEmail(e)) return bad(res, 400, 'Enter a valid email address.');
    const clearPending = { delivery_email_pending: null, delivery_nonce: null, delivery_sent_at: null };
    if (!e || e === s.email) Object.assign(patch, { delivery_email: null, delivery_email_ok: false }, clearPending);
    else if (e === confirmedDelivery(s)) Object.assign(patch, clearPending);
    if (!e || e === s.email || e === confirmedDelivery(s)) { await save(); return done(); }
    // A new address: email it a confirmation link. Saving the same pending address again
    // sends a fresh link, but not more than once every ten minutes.
    if (!(s.approved || s.is_admin)) return bad(res, 403, 'Your access is waiting for approval.');
    if (e === s.delivery_email_pending && Date.now() - Date.parse(s.delivery_sent_at || 0) < 10 * 60 * 1000) { await save(); return done(); }
    // Without email nothing can be confirmed, so say so before using up a send.
    if (!mailEnabled() && process.env.NODE_ENV !== 'test') {
      await save();
      return bad(res, 503, 'Changing the delivery email needs email to be turned on. Email info@alteredradio.com and we will change it for you.');
    }
    // However many addresses are tried, a station gets only a few confirmation emails a day.
    // Counted before sending (a failed send counts too), in one step in the store.
    if (!(await store.countDeliverySend(s.id, DELIVERY_MAX_SENDS, DELIVERY_WINDOW_MS))) {
      await save();
      return bad(res, 429, 'That is enough confirmation emails for today. Try again tomorrow, or email info@alteredradio.com.');
    }
    const nonce = crypto.randomBytes(12).toString('base64url');
    const t = sign({ sub: s.id, p: 'delivery', e, n: nonce }, VERIFY_TTL);
    const sent = await sendMail({ to: e, subject: 'Confirm this address for Altered show notices',
      text: `A station asked for Altered with Fletcher Ford show notices to be sent to this address.\n\nConfirm within three days:\n\n${config.siteUrl}/affiliates.html#delivery=${t}\n\nIf you do not know about this, ignore this email and nothing changes.` });
    if (!sent) {
      await save(); // keep the other settings even though the address did not change
      return sent === null
        ? bad(res, 503, 'Changing the delivery email needs email to be turned on. Email info@alteredradio.com and we will change it for you.')
        : bad(res, 502, 'We could not send the confirmation email. Check the address and try again.');
    }
    Object.assign(patch, { delivery_email_pending: e, delivery_nonce: nonce, delivery_sent_at: new Date().toISOString() });
    await save();
    done({ confirm_sent: true });
  }));

  // The link from the confirmation email. No login needed: the signed token is the proof.
  // Each link carries a one-time value, so an old link never works again.
  app.post('/api/delivery-email/confirm', limiter(20, 15 * 60 * 1000), wrap(async (req, res) => {
    const data = verify(String((req.body || {}).token || ''), 'delivery');
    const s = data ? await store.getStation(data.sub) : null;
    if (!s || !data.e || !data.n || s.delivery_email_pending !== data.e || s.delivery_nonce !== data.n) {
      return bad(res, 400, 'This confirmation link has expired or was replaced. Ask the station to save the address again.');
    }
    await store.updateStation(s.id, { delivery_email: data.e, delivery_email_ok: true, delivery_email_pending: null, delivery_nonce: null, delivery_sent_at: null });
    res.json({ ok: true, call_letters: s.call_letters });
  }));

  app.get('/api/shows', auth, approved, wrap(async (req, res) => {
    let shows = await store.listShows();
    if (!req.station.is_admin) shows = shows.filter((s) => s.status === 'published');
    shows.sort((a, b) => a.number - b.number);
    const air = onAir(shows);
    res.json({ shows: shows.map(publicShow), on_air: air ? air.number : null, next_number: shows.length ? Math.max(...shows.map((s) => s.number)) + 1 : config.firstShowNumber });
  }));

  app.post('/api/download-token', auth, approved, (req, res) => {
    res.json({ t: sign({ sub: req.station.id, p: 'download', v: req.station.pw_v || 0 }, DOWNLOAD_TTL) });
  });

  // A browser leaving part way is normal; anything else (a missing file, storage trouble) is logged.
  const logStreamError = (req) => (err) => {
    if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') console.error(JSON.stringify({ msg: 'download failed', path: req.path, error: String(err && err.stack || err) }));
  };

  async function visibleShow(req, res) {
    const num = parseInt(req.params.number, 10);
    const show = Number.isInteger(num) ? await store.getShow(num) : null;
    if (!show || (show.status !== 'published' && !req.station.is_admin)) { bad(res, 404, 'That show is not available.'); return null; }
    return show;
  }

  app.post('/api/shows/:number/breaks/:n/file', formBody, download, wrap(async (req, res) => {
    const show = await visibleShow(req, res); if (!show) return;
    const n = parseInt(req.params.n, 10), b = (show.breaks || []).find((x) => x.n === n);
    if (!b || !b.has_file) return bad(res, 404, 'That file is not available.');
    const size = await files.size(fileKey(show.number, n));
    if (size == null) return bad(res, 404, 'That file is not available.');
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Content-Length', String(size));
    res.setHeader('Content-Disposition', `attachment; filename="${fileName(show.number, n)}"`);
    // pipeline closes the file read if the download fails or the browser goes away.
    pipeline(files.read(fileKey(show.number, n)), res, logStreamError(req));
  }));

  app.post('/api/shows/:number/zip', formBody, download, wrap(async (req, res) => {
    const show = await visibleShow(req, res); if (!show) return;
    const have = (show.breaks || []).filter((b) => b.has_file).sort((a, b) => a.n - b.n);
    if (!have.length) return bad(res, 404, 'This show has no files yet.');
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="Altered_Show_${show.number}.zip"`);
    const zip = archiver('zip', { store: true }); // MP3s do not compress further
    const sources = [];
    // If the download fails or the browser goes away, stop the ZIP and close every file read.
    pipeline(zip, res, (err) => {
      if (!err) return;
      logStreamError(req)(err);
      zip.abort();
      for (const src of sources) src.destroy();
    });
    const folder = `${show.number}_${show.air_date || 'undated'}`;
    for (const b of have) {
      const src = files.read(fileKey(show.number, b.n));
      // Archiver does not pass a source's error on, and an unhandled one would crash the
      // instance. Fail the ZIP instead, so the pipeline above cleans everything up.
      src.on('error', (e) => zip.destroy(e));
      sources.push(src);
      zip.append(src, { name: `${folder}/${fileName(show.number, b.n)}` });
    }
    zip.finalize().catch(() => {}); // failures are handled by the pipeline above
  }));

  // The agreement's wording, for the application page. Public: it is the same for everyone.
  app.get('/api/agreement-terms', limiter(60, 60 * 1000), (req, res) => {
    res.json({ ...agreementTerms(currentTerms()), required: requireAgreement });
  });

  // A station's own completed agreement (works before approval, so they can see what they signed).
  app.get('/api/agreement', auth, wrap(async (req, res) => {
    const view = agreementView(req.station);
    if (!view) return bad(res, 404, 'There is no signed agreement on this login.');
    res.json({ agreement: view });
  }));

  // ---- show team ----
  app.get('/api/admin/stations/:id/agreement', auth, admin, wrap(async (req, res) => {
    const s = await store.getStation(req.params.id);
    const view = s ? agreementView(s) : null;
    if (!view) return bad(res, 404, 'This station has no signed agreement.');
    res.json({ agreement: { ...view, signed_ip: typeof s.agreement.ip === 'string' ? s.agreement.ip : null, email: s.email } });
  }));

  app.get('/api/admin/stations', auth, admin, wrap(async (req, res) => {
    const list = (await store.listStations()).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    res.json({ stations: list.map(adminStation), mail_enabled: mailEnabled(), agreement_required: requireAgreement });
  }));

  app.patch('/api/admin/stations/:id', auth, admin, wrap(async (req, res) => {
    const s = await store.getStation(req.params.id);
    if (!s) return bad(res, 404, 'Station not found.');
    if (s.is_admin) return bad(res, 400, 'The show team login cannot be changed here.');
    const want = !!(req.body || {}).approved;
    // Nobody has proved they read this address yet: approve only when the show team says so.
    if (want && !s.approved && s.email_verified !== true && (req.body || {}).force !== true) {
      return bad(res, 409, 'This station has not confirmed its email address. Check with the station, then approve anyway.');
    }
    // Approval is the Network's countersignature, so there has to be a signed agreement to approve.
    if (want && !s.approved && requireAgreement && !s.agreement) {
      return bad(res, 409, 'This station has not signed the affiliation agreement. Ask them to apply again on the Become an Affiliate page.');
    }
    const patch = { approved: want };
    if (want && !s.approved) patch.approved_at = new Date().toISOString();
    let ftp_setup = null;
    if (ftpBuddyEnabled()) {
      if (want && !s.approved && s.delivery_method === 'ftp') {
        if (!s.ftp_credential_id) {
          const prov = await provisionStationFtp(s);
          patch.ftp_credential_id = prov.credentialId;
          patch.ftp_username = prov.username;
          patch.ftp_host = prov.host;
          ftp_setup = { host: prov.host, username: prov.username, password: prov.password, setupCard: prov.setupCard };
        } else {
          await setStationFtpStatus(s.ftp_credential_id, 'ACTIVE');
        }
      } else if (!want && s.approved && s.ftp_credential_id) {
        await setStationFtpStatus(s.ftp_credential_id, 'SUSPENDED');
      }
    }
    await store.updateStation(s.id, patch);
    const after = { ...s, ...patch };
    let approvalMailFailed = false;
    if (want && !s.approved) {
      const ftpNote = ftp_setup ? `\n\nAUTOMATIC FTP DELIVERY:\n${ftp_setup.setupCard}\nFiles: ALT-01.mp3 through ALT-08.mp3 (switched each Wednesday at 6:00 AM CT for Sunday's show).` : '';
      const hasVerifiedCopy = !!(after.agreement && verifiedTermsSnapshot(after.agreement));
      const copy = after.agreement
        ? (hasVerifiedCopy
          ? `\n\nYour completed agreement is below, and you can view it any time after you log in.\n\n${completedAgreementText(after)}`
          : `\n\n${completedAgreementText(after)}`)
        : '';
      const sent = await sendMail({ to: s.email, subject: 'Your Altered station login is on',
        text: `${s.call_letters} is approved to carry Altered with Fletcher Ford.\n\nLog in for your shows: ${config.siteUrl}/affiliates.html\n\nEvery show has its own number, and shows are posted weeks ahead.${ftpNote}\n\nFletcher Ford\nAltered with Fletcher Ford${copy}` });
      approvalMailFailed = sent === false;
    }
    res.json({ station: adminStation(after), ...(approvalMailFailed ? { mail_failed: true } : {}), ...(ftp_setup ? { ftp_setup } : {}) });
  }));

  app.post('/api/admin/stations/:id/ftp/rotate', auth, admin, wrap(async (req, res) => {
    const s = await store.getStation(req.params.id);
    if (!s || !s.ftp_credential_id) return bad(res, 404, 'This station does not have an active FTP login.');
    if (!ftpBuddyEnabled()) return bad(res, 503, 'FTP Buddy is not configured.');
    const ftp_setup = await rotateStationFtpPassword(s.ftp_credential_id);
    res.json({ ftp_setup });
  }));

  // Decline a request, or remove a station login altogether. Its sessions stop working at once.
  app.delete('/api/admin/stations/:id', auth, admin, wrap(async (req, res) => {
    const s = await store.getStation(req.params.id);
    if (!s) return bad(res, 404, 'Station not found.');
    if (s.is_admin) return bad(res, 400, 'The show team login cannot be deleted here.');
    if (s.ftp_credential_id && ftpBuddyEnabled()) {
      await revokeStationFtp(s.ftp_credential_id).catch((e) => console.error(JSON.stringify({ msg: 'ftp revoke failed', id: s.id, error: String(e) })));
    }
    await store.deleteStation(s.id);
    console.warn(JSON.stringify({ msg: 'station deleted', id: s.id, by: req.station.id }));
    res.json({ ok: true });
  }));

  // Create or change a show's details and break titles. Files are sent separately.
  // `create: true` means "this is a new show": it is refused if the number is taken,
  // so a page opened before someone else saved that number cannot overwrite their show.
  app.put('/api/admin/shows/:number', auth, admin, wrap(async (req, res) => {
    const num = parseInt(req.params.number, 10), b = req.body || {};
    if (!Number.isInteger(num) || num < 1 || num > 999999) return bad(res, 400, 'Bad show number.');
    if (b.air_date && !isDate(b.air_date)) return bad(res, 400, 'Bad air date.');
    const create = b.create === true;
    const existing = create ? null : await store.getShow(num);
    const show = existing || { number: num, status: 'draft', breaks: [], created_at: new Date().toISOString() };
    show.title = str(b.title, 160); show.air_date = b.air_date || null; show.summary = str(b.summary, 1200);
    for (const row of Array.isArray(b.breaks) ? b.breaks : []) {
      const n = parseInt(row.n, 10);
      if (!(n >= 1 && n <= 8)) continue;
      let br = show.breaks.find((x) => x.n === n);
      if (!br) { br = { n, title: '', seconds: 0, has_file: false }; show.breaks.push(br); }
      br.title = str(row.title, 160);
    }
    if (b.status === 'draft') show.status = 'draft';
    if (create) {
      if (!(await store.createShow(num, show))) return bad(res, 409, `Show ${num} was already saved, maybe from another window. Nothing was changed. Save again to use the next free number.`);
    } else await store.putShow(num, show);
    forgetCurrent();
    res.json({ show: publicShow(show) });
  }));

  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FILE_BYTES, files: 1 } });
  app.post('/api/admin/shows/:number/breaks/:n/file', auth, admin, (req, res, next) => {
    upload.single('file')(req, res, (err) => {
      if (err) return bad(res, 413, err.code === 'LIMIT_FILE_SIZE' ? 'That file is over 30 MB. Export a smaller MP3.' : 'Upload failed.');
      next();
    });
  }, wrap(async (req, res) => {
    const num = parseInt(req.params.number, 10), n = parseInt(req.params.n, 10);
    const show = Number.isInteger(num) ? await store.getShow(num) : null;
    if (!show) return bad(res, 404, 'Save the show details first.');
    if (!(n >= 1 && n <= 8)) return bad(res, 400, 'Break number must be 1 to 8.');
    const f = req.file;
    if (!f || !f.size) return bad(res, 400, 'No file received.');
    // MP3 files start with an ID3 tag or an MPEG frame sync.
    const head = f.buffer.subarray(0, 3);
    const looksMp3 = head.toString('latin1') === 'ID3' || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0);
    if (!looksMp3) return bad(res, 400, 'That does not look like an MP3 file.');
    await files.save(fileKey(num, n), f.buffer, 'audio/mpeg');
    let br = show.breaks.find((x) => x.n === n);
    if (!br) { br = { n, title: '', seconds: 0, has_file: false }; show.breaks.push(br); }
    br.has_file = true;
    br.seconds = Math.max(0, Math.min(36000, Math.round((parseFloat(req.body.seconds) || 0) * 100) / 100));
    if (req.body.title != null && str(req.body.title, 160)) br.title = str(req.body.title, 160);
    await store.putShow(num, show);
    forgetCurrent();
    res.json({ show: publicShow(show) });
  }));

  app.post('/api/admin/shows/:number/publish', auth, admin, wrap(async (req, res) => {
    const num = parseInt(req.params.number, 10);
    const show = Number.isInteger(num) ? await store.getShow(num) : null;
    if (!show) return bad(res, 404, 'Show not found.');
    if (!show.title) return bad(res, 400, 'Give the show a title before publishing.');
    if (!show.air_date) return bad(res, 400, 'Pick the air date before publishing.');
    for (let n = 1; n <= 8; n++) {
      const br = show.breaks.find((x) => x.n === n);
      if (!br || !br.has_file) return bad(res, 400, `Break ${pad2(n)} has no file yet. All eight are needed to publish.`);
    }
    const first = show.status !== 'published' && !show.notified_at;
    show.status = 'published';
    if (!show.published_at) show.published_at = new Date().toISOString();
    let emailed = 0;
    const failed = [];
    // Automatic delivery notice: once per show, to approved stations that asked for it.
    // Sent one station at a time so a single bad address does not count as a failure for all.
    if (first || (req.body || {}).notify === true) {
      const to = [...new Set((await store.listStations()).filter((s) => s.approved && s.auto_delivery && !s.is_admin).map(deliveryTo))];
      const subject = `Altered Show ${num} is ready (airs ${longDate(show.air_date)})`;
      const text = `Altered Show ${num}, "${show.title}", is posted and ready to download.\n\nAirs: ${longDate(show.air_date)}\nFiles: ${fileName(num, 1)} to ${fileName(num, 8)}\n\nLog in and download: ${config.siteUrl}/affiliates.html\n\nFletcher Ford\nAltered with Fletcher Ford`;
      for (const rcpt of to) {
        const sent = await sendMail({ to: rcpt, subject, text });
        if (sent) emailed++;
        else if (sent === false) failed.push(rcpt); // null means email is off, which the page already handles
      }
      if (emailed) show.notified_at = new Date().toISOString();
    }
    await store.putShow(num, show);
    forgetCurrent();
    let ftp_drop = null;
    if (ftpBuddyEnabled() && config.ftpBuddySlotId) {
      try {
        const hasNewerPublished = (await store.listShows()).some(
          (x) => x.status === 'published' && x.number !== num && x.air_date && show.air_date && x.air_date > show.air_date
        );
        if (!hasNewerPublished) {
          ftp_drop = await pushShowToFtpDrop(show, files, fileKey);
        }
      } catch (e) {
        console.error(JSON.stringify({ msg: 'ftp drop sync failed', show: num, error: String(e) }));
        ftp_drop = { error: String(e && e.message || e) };
      }
    }
    res.json({ show: publicShow(show), emailed, mail_failed: failed.length > 0, failed, mail_enabled: mailEnabled(), ...(ftp_drop ? { ftp_drop } : {}) });
  }));

  app.use('/api', (req, res) => bad(res, 404, 'Not found.'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    // Body parser problems (bad JSON, too large) are the caller's fault, not ours.
    if (err && typeof err.type === 'string' && err.type.startsWith('entity.') && err.status >= 400 && err.status < 500) return bad(res, err.status, 'Bad request.');
    console.error(JSON.stringify({ msg: 'request failed', path: req.path, error: String(err && err.stack || err) }));
    if (!res.headersSent) bad(res, 500, 'Something went wrong on our side. Try again.');
  });
  return app;
}
