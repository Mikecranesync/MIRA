import { describe, expect, it } from "bun:test";
import { stripeModeAttestation } from "../../lib/stripe-mode.js";

describe("Stripe mode attestation & environment isolation", () => {
  it("refuses live Stripe keys on staging and localhost hosts", () => {
    const stg = stripeModeAttestation("sk_live_fake_key", "https://staging.factorylm.com");
    expect(stg.consistent).toBe(false);
    expect(stg.mode).toBe("live");
    expect(stg.environment).toBe("staging");

    const loc = stripeModeAttestation("sk_live_fake_key", "http://localhost:3000");
    expect(loc.consistent).toBe(false);
    expect(loc.environment).toBe("local");
  });

  it("never treats missing, unexpected or cross-environment origins as production", () => {
    for (const url of ["", "invalid", "https://unrecognized.invalid", "http://factorylm.com", "https://user@factorylm.com"]) {
      expect(stripeModeAttestation("sk_live_fixture", url).consistent).toBe(false);
    }
    expect(stripeModeAttestation("rk_live_fixture", "https://factorylm.com", "staging").consistent).toBe(false);
    expect(stripeModeAttestation("rk_test_fixture", "https://staging.factorylm.com", "staging").consistent).toBe(true);
  });

  it("refuses test Stripe keys on production host", () => {
    const prd = stripeModeAttestation("sk_test_fake_key", "https://factorylm.com");
    expect(prd.consistent).toBe(false);
    expect(prd.mode).toBe("test");
    expect(prd.environment).toBe("production");
  });

  it("accepts test key on staging and live key on production", () => {
    expect(stripeModeAttestation("sk_test_fake_key", "https://staging.factorylm.com", "staging").consistent).toBe(true);
    expect(stripeModeAttestation("sk_live_fake_key", "https://factorylm.com", "production").consistent).toBe(true);
    expect(stripeModeAttestation("sk_test_fake_key", "https://staging.factorylm.com", "").consistent).toBe(false);
    expect(stripeModeAttestation("sk_live_fake_key", "https://factorylm.com", "").consistent).toBe(false);
  });

  it("fails closed when unconfigured or unrecognized prefix", () => {
    expect(stripeModeAttestation("", "https://staging.factorylm.com").consistent).toBe(false);
    expect(stripeModeAttestation("bad_prefix", "https://staging.factorylm.com").consistent).toBe(false);
  });
});

describe("POST /api/register identity-ownership & hardening contract", () => {
  it("source review: active-tenant branch never mints signToken or Set-Cookie and uses unified anti-enumeration copy", async () => {
    const serverSrc = await Bun.file(new URL("../../server.ts", import.meta.url)).text();
    const regStart = serverSrc.indexOf('app.post("/api/register"');
    const regEnd = serverSrc.indexOf("app.post(\"/api/pilot-request\"", regStart);
    expect(regStart).toBeGreaterThan(-1);
    expect(regEnd).toBeGreaterThan(regStart);
    const registerBlock = serverSrc.slice(regStart, regEnd);
    expect(registerBlock).not.toContain("signToken(");
    expect(registerBlock).not.toContain("buildSessionCookie(");
    expect(registerBlock).not.toContain("token, tenantId");
    expect(registerBlock).toContain("isUniqueEmailViolation");
    expect(registerBlock).toContain("Invalid JSON body");
    // All 3 success paths must return the exact same neutral message
    const matches = registerBlock.match(/Check your email for next steps\./g) ?? [];
    expect(matches.length).toBe(3);
  });
});
