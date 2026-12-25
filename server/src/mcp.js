import {
  CONTRACT,
  buildCurrentShowPayload,
  buildErrorEnvelope,
  buildMcpToolDefinition,
  isPlainObject,
  validateGetCurrentShowArguments
} from './current-show-contract.js';
import { lookupCurrentShow } from './current-show.js';

export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze(['2025-06-18', '2025-03-26']);
export const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

const ALLOWED_ENVELOPE_KEYS = new Set(['jsonrpc', 'id', 'method', 'params']);
const ALLOWED_INIT_PARAM_KEYS = new Set(['protocolVersion', 'capabilities', 'clientInfo', '_meta']);
const ALLOWED_TOOL_LIST_PARAM_KEYS = new Set(['_meta']);
const ALLOWED_TOOL_CALL_PARAM_KEYS = new Set(['name', 'arguments', '_meta']);
const ALLOWED_INITIALIZED_NOTIF_PARAM_KEYS = new Set(['_meta']);
const SUPPORTED_NOTIFICATIONS = new Set(['notifications/initialized', 'notifications/cancelled']);

function hasOnlyAllowedKeys(obj, allowedSet) {
  return Object.getOwnPropertyNames(obj).every((k) => allowedSet.has(k));
}

function isValidRequestId(id) {
  return typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
}

export function jsonRpcError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error };
}

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function parseQuality(params) {
  for (const part of params) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    if (key !== 'q') continue;
    const raw = part.slice(eq + 1).trim();
    if (!/^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(raw)) return 0;
    return Number(raw);
  }
  return 1;
}

export function acceptsJson(acceptHeader) {
  if (!acceptHeader || typeof acceptHeader !== 'string') return true;
  const ranges = acceptHeader.split(',');
  for (const rawRange of ranges) {
    const segments = rawRange.split(';').map((s) => s.trim()).filter(Boolean);
    if (!segments.length) continue;
    const mediaType = segments[0].toLowerCase();
    if (mediaType !== 'application/json' && mediaType !== 'application/*' && mediaType !== '*/*') continue;
    if (parseQuality(segments.slice(1)) > 0) return true;
  }
  return false;
}

export function isJsonContentType(contentTypeHeader) {
  if (!contentTypeHeader || typeof contentTypeHeader !== 'string') return false;
  const mediaType = contentTypeHeader.split(';')[0].trim().toLowerCase();
  return mediaType === 'application/json';
}

export function validateProtocolVersionHeader(headerValue) {
  if (headerValue === undefined) {
    return { ok: true, version: LATEST_PROTOCOL_VERSION };
  }
  if (typeof headerValue !== 'string') {
    return { ok: false };
  }
  const trimmed = headerValue.trim();
  if (!trimmed || !SUPPORTED_PROTOCOL_VERSIONS.includes(trimmed)) {
    return { ok: false };
  }
  return { ok: true, version: trimmed };
}

function isValidOptionalMeta(params) {
  return params._meta === undefined || isPlainObject(params._meta);
}

function handleInitialize(id, params) {
  if (!isPlainObject(params) || !hasOnlyAllowedKeys(params, ALLOWED_INIT_PARAM_KEYS) || !isValidOptionalMeta(params)) {
    return { status: 200, body: jsonRpcError(id, -32602, 'Invalid initialize parameters.') };
  }
  if (typeof params.protocolVersion !== 'string' || !params.protocolVersion.trim()) {
    return { status: 200, body: jsonRpcError(id, -32602, 'protocolVersion is required.') };
  }
  if (params.capabilities !== undefined && !isPlainObject(params.capabilities)) {
    return { status: 200, body: jsonRpcError(id, -32602, 'capabilities must be an object.') };
  }
  if (params.clientInfo !== undefined) {
    if (!isPlainObject(params.clientInfo) || typeof params.clientInfo.name !== 'string' || !params.clientInfo.name.trim()) {
      return { status: 200, body: jsonRpcError(id, -32602, 'clientInfo must include a non-empty name.') };
    }
  }

  const requested = params.protocolVersion.trim();
  const negotiated = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION;

  return {
    status: 200,
    protocolVersion: negotiated,
    body: jsonRpcResult(id, {
      protocolVersion: negotiated,
      capabilities: {
        tools: { listChanged: false }
      },
      serverInfo: {
        name: 'altered-current-show',
        version: CONTRACT.apiVersion
      },
      instructions: `${CONTRACT.caveat} ${CONTRACT.confidentialityNotice}`
    })
  };
}

function handleToolsList(id, params) {
  if (params !== undefined) {
    if (!isPlainObject(params) || !hasOnlyAllowedKeys(params, ALLOWED_TOOL_LIST_PARAM_KEYS) || !isValidOptionalMeta(params)) {
      return { status: 200, body: jsonRpcError(id, -32602, 'tools/list accepts no parameters.') };
    }
  }
  return {
    status: 200,
    body: jsonRpcResult(id, {
      tools: [buildMcpToolDefinition()]
    })
  };
}

async function handleToolsCall(id, params, { store, clock, timeZone }) {
  if (!isPlainObject(params) || !hasOnlyAllowedKeys(params, ALLOWED_TOOL_CALL_PARAM_KEYS) || !isValidOptionalMeta(params)) {
    return { status: 200, body: jsonRpcError(id, -32602, 'Invalid tools/call parameters.') };
  }
  if (typeof params.name !== 'string' || params.name !== CONTRACT.toolName) {
    return { status: 200, body: jsonRpcError(id, -32602, 'Unknown tool.') };
  }
  const argCheck = validateGetCurrentShowArguments(params.arguments);
  if (!argCheck.ok) {
    return { status: 200, body: jsonRpcError(id, -32602, argCheck.message) };
  }

  const result = await lookupCurrentShow({ store, clock, timeZone });
  if (!result.ok) {
    const errPayload = buildErrorEnvelope(result.code);
    return {
      status: 200,
      body: jsonRpcResult(id, {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify(errPayload) }]
      })
    };
  }

  let payload;
  try {
    payload = buildCurrentShowPayload(result.show);
  } catch {
    const errPayload = buildErrorEnvelope('incomplete_show_source');
    return {
      status: 200,
      body: jsonRpcResult(id, {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify(errPayload) }]
      })
    };
  }

  return {
    status: 200,
    body: jsonRpcResult(id, {
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      structuredContent: payload,
      isError: false
    })
  };
}

function handleNotification(method, params, headerProtocolVersion) {
  const versionCheck = validateProtocolVersionHeader(headerProtocolVersion);
  if (!versionCheck.ok) {
    return { status: 400, body: jsonRpcError(null, -32600, 'Unsupported MCP-Protocol-Version header.') };
  }
  if (!SUPPORTED_NOTIFICATIONS.has(method)) {
    return { status: 400, body: jsonRpcError(null, -32601, 'Unsupported notification method.') };
  }
  if (method === 'notifications/initialized') {
    if (params !== undefined && (!isPlainObject(params) || !hasOnlyAllowedKeys(params, ALLOWED_INITIALIZED_NOTIF_PARAM_KEYS) || !isValidOptionalMeta(params))) {
      return { status: 400, body: jsonRpcError(null, -32602, 'notifications/initialized accepts no parameters.') };
    }
  } else if (method === 'notifications/cancelled') {
    if (params !== undefined && (!isPlainObject(params) || !isValidOptionalMeta(params))) {
      return { status: 400, body: jsonRpcError(null, -32602, 'Invalid notification parameters.') };
    }
  }
  return { status: 202, protocolVersion: versionCheck.version, body: null };
}

// Handles a single parsed JSON-RPC 2.0 message for stateless Streamable HTTP MCP.
export async function handleMcpPayload(payload, { store, clock, timeZone, headerProtocolVersion }) {
  if (!isPlainObject(payload)) {
    return { status: 400, body: jsonRpcError(null, -32600, 'Invalid Request: expected a single JSON-RPC object.') };
  }
  if (!hasOnlyAllowedKeys(payload, ALLOWED_ENVELOPE_KEYS)) {
    const id = isValidRequestId(payload.id) ? payload.id : null;
    return { status: 400, body: jsonRpcError(id, -32600, 'Invalid Request: unexpected envelope fields.') };
  }
  if (payload.jsonrpc !== '2.0' || typeof payload.method !== 'string' || !payload.method.trim()) {
    const id = isValidRequestId(payload.id) ? payload.id : null;
    return { status: 400, body: jsonRpcError(id, -32600, 'Invalid JSON-RPC 2.0 request.') };
  }

  const hasId = Object.prototype.hasOwnProperty.call(payload, 'id');
  if (hasId && !isValidRequestId(payload.id)) {
    return { status: 400, body: jsonRpcError(null, -32600, 'Invalid Request: id must be a string or finite number.') };
  }

  const method = payload.method;
  const params = payload.params;

  if (!hasId) {
    return handleNotification(method, params, headerProtocolVersion);
  }

  const id = payload.id;
  if (method === 'initialize') {
    return handleInitialize(id, params);
  }

  const versionCheck = validateProtocolVersionHeader(headerProtocolVersion);
  if (!versionCheck.ok) {
    return { status: 400, body: jsonRpcError(id, -32600, 'Unsupported MCP-Protocol-Version header.') };
  }

  if (method === 'tools/list') {
    const res = handleToolsList(id, params);
    res.protocolVersion = versionCheck.version;
    return res;
  }

  if (method === 'tools/call') {
    const res = await handleToolsCall(id, params, { store, clock, timeZone });
    res.protocolVersion = versionCheck.version;
    return res;
  }

  return {
    status: 200,
    protocolVersion: versionCheck.version,
    body: jsonRpcError(id, -32601, 'Method not found.')
  };
}
