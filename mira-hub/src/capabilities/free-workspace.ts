import type { Pool } from "pg";
import { normalizeHubPlan } from "./plan-entitlements";

export class PersonalWorkspaceError extends Error {
  constructor(
    message = "Free technician workspaces are for one person. Contact FactoryLM to arrange a team workspace or plant pilot.",
  ) {
    super(message);
  }
}

/**
 * Durable workspace policy — enforces single-seat boundaries for both
 * `technician_free` ($0) and `solo_tech` ($29/mo) workspaces even after
 * rollout flags change, while unlocking team invitations if the workspace
 * owner upgrades to `plant_team` ($499/mo) or `enterprise`.
 */
export async function assertTeamInvitesAllowed(db: Pick<Pool, "query">, tenantId: string): Promise<void> {
  const { rows } = await db.query(
    `SELECT t.signup_offer, u.plan AS owner_plan
       FROM hub_tenants t
       LEFT JOIN hub_users u ON u.id = t.owner_user_id
      WHERE t.id = $1
      LIMIT 1`,
    [tenantId],
  );
  const row = rows[0] as { signup_offer?: string | null; owner_plan?: string | null } | undefined;
  const rawPlan = typeof row?.owner_plan === "string" ? row.owner_plan.trim() : "";
  const ownerPlan = normalizeHubPlan(rawPlan || null);

  // Paid multi-seat tiers unlock team invites even if the tenant started free.
  if (ownerPlan === "plant_team" || ownerPlan === "enterprise") {
    return;
  }
  if (ownerPlan === "solo_tech") {
    throw new PersonalWorkspaceError(
      "Solo Tech workspaces are for one person. Upgrade to Plant Team ($499/mo per plant) to invite teammates.",
    );
  }
  if (ownerPlan === "technician_free" || row?.signup_offer === "technician_free") {
    throw new PersonalWorkspaceError();
  }
  if (rawPlan && !ownerPlan) {
    throw new PersonalWorkspaceError(
      "This workspace plan does not permit team invitations. Upgrade to Plant Team ($499/mo per plant) to invite teammates.",
    );
  }
}
