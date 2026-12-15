/**
 * Verification matrix for MIRA tier permissions, workspace seat gates,
 * session entitlement refresh, and Option B /upgrade surface parity.
 */
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  normalizeHubPlan,
  planCapabilityOr403,
  resolvePlanEntitlements,
} from "../plan-entitlements";
import { assertTeamInvitesAllowed, PersonalWorkspaceError } from "../free-workspace";
import { refreshEntitlementClaims } from "../session-entitlement";

describe("plan-entitlements — exact tier permission matrix", () => {
  it("normalizes known plan aliases without escalating unknown values", () => {
    expect(normalizeHubPlan("technician_free")).toBe("technician_free");
    expect(normalizeHubPlan("solo-tech")).toBe("solo_tech");
    expect(normalizeHubPlan("solo_tech")).toBe("solo_tech");
    expect(normalizeHubPlan("plant-team")).toBe("plant_team");
    expect(normalizeHubPlan("plant_team")).toBe("plant_team");
    expect(normalizeHubPlan("enterprise")).toBe("enterprise");
    expect(normalizeHubPlan("unknown_garbage")).toBeNull();
    expect(normalizeHubPlan(null)).toBeNull();
  });

  it("Free Tech Pocket ($0): personal 1-seat workspace, cited chat allowed, team/CMMS/exports denied", () => {
    const ent = resolvePlanEntitlements({ status: "approved", plan: "technician_free", trialExpiresAt: null });
    expect(ent).toEqual({
      tier: "technician_free",
      canAccessWorkspace: true,
      canUseMiraChat: true,
      canExportShiftReports: false,
      canInviteTeam: false,
      canManageTeam: false,
      canUseCmmsSync: false,
      canUsePlantAnalytics: false,
      maxSeats: 1,
    });
  });

  it("Solo Tech ($29/mo): personal 1-seat workspace with shift exports, team invites & CMMS denied", () => {
    const ent = resolvePlanEntitlements({ status: "approved", plan: "solo_tech", trialExpiresAt: null });
    expect(ent).toEqual({
      tier: "solo_tech",
      canAccessWorkspace: true,
      canUseMiraChat: true,
      canExportShiftReports: true,
      canInviteTeam: false,
      canManageTeam: false,
      canUseCmmsSync: false,
      canUsePlantAnalytics: false,
      maxSeats: 1,
    });
  });

  it("Plant Team ($499/mo per plant): up to 10 seats, team invites, CMMS sync, and plant analytics enabled", () => {
    const ent = resolvePlanEntitlements({ status: "approved", plan: "plant_team", trialExpiresAt: null });
    expect(ent).toEqual({
      tier: "plant_team",
      canAccessWorkspace: true,
      canUseMiraChat: true,
      canExportShiftReports: true,
      canInviteTeam: true,
      canManageTeam: true,
      canUseCmmsSync: true,
      canUsePlantAnalytics: true,
      maxSeats: 10,
    });
  });

  it("blocks expired, pending, elapsed-trial, and unauthenticated/unknown statuses across all capabilities", () => {
    const past = new Date("2026-01-01T00:00:00Z");
    const now = new Date("2026-12-14T00:00:00Z");
    for (const input of [
      { status: "expired", plan: "plant_team", trialExpiresAt: null, now },
      { status: "pending", plan: "solo_tech", trialExpiresAt: null, now },
      { status: "trial", plan: null, trialExpiresAt: past, now },
      { status: "", plan: "plant_team", trialExpiresAt: null, now },
      { status: null, plan: "plant_team", trialExpiresAt: null, now },
      { status: "approved", plan: "unexpected_unknown_plan", trialExpiresAt: null, now },
    ]) {
      const ent = resolvePlanEntitlements(input);
      expect(ent.canAccessWorkspace).toBe(false);
      expect(ent.canUseMiraChat).toBe(false);
      expect(ent.canInviteTeam).toBe(false);
      expect(ent.canUseCmmsSync).toBe(false);
      expect(ent.maxSeats).toBe(0);
    }
  });
});

describe("planCapabilityOr403 — server-side API route tier gate", () => {
  it("denies CMMS sync and team management for technician_free and solo_tech, allows plant_team", async () => {
    const freeDenied = planCapabilityOr403({ status: "approved", plan: "technician_free" }, "canUseCmmsSync");
    expect(freeDenied?.status).toBe(403);
    expect(await freeDenied?.json()).toMatchObject({
      code: "plan_upgrade_required",
      capability: "canUseCmmsSync",
      upgrade_url: "/upgrade",
    });

    const soloCmmsDenied = planCapabilityOr403({ status: "approved", plan: "solo_tech" }, "canUseCmmsSync");
    expect(soloCmmsDenied?.status).toBe(403);

    const soloTeamDenied = planCapabilityOr403({ status: "approved", plan: "solo_tech" }, "canManageTeam");
    expect(soloTeamDenied?.status).toBe(403);

    const freeExportDenied = planCapabilityOr403({ status: "approved", plan: "technician_free" }, "canExportShiftReports");
    expect(freeExportDenied?.status).toBe(403);

    const deletedUserDenied = planCapabilityOr403({ status: "approved", plan: "__missing_user__" }, "canUseCmmsSync");
    expect(deletedUserDenied?.status).toBe(403);

    expect(planCapabilityOr403({ status: "approved", plan: "solo_tech" }, "canExportShiftReports")).toBeNull();
    expect(planCapabilityOr403({ status: "approved", plan: "plant_team" }, "canUseCmmsSync")).toBeNull();
    expect(planCapabilityOr403({ status: "approved", plan: "plant_team" }, "canManageTeam")).toBeNull();
    expect(planCapabilityOr403({ status: "approved", plan: "technician_free", platformAdmin: true }, "canUseCmmsSync")).toBeNull();
  });

  it("is wired into CMMS, shift-report, export, reports/generate, and team read API routes", () => {
    const routes: Array<[string, string]> = [
      ["../../app/api/cmms/sso/route.ts", "canUseCmmsSync"],
      ["../../app/api/cmms/deep-link/route.ts", "canUseCmmsSync"],
      ["../../app/api/cmms/stats/route.ts", "canUseCmmsSync"],
      ["../../app/api/living-sheet/shift-report/route.ts", "canExportShiftReports"],
      ["../../app/api/export/route.ts", "canExportShiftReports"],
      ["../../app/api/reports/generate/route.ts", "canExportShiftReports"],
      ["../../app/api/team/route.ts", "canManageTeam"],
    ];
    for (const [relPath, capability] of routes) {
      const src = readFileSync(resolve(__dirname, relPath), "utf8");
      expect(src).toContain(`planCapabilityOr403(ctx, "${capability}")`);
    }
  });
});

describe("assertTeamInvitesAllowed — seat enforcement across free, Solo Tech, and Plant Team", () => {
  const fakeDb = (row: Record<string, unknown> | undefined) => ({
    query: vi.fn(async () => ({ rows: row ? [row] : [] })),
  });

  it("rejects team invites for technician_free", async () => {
    await expect(
      assertTeamInvitesAllowed(fakeDb({ signup_offer: "technician_free", owner_plan: "technician_free" }) as never, "t-free"),
    ).rejects.toThrow(PersonalWorkspaceError);
  });

  it("rejects team invites for Solo Tech ($29/mo) with upgrade guidance", async () => {
    await expect(
      assertTeamInvitesAllowed(fakeDb({ signup_offer: null, owner_plan: "solo_tech" }) as never, "t-solo"),
    ).rejects.toThrow(/Solo Tech.*Plant Team/i);
  });

  it("fails closed when owner_plan is an unrecognized non-empty value", async () => {
    await expect(
      assertTeamInvitesAllowed(fakeDb({ signup_offer: null, owner_plan: "unknown_corrupt_plan" }) as never, "t-unknown"),
    ).rejects.toThrow(PersonalWorkspaceError);
  });

  it("allows team invites when a formerly free tech upgrades to Plant Team ($499/mo)", async () => {
    await expect(
      assertTeamInvitesAllowed(fakeDb({ signup_offer: "technician_free", owner_plan: "plant-team", owner_status: "approved" }) as never, "t-upgraded"),
    ).resolves.toBe("plant_team");
  });

  it.each(["pending", "trial", "expired", null])("rejects Plant Team invitations when owner status is %s", async (ownerStatus) => {
    await expect(
      assertTeamInvitesAllowed(fakeDb({ signup_offer: null, owner_plan: "plant_team", owner_status: ownerStatus }) as never, "t-inactive"),
    ).rejects.toThrow(/active Plant Team subscription/);
  });

  it("allows team invites for enterprise workspaces", async () => {
    await expect(
      assertTeamInvitesAllowed(fakeDb({ signup_offer: null, owner_plan: "enterprise" }) as never, "t-ent"),
    ).resolves.toBeUndefined();
  });
});

describe("refreshEntitlementClaims — live session plan & cancellation propagation", () => {
  it("propagates Solo Tech -> Plant Team plan upgrades into JWT claims", async () => {
    const refreshed = await refreshEntitlementClaims(
      { uid: "u-1", status: "approved", plan: "technician_free", trialExpiresAt: null, credentialEpoch: 1 },
      async () => ({ status: "approved", plan: "plant_team", trialExpiresAt: null, credentialEpoch: 1 }),
    );
    expect(refreshed.status).toBe("approved");
    expect(refreshed.plan).toBe("plant_team");
  });

  it("flips revoked/expired session claims safely and clears plan on credentialEpoch mismatch", async () => {
    const revoked = await refreshEntitlementClaims(
      { uid: "u-1", status: "approved", plan: "plant_team", trialExpiresAt: null, credentialEpoch: 1 },
      async () => ({ status: "approved", plan: "plant_team", trialExpiresAt: null, credentialEpoch: 2 }),
    );
    expect(revoked.status).toBe("expired");
    expect(revoked.plan).toBeNull();
    expect(revoked.uid).toBeUndefined();
  });

  it("reconciles pay-first plg_pending_hub_provisioning rows honoring activate-vs-expire precedence before session mint", () => {
    const src = readFileSync(resolve(__dirname, "../verified-onboarding.ts"), "utf8");
    expect(src).toContain("SAVEPOINT sp_pending_hub_prov");
    expect(src).toContain("plg_pending_hub_provisioning");
    expect(src).toContain("ORDER BY billing_event_created DESC, (billing_action = 'revoke') DESC");
    expect(src).toContain("WHERE stripe_event_id = $1 AND status = 'pending'");
    expect(src).toContain('pendingRow.plan === "solo_tech" || pendingRow.plan === "plant_team"');
    expect(src).toContain("plan = $2,");
    expect(src).not.toContain("plan = COALESCE($2, plan)");
  });
});

describe("Hub /upgrade page — Option B pricing consistency & hydration safety", () => {
  it("matches Option B plans ($29 Solo Tech, $499 Plant Team up to 10 techs, $2,500+/month Pilot) with useSyncExternalStore origin resolution", () => {
    const src = readFileSync(resolve(__dirname, "../../app/(hub)/upgrade/page.tsx"), "utf8");
    expect(src).toContain("useSyncExternalStore");
    expect(src).toContain("function getServerMarketingOrigin(): null");
    expect(src).toContain('case "https://app-staging.factorylm.com"');
    expect(src).toContain('case "https://app.factorylm.com"');
    expect(src).toContain('href={origin ? `${origin}${plan.path}` : undefined}');
    expect(src).not.toContain('host.includes("staging")');
    expect(src).toContain("Solo Tech");
    expect(src).toContain("$29");
    expect(src).toContain("Plant Team");
    expect(src).toContain("$499");
    expect(src).toContain("Up to 10 technicians");
    expect(src).toContain("no CMMS required");
    expect(src).toContain("Connected Pilot");
    expect(src).toContain("$2,500+");
    expect(src).toContain('period: "/month"');
    expect(src).toContain("/api/checkout/session?product=solo-tech");
    expect(src).toContain("/api/checkout/session?product=plant-team");
    expect(src).toContain("https://staging.factorylm.com");
    expect(src).not.toContain("$500");
    expect(src).not.toContain("Assessment");
    expect(src).not.toContain("/buy?from=hub-upgrade");
    expect(src).not.toContain("Unlimited plant team seats");
  });
});
