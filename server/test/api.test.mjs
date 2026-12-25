// API tests against the in-memory data layer and a temp folder. Run: npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

process.env.NODE_ENV = 'test';
process.env.DATA_BACKEND = 'memory';
delete process.env.DATA_FILE;
process.env.FILES_BACKEND = 'local';
process.env.LOCAL_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'altered-'));
process.env.SESSION_SECRET = 'test-secret-test-secret-test-secret-123';
process.env.ADMIN_SETUP_KEY = 'test-setup-key';
process.env.ALLOWED_ORIGINS = 'https://www.alteredradio.com';
process.env.TIME_ZONE = 'America/Chicago';
process.env.REQUIRE_AGREEMENT = 'false'; // the older tests sign up without the agreement; the agreement tests turn it on per app

const { createApp, limiter, clientKey } = await import('../src/app.js');
const { makeStore } = await import('../src/store.js');
const { makeFiles } = await import('../src/files.js');
const { outbox } = await import('../src/mail.js');
const { config } = await import('../src/config.js');
const { Readable } = await import('node:stream');

function assertMemoryStoreIsolated(st) {
  assert.equal(Object.hasOwn(process.env, 'DATA_FILE'), false, 'DATA_FILE env var must be unset before config/app import');
  assert.equal(Object.hasOwn(config, 'dataFile'), true, 'config must define dataFile');
  assert.equal(config.dataBackend, 'memory', 'test suite must use the memory data backend');
  assert.equal(config.dataFile, '', 'config.dataFile must be empty so tests never bind a backing file');
  assert.equal(st.constructor?.name, 'MemoryStore', 'store must be an in-memory MemoryStore');
  assert.equal(Object.hasOwn(st, 'file'), true, 'MemoryStore must expose its file property');
  assert.equal(st.file, '', 'MemoryStore must have no backing file');
}

async function makeIsolatedStore() {
  const st = await makeStore();
  assertMemoryStoreIsolated(st);
  return st;
}

const store = await makeIsolatedStore();
const app = createApp({ store, files: await makeFiles() });
const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
test.after(() => server.close());

async function call(method, url, { token, body, form, headers: extra, at = base } = {}) {
  const headers = { ...extra };
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body) headers['Content-Type'] = 'application/json';
  const r = await fetch(at + url, { method, headers, body: form || (body ? JSON.stringify(body) : undefined) });
  const type = r.headers.get('content-type') || '';
  return { status: r.status, headers: r.headers, data: type.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer()) };
}
// Downloads are browser form posts with the token in the body.
const download = (url, t) => call('POST', url, { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, form: t == null ? undefined : new URLSearchParams({ t }) });
// A second app with its own data and rate limits, for tests that must start clean.
async function freshApp() {
  return (await freshSetup()).at;
}
async function freshSetup({ store: st, files: fl } = {}) {
  st = st || await makeIsolatedStore();
  assertMemoryStoreIsolated(st);
  const srv = createApp({ store: st, files: fl || await makeFiles() }).listen(0);
  test.after(() => srv.close());
  return { at: `http://127.0.0.1:${srv.address().port}`, store: st };
}
// A fresh app with an admin login, and a helper that sets up a station login.
async function freshWithAdmin(opts) {
  const f = await freshSetup(opts);
  f.admin = (await call('POST', '/api/admin/bootstrap', { at: f.at, body: { email: 'boss@example.com', password: 'password1', key: 'test-setup-key' } })).data.token;
  f.station = async (email, { approve = false } = {}) => {
    assert.equal((await call('POST', '/api/register', { at: f.at, body: { email, password: 'password1', call_letters: 'wtst', market: 'Aurora' } })).status, 201);
    const id = (await call('GET', '/api/admin/stations', { at: f.at, token: f.admin })).data.stations.find((s) => s.email === email).id;
    if (approve) await call('PATCH', '/api/admin/stations/' + id, { at: f.at, token: f.admin, body: { approved: true, force: true } });
    const token = (await call('POST', '/api/login', { at: f.at, body: { email, password: 'password1' } })).data.token;
    return { id, token };
  };
  return f;
}
const mp3 = (n) => Buffer.concat([Buffer.from('ID3'), Buffer.alloc(200, n)]);
function fileForm(n, buf = mp3(n)) {
  const f = new FormData();
  f.append('seconds', String(120 + n)); f.append('title', 'Break ' + n);
  f.append('file', new Blob([buf], { type: 'audio/mpeg' }), `my file ${n}.mp3`);
  return f;
}
const day = (offset) => {
  const d = new Date(Date.now() + offset * 86400000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
};

let admin, station;

test('test harness clears inherited DATA_FILE and keeps memory stores unbacked', async () => {
  assertMemoryStoreIsolated(store);
  assert.deepEqual(await store.listStations(), [], 'top-level memory store starts empty without preloaded file state');
  assert.deepEqual(await store.listShows(), [], 'top-level memory store starts without preloaded shows');

  const first = await makeIsolatedStore();
  assert.equal(await first.createStation('iso-station', { email: 'iso@example.com' }), true);
  await first.putShow(999, { number: 999, title: 'Isolation Probe', status: 'draft', breaks: [] });
  assert.equal(await first.claim('iso-marker'), true);

  const second = await makeIsolatedStore();
  assert.equal(await second.getStation('iso-station'), null, 'fresh memory store must not read state written by another store');
  assert.equal(await second.getShow(999), null, 'fresh memory store must not read shows written by another store');
  assert.equal(await second.claim('iso-marker'), true, 'fresh memory store must not share meta claims through a backing file');
  assert.deepEqual(await second.listStations(), []);
  assert.deepEqual(await second.listShows(), []);
  assert.equal(await store.getStation('iso-station'), null, 'top-level store remains isolated from fresh stores');

  // Verify the harness itself clears an inherited DATA_FILE even when the outer test run has DATA_FILE unset.
  if (process.env.ALTERED_DATA_FILE_CHILD_CHECK !== '1') {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'altered-data-file-check-'));
    const sentinelPath = path.join(tmpDir, 'synthetic-data.json');
    const sentinelPayload = JSON.stringify({
      sentinel: 'regression-untouched',
      stations: { 'sentinel-station': { id: 'sentinel-station', email: 'sentinel@example.com' } },
      shows: { 777: { number: 777, title: 'Sentinel', status: 'draft', breaks: [] } },
      meta: { 'iso-marker': '2026-01-01T00:00:00.000Z' }
    }) + '\n';
    fs.writeFileSync(sentinelPath, sentinelPayload, 'utf8');
    const childEnv = { ...process.env, DATA_FILE: sentinelPath, ALTERED_DATA_FILE_CHILD_CHECK: '1' };
    for (const k of Object.keys(childEnv)) if (k.startsWith('NODE_TEST')) delete childEnv[k];
    try {
      const { stdout, stderr } = await execFileAsync(
        process.execPath,
        ['--test', '--test-reporter=tap', '--test-name-pattern=^test harness clears inherited DATA_FILE and keeps memory stores unbacked$', fileURLToPath(import.meta.url)],
        { env: childEnv, encoding: 'utf8', timeout: 30_000 }
      );
      assert.match(stdout + stderr, /^# tests 1$/m, 'child runner must execute the isolation regression test');
      assert.match(stdout + stderr, /^# pass 1$/m, 'child test must pass the isolation regression test');
      assert.match(stdout + stderr, /^# fail 0$/m, 'child test must have zero failures');
      assert.equal(fs.readFileSync(sentinelPath, 'utf8'), sentinelPayload, 'inherited DATA_FILE sentinel must remain byte-for-byte unchanged');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('health and CORS', async () => {
  const r = await fetch(base + '/api/health', { headers: { Origin: 'https://www.alteredradio.com' } });
  assert.equal(await r.text(), 'ok');
  assert.equal(r.headers.get('access-control-allow-origin'), 'https://www.alteredradio.com');
  const other = await fetch(base + '/api/health', { headers: { Origin: 'https://evil.example' } });
  assert.equal(other.headers.get('access-control-allow-origin'), null);
});

test('admin setup needs the key', async () => {
  const no = await call('POST', '/api/admin/bootstrap', { body: { email: 'f@example.com', password: 'password1', key: 'wrong' } });
  assert.equal(no.status, 403);
  const yes = await call('POST', '/api/admin/bootstrap', { body: { email: 'F@Example.com', password: 'password1', key: 'test-setup-key' } });
  assert.equal(yes.status, 200);
  assert.equal(yes.data.station.is_admin, true);
  admin = yes.data.token;
  assert.deepEqual(outbox.at(-1).to, ['f@example.com'], 'the admin is told the setup key was used');
});

test('the setup key stops working once an admin exists', async () => {
  outbox.length = 0;
  const other = await call('POST', '/api/admin/bootstrap', { body: { email: 'mallory@example.com', password: 'password2', key: 'test-setup-key' } });
  assert.equal(other.status, 409);
  assert.equal('token' in other.data, false);
  const same = await call('POST', '/api/admin/bootstrap', { body: { email: 'f@example.com', password: 'password2', key: 'test-setup-key' } });
  assert.equal(same.status, 409, 'cannot reset the admin password with the key');
  assert.equal((await call('POST', '/api/login', { body: { email: 'f@example.com', password: 'password2' } })).status, 401);
  assert.equal((await call('GET', '/api/me', { token: admin })).status, 200, 'the admin session still works');
  assert.equal(outbox.length, 2, 'each refused use is reported');
  assert.match(outbox[0].subject, /setup key was used/);
  assert.equal((await call('POST', '/api/login', { body: { email: 'mallory@example.com', password: 'password2' } })).status, 401);
});

test('the setup key never takes over an existing station login', async () => {
  const at = await freshApp();
  assert.equal((await call('POST', '/api/register', { at, body: { email: 'pat@example.com', password: 'password1', call_letters: 'wabc', market: 'Elgin' } })).status, 201);
  const r = await call('POST', '/api/admin/bootstrap', { at, body: { email: 'PAT@example.com', password: 'taken-over', key: 'test-setup-key' } });
  assert.equal(r.status, 409);
  assert.equal('token' in r.data, false);
  assert.equal((await call('POST', '/api/login', { at, body: { email: 'pat@example.com', password: 'taken-over' } })).status, 401);
  const login = await call('POST', '/api/login', { at, body: { email: 'pat@example.com', password: 'password1' } });
  assert.equal(login.status, 200, 'the original password still works');
  assert.equal(login.data.station.is_admin, false);
  assert.equal(login.data.station.approved, false);
  // No admin exists yet, so a different email can still set one up.
  assert.equal((await call('POST', '/api/admin/bootstrap', { at, body: { email: 'team@example.com', password: 'password1', key: 'test-setup-key' } })).status, 200);
});

test('a spoofed X-Forwarded-For does not reset the login limit', async () => {
  const at = await freshApp();
  // Cloud Run's front end appends the real address; everything to its left is the client's.
  const from = (real) => ({ 'X-Forwarded-For': `10.${Math.floor(Math.random() * 255)}.0.${Math.floor(Math.random() * 255)}, ${real}` });
  for (let i = 0; i < 10; i++) {
    const r = await call('POST', i % 2 ? '/api/LOGIN/' : '/api/login', { at, headers: from('203.0.113.9'), body: { email: 'x@example.com', password: 'wrong-pass' } });
    assert.equal(r.status, 401, `try ${i + 1} is allowed`);
  }
  const over = await call('POST', '/api/login', { at, headers: from('203.0.113.9'), body: { email: 'x@example.com', password: 'wrong-pass' } });
  assert.equal(over.status, 429, 'the request after the limit is refused, whatever the client wrote in the header');
  const other = await call('POST', '/api/login', { at, headers: from('198.51.100.7'), body: { email: 'x@example.com', password: 'wrong-pass' } });
  assert.equal(other.status, 401, 'a different real address has its own count');
});

function fakeLimiter(max, opts) {
  const lim = limiter(max, 60_000, opts);
  const hit = (ip) => { let code = 200; lim({ ip }, { status: (c) => { code = c; return { json: () => {} }; } }, () => {}); return code; };
  return { lim, hit };
}

test('a full limiter sweeps expired entries and keeps live counts', () => {
  let now = 1_000_000;
  const { lim, hit } = fakeLimiter(2, { maxKeys: 3, now: () => now });
  hit('old-1'); hit('old-2'); hit('old-3');
  now += 61_000; // those three have expired
  assert.equal(hit('guesser'), 200);
  assert.equal(hit('guesser'), 200);
  hit('new-1'); // table is over its size: the sweep drops only the expired entries
  assert.equal(lim.size(), 2);
  assert.equal(hit('guesser'), 429, 'the live count survived the sweep');
});

test('a limiter flooded with live callers stays bounded', () => {
  let now = 1_000_000;
  const { lim, hit } = fakeLimiter(2, { maxKeys: 50, now: () => now });
  for (let i = 0; i < 5000; i++) { hit('flood-' + i); now += 1; assert.ok(lim.size() <= 50); }
});

test('IPv6 callers count per /64, IPv4 per address', () => {
  assert.equal(clientKey('2001:db8:1:2:3:4:5:6'), clientKey('2001:db8:1:2::9'));
  assert.equal(clientKey('2001:DB8:0001:0002:ffff::1'), '2001:db8:1:2::/64');
  assert.notEqual(clientKey('2001:db8:1:3::1'), clientKey('2001:db8:1:2::1'));
  assert.equal(clientKey('203.0.113.9'), '203.0.113.9');
  assert.equal(clientKey('::ffff:203.0.113.9'), '::ffff:203.0.113.9');
  assert.equal(clientKey('2001:DB8:0001:0002:ffff::1', 48), '2001:db8:1::/48');
  assert.equal(clientKey('2001:db8:1:2::1', 48), clientKey('2001:db8:1:ffff::1', 48));
  const { hit } = fakeLimiter(2, { now: () => 0 });
  hit('2001:db8:1:2::a'); hit('2001:db8:1:2::b');
  assert.equal(hit('2001:db8:1:2::c'), 429, 'rotating within a /64 does not get a new count');
});

test('two setup requests at once create only one admin', async () => {
  const at = await freshApp();
  const tries = await Promise.all(['one@example.com', 'two@example.com', 'three@example.com'].map((email) =>
    call('POST', '/api/admin/bootstrap', { at, body: { email, password: 'password1', key: 'test-setup-key' } })));
  assert.deepEqual(tries.map((r) => r.status).sort(), [200, 409, 409]);
});

test('a station registers, cannot self-approve, and sees nothing until approved', async () => {
  const bad = await call('POST', '/api/register', { body: { email: 'sam@example.com', password: 'short', call_letters: 'kxyz', market: 'Peoria' } });
  assert.equal(bad.status, 400);
  const reg = await call('POST', '/api/register', { body: { email: 'sam@example.com', password: 'password1', call_letters: 'kxyz', market: 'Peoria', format: 'Rock', contact_name: 'Sam', approved: true, is_admin: true } });
  assert.equal(reg.status, 201);
  assert.equal((await call('POST', '/api/register', { body: { email: 'SAM@example.com', password: 'password1', call_letters: 'k', market: 'p' } })).status, 409);
  assert.equal((await call('POST', '/api/login', { body: { email: 'sam@example.com', password: 'nope-nope' } })).status, 401);
  const login = await call('POST', '/api/login', { body: { email: 'sam@example.com', password: 'password1' } });
  assert.equal(login.status, 200);
  assert.equal(login.data.station.approved, false);
  assert.equal(login.data.station.is_admin, false);
  assert.equal(login.data.station.call_letters, 'KXYZ');
  assert.equal('password_hash' in login.data.station, false);
  station = login.data.token;
  assert.equal((await call('GET', '/api/shows', { token: station })).status, 403);
  assert.equal((await call('POST', '/api/download-token', { token: station })).status, 403);
  assert.equal((await call('GET', '/api/admin/stations', { token: station })).status, 403);
  assert.equal((await call('PATCH', '/api/me', { token: station, body: { approved: true, is_admin: true, auto_delivery: true } })).data.station.approved, false);
  assert.equal((await call('PATCH', '/api/me', { token: station, body: { delivery_email: 'someone@example.com' } })).status, 403);
  assert.equal((await call('GET', '/api/shows')).status, 401);
});

test('show numbers, drafts, publishing rules', async () => {
  let list = await call('GET', '/api/shows', { token: admin });
  assert.equal(list.data.next_number, 101);
  assert.equal((await call('PUT', '/api/admin/shows/101', { token: station, body: { title: 'x' } })).status, 403);
  assert.equal((await call('POST', '/api/admin/shows/101/breaks/1/file', { token: admin, form: fileForm(1) })).status, 404);
  await call('PUT', '/api/admin/shows/101', { token: admin, body: { title: 'When the Plan Changes', air_date: day(-2), summary: 'Sum' } });
  assert.equal((await call('POST', '/api/admin/shows/101/publish', { token: admin })).status, 400);
  const notMp3 = await call('POST', '/api/admin/shows/101/breaks/1/file', { token: admin, form: fileForm(1, Buffer.from('<html>nope</html>')) });
  assert.equal(notMp3.status, 400);
  for (let n = 1; n <= 8; n++) assert.equal((await call('POST', `/api/admin/shows/101/breaks/${n}/file`, { token: admin, form: fileForm(n) })).status, 200);
  assert.equal((await call('POST', '/api/admin/shows/101/breaks/9/file', { token: admin, form: fileForm(9) })).status, 400);
  // 102 airs in the future, 103 stays a draft
  assert.equal((await call('PUT', '/api/admin/shows/102', { token: admin, body: { title: 'Second', air_date: day(5), create: true } })).status, 200);
  for (let n = 1; n <= 8; n++) await call('POST', `/api/admin/shows/102/breaks/${n}/file`, { token: admin, form: fileForm(n) });
  await call('PUT', '/api/admin/shows/103', { token: admin, body: { title: 'Draft', air_date: day(12) } });
  list = await call('GET', '/api/shows', { token: admin });
  assert.equal(list.data.next_number, 104);
  assert.equal(list.data.shows.length, 3);
  // A window opened before 101 was saved still thinks 101 is the next free number.
  const stale = await call('PUT', '/api/admin/shows/101', { token: admin, body: { title: 'Stale tab', air_date: day(30), create: true } });
  assert.equal(stale.status, 409);
  const s101 = (await call('GET', '/api/shows', { token: admin })).data.shows.find((s) => s.number === 101);
  assert.equal(s101.title, 'When the Plan Changes');
  assert.equal(s101.breaks.filter((b) => b.has_file).length, 8);
  // Two windows creating the same new number at once: one wins, the other is told.
  const both = await Promise.all(['A', 'B'].map((t) => call('PUT', '/api/admin/shows/500', { token: admin, body: { title: t, create: true, status: 'draft' } })));
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  const winner = both.find((r) => r.status === 200).data.show.title;
  assert.equal((await call('GET', '/api/shows', { token: admin })).data.shows.find((s) => s.number === 500).title, winner);
});

test('approval emails the station; publishing emails once', async () => {
  const stations = await call('GET', '/api/admin/stations', { token: admin });
  const sam = stations.data.stations.find((s) => s.email === 'sam@example.com');
  outbox.length = 0;
  // Sam never confirmed the email, so approving takes an explicit "approve anyway".
  const unconfirmed = await call('PATCH', '/api/admin/stations/' + sam.id, { token: admin, body: { approved: true } });
  assert.equal(unconfirmed.status, 409);
  assert.equal(outbox.length, 0);
  assert.equal((await call('GET', '/api/me', { token: station })).data.station.approved, false);
  assert.equal((await call('PATCH', '/api/admin/stations/' + sam.id, { token: admin, body: { approved: true, force: 'yes' } })).status, 409, 'only force: true counts');
  assert.equal((await call('PATCH', '/api/admin/stations/' + sam.id, { token: admin, body: { approved: true, force: true } })).status, 200);
  assert.equal(outbox.length, 1);
  assert.equal((await call('PATCH', '/api/admin/stations/' + sam.id, { token: admin, body: { approved: true } })).status, 200, 'already approved: no force needed, no second email');
  assert.equal(outbox.length, 1);
  assert.deepEqual(outbox[0].to, ['sam@example.com']);
  // An address saved before confirmation existed is not used.
  await store.updateStation(sam.id, { delivery_email: 'legacy@example.com' });
  assert.equal((await call('GET', '/api/me', { token: station })).data.station.delivery_email, null);
  outbox.length = 0;
  const change = await call('PATCH', '/api/me', { token: station, body: { delivery_email: 'traffic@example.com' } });
  assert.equal(change.status, 200);
  assert.equal(change.data.confirm_sent, true);
  assert.equal(change.data.station.delivery_email, null, 'not used until confirmed');
  assert.equal(change.data.station.delivery_email_pending, 'traffic@example.com');
  assert.deepEqual(outbox[0].to, ['traffic@example.com']);
  const link = (i) => outbox[i].text.match(/#delivery=(\S+)/)[1];
  const first = link(0);
  // Saving the same pending address again right away does not send another email.
  assert.equal((await call('PATCH', '/api/me', { token: station, body: { delivery_email: 'traffic@example.com' } })).data.confirm_sent, false);
  assert.equal(outbox.length, 1);
  // Changing it replaces the pending address; switching back sends a new link, and the
  // first link never works again.
  await call('PATCH', '/api/me', { token: station, body: { delivery_email: 'wrong@example.com' } });
  assert.equal((await call('POST', '/api/delivery-email/confirm', { body: { token: first } })).status, 400);
  await call('PATCH', '/api/me', { token: station, body: { delivery_email: 'traffic@example.com' } });
  assert.equal(outbox.length, 3);
  assert.equal((await call('POST', '/api/delivery-email/confirm', { body: { token: first } })).status, 400, 'an old link does not come back to life');
  // Ten minutes later the station can ask for the email again.
  await store.updateStation(sam.id, { delivery_sent_at: new Date(Date.now() - 11 * 60 * 1000).toISOString() });
  assert.equal((await call('PATCH', '/api/me', { token: station, body: { delivery_email: 'traffic@example.com' } })).data.confirm_sent, true);
  assert.equal(outbox.length, 4);
  assert.equal((await call('POST', '/api/delivery-email/confirm', { body: { token: 'x.y' } })).status, 400);
  assert.equal((await call('POST', '/api/delivery-email/confirm', { body: { token: station } })).status, 400, 'a session token is not a confirmation');
  const ok = await call('POST', '/api/delivery-email/confirm', { body: { token: link(3) } });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.call_letters, 'KXYZ');
  assert.equal((await call('POST', '/api/delivery-email/confirm', { body: { token: link(3) } })).status, 400, 'used links do not work again');
  const me = (await call('GET', '/api/me', { token: station })).data.station;
  assert.equal(me.delivery_email, 'traffic@example.com');
  assert.equal(me.delivery_email_pending, null);
  // If the confirmation cannot be sent, the other settings in the same save still stick.
  outbox.fail = true;
  const lost = await call('PATCH', '/api/me', { token: station, body: { auto_delivery: false, delivery_email: 'new@example.com' } });
  outbox.fail = false;
  assert.equal(lost.status, 502);
  const after = (await call('GET', '/api/me', { token: station })).data.station;
  assert.equal(after.auto_delivery, false);
  assert.equal(after.delivery_email, 'traffic@example.com');
  assert.equal(after.delivery_email_pending, null);
  await call('PATCH', '/api/me', { token: station, body: { auto_delivery: true } });
  outbox.length = 0;
  const pub = await call('POST', '/api/admin/shows/101/publish', { token: admin });
  assert.equal(pub.status, 200);
  assert.equal(pub.data.emailed, 1);
  assert.deepEqual(outbox[0].to, ['traffic@example.com']);
  assert.match(outbox[0].subject, /Show 101/);
  await call('POST', '/api/admin/shows/101/publish', { token: admin });
  assert.equal(outbox.length, 1, 'publishing again does not email again');
  assert.equal(pub.data.mail_failed, false);
  // A second station, so one bad address can fail while the other goes out.
  await call('POST', '/api/register', { body: { email: 'lee@example.com', password: 'password1', call_letters: 'wlee', market: 'Joliet' } });
  const lee = (await call('GET', '/api/admin/stations', { token: admin })).data.stations.find((s) => s.email === 'lee@example.com');
  await call('PATCH', '/api/admin/stations/' + lee.id, { token: admin, body: { approved: true, force: true } });
  // Back to an unconfirmed old-style address: notices must go to the login email instead.
  await store.updateStation(sam.id, { delivery_email: 'legacy@example.com', delivery_email_ok: false });
  outbox.length = 0;
  outbox.fail = ['sam@example.com'];
  const partial = await call('POST', '/api/admin/shows/102/publish', { token: admin });
  outbox.fail = false;
  assert.equal(partial.status, 200);
  assert.equal(partial.data.show.status, 'published');
  assert.equal(partial.data.emailed, 1);
  assert.equal(partial.data.mail_failed, true, 'the page is told the email did not reach everyone');
  assert.deepEqual(partial.data.failed, ['sam@example.com'], 'only the failed address, and never the unconfirmed one');
  assert.deepEqual(outbox.map((m) => m.to), [['lee@example.com']]);
  await store.updateStation(sam.id, { delivery_email: 'traffic@example.com', delivery_email_ok: true });
  assert.equal((await call('PATCH', '/api/admin/stations/' + lee.id, { token: admin, body: { approved: false } })).status, 200, 'removing access never needs force');
});

test('stations see published shows only, with numbered file names', async () => {
  const list = await call('GET', '/api/shows', { token: station });
  assert.deepEqual(list.data.shows.map((s) => s.number), [101, 102], 'drafts 103 and 500 are hidden');
  assert.equal(list.data.on_air, 101);
  assert.equal(list.data.shows[0].breaks[0].file_name, 'ALT101-01.mp3');
  assert.equal(list.data.shows[0].total_seconds, 8 * 120 + 36);
  assert.equal(JSON.stringify(list.data).includes('Draft'), false);
});

test('downloads need a fresh download token, sent in the body', async () => {
  assert.equal((await download('/api/shows/101/breaks/1/file')).status, 401);
  assert.equal((await download('/api/shows/101/breaks/1/file', station)).status, 401, 'a session token is not a download token');
  const t = (await call('POST', '/api/download-token', { token: station })).data.t;
  assert.equal((await call('GET', '/api/shows/101/breaks/3/file?t=' + t)).status, 404, 'tokens in the address are not accepted');
  assert.equal((await call('GET', '/api/shows/102/zip?t=' + t)).status, 404);
  const f = await download('/api/shows/101/breaks/3/file', t);
  assert.equal(f.status, 200);
  assert.equal(f.headers.get('content-disposition'), 'attachment; filename="ALT101-03.mp3"');
  assert.deepEqual(f.data, mp3(3));
  assert.equal((await download('/api/shows/103/breaks/1/file', t)).status, 404, 'drafts are hidden');
  assert.equal((await download('/api/shows/103/zip', t)).status, 404);
  const big = await call('POST', '/api/shows/101/breaks/3/file', { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, form: 't=' + 'x'.repeat(10000) });
  assert.equal(big.status, 413, 'an oversized form is the caller\'s problem, not a 500');
  const zip = await download('/api/shows/102/zip', t);
  assert.equal(zip.status, 200);
  assert.equal(zip.data.subarray(0, 2).toString(), 'PK');
  assert.ok(zip.data.includes(Buffer.from('ALT102-08.mp3')));
});

test('the public site sees only the show on the air', async () => {
  const cur = await call('GET', '/api/current-show');
  assert.equal(cur.data.number, 101);
  assert.equal(cur.data.breaks.length, 8);
  assert.equal('file_name' in cur.data.breaks[0], false);
  assert.equal(cur.headers.get('cache-control'), 'public, max-age=10');
  // Saving a show drops the kept copy, so an edit shows up at once.
  await call('PUT', '/api/admin/shows/101', { token: admin, body: { title: 'Plan Changed', air_date: day(-2), summary: 'Sum' } });
  assert.equal((await call('GET', '/api/current-show')).data.title, 'Plan Changed');
});

test('the current show is loaded once a minute at most, and rate limited', async () => {
  const st = await makeIsolatedStore();
  let loads = 0;
  const listShows = st.listShows.bind(st);
  st.listShows = async () => { loads++; await new Promise((r) => setTimeout(r, 20)); return listShows(); };
  await st.putShow(7, { number: 7, title: 'On now', status: 'published', air_date: day(-1), breaks: [] });
  const { at } = await freshSetup({ store: st });
  const first = await Promise.all(Array.from({ length: 5 }, () => call('GET', '/api/current-show', { at })));
  assert.deepEqual(first.map((r) => r.data.number), [7, 7, 7, 7, 7]);
  assert.equal(loads, 1, 'callers that arrive together share one load');
  for (let i = 5; i < 60; i++) assert.equal((await call('GET', '/api/current-show', { at })).status, 200);
  assert.equal(loads, 1, 'later callers get the kept copy');
  assert.equal((await call('GET', '/api/current-show', { at })).status, 429, '60 a minute per address');
});

test('a new request is shown to the show team only once its email is confirmed', async () => {
  const f = await freshWithAdmin();
  const before = config.notifyEmail;
  config.notifyEmail = 'team@example.com';
  test.after(() => { config.notifyEmail = before; });
  outbox.length = 0;
  const reg = await call('POST', '/api/register', { at: f.at, body: { email: 'new@example.com', password: 'password1', call_letters: 'wnew', market: 'Rockford' } });
  assert.equal(reg.status, 201);
  assert.equal(reg.data.confirm_sent, true);
  assert.deepEqual(outbox.map((m) => m.to), [['new@example.com']], 'only the station is emailed, not the team');
  const link = outbox[0].text.match(/#confirm=(\S+)/)[1];
  const list = async () => (await call('GET', '/api/admin/stations', { at: f.at, token: f.admin })).data.stations;
  const row = (await list()).find((s) => s.email === 'new@example.com');
  assert.equal(row.email_verified, false);
  assert.equal((await list()).find((s) => s.is_admin).email_verified, false);
  assert.equal((await call('POST', '/api/register/confirm', { at: f.at, body: { token: 'x.y' } })).status, 400);
  assert.equal((await call('POST', '/api/register/confirm', { at: f.at, body: { token: f.admin } })).status, 400, 'a session token is not a confirmation');
  outbox.length = 0;
  const ok = await call('POST', '/api/register/confirm', { at: f.at, body: { token: link } });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.call_letters, 'WNEW');
  assert.deepEqual(outbox.map((m) => m.to), [['team@example.com']]);
  assert.doesNotMatch(outbox[0].subject, /unverified/);
  assert.match(outbox[0].text, /new@example\.com/);
  assert.equal((await list()).find((s) => s.email === 'new@example.com').email_verified, true);
  assert.equal((await call('POST', '/api/register/confirm', { at: f.at, body: { token: link } })).status, 200);
  assert.equal(outbox.length, 1, 'confirming again does not tell the team again');
  assert.equal((await call('PATCH', '/api/admin/stations/' + row.id, { at: f.at, token: f.admin, body: { approved: true } })).status, 200, 'a confirmed station needs no force');
  // If the confirmation cannot be sent, the team is told now, marked unverified.
  outbox.length = 0;
  outbox.fail = ['bounce@example.com'];
  const lost = await call('POST', '/api/register', { at: f.at, body: { email: 'bounce@example.com', password: 'password1', call_letters: 'wbnc', market: 'Elgin' } });
  outbox.fail = false;
  assert.equal(lost.status, 201);
  assert.equal(lost.data.confirm_sent, false);
  assert.deepEqual(outbox.map((m) => m.to), [['team@example.com']]);
  assert.match(outbox[0].subject, /\(email unverified\)/);
  // Deleting a login ends it; a link from before does not confirm a new login at that address.
  const old = (await list()).find((s) => s.email === 'new@example.com');
  const session = (await call('POST', '/api/login', { at: f.at, body: { email: 'new@example.com', password: 'password1' } })).data.token;
  assert.equal((await call('DELETE', '/api/admin/stations/' + old.id, { at: f.at, token: session })).status, 403, 'stations cannot delete');
  const warn = console.warn, logged = [];
  console.warn = (line) => logged.push(line);
  try { assert.equal((await call('DELETE', '/api/admin/stations/' + old.id, { at: f.at, token: f.admin })).status, 200); }
  finally { console.warn = warn; }
  const adminId = (await list()).find((s) => s.is_admin).id;
  assert.deepEqual(logged.map((l) => JSON.parse(l)), [{ msg: 'station deleted', id: old.id, by: adminId }]);
  assert.equal((await call('DELETE', '/api/admin/stations/' + old.id, { at: f.at, token: f.admin })).status, 404);
  assert.equal((await call('DELETE', '/api/admin/stations/' + (await list()).find((s) => s.is_admin).id, { at: f.at, token: f.admin })).status, 400, 'not the show team login');
  assert.equal((await call('GET', '/api/me', { at: f.at, token: session })).status, 401);
  assert.equal((await call('POST', '/api/login', { at: f.at, body: { email: 'new@example.com', password: 'password1' } })).status, 401);
  assert.equal((await call('POST', '/api/register', { at: f.at, body: { email: 'new@example.com', password: 'password2', call_letters: 'wnew', market: 'Rockford' } })).status, 201);
  assert.equal((await call('GET', '/api/me', { at: f.at, token: session })).status, 401, 'a session from the deleted login does not work on the new one');
  assert.equal((await call('POST', '/api/register/confirm', { at: f.at, body: { token: link } })).status, 400);
  assert.equal((await list()).find((s) => s.email === 'new@example.com').email_verified, false);
});

test('a locked login lets in only a browser that login trusts, and ignores everyone else', async () => {
  const f = await freshWithAdmin();
  const { id } = await f.station('pat@example.com');
  await f.station('lee@example.com');
  let ip = 0;
  const login = (password, { email = 'pat@example.com', device, cookie } = {}) => call('POST', '/api/login', { at: f.at,
    headers: { 'X-Forwarded-For': `198.51.${Math.floor(++ip / 250)}.${ip % 250}`, ...(cookie ? { Cookie: cookie } : {}) }, body: { email, password, device } });
  const lockedUntil = async (who = id) => Date.parse((await f.store.getStation(who)).login_locked_until || 0);
  const first = await login('password1');
  assert.equal(first.status, 200);
  let dev = first.data.device;
  assert.match(dev, /^[\w-]+\.[\w-]+$/);
  const cookie = first.headers.get('set-cookie');
  assert.match(cookie, new RegExp(`^altered_device=${dev}; Max-Age=7776000; Path=/api/login; HttpOnly; Secure; SameSite=Lax$`));
  const n = JSON.parse(Buffer.from(dev.split('.')[0], 'base64url').toString()).n;
  const stored = JSON.stringify(await f.store.getStation(id));
  assert.ok(n.length >= 20 && !stored.includes(n) && !stored.includes(dev), 'only a hash of the device value is stored');
  const lee = (await login('password1', { email: 'lee@example.com' })).data.device;
  // Lock it from many addresses.
  for (let i = 0; i < 10; i++) assert.equal((await login('wrong-pass')).status, 401);
  const wrong = await login('wrong-pass'), right = await login('password1');
  assert.equal(right.status, 429, 'the right password without a trusted device is refused during the lock');
  assert.deepEqual([wrong.status, wrong.data], [right.status, right.data], 'and learns nothing from the answer');
  assert.equal((await login('password1', { device: lee })).status, 429, "another login's device token does not unlock this one");
  assert.equal((await login('password1', { device: 'made-up' })).status, 429);
  assert.equal((await login('password1', { cookie: `altered_device=${lee}` })).status, 429, 'not as a cookie either');
  const back = await login('password1', { device: dev });
  assert.equal(back.status, 200, 'a trusted device gets in during the lock');
  const devCount = (await f.store.getStation(id)).devices.length;
  dev = back.data.device;
  assert.equal(JSON.parse(Buffer.from(dev.split('.')[0], 'base64url').toString()).n, n, 'and stays the same device, good for longer');
  assert.equal('devices' in back.data.station, false, 'device hashes are never shown');
  assert.ok(await lockedUntil() > Date.now(), 'the lock stays for everyone else');
  assert.equal((await login('password1')).status, 429);
  assert.equal((await login('password1', { cookie: `other=1; altered_device=${dev}` })).status, 200, 'the token also works as the cookie');
  assert.equal((await f.store.getStation(id)).devices.length, devCount, 'using a device adds no new one');
  // Without a trusted device, tries during a lock leave no trace, right or wrong.
  const state = async () => { const x = await f.store.getStation(id); return [x.login_fails, x.login_locks, x.login_locked_until]; };
  const none = await state();
  for (let i = 0; i < 9; i++) assert.equal((await login('wrong-pass')).status, 429);
  assert.equal((await login('password1')).status, 429);
  const nineAndOne = await state();
  for (let i = 0; i < 10; i++) assert.equal((await login('wrong-pass')).status, 429);
  assert.deepEqual([nineAndOne, await state()], [none, none], '9 wrong and 1 right, 10 wrong, and no tries all leave the same state');
  // A new lock soon after the last one ends lasts twice as long.
  await f.store.updateStation(id, { login_locked_until: new Date(Date.now() - 1000).toISOString() });
  for (let i = 0; i < 10; i++) assert.equal((await login('wrong-pass')).status, 401);
  const s = await f.store.getStation(id);
  assert.equal(s.login_locks, 2);
  assert.ok(Date.parse(s.login_locked_until) - Date.now() > 29 * 60 * 1000, 'the lock grew to 30 minutes');
  // A trusted device can still be used, but not to guess: after 5 wrong passwords it is no longer trusted.
  for (let i = 0; i < 5; i++) assert.equal((await login('wrong-pass', { device: dev })).status, 401);
  assert.equal((await login('password1', { device: dev })).status, 429);
  // The lock ends by itself, and a right password then clears the streak.
  await f.store.updateStation(id, { login_locked_until: new Date(Date.now() - 1000).toISOString() });
  assert.equal((await login('password1')).status, 200, 'the lock ends');
  assert.equal((await f.store.getStation(id)).login_locks, 0);
  for (let i = 0; i < 11; i++) assert.equal((await login('wrong-pass', { email: 'nobody@example.com' })).status, 401, 'unknown emails are never locked');
  // A password reset lifts a lock and forgets the devices trusted before it.
  for (let i = 0; i < 10; i++) await login('wrong-pass');
  const old = (await f.store.getStation(id)).devices.length;
  assert.ok(old >= 1);
  outbox.length = 0;
  await call('POST', '/api/password/forgot', { at: f.at, body: { email: 'pat@example.com' } });
  const reset = await call('POST', '/api/password/reset', { at: f.at, body: { token: outbox[0].text.match(/#reset=(\S+)/)[1], password: 'password2' } });
  assert.equal(reset.status, 200);
  assert.equal(reset.data.station.email_verified, true);
  assert.equal((await f.store.getStation(id)).devices.length, 1, 'only the browser that reset it is trusted');
  assert.equal((await login('wrong-pass')).status, 401, 'the reset lifted the lock');
  assert.equal((await login('password2', { device: reset.data.device })).status, 200);
});

test('device tokens expire, are capped per login, and stop guessing even when sent all at once', async () => {
  const f = await freshWithAdmin();
  const { id } = await f.station('max@example.com');
  let ip = 0;
  const login = (password, device) => call('POST', '/api/login', { at: f.at, headers: { 'X-Forwarded-For': `203.0.${Math.floor(++ip / 250)}.${ip % 250}` }, body: { email: 'max@example.com', password, device } });
  const tokens = [];
  for (let i = 0; i < 12; i++) tokens.push((await login('password1')).data.device);
  assert.equal((await f.store.getStation(id)).devices.length, 10, 'at most 10 devices per login');
  // Wrong passwords sent at the same time all count: exactly 10 get the normal answer.
  const burst = await Promise.all(Array.from({ length: 15 }, () => login('wrong-pass')));
  assert.deepEqual(burst.map((r) => r.status).sort(), [...Array(10).fill(401), ...Array(5).fill(429)]);
  assert.equal((await login('password1', tokens[0])).status, 429, 'the oldest device was dropped');
  assert.equal((await login('password1', tokens[11])).status, 200);
  // A stolen token cannot be used to guess, even with all the guesses at once.
  const guesses = await Promise.all(Array.from({ length: 12 }, () => login('wrong-pass', tokens[11])));
  assert.equal(guesses.filter((r) => r.status === 401).length, 5);
  assert.equal((await f.store.getStation(id)).devices.length, 9, 'the device was dropped');
  // An expired device is not trusted.
  const s = await f.store.getStation(id);
  await f.store.updateStation(id, { devices: s.devices.map((d) => ({ ...d, exp: new Date(Date.now() - 1000).toISOString() })) });
  assert.equal((await login('password1', tokens[10])).status, 429);
  // However long the streak, a lock is at most a day.
  await f.store.updateStation(id, { login_locks: 40, login_fails: 9, login_locked_until: new Date(Date.now() - 1000).toISOString() });
  await login('wrong-pass');
  const left = Date.parse((await f.store.getStation(id)).login_locked_until) - Date.now();
  assert.ok(left > 23.9 * 3600 * 1000 && left <= 24 * 3600 * 1000, 'capped at 24 hours');
});

test('the show team login is not exempt: during a lock only its trusted devices get in', async () => {
  const f = await freshWithAdmin();
  let ip = 0;
  const login = (password, device) => call('POST', '/api/login', { at: f.at, headers: { 'X-Forwarded-For': `192.0.2.${++ip}` }, body: { email: 'boss@example.com', password, device } });
  const trusted = (await login('password1')).data.device;
  for (let i = 0; i < 10; i++) await login('wrong-pass');
  assert.equal((await login('password1')).status, 429, 'the show team password alone does not get past the lock');
  const ok = await login('password1', trusted);
  assert.equal(ok.status, 200);
  assert.equal(ok.data.station.is_admin, true);
});

test('the login limit counts IPv6 callers per /48', async () => {
  const at = await freshApp();
  for (let i = 0; i < 10; i++) {
    const r = await call('POST', '/api/login', { at, headers: { 'X-Forwarded-For': `2001:db8:7:${i.toString(16)}::1` }, body: { email: 'x@example.com', password: 'wrong-pass' } });
    assert.equal(r.status, 401);
  }
  assert.equal((await call('POST', '/api/login', { at, headers: { 'X-Forwarded-For': '2001:db8:7:ffff::2' }, body: { email: 'x@example.com', password: 'wrong-pass' } })).status, 429, 'a new /64 in the same /48 shares the count');
  assert.equal((await call('POST', '/api/login', { at, headers: { 'X-Forwarded-For': '2001:db8:8::1' }, body: { email: 'x@example.com', password: 'wrong-pass' } })).status, 401, 'another /48 has its own');
});

test('a trusted browser is limited per device, not by a shared address', async () => {
  const f = await freshWithAdmin();
  await f.station('ann@example.com');
  const shared = { 'X-Forwarded-For': '2001:db8:aa:1::1' };
  const login = (password, device, headers = shared) => call('POST', '/api/login', { at: f.at, headers, body: { email: 'ann@example.com', password, device } });
  const dev = (await login('password1', undefined, { 'X-Forwarded-For': '198.51.100.200' })).data.device;
  // A neighbour in the same /48 uses up the address's tries (on another login, so ann is not locked).
  for (let i = 0; i < 10; i++) await call('POST', '/api/login', { at: f.at, headers: { 'X-Forwarded-For': `2001:db8:aa:${i + 2}::9` }, body: { email: 'nobody@example.com', password: 'wrong-pass' } });
  const used = await login('password1');
  assert.deepEqual([used.status, used.data.error], [429, 'Too many tries. Wait a few minutes and try again.'], 'the shared address is used up');
  const ok = await login('password1', dev);
  assert.equal(ok.status, 200, 'the trusted browser still gets in');
  // A forged token does not escape the address limit.
  const [body, mac] = ok.data.device.split('.');
  const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
  const forged = Buffer.from(JSON.stringify({ ...payload, n: 'x' })).toString('base64url') + '.' + mac;
  assert.deepEqual([(await login('password1', forged)).data.error], [used.data.error]);
  // Nor does a signed token the login no longer trusts: it cannot be used to make new devices.
  const st = await f.store.getStation(ok.data.station.id);
  await f.store.updateStation(st.id, { devices: [] });
  const dropped = await login('password1', dev);
  assert.deepEqual([dropped.status, dropped.data.error], [429, used.data.error], 'charged to the address, which is used up');
  await f.store.updateStation(st.id, { devices: st.devices });
  // A device has its own count, wherever its tries come from.
  let t = ok.data.device;
  for (let i = 0; i < 8; i++) { const r = await login('password1', t, { 'X-Forwarded-For': `192.0.2.${i}` }); assert.equal(r.status, 200); t = r.data.device; }
  assert.equal((await login('password1', t, { 'X-Forwarded-For': '192.0.2.99' })).status, 429, '10 tries per device per 15 minutes');
});

test('one address gets at most 20 sign-ups a day', async () => {
  let now = Date.now();
  const st = await makeIsolatedStore();
  const srv = createApp({ store: st, files: await makeFiles(), clock: () => now }).listen(0);
  test.after(() => srv.close());
  const at = `http://127.0.0.1:${srv.address().port}`;
  let i = 0;
  const reg = (ip = '203.0.113.50') => call('POST', '/api/register', { at, headers: { 'X-Forwarded-For': ip }, body: { email: `d${++i}@example.com`, password: 'password1', call_letters: 'wday', market: 'Joliet' } });
  for (let round = 0; round < 2; round++) {
    for (let k = 0; k < 10; k++) assert.equal((await reg()).status, 201);
    now += 16 * 60 * 1000;
  }
  assert.equal((await reg()).status, 429, 'the 21st in a day is refused');
  assert.equal((await reg('203.0.113.51')).status, 201, 'other addresses are not affected');
  now += 24 * 3600 * 1000;
  assert.equal((await reg()).status, 201, 'a day later it works again');
});

test('the per-address limit still stops guessing from one client, right password or not', async () => {
  const f = await freshWithAdmin();
  await f.station('kim@example.com');
  const login = (password) => call('POST', '/api/login', { at: f.at, headers: { 'X-Forwarded-For': '203.0.113.9' }, body: { email: 'kim@example.com', password } });
  for (let i = 0; i < 10; i++) assert.notEqual((await login('wrong-pass')).status, 200);
  assert.equal((await login('password1')).status, 429, 'one client gets 10 tries per 15 minutes');
});

test('the sign-up email does not repeat what the caller typed, and is capped per day', async (t) => {
  const before = config.notifyEmail;
  config.notifyEmail = 'team@example.com';
  t.after(() => { config.notifyEmail = before; });
  const st = await makeIsolatedStore();
  const srv = createApp({ store: st, files: await makeFiles(), registerMaxConfirms: 2 }).listen(0);
  test.after(() => srv.close());
  const at = `http://127.0.0.1:${srv.address().port}`;
  const reg = (i) => call('POST', '/api/register', { at, headers: { 'X-Forwarded-For': `192.0.2.${i}` }, body: { email: `s${i}@example.com`, password: 'password1', call_letters: 'BUY CHEAP PILLS', market: 'Spam' } });
  outbox.length = 0;
  assert.equal((await reg(1)).data.confirm_sent, true);
  assert.doesNotMatch(outbox[0].text, /PILLS/i, 'the call letters are not in the email');
  assert.match(outbox[0].text, /^Someone asked for an Altered/);
  assert.equal((await reg(2)).data.confirm_sent, true);
  outbox.length = 0;
  const warn = console.warn;
  console.warn = () => {};
  let over, again;
  try { over = await reg(3); again = await reg(4); } finally { console.warn = warn; }
  assert.deepEqual([over.status, over.data.confirm_sent, again.status, again.data.confirm_sent], [201, false, 201, false], 'requests are kept, not emailed');
  assert.deepEqual(outbox.map((m) => m.to), [['team@example.com']], 'the team hears once, nobody else is emailed');
  assert.match(outbox[0].subject, /too many sign-ups/);
  assert.ok((await st.listStations()).some((s) => s.email === 's4@example.com'), 'the request over the cap is saved');
});

test('without email, a new delivery address is refused before it uses up a send', async () => {
  const f = await freshWithAdmin();
  const { id, token } = await f.station('nomail@example.com', { approve: true });
  const env = process.env.NODE_ENV, key = config.resendApiKey;
  process.env.NODE_ENV = 'production'; // outside tests, no RESEND_API_KEY means email is off
  config.resendApiKey = ''; // never send for real, even if the machine running the tests has a key
  let r;
  try { r = await call('PATCH', '/api/me', { at: f.at, token, body: { auto_delivery: false, delivery_email: 'elsewhere@example.com' } }); }
  finally { process.env.NODE_ENV = env; config.resendApiKey = key; }
  assert.equal(r.status, 503);
  assert.match(r.data.error, /needs email to be turned on/);
  const s = await f.store.getStation(id);
  assert.equal(s.delivery_sends, undefined, 'no send was counted');
  assert.equal(s.delivery_email_pending ?? null, null);
  assert.equal(s.auto_delivery, false, 'other settings in the same save still stick');
});

test('a station gets at most five delivery confirmation emails a day', async () => {
  const f = await freshWithAdmin();
  const { id, token } = await f.station('ops@example.com', { approve: true });
  outbox.length = 0;
  for (let i = 1; i <= 5; i++) {
    const r = await call('PATCH', '/api/me', { at: f.at, token, body: { delivery_email: `a${i}@example.com` } });
    assert.equal(r.data.confirm_sent, true, `email ${i} is sent`);
  }
  assert.doesNotMatch(outbox[0].text, /WTST/, 'the confirmation does not carry the call letters the station typed');
  const over = await call('PATCH', '/api/me', { at: f.at, token, body: { auto_delivery: false, delivery_email: 'a6@example.com' } });
  assert.equal(over.status, 429);
  assert.equal(outbox.length, 5);
  const me = (await call('GET', '/api/me', { at: f.at, token })).data.station;
  assert.equal(me.auto_delivery, false, 'other settings in the same save still stick');
  assert.equal(me.delivery_email_pending, 'a5@example.com');
  await f.store.updateStation(id, { delivery_sends_since: new Date(Date.now() - 25 * 3600 * 1000).toISOString() });
  assert.equal((await call('PATCH', '/api/me', { at: f.at, token, body: { delivery_email: 'a6@example.com' } })).data.confirm_sent, true, 'a day later it works again');
  // Requests sent all at once share the same count.
  await f.store.updateStation(id, { delivery_sends: 0, delivery_sends_since: null });
  outbox.length = 0;
  const burst = await Promise.all(Array.from({ length: 12 }, (_, i) => call('PATCH', '/api/me', { at: f.at, token, body: { delivery_email: `b${i}@example.com` } })));
  assert.equal(burst.filter((r) => r.status === 200).length, 5);
  assert.equal(outbox.length, 5);
});

test('a download that stops half way closes the file reads', async () => {
  const opened = [];
  const files = {
    save: async () => {}, size: async () => 1e9,
    read: () => { const r = new Readable({ read() { this.push(Buffer.alloc(16384, 1)); } }); opened.push(r); return r; }
  };
  const st = await makeIsolatedStore();
  await st.putShow(9, { number: 9, title: 'Long', status: 'published', air_date: day(-1), breaks: [1, 2, 3].map((n) => ({ n, title: '', seconds: 1, has_file: true })) });
  const f = await freshWithAdmin({ store: st, files });
  const quit = async (url) => {
    opened.length = 0;
    const t = (await call('POST', '/api/download-token', { at: f.at, token: f.admin })).data.t;
    const ctl = new AbortController();
    const r = await fetch(f.at + url, { method: 'POST', body: new URLSearchParams({ t }), signal: ctl.signal });
    assert.equal(r.status, 200);
    await r.body.getReader().read();
    ctl.abort();
    for (let i = 0; i < 100 && !opened.every((s) => s.destroyed); i++) await new Promise((res) => setTimeout(res, 20));
    return opened;
  };
  const one = await quit('/api/shows/9/breaks/1/file');
  assert.equal(one.length, 1);
  assert.ok(one[0].destroyed, 'the single file read is closed');
  const all = await quit('/api/shows/9/zip');
  assert.equal(all.length, 3);
  assert.ok(all.every((s) => s.destroyed), 'every ZIP source is closed, read or not');
});

test('a file that fails in a ZIP does not bring the server down', async (t) => {
  const crashes = [], onCrash = (e) => crashes.push(e);
  process.on('uncaughtException', onCrash);
  t.after(() => process.off('uncaughtException', onCrash));
  let opened = [], failing, sendFirst;
  const files = {
    save: async () => {}, size: async () => 1e9,
    read: () => {
      const bad = opened.length === failing;
      let sent = false;
      const r = new Readable({ read() {
        if (!bad) return this.push(Buffer.alloc(16384, 2));
        if (sendFirst && !sent) { sent = true; return this.push(Buffer.alloc(16384, 1)); }
        this.destroy(new Error('storage read failed'));
      } });
      opened.push(r); return r;
    }
  };
  const st = await makeIsolatedStore();
  await st.putShow(9, { number: 9, title: 'Broken', status: 'published', air_date: day(-1), breaks: [1, 2, 3].map((n) => ({ n, title: '', seconds: 1, has_file: true })) });
  const f = await freshWithAdmin({ store: st, files });
  // A read that breaks after one chunk, and a later file that is missing outright.
  for (const [which, chunk] of [[0, true], [2, false]]) {
    opened = []; failing = which; sendFirst = chunk;
    const tk = (await call('POST', '/api/download-token', { at: f.at, token: f.admin })).data.t;
    // The timeout turns a stalled download into a failure here instead of a hung test run.
    const r = await fetch(f.at + '/api/shows/9/zip', { method: 'POST', body: new URLSearchParams({ t: tk }), signal: AbortSignal.timeout(5000) });
    assert.equal(r.status, 200);
    await assert.rejects(r.arrayBuffer(), 'the browser sees a broken download, not a complete ZIP');
    for (let i = 0; i < 100 && !opened.every((x) => x.destroyed); i++) await new Promise((res) => setTimeout(res, 20));
    assert.equal(opened.length, 3);
    assert.ok(opened.every((x) => x.destroyed), `every ZIP source is closed (file ${which + 1} failing)`);
  }
  await new Promise((res) => setTimeout(res, 50));
  assert.deepEqual(crashes, [], 'no uncaught exception');
});

test('removing access and resetting a password end old logins', async () => {
  outbox.length = 0;
  await call('POST', '/api/password/forgot', { body: { email: 'sam@example.com' } });
  await call('POST', '/api/password/forgot', { body: { email: 'nobody@example.com' } });
  assert.equal(outbox.length, 1);
  const token = outbox[0].text.match(/#reset=(\S+)/)[1];
  const reset = await call('POST', '/api/password/reset', { body: { token, password: 'new-password' } });
  assert.equal(reset.status, 200);
  assert.equal((await call('GET', '/api/me', { token: station })).status, 401, 'old session is dead');
  assert.equal((await call('POST', '/api/password/reset', { body: { token, password: 'again-again' } })).status, 400, 'reset link works once');
  station = reset.data.token;
  const sam = (await call('GET', '/api/admin/stations', { token: admin })).data.stations.find((s) => s.email === 'sam@example.com');
  await call('PATCH', '/api/admin/stations/' + sam.id, { token: admin, body: { approved: false } });
  assert.equal((await call('GET', '/api/shows', { token: station })).status, 403);
});

// ---- affiliation agreement ----
const PNG_SIG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const application = (over = {}) => ({
  station_name: 'Test 99', licensee: 'Test Radio LLC', address: '1 Main St, Aurora, IL', city: 'Aurora, IL', website: 'https://example.com',
  air_day: 'Sunday', air_time: '9:00 am', program_director: { name: 'Pat', email: 'PD@example.com', phone: '555-0100' }, traffic_director: { position: 'Office Manager', name: 'Lee', email: 'lee@example.com', phone: '(555) 010-0101' },
  contacts: [{ position: 'General Manager', name: 'Gil', email: 'gil@example.com', phone: '555-0102' }],
  additional_stations: [{ call_letters: 'wtwo', station_name: 'Two FM', city: 'Elgin, IL', market: 'Elgin', air_day: 'Sunday', air_time: '8am' }, {}],
  agree: true, signed_name: 'Sam Signer', signed_title: 'General Manager', signature: PNG_SIG, agreement_version: '2026-12', ...over });
async function agreementApp() {
  const st = await makeIsolatedStore();
  const srv = createApp({ store: st, files: await makeFiles(), requireAgreement: true }).listen(0);
  test.after(() => srv.close());
  const at = `http://127.0.0.1:${srv.address().port}`;
  const admin = (await call('POST', '/api/admin/bootstrap', { at, body: { email: 'boss@example.com', password: 'password1', key: 'test-setup-key' } })).data.token;
  // Each try comes from its own address unless a test names one, so the sign-up limiter stays out of the way.
  let n = 0;
  const reg = (email, app, extra = {}, ip) => call('POST', '/api/register', { at, headers: { 'X-Forwarded-For': ip || `203.0.113.${++n}` }, body: { email, password: 'password1', call_letters: 'wsig', market: 'Aurora', format: 'CCM', contact_name: 'Sam Signer', application: app, ...extra } });
  const idOf = async (email) => (await call('GET', '/api/admin/stations', { at, token: admin })).data.stations.find((s) => s.email === email);
  return { at, admin, reg, idOf, store: st };
}

test('agreement: terms are public and carry the current clock and name', async () => {
  const f = await agreementApp();
  const t = (await call('GET', '/api/agreement-terms', { at: f.at })).data;
  assert.equal(t.required, true);
  assert.equal(t.version, '2026-12');
  assert.match(t.title, /^Altered with Fletcher Ford/);
  assert.ok(t.station_terms.some((x) => x.includes('3 minutes per hour') && x.includes('6 minutes of local inventory')));
  assert.ok(![...t.station_terms, ...t.network_terms, ...t.general_terms, t.title].some((x) => /ALTered|4 minutes|8 minutes/.test(x)));
});

test('agreement: an application must be complete and signed', async () => {
  const f = await agreementApp();
  assert.equal((await f.reg('a@example.com', undefined)).status, 400);
  const cases = { station_name: '', address: '', website: '', traffic_director: { name: 'Lee' }, contacts: [{ name: 'Gil' }], licensee: '', city: '', air_day: 'Funday', air_time: '25:00', agree: false, signed_name: '', signed_title: '', signature: '',
    agreement_version: '2025-01' };
  for (const [k, v] of Object.entries(cases)) {
    const r = await f.reg('a@example.com', application({ [k]: v }));
    assert.equal(r.status, 400, k + ' should be refused');
  }
  assert.equal((await f.reg('a@example.com', application({ signature: 'data:image/svg+xml;base64,AAAA' }))).status, 400);
  assert.equal((await f.reg('a@example.com', application({ signature: 'data:image/png;base64,' + 'A'.repeat(70000) }))).status, 400);
  assert.equal((await f.reg('a@example.com', application({ program_director: { email: 'nope' } }))).status, 400);
  assert.equal((await f.reg('a@example.com', application({ additional_stations: [{ call_letters: 'wtwo' }] }))).status, 400);
  assert.equal((await f.reg('a@example.com', application(), { format: '' })).status, 400);
  assert.equal((await f.reg('a@example.com', application(), { contact_name: '' })).status, 400);
  assert.equal(await f.idOf('a@example.com'), undefined, 'nothing was saved by a refused application');
  // Times are accepted however they are typed.
  let tn = 0;
  for (const t of ['9:00AM', '09:00 am', '9 AM', '9.00 a.m.']) {
    const e = 'time' + (++tn) + '@example.com';
    assert.equal((await f.reg(e, application({ air_time: t }))).status, 201, t);
    assert.equal((await f.idOf(e)).air_time, '9:00 AM', t);
  }
  assert.equal((await f.reg('ftp@example.com', application({ delivery_method: 'ftp' }))).status, 201);
  assert.equal((await f.idOf('ftp@example.com')).delivery_method, 'ftp');
  assert.equal((await f.reg('odd@example.com', application({ delivery_method: 'carrier pigeon' }))).status, 201);
  assert.equal((await f.idOf('odd@example.com')).delivery_method, 'portal');
});

test('agreement: signing records server time and address, and approval countersigns', async () => {
  const f = await agreementApp();
  const before = Date.now();
  // Fields the page might try to set for itself are ignored.
  const r = await f.reg('gm@example.com', application({ agreement: { ip: '1.2.3.4', signed_at: '2000-01-01T00:00:00Z' }, approved: true, approved_at: '2000-01-01T00:00:00Z', is_admin: true }), { approved: true }, '198.51.100.7');
  assert.equal(r.status, 201);
  const row = await f.idOf('gm@example.com');
  assert.equal(row.approved, false);
  assert.equal(row.is_admin, false);
  assert.equal(row.approved_at, null);
  assert.equal(row.licensee, 'Test Radio LLC');
  assert.equal(row.air_time, '9:00 AM');
  assert.equal(row.program_director.email, 'pd@example.com');
  assert.equal(row.program_director.position, 'Program Director');
  assert.equal(row.traffic_director.position, 'Office Manager');
  assert.deepEqual(row.contacts.map((c) => c.position + ':' + c.name), ['General Manager:Gil']);
  assert.equal(row.additional_stations[0].air_time, '8:00 AM');
  assert.deepEqual(row.additional_stations.map((s) => s.call_letters), ['WTWO']);
  assert.equal(row.signed_ip, '198.51.100.7');
  assert.equal(row.delivery_method, 'portal', 'delivery defaults to the portal');
  assert.equal(row.agreement.signed_name, 'Sam Signer');
  assert.ok(Date.parse(row.agreement.signed_at) >= before);
  assert.equal(row.agreement.signature, undefined, 'the station list does not carry signature images');

  // The station can read what it signed before it is approved.
  const token = (await call('POST', '/api/login', { at: f.at, body: { email: 'gm@example.com', password: 'password1' } })).data.token;
  const mine = (await call('GET', '/api/agreement', { at: f.at, token })).data.agreement;
  assert.equal(mine.signature, PNG_SIG);
  assert.equal(mine.approved, false);
  assert.equal(mine.signed_ip, undefined);
  // Another station cannot read it; the show team can.
  assert.equal((await call('GET', '/api/admin/stations/' + row.id + '/agreement', { at: f.at, token })).status, 403);
  assert.equal((await call('GET', '/api/admin/stations/' + row.id + '/agreement', { at: f.at, token: f.admin })).data.agreement.signed_ip, '198.51.100.7');

  outbox.length = 0;
  const ok = await call('PATCH', '/api/admin/stations/' + row.id, { at: f.at, token: f.admin, body: { approved: true, force: true } });
  assert.equal(ok.status, 200);
  assert.ok(Date.parse(ok.data.station.approved_at) >= before);
  const after = (await call('GET', '/api/agreement', { at: f.at, token })).data.agreement;
  assert.equal(after.approved, true);
  assert.ok(after.approved_at);
});

test('agreement: a login with no signed agreement cannot be approved', async () => {
  const f = await agreementApp();
  // A request saved before the agreement existed.
  await f.store.createStation('old1', { email: 'old@example.com', password_hash: 'x', pw_v: 1, call_letters: 'WOLD', market: 'Joliet', approved: false, is_admin: false, email_verified: true, created_at: new Date().toISOString() });
  const r = await call('PATCH', '/api/admin/stations/old1', { at: f.at, token: f.admin, body: { approved: true } });
  assert.equal(r.status, 409);
  assert.match(r.data.error, /has not signed the affiliation agreement/);
  assert.equal((await f.store.getStation('old1')).approved, false);
});
