/**
 * Checkout gate & plan/redirect helpers for `mira-web` (`src/server.ts`).
 *
 * Legacy `POST /api/checkout/start` ($97/mo `STRIPE_PRICE_ID`, issue #4369)
 * is permanently retired and always returns HTTP 410 Gone regardless of
 * `PLG_CHECKOUT_ENABLED`.
 *
 * `PLG_CHECKOUT_ENABLED` gates `GET /api/checkout/session?product=solo-tech|plant-team`
 * and the Option B `/pricing` page: default OFF (HTTP 410), enabled by setting
 * `PLG_CHECKOUT_ENABLED=1` (or `"true"`).
 *
 * `/api/stripe/webhook` is untouched by this gate — existing subscriptions
 * must keep renewing/cancelling regardless of the flag.
 *
 * Side-effect-free module (like deploy-identity.ts / hub-origin.ts) so it is
 * unit-testable without importing server.ts.
 */
import { hubOrigin, hubUrl, PRODUCTION_HUB_ORIGIN } from "./hub-origin.js";
import { stripeModeAttestation, stripeWebEnvironment } from "../lib/stripe-mode.js";

export function isCheckoutEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.PLG_CHECKOUT_ENABLED;
  return raw === "1" || raw === "true";
}

export function checkoutHubMatchesBillingEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  const scope = env.MIRA_BILLING_ENV || "local";
  if (stripeWebEnvironment(env.PUBLIC_URL) !== scope) return false;
  const expected = scope === "staging" ? "https://app-staging.factorylm.com" : PRODUCTION_HUB_ORIGIN;
  const configured = hubOrigin(env);
  if (scope === "production" || scope === "staging") {
    return configured === expected;
  }
  try {
    const url = new URL(configured);
    return scope === "local" && configured === url.origin &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && ["http:", "https:"].includes(url.protocol);
  } catch {
    return false;
  }
}

/** Readiness and checkout must agree. Missing or ambiguous product IDs can
 * otherwise charge a customer without granting the purchased tier. */
export function isCheckoutConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  const { consistent } = stripeModeAttestation(env.STRIPE_SECRET_KEY ?? "", env.PUBLIC_URL ?? "", env.MIRA_BILLING_ENV ?? "");
  const solo = miraCheckoutPriceId("solo-tech", env);
  const plant = miraCheckoutPriceId("plant-team", env);
  const ids = [solo, plant, miraCheckoutPriceId("partner-api", env), env.STRIPE_DRIVE_COMMANDER_PRICE_ID?.trim()].filter(Boolean);
  return consistent && checkoutHubMatchesBillingEnvironment(env) && /^whsec_[a-zA-Z0-9]+$/.test(env.STRIPE_WEBHOOK_SECRET ?? "") &&
    /^price_[a-zA-Z0-9]+$/.test(solo ?? "") && /^price_[a-zA-Z0-9]+$/.test(plant ?? "") &&
    new Set(ids).size === ids.length;
}

export type MiraCheckoutPlan = "solo-tech" | "plant-team" | "partner-api";

export function isMiraCheckoutPlan(value: string): value is MiraCheckoutPlan {
  return value === "solo-tech" || value === "plant-team" || value === "partner-api";
}

/** An unconfigured plan must never fall back to a differently priced SKU. */
export function miraCheckoutPriceId(plan: MiraCheckoutPlan, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const key =
    plan === "solo-tech"
      ? "STRIPE_PRICE_SOLO_MONTHLY"
      : plan === "plant-team"
        ? "STRIPE_PRICE_PLANT_MONTHLY"
        : "STRIPE_PRICE_API_MONTHLY";
  return env[key]?.trim() || undefined;
}

/**
 * Path on the Hub origin that Stripe redirects to after checkout succeeds.
 * nginx proxies `location /api/checkout` on the Hub host to `mira-web`, so the
 * browser sends any existing Hub NextAuth session cookie on this return hop.
 */
export function checkoutCompletePath(plan?: MiraCheckoutPlan): string {
  return plan ? `/api/checkout/complete?plan=${plan}` : "/api/checkout/complete";
}

/** Absolute Stripe `success_url` on the environment's Hub origin. */
export function checkoutSuccessUrl(
  plan?: MiraCheckoutPlan,
  env?: Record<string, string | undefined>,
): string {
  return hubUrl(checkoutCompletePath(plan), env);
}

/**
 * Decide where `/api/checkout/complete` lands the buyer after payment:
 * - Returning Hub user (session cookie present) → `/v3/?checkout=success`
 * - First-time buyer who paid before creating a Hub account → `/signup/?checkout=success`
 *   (avoids the dead `/login` bounce while their activation is queued in
 *   `plg_pending_hub_provisioning`).
 */
export function resolveCheckoutCompleteLocation(options: {
  hasHubSession: boolean;
  plan?: MiraCheckoutPlan;
  env?: Record<string, string | undefined>;
}): string {
  const qs = options.plan
    ? `?checkout=success&plan=${options.plan}`
    : "?checkout=success";
  return options.hasHubSession
    ? hubUrl(`/v3/${qs}`, options.env)
    : hubUrl(`/signup/${qs}`, options.env);
}
