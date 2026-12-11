import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

type Query = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
type TestClient = { query: Mock<Query>; release: () => void };

const { queryMock, connectMock } = vi.hoisted(() => ({
  queryMock: vi.fn<Query>(),
  connectMock: vi.fn<() => Promise<TestClient>>(),
}));
vi.mock("@/lib/db", () => ({ default: { query: queryMock, connect: connectMock } }));
vi.mock("@/lib/data-schema", () => ({ ensureDataSchema: vi.fn() }));

import {
  INVITE_MAGIC_LINK_TTL_MINUTES,
  LOGIN_MAGIC_LINK_TTL_MINUTES,
  PILOT_WINDOW_DAYS,
} from "@/lib/config";
import {
  createMagicToken,
  ensureUserAndTenant,
} from "@/lib/users";

function callMatching(pattern: RegExp): { sql: string; params: unknown[] } {
  const call = queryMock.mock.calls.find(([sql]) => pattern.test(sql));
  if (!call) throw new Error(`No query matched ${pattern}`);
  const [sql, params = []] = call;
  return { sql, params };
}

beforeEach(() => {
  vi.clearAllMocks();
  queryMock.mockResolvedValue({ rows: [] });
  connectMock.mockResolvedValue({
    query: vi.fn<Query>().mockResolvedValue({ rows: [] }),
    release: vi.fn(),
  });
});

describe("pilot invite and trial window persistence (#4362)", () => {
  it("keeps invite tokens live for the 30-day pilot window", async () => {
    await createMagicToken("invited@example.com", {
      tenantId: "tenant-1",
      role: "technician",
      invitedBy: "user-admin",
    });
    const insert = callMatching(/INSERT INTO hub_magic_tokens/);
    expect(insert.sql).toMatch(/\$6::int \* INTERVAL '1 minute'/);
    expect(insert.params[5]).toBe(INVITE_MAGIC_LINK_TTL_MINUTES);
    expect(insert.params[5]).toBe(30 * 24 * 60);
  });

  it("keeps ordinary login tokens on the 15-minute hop", async () => {
    await createMagicToken("buyer@example.com");
    const insert = callMatching(/INSERT INTO hub_magic_tokens/);
    expect(insert.params[2]).toBeNull();
    expect(insert.params[5]).toBe(LOGIN_MAGIC_LINK_TTL_MINUTES);
    expect(insert.params[5]).toBe(15);
  });

  it("creates the buyer trial for the full 30-day window", async () => {
    const clientQuery = vi.fn<Query>(async (sql) => {
      if (/INSERT INTO hub_tenants/.test(sql)) {
        return { rows: [{ id: "tenant-1" }] };
      }
      if (/INSERT INTO hub_users/.test(sql)) {
        return { rows: [{ id: "user-1", email: "buyer@example.com" }] };
      }
      return { rows: [] };
    });
    connectMock.mockResolvedValue({
      query: clientQuery,
      release: vi.fn(),
    });

    await expect(
      ensureUserAndTenant({ email: "buyer@example.com", name: "Buyer" }),
    ).resolves.toEqual({
      id: "user-1",
      tenantId: "tenant-1",
      email: "buyer@example.com",
    });

    const insert = clientQuery.mock.calls.find(([sql]) => /INSERT INTO hub_users/.test(sql));
    expect(insert).toBeTruthy();
    expect(String(insert?.[0])).toMatch(/\$6::int \* INTERVAL '1 day'/);
    expect(insert?.[1]).toEqual([
      "buyer@example.com",
      null,
      null,
      "tenant-1",
      "Buyer",
      PILOT_WINDOW_DAYS,
    ]);
  });
});
