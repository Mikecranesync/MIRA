import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@/lib/auth/session", async () => {
  const actual = await vi.importActual<typeof import("@/lib/auth/session")>(
    "@/lib/auth/session",
  );
  return {
    ...actual,
    requireSession: vi.fn(),
  };
});

import { GET, POST, PUT, DELETE, PATCH } from "../route";
import { requireSession, HttpAuthError } from "@/lib/auth/session";
import { createHash } from "node:crypto";

const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;

beforeEach(() => {
  vi.resetAllMocks();
  process.env = {
    ...originalEnv,
    MIRA_VOICE_INTERNAL_URL: "http://stg-mira-voice:8080",
    MIRA_VOICE_INTERNAL_SECRET: "test-internal-secret-32bytes",
  };
  globalThis.fetch = vi.fn();
});

afterEach(() => {
  process.env = { ...originalEnv };
  globalThis.fetch = originalFetch;
});

const verifiedSession = {
  userId: "user-123",
  tenantId: "11111111-2222-3333-4444-555555555555",
  role: "technician" as const,
  exp: Math.floor(Date.now() / 1000) + 3600,
};

describe("/api/voice/[...path] proxy", () => {
  it("returns 401 when unauthenticated and never contacts upstream", async () => {
    vi.mocked(requireSession).mockRejectedValue(
      new HttpAuthError(401, "unauthorized"),
    );

    const req = new Request("https://app-staging.factorylm.com/api/voice/settings");
    const res = await GET(req, { params: Promise.resolve({ path: ["settings"] }) });

    expect(res.status).toBe(401);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("returns 503 VOICE_UPSTREAM_UNCONFIGURED when MIRA_VOICE_INTERNAL_URL is unset", async () => {
    delete process.env.MIRA_VOICE_INTERNAL_URL;
    vi.mocked(requireSession).mockResolvedValue(verifiedSession);

    const req = new Request("https://app-staging.factorylm.com/api/voice/settings");
    const res = await GET(req, { params: Promise.resolve({ path: ["settings"] }) });

    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ detail: "VOICE_UPSTREAM_UNCONFIGURED" });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it.each([
    [["admin", "secret"]],
    [["sessions", "sess-1", "unknown"]],
    [["jobs", "..", "settings"]],
    [["jobs", "%2e%2e", "preview"]],
    [["jobs", "job-1/../../etc/passwd", "preview"]],
    [["settings", "extra"]],
    [[]],
    [[".."]],
  ])("returns 404 for disallowed or traversal path %j without contacting upstream", async (segments) => {
    vi.mocked(requireSession).mockResolvedValue(verifiedSession);

    const req = new Request("https://app-staging.factorylm.com/api/voice/blocked");
    const res = await GET(req, { params: Promise.resolve({ path: segments }) });

    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("allows every contract-listed /api/voice/* subpath and targets exact upstream path", async () => {
    vi.mocked(requireSession).mockResolvedValue(verifiedSession);
    vi.mocked(globalThis.fetch).mockImplementation(async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const allowedPaths: string[][] = [
      ["settings"],
      ["devices", "enroll"],
      ["sessions"],
      ["sessions", "sess-1"],
      ["sessions", "sess-1", "end"],
      ["sessions", "sess-1", "ticket"],
      ["attempts", "cancel"],
      ["jobs"],
      ["jobs", "job-1"],
      ["jobs", "job-1", "escalate-hold"],
      ["jobs", "job-1", "external-latch", "clear"],
      ["jobs", "job-1", "lease", "reserve"],
      ["jobs", "job-1", "lease", "release"],
      ["jobs", "job-1", "operations"],
      ["jobs", "job-1", "spoken-correction"],
      ["jobs", "job-1", "correction-fence", "clear"],
      ["jobs", "job-1", "attachments"],
      ["jobs", "job-1", "passdown-draft", "confirm"],
      ["jobs", "job-1", "passdown-draft", "correct-model"],
      ["jobs", "job-1", "stop-playback"],
      ["jobs", "job-1", "preview"],
      ["jobs", "job-1", "share-shift"],
      ["jobs", "job-1", "approve-management-report"],
      ["jobs", "job-1", "revoke"],
      ["recovery", "reconcile"],
    ];

    for (const segments of allowedPaths) {
      vi.mocked(globalThis.fetch).mockClear();
      const joined = segments.join("/");
      const req = new Request(`https://app-staging.factorylm.com/api/voice/${joined}`);
      const res = await GET(req, { params: Promise.resolve({ path: segments }) });
      expect(res.status, `expected 200 for ${joined}`).toBe(200);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      const [calledUrl] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(calledUrl).toBe(`http://stg-mira-voice:8080/api/voice/${joined}`);
    }
  });

  it("INT-01: forwards signed POST requests for passdown-draft confirm, correct-model, and stop-playback while blocking unknown passdown subpaths", async () => {
    vi.mocked(requireSession).mockResolvedValue(verifiedSession);
    vi.mocked(globalThis.fetch).mockImplementation(async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const criticalCases: Array<{ segments: string[]; body: string }> = [
      {
        segments: ["jobs", "job-gs10", "passdown-draft", "confirm"],
        body: JSON.stringify({ draft_id: "draft_1", draft_revision: 1, draft_digest: "a".repeat(64) }),
      },
      {
        segments: ["jobs", "job-gs10", "passdown-draft", "correct-model"],
        body: JSON.stringify({ model: "GS20", context_note: "corrected nameplate" }),
      },
      {
        segments: ["jobs", "job-gs10", "stop-playback"],
        body: JSON.stringify({ reason: "technician_stop" }),
      },
    ];

    for (const { segments, body } of criticalCases) {
      vi.mocked(globalThis.fetch).mockClear();
      const joined = segments.join("/");
      const req = new Request(`https://app-staging.factorylm.com/api/voice/${joined}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-mira-device-id": "dev-pixel-9",
          "x-mira-device-nonce": "nonce-int01",
          "x-mira-device-signature": "sig-int01",
          "idempotency-key": `idem-${segments[segments.length - 1]}`,
        },
        body,
      });
      const res = await POST(req, { params: Promise.resolve({ path: segments }) });
      expect(res.status, `expected 200 for POST ${joined}`).toBe(200);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      const [calledUrl, init] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(calledUrl).toBe(`http://stg-mira-voice:8080/api/voice/${joined}`);
      expect(init?.method).toBe("POST");
      const fwdHeaders = new Headers(init?.headers);
      expect(fwdHeaders.get("x-mira-device-signature")).toBe("sig-int01");
      expect(fwdHeaders.get("x-mira-hub-secret")).toBe("test-internal-secret-32bytes");
      expect(new TextDecoder().decode(new Uint8Array(init?.body as ArrayBuffer))).toBe(body);
    }

    vi.mocked(globalThis.fetch).mockClear();
    const blockedReq = new Request(
      "https://app-staging.factorylm.com/api/voice/jobs/job-gs10/passdown-draft/delete",
      { method: "POST", body: "{}" },
    );
    const blockedRes = await POST(blockedReq, {
      params: Promise.resolve({ path: ["jobs", "job-gs10", "passdown-draft", "delete"] }),
    });
    expect(blockedRes.status).toBe(404);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("strips spoofed client identity headers, injects verified session + hub secret, and forwards device headers + exact raw body bytes", async () => {
    vi.mocked(requireSession).mockResolvedValue(verifiedSession);
    vi.mocked(globalThis.fetch).mockResolvedValue(
      new Response(JSON.stringify({ session_id: "sess-42" }), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );

    // Non-canonical JSON whitespace so any parse/re-stringify would break the SHA-256 body hash.
    const rawBodyString = '{  "job_id" : "job-7" ,  "capability_version" : 1  }\n';
    const expectedRawBytes = new TextEncoder().encode(rawBodyString);
    const expectedSha256 = createHash("sha256").update(expectedRawBytes).digest("hex");

    const req = new Request("https://app-staging.factorylm.com/api/voice/sessions", {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        "x-mira-tenant-id": "evil-tenant",
        "x-mira-user-id": "evil-user",
        "x-mira-roles": "admin,supervisor",
        "x-mira-entitled": "false",
        "x-mira-site-id": "evil-site",
        "x-mira-hub-secret": "forged-secret",
        "x-mira-device-id": "dev-pixel-9a",
        "x-mira-device-nonce": "nonce-abc-123",
        "x-mira-device-signature": "deadbeefsig",
        "if-match": '"etag-v1"',
        "idempotency-key": "idem-key-1",
        cookie: "__Secure-next-auth.session-token=secret-cookie",
      },
      body: expectedRawBytes,
    });

    const res = await POST(req, { params: Promise.resolve({ path: ["sessions"] }) });
    expect(res.status).toBe(201);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);

    const [calledUrl, init] = vi.mocked(globalThis.fetch).mock.calls[0];
    expect(calledUrl).toBe("http://stg-mira-voice:8080/api/voice/sessions");
    expect(init?.method).toBe("POST");

    const forwardedHeaders = new Headers(init?.headers);
    // Verified session headers override spoofed values
    expect(forwardedHeaders.get("x-mira-tenant-id")).toBe(verifiedSession.tenantId);
    expect(forwardedHeaders.get("x-mira-user-id")).toBe(verifiedSession.userId);
    expect(forwardedHeaders.get("x-mira-roles")).toBe("technician");
    expect(forwardedHeaders.get("x-mira-entitled")).toBe("true");
    expect(forwardedHeaders.get("x-mira-site-id")).toBe("site-default");
    expect(forwardedHeaders.get("x-mira-hub-secret")).toBe("test-internal-secret-32bytes");
    // Allowed client headers forwarded
    expect(forwardedHeaders.get("x-mira-device-id")).toBe("dev-pixel-9a");
    expect(forwardedHeaders.get("x-mira-device-nonce")).toBe("nonce-abc-123");
    expect(forwardedHeaders.get("x-mira-device-signature")).toBe("deadbeefsig");
    expect(forwardedHeaders.get("if-match")).toBe('"etag-v1"');
    expect(forwardedHeaders.get("idempotency-key")).toBe("idem-key-1");
    expect(forwardedHeaders.get("content-type")).toBe("application/json; charset=utf-8");
    // Session cookie is never leaked to upstream voice service
    expect(forwardedHeaders.get("cookie")).toBeNull();

    // Exact raw body bytes preserved bit-for-bit
    const sentBytes = new Uint8Array(init?.body as ArrayBuffer);
    expect(Buffer.from(sentBytes)).toEqual(Buffer.from(expectedRawBytes));
    expect(createHash("sha256").update(sentBytes).digest("hex")).toBe(expectedSha256);
  });

  it("supports PUT, DELETE, and PATCH methods with verified headers", async () => {
    vi.mocked(requireSession).mockResolvedValue({ ...verifiedSession, role: "admin" });
    vi.mocked(globalThis.fetch).mockImplementation(async () =>
      new Response(JSON.stringify({ updated: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const methods = [
      ["PUT", PUT],
      ["DELETE", DELETE],
      ["PATCH", PATCH],
    ] as const;

    for (const [method, fn] of methods) {
      vi.mocked(globalThis.fetch).mockClear();
      const body = method === "DELETE" ? undefined : JSON.stringify({ mode: "in_app" });
      const req = new Request("https://app-staging.factorylm.com/api/voice/settings", {
        method,
        headers: body ? { "content-type": "application/json" } : undefined,
        body,
      });
      const res = await fn(req, { params: Promise.resolve({ path: ["settings"] }) });
      expect(res.status).toBe(200);
      const [, init] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(init?.method).toBe(method);
      expect(new Headers(init?.headers).get("x-mira-roles")).toBe("admin");
    }
  });

  it("rejects request body exceeding 8 MiB with 413 (via content-length or actual bytes) without calling upstream", async () => {
    vi.mocked(requireSession).mockResolvedValue(verifiedSession);

    const overLimitHeaderReq = new Request(
      "https://app-staging.factorylm.com/api/voice/jobs/job-9/attachments",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(8 * 1024 * 1024 + 1),
        },
        body: "{}",
      },
    );
    const res1 = await POST(overLimitHeaderReq, {
      params: Promise.resolve({ path: ["jobs", "job-9", "attachments"] }),
    });
    expect(res1.status).toBe(413);
    expect(res1.headers.get("cache-control")).toBe("no-store");
    expect(globalThis.fetch).not.toHaveBeenCalled();

    const oversizedBytes = new Uint8Array(8 * 1024 * 1024 + 1);
    const overLimitBodyReq = new Request(
      "https://app-staging.factorylm.com/api/voice/jobs/job-9/attachments",
      {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: oversizedBytes,
      },
    );
    const res2 = await POST(overLimitBodyReq, {
      params: Promise.resolve({ path: ["jobs", "job-9", "attachments"] }),
    });
    expect(res2.status).toBe(413);
    expect(res2.headers.get("cache-control")).toBe("no-store");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("forwards binary/multipart attachment payloads up to 8 MiB untouched", async () => {
    vi.mocked(requireSession).mockResolvedValue(verifiedSession);
    vi.mocked(globalThis.fetch).mockResolvedValue(
      new Response(JSON.stringify({ attachment_id: "att-1" }), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );

    const payload = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
    const req = new Request(
      "https://app-staging.factorylm.com/api/voice/jobs/job-9/attachments",
      {
        method: "POST",
        headers: { "content-type": "image/jpeg" },
        body: payload,
      },
    );
    const res = await POST(req, {
      params: Promise.resolve({ path: ["jobs", "job-9", "attachments"] }),
    });

    expect(res.status).toBe(201);
    const [, init] = vi.mocked(globalThis.fetch).mock.calls[0];
    expect(new Headers(init?.headers).get("content-type")).toBe("image/jpeg");
    expect(Buffer.from(new Uint8Array(init?.body as ArrayBuffer))).toEqual(Buffer.from(payload));
  });

  it.each([200, 201, 400, 403, 404, 409])(
    "passes through upstream status %i, JSON body, ETag, and forces Cache-Control: no-store",
    async (status) => {
      vi.mocked(requireSession).mockResolvedValue(verifiedSession);
      const upstreamPayload = { detail: `STATUS_${status}`, ok: status < 400 };
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify(upstreamPayload), {
          status,
          headers: {
            "content-type": "application/json",
            "cache-control": "public, max-age=300",
            etag: '"v42"',
          },
        }),
      );

      const req = new Request("https://app-staging.factorylm.com/api/voice/settings");
      const res = await GET(req, { params: Promise.resolve({ path: ["settings"] }) });

      expect(res.status).toBe(status);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("etag")).toBe('"v42"');
      expect(await res.json()).toEqual(upstreamPayload);
    },
  );

  it("maps upstream network failure and timeout errors to 503 with Cache-Control: no-store", async () => {
    vi.mocked(requireSession).mockResolvedValue(verifiedSession);

    vi.mocked(globalThis.fetch).mockRejectedValueOnce(new TypeError("fetch failed: ECONNREFUSED"));
    const req1 = new Request("https://app-staging.factorylm.com/api/voice/settings");
    const res1 = await GET(req1, { params: Promise.resolve({ path: ["settings"] }) });
    expect(res1.status).toBe(503);
    expect(res1.headers.get("cache-control")).toBe("no-store");
    expect(await res1.json()).toEqual({ detail: "VOICE_UPSTREAM_UNAVAILABLE" });

    const timeoutErr = Object.assign(new Error("The operation was aborted due to timeout"), {
      name: "TimeoutError",
    });
    vi.mocked(globalThis.fetch).mockRejectedValueOnce(timeoutErr);
    const req2 = new Request("https://app-staging.factorylm.com/api/voice/settings");
    const res2 = await GET(req2, { params: Promise.resolve({ path: ["settings"] }) });
    expect(res2.status).toBe(503);
    expect(res2.headers.get("cache-control")).toBe("no-store");
    expect(await res2.json()).toEqual({ detail: "VOICE_UPSTREAM_UNAVAILABLE" });
  });
});
