// Isolated synthetic regression tests for agreement snapshot binding, immutability,
// stale-form rejection, legacy/malformed safety, recipient boundaries, and role limits.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

process.env.NODE_ENV = 'test';
process.env.DATA_BACKEND = 'memory';
delete process.env.DATA_FILE;
process.env.FILES_BACKEND = 'local';
const localFilesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'altered-agr-'));
process.env.LOCAL_FILES_DIR = localFilesDir;
process.env.SESSION_SECRET = 'test-secret-test-secret-test-secret-123';
process.env.ADMIN_SETUP_KEY = 'test-setup-key';
process.env.ALLOWED_ORIGINS = 'https://www.alteredradio.com';
process.env.TIME_ZONE = 'America/Chicago';
process.env.REQUIRE_AGREEMENT = 'true';
delete process.env.RESEND_API_KEY;
delete process.env.FTPBUDDY_API_URL;
delete process.env.FTPBUDDY_API_KEY;
delete process.env.FTPBUDDY_FOLDER_ID;
delete process.env.FTPBUDDY_SLOT_ID;

const { createApp } = await import('../src/app.js');
const { makeStore } = await import('../src/store.js');
const { makeFiles } = await import('../src/files.js');
const { outbox, mailEnabled } = await import('../src/mail.js');
const { ftpBuddyEnabled } = await import('../src/ftpbuddy.js');
const { config } = await import('../src/config.js');
const {
  AGREEMENT_TITLE,
  STATION_TERMS,
  NETWORK_TERMS,
  GENERAL_TERMS,
  networkContact,
  termsHash,
  currentTermsSnapshot,
  verifiedTermsSnapshot
} = await import('../src/agreement.js');

test.after(() => {
  fs.rmSync(localFilesDir, { recursive: true, force: true });
});

const PNG_SIG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

async function call(method, url, { at, token, body, headers: extra } = {}) {
  const headers = { ...extra };
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(at + url, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const type = r.headers.get('content-type') || '';
  return { status: r.status, headers: r.headers, data: type.includes('json') ? await r.json() : await r.text() };
}

function buildApplication(terms, over = {}) {
  return {
    station_name: 'Wave 101',
    licensee: 'Synthetic Broadcasting LLC',
    address: '100 Main St, Aurora, IL',
    city: 'Aurora, IL',
    website: 'https://wave101.example',
    air_day: 'Sunday',
    air_time: '9:00 AM',
    delivery_method: 'portal',
    program_director: { position: 'Program Director', name: 'Pat PD', email: 'pd@wave101.example', phone: '555-010-1001' },
    traffic_director: { position: 'Traffic Director', name: 'Lee TD', email: 'td@wave101.example', phone: '555-010-1002' },
    contacts: [{ position: 'General Manager', name: 'Gil GM', email: 'gm@wave101.example', phone: '555-010-1003' }],
    additional_stations: [{ call_letters: 'WALT', station_name: 'Alt 99', city: 'Elgin, IL', market: 'Elgin', air_day: 'Sunday', air_time: '10:00 AM' }],
    agree: true,
    signed_name: 'Sam Signer',
    signed_title: 'General Manager',
    signature: PNG_SIG,
    agreement_version: terms.version,
    agreement_hash: terms.content_hash,
    ...over
  };
}

async function setupEnv({ requireAgreement = true, termsSource = null } = {}) {
  const store = await makeStore();
  const files = await makeFiles();
  const srv = createApp({ store, files, requireAgreement, termsSource }).listen(0);
  test.after(() => srv.close());
  const at = `http://127.0.0.1:${srv.address().port}`;
  const boot = await call('POST', '/api/admin/bootstrap', {
    at,
    body: { email: 'admin@synthetic.example', password: 'password123', key: 'test-setup-key' }
  });
  assert.equal(boot.status, 200);
  let ipCounter = 0;
  const reg = (email, appBody, extra = {}, ip) =>
    call('POST', '/api/register', {
      at,
      headers: { 'X-Forwarded-For': ip || `198.51.100.${++ipCounter}` },
      body: {
        email,
        password: 'password123',
        call_letters: 'WSYN',
        market: 'Aurora',
        format: 'CCM',
        contact_name: 'Sam Signer',
        ...(appBody !== undefined ? { application: appBody } : {}),
        ...extra
      }
    });
  const login = async (email, password = 'password123') => {
    const r = await call('POST', '/api/login', { at, body: { email, password } });
    assert.equal(r.status, 200);
    return r.data.token;
  };
  const findStation = async (email) =>
    (await store.listStations()).find((s) => s.email === email.toLowerCase());
  return { at, store, admin: boot.data.token, reg, login, findStation };
}

test('synthetic test harness is strictly memory-only with fake mail and no live integrations', () => {
  assert.equal(config.dataBackend, 'memory');
  assert.equal(config.dataFile, '');
  assert.equal(process.env.DATA_FILE, undefined);
  assert.equal(mailEnabled(), false);
  assert.equal(ftpBuddyEnabled(), false);
});

test('old vs new versions: displayed, saved, station/admin views, and approval email match exact signed snapshot', async (t) => {
  const origNotify = config.notifyEmail;
  config.notifyEmail = 'notify@synthetic.example';
  t.after(() => { config.notifyEmail = origNotify; });

  const v1 = {
    version: '2026-12',
    title: 'Altered V1 Synthetic Agreement',
    network_contact: 'alteredradio.com · info@alteredradio.com · 815-555-0100',
    station_terms: ['V1 Station Clause One.', 'V1 Station Clause Two.'],
    network_terms: ['V1 Network Clause One.'],
    general_terms: ['V1 General Clause One.', 'V1 General Clause Two.']
  };
  const v2 = {
    version: '2027-01',
    title: 'Altered V2 Updated Synthetic Agreement',
    network_contact: 'alteredradio.com · info@alteredradio.com · 815-555-0200',
    station_terms: ['V2 Station Clause Alpha.', 'V2 Station Clause Beta.', 'V2 Station Clause Gamma.'],
    network_terms: ['V2 Network Clause Alpha.'],
    general_terms: ['V2 General Clause Alpha.']
  };
  let active = v1;
  const f = await setupEnv({ termsSource: () => active });

  // Station 1 fetches V1 terms and signs.
  const displayed1 = (await call('GET', '/api/agreement-terms', { at: f.at })).data;
  assert.equal(displayed1.version, v1.version);
  assert.equal(displayed1.title, v1.title);
  assert.equal(displayed1.network_contact, v1.network_contact);
  assert.deepEqual(displayed1.station_terms, v1.station_terms);
  assert.deepEqual(displayed1.network_terms, v1.network_terms);
  assert.deepEqual(displayed1.general_terms, v1.general_terms);
  assert.match(displayed1.content_hash, /^sha256:[0-9a-f]{64}$/);

  outbox.length = 0;
  const reg1 = await f.reg('v1station@synthetic.example', buildApplication(displayed1), {}, '198.51.100.41');
  assert.equal(reg1.status, 201);
  const confirmToken = outbox[0].text.match(/#confirm=(\S+)/)[1];
  const stored1Before = await f.findStation('v1station@synthetic.example');
  assert.deepEqual(Object.keys(stored1Before.agreement.terms).sort(), [
    'content_hash', 'general_terms', 'network_contact', 'network_terms', 'station_terms', 'title', 'version'
  ], 'saved terms snapshot contains only allowlisted presentation fields, with no duplicated applicant/contact/signer/IP/image data');
  assert.deepEqual(stored1Before.agreement.terms, {
    version: displayed1.version,
    title: displayed1.title,
    network_contact: displayed1.network_contact,
    station_terms: displayed1.station_terms,
    network_terms: displayed1.network_terms,
    general_terms: displayed1.general_terms,
    content_hash: displayed1.content_hash
  });

  // Switch active server terms to V2 BEFORE confirming/approving Station 1.
  active = v2;
  const displayed2 = (await call('GET', '/api/agreement-terms', { at: f.at })).data;
  assert.equal(displayed2.version, v2.version);
  assert.notEqual(displayed2.content_hash, displayed1.content_hash);

  // Confirm registration email, update settings, and reset password; snapshot must survive every update.
  assert.equal((await call('POST', '/api/register/confirm', { at: f.at, body: { token: confirmToken } })).status, 200);
  outbox.length = 0;
  assert.equal((await call('POST', '/api/password/forgot', { at: f.at, body: { email: 'v1station@synthetic.example' } })).status, 200);
  const resetToken = outbox[0].text.match(/#reset=(\S+)/)[1];
  const resetRes = await call('POST', '/api/password/reset', { at: f.at, body: { token: resetToken, password: 'newpassword123' } });
  assert.equal(resetRes.status, 200);
  const tok1 = resetRes.data.token;
  assert.equal((await call('PATCH', '/api/me', { at: f.at, token: tok1, body: { auto_delivery: false } })).status, 200);
  // Seed a confirmed delivery_email too, to verify approval email goes ONLY to login email (not delivery_email or notifyEmail).
  await f.store.updateStation(stored1Before.id, { delivery_email: 'delivery@synthetic.example', delivery_email_ok: true });

  // Approve Station 1 after V2 is live.
  outbox.length = 0;
  const app1 = await call('PATCH', `/api/admin/stations/${stored1Before.id}`, {
    at: f.at, token: f.admin, body: { approved: true }
  });
  assert.equal(app1.status, 200);

  // Verify Station 1 approval email uses exact V1 snapshot (including ordered clauses), exact recipient, no V2 text, no image/IP.
  assert.equal(outbox.length, 1);
  assert.deepEqual(outbox[0].to, ['v1station@synthetic.example'], 'approval email goes strictly to login email (not notifyEmail, delivery_email, or contacts)');
  const mail1 = outbox[0].text;
  assert.ok(mail1.includes(v1.title.toUpperCase()));
  assert.ok(mail1.includes(v1.network_contact));
  assert.ok(mail1.includes(`1. ${v1.station_terms[0]}\n2. ${v1.station_terms[1]}`), 'station clauses preserve exact order');
  assert.ok(mail1.includes(`1. ${v1.network_terms[0]}`), 'network clauses preserve exact order');
  assert.ok(mail1.includes(`1. ${v1.general_terms[0]}\n2. ${v1.general_terms[1]}`), 'general clauses preserve exact order');
  assert.ok(mail1.includes(`Agreement version ${v1.version}`));
  assert.ok(!mail1.includes(v2.title.toUpperCase()));
  assert.ok(!mail1.includes(v2.network_contact));
  assert.ok(!mail1.includes('V2 Station Clause'));
  assert.ok(!mail1.includes('data:image/png'), 'approval email never includes signature image');
  assert.ok(!mail1.includes('198.51.100.41'), 'approval email never includes signer IP');

  // Verify Station 1 station view and admin view match exact V1 snapshot and respect role field limits.
  const stView1 = (await call('GET', '/api/agreement', { at: f.at, token: tok1 })).data.agreement;
  const adView1 = (await call('GET', `/api/admin/stations/${stored1Before.id}/agreement`, { at: f.at, token: f.admin })).data.agreement;
  for (const view of [stView1, adView1]) {
    assert.equal(view.terms_available, true);
    assert.equal(view.version, v1.version);
    assert.equal(view.content_hash, displayed1.content_hash);
    assert.equal(view.title, v1.title);
    assert.equal(view.network_contact, v1.network_contact);
    assert.deepEqual(view.station_terms, v1.station_terms);
    assert.deepEqual(view.network_terms, v1.network_terms);
    assert.deepEqual(view.general_terms, v1.general_terms);
    assert.equal(view.approved, true);
  }
  assert.equal(stView1.signed_ip, undefined, 'station view omits signed_ip');
  assert.equal(stView1.email, undefined, 'station view omits email');
  assert.equal(stView1.ip, undefined, 'station view omits ip');
  assert.equal(adView1.signed_ip, '198.51.100.41');
  assert.equal(adView1.email, 'v1station@synthetic.example');

  // Station 2 signs under V2 and is approved; gets V2 while Station 1 still has V1.
  const reg2 = await f.reg('v2station@synthetic.example', buildApplication(displayed2), {}, '198.51.100.42');
  assert.equal(reg2.status, 201);
  const stored2 = await f.findStation('v2station@synthetic.example');
  outbox.length = 0;
  assert.equal((await call('PATCH', `/api/admin/stations/${stored2.id}`, {
    at: f.at, token: f.admin, body: { approved: true, force: true }
  })).status, 200);
  assert.equal(outbox.length, 1);
  assert.deepEqual(outbox[0].to, ['v2station@synthetic.example']);
  const mail2 = outbox[0].text;
  assert.ok(mail2.includes(v2.title.toUpperCase()));
  assert.ok(mail2.includes(v2.network_contact));
  assert.ok(mail2.includes(`1. ${v2.station_terms[0]}\n2. ${v2.station_terms[1]}\n3. ${v2.station_terms[2]}`));
  assert.ok(mail2.includes(`1. ${v2.network_terms[0]}`));
  assert.ok(mail2.includes(`1. ${v2.general_terms[0]}`));
  assert.ok(!mail2.includes(v1.network_contact));
  assert.ok(!mail2.includes('V1 Station Clause'));

  const tok2 = await f.login('v2station@synthetic.example');
  const stView2 = (await call('GET', '/api/agreement', { at: f.at, token: tok2 })).data.agreement;
  const adView2 = (await call('GET', `/api/admin/stations/${stored2.id}/agreement`, { at: f.at, token: f.admin })).data.agreement;
  assert.equal(stView2.content_hash, displayed2.content_hash);
  assert.equal(adView2.content_hash, displayed2.content_hash);
  assert.deepEqual(stView2.station_terms, v2.station_terms);
  assert.equal(stView2.network_contact, v2.network_contact);

  // Later updates (remove access, re-approve) preserve Station 1's V1 snapshot and re-approval email still renders V1.
  outbox.length = 0;
  assert.equal((await call('PATCH', `/api/admin/stations/${stored1Before.id}`, { at: f.at, token: f.admin, body: { approved: false } })).status, 200);
  assert.equal((await call('PATCH', `/api/admin/stations/${stored1Before.id}`, { at: f.at, token: f.admin, body: { approved: true } })).status, 200);
  assert.equal(outbox.length, 1);
  assert.deepEqual(outbox[0].to, ['v1station@synthetic.example']);
  assert.ok(outbox[0].text.includes(v1.title.toUpperCase()));
  assert.ok(!outbox[0].text.includes(v2.title.toUpperCase()));
  const stored1After = await f.findStation('v1station@synthetic.example');
  assert.deepEqual(stored1After.agreement.terms, stored1Before.agreement.terms);
});

test('contact-only change (same version) between signing and approval preserves then-displayed Network contact', async (t) => {
  const origPhone = config.networkPhone;
  t.after(() => { config.networkPhone = origPhone; });

  config.networkPhone = '815-555-0111';
  const f = await setupEnv();
  const termsAtSign = (await call('GET', '/api/agreement-terms', { at: f.at })).data;
  assert.equal(termsAtSign.version, '2026-12');
  assert.ok(termsAtSign.network_contact.includes('815-555-0111'));

  const reg = await f.reg('contact@synthetic.example', buildApplication(termsAtSign), {}, '198.51.100.51');
  assert.equal(reg.status, 201);
  const st = await f.findStation('contact@synthetic.example');

  // Change ONLY config.networkPhone while version remains '2026-12'.
  config.networkPhone = '815-555-0999';
  const termsAfter = (await call('GET', '/api/agreement-terms', { at: f.at })).data;
  assert.equal(termsAfter.version, termsAtSign.version);
  assert.ok(termsAfter.network_contact.includes('815-555-0999'));
  assert.notEqual(termsAfter.content_hash, termsAtSign.content_hash);

  outbox.length = 0;
  const approved = await call('PATCH', `/api/admin/stations/${st.id}`, {
    at: f.at, token: f.admin, body: { approved: true, force: true }
  });
  assert.equal(approved.status, 200);

  // Station view, admin view, and approval email all show 815-555-0111, NOT 815-555-0999.
  const tok = await f.login('contact@synthetic.example');
  const stView = (await call('GET', '/api/agreement', { at: f.at, token: tok })).data.agreement;
  const adView = (await call('GET', `/api/admin/stations/${st.id}/agreement`, { at: f.at, token: f.admin })).data.agreement;
  assert.equal(stView.network_contact, termsAtSign.network_contact);
  assert.equal(adView.network_contact, termsAtSign.network_contact);
  assert.equal(stView.content_hash, termsAtSign.content_hash);
  assert.equal(adView.content_hash, termsAtSign.content_hash);

  assert.equal(outbox.length, 1);
  assert.deepEqual(outbox[0].to, ['contact@synthetic.example']);
  assert.ok(outbox[0].text.includes('815-555-0111'));
  assert.ok(!outbox[0].text.includes('815-555-0999'));
  assert.ok(!outbox[0].text.includes('data:image/png'));
  assert.ok(!outbox[0].text.includes('198.51.100.51'));
});

test('stale forms (contact-only change with unchanged version, clause reorder, missing identifier, wrong version) are rejected with zero side effects', async (t) => {
  const origPhone = config.networkPhone;
  t.after(() => { config.networkPhone = origPhone; });

  config.networkPhone = '815-555-0123';
  const f = await setupEnv();
  const staleTerms = (await call('GET', '/api/agreement-terms', { at: f.at })).data;

  // Contact-only change with unchanged version '2026-12'.
  config.networkPhone = '815-555-0456';
  const freshTerms = (await call('GET', '/api/agreement-terms', { at: f.at })).data;
  assert.equal(staleTerms.version, freshTerms.version);
  assert.notEqual(staleTerms.content_hash, freshTerms.content_hash);

  const countBefore = (await f.store.listStations()).length;
  outbox.length = 0;

  const badSubmissions = [
    ['contact-only stale hash with unchanged version', buildApplication(staleTerms)],
    ['missing agreement_hash', buildApplication(freshTerms, { agreement_hash: undefined })],
    ['empty agreement_hash', buildApplication(freshTerms, { agreement_hash: '' })],
    ['non-string agreement_hash', buildApplication(freshTerms, { agreement_hash: { hash: freshTerms.content_hash } })],
    ['mismatched agreement_hash', buildApplication(freshTerms, { agreement_hash: 'sha256:' + 'a'.repeat(64) })],
    ['missing agreement_version with fresh hash', buildApplication(freshTerms, { agreement_version: undefined })],
    ['empty agreement_version with fresh hash', buildApplication(freshTerms, { agreement_version: '' })],
    ['wrong agreement_version with fresh hash', buildApplication(freshTerms, { agreement_version: '2025-01' })]
  ];

  for (const [label, body] of badSubmissions) {
    const r = await f.reg('stale@synthetic.example', body);
    assert.equal(r.status, 400, `${label}: rejected with 400`);
    assert.equal(r.data.code, 'agreement_stale', `${label}: returns agreement_stale code`);
    assert.match(r.data.error, /updated/i, `${label}: actionable message`);
    assert.equal((await f.store.listStations()).length, countBefore, `${label}: no station persisted`);
    assert.equal(outbox.length, 0, `${label}: no email sent`);
  }

  // Also verify clause reordering under an unchanged version is rejected.
  let ordered = {
    version: '2026-12',
    title: 'Clause Order Test',
    network_contact: 'alteredradio.com · info@alteredradio.com',
    station_terms: ['First clause.', 'Second clause.'],
    network_terms: ['Network clause.'],
    general_terms: ['General clause.']
  };
  const fOrder = await setupEnv({ termsSource: () => ordered });
  const beforeReorder = (await call('GET', '/api/agreement-terms', { at: fOrder.at })).data;
  ordered = { ...ordered, station_terms: ['Second clause.', 'First clause.'] };
  const afterReorder = (await call('GET', '/api/agreement-terms', { at: fOrder.at })).data;
  assert.notEqual(beforeReorder.content_hash, afterReorder.content_hash);
  outbox.length = 0;
  const reorderReject = await fOrder.reg('reorder@synthetic.example', buildApplication(beforeReorder));
  assert.equal(reorderReject.status, 400);
  assert.equal(reorderReject.data.code, 'agreement_stale');
  assert.equal(await fOrder.findStation('reorder@synthetic.example'), undefined);
  assert.equal(outbox.length, 0);

  // Stale application submitted even when requireAgreement is false is still rejected with zero side effects.
  const fOpt = await setupEnv({ requireAgreement: false });
  outbox.length = 0;
  const optReject = await fOpt.reg('optstale@synthetic.example', buildApplication(staleTerms));
  assert.equal(optReject.status, 400);
  assert.equal(optReject.data.code, 'agreement_stale');
  assert.equal(await fOpt.findStation('optstale@synthetic.example'), undefined);
  assert.equal(outbox.length, 0);

  // Re-submitting after fetching fresh terms succeeds.
  const ok = await f.reg('stale@synthetic.example', buildApplication(freshTerms));
  assert.equal(ok.status, 201);
  assert.equal((await f.findStation('stale@synthetic.example')).agreement.terms.content_hash, freshTerms.content_hash);
});

test('caller-provided clauses or snapshot fields cannot override server-derived snapshot', async () => {
  const f = await setupEnv();
  const terms = (await call('GET', '/api/agreement-terms', { at: f.at })).data;
  const forged = {
    version: '1999-01',
    title: 'FORGED AGREEMENT TITLE',
    network_contact: 'forged@attacker.example',
    station_terms: ['Forged station clause.'],
    network_terms: ['Forged network clause.'],
    general_terms: ['Forged general clause.'],
    content_hash: 'sha256:' + 'f'.repeat(64)
  };
  const r = await f.reg('forged@synthetic.example', buildApplication(terms, {
    terms: forged,
    terms_snapshot: forged,
    title: forged.title,
    network_contact: forged.network_contact,
    station_terms: forged.station_terms,
    network_terms: forged.network_terms,
    general_terms: forged.general_terms,
    content_hash: forged.content_hash,
    agreement: { version: '1999-01', terms: forged, ip: '1.2.3.4', signed_at: '2000-01-01T00:00:00Z' }
  }), {
    terms: forged,
    agreement: { version: '1999-01', terms: forged }
  }, '198.51.100.77');
  assert.equal(r.status, 201);

  const stored = await f.findStation('forged@synthetic.example');
  assert.deepEqual(stored.agreement.terms, {
    version: terms.version,
    title: terms.title,
    network_contact: terms.network_contact,
    station_terms: terms.station_terms,
    network_terms: terms.network_terms,
    general_terms: terms.general_terms,
    content_hash: terms.content_hash
  });
  assert.equal(JSON.stringify(stored).includes('FORGED'), false);
  assert.equal(JSON.stringify(stored).includes('forged@attacker.example'), false);

  outbox.length = 0;
  assert.equal((await call('PATCH', `/api/admin/stations/${stored.id}`, {
    at: f.at, token: f.admin, body: { approved: true, force: true }
  })).status, 200);
  const tok = await f.login('forged@synthetic.example');
  const view = (await call('GET', '/api/agreement', { at: f.at, token: tok })).data.agreement;
  assert.equal(view.title, terms.title);
  assert.equal(view.network_contact, terms.network_contact);
  assert.deepEqual(view.station_terms, terms.station_terms);
  assert.ok(!outbox[0].text.includes('FORGED'));
  assert.ok(outbox[0].text.includes(terms.title.toUpperCase()));
});

test('legacy (including version-only 2026-12), partial, malformed, and mismatched records indicate unavailable without backfilling current text', async (t) => {
  const origPhone = config.networkPhone;
  t.after(() => { config.networkPhone = origPhone; });
  config.networkPhone = '815-555-7777';

  const f = await setupEnv();
  const validSnap = currentTermsSnapshot();
  const olderCore = {
    version: '2025-12',
    title: 'Old Title',
    network_contact: 'alteredradio.com · info@alteredradio.com',
    station_terms: ['Old S1'],
    network_terms: ['Old N1'],
    general_terms: ['Old G1']
  };
  const olderSnap = { ...olderCore, content_hash: termsHash(olderCore) };

  const fixtures = [
    ['legacy-2026-12', {
      version: '2026-12',
      signed_name: 'Legacy Signer',
      signed_title: 'Owner',
      signed_at: '2026-12-01T12:00:00.000Z',
      ip: '198.51.100.81',
      signature: PNG_SIG
    }],
    ['legacy-old-ver', {
      version: '2025-01',
      signed_name: 'Old Signer',
      signed_title: 'GM',
      signed_at: '2025-01-15T12:00:00.000Z',
      ip: '198.51.100.82',
      signature: PNG_SIG
    }],
    ['partial-no-contact', {
      version: '2026-12',
      terms: { ...validSnap, network_contact: '' },
      signed_name: 'Partial Signer',
      signed_title: 'GM',
      signed_at: '2026-12-02T12:00:00.000Z',
      ip: '198.51.100.83',
      signature: PNG_SIG
    }],
    ['malformed-clauses', {
      version: '2026-12',
      terms: { ...validSnap, station_terms: [123] },
      signed_name: 'Malformed Signer',
      signed_title: 'GM',
      signed_at: '2026-12-03T12:00:00.000Z',
      ip: '198.51.100.84',
      signature: PNG_SIG
    }],
    ['version-mismatch', {
      version: '2026-12',
      terms: olderSnap,
      signed_name: 'Mismatch Ver Signer',
      signed_title: 'GM',
      signed_at: '2026-12-04T12:00:00.000Z',
      ip: '198.51.100.85',
      signature: PNG_SIG
    }],
    ['hash-mismatch-tampered', {
      version: '2026-12',
      terms: { ...validSnap, station_terms: ['Tampered clause text.', ...validSnap.station_terms.slice(1)] },
      signed_name: 'Tampered Signer',
      signed_title: 'GM',
      signed_at: '2026-12-05T12:00:00.000Z',
      ip: '198.51.100.86',
      signature: PNG_SIG
    }],
    ['malformed-non-object', 'corrupt-agreement-string']
  ];

  // Create real hashed password via normal register+replace so stations can log in.
  const seedTerms = (await call('GET', '/api/agreement-terms', { at: f.at })).data;
  const livePhrases = [
    AGREEMENT_TITLE,
    AGREEMENT_TITLE.toUpperCase(),
    networkContact(),
    '815-555-7777',
    STATION_TERMS[0],
    NETWORK_TERMS[0],
    GENERAL_TERMS[0]
  ];

  for (const [slug, agreementObj] of fixtures) {
    const email = `${slug}@synthetic.example`;
    assert.equal((await f.reg(email, buildApplication(seedTerms))).status, 201, slug);
    const st = await f.findStation(email);
    await f.store.updateStation(st.id, { agreement: agreementObj, email_verified: true });
    assert.equal(verifiedTermsSnapshot(agreementObj), null, `${slug}: rejected by verifiedTermsSnapshot`);

    const tok = await f.login(email);
    const stRes = await call('GET', '/api/agreement', { at: f.at, token: tok });
    const adRes = await call('GET', `/api/admin/stations/${st.id}/agreement`, { at: f.at, token: f.admin });
    assert.equal(stRes.status, 200, `${slug}: station view returns 200`);
    assert.equal(adRes.status, 200, `${slug}: admin view returns 200`);

    for (const view of [stRes.data.agreement, adRes.data.agreement]) {
      assert.equal(view.terms_available, false, `${slug}: terms_available is false`);
      assert.match(view.terms_unavailable_reason, /not available/i, `${slug}: clear unavailable reason`);
      assert.equal(view.title, null, `${slug}: title is null`);
      assert.equal(view.network_contact, null, `${slug}: network_contact is null`);
      assert.equal(view.station_terms, null, `${slug}: station_terms is null`);
      assert.equal(view.network_terms, null, `${slug}: network_terms is null`);
      assert.equal(view.general_terms, null, `${slug}: general_terms is null`);
      assert.equal(view.content_hash, null, `${slug}: content_hash is null`);
      if (slug === 'version-mismatch' || slug === 'malformed-non-object') {
        assert.equal(view.version, null, `${slug}: conflicting or missing version is reported as null`);
      }
      const serialized = JSON.stringify(view);
      for (const phrase of livePhrases) {
        assert.equal(serialized.includes(phrase), false, `${slug}: view must not backfill live phrase: ${phrase}`);
      }
    }
    assert.equal(stRes.data.agreement.signed_ip, undefined, `${slug}: station view omits signed_ip`);
    assert.equal(stRes.data.agreement.email, undefined, `${slug}: station view omits email`);

    // Approving still works, emails ONLY the station, and does not reproduce current text/contact.
    outbox.length = 0;
    const approveRes = await call('PATCH', `/api/admin/stations/${st.id}`, {
      at: f.at, token: f.admin, body: { approved: true }
    });
    assert.equal(approveRes.status, 200, `${slug}: approval succeeds`);
    assert.equal(outbox.length, 1, `${slug}: one approval email sent`);
    assert.deepEqual(outbox[0].to, [email], `${slug}: recipient strictly station login email`);
    const mail = outbox[0].text;
    assert.match(mail, /ORIGINAL COPY UNAVAILABLE/);
    assert.ok(!mail.includes('Your completed agreement is below'), `${slug}: no claim that full copy is below`);
    if (slug === 'version-mismatch' || slug === 'malformed-non-object') {
      assert.ok(mail.includes('Recorded agreement version: unavailable'), `${slug}: email does not claim one of conflicting versions`);
    }
    if (slug === 'malformed-non-object') {
      assert.ok(!mail.includes('Signed electronically'), `${slug}: email does not claim electronic signing when metadata is missing`);
      assert.ok(!mail.includes('(signature on file)'), `${slug}: email does not claim signature on file when missing`);
    }
    for (const phrase of livePhrases) {
      assert.equal(mail.includes(phrase), false, `${slug}: approval email must not include live phrase: ${phrase}`);
    }
    assert.ok(!mail.includes('data:image/png'), `${slug}: no signature image in email`);
    if (typeof agreementObj === 'object' && agreementObj.ip) {
      assert.ok(!mail.includes(agreementObj.ip), `${slug}: no IP in email`);
    }
  }
});

test('role field limits, access isolation, and no-agreement paths remain intact', async () => {
  // 1. Agreement-enabled app: role and cross-station boundaries.
  const f = await setupEnv({ requireAgreement: true });
  const terms = (await call('GET', '/api/agreement-terms', { at: f.at })).data;
  assert.equal((await f.reg('s1@synthetic.example', buildApplication(terms), {}, '198.51.100.91')).status, 201);
  assert.equal((await f.reg('s2@synthetic.example', buildApplication(terms), {}, '198.51.100.92')).status, 201);
  const s1 = await f.findStation('s1@synthetic.example');
  const tok1 = await f.login('s1@synthetic.example');
  const tok2 = await f.login('s2@synthetic.example');

  const me1 = (await call('GET', '/api/me', { at: f.at, token: tok1 })).data.station;
  assert.equal(me1.signed_ip, undefined);
  assert.equal(me1.agreement.signature, undefined);
  assert.equal(me1.agreement.terms, undefined);

  const view1 = (await call('GET', '/api/agreement', { at: f.at, token: tok1 })).data.agreement;
  for (const forbidden of ['signed_ip', 'ip', 'email', 'password_hash', 'devices', 'program_director', 'traffic_director', 'contacts']) {
    assert.equal(forbidden in view1, false, `station agreement view omits ${forbidden}`);
  }
  assert.equal((await call('GET', `/api/admin/stations/${s1.id}/agreement`, { at: f.at, token: tok2 })).status, 403);
  assert.equal((await call('GET', `/api/admin/stations/${s1.id}/agreement`, { at: f.at, token: tok1 })).status, 403);

  // 2. No-agreement path (requireAgreement: false) keeps working unchanged.
  const fNoAgr = await setupEnv({ requireAgreement: false });
  assert.equal((await fNoAgr.reg('noagr@synthetic.example', undefined)).status, 201);
  const stNoAgr = await fNoAgr.findStation('noagr@synthetic.example');
  const tokNoAgr = await fNoAgr.login('noagr@synthetic.example');
  assert.equal((await call('GET', '/api/agreement', { at: fNoAgr.at, token: tokNoAgr })).status, 404);
  assert.equal((await call('GET', `/api/admin/stations/${stNoAgr.id}/agreement`, { at: fNoAgr.at, token: fNoAgr.admin })).status, 404);

  outbox.length = 0;
  const ok = await call('PATCH', `/api/admin/stations/${stNoAgr.id}`, {
    at: fNoAgr.at, token: fNoAgr.admin, body: { approved: true, force: true }
  });
  assert.equal(ok.status, 200);
  assert.equal(outbox.length, 1);
  assert.deepEqual(outbox[0].to, ['noagr@synthetic.example']);
  assert.ok(!outbox[0].text.includes('ORIGINAL COPY UNAVAILABLE'));
  assert.ok(!outbox[0].text.includes('Your completed agreement is below'));
});

function extractInlineScript(html) {
  const matches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.ok(matches.length > 0, 'inline script found');
  return matches.at(-1)[1];
}

function makeMiniDom(initialIds = []) {
  const byId = new Map();
  class Node {
    constructor(tag, id = '') {
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.children = [];
      this.parentNode = null;
      this.listeners = {};
      this.attrs = {};
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.src = '';
      this.alt = '';
      this.href = '';
      this.name = '';
      this.scrollTop = 0;
      this.width = 600;
      this.height = 160;
      this._text = '';
      this._classes = new Set();
      this.classList = {
        add: (...c) => c.forEach((x) => this._classes.add(x)),
        remove: (...c) => c.forEach((x) => this._classes.delete(x)),
        contains: (c) => this._classes.has(c),
        toggle: (c, f) => (f === undefined ? (this._classes.has(c) ? this._classes.delete(c) : this._classes.add(c)) : (f ? this._classes.add(c) : this._classes.delete(c)))
      };
      if (id) byId.set(id, this);
    }
    get className() { return [...this._classes].join(' '); }
    set className(v) { this._classes = new Set(String(v || '').split(/\s+/).filter(Boolean)); }
    get textContent() {
      return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text;
    }
    set textContent(v) { this.children = []; this._text = String(v == null ? '' : v); }
    appendChild(child) {
      if (child) {
        child.parentNode = this;
        this.children.push(child);
        if (child.id) byId.set(child.id, child);
      }
      return child;
    }
    remove() {
      if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((x) => x !== this);
    }
    setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') { this.id = String(v); byId.set(this.id, this); } }
    removeAttribute(k) { delete this.attrs[k]; }
    addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); }
    dispatch(ev, evt = {}) {
      const e = { preventDefault() {}, target: this, pointerId: 1, clientX: 10, clientY: 10, ...evt };
      return Promise.all((this.listeners[ev] || []).map((fn) => fn.call(this, e)));
    }
    setPointerCapture() {}
    getBoundingClientRect() { return { left: 0, top: 0, width: 600, height: 160 }; }
    scrollIntoView() {}
    focus() {}
    matches(sel) {
      return sel.split(',').some((s) => s.trim().toLowerCase() === this.tagName.toLowerCase());
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (sel.startsWith('.') && cur._classes.has(sel.slice(1))) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const matchOne = (n, s) => {
        s = s.trim();
        if (s.startsWith(':scope > ')) return n.parentNode === this && matchOne(n, s.slice(9));
        if (s.startsWith('.')) return n._classes.has(s.slice(1));
        return n.tagName.toLowerCase() === s.toLowerCase();
      };
      const walk = (n) => {
        for (const c of n.children) {
          if (sel.split(',').some((part) => matchOne(c, part))) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    getContext() {
      return {
        clearRect: () => { this._cleared = (this._cleared || 0) + 1; },
        beginPath() {}, arc() {}, fill() {}, moveTo() {}, lineTo() {}, stroke() {}, drawImage() {}
      };
    }
    toDataURL() { return PNG_SIG; }
  }
  for (const [id, tag] of initialIds) new Node(tag || 'div', id);
  const doc = {
    title: '',
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => new Node(tag),
    createTextNode: (text) => { const n = new Node('#text'); n._text = String(text); return n; }
  };
  return { byId, doc, Node };
}

test('frontend runtime: agreement.html renders exact snapshot or safe unavailable notice without fallback', async () => {
  const root = path.resolve(import.meta.dirname, '..', '..');
  const script = extractInlineScript(fs.readFileSync(path.join(root, 'agreement.html'), 'utf8'));

  async function runAgreementPage({ search = '', response }) {
    const apiCalls = [];
    const { byId, doc } = makeMiniDom([
      ['back', 'a'], ['print', 'button'], ['a-msg', 'p'], ['doc', 'section'], ['status', 'p'],
      ['agreement', 'div'], ['sig', 'img'], ['s-who', 'b'], ['s-when', 'span'], ['n-sig', 'span'], ['n-when', 'span']
    ]);
    byId.get('doc').classList.add('p-hide');
    const Altered = {
      configured: true,
      token: () => 'tok',
      $: (id) => doc.getElementById(id),
      el: (tag, attrs, kids) => {
        const e = doc.createElement(tag);
        for (const [k, val] of Object.entries(attrs || {})) {
          if (val == null || val === false) continue;
          if (k === 'text') e.textContent = val;
          else if (k === 'class') e.className = val;
          else e.setAttribute(k, val);
        }
        for (const c of kids || []) if (c) e.appendChild(typeof c === 'string' ? doc.createTextNode(c) : c);
        return e;
      },
      msg: (n, kind, text) => { n.className = 'p-msg ' + kind; n.textContent = text; },
      err: (e) => e.message,
      api: async (method, p) => { apiCalls.push([method, p]); return { agreement: response }; }
    };
    const ctx = vm.createContext({
      window: { Altered, print() {} },
      document: doc,
      location: { search, href: '' },
      URLSearchParams
    });
    vm.runInContext(script, ctx);
    await new Promise((r) => setImmediate(r));
    return { byId, doc, apiCalls };
  }

  // 1. Verified snapshot renders exact snapshot text/contact/version and never calls /api/agreement-terms.
  const snapRun = await runAgreementPage({
    response: {
      terms_available: true,
      version: '2026-12',
      content_hash: 'sha256:' + '1'.repeat(64),
      title: 'Snapshot Only Title',
      network_contact: 'alteredradio.com · info@alteredradio.com · 815-555-2222',
      station_terms: ['Snapshot S1', 'Snapshot S2'],
      network_terms: ['Snapshot N1'],
      general_terms: ['Snapshot G1'],
      station: { call_letters: 'WSNP', station_name: 'Snap FM', licensee: 'Snap LLC', address: '1 Rd', city: 'Aurora', market: 'Aurora', air_day: 'Sunday', air_time: '9:00 AM', additional_stations: [] },
      signed_name: 'Sam', signed_title: 'GM', signed_at: '2026-12-01T12:00:00Z', signature: PNG_SIG, approved: true, approved_at: '2026-12-02T12:00:00Z'
    }
  });
  assert.deepEqual(snapRun.apiCalls, [['GET', '/api/agreement']]);
  const snapText = snapRun.byId.get('agreement').textContent;
  assert.ok(snapText.includes('Snapshot Only Title'));
  assert.ok(snapText.includes('815-555-2222'));
  assert.ok(snapText.includes('Snapshot S1Snapshot S2'));
  assert.ok(snapText.includes('Agreement version 2026-12'));
  assert.equal(snapRun.byId.get('a-msg').textContent, '');

  // 2. Unverified/malformed record with null/empty additional_stations and missing signer does not crash, invent text, or claim signing.
  const badRun = await runAgreementPage({
    search: '?id=abc',
    response: {
      terms_available: false,
      terms_unavailable_reason: 'Original copy unavailable.',
      version: null,
      content_hash: null,
      title: null,
      network_contact: null,
      station_terms: null,
      network_terms: null,
      general_terms: null,
      station: { call_letters: 'WOLD', station_name: '', licensee: 'Old LLC', address: '', city: 'Elgin', market: 'Elgin', air_day: '', air_time: '', additional_stations: [null, {}] },
      signed_name: '', signed_title: '', signed_at: null, signature: '', approved: true, approved_at: '2026-12-02T12:00:00Z',
      signed_ip: '198.51.100.88', email: 'old@synthetic.example'
    }
  });
  assert.deepEqual(badRun.apiCalls, [['GET', '/api/admin/stations/abc/agreement']]);
  assert.equal(badRun.byId.get('a-msg').textContent, '', 'did not throw during render');
  const badText = badRun.byId.get('agreement').textContent;
  assert.ok(badText.includes('Original Copy Unavailable'));
  assert.ok(badText.includes('Recorded agreement version: unavailable'));
  assert.equal(badText.includes('undefined'), false);
  assert.equal(badText.includes('3 minutes per hour'), false);
  assert.equal(badRun.byId.get('sig').classList.contains('p-hide'), true);
  assert.equal(badRun.byId.get('s-when').textContent.includes('Signed electronically'), false);
  assert.ok(badRun.byId.get('s-when').textContent.includes('No verified signing details on file'));
  assert.ok(badRun.byId.get('status').textContent.includes('original copy unavailable'));
});

test('frontend runtime: apply.html submits exact displayed hash, clears consent/signature on stale rejection, and requires re-signing', async () => {
  const root = path.resolve(import.meta.dirname, '..', '..');
  const script = extractInlineScript(fs.readFileSync(path.join(root, 'apply.html'), 'utf8'));

  const { byId, doc } = makeMiniDom([
    ['apply-form', 'form'], ['setup-note', 'p'], ['agreement', 'div'], ['agr-alert', 'p'], ['h-agr', 'h2'],
    ['a-call', 'input'], ['a-name', 'input'], ['a-licensee', 'input'], ['a-city', 'input'], ['a-address', 'input'],
    ['a-market', 'input'], ['a-format', 'select'], ['a-web', 'input'], ['a-day', 'select'], ['a-time', 'div'],
    ['a-delivery', 'fieldset'], ['a-del-portal', 'input'], ['a-del-ftp', 'input'], ['more', 'div'], ['add-more', 'button'],
    ['c-pd', 'div'], ['c-td', 'div'], ['td-same', 'input'], ['c-td-fields', 'div'], ['people', 'div'], ['add-person', 'button'],
    ['a-contact', 'input'], ['a-email', 'input'], ['a-pass', 'input'], ['a-auto', 'input'],
    ['sig-wrap', 'div'], ['sig', 'canvas'], ['sig-hint', 'span'], ['sig-clear', 'button'],
    ['a-sname', 'input'], ['a-stitle', 'select'], ['agree-wrap', 'label'], ['a-agree', 'input'],
    ['submit', 'button'], ['fix', 'div'], ['apply-msg', 'p'], ['done', 'section'], ['done-h', 'h2'], ['done-p', 'p']
  ]);
  byId.get('fix').classList.add('p-hide');
  byId.get('agr-alert').classList.add('p-hide');
  byId.get('done').classList.add('p-hide');

  const termsV1 = {
    version: '2026-12',
    content_hash: 'sha256:' + '1'.repeat(64),
    title: 'Terms One',
    network_contact: 'alteredradio.com · info@alteredradio.com · 815-555-0001',
    station_terms: ['S1'], network_terms: ['N1'], general_terms: ['G1']
  };
  const termsV2 = {
    version: '2026-12',
    content_hash: 'sha256:' + '2'.repeat(64),
    title: 'Terms One',
    network_contact: 'alteredradio.com · info@alteredradio.com · 815-555-0002',
    station_terms: ['S1'], network_terms: ['N1'], general_terms: ['G1']
  };
  let activeTerms = termsV1;
  const calls = [];
  const Altered = {
    configured: true,
    $: (id) => doc.getElementById(id),
    el: (tag, attrs, kids) => {
      const e = doc.createElement(tag);
      for (const [k, val] of Object.entries(attrs || {})) {
        if (val == null || val === false) continue;
        if (k === 'text') e.textContent = val;
        else if (k === 'class') e.className = val;
        else e.setAttribute(k, val);
      }
      for (const c of kids || []) if (c) e.appendChild(typeof c === 'string' ? doc.createTextNode(c) : c);
      return e;
    },
    msg: (n, kind, text) => { n.className = 'p-msg ' + kind; n.textContent = text; },
    err: (e) => e.message,
    api: async (method, p, body) => {
      calls.push({ method, p, body });
      if (method === 'GET' && p === '/api/agreement-terms') return activeTerms;
      if (method === 'POST' && p === '/api/register') {
        if (body.application.agreement_hash !== activeTerms.content_hash) {
          const err = new Error('The agreement was updated.');
          err.status = 400;
          err.code = 'agreement_stale';
          throw err;
        }
        return { ok: true, confirm_sent: true };
      }
      throw new Error('Unexpected call');
    }
  };
  const ctx = vm.createContext({ window: { Altered }, document: doc });
  vm.runInContext(script, ctx);
  await new Promise((r) => setImmediate(r));

  // Initial GET loaded V1.
  assert.equal(calls.length, 1);
  assert.ok(byId.get('agreement').textContent.includes('815-555-0001'));

  // Fill form fields, sign, and check agree.
  byId.get('a-call').value = 'WSYN';
  byId.get('a-name').value = 'Syn FM';
  byId.get('a-licensee').value = 'Syn LLC';
  byId.get('a-city').value = 'Aurora, IL';
  byId.get('a-address').value = '1 Main St';
  byId.get('a-market').value = 'Aurora';
  byId.get('a-format').value = 'CCM';
  byId.get('a-web').value = 'synfm.example';
  byId.get('a-day').value = 'Sunday';
  byId.get('a-time').querySelector('.t-h').value = '9';
  byId.get('a-time').querySelector('.t-m').value = '00';
  byId.get('a-time').querySelector('.t-ap').value = 'AM';
  byId.get('a-del-portal').checked = true;
  byId.get('td-same').checked = true;
  const pdSet = byId.get('c-pd').querySelector('.c-set');
  pdSet.querySelector('.c-pos').value = 'Program Director';
  pdSet.querySelector('.c-name').value = 'Pat';
  pdSet.querySelector('.c-email').value = 'pat@synfm.example';
  pdSet.querySelector('.c-phone').value = '555-123-4567';
  byId.get('a-contact').value = 'Sam';
  byId.get('a-email').value = 'sam@synfm.example';
  byId.get('a-pass').value = 'password123';
  byId.get('a-sname').value = 'Sam Signer';
  byId.get('a-stitle').value = 'General Manager';
  byId.get('a-agree').checked = true;
  await byId.get('sig').dispatch('pointerdown');

  // Server updates contact ONLY while form is open.
  activeTerms = termsV2;
  await byId.get('apply-form').dispatch('submit');

  // Submit MUST send V1 hash (never silently refresh before submit), get rejected, clear signature & checkbox, show alert, and load V2 without auto-resubmitting.
  assert.equal(calls.filter((c) => c.method === 'POST').length, 1, 'no silent auto-resubmit');
  assert.equal(calls[1].method, 'POST');
  assert.equal(calls[1].body.application.agreement_hash, termsV1.content_hash, 'submitted exact displayed hash');
  assert.equal(byId.get('a-agree').checked, false, 'stale consent checkbox cleared');
  assert.equal(byId.get('sig-hint').classList.contains('p-hide'), false, 'stale signature cleared');
  assert.equal(byId.get('agr-alert').classList.contains('p-hide'), false, 'visible alert above agreement');
  assert.match(byId.get('agr-alert').textContent, /updated while this page was open/i);
  assert.ok(byId.get('agreement').textContent.includes('815-555-0002'), 'updated agreement displayed for fresh review');

  // Clicking submit without re-signing/re-ticking is blocked client-side (no POST).
  await byId.get('apply-form').dispatch('submit');
  assert.equal(calls.filter((c) => c.method === 'POST').length, 1, 'cannot submit without fresh signature and consent');

  // Fresh signature + checkbox tick -> submits V2 hash and succeeds.
  await byId.get('sig').dispatch('pointerdown');
  byId.get('a-agree').checked = true;
  await byId.get('apply-form').dispatch('submit');
  const posts = calls.filter((c) => c.method === 'POST');
  assert.equal(posts.length, 2);
  assert.equal(posts[1].body.application.agreement_hash, termsV2.content_hash);
  assert.equal(byId.get('done').classList.contains('p-hide'), false);
});
