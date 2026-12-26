import { describe, it, expect, vi } from "vitest";
import { encode } from "next-auth/jwt";
import { NextRequest, type NextFetchEvent } from "next/server";
import middleware from "./middleware";

// Next strips the `/hub` basePath before invoking middleware, so the paths the
// middleware actually sees are basePath-relative ("/" for the bare /hub root,
// "/feed/" for /hub/feed/). We construct requests with those stripped paths.
// No session cookie is set → the unauthenticated branch returns before any JWE
// decode, so these tests need no AUTH_SECRET / jose work.
function unauth(path: string) {
  const req = new NextRequest(new URL(`http://localhost${path}`));
  return middleware(req, {} as NextFetchEvent);
}

function callbackOf(res: Response) {
  const loc = res.headers.get("location");
  if (!loc) throw new Error("expected a redirect Location header");
  const url = new URL(loc);
  // Strip the optional trailing slash (trailingSlash: true) so "/login" and
  // "/login/" compare equal — only the callbackUrl value matters for this bug.
  return { pathname: url.pathname.replace(/\/$/, "") || "/", callbackUrl: url.searchParams.get("callbackUrl") };
}

describe("middleware — unauthenticated callback preservation (#1952)", () => {
  it("preserves the basepath root as the callback instead of /feed", async () => {
    const res = await unauth("/");
    const { pathname, callbackUrl } = callbackOf(res);
    expect(pathname).toBe("/login");
    // The bug: root was pre-redirected to /feed, so the callback became /feed.
    expect(callbackUrl).toBe("/");
    expect(callbackUrl).not.toBe("/feed");
    expect(callbackUrl).not.toBe("/feed/");
  });

  it("does NOT pre-redirect an unauthenticated root request to /feed", async () => {
    const res = await unauth("/");
    // Must bounce to /login, never straight to /feed (which would drop the dest).
    expect(callbackOf(res).pathname).toBe("/login");
  });

  it("still preserves /feed for the existing feed login flow", async () => {
    const res = await unauth("/feed/");
    const { pathname, callbackUrl } = callbackOf(res);
    expect(pathname).toBe("/login");
    expect(callbackUrl).toBe("/feed/");
  });

  it("preserves an arbitrary protected route as its own callback", async () => {
    const res = await unauth("/assets/");
    expect(callbackOf(res).callbackUrl).toBe("/assets/");
  });

  // #5726 F5: the ready-manual link opens the source viewer at a file and page.
  // Without a Hub session the query was dropped, so after sign-in the viewer
  // opened with no document.
  it("keeps the source viewer's file and page through the sign-in bounce", async () => {
    const res = await unauth("/v3/source/?file=6da4f531-e67a-4fa3-96ed-c678649ab1dc&page=26");
    expect(callbackOf(res).pathname).toBe("/login");
    expect(callbackOf(res).callbackUrl).toBe("/v3/source/?file=6da4f531-e67a-4fa3-96ed-c678649ab1dc&page=26");
  });

  it("keeps the file and page when an expired session is bounced to sign-in", async () => {
    const prior = process.env.AUTH_SECRET;
    process.env.AUTH_SECRET = "test-secret-for-expired-session-branch-0123456789";
    try {
      const req = new NextRequest(new URL("http://localhost/v3/source/?file=f1&page=26"), {
        headers: { cookie: "next-auth.session-token=not-a-valid-session" },
      });
      expect(req.cookies.get("next-auth.session-token")?.value).toBe("not-a-valid-session");
      const res = await middleware(req, {} as NextFetchEvent);
      expect(callbackOf(res).pathname).toBe("/login");
      expect(callbackOf(res).callbackUrl).toBe("/v3/source/?file=f1&page=26");
    } finally {
      if (prior === undefined) delete process.env.AUTH_SECRET; else process.env.AUTH_SECRET = prior;
    }
  });

  it("never returns a two-slash path, which would read as another host", async () => {
    const req = new NextRequest(new URL("http://localhost/x"));
    Object.defineProperty(req.nextUrl, "pathname", { value: "//evil.example/x" });
    const res = await middleware(req, {} as NextFetchEvent);
    expect(callbackOf(res).callbackUrl).toBe("/");
  });
});

// The CSP header is applied to EVERY response (incl. the unauth redirect), so we
// can assert directive membership off the redirect without a session.
describe("middleware — CSP allows the cloud-picker SDKs (#1902)", () => {
  function directive(res: Response, name: string): string {
    const csp = res.headers.get("content-security-policy") ?? "";
    return csp.split(";").map((d) => d.trim()).find((d) => d.startsWith(name + " ")) ?? "";
  }

  it("allows Dropbox dropins.js (script-src) so window.Dropbox is defined", async () => {
    const res = await unauth("/knowledge/manuals/");
    expect(directive(res, "script-src")).toContain("https://www.dropbox.com");
  });

  it("allows Dropbox XHR + Chooser iframe (connect-src + frame-src)", async () => {
    const res = await unauth("/knowledge/manuals/");
    expect(directive(res, "connect-src")).toContain("https://www.dropbox.com");
    expect(directive(res, "frame-src")).toContain("https://www.dropbox.com");
  });

  it("still allows the Google Picker SDK (apis.google.com) in script-src", async () => {
    const res = await unauth("/knowledge/manuals/");
    expect(directive(res, "script-src")).toContain("https://apis.google.com");
  });
});

describe("equipment-browser session HTTP contract", () => {
  it("returns private JSON for each equipment endpoint with or without the trailing slash", async () => {
    for (const endpoint of ["children", "search", "resolve"]) {
      for (const suffix of ["", "/"]) {
        const response = await unauth(`/api/equipment-browser/${endpoint}${suffix}`);
        expect(response.status).toBe(401);
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        expect(response.headers.get("location")).toBeNull();
        expect(await response.json()).toEqual({ error: "Unauthorized" });
      }
    }
    expect((await unauth("/api/equipment-browser/children-extra")).headers.get("cache-control")).toBeNull();
  });

  it("defers equipment entitlement to the route while preserving adjacent redirects", async () => {
    const secret = "equipment-browser-local-middleware-test";
    vi.stubEnv("AUTH_SECRET", secret);
    try {
      for (const [status, trialExpiresAt, redirect] of [
        ["expired", null, "/upgrade"],
        ["pending", null, "/pending-approval"],
        ["trial", "2000-01-01T00:00:00.000Z", "/upgrade"],
      ] as const) {
        const cookie = await encode({secret,token:{status,trialExpiresAt}});
        const send = (path: string) => middleware(new NextRequest(`http://localhost${path}`, {
          headers:{cookie:`next-auth.session-token=${cookie}`},
        }), {} as NextFetchEvent);
        const response = await send("/api/equipment-browser/resolve/");
        expect(response.headers.get("x-middleware-next")).toBe("1");
        expect(response.headers.get("location")).toBeNull();
        expect(response.headers.get("content-security-policy")).toBeTruthy();
        expect(callbackOf(await send("/assets/")).pathname).toBe(redirect);
        expect(callbackOf(await send("/api/equipment-browser/resolve-extra")).pathname).toBe(redirect);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("falls back to NEXTAUTH_SECRET when AUTH_SECRET is empty string (matches auth.ts/session.ts)", async () => {
    const fallbackSecret = "fallback-nextauth-secret-empty-auth-secret-regression";
    vi.stubEnv("AUTH_SECRET", "");
    vi.stubEnv("NEXTAUTH_SECRET", fallbackSecret);
    try {
      const cookie = await encode({
        secret: fallbackSecret,
        token: { uid: "u-1", tid: "00000000-0000-4000-8000-000000000001", status: "active" },
      });
      const response = await middleware(
        new NextRequest("http://localhost/assets/", {
          headers: { cookie: `next-auth.session-token=${cookie}` },
        }),
        {} as NextFetchEvent,
      );
      expect(response.headers.get("x-middleware-next")).toBe("1");
      expect(response.headers.get("location")).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
