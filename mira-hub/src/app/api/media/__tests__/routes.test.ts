import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/demo-auth", () => ({ sessionOrDemo: vi.fn() }));
vi.mock("@/lib/tenant-context", () => ({ withTenantContext: vi.fn() }));

import {
  GET as getAssetClips,
  POST as postAssetClip,
} from "../../assets/[id]/clips/route";
import { POST as approveMedia } from "../[id]/approve/route";
import { POST as manifestCheck } from "../manifest-check/route";
import { sessionOrDemo } from "@/lib/demo-auth";
import { withTenantContext } from "@/lib/tenant-context";

const TENANT = "00000000-0000-0000-0000-000000000099";
const ASSET_ID = "CV-101";
const CLIP_V1_ID = "11111111-1111-1111-1111-111111111111";
const CLIP_V2_ID = "22222222-2222-2222-2222-222222222222";
const SHA_V1 = "a".repeat(64);
const SHA_V2 = "b".repeat(64);
const ctx = {
  userId: "u_1",
  tenantId: TENANT,
  email: "lead@plant.io",
  role: "owner",
};

type QueryCall = { sql: string; values: unknown[] };

function mockClient(
  handlers: Array<[RegExp, { rows: unknown[] } | ((sql: string, values: unknown[]) => { rows: unknown[] })]>,
) {
  const calls: QueryCall[] = [];
  return {
    calls,
    query: vi.fn(async (sql: string, values: unknown[] = []) => {
      calls.push({ sql, values });
      for (const [re, res] of handlers) {
        if (re.test(sql)) {
          return typeof res === "function" ? res(sql, values) : res;
        }
      }
      return { rows: [] };
    }),
  };
}

function wire(client: { query: ReturnType<typeof vi.fn> }) {
  vi.mocked(withTenantContext).mockImplementation(
    ((_t: string, fn: (c: unknown) => unknown) => fn(client)) as never,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.NEON_DATABASE_URL = "postgres://test";
  vi.mocked(sessionOrDemo).mockResolvedValue(ctx as never);
});

describe("GET & POST /api/assets/[id]/clips", () => {
  it("GET returns deterministic 3-shot missing-footage list when no approved clip matches", async () => {
    wire(mockClient([[/FROM media_assets/, { rows: [] }]]));

    const res = await getAssetClips(
      new Request(
        "http://t/api/assets/CV-101/clips?component_id=VFD-GS10&model_revision=REV-B",
      ),
      { params: Promise.resolve({ id: ASSET_ID }) },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.found).toBe(false);
    expect(body.clip).toBeNull();
    expect(body.missing_footage_shot_list).toHaveLength(3);
    expect(body.missing_footage_shot_list.map((s: { duration_seconds: number }) => s.duration_seconds)).toEqual([
      5, 5, 10,
    ]);
  });

  it("GET resolves matching approved clip for exact asset + component + modelRevision", async () => {
    const approvedRow = {
      id: CLIP_V1_ID,
      tenant_id: TENANT,
      asset_id: ASSET_ID,
      source_type: "recorded_walkthrough",
      title: "GS10 Cooling Fan PM",
      storage_key: "media/cv101/v1.mp4",
      sha256: SHA_V1,
      duration_ms: 20_000,
      version: 1,
      status: "approved",
      supersedes_id: null,
      redaction_verified: true,
      rights_release_ref: "REL-2026-01",
      approved_by: "lead@plant.io",
      approved_at: "2026-12-22T00:00:00.000Z",
      expires_at: null,
      created_by: "tech@plant.io",
      created_at: "2026-12-21T00:00:00.000Z",
    };
    const chapterRow = {
      id: "33333333-3333-3333-3333-333333333333",
      tenant_id: TENANT,
      media_asset_id: CLIP_V1_ID,
      component_id: "VFD-GS10",
      model_revision: "REV-B",
      procedure_template_id: "pm-vfd-fan",
      step_number: 2,
      shot_type: "pm_step",
      start_ms: 5000,
      end_ms: 15000,
      caption_text: "Check cooling fan",
      landmark_note: "Lower right panel",
      created_at: "2026-12-21T00:00:00.000Z",
    };

    wire(
      mockClient([
        [/FROM media_assets/, { rows: [approvedRow] }],
        [/FROM media_chapters/, { rows: [chapterRow] }],
      ]),
    );

    const res = await getAssetClips(
      new Request(
        "http://t/api/assets/CV-101/clips?component_id=VFD-GS10&model_revision=REV-B&step_number=2",
      ),
      { params: Promise.resolve({ id: ASSET_ID }) },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.found).toBe(true);
    expect(body.clip.asset.id).toBe(CLIP_V1_ID);
    expect(body.clip.chapter.component_id).toBe("VFD-GS10");
  });

  it("POST rejects unverified AI-generated video source_type and direct approved uploads", async () => {
    const aiRes = await postAssetClip(
      new Request("http://t/api/assets/CV-101/clips", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source_type: "ai_generated",
          title: "Synthetic",
          storage_key: "media/fake.mp4",
          sha256: SHA_V1,
          duration_ms: 10_000,
        }),
      }),
      { params: Promise.resolve({ id: ASSET_ID }) },
    );
    expect(aiRes.status).toBe(400);

    const bypassRes = await postAssetClip(
      new Request("http://t/api/assets/CV-101/clips", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source_type: "recorded_walkthrough",
          status: "approved",
          title: "Bypass",
          storage_key: "media/bypass.mp4",
          sha256: SHA_V1,
          duration_ms: 10_000,
        }),
      }),
      { params: Promise.resolve({ id: ASSET_ID }) },
    );
    expect(bypassRes.status).toBe(400);
  });

  it("POST registers draft clip and redacts secrets from chapter captions", async () => {
    const client = mockClient([
      [
        /INSERT INTO media_assets/,
        (_sql, values) => ({
          rows: [
            {
              id: CLIP_V1_ID,
              tenant_id: values[0],
              asset_id: values[1],
              source_type: values[2],
              title: values[3],
              storage_key: values[4],
              sha256: values[5],
              duration_ms: values[6],
              version: 1,
              status: "draft",
              supersedes_id: null,
              redaction_verified: false,
              rights_release_ref: null,
              approved_by: null,
              approved_at: null,
              expires_at: null,
              created_by: values[7],
              created_at: "2026-12-23T08:00:00.000Z",
            },
          ],
        }),
      ],
      [
        /INSERT INTO media_chapters/,
        (_sql, values) => ({
          rows: [
            {
              id: "44444444-4444-4444-4444-444444444444",
              tenant_id: values[0],
              media_asset_id: values[1],
              component_id: values[2],
              model_revision: values[3],
              procedure_template_id: values[4],
              step_number: values[5],
              shot_type: values[6],
              start_ms: values[7],
              end_ms: values[8],
              caption_text: values[9],
              landmark_note: values[10],
              created_at: "2026-12-23T08:00:00.000Z",
            },
          ],
        }),
      ],
    ]);
    wire(client);

    const res = await postAssetClip(
      new Request("http://t/api/assets/CV-101/clips", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source_type: "recorded_walkthrough",
          title: "Walkthrough for 10.0.0.5",
          storage_key: "media/cv101/draft.mp4",
          sha256: SHA_V1,
          duration_ms: 20_000,
          chapters: [
            {
              component_id: "VFD-GS10",
              shot_type: "locate_wide",
              start_ms: 0,
              end_ms: 5000,
              caption_text: "PLC IP 192.168.1.50 password=secret!",
            },
          ],
        }),
      }),
      { params: Promise.resolve({ id: ASSET_ID }) },
    );
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.media_asset.status).toBe("draft");
    expect(body.media_asset.title).toContain("[REDACTED_IP]");
    expect(body.chapters[0].caption_text).not.toContain("192.168.1.50");
    expect(body.chapters[0].caption_text).not.toContain("secret!");
  });
});

describe("POST /api/media/[id]/approve", () => {
  it("fails closed with 400 when redaction_verified is false or rights_release_ref missing", async () => {
    const draft = {
      id: CLIP_V2_ID,
      tenant_id: TENANT,
      asset_id: ASSET_ID,
      source_type: "recorded_walkthrough",
      title: "Draft v2",
      storage_key: "media/cv101/v2.mp4",
      sha256: SHA_V2,
      duration_ms: 15_000,
      version: 1,
      status: "draft",
      supersedes_id: null,
      redaction_verified: false,
      rights_release_ref: null,
      approved_by: null,
      approved_at: null,
      expires_at: null,
      created_by: "tech@plant.io",
      created_at: "2026-12-23T07:00:00.000Z",
    };
    wire(mockClient([[/FROM media_assets/, { rows: [draft] }]]));

    const res = await approveMedia(
      new Request(`http://t/api/media/${CLIP_V2_ID}/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          redaction_verified: false,
          sha256: SHA_V2,
        }),
      }),
      { params: Promise.resolve({ id: CLIP_V2_ID }) },
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.details).toContain("redactionVerified must be explicitly true");
    expect(body.details).toContain("rightsReleaseRef is required");
  });

  it("approves draft v2 and marks prior approved v1 as superseded", async () => {
    const v1Approved = {
      id: CLIP_V1_ID,
      tenant_id: TENANT,
      asset_id: ASSET_ID,
      source_type: "recorded_walkthrough",
      title: "Walkthrough v1",
      storage_key: "media/cv101/v1.mp4",
      sha256: SHA_V1,
      duration_ms: 15_000,
      version: 1,
      status: "approved",
      supersedes_id: null,
      redaction_verified: true,
      rights_release_ref: "REL-1",
      approved_by: "lead@plant.io",
      approved_at: "2026-12-20T00:00:00.000Z",
      expires_at: null,
      created_by: "tech@plant.io",
      created_at: "2026-12-20T00:00:00.000Z",
    };
    const v2Draft = {
      ...v1Approved,
      id: CLIP_V2_ID,
      title: "Walkthrough v2",
      storage_key: "media/cv101/v2.mp4",
      sha256: SHA_V2,
      status: "draft",
      redaction_verified: false,
      rights_release_ref: null,
      approved_by: null,
      approved_at: null,
    };

    const client = mockClient([
      [/WHERE tenant_id = \$1::uuid\s+AND id = \$2::uuid\s+LIMIT 1/, { rows: [v2Draft] }],
      [/WHERE tenant_id = \$1::uuid\s+AND asset_id = \$2/, { rows: [v1Approved, v2Draft] }],
      [/SET status = 'superseded'/, { rows: [] }],
      [
        /SET status = 'approved'/,
        (_sql, values) => ({
          rows: [
            {
              ...v2Draft,
              status: "approved",
              version: values[2],
              supersedes_id: values[3],
              redaction_verified: true,
              rights_release_ref: values[4],
              approved_by: values[5],
              approved_at: values[6],
              expires_at: values[7],
            },
          ],
        }),
      ],
    ]);
    wire(client);

    const res = await approveMedia(
      new Request(`http://t/api/media/${CLIP_V2_ID}/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rights_release_ref: "REL-2026-02",
          redaction_verified: true,
          sha256: SHA_V2,
        }),
      }),
      { params: Promise.resolve({ id: CLIP_V2_ID }) },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.approved.status).toBe("approved");
    expect(body.approved.version).toBe(2);
    expect(body.approved.supersedes_id).toBe(CLIP_V1_ID);
    expect(body.superseded_ids).toEqual([CLIP_V1_ID]);

    const supCall = client.calls.find((c) => /SET status = 'superseded'/.test(c.sql));
    expect(supCall).toBeDefined();
    expect(supCall!.values[1]).toEqual([CLIP_V1_ID]);
  });
});

describe("POST /api/media/manifest-check", () => {
  it("flags revoked, superseded, and unknown offline clips with must_delete", async () => {
    const serverRows = [
      {
        id: CLIP_V2_ID,
        tenant_id: TENANT,
        asset_id: ASSET_ID,
        source_type: "recorded_walkthrough",
        title: "v2",
        storage_key: "media/v2.mp4",
        sha256: SHA_V2,
        duration_ms: 15_000,
        version: 2,
        status: "approved",
        supersedes_id: CLIP_V1_ID,
        redaction_verified: true,
        rights_release_ref: "REL-2",
        approved_by: "lead@plant.io",
        approved_at: "2026-12-22T00:00:00.000Z",
        expires_at: null,
        created_by: "tech@plant.io",
        created_at: "2026-12-22T00:00:00.000Z",
      },
      {
        id: CLIP_V1_ID,
        tenant_id: TENANT,
        asset_id: ASSET_ID,
        source_type: "recorded_walkthrough",
        title: "v1",
        storage_key: "media/v1.mp4",
        sha256: SHA_V1,
        duration_ms: 15_000,
        version: 1,
        status: "superseded",
        supersedes_id: null,
        redaction_verified: true,
        rights_release_ref: "REL-1",
        approved_by: "lead@plant.io",
        approved_at: "2026-12-20T00:00:00.000Z",
        expires_at: null,
        created_by: "tech@plant.io",
        created_at: "2026-12-20T00:00:00.000Z",
      },
    ];
    wire(mockClient([[/FROM media_assets/, { rows: serverRows }]]));

    const res = await manifestCheck(
      new Request("http://t/api/media/manifest-check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          entries: [
            { id: CLIP_V2_ID, sha256: SHA_V2, version: 2 },
            { id: CLIP_V1_ID, sha256: SHA_V1, version: 1 },
            { id: "not-a-uuid", sha256: SHA_V1 },
          ],
        }),
      }),
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.results).toHaveLength(3);
    expect(body.results[0]).toMatchObject({ id: CLIP_V2_ID, status: "valid", must_delete: false });
    expect(body.results[1]).toMatchObject({
      id: CLIP_V1_ID,
      status: "superseded",
      must_delete: true,
      latest_approved_id: CLIP_V2_ID,
    });
    expect(body.results[2]).toMatchObject({
      id: "not-a-uuid",
      status: "unknown",
      must_delete: true,
    });
    expect(body.must_delete_ids).toEqual([CLIP_V1_ID, "not-a-uuid"]);
  });

  it("returns 400 when entries is missing", async () => {
    const res = await manifestCheck(
      new Request("http://t/api/media/manifest-check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
    );
    expect(res.status).toBe(400);
  });
});
