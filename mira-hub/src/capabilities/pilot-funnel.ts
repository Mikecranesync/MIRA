import pool from "@/lib/db";
import { isPilotApprovalRequired } from "./pilot-access";

// Verified technician signup is measured separately from pilot admission.
// Pilot applications reuse the original #4877 persistence and owner notification.
//   1. attributionFromRequest — parse utm_*/gclid/fbclid off the signup request
//   2. recordPilotApplication — persist one row per tenant (108_pilot_applications.sql)
//   3. captureFunnelEvent / notifyOwnerOfApplication — telemetry + owner email

// ---------------------------------------------------------------------------
// 1. Attribution
// ---------------------------------------------------------------------------

export interface PilotAttribution {
  /** Computed by the Hub at token issuance. Absent on old and unattributed receipts. */
  eligibleSignup?: true;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  utmContent: string | null;
  utmTerm: string | null;
  /** Presence only — the click id itself is never stored (ad-click-bound
   * identifier, PII-adjacent; see security-boundaries.md). */
  hasGclid: boolean;
  hasFbclid: boolean;
}

const EMPTY_ATTRIBUTION: PilotAttribution = {
  utmSource: null,
  utmMedium: null,
  utmCampaign: null,
  utmContent: null,
  utmTerm: null,
  hasGclid: false,
  hasFbclid: false,
};

const MAX_FIELD_LEN = 128;
// Allowlist charset covering real ad-platform UTM values (letters, digits,
// space, -, _, ., %, +). Everything else — quotes, angle brackets, control
// chars, newlines — is stripped before this value is stored or emailed.
const UNSAFE_CHARS_RE = /[^a-zA-Z0-9 ._%+-]/g;

function sanitizeField(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().replace(UNSAFE_CHARS_RE, "").slice(0, MAX_FIELD_LEN);
  return cleaned.length > 0 ? cleaned : null;
}

function hasNonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.length > 0;
}

function attributionFromParams(params: URLSearchParams): PilotAttribution {
  const page = params.get("utm_content");
  return {
    utmSource: sanitizeField(params.get("utm_source")),
    utmMedium: sanitizeField(params.get("utm_medium")),
    utmCampaign: sanitizeField(params.get("utm_campaign")),
    utmContent: page && drivePages.has(page) ? page : sanitizeField(page),
    utmTerm: sanitizeField(params.get("utm_term")),
    hasGclid: hasNonEmptyString(params.get("gclid")),
    hasFbclid: hasNonEmptyString(params.get("fbclid")),
  };
}

function attributionFromBody(body: unknown): PilotAttribution {
  if (!body || typeof body !== "object") return EMPTY_ATTRIBUTION;
  const b = body as Record<string, unknown>;
  return {
    utmSource: sanitizeField(b.utm_source),
    utmMedium: sanitizeField(b.utm_medium),
    utmCampaign: sanitizeField(b.utm_campaign),
    utmContent: sanitizeField(b.utm_content),
    utmTerm: sanitizeField(b.utm_term),
    hasGclid: hasNonEmptyString(b.gclid),
    hasFbclid: hasNonEmptyString(b.fbclid),
  };
}

function mergeAttribution(primary: PilotAttribution, fallback: PilotAttribution): PilotAttribution {
  return {
    utmSource: primary.utmSource ?? fallback.utmSource,
    utmMedium: primary.utmMedium ?? fallback.utmMedium,
    utmCampaign: primary.utmCampaign ?? fallback.utmCampaign,
    utmContent: primary.utmContent ?? fallback.utmContent,
    utmTerm: primary.utmTerm ?? fallback.utmTerm,
    hasGclid: primary.hasGclid || fallback.hasGclid,
    hasFbclid: primary.hasFbclid || fallback.hasFbclid,
  };
}

function productionFunnel(): boolean {
  if (process.env.FACTORYLM_FUNNEL_ENV !== "production") return false;
  try {
    return new URL(process.env.NEXTAUTH_URL ?? "").origin === "https://app.factorylm.com"
      && (process.env.MIRA_MARKETING_ORIGIN ?? "https://factorylm.com") === "https://factorylm.com";
  } catch { return false; }
}

// A same-origin referer can be missing. Only a positively attributed handoff
// is measured. This classification never controls authentication or access.
export function attributionFromRequest(req: Request, body?: unknown): PilotAttribution {
  let fromReferer = EMPTY_ATTRIBUTION;
  const referer = req.headers.get("referer");
  if (referer) {
    try {
      const page = new URL(referer);
      const params = page.searchParams;
      fromReferer = attributionFromParams(params);
      if (body === undefined && productionFunnel() && page.origin === "https://app.factorylm.com"
          && /^\/signup\/?$/.test(page.pathname) && !params.has("intent")
          && !params.has("synthetic") && !params.has("flm_internal")
          && params.getAll("utm_medium").length === 1 && params.get("utm_medium") === "web"
          && params.getAll("utm_source").length === 1 && approvedSource(params.get("utm_source"))
          && !/bot|crawler|spider|headless/i.test(req.headers.get("user-agent") ?? "")) {
        return { ...fromReferer, eligibleSignup: true };
      }
    } catch {
      // Malformed/relative Referer header — not fatal, just no signal.
    }
  }
  return mergeAttribution(attributionFromBody(body), fromReferer);
}

// ---------------------------------------------------------------------------
// 2. Persistence (108_pilot_applications.sql)
// ---------------------------------------------------------------------------

export interface RecordPilotApplicationInput {
  tenantId: string;
  userId: string;
  attribution: PilotAttribution;
}

/**
 * Inserts the attribution row for a NEW pilot application. `UNIQUE
 * (tenant_id)` + `ON CONFLICT DO NOTHING` makes this idempotent: a second
 * call for the same tenant (e.g. a concurrent-request race through
 * `ensureUserAndTenant`) returns `null` without erroring.
 *
 * Throws on a genuine DB error — the caller (`handlePilotApplicationSubmitted`)
 * decides what that should mean for the event/email, which differs from "this
 * tenant already has a row" (see that function's doc comment).
 */
export async function recordPilotApplication(
  input: RecordPilotApplicationInput,
): Promise<string | null> {
  const a = input.attribution;
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO pilot_applications
       (tenant_id, user_id, utm_source, utm_medium, utm_campaign, utm_content, utm_term, has_gclid, has_fbclid)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (tenant_id) DO NOTHING
     RETURNING id`,
    [
      input.tenantId,
      input.userId,
      a.utmSource,
      a.utmMedium,
      a.utmCampaign,
      a.utmContent,
      a.utmTerm,
      a.hasGclid,
      a.hasFbclid,
    ],
  );
  return rows[0]?.id ?? null;
}

// ---------------------------------------------------------------------------
// 3a. PostHog funnel events
// ---------------------------------------------------------------------------

/**
 * The full pilot funnel. Only `pilot_application_submitted` is wired in this
 * PR (from `handlePilotApplicationSubmitted` below, called by the register
 * route). The rest have an obvious single existing seam and are listed here
 * so the next PR wires them without re-deriving where:
 *   - pilot_approved              → mira-hub/src/app/(hub)/api/admin/pilots/[tenantId]/approve/route.ts (PR #4882)
 *   - pilot_first_manual_uploaded → mira-hub/src/lib/node-knowledge-ingest.ts or
 *                                   mira-hub/src/app/api/documents/upload/route.ts, gated on
 *                                   "is this tenant's first knowledge_entries row"
 *   - pilot_first_cited_answer    → mira-hub/src/app/api/equipment-notebooks/[id]/chat/route.ts
 *                                   (or /api/assets/[id]/chat), gated on "first turn with a citation"
 *   - pilot_answer_rated          → the rating path inside
 *                                   mira-hub/src/app/api/equipment-notebooks/[id]/chat/route.ts
 * See docs/runbooks/pilot-funnel-events.md for the full checklist.
 */
export const PILOT_FUNNEL_EVENTS = [
  "verified_signup",
  "pilot_application_submitted",
  "pilot_approved",
  "pilot_first_manual_uploaded",
  "pilot_first_cited_answer",
  "pilot_answer_rated",
] as const;
export type PilotFunnelEvent = (typeof PILOT_FUNNEL_EVENTS)[number];

// Validate independently at the Hub trust boundary. No raw URLs or query values.
const drivePages = new Map([
  ["/parameters/powerflex-525", "powerflex-525"],
  ["/parameters/siemens-sinamics-g120", "sinamics-g120"],
  ["/powerflex-525-fault-codes", "powerflex-525"],
  ["/durapulse-gs10-fault-codes", "gs10"],
  ["/siemens-sinamics-g120-fault-codes", "sinamics-g120c"],
]);

function approvedSource(value?: string | null) {
  return value && ["google", "bing", "youtube", "linkedin", "chatgpt", "direct"].includes(value) ? value : null;
}

export function captureVerifiedSignup(tenantId: string, a?: PilotAttribution) {
  if (process.env.MIRA_VERIFIED_SIGNUP_MEASUREMENT !== "1" || !productionFunnel() || !a?.eligibleSignup || a.utmMedium !== "web") return;
  const path = a?.utmContent ?? "";
  captureFunnelEvent("verified_signup", tenantId, {
    $insert_id: "verified_signup-" + tenantId,
    utm_source: approvedSource(a?.utmSource),
    guide_path: drivePages.has(path) ? path : null,
    equipment: drivePages.get(path) ?? null,
  });
}

export type PilotFunnelEventProperties = Record<string, string | number | boolean | null>;

// Named PLG_POSTHOG_KEY / PLG_POSTHOG_HOST — NOT a new POSTHOG_PROJECT_KEY
// name — to match mira-web/src/lib/posthog-server.ts exactly, so one Doppler
// key/host pair serves both mira-web's and mira-hub's server-side capture.
// Read at CALL time (not module load) so tests can toggle them per-case.
function posthogKey(): string {
  return (process.env.PLG_POSTHOG_KEY ?? "").trim();
}
function posthogHost(): string {
  // `||`, not `??`: compose forwards an UNSET var as "" (${PLG_POSTHOG_HOST:-}).
  return (process.env.PLG_POSTHOG_HOST?.trim() || "https://us.i.posthog.com").replace(/\/+$/, "");
}

const CAPTURE_TIMEOUT_MS = 3000;

/**
 * Server-side PostHog capture. Fire-and-forget: callers must NOT await this
 * in the response path. No-ops silently when `PLG_POSTHOG_KEY` is unset
 * (dev/staging-without-telemetry must never page). Never throws — every
 * failure path (missing key, bad distinctId, network error, timeout) is
 * swallowed and logged, not raised.
 *
 * `properties` is a plain allowlisted map the caller builds — this function
 * does not accept free text. Callers must never pass email, name, company
 * free text, question text, or file names (security-boundaries.md PII rule).
 */
export function captureFunnelEvent(
  event: PilotFunnelEvent,
  distinctId: string,
  properties?: PilotFunnelEventProperties,
): void {
  try {
    const apiKey = posthogKey();
    if (!productionFunnel() || !apiKey || !distinctId) return;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), CAPTURE_TIMEOUT_MS);

    const body = JSON.stringify({
      api_key: apiKey,
      event,
      distinct_id: distinctId,
      properties: { $lib: "mira-hub-server", ...properties },
      timestamp: new Date().toISOString(),
    });

    fetch(`${posthogHost()}/capture/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      signal: controller.signal,
    })
      .then((res) => {
        if (!res.ok) console.warn(`[pilot-funnel] posthog capture rejected: HTTP ${res.status}`);
      })
      .catch((err) => {
        console.warn("[pilot-funnel] posthog capture failed:", err instanceof Error ? err.message : err);
      })
      .finally(() => clearTimeout(timeout));
  } catch (err) {
    // Belt-and-suspenders: a synchronous throw (e.g. a hostile `fetch` shim
    // in a test) must still never propagate to the caller.
    console.warn("[pilot-funnel] posthog capture setup failed:", err instanceof Error ? err.message : err);
  }
}

// ---------------------------------------------------------------------------
// 3b. Owner notification (Resend)
// ---------------------------------------------------------------------------

export interface PilotApplicationNotice {
  email: string;
  name: string | null;
  tenantId: string;
  /** hub_tenants.name — the closest thing the frozen signup page captures to
   * a "company" field (ensureUserAndTenant defaults it to the user's name,
   * else their email; there is no separate company input today). */
  tenantName: string;
  attribution: PilotAttribution;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const NOTIFY_TIMEOUT_MS = 5000;

/**
 * Emails the pilot owner (`PILOT_OWNER_EMAIL`, default `mike@factorylm.com`)
 * that a new pilot application came in. Reuses the exact Resend call shape
 * as `sendInviteEmail` in `mira-hub/src/app/api/team/route.ts` — same env var
 * (`RESEND_API_KEY`), same `from` address. Fire-and-forget with a timeout:
 * any failure (missing key, network error, non-2xx, timeout) is only logged,
 * never thrown — this must never surface to or slow the registration
 * response. Every piece of applicant-controlled text is HTML-escaped before
 * it goes into the email body.
 */
export async function notifyOwnerOfApplication(notice: PilotApplicationNotice): Promise<void> {
  try {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      console.warn("[pilot-funnel] RESEND_API_KEY not set — skipping owner notification");
      return;
    }
    const ownerEmail = process.env.PILOT_OWNER_EMAIL?.trim() || "mike@factorylm.com";
    const a = notice.attribution;
    const utmRows: Array<[string, string | null]> = [
      ["utm_source", a.utmSource],
      ["utm_medium", a.utmMedium],
      ["utm_campaign", a.utmCampaign],
      ["utm_content", a.utmContent],
      ["utm_term", a.utmTerm],
    ];
    const utmLines = utmRows
      .filter(([, v]) => v)
      .map(([k, v]) => `<li>${escapeHtml(k)}: ${escapeHtml(String(v))}</li>`)
      .join("");
    const clickFlags = [a.hasGclid ? "gclid" : null, a.hasFbclid ? "fbclid" : null]
      .filter(Boolean)
      .join(", ");

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), NOTIFY_TIMEOUT_MS);
    try {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          from: "FactoryLM <noreply@factorylm.com>",
          to: [ownerEmail],
          subject: "New FactoryLM pilot application",
          html: `
            <div style="font-family:Inter,sans-serif;max-width:480px;margin:0 auto;padding:32px 24px;background:#0F172A;color:#F1F5F9;border-radius:12px;">
              <div style="margin-bottom:24px;">
                <span style="font-size:24px;font-weight:700;color:#2563EB;">FactoryLM</span>
              </div>
              <h2 style="font-size:20px;font-weight:600;margin-bottom:8px;">New pilot application</h2>
              <p style="color:#94A3B8;margin-bottom:8px;">
                ${escapeHtml(notice.email)}${notice.name ? ` (${escapeHtml(notice.name)})` : ""} — ${escapeHtml(notice.tenantName)}
              </p>
              ${utmLines ? `<ul style="color:#94A3B8;font-size:13px;">${utmLines}</ul>` : '<p style="color:#64748B;font-size:13px;">No UTM attribution captured.</p>'}
              ${clickFlags ? `<p style="color:#64748B;font-size:13px;">Click id present: ${escapeHtml(clickFlags)}</p>` : ""}
              <p style="color:#64748B;font-size:13px;margin-top:16px;">Approve by POSTing (not a link — a GET won't do this):</p>
              <pre style="background:#1E293B;color:#E2E8F0;padding:12px;border-radius:6px;font-size:12px;overflow-x:auto;">POST /api/admin/pilots/${escapeHtml(notice.tenantId)}/approve</pre>
            </div>
          `,
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        console.warn("[pilot-funnel] Resend owner-notify error:", res.status, text);
      }
    } finally {
      clearTimeout(timeout);
    }
  } catch (err) {
    console.warn("[pilot-funnel] owner notification failed:", err instanceof Error ? err.message : err);
  }
}

// ---------------------------------------------------------------------------
// Orchestration — the one thing the register route calls
// ---------------------------------------------------------------------------

/**
 * Consolidated onto the real export now that #4882 has merged — this module
 * previously duplicated the function (same env var, same check) because
 * #4882 wasn't on `main` yet when this file was written. Re-exported, not
 * reimplemented, so there is exactly one definition.
 */
export { isPilotApprovalRequired } from "./pilot-access";

export interface PilotApplicationSubmittedInput {
  tenantId: string;
  userId: string;
  email: string;
  name: string | null;
  tenantName: string;
  attribution: PilotAttribution;
}

/**
 * The single best-effort hook the register route calls (fire-and-forget,
 * never awaited in the response path) after a NEW account is created.
 *
 * - Attribution insert failure is logged, not surfaced — but still runs the
 *   event capture and owner email, because a saving bug must never cost Mike
 *   a visible applicant.
 * - A `null` return with NO thrown error means `ON CONFLICT (tenant_id) DO
 *   NOTHING` found this tenant already had a row (a race through
 *   `ensureUserAndTenant`, or a retried request) — that's a genuine duplicate,
 *   so the event and email are skipped to avoid double-notifying Mike for one
 *   signup.
 * - The owner email only fires when `MIRA_PILOT_APPROVAL_REQUIRED` is on, so
 *   open-signup mode doesn't email Mike on every signup.
 */
export async function handlePilotApplicationSubmitted(
  input: PilotApplicationSubmittedInput,
): Promise<void> {
  let isDuplicate = false;
  try {
    const id = await recordPilotApplication({
      tenantId: input.tenantId,
      userId: input.userId,
      attribution: input.attribution,
    });
    isDuplicate = id === null;
  } catch (err) {
    console.error("[pilot-funnel] attribution insert failed — continuing with event + owner email:", err);
  }

  if (isDuplicate) return;

  captureFunnelEvent("pilot_application_submitted", input.tenantId, {
    has_gclid: input.attribution.hasGclid,
    has_fbclid: input.attribution.hasFbclid,
    utm_source: approvedSource(input.attribution.utmSource),
    utm_medium: ["organic", "cpc", "video"].includes(input.attribution.utmMedium ?? "") ? input.attribution.utmMedium : null,
    utm_campaign: input.attribution.utmCampaign === "pilot-launch" ? "pilot-launch" : null,
  });

  if (isPilotApprovalRequired()) {
    await notifyOwnerOfApplication({
      email: input.email,
      name: input.name,
      tenantId: input.tenantId,
      tenantName: input.tenantName,
      attribution: input.attribution,
    });
  }
}
