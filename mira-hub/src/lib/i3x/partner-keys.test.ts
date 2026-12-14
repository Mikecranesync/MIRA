import { describe, expect, it, vi } from "vitest";
import { hashKey, parseBearer, resolveTenantFromKeyRow } from "@/lib/i3x/auth";
import {
  PARTNER_KEY_LABELS,
  PARTNER_KEY_PREFIX,
  generatePartnerKey,
  listPartnerKeys,
  mintPartnerKey,
  parseCliArgs,
  revokePartnerKey,
  revokeTenantPartnerKeys,
  runPartnerKeyCli,
  type PartnerKeySummary,
  type Queryable,
} from "@/lib/i3x/partner-keys";

const TENANT_ID = "e88bd0e8-8a84-4e30-9803-c0dc6efb07fe";
const KEY_ID = "11111111-2222-4333-8444-555555555555";
const CREATED_AT = "2026-12-12T20:00:00.000Z";

function createMockDb(
  impl: (
    sql: string,
    params?: unknown[],
  ) => Promise<{ rows: unknown[]; rowCount?: number | null }>,
): Queryable & { query: ReturnType<typeof vi.fn> } {
  return {
    query: vi.fn(impl),
  } as unknown as Queryable & { query: ReturnType<typeof vi.fn> };
}

describe("partner-keys: key generation & auth hash round-trip", () => {
  it("generates high-entropy Bearer-safe keys matching auth.hashKey and parseBearer", () => {
    const k1 = generatePartnerKey();
    const k2 = generatePartnerKey();

    expect(k1).not.toBe(k2);
    expect(k1.startsWith(PARTNER_KEY_PREFIX)).toBe(true);
    expect(k1.length).toBe(PARTNER_KEY_PREFIX.length + 64);
    expect(parseBearer(`Bearer ${k1}`)).toBe(k1);
    expect(hashKey(k1)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("minted key hash matches resolveI3xTenant lookup contract verbatim", async () => {
    const storedByHash = new Map<
      string,
      { id: string; tenant_id: string; label: string; enabled: boolean; created_at: string }
    >();

    const db = createMockDb(async (sql, params) => {
      if (sql.includes("INSERT INTO i3x_api_keys")) {
        const [tenantId, keyHash, label] = params as [string, string, string];
        const row = {
          id: KEY_ID,
          tenant_id: tenantId,
          label,
          enabled: true,
          created_at: CREATED_AT,
        };
        storedByHash.set(keyHash, row);
        return { rows: [row], rowCount: 1 };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    const minted = await mintPartnerKey(db, {
      tenantId: TENANT_ID,
      label: "founding-api-499",
      apply: true,
    });

    expect(minted.applied).toBe(true);
    expect(minted.plaintextKey).toBeTruthy();

    // Simulate incoming HTTP Bearer auth check using auth.ts helpers
    const bearer = parseBearer(`Bearer ${minted.plaintextKey}`);
    expect(bearer).toBe(minted.plaintextKey);

    const lookupHash = hashKey(bearer!);
    const stored = storedByHash.get(lookupHash) ?? null;
    expect(stored).not.toBeNull();
    expect(resolveTenantFromKeyRow(stored)).toBe(TENANT_ID);

    // Confirm plaintext was never passed to SQL
    const insertParams = db.query.mock.calls[0][1] as unknown[];
    expect(insertParams).not.toContain(minted.plaintextKey);
    expect(insertParams[1]).toBe(lookupHash);
  });
});

describe("partner-keys: dry-run default and mutations", () => {
  it("mint defaults to dry-run and performs zero DB queries", async () => {
    const db = createMockDb(async () => {
      throw new Error("DB must not be called in dry-run");
    });

    const res = await mintPartnerKey(db, {
      tenantId: TENANT_ID,
      label: "trial-50-per-day",
    });

    expect(res.applied).toBe(false);
    expect(res.plaintextKey).toBeNull();
    expect(res.record).toBeNull();
    expect(db.query).not.toHaveBeenCalled();
  });

  it("supports both trial-50-per-day and founding-api-499 labels on mint --apply", async () => {
    for (const label of PARTNER_KEY_LABELS) {
      const db = createMockDb(async (_sql, params) => ({
        rows: [
          {
            id: KEY_ID,
            tenant_id: params?.[0],
            label: params?.[2],
            enabled: true,
            created_at: CREATED_AT,
          },
        ],
        rowCount: 1,
      }));

      const res = await mintPartnerKey(db, {
        tenantId: TENANT_ID,
        label,
        apply: true,
        generateKey: () => `${PARTNER_KEY_PREFIX}${"a".repeat(64)}`,
      });

      expect(res.applied).toBe(true);
      expect(res.label).toBe(label);
      expect(res.record?.label).toBe(label);
      expect(res.record?.enabled).toBe(true);
      expect(db.query).toHaveBeenCalledTimes(1);
      expect(db.query.mock.calls[0][1]).toEqual([
        TENANT_ID,
        hashKey(`${PARTNER_KEY_PREFIX}${"a".repeat(64)}`),
        label,
      ]);
    }
  });

  it("rejects invalid labels and invalid UUIDs before touching DB", async () => {
    const db = createMockDb(async () => ({ rows: [], rowCount: 0 }));

    await expect(
      mintPartnerKey(db, {
        tenantId: TENANT_ID,
        label: "enterprise-unlimited",
        apply: true,
      }),
    ).rejects.toThrow(/Invalid label/);

    await expect(
      mintPartnerKey(db, {
        tenantId: "not-a-uuid",
        label: "trial-50-per-day",
        apply: true,
      }),
    ).rejects.toThrow(/Invalid tenant_id/);

    expect(db.query).not.toHaveBeenCalled();
  });

  it("lists keys for a tenant without selecting key_hash", async () => {
    const rows: PartnerKeySummary[] = [
      {
        id: KEY_ID,
        tenant_id: TENANT_ID,
        label: "trial-50-per-day",
        enabled: true,
        created_at: CREATED_AT,
        last_used_at: null,
      },
    ];
    const db = createMockDb(async () => ({ rows, rowCount: rows.length }));

    const listed = await listPartnerKeys(db, { tenantId: TENANT_ID });

    expect(listed).toEqual(rows);
    const sql = String(db.query.mock.calls[0][0]);
    expect(sql).not.toContain("key_hash");
    expect(sql).toContain("SELECT id, tenant_id, label, enabled, created_at");
    expect(db.query.mock.calls[0][1]).toEqual([TENANT_ID]);
  });

  it("revoke defaults to dry-run and sets enabled=false only on --apply", async () => {
    const db = createMockDb(async () => ({
      rows: [
        {
          id: KEY_ID,
          tenant_id: TENANT_ID,
          label: "founding-api-499",
          enabled: false,
          created_at: CREATED_AT,
        },
      ],
      rowCount: 1,
    }));

    const dry = await revokePartnerKey(db, { keyId: KEY_ID });
    expect(dry.applied).toBe(false);
    expect(db.query).not.toHaveBeenCalled();

    const applied = await revokePartnerKey(db, {
      keyId: KEY_ID,
      tenantId: TENANT_ID,
      apply: true,
    });
    expect(applied.applied).toBe(true);
    expect(applied.record?.enabled).toBe(false);
    expect(db.query).toHaveBeenCalledTimes(1);
    expect(String(db.query.mock.calls[0][0])).toContain("SET enabled = false");
    expect(db.query.mock.calls[0][1]).toEqual([KEY_ID, TENANT_ID]);
  });

  it("revoke throws when key id does not exist", async () => {
    const db = createMockDb(async () => ({ rows: [], rowCount: 0 }));

    await expect(
      revokePartnerKey(db, { keyId: KEY_ID, apply: true }),
    ).rejects.toThrow(/Partner key not found/);
  });

  it("revokeTenantPartnerKeys defaults to dry-run and idempotently revokes only the target tenant's active keys on apply", async () => {
    const db = createMockDb(async () => ({
      rows: [
        {
          id: KEY_ID,
          tenant_id: TENANT_ID,
          label: "founding-api-499",
          enabled: false,
          created_at: CREATED_AT,
        },
      ],
      rowCount: 1,
    }));

    const dry = await revokeTenantPartnerKeys(db, { tenantId: TENANT_ID });
    expect(dry).toEqual({
      applied: false,
      tenantId: TENANT_ID,
      revokedCount: 0,
      records: [],
    });
    expect(db.query).not.toHaveBeenCalled();

    const first = await revokeTenantPartnerKeys(db, { tenantId: TENANT_ID, apply: true });
    expect(first.applied).toBe(true);
    expect(first.revokedCount).toBe(1);
    expect(first.records[0]?.enabled).toBe(false);
    expect(String(db.query.mock.calls[0][0])).toContain("WHERE tenant_id = $1");
    expect(String(db.query.mock.calls[0][0])).toContain("AND enabled = true");
    expect(db.query.mock.calls[0][1]).toEqual([TENANT_ID]);

    // Second invocation when already revoked returns revokedCount=0 cleanly
    db.query.mockResolvedValueOnce({ rows: [], rowCount: 0 });
    const second = await revokeTenantPartnerKeys(db, { tenantId: TENANT_ID, apply: true });
    expect(second).toEqual({
      applied: true,
      tenantId: TENANT_ID,
      revokedCount: 0,
      records: [],
    });
  });
});

describe("partner-keys: CLI arg parsing and runner", () => {
  it("parses mint/list/revoke flags and enforces --dry-run default", () => {
    expect(
      parseCliArgs(["mint", "--tenant", TENANT_ID, "--label", "trial-50-per-day"]),
    ).toEqual({
      command: "mint",
      tenantId: TENANT_ID,
      label: "trial-50-per-day",
      apply: false,
    });

    expect(
      parseCliArgs([
        "mint",
        "--tenant",
        TENANT_ID,
        "--label",
        "founding-api-499",
        "--apply",
      ]),
    ).toEqual({
      command: "mint",
      tenantId: TENANT_ID,
      label: "founding-api-499",
      apply: true,
    });

    expect(parseCliArgs(["list", "--tenant", TENANT_ID])).toEqual({
      command: "list",
      tenantId: TENANT_ID,
    });

    expect(parseCliArgs(["revoke", "--id", KEY_ID])).toEqual({
      command: "revoke",
      keyId: KEY_ID,
      tenantId: undefined,
      apply: false,
    });

    expect(() =>
      parseCliArgs([
        "mint",
        "--tenant",
        TENANT_ID,
        "--label",
        "trial-50-per-day",
        "--dry-run",
        "--apply",
      ]),
    ).toThrow(/Cannot combine --dry-run and --apply/);
  });

  it("CLI mint dry-run does not request DB and emits dry-run notice", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const getDb = vi.fn();

    const code = await runPartnerKeyCli(
      ["mint", "--tenant", TENANT_ID, "--label", "trial-50-per-day"],
      {
        getDb,
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      },
    );

    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(getDb).not.toHaveBeenCalled();
    expect(out.join("\n")).toContain("[DRY-RUN]");
    expect(out.join("\n")).not.toContain("BEARER_KEY=");
  });

  it("CLI mint --apply prints plaintext Bearer key once and never prints hash", async () => {
    const fixedKey = `${PARTNER_KEY_PREFIX}${"b".repeat(64)}`;
    const expectedHash = hashKey(fixedKey);
    const db = createMockDb(async () => ({
      rows: [
        {
          id: KEY_ID,
          tenant_id: TENANT_ID,
          label: "founding-api-499",
          enabled: true,
          created_at: CREATED_AT,
        },
      ],
      rowCount: 1,
    }));
    const out: string[] = [];
    const err: string[] = [];

    const code = await runPartnerKeyCli(
      [
        "mint",
        "--tenant",
        TENANT_ID,
        "--label",
        "founding-api-499",
        "--apply",
      ],
      {
        getDb: () => db,
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
        generateKey: () => fixedKey,
      },
    );

    expect(code).toBe(0);
    expect(err).toEqual([]);
    const combined = out.join("\n");
    expect(combined).toContain(`BEARER_KEY=${fixedKey}`);
    expect(combined).not.toContain(expectedHash);
  });

  it("CLI list prints id, label, enabled, created_at and never secrets", async () => {
    const db = createMockDb(async () => ({
      rows: [
        {
          id: KEY_ID,
          tenant_id: TENANT_ID,
          label: "trial-50-per-day",
          enabled: true,
          created_at: CREATED_AT,
        },
      ],
      rowCount: 1,
    }));
    const out: string[] = [];

    const code = await runPartnerKeyCli(["list", "--tenant", TENANT_ID], {
      getDb: () => db,
      stdout: (line) => out.push(line),
    });

    expect(code).toBe(0);
    expect(out).toEqual([
      "id\tlabel\tenabled\tcreated_at",
      `${KEY_ID}\ttrial-50-per-day\ttrue\t${CREATED_AT}`,
    ]);
  });

  it("CLI revoke --apply prints revoked confirmation and exits 0", async () => {
    const db = createMockDb(async () => ({
      rows: [
        {
          id: KEY_ID,
          tenant_id: TENANT_ID,
          label: "trial-50-per-day",
          enabled: false,
          created_at: CREATED_AT,
        },
      ],
      rowCount: 1,
    }));
    const out: string[] = [];

    const code = await runPartnerKeyCli(["revoke", "--id", KEY_ID, "--apply"], {
      getDb: () => db,
      stdout: (line) => out.push(line),
    });

    expect(code).toBe(0);
    expect(out.join("\n")).toContain(`Revoked partner key id=${KEY_ID}`);
    expect(out.join("\n")).toContain("enabled=false");
  });

  it("CLI returns exit code 1 on invalid label", async () => {
    const err: string[] = [];
    const code = await runPartnerKeyCli(
      ["mint", "--tenant", TENANT_ID, "--label", "bogus-tier"],
      {
        stderr: (line) => err.push(line),
      },
    );

    expect(code).toBe(1);
    expect(err.join("\n")).toContain('Invalid label "bogus-tier"');
  });
});
