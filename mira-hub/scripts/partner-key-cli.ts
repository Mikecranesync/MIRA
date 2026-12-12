#!/usr/bin/env bun
/**
 * Operator CLI for FactoryLM Partner API Bearer keys (`i3x_api_keys`).
 *
 * Reuses migration 054 (`i3x_api_keys`) and SHA-256 hashing (`hashKey` in
 * `src/lib/i3x/auth.ts`) verbatim — zero new tables or migrations.
 *
 * Safety:
 *   - Mutating commands (`mint`, `revoke`) default to `--dry-run`.
 *   - Pass `--apply` explicitly to write to `i3x_api_keys`.
 *   - `mint --apply` prints the plaintext Bearer key ONCE to stdout and stores
 *     ONLY its SHA-256 hex digest in `i3x_api_keys.key_hash`.
 *   - `list` never selects or prints `key_hash` or any secret.
 *
 * Usage (via Doppler):
 *   doppler run --project factorylm --config prd -- \
 *     bun run scripts/partner-key-cli.ts mint \
 *       --tenant <uuid> --label trial-50-per-day [--dry-run | --apply]
 *
 *   doppler run --project factorylm --config prd -- \
 *     bun run scripts/partner-key-cli.ts mint \
 *       --tenant <uuid> --label founding-api-499 [--dry-run | --apply]
 *
 *   doppler run --project factorylm --config prd -- \
 *     bun run scripts/partner-key-cli.ts list --tenant <uuid>
 *
 *   doppler run --project factorylm --config prd -- \
 *     bun run scripts/partner-key-cli.ts revoke --id <uuid> [--tenant <uuid>] [--dry-run | --apply]
 */

import { Pool } from "pg";
import { runPartnerKeyCli } from "@/lib/i3x/partner-keys";

async function main(): Promise<void> {
  const poolRef: { current: Pool | null } = { current: null };

  const getDb = () => {
    if (!poolRef.current) {
      const connectionString = process.env.NEON_DATABASE_URL;
      if (!connectionString) {
        throw new Error(
          "NEON_DATABASE_URL is required for database operations. Run via `doppler run --project factorylm --config <env> -- ...`.",
        );
      }
      poolRef.current = new Pool({
        connectionString,
        ssl: { rejectUnauthorized: false },
        max: 2,
        idleTimeoutMillis: 10_000,
        connectionTimeoutMillis: 5_000,
      });
    }
    return poolRef.current;
  };

  try {
    const exitCode = await runPartnerKeyCli(process.argv.slice(2), { getDb });
    process.exitCode = exitCode;
  } finally {
    if (poolRef.current) {
      await poolRef.current.end();
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
