/**
 * Product-aware Stripe `checkout.session.completed` routing for `mira-web`.
 *
 * Keeps non-Hub products completely isolated from Hub/CMMS tenant activation:
 *   - `STRIPE_PRICE_API_MONTHLY` ($499/mo Fault & Parts API):
 *       Does NOT create a Hub login user. Idempotently mints 1 key-only
 *       `i3x_api_keys` row (label `founding-api-499`, SHA-256 hash stored,
 *       deduped per checkout session ID) and emails the plaintext key +
 *       `/api/v1/{faults,specs,crosswalk}` curl quickstart via Resend.
 *   - `STRIPE_PRICE_PILOT_ONETIME` ($2,500 30-Day Plant Pilot):
 *       Does NOT create a Hub login user. Records a `billing.pilot_purchased`
 *       audit event and emails buyer confirmation + owner alert (Mike fulfills
 *       48h onboarding manually).
 *   - Solo Tech ($29/mo), Plant Team, and other Hub plans:
 *       Returns `{ handled: false }` so the existing Hub activation + welcome
 *       email flow in `server.ts` runs unchanged.
 */

import { createHash, randomBytes } from "node:crypto";
import { neon } from "@neondatabase/serverless";
import { hubUrl } from "./hub-origin.js";
import {
  bindPartnerApiSubscription,
  findPartnerSubscriptionByCheckoutSession,
  isValidUuid,
  type PartnerApiSubscriptionBinding,
  type SqlTag,
} from "./partner-key-revocation.js";

export type StripeProductRoute = "partner-api" | "plant-pilot" | "hub";

export const FOUNDING_API_KEY_LABEL = "founding-api-499";
export const PARTNER_KEY_PREFIX = "flm_pk_";
const DEFAULT_OWNER_ALERT_EMAIL = "mike@factorylm.com";

export interface CheckoutSessionLike {
  id: string;
  customer?: string | { id: string } | null;
  subscription?: string | { id: string } | null;
  amount_total?: number | null;
  currency?: string | null;
  customer_details?: {
    email?: string | null;
    name?: string | null;
  } | null;
  metadata?: Record<string, string> | null;
  line_items?: {
    data?: Array<{
      price?: string | { id?: string | null } | null;
    }>;
  } | null;
}

export interface ProductRoutingResult {
  handled: boolean;
  route: StripeProductRoute;
  minted?: boolean;
  duplicate?: boolean;
  emailSent?: boolean;
  ownerNotified?: boolean;
}

export interface PartnerKeyInsertResult {
  minted: boolean;
  duplicate: boolean;
  keyId: string | null;
}

export interface SpecialProductRoutingDeps {
  env?: Record<string, string | undefined>;
  fetchLineItemPriceIds?: (sessionId: string) => Promise<string[]>;
  insertApiKeyIdempotent?: (params: {
    tenantId: string;
    keyHash: string;
    label: string;
    checkoutSessionId?: string;
    subscriptionId?: string;
  }) => Promise<PartnerKeyInsertResult>;
  bindPartnerSubscription?: (binding: PartnerApiSubscriptionBinding) => Promise<boolean>;
  generateApiKey?: () => string;
  sendRawEmail?: (opts: {
    to: string;
    subject: string;
    html: string;
    text: string;
  }) => Promise<boolean>;
  recordAuditEvent?: (params: {
    tenantId: string;
    actorType: "system";
    actorId: string;
    action: string;
    resource?: string;
    metadata?: Record<string, unknown>;
  }) => Promise<void> | void;
}

/** SHA-256 hex digest of a plaintext Bearer key. */
export function hashPartnerKey(plaintext: string): string {
  return createHash("sha256").update(plaintext, "utf8").digest("hex");
}

/** Generate a high-entropy Bearer key matching `mira-hub`'s `flm_pk_` format. */
export function generatePartnerApiKey(): string {
  return `${PARTNER_KEY_PREFIX}${randomBytes(32).toString("hex")}`;
}

/**
 * Derive a deterministic, RFC-4122-shaped UUID from a Stripe Checkout Session ID
 * so key-only API purchases are idempotently deduped in `i3x_api_keys` without
 * creating a Hub user or requiring a new DB migration.
 */
export function deterministicSessionTenantId(sessionId: string): string {
  const hex = createHash("sha256")
    .update(`factorylm:stripe-session:${sessionId}`, "utf8")
    .digest("hex");
  const versionByte = `4${hex.slice(13, 16)}`;
  const variantNibble = ((parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  const variantSegment = `${variantNibble}${hex.slice(17, 20)}`;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${versionByte}-${variantSegment}-${hex.slice(20, 32)}`;
}

/** Classify purchased Stripe price IDs into the matching fulfillment lane. */
export function classifyPurchasedPriceIds(
  priceIds: readonly string[],
  env: Record<string, string | undefined> = process.env,
): StripeProductRoute {
  const apiPriceId = env.STRIPE_PRICE_API_MONTHLY?.trim() || "";
  const pilotPriceId = env.STRIPE_PRICE_PILOT_ONETIME?.trim() || "";
  const normalized = new Set(priceIds.map((id) => id.trim()).filter(Boolean));
  if (apiPriceId && normalized.has(apiPriceId)) return "partner-api";
  if (pilotPriceId && normalized.has(pilotPriceId)) return "plant-pilot";
  return "hub";
}

/**
 * Classify explicit session metadata when line items are absent.
 * Returns null if metadata does not declare a known standalone SKU.
 */
export function classifySessionMetadata(
  metadata: Record<string, string> | null | undefined,
): StripeProductRoute | "drive-commander-pro" | null {
  const product = (metadata?.product ?? "").trim().toLowerCase();
  const miraPlan = (metadata?.mira_plan ?? "").trim().toLowerCase();
  if (product === "drive-commander-pro") return "drive-commander-pro";
  if (product === "partner-api" || miraPlan === "partner-api") return "partner-api";
  if (product === "plant-pilot" || product === "pilot") return "plant-pilot";
  return null;
}

/**
 * Extract price IDs from expanded line items, or fetch them from Stripe if absent.
 * Propagates transient Stripe API failures so the webhook handler releases its
 * idempotency claim and Stripe retries instead of silently misrouting to Hub.
 */
export async function resolveCheckoutPriceIds(
  session: CheckoutSessionLike,
  fetchLineItemPriceIds?: (sessionId: string) => Promise<string[]>,
): Promise<string[]> {
  const expanded = (session.line_items?.data ?? [])
    .map((item) =>
      typeof item.price === "string" ? item.price : item.price?.id ?? "",
    )
    .filter((id): id is string => Boolean(id && id.trim()));
  if (expanded.length > 0) return expanded;

  if (!session.id || !fetchLineItemPriceIds) return [];
  try {
    return await fetchLineItemPriceIds(session.id);
  } catch (err) {
    console.error("[stripe-product-routing] Failed to fetch line items for", session.id, err);
    throw err;
  }
}

export async function insertApiKeyIdempotentWithDb(
  db: SqlTag,
  params: {
    tenantId: string;
    keyHash: string;
    label: string;
    checkoutSessionId?: string;
    subscriptionId?: string;
  },
): Promise<PartnerKeyInsertResult> {
  // Primary idempotency key: `checkout_session_id` in `partner_api_subscriptions`.
  // That dedupes Stripe redeliveries of the same checkout session while allowing
  // both cancel -> resubscribe and multiple concurrent subscriptions on a shared
  // `metadata.tenant_id`.
  const hasCheckoutSession = Boolean(params.checkoutSessionId?.trim());
  if (hasCheckoutSession) {
    const existingSub = await findPartnerSubscriptionByCheckoutSession(
      params.checkoutSessionId!,
      db,
    );
    if (existingSub) {
      return { minted: false, duplicate: true, keyId: existingSub.apiKeyId };
    }
  }

  // Fallback dedupe when no subscription binding is expected (legacy callers or
  // subscriptionless test sessions): only treat an ACTIVE key (`enabled = true`)
  // as a duplicate so previously revoked keys never lock out resubscription.
  if (!hasCheckoutSession || !params.subscriptionId?.trim()) {
    const existing = (await db`
      SELECT id
        FROM i3x_api_keys
       WHERE tenant_id = ${params.tenantId}::uuid
         AND label = ${params.label}
         AND enabled = true
       LIMIT 1
    `) as Array<{ id: string }>;

    if (existing.length > 0) {
      return { minted: false, duplicate: true, keyId: existing[0].id };
    }
  }

  const inserted = (await db`
    INSERT INTO i3x_api_keys (tenant_id, key_hash, label, enabled)
    VALUES (${params.tenantId}::uuid, ${params.keyHash}, ${params.label}, true)
    RETURNING id
  `) as Array<{ id: string }>;

  return { minted: true, duplicate: false, keyId: inserted[0]?.id ?? null };
}

async function defaultInsertApiKeyIdempotent(params: {
  tenantId: string;
  keyHash: string;
  label: string;
  checkoutSessionId?: string;
  subscriptionId?: string;
}): Promise<PartnerKeyInsertResult> {
  const url = process.env.NEON_DATABASE_URL;
  if (!url) throw new Error("NEON_DATABASE_URL not set");
  return insertApiKeyIdempotentWithDb(neon(url) as unknown as SqlTag, params);
}

function buildPartnerApiEmail(plaintextKey: string, apiBase: string): {
  subject: string;
  html: string;
  text: string;
} {
  const faultsUrl = `${apiBase}/api/v1/faults`;
  const specsUrl = `${apiBase}/api/v1/specs`;
  const crosswalkUrl = `${apiBase}/api/v1/crosswalk`;
  const mcpUrl = `${apiBase}/api/v1/mcp/`;

  const subject = "Your FactoryLM Fault & Parts API Key + Quickstart";
  const text = [
    "Thanks for subscribing to the FactoryLM Fault & Parts API ($499/mo, 1,000 requests/day).",
    "",
    "Your Bearer API key (shown once — store it in your secrets manager):",
    plaintextKey,
    "",
    "Quickstart curl calls:",
    `1) Fault lookup:\n   curl -sS --get "${faultsUrl}" -H "Authorization: Bearer ${plaintextKey}" --data-urlencode "q=overvoltage" --data-urlencode "limit=3"`,
    `2) Spec / parameter lookup:\n   curl -sS --get "${specsUrl}" -H "Authorization: Bearer ${plaintextKey}" --data-urlencode "q=acceleration time" --data-urlencode "limit=3"`,
    `3) Cross-vendor crosswalk:\n   curl -sS --get "${crosswalkUrl}" -H "Authorization: Bearer ${plaintextKey}" --data-urlencode "concept=fault:overcurrent" --data-urlencode "limit=3"`,
    `4) Hosted read-only MCP endpoint (Streamable HTTP JSON-RPC 2.0):\n   POST ${mcpUrl} with header "Authorization: Bearer ${plaintextKey}"`,
    "",
    "Need custom OEM packs or key rotation? Reply directly to mike@factorylm.com.",
    "— Mike Harper, FactoryLM",
  ].join("\n");

  const html = `
    <div style="font-family:system-ui,-apple-system,sans-serif;line-height:1.5;color:#111827;max-width:640px;">
      <h2>Your FactoryLM Fault &amp; Parts API Key</h2>
      <p>Thanks for subscribing to the <strong>FactoryLM Fault &amp; Parts API</strong> ($499/mo · 1,000 requests/day · 60 req/min burst).</p>
      <p><strong>Bearer API Key</strong> (shown once — save it in your secrets manager):</p>
      <pre style="background:#0b1220;color:#f8fafc;padding:12px 14px;border-radius:6px;overflow-x:auto;"><code>${plaintextKey}</code></pre>
      <h3>Quickstart Endpoints</h3>
      <ul>
        <li><code>GET ${faultsUrl}?q=overvoltage&amp;limit=3</code></li>
        <li><code>GET ${specsUrl}?q=acceleration+time&amp;limit=3</code></li>
        <li><code>GET ${crosswalkUrl}?concept=fault:overcurrent&amp;limit=3</code></li>
        <li><code>POST ${mcpUrl}</code> (Streamable HTTP MCP JSON-RPC 2.0)</li>
      </ul>
      <pre style="background:#f3f4f6;padding:12px 14px;border-radius:6px;overflow-x:auto;"><code>curl -sS --get "${faultsUrl}" \\
  -H "Authorization: Bearer ${plaintextKey}" \\
  --data-urlencode "q=overvoltage" --data-urlencode "limit=3"</code></pre>
      <p>Need custom OEM packs or key rotation? Reply to <a href="mailto:mike@factorylm.com">mike@factorylm.com</a>.</p>
      <p>— Mike Harper, FactoryLM</p>
    </div>
  `.trim();

  return { subject, html, text };
}

function buildPilotBuyerEmail(sessionId: string): {
  subject: string;
  html: string;
  text: string;
} {
  const subject = "Confirmed: FactoryLM 30-Day Plant Pilot — 48-Hour Onboarding";
  const text = [
    "Your FactoryLM 30-Day Plant Pilot ($2,500) is confirmed.",
    "",
    "Next step: reply to mike@factorylm.com with your top 10-20 critical drive, PLC, or panel model numbers (and any site manuals you want loaded). Mike will load and verify them within 48 hours and send your crew's access details.",
    "",
    `Reference: ${sessionId}`,
    "— Mike Harper, FactoryLM",
  ].join("\n");

  const html = `
    <div style="font-family:system-ui,-apple-system,sans-serif;line-height:1.5;color:#111827;max-width:640px;">
      <h2>Your 30-Day Plant Pilot Is Confirmed</h2>
      <p>Thanks for booking a <strong>FactoryLM 30-Day Plant Pilot</strong>.</p>
      <p>Reply to <a href="mailto:mike@factorylm.com">mike@factorylm.com</a> with your top 10–20 critical drive, PLC, or panel model numbers. Mike will load and verify them within 48 hours and coordinate your crew kickoff.</p>
      <p style="color:#6b7280;font-size:13px;">Checkout reference: <code>${sessionId}</code></p>
    </div>
  `.trim();

  return { subject, html, text };
}

/**
 * Route non-Hub Stripe purchases (`STRIPE_PRICE_API_MONTHLY` and
 * `STRIPE_PRICE_PILOT_ONETIME`) before Hub activation runs.
 *
 * Returns `{ handled: false, route: "hub" }` for Solo Tech, Plant Team, and
 * any unrecognized/unconfigured price ID so existing Hub flows stay untouched.
 */
export async function handleSpecialProductCheckout(
  session: CheckoutSessionLike,
  deps: SpecialProductRoutingDeps = {},
): Promise<ProductRoutingResult> {
  const env = deps.env ?? process.env;
  const apiConfigured = Boolean(env.STRIPE_PRICE_API_MONTHLY?.trim());
  const pilotConfigured = Boolean(env.STRIPE_PRICE_PILOT_ONETIME?.trim());
  const metadataRoute = classifySessionMetadata(session.metadata);
  if (metadataRoute === "drive-commander-pro") {
    return { handled: false, route: "hub" };
  }

  const expandedPriceIds = (session.line_items?.data ?? [])
    .map((item) =>
      typeof item.price === "string" ? item.price : item.price?.id ?? "",
    )
    .filter((id): id is string => Boolean(id && id.trim()));

  let route: StripeProductRoute;
  if (expandedPriceIds.length > 0) {
    route = classifyPurchasedPriceIds(expandedPriceIds, env);
  } else if (metadataRoute === "partner-api" || metadataRoute === "plant-pilot") {
    route = metadataRoute;
  } else {
    if (!apiConfigured && !pilotConfigured) {
      return { handled: false, route: "hub" };
    }
    const priceIds = await resolveCheckoutPriceIds(session, deps.fetchLineItemPriceIds);
    route = classifyPurchasedPriceIds(priceIds, env);
  }
  if (route === "hub") {
    return { handled: false, route: "hub" };
  }

  const email = session.customer_details?.email?.trim() || "";
  const customerId =
    typeof session.customer === "string"
      ? session.customer
      : session.customer?.id || "";
  const subscriptionId =
    typeof session.subscription === "string"
      ? session.subscription
      : session.subscription?.id || "";
  const rawMetadataTenant = session.metadata?.tenant_id?.trim();
  const sessionTenantId = isValidUuid(rawMetadataTenant)
    ? rawMetadataTenant
    : deterministicSessionTenantId(session.id);

  if (route === "partner-api") {
    const generateKey = deps.generateApiKey ?? generatePartnerApiKey;
    const insertKey = deps.insertApiKeyIdempotent ?? defaultInsertApiKeyIdempotent;
    const bindSub =
      deps.bindPartnerSubscription ??
      (deps.insertApiKeyIdempotent ? undefined : bindPartnerApiSubscription);
    const plaintextKey = generateKey();
    const keyHash = hashPartnerKey(plaintextKey);

    const insertResult = await insertKey({
      tenantId: sessionTenantId,
      keyHash,
      label: FOUNDING_API_KEY_LABEL,
      checkoutSessionId: session.id,
      subscriptionId,
    });

    if (subscriptionId && bindSub) {
      await bindSub({
        stripeSubscriptionId: subscriptionId,
        stripeCustomerId: customerId,
        checkoutSessionId: session.id,
        tenantId: sessionTenantId,
        keyLabel: FOUNDING_API_KEY_LABEL,
        apiKeyId: insertResult.keyId,
      });
    }

    if (insertResult.duplicate) {
      return {
        handled: true,
        route: "partner-api",
        minted: false,
        duplicate: true,
        emailSent: false,
      };
    }

    await deps.recordAuditEvent?.({
      tenantId: sessionTenantId,
      actorType: "system",
      actorId: "stripe.webhook",
      action: "billing.partner_api_key_minted",
      resource: session.id,
      metadata: {
        key_id: insertResult.keyId,
        label: FOUNDING_API_KEY_LABEL,
        customer_id: customerId,
        subscription_id: subscriptionId,
      },
    });

    let emailSent = false;
    if (email && deps.sendRawEmail) {
      const apiBase = hubUrl("", env).replace(/\/+$/, "");
      const msg = buildPartnerApiEmail(plaintextKey, apiBase);
      emailSent = await deps.sendRawEmail({ to: email, ...msg });
    }

    return {
      handled: true,
      route: "partner-api",
      minted: true,
      duplicate: false,
      emailSent,
    };
  }

  // route === "plant-pilot": audit + buyer confirmation + owner alert, NO Hub account.
  await deps.recordAuditEvent?.({
    tenantId: sessionTenantId,
    actorType: "system",
    actorId: "stripe.webhook",
    action: "billing.pilot_purchased",
    resource: session.id,
    metadata: {
      email,
      customer_id: customerId,
      amount_total: session.amount_total ?? null,
      currency: session.currency ?? null,
    },
  });

  let emailSent = false;
  let ownerNotified = false;
  if (deps.sendRawEmail) {
    if (email) {
      emailSent = await deps.sendRawEmail({
        to: email,
        ...buildPilotBuyerEmail(session.id),
      });
    }
    const ownerEmail = env.OWNER_ALERT_EMAIL?.trim() || DEFAULT_OWNER_ALERT_EMAIL;
    ownerNotified = await deps.sendRawEmail({
      to: ownerEmail,
      subject: `[FactoryLM] New 30-Day Plant Pilot Purchased (${email || customerId || session.id})`,
      text: `New 30-Day Plant Pilot checkout completed.\nBuyer email: ${email || "unknown"}\nCustomer ID: ${customerId || "unknown"}\nSession ID: ${session.id}\nAction: Reach out within 1 business hour for 48h onboarding.`,
      html: `<p><strong>New 30-Day Plant Pilot purchased.</strong></p><ul><li>Buyer email: ${email || "unknown"}</li><li>Customer ID: ${customerId || "unknown"}</li><li>Session ID: <code>${session.id}</code></li></ul><p>No Hub account was created automatically — fulfill 48h onboarding manually.</p>`,
    });
  }

  return {
    handled: true,
    route: "plant-pilot",
    emailSent,
    ownerNotified,
  };
}
