import { NextResponse } from "next/server";
import db from "@/lib/db";
import {
  isValidUuid,
  listPartnerKeys,
  mintPartnerKey,
  revokePartnerKey,
} from "@/lib/i3x/partner-keys";
import { sessionOr401 } from "@/lib/session";

export const dynamic = "force-dynamic";

const MAX_ACTIVE_TRIAL_KEYS_PER_TENANT = 3;
const SELF_SERVE_LABEL = "trial-50-per-day" as const;
const PARTNER_KEY_ADMIN_ROLES = new Set(["owner", "admin"]);

function noStoreJson(body: object, status = 200): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

function requirePartnerKeyAdmin(role: string | undefined): NextResponse | null {
  const normalized = typeof role === "string" ? role.trim().toLowerCase() : "";
  if (!PARTNER_KEY_ADMIN_ROLES.has(normalized)) {
    return noStoreJson(
      {
        error: "forbidden",
        message: "Workspace admin or owner role required to manage Partner API keys.",
      },
      403,
    );
  }
  return null;
}

export async function GET(): Promise<NextResponse> {
  const session = await sessionOr401();
  if (session instanceof NextResponse) return session;
  const denied = requirePartnerKeyAdmin(session.role);
  if (denied) return denied;

  const keys = await listPartnerKeys(db, { tenantId: session.tenantId });
  return noStoreJson({ keys });
}

export async function POST(): Promise<NextResponse> {
  const session = await sessionOr401();
  if (session instanceof NextResponse) return session;
  const denied = requirePartnerKeyAdmin(session.role);
  if (denied) return denied;

  const existing = await listPartnerKeys(db, { tenantId: session.tenantId });
  const activeTrialCount = existing.filter(
    (k) => k.enabled && k.label === SELF_SERVE_LABEL,
  ).length;
  if (activeTrialCount >= MAX_ACTIVE_TRIAL_KEYS_PER_TENANT) {
    return noStoreJson(
      {
        error: "trial_key_limit_reached",
        message: `Maximum of ${MAX_ACTIVE_TRIAL_KEYS_PER_TENANT} active ${SELF_SERVE_LABEL} keys per workspace. Revoke an unused key before minting a new one.`,
      },
      409,
    );
  }

  const minted = await mintPartnerKey(db, {
    tenantId: session.tenantId,
    label: SELF_SERVE_LABEL,
    apply: true,
  });

  return noStoreJson(
    {
      key: minted.plaintextKey,
      record: minted.record,
      notice: "Copy this Bearer key now. It is shown once and stored only as a SHA-256 hash.",
    },
    201,
  );
}

export async function DELETE(request: Request): Promise<NextResponse> {
  const session = await sessionOr401();
  if (session instanceof NextResponse) return session;
  const denied = requirePartnerKeyAdmin(session.role);
  if (denied) return denied;

  const keyId = new URL(request.url).searchParams.get("id")?.trim() ?? "";
  if (!isValidUuid(keyId)) {
    return noStoreJson({ error: "invalid_key_id" }, 400);
  }

  try {
    const result = await revokePartnerKey(db, {
      keyId,
      tenantId: session.tenantId,
      apply: true,
    });
    if (!result.record) {
      return noStoreJson({ error: "not_found" }, 404);
    }
    return noStoreJson({ revoked: true, record: result.record });
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Partner key not found")) {
      return noStoreJson({ error: "not_found" }, 404);
    }
    throw err;
  }
}
