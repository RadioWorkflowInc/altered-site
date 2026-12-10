// API tests against the in-memory data layer and a temp folder. Run: npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_BACKEND = 'memory';
process.env.FILES_BACKEND = 'local';
process.env.LOCAL_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'altered-'));
process.env.SESSION_SECRET = 'test-secret-test-secret-test-secret-123';
process.env.ADMIN_SETUP_KEY = 'test-setup-key';
process.env.ALLOWED_ORIGINS = 'https://www.alteredradio.com';
process.env.TIME_ZONE = 'America/Chicago';

const { createApp } = await import('../src/app.js');
const { makeStore } = await import('../src/store.js');
const { makeFiles } = await import('../src/files.js');
const { outbox } = await import('../src/mail.js');

const app = createApp({ store: await makeStore(), files: await makeFiles() });
const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
test.after(() => server.close());

async function call(method, url, { token, body, form } = {}) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body) headers['Content-Type'] = 'application/json';
  const r = await fetch(base + url, { method, headers, body: form || (body ? JSON.stringify(body) : undefined) });
  const type = r.headers.get('content-type') || '';
  return { status: r.status, headers: r.headers, data: type.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer()) };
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
  await call('PUT', '/api/admin/shows/102', { token: admin, body: { title: 'Second', air_date: day(5) } });
  for (let n = 1; n <= 8; n++) await call('POST', `/api/admin/shows/102/breaks/${n}/file`, { token: admin, form: fileForm(n) });
  await call('PUT', '/api/admin/shows/103', { token: admin, body: { title: 'Draft', air_date: day(12) } });
  list = await call('GET', '/api/shows', { token: admin });
  assert.equal(list.data.next_number, 104);
  assert.equal(list.data.shows.length, 3);
});

test('approval emails the station; publishing emails once', async () => {
  const stations = await call('GET', '/api/admin/stations', { token: admin });
  const sam = stations.data.stations.find((s) => s.email === 'sam@example.com');
  outbox.length = 0;
  await call('PATCH', '/api/admin/stations/' + sam.id, { token: admin, body: { approved: true } });
  assert.equal(outbox.length, 1);
  assert.deepEqual(outbox[0].to, ['sam@example.com']);
  await call('PATCH', '/api/me', { token: station, body: { delivery_email: 'traffic@example.com' } });
  outbox.length = 0;
  const pub = await call('POST', '/api/admin/shows/101/publish', { token: admin });
  assert.equal(pub.status, 200);
  assert.equal(pub.data.emailed, 1);
  assert.deepEqual(outbox[0].to, ['traffic@example.com']);
  assert.match(outbox[0].subject, /Show 101/);
  await call('POST', '/api/admin/shows/101/publish', { token: admin });
  assert.equal(outbox.length, 1, 'publishing again does not email again');
  await call('POST', '/api/admin/shows/102/publish', { token: admin });
});

test('stations see published shows only, with numbered file names', async () => {
  const list = await call('GET', '/api/shows', { token: station });
  assert.deepEqual(list.data.shows.map((s) => s.number), [101, 102]);
  assert.equal(list.data.on_air, 101);
  assert.equal(list.data.shows[0].breaks[0].file_name, 'ALT101-01.mp3');
  assert.equal(list.data.shows[0].total_seconds, 8 * 120 + 36);
  assert.equal(JSON.stringify(list.data).includes('Draft'), false);
});

test('downloads need a fresh download token', async () => {
  assert.equal((await call('GET', '/api/shows/101/breaks/1/file')).status, 401);
  assert.equal((await call('GET', '/api/shows/101/breaks/1/file?t=' + station)).status, 401, 'a session token is not a download token');
  const t = (await call('POST', '/api/download-token', { token: station })).data.t;
  const f = await call('GET', '/api/shows/101/breaks/3/file?t=' + t);
  assert.equal(f.status, 200);
  assert.equal(f.headers.get('content-disposition'), 'attachment; filename="ALT101-03.mp3"');
  assert.deepEqual(f.data, mp3(3));
  assert.equal((await call('GET', '/api/shows/103/breaks/1/file?t=' + t)).status, 404, 'drafts are hidden');
  assert.equal((await call('GET', '/api/shows/103/zip?t=' + t)).status, 404);
  const zip = await call('GET', '/api/shows/102/zip?t=' + t);
  assert.equal(zip.status, 200);
  assert.equal(zip.data.subarray(0, 2).toString(), 'PK');
  assert.ok(zip.data.includes(Buffer.from('ALT102-08.mp3')));
});

test('the public site sees only the show on the air', async () => {
  const cur = await call('GET', '/api/current-show');
  assert.equal(cur.data.number, 101);
  assert.equal(cur.data.breaks.length, 8);
  assert.equal('file_name' in cur.data.breaks[0], false);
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
