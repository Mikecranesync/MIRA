import { randomBytes } from "node:crypto";

/** The single-use setup token the verification email would carry, seeded as the beta-gate
 *  provisioner does (scripts/provision-beta-gate.ts seedMagicToken). Walk addresses only. */
export async function seedSetupToken(email: string, onboarding: { intent: string; agreementVersion: string }): Promise<string> {
  if (!/^strangerwalk-[a-z0-9-]+@factorylm\.com$/.test(email)) throw new Error(`refusing a non-walk email: ${email}`);
  const { Client } = await import("pg");
  const token = randomBytes(32).toString("base64url");
  const c = new Client({ connectionString: process.env.NEON_DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await c.connect();
  try {
    await c.query(
      `INSERT INTO hub_magic_tokens (token, email, expires_at, purpose, onboarding) VALUES ($1, $2, NOW() + INTERVAL '15 minutes', 'onboarding', $3::jsonb)`,
      [token, email, JSON.stringify(onboarding)],
    );
  } finally {
    await c.end();
  }
  return token;
}

/** The workspace this run's own setup token created (the receipt the redemption writes onto it). */
export async function tenantCreatedBySetup(token: string): Promise<string | null> {
  const { Client } = await import("pg");
  const c = new Client({ connectionString: process.env.NEON_DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await c.connect();
  try {
    const r = await c.query(`SELECT onboarding->>'createdTenantId' AS t FROM hub_magic_tokens WHERE token = $1 AND used_at IS NOT NULL`, [token]);
    return r.rows[0]?.t ? String(r.rows[0].t) : null;
  } finally {
    await c.end();
  }
}

/**
 * The beta-gate provisioner's classifySeededToken (scripts/provision-beta-gate.ts, #5776), restated
 * because Playwright cannot load that ES-module script (static or dynamic import). Under the token's
 * row lock: an in-flight redemption is waited out, a receipt names the tenant to sweep, and a token
 * with no receipt is deleted. Throws on any database error, deleting nothing.
 */
export async function classifySetupToken(token: string): Promise<string | null> {
  const { Client } = await import("pg");
  const c = new Client({ connectionString: process.env.NEON_DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await c.connect();
  try {
    await c.query("BEGIN");
    const r = await c.query(`SELECT used_at, onboarding->>'createdTenantId' AS tenant_id FROM hub_magic_tokens WHERE token = $1 FOR UPDATE`, [token]);
    const tenantId = r.rows[0]?.used_at && r.rows[0]?.tenant_id ? String(r.rows[0].tenant_id) : null;
    if (r.rows[0] && !tenantId) await c.query(`DELETE FROM hub_magic_tokens WHERE token = $1`, [token]);
    await c.query("COMMIT");
    return tenantId;
  } catch (err) {
    await c.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    await c.end();
  }
}
