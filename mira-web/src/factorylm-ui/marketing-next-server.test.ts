/**
 * Codex F33 (#5747): marketing aliases through the FULL web server middleware
 * stack. Generic trailing-slash normalization used to run first and answer a
 * staging slash alias with a cacheable 301 to the production host. The bounded
 * adapter now answers its own aliases first: same origin, 302, no-store.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { app } from "../server.js";

const prior = {
  next: process.env.FACTORYLM_MARKETING_NEXT,
  free: process.env.MIRA_FREE_TECHNICIANS,
  checkout: process.env.PLG_CHECKOUT_ENABLED,
  solo: process.env.STRIPE_PRICE_SOLO_MONTHLY,
  plant: process.env.STRIPE_PRICE_PLANT_MONTHLY,
  legacy: process.env.STRIPE_PRICE_ID,
  hub: process.env.PLG_HUB_URL,
  marketing: process.env.MIRA_MARKETING_ORIGIN,
};
afterEach(() => {
  if (prior.hub === undefined) delete process.env.PLG_HUB_URL;
  else process.env.PLG_HUB_URL = prior.hub;
  if (prior.marketing === undefined) delete process.env.MIRA_MARKETING_ORIGIN;
  else process.env.MIRA_MARKETING_ORIGIN = prior.marketing;
  if (prior.solo === undefined) delete process.env.STRIPE_PRICE_SOLO_MONTHLY;
  else process.env.STRIPE_PRICE_SOLO_MONTHLY = prior.solo;
  if (prior.plant === undefined) delete process.env.STRIPE_PRICE_PLANT_MONTHLY;
  else process.env.STRIPE_PRICE_PLANT_MONTHLY = prior.plant;
  if (prior.legacy === undefined) delete process.env.STRIPE_PRICE_ID;
  else process.env.STRIPE_PRICE_ID = prior.legacy;
  if (prior.next === undefined) delete process.env.FACTORYLM_MARKETING_NEXT;
  else process.env.FACTORYLM_MARKETING_NEXT = prior.next;
  if (prior.free === undefined) delete process.env.MIRA_FREE_TECHNICIANS;
  else process.env.MIRA_FREE_TECHNICIANS = prior.free;
  if (prior.checkout === undefined) delete process.env.PLG_CHECKOUT_ENABLED;
  else process.env.PLG_CHECKOUT_ENABLED = prior.checkout;
});

const STAGING = "https://staging-web.factorylm.test";

function expectSameOriginAlias(res: Response, location: string) {
  expect(res.status).toBe(302);
  expect(res.headers.get("location")).toBe(location);
  expect(res.headers.get("cache-control")).toBe("no-store");
}

describe("marketing aliases through the full server", () => {
  test("rollout off: the staging policy slash alias stays on staging, keeps its query, 302 no-store", async () => {
    delete process.env.FACTORYLM_MARKETING_NEXT;
    process.env.MIRA_FREE_TECHNICIANS = "false";
    const res = await app.request(`${STAGING}/free-technicians/?check=1`, { headers: { host: "staging-web.factorylm.test" } });
    expectSameOriginAlias(res, "/free-technicians?check=1");
  });

  test("rollout on: a rollout-only slash alias is also same-origin 302 no-store", async () => {
    process.env.FACTORYLM_MARKETING_NEXT = "true";
    process.env.MIRA_FREE_TECHNICIANS = "true";
    const res = await app.request(`${STAGING}/mira/?x=1`, { headers: { host: "staging-web.factorylm.test" } });
    expectSameOriginAlias(res, "/mira?x=1");
  });

  test.each([["/pricing/?check=1"], ["/pilot/?check=1"], ["/pricing//?check=1"]])(
    "rollout on: slash variant %s of a manifest alias stays on staging, 302 no-store", async (path) => {
      process.env.FACTORYLM_MARKETING_NEXT = "true";
      process.env.MIRA_FREE_TECHNICIANS = "true";
      const res = await app.request(`${STAGING}${path}`, { headers: { host: "staging-web.factorylm.test" } });
      expectSameOriginAlias(res, "/demo?check=1");
    });

  test("rollout off: /pricing/ is not claimed, so legacy normalization is unchanged", async () => {
    delete process.env.FACTORYLM_MARKETING_NEXT;
    process.env.MIRA_FREE_TECHNICIANS = "false";
    const res = await app.request("https://factorylm.com/pricing/?check=1", { headers: { host: "factorylm.com" } });
    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toBe("https://factorylm.com/pricing?check=1");
  });

  test.each([["/free-technicians.html/?check=1"], ["/free-technicians//?check=1"]])(
    "rollout off: always-on policy slash variant %s stays on staging, 302 no-store", async (path) => {
      delete process.env.FACTORYLM_MARKETING_NEXT;
      process.env.MIRA_FREE_TECHNICIANS = "false";
      const res = await app.request(`${STAGING}${path}`, {
        headers: { host: "internal:3000", "x-forwarded-host": "staging-web.factorylm.test", "x-forwarded-proto": "https" },
      });
      expectSameOriginAlias(res, "/free-technicians?check=1");
    });

  test("rollout on: the app host's /pricing is NOT claimed, so it never redirects into the Hub", async () => {
    process.env.FACTORYLM_MARKETING_NEXT = "true";
    process.env.MIRA_FREE_TECHNICIANS = "true";
    const res = await app.request("https://app.factorylm.com/pricing", { headers: { host: "app.factorylm.com" } });
    expect(res.status).not.toBe(302);
    expect(res.headers.get("location")).toBeNull();
  });

  test("rollout on: a forged X-Forwarded-Host cannot make the app host's /pricing redirect into the Hub (#5775)", async () => {
    process.env.FACTORYLM_MARKETING_NEXT = "true";
    process.env.MIRA_FREE_TECHNICIANS = "true";
    const res = await app.request("https://app.factorylm.com/pricing", {
      headers: { host: "app.factorylm.com", "x-forwarded-host": "factorylm.com", "x-forwarded-proto": "https" },
    });
    expect(res.status).not.toBe(302);
    expect(res.headers.get("location")).toBeNull();
  });

  test("the app ingress sets Host on every route it proxies to this service (#5775)", async () => {
    // onHubHost trusts Host only because the ingress controls it. Every location
    // in the app server block that reaches mira-web (:3200) must set it.
    const conf = await Bun.file(new URL("../../../deployment/nginx-app-factorylm.conf", import.meta.url)).text();
    const blocks = conf.split(/\n\s*location\s/).slice(1).filter((b) => /proxy_pass http:\/\/127\.0\.0\.1:3200/.test(b.split(/\n\s*}/)[0]));
    expect(blocks.length).toBeGreaterThan(5);
    const missing = blocks.map((b) => b.split(/\n\s*}/)[0]).filter((b) => !/proxy_set_header Host \$host;/.test(b));
    expect(missing.map((b) => b.split("\n")[0])).toEqual([]);
  });

  test("rollout on: the marketing host's /pricing still goes to /demo", async () => {
    process.env.FACTORYLM_MARKETING_NEXT = "true";
    process.env.MIRA_FREE_TECHNICIANS = "true";
    const res = await app.request("https://factorylm.com/pricing?check=1", { headers: { host: "factorylm.com" } });
    expectSameOriginAlias(res, "/demo?check=1");
  });

  test("rollout off: a rollout-only alias is not claimed, so legacy normalization is unchanged", async () => {
    delete process.env.FACTORYLM_MARKETING_NEXT;
    process.env.MIRA_FREE_TECHNICIANS = "false";
    const res = await app.request("https://factorylm.com/mira/", { headers: { host: "factorylm.com" } });
    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toBe("https://factorylm.com/mira");
  });
  test("rollout on: the real legacy sitemap keeps blog and fault-code pages, drops retired pages, adds new ones", async () => {
    process.env.FACTORYLM_MARKETING_NEXT = "true";
    process.env.MIRA_FREE_TECHNICIANS = "true";
    const res = await app.request("https://factorylm.com/sitemap.xml", { headers: { host: "factorylm.com" } });
    const xml = await res.text();
    const locs = [...xml.matchAll(/<loc>https:\/\/factorylm\.com([^<]*)<\/loc>/g)].map((m) => m[1]);
    expect(res.status).toBe(200);
    expect(locs.filter((path) => path.startsWith("/blog/")).length).toBeGreaterThan(5);
    for (const gone of ["/pricing", "/cmms", "/assess", "/buy"]) expect(locs).not.toContain(gone);
    for (const added of ["/mira", "/free-technicians", "/start", "/demo", "/about"]) expect(locs).toContain(added);
    expect(new Set(locs).size).toBe(locs.length);
  });

  test("PLG_CHECKOUT_ENABLED=1 serves Option B /pricing on staging web and normalizes /buy → /pricing", async () => {
    process.env.FACTORYLM_MARKETING_NEXT = "true";
    process.env.MIRA_FREE_TECHNICIANS = "true";
    process.env.PLG_CHECKOUT_ENABLED = "1";
    process.env.STRIPE_PRICE_PLANT_MONTHLY = "price_test_plant";
    const pricing = await app.request(`${STAGING}/pricing`, { headers: { host: "staging-web.factorylm.test" } });
    expect(pricing.status).toBe(200);
    const body = await pricing.text();
    expect(body).toContain("$499");
    expect(body).toContain('href="/api/checkout/session?product=plant-team"');

    const buy = await app.request(`${STAGING}/buy/?from=qr`, { headers: { host: "staging-web.factorylm.test" } });
    expectSameOriginAlias(buy, "/pricing?from=qr");

    const appHost = await app.request("https://app.factorylm.com/pricing", { headers: { host: "app.factorylm.com" } });
    expect(appHost.status).not.toBe(302);
  });
});

test("real MIRA checkout route is disabled by default even for a direct plan URL", async () => {
  delete process.env.PLG_CHECKOUT_ENABLED;
  const response = await app.request(STAGING + "/api/checkout/session?product=plant-team");
  expect(response.status).toBe(410);
});

test("a priced checkout with ambiguous product IDs fails before contacting Stripe", async () => {
  process.env.PLG_CHECKOUT_ENABLED = "1";
  process.env.STRIPE_PRICE_SOLO_MONTHLY = "price_duplicate";
  process.env.STRIPE_PRICE_PLANT_MONTHLY = "price_duplicate";
  const response = await app.request(STAGING + "/api/checkout/session?product=solo-tech");
  expect(response.status).toBe(503);
  expect(response.headers.has("location")).toBe(false);
});

test("unknown paid plan fails before any Stripe calls when checkout is enabled", async () => {
  process.env.PLG_CHECKOUT_ENABLED = "1";
  const response = await app.request(STAGING + "/api/checkout/session?product=unrecognised");
  expect(response.status).toBe(400);
});

test("a checkout link that names no plan is sent to /pricing and never reaches the legacy price", async () => {
  process.env.MIRA_FREE_TECHNICIANS = "true";
  process.env.FACTORYLM_MARKETING_NEXT = "true";
  process.env.PLG_CHECKOUT_ENABLED = "1";
  // The legacy price is configured: before this guard a bare link opened a checkout on it.
  process.env.STRIPE_PRICE_ID = "price_test_legacy";
  for (const path of ["/api/checkout/session", "/api/checkout/session?plan=solo"]) {
    const response = await app.request(STAGING + path);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/pricing");
  }
});

test("a named plan with no configured price returns to pricing with the error notice", async () => {
  process.env.MIRA_FREE_TECHNICIANS = "true";
  process.env.FACTORYLM_MARKETING_NEXT = "true";
  process.env.PLG_CHECKOUT_ENABLED = "1";
  delete process.env.STRIPE_PRICE_PLANT_MONTHLY;
  process.env.STRIPE_PRICE_ID = "price_test_legacy";
  const response = await app.request(STAGING + "/api/checkout/session?product=plant-team");
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe("/pricing?checkout=error");
});

test("on the Hub's host a checkout link returns to the marketing pricing page of the same environment, never the frozen legacy page", async () => {
  process.env.MIRA_FREE_TECHNICIANS = "true";
  process.env.FACTORYLM_MARKETING_NEXT = "true";
  process.env.PLG_CHECKOUT_ENABLED = "1";
  delete process.env.STRIPE_PRICE_PLANT_MONTHLY;
  delete process.env.MIRA_MARKETING_ORIGIN;
  const cases: Array<[string | undefined, string, string]> = [
    [undefined, "app.factorylm.com", "https://factorylm.com"],
    ["https://app-staging.factorylm.com", "app-staging.factorylm.com", "https://staging.factorylm.com"],
  ];
  for (const [hub, host, marketing] of cases) {
    if (hub === undefined) delete process.env.PLG_HUB_URL;
    else process.env.PLG_HUB_URL = hub;
    const bare = await app.request(`https://${host}/api/checkout/session`, { headers: { host } });
    expect(bare.status).toBe(303);
    expect(bare.headers.get("location")).toBe(marketing + "/pricing");
    const unpriced = await app.request(`https://${host}/api/checkout/session?product=plant-team`, { headers: { host } });
    expect(unpriced.headers.get("location")).toBe(marketing + "/pricing?checkout=error");
    // A forged forwarded host on the marketing site cannot turn the relative redirect absolute.
    const forged = await app.request(marketing + "/api/checkout/session", {
      headers: { host: new URL(marketing).host, "x-forwarded-host": host },
    });
    expect(forged.headers.get("location")).toBe("/pricing");
  }
  // A Hub host with no usable paired marketing origin has no plan page to return to: refused with 410,
  // never its own frozen /pricing. Unusable = unset, the Hub's own host, not a URL, or not http(s).
  const preview = "hub.preview.factorylm.test";
  process.env.PLG_HUB_URL = `https://${preview}`;
  for (const origin of [undefined, `https://${preview}`, "not a url", "javascript:alert(1)"]) {
    if (origin === undefined) delete process.env.MIRA_MARKETING_ORIGIN;
    else process.env.MIRA_MARKETING_ORIGIN = origin;
    for (const path of ["/api/checkout/session", "/api/checkout/session?product=plant-team"]) {
      const res = await app.request(`https://${preview}${path}`, { headers: { host: preview } });
      expect([origin, path, res.status]).toEqual([origin, path, 410]);
      expect(res.headers.get("location")).toBeNull();
    }
  }
  // An explicit paired origin wins, and following it shows the four-plan page.
  process.env.MIRA_MARKETING_ORIGIN = "https://web.preview.factorylm.test/";
  const explicit = await app.request(`https://${preview}/api/checkout/session`, { headers: { host: preview } });
  expect(explicit.status).toBe(303);
  expect(explicit.headers.get("location")).toBe("https://web.preview.factorylm.test/pricing");
  const landed = await app.request(explicit.headers.get("location") ?? "", { headers: { host: "web.preview.factorylm.test" } });
  const landedHtml = await landed.text();
  for (const plan of ["free", "solo-tech", "plant-team", "connected-pilot"]) expect(landedHtml).toContain(`data-plan="${plan}"`);
  expect(landedHtml).not.toContain("no published price menu");
});

test("a bare checkout link followed to its end shows the four-plan page, on both production hosts", async () => {
  process.env.PLG_CHECKOUT_ENABLED = "1";
  process.env.MIRA_FREE_TECHNICIANS = "true";
  process.env.FACTORYLM_MARKETING_NEXT = "true";
  delete process.env.PLG_HUB_URL;
  delete process.env.MIRA_MARKETING_ORIGIN;
  for (const host of ["factorylm.com", "app.factorylm.com"]) {
    const first = await app.request(`https://${host}/api/checkout/session`, { headers: { host } });
    const target = new URL(first.headers.get("location") ?? "", `https://${host}`);
    expect(target.host).toBe("factorylm.com");
    const page = await app.request(target.href, { headers: { host: target.host } });
    const html = await page.text();
    expect(page.status).toBe(200);
    for (const plan of ["free", "solo-tech", "plant-team", "connected-pilot"]) expect(html).toContain(`data-plan="${plan}"`);
    expect(html).not.toContain("no published price menu");
  }
});

test("with either marketing rollout flag off, no checkout request is sent to the frozen pricing page or to Stripe", async () => {
  process.env.PLG_CHECKOUT_ENABLED = "1";
  process.env.STRIPE_PRICE_ID = "price_test_legacy";
  delete process.env.STRIPE_PRICE_PLANT_MONTHLY;
  delete process.env.PLG_HUB_URL;
  const flagStates: Array<[string | undefined, string | undefined]> = [["true", undefined], [undefined, "true"], ["true", "false"], [undefined, undefined]];
  for (const [free, next] of flagStates) {
    if (free === undefined) delete process.env.MIRA_FREE_TECHNICIANS;
    else process.env.MIRA_FREE_TECHNICIANS = free;
    if (next === undefined) delete process.env.FACTORYLM_MARKETING_NEXT;
    else process.env.FACTORYLM_MARKETING_NEXT = next;
    for (const host of ["factorylm.com", "app.factorylm.com"]) {
      for (const path of ["/api/checkout/session", "/api/checkout/session?product=plant-team"]) {
        const res = await app.request(`https://${host}${path}`, { headers: { host } });
        expect(res.status).toBe(410);
        expect(res.headers.get("location")).toBeNull();
      }
    }
  }
});

test("real Terms keep the service agreement and include the MIRA advisory boundary", async () => {
  const response = await app.request(STAGING + "/terms");
  const html = await response.text();
  expect(response.status).toBe(200);
  expect(html).toContain("Terms of Service");
  expect(html).toContain("6. Termination");
  expect(html).toContain('id="mira-advisory-only"');
  expect(html).toContain("read-only connections");
  expect(html).toContain("qualified, licensed technician");
  expect(html).toContain("OSHA 1910.147");
  expect(html).toContain("NFPA 70E");
});

test("POST /api/checkout/start is permanently retired (410 Gone) even when PLG_CHECKOUT_ENABLED=1", async () => {
  for (const enabled of [undefined, "1", "true"]) {
    if (enabled === undefined) delete process.env.PLG_CHECKOUT_ENABLED;
    else process.env.PLG_CHECKOUT_ENABLED = enabled;
    process.env.STRIPE_PRICE_ID = "price_legacy_97";

    const res = await app.request(STAGING + "/api/checkout/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "buyer@example.com" }),
    });
    expect(res.status).toBe(410);
    const body = await res.json();
    expect(body.retired).toBe(true);
    expect(body.replacement).toBe("/pricing");
  }
});

test("GET /api/checkout/complete lands first-time buyers on Hub /signup/ and returning Hub users on /v3/", async () => {
  delete process.env.PLG_HUB_URL;

  const firstTime = await app.request("https://app.factorylm.com/api/checkout/complete?plan=solo-tech", {
    headers: { host: "app.factorylm.com" },
  });
  expect(firstTime.status).toBe(303);
  expect(firstTime.headers.get("cache-control")).toBe("no-store");
  expect(firstTime.headers.get("location")).toBe("https://app.factorylm.com/signup/?checkout=success&plan=solo-tech");

  const returning = await app.request("https://app.factorylm.com/api/checkout/complete?plan=plant-team", {
    headers: {
      host: "app.factorylm.com",
      cookie: "__Secure-next-auth.session-token=fake-session",
    },
  });
  expect(returning.status).toBe(303);
  expect(returning.headers.get("cache-control")).toBe("no-store");
  expect(returning.headers.get("location")).toBe("https://app.factorylm.com/v3/?checkout=success&plan=plant-team");

  // Unknown/injected plan parameter is stripped safely.
  const injected = await app.request("https://app.factorylm.com/api/checkout/complete?plan=../../evil", {
    headers: { host: "app.factorylm.com" },
  });
  expect(injected.status).toBe(303);
  expect(injected.headers.get("location")).toBe("https://app.factorylm.com/signup/?checkout=success");

  // Staging respects PLG_HUB_URL and never leaks to production.
  process.env.PLG_HUB_URL = "https://app-staging.factorylm.com";
  const staging = await app.request("https://app-staging.factorylm.com/api/checkout/complete?plan=solo-tech", {
    headers: { host: "app-staging.factorylm.com" },
  });
  expect(staging.status).toBe(303);
  expect(staging.headers.get("location")).toBe("https://app-staging.factorylm.com/signup/?checkout=success&plan=solo-tech");
});
