/**
 * Pure domain logic for the Approved Video-Walkthrough & PM Clip Library:
 *   - Transcript secret/PII-adjacent redaction
 *   - Fail-closed human review / redaction / rights-release approval validation
 *   - Immutable revision promotion (marking prior approved revisions superseded)
 *   - Strict tenant + asset + component (+ model revision) approved-clip resolution
 *   - Deterministic 3-shot missing-footage shot list generation
 *   - Offline mobile manifest SHA-256 & version revocation checking
 *
 * No framework or database imports — safe for server routes and unit tests.
 */

export type MediaSourceType =
  | "recorded_walkthrough"
  | "licensed_oem_video"
  | "annotated_manual"
  | "cad_schematic";

export type MediaAssetStatus =
  | "draft"
  | "approved"
  | "superseded"
  | "retired"
  | "revoked";

export type MediaShotType =
  | "locate_wide"
  | "locate_closeup"
  | "pm_step"
  | "safety_gate"
  | "overview";

export const ALLOWED_MEDIA_SOURCE_TYPES: ReadonlySet<MediaSourceType> = new Set([
  "recorded_walkthrough",
  "licensed_oem_video",
  "annotated_manual",
  "cad_schematic",
]);

export const ALLOWED_MEDIA_SHOT_TYPES: ReadonlySet<MediaShotType> = new Set([
  "locate_wide",
  "locate_closeup",
  "pm_step",
  "safety_gate",
  "overview",
]);

export interface MediaAssetRecord {
  id: string;
  tenant_id: string;
  asset_id: string;
  source_type: MediaSourceType;
  title: string;
  storage_key: string;
  sha256: string;
  duration_ms: number;
  version: number;
  status: MediaAssetStatus;
  supersedes_id: string | null;
  redaction_verified: boolean;
  rights_release_ref: string | null;
  approved_by: string | null;
  approved_at: string | null;
  expires_at: string | null;
  created_by: string | null;
  created_at: string;
}

export interface MediaChapterRecord {
  id: string;
  tenant_id: string;
  media_asset_id: string;
  component_id: string;
  model_revision: string | null;
  procedure_template_id: string | null;
  step_number: number | null;
  shot_type: MediaShotType;
  start_ms: number;
  end_ms: number;
  caption_text: string;
  landmark_note: string | null;
  created_at: string;
}

export interface MediaClipBundle {
  asset: MediaAssetRecord;
  chapters: MediaChapterRecord[];
}

export function isAllowedMediaSourceType(value: unknown): value is MediaSourceType {
  return (
    typeof value === "string" &&
    ALLOWED_MEDIA_SOURCE_TYPES.has(value as MediaSourceType)
  );
}

export function isAllowedMediaShotType(value: unknown): value is MediaShotType {
  return (
    typeof value === "string" &&
    ALLOWED_MEDIA_SHOT_TYPES.has(value as MediaShotType)
  );
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

export function isValidSha256(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX_RE.test(value.trim());
}

/**
 * Scrub network addresses, credentials, bearer tokens, passwords, and
 * serial-like secrets from clip transcripts/captions before persistence or display.
 */
export function redactClipTranscript(text: string): string {
  if (!text) return "";
  let out = text;

  // 1. Bearer tokens (Authorization: Bearer <token> or standalone Bearer <token>)
  out = out.replace(
    /\b(Bearer)\s+[A-Za-z0-9\-._~+/]+=*/gi,
    "$1 [REDACTED_TOKEN]",
  );

  // 2. Key-value passwords, passcodes, API keys, tokens, and secrets
  out = out.replace(
    /\b(password|passwd|pwd|passcode|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret|client[_-]?secret|private[_-]?key)\s*([:=])\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
    "$1$2[REDACTED_SECRET]",
  );

  // 3. Well-known high-entropy secret token prefixes (Stripe/OpenAI/GitHub/AWS)
  out = out.replace(
    /\b(?:sk_(?:live|test)_[A-Za-z0-9]{8,}|gh[pousr]_[A-Za-z0-9]{12,}|AKIA[0-9A-Z]{16})\b/g,
    "[REDACTED_SECRET]",
  );

  // 4. MAC addresses (colon- or hyphen-delimited 6 hex octets)
  out = out.replace(
    /\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b/gi,
    "[REDACTED_MAC]",
  );

  // 5. IPv4 addresses (valid 0-255 octets, optional :port)
  out = out.replace(
    /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?::\d{1,5})?\b/g,
    "[REDACTED_IP]",
  );

  // 6. Serial-like secrets (labeled S/N, SN#, serial, license key, or SN-<long-alnum>)
  out = out.replace(
    /\b((?:serial(?:\s+(?:no|num|number))?|s\/n|sn|license[_ -]?key)\s*(?:[:=#]|is)?\s*)([A-Z0-9][A-Z0-9\-]{5,})\b/gi,
    "$1[REDACTED_SERIAL]",
  );
  out = out.replace(
    /\bSN-[A-Z0-9]{4,}(?:-[A-Z0-9]{3,})+\b/gi,
    "[REDACTED_SERIAL]",
  );

  return out;
}

export interface ApprovalRequest {
  approvedBy?: string | null;
  rightsReleaseRef?: string | null;
  redactionVerified?: unknown;
  sha256?: string | null;
  expiresAt?: string | null;
  approvedAt?: string | Date;
}

export interface ApprovalValidationResult {
  ok: boolean;
  errors: string[];
}

/**
 * Fail-closed validation for human review / redaction / rights approval.
 * Requires non-empty `approvedBy`, non-empty `rightsReleaseRef`,
 * strict `redactionVerified === true`, and non-empty valid SHA-256 digest.
 */
export function validateApprovalRequest(
  request: ApprovalRequest,
  draft?: Pick<MediaAssetRecord, "status" | "source_type" | "sha256">,
): ApprovalValidationResult {
  const errors: string[] = [];

  if (!request || typeof request !== "object") {
    return { ok: false, errors: ["approval payload is required"] };
  }

  if (typeof request.approvedBy !== "string" || request.approvedBy.trim() === "") {
    errors.push("approvedBy is required");
  }

  if (
    typeof request.rightsReleaseRef !== "string" ||
    request.rightsReleaseRef.trim() === ""
  ) {
    errors.push("rightsReleaseRef is required");
  }

  if (request.redactionVerified !== true) {
    errors.push("redactionVerified must be explicitly true");
  }

  if (typeof request.sha256 !== "string" || request.sha256.trim() === "") {
    errors.push("sha256 is required");
  } else if (!isValidSha256(request.sha256)) {
    errors.push("sha256 must be a 64-character hex digest");
  }

  if (request.expiresAt !== undefined && request.expiresAt !== null) {
    if (typeof request.expiresAt !== "string" || Number.isNaN(Date.parse(request.expiresAt))) {
      errors.push("expiresAt must be a valid ISO-8601 timestamp");
    }
  }

  if (draft) {
    if (!isAllowedMediaSourceType(draft.source_type)) {
      errors.push(`source_type '${String(draft.source_type)}' is not permitted`);
    }
    if (draft.status !== "draft") {
      errors.push(`only 'draft' revisions can be approved (current status: '${draft.status}')`);
    }
    if (
      typeof request.sha256 === "string" &&
      request.sha256.trim() !== "" &&
      draft.sha256.trim().toLowerCase() !== request.sha256.trim().toLowerCase()
    ) {
      errors.push("sha256 does not match the draft media artifact digest");
    }
  }

  return { ok: errors.length === 0, errors };
}

export class MediaApprovalError extends Error {
  readonly errors: string[];
  constructor(errors: string[]) {
    super(`Approval validation failed: ${errors.join("; ")}`);
    this.name = "MediaApprovalError";
    this.errors = errors;
  }
}

export interface ApproveRevisionResult {
  approved: MediaAssetRecord;
  superseded: MediaAssetRecord[];
  revisions: MediaAssetRecord[];
}

/**
 * Promote a draft media revision to immutable approved `vN` and mark any
 * prior approved revisions for the same `(tenant_id, asset_id)` as `superseded`.
 * Never mutates inputs.
 */
export function approveMediaRevision(
  existingRevisions: readonly MediaAssetRecord[],
  draft: MediaAssetRecord,
  approval: ApprovalRequest,
): ApproveRevisionResult {
  const validation = validateApprovalRequest(approval, draft);
  if (!validation.ok) {
    throw new MediaApprovalError(validation.errors);
  }

  const sameAsset = existingRevisions.filter(
    (r) => r.tenant_id === draft.tenant_id && r.asset_id === draft.asset_id,
  );

  let maxVersion = 0;
  let latestPriorApproved: MediaAssetRecord | null = null;
  for (const rev of sameAsset) {
    if (rev.id === draft.id) continue;
    if (rev.version > maxVersion) maxVersion = rev.version;
    if (rev.status === "approved") {
      if (!latestPriorApproved || rev.version >= latestPriorApproved.version) {
        latestPriorApproved = rev;
      }
    }
  }

  const nextVersion = Math.max(maxVersion + 1, draft.version || 1);
  const approvedAtIso =
    approval.approvedAt instanceof Date
      ? approval.approvedAt.toISOString()
      : typeof approval.approvedAt === "string" && !Number.isNaN(Date.parse(approval.approvedAt))
        ? new Date(approval.approvedAt).toISOString()
        : new Date().toISOString();

  const superseded: MediaAssetRecord[] = [];
  const updatedExisting: MediaAssetRecord[] = existingRevisions
    .filter((r) => r.id !== draft.id)
    .map((rev) => {
      if (
        rev.tenant_id === draft.tenant_id &&
        rev.asset_id === draft.asset_id &&
        rev.status === "approved"
      ) {
        const next: MediaAssetRecord = { ...rev, status: "superseded" };
        superseded.push(next);
        return next;
      }
      return { ...rev };
    });

  const approved: MediaAssetRecord = {
    ...draft,
    version: nextVersion,
    status: "approved",
    sha256: approval.sha256!.trim().toLowerCase(),
    supersedes_id: latestPriorApproved?.id ?? draft.supersedes_id ?? null,
    redaction_verified: true,
    rights_release_ref: approval.rightsReleaseRef!.trim(),
    approved_by: approval.approvedBy!.trim(),
    approved_at: approvedAtIso,
    expires_at:
      approval.expiresAt !== undefined ? approval.expiresAt : draft.expires_at,
  };

  return {
    approved,
    superseded,
    revisions: [...updatedExisting, approved],
  };
}

export interface MissingFootageShot {
  order: 1 | 2 | 3;
  shot_type: "locate_wide" | "locate_closeup" | "pm_step";
  duration_seconds: 5 | 10;
  title: string;
  instructions: string;
}

export interface MissingFootageShotListQuery {
  assetId: string;
  componentId: string;
  modelRevision?: string | null;
  procedureTemplateId?: string | null;
  stepNumber?: number | null;
}

/**
 * Deterministic 3-shot missing-footage capture guide returned whenever no
 * approved clip matches the requested asset/component/revision/step.
 */
export function buildMissingFootageShotList(
  query: MissingFootageShotListQuery,
): MissingFootageShot[] {
  const revisionNote = query.modelRevision
    ? ` (model revision ${query.modelRevision})`
    : "";
  const stepNote =
    query.procedureTemplateId || query.stepNumber != null
      ? ` for ${query.procedureTemplateId ?? "procedure"}${query.stepNumber != null ? ` step ${query.stepNumber}` : ""}`
      : "";

  return [
    {
      order: 1,
      shot_type: "locate_wide",
      duration_seconds: 5,
      title: "5s wide locating shot with asset tag",
      instructions: `Hold a steady 5-second wide shot of asset ${query.assetId} clearly showing the physical asset tag and surrounding bay landmarks leading to ${query.componentId}.`,
    },
    {
      order: 2,
      shot_type: "locate_closeup",
      duration_seconds: 5,
      title: "5s component & nameplate close-up",
      instructions: `Capture a steady 5-second close-up of component ${query.componentId}${revisionNote} with its nameplate, orientation, and adjacent connectors clearly legible (no IP addresses, badges, or credentials in frame).`,
    },
    {
      order: 3,
      shot_type: "pm_step",
      duration_seconds: 10,
      title: "10s step demonstration",
      instructions: `Record a 10-second safe demonstration of the target action on ${query.componentId}${stepNote}, showing tool placement, verification indicator, and return-to-safe state.`,
    },
  ];
}

export interface ApprovedClipQuery {
  tenantId: string;
  assetId: string;
  componentId: string;
  modelRevision?: string | null;
  procedureTemplateId?: string | null;
  stepNumber?: number | null;
  now?: Date | string | number;
}

export interface ResolvedApprovedClip {
  asset: MediaAssetRecord;
  chapter: MediaChapterRecord;
  matched_version: number;
}

export type ResolveApprovedClipResult =
  | {
      found: true;
      clip: ResolvedApprovedClip;
      missing_footage_shot_list: null;
    }
  | {
      found: false;
      clip: null;
      missing_footage_shot_list: MissingFootageShot[];
    };

function toMs(value: Date | string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Strictly resolve an approved clip matching exact `tenantId`, `assetId`,
 * `componentId`, and optional `modelRevision` / `procedureTemplateId` / `stepNumber`.
 *
 * Fail-closed guarantees:
 *   - NEVER serves `draft`, `superseded`, `retired`, or `revoked` assets.
 *   - NEVER serves expired assets (`expires_at <= now`).
 *   - NEVER serves unapproved source types or wrong-asset / wrong-component clips.
 *   - When footage is missing, returns `found: false` + deterministic 3-shot list.
 */
export function resolveApprovedClip(
  records: readonly MediaClipBundle[],
  query: ApprovedClipQuery,
): ResolveApprovedClipResult {
  const nowMs = toMs(query.now ?? Date.now()) ?? Date.now();
  const candidates: ResolvedApprovedClip[] = [];

  for (const bundle of records) {
    const { asset, chapters } = bundle;
    if (asset.tenant_id !== query.tenantId) continue;
    if (asset.asset_id !== query.assetId) continue;
    if (asset.status !== "approved") continue;
    if (!isAllowedMediaSourceType(asset.source_type)) continue;
    if (!asset.redaction_verified || !asset.rights_release_ref || !asset.approved_by) {
      continue;
    }
    const expiresMs = toMs(asset.expires_at);
    if (expiresMs !== null && expiresMs <= nowMs) continue;

    for (const chapter of chapters) {
      if (chapter.tenant_id !== query.tenantId) continue;
      if (chapter.media_asset_id !== asset.id) continue;
      if (chapter.component_id !== query.componentId) continue;
      if (
        query.modelRevision !== undefined &&
        query.modelRevision !== null &&
        query.modelRevision !== "" &&
        chapter.model_revision !== query.modelRevision
      ) {
        continue;
      }
      if (
        query.procedureTemplateId !== undefined &&
        query.procedureTemplateId !== null &&
        query.procedureTemplateId !== "" &&
        chapter.procedure_template_id !== query.procedureTemplateId
      ) {
        continue;
      }
      if (
        query.stepNumber !== undefined &&
        query.stepNumber !== null &&
        chapter.step_number !== query.stepNumber
      ) {
        continue;
      }
      candidates.push({
        asset,
        chapter,
        matched_version: asset.version,
      });
    }
  }

  if (candidates.length === 0) {
    return {
      found: false,
      clip: null,
      missing_footage_shot_list: buildMissingFootageShotList({
        assetId: query.assetId,
        componentId: query.componentId,
        modelRevision: query.modelRevision,
        procedureTemplateId: query.procedureTemplateId,
        stepNumber: query.stepNumber,
      }),
    };
  }

  candidates.sort((a, b) => {
    if (b.asset.version !== a.asset.version) {
      return b.asset.version - a.asset.version;
    }
    const aTime = toMs(a.asset.approved_at) ?? 0;
    const bTime = toMs(b.asset.approved_at) ?? 0;
    return bTime - aTime;
  });

  return {
    found: true,
    clip: candidates[0],
    missing_footage_shot_list: null,
  };
}

export interface ClientManifestEntry {
  id: string;
  sha256: string;
  version?: number;
}

export type ManifestCheckStatus =
  | "valid"
  | "revoked"
  | "superseded"
  | "expired"
  | "unknown";

export interface ManifestCheckItem {
  id: string;
  status: ManifestCheckStatus;
  must_delete: boolean;
  reason: string | null;
  latest_approved_id: string | null;
  latest_approved_sha256: string | null;
  latest_approved_version: number | null;
}

/**
 * Evaluate a mobile client's cached offline clip manifest against the server
 * catalog. Any revoked, retired, superseded, expired, tampered (SHA-256
 * mismatch), unapproved, or unknown entry returns `must_delete: true`.
 */
export function checkOfflineManifest(
  serverCatalog: readonly MediaAssetRecord[],
  clientEntries: readonly ClientManifestEntry[],
  now: Date | string | number = new Date(),
): ManifestCheckItem[] {
  const nowMs = toMs(now) ?? Date.now();
  const byId = new Map<string, MediaAssetRecord>();
  const latestApprovedByAsset = new Map<string, MediaAssetRecord>();

  for (const record of serverCatalog) {
    byId.set(record.id, record);
    if (record.status === "approved") {
      const expiresMs = toMs(record.expires_at);
      if (expiresMs === null || expiresMs > nowMs) {
        const key = `${record.tenant_id}::${record.asset_id}`;
        const prev = latestApprovedByAsset.get(key);
        if (!prev || record.version > prev.version) {
          latestApprovedByAsset.set(key, record);
        }
      }
    }
  }

  return clientEntries.map((entry) => {
    const record = byId.get(entry.id);
    if (!record) {
      return {
        id: entry.id,
        status: "unknown",
        must_delete: true,
        reason: "Clip not found in catalog",
        latest_approved_id: null,
        latest_approved_sha256: null,
        latest_approved_version: null,
      };
    }

    const latest = latestApprovedByAsset.get(`${record.tenant_id}::${record.asset_id}`) ?? null;
    const latestMeta = {
      latest_approved_id: latest?.id ?? null,
      latest_approved_sha256: latest?.sha256 ?? null,
      latest_approved_version: latest?.version ?? null,
    };

    if (record.status === "revoked" || record.status === "retired") {
      return {
        id: entry.id,
        status: "revoked",
        must_delete: true,
        reason:
          record.status === "revoked"
            ? "Clip has been revoked"
            : "Clip has been retired",
        ...latestMeta,
      };
    }

    if (record.status === "superseded") {
      return {
        id: entry.id,
        status: "superseded",
        must_delete: true,
        reason: "Clip has been superseded by a newer approved revision",
        ...latestMeta,
      };
    }

    if (record.status !== "approved") {
      return {
        id: entry.id,
        status: "unknown",
        must_delete: true,
        reason: `Clip status '${record.status}' is not approved for offline playback`,
        ...latestMeta,
      };
    }

    const expiresMs = toMs(record.expires_at);
    if (expiresMs !== null && expiresMs <= nowMs) {
      return {
        id: entry.id,
        status: "expired",
        must_delete: true,
        reason: "Clip approval has expired",
        ...latestMeta,
      };
    }

    if (entry.version !== undefined && entry.version !== record.version) {
      return {
        id: entry.id,
        status: "superseded",
        must_delete: true,
        reason: `Cached version v${entry.version} does not match approved v${record.version}`,
        ...latestMeta,
      };
    }

    const clientSha = typeof entry.sha256 === "string" ? entry.sha256.trim().toLowerCase() : "";
    if (!clientSha || clientSha !== record.sha256.trim().toLowerCase()) {
      return {
        id: entry.id,
        status: "revoked",
        must_delete: true,
        reason: "SHA-256 digest mismatch with approved server artifact",
        ...latestMeta,
      };
    }

    return {
      id: entry.id,
      status: "valid",
      must_delete: false,
      reason: null,
      latest_approved_id: record.id,
      latest_approved_sha256: record.sha256,
      latest_approved_version: record.version,
    };
  });
}
