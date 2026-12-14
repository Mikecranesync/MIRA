import { NextResponse } from "next/server";
import { sessionOr401 } from "@/lib/session";
import { planCapabilityOr403, resolvePlanEntitlements } from "@/capabilities/plan-entitlements";
import pool from "@/lib/db";
import { inviteLinkExpiryCopy } from "@/capabilities/trial-access";
import {
  PilotSeatCapError,
  releasePilotSeatReservation,
  reservePilotSeat,
} from "@/capabilities/pilot-access";
import { createMagicToken, ensureSchema } from "@/lib/users";
import { assertTeamInvitesAllowed, PersonalWorkspaceError } from "@/capabilities/free-workspace";

export const dynamic = "force-dynamic";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const INVITE_ROLES = new Set(["technician", "admin"]);

export async function GET() {
  if (!process.env.NEON_DATABASE_URL) {
    return NextResponse.json({ error: "DB not configured" }, { status: 503 });
  }
  const ctx = await sessionOr401();
  if (ctx instanceof NextResponse) return ctx;
  const canReadTeam =
    ctx.platformAdmin === true || ctx.role === "owner" || ctx.role === "admin";
  if (!canReadTeam) {
    return NextResponse.json(
      { error: "Only workspace admins can view team members" },
      { status: 403 },
    );
  }
  const denied = planCapabilityOr403(ctx, "canManageTeam");
  if (denied) return denied;
  await ensureSchema();
  try {
    const { rows } = await pool.query(
      `SELECT id, name, email, role, status, created_at
       FROM hub_users
       WHERE tenant_id = $1
       ORDER BY created_at ASC`,
      [ctx.tenantId],
    );
    return NextResponse.json(
      rows.map((r: Record<string, unknown>) => ({
        id: r.id,
        name: r.name ?? r.email,
        email: r.email,
        role: r.role,
        status: r.status,
        joinedAt: r.created_at,
      })),
    );
  } catch (err) {
    console.error("[api/team]", err);
    return NextResponse.json({ error: "Query failed" }, { status: 500 });
  }
}

/** Returns whether the email was actually sent. `false` (RESEND_API_KEY unset)
 *  is a deliberate "not configured" signal the caller surfaces to the admin —
 *  it is NOT the same as the throw below, which is a real send failure
 *  (#4370: a missing key must not silently read back as "Invite sent"). */
async function sendInviteEmail(email: string, token: string, inviterEmail: string): Promise<boolean> {
  const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? "https://app.factorylm.com";
  const apiBase = process.env.NEXT_PUBLIC_API_BASE ?? "/hub";
  const inviteUrl = `${appUrl}${apiBase}/magic?token=${token}`;
  const apiKey = process.env.RESEND_API_KEY;

  if (!apiKey) {
    // Never log inviteUrl: it carries the bearer magic token — the complete
    // credential a reader of server logs would need to sign in as this
    // invitee. "Not sent" is surfaced to the caller (see POST below) without
    // ever publishing the token anywhere.
    console.warn("[api/team] RESEND_API_KEY not set — skipping invite email");
    return false;
  }

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      from: "FactoryLM <noreply@factorylm.com>",
      to: [email],
      subject: "You're invited to FactoryLM",
      html: `
        <div style="font-family:Inter,sans-serif;max-width:480px;margin:0 auto;padding:32px 24px;background:#0F172A;color:#F1F5F9;border-radius:12px;">
          <div style="margin-bottom:24px;">
            <span style="font-size:24px;font-weight:700;color:#2563EB;">FactoryLM</span>
          </div>
          <h2 style="font-size:20px;font-weight:600;margin-bottom:8px;">Join your FactoryLM workspace</h2>
          <p style="color:#94A3B8;margin-bottom:24px;">${inviterEmail} invited you to join their maintenance workspace. ${inviteLinkExpiryCopy()} No password is needed — opening it signs you in.</p>
          <a href="${inviteUrl}"
             style="display:inline-block;padding:12px 28px;background:linear-gradient(135deg,#2563EB,#0891B2);color:#fff;text-decoration:none;border-radius:8px;font-weight:600;font-size:15px;">
            Accept invite
          </a>
          <p style="color:#64748B;font-size:12px;margin-top:24px;">If you did not expect this invite, you can safely ignore this email.</p>
        </div>
      `,
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    console.error("[api/team] Resend error:", res.status, body);
    throw new Error("Failed to send invite email");
  }
  return true;
}

export async function POST(req: Request) {
  if (!process.env.NEON_DATABASE_URL) {
    return NextResponse.json({ error: "DB not configured" }, { status: 503 });
  }
  const ctx = await sessionOr401();
  if (ctx instanceof NextResponse) return ctx;
  await ensureSchema();

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }

  const email = String((body as { email?: unknown }).email ?? "").trim().toLowerCase();
  const requestedRole = String((body as { role?: unknown }).role ?? "technician").trim().toLowerCase();
  const role = INVITE_ROLES.has(requestedRole) ? requestedRole : "";

  if (!EMAIL_RE.test(email)) {
    return NextResponse.json({ error: "valid email required" }, { status: 400 });
  }
  if (!role) {
    return NextResponse.json({ error: "role must be technician or admin" }, { status: 400 });
  }

  try {
    const caller = await pool.query(
      `SELECT role, status
       FROM hub_users
       WHERE id = $1 AND tenant_id = $2
       LIMIT 1`,
      [ctx.userId, ctx.tenantId],
    );
    const callerRole = String(caller.rows[0]?.role ?? "");
    const callerStatus = String(caller.rows[0]?.status ?? "");
    const canInvite = callerRole === "owner" || callerRole === "admin" || callerStatus === "admin";
    if (!canInvite) {
      return NextResponse.json({ error: "Only workspace admins can invite members" }, { status: 403 });
    }
    const planDenied = planCapabilityOr403(ctx, "canInviteTeam");
    if (planDenied) return planDenied;

    await assertTeamInvitesAllowed(pool, ctx.tenantId);

    const existing = await pool.query(
      `SELECT id, tenant_id
       FROM hub_users
       WHERE email_lower = LOWER($1)
       LIMIT 1`,
      [email],
    );
    if (existing.rows[0] && String(existing.rows[0].tenant_id) !== ctx.tenantId) {
      return NextResponse.json(
        { error: "That email already belongs to another workspace" },
        { status: 409 },
      );
    }

    // Enforce plan maxSeats cap (e.g. Plant Team = 10 seats) atomically via a
    // tenant-scoped transaction lock held across BOTH the seat count and the
    // `hub_magic_tokens` invite insert (eliminates TOCTOU race).
    const entitlements = resolvePlanEntitlements({
      status: ctx.status,
      plan: ctx.plan,
      trialExpiresAt: ctx.trialExpiresAt,
    });
    const alreadyMemberInTenant =
      Boolean(existing.rows[0]) && String(existing.rows[0].tenant_id) === ctx.tenantId;
    const enforceSeatCap =
      !ctx.platformAdmin && entitlements.maxSeats !== null && !alreadyMemberInTenant;

    // #4878 (F1/F2/F4): no-op when the flag is off or this tenant isn't an
    // active pilot (reservePilotSeat checks hub_tenants.pilot_status itself).
    await reservePilotSeat(ctx.tenantId, email);

    let token: string;
    if (enforceSeatCap) {
      if (typeof pool.connect !== "function") {
        await releasePilotSeatReservation(ctx.tenantId, email).catch(() => {});
        return NextResponse.json(
          {
            error: "Seat enforcement unavailable — please retry shortly",
            code: "seat_enforcement_unavailable",
          },
          { status: 503 },
        );
      }
      let seatClient;
      try {
        seatClient = await pool.connect();
        await seatClient.query("BEGIN");
        await seatClient.query(
          "SELECT pg_advisory_xact_lock(hashtextextended('team-seat:' || $1, 0))",
          [ctx.tenantId],
        );
        const { rows: seatRows } = await seatClient.query<{ used_seats: string | number }>(
          `SELECT (
             (SELECT COUNT(*) FROM hub_users WHERE tenant_id = $1)
             + (SELECT COUNT(DISTINCT LOWER(email)) FROM hub_magic_tokens
                WHERE tenant_id = $1 AND purpose = 'invite' AND used_at IS NULL AND expires_at > NOW()
                  AND LOWER(email) <> LOWER($2)
                  AND LOWER(email) NOT IN (SELECT email_lower FROM hub_users WHERE tenant_id = $1))
           )::integer AS used_seats`,
          [ctx.tenantId, email],
        );
        const usedSeats = Number(seatRows[0]?.used_seats ?? NaN);
        if (!Number.isSafeInteger(usedSeats) || usedSeats < 0) {
          throw new Error("Seat count unavailable");
        }
        if (usedSeats >= entitlements.maxSeats!) {
          await seatClient.query("ROLLBACK");
          await releasePilotSeatReservation(ctx.tenantId, email).catch(() => {});
          return NextResponse.json(
            {
              error: `Your ${entitlements.tier.replace("_", " ")} plan includes up to ${entitlements.maxSeats} seats (${usedSeats} used/pending). Upgrade to Enterprise for additional seats.`,
              code: "seat_limit_reached",
              max_seats: entitlements.maxSeats,
              used_seats: usedSeats,
            },
            { status: 409 },
          );
        }
        token = await createMagicToken(email, {
          tenantId: ctx.tenantId,
          role,
          invitedBy: ctx.userId,
          client: seatClient as unknown as { query: typeof pool.query },
        });
        await seatClient.query("COMMIT");
      } catch (seatErr) {
        await seatClient?.query("ROLLBACK").catch(() => {});
        await releasePilotSeatReservation(ctx.tenantId, email).catch((releaseErr) => {
          console.error("[api/team] failed to release seat after token creation failure", releaseErr);
        });
        throw seatErr;
      } finally {
        seatClient?.release();
      }
    } else {
      // F4 (Codex #4664 / #4878 review round 1): if the reservation above
      // succeeded but the token itself can't be created, release the seat
      // immediately rather than stranding it.
      try {
        token = await createMagicToken(email, {
          tenantId: ctx.tenantId,
          role,
          invitedBy: ctx.userId,
        });
      } catch (tokenErr) {
        await releasePilotSeatReservation(ctx.tenantId, email).catch((releaseErr) => {
          console.error("[api/team] failed to release seat after token creation failure", releaseErr);
        });
        throw tokenErr;
      }
    }
    const emailSent = await sendInviteEmail(email, token, ctx.email);
    return NextResponse.json({
      ok: true,
      email,
      role,
      emailSent,
      ...(emailSent
        ? {}
        : {
            // Honest "not sent" without a secret-delivery side channel — the
            // invite link (which carries the bearer token) is never written
            // to logs or returned here. See sendInviteEmail above.
            warning:
              "Invite created, but no email provider is configured — this invite was not emailed. Contact support to enable email delivery, then send the invite again.",
          }),
    });
  } catch (err) {
    if (err instanceof PersonalWorkspaceError) return NextResponse.json({ error: err.message }, { status: 403 });
    if (err instanceof PilotSeatCapError) {
      return NextResponse.json({ error: err.message }, { status: 409 });
    }
    console.error("[api/team] invite", err);
    return NextResponse.json({ error: "Invite failed" }, { status: 500 });
  }
}
