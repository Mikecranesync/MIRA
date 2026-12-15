import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { createFactorylmMarketingRouter } from "./marketing-next.js";
import { TOOLKIT_ROUTES } from "./toolkit-pages.js";
import {
  calcHydraulicCylinder,
  calcLoop4to20mA,
  calcOhmsLaw,
  calcPneumaticCylinder,
  calcSyncSpeedAndSlip,
  calcThreePhaseMotor,
  decodeMotorNameplate,
} from "./toolkit-calculators.js";
import {
  getToolkitCatalogStats,
  getVerifiedFaultSearchIndex,
  getVerifiedManualFinderCatalog,
} from "./toolkit-data.js";
import {
  createUnsubscribeToken,
  validateToolkitSubscription,
  verifyUnsubscribeToken,
} from "../capabilities/toolkit-subscribe.js";
import { DRIP_SCHEDULE } from "../lib/mailer.js";

const priorFlag = process.env.FACTORYLM_MARKETING_NEXT;
const priorFree = process.env.MIRA_FREE_TECHNICIANS;
const priorHub = process.env.PLG_HUB_URL;

beforeEach(() => {
  process.env.FACTORYLM_MARKETING_NEXT = "true";
  process.env.MIRA_FREE_TECHNICIANS = "true";
  delete process.env.PLG_HUB_URL;
});

afterEach(() => {
  if (priorFlag === undefined) delete process.env.FACTORYLM_MARKETING_NEXT;
  else process.env.FACTORYLM_MARKETING_NEXT = priorFlag;
  if (priorFree === undefined) delete process.env.MIRA_FREE_TECHNICIANS;
  else process.env.MIRA_FREE_TECHNICIANS = priorFree;
  if (priorHub === undefined) delete process.env.PLG_HUB_URL;
  else process.env.PLG_HUB_URL = priorHub;
});

function createApp() {
  return new Hono().route("/", createFactorylmMarketingRouter());
}

describe("Industrial Engineering Calculator Engine (deterministic textbook math)", () => {
  test("Ohm's Law solves from any valid pair and rejects != 2 inputs", () => {
    const res = calcOhmsLaw({ voltage: 24, current: 0.5 });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.resistance).toBe(48);
      expect(res.power).toBe(12);
    }
    const fromRP = calcOhmsLaw({ resistance: 100, power: 4 });
    expect(fromRP.ok).toBe(true);
    if (fromRP.ok) {
      expect(fromRP.current).toBe(0.2);
      expect(fromRP.voltage).toBe(20);
    }
    expect(calcOhmsLaw({ voltage: 24 }).ok).toBe(false);
    expect(calcOhmsLaw({ voltage: 24, current: 1, resistance: 24 }).ok).toBe(false);
  });

  test("3-Phase Motor FLA matches textbook equation (10 HP, 480V, 91% eff, 0.85 PF)", () => {
    const res = calcThreePhaseMotor({ horsepower: 10, lineVoltage: 480, efficiencyPct: 91, powerFactor: 0.85 });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.shaftKw).toBe(7.46);
      expect(res.electricalInputKw).toBeCloseTo(8.2, 1);
      expect(res.estimatedFla).toBeCloseTo(11.6, 1);
    }
    expect(calcThreePhaseMotor({ horsepower: 10, lineVoltage: 480, efficiencyPct: 120, powerFactor: 0.85 }).ok).toBe(false);
  });

  test("Synchronous speed & slip calculation for 4-pole 60 Hz motor at 1755 RPM", () => {
    const res = calcSyncSpeedAndSlip({ frequencyHz: 60, poles: 4, actualRpm: 1755 });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.syncRpm).toBe(1800);
      expect(res.slipRpm).toBe(45);
      expect(res.slipPct).toBe(2.5);
    }
    expect(calcSyncSpeedAndSlip({ frequencyHz: 60, poles: 3 }).ok).toBe(false);
  });

  test("4-20 mA scaler converts bidirectionally and flags NAMUR NE43 wire-break & saturation faults", () => {
    const mid = calcLoop4to20mA({ mode: "ma_to_eng", value: 12, lrv: 0, urv: 150 });
    expect(mid.ok).toBe(true);
    if (mid.ok) {
      expect(mid.percentSpan).toBe(50);
      expect(mid.engineeringValue).toBe(75);
      expect(mid.status).toBe("NORMAL");
    }
    const wireBreak = calcLoop4to20mA({ mode: "ma_to_eng", value: 3.6, lrv: 0, urv: 100 });
    expect(wireBreak.ok && wireBreak.status).toBe("WIRE_BREAK");

    const sat = calcLoop4to20mA({ mode: "ma_to_eng", value: 21.0, lrv: 0, urv: 100 });
    expect(sat.ok && sat.status).toBe("SATURATED_FAULT");

    const edge = calcLoop4to20mA({ mode: "ma_to_eng", value: 3.8, lrv: 0, urv: 100 });
    expect(edge.ok && edge.status).toBe("UNDER_RANGE");

    const rev = calcLoop4to20mA({ mode: "eng_to_ma", value: 37.5, lrv: 0, urv: 150 });
    expect(rev.ok && rev.milliamps).toBe(8);
  });

  test("Hydraulic & pneumatic cylinder calculators match standard force and flow math", () => {
    const hyd = calcHydraulicCylinder({ boreDiameterIn: 4, rodDiameterIn: 2, pressurePsi: 2000, flowGpm: 10 });
    expect(hyd.ok).toBe(true);
    if (hyd.ok) {
      expect(hyd.extendForceLbf).toBeCloseTo(25132.7, 0);
      expect(hyd.retractForceLbf).toBeCloseTo(18849.6, 0);
      expect(hyd.retractSpeedInPerMin).toBeGreaterThan(hyd.extendSpeedInPerMin);
    }
    const pneu = calcPneumaticCylinder({ boreDiameterIn: 2.5, rodDiameterIn: 0.625, strokeIn: 12, pressurePsig: 90, cyclesPerMin: 15 });
    expect(pneu.ok).toBe(true);
    if (pneu.ok) {
      expect(pneu.compressionRatio).toBeCloseTo(7.12, 2);
      expect(pneu.scfmConsumption).toBeGreaterThan(5);
    }
    expect(calcHydraulicCylinder({ boreDiameterIn: 2, rodDiameterIn: 2, pressurePsi: 1000, flowGpm: 5 }).ok).toBe(false);
  });

  test("Motor nameplate decoder computes poles, slip, SF amps and emits XP hazardous location stop", () => {
    const res = decodeMotorNameplate({
      voltage: 460,
      horsepower: 10,
      fla: 13.6,
      rpm: 1760,
      frequencyHz: 60,
      serviceFactor: 1.15,
      insulationClass: "F",
      enclosure: "XP",
      nemaDesign: "B",
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.inferredPoles).toBe(4);
      expect(res.syncRpm).toBe(1800);
      expect(res.serviceFactorAmps).toBe(15.64);
      expect(res.maxWindingTempC).toBe(155);
      expect(res.vfdChecks.some((c) => c.includes("HAZARDOUS LOCATION STOP"))).toBe(true);
      expect(res.overloadTripGuidance).toContain("100% nameplate FLA");
    }
    // Reject RPM above 2-pole synchronous speed (no silent negative slip)
    const badRpm = decodeMotorNameplate({
      voltage: 460,
      horsepower: 10,
      fla: 13.6,
      rpm: 3800,
      frequencyHz: 60,
      serviceFactor: 1.15,
      insulationClass: "F",
      enclosure: "TEFC",
      nemaDesign: "B",
    });
    expect(badRpm.ok).toBe(false);
  });
});

describe("FactoryLM Free Toolkit pages, SEO metadata, and Authority Homepage", () => {
  test("verified OEM fault index includes PowerFlex 525 F004 and unifies Rockwell / Allen-Bradley", () => {
    const faults = getVerifiedFaultSearchIndex();
    const manuals = getVerifiedManualFinderCatalog();
    const stats = getToolkitCatalogStats();
    expect(faults.length).toBeGreaterThan(700);
    expect(faults.length).toBeLessThan(900);
    expect(manuals.length).toBeGreaterThan(22);
    expect(stats.swapPairCount).toBeGreaterThanOrEqual(40);
    expect(faults.some((f) => f.exactModel === "PowerFlex 525" && f.code === "F004")).toBe(true);
    const mfgs = new Set(faults.map((f) => f.manufacturer));
    expect(mfgs.has("Allen-Bradley")).toBe(false);
    expect(mfgs.has("Rockwell Automation")).toBe(false);
    expect(mfgs.has("Rockwell Automation / Allen-Bradley")).toBe(true);
    for (const sample of faults.slice(0, 50)) {
      expect(sample.code.length).toBeGreaterThan(0);
      expect(sample.pubNumber.length).toBeGreaterThan(0);
      expect(sample.pageRef.length).toBeGreaterThan(0);
    }
  });

  test.each([...TOOLKIT_ROUTES])(
    "%s renders HTTP 200, HEAD parity, valid SEO lengths, 1:1 FAQ JSON-LD, safety boundary, and toolkit.js",
    async (route) => {
      const server = createApp();
      const get = await server.request(route);
      expect(get.status).toBe(200);
      const html = await get.text();
      const head = await server.request(route, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("content-length")).toBe(get.headers.get("content-length"));
      expect(await head.text()).toBe("");

      const decode = (s: string) => s.replaceAll("&#x27;", "'").replaceAll("&quot;", '"').replaceAll("&amp;", "&");
      const title = decode(html.match(/<title>(.*?)<\/title>/)![1]);
      const desc = decode(html.match(/<meta name="description" content="([^"]*)">/)![1]);
      expect(title.length).toBeLessThanOrEqual(60);
      expect(desc.length).toBeGreaterThanOrEqual(120);
      expect(desc.length).toBeLessThanOrEqual(160);

      expect(html).toContain('src="/factorylm-next-assets/toolkit.js"');
      expect(html).toContain("OSHA 1910.147");
      expect(html).toContain("data-toolkit-subscribe");
      expect(html).not.toMatch(/<a\b[^>]*\bhref="https:\/\/(?:www\.)?factorylm\.com(?:\/|")/);

      const ldMatch = html.match(/<script type="application\/ld\+json">(.*?)<\/script>/s);
      expect(ldMatch).not.toBeNull();
      const graph = JSON.parse(ldMatch![1])["@graph"] as Array<Record<string, unknown>>;
      const faqNode = graph.find((n) => n["@type"] === "FAQPage") as {
        mainEntity?: Array<{ name: string; acceptedAnswer: { text: string } }>;
      };
      expect(faqNode?.mainEntity?.length).toBeGreaterThanOrEqual(3);
      for (const q of faqNode.mainEntity ?? []) {
        expect(html).toContain(q.name);
      }
    },
  );

  test("homepage (/) functions as a founder-independent problem-solving portal linking all 10 tools", async () => {
    const server = createApp();
    const res = await server.request("/");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("data-portal-launcher");
    expect(html).toContain("data-toolkit-subscribe");
    expect(html).toContain('src="/factorylm-next-assets/toolkit.js"');
    for (const route of TOOLKIT_ROUTES) {
      expect(html).toContain(`href="${route}"`);
    }
    expect(html).not.toContain("With Mike Harper");
    expect(html).not.toContain("Mike works with plants onsite");
    expect(html).not.toContain("Talk it through with Mike");
  });

  test("toolkit.js asset is served via marketing-next allowlist", async () => {
    const server = createApp();
    const res = await server.request("/factorylm-next-assets/toolkit.js");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("javascript");
  });

  test("staging mode marks /toolkit pages noindex and rewrites Hub signup links", async () => {
    process.env.PLG_HUB_URL = "https://app-staging.factorylm.com";
    const server = createApp();
    const res = await server.request("/toolkit/flowchart");
    const html = await res.text();
    expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(html).toContain("https://app-staging.factorylm.com/signup/");
    expect(html).not.toContain("https://app.factorylm.com/signup/");
  });
});

describe("Permission-based email subscription, HMAC unsubscribe, and drip hygiene", () => {
  test("validates consent, segment, and email strictly", () => {
    expect(validateToolkitSubscription({ email: "bad", segment: "vfd-drives", consent: true }).ok).toBe(false);
    expect(validateToolkitSubscription({ email: "tech@plant.com", segment: "unknown", consent: true }).ok).toBe(false);
    expect(validateToolkitSubscription({ email: "tech@plant.com", segment: "vfd-drives", consent: false }).ok).toBe(false);
    const valid = validateToolkitSubscription({
      email: "Tech@Plant.com",
      segment: "vfd-drives",
      consent: true,
      source_tool: "toolkit-flowchart",
      utm_source: "youtube",
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.value.email).toBe("tech@plant.com");
      expect(valid.value.segment).toBe("vfd-drives");
    }
  });

  test("HMAC unsubscribe token round-trips and rejects tampered tokens", () => {
    const token = createUnsubscribeToken("tech@plant.com");
    expect(verifyUnsubscribeToken(token)).toBe("tech@plant.com");
    expect(verifyUnsubscribeToken(token + "x")).toBeNull();
    expect(verifyUnsubscribeToken("not-a-token")).toBeNull();
  });

  test("DRIP_SCHEDULE and beta-*.html templates contain zero retired $97/mo, 80%, CMMS, or placeholder Loom copy", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { isToolkitEmailSendingEnabled } = await import("../lib/drip.js");
    expect(isToolkitEmailSendingEnabled()).toBe(false);
    for (const item of DRIP_SCHEDULE) {
      expect(item.subject).not.toContain("$97");
      expect(item.subject.toLowerCase()).not.toContain("cmms");
    }
    for (const file of ["beta-welcome.html", "beta-loom-1.html", "beta-loom-2.html", "beta-loom-3.html", "beta-loom-4.html", "beta-social-proof.html", "beta-payment.html", "beta-reminder.html"]) {
      const html = readFileSync(join(import.meta.dir, "../../emails", file), "utf8");
      expect(html).not.toContain("$97");
      expect(html).not.toContain("80%");
      expect(html.toLowerCase()).not.toContain("cmms");
      expect(html).not.toContain("loom.com/share/placeholder");
      expect(html).toContain("{{UNSUBSCRIBE_URL}}");
    }
  });

  test("homepage, about, and toolkit pages link Terms to /terms, define .is-filtered-out, and avoid overclaimed safety copy", async () => {
    const server = createApp();
    for (const path of ["/", "/about", "/toolkit", "/toolkit/flowchart"]) {
      const html = await (await server.request(path)).text();
      expect(html).toContain('href="/terms">Terms</a>');
      expect(html).toContain("not affiliated with or endorsed by any OEM");
      expect(html).not.toContain("deterministic OSHA 1910.147");
    }
    const flowHtml = await (await server.request("/toolkit/flowchart")).text();
    expect(flowHtml).toContain("5A: Upstream");
    expect(flowHtml).toContain("5B: Downstream");
    expect(flowHtml).toContain("branch-discipline-help");
    expect(flowHtml).toContain(".is-filtered-out{display:none !important}");
    // Preview feedback (1): Stage 4 never implies a clear motion zone is sufficient despite bypassed interlocks
    expect(flowHtml).not.toContain("never actuate unless machine motion zone is verified clear");
    expect(flowHtml).toContain("A clear motion zone is NOT sufficient protection");
    // Preview feedback (2): Interactive wizard is hidden in print and flowchart has dedicated 1-page print class
    expect(flowHtml).toContain('<body class="tk-page-flowchart">');
    expect(flowHtml).toContain('<div class="tk-no-print">\n  <h2 style="margin-top:26px">Interactive Step-by-Step Guided Walkthrough</h2>');
    // Preview feedback (5): Stage 5A and Pocket Reference treat NAMUR NE43 bands as fault indications, not definitive single causes
    expect(flowHtml).not.toContain("≤ 3.6 mA wire break / ≥ 21.0 mA sensor fault");
    expect(flowHtml).toContain("low-side fault indication");
    expect(flowHtml).toContain("applicable device documentation");
    const pocketHtml = await (await server.request("/toolkit/pocket-reference")).text();
    expect(pocketHtml).toContain("Low-side failure indication");
    expect(pocketHtml).toContain("High-side failure indication");
  });

  test("Bulletin 193 E3/E3 Plus F004 deep-links to verified focused guide (193-UM002I-EN-P p. 186) and pack faults carry row anchors", async () => {
    const faults = getVerifiedFaultSearchIndex();
    const b193F004 = faults.filter((f) => f.code === "F004" && /193/.test(f.exactModel));
    expect(b193F004.length).toBe(1);
    expect(b193F004[0].guidePath).toBe("/bulletin-193-e3-plus-f004");
    expect(b193F004[0].pubNumber).toBe("193-UM002I-EN-P");
    expect(b193F004[0].pageRef).toBe("p. 186");
    // Multi-fault pack entries deep-link to specific fault row anchors
    const packRow = faults.find((f) => f.guidePath.includes("#fault-"));
    expect(packRow).toBeDefined();

    const server = createApp();
    const b193Res = await server.request("/bulletin-193-e3-plus-f004");
    expect(b193Res.status).toBe(200);
    const b193Html = await b193Res.text();
    expect(b193Html).toContain("https://literature.rockwellautomation.com/idc/groups/literature/documents/um/193-um002_-en-p.pdf#page=186");
    expect(b193Html).toContain('id="fault-f004"');
    expect(b193Html).toContain("193-UM015F-EN-P");

    const packGuideRes = await server.request("/allen-bradley-e300-193-overload-fault-codes");
    expect(packGuideRes.status).toBe(200);
    const packHtml = await packGuideRes.text();
    expect(packHtml).toContain('id="fault-f001"');

    // Preview feedback (3) & (6): toolkit.js marks stale calculator outputs and deduplicates fault-index fetch
    const jsRes = await server.request("/factorylm-next-assets/toolkit.js");
    const js = await jsRes.text();
    expect(js).toContain("data-calc-stale");
    expect(js).toContain("Inputs changed — previous result cleared.");
    expect(js).toContain("var loadPromise = null;");
  });
});

describe("Full server /api/toolkit/* endpoints (zero external send, PNG QR, verified index)", () => {
  test("GET /api/toolkit/fault-index, GET /api/toolkit/qr, POST /api/toolkit/subscribe, GET /api/toolkit/unsubscribe", async () => {
    const priorNeon = process.env.NEON_DATABASE_URL;
    delete process.env.NEON_DATABASE_URL;
    try {
      const { app } = await import("../server.js");
      const idxRes = await app.request("/api/toolkit/fault-index");
      expect(idxRes.status).toBe(200);
      const idx = (await idxRes.json()) as { count: number; items: Array<{ code: string }> };
      expect(idx.count).toBeGreaterThan(700);
      expect(idx.items.length).toBe(idx.count);

      const qrBad = await app.request("/api/toolkit/qr?text=javascript:alert(1)");
      expect(qrBad.status).toBe(400);

      const qrOk = await app.request("/api/toolkit/qr?text=https%3A%2F%2Ffactorylm.com%2Ftoolkit");
      expect(qrOk.status).toBe(200);
      expect(qrOk.headers.get("content-type")).toBe("image/png");
      const bytes = new Uint8Array(await qrOk.arrayBuffer());
      expect(bytes[0]).toBe(0x89);
      expect(bytes[1]).toBe(0x50);
      expect(bytes[2]).toBe(0x4e);
      expect(bytes[3]).toBe(0x47);

      const subBad = await app.request("/api/toolkit/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "tech@plant.com", segment: "vfd-drives", consent: false }),
      });
      expect(subBad.status).toBe(400);

      const subOk = await app.request("/api/toolkit/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "tech@plant.com",
          segment: "vfd-drives",
          consent: true,
          source_tool: "toolkit-flowchart",
        }),
      });
      expect(subOk.status).toBe(200);
      const subData = (await subOk.json()) as { ok: boolean; mode: string; unsubscribePath: string };
      expect(subData.ok).toBe(true);
      expect(subData.mode).toBe("local_preview");
      expect(subData.unsubscribePath).toContain("/api/toolkit/unsubscribe?token=");

      const unsubRes = await app.request(subData.unsubscribePath);
      expect(unsubRes.status).toBe(200);
      expect(await unsubRes.text()).toContain("unsubscribed");

      const unsubPost = await app.request(subData.unsubscribePath, { method: "POST" });
      expect(unsubPost.status).toBe(200);
      expect(((await unsubPost.json()) as { ok: boolean }).ok).toBe(true);

      const unsubTampered = await app.request("/api/toolkit/unsubscribe?token=invalid.token");
      expect(unsubTampered.status).toBe(400);
    } finally {
      if (priorNeon !== undefined) process.env.NEON_DATABASE_URL = priorNeon;
    }
  });
});
