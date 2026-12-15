import { neon } from "@neondatabase/serverless";

export function atlasAdminFixture() {
  const tenantId = crypto.randomUUID();
  const email = `${tenantId}@example.invalid`;
  function db() {
    const url = process.env.NEON_DATABASE_URL;
    if (!url) throw new Error("NEON_DATABASE_URL required by Atlas admin route tests");
    return neon(url);
  }

  return {
    tenantId,
    email,
    async setup() {
      await db()`
        INSERT INTO plg_tenants (id, email, company, tier, cmms_tier, cmms_provider)
        VALUES (${tenantId}, ${email}, 'Atlas admin test', 'active', 'integrated', 'atlas')
      `;
    },
    async teardown() {
      await db()`DELETE FROM plg_tenants WHERE id = ${tenantId}`;
    },
  };
}
