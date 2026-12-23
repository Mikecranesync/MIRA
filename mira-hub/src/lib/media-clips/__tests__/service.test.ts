import { describe, expect, it } from "vitest";
import {
  approveMediaRevision,
  checkOfflineManifest,
  MediaApprovalError,
  redactClipTranscript,
  resolveApprovedClip,
  validateApprovalRequest,
  type MediaAssetRecord,
  type MediaChapterRecord,
} from "@/lib/media-clips/service";

const TENANT_A = "00000000-0000-0000-0000-00000000000a";
const TENANT_B = "00000000-0000-0000-0000-00000000000b";
const SHA_V1 = "a".repeat(64);
const SHA_V2 = "b".repeat(64);
const SHA_OTHER = "c".repeat(64);

function makeAsset(overrides: Partial<MediaAssetRecord> = {}): MediaAssetRecord {
  return {
    id: "11111111-1111-1111-1111-111111111111",
    tenant_id: TENANT_A,
    asset_id: "CV-101",
    source_type: "recorded_walkthrough",
    title: "CV-101 VFD Panel Walkthrough",
    storage_key: "media/cv101/v1.mp4",
    sha256: SHA_V1,
    duration_ms: 25_000,
    version: 1,
    status: "draft",
    supersedes_id: null,
    redaction_verified: false,
    rights_release_ref: null,
    approved_by: null,
    approved_at: null,
    expires_at: null,
    created_by: "tech@plant.io",
    created_at: "2026-12-20T10:00:00.000Z",
    ...overrides,
  };
}

function makeChapter(overrides: Partial<MediaChapterRecord> = {}): MediaChapterRecord {
  return {
    id: "22222222-2222-2222-2222-222222222222",
    tenant_id: TENANT_A,
    media_asset_id: "11111111-1111-1111-1111-111111111111",
    component_id: "VFD-GS10",
    model_revision: "REV-B",
    procedure_template_id: "pm-vfd-fan",
    step_number: 2,
    shot_type: "pm_step",
    start_ms: 5_000,
    end_ms: 15_000,
    caption_text: "Inspect DC bus cooling fan",
    landmark_note: "Lower-right cabinet door",
    created_at: "2026-12-20T10:00:00.000Z",
    ...overrides,
  };
}

describe("redactClipTranscript", () => {
  it("scrubs IPv4, MAC addresses, bearer tokens, passwords, and serial-like secrets", () => {
    const fakeApiKey = ["sk", "live", "9876543210abcd"].join("_");
    const raw =
      "Connect PLC at 192.168.10.42:502 MAC 00:1A:2B:3C:4D:5E with Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc " +
      `password=SuperSecret99! api_key:${fakeApiKey} S/N: AB12-3456-9999 SN-994827-XYZ123 on CV-101 GS10.`;
    const cleaned = redactClipTranscript(raw);

    expect(cleaned).not.toContain("192.168.10.42");
    expect(cleaned).not.toContain("00:1A:2B:3C:4D:5E");
    expect(cleaned).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(cleaned).not.toContain("SuperSecret99!");
    expect(cleaned).not.toContain(fakeApiKey);
    expect(cleaned).not.toContain("AB12-3456-9999");
    expect(cleaned).not.toContain("SN-994827-XYZ123");

    expect(cleaned).toContain("[REDACTED_IP]");
    expect(cleaned).toContain("[REDACTED_MAC]");
    expect(cleaned).toContain("Bearer [REDACTED_TOKEN]");
    expect(cleaned).toContain("[REDACTED_SECRET]");
    expect(cleaned).toContain("[REDACTED_SERIAL]");
    // Preserves non-secret equipment references
    expect(cleaned).toContain("CV-101");
    expect(cleaned).toContain("GS10");
  });
});

describe("validateApprovalRequest & approveMediaRevision", () => {
  it("fails closed when any governance field is missing or unverified", () => {
    const missingAll = validateApprovalRequest({});
    expect(missingAll.ok).toBe(false);
    expect(missingAll.errors.length).toBeGreaterThanOrEqual(4);

    const falseRedaction = validateApprovalRequest({
      approvedBy: "lead@plant.io",
      rightsReleaseRef: "REL-2026-01",
      redactionVerified: false,
      sha256: SHA_V1,
    });
    expect(falseRedaction.ok).toBe(false);
    expect(falseRedaction.errors).toContain("redactionVerified must be explicitly true");

    const badSha = validateApprovalRequest({
      approvedBy: "lead@plant.io",
      rightsReleaseRef: "REL-2026-01",
      redactionVerified: true,
      sha256: "not-a-sha",
    });
    expect(badSha.ok).toBe(false);
  });

  it("rejects mismatched draft sha256 or non-draft revisions", () => {
    const draft = makeAsset({ sha256: SHA_V1, status: "draft" });
    expect(() =>
      approveMediaRevision([], draft, {
        approvedBy: "lead@plant.io",
        rightsReleaseRef: "REL-1",
        redactionVerified: true,
        sha256: SHA_V2,
      }),
    ).toThrow(MediaApprovalError);

    const alreadyRevoked = makeAsset({ status: "revoked" });
    expect(() =>
      approveMediaRevision([], alreadyRevoked, {
        approvedBy: "lead@plant.io",
        rightsReleaseRef: "REL-1",
        redactionVerified: true,
        sha256: SHA_V1,
      }),
    ).toThrow(MediaApprovalError);
  });

  it("promotes draft to immutable vN and automatically marks prior approved revision superseded", () => {
    const v1Approved = makeAsset({
      id: "11111111-1111-1111-1111-111111111111",
      version: 1,
      status: "approved",
      sha256: SHA_V1,
      redaction_verified: true,
      rights_release_ref: "REL-1",
      approved_by: "lead@plant.io",
      approved_at: "2026-12-20T12:00:00.000Z",
    });
    const v2Draft = makeAsset({
      id: "33333333-3333-3333-3333-333333333333",
      version: 1,
      status: "draft",
      sha256: SHA_V2,
    });

    const result = approveMediaRevision([v1Approved], v2Draft, {
      approvedBy: "safety-mgr@plant.io",
      rightsReleaseRef: "REL-2026-02",
      redactionVerified: true,
      sha256: SHA_V2,
      approvedAt: "2026-12-23T08:00:00.000Z",
    });

    expect(result.approved.version).toBe(2);
    expect(result.approved.status).toBe("approved");
    expect(result.approved.supersedes_id).toBe(v1Approved.id);
    expect(result.approved.sha256).toBe(SHA_V2);
    expect(result.superseded).toHaveLength(1);
    expect(result.superseded[0]).toMatchObject({
      id: v1Approved.id,
      status: "superseded",
    });
    // Immutability check: original inputs unchanged
    expect(v1Approved.status).toBe("approved");
    expect(v2Draft.status).toBe("draft");
  });
});

describe("resolveApprovedClip", () => {
  const NOW = new Date("2026-12-23T08:00:00.000Z");

  it("serves only exact tenant + asset + component + modelRevision with status=approved", () => {
    const approvedV2 = makeAsset({
      id: "44444444-4444-4444-4444-444444444444",
      version: 2,
      status: "approved",
      sha256: SHA_V2,
      redaction_verified: true,
      rights_release_ref: "REL-2",
      approved_by: "lead@plant.io",
      approved_at: "2026-12-22T08:00:00.000Z",
    });
    const ch = makeChapter({
      media_asset_id: approvedV2.id,
      component_id: "VFD-GS10",
      model_revision: "REV-B",
    });

    const hit = resolveApprovedClip([{ asset: approvedV2, chapters: [ch] }], {
      tenantId: TENANT_A,
      assetId: "CV-101",
      componentId: "VFD-GS10",
      modelRevision: "REV-B",
      now: NOW,
    });
    expect(hit.found).toBe(true);
    if (hit.found) {
      expect(hit.clip.asset.id).toBe(approvedV2.id);
      expect(hit.clip.matched_version).toBe(2);
      expect(hit.missing_footage_shot_list).toBeNull();
    }

    // Wrong tenant, wrong asset, wrong component, wrong modelRevision all fail closed
    for (const badQuery of [
      { tenantId: TENANT_B, assetId: "CV-101", componentId: "VFD-GS10", modelRevision: "REV-B" },
      { tenantId: TENANT_A, assetId: "CV-999", componentId: "VFD-GS10", modelRevision: "REV-B" },
      { tenantId: TENANT_A, assetId: "CV-101", componentId: "OTHER-COMP", modelRevision: "REV-B" },
      { tenantId: TENANT_A, assetId: "CV-101", componentId: "VFD-GS10", modelRevision: "REV-C" },
    ]) {
      const miss = resolveApprovedClip([{ asset: approvedV2, chapters: [ch] }], {
        ...badQuery,
        now: NOW,
      });
      expect(miss.found).toBe(false);
      if (!miss.found) {
        expect(miss.missing_footage_shot_list).toHaveLength(3);
        expect(miss.missing_footage_shot_list.map((s) => s.duration_seconds)).toEqual([5, 5, 10]);
        expect(miss.missing_footage_shot_list.map((s) => s.shot_type)).toEqual([
          "locate_wide",
          "locate_closeup",
          "pm_step",
        ]);
      }
    }
  });

  it("NEVER serves draft, superseded, retired, revoked, or expired clips", () => {
    const blockedStatuses = ["draft", "superseded", "retired", "revoked"] as const;
    for (const status of blockedStatuses) {
      const asset = makeAsset({
        status,
        redaction_verified: true,
        rights_release_ref: "REL-1",
        approved_by: "lead@plant.io",
        approved_at: "2026-12-20T00:00:00.000Z",
      });
      const ch = makeChapter({ media_asset_id: asset.id });
      const res = resolveApprovedClip([{ asset, chapters: [ch] }], {
        tenantId: TENANT_A,
        assetId: "CV-101",
        componentId: "VFD-GS10",
        now: NOW,
      });
      expect(res.found).toBe(false);
    }

    const expired = makeAsset({
      status: "approved",
      redaction_verified: true,
      rights_release_ref: "REL-1",
      approved_by: "lead@plant.io",
      approved_at: "2026-12-01T00:00:00.000Z",
      expires_at: "2026-12-22T00:00:00.000Z",
    });
    const expRes = resolveApprovedClip(
      [{ asset: expired, chapters: [makeChapter({ media_asset_id: expired.id })] }],
      { tenantId: TENANT_A, assetId: "CV-101", componentId: "VFD-GS10", now: NOW },
    );
    expect(expRes.found).toBe(false);
  });
});

describe("checkOfflineManifest", () => {
  const NOW = new Date("2026-12-23T08:00:00.000Z");

  it("classifies valid, revoked, superseded, expired, tampered, and unknown entries with must_delete", () => {
    const validAsset = makeAsset({
      id: "aaaa0000-0000-0000-0000-000000000001",
      asset_id: "CV-101",
      version: 2,
      status: "approved",
      sha256: SHA_V2,
      redaction_verified: true,
      rights_release_ref: "REL-2",
      approved_by: "lead@plant.io",
      approved_at: "2026-12-22T00:00:00.000Z",
    });
    const supersededAsset = makeAsset({
      id: "aaaa0000-0000-0000-0000-000000000002",
      asset_id: "CV-101",
      version: 1,
      status: "superseded",
      sha256: SHA_V1,
    });
    const revokedAsset = makeAsset({
      id: "aaaa0000-0000-0000-0000-000000000003",
      asset_id: "CV-102",
      version: 1,
      status: "revoked",
      sha256: SHA_OTHER,
    });
    const expiredAsset = makeAsset({
      id: "aaaa0000-0000-0000-0000-000000000004",
      asset_id: "CV-103",
      version: 1,
      status: "approved",
      sha256: SHA_V1,
      redaction_verified: true,
      rights_release_ref: "REL-3",
      approved_by: "lead@plant.io",
      approved_at: "2026-12-01T00:00:00.000Z",
      expires_at: "2026-12-23T07:59:59.000Z",
    });

    const catalog = [validAsset, supersededAsset, revokedAsset, expiredAsset];
    const results = checkOfflineManifest(
      catalog,
      [
        { id: validAsset.id, sha256: SHA_V2, version: 2 },
        { id: validAsset.id, sha256: SHA_OTHER, version: 2 }, // tampered digest
        { id: supersededAsset.id, sha256: SHA_V1, version: 1 },
        { id: revokedAsset.id, sha256: SHA_OTHER, version: 1 },
        { id: expiredAsset.id, sha256: SHA_V1, version: 1 },
        { id: "99999999-9999-9999-9999-999999999999", sha256: SHA_V1 },
      ],
      NOW,
    );

    expect(results[0]).toMatchObject({ status: "valid", must_delete: false });
    expect(results[1]).toMatchObject({ status: "revoked", must_delete: true });
    expect(results[2]).toMatchObject({
      status: "superseded",
      must_delete: true,
      latest_approved_id: validAsset.id,
      latest_approved_sha256: SHA_V2,
      latest_approved_version: 2,
    });
    expect(results[3]).toMatchObject({ status: "revoked", must_delete: true });
    expect(results[4]).toMatchObject({ status: "expired", must_delete: true });
    expect(results[5]).toMatchObject({ status: "unknown", must_delete: true });
  });
});
