import { isStrictCalendarDate } from './current-show.js';
import { CURRENT_SHOW_READ_SCOPE } from './machine-auth.js';

export const CONTRACT = Object.freeze({
  apiVersion: '1.0.0',
  title: 'Altered Internal Current-Show Lookup',
  requiredScope: CURRENT_SHOW_READ_SCOPE,
  restPath: '/api/v1/current-show',
  mcpPath: '/api/mcp',
  openApiPath: '/api/v1/openapi.json',
  docsPath: '/docs',
  toolName: 'get_current_show',
  toolTitle: 'Get Current Show',
  displayNumberDescription:
    'Display edition number as a string (schedule label only; not a station, asset, or download entitlement identifier).',
  unauthorized401Description:
    'Missing, invalid, unapproved, expired, or revoked machine key.',
  toolDescription:
    "Look up the latest eligible portal edition with status === 'published' (a reversible portal admin designation) and a guide calendar air date on or before today in the server TIME_ZONE (default America/Chicago; guide date, not viewer time). Returns only the display edition number (schedule label only; not a station, asset, or download entitlement identifier) and guide calendar date, accepts no parameters, and returns {\"show\":null} when no eligible published edition exists (distinct from ambiguous-tie, incomplete-source, or availability errors).",
  caveat:
    "Private internal schedule-only lookup for authorized Altered programming operators to compare a handoff sheet against the latest eligible portal edition (status === 'published', a reversible portal admin designation, with guide calendar air date on or before today in server TIME_ZONE, default America/Chicago; guide date, not viewer time). Not a public guide, station entitlement, download permission, or proof of broadcast. Confers no rights or licence to Program content or station access; do not republish, redistribute externally, or use outside internal handoff verification.",
  confidentialityNotice:
    'Confidential internal interface. Do not publish externally or infer a public host from marketing domains or service labels.',
  examples: Object.freeze({
    positive: Object.freeze({ show: Object.freeze({ number: '42', airDate: '2026-12-20' }) }),
    empty: Object.freeze({ show: null })
  })
});

export const CURRENT_SHOW_INPUT_SCHEMA = Object.freeze({
  type: 'object',
  properties: {},
  additionalProperties: false
});

export const CURRENT_SHOW_ITEM_SCHEMA = Object.freeze({
  type: 'object',
  required: ['number', 'airDate'],
  additionalProperties: false,
  properties: {
    number: {
      type: 'string',
      pattern: '^[1-9][0-9]*$',
      description: CONTRACT.displayNumberDescription
    },
    airDate: {
      type: 'string',
      format: 'date',
      pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$',
      description: 'Guide calendar air date in YYYY-MM-DD format evaluated against the server TIME_ZONE (default America/Chicago), not viewer time, with no client timezone shift.'
    }
  }
});

export const CURRENT_SHOW_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  required: ['show'],
  additionalProperties: false,
  properties: {
    show: {
      oneOf: [
        CURRENT_SHOW_ITEM_SCHEMA,
        { type: 'null' }
      ],
      description: "Latest eligible portal edition with status === 'published' (a reversible portal admin designation) and guide calendar air date on or before today in server TIME_ZONE (default America/Chicago; guide date, not viewer time), or null when no eligible published edition exists (ambiguous-tie, incomplete-source, and store failures return errors rather than null)."
    }
  }
});

export const ERROR_RESPONSE_SCHEMA = Object.freeze({
  type: 'object',
  required: ['error'],
  additionalProperties: false,
  properties: {
    error: {
      type: 'object',
      required: ['code', 'message'],
      additionalProperties: false,
      properties: {
        code: { type: 'string' },
        message: { type: 'string' }
      }
    }
  }
});

export const SANITIZED_ERRORS = Object.freeze({
  unauthorized: Object.freeze({ status: 401, code: 'unauthorized', message: 'Authentication required.' }),
  insufficient_scope: Object.freeze({ status: 403, code: 'insufficient_scope', message: 'Missing required scope.' }),
  origin_not_allowed: Object.freeze({ status: 403, code: 'origin_not_allowed', message: 'Origin is not allowed.' }),
  invalid_request: Object.freeze({ status: 400, code: 'invalid_request', message: 'Request parameters or body are not allowed.' }),
  invalid_protocol_version: Object.freeze({ status: 400, code: 'invalid_protocol_version', message: 'Unsupported MCP-Protocol-Version header.' }),
  not_found: Object.freeze({ status: 404, code: 'not_found', message: 'Not found.' }),
  method_not_allowed: Object.freeze({ status: 405, code: 'method_not_allowed', message: 'Method not allowed.' }),
  not_acceptable: Object.freeze({ status: 406, code: 'not_acceptable', message: 'Accept header must allow application/json.' }),
  payload_too_large: Object.freeze({ status: 413, code: 'payload_too_large', message: 'Request payload exceeds size limit.' }),
  unsupported_media_type: Object.freeze({ status: 415, code: 'unsupported_media_type', message: 'Content-Type must be application/json.' }),
  rate_limited: Object.freeze({ status: 429, code: 'rate_limited', message: 'Too many requests. Try again later.' }),
  ambiguous_current_show: Object.freeze({ status: 500, code: 'ambiguous_current_show', message: 'Current show could not be determined unambiguously.' }),
  incomplete_show_source: Object.freeze({ status: 500, code: 'incomplete_show_source', message: 'Current show source data is incomplete.' }),
  source_unavailable: Object.freeze({ status: 503, code: 'source_unavailable', message: 'Current show lookup is temporarily unavailable.' }),
  auth_unavailable: Object.freeze({ status: 503, code: 'auth_unavailable', message: 'Authentication service is temporarily unavailable.' }),
  internal_error: Object.freeze({ status: 500, code: 'internal_error', message: 'Internal server error.' })
});

export function getSanitizedError(code) {
  return Object.hasOwn(SANITIZED_ERRORS, code) ? SANITIZED_ERRORS[code] : SANITIZED_ERRORS.internal_error;
}

export function buildErrorEnvelope(code, messageOverride) {
  const def = getSanitizedError(code);
  return {
    error: {
      code: def.code,
      message: typeof messageOverride === 'string' && messageOverride ? messageOverride : def.message
    }
  };
}

// Exact allowlist serializer shared by REST and MCP structuredContent/content.
export function buildCurrentShowPayload(show) {
  if (show === null) {
    return { show: null };
  }
  if (
    !show ||
    typeof show !== 'object' ||
    typeof show.number !== 'string' ||
    !/^[1-9][0-9]*$/.test(show.number) ||
    !isStrictCalendarDate(show.airDate)
  ) {
    throw new Error('Invalid current show payload');
  }
  return {
    show: {
      number: show.number,
      airDate: show.airDate
    }
  };
}

export function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// Strict validator driven by CURRENT_SHOW_INPUT_SCHEMA (zero parameters, reject all overrides).
export function validateGetCurrentShowArguments(args) {
  if (args === undefined) return { ok: true };
  if (!isPlainObject(args)) {
    return { ok: false, message: 'Tool get_current_show arguments must be an empty object.' };
  }
  if (Object.getOwnPropertyNames(args).length > 0 || Object.getOwnPropertySymbols(args).length > 0) {
    return { ok: false, message: 'Tool get_current_show accepts no arguments.' };
  }
  return { ok: true };
}

export function buildMcpToolDefinition() {
  return {
    name: CONTRACT.toolName,
    title: CONTRACT.toolTitle,
    description: `${CONTRACT.toolDescription} ${CONTRACT.caveat} ${CONTRACT.confidentialityNotice}`,
    inputSchema: structuredClone(CURRENT_SHOW_INPUT_SCHEMA),
    outputSchema: structuredClone(CURRENT_SHOW_OUTPUT_SCHEMA),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  };
}

// OpenAPI 3.1 document generated from the single contract.
// Deliberately omits `servers` so no host/origin is inferred from CNAME or service label.
export function buildOpenApiSpec() {
  const privateHeadersSpec = () => ({
    'Cache-Control': {
      schema: { type: 'string', enum: ['private, no-store'] }
    },
    'X-Robots-Tag': {
      schema: { type: 'string', enum: ['noindex, nofollow'] }
    }
  });

  const errorResponse = (description, code) => ({
    description,
    headers: privateHeadersSpec(),
    content: {
      'application/json': {
        schema: { $ref: '#/components/schemas/ErrorResponse' },
        example: buildErrorEnvelope(code)
      }
    }
  });

  return {
    openapi: '3.1.0',
    info: {
      title: CONTRACT.title,
      version: CONTRACT.apiVersion,
      description: `${CONTRACT.caveat} ${CONTRACT.confidentialityNotice}`
    },
    security: [{ alteredBearerAuth: [] }],
    paths: {
      [CONTRACT.restPath]: {
        get: {
          operationId: CONTRACT.toolName,
          summary: 'Look up the latest eligible published Altered portal edition',
          description: `${CONTRACT.toolDescription} ${CONTRACT.caveat} ${CONTRACT.confidentialityNotice}`,
          parameters: [],
          responses: {
            '200': {
              description: "Fresh lookup of the latest eligible portal edition with status === 'published' (a reversible portal admin designation) and guide calendar air date on or before today in server TIME_ZONE (default America/Chicago; guide date, not viewer time), or {\"show\":null} when no eligible published edition exists. Ambiguous same-date ties, incomplete source rows, and store failures return errors rather than null.",
              headers: privateHeadersSpec(),
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/CurrentShowResponse' },
                  examples: {
                    currentEdition: {
                      summary: 'Synthetic latest eligible published edition',
                      value: structuredClone(CONTRACT.examples.positive)
                    },
                    noCurrentEdition: {
                      summary: 'No eligible published edition (valid empty lookup)',
                      value: structuredClone(CONTRACT.examples.empty)
                    }
                  }
                }
              }
            },
            '400': errorResponse('Rejected selector, query parameter, or request body.', 'invalid_request'),
            '401': errorResponse(CONTRACT.unauthorized401Description, 'unauthorized'),
            '403': errorResponse('Valid machine key lacking current_show:read scope, or disallowed Origin.', 'insufficient_scope'),
            '405': errorResponse('Only GET is allowed.', 'method_not_allowed'),
            '429': errorResponse('Rate limit exceeded.', 'rate_limited'),
            '500': errorResponse('Ambiguous same-date tie or incomplete show source.', 'ambiguous_current_show'),
            '503': errorResponse('Show or authentication store unavailable.', 'source_unavailable')
          }
        }
      },
      [CONTRACT.openApiPath]: {
        get: {
          operationId: 'get_openapi_spec',
          summary: 'Protected OpenAPI specification for the internal current-show lookup',
          parameters: [],
          responses: {
            '200': {
              description: 'OpenAPI 3.1 JSON document.',
              headers: privateHeadersSpec(),
              content: {
                'application/json': {
                  schema: { type: 'object' }
                }
              }
            },
            '400': errorResponse('Query parameters or request body are not allowed.', 'invalid_request'),
            '401': errorResponse(CONTRACT.unauthorized401Description, 'unauthorized'),
            '403': errorResponse('Valid machine key lacking current_show:read scope, or disallowed Origin.', 'insufficient_scope'),
            '405': errorResponse('Only GET is allowed.', 'method_not_allowed'),
            '429': errorResponse('Rate limit exceeded.', 'rate_limited'),
            '503': errorResponse('Authentication store unavailable.', 'auth_unavailable')
          }
        }
      },
      [CONTRACT.docsPath]: {
        get: {
          operationId: 'get_internal_docs',
          summary: 'Protected self-contained HTML documentation for the internal current-show lookup',
          parameters: [],
          responses: {
            '200': {
              description: 'Self-contained HTML documentation (no external assets).',
              headers: privateHeadersSpec(),
              content: {
                'text/html': {
                  schema: { type: 'string' }
                }
              }
            },
            '400': errorResponse('Query parameters or request body are not allowed.', 'invalid_request'),
            '401': errorResponse(CONTRACT.unauthorized401Description, 'unauthorized'),
            '403': errorResponse('Valid machine key lacking current_show:read scope, or disallowed Origin.', 'insufficient_scope'),
            '405': errorResponse('Only GET is allowed.', 'method_not_allowed'),
            '429': errorResponse('Rate limit exceeded.', 'rate_limited'),
            '503': errorResponse('Authentication store unavailable.', 'auth_unavailable')
          }
        }
      }
    },
    components: {
      securitySchemes: {
        alteredBearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'Altered Internal API Key',
          description: `Revocable Altered-only internal integration bearer machine key with explicit ${CONTRACT.requiredScope} scope. ${CONTRACT.unauthorized401Description} Valid keys lacking ${CONTRACT.requiredScope} return 403. Portal cookies, FTP credentials, and staff sessions are not accepted.`
        }
      },
      schemas: {
        CurrentShow: structuredClone(CURRENT_SHOW_ITEM_SCHEMA),
        CurrentShowResponse: structuredClone(CURRENT_SHOW_OUTPUT_SCHEMA),
        ErrorResponse: structuredClone(ERROR_RESPONSE_SCHEMA)
      }
    },
    'x-mcp': {
      transport: 'streamable-http-stateless-json',
      endpoint: CONTRACT.mcpPath,
      method: 'POST',
      auth: `Bearer token (${CONTRACT.requiredScope} required on all methods including initialize)`,
      tools: [buildMcpToolDefinition()]
    }
  };
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Self-contained protected HTML documentation rendered directly from the single contract.
// Zero external scripts, stylesheets, fonts, images, or inferred API host.
export function renderProtectedDocsHtml() {
  const tool = buildMcpToolDefinition();
  const positiveJson = JSON.stringify(CONTRACT.examples.positive, null, 2);
  const emptyJson = JSON.stringify(CONTRACT.examples.empty, null, 2);
  const mcpCallReq = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: CONTRACT.toolName, arguments: {} }
  }, null, 2);
  const mcpCallRes = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    result: {
      content: [{ type: 'text', text: JSON.stringify(CONTRACT.examples.positive) }],
      structuredContent: CONTRACT.examples.positive,
      isError: false
    }
  }, null, 2);
  const outputSchemaJson = JSON.stringify(CURRENT_SHOW_OUTPUT_SCHEMA, null, 2);
  const inputSchemaJson = JSON.stringify(CURRENT_SHOW_INPUT_SCHEMA, null, 2);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(CONTRACT.title)}</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; max-width: 860px; margin: 2rem auto; padding: 0 1rem; color: #1a1d24; line-height: 1.5; background: #fff; }
  h1, h2, h3 { line-height: 1.25; }
  .banner { border-left: 4px solid #8a4b08; background: #fff8eb; padding: 0.75rem 1rem; margin: 1rem 0; }
  pre { background: #f4f6f9; padding: 0.85rem 1rem; overflow-x: auto; border-radius: 4px; font-size: 0.9rem; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  table { border-collapse: collapse; width: 100%; margin: 1rem 0; }
  th, td { border: 1px solid #d7dce5; text-align: left; padding: 0.5rem 0.65rem; }
  th { background: #f4f6f9; }
</style>
</head>
<body>
  <h1>${escapeHtml(CONTRACT.title)} (v${escapeHtml(CONTRACT.apiVersion)})</h1>
  <div class="banner">
    <strong>Schedule-Only Caveat:</strong> ${escapeHtml(CONTRACT.caveat)}<br>
    <strong>Confidentiality:</strong> ${escapeHtml(CONTRACT.confidentialityNotice)}
  </div>

  <h2>Authentication &amp; Isolation</h2>
  <ul>
    <li>Header: <code>Authorization: Bearer &lt;ALTERED_INTERNAL_API_KEY&gt;</code></li>
    <li>Required explicit scope: <code>${escapeHtml(CONTRACT.requiredScope)}</code></li>
    <li>Applies to all internal endpoints: <code>GET ${escapeHtml(CONTRACT.restPath)}</code>, <code>POST ${escapeHtml(CONTRACT.mcpPath)}</code> (including <code>initialize</code>), <code>GET ${escapeHtml(CONTRACT.openApiPath)}</code>, and <code>GET ${escapeHtml(CONTRACT.docsPath)}</code>.</li>
    <li>${escapeHtml(CONTRACT.unauthorized401Description)} HTTP <code>401</code>. Valid machine key lacking <code>${escapeHtml(CONTRACT.requiredScope)}</code> scope or disallowed Origin: HTTP <code>403</code>.</li>
    <li>Portal cookies, station/staff sessions, and FTP credentials are not accepted.</li>
    <li>Responses are always fresh with <code>Cache-Control: private, no-store</code>, <code>X-Robots-Tag: noindex, nofollow</code>, and no ETag/304 validators.</li>
  </ul>

  <h2>REST Endpoint</h2>
  <p><code>GET ${escapeHtml(CONTRACT.restPath)}</code> — accepts no query parameters, path selectors, or request body. Selects the latest eligible portal edition with <code>status === 'published'</code> (a reversible portal admin designation) whose guide calendar air date is on or before today in server <code>TIME_ZONE</code> (default <code>America/Chicago</code>; guide date, not viewer time).</p>
  <ul>
    <li><code>show.number</code> — ${escapeHtml(CONTRACT.displayNumberDescription)}</li>
    <li><code>show.airDate</code> — Guide calendar air date in <code>YYYY-MM-DD</code> format evaluated in server <code>TIME_ZONE</code> (default <code>America/Chicago</code>), not viewer time, with no client timezone shift.</li>
  </ul>
  <h3>Synthetic Positive Response (200)</h3>
  <pre>${escapeHtml(positiveJson)}</pre>
  <h3>Synthetic No-Eligible-Edition Response (200)</h3>
  <pre>${escapeHtml(emptyJson)}</pre>

  <h2>Stateless Streamable HTTP MCP Endpoint</h2>
  <p><code>POST ${escapeHtml(CONTRACT.mcpPath)}</code> — stateless JSON-RPC 2.0 over HTTP (<code>POST</code> only, <code>application/json</code> response). Supports <code>initialize</code>, <code>notifications/initialized</code> (HTTP <code>202</code>), <code>tools/list</code>, and <code>tools/call</code>.</p>
  <p>Tool: <code>${escapeHtml(tool.name)}</code> — ${escapeHtml(tool.description)}</p>
  <h3>Synthetic MCP Tool Call Request</h3>
  <pre>${escapeHtml(mcpCallReq)}</pre>
  <h3>Synthetic MCP Tool Call Response</h3>
  <pre>${escapeHtml(mcpCallRes)}</pre>

  <h2>Contract Schemas</h2>
  <h3>Input Schema (No Selectors)</h3>
  <pre>${escapeHtml(inputSchemaJson)}</pre>
  <h3>Output Schema (Exact Allowlist)</h3>
  <pre>${escapeHtml(outputSchemaJson)}</pre>

  <h2>Error Semantics</h2>
  <table>
    <thead><tr><th>Condition</th><th>REST Status</th><th>MCP Behavior</th></tr></thead>
    <tbody>
      <tr><td>No eligible portal edition (no row with <code>status === 'published'</code>, a reversible portal admin designation, and guide calendar air date on or before today in server <code>TIME_ZONE</code>, default <code>America/Chicago</code>; guide date, not viewer time)</td><td><code>200</code> with <code>{"show":null}</code></td><td><code>200</code> with <code>isError: false</code>, <code>structuredContent: {"show":null}</code></td></tr>
      <tr><td>Query/body/argument selector override</td><td><code>400</code></td><td>JSON-RPC error <code>-32602</code> (or HTTP <code>400</code> for query string)</td></tr>
      <tr><td>${escapeHtml(CONTRACT.unauthorized401Description)}</td><td><code>401</code></td><td>HTTP <code>401</code> (including on <code>initialize</code>)</td></tr>
      <tr><td>Valid machine key without <code>${escapeHtml(CONTRACT.requiredScope)}</code> scope or disallowed Origin</td><td><code>403</code></td><td>HTTP <code>403</code></td></tr>
      <tr><td>Ambiguous same-date tie or incomplete source</td><td><code>500</code></td><td><code>200</code> tool result with <code>isError: true</code> (never <code>null</code>)</td></tr>
      <tr><td>Store unavailable</td><td><code>503</code></td><td><code>200</code> tool result with <code>isError: true</code> (never <code>null</code>)</td></tr>
    </tbody>
  </table>

  <p>Machine-readable OpenAPI 3.1 contract: <code>GET ${escapeHtml(CONTRACT.openApiPath)}</code></p>
</body>
</html>
`;
}
