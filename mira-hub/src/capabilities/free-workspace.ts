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
 * owner upgrades to `plant_team` ($499/mo) or `enterprise`. Return the
 * canonical Plant Team plan for membership writes on that active tier.
 */
export async function assertTeamInvitesAllowed(db: Pick<Pool, "query">, tenantId: string): Promise<"plant_team" | undefined> {
  const { rows } = await db.query(
    `SELECT t.signup_offer, u.plan AS owner_plan, u.status AS owner_status
       FROM hub_tenants t
       LEFT JOIN hub_users u ON u.id = t.owner_user_id AND u.tenant_id = t.id
      WHERE t.id = $1
      LIMIT 1`,
    [tenantId],
  );
  const row = rows[0] as { signup_offer?: string | null; owner_plan?: string | null; owner_status?: string | null } | undefined;
  const rawPlan = typeof row?.owner_plan === "string" ? row.owner_plan.trim() : "";
  const ownerPlan = normalizeHubPlan(rawPlan || null);

  if (ownerPlan === "plant_team") {
    if (row?.owner_status !== "approved") {
      throw new PersonalWorkspaceError("This workspace needs an active Plant Team subscription to invite teammates.");
    }
    return ownerPlan;
  }
  if (ownerPlan === "enterprise") {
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
