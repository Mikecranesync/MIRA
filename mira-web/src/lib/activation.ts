/**
 * Three-step post-Stripe activation finalizer.
 *
 * Step A (Atlas CMMS signup) is non-fatal for Step C — if Atlas fails or times
 * out, we log the error, record `atlas_provisioning_status = 'failed'`, skip
 * demo seeding (`demo: 'pending'`), and continue to the welcome email.
 * Step B (demo seed) runs when Step A succeeded and is non-fatal — the user
 * gets an empty CMMS but still receives their login link.
 * Step C sends and tracks the welcome email when its paid receipt is current.
 * Atlas provisioning and seeding require a current Atlas entitlement.
 *
 * Idempotent: if atlas_provisioning_status is already 'ok', Step A is
 * skipped. Steps B and C may retry a failed first attempt.
 */
import type { Tenant } from "./quota";
import type { AtlasAuth } from "./atlas";

export interface AtlasProvisioningDeps {
  signupUser: (
    email: string,
    password: string,
    firstName: string,
    lastName: string,
    company: string,
  ) => Promise<AtlasAuth>;
  signinAtlasUser: (email: string, password: string) => Promise<AtlasAuth>;
  deriveAtlasPassword: (id: string) => string;
}

export interface ActivationDeps extends AtlasProvisioningDeps {
  canProvisionAtlas: (tenantId: string) => Promise<boolean>;
  canSendWelcome?: (tenantId: string) => Promise<boolean>;
  signinTenantAtlas: (tenant: Tenant) => Promise<{ accessToken: string }>;
  updateTenantAtlas: (
    id: string,
    companyId: number,
    userId: number,
    status: "ok" | "failed",
  ) => Promise<void>;
  seedDemoData: (token: string, tenantId: string) => Promise<void>;
  updateTenantSeedStatus: (
    id: string,
    status: "pending" | "ok" | "failed",
  ) => Promise<boolean | void>;
  signToken: (payload: {
    tenantId: string;
    email: string;
    tier: string;
    atlasCompanyId: number;
    atlasUserId: number;
    atlasRole: "ADMIN" | "USER";
  }) => Promise<string>;
  sendActivatedEmail: (
    email: string,
    firstName: string,
    company: string,
    token: string,
    inboxAddress: string | null,
    atlasEnabled: boolean,
    canDispatch?: () => Promise<boolean>,
  ) => Promise<boolean | null>;
  updateTenantEmailStatus: (
    id: string,
    status: "pending" | "sent" | "failed",
  ) => Promise<void>;
  recordProvisioningAttempt: (
    id: string,
    error: string | null,
  ) => Promise<void>;
}

export interface ActivationResult {
  atlas: "ok" | "failed" | "not_applicable";
  demo: "ok" | "failed" | "pending" | "not_applicable";
  email: "sent" | "failed" | "pending";
  token: string | null;
}

export function atlasAccountIsProvisioned(tenant: Tenant): boolean {
  return tenant.atlas_provisioning_status === "ok" && tenant.atlas_company_id > 0 && tenant.atlas_user_id > 0;
}

/** Provision the tenant account without seeding demo data or sending mail. */
export async function provisionAtlasAccount(
  tenant: Tenant,
  deps: AtlasProvisioningDeps,
  canDispatch?: () => Promise<boolean>,
): Promise<AtlasAuth> {
  const password = deps.deriveAtlasPassword(tenant.id);
  const requireEntitlement = async () => {
    if (canDispatch && !await canDispatch()) throw new Error("Atlas activation entitlement changed");
  };
  await requireEntitlement();
  let atlas: AtlasAuth;
  if (tenant.atlas_company_id > 0 || tenant.atlas_user_id > 0) {
    atlas = await deps.signinAtlasUser(tenant.email, password);
  } else {
    const name = tenant.email.split("@")[0];
    try {
      atlas = await deps.signupUser(tenant.email, password, tenant.first_name || name, "", tenant.company || `${name}'s Plant`);
    } catch (signupError) {
      // Signup may have succeeded before a provider response or local write failed.
      await requireEntitlement();
      try {
        atlas = await deps.signinAtlasUser(tenant.email, password);
      } catch {
        throw signupError;
      }
    }
  }
  if (!Number.isSafeInteger(atlas.companyId) || atlas.companyId <= 0 ||
      !Number.isSafeInteger(atlas.userId) || atlas.userId <= 0 ||
      typeof atlas.accessToken !== "string" || !atlas.accessToken.trim()) {
    throw new Error("Atlas did not return a valid tenant account");
  }
  if ((tenant.atlas_company_id > 0 && tenant.atlas_company_id !== atlas.companyId) ||
      (tenant.atlas_user_id > 0 && tenant.atlas_user_id !== atlas.userId)) {
    throw new Error("Atlas account does not match the bound tenant");
  }
  return atlas;
}

export async function finalizeActivation(
  tenant: Tenant,
  deps: ActivationDeps,
): Promise<ActivationResult> {
  const atlasEnabled = await deps.canProvisionAtlas(tenant.id);
  let atlasCompanyId = atlasEnabled ? tenant.atlas_company_id : 0;
  let atlasUserId = atlasEnabled ? tenant.atlas_user_id : 0;
  let atlasToken = "";
  const provisioned = atlasAccountIsProvisioned(tenant);
  let atlasStatus: ActivationResult["atlas"] = !atlasEnabled
    ? "not_applicable"
    : provisioned ? "ok" : "failed";
  const firstName = tenant.first_name || tenant.email.split("@")[0];

  // Step A: Atlas provisioning — skip if already ok (idempotent retry)
  if (atlasEnabled && !provisioned) {
    try {
      const atlas = await provisionAtlasAccount(tenant, deps, () => deps.canProvisionAtlas(tenant.id));
      await deps.updateTenantAtlas(tenant.id, atlas.companyId, atlas.userId, "ok");
      atlasCompanyId = atlas.companyId;
      atlasUserId = atlas.userId;
      atlasToken = atlas.accessToken;
      try {
        await deps.recordProvisioningAttempt(tenant.id, null);
      } catch (dbErr) {
        console.error("[activation] bookkeeping (atlas-ok) failed:", dbErr);
      }
      atlasStatus = "ok";
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error("[activation] step A (atlas) failed; continuing to activation email:", msg);
      atlasCompanyId = 0;
      atlasUserId = 0;
      atlasStatus = "failed";
      try {
        await deps.updateTenantAtlas(tenant.id, tenant.atlas_company_id, tenant.atlas_user_id, "failed");
        await deps.recordProvisioningAttempt(tenant.id, msg);
      } catch (dbErr) {
        console.error("[activation] bookkeeping (atlas-failed) failed:", dbErr);
      }
    }
  }

  // Step B: Demo seed — runs only when Atlas is provisioned; non-fatal
  let demoStatus: ActivationResult["demo"] = atlasEnabled ? "pending" : "not_applicable";
  if (atlasStatus === "ok" && await deps.canProvisionAtlas(tenant.id)) {
    try {
      const token = atlasToken || (await deps.signinTenantAtlas(tenant)).accessToken;
      if (await deps.canProvisionAtlas(tenant.id)) {
        await deps.seedDemoData(token, tenant.id);
        if (await deps.updateTenantSeedStatus(tenant.id, "ok") !== false) demoStatus = "ok";
      }
    } catch {
      if (await deps.updateTenantSeedStatus(tenant.id, "failed") !== false) demoStatus = "failed";
    }
  }

  // Step C: Activation email
  const includeAtlas = atlasStatus === "ok" && await deps.canProvisionAtlas(tenant.id);
  let token: string | null = null;
  try {
    token = await deps.signToken({
      tenantId: tenant.id,
      email: tenant.email,
      tier: "active",
      atlasCompanyId: includeAtlas ? atlasCompanyId : 0,
      atlasUserId: includeAtlas ? atlasUserId : 0,
      atlasRole: includeAtlas ? "ADMIN" : "USER",
    });
  } catch (err) {
    console.error("[activation] could not sign the welcome token:", err);
  }

  let emailStatus: "sent" | "failed" = "failed";
  if (token) {
    const inboxDomain = process.env.INBOX_DOMAIN || "inbox.factorylm.com";
    const inboxAddress = tenant.inbox_slug
      ? `kb+${tenant.inbox_slug}@${inboxDomain}`
      : null;

    const check = deps.canSendWelcome;
    try {
      const sent = await deps.sendActivatedEmail(tenant.email, firstName, tenant.company, token, inboxAddress,
        includeAtlas, check && (() => check(tenant.id)));
      if (sent === null) return { atlas: atlasStatus, demo: demoStatus, email: "pending", token: null };
      emailStatus = sent ? "sent" : "failed";
    } catch (err) {
      // The mailer handles provider failures. An unavailable entitlement check may be retried.
      if (check) throw err;
      console.error("[activation] step C (email) failed:", err);
    }
  }
  try {
    await deps.updateTenantEmailStatus(tenant.id, emailStatus);
  } catch (err) {
    console.error("[activation] email bookkeeping failed:", err);
  }

  return { atlas: atlasStatus, demo: demoStatus, email: emailStatus, token };
}
