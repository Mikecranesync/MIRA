// Vitest coverage for POST /api/equipment-notebooks/[id]/nameplate/confirm.
//
// Invariants under test:
//   - The confirmed nameplate becomes a citable source (user_confirmed, photo).
//   - The parent notebook's identity is NEVER patched from a component nameplate.
//   - A discovered manual is attached DISABLED as a candidate; only chunk-level
//     evidence from THAT document promotes it to verified + enabled.
//   - A scanned PDF is stored and viewable but never becomes a chat source.
//   - When discovery is unavailable the response says so and nothing is invented.
//
// manual-applicability is deliberately NOT mocked — the real verdict logic is
// the thing that decides whether a source can enter chat.
//
// Run: cd mira-hub && npx vitest run "src/app/api/equipment-notebooks"

import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextResponse } from "next/server";

vi.mock("@/lib/session", () => ({ sessionOr401: vi.fn() }));
vi.mock("@/lib/tenant-context", () => ({ withTenantContext: vi.fn() }));
vi.mock("@/lib/equipment-notebooks", () => ({
  getNotebook: vi.fn(),
  listSources: vi.fn(),
  attachSource: vi.fn(),
  setSourceState: vi.fn(),
  updateNotebook: vi.fn(),
  // 085 provenance contract
  findVisibleOriginSource: vi.fn(async () => null),
  supersedePriorOriginSources: vi.fn(async () => []),
  markNameplateDocVerified: vi.fn(async () => 0),
}));
vi.mock("@/lib/workspace-files", () => ({
  getFile: vi.fn(),
  findIndexedWorkspaceFile: vi.fn(),
  parkOrReuseFile: vi.fn(),
  linkFileToUpload: vi.fn(),
  attachFileToTargets: vi.fn(),
  attachFileToTargetsTx: vi.fn(async () => ({ ok: true, links: [] })),
  claimIngest: vi.fn(),
  releaseIngestClaim: vi.fn(),
}));
vi.mock("@/lib/node-knowledge-ingest", () => {
  class NoExtractableTextError extends Error {
    constructor(filename: string) {
      super(`no extractable text in ${filename}`);
      this.name = "NoExtractableTextError";
    }
  }
  return {
    ingestTextToNode: vi.fn(),
    ingestPdfToNode: vi.fn(),
    deleteOrphanNodeIngest: vi.fn(async () => undefined),
    NoExtractableTextError,
  };
});
// Partial mock: discovery + the download allowlist are stubbed, but the
// INDEPENDENT OEM-host predicate stays REAL — it is the security gate the
// unvalidated-candidate path below turns on, so a test must not fake it.
vi.mock("@/lib/manual-discovery", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/manual-discovery")>();
  return {
    ...actual,
    discoverManual: vi.fn(),
    allowedHostsForCandidate: vi.fn(() => ["rockwellautomation.com"]),
  };
});
vi.mock("@/lib/safe-download", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/safe-download")>()),
  safeDownloadPdf: vi.fn(),
  safePdfFilename: vi.fn(() => "520-um001.pdf"),
}));
// Slice 2: the promote lib is unit- and Postgres-proven separately; here we spy
// it to prove the ROUTE never synthesizes the promoted set from `identity` and
// passes through exactly the client-submitted ids.
vi.mock("@/lib/visual-evidence-context", () => ({
  promoteVisualObservations: vi.fn(),
  correctVisualObservations: vi.fn(),
}));

import { POST } from "../confirm/route";
import { acquireManualForIdentity } from "@/capabilities/manual-acquisition";
import { reviewedManualFor } from "@/capabilities/reviewed-manual-library";
import { recordFromOutcome } from "@/capabilities/notebook-manual-acquisition";
import { MANUAL_SEARCH_LIMIT_COPY, MANUAL_SEARCH_UNAVAILABLE_COPY } from "@/capabilities/manual-search-copy";
import { sessionOr401 } from "@/lib/session";
import { withTenantContext } from "@/lib/tenant-context";
import {
  getNotebook,
  listSources,
  attachSource,
  setSourceState,
  updateNotebook,
  findVisibleOriginSource,
  markNameplateDocVerified,
  supersedePriorOriginSources,
} from "@/lib/equipment-notebooks";
import { getFile, findIndexedWorkspaceFile, parkOrReuseFile, linkFileToUpload, attachFileToTargets, claimIngest, releaseIngestClaim } from "@/lib/workspace-files";
import { ingestTextToNode, ingestPdfToNode, deleteOrphanNodeIngest, NoExtractableTextError } from "@/lib/node-knowledge-ingest";
import { discoverManual } from "@/lib/manual-discovery";
import { safeDownloadPdf } from "@/lib/safe-download";
import { promoteVisualObservations, correctVisualObservations } from "@/lib/visual-evidence-context";

const NOTEBOOK_ID = "11111111-2222-3333-4444-555555555555";
const NODE_ID = "99999999-8888-7777-6666-555555555555";
const PHOTO_FILE_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const MANUAL_FILE_ID = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";
const NAMEPLATE_DOC_ID = "cccccccc-dddd-eeee-ffff-000000000000";
const MANUAL_DOC_ID = "dddddddd-eeee-ffff-0000-111111111111";
const TENANT_ID = "tenant-aaaa-bbbb";

const session = {
  userId: "u_1",
  tenantId: TENANT_ID,
  email: "x@y",
  status: "trial",
  trialExpiresAt: null,
};

const notebook = {
  id: NOTEBOOK_ID,
  displayName: "Line 3 Case Packer",
  manufacturer: "Nobody Inc",
  model: "RIDE-1",
  nodeId: NODE_ID,
} as never;

const IDENTITY = {
  manufacturer: "Allen-Bradley",
  model: "525",
  catalogNumber: "25B-D010N104",
  serialNumber: "SN-99",
  equipmentType: "VFD",
  voltage: "480V",
  fullLoadAmps: "10.5",
  horsepower: "5",
  frequency: "60Hz",
  rpm: "1750",
};

const CANDIDATE = {
  url: "https://literature.rockwellautomation.com/idc/520-um001_-en-e.pdf",
  title: "PowerFlex 520-Series User Manual",
  host: "literature.rockwellautomation.com",
  score: 0.9,
  docType: "user_manual",
  isDirectPdf: true,
  validated: true,
};

const makeParams = (id: string) => ({ params: Promise.resolve({ id }) });

function makeReq(body: unknown, id = NOTEBOOK_ID) {
  return new Request(`https://hub.test/api/equipment-notebooks/${id}/nameplate/confirm`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }) as never;
}

const baseBody = {
  fileId: PHOTO_FILE_ID,
  identity: IDENTITY,
  rawObservation: { provider: "together-vision", rawText: ["ALLEN-BRADLEY", "POWERFLEX 525"] },
  confidence: 0.82,
};

/** Discovery that returns an auto-importable OEM PDF. */
function importableDiscovery() {
  return {
    serviceAvailable: true,
    found: true,
    candidate: CANDIDATE,
    validated: true,
    isDirectPdf: true,
    oemHost: true,
    trustedDistributorHost: false,
    reason: "validated OEM PDF",
  };
}

/**
 * #4160 S6 — the full `DiscoveryResult` shape (`importableDiscovery()` predates
 * `oemRequestUrl`/`quotaExceeded`, same pre-existing gap the S4 test above
 * works around with its own literal). Used only by new S6 tests so they add
 * no tsc error beyond this file's pre-existing baseline.
 */
function importableDiscoveryTyped() {
  return { ...importableDiscovery(), oemRequestUrl: null, quotaExceeded: false };
}

function pdfDownload() {
  return {
    ok: true as const,
    buffer: Buffer.from("%PDF-1.7 manual"),
    finalUrl: CANDIDATE.url,
    contentType: "application/pdf",
  };
}

function stubManualChunks(chunks: Array<{ content: string; page: number }>) {
  vi.mocked(withTenantContext).mockImplementation(async (_tenant, run) => run({
    query: async (sql: string, params: unknown[]) => {
      if (sql.includes("UPDATE equipment_notebook_sources")) {
        const [tenant, notebook, doc, matchState, enabledByDefault, evidence] =
          params as [string, string, string, "candidate" | "verified", boolean, string];
        const updated = await setSourceState(tenant, notebook, doc, {
          matchState, enabledByDefault, matchEvidence: JSON.parse(evidence),
        });
        return { rows: updated ? [{ match_state: matchState, enabled_by_default: enabledByDefault }] : [] };
      }
      if (sql.includes("SELECT content, source_page")) {
        return { rows: chunks.map(({ content, page }) => ({ content, source_page: page })) };
      }
      return { rows: [] };
    },
  } as never));
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.mocked(sessionOr401).mockResolvedValue(session);
  vi.mocked(getNotebook).mockResolvedValue(notebook);
  vi.mocked(findVisibleOriginSource).mockResolvedValue(null);
  vi.mocked(supersedePriorOriginSources).mockResolvedValue([]);
  vi.mocked(markNameplateDocVerified).mockResolvedValue(0);
  vi.mocked(getFile).mockResolvedValue({
    file: { id: PHOTO_FILE_ID } as never,
    links: [
      {
        id: "link-1",
        fileId: PHOTO_FILE_ID,
        targetType: "equipment_notebook",
        targetId: NOTEBOOK_ID,
        role: "photo",
        displayLabel: null,
        isPrimary: false,
        createdAt: "2026-08-13T00:00:00Z",
      },
    ],
  });
  vi.mocked(ingestTextToNode).mockResolvedValue({ uploadId: NAMEPLATE_DOC_ID, chunkCount: 1 });
  vi.mocked(attachSource).mockResolvedValue({ ok: true });
  vi.mocked(setSourceState).mockResolvedValue(true);
  vi.mocked(attachFileToTargets).mockResolvedValue({
    ok: true,
    links: [{ linkId: "link-m", targetType: "equipment_notebook", targetId: NOTEBOOK_ID }],
  });
  vi.mocked(parkOrReuseFile).mockResolvedValue({
    fileId: MANUAL_FILE_ID,
    reused: false,
    uploadId: null,
  });
  vi.mocked(ingestPdfToNode).mockResolvedValue({ uploadId: MANUAL_DOC_ID, chunkCount: 400 });
  vi.mocked(linkFileToUpload).mockResolvedValue(true);
  // Default: this request wins the atomic ingestion claim (single-writer path).
  vi.mocked(claimIngest).mockResolvedValue({ claimed: true, claimToken: "tok-1" });
  vi.mocked(releaseIngestClaim).mockResolvedValue(undefined);
  // Default chunk read: no identity evidence.
  stubManualChunks([{ content: "Some other drive", page: 1 }]);
  vi.mocked(promoteVisualObservations).mockResolvedValue({ promotedIds: [] });
  vi.mocked(correctVisualObservations).mockResolvedValue({ corrected: [], mismatched: [] });
});

describe("auth, tenancy, and request shape", () => {
  it("propagates a 401", async () => {
    vi.mocked(sessionOr401).mockResolvedValue(
      NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    );
    const res = await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
    expect(res.status).toBe(401);
  });

  it("404s a cross-tenant notebook", async () => {
    vi.mocked(getNotebook).mockResolvedValue(null);
    const res = await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
    expect(res.status).toBe(404);
    expect(ingestTextToNode).not.toHaveBeenCalled();
  });

  it("404s a fileId that is not linked to THIS notebook", async () => {
    vi.mocked(getFile).mockResolvedValue({
      file: { id: PHOTO_FILE_ID } as never,
      links: [
        {
          id: "link-x",
          fileId: PHOTO_FILE_ID,
          targetType: "equipment_notebook",
          targetId: "00000000-0000-0000-0000-000000000009",
          role: "photo",
          displayLabel: null,
          isPrimary: false,
          createdAt: "2026-08-13T00:00:00Z",
        },
      ],
    });
    const res = await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe("file_not_found");
  });

  it("400s a malformed fileId", async () => {
    const res = await POST(makeReq({ ...baseBody, fileId: "nope" }), makeParams(NOTEBOOK_ID));
    expect(res.status).toBe(400);
  });
});

describe("the confirmed nameplate becomes a citable source", () => {
  it("ingests deterministic text and attaches it as photo/user_confirmed", async () => {
    vi.mocked(discoverManual).mockResolvedValue({
      serviceAvailable: true,
      found: false,
      candidate: null,
      validated: false,
      isDirectPdf: false,
      oemHost: false,
      trustedDistributorHost: false,
      reason: "no official manual found",
    });

    const res = await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.nameplate).toMatchObject({
      docId: NAMEPLATE_DOC_ID,
      sourceRole: "photo",
      matchState: "user_confirmed",
      photoFileId: PHOTO_FILE_ID,
    });

    expect(ingestTextToNode).toHaveBeenCalledTimes(1);
    const call = vi.mocked(ingestTextToNode).mock.calls[0][0];
    expect(call.nodeId).toBe(NODE_ID);
    expect(call.mimeType).toBe("text/plain");
    const text = call.buffer.toString("utf8");
    // Raw extraction, corrected identity, confidence, canonical photo id.
    expect(text).toContain("POWERFLEX 525");
    expect(text).toContain("Catalog number: 25B-D010N104");
    expect(text).toContain("Recognition confidence: 0.82");
    expect(text).toContain(PHOTO_FILE_ID);

    expect(attachSource).toHaveBeenCalledWith(
      TENANT_ID,
      NOTEBOOK_ID,
      NAMEPLATE_DOC_ID,
      expect.objectContaining({ matchState: "user_confirmed", sourceRole: "photo" }),
    );
  });

  it("produces byte-identical text for identical input (deterministic)", async () => {
    vi.mocked(discoverManual).mockResolvedValue({
      serviceAvailable: false,
      found: false,
      candidate: null,
      validated: false,
      isDirectPdf: false,
      oemHost: false,
      trustedDistributorHost: false,
      reason: "search service unavailable",
    });
    await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
    await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
    const a = vi.mocked(ingestTextToNode).mock.calls[0][0].buffer.toString("utf8");
    const b = vi.mocked(ingestTextToNode).mock.calls[1][0].buffer.toString("utf8");
    expect(a).toBe(b);
  });

  it("NEVER patches the parent notebook's identity with the component's", async () => {
    vi.mocked(discoverManual).mockResolvedValue(importableDiscovery());
    vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
    await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
    expect(updateNotebook).not.toHaveBeenCalled();
  });
});

describe("one-tap reviewed manual", () => {
  const identity = { manufacturer: "AutomationDirect.com", model: "GS11N-20P2" };
  const sha256 = reviewedManualFor(identity)!.sha256;

  it.each([true, false])("reuses the indexed GS10 PDF and checks persisted searchability (%s)", async (searchable) => {
    vi.mocked(findIndexedWorkspaceFile).mockResolvedValue({
      fileId: MANUAL_FILE_ID, uploadId: MANUAL_DOC_ID, reused: true,
    });
    vi.mocked(listSources).mockResolvedValue([{ docId: MANUAL_DOC_ID, searchable } as never]);
    stubManualChunks([
      { content: "DURApulse GS10 Drive User Manual\nOriginal Instructions", page: 1 },
      { content: "Warnings and Trademarks", page: 3 },
      { content: "AutomationDirect GS10 Drives. Model Name: GS11N-20P2 GS11N-20P5.", page: 26 },
    ]);

    const res = await POST(makeReq({ ...baseBody, identity, reviewedManualSha256: sha256 }), makeParams(NOTEBOOK_ID));
    const body = await res.json();
    expect(body.status).toBe(searchable ? "complete" : "reviewed_manual_unavailable");
    expect(body.manual?.docId ?? null).toBe(MANUAL_DOC_ID);
    expect(findIndexedWorkspaceFile).toHaveBeenCalledWith(session.tenantId, sha256);
    expect(listSources).toHaveBeenCalledWith(session.tenantId, NOTEBOOK_ID);
    expect(discoverManual).not.toHaveBeenCalled();
    expect(safeDownloadPdf).not.toHaveBeenCalled();
    expect(ingestPdfToNode).not.toHaveBeenCalled();
  });

  it("refuses the old match after a model correction", async () => {
    const res = await POST(makeReq({
      ...baseBody,
      identity: { ...identity, model: "GS11N-20P25" },
      reviewedManualSha256: sha256,
    }), makeParams(NOTEBOOK_ID));
    expect((await res.json()).status).toBe("reviewed_manual_unavailable");
    expect(findIndexedWorkspaceFile).not.toHaveBeenCalled();
    expect(discoverManual).not.toHaveBeenCalled();
    expect(safeDownloadPdf).not.toHaveBeenCalled();
  });

  it("F3: preserves retained manual reference, candidate, and completeness reason when indexed text is incomplete", async () => {
    vi.mocked(findIndexedWorkspaceFile).mockResolvedValue({
      fileId: MANUAL_FILE_ID, uploadId: MANUAL_DOC_ID, reused: true,
    });
    vi.mocked(listSources).mockResolvedValue([{ docId: MANUAL_DOC_ID, searchable: false } as never]);
    // Incomplete manual: chapter-only first page with unmapped decimal glyphs (51 A) fails completeness.
    stubManualChunks([
      { content: "Chapter 1: Getting Started\nRated current 5\uFFFD1 A.", page: 1 },
      { content: "AutomationDirect GS10 Drives. Model Name: GS11N-20P2 GS11N-20P5.", page: 26 },
    ]);

    const res = await POST(makeReq({ ...baseBody, identity, reviewedManualSha256: sha256 }), makeParams(NOTEBOOK_ID));
    const body = await res.json();
    expect(body.status).toBe("reviewed_manual_unavailable");
    expect(body.manual).toMatchObject({
      fileId: MANUAL_FILE_ID,
      docId: MANUAL_DOC_ID,
      enabledByDefault: false,
      completeness: expect.objectContaining({ complete: false }),
    });
    expect(body.candidate).toMatchObject({ url: expect.any(String), title: expect.any(String) });
    expect(String(body.message)).toMatch(/Manual saved but left off/i);
  });

  it("F8: replaces acquisition success copy and reports missing sourceProjection when listSources omits the attached doc", async () => {
    vi.mocked(findIndexedWorkspaceFile).mockResolvedValue({
      fileId: MANUAL_FILE_ID, uploadId: MANUAL_DOC_ID, reused: true,
    });
    vi.mocked(listSources).mockResolvedValue([]);
    stubManualChunks([
      { content: "DURApulse GS10 Drive User Manual\nOriginal Instructions", page: 1 },
      { content: "Warnings and Trademarks", page: 3 },
      { content: "AutomationDirect GS10 Drives. Model Name: GS11N-20P2 GS11N-20P5.", page: 26 },
    ]);

    const res = await POST(makeReq({ ...baseBody, identity, reviewedManualSha256: sha256 }), makeParams(NOTEBOOK_ID));
    const body = await res.json();
    expect(body.status).toBe("reviewed_manual_unavailable");
    expect(body.sourceProjection).toEqual({ present: false, searchable: false, disabled: false });
    expect(body.manual).toMatchObject({ docId: MANUAL_DOC_ID, indexed: false, enabledByDefault: false });
    expect(String(body.message)).toMatch(/could not be verified as a searchable source/i);
    expect(String(body.message)).not.toMatch(/found and attached|searchable source in this notebook\.$/i);
  });

  it.each([
    { enabledByDefault: true, disabled: false, expectedCopy: /listed in Sources, but it is not searchable yet/i },
    { enabledByDefault: false, disabled: true, expectedCopy: /saved in Sources as disabled and is not searchable yet/i },
  ])(
    "F8: reports projection-derived copy when source row is present but unsearchable (enabledByDefault=$enabledByDefault)",
    async ({ enabledByDefault, disabled, expectedCopy }) => {
      vi.mocked(findIndexedWorkspaceFile).mockResolvedValue({
        fileId: MANUAL_FILE_ID, uploadId: MANUAL_DOC_ID, reused: true,
      });
      vi.mocked(listSources).mockResolvedValue([
        { docId: MANUAL_DOC_ID, searchable: false, enabledByDefault } as never,
      ]);
      stubManualChunks([
        { content: "DURApulse GS10 Drive User Manual\nOriginal Instructions", page: 1 },
        { content: "Warnings and Trademarks", page: 3 },
        { content: "AutomationDirect GS10 Drives. Model Name: GS11N-20P2 GS11N-20P5.", page: 26 },
      ]);

      const res = await POST(makeReq({ ...baseBody, identity, reviewedManualSha256: sha256 }), makeParams(NOTEBOOK_ID));
      const body = await res.json();
      expect(body.status).toBe("reviewed_manual_unavailable");
      expect(body.sourceProjection).toEqual({ present: true, searchable: false, disabled });
      expect(body.manual).toMatchObject({ docId: MANUAL_DOC_ID, indexed: false, enabledByDefault });
      expect(String(body.message)).toMatch(expectedCopy);
      expect(String(body.message)).not.toMatch(/found and attached/i);
    },
  );
});

describe("discovery terminal states", () => {
  it("status search_unavailable when the service cannot be reached — nothing fabricated", async () => {
    vi.mocked(discoverManual).mockResolvedValue({
      serviceAvailable: false,
      found: false,
      candidate: null,
      validated: false,
      isDirectPdf: false,
      oemHost: false,
      trustedDistributorHost: false,
      reason: "search service unavailable",
    });
    const res = await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("search_unavailable");
    // #4160 gate NO-GO: the technician sees the approved outage sentence; the
    // service's own reason is kept for diagnostics, never shown as the message.
    expect(body.message).toBe(MANUAL_SEARCH_UNAVAILABLE_COPY);
    expect(body.reason).toBe("search service unavailable");
    expect(body.manual).toBeNull();
    expect(body.candidate).toBeNull();
    expect(safeDownloadPdf).not.toHaveBeenCalled();
  });

  it("status no_manual_found when the service answered with nothing", async () => {
    vi.mocked(discoverManual).mockResolvedValue({
      serviceAvailable: true,
      found: false,
      candidate: null,
      validated: false,
      isDirectPdf: false,
      oemHost: false,
      trustedDistributorHost: false,
      reason: "no official manual found",
    });
    const res = await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
    expect((await res.json()).status).toBe("no_manual_found");
  });

  it("status manufacturer_model_required when identity is too thin to search", async () => {
    const res = await POST(
      makeReq({ ...baseBody, identity: { serialNumber: "SN-99" } }),
      makeParams(NOTEBOOK_ID),
    );
    const body = await res.json();
    expect(body.status).toBe("manufacturer_model_required");
    expect(discoverManual).not.toHaveBeenCalled();
    // The nameplate source is still created — the identity is still evidence.
    expect(ingestTextToNode).toHaveBeenCalledTimes(1);
  });

  it("status complete with discovery skipped when discover:false", async () => {
    const res = await POST(makeReq({ ...baseBody, discover: false }), makeParams(NOTEBOOK_ID));
    const body = await res.json();
    expect(body.status).toBe("complete");
    expect(body.discovery).toEqual({ requested: false });
    expect(discoverManual).not.toHaveBeenCalled();
  });

  // CHANGED BY #3400. This candidate is literature.rockwellautomation.com, which
  // we can independently attribute to Allen-Bradley, so it is now PROBED with the
  // hardened downloader instead of dead-ending. The invariant that matters is
  // unchanged and still asserted here: an unvalidated result is never auto-
  // ENABLED. "Not downloaded" was never the invariant — it was the symptom.
  // The genuinely-not-probed cases are covered in the #3400 block below
  // (non-OEM host, oemHost:false, not a direct PDF).
  it("status candidate_review — an unvalidated result is probed but never auto-enabled", async () => {
    vi.mocked(discoverManual).mockResolvedValue({
      ...importableDiscovery(),
      validated: false,
    });
    vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
    const res = await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
    const body = await res.json();
    expect(body.status).toBe("candidate_review");
    expect(body.candidate).toMatchObject({ url: CANDIDATE.url });
    expect(safeDownloadPdf).toHaveBeenCalledTimes(1);
    expect(body.manual).toMatchObject({ matchState: "candidate", enabledByDefault: false });
  });

  it("status download_rejected when the hardened fetcher refuses", async () => {
    vi.mocked(discoverManual).mockResolvedValue(importableDiscovery());
    vi.mocked(safeDownloadPdf).mockResolvedValue({ ok: false, reason: "blocked_host" });
    const res = await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
    const body = await res.json();
    expect(body.status).toBe("download_rejected");
    expect(body.reason).toBe("blocked_host");
    expect(body.manual).toBeNull();
    expect(vi.mocked(parkOrReuseFile).mock.calls.every((c) => c[0].source === "nameplate_text")).toBe(true);
  });
});

describe("manual import: candidate until the document proves itself", () => {
  it("attaches an unproven manual DISABLED so it cannot enter chat", async () => {
    vi.mocked(discoverManual).mockResolvedValue(importableDiscovery());
    vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
    // Chunks mention a different product entirely.
    stubManualChunks([
      { content: "SEW MOVITRAC B operating instructions", page: 1 },
    ]);

    const res = await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
    const body = await res.json();
    expect(body.status).toBe("candidate_review");
    expect(body.manual).toMatchObject({ matchState: "candidate", enabledByDefault: false });
    expect(body.applicability.state).toBe("candidate");

    // Attached as candidate (upsert makes candidate => enabled_by_default false)...
    expect(attachFileToTargets).toHaveBeenCalledWith(
      TENANT_ID,
      MANUAL_FILE_ID,
      [expect.objectContaining({ role: "manual", matchState: "candidate" })],
      expect.anything(),
    );
    // ...and explicitly held disabled.
    expect(setSourceState).toHaveBeenCalledWith(
      TENANT_ID,
      NOTEBOOK_ID,
      MANUAL_DOC_ID,
      expect.objectContaining({ matchState: "candidate", enabledByDefault: false }),
    );
  });

  it("stores validated discovery for review even when the document names the exact model", async () => {
    vi.mocked(discoverManual).mockResolvedValue(importableDiscovery());
    vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
    stubManualChunks([
      { content: "Allen-Bradley PowerFlex 525, catalog 25B-D010N104", page: 12 },
    ]);

    const res = await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
    const body = await res.json();
    expect(body.status).toBe("candidate_review");
    expect(body.manual).toMatchObject({
      matchState: "candidate",
      enabledByDefault: false,
      docId: MANUAL_DOC_ID,
      indexed: true,
    });
    expect(body.applicability).toMatchObject({
      state: "candidate",
      method: "source_review_required",
      evidencePages: [],
    });

    const patch = vi.mocked(setSourceState).mock.calls.at(-1)![3] as Record<string, unknown>;
    expect(patch.matchState).toBe("candidate");
    expect(patch.enabledByDefault).toBe(false);
    const ev = patch.matchEvidence as Record<string, unknown>;
    expect(ev.discoveryUrl).toBe(CANDIDATE.url);
    expect(ev.finalUrl).toBe(CANDIDATE.url);
    expect(ev.decisionMethod).toBe("source_review_required");
    expect(ev.matchedTokens).toEqual([]);
    expect(ev.evidencePages).toEqual([]);
    expect(ev.confirmedIdentity).toMatchObject({ model: "525" });
    expect(JSON.stringify(ev)).not.toMatch(/X-Mira-Key|ASK_API_KEY|api[_-]?key/i);
  });

  // #4075 / Codex #4118 F3 — a background search passes a FENCED promoter. When
  // it refuses (the notebook's identity changed mid-search), the manual must be
  // left a disabled candidate — never enabled for the corrected machine.
  const acquireInput = {
    tenantId: TENANT_ID,
    userId: "u1",
    notebookId: NOTEBOOK_ID,
    nodeId: "node-1",
    identity: { manufacturer: "Allen-Bradley", model: "525", catalogNumber: "25B-D010N104" },
  };
  const provingText = () =>
    stubManualChunks([
      { content: "Allen-Bradley PowerFlex 525, catalog 25B-D010N104", page: 12 },
    ]);

  describe("either identity basis requires discovered source review", () => {
    it("a candidate identity and validated discovery still persist a disabled candidate", async () => {
      vi.mocked(discoverManual).mockResolvedValue(importableDiscoveryTyped());
      vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
      provingText();
      const writeSourceState = vi.fn(async () => ({ matchState: "candidate", enabledByDefault: false }));
      const out = await acquireManualForIdentity({ ...acquireInput, basis: "candidate", writeSourceState });
      expect(writeSourceState).toHaveBeenCalledTimes(1);
      const patch = (writeSourceState.mock.calls[0] as unknown[])[3] as Record<string, unknown>;
      expect(patch).toMatchObject({
        matchState: "candidate",
        enabledByDefault: false,
        matchEvidence: { candidateApplicability: "candidate", decisionMethod: "source_review_required" },
      });
      expect(out.status).toBe("candidate_review");
    });

    it("a confirmed identity and the same discovery still persist a disabled source", async () => {
      vi.mocked(discoverManual).mockResolvedValue(importableDiscoveryTyped());
      vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
      provingText();
      const writeSourceState = vi.fn(async () => ({ matchState: "candidate", enabledByDefault: false }));
      await acquireManualForIdentity({ ...acquireInput, writeSourceState });
      const patch = (writeSourceState.mock.calls[0] as unknown[])[3] as Record<string, unknown>;
      expect(patch).toMatchObject({ matchState: "candidate", enabledByDefault: false });
      expect((patch.matchEvidence as Record<string, unknown>).candidateApplicability).toBeUndefined();
    });

    it("an unproven document (candidate verdict) stays candidate either way, and still stamps candidateApplicability='candidate' for basis='candidate'", async () => {
      vi.mocked(discoverManual).mockResolvedValue(importableDiscoveryTyped());
      vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
      stubManualChunks([{ content: "SEW MOVITRAC B operating instructions", page: 1 }]);
      const writeSourceState = vi.fn(async () => ({ matchState: "candidate", enabledByDefault: false }));
      await acquireManualForIdentity({ ...acquireInput, basis: "candidate", writeSourceState });
      const patch = (writeSourceState.mock.calls[0] as unknown[])[3] as Record<string, unknown>;
      expect(patch.matchState).toBe("candidate");
      expect(patch.enabledByDefault).toBe(false);
      expect((patch.matchEvidence as Record<string, unknown>).candidateApplicability).toBe("candidate");
    });

    it("R4: a candidate-basis identity with no catalogNumber reaches discoverManual as manufacturer + model only", async () => {
      vi.mocked(discoverManual).mockResolvedValue(importableDiscoveryTyped());
      vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
      provingText();
      const noCatalog = { ...acquireInput, identity: { manufacturer: "SMC", model: "SS5Y3-DUW01302", catalogNumber: undefined }, basis: "candidate" as const };
      await acquireManualForIdentity(noCatalog);
      const [calledIdentity] = vi.mocked(discoverManual).mock.calls.at(-1)!;
      expect(calledIdentity).toMatchObject({ manufacturer: "SMC", model: "SS5Y3-DUW01302" });
      expect((calledIdentity as Record<string, unknown>).catalogNumber).toBeUndefined();
    });
  });

  describe("Codex r1 F3 (#4172) — identity confirmation cannot promote discovered manuals", () => {
    it("keeps an independently OEM-hosted unvalidated result as a review candidate", async () => {
      vi.mocked(discoverManual).mockResolvedValue({ ...importableDiscoveryTyped(), validated: false });
      vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
      provingText();
      const writeSourceState = vi.fn(async () => ({ matchState: "candidate", enabledByDefault: false }));
      const out = await acquireManualForIdentity({ ...acquireInput, basis: "candidate", writeSourceState });
      const patch = (writeSourceState.mock.calls[0] as unknown[])[3] as Record<string, unknown>;
      const ev = patch.matchEvidence as Record<string, unknown>;
      expect(ev.decisionMethod).toBe("source_review_required");
      expect(ev.candidateApplicability).toBe("candidate");
      expect(out.status).toBe("candidate_review");
      // Codex post-cap 4 F9: the outcome carries the stamp, so the chat never
      // promises that confirming will turn this document on.
      expect((out.payload as { manual?: { candidateApplicability?: string } }).manual?.candidateApplicability).toBe("candidate");
      expect(recordFromOutcome("K", null, out).promotes_on_confirm).toBe(false);
    });

    it("validated discovery also remains ineligible for promotion on identity confirmation", async () => {
      vi.mocked(discoverManual).mockResolvedValue(importableDiscoveryTyped());
      vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
      provingText();
      const writeSourceState = vi.fn(async () => ({ matchState: "candidate", enabledByDefault: false }));
      const out = await acquireManualForIdentity({ ...acquireInput, basis: "candidate", writeSourceState });
      const patch = (writeSourceState.mock.calls[0] as unknown[])[3] as Record<string, unknown>;
      const ev = patch.matchEvidence as Record<string, unknown>;
      expect(ev.candidateApplicability).toBe("candidate");
      expect((out.payload as { manual?: { candidateApplicability?: string } }).manual?.candidateApplicability).toBe("candidate");
      expect(recordFromOutcome("K", null, out).promotes_on_confirm).toBe(false);
    });
  });

  // Codex post-cap 5 F10 (#4172): the "confirm and I'll answer from it" promise
  // follows the PERSISTED row, not the attempted verdict. A source the notebook
  // already had as verified and the technician switched off keeps its own
  // state and evidence (upsert preserves them), so confirming cannot enable it.
  it("Codex post-cap 5 F10: a re-found source persisted verified+disabled never reports promotes_on_confirm", async () => {
    vi.mocked(discoverManual).mockResolvedValue(importableDiscoveryTyped());
    vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
    provingText();
    const writeSourceState = vi.fn(async () => ({ matchState: "verified", enabledByDefault: false }));
    const out = await acquireManualForIdentity({ ...acquireInput, basis: "candidate", writeSourceState });
    const patch = (writeSourceState.mock.calls[0] as unknown[])[3] as Record<string, unknown>;
    expect((patch.matchEvidence as Record<string, unknown>).candidateApplicability).toBe("candidate");
    expect((out.payload as { manual?: { candidateApplicability?: string } }).manual?.candidateApplicability).toBeUndefined();
    expect(recordFromOutcome("K", null, out).promotes_on_confirm).toBe(false);
  });

  it("Codex #4118 F3/F5: a refusing writer leaves the manual un-enabled and writes NOTHING after the refusal", async () => {
    vi.mocked(discoverManual).mockResolvedValue(importableDiscovery());
    vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
    provingText();
    vi.mocked(setSourceState).mockClear();
    const writeSourceState = vi.fn(async () => ({ matchState: "candidate", enabledByDefault: false }));
    const out = await acquireManualForIdentity({ ...acquireInput, writeSourceState });
    // A single attempt leaves the state returned by the fenced writer intact.
    expect(writeSourceState).toHaveBeenCalledTimes(1);
    expect((writeSourceState.mock.calls[0] as unknown[])[3]).toMatchObject({
      matchState: "candidate",
      enabledByDefault: false,
      matchEvidence: expect.objectContaining({ decisionMethod: "source_review_required" }),
    });
    expect(setSourceState).not.toHaveBeenCalled();
    expect(out.status).toBe("candidate_review");
    expect(out.payload.manual).toMatchObject({ matchState: "candidate", enabledByDefault: false, docId: MANUAL_DOC_ID });
  });

  // #4160 S4 — a quota-cap denial must never look like "no manual exists"
  // (PRD R5), and the Hub must pass the caller's identity through to the
  // search so the router can even evaluate the cap in the first place.
  it("#4160 S4: discovery.quotaExceeded maps to status search_limit_reached, not no_manual_found", async () => {
    vi.mocked(discoverManual).mockResolvedValue({
      serviceAvailable: true,
      found: false,
      candidate: null,
      validated: false,
      isDirectPdf: false,
      oemHost: false,
      trustedDistributorHost: false,
      reason: "Daily manual-search limit reached for this user.",
      quotaExceeded: true,
      oemRequestUrl: null,
    });
    const out = await acquireManualForIdentity(acquireInput);
    expect(out.status).toBe("search_limit_reached");
    // #4160 gate NO-GO: the approved limit sentence, verbatim; the service's
    // scoped reason stays on the payload for diagnostics.
    expect(out.payload.message).toBe(MANUAL_SEARCH_LIMIT_COPY);
    expect(out.payload.reason).toBe("Daily manual-search limit reached for this user.");
  });

  it("control: quotaExceeded:false with no candidate still maps to no_manual_found", async () => {
    vi.mocked(discoverManual).mockResolvedValue({
      serviceAvailable: true,
      found: false,
      candidate: null,
      validated: false,
      isDirectPdf: false,
      oemHost: false,
      trustedDistributorHost: false,
      reason: "no official manual found",
      quotaExceeded: false,
      oemRequestUrl: null,
    });
    const out = await acquireManualForIdentity(acquireInput);
    expect(out.status).toBe("no_manual_found");
  });

  it("#4160 S4: passes the exact catalog part and the caller scope to discoverManual", async () => {
    // Fully-typed literal (not the shared importableDiscovery() helper, which
    // predates quotaExceeded/oemRequestUrl and is out of scope to fix here)
    // so this NEW test adds no tsc error beyond this file's pre-existing baseline.
    vi.mocked(discoverManual).mockResolvedValue({
      ...importableDiscovery(),
      oemRequestUrl: null,
      quotaExceeded: false,
    });
    vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
    provingText();
    await acquireManualForIdentity(acquireInput);
    // #5828: the confirmed catalog number travels as catalogNumber (mira-ask's
    // exact-part-number rule keys on catalog_number). The model is not sent with
    // it, as in the photo lookup: mira-ask searches by catalog_number alone.
    // Exact call shape: no extra keys.
    const [calledIdentity, calledCtx] = vi.mocked(discoverManual).mock.calls.at(-1)!;
    expect(calledIdentity).toStrictEqual({ manufacturer: "Allen-Bradley", catalogNumber: "25B-D010N104" });
    expect(calledCtx).toStrictEqual({ tenantId: TENANT_ID, userId: "u1" });
  });

  it("#5835 r1 F1: a model longer than mira-ask's 200-character field limit does not block a catalog lookup", async () => {
    vi.mocked(discoverManual).mockResolvedValue({ ...importableDiscovery(), oemRequestUrl: null, quotaExceeded: false });
    vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
    provingText();
    const longModel = "PowerFlex 525 ".repeat(15);
    expect(longModel.length).toBeGreaterThan(200);
    await acquireManualForIdentity({ ...acquireInput, identity: { manufacturer: "Allen-Bradley", model: longModel, catalogNumber: "25B-D010N104" } });
    const [calledIdentity] = vi.mocked(discoverManual).mock.calls.at(-1)!;
    expect(calledIdentity).toStrictEqual({ manufacturer: "Allen-Bradley", catalogNumber: "25B-D010N104" });
  });

  // Positive controls: each is a whole catalog number and must go as catalogNumber.
  it.each([
    { why: "is numeric-led", catalogNumber: "1756-L83E/B", sent: "1756-L83E/B" },
    { why: "ends in a group that reads like a rating", catalogNumber: "GS11N-20A", sent: "GS11N-20A" },
    { why: "has four groups", catalogNumber: "acs355-03u-06a7-2", sent: "ACS355-03U-06A7-2" },
  ])("#5828: a catalog number that $why is sent as catalogNumber", async ({ catalogNumber, sent }) => {
    vi.mocked(discoverManual).mockResolvedValue({ ...importableDiscovery(), oemRequestUrl: null, quotaExceeded: false });
    vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
    provingText();
    await acquireManualForIdentity({ ...acquireInput, identity: { manufacturer: "Allen-Bradley", model: "525", catalogNumber } });
    const [calledIdentity] = vi.mocked(discoverManual).mock.calls.at(-1)!;
    expect(calledIdentity).toStrictEqual({ manufacturer: "Allen-Bradley", catalogNumber: sent });
  });

  // #5828: as catalog_number, a short or loose value would let an unread page
  // that names only "GS10" through for another maker: the #5789 leak. Each row
  // misses one clause of the whole-catalog-number shape and must go as a model,
  // exactly as before #5828.
  it.each([
    { why: "repeats the model", model: "GS10", catalogNumber: "gs10", sent: "GS10" },
    { why: "has no model beside it", model: undefined, catalogNumber: "GS10", sent: "GS10" },
    { why: "differs from a longer model", model: "GS10 drive", catalogNumber: "GS10", sent: "GS10" },
    { why: "is digits only", model: "PowerFlex 525", catalogNumber: "525", sent: "525" },
    { why: "is under 8 characters", model: undefined, catalogNumber: "AB-12", sent: "AB-12" },
    { why: "has no separator", model: undefined, catalogNumber: "ABCD1234", sent: "ABCD1234" },
    { why: "has no letter", model: undefined, catalogNumber: "1234-5678", sent: "1234-5678" },
    { why: "has no digit", model: undefined, catalogNumber: "ABCD-EFGH", sent: "ABCD-EFGH" },
    { why: "has a space", model: undefined, catalogNumber: "25B D010N104", sent: "25B D010N104" },
    { why: "carries other text", model: undefined, catalogNumber: "see 25B-D010N104", sent: "SEE 25B-D010N104" },
    // #5835 r1 F2: what the photo lookup also refuses as a part code.
    { why: "is a DC voltage range", model: "PS-5R", catalogNumber: "24-48VDC", sent: "24-48VDC" },
    { why: "is an AC voltage range", model: undefined, catalogNumber: "240-480VAC", sent: "240-480VAC" },
    { why: "is a voltage range without a current type", model: undefined, catalogNumber: "100-240V", sent: "100-240V" },
    { why: "is a compound rating", model: undefined, catalogNumber: "380-480V/50HZ", sent: "380-480V/50HZ" },
    { why: "is vision prose", model: undefined, catalogNumber: "RJ45-style", sent: "RJ45-STYLE" },
  ])("#5828: a catalog number that $why is sent as the model, so the exact-part rule stays off", async ({ model, catalogNumber, sent }) => {
    vi.mocked(discoverManual).mockResolvedValue({ ...importableDiscovery(), oemRequestUrl: null, quotaExceeded: false });
    vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
    provingText();
    const loose = { ...acquireInput, identity: { manufacturer: "AutomationDirect", model, catalogNumber } };
    await acquireManualForIdentity(loose);
    const [calledIdentity] = vi.mocked(discoverManual).mock.calls.at(-1)!;
    expect(calledIdentity).toStrictEqual({ manufacturer: "AutomationDirect", model: sent });
  });

  it("#5828: a catalog number with no model is sent as catalogNumber alone", async () => {
    vi.mocked(discoverManual).mockResolvedValue({ ...importableDiscovery(), oemRequestUrl: null, quotaExceeded: false });
    vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
    provingText();
    const catalogOnly = { ...acquireInput, identity: { manufacturer: "Allen-Bradley", catalogNumber: "25B-D010N104" } };
    await acquireManualForIdentity(catalogOnly);
    const [calledIdentity] = vi.mocked(discoverManual).mock.calls.at(-1)!;
    expect(calledIdentity).toStrictEqual({ manufacturer: "Allen-Bradley", catalogNumber: "25B-D010N104" });
  });

  it("Codex #4118 r3 F5: a refusing attach hook (lost ownership) skips every later write", async () => {
    vi.mocked(discoverManual).mockResolvedValue(importableDiscovery());
    vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
    provingText();
    vi.mocked(attachFileToTargets).mockClear();
    vi.mocked(setSourceState).mockClear();
    const writeSourceState = vi.fn(async () => ({ matchState: "verified", enabledByDefault: true }));
    const attach = vi.fn(async () => false);
    const out = await acquireManualForIdentity({ ...acquireInput, writeSourceState, attach });
    expect(attach).toHaveBeenCalledWith(TENANT_ID, NOTEBOOK_ID, expect.any(String), MANUAL_DOC_ID, expect.any(Array), expect.anything());
    expect(attachFileToTargets).not.toHaveBeenCalled();
    expect(writeSourceState).not.toHaveBeenCalled();
    expect(setSourceState).not.toHaveBeenCalled();
    expect(out.status).toBe("candidate_review");
    expect(out.payload.manual).toMatchObject({ docId: MANUAL_DOC_ID, attachSkipped: true });
    // #4177 Codex r7 F9: lost ownership is an explicit UNATTACHED outcome —
    // nothing was added, the reply never claims the manual is in Sources, and
    // the durable record never claims an attachment.
    expect(out.payload.manual).toMatchObject({ attached: false });
    expect(out.payload.linked).toBe(false);
    expect(out.payload.ownershipLost).toBe(true);
    expect(String(out.payload.message)).not.toMatch(/already in this notebook/i);
    expect(String(out.payload.message)).toMatch(/not added|was not added/i);
    const rec = recordFromOutcome("ALLENBRADLEY|525|", null, out);
    expect(rec.attached_indexed).toBe(false);
    expect(rec.promotes_on_confirm).toBe(false);
    expect(rec.linked).toBe(false);
    expect(rec.state).toBe("candidate_review");
  });

  // #4177 Codex r8 F10: the FILE-ONLY path (ingest threw) must report lost
  // ownership the same way — never "saved and viewable in this notebook" when
  // no file link was created.
  for (const [label, ingestError] of [
    ["a scanned PDF (NoExtractableTextError)", new NoExtractableTextError("520-um001.pdf")],
    ["a generic ingestion error", new Error("connection terminated unexpectedly")],
  ] as const) {
    it(`Codex r8 F10: ${label} + a refusing attach hook (lost ownership) → unattached, nothing claimed saved`, async () => {
      vi.mocked(discoverManual).mockResolvedValue(importableDiscovery() as never);
      vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
      vi.mocked(ingestPdfToNode).mockRejectedValueOnce(ingestError);
      vi.mocked(attachFileToTargets).mockClear();
      const attach = vi.fn(async () => false);
      const out = await acquireManualForIdentity({ ...acquireInput, attach });
      expect(attach).toHaveBeenCalledWith(TENANT_ID, NOTEBOOK_ID, expect.any(String), null, expect.any(Array), expect.anything());
      expect(attachFileToTargets).not.toHaveBeenCalled();
      expect(out.status).toBe("candidate_review");
      expect(out.payload.manual).toMatchObject({ docId: null, attached: false });
      expect(out.payload.linked).toBe(false);
      expect(out.payload.ownershipLost).toBe(true);
      expect(out.payload.ingestFailed).toBeUndefined();
      const text = `${out.payload.message} ${out.payload.warning ?? ""}`;
      expect(text).not.toMatch(/saved|viewable|already in this notebook/i);
      expect(text).toMatch(/not added/i);
      const rec = recordFromOutcome("ALLENBRADLEY|525|", null, out);
      expect(rec.attached_indexed).toBe(false);
      expect(rec.linked).toBe(false);
      expect(rec.state).toBe("candidate_review");
    });
  }

  it("Codex r8 F10 control: a scanned PDF with an ACCEPTING attach hook is still saved as a viewable file", async () => {
    vi.mocked(discoverManual).mockResolvedValue(importableDiscovery() as never);
    vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
    vi.mocked(ingestPdfToNode).mockRejectedValueOnce(new NoExtractableTextError("520-um001.pdf"));
    const out = await acquireManualForIdentity({ ...acquireInput, attach: vi.fn(async () => true) });
    expect(out.status).toBe("no_extractable_text");
    expect(out.payload.linked).toBe(true);
    expect(String(out.payload.message)).toMatch(/viewable file only/i);
  });


  it("reuses an already verified source and keeps a newly discovered source disabled", async () => {
    vi.mocked(discoverManual).mockResolvedValue(importableDiscovery());
    vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
    provingText();
    const accepted = await acquireManualForIdentity({
      ...acquireInput,
      writeSourceState: vi.fn(async () => ({ matchState: "verified", enabledByDefault: true })),
    });
    expect(accepted.status).toBe("complete");
    expect(accepted.payload.manual).toMatchObject({ matchState: "verified", enabledByDefault: true });
    vi.mocked(setSourceState).mockClear();
    const byDefault = await acquireManualForIdentity(acquireInput);
    expect(byDefault.status).toBe("candidate_review");
    expect(vi.mocked(setSourceState).mock.calls.at(-1)![3]).toMatchObject({ matchState: "candidate", enabledByDefault: false });
  });

  it("Codex #4118 F8: a technician's decision the writer declined is reported as it stands, never as enabled", async () => {
    vi.mocked(discoverManual).mockResolvedValue(importableDiscovery());
    vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
    provingText();
    const rejected = await acquireManualForIdentity({
      ...acquireInput,
      writeSourceState: vi.fn(async () => ({ matchState: "rejected", enabledByDefault: false })),
    });
    expect(rejected.status).toBe("candidate_review");
    expect(rejected.payload.manual).toMatchObject({ matchState: "rejected", enabledByDefault: false, attached: false });
    const disabled = await acquireManualForIdentity({
      ...acquireInput,
      writeSourceState: vi.fn(async () => ({ matchState: "verified", enabledByDefault: false })),
    });
    expect(disabled.status).toBe("candidate_review");
    expect(disabled.payload.manual).toMatchObject({ matchState: "verified", enabledByDefault: false, attached: true });
    const confirmed = await acquireManualForIdentity({
      ...acquireInput,
      writeSourceState: vi.fn(async () => ({ matchState: "user_confirmed", enabledByDefault: true })),
    });
    expect(confirmed.status).toBe("complete");
  });

  it("Codex #4118 F9: a source removed before the write is not reported as added", async () => {
    vi.mocked(discoverManual).mockResolvedValue(importableDiscovery());
    vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
    provingText();
    const gone = await acquireManualForIdentity({ ...acquireInput, writeSourceState: vi.fn(async () => null) });
    expect(gone.status).toBe("candidate_review");
    expect(gone.payload.manual).toMatchObject({ attached: false, enabledByDefault: false });
    expect(String(gone.payload.message)).toMatch(/not among this notebook's sources/);
    // The default (route) writer: a zero-row update is also "not attached".
    vi.mocked(setSourceState).mockResolvedValueOnce(false);
    const routeGone = await acquireManualForIdentity(acquireInput);
    expect(routeGone.status).toBe("candidate_review");
    expect(routeGone.payload.manual).toMatchObject({ attached: false });
  });

  it("Codex #4118 r13 F17: a failed chunk read is retryable — no verdict, no source write", async () => {
    vi.mocked(discoverManual).mockResolvedValue(importableDiscovery());
    vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
    vi.mocked(withTenantContext).mockRejectedValueOnce(new Error("connection terminated unexpectedly"));
    const writeSourceState = vi.fn(async () => ({ matchState: "verified", enabledByDefault: true }));
    const out = await acquireManualForIdentity({ ...acquireInput, writeSourceState });
    expect(out.status).toBe("candidate_review");
    expect(out.payload.retryable).toBe(true);
    expect(writeSourceState).not.toHaveBeenCalled();
    expect(out.payload.manual).toMatchObject({ docId: MANUAL_DOC_ID, matchState: "candidate", enabledByDefault: false });
  });

  it("Codex #4118 r13 F17: a writer that throws is retryable, never 'not added'", async () => {
    vi.mocked(discoverManual).mockResolvedValue(importableDiscovery());
    vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
    provingText();
    const out = await acquireManualForIdentity({
      ...acquireInput,
      writeSourceState: vi.fn(async () => {
        throw new Error("connection terminated unexpectedly");
      }),
    });
    expect(out.payload.retryable).toBe(true);
    expect(out.payload.manual).not.toMatchObject({ attached: false });
  });

  it("Codex #4118 r13 F17 control: a successful read + write is not marked retryable", async () => {
    vi.mocked(discoverManual).mockResolvedValue(importableDiscovery());
    vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
    provingText();
    const out = await acquireManualForIdentity({
      ...acquireInput,
      writeSourceState: vi.fn(async () => ({ matchState: "verified", enabledByDefault: true })),
    });
    expect(out.status).toBe("complete");
    expect(out.payload.retryable).toBeUndefined();
  });

  it("Codex #4118 r14 F18: an attach gate that throws is retryable and attaches nothing", async () => {
    vi.mocked(discoverManual).mockResolvedValue(importableDiscovery());
    vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
    provingText();
    vi.mocked(attachFileToTargets).mockClear();
    const out = await acquireManualForIdentity({
      ...acquireInput,
      attach: vi.fn(async () => {
        throw new Error("connection terminated unexpectedly");
      }),
    });
    expect(out.payload.retryable).toBe(true);
    expect(out.payload.linked).toBe(false);
    expect(attachFileToTargets).not.toHaveBeenCalled();
  });

  it("Codex #4118 r14 F19: a manual the technician removed is never attached again", async () => {
    vi.mocked(discoverManual).mockResolvedValue(importableDiscovery());
    vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
    provingText();
    vi.mocked(attachFileToTargets).mockClear();
    const writeSourceState = vi.fn(async () => ({ matchState: "verified", enabledByDefault: true }));
    const out = await acquireManualForIdentity({ ...acquireInput, writeSourceState, attach: vi.fn(async () => "removed" as const) });
    expect(out.status).toBe("candidate_review");
    expect(out.payload.removedByTechnician).toBe(true);
    expect(attachFileToTargets).not.toHaveBeenCalled();
    expect(writeSourceState).not.toHaveBeenCalled();
  });

  it("Codex #4118 r15 F19: 'resume' assesses the existing source without re-attaching", async () => {
    vi.mocked(discoverManual).mockResolvedValue(importableDiscovery());
    vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
    provingText();
    vi.mocked(attachFileToTargets).mockClear();
    const writeSourceState = vi.fn(async () => ({ matchState: "verified", enabledByDefault: true }));
    const out = await acquireManualForIdentity({ ...acquireInput, writeSourceState, attach: vi.fn(async () => "resume" as const) });
    expect(attachFileToTargets).not.toHaveBeenCalled();
    expect(writeSourceState).toHaveBeenCalledTimes(1);
    expect(out.status).toBe("complete");
  });

  it("Codex #4118 r15 F19: a source gone at write time is reported as removed by the technician", async () => {
    vi.mocked(discoverManual).mockResolvedValue(importableDiscovery());
    vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
    provingText();
    const out = await acquireManualForIdentity({
      ...acquireInput,
      writeSourceState: vi.fn(async () => null),
      attach: vi.fn(async () => "resume" as const),
    });
    expect(out.status).toBe("candidate_review");
    expect(out.payload.removedByTechnician).toBe(true);
    expect(out.payload.linked).toBe(false);
  });

  it("reuses an existing parsed document on exact-byte dedup without re-parsing", async () => {
    vi.mocked(discoverManual).mockResolvedValue(importableDiscovery());
    vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
    vi.mocked(parkOrReuseFile).mockResolvedValue({
      fileId: MANUAL_FILE_ID,
      reused: true,
      uploadId: MANUAL_DOC_ID,
    });
    stubManualChunks([
      { content: "Allen-Bradley PowerFlex 525 catalog 25B-D010N104", page: 3 },
    ]);

    const res = await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
    const body = await res.json();
    expect(ingestPdfToNode).not.toHaveBeenCalled();
    expect(linkFileToUpload).not.toHaveBeenCalled();
    expect(body.manual).toMatchObject({ docId: MANUAL_DOC_ID, reused: true, matchState: "candidate" });
  });
});

describe("scanned manuals are stored, viewable, and never a chat source", () => {
  it("returns status no_extractable_text and creates no source row", async () => {
    vi.mocked(discoverManual).mockResolvedValue(importableDiscovery());
    vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
    vi.mocked(ingestPdfToNode).mockRejectedValue(new NoExtractableTextError("520-um001.pdf"));

    const res = await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("no_extractable_text");
    expect(body.manual).toMatchObject({ fileId: MANUAL_FILE_ID, docId: null, indexed: false });
    expect(body.warning).toMatch(/scanned/i);
    // The FILE is attached (it shows in Files) but with no matchState — with no
    // indexed doc there is no source row, so it cannot enter chat.
    const attachArgs = vi.mocked(attachFileToTargets).mock.calls.at(-1)!;
    expect(attachArgs[2][0]).toMatchObject({ role: "manual" });
    expect(attachArgs[2][0].matchState).toBeUndefined();
    expect(setSourceState).not.toHaveBeenCalled();
    expect(body.ingestFailed).toBe(false);
  });

  it("Codex #4118 r12 F16: a NON-scan ingest failure is flagged retryable (ingestFailed), a scan is not", async () => {
    vi.mocked(discoverManual).mockResolvedValue(importableDiscovery());
    vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
    vi.mocked(ingestPdfToNode).mockRejectedValue(new Error("connection terminated unexpectedly"));
    const res = await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
    const body = await res.json();
    expect(body.status).toBe("candidate_review");
    expect(body.ingestFailed).toBe(true);
    expect(body.manual).toMatchObject({ docId: null, indexed: false });
  });
});

describe("atomic, idempotent materialization (Codex P1, 2026-08-16)", () => {
  it("a repeated confirmation REUSES the nameplate doc — no second document/chunk set", async () => {
    // The deterministic text's bytes already exist with a finished ingest.
    vi.mocked(parkOrReuseFile).mockResolvedValueOnce({
      fileId: "eeeeeeee-1111-2222-3333-444444444444",
      reused: true,
      uploadId: NAMEPLATE_DOC_ID,
    });
    vi.mocked(discoverManual).mockResolvedValue({
      serviceAvailable: false, found: false, candidate: null, validated: false,
      isDirectPdf: false, oemHost: false, trustedDistributorHost: false, reason: "unavailable",
    });
    const res = await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
    const body = await res.json();
    expect(body.nameplate).toMatchObject({ docId: NAMEPLATE_DOC_ID, ingested: true });
    expect(ingestTextToNode).not.toHaveBeenCalled();
    // Still attached (attach is idempotent) — but never re-materialized.
    expect(attachSource).toHaveBeenCalledWith(TENANT_ID, NOTEBOOK_ID, NAMEPLATE_DOC_ID, expect.anything());
  });

  it("the loser of a concurrent identical manual ingest NEVER double-ingests", async () => {
    vi.mocked(discoverManual).mockResolvedValue(importableDiscovery());
    vi.mocked(safeDownloadPdf).mockResolvedValue({
      ok: true,
      buffer: Buffer.from("%PDF-1.4 fake"),
      finalUrl: CANDIDATE.url,
      contentType: "application/pdf",
    });
    // Text park: already ingested (not under test here).
    vi.mocked(parkOrReuseFile)
      .mockResolvedValueOnce({ fileId: "eeeeeeee-1111-2222-3333-444444444444", reused: true, uploadId: NAMEPLATE_DOC_ID })
      // Manual park: bytes exist but the WINNER is still ingesting them.
      .mockResolvedValueOnce({ fileId: MANUAL_FILE_ID, reused: true, uploadId: null });
    vi.mocked(claimIngest).mockResolvedValue({ claimed: false, reason: "ingest_in_progress", uploadId: null });

    const res = await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
    const body = await res.json();
    expect(ingestPdfToNode).not.toHaveBeenCalled();
    expect(body.status).toBe("candidate_review");
    expect(body.warning).toMatch(/currently indexing/i);
    expect(body.manual).toMatchObject({ fileId: MANUAL_FILE_ID, docId: null, indexed: false });
  });

  it("an ingest failure releases the claim so a retry need not wait out staleness", async () => {
    vi.mocked(parkOrReuseFile)
      .mockResolvedValueOnce({ fileId: "eeeeeeee-1111-2222-3333-444444444444", reused: false, uploadId: null })
      .mockResolvedValue({ fileId: MANUAL_FILE_ID, reused: false, uploadId: null });
    vi.mocked(ingestTextToNode).mockRejectedValue(new Error("tika down"));
    vi.mocked(discoverManual).mockResolvedValue({
      serviceAvailable: false, found: false, candidate: null, validated: false,
      isDirectPdf: false, oemHost: false, trustedDistributorHost: false, reason: "unavailable",
    });
    const res = await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
    const body = await res.json();
    // Explicit partial — never a silent ok with a missing citable source.
    expect(body.nameplate).toMatchObject({ docId: null, ingested: false });
    expect(releaseIngestClaim).toHaveBeenCalled();
  });
});

describe("fail-closed attach + orphan cleanup (self-review round 3, 2026-08-16)", () => {
  it("attachSource returning ok:false is a partial — never ingested:true, never discovery", async () => {
    // The ingest succeeded but the source row did NOT land: without it the doc
    // is not citable in this notebook, so reporting ingested:true would fail
    // open on the route's primary deliverable.
    vi.mocked(attachSource).mockResolvedValue({ ok: false, error: "doc_not_found" });
    const res = await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
    const body = await res.json();
    expect(body.status).toBe("nameplate_not_indexed");
    expect(body.nameplate).toMatchObject({ docId: null, ingested: false });
    expect(discoverManual).not.toHaveBeenCalled();
  });

  it("attachSource throwing is a partial — the swallowed error must not fail open", async () => {
    vi.mocked(attachSource).mockRejectedValue(new Error("db down"));
    const res = await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
    const body = await res.json();
    expect(body.status).toBe("nameplate_not_indexed");
    expect(body.nameplate).toMatchObject({ docId: null, ingested: false });
    expect(discoverManual).not.toHaveBeenCalled();
  });

  it("a lost nameplate fence deletes the orphaned duplicate ingest", async () => {
    vi.mocked(linkFileToUpload).mockResolvedValueOnce(false);
    const res = await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
    const body = await res.json();
    expect(body.status).toBe("nameplate_not_indexed");
    expect(deleteOrphanNodeIngest).toHaveBeenCalledWith(TENANT_ID, NAMEPLATE_DOC_ID);
  });

  it("a lost manual fence deletes the orphaned duplicate ingest", async () => {
    // Nameplate: already materialized (reused). Manual: ingests, loses the fence.
    vi.mocked(parkOrReuseFile)
      .mockResolvedValueOnce({ fileId: "eeeeeeee-1111-2222-3333-444444444444", reused: true, uploadId: NAMEPLATE_DOC_ID })
      .mockResolvedValueOnce({ fileId: MANUAL_FILE_ID, reused: false, uploadId: null });
    vi.mocked(discoverManual).mockResolvedValue(importableDiscovery());
    vi.mocked(safeDownloadPdf).mockResolvedValue({
      ok: true,
      buffer: Buffer.from("%PDF-1.4 fake"),
      finalUrl: CANDIDATE.url,
      contentType: "application/pdf",
    });
    vi.mocked(linkFileToUpload).mockResolvedValueOnce(false);
    await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
    expect(deleteOrphanNodeIngest).toHaveBeenCalledWith(TENANT_ID, MANUAL_DOC_ID);
  });
});

// ── #3400: the hardened download, not the search service's flag, decides ─────
//
// Measured on the real Siemens candidate: oem_host=true (support.industry.
// siemens.com is in the service's OEM_DOMAINS), is_direct_pdf=true, but
// validated=false — the service's HEAD/Range probe did not confirm the PDF from
// production. The URL nevertheless serves a real 1.79 MB %PDF-1.6. The old gate
// returned candidate_review BEFORE safeDownloadPdf ever ran, so the technician
// got a dead "Use this manual" button.
//
// The relaxation is deliberately narrow: an unvalidated candidate is probed
// ONLY when it is a direct PDF, the service says oem_host, AND we can
// INDEPENDENTLY confirm the host belongs to this manufacturer. safeDownloadPdf
// is unchanged and remains the only fetcher.
describe("#3400 — unvalidated OEM candidate is probed, never trusted", () => {
  const SIEMENS_IDENTITY = {
    ...IDENTITY,
    manufacturer: "SIEMENS",
    model: "TP700 Comfort",
    catalogNumber: null,
  };
  const SIEMENS_CANDIDATE = {
    url: "https://support.industry.siemens.com/cs/attachments/109768600/manual_en-US.pdf",
    title: "SIMATIC HMI Comfort Panels — Operating Instructions",
    host: "support.industry.siemens.com",
    score: 0.8,
    docType: "user_manual",
    isDirectPdf: true,
    validated: false,
  };
  const siemensBody = { ...baseBody, identity: SIEMENS_IDENTITY };

  /** Discovery as production actually returned it: OEM host, but unvalidated. */
  function unvalidatedOemDiscovery(over: Record<string, unknown> = {}) {
    return {
      serviceAvailable: true,
      found: true,
      candidate: SIEMENS_CANDIDATE,
      validated: false,
      isDirectPdf: true,
      oemHost: true,
      trustedDistributorHost: false,
      reason: "candidate manual found",
      ...over,
    };
  }

  it("downloads it, attaches it as an UNVERIFIED candidate, and asks the user to confirm", async () => {
    vi.mocked(discoverManual).mockResolvedValue(unvalidatedOemDiscovery() as never);
    vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());

    const res = await POST(makeReq(siemensBody), makeParams(NOTEBOOK_ID));
    const body = (await res.json()) as Record<string, never>;

    expect(res.status).toBe(200);
    expect(safeDownloadPdf).toHaveBeenCalledTimes(1);
    // Never "complete" — a successful download is not proof the doc is official.
    expect(body.status).toBe("candidate_review");
    expect(body.manual).toBeTruthy();
    expect((body.manual as Record<string, unknown>).matchState).toBe("candidate");
    expect((body.manual as Record<string, unknown>).enabledByDefault).toBe(false);
  });

  it("records discoveryValidated:false so nothing downstream can read it as official", async () => {
    vi.mocked(discoverManual).mockResolvedValue(unvalidatedOemDiscovery() as never);
    vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());

    await POST(makeReq(siemensBody), makeParams(NOTEBOOK_ID));

    const evidences = vi
      .mocked(setSourceState)
      .mock.calls.map((c) => (c[3] as { matchEvidence?: Record<string, unknown> })?.matchEvidence)
      .filter(Boolean) as Record<string, unknown>[];
    expect(evidences.length).toBeGreaterThan(0);
    for (const e of evidences) {
      expect(e.discoveryValidated).toBe(false);
      expect(e.independentlyOemHosted).toBe(true);
    }
  });

  it("still refuses to auto-enable even when the document text matches the identity", async () => {
    stubManualChunks([
      { content: "SIMATIC HMI TP700 Comfort operating instructions SIEMENS", page: 1 },
      { content: "TP700 Comfort technical specifications", page: 2 },
    ] as never);
    vi.mocked(discoverManual).mockResolvedValue(unvalidatedOemDiscovery() as never);
    vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());

    const res = await POST(makeReq(siemensBody), makeParams(NOTEBOOK_ID));
    const body = (await res.json()) as Record<string, never>;

    expect(body.status).toBe("candidate_review");
    expect((body.manual as Record<string, unknown>).matchState).toBe("candidate");
    expect((body.manual as Record<string, unknown>).enabledByDefault).toBe(false);
    for (const call of vi.mocked(setSourceState).mock.calls) {
      expect((call[3] as Record<string, unknown>).matchState).not.toBe("verified");
      expect((call[3] as Record<string, unknown>).enabledByDefault).not.toBe(true);
    }
  });

  it("does NOT download when the host is not independently attributable to the manufacturer", async () => {
    // Service claims oem_host, but manualslib.com is on nobody's OEM list. The
    // service's word alone is not trust.
    vi.mocked(discoverManual).mockResolvedValue(
      unvalidatedOemDiscovery({
        candidate: {
          ...SIEMENS_CANDIDATE,
          host: "manualslib.com",
          url: "https://manualslib.com/x.pdf",
        },
      }) as never,
    );

    const res = await POST(makeReq(siemensBody), makeParams(NOTEBOOK_ID));
    const body = (await res.json()) as Record<string, never>;

    expect(body.status).toBe("candidate_review");
    expect(safeDownloadPdf).not.toHaveBeenCalled();
    expect(body.manual ?? null).toBeNull();
  });

  it("does NOT download when the service itself says the host is not the OEM's", async () => {
    vi.mocked(discoverManual).mockResolvedValue(unvalidatedOemDiscovery({ oemHost: false }) as never);

    const res = await POST(makeReq(siemensBody), makeParams(NOTEBOOK_ID));
    const body = (await res.json()) as Record<string, never>;

    expect(body.status).toBe("candidate_review");
    expect(safeDownloadPdf).not.toHaveBeenCalled();
  });

  it("does NOT download an unvalidated candidate that is not a direct PDF", async () => {
    vi.mocked(discoverManual).mockResolvedValue(unvalidatedOemDiscovery({ isDirectPdf: false }) as never);

    const res = await POST(makeReq(siemensBody), makeParams(NOTEBOOK_ID));
    expect(((await res.json()) as Record<string, never>).status).toBe("candidate_review");
    expect(safeDownloadPdf).not.toHaveBeenCalled();
  });

  it("reports the vendor refusing the download honestly, and imports nothing", async () => {
    vi.mocked(discoverManual).mockResolvedValue(unvalidatedOemDiscovery() as never);
    vi.mocked(safeDownloadPdf).mockResolvedValue({ ok: false, reason: "http_error" } as never);

    const res = await POST(makeReq(siemensBody), makeParams(NOTEBOOK_ID));
    const body = (await res.json()) as Record<string, never>;

    expect(res.status).toBe(200);
    expect(body.status).toBe("download_rejected");
    expect(body.reason).toBe("http_error");
    // No partial file, no source row, no misleading metadata.
    // The nameplate TEXT is still parked (it is its own citable source); the
    // MANUAL must not be.
    expect(vi.mocked(parkOrReuseFile).mock.calls.every((c) => c[0].source === "nameplate_text")).toBe(true);
    expect(ingestPdfToNode).not.toHaveBeenCalled();
    expect(setSourceState).not.toHaveBeenCalled();
    expect(body.manual ?? null).toBeNull();
    // The message names the category without leaking infrastructure detail.
    expect(String(body.message)).not.toMatch(/mira-ask|:8011|internal|127\.0\.0\.1|docker/i);
  });

  it("reports a timeout honestly rather than as a missing manual", async () => {
    vi.mocked(discoverManual).mockResolvedValue(unvalidatedOemDiscovery() as never);
    vi.mocked(safeDownloadPdf).mockResolvedValue({ ok: false, reason: "timeout" } as never);

    const body = (await (
      await POST(makeReq(siemensBody), makeParams(NOTEBOOK_ID))
    ).json()) as Record<string, never>;
    expect(body.status).toBe("download_rejected");
    expect(body.reason).toBe("timeout");
    expect(vi.mocked(parkOrReuseFile).mock.calls.every((c) => c[0].source === "nameplate_text")).toBe(true);
  });

  it("keeps returning only statuses the mobile client already maps", async () => {
    const KNOWN = new Set([
      "complete",
      "candidate_review",
      "no_manual_found",
      "search_unavailable",
      "no_extractable_text",
      "manufacturer_model_required",
      "nameplate_not_indexed",
      "download_rejected",
    ]);
    vi.mocked(discoverManual).mockResolvedValue(unvalidatedOemDiscovery() as never);
    vi.mocked(safeDownloadPdf).mockResolvedValue(pdfDownload());
    const a = (await (
      await POST(makeReq(siemensBody), makeParams(NOTEBOOK_ID))
    ).json()) as Record<string, never>;
    expect(KNOWN.has(String(a.status))).toBe(true);

    vi.mocked(safeDownloadPdf).mockResolvedValue({ ok: false, reason: "network_error" } as never);
    const b = (await (
      await POST(makeReq(siemensBody), makeParams(NOTEBOOK_ID))
    ).json()) as Record<string, never>;
    expect(KNOWN.has(String(b.status))).toBe(true);
  });
});

// ── 085: logical-evidence idempotency + supersede (Commodity PRD Phase 2) ────
describe("canonical-evidence contract (085)", () => {
  function happyIngestMocks() {
    vi.mocked(parkOrReuseFile).mockResolvedValue({
      fileId: "f11e0000-0000-4000-8000-000000000001",
      uploadId: null,
      reused: false,
    } as never);
    vi.mocked(claimIngest).mockResolvedValue({ claimed: true, claimToken: "tok-1" } as never);
    vi.mocked(ingestTextToNode).mockResolvedValue({
      uploadId: NAMEPLATE_DOC_ID,
      chunkCount: 3,
    } as never);
    vi.mocked(linkFileToUpload).mockResolvedValue(true);
    vi.mocked(attachSource).mockResolvedValue({ ok: true });
  }

  it("supersedes prior readings of the SAME photo after attaching the new derived doc", async () => {
    happyIngestMocks();
    const res = await POST(makeReq({ ...baseBody, discover: false }), makeParams(NOTEBOOK_ID));
    expect(res.status).toBe(200);
    expect(supersedePriorOriginSources).toHaveBeenCalledWith(
      TENANT_ID,
      NOTEBOOK_ID,
      PHOTO_FILE_ID,
      NAMEPLATE_DOC_ID,
    );
    // supersede runs only AFTER a successful attach
    const attachOrder = vi.mocked(attachSource).mock.invocationCallOrder[0];
    const supersedeOrder = vi.mocked(supersedePriorOriginSources).mock.invocationCallOrder[0];
    expect(supersedeOrder).toBeGreaterThan(attachOrder);
  });

  it("records the clientKey on the source row as audit evidence", async () => {
    happyIngestMocks();
    await POST(
      makeReq({ ...baseBody, discover: false, clientKey: "ck-abc" }),
      makeParams(NOTEBOOK_ID),
    );
    expect(attachSource).toHaveBeenCalledWith(
      TENANT_ID,
      NOTEBOOK_ID,
      NAMEPLATE_DOC_ID,
      expect.objectContaining({
        originFileId: PHOTO_FILE_ID,
        // Codex F2: the key AND a digest of what was confirmed — a key alone
        // cannot tell a replay from an edited retry.
        matchEvidence: { confirm_client_key: "ck-abc", confirm_payload_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
      }),
    );
  });

  it("a replay carrying the SAME clientKey AND the same confirmed payload reuses the existing derived doc — no re-park, no re-ingest, no supersede", async () => {
    // Learn the digest the route stores for this exact payload, then replay against it.
    happyIngestMocks();
    await POST(makeReq({ ...baseBody, discover: false, clientKey: "ck-abc" }), makeParams(NOTEBOOK_ID));
    const stored = (vi.mocked(attachSource).mock.calls.at(-1)![3] as { matchEvidence: { confirm_payload_sha256: string } }).matchEvidence.confirm_payload_sha256;
    vi.mocked(parkOrReuseFile).mockClear();
    vi.mocked(ingestTextToNode).mockClear();
    vi.mocked(attachSource).mockClear();
    vi.mocked(supersedePriorOriginSources).mockClear();
    vi.mocked(findVisibleOriginSource).mockResolvedValue({
      docId: NAMEPLATE_DOC_ID,
      matchEvidence: { confirm_client_key: "ck-abc", confirm_payload_sha256: stored },
    });
    const res = await POST(
      makeReq({ ...baseBody, discover: false, clientKey: "ck-abc" }),
      makeParams(NOTEBOOK_ID),
    );
    expect(res.status).toBe(200);
    expect(parkOrReuseFile).not.toHaveBeenCalled();
    expect(ingestTextToNode).not.toHaveBeenCalled();
    expect(attachSource).not.toHaveBeenCalled();
    expect(supersedePriorOriginSources).not.toHaveBeenCalled();
  });

  it("a DIFFERENT clientKey against an existing reading processes normally (an edited re-confirm)", async () => {
    vi.mocked(findVisibleOriginSource).mockResolvedValue({
      docId: "eeeeeeee-0000-4000-8000-000000000009",
      matchEvidence: { confirm_client_key: "ck-old" },
    });
    happyIngestMocks();
    const res = await POST(
      makeReq({ ...baseBody, discover: false, clientKey: "ck-new" }),
      makeParams(NOTEBOOK_ID),
    );
    expect(res.status).toBe(200);
    expect(parkOrReuseFile).toHaveBeenCalled();
    expect(supersedePriorOriginSources).toHaveBeenCalled();
  });

  it("records the technician's approval: chunks marked verified after a successful attach (#3437 nameplate lane)", async () => {
    happyIngestMocks();
    const res = await POST(makeReq({ ...baseBody, discover: false }), makeParams(NOTEBOOK_ID));
    expect(res.status).toBe(200);
    expect(markNameplateDocVerified).toHaveBeenCalledWith(TENANT_ID, NAMEPLATE_DOC_ID);
    const attachOrder = vi.mocked(attachSource).mock.invocationCallOrder[0];
    const verifyOrder = vi.mocked(markNameplateDocVerified).mock.invocationCallOrder[0];
    expect(verifyOrder).toBeGreaterThan(attachOrder);
  });

  it("a verified-mark failure degrades to unverified, never a 500", async () => {
    happyIngestMocks();
    vi.mocked(markNameplateDocVerified).mockRejectedValue(new Error("db down"));
    const res = await POST(makeReq({ ...baseBody, discover: false }), makeParams(NOTEBOOK_ID));
    expect(res.status).toBe(200);
  });

  it("never marks anything when the attach failed (no citable source, no approval)", async () => {
    happyIngestMocks();
    vi.mocked(attachSource).mockResolvedValue({ ok: false, error: "notebook_not_found" });
    await POST(makeReq({ ...baseBody, discover: false }), makeParams(NOTEBOOK_ID));
    expect(markNameplateDocVerified).not.toHaveBeenCalled();
  });

  it("a supersede failure does not fail a confirm that already attached its source", async () => {
    happyIngestMocks();
    vi.mocked(supersedePriorOriginSources).mockRejectedValue(new Error("db down"));
    const res = await POST(makeReq({ ...baseBody, discover: false }), makeParams(NOTEBOOK_ID));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; status: string };
    expect(body.ok).toBe(true);
    expect(body.status).toBe("complete"); // the confirm still completed
  });
});

// ── Slice 2: promote only the EXACT persisted visual observations the client
//    approved — the route never synthesizes the set from `identity`. ──────────
describe("visual-observation promotion (Slice 2)", () => {
  const ASSET_UUID = "a5e70000-0000-4000-8000-000000000001";
  const OBS_1 = "01a10000-0000-4000-8000-0000000000a1";
  const OBS_2 = "01a10000-0000-4000-8000-0000000000a2";
  const boundNotebook = { ...(notebook as object), asset: { entityId: ASSET_UUID } } as never;

  it("NEVER derives the promoted set from identity: a full identity with no observationIds promotes nothing", async () => {
    // A populated identity is exactly the shape from which a naive server might
    // infer "confirm everything". It must not: with no observationIds the promote
    // lib is not even called, and the count is 0.
    vi.mocked(getNotebook).mockResolvedValue(boundNotebook);
    const res = await POST(makeReq({ ...baseBody, discover: false }), makeParams(NOTEBOOK_ID));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; visualPromotedCount: number };
    expect(body.status).toBe("complete");
    expect(body.visualPromotedCount).toBe(0);
    expect(promoteVisualObservations).not.toHaveBeenCalled();
  });

  it("passes the client-submitted ids VERBATIM to the promote lib, scoped to the bound asset + this photo, and surfaces the count", async () => {
    vi.mocked(getNotebook).mockResolvedValue(boundNotebook);
    // The lib decides what actually flips (proven against real Postgres); the
    // route only forwards. Here it reports one of the two ids promoted.
    vi.mocked(promoteVisualObservations).mockResolvedValue({ promotedIds: [OBS_1] });
    const res = await POST(
      makeReq({ ...baseBody, discover: false, observationIds: [OBS_1, OBS_2] }),
      makeParams(NOTEBOOK_ID),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { visualPromotedCount: number };
    expect(body.visualPromotedCount).toBe(1);
    expect(promoteVisualObservations).toHaveBeenCalledTimes(1);
    expect(promoteVisualObservations).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      boundEntityId: ASSET_UUID,
      fileId: PHOTO_FILE_ID,
      observationIds: [OBS_1, OBS_2],
    });
  });

  it("an unbound notebook passes boundEntityId=null — the lib then promotes nothing", async () => {
    // notebook has no `asset` → boundEntityId is null; the guard inside the lib
    // (proven separately) returns 0. Here we assert the route forwards null,
    // never a fabricated identity.
    const res = await POST(
      makeReq({ ...baseBody, discover: false, observationIds: [OBS_1] }),
      makeParams(NOTEBOOK_ID),
    );
    expect(res.status).toBe(200);
    expect(promoteVisualObservations).toHaveBeenCalledWith(
      expect.objectContaining({ boundEntityId: null, observationIds: [OBS_1] }),
    );
  });

  it("a promotion failure never fails the confirm — count 0, nameplate still complete", async () => {
    vi.mocked(getNotebook).mockResolvedValue(boundNotebook);
    vi.mocked(promoteVisualObservations).mockRejectedValue(new Error("db down"));
    const res = await POST(
      makeReq({ ...baseBody, discover: false, observationIds: [OBS_1] }),
      makeParams(NOTEBOOK_ID),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; visualPromotedCount: number };
    expect(body.status).toBe("complete");
    expect(body.visualPromotedCount).toBe(0);
  });

  it("ignores non-string entries in observationIds (fail-safe shape guard)", async () => {
    vi.mocked(getNotebook).mockResolvedValue(boundNotebook);
    await POST(
      makeReq({ ...baseBody, discover: false, observationIds: [OBS_1, 42, null, { x: 1 }] }),
      makeParams(NOTEBOOK_ID),
    );
    expect(promoteVisualObservations).toHaveBeenCalledWith(
      expect.objectContaining({ observationIds: [OBS_1] }),
    );
  });
});

// ── Slice 3: corrections supersede the EXACT edited vision readings — the
//    route forwards verbatim, derives nothing, and never fails the confirm. ──
describe("visual-observation correction (Slice 3)", () => {
  const ASSET_UUID = "a5e70000-0000-4000-8000-000000000001";
  const OBS_1 = "01a10000-0000-4000-8000-0000000000a1";
  const OBS_2 = "01a10000-0000-4000-8000-0000000000a2";
  const boundNotebook = { ...(notebook as object), asset: { entityId: ASSET_UUID } } as never;

  it("no corrections → correct lib not called, count 0 (a full identity is never turned into corrections)", async () => {
    vi.mocked(getNotebook).mockResolvedValue(boundNotebook);
    const res = await POST(makeReq({ ...baseBody, discover: false }), makeParams(NOTEBOOK_ID));
    const body = (await res.json()) as { visualCorrectedCount: number };
    expect(body.visualCorrectedCount).toBe(0);
    expect(correctVisualObservations).not.toHaveBeenCalled();
  });

  it("forwards {observationId, value} pairs VERBATIM, scoped to the bound asset + this photo + the session user, and surfaces the count", async () => {
    vi.mocked(getNotebook).mockResolvedValue(boundNotebook);
    vi.mocked(correctVisualObservations).mockResolvedValue({ corrected: [{ supersededId: OBS_2, replacementId: "new-1" }], mismatched: [] });
    const res = await POST(
      makeReq({
        ...baseBody,
        discover: false,
        observationIds: [OBS_1],
        corrections: [{ observationId: OBS_2, value: "GS10" }],
      }),
      makeParams(NOTEBOOK_ID),
    );
    const body = (await res.json()) as { visualPromotedCount: number; visualCorrectedCount: number; visualCorrectionMismatches: unknown[] };
    expect(body.visualCorrectedCount).toBe(1);
    expect(body.visualCorrectionMismatches).toEqual([]);
    expect(correctVisualObservations).toHaveBeenCalledTimes(1);
    expect(correctVisualObservations).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      boundEntityId: ASSET_UUID,
      fileId: PHOTO_FILE_ID,
      corrections: [{ observationId: OBS_2, value: "GS10" }],
      correctedBy: "u_1",
      // Codex F1: the SANITIZED confirmed identity rides along as the constraint —
      // the lib refuses a correction that contradicts it on the same field.
      expected: expect.objectContaining({ manufacturer: "Allen-Bradley", model: "525", serialNumber: "SN-99" }),
    });
    // Promotion and correction are independent calls on disjoint sets.
    expect(promoteVisualObservations).toHaveBeenCalledWith(expect.objectContaining({ observationIds: [OBS_1] }));
  });

  it("Codex F1: a correction that contradicts the identity confirmed in the SAME request is refused and reported, never silently dropped", async () => {
    vi.mocked(getNotebook).mockResolvedValue(boundNotebook);
    // The lib decides the mismatch (it owns the stored field); the route must
    // pass the confirmed identity in, keep the confirm a 200, and surface the
    // refusal explicitly instead of counting it as a correction.
    vi.mocked(correctVisualObservations).mockResolvedValue({ corrected: [], mismatched: [{ observationId: OBS_2, field: "model" }] });
    const res = await POST(
      makeReq({ ...baseBody, identity: { ...IDENTITY, model: "GS10" }, discover: false, corrections: [{ observationId: OBS_2, value: "GS20" }] }),
      makeParams(NOTEBOOK_ID),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; visualCorrectedCount: number; visualCorrectionMismatches: { observationId: string; field: string }[] };
    expect(body.status).toBe("complete");
    expect(body.visualCorrectedCount).toBe(0);
    expect(body.visualCorrectionMismatches).toEqual([{ observationId: OBS_2, field: "model" }]);
    expect(correctVisualObservations).toHaveBeenCalledWith(expect.objectContaining({ expected: expect.objectContaining({ model: "GS10" }) }));
  });

  it("Codex F4: the same observation in BOTH arrays is rejected 400 before ANY side effect — a client partition is not a server invariant", async () => {
    vi.mocked(getNotebook).mockResolvedValue(boundNotebook);
    const res = await POST(
      makeReq({ ...baseBody, discover: false, observationIds: [OBS_1, OBS_2], corrections: [{ observationId: OBS_2, value: "GS10" }] }),
      makeParams(NOTEBOOK_ID),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "observation_in_both_sets", observationIds: [OBS_2] });
    expect(parkOrReuseFile).not.toHaveBeenCalled();
    expect(ingestTextToNode).not.toHaveBeenCalled();
    expect(attachSource).not.toHaveBeenCalled();
    expect(promoteVisualObservations).not.toHaveBeenCalled();
    expect(correctVisualObservations).not.toHaveBeenCalled();
  });

  it("Codex F5: the lists are de-duplicated and bounded at the boundary — over-limit is an explicit 400 with no side effect, duplicates collapse", async () => {
    vi.mocked(getNotebook).mockResolvedValue(boundNotebook);
    const many = Array.from({ length: 51 }, (_, i) => ({ observationId: `01a10000-0000-4000-8000-${String(i).padStart(12, "0")}`, value: "x" }));
    const over = await POST(makeReq({ ...baseBody, discover: false, corrections: many }), makeParams(NOTEBOOK_ID));
    expect(over.status).toBe(400);
    expect(await over.json()).toEqual({ error: "too_many_visual_entries", max: 50 });
    expect(parkOrReuseFile).not.toHaveBeenCalled();
    expect(correctVisualObservations).not.toHaveBeenCalled();

    vi.mocked(correctVisualObservations).mockResolvedValue({ corrected: [], mismatched: [] });
    vi.mocked(promoteVisualObservations).mockResolvedValue({ promotedIds: [OBS_1] });
    await POST(
      makeReq({ ...baseBody, discover: false, observationIds: [OBS_1, OBS_1, OBS_1], corrections: [{ observationId: OBS_2, value: "GS10" }, { observationId: OBS_2, value: "GS20" }] }),
      makeParams(NOTEBOOK_ID),
    );
    expect(promoteVisualObservations).toHaveBeenCalledWith(expect.objectContaining({ observationIds: [OBS_1] }));
    // First occurrence wins for a duplicated correction target.
    expect(correctVisualObservations).toHaveBeenCalledWith(expect.objectContaining({ corrections: [{ observationId: OBS_2, value: "GS10" }] }));
  });

  it("Codex F2: the idempotency record binds the client key to WHAT was confirmed — a true replay reuses the doc, an edited retry under the same key materializes anew and supersedes the prior reading", async () => {
    vi.mocked(getNotebook).mockResolvedValue(boundNotebook);
    vi.mocked(correctVisualObservations).mockResolvedValue({ corrected: [], mismatched: [] });
    // Attempt 1: nothing visible yet → materialize; capture the stored (key, payload hash).
    vi.mocked(findVisibleOriginSource).mockResolvedValue(null);
    await POST(makeReq({ ...baseBody, discover: false, clientKey: "k1", corrections: [{ observationId: OBS_2, value: "GS10" }] }), makeParams(NOTEBOOK_ID));
    const attach1 = vi.mocked(attachSource).mock.calls.at(-1)![3] as { matchEvidence?: { confirm_client_key: string; confirm_payload_sha256: string } };
    expect(attach1.matchEvidence?.confirm_client_key).toBe("k1");
    expect(attach1.matchEvidence?.confirm_payload_sha256).toMatch(/^[0-9a-f]{64}$/);
    const storedHash = attach1.matchEvidence!.confirm_payload_sha256;
    const existing = { docId: NAMEPLATE_DOC_ID, matchEvidence: { confirm_client_key: "k1", confirm_payload_sha256: storedHash } } as never;

    // Attempt 2 — TRUE REPLAY (same key, same identity, same corrections): reuse, no re-park.
    vi.mocked(parkOrReuseFile).mockClear();
    vi.mocked(findVisibleOriginSource).mockResolvedValue(existing);
    const replay = await POST(makeReq({ ...baseBody, discover: false, clientKey: "k1", corrections: [{ observationId: OBS_2, value: "GS10" }] }), makeParams(NOTEBOOK_ID));
    expect(replay.status).toBe(200);
    expect(parkOrReuseFile).not.toHaveBeenCalled();
    expect((await replay.json()).nameplate.docId).toBe(NAMEPLATE_DOC_ID);

    // Attempt 3 — EDITED RETRY (same key, model edited GS10 → GS20, correction edited too): NOT a replay.
    vi.mocked(parkOrReuseFile).mockClear();
    vi.mocked(supersedePriorOriginSources).mockClear();
    await POST(
      makeReq({ ...baseBody, identity: { ...IDENTITY, model: "GS20" }, discover: false, clientKey: "k1", corrections: [{ observationId: OBS_2, value: "GS20" }] }),
      makeParams(NOTEBOOK_ID),
    );
    expect(parkOrReuseFile).toHaveBeenCalledTimes(1); // a new derived document for the edited identity
    // The prior reading of this photo is superseded so the stale GS10 document does not stay active beside the GS20 correction.
    expect(supersedePriorOriginSources).toHaveBeenCalledWith(TENANT_ID, NOTEBOOK_ID, PHOTO_FILE_ID, NAMEPLATE_DOC_ID);
    const attach3 = vi.mocked(attachSource).mock.calls.at(-1)![3] as { matchEvidence?: { confirm_payload_sha256: string } };
    expect(attach3.matchEvidence?.confirm_payload_sha256).not.toBe(storedHash);

    // A legacy record with the key but no stored payload hash is never treated as a replay.
    vi.mocked(parkOrReuseFile).mockClear();
    vi.mocked(findVisibleOriginSource).mockResolvedValue({ docId: NAMEPLATE_DOC_ID, matchEvidence: { confirm_client_key: "k1" } } as never);
    await POST(makeReq({ ...baseBody, discover: false, clientKey: "k1", corrections: [{ observationId: OBS_2, value: "GS10" }] }), makeParams(NOTEBOOK_ID));
    expect(parkOrReuseFile).toHaveBeenCalledTimes(1);
  });

  it("an unbound notebook forwards boundEntityId=null — the lib then corrects nothing", async () => {
    await POST(
      makeReq({ ...baseBody, discover: false, corrections: [{ observationId: OBS_2, value: "GS10" }] }),
      makeParams(NOTEBOOK_ID),
    );
    expect(correctVisualObservations).toHaveBeenCalledWith(expect.objectContaining({ boundEntityId: null }));
  });

  it("a correction failure never fails the confirm — count 0, nameplate still complete", async () => {
    vi.mocked(getNotebook).mockResolvedValue(boundNotebook);
    vi.mocked(correctVisualObservations).mockRejectedValue(new Error("visual correction race"));
    const res = await POST(
      makeReq({ ...baseBody, discover: false, corrections: [{ observationId: OBS_2, value: "GS10" }] }),
      makeParams(NOTEBOOK_ID),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; visualCorrectedCount: number; visualCorrectionFailed: boolean };
    expect(body.status).toBe("complete");
    expect(body.visualCorrectedCount).toBe(0);
    // Codex round 2 F1: the failure is NAMED so the client cannot read count 0
    // as "nothing to do" — the technician's edits did not land.
    expect(body.visualCorrectionFailed).toBe(true);
  });

  it("drops malformed correction entries (fail-safe shape guard)", async () => {
    vi.mocked(getNotebook).mockResolvedValue(boundNotebook);
    await POST(
      makeReq({
        ...baseBody,
        discover: false,
        corrections: [{ observationId: OBS_2, value: "GS10" }, { observationId: 7, value: "x" }, { value: "no id" }, null, "str"],
      }),
      makeParams(NOTEBOOK_ID),
    );
    expect(correctVisualObservations).toHaveBeenCalledWith(
      expect.objectContaining({ corrections: [{ observationId: OBS_2, value: "GS10" }] }),
    );
  });
});

// #4160 S7 (owner decision 2026-10-01 §2): with the acquisition flag on, the
// confirm-time search runs under the lifecycle, so a limit denial or an outage
// is RECORDED on the notebook and the chat's existing retry recovers it on the
// next question — the technician never repeats the nameplate flow.
describe("#4160 S7 — confirm-time acquisition is recorded for server-side recovery", () => {
  const limited = () => ({
    serviceAvailable: true, found: false, candidate: null, validated: false, isDirectPdf: false,
    oemHost: false, trustedDistributorHost: false, reason: "Daily manual-search limit reached for this user.",
    quotaExceeded: true, oemRequestUrl: null,
  });
  const unreachable = () => ({
    serviceAvailable: false, found: false, candidate: null, validated: false, isDirectPdf: false,
    oemHost: false, trustedDistributorHost: false, reason: "search service unavailable",
  });
  /** The notebook's OWN confirmed identity is the nameplate identity — the only
   *  case the chat's retry can recover (#4178 tracks components in other notebooks). */
  const sameMachine = () =>
    vi.mocked(getNotebook).mockResolvedValue({
      ...(notebook as object),
      manufacturer: "Allen-Bradley", model: "525", catalogNumber: "25B-D010N104", identityStatus: "user_confirmed",
    } as never);
  /** A tenant-context client. `claim` is "won" (gen g1) per mode: always, never (a live
   *  running search), or only for an EXPLICIT confirmation ($7 true — a terminal record). */
  const lifecycleDb = (mode: "wins" | "running" | "terminal", adoptedStamp?: Record<string, unknown>) => {
    const queries: { sql: string; params: unknown[] }[] = [];
    const impl = async (_t: string, fn: (c: unknown) => unknown) =>
      fn({
        query: vi.fn(async (sql: string, params: unknown[]) => {
          queries.push({ sql, params });
          if (/RETURNING manual_acquisition->>'gen'/.test(sql)) {
            const wins = mode === "wins" || (mode === "terminal" && params[6] === true);
            return { rowCount: wins ? 1 : 0, rows: wins ? [{ gen: "g1" }] : [] };
          }
          if (/^\s*SELECT manual_acquisition/.test(sql)) return { rows: [] };
          if (/\? 'adopted_identity'/.test(sql))
            return { rows: adoptedStamp ? [{ match_evidence: { adopted_identity: adoptedStamp } }] : [] };
          return { rowCount: 1, rows: [] };
        }),
      });
    vi.mocked(withTenantContext).mockImplementation(impl as never);
    return queries;
  };
  const withFlag = async (on: boolean, run: () => Promise<void>) => {
    const prev = process.env.MIRA_NOTEBOOK_MANUAL_ACQUISITION;
    // Owner decision 2026-11-07: unset is ON now, so "off" must set the exact
    // kill-switch value "0" rather than deleting the var.
    process.env.MIRA_NOTEBOOK_MANUAL_ACQUISITION = on ? "1" : "0";
    try {
      await run();
    } finally {
      if (prev === undefined) delete process.env.MIRA_NOTEBOOK_MANUAL_ACQUISITION;
      else process.env.MIRA_NOTEBOOK_MANUAL_ACQUISITION = prev;
    }
  };
  const claimed = (queries: { sql: string; params: unknown[] }[]) => queries.some((q) => /RETURNING manual_acquisition->>'gen'/.test(q.sql));
  const finishedState = (queries: { sql: string; params: unknown[] }[]) => {
    const q = queries.find((x) => /jsonb_set/.test(x.sql));
    return q ? (JSON.parse(q.params[2] as string) as { state: string }).state : null;
  };

  it("a limit denial at confirm (the notebook's own machine) is recorded as search_limit_reached and answered honestly", async () => {
    await withFlag(true, async () => {
      sameMachine();
      const queries = lifecycleDb("wins");
      vi.mocked(discoverManual).mockResolvedValue(limited() as never);
      const res = await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
      const body = await res.json();
      expect(body.status).toBe("search_limit_reached");
      expect(String(body.message)).not.toMatch(/tomorrow|no manual|couldn't find/i);
      expect(claimed(queries)).toBe(true);
      expect(finishedState(queries)).toBe("search_limit_reached");
    });
  });
  it("an outage at confirm is recorded as search_unavailable (retryable)", async () => {
    await withFlag(true, async () => {
      sameMachine();
      const queries = lifecycleDb("wins");
      vi.mocked(discoverManual).mockResolvedValue(unreachable() as never);
      const res = await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
      expect((await res.json()).status).toBe("search_unavailable");
      expect(finishedState(queries)).toBe("search_unavailable");
    });
  });
  // Codex r1 F2: an explicit confirmation over a TERMINAL record (e.g. an earlier
  // no_manual_found) owns a new generation and persists its real outcome.
  it("Codex r1 F2: re-confirming over a terminal record still records the new outcome", async () => {
    await withFlag(true, async () => {
      sameMachine();
      const queries = lifecycleDb("terminal");
      vi.mocked(discoverManual).mockResolvedValue(unreachable() as never);
      const res = await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
      expect((await res.json()).status).toBe("search_unavailable");
      expect(finishedState(queries)).toBe("search_unavailable");
    });
  });
  it("a LIVE running search for this key refuses the claim: the technician is still answered inline — once, unrecorded", async () => {
    await withFlag(true, async () => {
      sameMachine();
      const queries = lifecycleDb("running");
      vi.mocked(discoverManual).mockResolvedValue(limited() as never);
      const res = await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
      expect((await res.json()).status).toBe("search_limit_reached");
      expect(discoverManual).toHaveBeenCalledTimes(1);
      expect(finishedState(queries)).toBeNull();
    });
  });
  // #4178 (Pixel NO-GO, owner goal "easiest for techs"): on a BLANK notebook —
  // no maker, model or catalog, not confirmed, not bound to an asset — the
  // nameplate the technician just confirmed IS the machine's identity. It is
  // adopted, so the search is recorded and the chat's retry recovers it.
  describe("#4178 — a blank notebook adopts the confirmed nameplate identity", () => {
    const ASSET_UUID = "a5e70000-0000-4000-8000-000000000001";
    const blank = (extra: Record<string, unknown> = {}) =>
      vi.mocked(getNotebook).mockResolvedValue({
        ...(notebook as object),
        manufacturer: null, model: null, catalogNumber: null, identityStatus: "unknown", asset: null,
        ...extra,
      } as never);
    const adoption = (queries: { sql: string; params: unknown[] }[]) =>
      queries.find((q) => /UPDATE equipment_notebooks[\s\S]*identity_source_type = 'nameplate_image'/.test(q.sql));

    it("adopts maker/model/catalog (never the serial) and records the confirm-time search for recovery", async () => {
      await withFlag(true, async () => {
        blank();
        const queries = lifecycleDb("wins");
        vi.mocked(discoverManual).mockResolvedValue(limited() as never);
        const res = await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
        const body = await res.json();
        const a = adoption(queries);
        expect(a).toBeDefined();
        expect(a!.params).toEqual(expect.arrayContaining(["Allen-Bradley", "525", "25B-D010N104"]));
        expect(JSON.stringify(a!.params)).not.toContain("SN-99");
        // the WHERE re-checks blankness atomically (a parallel chat cannot be overwritten)
        expect(a!.sql).toMatch(/identity_status IN \('unknown', 'candidate'\)/);
        expect(a!.sql).toMatch(/equipment_entity_id IS NULL/);
        expect(body.status).toBe("search_limit_reached");
        expect(body.identityAdopted).toBe(true);
        expect(claimed(queries)).toBe(true);
        expect(finishedState(queries)).toBe("search_limit_reached");
      });
    });

    it("control: a notebook with its own identity is never renamed after a component", async () => {
      await withFlag(true, async () => {
        const queries = lifecycleDb("wins"); // default fixture: Nobody Inc / RIDE-1
        vi.mocked(discoverManual).mockResolvedValue(limited() as never);
        const body = await (await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID))).json();
        expect(adoption(queries)).toBeUndefined();
        expect(body.identityAdopted).toBeUndefined();
        expect(finishedState(queries)).toBeNull();
      });
    });

    it("control: a blank notebook BOUND to an asset is not adopted (the asset is the machine)", async () => {
      await withFlag(true, async () => {
        blank({ asset: { entityId: ASSET_UUID } });
        const queries = lifecycleDb("wins");
        vi.mocked(discoverManual).mockResolvedValue(limited() as never);
        await (await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID))).json();
        expect(adoption(queries)).toBeUndefined();
      });
    });

    it("control: a nameplate with a maker but no model or catalog is not adopted", async () => {
      await withFlag(true, async () => {
        blank();
        const queries = lifecycleDb("wins");
        vi.mocked(discoverManual).mockResolvedValue(limited() as never);
        await POST(makeReq({ ...baseBody, identity: { manufacturer: "Allen-Bradley" } }), makeParams(NOTEBOOK_ID));
        expect(adoption(queries)).toBeUndefined();
      });
    });

    it("adoption records WHICH photo named the notebook, in the same single UPDATE (no second write)", async () => {
      await withFlag(true, async () => {
        blank();
        const queries = lifecycleDb("wins");
        vi.mocked(discoverManual).mockResolvedValue(limited() as never);
        await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
        const a = adoption(queries)!;
        expect(a.sql).toMatch(/identity_source_ref = 'nameplate:' \|\| \$6::text/);
        expect(a.params[5]).toBe(PHOTO_FILE_ID);
        // provenance is never a separate, losable write on the source row
        expect(queries.some((q) => /adopted_identity/.test(q.sql))).toBe(false);
      });
    });

    // Codex #4191: correcting the SAME photo after an adoption moves the notebook
    // (and its recorded search) to the corrected identity. WHICH notebooks qualify
    // is decided inside the UPDATE (proven on real Postgres in
    // capabilities/__tests__/nameplate-identity-adoption.pg.test.ts); here the route
    // must ask, and act on the answer.
    describe("Codex #4191 — a correction of the adopting photo re-adopts", () => {
      const ADOPTED = { manufacturer: "Allen-Bradley", model: "525", catalogNumber: "25B-D010N104" };
      const CORRECTED = { manufacturer: "Allen-Bradley", model: "755", catalogNumber: "20G11NC022AA0NNNNN" };
      const adopted = (extra: Record<string, unknown> = {}) =>
        vi.mocked(getNotebook).mockResolvedValue({
          ...(notebook as object), ...ADOPTED, identityStatus: "user_confirmed", identitySourceType: "nameplate_image", asset: null,
          ...extra,
        } as never);
      const correct = () => makeReq({ ...baseBody, identity: { ...CORRECTED, serialNumber: "SN-99" } });

      it("a nameplate-sourced notebook asks the conditional UPDATE; when it moves, ITS search is recorded", async () => {
        await withFlag(true, async () => {
          adopted();
          const queries = lifecycleDb("wins");
          vi.mocked(discoverManual).mockResolvedValue(limited() as never);
          const body = await (await POST(correct(), makeParams(NOTEBOOK_ID))).json();
          const a = adoption(queries)!;
          expect(a.params).toEqual(expect.arrayContaining(["755", "20G11NC022AA0NNNNN", PHOTO_FILE_ID]));
          expect(JSON.stringify(a.params)).not.toContain("SN-99");
          expect(body.identityAdopted).toBe(true);
          expect(finishedState(queries)).toBe("search_limit_reached");
          const claim = queries.find((q) => /RETURNING manual_acquisition->>'gen'/.test(q.sql))!;
          expect(JSON.stringify(claim.params)).toContain("755");
        });
      });

      it("when the UPDATE refuses (another photo, an edit, a binding), the search stays inline and unrecorded", async () => {
        await withFlag(true, async () => {
          adopted();
          const queries = lifecycleDb("wins");
          const impl = vi.mocked(withTenantContext).getMockImplementation()!;
          vi.mocked(withTenantContext).mockImplementation((async (t: string, fn: (c: unknown) => unknown) =>
            impl(t, (async (c: unknown) => {
              const client = c as { query: (sql: string, params: unknown[]) => Promise<unknown> };
              const orig = client.query;
              client.query = vi.fn(async (sql: string, params: unknown[]) =>
                /identity_source_ref = 'nameplate:'/.test(sql) ? { rowCount: 0, rows: [] } : orig(sql, params),
              );
              return fn(client);
            }) as never)) as never);
          vi.mocked(discoverManual).mockResolvedValue(limited() as never);
          const body = await (await POST(correct(), makeParams(NOTEBOOK_ID))).json();
          expect(body.status).toBe("search_limit_reached");
          expect(body.identityAdopted).toBeUndefined();
          expect(finishedState(queries)).toBeNull();
        });
      });

      it("control: a notebook whose identity was TYPED is never sent to the adoption UPDATE", async () => {
        await withFlag(true, async () => {
          adopted({ identitySourceType: "user" });
          const queries = lifecycleDb("wins");
          vi.mocked(discoverManual).mockResolvedValue(limited() as never);
          await POST(correct(), makeParams(NOTEBOOK_ID));
          expect(adoption(queries)).toBeUndefined();
        });
      });
    });

    // Codex #4191 r3 F4: a failed identity save must not be followed by a search
    // under an identity that did not save. The phone already turns any non-2xx
    // into its error state ("Edit the details and try again"), and the same
    // confirm key replays straight back into this adoption.
    it("a database failure saving the identity is a retryable 503 — no manual search under an unsaved identity", async () => {
      await withFlag(true, async () => {
        blank();
        const queries = lifecycleDb("wins");
        const impl = vi.mocked(withTenantContext).getMockImplementation()!;
        vi.mocked(withTenantContext).mockImplementation((async (t: string, fn: (c: unknown) => unknown) =>
          impl(t, (async (c: unknown) => {
            const client = c as { query: (sql: string, params: unknown[]) => Promise<unknown> };
            const orig = client.query;
            client.query = vi.fn(async (sql: string, params: unknown[]) => {
              if (/identity_source_ref = 'nameplate:'/.test(sql)) throw new Error("connection reset");
              return orig(sql, params);
            });
            return fn(client);
          }) as never)) as never);
        vi.mocked(discoverManual).mockResolvedValue(limited() as never);
        const res = await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
        expect(res.status).toBe(503);
        const body = await res.json();
        expect(body).toMatchObject({ ok: false, error: "identity_save_failed", retryable: true });
        expect(discoverManual).not.toHaveBeenCalled();
        expect(claimed(queries)).toBe(false);
      });
    });

    it("a lost adoption race (row no longer blank) falls back to the inline, unrecorded search — never an error", async () => {
      await withFlag(true, async () => {
        blank();
        const queries = lifecycleDb("wins");
        const impl = vi.mocked(withTenantContext).getMockImplementation()!;
        vi.mocked(withTenantContext).mockImplementation((async (t: string, fn: (c: unknown) => unknown) =>
          impl(t, (async (c: unknown) => {
            const client = c as { query: (sql: string, params: unknown[]) => Promise<unknown> };
            const orig = client.query;
            client.query = vi.fn(async (sql: string, params: unknown[]) => {
              if (/identity_source_type = 'nameplate_image'/.test(sql)) {
                queries.push({ sql, params });
                return { rowCount: 0, rows: [] };
              }
              return orig(sql, params);
            });
            return fn(client);
          }) as never)) as never);
        vi.mocked(discoverManual).mockResolvedValue(limited() as never);
        const body = await (await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID))).json();
        expect(body.status).toBe("search_limit_reached");
        expect(body.identityAdopted).toBeUndefined();
        expect(finishedState(queries)).toBeNull();
      });
    });
  });

  // Codex r1 F1: a COMPONENT nameplate in a notebook whose own identity differs
  // (the default fixture: Nobody Inc / RIDE-1 vs Allen-Bradley / 525) is not
  // recorded on the notebook-level record — the chat's retry could not consume
  // it and the notebook's own search would overwrite it. Inline, as before.
  // Tracked in #4178.
  it("Codex r1 F1: a component nameplate in a differently-identified notebook stays inline and unrecorded", async () => {
    await withFlag(true, async () => {
      const queries = lifecycleDb("wins");
      vi.mocked(discoverManual).mockResolvedValue(limited() as never);
      const res = await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
      expect((await res.json()).status).toBe("search_limit_reached");
      expect(claimed(queries)).toBe(false);
      expect(finishedState(queries)).toBeNull();
    });
  });
  // Updated for #4178: a BLANK unbound notebook now adopts the nameplate and IS
  // recorded (see the #4178 block). An unbound notebook that already names a
  // DIFFERENT machine still stays inline and unrecorded — Codex r1 F1 holds.
  it("Codex r1 F1: an unbound notebook naming a different machine stays inline and unrecorded", async () => {
    await withFlag(true, async () => {
      vi.mocked(getNotebook).mockResolvedValue({ ...(notebook as object), manufacturer: "Nobody Inc", model: "RIDE-1", identityStatus: "unknown", asset: null } as never);
      const queries = lifecycleDb("wins");
      vi.mocked(discoverManual).mockResolvedValue(limited() as never);
      await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
      expect(claimed(queries)).toBe(false);
    });
  });
  it("flag off: exactly today's inline search — no lifecycle record", async () => {
    await withFlag(false, async () => {
      sameMachine();
      const queries = lifecycleDb("wins");
      vi.mocked(discoverManual).mockResolvedValue(limited() as never);
      const res = await POST(makeReq(baseBody), makeParams(NOTEBOOK_ID));
      expect((await res.json()).status).toBe("search_limit_reached");
      expect(claimed(queries)).toBe(false);
      expect(finishedState(queries)).toBeNull();
    });
  });

  it("F4: stale reviewedManualSha256 does not claim acquisition or block a subsequent automatic acquisition", async () => {
    const gs10Identity = { manufacturer: "AutomationDirect.com", model: "GS11N-20P2" };
    const currentReviewed = reviewedManualFor(gs10Identity)!;
    const olderDigest = "0".repeat(64);
    await withFlag(true, async () => {
      vi.mocked(getNotebook).mockResolvedValue({
        ...(notebook as object),
        manufacturer: gs10Identity.manufacturer,
        model: gs10Identity.model,
        catalogNumber: null,
        identityStatus: "user_confirmed",
      } as never);
      const queries = lifecycleDb("wins");

      const staleRes = await POST(
        makeReq({ ...baseBody, identity: gs10Identity, reviewedManualSha256: olderDigest }),
        makeParams(NOTEBOOK_ID),
      );
      const staleBody = await staleRes.json();
      expect(staleBody.status).toBe("reviewed_manual_unavailable");
      expect(staleBody.staleSuggestion).toBe(true);
      expect(staleBody.manualSuggestion).toEqual({
        title: currentReviewed.title,
        sha256: currentReviewed.sha256,
      });
      expect(claimed(queries)).toBe(false);
      expect(finishedState(queries)).toBeNull();

      // Subsequent acquisition using the refreshed suggestion claims and completes normally.
      vi.mocked(findIndexedWorkspaceFile).mockResolvedValue({
        fileId: MANUAL_FILE_ID, uploadId: MANUAL_DOC_ID, reused: true,
      });
      vi.mocked(listSources).mockResolvedValue([{ docId: MANUAL_DOC_ID, searchable: true } as never]);
      const baseImpl = vi.mocked(withTenantContext).getMockImplementation()!;
      const manualChunks = [
        { content: "DURApulse GS10 Drive User Manual\nOriginal Instructions", page: 1 },
        { content: "Warnings and Trademarks", page: 3 },
        { content: "AutomationDirect GS10 Drives. Model Name: GS11N-20P2 GS11N-20P5.", page: 26 },
      ];
      vi.mocked(withTenantContext).mockImplementation((async (t: string, fn: (c: unknown) => unknown) =>
        baseImpl(t, (async (c: unknown) => {
          const client = c as { query: (sql: string, params: unknown[]) => Promise<unknown> };
          const orig = client.query;
          client.query = vi.fn(async (sql: string, params: unknown[]) => {
            if (/^\s*SELECT\b[\s\S]*prior_doc_id/.test(sql)) {
              return { rows: [{ prior_doc: null, prior_file: null }] };
            }
            if (sql.includes("UPDATE equipment_notebook_sources")) {
              const [tenant, nb, doc, matchState, enabledByDefault, evidence] =
                params as [string, string, string, "candidate" | "verified", boolean, string];
              const updated = await setSourceState(tenant, nb, doc, {
                matchState, enabledByDefault, matchEvidence: JSON.parse(evidence),
              });
              return { rows: updated ? [{ match_state: matchState, enabled_by_default: enabledByDefault }] : [] };
            }
            if (sql.includes("SELECT content, source_page")) {
              return { rows: manualChunks.map(({ content, page }) => ({ content, source_page: page })) };
            }
            return orig(sql, params);
          });
          return fn(client);
        }) as never)) as never);
      const nextRes = await POST(
        makeReq({ ...baseBody, identity: gs10Identity, reviewedManualSha256: staleBody.manualSuggestion.sha256 }),
        makeParams(NOTEBOOK_ID),
      );
      const nextBody = await nextRes.json();
      expect(nextBody.status).toBe("complete");
      expect(nextBody.manual?.docId).toBe(MANUAL_DOC_ID);
      expect(claimed(queries)).toBe(true);
      expect(finishedState(queries)).toBe("complete");
    });
  });
});
