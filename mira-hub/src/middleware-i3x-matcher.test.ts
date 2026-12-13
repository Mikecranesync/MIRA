import { describe, it, expect } from "vitest";
import { config } from "./middleware";

// The i3X API (/api/i3x/v1/*) has its OWN bearer-key auth (resolveI3xTenant) and
// MUST bypass the Hub's session-cookie middleware — otherwise the middleware
// 401s every request (including the spec-mandated-public GET /info) before the
// route handler runs. This guards that the matcher excludes the i3X surface.
const matcherRe = new RegExp(`^${config.matcher[0]}$`);

describe("middleware matcher — i3X API bypasses Hub session auth", () => {
  it("does NOT match /api/i3x/* (so middleware is skipped and bearer auth applies)", () => {
    expect(matcherRe.test("/api/i3x/v1/info")).toBe(false);
    expect(matcherRe.test("/api/i3x/v1/info/")).toBe(false);
    expect(matcherRe.test("/api/i3x/v1/objects/value")).toBe(false);
    expect(matcherRe.test("/api/i3x/v1/namespaces")).toBe(false);
  });

  it("does NOT match /api/version (#2226 — public deploy-identity probe)", () => {
    // /api/version exposes only the public commit SHA + version, like /api/health,
    // so QA can confirm which code is live without a session. Must bypass the
    // session middleware or it 401s (the bug this guards).
    expect(matcherRe.test("/api/version")).toBe(false);
    expect(matcherRe.test("/api/version/")).toBe(false);
  });

  it("does NOT match /api/v1/{faults,specs,crosswalk,mcp} (partner bearer auth applies)", () => {
    for (const endpoint of ["faults", "specs", "crosswalk", "mcp"]) {
      expect(matcherRe.test(`/api/v1/${endpoint}`)).toBe(false);
      expect(matcherRe.test(`/api/v1/${endpoint}/`)).toBe(false);
    }
  });

  it("still protects other /api routes (no over-broad exclusion)", () => {
    expect(matcherRe.test("/api/work-orders")).toBe(true);
    expect(matcherRe.test("/api/cmms/assets")).toBe(true);
  });

  it("does not accidentally exclude lookalike paths", () => {
    // a route that merely starts with the same letters must still be gated
    expect(matcherRe.test("/api/i3xtra")).toBe(true);
    expect(matcherRe.test("/api/v1/mcp-extra")).toBe(true);
    expect(matcherRe.test("/api/v1/mcp/admin")).toBe(true);
  });
});
