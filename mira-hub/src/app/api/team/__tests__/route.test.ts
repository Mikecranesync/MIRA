// #4370 — a missing RESEND_API_KEY must not silently read back as "Invite
// sent". Covers the POST /api/team send-failure surfacing without a real DB
// or a real Resend call.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/session", () => ({ sessionOr401: vi.fn() }));
vi.mock("@/lib/db", () => ({ default: { query: vi.fn() } }));
vi.mock("@/lib/users", () => ({
  createMagicToken: vi.fn(async () => "tok-123"),
  ensureSchema: vi.fn(async () => undefined),
}));

import { POST } from "../route";
import { sessionOr401 } from "@/lib/session";
import { createMagicToken } from "@/lib/users";
import pool from "@/lib/db";

const TENANT = "tenant-1";
const session = {
  userId: "u_admin",
  tenantId: TENANT,
  email: "admin@example.com",
  status: "approved",
  plan: "plant_team",
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const queryMock = (pool as any).query as ReturnType<typeof vi.fn>;
let txClientQuery: ReturnType<typeof vi.fn>;
let txClientRelease: ReturnType<typeof vi.fn>;

function postReq(body: Record<string, unknown>) {
  return new Request("http://t/api/team", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.NEON_DATABASE_URL = "postgres://test";
  delete process.env.RESEND_API_KEY;
  vi.mocked(sessionOr401).mockResolvedValue(session as never);
  queryMock.mockImplementation((sql: string) => {
    if (/SELECT role, status/.test(sql)) return Promise.resolve({ rows: [{ role: "owner", status: "approved" }] });
    if (/SELECT id, tenant_id/.test(sql)) return Promise.resolve({ rows: [] });
    return Promise.resolve({ rows: [] });
  });
  txClientQuery = vi.fn(async (sql: string) => {
    if (/used_seats/.test(sql)) return { rows: [{ used_seats: 2 }] };
    return { rows: [] };
  });
  txClientRelease = vi.fn();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (pool as any).connect = vi.fn(async () => ({ query: txClientQuery, release: txClientRelease }));
});

describe("POST /api/team — invite send-failure surfacing & Plant Team seat caps", () => {
  it("surfaces emailSent:false and a warning when no email provider is configured", async () => {
    const res = await POST(postReq({ email: "tech@example.com", role: "technician" }));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ ok: true, emailSent: false });
    expect(body.warning).toMatch(/no email provider is configured/i);
    // Verify seat count uses canonical hub_magic_tokens (purpose='invite') and
    // createMagicToken runs inside the advisory-locked transaction BEFORE COMMIT.
    const seatSql = txClientQuery.mock.calls.find(([sql]) => /used_seats/.test(String(sql)))?.[0];
    expect(String(seatSql)).toContain("hub_magic_tokens");
    expect(String(seatSql)).toContain("purpose = 'invite'");
    expect(String(seatSql)).not.toMatch(/\bFROM magic_tokens\b/);
    expect(vi.mocked(createMagicToken)).toHaveBeenCalledWith(
      "tech@example.com",
      expect.objectContaining({
        tenantId: TENANT,
        role: "technician",
        invitedBy: "u_admin",
        client: expect.objectContaining({ query: txClientQuery }),
      }),
    );
    expect(txClientQuery).toHaveBeenCalledWith("COMMIT");
    expect(txClientRelease).toHaveBeenCalledTimes(1);
  });

  it("never logs the bearer invite URL/token when email is not configured", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await POST(postReq({ email: "tech3@example.com", role: "technician" }));
      const text = await res.text();
      const allLoggedText = [...logSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls]
        .flat()
        .map((v) => String(v))
        .join("\n");
      expect(allLoggedText).not.toMatch(/tok-123/);
      expect(allLoggedText).not.toMatch(/token=/);
      expect(allLoggedText).not.toMatch(/magic\?token/);
      expect(text).not.toMatch(/tok-123/);
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("does not warn when RESEND_API_KEY is configured and the send succeeds", async () => {
    process.env.RESEND_API_KEY = "re_test_key";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;
    try {
      const res = await POST(postReq({ email: "tech2@example.com", role: "technician" }));
      const body = await res.json();
      expect(body).toMatchObject({ ok: true, emailSent: true });
      expect(body.warning).toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
      delete process.env.RESEND_API_KEY;
    }
  });

  it("blocks Solo Tech accounts from inviting teammates (403 plan_upgrade_required)", async () => {
    vi.mocked(sessionOr401).mockResolvedValue({
      ...session,
      plan: "solo_tech",
    } as never);
    const res = await POST(postReq({ email: "extra@example.com", role: "technician" }));
    const body = await res.json();
    expect(res.status).toBe(403);
    expect(body.code).toBe("plan_upgrade_required");
  });

  it("enforces the Plant Team 10-seat cap transactionally (409 seat_limit_reached)", async () => {
    txClientQuery.mockImplementation(async (sql: string) => {
      if (/used_seats/.test(sql)) return { rows: [{ used_seats: 10 }] };
      return { rows: [] };
    });
    const res = await POST(postReq({ email: "eleventh@example.com", role: "technician" }));
    const body = await res.json();
    expect(res.status).toBe(409);
    expect(body.code).toBe("seat_limit_reached");
    expect(body.max_seats).toBe(10);
    expect(txClientQuery).toHaveBeenCalledWith(
      expect.stringContaining("pg_advisory_xact_lock"),
      [TENANT],
    );
    expect(vi.mocked(createMagicToken)).not.toHaveBeenCalled();
    expect(txClientRelease).toHaveBeenCalledTimes(1);
  });

  it("rolls back instead of treating an absent count as a free seat", async () => {
    txClientQuery.mockResolvedValue({ rows: [] });
    const res = await POST(postReq({ email: "missing-count@example.com", role: "technician" }));
    expect(res.status).toBe(500);
    expect(txClientQuery).toHaveBeenCalledWith("ROLLBACK");
    expect(txClientRelease).toHaveBeenCalledOnce();
    expect(createMagicToken).not.toHaveBeenCalled();
  });

  it("fails closed with 503 when pool.connect is unavailable for a seat-capped plan", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    delete (pool as any).connect;
    const res = await POST(postReq({ email: "no-tx@example.com", role: "technician" }));
    const body = await res.json();
    expect(res.status).toBe(503);
    expect(body.code).toBe("seat_enforcement_unavailable");
    expect(vi.mocked(createMagicToken)).not.toHaveBeenCalled();
  });
});
