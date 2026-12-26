// #4731: PATCH /api/work-orders/[id] status handling. "closed" (sent by the
// phone's "Close & archive") must close the order; an unknown value must be a
// 400 naming the allowed values, decided before any query runs.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest, NextResponse } from "next/server";

vi.mock("@/lib/session", () => ({ sessionOr401: vi.fn() }));
vi.mock("@/lib/capabilities", () => ({ requireCapability: vi.fn(() => null) }));
vi.mock("@/lib/tenant-context", () => ({ withTenantContext: vi.fn() }));

import { PATCH } from "@/app/api/work-orders/[id]/route";
import { sessionOr401 } from "@/lib/session";
import { requireCapability } from "@/lib/capabilities";
import { withTenantContext } from "@/lib/tenant-context";

const ID = "11111111-2222-3333-4444-555555555555";
const TENANT = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const params = Promise.resolve({ id: ID });
const PRIORITIES = ["low", "medium", "high", "critical"] as const;

const current = { title: "Pump down", description: null, fault_description: "Trip", resolution: "Reset" };

function wire() {
  const query = vi.fn(async (sql: string, values: unknown[]) => {
    if (/^\s*SELECT title/.test(sql)) return { rows: [current] };
    if (/UPDATE work_orders/.test(sql)) {
      const cast = /priority = \$(\d+)::prioritylevel/.exec(sql);
      if (cast) {
        const priority = values[Number(cast[1]) - 1];
        // SQL NULL does not parse an enum token. Other invalid priority values
        // model the enum cast failure, without rejecting unrelated SET values.
        if (priority !== null && (typeof priority !== "string" || !PRIORITIES.includes(priority as typeof PRIORITIES[number]))) {
          throw Object.assign(new Error("invalid input value for enum prioritylevel"), { code: "22P02" });
        }
      }
      return { rows: [{ id: ID, status: values[2] }] };
    }
    return { rows: [] };
  });
  vi.mocked(withTenantContext).mockImplementation(
    ((_t: string, fn: (c: unknown) => unknown) => fn({ query })) as never,
  );
  return query;
}

function patch(body: unknown) {
  return PATCH(
    new NextRequest("http://t/api/work-orders/x", { method: "PATCH", body: JSON.stringify(body) }),
    { params },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("NEON_DATABASE_URL", "postgres://test");
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(requireCapability).mockReturnValue(null);
  vi.mocked(sessionOr401).mockResolvedValue({ userId: "u_1", tenantId: TENANT } as never);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("PATCH work order status (#4731)", () => {
  it("'closed' closes the order as 'completed' and stamps closed_at", async () => {
    const query = wire();
    const res = await patch({ status: "closed" });
    expect(res.status).toBe(200);
    const update = query.mock.calls.find(([sql]) => /UPDATE work_orders/.test(sql as string));
    expect(update).toBeDefined();
    expect(update![1]).toContain("completed");
    expect(update![1]).not.toContain("closed");
    expect(update![0]).toMatch(/closed_at = NOW\(\)/);
  });

  it("'completed' still works", async () => {
    wire();
    const res = await patch({ status: "completed" });
    expect(res.status).toBe(200);
  });

  it("an unknown status is a 400 with the allowed values, and no query runs", async () => {
    const query = wire();
    const res = await patch({ status: "archived" });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.allowed).toContain("completed");
    expect(body.allowed).not.toContain("closed");
    expect(query).not.toHaveBeenCalled();
  });

  it("a hostile status object is a 400, not a 500 (Codex #4766 F1)", async () => {
    const query = wire();
    const res = await patch({ status: { toString: null } });
    expect(res.status).toBe(400);
    expect((await res.json()).allowed).toContain("completed");
    expect(query).not.toHaveBeenCalled();
  });

  it("a non-string status is a 400", async () => {
    const query = wire();
    const res = await patch({ status: 7 });
    expect(res.status).toBe(400);
    expect(query).not.toHaveBeenCalled();
  });
});

describe("PATCH work order priority (#4767)", () => {
  it.each([
    ["unknown string", "urgent"],
    ["case variant", "HIGH"],
    ["surrounding whitespace", " high "],
    ["empty string", ""],
    ["null", null],
    ["number", 7],
    ["boolean", true],
    ["array that coerces to an allowed value", ["medium"]],
    ["hostile object", { toString: null }],
  ])("rejects %s with exactly the allowed priorities before tenant access", async (_label, priority) => {
    const query = wire();
    const res = await patch({ priority });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.allowed).toHaveLength(4);
    expect(body.allowed).toEqual(expect.arrayContaining(["low", "medium", "high", "critical"]));
    expect(typeof body.error).toBe("string");
    expect(JSON.stringify(body)).not.toContain("toString");
    expect(withTenantContext).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it("rejects invalid priority before even the closure SELECT for 'closed'", async () => {
    const query = wire();
    const res = await patch({ status: "closed", priority: "urgent" });
    expect(query).not.toHaveBeenCalled();
    expect(withTenantContext).not.toHaveBeenCalled();
    expect(res.status).toBe(400);
    expect((await res.json()).allowed).toEqual(expect.arrayContaining([...PRIORITIES]));
  });

  it("retains status-validation precedence when both fields are invalid", async () => {
    const query = wire();
    const res = await patch({ status: "archived", priority: "urgent" });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.allowed).toContain("completed");
    expect(body.allowed).not.toContain("critical");
    expect(withTenantContext).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it.each(PRIORITIES)("binds valid priority '%s' unchanged with tenant and id parameters", async (priority) => {
    const query = wire();
    const res = await patch({ priority });
    expect(res.status).toBe(200);
    expect(withTenantContext).toHaveBeenCalledWith(TENANT, expect.any(Function));
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, values] = query.mock.calls[0];
    expect(sql).toMatch(/priority = \$3::prioritylevel/);
    expect(sql).toMatch(/WHERE id = \$1 AND tenant_id = \$2/);
    expect(values).toEqual([ID, TENANT, priority]);
  });

  it("leaves priority out of a title-only UPDATE", async () => {
    const query = wire();
    const res = await patch({ title: "Updated title" });
    expect(res.status).toBe(200);
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, values] = query.mock.calls[0];
    expect(sql).not.toMatch(/\bpriority\s*=/);
    expect(values).toEqual([ID, TENANT, "Updated title"]);
  });

  it("combines valid priority with normal closed/completed stamping", async () => {
    const query = wire();
    const res = await patch({ status: "closed", priority: "critical" });
    expect(res.status).toBe(200);
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0][0]).toMatch(/^\s*SELECT title/);
    expect(query.mock.calls[0][1]).toEqual([ID, TENANT]);
    const [sql, values] = query.mock.calls[1];
    expect(sql).toMatch(/closed_at = NOW\(\)/);
    expect(sql).toMatch(/priority = \$4::prioritylevel/);
    expect(values).toEqual([ID, TENANT, "completed", "critical"]);
    expect(vi.mocked(withTenantContext).mock.calls.every(([tenant]) => tenant === TENANT)).toBe(true);
  });

  it("preserves an unauthenticated response before priority validation", async () => {
    const query = wire();
    vi.mocked(sessionOr401).mockResolvedValue(NextResponse.json({ error: "Unauthorized" }, { status: 401 }) as never);
    const res = await patch({ priority: "urgent" });
    expect(res.status).toBe(401);
    expect(requireCapability).not.toHaveBeenCalled();
    expect(withTenantContext).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it("preserves capability denial before priority validation", async () => {
    const query = wire();
    vi.mocked(requireCapability).mockReturnValue(NextResponse.json({ error: "Forbidden" }, { status: 403 }));
    const res = await patch({ priority: "urgent" });
    expect(res.status).toBe(403);
    expect(requireCapability).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT }), "work_orders.update");
    expect(withTenantContext).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });
});
