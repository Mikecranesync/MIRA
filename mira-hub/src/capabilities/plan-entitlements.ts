/**
 * Single source of truth for MIRA subscription tier permissions and entitlements.
 *
 * Maps `(status, plan, trialExpiresAt)` from `hub_users` to exact server-side
 * capabilities for:
 *   - `technician_free` (Tech Pocket, $0/mo, 1 seat)
 *   - `solo_tech`       (Solo Tech, $29/mo, 1 seat)
 *   - `plant_team`      (Plant Team, $499/mo per plant, multi-seat + CMMS sync)
 *   - `enterprise`      (Multi-plant / Connected Pilot, full team + CMMS sync)
 *   - `trial`           (Active unexpired pilot trial)
 *   - blocked states    (`pending`, `expired`, elapsed `trial`, unauthenticated)
 */

import { NextResponse } from "next/server";

export type CanonicalPlanTier =
  | "technician_free"
  | "solo_tech"
  | "plant_team"
  | "enterprise"
  | "trial"
  | "none";

export interface PlanEntitlementInput {
  status?: string | null;
  plan?: string | null;
  trialExpiresAt?: Date | string | null;
  now?: Date;
}

export interface PlanEntitlements {
  readonly tier: CanonicalPlanTier;
  readonly canAccessWorkspace: boolean;
  readonly canUseMiraChat: boolean;
  readonly canExportShiftReports: boolean;
  readonly canInviteTeam: boolean;
  readonly canManageTeam: boolean;
  readonly canUseCmmsSync: boolean;
  readonly canUsePlantAnalytics: boolean;
  /** `1` for personal single-seat tiers, `null` for unlimited/plant seats, `0` when blocked. */
  readonly maxSeats: number | null;
}

const BLOCKED_ENTITLEMENTS: PlanEntitlements = Object.freeze({
  tier: "none",
  canAccessWorkspace: false,
  canUseMiraChat: false,
  canExportShiftReports: false,
  canInviteTeam: false,
  canManageTeam: false,
  canUseCmmsSync: false,
  canUsePlantAnalytics: false,
  maxSeats: 0,
});

export function normalizeHubPlan(plan: string | null | undefined): Exclude<CanonicalPlanTier, "trial" | "none"> | null {
  const clean = (plan ?? "").trim().toLowerCase();
  if (clean === "technician_free" || clean === "free") return "technician_free";
  if (clean === "solo_tech" || clean === "solo-tech") return "solo_tech";
  if (clean === "plant_team" || clean === "plant-team") return "plant_team";
  if (clean === "enterprise" || clean === "pilot") return "enterprise";
  return null;
}

export function resolvePlanEntitlements(input: PlanEntitlementInput): PlanEntitlements {
  const status = (input.status ?? "").trim().toLowerCase();
  const now = input.now ?? new Date();

  if (!status || status === "pending" || status === "expired") {
    return BLOCKED_ENTITLEMENTS;
  }

  if (status === "trial") {
    if (input.trialExpiresAt) {
      const expires = input.trialExpiresAt instanceof Date
        ? input.trialExpiresAt
        : new Date(input.trialExpiresAt);
      if (Number.isNaN(expires.getTime()) || now > expires) {
        return BLOCKED_ENTITLEMENTS;
      }
    }
    return Object.freeze({
      tier: "trial",
      canAccessWorkspace: true,
      canUseMiraChat: true,
      canExportShiftReports: true,
      canInviteTeam: true,
      canManageTeam: true,
      canUseCmmsSync: true,
      canUsePlantAnalytics: true,
      maxSeats: null,
    });
  }

  if (status === "admin") {
    return Object.freeze({
      tier: "enterprise",
      canAccessWorkspace: true,
      canUseMiraChat: true,
      canExportShiftReports: true,
      canInviteTeam: true,
      canManageTeam: true,
      canUseCmmsSync: true,
      canUsePlantAnalytics: true,
      maxSeats: null,
    });
  }

  if (status !== "approved") {
    return BLOCKED_ENTITLEMENTS;
  }

  const normalized = normalizeHubPlan(input.plan);

  if (normalized === "technician_free") {
    return Object.freeze({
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
  }

  if (normalized === "solo_tech") {
    return Object.freeze({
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
  }

  if (normalized === "plant_team") {
    return Object.freeze({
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
  }

  // Legacy approved accounts with plan='enterprise' or NULL/empty (pre-tier-split paid/approved pilots).
  // Any unrecognized non-empty plan string fails closed (least privilege).
  const isLegacyUnset = input.plan == null || input.plan.trim() === "";
  if (normalized === "enterprise" || isLegacyUnset) {
    return Object.freeze({
      tier: "enterprise",
      canAccessWorkspace: true,
      canUseMiraChat: true,
      canExportShiftReports: true,
      canInviteTeam: true,
      canManageTeam: true,
      canUseCmmsSync: true,
      canUsePlantAnalytics: true,
      maxSeats: null,
    });
  }

  return BLOCKED_ENTITLEMENTS;
}

export type BooleanPlanCapability = {
  [K in keyof PlanEntitlements]: PlanEntitlements[K] extends boolean ? K : never;
}[keyof PlanEntitlements];

/**
 * Server-side subscription tier gate. Returns `null` when allowed, or a 403
 * NextResponse directing the caller to `/upgrade` when their tier does not
 * include `capability`.
 */
export function planCapabilityOr403(
  ctx: {
    status?: string | null;
    plan?: string | null;
    trialExpiresAt?: Date | string | null;
    platformAdmin?: boolean;
  },
  capability: BooleanPlanCapability,
): NextResponse | null {
  if (ctx.platformAdmin) return null;
  const entitlements = resolvePlanEntitlements({
    status: ctx.status,
    plan: ctx.plan,
    trialExpiresAt: ctx.trialExpiresAt,
  });
  if (entitlements[capability]) return null;
  return NextResponse.json(
    {
      error: "Your current plan does not include this feature. Upgrade your MIRA workspace to continue.",
      code: "plan_upgrade_required",
      capability,
      current_plan: ctx.plan ?? entitlements.tier,
      upgrade_url: "/upgrade",
    },
    { status: 403, headers: { "Cache-Control": "no-store" } },
  );
}
