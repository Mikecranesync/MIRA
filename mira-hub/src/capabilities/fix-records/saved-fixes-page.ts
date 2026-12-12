// Decode the fixes API for Hub and the native client.
import type { FixCitedPage, FixDraftCorrection, FixEvidence, FixVerificationStatus } from "./evidence";

/** What the list shows for one saved fix / shift passdown. */
export interface SavedFix {
  id: string;
  symptom: string;
  faultCode: string | null;
  fix: string;
  createdAt: string;
  evidence?: FixEvidence;
  verificationStatus?: FixVerificationStatus;
  verificationNote?: string | null;
  draftCorrections?: FixDraftCorrection[];
}

export interface SavedFixesPage {
  fixes: SavedFix[];
  /** Id to ask the next page with, or null when everything is shown. */
  nextCursor: string | null;
  /** true: bound to a confirmed machine. null: no machine picked. false: picked, not confirmed. */
  assetConfirmed: boolean | null;
  /** Confirmed machine entity id this page belongs to (null when unbound/unconfirmed; omitted on older servers). */
  assetEntityId?: string | null;
}

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);

function parseCitedPages(raw: unknown): FixCitedPage[] {
  if (!Array.isArray(raw)) return [];
  const out: FixCitedPage[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const fileId = text(o.fileId);
    const page = typeof o.page === "number" && Number.isInteger(o.page) && o.page >= 1 ? o.page : 0;
    if (!fileId || page < 1) continue;
    out.push({
      fileId,
      page,
      docId: text(o.docId),
      filename: text(o.filename),
      printedLabel: text(o.printedLabel),
      openedAt: text(o.openedAt),
      provenance: "page_opened",
    });
  }
  return out;
}

export function parseFix(raw: unknown): SavedFix | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = text(r.id);
  const symptom = text(r.symptom);
  const fix = text(r.fix);
  if (!id || !symptom || !fix) return null;
  const out: SavedFix = { id, symptom, faultCode: text(r.faultCode), fix, createdAt: text(r.createdAt) ?? "" };
  if (r.evidence && typeof r.evidence === "object" && !Array.isArray(r.evidence)) {
    const ev = r.evidence as Record<string, unknown>;
    const citedPages = parseCitedPages(ev.citedPages);
    const photoFileIds = Array.isArray(ev.photoFileIds)
      ? ev.photoFileIds.map(text).filter((p): p is string => p !== null)
      : [];
    if (citedPages.length > 0 || photoFileIds.length > 0) {
      out.evidence = { citedPages, photoFileIds };
    }
  }
  if (
    r.verificationStatus === "unverified" ||
    r.verificationStatus === "pending_verification" ||
    r.verificationStatus === "verified"
  ) {
    out.verificationStatus = r.verificationStatus;
  }
  const vNote = text(r.verificationNote);
  if (vNote) out.verificationNote = vNote;
  if (Array.isArray(r.draftCorrections) && r.draftCorrections.length > 0) {
    out.draftCorrections = r.draftCorrections as FixDraftCorrection[];
  }
  return out;
}

/** A fixes page from the route's JSON, or null when the body is not one. */
export function parseFixesPage(body: unknown): SavedFixesPage | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  if (!Array.isArray(b.fixes)) return null;
  const fixes = b.fixes.map(parseFix).filter((f): f is SavedFix => f !== null);
  const assetConfirmed = b.assetConfirmed === true ? true : b.assetConfirmed === false ? false : null;
  const hasAssetEntityId = "assetEntityId" in b;
  return {
    fixes,
    nextCursor: text(b.nextCursor),
    assetConfirmed,
    ...(hasAssetEntityId ? { assetEntityId: text(b.assetEntityId) } : {}),
  };
}

/** The next page after what is shown; a record already shown is not added again. */
export function mergeFixPages(shown: SavedFix[], next: SavedFix[]): SavedFix[] {
  const seen = new Set(shown.map((f) => f.id));
  return [...shown, ...next.filter((f) => !seen.has(f.id))];
}
