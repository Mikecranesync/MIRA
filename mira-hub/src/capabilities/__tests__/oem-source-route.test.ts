// #6119: GET /api/oem-sources/[id] — session first, then the capability's answer
// mapped to a status. The stored-copy reader itself is oem-source-bytes.test.ts.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextResponse } from "next/server";

vi.mock("@/lib/session", () => ({ sessionOr401: vi.fn() }));
// The real slot counter (admitDelivery / deliveriesInFlight); only the reader and the flag are stubbed.
vi.mock("@/capabilities/oem-source-bytes", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/capabilities/oem-source-bytes")>()),
  oemSourceBytes: vi.fn(),
  oemViewerEnabled: vi.fn(),
}));

import { GET } from "@/app/api/oem-sources/[id]/route";
import { sessionOr401 } from "@/lib/session";
import { admitDelivery, deliveriesInFlight, oemSourceBytes, oemViewerEnabled, type DeliverySlot } from "@/capabilities/oem-source-bytes";

const ID = "6119beef-0000-4000-8000-000000000001";
const session = { userId: "u_1", tenantId: "6119beef-0000-4000-8000-0000000000aa", email: "x@y", status: "trial", trialExpiresAt: null };
const req = () => new Request(`https://hub.test/api/oem-sources/${ID}/`);
const params = (id: string) => ({ params: Promise.resolve({ id }) });

// The stubbed reader never ends a stream, so give back any slot the route handed it.
afterEach(() => {
  for (const call of vi.mocked(oemSourceBytes).mock.calls) (call[2] as DeliverySlot | undefined)?.release();
  expect(deliveriesInFlight()).toBe(0);
});

beforeEach(() => {
  vi.resetAllMocks();
  process.env.NEON_DATABASE_URL = "postgres://test-only-not-used";
  vi.mocked(oemViewerEnabled).mockReturnValue(true);
});

describe("GET /api/oem-sources/[id]", () => {
  it("401 without a session, and the capability is never asked", async () => {
    vi.mocked(sessionOr401).mockResolvedValue(NextResponse.json({ error: "unauthorized" }, { status: 401 }));
    const res = await GET(req(), params(ID));
    expect(res.status).toBe(401);
    expect(oemSourceBytes).not.toHaveBeenCalled();
  });

  it("404 oem_viewer_disabled while the flag is off, signed in, and the capability is never asked", async () => {
    vi.mocked(sessionOr401).mockResolvedValue(session as never);
    vi.mocked(oemViewerEnabled).mockReturnValue(false);
    const res = await GET(req(), params(ID));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "oem_viewer_disabled" });
    expect(oemSourceBytes).not.toHaveBeenCalled();
  });

  it("control — flag off still answers 401 to a caller with no session", async () => {
    vi.mocked(oemViewerEnabled).mockReturnValue(false);
    vi.mocked(sessionOr401).mockResolvedValue(NextResponse.json({ error: "unauthorized" }, { status: 401 }));
    expect((await GET(req(), params(ID))).status).toBe(401);
  });

  it("200 inline PDF with the safe headers", async () => {
    vi.mocked(sessionOr401).mockResolvedValue(session as never);
    vi.mocked(oemSourceBytes).mockResolvedValue({ kind: "ok", stream: new Blob([Buffer.from("%PDF-1.7")]).stream(), byteLength: 8, filename: "g120 list.pdf", readInAt: "2026-11-20T08:00:00.000Z" });
    const res = await GET(req(), params(ID));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/pdf");
    expect(res.headers.get("Content-Disposition")).toBe('inline; filename="g120 list.pdf"');
    expect(res.headers.get("Cache-Control")).toBe("private, max-age=3600");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("X-Source-Read-In-At")).toBe("2026-11-20T08:00:00.000Z");
    expect(res.headers.get("Content-Length")).toBe("8");
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe("%PDF-1.7");
    expect(oemSourceBytes).toHaveBeenCalledWith(ID, undefined, expect.objectContaining({ release: expect.any(Function) }));
  });

  it("404 when the id names no shared manual", async () => {
    vi.mocked(sessionOr401).mockResolvedValue(session as never);
    vi.mocked(oemSourceBytes).mockResolvedValue({ kind: "not_found" });
    expect((await GET(req(), params("nope"))).status).toBe(404);
  });

  it("404 not_stored when the manual has no stored copy yet (the viewer falls back to the vendor link)", async () => {
    vi.mocked(sessionOr401).mockResolvedValue(session as never);
    vi.mocked(oemSourceBytes).mockResolvedValue({ kind: "not_stored" });
    const res = await GET(req(), params(ID));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_stored" });
  });

  it("503 busy with Retry-After when too many manuals are being delivered (#6119 R2 F3)", async () => {
    vi.mocked(sessionOr401).mockResolvedValue(session as never);
    vi.mocked(oemSourceBytes).mockResolvedValue({ kind: "busy" });
    const res = await GET(req(), params(ID));
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("5");
    expect(await res.json()).toEqual({ error: "busy" });
  });

  it("502 source_unavailable when the lookup throws", async () => {
    vi.mocked(sessionOr401).mockResolvedValue(session as never);
    vi.mocked(oemSourceBytes).mockRejectedValue(new Error("db down"));
    const res = await GET(req(), params(ID));
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "source_unavailable" });
  });

  // R5 F23: the slot is taken before the session lookup, so a stall on the session's tables can
  // hold at most two of the pool's connections through this route.
  it("R5 F23: with every slot held the route answers busy and never looks up the session", async () => {
    const held = [admitDelivery(), admitDelivery()];
    try {
      expect(held.every(Boolean)).toBe(true); // precondition: both slots are held
      const res = await GET(req(), params(ID));
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "busy" });
      expect(sessionOr401).not.toHaveBeenCalled();
    } finally {
      for (const h of held) h?.release();
    }
  });
  it("R5 F23: the session lookup runs while a slot is held, and the slot goes to the reader", async () => {
    vi.mocked(sessionOr401).mockImplementation(async () => {
      expect(deliveriesInFlight()).toBe(1);
      return session as never;
    });
    vi.mocked(oemSourceBytes).mockResolvedValue({ kind: "not_stored" });
    await GET(req(), params(ID));
    expect(sessionOr401).toHaveBeenCalledTimes(1);
  });
  it("R5 F23: a 401, the flag off and a failed session lookup all give the slot back", async () => {
    vi.mocked(sessionOr401).mockResolvedValue(NextResponse.json({ error: "unauthorized" }, { status: 401 }));
    expect((await GET(req(), params(ID))).status).toBe(401);
    expect(deliveriesInFlight()).toBe(0);
    vi.mocked(sessionOr401).mockResolvedValue(session as never);
    vi.mocked(oemViewerEnabled).mockReturnValue(false);
    expect((await GET(req(), params(ID))).status).toBe(404);
    expect(deliveriesInFlight()).toBe(0);
    vi.mocked(sessionOr401).mockRejectedValue(new Error("Connection terminated due to connection timeout"));
    await expect(GET(req(), params(ID))).rejects.toThrow(/timeout/);
    expect(deliveriesInFlight()).toBe(0);
  });
});
