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

export interface ActivationDeps {
  canProvisionAtlas: (tenantId: string) => Promise<boolean>;
  canSendPaidWelcome?: (tenantId: string) => Promise<boolean>;
  signinTenantAtlas: (tenant: Tenant) => Promise<{ accessToken: string }>;
  signupUser: (
    email: string,
    password: string,
    firstName: string,
    lastName: string,
    company: string,
  ) => Promise<{ companyId: number; userId: number; accessToken: string }>;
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
  ) => Promise<void>;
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
  ) => Promise<boolean>;
  updateTenantEmailStatus: (
    id: string,
    status: "pending" | "sent" | "failed",
  ) => Promise<void>;
  recordProvisioningAttempt: (
    id: string,
    error: string | null,
  ) => Promise<void>;
  deriveAtlasPassword: (id: string) => string;
}

export interface ActivationResult {
  atlas: "ok" | "failed" | "not_applicable";
  demo: "ok" | "failed" | "pending" | "not_applicable";
  email: "sent" | "failed" | "pending";
  token: string | null;
}

export async function finalizeActivation(
  tenant: Tenant,
  deps: ActivationDeps,
): Promise<ActivationResult> {
  const atlasEnabled = await deps.canProvisionAtlas(tenant.id);
  let atlasCompanyId = atlasEnabled ? tenant.atlas_company_id : 0;
  let atlasUserId = atlasEnabled ? tenant.atlas_user_id : 0;
  let atlasToken = "";
  let atlasStatus: ActivationResult["atlas"] = !atlasEnabled
    ? "not_applicable"
    : tenant.atlas_provisioning_status === "ok" ? "ok" : "failed";
  const firstName = tenant.first_name || tenant.email.split("@")[0];

  // Step A: Atlas provisioning — skip if already ok (idempotent retry)
  if (atlasEnabled && tenant.atlas_provisioning_status !== "ok") {
    try {
      const password = deps.deriveAtlasPassword(tenant.id);
      const company = tenant.company || `${tenant.email.split("@")[0]}'s Plant`;
      const atlas = await deps.signupUser(tenant.email, password, firstName, "", company);
      if (atlas.companyId <= 0 || atlas.userId <= 0 || !atlas.accessToken.trim()) {
        throw new Error("Atlas did not return a valid tenant account");
      }
      atlasCompanyId = atlas.companyId;
      atlasUserId = atlas.userId;
      atlasToken = atlas.accessToken;
      try {
        await deps.updateTenantAtlas(tenant.id, atlasCompanyId, atlasUserId, "ok");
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
        await deps.updateTenantAtlas(tenant.id, 0, 0, "failed");
        await deps.recordProvisioningAttempt(tenant.id, msg);
      } catch (dbErr) {
        console.error("[activation] bookkeeping (atlas-failed) failed:", dbErr);
      }
    }
  }

  // Step B: Demo seed — runs only when Atlas is provisioned; non-fatal
  let demoStatus: ActivationResult["demo"] = atlasEnabled ? "pending" : "not_applicable";
  if (atlasStatus === "ok") {
    demoStatus = "ok";
    try {
      const token = atlasToken || (await deps.signinTenantAtlas(tenant)).accessToken;
      await deps.seedDemoData(token, tenant.id);
      await deps.updateTenantSeedStatus(tenant.id, "ok");
    } catch {
      await deps.updateTenantSeedStatus(tenant.id, "failed");
      demoStatus = "failed";
    }
  }

  // Step C: Activation email
  let token: string | null = null;
  try {
    token = await deps.signToken({
      tenantId: tenant.id,
      email: tenant.email,
      tier: "active",
      atlasCompanyId,
      atlasUserId,
      atlasRole: atlasEnabled ? "ADMIN" : "USER",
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

    // Provisioning and signing can yield to a terminal or superseding event.
    // If the lookup fails, let the webhook retry instead of losing the welcome.
    if (deps.canSendPaidWelcome && !await deps.canSendPaidWelcome(tenant.id)) {
      return { atlas: atlasStatus, demo: demoStatus, email: "pending", token: null };
    }

    try {
      const sent = await deps.sendActivatedEmail(tenant.email, firstName, tenant.company, token, inboxAddress, atlasEnabled);
      emailStatus = sent ? "sent" : "failed";
    } catch (err) {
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
