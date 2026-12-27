/**
 * Typed Synchronized Equipment Clip Control Protocol & Source Labeling (Issue #6673).
 *
 * All LiveKit DataChannel messages on topic `"mira.clip.control"` pass through
 * `parseClipControlRpc()` which fails closed (`null`) on any malformed, missing,
 * out-of-range, or unknown payload.
 */

export const LIVEKIT_CLIP_CONTROL_TOPIC = "mira.clip.control" as const;

export type MediaSourceType =
  | "RECORDED_WALKTHROUGH"
  | "LIVE_CAMERA"
  | "OEM_MANUAL_SCHEMATIC"
  | "AI_AVATAR";

export interface SourceBadgeMeta {
  readonly version?: string | number;
  readonly approvedDate?: string;
  readonly assetHandle?: string;
  readonly modelRevision?: string;
}

export interface ClipCaptionCue {
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
}

export type ProcedureStepStatus =
  | "pending"
  | "active"
  | "blocked"
  | "mismatch_halted"
  | "completed";

export type ClipQueueMode = "replace" | "enqueue";

export interface ClipPlayRpc {
  readonly type: "clip.play";
  readonly mediaId: string;
  readonly version: string;
  readonly sha256: string;
  readonly assetId: string;
  readonly componentId: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly sourceType: MediaSourceType;
  readonly approvedDate: string;
  readonly captions: readonly ClipCaptionCue[];
  readonly url: string;
  readonly queueMode?: ClipQueueMode;
  readonly sequenceId?: string;
  readonly sequenceIndex?: number;
  readonly sequenceLength?: number;
  readonly shotType?: string;
  readonly tenantId?: string;
  readonly siteId?: string;
  readonly sharedOem?: boolean;
}

export interface ClipSeekRelativeRpc {
  readonly type: "clip.seek_relative";
  readonly deltaMs: number;
  readonly mediaId: string;
  readonly version: string;
  readonly sha256: string;
}

export interface ClipPauseRpc {
  readonly type: "clip.pause";
}

export interface ClipFreezeLandmarkRpc {
  readonly type: "clip.freeze_landmark";
  readonly mediaId: string;
  readonly version: string;
  readonly sha256: string;
  readonly atMs: number;
  readonly landmarkLabel: string;
  readonly assetHandle: string;
  readonly modelRevision: string;
}

export interface ClipRevokeRpc {
  readonly type: "clip.revoke";
  readonly mediaId: string;
  readonly version: string;
  readonly reason: string;
}

export interface ProcedureStepUpdateRpc {
  readonly type: "procedure.step_update";
  readonly sessionId: string;
  readonly stepIndex: number;
  readonly title: string;
  readonly requiresIsolation: boolean;
  readonly lotoRef: string | null;
  readonly status: ProcedureStepStatus;
}

export type ClipControlRpc =
  | ClipPlayRpc
  | ClipSeekRelativeRpc
  | ClipPauseRpc
  | ClipFreezeLandmarkRpc
  | ClipRevokeRpc
  | ProcedureStepUpdateRpc;

const VALID_MEDIA_SOURCE_TYPES: ReadonlySet<string> = new Set<MediaSourceType>([
  "RECORDED_WALKTHROUGH",
  "LIVE_CAMERA",
  "OEM_MANUAL_SCHEMATIC",
  "AI_AVATAR",
]);

const VALID_STEP_STATUSES: ReadonlySet<string> = new Set<ProcedureStepStatus>([
  "pending",
  "active",
  "blocked",
  "mismatch_halted",
  "completed",
]);

function normalizeRevisionLabel(version?: string | number): string {
  if (typeof version === "number" && Number.isFinite(version)) {
    return `v${version}`;
  }
  const trimmed = typeof version === "string" ? version.trim() : "";
  if (!trimmed) return "v1";
  return /^[vV]\d/.test(trimmed) ? `v${trimmed.slice(1)}` : `v${trimmed}`;
}

/**
 * Produces unmistakable technician-facing source badges separating recorded walkthroughs,
 * live cameras, OEM schematics, and synthetic AI avatars.
 */
export function formatSourceBadge(
  sourceType: MediaSourceType,
  meta?: SourceBadgeMeta,
): string {
  switch (sourceType) {
    case "RECORDED_WALKTHROUGH": {
      const rev = normalizeRevisionLabel(meta?.version);
      const approved = meta?.approvedDate?.trim() || "UNVERIFIED";
      return `RECORDED WALKTHROUGH · Rev ${rev} · Approved ${approved}`;
    }
    case "LIVE_CAMERA":
      return "LIVE CAMERA · NOT RECORDED";
    case "OEM_MANUAL_SCHEMATIC":
      return "OEM MANUAL / SCHEMATIC ONLY";
    case "AI_AVATAR":
      return "AI AVATAR (SYNTHETIC PRESENTER)";
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isSafeMediaUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (/^\s*javascript:/i.test(trimmed)) return false;
  return (
    trimmed.startsWith("https://") ||
    trimmed.startsWith("http://") ||
    trimmed.startsWith("file://") ||
    trimmed.startsWith("capacitor://") ||
    trimmed.startsWith("blob:") ||
    trimmed.startsWith("data:video/") ||
    trimmed.startsWith("/")
  );
}

function parseCaptions(rawCaptions: unknown): readonly ClipCaptionCue[] | null {
  if (rawCaptions === undefined) return [];
  if (!Array.isArray(rawCaptions)) return null;
  const cues: ClipCaptionCue[] = [];
  for (const item of rawCaptions) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const obj = item as Record<string, unknown>;
    if (
      !isFiniteNumber(obj.startMs) ||
      !isFiniteNumber(obj.endMs) ||
      obj.startMs < 0 ||
      obj.endMs < obj.startMs ||
      !isNonEmptyString(obj.text)
    ) {
      return null;
    }
    cues.push({
      startMs: obj.startMs,
      endMs: obj.endMs,
      text: obj.text.trim(),
    });
  }
  return cues;
}

function decodeRawPayload(raw: unknown): Record<string, unknown> | null {
  if (raw === null || raw === undefined) return null;

  let candidate: unknown = raw;
  if (raw instanceof Uint8Array) {
    try {
      candidate = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      return null;
    }
  } else if (ArrayBuffer.isView(raw)) {
    try {
      const view = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
      candidate = JSON.parse(new TextDecoder().decode(view));
    } catch {
      return null;
    }
  } else if (raw instanceof ArrayBuffer) {
    try {
      candidate = JSON.parse(new TextDecoder().decode(new Uint8Array(raw)));
    } catch {
      return null;
    }
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      candidate = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }

  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return null;
  }
  return candidate as Record<string, unknown>;
}

/**
 * Pure fail-closed parser for `"mira.clip.control"` LiveKit DataChannel RPCs.
 * Returns `null` for any malformed, incomplete, or unknown payload.
 */
export function parseClipControlRpc(raw: unknown): ClipControlRpc | null {
  const obj = decodeRawPayload(raw);
  if (!obj || typeof obj.type !== "string") return null;

  switch (obj.type) {
    case "clip.play": {
      if (
        !isNonEmptyString(obj.mediaId) ||
        !isNonEmptyString(obj.version) ||
        !isNonEmptyString(obj.sha256) ||
        !isNonEmptyString(obj.assetId) ||
        !isNonEmptyString(obj.componentId) ||
        !isFiniteNumber(obj.startMs) ||
        !isFiniteNumber(obj.endMs) ||
        obj.startMs < 0 ||
        obj.endMs <= obj.startMs ||
        typeof obj.sourceType !== "string" ||
        !VALID_MEDIA_SOURCE_TYPES.has(obj.sourceType) ||
        !isNonEmptyString(obj.approvedDate) ||
        !isNonEmptyString(obj.url) ||
        !isSafeMediaUrl(obj.url)
      ) {
        return null;
      }
      const captions = parseCaptions(obj.captions);
      if (captions === null) return null;

      let queueMode: ClipQueueMode | undefined;
      if (obj.queueMode !== undefined && obj.queueMode !== null) {
        if (obj.queueMode !== "replace" && obj.queueMode !== "enqueue") return null;
        queueMode = obj.queueMode;
      }
      let sequenceId: string | undefined;
      if (obj.sequenceId !== undefined && obj.sequenceId !== null) {
        if (!isNonEmptyString(obj.sequenceId)) return null;
        sequenceId = obj.sequenceId.trim();
      }
      let sequenceIndex: number | undefined;
      if (obj.sequenceIndex !== undefined && obj.sequenceIndex !== null) {
        if (!isFiniteNumber(obj.sequenceIndex) || !Number.isInteger(obj.sequenceIndex) || obj.sequenceIndex < 0) {
          return null;
        }
        sequenceIndex = obj.sequenceIndex;
      }
      let sequenceLength: number | undefined;
      if (obj.sequenceLength !== undefined && obj.sequenceLength !== null) {
        if (!isFiniteNumber(obj.sequenceLength) || !Number.isInteger(obj.sequenceLength) || obj.sequenceLength < 1) {
          return null;
        }
        sequenceLength = obj.sequenceLength;
      }
      let shotType: string | undefined;
      if (obj.shotType !== undefined && obj.shotType !== null) {
        if (!isNonEmptyString(obj.shotType)) return null;
        shotType = obj.shotType.trim();
      }
      let tenantId: string | undefined;
      if (obj.tenantId !== undefined && obj.tenantId !== null) {
        if (!isNonEmptyString(obj.tenantId)) return null;
        tenantId = obj.tenantId.trim();
      }
      let siteId: string | undefined;
      if (obj.siteId !== undefined && obj.siteId !== null) {
        if (!isNonEmptyString(obj.siteId)) return null;
        siteId = obj.siteId.trim();
      }
      let sharedOem: boolean | undefined;
      if (obj.sharedOem !== undefined && obj.sharedOem !== null) {
        if (typeof obj.sharedOem !== "boolean") return null;
        sharedOem = obj.sharedOem;
      }

      return {
        type: "clip.play",
        mediaId: obj.mediaId.trim(),
        version: obj.version.trim(),
        sha256: obj.sha256.trim().toLowerCase(),
        assetId: obj.assetId.trim(),
        componentId: obj.componentId.trim(),
        startMs: obj.startMs,
        endMs: obj.endMs,
        sourceType: obj.sourceType as MediaSourceType,
        approvedDate: obj.approvedDate.trim(),
        captions,
        url: obj.url.trim(),
        ...(queueMode !== undefined ? { queueMode } : {}),
        ...(sequenceId !== undefined ? { sequenceId } : {}),
        ...(sequenceIndex !== undefined ? { sequenceIndex } : {}),
        ...(sequenceLength !== undefined ? { sequenceLength } : {}),
        ...(shotType !== undefined ? { shotType } : {}),
        ...(tenantId !== undefined ? { tenantId } : {}),
        ...(siteId !== undefined ? { siteId } : {}),
        ...(sharedOem !== undefined ? { sharedOem } : {}),
      };
    }

    case "clip.seek_relative": {
      if (
        !isFiniteNumber(obj.deltaMs) ||
        obj.deltaMs === 0 ||
        !isNonEmptyString(obj.mediaId) ||
        !isNonEmptyString(obj.version) ||
        !isNonEmptyString(obj.sha256)
      ) {
        return null;
      }
      return {
        type: "clip.seek_relative",
        deltaMs: obj.deltaMs,
        mediaId: obj.mediaId.trim(),
        version: obj.version.trim(),
        sha256: obj.sha256.trim().toLowerCase(),
      };
    }

    case "clip.pause": {
      return { type: "clip.pause" };
    }

    case "clip.freeze_landmark": {
      if (
        !isNonEmptyString(obj.mediaId) ||
        !isNonEmptyString(obj.version) ||
        !isNonEmptyString(obj.sha256) ||
        !isFiniteNumber(obj.atMs) ||
        obj.atMs < 0 ||
        !isNonEmptyString(obj.landmarkLabel) ||
        !isNonEmptyString(obj.assetHandle) ||
        !isNonEmptyString(obj.modelRevision)
      ) {
        return null;
      }
      return {
        type: "clip.freeze_landmark",
        mediaId: obj.mediaId.trim(),
        version: obj.version.trim(),
        sha256: obj.sha256.trim().toLowerCase(),
        atMs: obj.atMs,
        landmarkLabel: obj.landmarkLabel.trim(),
        assetHandle: obj.assetHandle.trim(),
        modelRevision: obj.modelRevision.trim(),
      };
    }

    case "clip.revoke": {
      if (
        !isNonEmptyString(obj.mediaId) ||
        !isNonEmptyString(obj.version) ||
        !isNonEmptyString(obj.reason)
      ) {
        return null;
      }
      return {
        type: "clip.revoke",
        mediaId: obj.mediaId.trim(),
        version: obj.version.trim(),
        reason: obj.reason.trim(),
      };
    }

    case "procedure.step_update": {
      if (
        !isNonEmptyString(obj.sessionId) ||
        !isFiniteNumber(obj.stepIndex) ||
        !Number.isInteger(obj.stepIndex) ||
        obj.stepIndex < 0 ||
        !isNonEmptyString(obj.title) ||
        typeof obj.requiresIsolation !== "boolean" ||
        typeof obj.status !== "string" ||
        !VALID_STEP_STATUSES.has(obj.status)
      ) {
        return null;
      }
      if (
        obj.lotoRef !== undefined &&
        obj.lotoRef !== null &&
        typeof obj.lotoRef !== "string"
      ) {
        return null;
      }
      const normalizedLoto =
        typeof obj.lotoRef === "string" && obj.lotoRef.trim().length > 0
          ? obj.lotoRef.trim()
          : null;

      return {
        type: "procedure.step_update",
        sessionId: obj.sessionId.trim(),
        stepIndex: obj.stepIndex,
        title: obj.title.trim(),
        requiresIsolation: obj.requiresIsolation,
        lotoRef: normalizedLoto,
        status: obj.status as ProcedureStepStatus,
      };
    }

    default:
      return null;
  }
}
