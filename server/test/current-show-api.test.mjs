// Synthetic tests for the private internal current-show lookup (REST + stateless MCP + protected docs/spec).
// Uses fake clock and in-memory store only; no network calls to real services or live credentials.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_BACKEND = 'memory';
delete process.env.DATA_FILE;
process.env.FILES_BACKEND = 'local';
process.env.LOCAL_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'altered-cs-'));
process.env.SESSION_SECRET = 'test-secret-test-secret-test-secret-123';
process.env.ADMIN_SETUP_KEY = 'test-setup-key';
process.env.ALLOWED_ORIGINS = 'https://www.alteredradio.com';
process.env.TIME_ZONE = 'America/Chicago';
process.env.REQUIRE_AGREEMENT = 'false';

const { config } = await import('../src/config.js');
const { createApp } = await import('../src/app.js');
const { makeStore } = await import('../src/store.js');
const { makeFiles } = await import('../src/files.js');
const {
  MACHINE_KEY_DIGEST_ALG,
  MACHINE_KEY_NAMESPACE,
  MACHINE_KEY_PREFIX,
  CURRENT_SHOW_READ_SCOPE,
  digestMachineKeySecret
} = await import('../src/machine-auth.js');
const { CONTRACT, CURRENT_SHOW_INPUT_SCHEMA, CURRENT_SHOW_OUTPUT_SCHEMA } = await import('../src/current-show-contract.js');

function makeSyntheticKey(keyId = 'ops-handoff-1') {
  const secret = crypto.randomBytes(32).toString('base64url');
  const token = `${MACHINE_KEY_PREFIX}${keyId}.${secret}`;
  const record = {
    id: keyId,
    namespace: MACHINE_KEY_NAMESPACE,
    integration_id: 'synthetic-handoff-checker',
    status: 'approved',
    revoked: false,
    revoked_at: null,
    expires_at: null,
    digest_alg: MACHINE_KEY_DIGEST_ALG,
    key_digest: digestMachineKeySecret(keyId, secret),
    scopes: [CURRENT_SHOW_READ_SCOPE]
  };
  return { keyId, secret, token, record };
}

async function createTestHarness(opts = {}) {
  const { nowMs = Date.parse('2026-12-20T18:00:00Z'), store: customStore } = opts;
  let currentMs = nowMs;
  assert.equal(config.dataFile, '', 'synthetic test harness must never bind DATA_FILE');
  const store = customStore || await makeStore();
  assert.equal(store.file || '', '', 'synthetic memory store must remain isolated from disk files');
  const files = await makeFiles();
  const appOpts = { store, files, clock: () => currentMs };
  if (Object.hasOwn(opts, 'enableInternalCurrentShowApi')) {
    appOpts.enableInternalCurrentShowApi = opts.enableInternalCurrentShowApi;
  }
  const app = createApp(appOpts);
  const server = app.listen(0);
  let lastRequestTarget = null;
  server.prependListener('request', (incoming) => { lastRequestTarget = incoming.url; });
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  test.after(() => server.close());

  async function req(method, urlPath, { token, headers: extra, body, rawBody } = {}) {
    lastRequestTarget = null;
    const headers = { ...extra };
    if (token !== undefined) headers.Authorization = `Bearer ${token}`;
    let payload = rawBody;
    if (body !== undefined) {
      if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const r = await fetch(base + urlPath, { method, headers, body: payload });
    const ct = r.headers.get('content-type') || '';
    const text = await r.text();
    let json = null;
    if (ct.includes('application/json') && text) {
      try { json = JSON.parse(text); } catch { json = null; }
    }
    return { status: r.status, headers: r.headers, text, json };
  }

  function rawHttp({ method, path: urlPath, headers = {}, body }) {
    lastRequestTarget = null;
    return new Promise((resolve, reject) => {
      const r = http.request({ hostname: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
        const chunks = [];
        res.on('error', reject);
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { json = null; }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      });
      r.on('error', reject);
      if (body !== undefined) r.write(body);
      r.end();
    });
  }

  function mcpCall(body, { token, headers = {}, method = 'POST', urlPath = '/api/mcp' } = {}) {
    return req(method, urlPath, {
      token,
      headers: { Accept: 'application/json, text/event-stream', ...headers },
      body
    });
  }

  async function provisionKey(keyId, overrides = {}) {
    const k = makeSyntheticKey(keyId);
    const rec = { ...k.record, ...overrides };
    await store.putMachineKey(k.keyId, rec);
    return { ...k, record: rec };
  }

  return {
    base,
    port,
    store,
    req,
    rawHttp,
    mcpCall,
    provisionKey,
    getLastRequestTarget: () => lastRequestTarget,
    setNow: (ms) => { currentMs = typeof ms === 'string' ? Date.parse(ms) : ms; },
    getNow: () => currentMs
  };
}

// Explicit trusted in-process opt-in used only for synthetic enabled-API tests.
function createEnabledHarness(opts = {}) {
  return createTestHarness({ ...opts, enableInternalCurrentShowApi: true });
}

function headerVal(headers, name) {
  if (typeof headers.get === 'function') return headers.get(name);
  const v = headers[name.toLowerCase()];
  if (v === undefined) return null;
  return Array.isArray(v) ? v.join(', ') : v;
}

function assertPrivateNoStoreNoValidators(headers, label) {
  assert.equal(headerVal(headers, 'x-robots-tag'), 'noindex, nofollow', `${label}: x-robots-tag`);
  assert.equal(headerVal(headers, 'cache-control'), 'private, no-store', `${label}: cache-control`);
  assert.equal(headerVal(headers, 'etag'), null, `${label}: no ETag`);
  assert.equal(headerVal(headers, 'last-modified'), null, `${label}: no Last-Modified`);
  assert.equal(headerVal(headers, 'access-control-allow-origin'), null, `${label}: no ACAO`);
  assert.equal(headerVal(headers, 'x-content-type-options'), 'nosniff', `${label}: nosniff`);
}

test('positive & null parity, exact field allowlist, and types across REST and MCP', async () => {
  const h = await createEnabledHarness({ nowMs: Date.parse('2026-12-20T18:00:00Z') });
  const key = await h.provisionKey('ops-parity-1');

  // Empty store -> valid null parity
  const emptyRest = await h.req('GET', '/api/v1/current-show', { token: key.token });
  assert.equal(emptyRest.status, 200);
  assertPrivateNoStoreNoValidators(emptyRest.headers, 'empty REST');
  assert.deepEqual(emptyRest.json, { show: null });
  assert.deepEqual(Object.keys(emptyRest.json), ['show']);

  const emptyMcp = await h.mcpCall(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_current_show', arguments: {} } },
    { token: key.token }
  );
  assert.equal(emptyMcp.status, 200);
  assertPrivateNoStoreNoValidators(emptyMcp.headers, 'empty MCP');
  assert.equal(emptyMcp.json.jsonrpc, '2.0');
  assert.equal(emptyMcp.json.id, 1);
  assert.equal(emptyMcp.json.result.isError, false);
  assert.deepEqual(emptyMcp.json.result.structuredContent, emptyRest.json);
  assert.deepEqual(JSON.parse(emptyMcp.json.result.content[0].text), emptyRest.json);

  // Add rich show record with extra fields that MUST NOT leak
  await h.store.putShow(42, {
    number: 42,
    title: 'Confidential Synthetic Title',
    summary: 'Synthetic summary that must not appear',
    air_date: '2026-12-20',
    status: 'published',
    published_at: '2026-12-15T12:00:00Z',
    created_at: '2026-12-10T12:00:00Z',
    notified_at: '2026-12-15T12:01:00Z',
    breaks: [{ n: 1, title: 'Secret Break', seconds: 180, has_file: true }],
    links: ['https://internal.invalid/download'],
    media: { bucket: 'private-bucket' },
    station: { call_letters: 'WTST' },
    agreement: { signed_name: 'Nobody' },
    internal_id: 'db_row_999'
  });

  const posRest = await h.req('GET', '/api/v1/current-show', { token: key.token });
  assert.equal(posRest.status, 200);
  assertPrivateNoStoreNoValidators(posRest.headers, 'positive REST');
  assert.deepEqual(posRest.json, { show: { number: '42', airDate: '2026-12-20' } });
  assert.deepEqual(Object.keys(posRest.json), ['show']);
  assert.deepEqual(Object.keys(posRest.json.show).sort(), ['airDate', 'number']);
  assert.equal(typeof posRest.json.show.number, 'string');
  assert.equal(typeof posRest.json.show.airDate, 'string');
  for (const forbidden of ['Confidential', 'summary', 'Secret Break', 'published_at', 'links', 'media', 'WTST', 'db_row_999', 'title', 'breaks']) {
    assert.equal(posRest.text.includes(forbidden), false, `REST must not leak ${forbidden}`);
  }

  // MCP tool call without `arguments` property (also valid for zero-arg tool)
  const posMcp = await h.mcpCall(
    { jsonrpc: '2.0', id: 'req-2', method: 'tools/call', params: { name: 'get_current_show' } },
    { token: key.token }
  );
  assert.equal(posMcp.status, 200);
  assertPrivateNoStoreNoValidators(posMcp.headers, 'positive MCP');
  assert.equal(posMcp.json.id, 'req-2');
  assert.equal(posMcp.json.result.isError, false);
  assert.deepEqual(posMcp.json.result.structuredContent, posRest.json);
  assert.deepEqual(JSON.parse(posMcp.json.result.content[0].text), posRest.json);
  for (const forbidden of ['Confidential', 'summary', 'Secret Break', 'published_at', 'links', 'media', 'WTST', 'db_row_999', 'title', 'breaks']) {
    assert.equal(posMcp.text.includes(forbidden), false, `MCP must not leak ${forbidden}`);
  }
});

test('midnight rollover in America/Chicago, fresh uncached lookup, visibility changes, and unchanged legacy cache', async () => {
  // 2026-12-20T05:59:59Z === 2026-12-19 23:59:59 America/Chicago (UTC-6 in winter)
  const h = await createEnabledHarness({ nowMs: Date.parse('2026-12-20T05:59:59Z') });
  const key = await h.provisionKey('ops-rollover-1');

  let listCalls = 0;
  const origListShows = h.store.listShows.bind(h.store);
  h.store.listShows = async () => {
    listCalls++;
    return origListShows();
  };

  await h.store.putShow(41, { number: 41, title: 'Prior Week', summary: 'S41', air_date: '2026-12-13', status: 'published', breaks: [] });
  await h.store.putShow(42, { number: 42, title: 'New Week', summary: 'S42', air_date: '2026-12-20', status: 'published', breaks: [] });
  await h.store.putShow(43, { number: 43, title: 'Draft Older', summary: 'S43', air_date: '2026-12-18', status: 'draft', breaks: [] });

  // Prime legacy public cache at 23:59:59 America/Chicago (UTC is already 2026-12-20!)
  const legBefore = await h.req('GET', '/api/current-show');
  assert.equal(legBefore.status, 200);
  assert.equal(legBefore.headers.get('cache-control'), 'public, max-age=10');
  assert.equal(legBefore.json.number, 41);
  assert.equal(legBefore.json.title, 'Prior Week');

  // New REST and MCP before guide midnight -> still 41 (no UTC shift!)
  const restBefore = await h.req('GET', '/api/v1/current-show', { token: key.token });
  const mcpBefore = await h.mcpCall(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_current_show', arguments: {} } },
    { token: key.token }
  );
  assert.deepEqual(restBefore.json, { show: { number: '41', airDate: '2026-12-13' } });
  assert.deepEqual(mcpBefore.json.result.structuredContent, restBefore.json);

  // Advance clock by 2 seconds across America/Chicago midnight -> 2026-12-20 00:00:01 CST
  h.setNow('2026-12-20T06:00:01Z');

  // Legacy route STILL serves cached 41 within CURRENT_TTL_MS (unchanged legacy caching)
  const legDuringCache = await h.req('GET', '/api/current-show');
  assert.equal(legDuringCache.status, 200);
  assert.equal(legDuringCache.json.number, 41, 'legacy route preserves 60s in-memory cache');

  // New REST and MCP immediately see rollover to 42 with fresh store reads
  const callsBeforeFresh = listCalls;
  const restAfter = await h.req('GET', '/api/v1/current-show', { token: key.token });
  const mcpAfter = await h.mcpCall(
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_current_show', arguments: {} } },
    { token: key.token }
  );
  assert.equal(listCalls, callsBeforeFresh + 2, 'each REST and MCP lookup hits the store fresh');
  assert.deepEqual(restAfter.json, { show: { number: '42', airDate: '2026-12-20' } });
  assert.deepEqual(mcpAfter.json.result.structuredContent, restAfter.json);

  // Visibility change: unpublish 42 -> immediately drops back to 41; unpublish 41 -> null (no draft/future fallback)
  await h.store.putShow(42, { number: 42, title: 'New Week', summary: 'S42', air_date: '2026-12-20', status: 'draft', breaks: [] });
  assert.deepEqual((await h.req('GET', '/api/v1/current-show', { token: key.token })).json, { show: { number: '41', airDate: '2026-12-13' } });

  await h.store.putShow(41, { number: 41, title: 'Prior Week', summary: 'S41', air_date: '2026-12-13', status: 'draft', breaks: [] });
  await h.store.putShow(44, { number: 44, title: 'Future Only', summary: 'S44', air_date: '2026-12-27', status: 'published', breaks: [] });
  await h.store.putShow(45, { number: 45, title: 'Undated Draft', summary: '', air_date: null, status: 'draft', breaks: [] });

  const futureDraftRest = await h.req('GET', '/api/v1/current-show', { token: key.token });
  const futureDraftMcp = await h.mcpCall(
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_current_show', arguments: {} } },
    { token: key.token }
  );
  assert.equal(futureDraftRest.status, 200);
  assert.deepEqual(futureDraftRest.json, { show: null });
  assert.equal(futureDraftMcp.json.result.isError, false);
  assert.deepEqual(futureDraftMcp.json.result.structuredContent, { show: null });
});

test('ambiguous ties, incomplete source, and store failures return safe errors (never null or stale)', async () => {
  const h = await createEnabledHarness({ nowMs: Date.parse('2026-12-20T18:00:00Z') });
  const key = await h.provisionKey('ops-errors-1');

  // Prime a valid current show first so we prove errors never fall back to stale data
  await h.store.putShow(42, { number: 42, title: 'Current', air_date: '2026-12-20', status: 'published', breaks: [] });
  assert.deepEqual((await h.req('GET', '/api/v1/current-show', { token: key.token })).json, { show: { number: '42', airDate: '2026-12-20' } });

  // Older tie does NOT make a newer unique winning show ambiguous
  await h.store.putShow(10, { number: 10, title: 'Old A', air_date: '2026-12-06', status: 'published', breaks: [] });
  await h.store.putShow(11, { number: 11, title: 'Old B', air_date: '2026-12-06', status: 'published', breaks: [] });
  assert.deepEqual((await h.req('GET', '/api/v1/current-show', { token: key.token })).json, { show: { number: '42', airDate: '2026-12-20' } });

  // Winning tie -> ambiguous error on both REST and MCP
  await h.store.putShow(43, { number: 43, title: 'Tied Secret Title', air_date: '2026-12-20', status: 'published', breaks: [] });
  const ambRest = await h.req('GET', '/api/v1/current-show', { token: key.token });
  assert.equal(ambRest.status, 500);
  assertPrivateNoStoreNoValidators(ambRest.headers, 'ambiguous REST');
  assert.equal(ambRest.json.error.code, 'ambiguous_current_show');
  assert.equal('show' in ambRest.json, false);
  assert.equal(ambRest.text.includes('Tied Secret Title'), false);

  const ambMcp = await h.mcpCall(
    { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'get_current_show', arguments: {} } },
    { token: key.token }
  );
  assert.equal(ambMcp.status, 200);
  assertPrivateNoStoreNoValidators(ambMcp.headers, 'ambiguous MCP');
  assert.equal(ambMcp.json.result.isError, true);
  assert.equal(ambMcp.json.result.structuredContent, undefined);
  assert.equal(JSON.parse(ambMcp.json.result.content[0].text).error.code, 'ambiguous_current_show');
  assert.equal(ambMcp.text.includes('Tied Secret Title'), false);

  // Incomplete source cases: invalid calendar date, missing air_date on published, bad number, unsafe integer, bad status, null row, future malformed date
  const incompleteCases = [
    ['invalid calendar date', [{ number: 42, title: 'BadDate', air_date: '2026-02-30', status: 'published' }]],
    ['missing air_date on published', [{ number: 42, title: 'NoDate', air_date: null, status: 'published' }]],
    ['missing display number', [{ number: null, title: 'NoNum', air_date: '2026-12-20', status: 'published' }]],
    ['non-positive display number', [{ number: 0, title: 'ZeroNum', air_date: '2026-12-20', status: 'published' }]],
    ['unsafe integer display number', [{ number: 1e21, title: 'HugeNum', air_date: '2026-12-20', status: 'published' }]],
    ['unknown status', [{ number: 42, title: 'BadStatus', air_date: '2026-12-20', status: 'scheduled' }]],
    ['null show row', [null]],
    ['malformed air_date alongside valid current show', [
      { number: 42, title: 'Valid', air_date: '2026-12-20', status: 'published' },
      { number: 44, title: 'Corrupt', air_date: 'not-a-date', status: 'published' }
    ]]
  ];

  const origList = h.store.listShows.bind(h.store);
  for (const [label, rows] of incompleteCases) {
    h.store.listShows = async () => rows;
    const r = await h.req('GET', '/api/v1/current-show', { token: key.token });
    assert.equal(r.status, 500, `${label}: REST status`);
    assertPrivateNoStoreNoValidators(r.headers, `${label} REST`);
    assert.equal(r.json.error.code, 'incomplete_show_source', `${label}: REST code`);
    assert.equal('show' in r.json, false);

    const m = await h.mcpCall(
      { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'get_current_show', arguments: {} } },
      { token: key.token }
    );
    assert.equal(m.status, 200, `${label}: MCP HTTP status`);
    assert.equal(m.json.result.isError, true, `${label}: MCP isError`);
    assert.equal(m.json.result.structuredContent, undefined, `${label}: MCP no structuredContent`);
    assert.equal(JSON.parse(m.json.result.content[0].text).error.code, 'incomplete_show_source', `${label}: MCP code`);
  }

  // Non-array store result -> sanitized 503 source_unavailable
  h.store.listShows = async () => ({ not: 'an-array' });
  const nonArrayRest = await h.req('GET', '/api/v1/current-show', { token: key.token });
  assert.equal(nonArrayRest.status, 503);
  assert.equal(nonArrayRest.json.error.code, 'source_unavailable');

  // Store outage / exception -> sanitized 503 on REST, isError on MCP, no raw exception leakage
  h.store.listShows = async () => { throw new Error('INTERNAL_FIRESTORE_SECRET_STACK_DETAIL'); };
  const failRest = await h.req('GET', '/api/v1/current-show', { token: key.token });
  assert.equal(failRest.status, 503);
  assertPrivateNoStoreNoValidators(failRest.headers, 'store failure REST');
  assert.equal(failRest.json.error.code, 'source_unavailable');
  assert.equal(failRest.text.includes('INTERNAL_FIRESTORE_SECRET_STACK_DETAIL'), false);

  const failMcp = await h.mcpCall(
    { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'get_current_show', arguments: {} } },
    { token: key.token }
  );
  assert.equal(failMcp.status, 200);
  assert.equal(failMcp.json.result.isError, true);
  assert.equal(failMcp.json.result.structuredContent, undefined);
  assert.equal(JSON.parse(failMcp.json.result.content[0].text).error.code, 'source_unavailable');
  assert.equal(failMcp.text.includes('INTERNAL_FIRESTORE_SECRET_STACK_DETAIL'), false);

  h.store.listShows = origList;
});

test('no validators/304 even with conditional headers on REST, MCP, OpenAPI, and docs', async () => {
  const h = await createEnabledHarness({ nowMs: Date.parse('2026-12-20T18:00:00Z') });
  const key = await h.provisionKey('ops-nocache-1');
  await h.store.putShow(42, { number: 42, title: 'Show 42', air_date: '2026-12-20', status: 'published', breaks: [] });

  const conditional = {
    'If-None-Match': '*',
    'If-Modified-Since': 'Sun, 20 Dec 2026 00:00:00 GMT'
  };

  for (const urlPath of ['/api/v1/current-show', '/api/v1/openapi.json', '/docs']) {
    const r = await h.req('GET', urlPath, { token: key.token, headers: conditional });
    assert.equal(r.status, 200, `${urlPath} never returns 304`);
    assertPrivateNoStoreNoValidators(r.headers, urlPath);
  }

  const m = await h.mcpCall(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_current_show', arguments: {} } },
    { token: key.token, headers: conditional }
  );
  assert.equal(m.status, 200);
  assertPrivateNoStoreNoValidators(m.headers, '/api/mcp conditional');
});

test('rejected selectors on REST (query/body/path/method) and MCP (query/arguments/params/envelope)', async () => {
  const h = await createEnabledHarness({ nowMs: Date.parse('2026-12-20T18:00:00Z') });
  const key = await h.provisionKey('ops-selectors-1');
  await h.store.putShow(42, { number: 42, title: 'Show 42', air_date: '2026-12-20', status: 'published', breaks: [] });

  for (const badQuery of [
    '/api/v1/current-show?date=2026-12-20',
    '/api/v1/current-show?airDate=2026-12-20',
    '/api/v1/current-show?number=42',
    '/api/v1/current-show?id=42',
    '/api/v1/current-show?preview=true',
    '/api/v1/current-show?includeDrafts=1',
    '/api/v1/openapi.json?foo=1',
    '/docs?foo=1'
  ]) {
    const r = await h.req('GET', badQuery, { token: key.token });
    assert.equal(r.status, 400, `${badQuery} must be rejected with 400`);
    assertPrivateNoStoreNoValidators(r.headers, badQuery);
    assert.equal('show' in r.json, false);
    assert.equal(r.text.includes('2026-12-20'), false);
  }

  // Raw node:http success controls (same transport without trailing '?')
  const rawRestControl = await h.rawHttp({
    method: 'GET',
    path: '/api/v1/current-show',
    headers: { Authorization: `Bearer ${key.token}` }
  });
  assert.equal(h.getLastRequestTarget(), '/api/v1/current-show');
  assert.equal(rawRestControl.status, 200);
  assertPrivateNoStoreNoValidators(rawRestControl.headers, 'rawHttp REST control');
  assert.deepEqual(rawRestControl.json, { show: { number: '42', airDate: '2026-12-20' } });

  const rawOpenApiControl = await h.rawHttp({
    method: 'GET',
    path: '/api/v1/openapi.json',
    headers: { Authorization: `Bearer ${key.token}` }
  });
  assert.equal(h.getLastRequestTarget(), '/api/v1/openapi.json');
  assert.equal(rawOpenApiControl.status, 200);
  assertPrivateNoStoreNoValidators(rawOpenApiControl.headers, 'rawHttp OpenAPI control');
  assert.equal(rawOpenApiControl.json.openapi, '3.1.0');

  const rawDocsControl = await h.rawHttp({
    method: 'GET',
    path: '/docs',
    headers: { Authorization: `Bearer ${key.token}` }
  });
  assert.equal(h.getLastRequestTarget(), '/docs');
  assert.equal(rawDocsControl.status, 200);
  assertPrivateNoStoreNoValidators(rawDocsControl.headers, 'rawHttp Docs control');
  assert.match(headerVal(rawDocsControl.headers, 'content-type') || '', /^text\/html/);

  const mcpCallRawPayload = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'get_current_show', arguments: {} }
  });
  const rawMcpControl = await h.rawHttp({
    method: 'POST',
    path: '/api/mcp',
    headers: {
      Authorization: `Bearer ${key.token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'Content-Length': String(Buffer.byteLength(mcpCallRawPayload))
    },
    body: mcpCallRawPayload
  });
  assert.equal(h.getLastRequestTarget(), '/api/mcp');
  assert.equal(rawMcpControl.status, 200);
  assertPrivateNoStoreNoValidators(rawMcpControl.headers, 'rawHttp MCP control');
  assert.deepEqual(rawMcpControl.json.result.structuredContent, { show: { number: '42', airDate: '2026-12-20' } });

  // Bare trailing '?' via literal node:http path (avoids fetch/undici URL normalization)
  for (const bareQueryPath of ['/api/v1/current-show?', '/api/v1/openapi.json?', '/docs?']) {
    const r = await h.rawHttp({
      method: 'GET',
      path: bareQueryPath,
      headers: { Authorization: `Bearer ${key.token}` }
    });
    assert.equal(h.getLastRequestTarget(), bareQueryPath, `${bareQueryPath} wire target retains '?'`);
    assert.equal(r.status, 400, `${bareQueryPath} must be rejected with 400`);
    assertPrivateNoStoreNoValidators(r.headers, bareQueryPath);
    assert.match(headerVal(r.headers, 'content-type') || '', /^application\/json/);
    assert.equal(r.json.error.code, 'invalid_request');
    assert.equal('show' in r.json, false);
    assert.equal(r.text.includes('2026-12-20'), false);
    assert.equal(r.text.includes('"42"'), false);
  }

  const rawMcpBareQuery = await h.rawHttp({
    method: 'POST',
    path: '/api/mcp?',
    headers: {
      Authorization: `Bearer ${key.token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'Content-Length': String(Buffer.byteLength(mcpCallRawPayload))
    },
    body: mcpCallRawPayload
  });
  assert.equal(h.getLastRequestTarget(), '/api/mcp?', 'POST /api/mcp? wire target retains ?');
  assert.equal(rawMcpBareQuery.status, 400, 'POST /api/mcp? must be rejected with 400');
  assertPrivateNoStoreNoValidators(rawMcpBareQuery.headers, 'POST /api/mcp?');
  assert.match(headerVal(rawMcpBareQuery.headers, 'content-type') || '', /^application\/json/);
  assert.equal(rawMcpBareQuery.json.error.code, 'invalid_request');
  assert.equal('show' in rawMcpBareQuery.json, false);
  assert.equal('result' in rawMcpBareQuery.json, false);
  assert.equal(rawMcpBareQuery.text.includes('2026-12-20'), false);
  assert.equal(rawMcpBareQuery.text.includes('"42"'), false);

  // GET with request body via raw HTTP client (Content-Length and Transfer-Encoding: chunked)
  const bodyOnGet = await h.rawHttp({
    method: 'GET',
    path: '/api/v1/current-show',
    headers: {
      Authorization: `Bearer ${key.token}`,
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength('{"airDate":"2026-12-20"}'))
    },
    body: '{"airDate":"2026-12-20"}'
  });
  assert.equal(bodyOnGet.status, 400);
  assert.equal(bodyOnGet.headers['cache-control'], 'private, no-store');
  assert.equal(bodyOnGet.headers.connection, 'close');

  const chunkedGet = await h.rawHttp({
    method: 'GET',
    path: '/api/v1/current-show',
    headers: {
      Authorization: `Bearer ${key.token}`,
      'Transfer-Encoding': 'chunked'
    },
    body: '{"airDate":"2026-12-20"}'
  });
  assert.equal(chunkedGet.status, 400);
  assert.equal(chunkedGet.headers['cache-control'], 'private, no-store');

  // Non-GET and body rejections on /api/v1/openapi.json and /docs
  for (const docPath of ['/api/v1/openapi.json', '/docs']) {
    const postDoc = await h.req('POST', docPath, { token: key.token, body: {} });
    assert.equal(postDoc.status, 405, `POST ${docPath} -> 405`);
    assert.equal(postDoc.headers.get('allow'), 'GET');
    const bodyDoc = await h.rawHttp({
      method: 'GET',
      path: docPath,
      headers: { Authorization: `Bearer ${key.token}`, 'Content-Length': '2' },
      body: '{}'
    });
    assert.equal(bodyDoc.status, 400, `GET ${docPath} with body -> 400`);
  }

  // Path override -> 404, non-GET method -> 405
  const subPath = await h.req('GET', '/api/v1/current-show/42', { token: key.token });
  assert.equal(subPath.status, 404);
  assertPrivateNoStoreNoValidators(subPath.headers, 'subpath 404');

  const postRest = await h.req('POST', '/api/v1/current-show', { token: key.token, body: { airDate: '2026-12-20' } });
  assert.equal(postRest.status, 405);
  assert.equal(postRest.headers.get('allow'), 'GET');
  assertPrivateNoStoreNoValidators(postRest.headers, 'POST rest 405');

  // MCP query override -> 400
  const mcpQuery = await h.mcpCall(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_current_show', arguments: {} } },
    { token: key.token, urlPath: '/api/mcp?date=2026-12-20' }
  );
  assert.equal(mcpQuery.status, 400);
  assertPrivateNoStoreNoValidators(mcpQuery.headers, 'MCP query 400');

  // MCP unknown / selector tool arguments -> JSON-RPC -32602
  for (const badArgs of [
    { date: '2026-12-20' },
    { airDate: '2026-12-20' },
    { number: '42' },
    { id: 42 },
    { preview: true },
    { unknown: 'x' },
    null,
    [],
    '42'
  ]) {
    const r = await h.mcpCall(
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_current_show', arguments: badArgs } },
      { token: key.token }
    );
    assert.equal(r.status, 200);
    assert.equal(r.json.error.code, -32602, `arguments=${JSON.stringify(badArgs)} must fail -32602`);
    assert.equal(r.json.result, undefined);
  }

  // Extra field in tools/call params, unknown tool name, extra envelope field, tools/list params
  const extraParam = await h.mcpCall(
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_current_show', arguments: {}, date: '2026-12-20' } },
    { token: key.token }
  );
  assert.equal(extraParam.json.error.code, -32602);

  const unknownTool = await h.mcpCall(
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_shows', arguments: {} } },
    { token: key.token }
  );
  assert.equal(unknownTool.json.error.code, -32602);

  const extraEnvelope = await h.mcpCall(
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_current_show', arguments: {} }, date: '2026-12-20' },
    { token: key.token }
  );
  assert.equal(extraEnvelope.status, 400);
  assert.equal(extraEnvelope.json.error.code, -32600);

  const listParams = await h.mcpCall(
    { jsonrpc: '2.0', id: 6, method: 'tools/list', params: { cursor: 'next' } },
    { token: key.token }
  );
  assert.equal(listParams.json.error.code, -32602);
});

test('auth matrix: default deny, isolated bearer keys, scope enforcement, immediate revocation, and initialize auth', async () => {
  const h = await createEnabledHarness({ nowMs: Date.parse('2026-12-20T18:00:00Z') });
  await h.store.putShow(42, { number: 42, title: 'Show 42', air_date: '2026-12-20', status: 'published', breaks: [] });

  // Bootstrap admin + approved station to confirm portal tokens/cookies are rejected on new surfaces
  const boot = await h.req('POST', '/api/admin/bootstrap', {
    body: { email: 'admin@example.com', password: 'password123', key: 'test-setup-key' }
  });
  assert.equal(boot.status, 200);
  const adminToken = boot.json.token;
  const deviceCookie = boot.headers.get('set-cookie').split(';')[0];

  await h.req('POST', '/api/register', {
    body: { email: 'station@example.com', password: 'password123', call_letters: 'WTST', market: 'Aurora' }
  });
  const stRow = (await h.req('GET', '/api/admin/stations', { token: adminToken })).json.stations.find((s) => s.email === 'station@example.com');
  await h.req('PATCH', `/api/admin/stations/${stRow.id}`, { token: adminToken, body: { approved: true, force: true } });
  const stationToken = (await h.req('POST', '/api/login', { body: { email: 'station@example.com', password: 'password123' } })).json.token;
  const downloadToken = (await h.req('POST', '/api/download-token', { token: stationToken })).json.t;

  const initBody = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'ops-client', version: '1.0.0' } }
  };
  const callBody = {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'get_current_show', arguments: {} }
  };

  const allTargets = [
    ['REST', (opts) => h.req('GET', '/api/v1/current-show', opts)],
    ['MCP initialize', (opts) => h.mcpCall(initBody, opts)],
    ['MCP tools/call', (opts) => h.mcpCall(callBody, opts)],
    ['OpenAPI', (opts) => h.req('GET', '/api/v1/openapi.json', opts)],
    ['Docs', (opts) => h.req('GET', '/docs', opts)]
  ];

  // 1) Default deny (no keys provisioned) + unauthenticated + wrong credentials
  const unprovisioned = makeSyntheticKey('ops-unprovisioned-1');
  const invalidAuthCases = [
    ['missing header', {}],
    ['unprovisioned machine key', { token: unprovisioned.token }],
    ['malformed bearer', { token: 'not-a-valid-key' }],
    ['admin session token', { token: adminToken }],
    ['approved station token', { token: stationToken }],
    ['download token', { token: downloadToken }],
    ['portal device cookie only', { headers: { Cookie: deviceCookie } }],
    ['inherited FTP key lookalike', { token: 'ftp_live_1234567890abcdef1234567890abcdef' }]
  ];

  for (const [authLabel, opts] of invalidAuthCases) {
    for (const [targetName, fn] of allTargets) {
      const r = await fn(opts);
      assert.equal(r.status, 401, `${targetName} with ${authLabel} must return 401`);
      assertPrivateNoStoreNoValidators(r.headers, `${targetName} ${authLabel}`);
      assert.equal(r.text.includes('2026-12-20'), false, `${targetName} ${authLabel} leaks no show data`);
      if (opts.token) {
        assert.equal(r.text.includes(opts.token), false, `${targetName} ${authLabel} never echoes bearer value`);
      }
    }
  }

  // 2) Provisioned keys with wrong secret, wrong namespace, unapproved status, expired
  const wrongSecretKey = await h.provisionKey('ops-secret-1');
  const wrongSecretToken = `${MACHINE_KEY_PREFIX}${wrongSecretKey.keyId}.${crypto.randomBytes(32).toString('base64url')}`;
  const wrongNs = await h.provisionKey('ops-wrong-ns', { namespace: 'ftpbuddy' });
  const unapproved = await h.provisionKey('ops-pending-1', { status: 'pending' });
  const expired = await h.provisionKey('ops-expired-1', { expires_at: '2026-12-20T17:59:59Z' });
  const noIntegration = await h.provisionKey('ops-noint-1', { integration_id: '' });

  for (const [label, tok] of [
    ['wrong secret', wrongSecretToken],
    ['wrong namespace', wrongNs.token],
    ['unapproved status', unapproved.token],
    ['expired key', expired.token],
    ['missing integration_id', noIntegration.token]
  ]) {
    for (const [targetName, fn] of allTargets) {
      const r = await fn({ token: tok });
      assert.equal(r.status, 401, `${targetName} with ${label} must return 401`);
      assert.equal(r.text.includes(tok), false);
    }
  }

  // 3) Valid approved keys WITHOUT explicit current_show:read scope -> 403, no show data
  const emptyScopes = await h.provisionKey('ops-noscope-1', { scopes: [] });
  const wrongScope = await h.provisionKey('ops-wrongscope-1', { scopes: ['shows:list'] });
  const wildcardScope = await h.provisionKey('ops-wildcard-1', { scopes: ['*'] });

  for (const [label, tok] of [
    ['empty scopes', emptyScopes.token],
    ['other scope', wrongScope.token],
    ['wildcard scope', wildcardScope.token]
  ]) {
    for (const [targetName, fn] of allTargets) {
      const r = await fn({ token: tok });
      assert.equal(r.status, 403, `${targetName} with ${label} must return 403`);
      assertPrivateNoStoreNoValidators(r.headers, `${targetName} ${label}`);
      assert.equal(r.json.error.code, 'insufficient_scope');
      assert.equal(r.text.includes('2026-12-20'), false, '403 leaks no show data');
      assert.equal(r.text.includes('"42"'), false);
    }
  }

  // 4) Valid key works, then immediate revocation and scope removal take effect on very next request
  const live = await h.provisionKey('ops-live-1');
  for (const [targetName, fn] of allTargets) {
    const ok = await fn({ token: live.token });
    assert.equal(ok.status, 200, `${targetName} succeeds for valid key`);
  }

  // Remove scope -> immediate 403
  await h.store.updateMachineKey(live.keyId, { scopes: [] });
  for (const [targetName, fn] of allTargets) {
    assert.equal((await fn({ token: live.token })).status, 403, `${targetName} immediately returns 403 after scope removal`);
  }

  // Restore scope, then test isolated revocation modes individually -> immediate 401
  await h.store.updateMachineKey(live.keyId, { scopes: [CURRENT_SHOW_READ_SCOPE], revoked: false, revoked_at: null, status: 'approved' });
  assert.equal((await h.req('GET', '/api/v1/current-show', { token: live.token })).status, 200);

  // (a) revoked_at alone
  await h.store.updateMachineKey(live.keyId, { revoked_at: '2026-12-20T18:01:00Z' });
  for (const [targetName, fn] of allTargets) {
    const r = await fn({ token: live.token });
    assert.equal(r.status, 401, `${targetName} immediately returns 401 when revoked_at is set`);
    assert.equal(r.text.includes('2026-12-20'), false);
  }

  // (b) non-boolean truthy revoked ("true") fails closed
  await h.store.updateMachineKey(live.keyId, { revoked: 'true', revoked_at: null });
  assert.equal((await h.req('GET', '/api/v1/current-show', { token: live.token })).status, 401);

  // (c) status: "revoked"
  await h.store.updateMachineKey(live.keyId, { revoked: false, status: 'revoked' });
  assert.equal((await h.req('GET', '/api/v1/current-show', { token: live.token })).status, 401);

  // (d) deleteMachineKey
  await h.store.updateMachineKey(live.keyId, { status: 'approved' });
  assert.equal((await h.req('GET', '/api/v1/current-show', { token: live.token })).status, 200);
  await h.store.deleteMachineKey(live.keyId);
  assert.equal((await h.req('GET', '/api/v1/current-show', { token: live.token })).status, 401);

  // Confirm stored record contains only one-way digest, never plaintext secret
  const digestCheckKey = await h.provisionKey('ops-digest-check-1');
  const storedRaw = JSON.stringify(await h.store.getMachineKey(digestCheckKey.keyId));
  assert.equal(storedRaw.includes(digestCheckKey.secret), false);
  assert.equal(storedRaw.includes(digestCheckKey.token), false);

  // Auth store failure -> fail closed with 503
  const origGetKey = h.store.getMachineKey.bind(h.store);
  h.store.getMachineKey = async () => { throw new Error('SECRET_AUTH_STORE_FAILURE'); };
  const authOutage = await h.req('GET', '/api/v1/current-show', { token: live.token });
  assert.equal(authOutage.status, 503);
  assert.equal(authOutage.json.error.code, 'auth_unavailable');
  assert.equal(authOutage.text.includes('SECRET_AUTH_STORE_FAILURE'), false);
  h.store.getMachineKey = origGetKey;
});

test('strict fail-closed expires_at validation and exact expiry boundaries', async () => {
  const h = await createEnabledHarness({ nowMs: Date.parse('2026-12-20T18:00:00Z') });
  await h.store.putShow(42, { number: 42, title: 'Show 42', air_date: '2026-12-20', status: 'published', breaks: [] });

  // Explicit null (no expiry) succeeds on REST and MCP
  const noExpiryKey = await h.provisionKey('ops-null-exp-1', { expires_at: null });
  assert.equal((await h.req('GET', '/api/v1/current-show', { token: noExpiryKey.token })).status, 200);
  const mcpNullExp = await h.mcpCall(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_current_show', arguments: {} } },
    { token: noExpiryKey.token }
  );
  assert.equal(mcpNullExp.status, 200);

  // Valid Z, leap day, positive/negative offsets, fractional seconds, and exact expiry boundaries
  const validBoundaryCases = [
    ['utc-z', '2026-12-20T18:05:00Z', '2026-12-20T18:04:59.999Z', '2026-12-20T18:05:00.000Z'],
    ['neg-offset', '2026-12-20T12:05:00-06:00', '2026-12-20T18:04:59.999Z', '2026-12-20T18:05:00.000Z'],
    ['pos-offset', '2026-12-20T23:35:00+05:30', '2026-12-20T18:04:59.999Z', '2026-12-20T18:05:00.000Z'],
    ['frac-ms', '2026-12-20T18:05:00.500Z', '2026-12-20T18:05:00.499Z', '2026-12-20T18:05:00.500Z'],
    ['frac-us-offset', '2026-12-20T18:05:00.123456+00:00', '2026-12-20T18:05:00.122Z', '2026-12-20T18:05:00.123Z'],
    ['leap-day', '2028-02-29T00:00:00Z', '2028-02-28T23:59:59.999Z', '2028-02-29T00:00:00.000Z']
  ];
  let expIdx = 0;
  for (const [label, expValue, beforeIso, atIso] of validBoundaryCases) {
    const k = await h.provisionKey(`ops-exp-ok-${++expIdx}`, { expires_at: expValue });
    const ip = { 'X-Forwarded-For': `198.51.100.${10 + expIdx}` };
    h.setNow(beforeIso);
    assert.equal((await h.req('GET', '/api/v1/current-show', { token: k.token, headers: ip })).status, 200, `${label}: valid before boundary`);
    h.setNow(atIso);
    const atRes = await h.req('GET', '/api/v1/current-show', { token: k.token, headers: ip });
    assert.equal(atRes.status, 401, `${label}: expired at boundary`);
    assertPrivateNoStoreNoValidators(atRes.headers, `${label}: expired at boundary`);
    assert.equal(atRes.json.error.code, 'unauthorized');
    assert.equal(atRes.text.includes('2026-12-20'), false);
  }
  h.setNow('2026-12-20T18:00:00Z');

  // Omitted expires_at fails closed with generic 401 on REST and MCP
  const omittedExpKey = makeSyntheticKey('ops-exp-omitted-1');
  const omittedRecord = { ...omittedExpKey.record };
  delete omittedRecord.expires_at;
  await h.store.putMachineKey(omittedExpKey.keyId, omittedRecord);
  const omittedRes = await h.req('GET', '/api/v1/current-show', { token: omittedExpKey.token, headers: { 'X-Forwarded-For': '198.51.100.30' } });
  assert.equal(omittedRes.status, 401, 'omitted expires_at must fail closed with 401');
  assertPrivateNoStoreNoValidators(omittedRes.headers, 'omitted expires_at');
  assert.equal(omittedRes.json.error.code, 'unauthorized');
  const omittedMcp = await h.mcpCall(
    { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test' } } },
    { token: omittedExpKey.token, headers: { 'X-Forwarded-For': '198.51.100.30' } }
  );
  assert.equal(omittedMcp.status, 401, 'MCP initialize rejects omitted expires_at with 401');

  // Empty, blank, malformed, future impossible calendar dates, invalid time/offset, and wrong types -> generic 401 (never 500)
  const invalidExpiresCases = [
    ['undefined', undefined],
    ['empty string', ''],
    ['blank whitespace', '   '],
    ['missing timezone', '2099-12-20T18:05:00'],
    ['date only', '2099-12-20'],
    ['space separator', '2099-12-20 18:05:00Z'],
    ['padded whitespace', ' 2099-12-20T18:05:00Z '],
    ['garbage Z suffix', 'garbageZ'],
    ['trailing dot fraction', '2099-12-20T18:05:00.Z'],
    ['compact offset without colon', '2099-12-20T18:05:00+0500'],
    ['lowercase t and z', '2099-12-20t18:05:00z'],
    ['non-leap Feb 29', '2099-02-29T12:00:00Z'],
    ['century non-leap Feb 29', '2100-02-29T12:00:00Z'],
    ['Feb 30 rollover', '2099-02-30T12:00:00Z'],
    ['Apr 31 rollover', '2099-04-31T12:00:00Z'],
    ['month 13', '2099-13-01T12:00:00Z'],
    ['month 00', '2099-00-10T12:00:00Z'],
    ['day 00', '2099-01-00T12:00:00Z'],
    ['hour 24', '2099-12-20T24:00:00Z'],
    ['hour 25', '2099-12-20T25:00:00Z'],
    ['minute 60', '2099-12-20T12:60:00Z'],
    ['second 60', '2099-12-20T12:00:60Z'],
    ['offset hour 24', '2099-12-20T12:00:00+24:00'],
    ['offset hour -25', '2099-12-20T12:00:00-25:00'],
    ['offset minute 60', '2099-12-20T12:00:00+05:60'],
    ['numeric epoch', 4099999999000],
    ['boolean', true],
    ['array', []],
    ['plain object', {}],
    ['JS Date instance', new Date('2099-12-20T18:05:00Z')]
  ];
  let badIdx = 0;
  for (const [label, badVal] of invalidExpiresCases) {
    const k = await h.provisionKey(`ops-exp-bad-${++badIdx}`, { expires_at: badVal });
    const ip = { 'X-Forwarded-For': `198.51.100.${40 + badIdx}` };
    const r = await h.req('GET', '/api/v1/current-show', { token: k.token, headers: ip });
    assert.equal(r.status, 401, `invalid expires_at (${label}) must return generic 401, not 200/500`);
    assertPrivateNoStoreNoValidators(r.headers, `invalid expires_at (${label})`);
    assert.equal(r.json.error.code, 'unauthorized');
    assert.equal(r.text.includes('2026-12-20'), false);
  }

  // Firestore Timestamp (real SDK value object + mock) & adversarial getters/prototypes -> fail closed with generic 401
  const { Timestamp } = await import('@google-cloud/firestore');
  const fsTsKey = makeSyntheticKey('ops-fsts-1');
  const origGetKeyTs = h.store.getMachineKey.bind(h.store);
  let customRecord = { ...fsTsKey.record, expires_at: Timestamp.fromMillis(Date.parse('2026-12-20T19:00:00Z')) };
  h.store.getMachineKey = async (id) => (id === fsTsKey.keyId ? customRecord : origGetKeyTs(id));
  const tsIp = { 'X-Forwarded-For': '198.51.100.200' };
  h.setNow('2026-12-20T18:59:59.999Z');
  assert.equal((await h.req('GET', '/api/v1/current-show', { token: fsTsKey.token, headers: tsIp })).status, 200);
  h.setNow('2026-12-20T19:00:00.000Z');
  assert.equal((await h.req('GET', '/api/v1/current-show', { token: fsTsKey.token, headers: tsIp })).status, 401);
  h.setNow('2026-12-20T18:00:00Z');

  const protoInheritedRecord = Object.assign(Object.create({ expires_at: null }), fsTsKey.record);
  delete protoInheritedRecord.expires_at;
  const throwingExpiresRecord = { ...fsTsKey.record };
  Object.defineProperty(throwingExpiresRecord, 'expires_at', {
    enumerable: true,
    get() { throw new Error('getter boom'); }
  });
  const throwingToMillisObj = {};
  Object.defineProperty(throwingToMillisObj, 'toMillis', {
    enumerable: true,
    get() { throw new Error('toMillis getter boom'); }
  });

  for (const [tsLabel, badRec] of [
    ['NaN toMillis', { ...fsTsKey.record, expires_at: { toMillis: () => NaN } }],
    ['Infinity toMillis', { ...fsTsKey.record, expires_at: { toMillis: () => Infinity } }],
    ['-Infinity toMillis', { ...fsTsKey.record, expires_at: { toMillis: () => -Infinity } }],
    ['string toMillis', { ...fsTsKey.record, expires_at: { toMillis: () => '4099999999000' } }],
    ['throwing toMillis()', { ...fsTsKey.record, expires_at: { toMillis: () => { throw new Error('corrupt timestamp'); } } }],
    ['throwing toMillis getter', { ...fsTsKey.record, expires_at: throwingToMillisObj }],
    ['throwing expires_at getter', throwingExpiresRecord],
    ['prototype-inherited expires_at', protoInheritedRecord]
  ]) {
    customRecord = badRec;
    const r = await h.req('GET', '/api/v1/current-show', { token: fsTsKey.token, headers: tsIp });
    assert.equal(r.status, 401, `invalid expires_at (${tsLabel}) must return generic 401`);
    assert.equal(r.json.error.code, 'unauthorized');
  }
  h.store.getMachineKey = origGetKeyTs;
});

test('protected OpenAPI spec, HTML docs, and MCP C1-C3 copy parity, confidentiality, and zero external assets', async () => {
  const h = await createEnabledHarness({ nowMs: Date.parse('2026-12-20T18:00:00Z') });
  const key = await h.provisionKey('ops-docs-1');

  const c1RightsClause = 'Confers no rights or licence to Program content or station access; do not republish, redistribute externally, or use outside internal handoff verification.';
  const c3NumberDesc = 'Display edition number as a string (schedule label only; not a station, asset, or download entitlement identifier).';
  const c3Auth401Desc = 'Missing, invalid, unapproved, expired, or revoked machine key.';

  const specRes = await h.req('GET', '/api/v1/openapi.json', { token: key.token });
  assert.equal(specRes.status, 200);
  assertPrivateNoStoreNoValidators(specRes.headers, 'openapi');
  const spec = specRes.json;
  assert.equal(spec.openapi, '3.1.0');
  assert.equal('servers' in spec, false, 'must not infer API host/servers');
  assert.ok(spec.info.description.includes('Not a public guide'));
  assert.ok(spec.info.description.includes('proof of broadcast'));
  assert.ok(spec.info.description.includes(c1RightsClause), 'OpenAPI info.description includes C1 rights/licence clause');
  assert.ok(spec.info.description.includes(CONTRACT.confidentialityNotice), 'OpenAPI info.description includes confidentialityNotice');

  const getShowOp = spec.paths['/api/v1/current-show'].get;
  assert.deepEqual(getShowOp.parameters, []);
  assert.equal(getShowOp.operationId, CONTRACT.toolName);
  assert.ok(getShowOp.description.includes(c1RightsClause), 'OpenAPI operation description includes C1 clause');
  assert.ok(getShowOp.description.includes(CONTRACT.confidentialityNotice), 'OpenAPI operation description includes confidentialityNotice');
  assert.ok(getShowOp.description.includes("status === 'published'"));
  assert.ok(getShowOp.description.includes('reversible'));
  assert.ok(getShowOp.description.includes('TIME_ZONE'));
  assert.ok(getShowOp.description.includes('America/Chicago'));
  assert.ok(getShowOp.description.includes('not viewer time'));
  assert.ok(getShowOp.responses['200'].description.includes("status === 'published'"));
  assert.ok(getShowOp.responses['200'].description.includes('reversible'));
  assert.ok(getShowOp.responses['200'].description.includes('TIME_ZONE'));
  assert.ok(getShowOp.responses['200'].description.includes('America/Chicago'));
  assert.ok(getShowOp.responses['200'].description.includes('errors rather than null'));
  assert.deepEqual(getShowOp.responses['200'].headers['X-Robots-Tag'], { schema: { type: 'string', enum: ['noindex, nofollow'] } });

  // C3: exact display number description and aligned 401 wording across all OpenAPI paths (keeping 403 separate)
  assert.equal(spec.components.schemas.CurrentShow.properties.number.description, c3NumberDesc);
  for (const p of ['/api/v1/current-show', '/api/v1/openapi.json', '/docs']) {
    assert.equal(spec.paths[p].get.responses['401'].description, c3Auth401Desc, `OpenAPI ${p} 401 aligned`);
    assert.match(spec.paths[p].get.responses['403'].description, /current_show:read/);
    assert.notEqual(spec.paths[p].get.responses['401'].description, spec.paths[p].get.responses['403'].description);
  }

  assert.deepEqual(
    getShowOp.responses['200'].content['application/json'].examples.currentEdition.value,
    { show: { number: '42', airDate: '2026-12-20' } }
  );
  assert.deepEqual(
    getShowOp.responses['200'].content['application/json'].examples.noCurrentEdition.value,
    { show: null }
  );
  assert.deepEqual(spec.components.schemas.CurrentShowResponse, CURRENT_SHOW_OUTPUT_SCHEMA);

  // Parity with actual synthetic MCP initialize instructions and tools/list (including outputSchema)
  const initRes = await h.mcpCall({
    jsonrpc: '2.0',
    id: 'c1-init',
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'handoff-check', version: '1.0.0' } }
  }, { token: key.token });
  assert.equal(initRes.status, 200);
  assertPrivateNoStoreNoValidators(initRes.headers, 'MCP initialize C1-C3');
  const instructions = initRes.json.result.instructions;
  assert.ok(instructions.includes(CONTRACT.confidentialityNotice), 'MCP initialize instructions includes exact confidentialityNotice');
  assert.ok(instructions.includes(c1RightsClause), 'MCP initialize instructions includes C1 rights/licence clause');
  assert.ok(instructions.includes("status === 'published'"));
  assert.ok(instructions.includes('reversible'));
  assert.ok(instructions.includes('TIME_ZONE'));
  assert.ok(instructions.includes('America/Chicago'));
  assert.ok(instructions.includes('not viewer time'));
  assert.ok(instructions.includes('proof of broadcast'));

  const listRes = await h.mcpCall({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { token: key.token });
  assert.equal(listRes.status, 200);
  assertPrivateNoStoreNoValidators(listRes.headers, 'MCP tools/list C1-C3');
  assert.equal(listRes.json.result.tools.length, 1);
  const mcpTool = listRes.json.result.tools[0];
  assert.equal(mcpTool.name, CONTRACT.toolName);
  assert.ok(mcpTool.description.includes(CONTRACT.confidentialityNotice), 'MCP tools/list description includes exact confidentialityNotice');
  assert.ok(mcpTool.description.includes(c1RightsClause), 'MCP tools/list description includes C1 rights/licence clause');
  assert.ok(mcpTool.description.includes("status === 'published'"));
  assert.ok(mcpTool.description.includes('reversible'));
  assert.ok(mcpTool.description.includes('TIME_ZONE'));
  assert.ok(mcpTool.description.includes('America/Chicago'));
  assert.ok(mcpTool.description.includes('not viewer time'));
  assert.ok(mcpTool.description.includes('proof of broadcast'));
  assert.deepEqual(mcpTool.inputSchema, CURRENT_SHOW_INPUT_SCHEMA);
  assert.deepEqual(mcpTool.outputSchema, CURRENT_SHOW_OUTPUT_SCHEMA);
  assert.equal(mcpTool.outputSchema.properties.show.oneOf[0].properties.number.description, c3NumberDesc);
  assert.ok(mcpTool.outputSchema.properties.show.description.includes("status === 'published'"));
  assert.ok(mcpTool.outputSchema.properties.show.description.includes('reversible'));
  assert.ok(mcpTool.outputSchema.properties.show.description.includes('errors rather than null'));
  assert.deepEqual(spec['x-mcp'].tools[0], mcpTool);

  // Protected HTML docs
  const docsRes = await h.req('GET', '/docs', { token: key.token });
  assert.equal(docsRes.status, 200);
  assertPrivateNoStoreNoValidators(docsRes.headers, 'docs');
  assert.match(docsRes.headers.get('content-type'), /^text\/html/);
  assert.match(docsRes.headers.get('content-security-policy'), /default-src 'none'/);
  assert.ok(docsRes.text.includes('Not a public guide'));
  assert.ok(docsRes.text.includes('proof of broadcast'));
  assert.ok(docsRes.text.includes(c1RightsClause), 'HTML docs includes C1 rights/licence clause');
  assert.ok(docsRes.text.includes(CONTRACT.confidentialityNotice), 'HTML docs includes exact confidentialityNotice');
  assert.ok(docsRes.text.includes(c3NumberDesc), 'HTML docs includes exact C3 display number description');
  assert.ok(docsRes.text.includes(c3Auth401Desc), 'HTML docs includes aligned C3 401 wording');
  assert.ok(docsRes.text.includes('TIME_ZONE'));
  assert.ok(docsRes.text.includes('America/Chicago'));
  assert.ok(docsRes.text.includes('not viewer time'));
  assert.ok(docsRes.text.includes('reversible'));
  assert.ok(docsRes.text.includes('get_current_show'));
  assert.ok(docsRes.text.includes('/api/v1/current-show'));
  assert.ok(docsRes.text.includes('/api/mcp'));
  assert.ok(docsRes.text.includes('2026-12-20'));
  assert.ok(docsRes.text.includes('&quot;42&quot;'));
  assert.equal(/<script/i.test(docsRes.text), false, 'no scripts in docs');
  assert.equal(/https?:\/\//i.test(docsRes.text), false, 'no external URLs or inferred hosts in docs');
  assert.equal(/<link\b|<img\b|src=|href=/i.test(docsRes.text), false, 'no external assets in docs');

  // C2 & C3 & Confidentiality sweep across all four surfaces: no "on-air"/"on air", no "database ID", no inferred host/key leaks
  for (const [label, bodyText] of [
    ['OpenAPI', specRes.text],
    ['HTML docs', docsRes.text],
    ['MCP initialize', initRes.text],
    ['MCP tools/list', listRes.text]
  ]) {
    assert.equal(/\bon[- ]air\b/i.test(bodyText), false, `${label} must not imply on-air broadcast`);
    assert.equal(/database id/i.test(bodyText), false, `${label} must not claim not a database ID`);
    for (const forbidden of ['alteredradio.com', 'altered-portal', 'run.app', 'alt_int_']) {
      assert.equal(bodyText.includes(forbidden), false, `${label} must not contain ${forbidden}`);
    }
  }

  // Enabled aliases, trailing slashes, and HEAD/method denials all carry X-Robots-Tag: noindex, nofollow
  for (const aliasPath of ['/api/v1/current-show/', '/API/V1/CURRENT-SHOW', '/api/v1/openapi.json/', '/docs/', '/DOCS']) {
    const r = await h.req('GET', aliasPath, { token: key.token });
    assert.equal(r.status, 200, `${aliasPath} succeeds with auth`);
    assertPrivateNoStoreNoValidators(r.headers, `GET ${aliasPath}`);

    const headDenied = await h.req('HEAD', aliasPath, { token: key.token });
    assert.equal(headDenied.status, 405, `HEAD ${aliasPath} -> 405`);
    assert.equal(headDenied.text, '');
    assertPrivateNoStoreNoValidators(headDenied.headers, `HEAD ${aliasPath}`);
  }
  const mcpSlash = await h.mcpCall({ jsonrpc: '2.0', id: 'slash', method: 'tools/list' }, { token: key.token, urlPath: '/api/mcp/' });
  assert.equal(mcpSlash.status, 200);
  assertPrivateNoStoreNoValidators(mcpSlash.headers, 'POST /api/mcp/');
  const mcpHead = await h.req('HEAD', '/api/mcp', { token: key.token });
  assert.equal(mcpHead.status, 405);
  assert.equal(mcpHead.text, '');
  assertPrivateNoStoreNoValidators(mcpHead.headers, 'HEAD /api/mcp');
});

test('MCP protocol behavior, bounds, Origin validation per transport, rate limits, and unchanged legacy CORS', async () => {
  const h = await createEnabledHarness({ nowMs: Date.parse('2026-12-20T18:00:00Z') });
  const key = await h.provisionKey('ops-proto-1');
  await h.store.putShow(42, { number: 42, title: 'Show 42', air_date: '2026-12-20', status: 'published', breaks: [] });

  // 1) initialize + version negotiation + notifications/initialized -> 202
  const initOk = await h.mcpCall({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'handoff', version: '1.0' } }
  }, { token: key.token });
  assert.equal(initOk.status, 200);
  assert.equal(initOk.headers.get('mcp-protocol-version'), '2025-06-18');
  assert.equal(initOk.json.result.protocolVersion, '2025-06-18');
  assert.deepEqual(initOk.json.result.capabilities, { tools: { listChanged: false } });
  assert.ok(initOk.json.result.instructions.includes('Not a public guide'));

  const initFallback = await h.mcpCall({
    jsonrpc: '2.0',
    id: 2,
    method: 'initialize',
    params: { protocolVersion: '2099-01-01', capabilities: {}, clientInfo: { name: 'future-client' } }
  }, { token: key.token, headers: { 'MCP-Protocol-Version': '2099-01-01' } });
  assert.equal(initFallback.status, 200, 'initialize negotiates version even if client sends newer MCP-Protocol-Version header');
  assert.equal(initFallback.json.result.protocolVersion, '2025-06-18');

  const notif = await h.mcpCall(
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { token: key.token, headers: { 'MCP-Protocol-Version': '2025-06-18' } }
  );
  assert.equal(notif.status, 202);
  assert.equal(notif.text, '');
  assertPrivateNoStoreNoValidators(notif.headers, 'MCP notification 202');

  // Notification with unsupported MCP-Protocol-Version header -> 400
  const badNotifProto = await h.mcpCall(
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { token: key.token, headers: { 'MCP-Protocol-Version': '1999-01-01' } }
  );
  assert.equal(badNotifProto.status, 400);

  // Standard MCP _meta on tools/call params is accepted while arguments stays strictly empty
  const withMeta = await h.mcpCall({
    jsonrpc: '2.0',
    id: 'meta-1',
    method: 'tools/call',
    params: { name: 'get_current_show', arguments: {}, _meta: { progressToken: 1 } }
  }, { token: key.token });
  assert.equal(withMeta.status, 200);
  assert.deepEqual(withMeta.json.result.structuredContent, { show: { number: '42', airDate: '2026-12-20' } });

  // 2) POST-only enforcement on /api/mcp
  for (const m of ['GET', 'DELETE', 'PUT', 'PATCH']) {
    const r = await h.req(m, '/api/mcp', { token: key.token });
    assert.equal(r.status, 405, `${m} /api/mcp must return 405`);
    assert.equal(r.headers.get('allow'), 'POST');
    assertPrivateNoStoreNoValidators(r.headers, `${m} /api/mcp`);
  }

  // 3) Content-Type, Accept, MCP-Protocol-Version, malformed JSON, batch array, unknown method, oversized payload
  const badCt = await h.req('POST', '/api/mcp', {
    token: key.token,
    headers: { 'Content-Type': 'text/plain' },
    rawBody: '{}'
  });
  assert.equal(badCt.status, 415);

  for (const badAcceptVal of ['text/html', 'text/event-stream', 'application/json;q=0, text/html', '*/*;q=0']) {
    const badAccept = await h.mcpCall(
      { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      { token: key.token, headers: { Accept: badAcceptVal } }
    );
    assert.equal(badAccept.status, 406, `Accept: ${badAcceptVal} must return 406`);
  }

  for (const badProto of ['1999-01-01', '', '   ']) {
    const badProtoHeader = await h.mcpCall(
      { jsonrpc: '2.0', id: 4, method: 'tools/list' },
      { token: key.token, headers: { 'MCP-Protocol-Version': badProto } }
    );
    assert.equal(badProtoHeader.status, 400, `MCP-Protocol-Version: "${badProto}" must return 400`);
  }

  const emptyPost = await h.req('POST', '/api/mcp', {
    token: key.token,
    headers: { 'Content-Type': 'application/json' },
    rawBody: ''
  });
  assert.equal(emptyPost.status, 400);
  assert.equal(emptyPost.json.error.code, -32700);

  const badJson = await h.req('POST', '/api/mcp', {
    token: key.token,
    headers: { 'Content-Type': 'application/json' },
    rawBody: '{not-valid-json'
  });
  assert.equal(badJson.status, 400);
  assert.equal(badJson.json.error.code, -32700);

  const batchReq = await h.mcpCall(
    [{ jsonrpc: '2.0', id: 5, method: 'tools/list' }],
    { token: key.token }
  );
  assert.equal(batchReq.status, 400);
  assert.equal(batchReq.json.error.code, -32600);

  const unknownMethod = await h.mcpCall(
    { jsonrpc: '2.0', id: 6, method: 'resources/list' },
    { token: key.token }
  );
  assert.equal(unknownMethod.status, 200);
  assert.equal(unknownMethod.json.error.code, -32601);

  const hugeBody = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list', pad: 'x'.repeat(20 * 1024) });
  const tooLarge = await h.req('POST', '/api/mcp', {
    token: key.token,
    headers: { 'Content-Type': 'application/json' },
    rawBody: hugeBody
  });
  assert.equal(tooLarge.status, 413);
  assertPrivateNoStoreNoValidators(tooLarge.headers, 'MCP 413');

  // Chunked oversized POST (>16 KB without Content-Length) hits streaming byte cap cleanly without crashing
  const chunkedTooLarge = await h.rawHttp({
    method: 'POST',
    path: '/api/mcp',
    headers: {
      Authorization: `Bearer ${key.token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'Transfer-Encoding': 'chunked'
    },
    body: hugeBody
  });
  assert.equal(chunkedTooLarge.status, 413);
  assert.equal(chunkedTooLarge.headers.connection, 'close');
  assert.equal(chunkedTooLarge.headers['cache-control'], 'private, no-store');

  // 4) Origin validation per transport (no widened CORS) vs unchanged legacy CORS
  for (const origin of ['https://evil.example', 'https://www.alteredradio.com', 'null']) {
    for (const urlPath of ['/api/v1/current-show', '/api/v1/openapi.json', '/docs']) {
      const restOrigin = await h.req('GET', urlPath, { token: key.token, headers: { Origin: origin } });
      assert.equal(restOrigin.status, 403, `GET ${urlPath} rejects Origin ${origin}`);
      assertPrivateNoStoreNoValidators(restOrigin.headers, `GET ${urlPath} Origin ${origin}`);

      const optRest = await h.req('OPTIONS', urlPath, { headers: { Origin: origin } });
      assert.equal(optRest.status, 403, `OPTIONS ${urlPath} rejects Origin ${origin}`);
      assertPrivateNoStoreNoValidators(optRest.headers, `OPTIONS ${urlPath} Origin ${origin}`);
    }

    const mcpOrigin = await h.mcpCall(
      { jsonrpc: '2.0', id: 8, method: 'tools/list' },
      { token: key.token, headers: { Origin: origin } }
    );
    assert.equal(mcpOrigin.status, 403, `MCP rejects Origin ${origin}`);
    assertPrivateNoStoreNoValidators(mcpOrigin.headers, `MCP Origin ${origin}`);

    const optOrigin = await h.req('OPTIONS', '/api/mcp', { headers: { Origin: origin } });
    assert.equal(optOrigin.status, 403, `OPTIONS /api/mcp rejects Origin ${origin}`);
    assertPrivateNoStoreNoValidators(optOrigin.headers, `OPTIONS /api/mcp Origin ${origin}`);
  }

  // DNS rebinding attempt (matching spoofed Host + Origin) is still rejected
  const dnsRebind = await h.rawHttp({
    method: 'POST',
    path: '/api/mcp',
    headers: {
      Host: 'rebind.example',
      Origin: 'http://rebind.example',
      Authorization: `Bearer ${key.token}`,
      'Content-Type': 'application/json',
      'Content-Length': '2'
    },
    body: '{}'
  });
  assert.equal(dnsRebind.status, 403);
  assert.equal(dnsRebind.headers['access-control-allow-origin'], undefined);

  // Legacy route CORS & public behavior remain completely unchanged
  const legacyAllowed = await h.req('GET', '/api/current-show', { headers: { Origin: 'https://www.alteredradio.com' } });
  assert.equal(legacyAllowed.status, 200);
  assert.equal(legacyAllowed.headers.get('access-control-allow-origin'), 'https://www.alteredradio.com');
  assert.equal(legacyAllowed.headers.get('cache-control'), 'public, max-age=10');
  assert.equal(legacyAllowed.json.number, 42);

  // 5) Rate limiting on REST, MCP, and docs (isolated from legacy /api/current-show)
  const ipHeaders = { 'X-Forwarded-For': '198.51.100.77' };
  for (let i = 0; i < 60; i++) {
    const r = await h.req('GET', '/api/v1/current-show', { token: key.token, headers: ipHeaders });
    assert.equal(r.status, 200, `REST request ${i + 1} within limit`);
  }
  const overRest = await h.req('GET', '/api/v1/current-show', { token: key.token, headers: ipHeaders });
  assert.equal(overRest.status, 429);
  assertPrivateNoStoreNoValidators(overRest.headers, 'REST 429');

  const mcpIp = { 'X-Forwarded-For': '198.51.100.78' };
  for (let i = 0; i < 60; i++) {
    const r = await h.mcpCall({ jsonrpc: '2.0', id: i, method: 'tools/list' }, { token: key.token, headers: mcpIp });
    assert.equal(r.status, 200, `MCP request ${i + 1} within limit`);
  }
  const overMcp = await h.mcpCall({ jsonrpc: '2.0', id: 99, method: 'tools/list' }, { token: key.token, headers: mcpIp });
  assert.equal(overMcp.status, 429);
  assertPrivateNoStoreNoValidators(overMcp.headers, 'MCP 429');

  const docsIp = { 'X-Forwarded-For': '198.51.100.79' };
  for (let i = 0; i < 60; i++) {
    const r = await h.req('GET', '/docs', { token: key.token, headers: docsIp });
    assert.equal(r.status, 200, `Docs request ${i + 1} within limit`);
  }
  const overDocs = await h.req('GET', '/docs', { token: key.token, headers: docsIp });
  assert.equal(overDocs.status, 429);
  assertPrivateNoStoreNoValidators(overDocs.headers, 'Docs 429');

  // Legacy endpoint is unaffected by the internal limiters, and /api/shows on_air shares the rollover rule
  const legacyStillOk = await h.req('GET', '/api/current-show', { headers: ipHeaders });
  assert.equal(legacyStillOk.status, 200);

  const boot = await h.req('POST', '/api/admin/bootstrap', {
    body: { email: 'team-roll@example.com', password: 'password123', key: 'test-setup-key' }
  });
  assert.equal(boot.status, 200);
  await h.store.putShow(43, { number: 43, title: 'Next', air_date: '2026-12-27', status: 'published', breaks: [] });
  const showsBefore = await h.req('GET', '/api/shows', { token: boot.json.token });
  assert.equal(showsBefore.json.on_air, 42);
  h.setNow('2026-12-27T06:00:01Z');
  const showsAfter = await h.req('GET', '/api/shows', { token: boot.json.token });
  assert.equal(showsAfter.json.on_air, 43);
});

test('dormancy by default: real production boot defaults fail closed with 404, X-Robots-Tag, no challenge/branding/reads, and unchanged legacy routes', async () => {
  // Exact production default (enableInternalCurrentShowApi omitted, matching src/index.js)
  // plus non-boolean truthy opt-in values that must also remain fail-closed off.
  const dormantModes = [
    ['omitted (production default)', {}],
    ['false', { enableInternalCurrentShowApi: false }],
    ['string "true"', { enableInternalCurrentShowApi: 'true' }],
    ['number 1', { enableInternalCurrentShowApi: 1 }],
    ['object {}', { enableInternalCurrentShowApi: {} }]
  ];
  for (const [modeLabel, optOverride] of dormantModes) {
    const h = await createTestHarness({
      nowMs: Date.parse('2026-12-20T18:00:00Z'),
      ...optOverride
    });
    const key = await h.provisionKey('ops-dormant-1');
    await h.store.putShow(42, { number: 42, title: 'Show 42', air_date: '2026-12-20', status: 'published', breaks: [] });

    let listShowsCalls = 0;
    let getKeyCalls = 0;
    const origListShows = h.store.listShows.bind(h.store);
    const origGetMachineKey = h.store.getMachineKey.bind(h.store);
    h.store.listShows = async () => { listShowsCalls++; return origListShows(); };
    h.store.getMachineKey = async (id) => { getKeyCalls++; return origGetMachineKey(id); };

    const dormantTargets = [
      ['GET', '/api/v1/current-show'],
      ['GET', '/api/v1/current-show/'],
      ['GET', '/API/V1/CURRENT-SHOW'],
      ['GET', '/api/v1/current-show?date=2026-12-20'],
      ['GET', '/api/v1/current-show/42'],
      ['HEAD', '/api/v1/current-show'],
      ['OPTIONS', '/api/v1/current-show'],
      ['POST', '/api/v1/current-show'],
      ['GET', '/api/v1/openapi.json'],
      ['GET', '/api/v1/openapi.json/'],
      ['HEAD', '/api/v1/openapi.json'],
      ['OPTIONS', '/api/v1/openapi.json'],
      ['POST', '/api/mcp'],
      ['POST', '/api/mcp/'],
      ['POST', '/API/MCP'],
      ['GET', '/api/mcp'],
      ['DELETE', '/api/mcp'],
      ['HEAD', '/api/mcp'],
      ['OPTIONS', '/api/mcp'],
      ['GET', '/docs'],
      ['GET', '/docs/'],
      ['GET', '/DOCS/'],
      ['HEAD', '/docs'],
      ['OPTIONS', '/docs']
    ];

    for (const [method, urlPath] of dormantTargets) {
      const body = method === 'POST'
        ? { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test' } } }
        : undefined;
      for (const reqOpts of [
        { token: key.token, headers: { Origin: 'https://www.alteredradio.com' }, body },
        { body }
      ]) {
        const r = await h.req(method, urlPath, reqOpts);
        assert.equal(r.status, 404, `mode=${modeLabel} ${method} ${urlPath} must return 404`);
        assertPrivateNoStoreNoValidators(r.headers, `dormant mode=${modeLabel} ${method} ${urlPath}`);
        assert.equal(r.headers.get('www-authenticate'), null, 'no auth challenge when dormant');
        assert.equal(r.headers.get('allow'), null, 'no Allow header when dormant');
        assert.equal(r.headers.get('mcp-protocol-version'), null, 'no MCP header when dormant');
        assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
        if (method === 'HEAD') {
          assert.equal(r.text, '', 'HEAD returns empty body');
        } else {
          assert.deepEqual(r.json, { error: 'Not found.' }, 'generic 404 payload with no branding');
          for (const forbidden of ['Altered', 'current_show', 'mcp', 'openapi', 'docs', '2026-12-20', '42']) {
            assert.equal(r.text.toLowerCase().includes(forbidden.toLowerCase()), false, `dormant body leaks no ${forbidden}`);
          }
        }
      }
    }

    assert.equal(listShowsCalls, 0, `mode=${modeLabel} must perform zero show store reads`);
    assert.equal(getKeyCalls, 0, `mode=${modeLabel} must perform zero machine key store reads`);

    // Unrelated legacy routes remain completely unchanged
    const health = await h.req('GET', '/api/health', { headers: { Origin: 'https://www.alteredradio.com' } });
    assert.equal(health.status, 200);
    assert.equal(health.text, 'ok');
    assert.equal(health.headers.get('access-control-allow-origin'), 'https://www.alteredradio.com');
    assert.equal(health.headers.get('x-robots-tag'), null, 'unrelated legacy route gets no X-Robots-Tag');

    const legacyCur = await h.req('GET', '/api/current-show', { headers: { Origin: 'https://www.alteredradio.com' } });
    assert.equal(legacyCur.status, 200);
    assert.equal(legacyCur.headers.get('cache-control'), 'public, max-age=10');
    assert.equal(legacyCur.headers.get('access-control-allow-origin'), 'https://www.alteredradio.com');
    assert.equal(legacyCur.headers.get('x-robots-tag'), null);
    assert.equal(legacyCur.json.number, 42);

    const legacyOpt = await h.req('OPTIONS', '/api/current-show', { headers: { Origin: 'https://www.alteredradio.com' } });
    assert.equal(legacyOpt.status, 204);
    assert.equal(legacyOpt.headers.get('access-control-allow-origin'), 'https://www.alteredradio.com');
  }
});
