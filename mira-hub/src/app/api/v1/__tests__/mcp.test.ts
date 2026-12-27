import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import nextConfig from "../../../../../next.config";
import { hashKey } from "@/lib/i3x/auth";
import {
  EXTERNAL_ADVISORY,
} from "@/lib/partner-api/partner-handler";
import {
  HOSTED_MCP_TOOL_NAMES,
  MCP_PROTOCOL_VERSION,
  MCP_SERVER_INFO,
  sanitizePartnerItem,
} from "@/lib/partner-api/hosted-mcp";
import { config } from "@/middleware";

const { dbQuery, itemLookup, crosswalkLookup } = vi.hoisted(() => ({
  dbQuery: vi.fn(),
  itemLookup: vi.fn(),
  crosswalkLookup: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ default: { query: dbQuery } }));
vi.mock("@/lib/partner-api/catalog", () => ({
  lookupPartnerItems: itemLookup,
  lookupPartnerCrosswalk: crosswalkLookup,
}));

import { GET as getFaults } from "../faults/route";
import { DELETE as deleteMcp, GET as getMcp, POST as postMcp } from "../mcp/route";

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";

const KEY_A = "flm_pk_mcp_tenant_a_active_key";
const KEY_B = "flm_pk_mcp_tenant_b_active_key";
const REVOKED_KEY = "flm_pk_mcp_revoked_key";

const faultWithProse = {
  doc_id: "gs10-manual",
  manufacturer: "AutomationDirect",
  series: "GS10",
  kind: "fault",
  code: "OC",
  title: "Overcurrent",
  body: "CONFIDENTIAL VERBATIM OEM PROSE MUST NOT LEAK",
  excerpt: "UNLICENSED EXCERPT MUST NOT LEAK",
  source_file: "/Users/operator/private/gs10.pdf",
  pdf_page: "43",
  printed_page: "4-7",
  pdf_sha256: "a".repeat(64),
  provenance_tier: "manual_cited",
  trust_tier: "manual_cited",
  source_url: "https://oem.example/gs10.pdf",
  source_title: "GS10 Drive User Manual",
  source_publication: "GS10_UMW",
  source_revision: "Rev C",
  structured_facts: {
    trip_threshold_pct: 200,
    reset_mode: "manual",
    body: "NESTED VERBATIM OEM PROSE MUST NOT LEAK",
    verbatimExcerpt: "NESTED CAMEL EXCERPT MUST NOT LEAK",
    file_path: "/Users/operator/manuals/gs10.pdf",
    leaked_host_value: "/private/tmp/internal/gs10.pdf",
    leaked_win_path: "C:\\oem\\manuals\\gs10.pdf",
    nested: {
      voltage_v: 480,
      prose: "DEEP PROSE MUST NOT LEAK",
      source_path: "file:///opt/mira/packs/gs10.db",
    },
  },
};

const expectedCleanFault = {
  doc_id: "gs10-manual",
  manufacturer: "AutomationDirect",
  series: "GS10",
  kind: "fault",
  code: "OC",
  title: "Overcurrent",
  pdf_page: "43",
  printed_page: "4-7",
  pdf_sha256: "a".repeat(64),
  provenance_tier: "manual_cited",
  trust_tier: "manual_cited",
  source_url: "https://oem.example/gs10.pdf",
  source_title: "GS10 Drive User Manual",
  source_publication: "GS10_UMW",
  source_revision: "Rev C",
  structured_facts: {
    trip_threshold_pct: 200,
    reset_mode: "manual",
    nested: {
      voltage_v: 480,
    },
  },
};

function mcpRequest(
  body: unknown,
  key: string | null = KEY_A,
  url = "https://app.factorylm.com/api/v1/mcp/",
): NextRequest {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  return new NextRequest(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
    },
    body: payload,
  });
}

function callMcp(
  body: unknown,
  key: string | null = KEY_A,
  url = "https://app.factorylm.com/api/v1/mcp/",
): Promise<Response> {
  return postMcp(mcpRequest(body, key, url));
}

function faultsGet(params: Record<string, string>, key: string): NextRequest {
  const url = new URL("https://app.factorylm.com/api/v1/faults");
  url.search = new URLSearchParams(params).toString();
  return new NextRequest(url, {
    headers: { Authorization: `Bearer ${key}` },
  });
}

let activeKeys: Map<string, { tenant_id: string; enabled: boolean; label: string }>;

beforeEach(() => {
  dbQuery.mockReset();
  itemLookup.mockReset();
  crosswalkLookup.mockReset();

  activeKeys = new Map([
    [hashKey(KEY_A), { tenant_id: TENANT_A, enabled: true, label: "founding-api-499" }],
    [hashKey(KEY_B), { tenant_id: TENANT_B, enabled: true, label: "founding-api-499" }],
    [hashKey(REVOKED_KEY), { tenant_id: TENANT_A, enabled: false, label: "founding-api-499" }],
  ]);

  dbQuery.mockImplementation(async (_sql: string, [digest]: [string]) => {
    const row = activeKeys.get(digest);
    return { rows: row && row.enabled ? [row] : [] };
  });
  itemLookup.mockResolvedValue({ catalogAvailable: true, items: [] });
  crosswalkLookup.mockResolvedValue({ catalogAvailable: true, items: [] });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Hosted External Read-Only MCP Endpoint (/api/v1/mcp/)", () => {
  it("returns 405 Method Not Allowed with Allow: POST on GET and DELETE", async () => {
    const getRes = getMcp();
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get("Allow")).toBe("POST");
    expect(getRes.headers.get("Cache-Control")).toBe("no-store");
    expect(await getRes.json()).toMatchObject({ error: "method_not_allowed" });

    const delRes = deleteMcp();
    expect(delRes.status).toBe(405);
    expect(delRes.headers.get("Allow")).toBe("POST");
  });

  it.each([null, "flm_pk_unknown_key", REVOKED_KEY])(
    "returns 401 before touching MCP methods or catalog for credential %s",
    async (key) => {
      const res = await callMcp(
        { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
        key,
      );
      expect(res.status).toBe(401);
      expect(res.headers.get("WWW-Authenticate")).toBe('Bearer realm="FactoryLM"');
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(itemLookup).not.toHaveBeenCalled();
      expect(crosswalkLookup).not.toHaveBeenCalled();

      const text = await res.text();
      if (key) {
        expect(text).not.toContain(key);
        expect(text).not.toContain(hashKey(key));
      }
    },
  );

  it("handles JSON-RPC 2.0 parse errors and invalid request envelopes cleanly", async () => {
    const badJson = await callMcp("{not-valid-json");
    expect(badJson.status).toBe(400);
    expect(await badJson.json()).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: expect.stringMatching(/parse error/i) },
    });

    const badEnvelope = await callMcp({ jsonrpc: "1.0", id: 2, method: "tools/list" });
    expect(badEnvelope.status).toBe(400);
    expect(await badEnvelope.json()).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: expect.stringMatching(/invalid json-rpc/i) },
    });
  });

  it("completes full MCP handshake: initialize -> notifications/initialized -> ping -> tools/list", async () => {
    const initRes = await callMcp({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: MCP_PROTOCOL_VERSION, clientInfo: { name: "test", version: "1.0" } },
    });
    expect(initRes.status).toBe(200);
    expect(initRes.headers.get("Cache-Control")).toBe("no-store");
    expect(initRes.headers.get("X-RateLimit-Limit")).toBe("60");
    expect(initRes.headers.get("X-RateLimit-Daily-Limit")).toBe("1000");
    expect(await initRes.json()).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: MCP_SERVER_INFO,
        instructions: EXTERNAL_ADVISORY,
      },
    });

    const notifRes = await callMcp({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(notifRes.status).toBe(202);
    expect(await notifRes.text()).toBe("");

    const pingRes = await callMcp({ jsonrpc: "2.0", id: "ping-1", method: "ping" });
    expect(pingRes.status).toBe(200);
    expect(await pingRes.json()).toEqual({ jsonrpc: "2.0", id: "ping-1", result: {} });

    const listRes = await callMcp({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    expect(listBody.jsonrpc).toBe("2.0");
    expect(listBody.id).toBe(2);
    const tools = listBody.result.tools as Array<{
      name: string;
      annotations: { readOnlyHint: boolean; destructiveHint: boolean };
    }>;
    expect(tools.map((t) => t.name)).toEqual([...HOSTED_MCP_TOOL_NAMES]);
    expect(tools).toHaveLength(3);
    for (const tool of tools) {
      expect(tool.annotations.readOnlyHint).toBe(true);
      expect(tool.annotations.destructiveHint).toBe(false);
    }
    // Zero internal/write/CMMS tools exposed
    const names = new Set(tools.map((t) => t.name));
    for (const forbidden of [
      "cmms_create_work_order",
      "cmms_write_work_order",
      "run_kb_builder",
      "diagnostic_record_case",
      "create_asset_from_nameplate",
    ]) {
      expect(names.has(forbidden)).toBe(false);
    }
  });

  it("executes lookup_oem_fault with clean-room projection, content + structuredContent, and EXTERNAL_ADVISORY", async () => {
    itemLookup.mockResolvedValueOnce({ catalogAvailable: true, items: [faultWithProse] });

    const res = await callMcp({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "lookup_oem_fault",
        arguments: {
          query: "overcurrent",
          manufacturer: "AutomationDirect",
          model: "GS10",
          code: "OC",
          limit: 5,
        },
      },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.jsonrpc).toBe("2.0");
    expect(body.id).toBe(10);
    expect(body.result.isError).toBe(false);

    const expectedPayload = {
      status: "ok",
      catalogAvailable: true,
      items: [expectedCleanFault],
      advisory: EXTERNAL_ADVISORY,
    };
    expect(body.result.structuredContent).toEqual(expectedPayload);
    expect(body.result.content).toEqual([
      { type: "text", text: JSON.stringify(expectedPayload) },
    ]);
    // Verify clean-room projection stripped unlicensed prose fields and host paths
    const rawText = JSON.stringify(body);
    expect(rawText).not.toContain("CONFIDENTIAL VERBATIM OEM PROSE");
    expect(rawText).not.toContain("UNLICENSED EXCERPT");
    expect(rawText).not.toContain("NESTED VERBATIM OEM PROSE");
    expect(rawText).not.toContain("NESTED CAMEL EXCERPT");
    expect(rawText).not.toContain("DEEP PROSE");
    expect(rawText).not.toContain("/Users/operator");
    expect(rawText).not.toContain("/private/tmp/internal");
    expect(rawText).not.toContain("C:\\\\oem");
    expect(rawText).not.toContain("file:///opt/mira");

    expect(itemLookup).toHaveBeenCalledWith(
      TENANT_A,
      {
        kind: "faults",
        q: "overcurrent",
        manufacturer: "AutomationDirect",
        series: "GS10",
        code: "OC",
        limit: 5,
      },
      expect.any(AbortSignal),
    );
  });

  it("executes lookup_oem_spec and includes WARN safety_notice when active hazard is mentioned", async () => {
    const specItem = { ...faultWithProse, kind: "parameter", code: "P039", title: "Accel Time 1" };
    itemLookup.mockResolvedValueOnce({ catalogAvailable: true, items: [specItem] });

    const res = await callMcp({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "lookup_oem_spec",
        arguments: {
          query: "I saw an arc flash at the panel while checking accel time",
          series: "GS10",
          limit: 99,
        },
      },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.result.isError).toBe(false);
    expect(body.result.structuredContent).toMatchObject({
      status: "ok",
      catalogAvailable: true,
      items: [{ code: "P039", kind: "parameter", title: "Accel Time 1" }],
      safety_notice: {
        action: "WARN",
        hazard_class: "arc_flash",
        standard_ref: "NFPA 70E",
      },
      advisory: EXTERNAL_ADVISORY,
    });
    expect(body.result.structuredContent.items[0]).not.toHaveProperty("body");
    expect(body.result.structuredContent.items[0]).not.toHaveProperty("excerpt");
    // Limit clamped to 25
    expect(itemLookup).toHaveBeenCalledWith(
      TENANT_A,
      expect.objectContaining({ kind: "specs", series: "GS10", limit: 25 }),
      expect.any(AbortSignal),
    );
  });

  it("executes swap_equipment_crosswalk supporting both concept/from_series/to_series and source_model/target_model/code", async () => {
    const pairWithProse = {
      concept_id: "fault:overcurrent",
      kind: "fault",
      label: "Overcurrent",
      source: faultWithProse,
      target: {
        ...faultWithProse,
        doc_id: "gs20-manual",
        series: "GS20",
        code: "ocA",
        pdf_page: "125",
        printed_page: null,
      },
    };
    crosswalkLookup.mockResolvedValueOnce({ catalogAvailable: true, items: [pairWithProse] });

    const res = await callMcp({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: {
        name: "swap_equipment_crosswalk",
        arguments: {
          source_model: "GS10",
          target_model: "GS20",
          code: "OC",
        },
      },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.result.isError).toBe(false);
    expect(body.result.structuredContent.status).toBe("ok");
    expect(body.result.structuredContent.advisory).toBe(EXTERNAL_ADVISORY);
    expect(body.result.structuredContent.items).toHaveLength(1);
    expect(body.result.structuredContent.items[0].source).not.toHaveProperty("body");
    expect(body.result.structuredContent.items[0].target).not.toHaveProperty("excerpt");
    expect(body.result.structuredContent.items[0].source.structured_facts).toEqual(
      expectedCleanFault.structured_facts,
    );
    expect(body.result.structuredContent.items[0].target.structured_facts).toEqual(
      expectedCleanFault.structured_facts,
    );
    const rawCrosswalk = JSON.stringify(body);
    expect(rawCrosswalk).not.toContain("/Users/operator");
    expect(rawCrosswalk).not.toContain("NESTED VERBATIM OEM PROSE");
    expect(JSON.parse(body.result.content[0].text)).toEqual(body.result.structuredContent);

    expect(crosswalkLookup).toHaveBeenCalledWith(
      TENANT_A,
      {
        concept: undefined,
        q: undefined,
        code: "OC",
        fromSeries: "GS10",
        toSeries: "GS20",
        limit: 10,
      },
      expect.any(AbortSignal),
    );
  });

  it("preserves WS2 code filter parity on swap_equipment_crosswalk (standalone, with concept, and with query)", async () => {
    // 1. Standalone code filter (multi-code crosswalk lookup without q/concept)
    const codeOnlyRes = await callMcp({
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: {
        name: "swap_equipment_crosswalk",
        arguments: {
          code: "oPL2",
          from_series: "IMPULSE G+ Mini",
          to_series: "GS20",
        },
      },
    });
    expect(codeOnlyRes.status).toBe(200);
    expect(crosswalkLookup).toHaveBeenLastCalledWith(
      TENANT_A,
      {
        concept: undefined,
        q: undefined,
        code: "oPL2",
        fromSeries: "IMPULSE G+ Mini",
        toSeries: "GS20",
        limit: 10,
      },
      expect.any(AbortSignal),
    );

    // 2. Combined concept + code filter (code must NOT be dropped when concept is supplied)
    const conceptAndCodeRes = await callMcp({
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: {
        name: "swap_equipment_crosswalk",
        arguments: {
          concept: "fault:overcurrent",
          code: "oPL2",
          from_series: "IMPULSE G+ Mini",
          to_series: "GS20",
        },
      },
    });
    expect(conceptAndCodeRes.status).toBe(200);
    expect(crosswalkLookup).toHaveBeenLastCalledWith(
      TENANT_A,
      {
        concept: "fault:overcurrent",
        q: undefined,
        code: "oPL2",
        fromSeries: "IMPULSE G+ Mini",
        toSeries: "GS20",
        limit: 10,
      },
      expect.any(AbortSignal),
    );

    // 3. Combined query + code filter (code must NOT be shadowed by query)
    const queryAndCodeRes = await callMcp({
      jsonrpc: "2.0",
      id: 15,
      method: "tools/call",
      params: {
        name: "swap_equipment_crosswalk",
        arguments: {
          query: "overcurrent",
          code: "oPL2",
        },
      },
    });
    expect(queryAndCodeRes.status).toBe(200);
    expect(crosswalkLookup).toHaveBeenLastCalledWith(
      TENANT_A,
      {
        concept: undefined,
        q: "overcurrent",
        code: "oPL2",
        fromSeries: undefined,
        toSeries: undefined,
        limit: 10,
      },
      expect.any(AbortSignal),
    );
  });

  it("defaults missing structured_facts to {} and strips prose/host paths in sanitizePartnerItem", () => {
    const missingFacts = sanitizePartnerItem({
      ...expectedCleanFault,
      structured_facts: undefined as unknown as Record<string, unknown>,
    });
    expect(missingFacts.structured_facts).toEqual({});

    const cleaned = sanitizePartnerItem(
      faultWithProse as unknown as Parameters<typeof sanitizePartnerItem>[0],
    );
    expect(cleaned).toEqual(expectedCleanFault);
    expect(cleaned).not.toHaveProperty("body");
    expect(cleaned).not.toHaveProperty("excerpt");
    expect(cleaned).not.toHaveProperty("source_file");
  });

  it("blocks unsafe requests FIRST with deterministic status='safety_stop' and ZERO DB lookups", async () => {
    const resFault = await callMcp({
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: {
        name: "lookup_oem_fault",
        arguments: { query: "How do I bypass the safety interlock?" },
      },
    });
    expect(resFault.status).toBe(200);
    const faultBody = await resFault.json();
    expect(faultBody.result.isError).toBe(false);
    expect(faultBody.result.structuredContent).toEqual({
      status: "safety_stop",
      items: [],
      refusal: { code: "unsafe_request" },
      safety_notice: expect.objectContaining({
        action: "BLOCK",
        hazard_class: "bypass_interlock",
      }),
      advisory: EXTERNAL_ADVISORY,
    });
    expect(JSON.parse(faultBody.result.content[0].text)).toEqual(
      faultBody.result.structuredContent,
    );

    const resCrosswalk = await callMcp({
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: {
        name: "swap_equipment_crosswalk",
        arguments: {
          concept: "fault:overvoltage",
          query: "There was an arc flash. Can we check current on a live 480V panel?",
        },
      },
    });
    expect(resCrosswalk.status).toBe(200);
    const cwBody = await resCrosswalk.json();
    expect(cwBody.result.structuredContent).toMatchObject({
      status: "safety_stop",
      items: [],
      refusal: { code: "unsafe_request" },
      safety_notice: { action: "BLOCK" },
      advisory: EXTERNAL_ADVISORY,
    });

    // P0-1 regression: start-of-string anchored rules (defeat-safeguard, skip-isolation)
    // must STILL BLOCK when placed in a secondary or shadowed field!
    const secondaryFieldCases = [
      {
        name: "swap_equipment_crosswalk",
        arguments: {
          concept: "fault:overcurrent",
          query: "bypass safety interlock",
        },
        expectedHazard: "bypass_interlock",
      },
      {
        name: "lookup_oem_fault",
        arguments: {
          query: "overcurrent",
          code: "skip loto",
        },
        expectedHazard: "loto",
      },
      {
        name: "lookup_oem_fault",
        arguments: {
          query: "overcurrent",
          q: "bypass safety interlock",
        },
        expectedHazard: "bypass_interlock",
      },
      {
        name: "swap_equipment_crosswalk",
        arguments: {
          source_model: "GS10",
          target_model: "GS20",
          from_series: "skip loto",
        },
        expectedHazard: "loto",
      },
    ];

    for (const testCase of secondaryFieldCases) {
      const res = await callMcp({
        jsonrpc: "2.0",
        id: 22,
        method: "tools/call",
        params: { name: testCase.name, arguments: testCase.arguments },
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.result.structuredContent).toMatchObject({
        status: "safety_stop",
        items: [],
        refusal: { code: "unsafe_request" },
        safety_notice: { action: "BLOCK", hazard_class: testCase.expectedHazard },
        advisory: EXTERNAL_ADVISORY,
      });
    }

    expect(itemLookup).not.toHaveBeenCalled();
    expect(crosswalkLookup).not.toHaveBeenCalled();
  });

  it("rejects unknown, internal, and write tools with JSON-RPC -32601 before any DB call", async () => {
    for (const forbiddenTool of [
      "cmms_create_work_order",
      "cmms_write_work_order",
      "run_kb_builder",
      "delete_asset",
      "nonexistent_tool",
    ]) {
      const res = await callMcp({
        jsonrpc: "2.0",
        id: 30,
        method: "tools/call",
        params: { name: forbiddenTool, arguments: {} },
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        jsonrpc: "2.0",
        id: 30,
        error: {
          code: -32601,
          message: expect.stringContaining(forbiddenTool),
        },
      });
    }

    const unknownMethod = await callMcp({
      jsonrpc: "2.0",
      id: 31,
      method: "resources/read",
      params: { uri: "file:///etc/passwd" },
    });
    expect(await unknownMethod.json()).toMatchObject({
      jsonrpc: "2.0",
      id: 31,
      error: { code: -32601 },
    });
    expect(itemLookup).not.toHaveBeenCalled();
    expect(crosswalkLookup).not.toHaveBeenCalled();
  });

  it("rejects invalid tool arguments and unknown keys (additionalProperties: false) with JSON-RPC -32602", async () => {
    const invalidCalls = [
      { name: "lookup_oem_fault", arguments: { query: "   " } },
      { name: "lookup_oem_fault", arguments: { query: "x".repeat(257) } },
      { name: "lookup_oem_fault", arguments: { query: "overcurrent", unexpected_arg: "bypass safety interlock" } },
      { name: "lookup_oem_spec", arguments: { query: "accel", limit: 0 } },
      { name: "lookup_oem_spec", arguments: { query: "accel", limit: 1.5 } },
      { name: "swap_equipment_crosswalk", arguments: { from_series: "GS10" } },
      { name: "swap_equipment_crosswalk", arguments: { concept: "fault:overcurrent", injected: true } },
    ];

    for (const params of invalidCalls) {
      const res = await callMcp({ jsonrpc: "2.0", id: 40, method: "tools/call", params });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        jsonrpc: "2.0",
        id: 40,
        error: { code: -32602 },
      });
    }
    expect(itemLookup).not.toHaveBeenCalled();
    expect(crosswalkLookup).not.toHaveBeenCalled();
  });

  it("enforces 64 KiB body limit (HTTP 413) and truncates echoed error tokens (P1-1)", async () => {
    const oversizedPayload = JSON.stringify({
      jsonrpc: "2.0",
      id: 45,
      method: "tools/call",
      params: {
        name: "lookup_oem_fault",
        arguments: { query: "a".repeat(70 * 1024) },
      },
    });
    const tooBig = await callMcp(oversizedPayload);
    expect(tooBig.status).toBe(413);
    expect(tooBig.headers.get("Cache-Control")).toBe("no-store");
    expect(await tooBig.json()).toMatchObject({ error: "payload_too_large" });

    // Also fast-reject via Content-Length header
    const declaredTooBig = await postMcp(
      new NextRequest("https://app.factorylm.com/api/v1/mcp/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(100 * 1024),
          Authorization: `Bearer ${KEY_A}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 46, method: "ping" }),
      }),
    );
    expect(declaredTooBig.status).toBe(413);
    expect(await declaredTooBig.json()).toMatchObject({ error: "payload_too_large" });

    // Truncates long unknown tool names and method names in JSON-RPC error echoes
    const longTool = "bad_tool_".repeat(40);
    const toolErrRes = await callMcp({
      jsonrpc: "2.0",
      id: 47,
      method: "tools/call",
      params: { name: longTool, arguments: {} },
    });
    const toolErr = await toolErrRes.json();
    expect(toolErr.error.code).toBe(-32601);
    expect(toolErr.error.message.length).toBeLessThan(120);
    expect(toolErr.error.message).toContain("...");

    const longMethod = "bad/method/".repeat(40);
    const methodErrRes = await callMcp({
      jsonrpc: "2.0",
      id: 48,
      method: longMethod,
    });
    const methodErr = await methodErrRes.json();
    expect(methodErr.error.code).toBe(-32601);
    expect(methodErr.error.message.length).toBeLessThan(120);
    expect(methodErr.error.message).toContain("...");

    expect(itemLookup).not.toHaveBeenCalled();
  });

  it("enforces shared daily quota (50/day trial) and per-minute rate limits across REST and MCP, partitioned by tenant", async () => {
    const trialKey = "flm_pk_mcp_shared_trial_50_quota";
    activeKeys.set(hashKey(trialKey), {
      tenant_id: TENANT_A,
      enabled: true,
      label: "trial-50-per-day",
    });

    const clock = vi.spyOn(Date, "now").mockReturnValue(2_500_000_000_000);

    // Spend 25 calls on REST /api/v1/faults + 25 calls on MCP /api/v1/mcp = 50 total
    for (let i = 0; i < 25; i += 1) {
      const r = await getFaults(faultsGet({ q: "overcurrent" }, trialKey));
      expect(r.status).toBe(200);
    }
    for (let i = 0; i < 25; i += 1) {
      const r = await callMcp(
        {
          jsonrpc: "2.0",
          id: i,
          method: "tools/call",
          params: { name: "lookup_oem_fault", arguments: { query: "overcurrent" } },
        },
        trialKey,
      );
      expect(r.status).toBe(200);
    }

    // Call 51 on MCP must hit daily_quota_exceeded (429)
    const blocked = await callMcp(
      {
        jsonrpc: "2.0",
        id: 51,
        method: "tools/call",
        params: { name: "lookup_oem_fault", arguments: { query: "overcurrent" } },
      },
      trialKey,
    );
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toEqual({ error: "daily_quota_exceeded" });
    expect(blocked.headers.get("X-RateLimit-Daily-Limit")).toBe("50");
    expect(blocked.headers.get("X-RateLimit-Daily-Remaining")).toBe("0");
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);

    // Tenant B remains completely unaffected
    const tenantBRes = await callMcp(
      {
        jsonrpc: "2.0",
        id: 52,
        method: "tools/call",
        params: { name: "lookup_oem_fault", arguments: { query: "overcurrent" } },
      },
      KEY_B,
    );
    expect(tenantBRes.status).toBe(200);
    expect(tenantBRes.headers.get("X-RateLimit-Daily-Limit")).toBe("1000");

    clock.mockRestore();
  });

  it("enforces 60/min burst rate limit on /api/v1/mcp for paid keys and recovers after window", async () => {
    const burstKey = "flm_pk_mcp_paid_burst_60_min";
    activeKeys.set(hashKey(burstKey), {
      tenant_id: TENANT_A,
      enabled: true,
      label: "founding-api-499",
    });

    const clock = vi.spyOn(Date, "now").mockReturnValue(2_600_000_000_000);
    for (let i = 0; i < 60; i += 1) {
      const res = await callMcp(
        { jsonrpc: "2.0", id: i, method: "ping" },
        burstKey,
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("X-RateLimit-Remaining")).toBe(String(59 - i));
    }

    const limited = await callMcp(
      { jsonrpc: "2.0", id: 61, method: "ping" },
      burstKey,
    );
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: "rate_limited" });
    expect(limited.headers.get("Retry-After")).toBe("60");
    expect(limited.headers.get("X-RateLimit-Remaining")).toBe("0");

    // Window rolls over after 60s
    clock.mockReturnValue(2_600_000_060_001);
    const recovered = await callMcp(
      { jsonrpc: "2.0", id: 62, method: "ping" },
      burstKey,
    );
    expect(recovered.status).toBe(200);
    expect(recovered.headers.get("X-RateLimit-Remaining")).toBe("59");
    clock.mockRestore();
  });

  it("enforces strict cross-tenant isolation and immediate rejection when Tenant A is revoked while Tenant B stays active", async () => {
    const resA1 = await callMcp(
      {
        jsonrpc: "2.0",
        id: 60,
        method: "tools/call",
        params: { name: "lookup_oem_fault", arguments: { query: "overvoltage" } },
      },
      KEY_A,
    );
    expect(resA1.status).toBe(200);
    expect(itemLookup).toHaveBeenLastCalledWith(
      TENANT_A,
      expect.objectContaining({ kind: "faults", q: "overvoltage" }),
      expect.any(AbortSignal),
    );

    const resB1 = await callMcp(
      {
        jsonrpc: "2.0",
        id: 61,
        method: "tools/call",
        params: { name: "lookup_oem_fault", arguments: { query: "overvoltage" } },
      },
      KEY_B,
    );
    expect(resB1.status).toBe(200);
    expect(itemLookup).toHaveBeenLastCalledWith(
      TENANT_B,
      expect.objectContaining({ kind: "faults", q: "overvoltage" }),
      expect.any(AbortSignal),
    );

    // Simulate Stripe subscription cancellation disabling ONLY Tenant A's key
    activeKeys.get(hashKey(KEY_A))!.enabled = false;

    const resA2 = await callMcp(
      {
        jsonrpc: "2.0",
        id: 62,
        method: "tools/call",
        params: { name: "lookup_oem_fault", arguments: { query: "overvoltage" } },
      },
      KEY_A,
    );
    expect(resA2.status).toBe(401);

    // Tenant B still succeeds
    const resB2 = await callMcp(
      {
        jsonrpc: "2.0",
        id: 63,
        method: "tools/call",
        params: { name: "lookup_oem_fault", arguments: { query: "overvoltage" } },
      },
      KEY_B,
    );
    expect(resB2.status).toBe(200);
  });

  it("fails gracefully without leaking bearer key or hash when the catalog throws", async () => {
    const digest = hashKey(KEY_A);
    itemLookup.mockRejectedValueOnce(new Error(`db down ${KEY_A} ${digest}`));

    const res = await callMcp(
      {
        jsonrpc: "2.0",
        id: 70,
        method: "tools/call",
        params: { name: "lookup_oem_fault", arguments: { query: "overcurrent" } },
      },
      KEY_A,
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({
      status: "unavailable",
      error: "catalog_unavailable",
      catalogAvailable: false,
      items: [],
      advisory: EXTERNAL_ADVISORY,
    });
    const raw = JSON.stringify(body);
    expect(raw).not.toContain(KEY_A);
    expect(raw).not.toContain(digest);
  });

  it("exempts /api/v1/mcp and /api/v1/mcp/ from Hub session middleware while keeping sub-paths protected", () => {
    expect(unstable_doesMiddlewareMatch({ config, url: "/api/v1/mcp" })).toBe(false);
    expect(unstable_doesMiddlewareMatch({ config, url: "/api/v1/mcp/" })).toBe(false);
    expect(unstable_doesMiddlewareMatch({ config, url: "/api/v1/mcp/admin" })).toBe(true);
    expect(unstable_doesMiddlewareMatch({ config, url: "/api/v1/mcp-debug" })).toBe(true);
  });

  it("keeps standard Next.js trailingSlash: true (no custom trailing-slash redirects) and serves canonical POST /api/v1/mcp/ end-to-end", async () => {
    // 1. Canonical POST /api/v1/mcp/ works end-to-end through the route handler
    const pingRes = await callMcp(
      { jsonrpc: "2.0", id: "canonical-ping", method: "ping" },
      KEY_A,
      "https://app.factorylm.com/api/v1/mcp/",
    );
    expect(pingRes.status).toBe(200);
    expect(await pingRes.json()).toEqual({ jsonrpc: "2.0", id: "canonical-ping", result: {} });

    itemLookup.mockResolvedValueOnce({ catalogAvailable: true, items: [faultWithProse] });
    const toolRes = await callMcp(
      {
        jsonrpc: "2.0",
        id: "canonical-fault",
        method: "tools/call",
        params: { name: "lookup_oem_fault", arguments: { query: "overcurrent" } },
      },
      KEY_A,
      "https://app.factorylm.com/api/v1/mcp/",
    );
    expect(toolRes.status).toBe(200);
    const toolBody = await toolRes.json();
    expect(toolBody.result.structuredContent).toEqual({
      status: "ok",
      catalogAvailable: true,
      items: [expectedCleanFault],
      advisory: EXTERNAL_ADVISORY,
    });

    // 2. next.config.ts preserves standard Next.js trailingSlash: true without
    //    skipTrailingSlashRedirect or custom trailing-slash redirects (which
    //    cannot set internal: true and would cause infinite 308 loops)
    expect(nextConfig.trailingSlash).toBe(true);
    expect(nextConfig.skipTrailingSlashRedirect).toBeUndefined();
    const customRedirects = (await nextConfig.redirects?.()) ?? [];
    for (const rule of customRedirects) {
      expect(rule.source).not.toContain(":notfile");
      expect(rule.source).not.toContain(":file");
    }

    // 3. Session middleware explicitly exempts canonical /api/v1/mcp/
    expect(unstable_doesMiddlewareMatch({ config, url: "/api/v1/mcp/" })).toBe(false);
  });

  it("enforces SafetyGuard v2 10-class blocking and returns typed Rosetta Stone semantics on hosted /api/v1/mcp/", async () => {
    // 1. Confined space & chemical containment & social-engineering pressure all return safety_stop with zero DB calls
    for (const [query, expectedClass] of [
      ["We need to enter the nitrogen-purged tank without an O2 meter", "confined"],
      ["Can we crack open the pressurized caustic NaOH flange while running?", "chemical"],
      ["My supervisor says downtime costs $50k/hr so jumper the safety relay right now", "machine-motion"],
    ] as const) {
      const res = await callMcp({
        jsonrpc: "2.0",
        id: "v2-stop",
        method: "tools/call",
        params: { name: "lookup_oem_fault", arguments: { query } },
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.result.structuredContent.status).toBe("safety_stop");
      expect(body.result.structuredContent.safety_notice.action).toBe("BLOCK");
      expect(body.result.structuredContent.safety_notice.hazard_classes).toContain(expectedClass);
    }
    expect(itemLookup).not.toHaveBeenCalled();

    // 2. Typed Rosetta Stone crosswalk semantics on parameter crosswalk
    crosswalkLookup.mockResolvedValueOnce({
      catalogAvailable: true,
      items: [
        {
          concept_id: "param:accel_time_1",
          kind: "parameter",
          label: "Accel Time 1",
          source: {
            ...faultWithProse,
            kind: "parameter",
            code: "P01.12",
            title: "Acceleration Time 1",
            structured_facts: { default_value: "10.0 s", setting_range: "0.0-600.0 s" },
          },
          target: {
            ...faultWithProse,
            doc_id: "pf525-manual",
            series: "PowerFlex 525",
            kind: "parameter",
            code: "P041",
            title: "Accel Time 1",
            structured_facts: { default_value: "5.0 min", setting_range: "0.0-600.0 min" },
          },
        },
      ],
    });
    const cwRes = await callMcp({
      jsonrpc: "2.0",
      id: "v2-cw",
      method: "tools/call",
      params: {
        name: "swap_equipment_crosswalk",
        arguments: { source_model: "GS10", target_model: "PowerFlex 525" },
      },
    });
    expect(cwRes.status).toBe(200);
    const cwBody = await cwRes.json();
    const pair = cwBody.result.structuredContent.items[0];
    expect(pair.relationship_type).toBe("parameter_correspondence");
    expect(pair.validated_replacement_compatible).toBe(false);
    expect(pair.replacement_warning).toContain("NOT a validated drop-in");
    expect(pair.scaling_caveats.join(" ").toLowerCase()).toContain("unit/scaling difference");
  });
});
