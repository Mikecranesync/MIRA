import { describe, expect, it } from "vitest";
import { loginReturnPath, signedInAs } from "../login-return";

describe("Hub sign-in", () => {
  it("keeps relative navigation including checkout and citations", () => {
    for (const url of ["/v3/?checkout=success&plan=solo-tech", "/upgrade/", "/feed#last", "/v3/source/?file=doc&page=3"]) {
      expect(loginReturnPath(url)).toBe(url);
    }
  });
  it("falls back to the feed when navigation leaves the application", () => {
    for (const url of [null, "", "https://elsewhere.invalid/", "//elsewhere.invalid", "/\\other", "/a/..//other", "/\t/other", "file:example"]) {
      expect(loginReturnPath(url)).toBe("/feed");
    }
  });
  it("requires the actual signed-in buyer account before leaving login", () => {
    const session = { user: { id: "buyer", email: "Buyer@example.org" } };
    expect(signedInAs(session, "buyer@example.org ")).toBe(true);
    expect(signedInAs(session, "unrelated@example.org")).toBe(false);
    expect(signedInAs({ user: { email: "buyer@example.org" } }, "buyer@example.org")).toBe(false);
    expect(signedInAs({}, "buyer@example.org")).toBe(false);
  });
});
