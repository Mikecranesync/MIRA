/**
 * Permission-based, segmented email subscription for the FactoryLM Free Toolkit.
 *
 * Rules:
 * - Zero registration wall on free tools; email subscription is strictly optional.
 * - Explicit affirmative consent checkbox required (consent === true).
 * - Segmented by equipment / maintenance discipline.
 * - One-click HMAC-signed unsubscribe token (GET /api/toolkit/unsubscribe).
 * - NEVER sends external marketing emails unless TOOLKIT_EMAIL_SENDING_ENABLED === "true".
 * - Zero PII sent to PostHog (captures segment & source_tool only).
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { neon } from "@neondatabase/serverless";
import { captureServerEvent } from "../lib/posthog-server.js";

export const TOOLKIT_SEGMENTS = [
  { id: "vfd-drives", label: "VFDs, Drives & Motors" },
  { id: "plc-controls", label: "PLCs, HMIs & Control Panels" },
  { id: "motors-electrical", label: "Industrial Electrical & Power" },
  { id: "mech-hyd-pneu", label: "Mechanical, Hydraulics & Pneumatics" },
  { id: "plant-management", label: "Maintenance Supervision & Reliability" },
] as const;

export type ToolkitSegmentId = (typeof TOOLKIT_SEGMENTS)[number]["id"];
const VALID_SEGMENTS = new Set<string>(TOOLKIT_SEGMENTS.map((s) => s.id));

export const TOOLKIT_CONSENT_VERSION = "toolkit-email-consent-v1";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SAFE_SLUG_RE = /^[a-z0-9._:/-]{1,80}$/i;

export interface ValidToolkitSubscription {
  readonly email: string;
  readonly segment: ToolkitSegmentId;
  readonly consent: true;
  readonly sourceTool: string;
  readonly utmSource: string | null;
  readonly utmMedium: string | null;
  readonly utmCampaign: string | null;
  readonly utmContent: string | null;
  readonly utmTerm: string | null;
}

export type ToolkitSubscriptionValidation =
  | { ok: true; value: ValidToolkitSubscription }
  | { ok: false; errors: string[] };

function cleanOpt(val: unknown): string | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  if (!trimmed || !SAFE_SLUG_RE.test(trimmed)) return null;
  return trimmed;
}

export function validateToolkitSubscription(input: unknown): ToolkitSubscriptionValidation {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, errors: ["Request body must be a JSON object."] };
  }
  const body = input as Record<string, unknown>;
  const errors: string[] = [];

  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!email || email.length > 320 || !EMAIL_RE.test(email)) {
    errors.push("Enter a valid email address.");
  }

  const segment = typeof body.segment === "string" ? body.segment.trim() : "";
  if (!VALID_SEGMENTS.has(segment)) {
    errors.push("Select your primary equipment or maintenance area.");
  }

  if (body.consent !== true) {
    errors.push("Confirm permission to receive weekly technical troubleshooting briefs (you can unsubscribe in 1 click).");
  }

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    value: {
      email,
      segment: segment as ToolkitSegmentId,
      consent: true,
      sourceTool: cleanOpt(body.source_tool) ?? "toolkit",
      utmSource: cleanOpt(body.utm_source),
      utmMedium: cleanOpt(body.utm_medium),
      utmCampaign: cleanOpt(body.utm_campaign),
      utmContent: cleanOpt(body.utm_content),
      utmTerm: cleanOpt(body.utm_term),
    },
  };
}

function unsubscribeSecret(): string {
  const configured = process.env.TOOLKIT_UNSUBSCRIBE_SECRET?.trim() || process.env.JWT_SECRET?.trim();
  if (configured) return configured;
  if (process.env.NODE_ENV === "production") {
    throw new Error("TOOLKIT_UNSUBSCRIBE_SECRET or JWT_SECRET must be set in production.");
  }
  return "factorylm-local-dev-unsubscribe-secret";
}

export function createUnsubscribeToken(email: string): string {
  const normalized = email.trim().toLowerCase();
  const payload = Buffer.from(normalized, "utf8").toString("base64url");
  const sig = createHmac("sha256", unsubscribeSecret()).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export function verifyUnsubscribeToken(token: string): string | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  if (!payload || !sig) return null;
  const expected = createHmac("sha256", unsubscribeSecret()).update(payload).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const email = Buffer.from(payload, "base64url").toString("utf8").trim().toLowerCase();
    return EMAIL_RE.test(email) ? email : null;
  } catch {
    return null;
  }
}

export interface ToolkitSubscribeResult {
  readonly ok: boolean;
  readonly stored: boolean;
  readonly mode: "database" | "local_preview";
  readonly segment: ToolkitSegmentId;
  readonly unsubscribePath?: string;
  readonly message: string;
}

export async function ensureToolkitSubscriberSchema(): Promise<void> {
  const url = process.env.NEON_DATABASE_URL;
  if (!url) return;
  const db = neon(url);
  await db`
    CREATE TABLE IF NOT EXISTS toolkit_subscribers (
      email             TEXT PRIMARY KEY,
      segment           TEXT NOT NULL,
      source_tool       TEXT NOT NULL,
      consent_version   TEXT NOT NULL,
      consented_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      utm_source        TEXT,
      utm_medium        TEXT,
      utm_campaign      TEXT,
      utm_content       TEXT,
      utm_term          TEXT,
      unsubscribed_at   TIMESTAMPTZ,
      updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`;
}

export async function recordToolkitSubscription(
  sub: ValidToolkitSubscription,
): Promise<ToolkitSubscribeResult> {
  const token = createUnsubscribeToken(sub.email);
  const unsubscribePath = `/api/toolkit/unsubscribe?token=${encodeURIComponent(token)}`;
  const url = process.env.NEON_DATABASE_URL;
  const isProd = process.env.NODE_ENV === "production";

  // Content-free PostHog event (zero PII)
  void captureServerEvent({
    event: "toolkit_email_subscribed",
    distinctId: "toolkit_anonymous",
    properties: {
      segment: sub.segment,
      source_tool: sub.sourceTool,
      utm_source: sub.utmSource,
      utm_medium: sub.utmMedium,
      utm_campaign: sub.utmCampaign,
      utm_content: sub.utmContent,
      utm_term: sub.utmTerm,
    },
  });

  if (!url) {
    return {
      ok: true,
      stored: false,
      mode: "local_preview",
      segment: sub.segment,
      ...(isProd ? {} : { unsubscribePath }),
      message: "Preference saved in local preview mode (no external emails are sent until live email delivery is enabled).",
    };
  }

  await ensureToolkitSubscriberSchema();
  const db = neon(url);
  await db`
    INSERT INTO toolkit_subscribers (
      email, segment, source_tool, consent_version, consented_at,
      utm_source, utm_medium, utm_campaign, utm_content, utm_term, unsubscribed_at, updated_at
    ) VALUES (
      ${sub.email}, ${sub.segment}, ${sub.sourceTool}, ${TOOLKIT_CONSENT_VERSION}, NOW(),
      ${sub.utmSource}, ${sub.utmMedium}, ${sub.utmCampaign}, ${sub.utmContent}, ${sub.utmTerm}, NULL, NOW()
    )
    ON CONFLICT (email) DO UPDATE SET
      segment = EXCLUDED.segment,
      source_tool = EXCLUDED.source_tool,
      consent_version = EXCLUDED.consent_version,
      consented_at = NOW(),
      utm_source = COALESCE(toolkit_subscribers.utm_source, EXCLUDED.utm_source),
      utm_medium = COALESCE(toolkit_subscribers.utm_medium, EXCLUDED.utm_medium),
      utm_campaign = COALESCE(toolkit_subscribers.utm_campaign, EXCLUDED.utm_campaign),
      utm_content = COALESCE(toolkit_subscribers.utm_content, EXCLUDED.utm_content),
      utm_term = COALESCE(toolkit_subscribers.utm_term, EXCLUDED.utm_term),
      unsubscribed_at = NULL,
      updated_at = NOW()`;

  return {
    ok: true,
    stored: true,
    mode: "database",
    segment: sub.segment,
    ...(isProd ? {} : { unsubscribePath }),
    message: "Subscribed. Every technical brief includes a one-click unsubscribe link.",
  };
}

export async function processToolkitUnsubscribe(token: string): Promise<{ ok: boolean; message: string }> {
  const email = verifyUnsubscribeToken(token);
  if (!email) {
    return { ok: false, message: "This unsubscribe link is invalid or malformed." };
  }
  const url = process.env.NEON_DATABASE_URL;
  if (url) {
    await ensureToolkitSubscriberSchema();
    const db = neon(url);
    await db`
      UPDATE toolkit_subscribers
      SET unsubscribed_at = NOW(), updated_at = NOW()
      WHERE email = ${email}`;
  }
  return {
    ok: true,
    message: "You have been unsubscribed from FactoryLM technical troubleshooting briefs. No further emails will be sent.",
  };
}
