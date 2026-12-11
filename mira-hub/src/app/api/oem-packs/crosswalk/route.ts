import { NextResponse } from "next/server";
import { sessionOr401 } from "@/lib/session";
import { withTenantContext } from "@/lib/tenant-context";

const CONCEPT_ID = /^(?:fault|param):[a-z0-9][a-z0-9_-]{0,79}$/;
const RESPONSE_HEADERS = { "Cache-Control": "private, no-store" };

interface CrosswalkEntry {
  conceptId: string;
  conceptLabel: string;
  kind: "fault" | "parameter";
  docId: string;
  manufacturer: string;
  series: string;
  code: string;
  title: string;
  pageRef: string;
  pdfSha256: string;
  provenanceTier: string;
  trustTier: string;
}

export async function GET(request: Request) {
  const session = await sessionOr401({ requireCurrentUser: true });
  if (session instanceof NextResponse) return session;

  const { searchParams } = new URL(request.url);
  const conceptId = (searchParams.get("concept") ?? "").trim().toLowerCase();
  const targetSeries = searchParams.get("target_series")?.trim() || null;
  if (!CONCEPT_ID.test(conceptId) || (targetSeries && targetSeries.length > 160)) {
    return NextResponse.json({ error: "Invalid concept or target_series" }, { status: 400 });
  }

  try {
    const entries = await withTenantContext(
      session.tenantId,
      async (db) => {
        const result = await db.query<CrosswalkEntry>(
          `
            SELECT m.concept_id AS "conceptId", c.label AS "conceptLabel", c.kind,
                   m.doc_id AS "docId", p.manufacturer, m.series, m.code, m.title,
                   m.page_ref AS "pageRef", p.pdf_sha256 AS "pdfSha256",
                   m.provenance_tier AS "provenanceTier",
                   p.trust_tier AS "trustTier"
            FROM oem_concept_mappings m
            JOIN oem_canonical_concepts c ON c.concept_id = m.concept_id
            JOIN oem_pack_items i ON i.id = m.item_id AND i.doc_id = m.doc_id AND i.kind = c.kind
            JOIN oem_pack_manifests p ON p.doc_id = m.doc_id
            WHERE m.concept_id = $1
              AND c.kind IN ('fault', 'parameter')
              AND ($2::text IS NULL OR lower(m.series) = lower($2))
              AND btrim(m.code) <> ''
              AND btrim(m.page_ref) <> ''
              AND p.pdf_sha256 ~ '^[0-9A-Fa-f]{64}$'
              AND lower(m.provenance_tier) IN ('manual_cited', 'verified', 'colab_verified', 'approved', 'human_approved')
              AND lower(p.trust_tier) IN ('shipped_mira_pack', 'verified', 'colab_verified', 'approved', 'human_approved')
            ORDER BY p.manufacturer, m.series, m.code, m.id
            LIMIT 25
          `,
          [conceptId, targetSeries],
        );
        return result.rows;
      },
      { readOnly: true, signal: request.signal },
    );
    return NextResponse.json({ conceptId, entries, catalogAvailable: true }, { headers: RESPONSE_HEADERS });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "42P01") {
      return NextResponse.json(
        { conceptId, entries: [], catalogAvailable: false },
        { headers: RESPONSE_HEADERS },
      );
    }
    return NextResponse.json({ error: "OEM catalog unavailable" }, { status: 503 });
  }
}
