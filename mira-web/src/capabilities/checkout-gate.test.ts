import { describe, test, expect } from "bun:test";
import {
  isCheckoutEnabled,
  isCheckoutConfigured,
  checkoutHubMatchesBillingEnvironment,
  isMiraCheckoutPlan,
  miraCheckoutPriceId,
  checkoutCompletePath,
  checkoutSuccessUrl,
  resolveCheckoutCompleteLocation,
} from "./checkout-gate";
import fs from "node:fs";
import path from "node:path";

describe("isCheckoutEnabled — Option B pricing & checkout gate", () => {
  test("default OFF when unset", () => {
    expect(isCheckoutEnabled({})).toBe(false);
  });
  test("OFF for any value other than exactly '1' or 'true'", () => {
    expect(isCheckoutEnabled({ PLG_CHECKOUT_ENABLED: "0" })).toBe(false);
    expect(isCheckoutEnabled({ PLG_CHECKOUT_ENABLED: "false" })).toBe(false);
    expect(isCheckoutEnabled({ PLG_CHECKOUT_ENABLED: "TRUE" })).toBe(false);
    expect(isCheckoutEnabled({ PLG_CHECKOUT_ENABLED: " 1" })).toBe(false);
    expect(isCheckoutEnabled({ PLG_CHECKOUT_ENABLED: "yes" })).toBe(false);
  });
  test("ON for exactly '1' or 'true'", () => {
    expect(isCheckoutEnabled({ PLG_CHECKOUT_ENABLED: "1" })).toBe(true);
    expect(isCheckoutEnabled({ PLG_CHECKOUT_ENABLED: "true" })).toBe(true);
  });
});

describe("the real server.ts wiring — permanent #4369 retirement + checkout-gate guards", () => {
  const serverSrc = fs.readFileSync(
    path.join(import.meta.dir, "..", "server.ts"),
    "utf8"
  );

  test("checkout-gate helpers are imported", () => {
    expect(serverSrc).toContain('from "./capabilities/checkout-gate.js"');
    expect(serverSrc).toContain("isCheckoutEnabled");
    expect(serverSrc).toContain("isMiraCheckoutPlan");
    expect(serverSrc).toContain("miraCheckoutPriceId");
    expect(serverSrc).toContain("resolveCheckoutCompleteLocation");
  });

  test("POST /api/checkout/start is permanently retired (410 Gone, zero Stripe/tenant calls)", () => {
    const startMarker = 'app.post("/api/checkout/start"';
    const startIdx = serverSrc.indexOf(startMarker);
    expect(startIdx).toBeGreaterThan(-1);

    const webhookMarker = 'app.post("/api/stripe/webhook"';
    const webhookIdx = serverSrc.indexOf(webhookMarker, startIdx);
    expect(webhookIdx).toBeGreaterThan(startIdx);

    const handlerSlice = serverSrc.slice(startIdx, webhookIdx);
    expect(handlerSlice).toContain("410");
    expect(handlerSlice).toContain("retired: true");
    expect(handlerSlice).not.toContain("isCheckoutEnabled");
    expect(handlerSlice).not.toContain("createCheckoutSession");
    expect(handlerSlice).not.toContain("createTenant");
    expect(handlerSlice).not.toContain("checkRegisterRateLimit");
  });

  test("GET /api/checkout/complete is wired to resolveCheckoutCompleteLocation + hubSessionPresent", () => {
    const completeIdx = serverSrc.indexOf('app.get("/api/checkout/complete"');
    expect(completeIdx).toBeGreaterThan(-1);
    const nextRouteIdx = serverSrc.indexOf('app.get("/api/checkout"', completeIdx);
    expect(nextRouteIdx).toBeGreaterThan(completeIdx);

    const handlerSlice = serverSrc.slice(completeIdx, nextRouteIdx);
    expect(handlerSlice).toContain("hubSessionPresent");
    expect(handlerSlice).toContain("resolveCheckoutCompleteLocation");
  });

  test("/api/stripe/webhook is not gated by checkout-gate", () => {
    const webhookMarker = 'app.post("/api/stripe/webhook", async (c) => {';
    const webhookIdx = serverSrc.indexOf(webhookMarker);
    expect(webhookIdx).toBeGreaterThan(-1);

    const sigHeaderIdx = serverSrc.indexOf('c.req.header("stripe-signature")', webhookIdx);
    const nextGateIdx = serverSrc.indexOf("isCheckoutEnabled()", webhookIdx);
    expect(sigHeaderIdx).toBeGreaterThan(webhookIdx);
    expect(nextGateIdx === -1 || nextGateIdx > sigHeaderIdx).toBe(true);
  });
});

describe("Option B paid SKU selection", () => {
  test("selects only the requested trusted plan price", () => {
    const env = { STRIPE_PRICE_SOLO_MONTHLY: " price_test_solo ", STRIPE_PRICE_PLANT_MONTHLY: "price_test_plant" };
    expect(miraCheckoutPriceId("solo-tech", env)).toBe("price_test_solo");
    expect(miraCheckoutPriceId("plant-team", env)).toBe("price_test_plant");
    expect(isMiraCheckoutPlan("connected-pilot")).toBe(false);
    expect(isMiraCheckoutPlan("free")).toBe(false);
  });

  test("never falls back to the other plan or historical founder price", () => {
    expect(miraCheckoutPriceId("plant-team", { STRIPE_PRICE_SOLO_MONTHLY: "price_test_solo", STRIPE_PRICE_ID: "price_test_legacy" })).toBeUndefined();
    expect(miraCheckoutPriceId("solo-tech", { STRIPE_PRICE_PLANT_MONTHLY: "price_test_plant", STRIPE_PRICE_ID: "price_test_legacy" })).toBeUndefined();
  });
});

describe("checkout readiness", () => {
  const valid = {
    STRIPE_SECRET_KEY: "sk_test_fixture", STRIPE_WEBHOOK_SECRET: "whsec_fixture",
    PUBLIC_URL: "https://staging.factorylm.com", MIRA_BILLING_ENV: "staging",
    PLG_HUB_URL: "https://app-staging.factorylm.com",
    STRIPE_PRICE_SOLO_MONTHLY: "price_solo", STRIPE_PRICE_PLANT_MONTHLY: "price_plant",
  };
  test("distinct configured prices, origin and matching billing mode are mandatory", () => {
    expect(isCheckoutConfigured(valid)).toBe(true);
    for (const bad of [
      { STRIPE_SECRET_KEY: "" }, { STRIPE_SECRET_KEY: "sk_live_fixture" },
      { STRIPE_WEBHOOK_SECRET: "missing" }, { PUBLIC_URL: "https://factorylm.com" },
      { MIRA_BILLING_ENV: "" }, { MIRA_BILLING_ENV: "production" },
      { MIRA_BILLING_ENV: "", PUBLIC_URL: "https://factorylm.com", STRIPE_SECRET_KEY: "sk_live_fixture" },
      { PLG_HUB_URL: "" }, { PLG_HUB_URL: "https://app.factorylm.com" },
      { STRIPE_PRICE_SOLO_MONTHLY: "" }, { STRIPE_PRICE_PLANT_MONTHLY: "price_solo" },
      { STRIPE_PRICE_API_MONTHLY: "price_plant" }, { STRIPE_DRIVE_COMMANDER_PRICE_ID: "price_solo" },
    ]) expect(isCheckoutConfigured({ ...valid, ...bad })).toBe(false);
    expect(isCheckoutConfigured({ ...valid, MIRA_BILLING_ENV: "production", PUBLIC_URL: "https://factorylm.com",
      STRIPE_SECRET_KEY: "sk_live_fixture", PLG_HUB_URL: "" })).toBe(true);
  });
});

describe("paid-before-signup checkout completion routing", () => {
  test("a return target requires the matching Web origin even without a Stripe key", () => {
    expect(checkoutHubMatchesBillingEnvironment({
      PUBLIC_URL: "https://staging.factorylm.com", MIRA_BILLING_ENV: "production",
    })).toBe(false);
    expect(checkoutHubMatchesBillingEnvironment({
      PUBLIC_URL: "https://factorylm.com", MIRA_BILLING_ENV: "staging",
      PLG_HUB_URL: "https://app-staging.factorylm.com",
    })).toBe(false);
    expect(checkoutHubMatchesBillingEnvironment({
      PUBLIC_URL: "https://staging.factorylm.com", MIRA_BILLING_ENV: "staging",
      PLG_HUB_URL: "https://app-staging.factorylm.com",
    })).toBe(true);
  });
  test("checkoutSuccessUrl targets /api/checkout/complete on the environment Hub origin", () => {
    expect(checkoutCompletePath("solo-tech")).toBe("/api/checkout/complete?plan=solo-tech");
    expect(checkoutCompletePath()).toBe("/api/checkout/complete");
    expect(checkoutSuccessUrl("solo-tech", {})).toBe("https://app.factorylm.com/api/checkout/complete?plan=solo-tech");
    expect(checkoutSuccessUrl("plant-team", { PLG_HUB_URL: "https://app-staging.factorylm.com" })).toBe(
      "https://app-staging.factorylm.com/api/checkout/complete?plan=plant-team"
    );
  });

  test("first-time buyer (no Hub session) lands cleanly on Hub /signup/ instead of /v3/ → /login bounce", () => {
    expect(
      resolveCheckoutCompleteLocation({ hasHubSession: false, plan: "solo-tech", env: {} })
    ).toBe("https://app.factorylm.com/signup/?checkout=success&plan=solo-tech");

    expect(
      resolveCheckoutCompleteLocation({
        hasHubSession: false,
        plan: "plant-team",
        env: { PLG_HUB_URL: "https://app-staging.factorylm.com" },
      })
    ).toBe("https://app-staging.factorylm.com/signup/?checkout=success&plan=plant-team");

    expect(
      resolveCheckoutCompleteLocation({ hasHubSession: false, env: {} })
    ).toBe("https://app.factorylm.com/signup/?checkout=success");
  });

  test("returning Hub user (session cookie present) lands directly on /v3/?checkout=success", () => {
    expect(
      resolveCheckoutCompleteLocation({ hasHubSession: true, plan: "solo-tech", env: {} })
    ).toBe("https://app.factorylm.com/v3/?checkout=success&plan=solo-tech");

    expect(
      resolveCheckoutCompleteLocation({
        hasHubSession: true,
        env: { PLG_HUB_URL: "https://app-staging.factorylm.com" },
      })
    ).toBe("https://app-staging.factorylm.com/v3/?checkout=success");
  });

  test("GET /api/checkout is permanently retired (410 Gone) and never invokes legacy createCheckoutSession", () => {
    const serverSrc = fs.readFileSync(path.join(import.meta.dir, "..", "server.ts"), "utf8");
    const getIdx = serverSrc.indexOf('app.get("/api/checkout",');
    const startIdx = serverSrc.indexOf('app.post("/api/checkout/start"');
    expect(getIdx).toBeGreaterThan(-1);
    expect(startIdx).toBeGreaterThan(getIdx);
    const slice = serverSrc.slice(getIdx, startIdx);
    expect(slice).toContain("410");
    expect(slice).toContain("retired: true");
    expect(slice).not.toContain("createCheckoutSession");
  });

  test("staging compose forwards PUBLIC_URL and Option B + API/Pilot Stripe SKU env vars with safe defaults", () => {
    const composePath = path.join(import.meta.dir, "..", "..", "..", "docker-compose.staging-vps.yml");
    const composeSrc = fs.readFileSync(composePath, "utf8");
    for (const key of [
      "PUBLIC_URL=https://staging.factorylm.com",
      "MIRA_BILLING_ENV=staging",
      "STRIPE_PRICE_SOLO_MONTHLY=${STRIPE_PRICE_SOLO_MONTHLY:-}",
      "STRIPE_PRICE_PLANT_MONTHLY=${STRIPE_PRICE_PLANT_MONTHLY:-}",
      "STRIPE_PRICE_API_MONTHLY=${STRIPE_PRICE_API_MONTHLY:-}",
      "STRIPE_PRICE_PILOT_ONETIME=${STRIPE_PRICE_PILOT_ONETIME:-}",
      "STRIPE_DRIVE_COMMANDER_PRICE_ID=${STRIPE_DRIVE_COMMANDER_PRICE_ID:-}",
    ]) {
      expect(composeSrc).toContain(key);
    }
  });

  test("server.ts enforces checkout kill-switch before drive-commander-pro, falls back to line-item price IDs, and isolates standalone invoices", () => {
    const serverSrc = fs.readFileSync(path.join(import.meta.dir, "..", "server.ts"), "utf8");
    const sessionIdx = serverSrc.indexOf('app.get("/api/checkout/session"');
    const gateIdx = serverSrc.indexOf("isCheckoutEnabled()", sessionIdx);
    const dcIdx = serverSrc.indexOf('product === "drive-commander-pro"', sessionIdx);
    expect(gateIdx).toBeGreaterThan(sessionIdx);
    expect(dcIdx).toBeGreaterThan(gateIdx);

    expect(serverSrc).toContain("listCheckoutSessionPriceIds(session.id)");
    const invoiceIdx = serverSrc.indexOf('case "invoice.payment_failed":');
    const nextCaseIdx = serverSrc.indexOf('case "customer.subscription.deleted":', invoiceIdx);
    const invoiceSlice = serverSrc.slice(invoiceIdx, nextCaseIdx);
    expect(invoiceSlice).toContain("isBoundPartnerApiSubscription(invoiceSubId)");
    const exactHubBinding = invoiceSlice.indexOf("hubTenantMatchesSubscription(tenant, invoiceSubId, signal.customerId)");
    expect(exactHubBinding).toBeGreaterThan(0);
    expect(invoiceSlice.indexOf("currentBillingSubscription(invoiceSubId, signal.customerId)")).toBeGreaterThan(exactHubBinding);
  });
});
