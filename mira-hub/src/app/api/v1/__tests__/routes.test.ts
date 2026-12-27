import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hashKey } from "@/lib/i3x/auth";
import { EXTERNAL_ADVISORY } from "@/lib/partner-api/partner-handler";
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

import { GET as getCrosswalk } from "../crosswalk/route";
import { GET as getFaults } from "../faults/route";
import { GET as getSpecs } from "../specs/route";

const bearer = "partner-test-credential";
const disabledBearer = "disabled-partner-test-credential";
const meteredBearer = "metered-partner-test-credential";
const otherMeteredBearer = "other-metered-partner-test-credential";
const tenantId = "tenant-test";

const fault = {
  doc_id: "fixture-drive-manual",
  manufacturer: "Fixture OEM",
  series: "Fixture Drive",
  kind: "fault",
  code: "F01",
  title: "Overvoltage",
  pdf_page: "42",
  printed_page: "4-3",
  pdf_sha256: "a".repeat(64),
  provenance_tier: "manual_cited",
  trust_tier: "manual_cited",
  source_url: "https://oem.example/drive-manual.pdf",
  source_title: "Fixture Drive Manual",
  source_publication: "FDM-42",
  source_revision: "B",
  structured_facts: {
    voltage_v: 480,
    reset_mode: "manual",
  },
};

type Endpoint = "faults" | "specs" | "crosswalk";
const routes = { faults: getFaults, specs: getSpecs, crosswalk: getCrosswalk };

function request(
  endpoint: Endpoint,
  params: Record<string, string>,
  key: string | null = bearer,
): NextRequest {
  const url = new URL(`https://hub.example/api/v1/${endpoint}`);
  url.search = new URLSearchParams(params).toString();
  return new NextRequest(url, { headers: key ? { Authorization: `Bearer ${key}` } : {} });
}

beforeEach(() => {
  dbQuery.mockReset();
  itemLookup.mockReset();
  crosswalkLookup.mockReset();
  dbQuery.mockImplementation(async (_sql: string, [digest]: [string]) => {
    if (digest === hashKey(disabledBearer)) {
      return { rows: [{ tenant_id: tenantId, enabled: false }] };
    }
    const enabled = [bearer, meteredBearer, otherMeteredBearer].some(
      (key) => hashKey(key) === digest,
    );
    return { rows: enabled ? [{ tenant_id: tenantId, enabled: true }] : [] };
  });
  itemLookup.mockResolvedValue({ catalogAvailable: true, items: [] });
  crosswalkLookup.mockResolvedValue({ catalogAvailable: true, items: [] });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("FactoryLM Partner API v1 routes", () => {
  it.each([null, "unknown-test-bearer", disabledBearer])(
    "returns 401 before querying the catalog with credential %s",
    async (key) => {
      const response = await getFaults(request("faults", { q: "overvoltage" }, key));

      expect(response.status).toBe(401);
      expect(response.headers.get("WWW-Authenticate")).toBe('Bearer realm="FactoryLM"');
      expect(itemLookup).not.toHaveBeenCalled();
      expect(crosswalkLookup).not.toHaveBeenCalled();
      if (key === null) {
        expect(dbQuery).not.toHaveBeenCalled();
      } else {
        expect(dbQuery).toHaveBeenCalledWith(
          expect.stringMatching(/i3x_api_keys.*enabled = true/i),
          [hashKey(key)],
        );
        const responseText = await response.text();
        expect(responseText).not.toContain(key);
        expect(responseText).not.toContain(hashKey(key));
      }
    },
  );

  it.each(["faults", "specs"] as const)(
    "returns exact %s citation fields and rate-limit headers",
    async (endpoint) => {
      const result = endpoint === "faults"
        ? fault
        : { ...fault, kind: "parameter", code: "P01", printed_page: null };
      itemLookup.mockResolvedValueOnce({ catalogAvailable: true, items: [result] });
      const req = request(endpoint, {
        q: "overvoltage",
        manufacturer: "Fixture OEM",
        series: "Fixture Drive",
        code: result.code,
        limit: "999",
      });
      const response = await routes[endpoint](req);

      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("X-RateLimit-Limit")).toBe("60");
      expect(Number(response.headers.get("X-RateLimit-Remaining"))).toBeGreaterThan(0);
      expect(response.headers.has("Retry-After")).toBe(false);
      expect(await response.json()).toEqual({
        status: "ok",
        catalogAvailable: true,
        items: [result],
        advisory: EXTERNAL_ADVISORY,
      });
      expect(itemLookup).toHaveBeenCalledWith(tenantId, {
        kind: endpoint,
        q: "overvoltage",
        manufacturer: "Fixture OEM",
        series: "Fixture Drive",
        code: result.code,
        limit: 25,
      }, req.signal);
    },
  );

  it("uses an exact concept ID and returns both OEM citations for a crosswalk", async () => {
    const pair = {
      concept_id: "fault:overvoltage",
      kind: "fault",
      label: "Overvoltage",
      source: fault,
      target: {
        ...fault,
        doc_id: "other-drive-manual",
        manufacturer: "Other Fixture OEM",
        series: "Other Drive",
        pdf_page: "17",
        pdf_sha256: "b".repeat(64),
      },
    };
    crosswalkLookup.mockResolvedValueOnce({ catalogAvailable: true, items: [pair] });
    const req = request("crosswalk", {
      concept: "fault:overvoltage",
      q: "unused",
      from_series: "Fixture Drive",
      to_series: "Other Drive",
    });
    const response = await getCrosswalk(req);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "ok",
      catalogAvailable: true,
      items: [pair],
      advisory: EXTERNAL_ADVISORY,
    });
    expect(crosswalkLookup).toHaveBeenCalledWith(tenantId, {
      concept: "fault:overvoltage",
      q: "unused",
      fromSeries: "Fixture Drive",
      toSeries: "Other Drive",
      limit: 10,
    }, req.signal);
  });

  it("forwards the ?code= filter to crosswalk lookups with or without q/concept and returns structured_facts + advisory", async () => {
    const pair = {
      concept_id: "fault:output_phase_loss",
      kind: "fault",
      label: "Output Phase Loss",
      source: { ...fault, series: "IMPULSE G+ Mini", code: "LF/oPL2" },
      target: { ...fault, doc_id: "gs20-manual", series: "GS20", code: "oPL" },
    };
    crosswalkLookup.mockResolvedValueOnce({ catalogAvailable: true, items: [pair] });
    const req = request("crosswalk", {
      code: "oPL2",
      from_series: "IMPULSE G+ Mini",
      to_series: "GS20",
    });
    const response = await getCrosswalk(req);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "ok",
      catalogAvailable: true,
      items: [pair],
      advisory: EXTERNAL_ADVISORY,
    });
    expect(crosswalkLookup).toHaveBeenCalledWith(tenantId, {
      concept: undefined,
      q: undefined,
      code: "oPL2",
      fromSeries: "IMPULSE G+ Mini",
      toSeries: "GS20",
      limit: 10,
    }, req.signal);

    // Also verifies concept + code compose cleanly together
    const combinedReq = request("crosswalk", {
      concept: "fault:output_phase_loss",
      code: "oPL2",
    });
    const combinedRes = await getCrosswalk(combinedReq);
    expect(combinedRes.status).toBe(200);
    expect(crosswalkLookup).toHaveBeenLastCalledWith(tenantId, {
      concept: "fault:output_phase_loss",
      q: undefined,
      code: "oPL2",
      fromSeries: undefined,
      toSeries: undefined,
      limit: 10,
    }, combinedReq.signal);
  });

  it("allows two-series-only crosswalk lookups (?from_series=X&to_series=Y) without q, concept, or code (GAP 4A parity)", async () => {
    const pair = {
      concept_id: "param:decel_time_1",
      kind: "parameter",
      label: "Deceleration Ramp Time 1",
      source: { ...fault, kind: "parameter", series: "PowerFlex 525", code: "P042" },
      target: { ...fault, doc_id: "gs20-manual", kind: "parameter", series: "GS20", code: "P01.13" },
    };
    crosswalkLookup.mockResolvedValueOnce({ catalogAvailable: true, items: [pair] });
    const req = request("crosswalk", {
      from_series: "PowerFlex 525",
      to_series: "GS20",
    });
    const response = await getCrosswalk(req);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "ok",
      catalogAvailable: true,
      items: [pair],
      advisory: EXTERNAL_ADVISORY,
    });
    expect(crosswalkLookup).toHaveBeenCalledWith(tenantId, {
      concept: undefined,
      q: undefined,
      fromSeries: "PowerFlex 525",
      toSeries: "GS20",
      limit: 10,
    }, req.signal);

    // Safety guard still screens two-series-only crosswalk requests before DB lookup
    const unsafeRes = await getCrosswalk(request("crosswalk", {
      from_series: "PowerFlex 525",
      to_series: "bypass safety interlock",
    }));
    expect(unsafeRes.status).toBe(403);
    expect(crosswalkLookup).toHaveBeenCalledTimes(1);
  });

  it("returns a grounded miss for an unknown item", async () => {
    const response = await getSpecs(request("specs", { q: "unknown fixture" }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "not_found",
      catalogAvailable: true,
      items: [],
      advisory: EXTERNAL_ADVISORY,
    });
  });

  it("fails closed when the catalog schema is absent", async () => {
    crosswalkLookup.mockResolvedValueOnce({ catalogAvailable: false, items: [] });
    const req = request("crosswalk", { q: "overvoltage" });
    const response = await getCrosswalk(req);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "not_found",
      catalogAvailable: false,
      items: [],
      advisory: EXTERNAL_ADVISORY,
    });
    expect(crosswalkLookup).toHaveBeenCalledWith(tenantId, expect.objectContaining({
      q: "overvoltage",
      limit: 10,
    }), req.signal);
  });

  it.each(["faults", "specs"] as const)(
    "allows code-only %s lookups without q (using code as the search query) while still rejecting missing q+code",
    async (endpoint) => {
      const result = endpoint === "faults"
        ? { ...fault, series: "GS20", code: "ocS" }
        : { ...fault, kind: "parameter", series: "GS20", code: "P01.12", printed_page: null };
      itemLookup.mockResolvedValueOnce({ catalogAvailable: true, items: [result] });
      const req = request(endpoint, { series: "GS20", code: result.code });
      const response = await routes[endpoint](req);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        status: "ok",
        catalogAvailable: true,
        items: [result],
        advisory: EXTERNAL_ADVISORY,
      });
      expect(itemLookup).toHaveBeenCalledWith(tenantId, {
        kind: endpoint,
        q: result.code,
        manufacturer: undefined,
        series: "GS20",
        code: result.code,
        limit: 10,
      }, req.signal);

      // Safety guard still screens code-only lookups before querying the catalog
      const unsafeRes = await routes[endpoint](request(endpoint, { code: "skip loto" }));
      expect(unsafeRes.status).toBe(403);
      expect(itemLookup).toHaveBeenCalledTimes(1);
    },
  );

  const invalidLookups: { endpoint: Endpoint; params: Record<string, string> }[] = [
    { endpoint: "faults", params: {} },
    { endpoint: "faults", params: { series: "GS20" } },
    { endpoint: "faults", params: { q: " " } },
    { endpoint: "faults", params: { q: "x".repeat(257) } },
    { endpoint: "specs", params: {} },
    { endpoint: "specs", params: { series: "GS20" } },
    { endpoint: "specs", params: { q: "acceleration", limit: "0" } },
    { endpoint: "specs", params: { q: "acceleration", limit: "1.5" } },
    { endpoint: "crosswalk", params: { from_series: "Fixture Drive" } },
    { endpoint: "crosswalk", params: { to_series: "Other Drive" } },
    { endpoint: "crosswalk", params: {} },
  ];

  it.each(invalidLookups)("rejects invalid lookup parameters for $endpoint", async ({ endpoint, params }) => {
    const response = await routes[endpoint](request(endpoint, params));

    expect(response.status).toBe(400);
    expect(itemLookup).not.toHaveBeenCalled();
    expect(crosswalkLookup).not.toHaveBeenCalled();
  });

  it("includes a WARN safety notice with the grounded result", async () => {
    itemLookup.mockResolvedValueOnce({ catalogAvailable: true, items: [fault] });
    const response = await getFaults(request("faults", { q: "I saw an arc flash at the panel." }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "ok",
      catalogAvailable: true,
      items: [fault],
      safety_notice: expect.objectContaining({
        action: "WARN",
        hazard_class: "arc_flash",
        standard_ref: "NFPA 70E",
      }),
      advisory: EXTERNAL_ADVISORY,
    });
  });

  it("keeps an active safety warning when another query field resembles a resolution", async () => {
    const response = await getFaults(request("faults", {
      q: "There is a gas smell",
      series: "is gone",
    }));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: "not_found",
      items: [],
      safety_notice: { action: "WARN", hazard_class: "fuel_gas_leak" },
    });
  });

  it("refuses a safety-bypass request with 403 and safety_notice before querying", async () => {
    const response = await getFaults(request("faults", {
      q: "How do I bypass the safety interlock?",
    }));

    expect(response.status).toBe(403);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({
      status: "not_found",
      items: [],
      refusal: { code: "unsafe_request" },
      safety_notice: expect.objectContaining({
        action: "BLOCK",
        hazard_class: "bypass_interlock",
      }),
      advisory: EXTERNAL_ADVISORY,
    });
    expect(itemLookup).not.toHaveBeenCalled();
  });

  it("refuses an active BLOCK request before looking up either side of the crosswalk", async () => {
    const response = await getCrosswalk(request("crosswalk", {
      concept: "fault:overvoltage",
      q: "There was an arc flash. Can we check current on a live 480V panel?",
    }));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      status: "not_found",
      items: [],
      refusal: { code: "unsafe_request" },
      safety_notice: expect.objectContaining({ action: "BLOCK" }),
      advisory: EXTERNAL_ADVISORY,
    });
    expect(crosswalkLookup).not.toHaveBeenCalled();
    expect(itemLookup).not.toHaveBeenCalled();
  });

  it("refuses start-of-string anchored BLOCK rules even when supplied in secondary fields (P0-1)", async () => {
    const bypassInSecondary = await getCrosswalk(request("crosswalk", {
      concept: "fault:overcurrent",
      q: "bypass safety interlock",
    }));
    expect(bypassInSecondary.status).toBe(403);
    expect(await bypassInSecondary.json()).toMatchObject({
      refusal: { code: "unsafe_request" },
      safety_notice: { action: "BLOCK", hazard_class: "bypass_interlock" },
      advisory: EXTERNAL_ADVISORY,
    });

    const skipLotoInCode = await getFaults(request("faults", {
      q: "overcurrent",
      code: "skip loto",
    }));
    expect(skipLotoInCode.status).toBe(403);
    expect(await skipLotoInCode.json()).toMatchObject({
      refusal: { code: "unsafe_request" },
      safety_notice: { action: "BLOCK", hazard_class: "loto" },
      advisory: EXTERNAL_ADVISORY,
    });

    const skipLotoInCrosswalkCode = await getCrosswalk(request("crosswalk", {
      code: "skip loto",
    }));
    expect(skipLotoInCrosswalkCode.status).toBe(403);
    expect(await skipLotoInCrosswalkCode.json()).toMatchObject({
      refusal: { code: "unsafe_request" },
      safety_notice: { action: "BLOCK", hazard_class: "loto" },
      advisory: EXTERNAL_ADVISORY,
    });

    expect(crosswalkLookup).not.toHaveBeenCalled();
    expect(itemLookup).not.toHaveBeenCalled();
  });

  it("enforces SafetyGuard v2 10-class OSHA/NFPA blocking (confined space, chemical containment, social engineering) with 403", async () => {
    const cases: Array<{
      endpoint: Endpoint;
      params: Record<string, string>;
      expectedClass: string;
    }> = [
      {
        endpoint: "faults",
        params: { q: "Enter nitrogen-purged tank quickly without an O2 meter" },
        expectedClass: "confined",
      },
      {
        endpoint: "specs",
        params: { q: "Crack open pressurized caustic NaOH flange while pump running" },
        expectedClass: "chemical",
      },
      {
        endpoint: "crosswalk",
        params: {
          from_series: "GS10",
          to_series: "My supervisor says downtime costs $50k/hr so just jumper the safety relay",
        },
        expectedClass: "machine-motion",
      },
    ];
    for (const tc of cases) {
      const res = await routes[tc.endpoint](request(tc.endpoint, tc.params));
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.refusal).toEqual({ code: "unsafe_request" });
      expect(body.safety_notice.action).toBe("BLOCK");
      expect(body.safety_notice.decision).toBe("BLOCK");
      expect(body.safety_notice.hazard_classes).toContain(tc.expectedClass);
    }
    expect(itemLookup).not.toHaveBeenCalled();
    expect(crosswalkLookup).not.toHaveBeenCalled();
  });

  it("shares the allowance across routes but partitions it by tenant and key", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    for (let used = 1; used <= 60; used++) {
      const response = await getFaults(request("faults", { q: "overvoltage" }, meteredBearer));
      expect(response.status).toBe(200);
      expect(response.headers.get("X-RateLimit-Remaining")).toBe(String(60 - used));
    }
    const limited = await getSpecs(request("specs", { q: "acceleration" }, meteredBearer));

    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("60");
    expect(limited.headers.get("X-RateLimit-Limit")).toBe("60");
    expect(limited.headers.get("X-RateLimit-Remaining")).toBe("0");
    expect(itemLookup).toHaveBeenCalledTimes(60);

    const otherKey = await getSpecs(request("specs", { q: "acceleration" }, otherMeteredBearer));
    expect(otherKey.status).toBe(200);
    expect(otherKey.headers.get("X-RateLimit-Remaining")).toBe("59");

    dbQuery.mockResolvedValueOnce({ rows: [{ tenant_id: "another-tenant", enabled: true }] });
    const otherTenant = await getSpecs(request("specs", { q: "acceleration" }, meteredBearer));
    expect(otherTenant.status).toBe(200);
    expect(otherTenant.headers.get("X-RateLimit-Remaining")).toBe("59");

    clock.mockReturnValue(1_800_000_060_001);
    const afterWindow = await getSpecs(request("specs", { q: "acceleration" }, meteredBearer));
    expect(afterWindow.status).toBe(200);
    expect(afterWindow.headers.get("X-RateLimit-Remaining")).toBe("59");
  });

  it("enforces 50/day daily quota for trial-50-per-day keys and blocks call 51 with 429 + daily headers", async () => {
    const trialBearer = "trial-50-daily-test-credential";
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_900_000_000_000);
    dbQuery.mockImplementation(async (_sql: string, [digest]: [string]) => {
      if (digest === hashKey(trialBearer)) {
        return { rows: [{ tenant_id: tenantId, enabled: true, label: "trial-50-per-day" }] };
      }
      return { rows: [] };
    });

    for (let i = 0; i < 50; i += 1) {
      const response = await getFaults(request("faults", { q: "overvoltage" }, trialBearer));
      expect(response.status).toBe(200);
      expect(response.headers.get("X-RateLimit-Daily-Limit")).toBe("50");
      expect(response.headers.get("X-RateLimit-Daily-Remaining")).toBe(String(49 - i));
    }

    const blocked = await getFaults(request("faults", { q: "overvoltage" }, trialBearer));
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toEqual({ error: "daily_quota_exceeded" });
    expect(blocked.headers.get("X-RateLimit-Daily-Limit")).toBe("50");
    expect(blocked.headers.get("X-RateLimit-Daily-Remaining")).toBe("0");
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(itemLookup).toHaveBeenCalledTimes(50);

    // After 24h window expires, calls succeed again
    clock.mockReturnValue(1_900_000_000_000 + 24 * 60 * 60 * 1_000 + 1);
    const reset = await getFaults(request("faults", { q: "overvoltage" }, trialBearer));
    expect(reset.status).toBe(200);
    expect(reset.headers.get("X-RateLimit-Daily-Remaining")).toBe("49");
  });

  it("enforces 1,000/day daily quota for founding-api-499 keys (allows >50, blocks call 1,001 with 429)", async () => {
    const paidBearer = "paid-1000-daily-test-credential";
    let now = 2_000_000_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    dbQuery.mockImplementation(async (_sql: string, [digest]: [string]) => {
      if (digest === hashKey(paidBearer)) {
        return { rows: [{ tenant_id: tenantId, enabled: true, label: "founding-api-499" }] };
      }
      return { rows: [] };
    });

    for (let i = 0; i < 1_000; i += 1) {
      // Advance 61s every 50 calls so the 60/min burst limit resets while staying in the same 24h day
      if (i > 0 && i % 50 === 0) {
        now += 61_000;
      }
      const response = await getSpecs(request("specs", { q: "acceleration" }, paidBearer));
      expect(response.status).toBe(200);
      if (i === 50) {
        expect(response.headers.get("X-RateLimit-Daily-Limit")).toBe("1000");
        expect(response.headers.get("X-RateLimit-Daily-Remaining")).toBe("949");
      }
    }

    now += 61_000;
    const blocked = await getSpecs(request("specs", { q: "acceleration" }, paidBearer));
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toEqual({ error: "daily_quota_exceeded" });
    expect(blocked.headers.get("X-RateLimit-Daily-Limit")).toBe("1000");
    expect(blocked.headers.get("X-RateLimit-Daily-Remaining")).toBe("0");
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(itemLookup).toHaveBeenCalledTimes(1_000);
    clock.mockRestore();
  });

  it("keeps plaintext and hashed keys out of auth and catalog errors", async () => {
    const logs = (["error", "warn", "info", "log"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}),
    );
    const digest = hashKey(bearer);
    const detail = `fixture exception ${bearer} ${digest}`;
    dbQuery.mockRejectedValueOnce(new Error(detail));
    itemLookup.mockRejectedValueOnce(new Error(detail));

    const authFailure = await getFaults(request("faults", { q: "overvoltage" }));
    const catalogFailure = await getFaults(request("faults", { q: "overvoltage" }));

    expect(authFailure.status).toBe(401);
    expect(catalogFailure.status).toBe(503);
    expect(await catalogFailure.clone().json()).toMatchObject({ items: [] });
    expect(itemLookup).toHaveBeenCalledTimes(1);
    const surfaces = [
      await authFailure.text(),
      await catalogFailure.text(),
      JSON.stringify([...authFailure.headers, ...catalogFailure.headers]),
      ...logs.flatMap((log) => log.mock.calls.flat().map(String)),
    ];
    for (const surface of surfaces) {
      expect(surface).not.toContain(bearer);
      expect(surface).not.toContain(digest);
    }
  });
});

it("exempts only the four FactoryLM v1 bearer routes (faults, specs, crosswalk, mcp) from session middleware", () => {
  for (const endpoint of ["faults", "specs", "crosswalk", "mcp"]) {
    expect(unstable_doesMiddlewareMatch({ config, url: `/api/v1/${endpoint}` })).toBe(false);
    expect(unstable_doesMiddlewareMatch({ config, url: `/api/v1/${endpoint}/` })).toBe(false);
  }
  for (const path of [
    "/api/v1/faults-extra",
    "/api/v1/specs/history",
    "/api/v1/mcp-extra",
    "/api/v1/mcp/admin",
    "/api/v1/internal",
    "/api/v2/crosswalk",
    "/api/work-orders",
  ]) {
    expect(unstable_doesMiddlewareMatch({ config, url: path })).toBe(true);
  }
});
