"use client";

import { useMemo, useState } from "react";
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  ClipboardCheck,
  FileCheck2,
  Film,
  Loader2,
  Plus,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Upload,
  XCircle,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { API_BASE } from "@/lib/config";
import {
  isAllowedMediaShotType,
  isAllowedMediaSourceType,
  isValidSha256,
  redactClipTranscript,
  validateApprovalRequest,
  type ClientManifestEntry,
  type ManifestCheckItem,
  type ManifestCheckStatus,
  type MediaAssetRecord,
  type MediaChapterRecord,
  type MediaClipBundle,
  type MediaShotType,
  type MediaSourceType,
  type MissingFootageShot,
  type ResolvedApprovedClip,
} from "@/lib/media-clips/service";

export type StudioTab = "upload" | "approve" | "lookup";

export const ALLOWED_SOURCE_TYPE_OPTIONS: ReadonlyArray<{
  value: MediaSourceType;
  label: string;
  description: string;
}> = [
  {
    value: "recorded_walkthrough",
    label: "Recorded Walkthrough",
    description: "Real on-site floor walkaround or PM video captured on the plant floor.",
  },
  {
    value: "licensed_oem_video",
    label: "Licensed OEM Video",
    description: "Authorized OEM service/maintenance video with documented license.",
  },
  {
    value: "annotated_manual",
    label: "Annotated Manual",
    description: "Human-annotated OEM manual clip or walkthrough capture.",
  },
  {
    value: "cad_schematic",
    label: "CAD Schematic",
    description: "Verified CAD / P&ID / electrical schematic animation or callout.",
  },
];

export const CHAPTER_SHOT_TYPE_OPTIONS: ReadonlyArray<{
  value: MediaShotType;
  label: string;
}> = [
  { value: "locate_wide", label: "locate_wide — 5s wide locating shot" },
  { value: "locate_closeup", label: "locate_closeup — 5s nameplate & component close-up" },
  { value: "pm_step", label: "pm_step — PM procedure step demonstration" },
  { value: "safety_gate", label: "safety_gate — LOTO / PPE / zero-energy gate" },
  { value: "overview", label: "overview — General asset overview" },
];

export interface DraftChapterFormRow {
  id: string;
  shot_type: MediaShotType;
  start_ms: string;
  end_ms: string;
  component_id: string;
  model_revision: string;
  procedure_template_id: string;
  step_number: string;
  landmark_note: string;
  caption_text: string;
}

export interface DraftClipQueueItem {
  media_asset: MediaAssetRecord;
  chapters: MediaChapterRecord[];
  redacted_transcript_preview?: string;
}

export interface ApprovalSubmissionState {
  approved: MediaAssetRecord;
  superseded_ids: string[];
}

export interface ClipLookupResponse {
  asset_id: string;
  component_id?: string;
  found?: boolean;
  clip?: ResolvedApprovedClip | null;
  missing_footage_shot_list?: MissingFootageShot[] | null;
  clips?: MediaClipBundle[];
}

export interface ManifestCheckResponse {
  checked_at: string;
  results: ManifestCheckItem[];
  must_delete_ids: string[];
}

export interface ManifestEntryDraft {
  id: string;
  sha256: string;
  version: string;
}

export interface DraftUploadFormInput {
  assetId: string;
  sourceType: MediaSourceType;
  title: string;
  storageKey: string;
  sha256: string;
  durationMs: string;
  rawTranscript: string;
  chapters: DraftChapterFormRow[];
}

export interface DraftUploadPayload {
  source_type: MediaSourceType;
  title: string;
  storage_key: string;
  sha256: string;
  duration_ms: number;
  chapters: Array<{
    component_id: string;
    model_revision: string | null;
    procedure_template_id: string | null;
    step_number: number | null;
    shot_type: MediaShotType;
    start_ms: number;
    end_ms: number;
    caption_text: string;
    landmark_note: string | null;
  }>;
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "00:00";
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  const remainderMs = ms % 1000;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  if (remainderMs === 0) return `${mm}:${ss}`;
  return `${mm}:${ss}.${Math.floor(remainderMs / 100)}`;
}

export function buildDraftUploadPayload(
  input: DraftUploadFormInput,
):
  | { ok: true; assetId: string; payload: DraftUploadPayload; redactedTranscript: string }
  | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const assetId = input.assetId.trim();
  if (!assetId) errors.push("Asset ID is required (e.g. CV-101)");

  if (!isAllowedMediaSourceType(input.sourceType)) {
    errors.push(
      "Source type must be recorded_walkthrough, licensed_oem_video, annotated_manual, or cad_schematic (AI-generated video is prohibited)",
    );
  }

  const title = input.title.trim();
  if (!title) errors.push("Clip title is required");

  const storageKey = input.storageKey.trim();
  if (!storageKey) errors.push("Storage key is required");

  const sha256 = input.sha256.trim().toLowerCase();
  if (!isValidSha256(sha256)) {
    errors.push("SHA-256 digest must be a valid 64-character hex string");
  }

  const durationMs = Number.parseInt(input.durationMs.trim(), 10);
  if (!Number.isInteger(durationMs) || durationMs <= 0) {
    errors.push("Duration (ms) must be a positive integer");
  }

  const parsedChapters: DraftUploadPayload["chapters"] = [];
  input.chapters.forEach((ch, idx) => {
    const componentId = ch.component_id.trim();
    if (!componentId) {
      errors.push(`Chapter ${idx + 1}: component_id is required`);
    }
    if (!isAllowedMediaShotType(ch.shot_type)) {
      errors.push(`Chapter ${idx + 1}: invalid shot_type`);
    }
    const startMs = Number.parseInt(ch.start_ms.trim(), 10);
    const endMs = Number.parseInt(ch.end_ms.trim(), 10);
    if (!Number.isInteger(startMs) || startMs < 0) {
      errors.push(`Chapter ${idx + 1}: start_ms must be an integer >= 0`);
    }
    if (!Number.isInteger(endMs) || endMs <= startMs) {
      errors.push(`Chapter ${idx + 1}: end_ms must be an integer greater than start_ms`);
    }
    let stepNum: number | null = null;
    if (ch.step_number.trim() !== "") {
      const parsed = Number.parseInt(ch.step_number.trim(), 10);
      if (!Number.isInteger(parsed) || parsed < 1) {
        errors.push(`Chapter ${idx + 1}: step_number must be an integer >= 1`);
      } else {
        stepNum = parsed;
      }
    }

    if (errors.length === 0 && isAllowedMediaShotType(ch.shot_type)) {
      parsedChapters.push({
        component_id: componentId,
        model_revision: ch.model_revision.trim() || null,
        procedure_template_id: ch.procedure_template_id.trim() || null,
        step_number: stepNum,
        shot_type: ch.shot_type,
        start_ms: startMs,
        end_ms: endMs,
        caption_text: redactClipTranscript(ch.caption_text),
        landmark_note: ch.landmark_note.trim()
          ? redactClipTranscript(ch.landmark_note.trim())
          : null,
      });
    }
  });

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const redactedTranscript = redactClipTranscript(input.rawTranscript);
  return {
    ok: true,
    assetId,
    redactedTranscript,
    payload: {
      source_type: input.sourceType,
      title: redactClipTranscript(title),
      storage_key: storageKey,
      sha256,
      duration_ms: durationMs,
      chapters: parsedChapters,
    },
  };
}

export async function submitDraftClip(
  input: DraftUploadFormInput,
  fetchImpl: typeof fetch = fetch,
): Promise<DraftClipQueueItem> {
  const built = buildDraftUploadPayload(input);
  if (!built.ok) {
    throw new Error(built.errors.join("; "));
  }

  const res = await fetchImpl(
    `${API_BASE}/api/assets/${encodeURIComponent(built.assetId)}/clips`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(built.payload),
    },
  );

  const data = (await res.json().catch(() => ({}))) as {
    media_asset?: MediaAssetRecord;
    chapters?: MediaChapterRecord[];
    error?: string;
    details?: string[];
  };

  if (!res.ok || !data.media_asset) {
    const detailText =
      Array.isArray(data.details) && data.details.length > 0
        ? `: ${data.details.join("; ")}`
        : "";
    throw new Error((data.error || `Upload failed (HTTP ${res.status})`) + detailText);
  }

  return {
    media_asset: data.media_asset,
    chapters: Array.isArray(data.chapters) ? data.chapters : [],
    redacted_transcript_preview: built.redactedTranscript,
  };
}

export interface ApprovalGateInput {
  draft?: Pick<MediaAssetRecord, "status" | "source_type" | "sha256"> | null;
  redactionVerified: boolean;
  rightsReleaseRef: string;
  reviewerName: string;
  sha256: string;
  expiresAt?: string;
}

export function getApprovalGateStatus(input: ApprovalGateInput) {
  return validateApprovalRequest(
    {
      approvedBy: input.reviewerName,
      rightsReleaseRef: input.rightsReleaseRef,
      redactionVerified: input.redactionVerified,
      sha256: input.sha256,
      expiresAt: input.expiresAt?.trim() ? input.expiresAt.trim() : undefined,
    },
    input.draft ?? undefined,
  );
}

export async function submitMediaApproval(
  params: {
    clipId: string;
    approvedBy: string;
    rightsReleaseRef: string;
    redactionVerified: boolean;
    sha256: string;
    expiresAt?: string;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<ApprovalSubmissionState> {
  const clipId = params.clipId.trim();
  if (!clipId) {
    throw new Error("Draft clip ID is required");
  }

  const body: Record<string, unknown> = {
    approved_by: params.approvedBy.trim(),
    rights_release_ref: params.rightsReleaseRef.trim(),
    redaction_verified: params.redactionVerified,
    sha256: params.sha256.trim().toLowerCase(),
  };
  if (params.expiresAt?.trim()) {
    body.expires_at = params.expiresAt.trim();
  }

  const res = await fetchImpl(
    `${API_BASE}/api/media/${encodeURIComponent(clipId)}/approve`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
  );

  const data = (await res.json().catch(() => ({}))) as {
    approved?: MediaAssetRecord;
    superseded_ids?: string[];
    error?: string;
    details?: string[];
  };

  if (!res.ok || !data.approved) {
    const detailText =
      Array.isArray(data.details) && data.details.length > 0
        ? `: ${data.details.join("; ")}`
        : "";
    throw new Error((data.error || `Approval failed (HTTP ${res.status})`) + detailText);
  }

  return {
    approved: data.approved,
    superseded_ids: Array.isArray(data.superseded_ids) ? data.superseded_ids : [],
  };
}

export async function fetchAssetClipLookup(
  params: {
    assetId: string;
    componentId?: string;
    modelRevision?: string;
    procedureTemplateId?: string;
    stepNumber?: string;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<ClipLookupResponse> {
  const assetId = params.assetId.trim();
  if (!assetId) {
    throw new Error("Asset ID is required");
  }

  const search = new URLSearchParams();
  if (params.componentId?.trim()) search.set("component_id", params.componentId.trim());
  if (params.modelRevision?.trim()) search.set("model_revision", params.modelRevision.trim());
  if (params.procedureTemplateId?.trim()) {
    search.set("procedure_template_id", params.procedureTemplateId.trim());
  }
  if (params.stepNumber?.trim()) search.set("step_number", params.stepNumber.trim());

  const qs = search.toString();
  const url = `${API_BASE}/api/assets/${encodeURIComponent(assetId)}/clips${qs ? `?${qs}` : ""}`;
  const res = await fetchImpl(url, { cache: "no-store" });
  const data = (await res.json().catch(() => ({}))) as ClipLookupResponse & { error?: string };

  if (!res.ok) {
    throw new Error(data.error || `Clip lookup failed (HTTP ${res.status})`);
  }

  return data;
}

export async function submitOfflineManifestCheck(
  draftEntries: readonly ManifestEntryDraft[],
  fetchImpl: typeof fetch = fetch,
): Promise<ManifestCheckResponse> {
  const entries: ClientManifestEntry[] = draftEntries
    .filter((row) => row.id.trim() !== "")
    .map((row) => {
      const parsedVer = row.version.trim() ? Number.parseInt(row.version.trim(), 10) : undefined;
      return {
        id: row.id.trim(),
        sha256: row.sha256.trim().toLowerCase(),
        ...(parsedVer !== undefined && Number.isInteger(parsedVer) ? { version: parsedVer } : {}),
      };
    });

  if (entries.length === 0) {
    throw new Error("Add at least one cached manifest entry with a clip ID");
  }

  const res = await fetchImpl(`${API_BASE}/api/media/manifest-check`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ entries }),
  });

  const data = (await res.json().catch(() => ({}))) as ManifestCheckResponse & { error?: string };
  if (!res.ok || !Array.isArray(data.results)) {
    throw new Error(data.error || `Manifest check failed (HTTP ${res.status})`);
  }

  return data;
}

function defaultChapters(): DraftChapterFormRow[] {
  return [
    {
      id: "ch-1",
      shot_type: "locate_wide",
      start_ms: "0",
      end_ms: "5000",
      component_id: "PE-101",
      model_revision: "REV-B",
      procedure_template_id: "pm-pe101-sensor",
      step_number: "1",
      landmark_note: "CV-101 infeed guard rail, left optical bracket",
      caption_text: "Wide locating shot showing CV-101 asset tag and path to PE-101 photoeye.",
    },
    {
      id: "ch-2",
      shot_type: "locate_closeup",
      start_ms: "5000",
      end_ms: "10000",
      component_id: "PE-101",
      model_revision: "REV-B",
      procedure_template_id: "pm-pe101-sensor",
      step_number: "2",
      landmark_note: "PE-101 reflector & M12 connector orientation",
      caption_text: "Close-up of PE-101 nameplate and alignment LED indicator.",
    },
    {
      id: "ch-3",
      shot_type: "safety_gate",
      start_ms: "10000",
      end_ms: "18000",
      component_id: "PE-101",
      model_revision: "REV-B",
      procedure_template_id: "pm-pe101-sensor",
      step_number: "3",
      landmark_note: "Local disconnect & E-stop verification",
      caption_text: "Verify E-stop engaged and zero conveyor motion before cleaning lens.",
    },
    {
      id: "ch-4",
      shot_type: "pm_step",
      start_ms: "18000",
      end_ms: "30000",
      component_id: "PE-101",
      model_revision: "REV-B",
      procedure_template_id: "pm-pe101-sensor",
      step_number: "4",
      landmark_note: "Microfiber wipe & green alignment LED steady",
      caption_text: "Clean PE-101 emitter lens and confirm steady alignment LED before handoff.",
    },
  ];
}

function statusBadgeVariant(
  status: ManifestCheckStatus,
): "green" | "red" | "yellow" | "gray" {
  switch (status) {
    case "valid":
      return "green";
    case "revoked":
      return "red";
    case "superseded":
    case "expired":
      return "yellow";
    default:
      return "gray";
  }
}

export interface MediaReviewStudioProps {
  initialTab?: StudioTab;
  initialAssetId?: string;
  initialRawTranscript?: string;
  initialDrafts?: DraftClipQueueItem[];
  initialApprovalForm?: {
    redactionVerified?: boolean;
    rightsReleaseRef?: string;
    reviewerName?: string;
    expiresAt?: string;
  };
  initialApprovalResult?: ApprovalSubmissionState | null;
  initialLookupQuery?: {
    assetId?: string;
    componentId?: string;
    modelRevision?: string;
    procedureTemplateId?: string;
    stepNumber?: string;
  };
  initialLookupResult?: ClipLookupResponse | null;
  initialManifestEntries?: ManifestEntryDraft[];
  initialManifestResult?: ManifestCheckResponse | null;
}

export function MediaReviewStudio({
  initialTab = "upload",
  initialAssetId = "CV-101",
  initialRawTranscript = "",
  initialDrafts = [],
  initialApprovalForm,
  initialApprovalResult = null,
  initialLookupQuery,
  initialLookupResult = null,
  initialManifestEntries,
  initialManifestResult = null,
}: MediaReviewStudioProps) {
  const [activeTab, setActiveTab] = useState<StudioTab>(initialTab);

  // ── Tab 1: Upload Draft State ──────────────────────────────────────────
  const [assetId, setAssetId] = useState(initialAssetId);
  const [sourceType, setSourceType] = useState<MediaSourceType>("recorded_walkthrough");
  const [title, setTitle] = useState("CV-101 Walkaround & PE-101 PM Video");
  const [storageKey, setStorageKey] = useState("media/cv101/walkaround-pe101-pm.mp4");
  const [sha256, setSha256] = useState("");
  const [durationMs, setDurationMs] = useState("300000");
  const [rawTranscript, setRawTranscript] = useState(initialRawTranscript);
  const [chapters, setChapters] = useState<DraftChapterFormRow[]>(defaultChapters);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadSuccess, setUploadSuccess] = useState<DraftClipQueueItem | null>(null);
  const [hashingFile, setHashingFile] = useState(false);

  // ── Tab 2: Review & Approval Queue State ───────────────────────────────
  const [draftQueue, setDraftQueue] = useState<DraftClipQueueItem[]>(initialDrafts);
  const [selectedDraftId, setSelectedDraftId] = useState<string>(
    initialDrafts[0]?.media_asset.id ?? "",
  );
  const [manualClipId, setManualClipId] = useState("");
  const [manualClipSha256, setManualClipSha256] = useState("");
  const [redactionVerified, setRedactionVerified] = useState(
    initialApprovalForm?.redactionVerified ?? false,
  );
  const [rightsReleaseRef, setRightsReleaseRef] = useState(
    initialApprovalForm?.rightsReleaseRef ?? "",
  );
  const [reviewerName, setReviewerName] = useState(initialApprovalForm?.reviewerName ?? "");
  const [expiresAt, setExpiresAt] = useState(initialApprovalForm?.expiresAt ?? "");
  const [approving, setApproving] = useState(false);
  const [approvalError, setApprovalError] = useState<string | null>(null);
  const [approvalResult, setApprovalResult] = useState<ApprovalSubmissionState | null>(
    initialApprovalResult,
  );

  // ── Tab 3: Lookup & Manifest Revocation State ──────────────────────────
  const [lookupAssetId, setLookupAssetId] = useState(
    initialLookupQuery?.assetId ?? initialAssetId,
  );
  const [lookupComponentId, setLookupComponentId] = useState(
    initialLookupQuery?.componentId ?? "PE-101",
  );
  const [lookupModelRev, setLookupModelRev] = useState(
    initialLookupQuery?.modelRevision ?? "REV-B",
  );
  const [lookupProcedureId, setLookupProcedureId] = useState(
    initialLookupQuery?.procedureTemplateId ?? "",
  );
  const [lookupStepNum, setLookupStepNum] = useState(initialLookupQuery?.stepNumber ?? "");
  const [lookingUp, setLookingUp] = useState(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [lookupResult, setLookupResult] = useState<ClipLookupResponse | null>(initialLookupResult);

  const [manifestEntries, setManifestEntries] = useState<ManifestEntryDraft[]>(
    initialManifestEntries ?? [{ id: "", sha256: "", version: "1" }],
  );
  const [checkingManifest, setCheckingManifest] = useState(false);
  const [manifestError, setManifestError] = useState<string | null>(null);
  const [manifestResult, setManifestResult] = useState<ManifestCheckResponse | null>(
    initialManifestResult,
  );

  // Live redacted transcript preview (pure client-side scrub via service.ts)
  const redactedTranscriptPreview = useMemo(
    () => redactClipTranscript(rawTranscript),
    [rawTranscript],
  );
  const transcriptWasRedacted =
    rawTranscript.length > 0 && redactedTranscriptPreview !== rawTranscript;

  const selectedDraft = useMemo(
    () => draftQueue.find((d) => d.media_asset.id === selectedDraftId) ?? draftQueue[0] ?? null,
    [draftQueue, selectedDraftId],
  );

  const effectiveClipId = selectedDraft?.media_asset.id ?? manualClipId.trim();
  const effectiveSha256 = selectedDraft?.media_asset.sha256 ?? manualClipSha256.trim();

  const approvalGate = useMemo(
    () =>
      getApprovalGateStatus({
        draft: selectedDraft?.media_asset ?? null,
        redactionVerified,
        rightsReleaseRef,
        reviewerName,
        sha256: effectiveSha256,
        expiresAt,
      }),
    [selectedDraft, redactionVerified, rightsReleaseRef, reviewerName, effectiveSha256, expiresAt],
  );

  const canApprove = Boolean(effectiveClipId) && approvalGate.ok && !approving;

  // Compute SHA-256 of a selected local video file in the browser
  async function handleLocalFileHash(file: File | null) {
    if (!file) return;
    setHashingFile(true);
    setUploadError(null);
    try {
      const buffer = await file.arrayBuffer();
      const digest = await crypto.subtle.digest("SHA-256", buffer);
      const hex = Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      setSha256(hex);
      if (!storageKey.trim()) {
        const safeName = file.name.replace(/[^a-zA-Z0-9._-]+/g, "-").toLowerCase();
        setStorageKey(`media/${assetId.trim().toLowerCase() || "asset"}/${safeName}`);
      }
    } catch (err) {
      setUploadError(
        err instanceof Error ? `Could not hash file: ${err.message}` : "Could not hash file",
      );
    } finally {
      setHashingFile(false);
    }
  }

  function addChapter() {
    const last = chapters[chapters.length - 1];
    const nextStart = last ? Number.parseInt(last.end_ms, 10) || 0 : 0;
    const nextEnd = nextStart + 10_000;
    setChapters((prev) => [
      ...prev,
      {
        id: `ch-${Date.now()}-${prev.length + 1}`,
        shot_type: "pm_step",
        start_ms: String(nextStart),
        end_ms: String(nextEnd),
        component_id: last?.component_id ?? "PE-101",
        model_revision: last?.model_revision ?? "REV-B",
        procedure_template_id: last?.procedure_template_id ?? "",
        step_number: String(prev.length + 1),
        landmark_note: "",
        caption_text: "",
      },
    ]);
  }

  function updateChapter(id: string, patch: Partial<DraftChapterFormRow>) {
    setChapters((prev) => prev.map((ch) => (ch.id === id ? { ...ch, ...patch } : ch)));
  }

  function removeChapter(id: string) {
    setChapters((prev) => prev.filter((ch) => ch.id !== id));
  }

  async function handleUploadSubmit(e: React.FormEvent) {
    e.preventDefault();
    setUploadError(null);
    setUploadSuccess(null);
    setUploading(true);
    try {
      const created = await submitDraftClip({
        assetId,
        sourceType,
        title,
        storageKey,
        sha256,
        durationMs,
        rawTranscript,
        chapters,
      });
      setUploadSuccess(created);
      setDraftQueue((prev) => [created, ...prev]);
      setSelectedDraftId(created.media_asset.id);
      setRedactionVerified(false);
      setApprovalResult(null);
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : "Failed to upload draft clip");
    } finally {
      setUploading(false);
    }
  }

  async function handleApproveSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!canApprove) return;
    setApprovalError(null);
    setApprovalResult(null);
    setApproving(true);
    try {
      const result = await submitMediaApproval({
        clipId: effectiveClipId,
        approvedBy: reviewerName,
        rightsReleaseRef,
        redactionVerified,
        sha256: effectiveSha256,
        expiresAt,
      });
      setApprovalResult(result);
      setDraftQueue((prev) =>
        prev.map((item) => {
          if (item.media_asset.id === result.approved.id) {
            return { ...item, media_asset: result.approved };
          }
          if (result.superseded_ids.includes(item.media_asset.id)) {
            return {
              ...item,
              media_asset: { ...item.media_asset, status: "superseded" },
            };
          }
          return item;
        }),
      );
    } catch (err) {
      setApprovalError(err instanceof Error ? err.message : "Approval request failed");
    } finally {
      setApproving(false);
    }
  }

  async function handleLookupSubmit(e: React.FormEvent) {
    e.preventDefault();
    setLookupError(null);
    setLookingUp(true);
    try {
      const data = await fetchAssetClipLookup({
        assetId: lookupAssetId,
        componentId: lookupComponentId,
        modelRevision: lookupModelRev,
        procedureTemplateId: lookupProcedureId,
        stepNumber: lookupStepNum,
      });
      setLookupResult(data);
    } catch (err) {
      setLookupError(err instanceof Error ? err.message : "Clip lookup failed");
    } finally {
      setLookingUp(false);
    }
  }

  async function handleManifestCheckSubmit(e: React.FormEvent) {
    e.preventDefault();
    setManifestError(null);
    setCheckingManifest(true);
    try {
      const data = await submitOfflineManifestCheck(manifestEntries);
      setManifestResult(data);
    } catch (err) {
      setManifestError(err instanceof Error ? err.message : "Manifest check failed");
    } finally {
      setCheckingManifest(false);
    }
  }

  function sendApprovedToManifestTester(asset: MediaAssetRecord) {
    setManifestEntries((prev) => {
      const filtered = prev.filter((row) => row.id.trim() !== "");
      return [
        { id: asset.id, sha256: asset.sha256, version: String(asset.version) },
        ...filtered,
      ];
    });
    setLookupAssetId(asset.asset_id);
    setActiveTab("lookup");
  }

  const parsedDurationNum = Number.parseInt(durationMs, 10);
  const trimmedShaLength = sha256.trim().length;
  const shaValid: boolean = isValidSha256(sha256);

  return (
    <div className="p-4 sm:p-6 max-w-6xl mx-auto space-y-6">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <div className="flex items-center gap-2.5">
            <div
              className="flex h-9 w-9 items-center justify-center rounded-lg text-white shrink-0"
              style={{ backgroundColor: "var(--brand-mira-orange)" }}
            >
              <Film className="h-5 w-5" />
            </div>
            <h1 className="text-2xl font-semibold tracking-tight text-[var(--foreground)]">
              Media Review &amp; Approval Studio
            </h1>
          </div>
          <p className="text-sm text-[var(--foreground-muted)] mt-1.5 max-w-3xl">
            Register plant-floor walkarounds and PM clips, verify automated transcript redaction
            and site rights release, promote immutable <code className="font-mono text-xs">vN</code>{" "}
            revisions, inspect missing-footage 3-shot guides, and verify offline SHA-256 manifest
            revocation.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <Badge variant="outline" className="border-amber-500/40 text-amber-600 dark:text-amber-300">
            <ShieldAlert className="h-3.5 w-3.5" />
            AI-generated video prohibited
          </Badge>
          <Badge variant="secondary">
            <ShieldCheck className="h-3.5 w-3.5" />
            Fail-closed governance
          </Badge>
        </div>
      </div>

      {/* Studio Tab Bar */}
      <div
        role="tablist"
        aria-label="Media Review Studio Sections"
        className="grid grid-cols-1 sm:grid-cols-3 gap-2 rounded-xl border border-[var(--border-default)] bg-[var(--surface-1)] p-1.5"
      >
        <button
          type="button"
          role="tab"
          id="tab-upload"
          aria-selected={activeTab === "upload"}
          aria-controls="panel-upload"
          onClick={() => setActiveTab("upload")}
          className={`flex items-center justify-center gap-2 rounded-lg px-3 py-2.5 text-sm font-medium transition-all cursor-pointer ${
            activeTab === "upload"
              ? "bg-[var(--surface-0)] text-[var(--foreground)] shadow-sm border border-[var(--border-default)]"
              : "text-[var(--foreground-muted)] hover:text-[var(--foreground)]"
          }`}
        >
          <Upload className="h-4 w-4" />
          <span>1. Upload Draft Walkaround / PM</span>
        </button>

        <button
          type="button"
          role="tab"
          id="tab-approve"
          aria-selected={activeTab === "approve"}
          aria-controls="panel-approve"
          onClick={() => setActiveTab("approve")}
          className={`flex items-center justify-center gap-2 rounded-lg px-3 py-2.5 text-sm font-medium transition-all cursor-pointer ${
            activeTab === "approve"
              ? "bg-[var(--surface-0)] text-[var(--foreground)] shadow-sm border border-[var(--border-default)]"
              : "text-[var(--foreground-muted)] hover:text-[var(--foreground)]"
          }`}
        >
          <ClipboardCheck className="h-4 w-4" />
          <span>2. Review, Redact &amp; Approve Queue</span>
          {draftQueue.length > 0 && (
            <Badge variant="default" className="ml-1">
              {draftQueue.length}
            </Badge>
          )}
        </button>

        <button
          type="button"
          role="tab"
          id="tab-lookup"
          aria-selected={activeTab === "lookup"}
          aria-controls="panel-lookup"
          onClick={() => setActiveTab("lookup")}
          className={`flex items-center justify-center gap-2 rounded-lg px-3 py-2.5 text-sm font-medium transition-all cursor-pointer ${
            activeTab === "lookup"
              ? "bg-[var(--surface-0)] text-[var(--foreground)] shadow-sm border border-[var(--border-default)]"
              : "text-[var(--foreground-muted)] hover:text-[var(--foreground)]"
          }`}
        >
          <Search className="h-4 w-4" />
          <span>3. Tech Lookup &amp; Offline Revocation</span>
        </button>
      </div>

      {/* ════════════════════════════════════════════════════════════════════ */}
      {/* TAB 1: UPLOAD DRAFT WALKAROUND / PM VIDEO                           */}
      {/* ════════════════════════════════════════════════════════════════════ */}
      {activeTab === "upload" && (
        <section id="panel-upload" role="tabpanel" aria-labelledby="tab-upload" className="space-y-6">
          {/* Policy notice */}
          <div
            data-testid="ai-video-prohibited-notice"
            className="flex items-start gap-3 rounded-xl border border-amber-500/30 bg-[var(--status-orange-bg)] px-4 py-3 text-sm"
          >
            <AlertTriangle className="h-5 w-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
            <div className="space-y-0.5">
              <p className="font-medium text-[var(--foreground)]">
                Verified real-world sources only — AI-generated video is strictly prohibited
              </p>
              <p className="text-xs text-[var(--foreground-muted)]">
                Allowed source types are strictly limited to{" "}
                <code className="font-mono">recorded_walkthrough</code>,{" "}
                <code className="font-mono">licensed_oem_video</code>,{" "}
                <code className="font-mono">annotated_manual</code>, and{" "}
                <code className="font-mono">cad_schematic</code>. Every upload lands as{" "}
                <code className="font-mono">draft</code> with{" "}
                <code className="font-mono">redaction_verified = false</code> until human approval.
              </p>
            </div>
          </div>

          <form onSubmit={handleUploadSubmit} className="space-y-6">
            <Card className="border border-[var(--border-default)] bg-[var(--surface-0)]">
              <CardHeader>
                <CardTitle>Clip Artifact Metadata</CardTitle>
              </CardHeader>
              <CardContent className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label
                    htmlFor="upload-asset-id"
                    className="text-xs font-medium text-[var(--foreground)]"
                  >
                    Asset ID *
                  </label>
                  <Input
                    id="upload-asset-id"
                    value={assetId}
                    onChange={(e) => setAssetId(e.target.value)}
                    placeholder="e.g. CV-101"
                    required
                  />
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="upload-source-type"
                    className="text-xs font-medium text-[var(--foreground)]"
                  >
                    Verified Source Type * (AI-generated video prohibited)
                  </label>
                  <select
                    id="upload-source-type"
                    value={sourceType}
                    onChange={(e) => setSourceType(e.target.value as MediaSourceType)}
                    className="flex h-9 w-full rounded-lg border border-[var(--border)] bg-[var(--surface-0)] px-3 py-1 text-sm text-[var(--foreground)] focus:outline-none focus:ring-2 focus:ring-[var(--brand-blue)]"
                  >
                    {ALLOWED_SOURCE_TYPE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label} ({opt.value})
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1.5 md:col-span-2">
                  <label
                    htmlFor="upload-title"
                    className="text-xs font-medium text-[var(--foreground)]"
                  >
                    Title *
                  </label>
                  <Input
                    id="upload-title"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder="CV-101 5-Minute Walkaround & PE-101 PM Video"
                    required
                  />
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="upload-storage-key"
                    className="text-xs font-medium text-[var(--foreground)]"
                  >
                    Object Storage Key *
                  </label>
                  <Input
                    id="upload-storage-key"
                    value={storageKey}
                    onChange={(e) => setStorageKey(e.target.value)}
                    placeholder="media/cv101/walkaround-2026-12.mp4"
                    className="font-mono text-xs"
                    required
                  />
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="upload-duration-ms"
                    className="text-xs font-medium text-[var(--foreground)]"
                  >
                    Duration (ms) *{" "}
                    <span className="text-[var(--foreground-muted)] font-normal">
                      ({Number.isInteger(parsedDurationNum) && parsedDurationNum > 0
                        ? formatDurationMs(parsedDurationNum)
                        : "invalid"})
                    </span>
                  </label>
                  <Input
                    id="upload-duration-ms"
                    type="number"
                    min={1}
                    step={1}
                    value={durationMs}
                    onChange={(e) => setDurationMs(e.target.value)}
                    placeholder="300000"
                    required
                  />
                </div>

                <div className="space-y-1.5 md:col-span-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label
                      htmlFor="upload-sha256"
                      className="text-xs font-medium text-[var(--foreground)]"
                    >
                      Artifact SHA-256 Digest (64-char hex) *
                    </label>
                    <label className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--brand-blue)] hover:underline cursor-pointer">
                      <input
                        type="file"
                        accept="video/*,.mp4,.mov,.webm,.pdf"
                        className="sr-only"
                        onChange={(e) => void handleLocalFileHash(e.target.files?.[0] ?? null)}
                      />
                      {hashingFile ? "Hashing file..." : "Compute SHA-256 from local file"}
                    </label>
                  </div>
                  <Input
                    id="upload-sha256"
                    value={sha256}
                    onChange={(e) => setSha256(e.target.value)}
                    placeholder="64 lowercase hex characters (computed from MP4 artifact)"
                    className="font-mono text-xs"
                    required
                  />
                  {trimmedShaLength > 0 && (
                    <p
                      className={`text-xs ${
                        shaValid ? "text-[var(--status-green-ink)]" : "text-[var(--status-red)]"
                      }`}
                    >
                      {shaValid
                        ? "Valid 64-character SHA-256 hex digest"
                        : `Invalid SHA-256 (${trimmedShaLength}/64 hex characters)`}
                    </p>
                  )}
                </div>
              </CardContent>
            </Card>

            {/* Raw Narration Transcript + Live Redacted Preview */}
            <Card className="border border-[var(--border-default)] bg-[var(--surface-0)]">
              <CardHeader>
                <div className="flex items-center justify-between gap-2">
                  <CardTitle>Narration Transcript &amp; Live Redaction Preview</CardTitle>
                  {transcriptWasRedacted ? (
                    <Badge variant="yellow" data-testid="redaction-active-badge">
                      Sensitive tokens scrubbed live
                    </Badge>
                  ) : (
                    <Badge variant="secondary">Auto-redactor active</Badge>
                  )}
                </div>
              </CardHeader>
              <CardContent className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label
                    htmlFor="upload-raw-transcript"
                    className="text-xs font-medium text-[var(--foreground)]"
                  >
                    Raw Narration Transcript
                  </label>
                  <textarea
                    id="upload-raw-transcript"
                    rows={5}
                    value={rawTranscript}
                    onChange={(e) => setRawTranscript(e.target.value)}
                    placeholder="Paste raw walkaround narration here — IPv4 addresses, MAC addresses, bearer tokens, passwords, and serial numbers are scrubbed automatically."
                    className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface-0)] px-3 py-2 text-sm text-[var(--foreground)] placeholder:text-[var(--foreground-subtle)] focus:outline-none focus:ring-2 focus:ring-[var(--brand-blue)]"
                  />
                </div>

                <div className="space-y-1.5">
                  <span className="text-xs font-medium text-[var(--foreground)] block">
                    Live Redacted Preview (<code className="font-mono">redactClipTranscript</code>)
                  </span>
                  <div
                    data-testid="live-redacted-transcript"
                    className="min-h-[124px] rounded-lg border border-[var(--border-default)] bg-[var(--surface-1)] p-3 text-sm font-mono whitespace-pre-wrap break-words text-[var(--foreground)]"
                  >
                    {redactedTranscriptPreview || (
                      <span className="text-[var(--foreground-subtle)] font-sans">
                        Redacted transcript preview will appear here as you type.
                      </span>
                    )}
                  </div>
                </div>
              </CardContent>
            </Card>

            {/* Chapter Builder */}
            <Card className="border border-[var(--border-default)] bg-[var(--surface-0)]">
              <CardHeader>
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <CardTitle>Chapter Builder ({chapters.length})</CardTitle>
                    <p className="text-xs text-[var(--foreground-muted)] mt-0.5">
                      Tag exact component IDs, model revisions, shot types (
                      <code className="font-mono">locate_wide</code>,{" "}
                      <code className="font-mono">locate_closeup</code>,{" "}
                      <code className="font-mono">pm_step</code>,{" "}
                      <code className="font-mono">safety_gate</code>), timestamps, and landmarks.
                    </p>
                  </div>
                  <Button type="button" variant="outline" size="sm" onClick={addChapter}>
                    <Plus className="h-4 w-4" />
                    Add Chapter
                  </Button>
                </div>
              </CardHeader>
              <CardContent className="space-y-4">
                {chapters.length === 0 ? (
                  <p className="text-sm text-[var(--foreground-muted)] text-center py-6 border border-dashed border-[var(--border-default)] rounded-lg">
                    No chapters added yet. Click &ldquo;Add Chapter&rdquo; to map walkaround
                    timestamps to components.
                  </p>
                ) : (
                  chapters.map((ch, idx) => {
                    const redactedCaption = redactClipTranscript(ch.caption_text);
                    const captionChanged =
                      ch.caption_text.length > 0 && redactedCaption !== ch.caption_text;
                    return (
                      <div
                        key={ch.id}
                        data-testid={`chapter-row-${idx}`}
                        className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-1)] p-4 space-y-3"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <Badge variant="default">Chapter {idx + 1}</Badge>
                            <span className="text-xs font-mono text-[var(--foreground-muted)]">
                              {formatDurationMs(Number.parseInt(ch.start_ms, 10) || 0)} –{" "}
                              {formatDurationMs(Number.parseInt(ch.end_ms, 10) || 0)}
                            </span>
                          </div>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => removeChapter(ch.id)}
                            aria-label={`Remove chapter ${idx + 1}`}
                          >
                            <Trash2 className="h-4 w-4 text-[var(--status-red)]" />
                          </Button>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                          <div className="space-y-1">
                            <label className="text-xs font-medium text-[var(--foreground-muted)]">
                              Shot Type *
                            </label>
                            <select
                              value={ch.shot_type}
                              onChange={(e) =>
                                updateChapter(ch.id, {
                                  shot_type: e.target.value as MediaShotType,
                                })
                              }
                              className="flex h-9 w-full rounded-lg border border-[var(--border)] bg-[var(--surface-0)] px-2.5 text-xs text-[var(--foreground)]"
                            >
                              {CHAPTER_SHOT_TYPE_OPTIONS.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                          </div>

                          <div className="space-y-1">
                            <label className="text-xs font-medium text-[var(--foreground-muted)]">
                              Component ID *
                            </label>
                            <Input
                              value={ch.component_id}
                              onChange={(e) =>
                                updateChapter(ch.id, { component_id: e.target.value })
                              }
                              placeholder="PE-101 / VFD-GS10"
                            />
                          </div>

                          <div className="space-y-1">
                            <label className="text-xs font-medium text-[var(--foreground-muted)]">
                              Model Revision
                            </label>
                            <Input
                              value={ch.model_revision}
                              onChange={(e) =>
                                updateChapter(ch.id, { model_revision: e.target.value })
                              }
                              placeholder="REV-B"
                            />
                          </div>

                          <div className="grid grid-cols-2 gap-2">
                            <div className="space-y-1">
                              <label className="text-xs font-medium text-[var(--foreground-muted)]">
                                Start (ms) *
                              </label>
                              <Input
                                type="number"
                                min={0}
                                value={ch.start_ms}
                                onChange={(e) =>
                                  updateChapter(ch.id, { start_ms: e.target.value })
                                }
                              />
                            </div>
                            <div className="space-y-1">
                              <label className="text-xs font-medium text-[var(--foreground-muted)]">
                                End (ms) *
                              </label>
                              <Input
                                type="number"
                                min={1}
                                value={ch.end_ms}
                                onChange={(e) =>
                                  updateChapter(ch.id, { end_ms: e.target.value })
                                }
                              />
                            </div>
                          </div>

                          <div className="space-y-1 sm:col-span-2">
                            <label className="text-xs font-medium text-[var(--foreground-muted)]">
                              Landmark Note
                            </label>
                            <Input
                              value={ch.landmark_note}
                              onChange={(e) =>
                                updateChapter(ch.id, { landmark_note: e.target.value })
                              }
                              placeholder="Physical landmark leading technician to component"
                            />
                          </div>

                          <div className="space-y-1">
                            <label className="text-xs font-medium text-[var(--foreground-muted)]">
                              Procedure Template ID
                            </label>
                            <Input
                              value={ch.procedure_template_id}
                              onChange={(e) =>
                                updateChapter(ch.id, {
                                  procedure_template_id: e.target.value,
                                })
                              }
                              placeholder="pm-pe101-sensor"
                            />
                          </div>

                          <div className="space-y-1">
                            <label className="text-xs font-medium text-[var(--foreground-muted)]">
                              Step #
                            </label>
                            <Input
                              type="number"
                              min={1}
                              value={ch.step_number}
                              onChange={(e) =>
                                updateChapter(ch.id, { step_number: e.target.value })
                              }
                              placeholder="1"
                            />
                          </div>

                          <div className="space-y-1 sm:col-span-2 lg:col-span-4">
                            <div className="flex items-center justify-between gap-2">
                              <label className="text-xs font-medium text-[var(--foreground-muted)]">
                                Chapter Caption / Transcript
                              </label>
                              {rawTranscript.trim() && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    updateChapter(ch.id, {
                                      caption_text: redactedTranscriptPreview,
                                    })
                                  }
                                  className="text-xs text-[var(--brand-blue)] hover:underline cursor-pointer"
                                >
                                  Use redacted narration
                                </button>
                              )}
                            </div>
                            <Input
                              value={ch.caption_text}
                              onChange={(e) =>
                                updateChapter(ch.id, { caption_text: e.target.value })
                              }
                              placeholder="Redacted narration for this chapter..."
                            />
                            {captionChanged && (
                              <p className="text-xs font-mono text-amber-600 dark:text-amber-300">
                                Redacted preview: {redactedCaption}
                              </p>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })
                )}
              </CardContent>
            </Card>

            {uploadError && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-xl border border-red-500/30 bg-[var(--status-red-bg)] px-4 py-3 text-sm text-[var(--status-red)]"
              >
                <XCircle className="h-4 w-4 shrink-0 mt-0.5" />
                <span>{uploadError}</span>
              </div>
            )}

            {uploadSuccess && (
              <div
                data-testid="upload-success-banner"
                className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 rounded-xl border border-green-500/30 bg-[var(--status-green-bg)] px-4 py-3 text-sm"
              >
                <div className="flex items-start gap-2 text-[var(--status-green-ink)]">
                  <CheckCircle2 className="h-5 w-5 shrink-0 mt-0.5" />
                  <div>
                    <p className="font-medium">
                      Draft registered: {uploadSuccess.media_asset.title} (status:{" "}
                      <code className="font-mono">{uploadSuccess.media_asset.status}</code>)
                    </p>
                    <p className="text-xs font-mono opacity-90">
                      ID: {uploadSuccess.media_asset.id} • {uploadSuccess.chapters.length} chapter
                      {uploadSuccess.chapters.length === 1 ? "" : "s"} stored with redaction applied
                    </p>
                  </div>
                </div>
                <Button
                  type="button"
                  size="sm"
                  onClick={() => {
                    setSelectedDraftId(uploadSuccess.media_asset.id);
                    setActiveTab("approve");
                  }}
                >
                  Open in Approval Queue
                </Button>
              </div>
            )}

            <div className="flex items-center justify-end gap-3">
              <Button type="submit" disabled={uploading}>
                {uploading ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Registering Draft...
                  </>
                ) : (
                  <>
                    <Upload className="h-4 w-4" />
                    Register Draft Clip
                  </>
                )}
              </Button>
            </div>
          </form>
        </section>
      )}

      {/* ════════════════════════════════════════════════════════════════════ */}
      {/* TAB 2: REVIEW, REDACT & APPROVE QUEUE                               */}
      {/* ════════════════════════════════════════════════════════════════════ */}
      {activeTab === "approve" && (
        <section
          id="panel-approve"
          role="tabpanel"
          aria-labelledby="tab-approve"
          className="grid grid-cols-1 lg:grid-cols-12 gap-6"
        >
          {/* Left column: Draft queue selector / manual clip loader */}
          <div className="lg:col-span-4 space-y-4">
            <Card className="border border-[var(--border-default)] bg-[var(--surface-0)]">
              <CardHeader>
                <CardTitle>Draft Review Queue ({draftQueue.length})</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2.5">
                {draftQueue.length === 0 ? (
                  <p className="text-xs text-[var(--foreground-muted)] leading-relaxed">
                    No drafts uploaded in this session yet. Upload a walkaround in Tab 1 or enter
                    an existing draft clip UUID + SHA-256 below.
                  </p>
                ) : (
                  draftQueue.map((item) => {
                    const active = selectedDraft?.media_asset.id === item.media_asset.id;
                    return (
                      <button
                        key={item.media_asset.id}
                        type="button"
                        onClick={() => {
                          setSelectedDraftId(item.media_asset.id);
                          setApprovalError(null);
                        }}
                        className={`w-full text-left rounded-lg border p-3 transition-colors cursor-pointer ${
                          active
                            ? "border-[var(--brand-blue)] bg-[var(--status-blue-bg)]/40"
                            : "border-[var(--border-default)] bg-[var(--surface-1)] hover:border-[var(--border-strong)]"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-sm font-medium text-[var(--foreground)] truncate">
                            {item.media_asset.title}
                          </span>
                          <Badge
                            variant={
                              item.media_asset.status === "approved"
                                ? "green"
                                : item.media_asset.status === "superseded"
                                  ? "superseded"
                                  : "yellow"
                            }
                          >
                            {item.media_asset.status} v{item.media_asset.version}
                          </Badge>
                        </div>
                        <p className="text-xs text-[var(--foreground-muted)] mt-1 font-mono truncate">
                          {item.media_asset.asset_id} • {item.media_asset.source_type}
                        </p>
                      </button>
                    );
                  })
                )}

                {draftQueue.length === 0 && (
                  <div className="pt-3 border-t border-[var(--border-default)] space-y-2.5">
                    <p className="text-xs font-medium text-[var(--foreground)]">
                      Approve existing draft by ID
                    </p>
                    <Input
                      aria-label="Existing draft clip ID"
                      value={manualClipId}
                      onChange={(e) => setManualClipId(e.target.value)}
                      placeholder="Draft clip UUID"
                      className="font-mono text-xs"
                    />
                    <Input
                      aria-label="Existing draft SHA-256"
                      value={manualClipSha256}
                      onChange={(e) => setManualClipSha256(e.target.value)}
                      placeholder="Expected 64-char SHA-256 digest"
                      className="font-mono text-xs"
                    />
                  </div>
                )}
              </CardContent>
            </Card>
          </div>

          {/* Right column: Selected draft inspection + Fail-closed approval form */}
          <div className="lg:col-span-8 space-y-4">
            {selectedDraft && (
              <Card className="border border-[var(--border-default)] bg-[var(--surface-0)]">
                <CardHeader>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <CardTitle>{selectedDraft.media_asset.title}</CardTitle>
                      <p className="text-xs text-[var(--foreground-muted)] mt-0.5 font-mono">
                        Clip ID: {selectedDraft.media_asset.id} • Asset:{" "}
                        {selectedDraft.media_asset.asset_id}
                      </p>
                    </div>
                    <Badge
                      variant={
                        selectedDraft.media_asset.status === "approved" ? "green" : "yellow"
                      }
                    >
                      {selectedDraft.media_asset.status} (v{selectedDraft.media_asset.version})
                    </Badge>
                  </div>
                </CardHeader>
                <CardContent className="space-y-4">
                  <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                    <div className="rounded-lg bg-[var(--surface-1)] p-2.5">
                      <dt className="text-[var(--foreground-muted)]">Source Type</dt>
                      <dd className="font-mono font-medium text-[var(--foreground)] mt-0.5">
                        {selectedDraft.media_asset.source_type}
                      </dd>
                    </div>
                    <div className="rounded-lg bg-[var(--surface-1)] p-2.5">
                      <dt className="text-[var(--foreground-muted)]">Duration</dt>
                      <dd className="font-mono font-medium text-[var(--foreground)] mt-0.5">
                        {formatDurationMs(selectedDraft.media_asset.duration_ms)} (
                        {selectedDraft.media_asset.duration_ms} ms)
                      </dd>
                    </div>
                    <div className="rounded-lg bg-[var(--surface-1)] p-2.5 sm:col-span-2">
                      <dt className="text-[var(--foreground-muted)]">Storage Key</dt>
                      <dd className="font-mono text-[var(--foreground)] mt-0.5 break-all">
                        {selectedDraft.media_asset.storage_key}
                      </dd>
                    </div>
                    <div className="rounded-lg bg-[var(--surface-1)] p-2.5 sm:col-span-2">
                      <dt className="text-[var(--foreground-muted)]">Artifact SHA-256</dt>
                      <dd className="font-mono text-[var(--foreground)] mt-0.5 break-all">
                        {selectedDraft.media_asset.sha256}
                      </dd>
                    </div>
                  </dl>

                  {selectedDraft.redacted_transcript_preview && (
                    <div className="space-y-1">
                      <p className="text-xs font-medium text-[var(--foreground)]">
                        Redacted Narration Transcript
                      </p>
                      <div
                        data-testid="review-redacted-transcript"
                        className="rounded-lg border border-[var(--border-default)] bg-[var(--surface-1)] p-3 text-xs font-mono whitespace-pre-wrap text-[var(--foreground)]"
                      >
                        {redactClipTranscript(selectedDraft.redacted_transcript_preview)}
                      </div>
                    </div>
                  )}

                  {selectedDraft.chapters.length > 0 && (
                    <div className="space-y-2">
                      <p className="text-xs font-medium text-[var(--foreground)]">
                        Redacted Chapters ({selectedDraft.chapters.length})
                      </p>
                      <div className="space-y-2">
                        {selectedDraft.chapters.map((ch) => (
                          <div
                            key={ch.id}
                            className="rounded-lg border border-[var(--border-default)] bg-[var(--surface-1)] p-3 text-xs space-y-1"
                          >
                            <div className="flex flex-wrap items-center gap-2">
                              <Badge variant="outline">{ch.shot_type}</Badge>
                              <span className="font-mono font-medium text-[var(--foreground)]">
                                {ch.component_id}
                                {ch.model_revision ? ` (${ch.model_revision})` : ""}
                              </span>
                              <span className="font-mono text-[var(--foreground-muted)]">
                                {formatDurationMs(ch.start_ms)} – {formatDurationMs(ch.end_ms)}
                              </span>
                            </div>
                            <p className="text-[var(--foreground)]">
                              {redactClipTranscript(ch.caption_text)}
                            </p>
                            {ch.landmark_note && (
                              <p className="text-[var(--foreground-muted)]">
                                Landmark: {redactClipTranscript(ch.landmark_note)}
                              </p>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </CardContent>
              </Card>
            )}

            {/* Governance Approval Form */}
            <Card className="border border-[var(--border-default)] bg-[var(--surface-0)]">
              <CardHeader>
                <CardTitle>Human Review, Redaction &amp; Rights Release Gate</CardTitle>
              </CardHeader>
              <CardContent>
                <form onSubmit={handleApproveSubmit} className="space-y-4">
                  <label className="flex items-start gap-3 rounded-lg border border-[var(--border-default)] bg-[var(--surface-1)] p-3.5 cursor-pointer">
                    <input
                      id="approve-redaction-verified"
                      type="checkbox"
                      checked={redactionVerified}
                      onChange={(e) => setRedactionVerified(e.target.checked)}
                      className="mt-0.5 h-4 w-4 rounded border-[var(--border-strong)]"
                    />
                    <span className="text-sm text-[var(--foreground)]">
                      <strong>
                        Redaction verified: bystanders, credentials, IPs &amp; screens scrubbed
                      </strong>
                      <span className="block text-xs text-[var(--foreground-muted)] mt-0.5">
                        Required fail-closed attestation before promoting an immutable technician
                        revision.
                      </span>
                    </span>
                  </label>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div className="space-y-1.5">
                      <label
                        htmlFor="approve-rights-release-ref"
                        className="text-xs font-medium text-[var(--foreground)]"
                      >
                        Rights release reference *
                      </label>
                      <Input
                        id="approve-rights-release-ref"
                        value={rightsReleaseRef}
                        onChange={(e) => setRightsReleaseRef(e.target.value)}
                        placeholder="SITE-MEDIA-REL-2026-01"
                        required
                      />
                    </div>

                    <div className="space-y-1.5">
                      <label
                        htmlFor="approve-reviewer-name"
                        className="text-xs font-medium text-[var(--foreground)]"
                      >
                        Reviewer name *
                      </label>
                      <Input
                        id="approve-reviewer-name"
                        value={reviewerName}
                        onChange={(e) => setReviewerName(e.target.value)}
                        placeholder="Mike Harper"
                        required
                      />
                    </div>

                    <div className="space-y-1.5 sm:col-span-2">
                      <label
                        htmlFor="approve-expires-at"
                        className="text-xs font-medium text-[var(--foreground)]"
                      >
                        Expires at (ISO-8601, optional)
                      </label>
                      <Input
                        id="approve-expires-at"
                        value={expiresAt}
                        onChange={(e) => setExpiresAt(e.target.value)}
                        placeholder="2027-12-31T23:59:59Z"
                        className="font-mono text-xs"
                      />
                    </div>
                  </div>

                  {!canApprove && (
                    <div
                      data-testid="approval-gate-blockers"
                      className="rounded-lg border border-amber-500/30 bg-[var(--status-orange-bg)] px-3.5 py-2.5 text-xs text-[var(--foreground)] space-y-1"
                    >
                      <p className="font-medium">Approval blocked until all gates are satisfied:</p>
                      <ul className="list-disc pl-4 space-y-0.5 text-[var(--foreground-muted)]">
                        {!effectiveClipId && <li>Select or enter a draft clip ID</li>}
                        {approvalGate.errors.map((err) => (
                          <li key={err}>{err}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {approvalError && (
                    <div
                      role="alert"
                      className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-[var(--status-red-bg)] px-3.5 py-2.5 text-xs text-[var(--status-red)]"
                    >
                      <XCircle className="h-4 w-4 shrink-0 mt-0.5" />
                      <span>{approvalError}</span>
                    </div>
                  )}

                  <div className="flex items-center justify-end">
                    <Button
                      type="submit"
                      data-testid="approve-immutable-button"
                      disabled={!canApprove}
                    >
                      {approving ? (
                        <>
                          <Loader2 className="h-4 w-4 animate-spin" />
                          Promoting Revision...
                        </>
                      ) : (
                        <>
                          <FileCheck2 className="h-4 w-4" />
                          Approve Immutable Revision
                        </>
                      )}
                    </Button>
                  </div>
                </form>

                {approvalResult && (
                  <div
                    data-testid="approval-result-card"
                    className="mt-5 rounded-xl border border-green-500/30 bg-[var(--status-green-bg)] p-4 space-y-2.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-[var(--status-green-ink)]">
                        <CheckCircle2 className="h-5 w-5" />
                        <span className="font-semibold text-sm">
                          Immutable Revision Approved: v{approvalResult.approved.version}
                        </span>
                      </div>
                      <Badge variant="green">
                        v{approvalResult.approved.version} • {approvalResult.approved.status}
                      </Badge>
                    </div>
                    <dl className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs text-[var(--foreground)]">
                      <div>
                        <dt className="text-[var(--foreground-muted)]">Approved By</dt>
                        <dd className="font-medium">{approvalResult.approved.approved_by}</dd>
                      </div>
                      <div>
                        <dt className="text-[var(--foreground-muted)]">Rights Release</dt>
                        <dd className="font-mono">{approvalResult.approved.rights_release_ref}</dd>
                      </div>
                      <div className="sm:col-span-2">
                        <dt className="text-[var(--foreground-muted)]">Verified SHA-256</dt>
                        <dd className="font-mono break-all">{approvalResult.approved.sha256}</dd>
                      </div>
                      <div className="sm:col-span-2">
                        <dt className="text-[var(--foreground-muted)]">Superseded Revisions</dt>
                        <dd className="font-mono">
                          {approvalResult.superseded_ids.length > 0
                            ? approvalResult.superseded_ids.join(", ")
                            : "None (initial approved revision)"}
                        </dd>
                      </div>
                    </dl>
                    <div className="pt-1">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => sendApprovedToManifestTester(approvalResult.approved)}
                      >
                        Test in Offline Manifest Revocation
                      </Button>
                    </div>
                  </div>
                )}
              </CardContent>
            </Card>
          </div>
        </section>
      )}

      {/* ════════════════════════════════════════════════════════════════════ */}
      {/* TAB 3: TECHNICIAN LOOKUP & OFFLINE REVOCATION CHECK                 */}
      {/* ════════════════════════════════════════════════════════════════════ */}
      {activeTab === "lookup" && (
        <section id="panel-lookup" role="tabpanel" aria-labelledby="tab-lookup" className="space-y-6">
          {/* Panel A: Approved Clip Lookup & 3-Shot Capture Card */}
          <Card className="border border-[var(--border-default)] bg-[var(--surface-0)]">
            <CardHeader>
              <CardTitle>Technician Approved-Clip Lookup</CardTitle>
              <p className="text-xs text-[var(--foreground-muted)]">
                Queries <code className="font-mono">GET /api/assets/[id]/clips</code> by{" "}
                <code className="font-mono">asset_id</code> +{" "}
                <code className="font-mono">component_id</code> +{" "}
                <code className="font-mono">model_revision</code>. Never serves drafts, revoked,
                superseded, or expired clips — returns a structured 3-Shot Capture Card when
                approved footage is missing.
              </p>
            </CardHeader>
            <CardContent className="space-y-4">
              <form
                onSubmit={handleLookupSubmit}
                className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3 items-end"
              >
                <div className="space-y-1">
                  <label
                    htmlFor="lookup-asset-id"
                    className="text-xs font-medium text-[var(--foreground)]"
                  >
                    Asset ID *
                  </label>
                  <Input
                    id="lookup-asset-id"
                    value={lookupAssetId}
                    onChange={(e) => setLookupAssetId(e.target.value)}
                    placeholder="CV-101"
                    required
                  />
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="lookup-component-id"
                    className="text-xs font-medium text-[var(--foreground)]"
                  >
                    Component ID
                  </label>
                  <Input
                    id="lookup-component-id"
                    value={lookupComponentId}
                    onChange={(e) => setLookupComponentId(e.target.value)}
                    placeholder="PE-101"
                  />
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="lookup-model-rev"
                    className="text-xs font-medium text-[var(--foreground)]"
                  >
                    Model Revision
                  </label>
                  <Input
                    id="lookup-model-rev"
                    value={lookupModelRev}
                    onChange={(e) => setLookupModelRev(e.target.value)}
                    placeholder="REV-B"
                  />
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="lookup-procedure-id"
                    className="text-xs font-medium text-[var(--foreground)]"
                  >
                    Procedure ID
                  </label>
                  <Input
                    id="lookup-procedure-id"
                    value={lookupProcedureId}
                    onChange={(e) => setLookupProcedureId(e.target.value)}
                    placeholder="pm-pe101-sensor"
                  />
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="lookup-step-num"
                    className="text-xs font-medium text-[var(--foreground)]"
                  >
                    Step # (optional)
                  </label>
                  <Input
                    id="lookup-step-num"
                    type="number"
                    min={1}
                    value={lookupStepNum}
                    onChange={(e) => setLookupStepNum(e.target.value)}
                    placeholder="2"
                  />
                </div>

                <Button type="submit" disabled={lookingUp}>
                  {lookingUp ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      Searching...
                    </>
                  ) : (
                    <>
                      <Search className="h-4 w-4" />
                      Lookup Clip
                    </>
                  )}
                </Button>
              </form>

              {lookupError && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-[var(--status-red-bg)] px-3.5 py-2.5 text-xs text-[var(--status-red)]"
                >
                  <XCircle className="h-4 w-4 shrink-0 mt-0.5" />
                  <span>{lookupError}</span>
                </div>
              )}

              {/* Found Approved Clip */}
              {lookupResult?.found === true && lookupResult.clip && (
                <div
                  data-testid="approved-clip-result"
                  className="rounded-xl border border-green-500/30 bg-[var(--surface-1)] p-4 space-y-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h4 className="text-sm font-semibold text-[var(--foreground)]">
                        {lookupResult.clip.asset.title}
                      </h4>
                      <p className="text-xs font-mono text-[var(--foreground-muted)]">
                        {lookupResult.clip.asset.asset_id} • {lookupResult.clip.asset.source_type} •{" "}
                        {lookupResult.clip.asset.storage_key}
                      </p>
                    </div>
                    <Badge variant="green">
                      Approved v{lookupResult.clip.matched_version}
                    </Badge>
                  </div>

                  <div className="rounded-lg border border-[var(--border-default)] bg-[var(--surface-0)] p-3 space-y-1.5 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="default">{lookupResult.clip.chapter.shot_type}</Badge>
                      <span className="font-mono font-medium">
                        {lookupResult.clip.chapter.component_id}
                        {lookupResult.clip.chapter.model_revision
                          ? ` (${lookupResult.clip.chapter.model_revision})`
                          : ""}
                      </span>
                      <span className="font-mono text-[var(--foreground-muted)]">
                        {formatDurationMs(lookupResult.clip.chapter.start_ms)} –{" "}
                        {formatDurationMs(lookupResult.clip.chapter.end_ms)}
                      </span>
                    </div>
                    <p className="text-[var(--foreground)]">
                      {lookupResult.clip.chapter.caption_text}
                    </p>
                    {lookupResult.clip.chapter.landmark_note && (
                      <p className="text-[var(--foreground-muted)]">
                        Landmark: {lookupResult.clip.chapter.landmark_note}
                      </p>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--foreground-muted)]">
                    <span className="font-mono break-all">
                      SHA-256: {lookupResult.clip.asset.sha256}
                    </span>
                    <span>
                      Approved by {lookupResult.clip.asset.approved_by} (
                      {lookupResult.clip.asset.rights_release_ref})
                    </span>
                  </div>
                </div>
              )}

              {/* Missing Footage -> 3-Shot Capture Card */}
              {lookupResult?.found === false &&
                Array.isArray(lookupResult.missing_footage_shot_list) && (
                  <div
                    data-testid="missing-footage-3-shot-card"
                    className="rounded-xl border border-amber-500/40 bg-[var(--status-orange-bg)] p-4 space-y-3"
                  >
                    <div className="flex items-start gap-2.5">
                      <Camera className="h-5 w-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                      <div>
                        <h4 className="text-sm font-semibold text-[var(--foreground)]">
                          Missing Approved Footage — 3-Shot Capture Card
                        </h4>
                        <p className="text-xs text-[var(--foreground-muted)]">
                          No approved clip matched{" "}
                          <code className="font-mono">{lookupResult.asset_id}</code> /{" "}
                          <code className="font-mono">{lookupResult.component_id}</code>. Capture
                          these 3 deterministic shots and upload in Tab 1:
                        </p>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                      {lookupResult.missing_footage_shot_list.map((shot) => (
                        <div
                          key={shot.order}
                          data-testid={`shot-card-${shot.order}`}
                          className="rounded-lg border border-[var(--border-default)] bg-[var(--surface-0)] p-3.5 space-y-2"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <Badge variant="default">Shot {shot.order}</Badge>
                            <Badge variant="outline">{shot.duration_seconds}s</Badge>
                          </div>
                          <p className="text-xs font-mono text-[var(--foreground-muted)]">
                            {shot.shot_type}
                          </p>
                          <h5 className="text-sm font-medium text-[var(--foreground)]">
                            {shot.title}
                          </h5>
                          <p className="text-xs text-[var(--foreground-muted)] leading-relaxed">
                            {shot.instructions}
                          </p>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

              {/* Asset-wide clips list when component_id omitted */}
              {Array.isArray(lookupResult?.clips) && (
                <div className="space-y-2">
                  <p className="text-xs font-medium text-[var(--foreground-muted)]">
                    Active approved clips for {lookupResult.asset_id}: {lookupResult.clips.length}
                  </p>
                  {lookupResult.clips.map((bundle) => (
                    <div
                      key={bundle.asset.id}
                      className="rounded-lg border border-[var(--border-default)] bg-[var(--surface-1)] p-3 text-xs space-y-1"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-[var(--foreground)]">
                          {bundle.asset.title}
                        </span>
                        <Badge variant="green">v{bundle.asset.version}</Badge>
                      </div>
                      <p className="font-mono text-[var(--foreground-muted)]">
                        {bundle.chapters.length} chapter(s) • SHA-256: {bundle.asset.sha256}
                      </p>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>

          {/* Panel B: Offline SHA-256 Manifest Revocation Check */}
          <Card className="border border-[var(--border-default)] bg-[var(--surface-0)]">
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <CardTitle>Test Offline Manifest Revocation</CardTitle>
                  <p className="text-xs text-[var(--foreground-muted)] mt-0.5">
                    Calls <code className="font-mono">POST /api/media/manifest-check</code> to
                    verify cached mobile clip SHA-256 digests and revisions — flagging{" "}
                    <code className="font-mono">must_delete</code> for{" "}
                    <code className="font-mono">revoked</code>,{" "}
                    <code className="font-mono">superseded</code>,{" "}
                    <code className="font-mono">expired</code>, or tampered artifacts.
                  </p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    setManifestEntries((prev) => [...prev, { id: "", sha256: "", version: "1" }])
                  }
                >
                  <Plus className="h-4 w-4" />
                  Add Entry
                </Button>
              </div>
            </CardHeader>
            <CardContent className="space-y-4">
              <form onSubmit={handleManifestCheckSubmit} className="space-y-3">
                {manifestEntries.map((entry, idx) => (
                  <div
                    key={idx}
                    className="grid grid-cols-1 md:grid-cols-12 gap-2.5 items-center rounded-lg border border-[var(--border-default)] bg-[var(--surface-1)] p-3"
                  >
                    <div className="md:col-span-4">
                      <Input
                        aria-label={`Manifest entry ${idx + 1} clip ID`}
                        value={entry.id}
                        onChange={(e) =>
                          setManifestEntries((prev) =>
                            prev.map((row, i) => (i === idx ? { ...row, id: e.target.value } : row)),
                          )
                        }
                        placeholder="Clip UUID"
                        className="font-mono text-xs"
                      />
                    </div>
                    <div className="md:col-span-5">
                      <Input
                        aria-label={`Manifest entry ${idx + 1} SHA-256`}
                        value={entry.sha256}
                        onChange={(e) =>
                          setManifestEntries((prev) =>
                            prev.map((row, i) =>
                              i === idx ? { ...row, sha256: e.target.value } : row,
                            ),
                          )
                        }
                        placeholder="Cached 64-char SHA-256"
                        className="font-mono text-xs"
                      />
                    </div>
                    <div className="md:col-span-2">
                      <Input
                        aria-label={`Manifest entry ${idx + 1} version`}
                        type="number"
                        min={1}
                        value={entry.version}
                        onChange={(e) =>
                          setManifestEntries((prev) =>
                            prev.map((row, i) =>
                              i === idx ? { ...row, version: e.target.value } : row,
                            ),
                          )
                        }
                        placeholder="v1"
                      />
                    </div>
                    <div className="md:col-span-1 flex justify-end">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        onClick={() =>
                          setManifestEntries((prev) => prev.filter((_, i) => i !== idx))
                        }
                        disabled={manifestEntries.length <= 1}
                        aria-label={`Remove manifest entry ${idx + 1}`}
                      >
                        <Trash2 className="h-4 w-4 text-[var(--status-red)]" />
                      </Button>
                    </div>
                  </div>
                ))}

                {manifestError && (
                  <div
                    role="alert"
                    className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-[var(--status-red-bg)] px-3.5 py-2.5 text-xs text-[var(--status-red)]"
                  >
                    <XCircle className="h-4 w-4 shrink-0 mt-0.5" />
                    <span>{manifestError}</span>
                  </div>
                )}

                <div className="flex justify-end">
                  <Button type="submit" disabled={checkingManifest}>
                    {checkingManifest ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" />
                        Checking Manifest...
                      </>
                    ) : (
                      <>
                        <ShieldCheck className="h-4 w-4" />
                        Check Offline Manifest
                      </>
                    )}
                  </Button>
                </div>
              </form>

              {manifestResult && (
                <div data-testid="manifest-check-results" className="space-y-3 pt-2">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--foreground-muted)]">
                    <span>Checked at: {manifestResult.checked_at}</span>
                    <div className="flex items-center gap-2">
                      <Badge variant="green">
                        {manifestResult.results.filter((r) => !r.must_delete).length} valid
                      </Badge>
                      <Badge variant="red">
                        {manifestResult.must_delete_ids.length} must_delete
                      </Badge>
                    </div>
                  </div>

                  <div className="space-y-2">
                    {manifestResult.results.map((item) => (
                      <div
                        key={item.id}
                        data-testid={`manifest-result-${item.id}`}
                        className={`rounded-lg border p-3 text-xs space-y-1 ${
                          item.must_delete
                            ? "border-red-500/30 bg-[var(--status-red-bg)]/50"
                            : "border-green-500/30 bg-[var(--status-green-bg)]/50"
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-mono font-medium text-[var(--foreground)]">
                            {item.id}
                          </span>
                          <div className="flex items-center gap-2">
                            <Badge variant={statusBadgeVariant(item.status)}>
                              {item.status}
                            </Badge>
                            {item.must_delete ? (
                              <Badge variant="red">must_delete</Badge>
                            ) : (
                              <Badge variant="green">keep cached</Badge>
                            )}
                          </div>
                        </div>
                        {item.reason && (
                          <p className="text-[var(--foreground)]">{item.reason}</p>
                        )}
                        {item.must_delete && item.latest_approved_id && (
                          <p className="font-mono text-[var(--foreground-muted)]">
                            Replacement available: {item.latest_approved_id} (v
                            {item.latest_approved_version}) • SHA-256:{" "}
                            {item.latest_approved_sha256}
                          </p>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        </section>
      )}
    </div>
  );
}
