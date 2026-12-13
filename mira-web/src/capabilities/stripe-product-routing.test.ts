import { describe, expect, mock, test } from "bun:test";
import {
  classifyPurchasedPriceIds,
  deterministicSessionTenantId,
  FOUNDING_API_KEY_LABEL,
  handleSpecialProductCheckout,
  hashPartnerKey,
  type CheckoutSessionLike,
} from "./stripe-product-routing.js";
import { renderOptionBPricingHtml } from "../factorylm-ui/pricing-plg.js";

const ENV = {
  STRIPE_PRICE_SOLO_MONTHLY: "price_solo_29",
  STRIPE_PRICE_PLANT_MONTHLY: "price_plant_499",
  STRIPE_PRICE_API_MONTHLY: "price_api_499",
  STRIPE_PRICE_PILOT_ONETIME: "price_pilot_2500",
  PLG_HUB_URL: "https://app.factorylm.com",
  OWNER_ALERT_EMAIL: "mike@factorylm.com",
};

describe("stripe-product-routing", () => {
  test("classifies API, Pilot, and Hub price IDs accurately", () => {
    expect(classifyPurchasedPriceIds(["price_api_499"], ENV)).toBe("partner-api");
    expect(classifyPurchasedPriceIds(["price_pilot_2500"], ENV)).toBe("plant-pilot");
    expect(classifyPurchasedPriceIds(["price_solo_29"], ENV)).toBe("hub");
    expect(classifyPurchasedPriceIds(["price_plant_499"], ENV)).toBe("hub");
    expect(classifyPurchasedPriceIds(["price_unknown"], ENV)).toBe("hub");
  });

  test("API price ($499/mo): mints 1 key-only i3x_api_keys row, emails quickstart, NO Hub user, idempotent on duplicate session", async () => {
    const mintedKeys = new Map<string, { keyHash: string; label: string }>();
    const insertApiKeyIdempotent = mock(async (params: { tenantId: string; keyHash: string; label: string }) => {
      const k = `${params.tenantId}:${params.label}`;
      if (mintedKeys.has(k)) {
        return { minted: false, duplicate: true, keyId: "key-uuid-1" };
      }
      mintedKeys.set(k, { keyHash: params.keyHash, label: params.label });
      return { minted: true, duplicate: false, keyId: "key-uuid-1" };
    });
    const sendRawEmail = mock(async () => true);
    const recordAuditEvent = mock(async () => undefined);
    const fetchLineItemPriceIds = mock(async () => ["price_api_499"]);

    const session: CheckoutSessionLike = {
      id: "cs_live_api_001",
      customer: "cus_api_1",
      subscription: "sub_api_1",
      customer_details: { email: "cto@cmms-partner.com" },
    };

    const fixedKey = "flm_pk_" + "a".repeat(64);
    const first = await handleSpecialProductCheckout(session, {
      env: ENV,
      fetchLineItemPriceIds,
      insertApiKeyIdempotent,
      generateApiKey: () => fixedKey,
      sendRawEmail,
      recordAuditEvent,
    });

    expect(first).toEqual({
      handled: true,
      route: "partner-api",
      minted: true,
      duplicate: false,
      emailSent: true,
    });
    expect(fetchLineItemPriceIds).toHaveBeenCalledWith("cs_live_api_001");
    expect(insertApiKeyIdempotent).toHaveBeenCalledTimes(1);

    const expectedTenant = deterministicSessionTenantId("cs_live_api_001");
    const stored = mintedKeys.get(`${expectedTenant}:${FOUNDING_API_KEY_LABEL}`);
    expect(stored).toBeDefined();
    expect(stored?.keyHash).toBe(hashPartnerKey(fixedKey));
    expect(stored?.keyHash).not.toBe(fixedKey);

    expect(sendRawEmail).toHaveBeenCalledTimes(1);
    const sentMail = sendRawEmail.mock.calls[0][0] as { to: string; subject: string; text: string; html: string };
    expect(sentMail.to).toBe("cto@cmms-partner.com");
    expect(sentMail.text).toContain(fixedKey);
    expect(sentMail.text).toContain("/api/v1/faults");
    expect(sentMail.text).toContain("/api/v1/specs");
    expect(sentMail.text).toContain("/api/v1/crosswalk");

    expect(recordAuditEvent).toHaveBeenCalledTimes(1);
    const auditArg = recordAuditEvent.mock.calls[0][0] as { action: string; resource: string };
    expect(auditArg.action).toBe("billing.partner_api_key_minted");
    expect(auditArg.resource).toBe("cs_live_api_001");

    // Duplicate Stripe webhook delivery for the same session ID must be a no-op
    const second = await handleSpecialProductCheckout(session, {
      env: ENV,
      fetchLineItemPriceIds,
      insertApiKeyIdempotent,
      generateApiKey: () => "flm_pk_" + "b".repeat(64),
      sendRawEmail,
      recordAuditEvent,
    });

    expect(second).toEqual({
      handled: true,
      route: "partner-api",
      minted: false,
      duplicate: true,
      emailSent: false,
    });
    expect(mintedKeys.size).toBe(1);
    expect(sendRawEmail).toHaveBeenCalledTimes(1);
    expect(recordAuditEvent).toHaveBeenCalledTimes(1);
  });

  test("Pilot price ($2,500 one-time): records billing.pilot_purchased audit + sends confirmation & owner alert, NO key or Hub user", async () => {
    const insertApiKeyIdempotent = mock(async () => ({ minted: true, duplicate: false, keyId: "never" }));
    const sendRawEmail = mock(async () => true);
    const recordAuditEvent = mock(async () => undefined);

    const session: CheckoutSessionLike = {
      id: "cs_live_pilot_001",
      customer: "cus_pilot_1",
      amount_total: 250000,
      currency: "usd",
      customer_details: { email: "plantmgr@acme-mfg.com" },
      line_items: { data: [{ price: { id: "price_pilot_2500" } }] },
    };

    const result = await handleSpecialProductCheckout(session, {
      env: ENV,
      insertApiKeyIdempotent,
      sendRawEmail,
      recordAuditEvent,
    });

    expect(result).toEqual({
      handled: true,
      route: "plant-pilot",
      emailSent: true,
      ownerNotified: true,
    });
    expect(insertApiKeyIdempotent).not.toHaveBeenCalled();
    expect(recordAuditEvent).toHaveBeenCalledTimes(1);
    const auditArg = recordAuditEvent.mock.calls[0][0] as { action: string; resource: string };
    expect(auditArg.action).toBe("billing.pilot_purchased");
    expect(auditArg.resource).toBe("cs_live_pilot_001");

    expect(sendRawEmail).toHaveBeenCalledTimes(2);
    const recipients = sendRawEmail.mock.calls.map((c) => (c[0] as { to: string }).to);
    expect(recipients).toEqual(["plantmgr@acme-mfg.com", "mike@factorylm.com"]);
  });

  test("Solo Tech price ($29/mo): returns handled=false so existing Hub activation runs unchanged", async () => {
    const insertApiKeyIdempotent = mock(async () => ({ minted: true, duplicate: false, keyId: "never" }));
    const sendRawEmail = mock(async () => true);
    const recordAuditEvent = mock(async () => undefined);

    const session: CheckoutSessionLike = {
      id: "cs_live_solo_001",
      customer: "cus_solo_1",
      subscription: "sub_solo_1",
      customer_details: { email: "tech@plant.com" },
      line_items: { data: [{ price: { id: "price_solo_29" } }] },
    };

    const result = await handleSpecialProductCheckout(session, {
      env: ENV,
      insertApiKeyIdempotent,
      sendRawEmail,
      recordAuditEvent,
    });

    expect(result).toEqual({ handled: false, route: "hub" });
    expect(insertApiKeyIdempotent).not.toHaveBeenCalled();
    expect(sendRawEmail).not.toHaveBeenCalled();
    expect(recordAuditEvent).not.toHaveBeenCalled();
  });

  test("pricing page copy uses 'Ask about a pilot.' and omits stale pilot/price copy", () => {
    const html = renderOptionBPricingHtml();
    expect(html).toContain("Ask about a pilot.");
    expect(html).not.toContain("free 30-day pilot for the first five plants");
    expect(html).not.toContain("$197/yr");
  });
});
