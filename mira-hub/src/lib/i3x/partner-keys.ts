import { randomBytes } from "node:crypto";
import { hashKey } from "@/lib/i3x/auth";

export const PARTNER_KEY_LABELS = [
  "trial-50-per-day",
  "founding-api-499",
] as const;

export type PartnerKeyLabel = (typeof PARTNER_KEY_LABELS)[number];

export const PARTNER_KEY_PREFIX = "flm_pk_";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface Queryable {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[]; rowCount?: number | null }>;
}

export interface PartnerKeySummary {
  id: string;
  tenant_id: string;
  label: string | null;
  enabled: boolean;
  created_at: string | Date;
  last_used_at?: string | Date | null;
}

export interface MintPartnerKeyResult {
  applied: boolean;
  tenantId: string;
  label: PartnerKeyLabel;
  plaintextKey: string | null;
  record: PartnerKeySummary | null;
}

export interface RevokePartnerKeyResult {
  applied: boolean;
  keyId: string;
  tenantId: string | null;
  record: PartnerKeySummary | null;
}

export interface RevokeTenantPartnerKeysResult {
  applied: boolean;
  tenantId: string;
  revokedCount: number;
  records: PartnerKeySummary[];
}

export function isValidUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export function isValidPartnerKeyLabel(
  value: string,
): value is PartnerKeyLabel {
  return (PARTNER_KEY_LABELS as readonly string[]).includes(value);
}

/** Generate a high-entropy Bearer key safe for HTTP Authorization headers. */
export function generatePartnerKey(): string {
  return `${PARTNER_KEY_PREFIX}${randomBytes(32).toString("hex")}`;
}

function assertValidUuid(value: string, fieldName: string): void {
  if (!isValidUuid(value)) {
    throw new Error(`Invalid ${fieldName}: expected a UUID, got "${value}".`);
  }
}

function assertValidLabel(value: string): PartnerKeyLabel {
  if (!isValidPartnerKeyLabel(value)) {
    throw new Error(
      `Invalid label "${value}". Allowed labels: ${PARTNER_KEY_LABELS.join(", ")}.`,
    );
  }
  return value;
}

/**
 * Mint a tenant Bearer key in `i3x_api_keys`.
 * Defaults to dry-run (`apply = false`), which performs zero DB mutations.
 * When `apply = true`, stores ONLY the SHA-256 hex hash (via `hashKey`) and
 * returns the plaintext key once for the caller to print.
 */
export async function mintPartnerKey(
  db: Queryable | null,
  opts: {
    tenantId: string;
    label: string;
    apply?: boolean;
    generateKey?: () => string;
  },
): Promise<MintPartnerKeyResult> {
  assertValidUuid(opts.tenantId, "tenant_id");
  const label = assertValidLabel(opts.label);
  const apply = opts.apply === true;

  if (!apply) {
    return {
      applied: false,
      tenantId: opts.tenantId,
      label,
      plaintextKey: null,
      record: null,
    };
  }

  if (!db) {
    throw new Error("Database connection is required when --apply is set.");
  }

  const plaintextKey = (opts.generateKey ?? generatePartnerKey)();
  const keyHash = hashKey(plaintextKey);

  const { rows } = await db.query<PartnerKeySummary>(
    `INSERT INTO i3x_api_keys (tenant_id, key_hash, label, enabled)
     VALUES ($1, $2, $3, true)
     RETURNING id, tenant_id, label, enabled, created_at`,
    [opts.tenantId, keyHash, label],
  );

  const record = rows[0];
  if (!record) {
    throw new Error("Failed to insert partner API key into i3x_api_keys.");
  }

  return {
    applied: true,
    tenantId: opts.tenantId,
    label,
    plaintextKey,
    record,
  };
}

/**
 * List keys for a tenant. Never selects or returns `key_hash` or any secret.
 */
export async function listPartnerKeys(
  db: Queryable,
  opts: { tenantId: string },
): Promise<PartnerKeySummary[]> {
  assertValidUuid(opts.tenantId, "tenant_id");

  const { rows } = await db.query<PartnerKeySummary>(
    `SELECT id, tenant_id, label, enabled, created_at, last_used_at
       FROM i3x_api_keys
      WHERE tenant_id = $1
      ORDER BY created_at DESC`,
    [opts.tenantId],
  );

  return rows.map((row) => ({
    id: row.id,
    tenant_id: row.tenant_id,
    label: row.label,
    enabled: row.enabled,
    created_at: row.created_at,
    last_used_at: row.last_used_at ?? null,
  }));
}

/**
 * Revoke a key by setting `enabled = false` in `i3x_api_keys`.
 * Defaults to dry-run (`apply = false`), which performs zero DB mutations.
 */
export async function revokePartnerKey(
  db: Queryable | null,
  opts: {
    keyId: string;
    tenantId?: string;
    apply?: boolean;
  },
): Promise<RevokePartnerKeyResult> {
  assertValidUuid(opts.keyId, "key id");
  if (opts.tenantId !== undefined) {
    assertValidUuid(opts.tenantId, "tenant_id");
  }
  const apply = opts.apply === true;

  if (!apply) {
    return {
      applied: false,
      keyId: opts.keyId,
      tenantId: opts.tenantId ?? null,
      record: null,
    };
  }

  if (!db) {
    throw new Error("Database connection is required when --apply is set.");
  }

  const result =
    opts.tenantId !== undefined
      ? await db.query<PartnerKeySummary>(
          `UPDATE i3x_api_keys
              SET enabled = false
            WHERE id = $1 AND tenant_id = $2
            RETURNING id, tenant_id, label, enabled, created_at`,
          [opts.keyId, opts.tenantId],
        )
      : await db.query<PartnerKeySummary>(
          `UPDATE i3x_api_keys
              SET enabled = false
            WHERE id = $1
            RETURNING id, tenant_id, label, enabled, created_at`,
          [opts.keyId],
        );

  const record = result.rows[0];
  if (!record) {
    throw new Error(
      opts.tenantId
        ? `Partner key not found for id=${opts.keyId} and tenant=${opts.tenantId}.`
        : `Partner key not found for id=${opts.keyId}.`,
    );
  }

  return {
    applied: true,
    keyId: record.id,
    tenantId: record.tenant_id,
    record,
  };
}

/**
 * Idempotently revoke all active `i3x_api_keys` scoped strictly to a single tenant
 * (e.g. on subscription cancellation or unpaid expiry). Never modifies other tenants.
 * Defaults to dry-run (`apply = false`), performing zero DB mutations unless `apply: true`.
 */
export async function revokeTenantPartnerKeys(
  db: Queryable | null,
  opts: {
    tenantId: string;
    apply?: boolean;
  },
): Promise<RevokeTenantPartnerKeysResult> {
  assertValidUuid(opts.tenantId, "tenant_id");
  const apply = opts.apply === true;

  if (!apply) {
    return {
      applied: false,
      tenantId: opts.tenantId,
      revokedCount: 0,
      records: [],
    };
  }

  if (!db) {
    throw new Error("Database connection is required when --apply is set.");
  }

  const result = await db.query<PartnerKeySummary>(
    `UPDATE i3x_api_keys
        SET enabled = false
      WHERE tenant_id = $1
        AND enabled = true
      RETURNING id, tenant_id, label, enabled, created_at`,
    [opts.tenantId],
  );

  return {
    applied: true,
    tenantId: opts.tenantId,
    revokedCount: result.rows.length,
    records: result.rows,
  };
}

export type ParsedCliCommand =
  | { command: "help" }
  | {
      command: "mint";
      tenantId: string;
      label: PartnerKeyLabel;
      apply: boolean;
    }
  | {
      command: "list";
      tenantId: string;
    }
  | {
      command: "revoke";
      keyId: string;
      tenantId?: string;
      apply: boolean;
    };

export const CLI_USAGE = `Usage:
  bun run scripts/partner-key-cli.ts mint --tenant <uuid> --label <trial-50-per-day|founding-api-499> [--dry-run | --apply]
  bun run scripts/partner-key-cli.ts list --tenant <uuid>
  bun run scripts/partner-key-cli.ts revoke --id <uuid> [--tenant <uuid>] [--dry-run | --apply]

Notes:
  - Mutating commands (mint, revoke) default to --dry-run. Pass --apply to write to i3x_api_keys.
  - Plaintext Bearer keys are printed ONCE on mint --apply; only the SHA-256 hash is stored.
  - Allowed labels: ${PARTNER_KEY_LABELS.join(", ")}
`;

export function parseCliArgs(argv: string[]): ParsedCliCommand {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    return { command: "help" };
  }

  const [subcommand, ...rest] = argv;
  if (subcommand !== "mint" && subcommand !== "list" && subcommand !== "revoke") {
    throw new Error(
      `Unknown command "${subcommand}". Expected one of: mint, list, revoke.`,
    );
  }

  let tenantId: string | undefined;
  let label: string | undefined;
  let keyId: string | undefined;
  let sawDryRun = false;
  let sawApply = false;

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--dry-run") {
      sawDryRun = true;
      continue;
    }
    if (arg === "--apply") {
      sawApply = true;
      continue;
    }
    if (arg === "--tenant") {
      const next = rest[++i];
      if (!next || next.startsWith("--")) {
        throw new Error("Missing value for --tenant.");
      }
      tenantId = next;
      continue;
    }
    if (arg === "--label") {
      const next = rest[++i];
      if (!next || next.startsWith("--")) {
        throw new Error("Missing value for --label.");
      }
      label = next;
      continue;
    }
    if (arg === "--id" || arg === "--key-id") {
      const next = rest[++i];
      if (!next || next.startsWith("--")) {
        throw new Error(`Missing value for ${arg}.`);
      }
      keyId = next;
      continue;
    }
    throw new Error(`Unknown option "${arg}".`);
  }

  if (sawDryRun && sawApply) {
    throw new Error("Cannot combine --dry-run and --apply.");
  }

  if (subcommand === "mint") {
    if (!tenantId) {
      throw new Error("mint requires --tenant <uuid>.");
    }
    if (!label) {
      throw new Error(
        `mint requires --label <${PARTNER_KEY_LABELS.join("|")}>.`,
      );
    }
    assertValidUuid(tenantId, "tenant_id");
    const validatedLabel = assertValidLabel(label);
    return {
      command: "mint",
      tenantId,
      label: validatedLabel,
      apply: sawApply,
    };
  }

  if (subcommand === "list") {
    if (!tenantId) {
      throw new Error("list requires --tenant <uuid>.");
    }
    if (sawApply || sawDryRun) {
      throw new Error("list is read-only and does not take --dry-run or --apply.");
    }
    assertValidUuid(tenantId, "tenant_id");
    return {
      command: "list",
      tenantId,
    };
  }

  if (!keyId) {
    throw new Error("revoke requires --id <uuid>.");
  }
  assertValidUuid(keyId, "key id");
  if (tenantId !== undefined) {
    assertValidUuid(tenantId, "tenant_id");
  }
  return {
    command: "revoke",
    keyId,
    tenantId,
    apply: sawApply,
  };
}

function formatTimestamp(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

export interface RunPartnerKeyCliDeps {
  getDb?: () => Queryable;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  generateKey?: () => string;
}

export async function runPartnerKeyCli(
  argv: string[],
  deps: RunPartnerKeyCliDeps = {},
): Promise<number> {
  const stdout = deps.stdout ?? ((line: string) => console.log(line));
  const stderr = deps.stderr ?? ((line: string) => console.error(line));

  let parsed: ParsedCliCommand;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    stderr(`Error: ${err instanceof Error ? err.message : String(err)}`);
    stderr(CLI_USAGE.trimEnd());
    return 1;
  }

  if (parsed.command === "help") {
    stdout(CLI_USAGE.trimEnd());
    return 0;
  }

  try {
    if (parsed.command === "mint") {
      const db = parsed.apply ? (deps.getDb?.() ?? null) : null;
      const res = await mintPartnerKey(db, {
        tenantId: parsed.tenantId,
        label: parsed.label,
        apply: parsed.apply,
        generateKey: deps.generateKey,
      });

      if (!res.applied || !res.record || !res.plaintextKey) {
        stdout(
          `[DRY-RUN] Would mint i3x_api_keys entry for tenant=${res.tenantId} label=${res.label} (no DB write).`,
        );
        stdout("Re-run with --apply to persist the SHA-256 hash and emit the Bearer key.");
        return 0;
      }

      stdout(
        `Minted partner key id=${res.record.id} tenant=${res.record.tenant_id} label=${res.record.label ?? "—"} enabled=${res.record.enabled} created_at=${formatTimestamp(res.record.created_at)}`,
      );
      stdout(`BEARER_KEY=${res.plaintextKey}`);
      stdout("Copy this Bearer key now — it is printed ONCE and only its SHA-256 hash is stored.");
      return 0;
    }

    if (parsed.command === "list") {
      const db = deps.getDb?.();
      if (!db) {
        throw new Error("Database connection is required for list.");
      }
      const rows = await listPartnerKeys(db, { tenantId: parsed.tenantId });
      if (rows.length === 0) {
        stdout(`No keys found for tenant=${parsed.tenantId}.`);
        return 0;
      }
      stdout("id\tlabel\tenabled\tcreated_at");
      for (const row of rows) {
        stdout(
          `${row.id}\t${row.label ?? "—"}\t${row.enabled}\t${formatTimestamp(row.created_at)}`,
        );
      }
      return 0;
    }

    const db = parsed.apply ? (deps.getDb?.() ?? null) : null;
    const res = await revokePartnerKey(db, {
      keyId: parsed.keyId,
      tenantId: parsed.tenantId,
      apply: parsed.apply,
    });

    if (!res.applied || !res.record) {
      const scope = res.tenantId ? ` tenant=${res.tenantId}` : "";
      stdout(
        `[DRY-RUN] Would revoke i3x_api_keys id=${res.keyId}${scope} (set enabled=false; no DB write).`,
      );
      stdout("Re-run with --apply to revoke this key.");
      return 0;
    }

    stdout(
      `Revoked partner key id=${res.record.id} tenant=${res.record.tenant_id} label=${res.record.label ?? "—"} enabled=${res.record.enabled} created_at=${formatTimestamp(res.record.created_at)}`,
    );
    return 0;
  } catch (err) {
    stderr(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
