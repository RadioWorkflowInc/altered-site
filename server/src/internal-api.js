import express from 'express';
import { config } from './config.js';
import { lookupCurrentShow } from './current-show.js';
import {
  CONTRACT,
  buildCurrentShowPayload,
  buildErrorEnvelope,
  buildOpenApiSpec,
  getSanitizedError,
  renderProtectedDocsHtml
} from './current-show-contract.js';
import { CURRENT_SHOW_READ_SCOPE, authenticateMachineRequest } from './machine-auth.js';
import {
  acceptsJson,
  handleMcpPayload,
  isJsonContentType,
  jsonRpcError
} from './mcp.js';

const MCP_MAX_BODY_BYTES = 16 * 1024;
const DOCS_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const ROBOTS_HEADER = 'noindex, nofollow';
const DORMANT_INTERNAL_PATH_RE = /^\/(?:api\/v1\/(?:current-show|openapi\.json)|api\/mcp|docs)(?:\/|$)/i;
const DORMANT_NOT_FOUND_BODY = Buffer.from(JSON.stringify({ error: 'Not found.' }), 'utf8');

function applyPrivateHeaders(res) {
  res.removeHeader('ETag');
  res.removeHeader('Last-Modified');
  res.removeHeader('Access-Control-Allow-Origin');
  res.removeHeader('Access-Control-Allow-Headers');
  res.removeHeader('Access-Control-Allow-Methods');
  res.removeHeader('Access-Control-Max-Age');
  res.setHeader('X-Robots-Tag', ROBOTS_HEADER);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Vary', 'Authorization, Origin');
}

// Writes JSON directly via .end() so Express never attaches ETag or converts responses to 304.
function sendPrivateJson(res, status, payload, extraHeaders) {
  applyPrivateHeaders(res);
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
  }
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.status(status);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', String(body.length));
  if (res.req && res.req.method === 'HEAD') return res.end();
  res.end(body);
}

function sendPrivateHtml(res, status, html) {
  applyPrivateHeaders(res);
  res.setHeader('Content-Security-Policy', DOCS_CSP);
  const body = Buffer.from(html, 'utf8');
  res.status(status);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Content-Length', String(body.length));
  if (res.req && res.req.method === 'HEAD') return res.end();
  res.end(body);
}

// Dormant (fail-closed) guard for the four internal routes when not explicitly enabled in-process.
// Returns generic 404 with X-Robots-Tag and private no-store, no auth challenge, no branding,
// no CORS widening, and zero store reads.
export function mountDormantInternalApiGuard(app) {
  app.use((req, res, next) => {
    if (!DORMANT_INTERNAL_PATH_RE.test(req.path)) return next();
    res.removeHeader('ETag');
    res.removeHeader('Last-Modified');
    res.removeHeader('WWW-Authenticate');
    res.removeHeader('Access-Control-Allow-Origin');
    res.removeHeader('Access-Control-Allow-Headers');
    res.removeHeader('Access-Control-Allow-Methods');
    res.removeHeader('Access-Control-Max-Age');
    res.setHeader('X-Robots-Tag', ROBOTS_HEADER);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (hasRequestBodyHeaders(req)) {
      req.pause();
      req.on('error', () => {});
      res.setHeader('Connection', 'close');
    }
    res.status(404);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Length', String(DORMANT_NOT_FOUND_BODY.length));
    if (req.method === 'HEAD') return res.end();
    res.end(DORMANT_NOT_FOUND_BODY);
  });
}

function sendPrivateEmpty(res, status, extraHeaders) {
  applyPrivateHeaders(res);
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
  }
  res.status(status).end();
}

function sendSanitizedError(res, code, { message, headers } = {}) {
  const def = getSanitizedError(code);
  const extra = { ...(headers || {}) };
  if (def.status === 401 && !extra['WWW-Authenticate']) {
    extra['WWW-Authenticate'] = 'Bearer realm="altered-internal"';
  }
  sendPrivateJson(res, def.status, buildErrorEnvelope(code, message), extra);
}

function hasQueryString(req) {
  return (typeof req.originalUrl === 'string' && req.originalUrl.includes('?')) || Object.keys(req.query || {}).length > 0;
}

const DIGITS_RE = /^\d+$/;

function parseContentLength(headerValue) {
  if (headerValue === undefined) return { present: false, valid: true, value: 0 };
  const raw = String(headerValue).trim();
  if (!DIGITS_RE.test(raw)) return { present: true, valid: false, value: NaN };
  const num = Number(raw);
  if (!Number.isSafeInteger(num)) return { present: true, valid: false, value: NaN };
  return { present: true, valid: true, value: num };
}

function hasRequestBodyHeaders(req) {
  const cl = parseContentLength(req.headers['content-length']);
  if (cl.present && (!cl.valid || cl.value !== 0)) return true;
  if (req.headers['transfer-encoding'] !== undefined) return true;
  return false;
}

function rejectUnreadBody(req, res, code, message) {
  req.pause();
  req.on('error', () => {});
  return sendSanitizedError(res, code, { message, headers: { Connection: 'close' } });
}

// Per-transport Origin validation:
// These endpoints are private server-to-server interfaces (no browser origins authorized, no CORS widening).
// Absent Origin is permitted for non-browser machine clients; any present Origin is rejected with 403.
function rejectBrowserOrigin(req, res, next) {
  if (req.headers.origin !== undefined) {
    return sendSanitizedError(res, 'origin_not_allowed');
  }
  next();
}

function makePrivateRateLimiter(limiterFn, clock) {
  const lim = limiterFn(60, 60 * 1000, { now: clock });
  return (req, res, next) => {
    if (!lim.take(lim.key(req))) {
      return sendSanitizedError(res, 'rate_limited');
    }
    next();
  };
}

function readBoundedJsonBody(maxBytes) {
  return (req, res, next) => {
    if (req.destroyed || req.aborted) return;

    const cl = parseContentLength(req.headers['content-length']);
    if (cl.present && !cl.valid) {
      return rejectUnreadBody(req, res, 'invalid_request', 'Invalid Content-Length header.');
    }
    if (cl.present && cl.value > maxBytes) {
      return rejectUnreadBody(req, res, 'payload_too_large');
    }

    let size = 0;
    let settled = false;
    const chunks = [];

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAbort);
      req.off('close', onClose);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
    };

    const onClose = () => {
      if (settled || req.complete) return;
      settled = true;
      cleanup();
    };

    const onError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      req.on('error', () => {});
      if (!res.headersSent) {
        sendSanitizedError(res, 'invalid_request', {
          message: 'Malformed request body stream.',
          headers: { Connection: 'close' }
        });
      }
    };

    const onData = (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        settled = true;
        cleanup();
        rejectUnreadBody(req, res, 'payload_too_large');
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        return sendPrivateJson(res, 400, jsonRpcError(null, -32700, 'Parse error: empty request body.'));
      }
      try {
        req.body = JSON.parse(raw);
      } catch {
        return sendPrivateJson(res, 400, jsonRpcError(null, -32700, 'Parse error: malformed JSON.'));
      }
      next();
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAbort);
    req.on('close', onClose);
  };
}

export function createInternalApi({ store, clock = Date.now, timeZone, limiter }) {
  const getTimeZone = () => (typeof timeZone === 'function' ? timeZone() : (timeZone || config.timeZone));
  const rateLimitRest = makePrivateRateLimiter(limiter, clock);
  const rateLimitMcp = makePrivateRateLimiter(limiter, clock);
  const rateLimitDocs = makePrivateRateLimiter(limiter, clock);

  const requireMachineAuth = (req, res, next) => {
    Promise.resolve(
      authenticateMachineRequest(req, { store, requiredScope: CURRENT_SHOW_READ_SCOPE, clock })
    ).then((result) => {
      if (!result.ok) {
        return sendSanitizedError(res, result.code);
      }
      req.machinePrincipal = result.principal;
      next();
    }).catch(() => {
      sendSanitizedError(res, 'auth_unavailable');
    });
  };

  // ---- /api/v1 router (current-show + openapi.json) ----
  const v1Router = express.Router();
  v1Router.use((req, res, next) => {
    applyPrivateHeaders(res);
    next();
  });
  v1Router.use(rateLimitRest);
  v1Router.use(rejectBrowserOrigin);
  v1Router.use(requireMachineAuth);

  v1Router.all('/current-show', (req, res, next) => {
    if (req.method !== 'GET') {
      return sendSanitizedError(res, 'method_not_allowed', { headers: { Allow: 'GET' } });
    }
    if (hasQueryString(req)) {
      return sendSanitizedError(res, 'invalid_request', { message: 'Query parameters are not allowed.' });
    }
    if (hasRequestBodyHeaders(req)) {
      return rejectUnreadBody(req, res, 'invalid_request', 'Request body is not allowed.');
    }
    Promise.resolve(lookupCurrentShow({ store, clock, timeZone: getTimeZone() }))
      .then((result) => {
        if (!result.ok) {
          return sendSanitizedError(res, result.code);
        }
        let payload;
        try {
          payload = buildCurrentShowPayload(result.show);
        } catch {
          return sendSanitizedError(res, 'incomplete_show_source');
        }
        sendPrivateJson(res, 200, payload);
      })
      .catch(next);
  });

  v1Router.all('/openapi.json', (req, res) => {
    if (req.method !== 'GET') {
      return sendSanitizedError(res, 'method_not_allowed', { headers: { Allow: 'GET' } });
    }
    if (hasQueryString(req)) {
      return sendSanitizedError(res, 'invalid_request', { message: 'Query parameters are not allowed.' });
    }
    if (hasRequestBodyHeaders(req)) {
      return rejectUnreadBody(req, res, 'invalid_request', 'Request body is not allowed.');
    }
    sendPrivateJson(res, 200, buildOpenApiSpec());
  });

  v1Router.use((req, res) => sendSanitizedError(res, 'not_found'));
  // eslint-disable-next-line no-unused-vars
  v1Router.use((err, req, res, next) => {
    console.error(JSON.stringify({ msg: 'internal api error', path: req.path }));
    if (!res.headersSent) sendSanitizedError(res, 'internal_error');
  });

  // ---- /api/mcp router (stateless Streamable HTTP JSON MCP) ----
  const mcpRouter = express.Router();
  mcpRouter.use((req, res, next) => {
    applyPrivateHeaders(res);
    next();
  });
  mcpRouter.use(rateLimitMcp);
  mcpRouter.use(rejectBrowserOrigin);
  mcpRouter.use(requireMachineAuth);

  mcpRouter.all('/', (req, res, next) => {
    if (req.method !== 'POST') {
      return sendSanitizedError(res, 'method_not_allowed', { headers: { Allow: 'POST' } });
    }
    if (hasQueryString(req)) {
      return sendSanitizedError(res, 'invalid_request', { message: 'Query parameters are not allowed.' });
    }
    if (!isJsonContentType(req.headers['content-type'])) {
      return sendSanitizedError(res, 'unsupported_media_type');
    }
    if (!acceptsJson(req.headers.accept)) {
      return sendSanitizedError(res, 'not_acceptable');
    }
    next();
  }, readBoundedJsonBody(MCP_MAX_BODY_BYTES), (req, res, next) => {
    Promise.resolve(
      handleMcpPayload(req.body, {
        store,
        clock,
        timeZone: getTimeZone(),
        headerProtocolVersion: req.headers['mcp-protocol-version']
      })
    ).then((outcome) => {
      const headers = outcome.protocolVersion ? { 'MCP-Protocol-Version': outcome.protocolVersion } : undefined;
      if (outcome.status === 202 && outcome.body === null) {
        return sendPrivateEmpty(res, 202, headers);
      }
      sendPrivateJson(res, outcome.status, outcome.body, headers);
    }).catch(next);
  });

  mcpRouter.use((req, res) => sendSanitizedError(res, 'not_found'));
  // eslint-disable-next-line no-unused-vars
  mcpRouter.use((err, req, res, next) => {
    console.error(JSON.stringify({ msg: 'internal mcp error', path: req.path }));
    if (!res.headersSent) sendSanitizedError(res, 'internal_error');
  });

  // ---- /docs router (protected self-contained HTML docs) ----
  const docsRouter = express.Router();
  docsRouter.use((req, res, next) => {
    applyPrivateHeaders(res);
    next();
  });
  docsRouter.use(rateLimitDocs);
  docsRouter.use(rejectBrowserOrigin);
  docsRouter.use(requireMachineAuth);

  docsRouter.all('/', (req, res) => {
    if (req.method !== 'GET') {
      return sendSanitizedError(res, 'method_not_allowed', { headers: { Allow: 'GET' } });
    }
    if (hasQueryString(req)) {
      return sendSanitizedError(res, 'invalid_request', { message: 'Query parameters are not allowed.' });
    }
    if (hasRequestBodyHeaders(req)) {
      return rejectUnreadBody(req, res, 'invalid_request', 'Request body is not allowed.');
    }
    sendPrivateHtml(res, 200, renderProtectedDocsHtml());
  });

  docsRouter.use((req, res) => sendSanitizedError(res, 'not_found'));
  // eslint-disable-next-line no-unused-vars
  docsRouter.use((err, req, res, next) => {
    console.error(JSON.stringify({ msg: 'internal docs error', path: req.path }));
    if (!res.headersSent) sendSanitizedError(res, 'internal_error');
  });

  return {
    mount(app) {
      app.use('/api/v1', v1Router);
      app.use(CONTRACT.mcpPath, mcpRouter);
      app.use(CONTRACT.docsPath, docsRouter);
    }
  };
}
