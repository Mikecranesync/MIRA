import {
  lookupPartnerCrosswalk,
  lookupPartnerItems,
  type PartnerCrosswalkPair,
  type PartnerItem,
} from "@/lib/partner-api/catalog";
import { classifyCrosswalkPairSemantics } from "@/lib/partner-api/crosswalk-semantics";
import { sanitizeCleanRoomFacts } from "@/lib/partner-api/equipment-identity";
import {
  authenticateAndMeterPartnerRequest,
  DEFAULT_RESULT_LIMIT,
  evaluatePartnerTerms,
  EXTERNAL_ADVISORY,
  MAX_RESULT_LIMIT,
  MAX_TERM_LENGTH,
} from "@/lib/partner-api/partner-handler";
import type { Verdict } from "../../../../packages/mira-safety-guard/ts/index";

export const MCP_PROTOCOL_VERSION = "2025-03-26";
export const MCP_SERVER_INFO = {
  name: "factorylm-knowledge-mcp",
  version: "1.0.0",
} as const;

export const MAX_MCP_BODY_BYTES = 64 * 1024;
const MAX_ERROR_ECHO_LENGTH = 64;

export const EXTERNAL_MCP_ADVISORY = EXTERNAL_ADVISORY;

export const HOSTED_MCP_TOOL_NAMES = [
  "lookup_oem_fault",
  "lookup_oem_spec",
  "swap_equipment_crosswalk",
] as const;

export type HostedMcpToolName = (typeof HOSTED_MCP_TOOL_NAMES)[number];

export interface McpToolDefinition {
  name: HostedMcpToolName;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: readonly string[];
    additionalProperties: false;
  };
  annotations: {
    readOnlyHint: true;
    destructiveHint: false;
    idempotentHint: true;
    openWorldHint: false;
  };
}

export const HOSTED_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "lookup_oem_fault",
    description:
      "Look up cite-verified OEM fault codes, titles, and clean-room structured_facts (read-only, clean-room). Runs deterministic industrial safety screening (OSHA 1910.147 / NFPA 70E / fuel-gas) before querying the approved OEM catalog. Returns structured equipment citations (doc_id, code, title, pdf_page, printed_page, pdf_sha256, source_url, structured_facts) without verbatim OEM prose.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Fault symptom, code, or keyword (1-256 characters).",
        },
        q: {
          type: "string",
          description: "Optional alias for query.",
        },
        manufacturer: {
          type: "string",
          description: "Optional OEM manufacturer filter (canonical aliases supported).",
        },
        series: {
          type: "string",
          description: "Optional equipment series/model filter (canonical aliases and ranges supported).",
        },
        model: {
          type: "string",
          description: "Optional alias for series filter.",
        },
        code: {
          type: "string",
          description: "Optional exact fault code filter (e.g., F005, F30002).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_RESULT_LIMIT,
          default: DEFAULT_RESULT_LIMIT,
          description: `Maximum number of results to return (1-${MAX_RESULT_LIMIT}).`,
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "lookup_oem_spec",
    description:
      "Look up cite-verified OEM technical specifications, commissioning parameters, safety cautions, and clean-room structured_facts (read-only, clean-room). Runs deterministic safety screening first, then returns structured citations (doc_id, code, title, pdf_page, printed_page, pdf_sha256, source_url, structured_facts) without verbatim OEM prose.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Specification, parameter name, or keyword (1-256 characters).",
        },
        q: {
          type: "string",
          description: "Optional alias for query.",
        },
        manufacturer: {
          type: "string",
          description: "Optional OEM manufacturer filter (canonical aliases supported).",
        },
        series: {
          type: "string",
          description: "Optional equipment series/model filter (canonical aliases and ranges supported).",
        },
        model: {
          type: "string",
          description: "Optional alias for series filter.",
        },
        code: {
          type: "string",
          description: "Optional exact parameter or spec code filter.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_RESULT_LIMIT,
          default: DEFAULT_RESULT_LIMIT,
          description: `Maximum number of results to return (1-${MAX_RESULT_LIMIT}).`,
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "swap_equipment_crosswalk",
    description:
      "Translate equivalent fault codes and commissioning parameters between two OEM equipment series (read-only, clean-room). Uses canonical Rosetta Stone concepts and cites verified OEM manuals plus clean-room structured_facts on both source and target sides without verbatim OEM prose.",
    inputSchema: {
      type: "object",
      properties: {
        concept: {
          type: "string",
          description: "Canonical Rosetta Stone concept ID (e.g., fault:overcurrent).",
        },
        query: {
          type: "string",
          description: "Search term, fault code, or parameter name.",
        },
        q: {
          type: "string",
          description: "Optional alias for query.",
        },
        code: {
          type: "string",
          description:
            "Optional exact fault or parameter code filter (matches single or multi-code comma/slash entries on either source or target; can be used alone or combined with concept/query).",
        },
        from_series: {
          type: "string",
          description: "Optional source equipment series filter.",
        },
        to_series: {
          type: "string",
          description: "Optional target equipment series filter.",
        },
        source_model: {
          type: "string",
          description: "Optional alias for from_series.",
        },
        target_model: {
          type: "string",
          description: "Optional alias for to_series.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_RESULT_LIMIT,
          default: DEFAULT_RESULT_LIMIT,
          description: `Maximum number of crosswalk pairs to return (1-${MAX_RESULT_LIMIT}).`,
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
] as const;

const ALLOWED_TOOL_ARG_KEYS = new Map<HostedMcpToolName, ReadonlySet<string>>(
  HOSTED_MCP_TOOLS.map((tool) => [
    tool.name,
    new Set(Object.keys(tool.inputSchema.properties)),
  ]),
);

type JsonRpcId = string | number | null;

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: unknown;
}

const JSONRPC_PARSE_ERROR = -32700;
const JSONRPC_INVALID_REQUEST = -32600;
const JSONRPC_METHOD_NOT_FOUND = -32601;
const JSONRPC_INVALID_PARAMS = -32602;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAllowedToolName(name: string): name is HostedMcpToolName {
  return (HOSTED_MCP_TOOL_NAMES as readonly string[]).includes(name);
}

/** Bound and sanitize user-supplied tokens echoed in JSON-RPC error strings. */
function truncateForError(value: string, maxLen = MAX_ERROR_ECHO_LENGTH): string {
  const cleaned = value.replace(/[\x00-\x1f\x7f]/g, " ").trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen)}...`;
}

/**
 * Read a UTF-8 request body up to `maxBytes`, aborting early if either
 * `Content-Length` or streamed bytes exceed the ceiling.
 */
async function readBoundedBodyText(
  request: Request,
  maxBytes = MAX_MCP_BODY_BYTES,
): Promise<{ ok: true; text: string } | { ok: false; tooLarge: true }> {
  const rawLength = request.headers.get("content-length")?.trim();
  if (rawLength && /^\d+$/.test(rawLength)) {
    const declared = Number(rawLength);
    if (declared > maxBytes) {
      return { ok: false, tooLarge: true };
    }
  }

  if (request.body) {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, tooLarge: true };
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { ok: true, text: new TextDecoder().decode(merged) };
  }

  const text = await request.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    return { ok: false, tooLarge: true };
  }
  return { ok: true, text };
}

function jsonRpcSuccess(id: JsonRpcId, result: unknown, headers: Headers): Response {
  return Response.json(
    { jsonrpc: "2.0", id, result },
    { status: 200, headers },
  );
}

function jsonRpcError(
  id: JsonRpcId,
  code: number,
  message: string,
  headers: Headers,
  status = 200,
): Response {
  return Response.json(
    { jsonrpc: "2.0", id, error: { code, message } },
    { status, headers },
  );
}

/**
 * Clean-room projection: explicitly allowlist ONLY structured citation fields
 * plus sanitized `structured_facts`, guaranteeing that unlicensed prose fields
 * (`body`, `excerpt`, etc.) and local host paths can never appear in hosted
 * MCP responses.
 */
export function sanitizePartnerItem(item: PartnerItem): PartnerItem {
  return {
    doc_id: item.doc_id,
    manufacturer: item.manufacturer,
    series: item.series,
    kind: item.kind,
    code: item.code,
    title: item.title,
    pdf_page: item.pdf_page,
    printed_page: item.printed_page,
    pdf_sha256: item.pdf_sha256,
    provenance_tier: item.provenance_tier,
    trust_tier: item.trust_tier,
    source_url: item.source_url,
    source_title: item.source_title,
    source_publication: item.source_publication,
    source_revision: item.source_revision,
    structured_facts: sanitizeCleanRoomFacts(item.structured_facts),
  };
}

export function sanitizeCrosswalkPair(pair: PartnerCrosswalkPair): PartnerCrosswalkPair {
  const source = sanitizePartnerItem(pair.source);
  const target = sanitizePartnerItem(pair.target);
  const semantics = classifyCrosswalkPairSemantics({
    concept_id: pair.concept_id,
    kind: pair.kind,
    source,
    target,
  });
  return {
    concept_id: pair.concept_id,
    kind: pair.kind,
    label: pair.label,
    ...semantics,
    source,
    target,
  };
}

function parseOptionalTerm(
  args: Record<string, unknown>,
  key: string,
): { ok: true; value: string | undefined } | { ok: false; message: string } {
  const raw = args[key];
  if (raw === undefined || raw === null) {
    return { ok: true, value: undefined };
  }
  if (typeof raw !== "string") {
    return { ok: false, message: `Parameter "${key}" must be a string.` };
  }
  if (raw.includes("\0")) {
    return { ok: false, message: `Parameter "${key}" contains invalid characters.` };
  }
  const trimmed = raw.trim();
  if (trimmed.length > MAX_TERM_LENGTH) {
    return {
      ok: false,
      message: `Parameter "${key}" exceeds maximum length of ${MAX_TERM_LENGTH}.`,
    };
  }
  return { ok: true, value: trimmed || undefined };
}

function parseLimit(
  args: Record<string, unknown>,
): { ok: true; value: number } | { ok: false; message: string } {
  const raw = args.limit;
  if (raw === undefined || raw === null) {
    return { ok: true, value: DEFAULT_RESULT_LIMIT };
  }
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    return { ok: false, message: 'Parameter "limit" must be a positive integer.' };
  }
  return { ok: true, value: Math.min(raw, MAX_RESULT_LIMIT) };
}

function buildToolCallResult(payload: Record<string, unknown>, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError,
  };
}

function buildSafetyStopPayload(verdict: Verdict): Record<string, unknown> {
  return {
    status: "safety_stop",
    items: [],
    refusal: { code: "unsafe_request" },
    safety_notice: verdict,
    advisory: EXTERNAL_MCP_ADVISORY,
  };
}

async function executeHostedTool(
  toolName: HostedMcpToolName,
  rawArgs: Record<string, unknown>,
  tenantId: string,
  signal: AbortSignal,
): Promise<
  | { ok: true; result: ReturnType<typeof buildToolCallResult> }
  | { ok: false; code: number; message: string }
> {
  // Enforce `additionalProperties: false` strictly against the tool schema.
  const allowedKeys = ALLOWED_TOOL_ARG_KEYS.get(toolName)!;
  for (const key of Object.keys(rawArgs)) {
    if (!allowedKeys.has(key)) {
      return {
        ok: false,
        code: JSONRPC_INVALID_PARAMS,
        message: `Unknown parameter: "${truncateForError(key)}".`,
      };
    }
  }

  const limitRes = parseLimit(rawArgs);
  if (!limitRes.ok) {
    return { ok: false, code: JSONRPC_INVALID_PARAMS, message: limitRes.message };
  }
  const limit = limitRes.value;

  if (toolName === "lookup_oem_fault" || toolName === "lookup_oem_spec") {
    const queryRes = parseOptionalTerm(rawArgs, "query");
    if (!queryRes.ok) return { ok: false, code: JSONRPC_INVALID_PARAMS, message: queryRes.message };
    const qAliasRes = parseOptionalTerm(rawArgs, "q");
    if (!qAliasRes.ok) return { ok: false, code: JSONRPC_INVALID_PARAMS, message: qAliasRes.message };
    const mfgRes = parseOptionalTerm(rawArgs, "manufacturer");
    if (!mfgRes.ok) return { ok: false, code: JSONRPC_INVALID_PARAMS, message: mfgRes.message };
    const seriesRes = parseOptionalTerm(rawArgs, "series");
    if (!seriesRes.ok) return { ok: false, code: JSONRPC_INVALID_PARAMS, message: seriesRes.message };
    const modelRes = parseOptionalTerm(rawArgs, "model");
    if (!modelRes.ok) return { ok: false, code: JSONRPC_INVALID_PARAMS, message: modelRes.message };
    const codeRes = parseOptionalTerm(rawArgs, "code");
    if (!codeRes.ok) return { ok: false, code: JSONRPC_INVALID_PARAMS, message: codeRes.message };

    const q = queryRes.value ?? qAliasRes.value;
    if (!q) {
      return {
        ok: false,
        code: JSONRPC_INVALID_PARAMS,
        message: 'Parameter "query" is required and must be non-empty.',
      };
    }

    const series = seriesRes.value ?? modelRes.value;
    // Screen EVERY supplied string argument (including shadowed aliases) individually AND joined.
    const safetyTerms = [
      queryRes.value,
      qAliasRes.value,
      mfgRes.value,
      seriesRes.value,
      modelRes.value,
      codeRes.value,
    ].filter((v): v is string => Boolean(v));
    const verdict = evaluatePartnerTerms(safetyTerms);
    if (verdict.action === "BLOCK") {
      return { ok: true, result: buildToolCallResult(buildSafetyStopPayload(verdict), false) };
    }
    const safety = verdict.action === "WARN" ? { safety_notice: verdict } : {};

    try {
      const lookup = await lookupPartnerItems(
        tenantId,
        {
          kind: toolName === "lookup_oem_fault" ? "faults" : "specs",
          q,
          manufacturer: mfgRes.value,
          series,
          code: codeRes.value,
          limit,
        },
        signal,
      );
      const items = lookup.items.map(sanitizePartnerItem);
      return {
        ok: true,
        result: buildToolCallResult({
          status: items.length > 0 ? "ok" : "not_found",
          catalogAvailable: lookup.catalogAvailable,
          items,
          ...safety,
          advisory: EXTERNAL_MCP_ADVISORY,
        }),
      };
    } catch {
      return {
        ok: true,
        result: buildToolCallResult(
          {
            status: "unavailable",
            error: "catalog_unavailable",
            catalogAvailable: false,
            items: [],
            ...safety,
            advisory: EXTERNAL_MCP_ADVISORY,
          },
          true,
        ),
      };
    }
  }

  // swap_equipment_crosswalk
  const conceptRes = parseOptionalTerm(rawArgs, "concept");
  if (!conceptRes.ok) return { ok: false, code: JSONRPC_INVALID_PARAMS, message: conceptRes.message };
  const queryRes = parseOptionalTerm(rawArgs, "query");
  if (!queryRes.ok) return { ok: false, code: JSONRPC_INVALID_PARAMS, message: queryRes.message };
  const qAliasRes = parseOptionalTerm(rawArgs, "q");
  if (!qAliasRes.ok) return { ok: false, code: JSONRPC_INVALID_PARAMS, message: qAliasRes.message };
  const codeRes = parseOptionalTerm(rawArgs, "code");
  if (!codeRes.ok) return { ok: false, code: JSONRPC_INVALID_PARAMS, message: codeRes.message };
  const fromRes = parseOptionalTerm(rawArgs, "from_series");
  if (!fromRes.ok) return { ok: false, code: JSONRPC_INVALID_PARAMS, message: fromRes.message };
  const toRes = parseOptionalTerm(rawArgs, "to_series");
  if (!toRes.ok) return { ok: false, code: JSONRPC_INVALID_PARAMS, message: toRes.message };
  const sourceModelRes = parseOptionalTerm(rawArgs, "source_model");
  if (!sourceModelRes.ok) {
    return { ok: false, code: JSONRPC_INVALID_PARAMS, message: sourceModelRes.message };
  }
  const targetModelRes = parseOptionalTerm(rawArgs, "target_model");
  if (!targetModelRes.ok) {
    return { ok: false, code: JSONRPC_INVALID_PARAMS, message: targetModelRes.message };
  }

  const concept = conceptRes.value;
  const q = queryRes.value ?? qAliasRes.value;
  const code = codeRes.value;
  const fromSeries = fromRes.value ?? sourceModelRes.value;
  const toSeries = toRes.value ?? targetModelRes.value;

  if (!concept && !q && !code && !(fromSeries && toSeries)) {
    return {
      ok: false,
      code: JSONRPC_INVALID_PARAMS,
      message:
        'Provide "concept", "query", "code", or both "from_series"/"source_model" and "to_series"/"target_model".',
    };
  }

  // Screen EVERY supplied string argument (including shadowed aliases) individually AND joined.
  const safetyTerms = [
    conceptRes.value,
    queryRes.value,
    qAliasRes.value,
    codeRes.value,
    fromRes.value,
    toRes.value,
    sourceModelRes.value,
    targetModelRes.value,
  ].filter((v): v is string => Boolean(v));
  const verdict = evaluatePartnerTerms(safetyTerms);
  if (verdict.action === "BLOCK") {
    return { ok: true, result: buildToolCallResult(buildSafetyStopPayload(verdict), false) };
  }
  const safety = verdict.action === "WARN" ? { safety_notice: verdict } : {};

  try {
    const lookup = await lookupPartnerCrosswalk(
      tenantId,
      { concept, q, ...(code ? { code } : {}), fromSeries, toSeries, limit },
      signal,
    );
    const items = lookup.items.map(sanitizeCrosswalkPair);
    return {
      ok: true,
      result: buildToolCallResult({
        status: items.length > 0 ? "ok" : "not_found",
        catalogAvailable: lookup.catalogAvailable,
        items,
        ...safety,
        advisory: EXTERNAL_MCP_ADVISORY,
      }),
    };
  } catch {
    return {
      ok: true,
      result: buildToolCallResult(
        {
          status: "unavailable",
          error: "catalog_unavailable",
          catalogAvailable: false,
          items: [],
          ...safety,
          advisory: EXTERNAL_MCP_ADVISORY,
        },
        true,
      ),
    };
  }
}

/**
 * Stateless Streamable-HTTP JSON-RPC 2.0 MCP handler for `POST /api/v1/mcp/`
 * (trailing slash required under Hub `trailingSlash: true`; bare `/api/v1/mcp`
 * receives Next.js's built-in HTTP 308 redirect).
 *
 * Enforces the exact same partner Bearer authentication, tenant isolation,
 * 60/min burst rate limit, and daily quota metering as `/api/v1/{faults,specs,crosswalk}`.
 */
export async function handlePartnerMcpRequest(request: Request): Promise<Response> {
  const auth = await authenticateAndMeterPartnerRequest(request);
  if (!auth.ok) return auth.response;

  const { tenantId, headers } = auth;

  const bounded = await readBoundedBodyText(request, MAX_MCP_BODY_BYTES);
  if (!bounded.ok) {
    return Response.json(
      {
        error: "payload_too_large",
        message: `Request body exceeds maximum size of ${MAX_MCP_BODY_BYTES} bytes.`,
      },
      { status: 413, headers },
    );
  }

  let body: unknown;
  try {
    body = JSON.parse(bounded.text);
  } catch {
    return jsonRpcError(null, JSONRPC_PARSE_ERROR, "Parse error: invalid JSON body.", headers, 400);
  }

  if (!isRecord(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string" || !body.method.trim()) {
    return jsonRpcError(null, JSONRPC_INVALID_REQUEST, "Invalid JSON-RPC 2.0 request.", headers, 400);
  }

  const req = body as unknown as JsonRpcRequest;
  const hasId = Object.prototype.hasOwnProperty.call(body, "id") && req.id !== undefined;
  const id: JsonRpcId =
    typeof req.id === "string" || typeof req.id === "number" || req.id === null
      ? req.id
      : null;

  if (req.method === "notifications/initialized" || (!hasId && req.method.startsWith("notifications/"))) {
    return new Response(null, { status: 202, headers });
  }

  if (req.method === "initialize") {
    return jsonRpcSuccess(
      id,
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: MCP_SERVER_INFO,
        instructions: EXTERNAL_MCP_ADVISORY,
      },
      headers,
    );
  }

  if (req.method === "ping") {
    return jsonRpcSuccess(id, {}, headers);
  }

  if (req.method === "tools/list") {
    return jsonRpcSuccess(id, { tools: HOSTED_MCP_TOOLS }, headers);
  }

  if (req.method === "tools/call") {
    if (!isRecord(req.params) || typeof req.params.name !== "string" || !req.params.name.trim()) {
      return jsonRpcError(id, JSONRPC_INVALID_PARAMS, "tools/call requires params.name.", headers);
    }

    const toolName = req.params.name.trim();
    if (!isAllowedToolName(toolName)) {
      return jsonRpcError(
        id,
        JSONRPC_METHOD_NOT_FOUND,
        `Unknown or disallowed tool: ${truncateForError(toolName)}`,
        headers,
      );
    }

    const rawArgs = req.params.arguments === undefined ? {} : req.params.arguments;
    if (!isRecord(rawArgs)) {
      return jsonRpcError(
        id,
        JSONRPC_INVALID_PARAMS,
        "tools/call params.arguments must be a JSON object.",
        headers,
      );
    }

    const outcome = await executeHostedTool(toolName, rawArgs, tenantId, request.signal);
    if (!outcome.ok) {
      return jsonRpcError(id, outcome.code, outcome.message, headers);
    }
    return jsonRpcSuccess(id, outcome.result, headers);
  }

  return jsonRpcError(
    id,
    JSONRPC_METHOD_NOT_FOUND,
    `Method not found: ${truncateForError(req.method)}`,
    headers,
  );
}

/** Standard Streamable-HTTP response for unsupported HTTP methods (GET/DELETE/etc.). */
export function handlePartnerMcpMethodNotAllowed(): Response {
  return Response.json(
    {
      error: "method_not_allowed",
      message: "FactoryLM hosted MCP uses stateless Streamable HTTP over POST with JSON-RPC 2.0.",
    },
    {
      status: 405,
      headers: {
        Allow: "POST",
        "Cache-Control": "no-store",
      },
    },
  );
}
