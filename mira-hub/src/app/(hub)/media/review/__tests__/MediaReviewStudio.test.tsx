import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  buildMissingFootageShotList,
  type MediaAssetRecord,
  type MediaChapterRecord,
} from "@/lib/media-clips/service";
import {
  buildDraftUploadPayload,
  fetchAssetClipLookup,
  getApprovalGateStatus,
  MediaReviewStudio,
  submitDraftClip,
  submitMediaApproval,
  submitOfflineManifestCheck,
  type DraftClipQueueItem,
  type ManifestCheckResponse,
} from "../MediaReviewStudio";

const TENANT_ID = "00000000-0000-0000-0000-000000000099";
const CLIP_V1_ID = "11111111-1111-1111-1111-111111111111";
const CLIP_V2_ID = "22222222-2222-2222-2222-222222222222";
const CLIP_REVOKED_ID = "33333333-3333-3333-3333-333333333333";
const CLIP_EXPIRED_ID = "44444444-4444-4444-4444-444444444444";
const SHA_V1 = "a".repeat(64);
const SHA_V2 = "b".repeat(64);
const SHA_REVOKED = "c".repeat(64);

function makeDraftAsset(overrides: Partial<MediaAssetRecord> = {}): MediaAssetRecord {
  return {
    id: CLIP_V1_ID,
    tenant_id: TENANT_ID,
    asset_id: "CV-101",
    source_type: "recorded_walkthrough",
    title: "CV-101 5-Min Walkaround + PE-101 PM",
    storage_key: "media/cv101/walkaround-v1.mp4",
    sha256: SHA_V1,
    duration_ms: 300_000,
    version: 1,
    status: "draft",
    supersedes_id: null,
    redaction_verified: false,
    rights_release_ref: null,
    approved_by: null,
    approved_at: null,
    expires_at: null,
    created_by: "mike@factorylm.com",
    created_at: "2026-12-23T08:00:00.000Z",
    ...overrides,
  };
}

function makeChapter(overrides: Partial<MediaChapterRecord> = {}): MediaChapterRecord {
  return {
    id: "55555555-5555-5555-5555-555555555555",
    tenant_id: TENANT_ID,
    media_asset_id: CLIP_V1_ID,
    component_id: "PE-101",
    model_revision: "REV-B",
    procedure_template_id: "pm-pe101-sensor",
    step_number: 2,
    shot_type: "pm_step",
    start_ms: 18_000,
    end_ms: 30_000,
    caption_text: "Wipe PE-101 emitter lens and confirm steady green alignment LED.",
    landmark_note: "CV-101 infeed rail left bracket",
    created_at: "2026-12-23T08:00:00.000Z",
    ...overrides,
  };
}

function makeDraftQueueItem(overrides: Partial<MediaAssetRecord> = {}): DraftClipQueueItem {
  return {
    media_asset: makeDraftAsset(overrides),
    chapters: [makeChapter()],
    redacted_transcript_preview: "Inspect PE-101 on CV-101 after E-stop verification.",
  };
}

function extractTagByTestId(html: string, testId: string): string {
  const re = new RegExp(`<[^>]*data-testid="${testId}"[^>]*>`);
  const match = html.match(re);
  expect(match, `expected element with data-testid="${testId}"`).not.toBeNull();
  return match![0];
}

function hasDisabledAttr(tag: string): boolean {
  // Match HTML boolean `disabled` attribute (React SSR emits `disabled=""`), not Tailwind `disabled:*` classes.
  const withoutClasses = tag.replace(/class="[^"]*"/g, "");
  return /\sdisabled(?:=""|\s|>)/.test(withoutClasses);
}

describe("MediaReviewStudio — Tab 1: Upload Draft & Live Transcript Redaction", () => {
  it("restricts source_type strictly to verified real-world types and prohibits AI-generated video", () => {
    const html = renderToStaticMarkup(<MediaReviewStudio initialTab="upload" />);

    expect(html).toContain('value="recorded_walkthrough"');
    expect(html).toContain('value="licensed_oem_video"');
    expect(html).toContain('value="annotated_manual"');
    expect(html).toContain('value="cad_schematic"');
    expect(html).not.toContain('value="ai_generated"');
    expect(html).toContain("AI-generated video is strictly prohibited");

    // Chapter builder exposes required shot types & fields
    expect(html).toContain('value="locate_wide"');
    expect(html).toContain('value="locate_closeup"');
    expect(html).toContain('value="pm_step"');
    expect(html).toContain('value="safety_gate"');
    expect(html).toContain("Component ID *");
    expect(html).toContain("Model Revision");
    expect(html).toContain("Landmark Note");
  });

  it("displays live redacted transcript preview scrubbing IPs, MACs, tokens, passwords, and serials", () => {
    const syntheticKey = ["sk", "live", "synthetic00001234"].join("_");
    const rawNarration =
      "Walk up to CV-101 HMI at 10.42.8.15:502 MAC 00:1A:2B:3C:4D:5E with Authorization: Bearer tok12345 " +
      `password=PlantPass99! api_key=${syntheticKey} S/N: AB12-3456-9999 then check PE-101.`;

    const html = renderToStaticMarkup(
      <MediaReviewStudio initialTab="upload" initialRawTranscript={rawNarration} />,
    );

    const previewMatch = html.match(
      /data-testid="live-redacted-transcript"[^>]*>([\s\S]*?)<\/div>/,
    );
    expect(previewMatch).not.toBeNull();
    const previewText = previewMatch![1];

    expect(previewText).not.toContain("10.42.8.15");
    expect(previewText).not.toContain("00:1A:2B:3C:4D:5E");
    expect(previewText).not.toContain("tok12345");
    expect(previewText).not.toContain("PlantPass99!");
    expect(previewText).not.toContain(syntheticKey);
    expect(previewText).not.toContain("AB12-3456-9999");

    expect(previewText).toContain("[REDACTED_IP]");
    expect(previewText).toContain("[REDACTED_MAC]");
    expect(previewText).toContain("Bearer [REDACTED_TOKEN]");
    expect(previewText).toContain("[REDACTED_SECRET]");
    expect(previewText).toContain("[REDACTED_SERIAL]");
    expect(previewText).toContain("CV-101");
    expect(previewText).toContain("PE-101");
    expect(html).toContain('data-testid="redaction-active-badge"');
  });

  it("buildDraftUploadPayload validates input and submitDraftClip posts to /api/assets/[id]/clips", async () => {
    const bad = buildDraftUploadPayload({
      assetId: "CV-101",
      sourceType: "ai_generated" as never,
      title: "",
      storageKey: "",
      sha256: "not-a-sha",
      durationMs: "0",
      rawTranscript: "",
      chapters: [
        {
          id: "c1",
          shot_type: "pm_step",
          start_ms: "10000",
          end_ms: "5000",
          component_id: "",
          model_revision: "",
          procedure_template_id: "",
          step_number: "",
          landmark_note: "",
          caption_text: "",
        },
      ],
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.errors.length).toBeGreaterThanOrEqual(5);
    }

    const mockFetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          media_asset: makeDraftAsset(),
          chapters: [makeChapter()],
        }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      ),
    );

    const created = await submitDraftClip(
      {
        assetId: "CV-101",
        sourceType: "recorded_walkthrough",
        title: "CV-101 Walkaround 192.168.1.50",
        storageKey: "media/cv101/walkaround-v1.mp4",
        sha256: SHA_V1,
        durationMs: "300000",
        rawTranscript: "Check PE-101 IP 192.168.1.50",
        chapters: [
          {
            id: "c1",
            shot_type: "pm_step",
            start_ms: "18000",
            end_ms: "30000",
            component_id: "PE-101",
            model_revision: "REV-B",
            procedure_template_id: "pm-pe101-sensor",
            step_number: "2",
            landmark_note: "Panel near 10.0.0.4",
            caption_text: "Clean PE-101 lens (ignore password=Hidden123)",
          },
        ],
      },
      mockFetch as unknown as typeof fetch,
    );

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe("/hub/api/assets/CV-101/clips");
    expect(init.method).toBe("POST");

    const sentBody = JSON.parse(init.body as string);
    expect(sentBody.source_type).toBe("recorded_walkthrough");
    expect(sentBody.title).toContain("[REDACTED_IP]");
    expect(sentBody.chapters[0].caption_text).toContain("[REDACTED_SECRET]");
    expect(sentBody.chapters[0].caption_text).not.toContain("Hidden123");
    expect(sentBody.chapters[0].landmark_note).toContain("[REDACTED_IP]");

    expect(created.media_asset.status).toBe("draft");
    expect(created.redacted_transcript_preview).toContain("[REDACTED_IP]");
  });
});

describe("MediaReviewStudio — Tab 2: Fail-Closed Approval Gate & Submission", () => {
  it("disables Approve Immutable Revision button until redaction, rights release, and reviewer are filled", () => {
    const draft = makeDraftQueueItem();

    // Case 1: Nothing checked/filled -> disabled
    const htmlEmpty = renderToStaticMarkup(
      <MediaReviewStudio initialTab="approve" initialDrafts={[draft]} />,
    );
    expect(hasDisabledAttr(extractTagByTestId(htmlEmpty, "approve-immutable-button"))).toBe(true);
    expect(htmlEmpty).toContain('data-testid="approval-gate-blockers"');

    // Case 2: Rights + reviewer filled, but redaction checkbox NOT verified -> still disabled
    const htmlNoRedaction = renderToStaticMarkup(
      <MediaReviewStudio
        initialTab="approve"
        initialDrafts={[draft]}
        initialApprovalForm={{
          redactionVerified: false,
          rightsReleaseRef: "SITE-MEDIA-REL-2026-01",
          reviewerName: "Mike Harper",
        }}
      />,
    );
    expect(hasDisabledAttr(extractTagByTestId(htmlNoRedaction, "approve-immutable-button"))).toBe(
      true,
    );

    // Case 3: Redaction checked, but missing rights release -> still disabled
    const htmlNoRights = renderToStaticMarkup(
      <MediaReviewStudio
        initialTab="approve"
        initialDrafts={[draft]}
        initialApprovalForm={{
          redactionVerified: true,
          rightsReleaseRef: "",
          reviewerName: "Mike Harper",
        }}
      />,
    );
    expect(hasDisabledAttr(extractTagByTestId(htmlNoRights, "approve-immutable-button"))).toBe(
      true,
    );

    // Case 4: All gates satisfied -> button enabled!
    const htmlReady = renderToStaticMarkup(
      <MediaReviewStudio
        initialTab="approve"
        initialDrafts={[draft]}
        initialApprovalForm={{
          redactionVerified: true,
          rightsReleaseRef: "SITE-MEDIA-REL-2026-01",
          reviewerName: "Mike Harper",
        }}
      />,
    );
    expect(hasDisabledAttr(extractTagByTestId(htmlReady, "approve-immutable-button"))).toBe(false);
    expect(htmlReady).not.toContain('data-testid="approval-gate-blockers"');
  });

  it("renders newly minted vN, verified SHA-256, and superseded prior revision IDs after approval", () => {
    const approvedV2 = makeDraftAsset({
      id: CLIP_V2_ID,
      sha256: SHA_V2,
      version: 2,
      status: "approved",
      supersedes_id: CLIP_V1_ID,
      redaction_verified: true,
      rights_release_ref: "SITE-MEDIA-REL-2026-01",
      approved_by: "Mike Harper",
      approved_at: "2026-12-23T09:10:00.000Z",
    });

    const html = renderToStaticMarkup(
      <MediaReviewStudio
        initialTab="approve"
        initialDrafts={[makeDraftQueueItem({ id: CLIP_V2_ID, sha256: SHA_V2, status: "approved", version: 2 })]}
        initialApprovalResult={{
          approved: approvedV2,
          superseded_ids: [CLIP_V1_ID],
        }}
      />,
    );

    expect(html).toContain('data-testid="approval-result-card"');
    expect(html).toContain("Immutable Revision Approved: v2");
    expect(html).toContain(SHA_V2);
    expect(html).toContain(CLIP_V1_ID);
    expect(html).toContain("SITE-MEDIA-REL-2026-01");
  });

  it("submitMediaApproval enforces fail-closed gate and posts to /api/media/[id]/approve", async () => {
    const draft = makeDraftAsset();
    const blocked = getApprovalGateStatus({
      draft,
      redactionVerified: false,
      rightsReleaseRef: "SITE-MEDIA-REL-2026-01",
      reviewerName: "Mike Harper",
      sha256: SHA_V1,
    });
    expect(blocked.ok).toBe(false);

    const mockFetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          approved: makeDraftAsset({
            id: CLIP_V2_ID,
            sha256: SHA_V2,
            version: 2,
            status: "approved",
            supersedes_id: CLIP_V1_ID,
            redaction_verified: true,
            rights_release_ref: "SITE-MEDIA-REL-2026-01",
            approved_by: "Mike Harper",
            approved_at: "2026-12-23T09:10:00.000Z",
          }),
          superseded_ids: [CLIP_V1_ID],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const res = await submitMediaApproval(
      {
        clipId: CLIP_V2_ID,
        approvedBy: "Mike Harper",
        rightsReleaseRef: "SITE-MEDIA-REL-2026-01",
        redactionVerified: true,
        sha256: SHA_V2,
      },
      mockFetch as unknown as typeof fetch,
    );

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe(`/hub/api/media/${CLIP_V2_ID}/approve`);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      approved_by: "Mike Harper",
      rights_release_ref: "SITE-MEDIA-REL-2026-01",
      redaction_verified: true,
      sha256: SHA_V2,
    });
    expect(res.approved.version).toBe(2);
    expect(res.superseded_ids).toEqual([CLIP_V1_ID]);
  });
});

describe("MediaReviewStudio — Tab 3: Missing-Footage 3-Shot Card & Offline Manifest Revocation", () => {
  it("renders structured 3-Shot Capture Card when approved footage is missing", () => {
    const shotList = buildMissingFootageShotList({
      assetId: "CV-101",
      componentId: "PE-101",
      modelRevision: "REV-B",
    });

    const html = renderToStaticMarkup(
      <MediaReviewStudio
        initialTab="lookup"
        initialLookupResult={{
          asset_id: "CV-101",
          component_id: "PE-101",
          found: false,
          clip: null,
          missing_footage_shot_list: shotList,
        }}
      />,
    );

    expect(html).toContain('data-testid="missing-footage-3-shot-card"');
    expect(html).toContain('data-testid="shot-card-1"');
    expect(html).toContain('data-testid="shot-card-2"');
    expect(html).toContain('data-testid="shot-card-3"');
    expect(html).toContain("locate_wide");
    expect(html).toContain("locate_closeup");
    expect(html).toContain("pm_step");
    expect(html).toContain("5s wide locating shot with asset tag");
    expect(html).toContain("5s component &amp; nameplate close-up");
    expect(html).toContain("10s step demonstration");
  });

  it("renders approved clip + chapter when lookup finds a matching revision", () => {
    const approved = makeDraftAsset({
      status: "approved",
      version: 1,
      redaction_verified: true,
      rights_release_ref: "SITE-MEDIA-REL-2026-01",
      approved_by: "Mike Harper",
      approved_at: "2026-12-23T09:10:00.000Z",
    });

    const html = renderToStaticMarkup(
      <MediaReviewStudio
        initialTab="lookup"
        initialLookupResult={{
          asset_id: "CV-101",
          component_id: "PE-101",
          found: true,
          clip: {
            asset: approved,
            chapter: makeChapter(),
            matched_version: 1,
          },
          missing_footage_shot_list: null,
        }}
      />,
    );

    expect(html).toContain('data-testid="approved-clip-result"');
    expect(html).toContain("Approved v1");
    expect(html).toContain("Wipe PE-101 emitter lens");
    expect(html).toContain("SITE-MEDIA-REL-2026-01");
  });

  it("renders offline manifest revocation output distinguishing valid vs must_delete (revoked/superseded/expired)", () => {
    const manifestResult: ManifestCheckResponse = {
      checked_at: "2026-12-23T09:15:00.000Z",
      must_delete_ids: [CLIP_V1_ID, CLIP_REVOKED_ID, CLIP_EXPIRED_ID],
      results: [
        {
          id: CLIP_V2_ID,
          status: "valid",
          must_delete: false,
          reason: null,
          latest_approved_id: CLIP_V2_ID,
          latest_approved_sha256: SHA_V2,
          latest_approved_version: 2,
        },
        {
          id: CLIP_V1_ID,
          status: "superseded",
          must_delete: true,
          reason: "Clip has been superseded by a newer approved revision",
          latest_approved_id: CLIP_V2_ID,
          latest_approved_sha256: SHA_V2,
          latest_approved_version: 2,
        },
        {
          id: CLIP_REVOKED_ID,
          status: "revoked",
          must_delete: true,
          reason: "Clip has been revoked",
          latest_approved_id: CLIP_V2_ID,
          latest_approved_sha256: SHA_V2,
          latest_approved_version: 2,
        },
        {
          id: CLIP_EXPIRED_ID,
          status: "expired",
          must_delete: true,
          reason: "Clip approval has expired",
          latest_approved_id: null,
          latest_approved_sha256: null,
          latest_approved_version: null,
        },
      ],
    };

    const html = renderToStaticMarkup(
      <MediaReviewStudio initialTab="lookup" initialManifestResult={manifestResult} />,
    );

    expect(html).toContain('data-testid="manifest-check-results"');
    expect(html).toContain("1 valid");
    expect(html).toContain("3 must_delete");
    expect(html).toContain("keep cached");
    expect(html).toContain("superseded");
    expect(html).toContain("revoked");
    expect(html).toContain("expired");
    expect(html).toContain("Clip has been superseded by a newer approved revision");
    expect(html).toContain("Clip has been revoked");
    expect(html).toContain("Clip approval has expired");
    expect(html).toContain(`Replacement available: ${CLIP_V2_ID} (v2)`);
  });

  it("fetchAssetClipLookup & submitOfflineManifestCheck call the live Hub API routes with expected payloads", async () => {
    const lookupFetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          asset_id: "CV-101",
          component_id: "PE-101",
          found: false,
          clip: null,
          missing_footage_shot_list: buildMissingFootageShotList({
            assetId: "CV-101",
            componentId: "PE-101",
            modelRevision: "REV-B",
          }),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const lookupData = await fetchAssetClipLookup(
      {
        assetId: "CV-101",
        componentId: "PE-101",
        modelRevision: "REV-B",
        stepNumber: "2",
      },
      lookupFetch as unknown as typeof fetch,
    );

    expect(lookupFetch).toHaveBeenCalledWith(
      "/hub/api/assets/CV-101/clips?component_id=PE-101&model_revision=REV-B&step_number=2",
      { cache: "no-store" },
    );
    expect(lookupData.found).toBe(false);
    expect(lookupData.missing_footage_shot_list).toHaveLength(3);

    const manifestFetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          checked_at: "2026-12-23T09:15:00.000Z",
          must_delete_ids: [CLIP_REVOKED_ID],
          results: [
            {
              id: CLIP_V2_ID,
              status: "valid",
              must_delete: false,
              reason: null,
              latest_approved_id: CLIP_V2_ID,
              latest_approved_sha256: SHA_V2,
              latest_approved_version: 2,
            },
            {
              id: CLIP_REVOKED_ID,
              status: "revoked",
              must_delete: true,
              reason: "SHA-256 digest mismatch with approved server artifact",
              latest_approved_id: CLIP_V2_ID,
              latest_approved_sha256: SHA_V2,
              latest_approved_version: 2,
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const manifestData = await submitOfflineManifestCheck(
      [
        { id: CLIP_V2_ID, sha256: SHA_V2, version: "2" },
        { id: CLIP_REVOKED_ID, sha256: SHA_REVOKED, version: "1" },
      ],
      manifestFetch as unknown as typeof fetch,
    );

    expect(manifestFetch).toHaveBeenCalledTimes(1);
    const [mUrl, mInit] = manifestFetch.mock.calls[0];
    expect(mUrl).toBe("/hub/api/media/manifest-check");
    expect(mInit.method).toBe("POST");
    expect(JSON.parse(mInit.body as string)).toEqual({
      entries: [
        { id: CLIP_V2_ID, sha256: SHA_V2, version: 2 },
        { id: CLIP_REVOKED_ID, sha256: SHA_REVOKED, version: 1 },
      ],
    });
    expect(manifestData.must_delete_ids).toEqual([CLIP_REVOKED_ID]);
    expect(manifestData.results.map((r) => r.status)).toEqual(["valid", "revoked"]);
  });
});
