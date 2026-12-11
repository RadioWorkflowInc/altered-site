import express from 'express';
import multer from 'multer';
import archiver from 'archiver';
import { config } from './config.js';
import { sign, verify, hashPassword, checkPassword, safeEqual, stationId } from './auth.js';
import { sendMail, mailEnabled } from './mail.js';

const SESSION_TTL = 30 * 24 * 3600;
const DOWNLOAD_TTL = 5 * 60;
const RESET_TTL = 60 * 60;
const VERIFY_TTL = 3 * 24 * 3600;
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

function publicStation(s) {
  return {
    id: s.id, email: s.email, call_letters: s.call_letters, market: s.market, format: s.format,
    contact_name: s.contact_name, auto_delivery: !!s.auto_delivery, delivery_email: s.delivery_email || null, delivery_email_pending: s.delivery_email_pending || null,
    approved: !!s.approved, is_admin: !!s.is_admin, created_at: s.created_at
  };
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

// Small in-memory limiter. Per instance, which is enough to blunt password guessing.
// One limiter per route, keyed on the caller's address only, so other spellings of
// the same path (case, trailing slash) share one count.
// When the table grows past maxKeys, only expired entries are dropped: live counts
// are never reset, so flooding the table cannot wipe anyone's count.
export function limiter(max, windowMs, { maxKeys = 5000, now: clock = Date.now } = {}) {
  const hits = new Map();
  let lastPrune = 0;
  const prune = (now) => {
    for (const [key, list] of hits) if (now - list[list.length - 1] >= windowMs) hits.delete(key);
    lastPrune = now;
  };
  const mw = (req, res, next) => {
    const key = String(req.ip || ''), now = clock();
    const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (list.length >= max) { hits.set(key, list); return res.status(429).json({ error: 'Too many tries. Wait a few minutes and try again.' }); }
    list.push(now); hits.set(key, list);
    // Sweep at most once a second so a full table does not cost a scan on every request.
    if (hits.size > maxKeys && now - lastPrune >= 1000) prune(now);
    next();
  };
  mw.size = () => hits.size;
  return mw;
}

export function createApp({ store, files }) {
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
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, OPTIONS');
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

  // ---- public ----
  app.get('/api/health', (req, res) => res.type('text').send('ok'));

  // What the public home page may show: the episode on the air now. No files, nothing loaded ahead.
  app.get('/api/current-show', wrap(async (req, res) => {
    const s = onAir(await store.listShows());
    if (!s) return res.json(null);
    const p = publicShow(s);
    res.json({ number: p.number, title: p.title, summary: p.summary, air_date: p.air_date, breaks: p.breaks.map((b) => ({ n: b.n, title: b.title, seconds: b.seconds })) });
  }));

  app.post('/api/register', limiter(10, 15 * 60 * 1000), wrap(async (req, res) => {
    const b = req.body || {}, email = str(b.email, 254).toLowerCase(), password = String(b.password || '');
    if (!isEmail(email)) return bad(res, 400, 'Enter a valid email address.');
    if (password.length < 8 || password.length > 200) return bad(res, 400, 'Choose a password of 8 characters or more.');
    const call = str(b.call_letters, 20).toUpperCase(), market = str(b.market, 80);
    if (!call || !market) return bad(res, 400, 'Call letters and market are required.');
    const station = {
      email, password_hash: await hashPassword(password), pw_v: 0,
      call_letters: call, market, format: str(b.format, 40), contact_name: str(b.contact_name, 80),
      auto_delivery: b.auto_delivery !== false, delivery_email: null,
      approved: false, is_admin: false, created_at: new Date().toISOString()
    };
    if (!(await store.createStation(stationId(email), station))) return bad(res, 409, 'That email already has a login. Use Log in, or reset the password.');
    if (config.notifyEmail) {
      await sendMail({ to: config.notifyEmail, subject: `Altered: ${call} (${market}) requested access`,
        text: `${station.contact_name || 'Someone'} at ${call}, ${market} (${station.format || 'format not given'}) requested station access.\nEmail: ${email}\n\nApprove or decline: ${config.siteUrl}/upload.html` });
    }
    res.status(201).json({ ok: true });
  }));

  app.post('/api/login', limiter(10, 15 * 60 * 1000), wrap(async (req, res) => {
    const b = req.body || {}, email = str(b.email, 254).toLowerCase();
    const s = isEmail(email) ? await store.getStation(stationId(email)) : null;
    // Compare against a dummy hash when the account is missing so timing does not reveal it.
    const ok = await checkPassword(String(b.password || ''), s ? s.password_hash : '$2a$11$C6UzMDM.H6dfI/f/IKcEeO5uYQq9sNnS9Lr7hVY3ZV0JbWcP1W1yS');
    if (!s || !ok) return bad(res, 401, 'That email and password do not match.');
    res.json({ token: session(s), station: publicStation(s) });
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
    await store.updateStation(s.id, { password_hash: await hashPassword(password), pw_v });
    res.json({ token: session({ ...s, pw_v }), station: publicStation(s) });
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
    const id = stationId(email);
    const created = await store.createStation(id, { email, password_hash: await hashPassword(password), pw_v: 0, call_letters: 'ALTERED', market: 'Show team', format: '', contact_name: '', auto_delivery: false, delivery_email: null, approved: true, is_admin: true, created_at: new Date().toISOString() });
    if (!created) {
      await alert('refused: that email already has a station login');
      return bad(res, 409, 'That email already has a station login. Use a different email for the show team.');
    }
    await alert('created the admin login');
    const s = await store.getStation(id);
    res.json({ token: session(s), station: publicStation(s) });
  }));

  // ---- signed-in stations ----
  app.get('/api/me', auth, (req, res) => res.json({ station: publicStation(req.station) }));

  // A new delivery address only takes effect once someone at that address confirms it,
  // so a station cannot point the show notices at a third party.
  app.patch('/api/me', limiter(20, 15 * 60 * 1000), auth, wrap(async (req, res) => {
    const b = req.body || {}, patch = {}, s = req.station;
    let confirm_sent = false;
    if (typeof b.auto_delivery === 'boolean') patch.auto_delivery = b.auto_delivery;
    if ('delivery_email' in b) {
      const e = str(b.delivery_email, 254).toLowerCase();
      if (e && !isEmail(e)) return bad(res, 400, 'Enter a valid email address.');
      if (!e || e === s.email) { patch.delivery_email = null; patch.delivery_email_pending = null; }
      else if (e === s.delivery_email) patch.delivery_email_pending = null;
      else if (e !== s.delivery_email_pending) {
        if (!(s.approved || s.is_admin)) return bad(res, 403, 'Your access is waiting for approval.');
        const t = sign({ sub: s.id, p: 'delivery', e }, VERIFY_TTL);
        const sent = await sendMail({ to: e, subject: 'Confirm this address for Altered show notices',
          text: `${s.call_letters} asked for Altered with Fletcher Ford show notices to be sent to this address.\n\nConfirm within three days:\n\n${config.siteUrl}/affiliates.html#delivery=${t}\n\nIf you do not know about this, ignore this email and nothing changes.` });
        if (sent === null) return bad(res, 503, 'Changing the delivery email needs email to be turned on. Email info@alteredradio.com and we will change it for you.');
        if (!sent) return bad(res, 502, 'We could not send the confirmation email. Check the address and try again.');
        patch.delivery_email_pending = e; confirm_sent = true;
      }
    }
    if (Object.keys(patch).length) await store.updateStation(s.id, patch);
    res.json({ station: publicStation({ ...s, ...patch }), confirm_sent });
  }));

  // The link from the confirmation email. No login needed: the signed token is the proof.
  app.post('/api/delivery-email/confirm', limiter(20, 15 * 60 * 1000), wrap(async (req, res) => {
    const data = verify(String((req.body || {}).token || ''), 'delivery');
    const s = data ? await store.getStation(data.sub) : null;
    if (!s || !data.e || s.delivery_email_pending !== data.e) return bad(res, 400, 'This confirmation link has expired or was replaced. Ask the station to save the address again.');
    await store.updateStation(s.id, { delivery_email: data.e, delivery_email_pending: null });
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
    files.read(fileKey(show.number, n)).on('error', () => res.destroy()).pipe(res);
  }));

  app.post('/api/shows/:number/zip', formBody, download, wrap(async (req, res) => {
    const show = await visibleShow(req, res); if (!show) return;
    const have = (show.breaks || []).filter((b) => b.has_file).sort((a, b) => a.n - b.n);
    if (!have.length) return bad(res, 404, 'This show has no files yet.');
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="Altered_Show_${show.number}.zip"`);
    const zip = archiver('zip', { store: true }); // MP3s do not compress further
    zip.on('error', () => res.destroy());
    zip.pipe(res);
    const folder = `${show.number}_${show.air_date || 'undated'}`;
    for (const b of have) zip.append(files.read(fileKey(show.number, b.n)), { name: `${folder}/${fileName(show.number, b.n)}` });
    await zip.finalize();
  }));

  // ---- show team ----
  app.get('/api/admin/stations', auth, admin, wrap(async (req, res) => {
    const list = (await store.listStations()).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    res.json({ stations: list.map(publicStation), mail_enabled: mailEnabled() });
  }));

  app.patch('/api/admin/stations/:id', auth, admin, wrap(async (req, res) => {
    const s = await store.getStation(req.params.id);
    if (!s) return bad(res, 404, 'Station not found.');
    if (s.is_admin) return bad(res, 400, 'The show team login cannot be changed here.');
    const want = !!(req.body || {}).approved;
    await store.updateStation(s.id, { approved: want });
    if (want && !s.approved) {
      await sendMail({ to: s.email, subject: 'Your Altered station login is on',
        text: `${s.call_letters} is approved to carry Altered with Fletcher Ford.\n\nLog in for your shows: ${config.siteUrl}/affiliates.html\n\nEvery show has its own number, and shows are posted weeks ahead.\n\nFletcher Ford\nAltered with Fletcher Ford` });
    }
    res.json({ station: publicStation({ ...s, approved: want }) });
  }));

  // Create or change a show's details and break titles. Files are sent separately.
  // `create: true` means "this is a new show": it is refused if the number is taken,
  // so a page opened before someone else saved that number cannot overwrite their show.
  app.put('/api/admin/shows/:number', auth, admin, wrap(async (req, res) => {
    const num = parseInt(req.params.number, 10), b = req.body || {};
    if (!Number.isInteger(num) || num < 1 || num > 999999) return bad(res, 400, 'Bad show number.');
    if (b.air_date && !isDate(b.air_date)) return bad(res, 400, 'Bad air date.');
    const existing = await store.getShow(num);
    if (existing && b.create === true) return bad(res, 409, `Show ${num} was already saved, maybe from another window. Reload the page to get the next free number.`);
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
    await store.putShow(num, show);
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
    let emailed = 0, mail_failed = false;
    // Automatic delivery notice: once per show, to approved stations that asked for it.
    if (first || (req.body || {}).notify === true) {
      const to = (await store.listStations()).filter((s) => s.approved && s.auto_delivery && !s.is_admin).map((s) => s.delivery_email || s.email);
      if (to.length) {
        const sent = await sendMail({ to, subject: `Altered Show ${num} is ready (airs ${longDate(show.air_date)})`,
          text: `Altered Show ${num}, "${show.title}", is posted and ready to download.\n\nAirs: ${longDate(show.air_date)}\nFiles: ${fileName(num, 1)} to ${fileName(num, 8)}\n\nLog in and download: ${config.siteUrl}/affiliates.html\n\nFletcher Ford\nAltered with Fletcher Ford` });
        if (sent) { emailed = to.length; show.notified_at = new Date().toISOString(); }
        else if (sent === false) mail_failed = true; // null means email is off, which the page already handles
      }
    }
    await store.putShow(num, show);
    res.json({ show: publicShow(show), emailed, mail_failed, mail_enabled: mailEnabled() });
  }));

  app.use('/api', (req, res) => bad(res, 404, 'Not found.'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err && err.type === 'entity.parse.failed') return bad(res, 400, 'Bad request.');
    console.error(JSON.stringify({ msg: 'request failed', path: req.path, error: String(err && err.stack || err) }));
    if (!res.headersSent) bad(res, 500, 'Something went wrong on our side. Try again.');
  });
  return app;
}
