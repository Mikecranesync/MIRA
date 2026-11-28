import { NextResponse } from "next/server";
import { sessionOr401 } from "@/lib/session";
import { admitDelivery, oemSourceBytes, oemViewerEnabled, type DeliverySlot } from "@/capabilities/oem-source-bytes";

export const dynamic = "force-dynamic";
// Node runtime: the stored-copy lookup hashes the URL with node:crypto.
export const runtime = "nodejs";

/**
 * GET /api/oem-sources/{entryId}/ — #6119. The stored copy of the public
 * manufacturer manual behind one shared knowledge_entries row (the edition the OEM
 * crawler indexed), so the cited-page viewer can draw the cited page on Android.
 * The id is the only input: the URL is resolved on the server from a non-private
 * row, and the Hub never fetches anything. A caller's own uploads are not served here (/api/namespace/files/).
 */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!process.env.NEON_DATABASE_URL) {
    return NextResponse.json({ error: "DB not configured" }, { status: 503 });
  }
  // A delivery slot first, before the session lookup touches the pool (#6119 R5 F23): at most two
  // manual requests can wait on the database at once, whatever stalls, so the rest of the Hub
  // keeps its connections. Past that the viewer offers the vendor link.
  const slot = admitDelivery();
  if (!slot) return busy();
  let handedOver = false;
  try {
    const ctx = await sessionOr401();
    if (ctx instanceof NextResponse) return ctx;
    // Default off (MIRA_OEM_VIEWER): until migration 119 is applied the cache table does not exist.
    if (!oemViewerEnabled()) return NextResponse.json({ error: "oem_viewer_disabled" }, { status: 404 });
    const { id } = await params;
    handedOver = true;
    return await deliver(id, slot);
  } finally {
    if (!handedOver) slot.release();
  }
}

function busy() {
  return NextResponse.json({ error: "busy" }, { status: 503, headers: { "Retry-After": "5" } });
}

async function deliver(id: string, slot: DeliverySlot) {
  try {
    const result = await oemSourceBytes(id, undefined, slot);
    if (result.kind === "not_found") return NextResponse.json({ error: "source not found" }, { status: 404 });
    // No stored copy yet: the viewer offers the vendor's own link instead.
    if (result.kind === "not_stored") return NextResponse.json({ error: "not_stored" }, { status: 404 });
    // Too many manuals being delivered at once (memory bound, #6119 R2 F3): the viewer offers the vendor link.
    if (result.kind === "busy") return busy();
    const safeFilename = encodeURIComponent(result.filename).replace(/%20/g, " ");
    return new Response(result.stream, {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Length": String(result.byteLength),
        "Content-Disposition": `inline; filename="${safeFilename}"`,
        "Cache-Control": "private, max-age=3600",
        "X-Content-Type-Options": "nosniff",
        // When the crawler read this edition in; the viewer labels the page with it (#6119).
        "X-Source-Read-In-At": result.readInAt,
      },
    });
  } catch (err) {
    console.error("[api/oem-sources/:id GET]", err instanceof Error ? err.message : "error");
    return NextResponse.json({ error: "source_unavailable" }, { status: 502 });
  }
}
