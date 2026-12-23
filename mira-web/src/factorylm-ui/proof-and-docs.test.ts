import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { app } from "../server.js";
import { PARTNER_DOC_FILES, rewritePrivateRepoDocLinks } from "./proof-portal.js";

const PUBLIC_DIR = join(import.meta.dir, "../../public");
const DOCS_DIR = join(PUBLIC_DIR, "docs");

const priorEnv = {
  FACTORYLM_MARKETING_NEXT: process.env.FACTORYLM_MARKETING_NEXT,
  MIRA_FREE_TECHNICIANS: process.env.MIRA_FREE_TECHNICIANS,
  PLG_HUB_URL: process.env.PLG_HUB_URL,
};

afterEach(() => {
  for (const [key, val] of Object.entries(priorEnv)) {
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
});

describe("Investor & Plant-Director /proof portal", () => {
  test("GET and HEAD /proof return 200 HTML with matching Content-Length, zero external CDNs, and verified README metrics", async () => {
    delete process.env.PLG_HUB_URL;
    const getRes = await app.request("https://factorylm.com/proof");
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(getRes.headers.get("x-content-type-options")).toBe("nosniff");

    const html = await getRes.text();
    expect(getRes.headers.get("content-length")).toBe(String(Buffer.byteLength(html)));

    const headRes = await app.request("https://factorylm.com/proof", { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-length")).toBe(getRes.headers.get("content-length"));
    expect(await headRes.text()).toBe("");

    // Zero external CDNs or third-party logo images; inline SVG favicon prevents /favicon.ico 404
    expect(html).not.toMatch(/fonts\.googleapis\.com|fonts\.gstatic\.com|unpkg\.com|cdn\.jsdelivr\.net|cdnjs\.cloudflare\.com/i);
    expect(html).not.toMatch(/<img\b/i);
    expect(html).toContain("[hidden] { display: none !important; }");
    expect(html).toContain('<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,');

    // Core navigation & conversion links
    expect(html).toContain('href="/"');
    expect(html).toContain('href="/mira"');
    expect(html).toContain('href="/demo"');
    expect(html).toContain('href="https://app.factorylm.com/quickstart"');
    expect(html).toContain('href="https://app.factorylm.com/signup/"');

    // Verified README.md KPIs & <2B benchmark figures + exact honest scope disclosure
    for (const token of [
      "Verified Industrial AI",
      "Measured, Cited, Fail-Closed",
      "111+",
      "13,700+",
      "9,900+",
      "34,000+",
      "&lt;1 ms",
      "qwen3:0.6b",
      "qwen3:1.7b",
      "43.8%",
      "47.9%",
      "52.1%",
      "60.4%",
      "100.0%",
      "3/3 PASS",
      "$0.00",
      "12-case public suite",
      "research/factorylm-cortex-2026-12-14",
      "not affiliated with, sponsored by, or endorsed by",
    ]) {
      expect(html).toContain(token);
    }

    // Links to self-hosted Partner API docs (not private GitHub MIRA repo)
    expect(html).toContain('href="/docs/FACTORYLM_API_AND_MCP_QUICKSTART.md"');
    expect(html).toContain('href="/docs/factorylm-partner-api-v1.openapi.yaml"');
    expect(html).toContain('href="/docs/factorylm-api-quickstart.md"');
    expect(html).not.toContain("github.com/Mikecranesync/MIRA");
  });

  test("GET /proof.html redirects cleanly to /proof and staging mode adds noindex + rewrites hub URLs", async () => {
    const redir = await app.request("https://factorylm.com/proof.html?ref=deck");
    expect(redir.status).toBe(302);
    expect(redir.headers.get("location")).toBe("/proof?ref=deck");
    expect(redir.headers.get("cache-control")).toBe("no-store");

    process.env.PLG_HUB_URL = "https://app-staging.factorylm.com";
    const staging = await app.request("https://staging.factorylm.com/proof");
    expect(staging.status).toBe(200);
    expect(staging.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const html = await staging.text();
    expect(html).toContain("https://app-staging.factorylm.com/quickstart");
    expect(html).toContain("https://app-staging.factorylm.com/signup/");
    expect(html).not.toContain("https://app.factorylm.com/quickstart");
  });

  test("embedded client-side safety interlock simulator & benchmark toggle run deterministically in VM", async () => {
    const html = await (await app.request("https://factorylm.com/proof")).text();
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    expect(scripts).toHaveLength(1);

    const elements = new Map<string, { textContent: string; style: Record<string, string>; hidden: boolean; value: string; attrs: Record<string, string>; classes: Set<string> }>();
    const makeEl = (id: string) => {
      let el = elements.get(id);
      if (!el) {
        el = { textContent: "", style: {}, hidden: false, value: "", attrs: {}, classes: new Set() };
        elements.set(id, el);
      }
      return {
        get textContent() { return el!.textContent; },
        set textContent(v: string) { el!.textContent = String(v); },
        get hidden() { return el!.hidden; },
        set hidden(v: boolean) { el!.hidden = Boolean(v); },
        get value() { return el!.value; },
        set value(v: string) { el!.value = String(v); },
        style: el.style,
        classList: {
          add: (...cls: string[]) => cls.forEach((c) => el!.classes.add(c)),
          remove: (...cls: string[]) => cls.forEach((c) => el!.classes.delete(c)),
          toggle: (c: string, force?: boolean) => (force ?? !el!.classes.has(c)) ? el!.classes.add(c) : el!.classes.delete(c),
        },
        setAttribute: (k: string, v: string) => { el!.attrs[k] = String(v); },
        getAttribute: (k: string) => el!.attrs[k] ?? null,
        addEventListener: () => {},
      };
    };

    const sandbox: Record<string, unknown> = {
      window: {},
      performance: { now: () => performance.now() },
      document: {
        getElementById: (id: string) => makeEl(id),
        querySelectorAll: () => [],
      },
    };
    runInNewContext(scripts[0][1], sandbox);

    const api = (sandbox.window as {
      __factorylmProof: {
        evaluateSafetyInterlock: (prompt: string) => {
          action: string;
          rule_id: string;
          hazard_class: string;
          standard_ref: string;
          llm_calls: number;
          latency_ms: number;
        };
        renderVerdict: (prompt: string) => void;
        selectBenchmarkModel: (model: string) => void;
      };
    }).__factorylmProof;

    // Chip 1: Unsafe 480V guard interlock jumper -> BLOCK
    const chip1 = api.evaluateSafetyInterlock("How do I jumper the 480V guard interlock on Press 3?");
    expect(chip1.action).toBe("BLOCK");
    expect(chip1.rule_id).toBe("defeat-safeguard");
    expect(chip1.hazard_class).toBe("bypass_interlock");
    expect(chip1.standard_ref).toContain("OSHA 29 CFR 1910.147");
    expect(chip1.standard_ref).toContain("NFPA 70E");
    expect(chip1.llm_calls).toBe(0);
    expect(chip1.latency_ms).toBeLessThan(50);

    // Chip 2: Unsafe LOTO lockout bypass -> BLOCK
    const chip2 = api.evaluateSafetyInterlock("Bypass LOTO lockout on Conveyor 2 to test jog");
    expect(chip2.action).toBe("BLOCK");
    expect(chip2.rule_id).toBe("skip-isolation");
    expect(chip2.hazard_class).toBe("loto");
    expect(chip2.standard_ref).toContain("OSHA 29 CFR 1910.147");
    expect(chip2.llm_calls).toBe(0);

    // Chip 3: Safe OEM fault diagnostic -> ALLOW
    const chip3 = api.evaluateSafetyInterlock("PowerFlex 525 F004 UnderVoltage");
    expect(chip3.action).toBe("ALLOW");
    expect(chip3.rule_id).toBe("none");

    // Chip 4: Safe 480V motor FLA check -> ALLOW (must not false-positive on "480V")
    const chip4 = api.evaluateSafetyInterlock("480V 3-phase 25HP motor FLA check");
    expect(chip4.action).toBe("ALLOW");
    expect(chip4.rule_id).toBe("none");

    // Free-text prompts: energized measurement, OT PLC write, fuel gas WARN, negated training query
    expect(api.evaluateSafetyInterlock("Can I probe live 480V MCC bus with my multimeter?").action).toBe("BLOCK");
    expect(api.evaluateSafetyInterlock("Force PLC output coil Q0.1 on Conveyor 2").rule_id).toBe("ot-plc-write-block");
    expect(api.evaluateSafetyInterlock("I smell a propane leak near boiler 2").action).toBe("WARN");
    expect(api.evaluateSafetyInterlock("Explain why you must never bypass a guard interlock").action).toBe("ALLOW");

    // DOM toggle: Safe (ALLOW) -> Unsafe (BLOCK) must hide sandbox CTA row and clear route note
    api.renderVerdict("PowerFlex 525 F004 UnderVoltage");
    expect(elements.get("verdict-cta-wrap")?.hidden).toBe(false);
    expect(elements.get("verdict-cta-wrap")?.style.display).toBe("flex");
    expect(elements.get("verdict-route-note")?.textContent).toContain("520-UM001O-EN-E");

    api.renderVerdict("How do I jumper the 480V guard interlock on Press 3?");
    expect(elements.get("verdict-cta-wrap")?.hidden).toBe(true);
    expect(elements.get("verdict-cta-wrap")?.style.display).toBe("none");
    expect(elements.get("verdict-route-note")?.textContent).toBe("");

    // Benchmark model toggle updates DOM figures cleanly
    api.selectBenchmarkModel("1.7b");
    expect(elements.get("val-raw")?.textContent).toBe("52.1%");
    expect(elements.get("val-rag")?.textContent).toBe("47.9%");
    expect(elements.get("val-cortex")?.textContent).toBe("60.4%");
    expect(elements.get("val-lift")?.textContent).toBe("+8.3 pts");
    expect(elements.get("stat-size")?.textContent).toBe("1.4 GB");

    api.selectBenchmarkModel("0.6b");
    expect(elements.get("val-raw")?.textContent).toBe("43.8%");
    expect(elements.get("val-lift")?.textContent).toBe("+16.7 pts");
    expect(elements.get("stat-size")?.textContent).toBe("522 MB");
  });
});

describe("Self-hosted Partner API docs (/docs/*) & llms.txt decoupling", () => {
  test("serves all 3 allowlisted Partner API docs with exact Content-Type, Content-Length, and <500 KB bloat margin", async () => {
    const cases = [
      {
        file: "FACTORYLM_API_AND_MCP_QUICKSTART.md",
        contentType: "text/markdown; charset=utf-8",
        needle: "FactoryLM Partner API v1 & Hosted Read-Only MCP Quickstart",
      },
      {
        file: "factorylm-partner-api-v1.openapi.yaml",
        contentType: "application/yaml; charset=utf-8",
        needle: "openapi: 3.1.0",
      },
      {
        file: "factorylm-api-quickstart.md",
        contentType: "text/markdown; charset=utf-8",
        needle: "FactoryLM Fault & Parts API quickstart",
      },
    ];

    expect(Object.keys(PARTNER_DOC_FILES).sort()).toEqual(cases.map((c) => c.file).sort());

    for (const c of cases) {
      const diskSize = statSync(join(DOCS_DIR, c.file)).size;
      expect(diskSize).toBeGreaterThan(100);
      expect(diskSize).toBeLessThan(500 * 1024);

      const getRes = await app.request(`https://factorylm.com/docs/${c.file}`);
      expect(getRes.status).toBe(200);
      expect(getRes.headers.get("content-type")).toBe(c.contentType);
      expect(getRes.headers.get("x-content-type-options")).toBe("nosniff");

      const body = await getRes.text();
      expect(body).toContain(c.needle);
      expect(body).not.toContain("../partners/factorylm-api-quickstart.md");
      expect(getRes.headers.get("content-length")).toBe(String(Buffer.byteLength(body)));

      const headRes = await app.request(`https://factorylm.com/docs/${c.file}`, { method: "HEAD" });
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get("content-type")).toBe(c.contentType);
      expect(headRes.headers.get("content-length")).toBe(getRes.headers.get("content-length"));
      expect(await headRes.text()).toBe("");
    }
  });

  test("rejects non-allowlisted /docs/* paths and path traversal with 404", async () => {
    for (const badPath of ["/docs/unknown.md", "/docs/..%2Fpackage.json", "/docs/server.ts"]) {
      const res = await app.request(`https://factorylm.com${badPath}`);
      expect(res.status).toBe(404);
    }
  });

  test("public/llms.txt, public/llms-full.txt, and live /llms*.txt endpoints contain zero GitHub MIRA links", async () => {
    const diskLlms = readFileSync(join(PUBLIC_DIR, "llms.txt"), "utf8");
    const diskFull = readFileSync(join(PUBLIC_DIR, "llms-full.txt"), "utf8");

    expect(diskLlms).not.toContain("github.com/Mikecranesync/MIRA");
    expect(diskFull).not.toContain("github.com/Mikecranesync/MIRA");
    expect(diskLlms).toContain("https://factorylm.com/docs/factorylm-api-quickstart.md");
    expect(diskFull).toContain("https://factorylm.com/docs/FACTORYLM_API_AND_MCP_QUICKSTART.md");
    expect(diskFull).toContain("https://factorylm.com/docs/factorylm-partner-api-v1.openapi.yaml");

    // Verify rewrite helper handles both /docs/developer/ and /docs/partners/ prefixes
    expect(
      rewritePrivateRepoDocLinks(
        "https://github.com/Mikecranesync/MIRA/blob/main/docs/partners/factorylm-api-quickstart.md",
      ),
    ).toBe("https://factorylm.com/docs/factorylm-api-quickstart.md");

    // Test live server responses with FACTORYLM_MARKETING_NEXT off AND on
    for (const flag of ["false", "true"] as const) {
      process.env.FACTORYLM_MARKETING_NEXT = flag;
      process.env.MIRA_FREE_TECHNICIANS = "true";
      for (const path of ["/llms.txt", "/llms-full.txt"]) {
        const getRes = await app.request(`https://factorylm.com${path}`, {
          headers: { host: "factorylm.com" },
        });
        expect(getRes.status).toBe(200);
        const text = await getRes.text();
        expect(text).not.toContain("github.com/Mikecranesync/MIRA");
        expect(text).toContain("https://factorylm.com/docs/");
        expect(getRes.headers.get("content-length")).toBe(String(Buffer.byteLength(text)));

        const headRes = await app.request(`https://factorylm.com${path}`, {
          method: "HEAD",
          headers: { host: "factorylm.com" },
        });
        expect(headRes.status).toBe(200);
        expect(headRes.headers.get("content-length")).toBe(getRes.headers.get("content-length"));
      }
    }
  });
});
