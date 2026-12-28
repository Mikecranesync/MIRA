/**
 * 3-Zone Portrait Mobile Equipment Clip Stage (Issue #6673).
 *
 * Designed for camera-OFF troubleshooting & PM execution on a single portrait phone:
 *  - Zone 1 (Top Bar): Asset handle, telemetry freshness pill, unmistakable Source Labeling
 *    Badge, and offline/stale training-only separation banner.
 *  - Zone 2 (Upper 16:9 Media Stage): Full-width synchronized equipment clip player that
 *    automatically replaces any synthetic AI avatar (never overlaid on equipment footage),
 *    with live captions, landmark freeze callout, <150ms local seek toast, fail-safe audio
 *    ducking, and >=56px glove-friendly transport controls.
 *  - Zone 3 (Lower Active Step & Work Order Sheet): OSHA 1910.147 isolation gate,
 *    "Looks Different?" mismatch halt with strictly opt-in Optional Photo Check, step
 *    finding/reading capture, separated Private Note (Excluded from CMMS), and explicit
 *    Review & Submit Passdown gate (playback completion alone cannot complete a PM).
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  formatSourceBadge,
  type ClipFreezeLandmarkRpc,
  type ClipPlayRpc,
  type MediaSourceType,
  type ProcedureStepUpdateRpc,
} from "./clip-protocol";
import {
  getTelemetryModeBanner,
  type TelemetryFreshnessStatus,
} from "./clip-cache";

export const DUCKED_CLIP_VOLUME = 0.05 as const;

export interface StepFindingRecord {
  readonly stepIndex: number;
  readonly title: string;
  readonly findingText: string;
  readonly readingValue?: string;
  readonly readingUnit?: string;
  readonly isolationConfirmed: boolean;
  readonly recordedAtIso: string;
}

export interface PassdownSubmissionPayload {
  readonly sessionId: string;
  readonly assetId: string;
  readonly componentId?: string;
  readonly stepFindings: readonly StepFindingRecord[];
  readonly submittedAtIso: string;
}

export interface DiscrepancyReport {
  readonly assetId: string;
  readonly componentId?: string;
  readonly stepIndex: number;
  readonly stepTitle: string;
  readonly atMs: number;
  readonly reason: string;
  readonly reportedAtIso: string;
}

export interface PrivateNoteRecord {
  readonly stepIndex: number;
  readonly text: string;
  readonly excludedFromCmms: true;
  readonly createdAtIso: string;
}

export interface EquipmentClipStageProps {
  readonly assetHandle: string;
  readonly expectedAssetId: string;
  readonly expectedComponentId?: string;
  readonly sessionId?: string;
  readonly telemetryOnline: boolean;
  readonly freshnessStatus: TelemetryFreshnessStatus;
  readonly activeClip: ClipPlayRpc | null;
  readonly resolvedClipUrl?: string | null;
  readonly revokedReason?: string | null;
  readonly landmarkFreeze?: ClipFreezeLandmarkRpc | null;
  readonly activeStep?: ProcedureStepUpdateRpc | null;
  readonly seekCommand?: {
    readonly seq: number;
    readonly deltaMs: number;
    readonly mediaId?: string;
    readonly version?: string;
    readonly sha256?: string;
  } | null;
  readonly pauseCommandSeq?: number;
  readonly queuedClipsCount?: number;
  readonly nextQueuedClipLabel?: string | null;
  readonly onClipEnded?: () => void;
  readonly onAdvanceQueuedClip?: () => void;
  readonly agentSpeaking?: boolean;
  readonly avatarPresenter?: ReactNode;
  readonly pushToTalkActive?: boolean;
  readonly onRequestPauseAgent?: () => void;
  readonly onPushToTalkToggle?: (active: boolean) => void;
  readonly onLogDiscrepancy?: (report: DiscrepancyReport) => void;
  readonly onRequestOptionalPhotoCheck?: () => void;
  readonly onSubmitPassdown?: (payload: PassdownSubmissionPayload) => void;
  readonly onSavePrivateNote?: (note: PrivateNoteRecord) => void;
}

function formatSeekToastLabel(deltaMs: number): string {
  const sec = Math.round(deltaMs / 1000);
  if (sec < 0) return `↺ ${sec}s`;
  return `↻ +${sec}s`;
}

function formatTimestampMs(ms: number): string {
  const clamped = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

function freshnessPillModifier(status: TelemetryFreshnessStatus): string {
  switch (status) {
    case "LIVE":
      return "osm-pill--ok";
    case "REPLAY":
    case "STALE":
      return "osm-pill--warn";
    case "OFFLINE":
      return "osm-pill--fault";
  }
}

export function EquipmentClipStage({
  assetHandle,
  expectedAssetId,
  expectedComponentId,
  sessionId,
  telemetryOnline,
  freshnessStatus,
  activeClip,
  resolvedClipUrl,
  revokedReason,
  landmarkFreeze = null,
  activeStep = null,
  seekCommand = null,
  pauseCommandSeq = 0,
  queuedClipsCount = 0,
  nextQueuedClipLabel = null,
  onClipEnded,
  onAdvanceQueuedClip,
  agentSpeaking = false,
  avatarPresenter,
  pushToTalkActive = false,
  onRequestPauseAgent,
  onPushToTalkToggle,
  onLogDiscrepancy,
  onRequestOptionalPhotoCheck,
  onSubmitPassdown,
  onSavePrivateNote,
}: EquipmentClipStageProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const seekToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastHandledSeekSeqRef = useRef<number>(0);
  const lastHandledPauseSeqRef = useRef<number>(0);

  const [isPlaying, setIsPlaying] = useState(true);
  const [loopStep, setLoopStep] = useState(false);
  const [origAudioEnabled, setOrigAudioEnabled] = useState(false);
  const [currentMs, setCurrentMs] = useState<number>(activeClip?.startMs ?? 0);
  const [seekToast, setSeekToast] = useState<string | null>(null);
  const [playbackCompleted, setPlaybackCompleted] = useState(false);
  const [localPttActive, setLocalPttActive] = useState(pushToTalkActive);

  // Zone 3 work order / safety state
  const [isolationConfirmed, setIsolationConfirmed] = useState(false);
  const [mismatchHalted, setMismatchHalted] = useState(false);
  const [mismatchReason, setMismatchReason] = useState<string | null>(null);
  const [findingDraft, setFindingDraft] = useState("");
  const [readingValueDraft, setReadingValueDraft] = useState("");
  const [readingUnitDraft, setReadingUnitDraft] = useState("");
  const [stepFindings, setStepFindings] = useState<readonly StepFindingRecord[]>([]);
  const [privateNoteEnabled, setPrivateNoteEnabled] = useState(false);
  const [privateNoteDraft, setPrivateNoteDraft] = useState("");
  const [privateNotes, setPrivateNotes] = useState<readonly PrivateNoteRecord[]>([]);
  const [reviewConfirmed, setReviewConfirmed] = useState(false);
  const [passdownSubmitted, setPassdownSubmitted] = useState(false);

  // Defense-in-depth asset/component mismatch rejection
  const wrongAssetReason = useMemo(() => {
    if (!activeClip) return null;
    if (expectedAssetId.trim() && activeClip.assetId !== expectedAssetId.trim()) {
      return `Blocked clip ${activeClip.mediaId}: clip asset (${activeClip.assetId}) does not match active asset (${expectedAssetId.trim()}).`;
    }
    if (
      expectedComponentId?.trim() &&
      activeClip.componentId !== expectedComponentId.trim()
    ) {
      return `Blocked clip ${activeClip.mediaId}: clip component (${activeClip.componentId}) does not match active component (${expectedComponentId.trim()}).`;
    }
    return null;
  }, [activeClip, expectedAssetId, expectedComponentId]);

  const clipBlockedReason = revokedReason || wrongAssetReason;
  const playableClip = activeClip && !clipBlockedReason ? activeClip : null;
  const effectiveClipUrl = playableClip
    ? (resolvedClipUrl?.trim() || playableClip.url)
    : null;

  // F1: Landmark freeze ONLY applies when its (mediaId, version, sha256) matches the displayed clip
  const activeLandmarkFreeze = useMemo(() => {
    if (!landmarkFreeze) return null;
    if (!playableClip) return landmarkFreeze;
    if (
      landmarkFreeze.mediaId !== playableClip.mediaId ||
      landmarkFreeze.version !== playableClip.version ||
      landmarkFreeze.sha256.toLowerCase() !== playableClip.sha256.toLowerCase()
    ) {
      return null;
    }
    return landmarkFreeze;
  }, [landmarkFreeze, playableClip]);

  // Mutual exclusion: equipment clip or landmark freeze ALWAYS replaces any synthetic avatar
  const equipmentStageActive = Boolean(playableClip || activeLandmarkFreeze);

  // Audio ducking contract: muted/ducked by default and whenever MIRA is speaking
  const effectiveMuted = agentSpeaking || !origAudioEnabled;
  const effectiveVolume = effectiveMuted ? DUCKED_CLIP_VOLUME : 1;

  // Auto-duck whenever MIRA starts speaking so two voices never collide
  useEffect(() => {
    if (agentSpeaking) {
      setOrigAudioEnabled(false);
    }
  }, [agentSpeaking]);

  // Synchronize HTMLVideoElement audio properties deterministically
  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    el.muted = effectiveMuted;
    try {
      el.volume = effectiveVolume;
    } catch {
      // Ignore read-only volume restrictions in constrained test environments
    }
  }, [effectiveMuted, effectiveVolume, playableClip?.mediaId]);

  // Reset playback state when switching clips
  useEffect(() => {
    if (!playableClip) return;
    setPlaybackCompleted(false);
    setIsPlaying(true);
    setCurrentMs(playableClip.startMs);
    const el = videoRef.current;
    if (el) {
      try {
        el.currentTime = playableClip.startMs / 1000;
        if (typeof el.play === "function") {
          void Promise.resolve(el.play()).catch(() => {});
        }
      } catch {
        // Ignore jsdom media seek/autoplay restrictions
      }
    }
  }, [playableClip?.mediaId, playableClip?.version, playableClip?.sha256, playableClip?.startMs]);

  // Reset isolation confirmation on step change if new step requires isolation
  useEffect(() => {
    if (activeStep) {
      setIsolationConfirmed(!activeStep.requiresIsolation);
      setMismatchHalted(activeStep.status === "mismatch_halted");
      if (activeStep.status !== "mismatch_halted") {
        setMismatchReason(null);
      }
    }
  }, [activeStep?.stepIndex, activeStep?.requiresIsolation, activeStep?.status]);

  useEffect(() => {
    setLocalPttActive(pushToTalkActive);
  }, [pushToTalkActive]);

  useEffect(() => {
    return () => {
      if (seekToastTimerRef.current !== null) {
        clearTimeout(seekToastTimerRef.current);
      }
    };
  }, []);

  const showSeekToast = useCallback((deltaMs: number) => {
    setSeekToast(formatSeekToastLabel(deltaMs));
    if (seekToastTimerRef.current !== null) {
      clearTimeout(seekToastTimerRef.current);
    }
    seekToastTimerRef.current = setTimeout(() => {
      seekToastTimerRef.current = null;
      setSeekToast(null);
    }, 1800);
  }, []);

  const performLocalSeek = useCallback(
    (deltaMs: number) => {
      const el = videoRef.current;
      const baseSec =
        el && Number.isFinite(el.currentTime) ? el.currentTime : currentMs / 1000;
      const maxSec = playableClip
        ? playableClip.endMs / 1000
        : Number.POSITIVE_INFINITY;
      const targetSec = Math.max(0, Math.min(maxSec, baseSec + deltaMs / 1000));
      if (el) {
        try {
          el.currentTime = targetSec;
        } catch {
          // Ignore jsdom media restrictions
        }
      }
      setCurrentMs(Math.round(targetSec * 1000));
      setPlaybackCompleted(false);
      showSeekToast(deltaMs);
    },
    [currentMs, playableClip, showSeekToast],
  );

  // Handle voice RPC `clip.seek_relative` locally (<150ms, zero camera access)
  useEffect(() => {
    if (!seekCommand || seekCommand.seq === lastHandledSeekSeqRef.current) return;
    lastHandledSeekSeqRef.current = seekCommand.seq;
    if (!playableClip) return;
    if (
      (seekCommand.mediaId !== undefined && seekCommand.mediaId !== playableClip.mediaId) ||
      (seekCommand.version !== undefined && seekCommand.version !== playableClip.version) ||
      (seekCommand.sha256 !== undefined &&
        seekCommand.sha256.toLowerCase() !== playableClip.sha256.toLowerCase())
    ) {
      return;
    }
    performLocalSeek(seekCommand.deltaMs);
  }, [seekCommand, playableClip, performLocalSeek]);

  // Handle voice RPC `clip.pause`
  useEffect(() => {
    if (pauseCommandSeq <= 0 || pauseCommandSeq === lastHandledPauseSeqRef.current) return;
    lastHandledPauseSeqRef.current = pauseCommandSeq;
    const el = videoRef.current;
    if (el && typeof el.pause === "function") {
      try {
        el.pause();
      } catch {
        // Ignore jsdom pause errors
      }
    }
    setIsPlaying(false);
  }, [pauseCommandSeq]);

  // Handle `clip.freeze_landmark`: pause and jump to landmark frame (exact identity match required)
  useEffect(() => {
    if (!activeLandmarkFreeze) return;
    const el = videoRef.current;
    if (el) {
      try {
        el.currentTime = activeLandmarkFreeze.atMs / 1000;
        if (typeof el.pause === "function") {
          el.pause();
        }
      } catch {
        // Ignore jsdom media errors
      }
    }
    setCurrentMs(activeLandmarkFreeze.atMs);
    setIsPlaying(false);
  }, [activeLandmarkFreeze]);

  const handleTogglePlayPause = useCallback(() => {
    const el = videoRef.current;
    if (isPlaying) {
      if (el && typeof el.pause === "function") {
        try {
          el.pause();
        } catch {
          // Ignore jsdom errors
        }
      }
      setIsPlaying(false);
    } else {
      if (el && typeof el.play === "function") {
        try {
          void Promise.resolve(el.play()).catch(() => {});
        } catch {
          // Ignore jsdom autoplay errors
        }
      }
      setIsPlaying(true);
    }
  }, [isPlaying]);

  const handleToggleOrigAudio = useCallback(() => {
    if (!origAudioEnabled) {
      // Request MIRA pause BEFORE unmuting clip audio so two voices never collide
      onRequestPauseAgent?.();
      setOrigAudioEnabled(true);
      if (!agentSpeaking && videoRef.current) {
        videoRef.current.muted = false;
        try {
          videoRef.current.volume = 1;
        } catch {
          // Ignore jsdom restrictions
        }
      }
    } else {
      setOrigAudioEnabled(false);
      if (videoRef.current) {
        videoRef.current.muted = true;
        try {
          videoRef.current.volume = DUCKED_CLIP_VOLUME;
        } catch {
          // Ignore jsdom restrictions
        }
      }
    }
  }, [origAudioEnabled, onRequestPauseAgent, agentSpeaking]);

  const handleTogglePtt = useCallback(() => {
    const next = !localPttActive;
    setLocalPttActive(next);
    onPushToTalkToggle?.(next);
  }, [localPttActive, onPushToTalkToggle]);

  const handleLooksDifferent = useCallback(() => {
    setMismatchHalted(true);
    setIsPlaying(false);
    const el = videoRef.current;
    if (el && typeof el.pause === "function") {
      try {
        el.pause();
      } catch {
        // Ignore jsdom errors
      }
    }
    const reason = "Technician reported physical equipment differs from walkthrough clip.";
    setMismatchReason(reason);
    onLogDiscrepancy?.({
      assetId: expectedAssetId,
      componentId: expectedComponentId ?? playableClip?.componentId,
      stepIndex: activeStep?.stepIndex ?? 0,
      stepTitle: activeStep?.title ?? "Active Step",
      atMs: currentMs,
      reason,
      reportedAtIso: new Date().toISOString(),
    });
  }, [
    expectedAssetId,
    expectedComponentId,
    playableClip?.componentId,
    activeStep?.stepIndex,
    activeStep?.title,
    currentMs,
    onLogDiscrepancy,
  ]);

  const handleRecordStepFinding = useCallback(() => {
    const text = findingDraft.trim();
    if (!text || mismatchHalted) return;
    if (activeStep?.requiresIsolation && !isolationConfirmed) return;

    const record: StepFindingRecord = {
      stepIndex: activeStep?.stepIndex ?? 0,
      title: activeStep?.title ?? "Inspection Step",
      findingText: text,
      readingValue: readingValueDraft.trim() || undefined,
      readingUnit: readingUnitDraft.trim() || undefined,
      isolationConfirmed,
      recordedAtIso: new Date().toISOString(),
    };
    setStepFindings((prev) => [...prev, record]);
    setFindingDraft("");
    setReadingValueDraft("");
    setReadingUnitDraft("");
    setPassdownSubmitted(false);
  }, [
    findingDraft,
    mismatchHalted,
    activeStep,
    isolationConfirmed,
    readingValueDraft,
    readingUnitDraft,
  ]);

  const handleSavePrivateNote = useCallback(() => {
    const text = privateNoteDraft.trim();
    if (!text) return;
    const note: PrivateNoteRecord = {
      stepIndex: activeStep?.stepIndex ?? 0,
      text,
      excludedFromCmms: true,
      createdAtIso: new Date().toISOString(),
    };
    setPrivateNotes((prev) => [...prev, note]);
    setPrivateNoteDraft("");
    onSavePrivateNote?.(note);
  }, [privateNoteDraft, activeStep?.stepIndex, onSavePrivateNote]);

  const requiresIsolationGate = Boolean(activeStep?.requiresIsolation);
  const stepActionsLocked =
    mismatchHalted || (requiresIsolationGate && !isolationConfirmed);

  // Playback completing alone CANNOT submit PM completion
  const playbackAloneCannotComplete =
    stepFindings.length === 0 || !reviewConfirmed || stepActionsLocked;

  const handleSubmitPassdown = useCallback(() => {
    if (playbackAloneCannotComplete) return;
    const payload: PassdownSubmissionPayload = {
      sessionId: sessionId ?? activeStep?.sessionId ?? "local-session",
      assetId: expectedAssetId,
      componentId: expectedComponentId ?? playableClip?.componentId,
      stepFindings: [...stepFindings],
      submittedAtIso: new Date().toISOString(),
    };
    setPassdownSubmitted(true);
    onSubmitPassdown?.(payload);
  }, [
    playbackAloneCannotComplete,
    sessionId,
    activeStep?.sessionId,
    expectedAssetId,
    expectedComponentId,
    playableClip?.componentId,
    stepFindings,
    onSubmitPassdown,
  ]);

  const telemetryBanner = useMemo(
    () => getTelemetryModeBanner({ telemetryOnline, freshnessStatus }),
    [telemetryOnline, freshnessStatus],
  );

  const sourceBadgeText = useMemo(() => {
    if (playableClip) {
      return formatSourceBadge(playableClip.sourceType, {
        version: playableClip.version,
        approvedDate: playableClip.approvedDate,
      });
    }
    if (activeLandmarkFreeze) {
      return formatSourceBadge("RECORDED_WALKTHROUGH", {
        version: activeLandmarkFreeze.modelRevision,
      });
    }
    if (!clipBlockedReason && avatarPresenter) {
      return formatSourceBadge("AI_AVATAR");
    }
    const fallbackType: MediaSourceType = "OEM_MANUAL_SCHEMATIC";
    return formatSourceBadge(fallbackType);
  }, [playableClip, activeLandmarkFreeze, clipBlockedReason, avatarPresenter]);

  const activeCaptionText = useMemo(() => {
    if (!playableClip || playableClip.captions.length === 0) return null;
    const match = playableClip.captions.find(
      (cue) => currentMs >= cue.startMs && currentMs <= cue.endMs,
    );
    return match?.text ?? null;
  }, [playableClip, currentMs]);

  return (
    <section
      className="osm-clip-stage"
      data-testid="osm-equipment-clip-stage"
      aria-label="Synchronized Equipment Clip Stage"
    >
      {/* ZONE 1: TOP BAR */}
      <header className="osm-clip-stage__top-bar" data-testid="osm-clip-stage-top-bar">
        <div className="osm-row">
          <strong className="osm-clip-stage__asset-handle" data-testid="osm-clip-asset-handle">
            {assetHandle}
          </strong>
          <span
            className={`osm-pill ${freshnessPillModifier(freshnessStatus)}`}
            data-testid="osm-clip-freshness-pill"
          >
            {freshnessStatus}
          </span>
        </div>
        <div className="osm-clip-stage__source-badge" data-testid="osm-clip-source-badge">
          {sourceBadgeText}
        </div>
        {telemetryBanner ? (
          <div
            className="osm-banner osm-banner--safety"
            role="status"
            data-testid="osm-clip-telemetry-offline-banner"
          >
            {telemetryBanner}
          </div>
        ) : null}
        {revokedReason ? (
          <div
            className="osm-banner osm-banner--fault"
            role="alert"
            data-testid="osm-clip-revoked-banner"
          >
            <strong>Clip Revoked — Playback Blocked:</strong> {revokedReason}
          </div>
        ) : null}
        {wrongAssetReason && !revokedReason ? (
          <div
            className="osm-banner osm-banner--fault"
            role="alert"
            data-testid="osm-clip-wrong-asset-blocked"
          >
            {wrongAssetReason}
          </div>
        ) : null}
      </header>

      {/* ZONE 2: UPPER 16:9 FULL-WIDTH MEDIA STAGE */}
      <div className="osm-clip-stage__media-wrap" data-testid="osm-clip-media-stage">
        <div className="osm-clip-stage__viewport">
          {clipBlockedReason ? (
            <div className="osm-clip-stage__blocked" data-testid="osm-clip-playback-blocked">
              <p>Equipment clip playback is blocked until an approved clip for this asset is loaded.</p>
            </div>
          ) : playableClip && effectiveClipUrl ? (
            <>
              <video
                ref={videoRef}
                className="osm-clip-stage__video"
                data-testid="osm-clip-video"
                src={effectiveClipUrl}
                autoPlay
                playsInline
                muted={effectiveMuted}
                loop={loopStep}
                onTimeUpdate={(e) => {
                  const vid = e.currentTarget;
                  const nextMs = Math.round(vid.currentTime * 1000);
                  setCurrentMs(nextMs);
                  if (loopStep && nextMs >= playableClip.endMs) {
                    vid.currentTime = playableClip.startMs / 1000;
                    setCurrentMs(playableClip.startMs);
                  }
                }}
                onEnded={() => {
                  if (loopStep && videoRef.current) {
                    videoRef.current.currentTime = playableClip.startMs / 1000;
                    setCurrentMs(playableClip.startMs);
                    return;
                  }
                  if (queuedClipsCount > 0 && onClipEnded) {
                    onClipEnded();
                    return;
                  }
                  setIsPlaying(false);
                  setPlaybackCompleted(true);
                }}
              />
              {seekToast ? (
                <div
                  className="osm-clip-stage__seek-toast"
                  role="status"
                  data-testid="osm-clip-seek-toast"
                >
                  {seekToast}
                </div>
              ) : null}
              {activeLandmarkFreeze ? (
                <div
                  className="osm-clip-stage__landmark-callout"
                  role="status"
                  data-testid="osm-clip-landmark-callout"
                >
                  <strong>Landmark Freeze ({formatTimestampMs(activeLandmarkFreeze.atMs)}):</strong>{" "}
                  <span>{activeLandmarkFreeze.landmarkLabel}</span>
                  <span className="osm-mono">
                    {" "}· {activeLandmarkFreeze.assetHandle} ({activeLandmarkFreeze.modelRevision})
                  </span>
                </div>
              ) : null}
              {activeCaptionText ? (
                <div
                  className="osm-clip-stage__captions"
                  data-testid="osm-clip-captions"
                  aria-live="polite"
                >
                  {activeCaptionText}
                </div>
              ) : null}
            </>
          ) : activeLandmarkFreeze ? (
            <div
              className="osm-clip-stage__landmark-callout"
              role="status"
              data-testid="osm-clip-landmark-callout"
            >
              <strong>Landmark Freeze ({formatTimestampMs(activeLandmarkFreeze.atMs)}):</strong>{" "}
              <span>{activeLandmarkFreeze.landmarkLabel}</span>
              <span className="osm-mono">
                {" "}· {activeLandmarkFreeze.assetHandle} ({activeLandmarkFreeze.modelRevision})
              </span>
            </div>
          ) : !equipmentStageActive && avatarPresenter ? (
            <div className="osm-clip-stage__avatar" data-testid="osm-clip-avatar-presenter">
              {avatarPresenter}
            </div>
          ) : (
            <div className="osm-clip-stage__empty" data-testid="osm-clip-stage-empty">
              <p>Awaiting synchronized equipment clip or procedure step.</p>
            </div>
          )}
        </div>

        {/* Glove-Friendly Transport Bar (>=56px touch targets) */}
        <div
          className="osm-clip-stage__transport"
          data-testid="osm-clip-transport-bar"
          role="toolbar"
          aria-label="Equipment clip controls"
        >
          <button
            type="button"
            className="osm-btn osm-clip-transport-btn"
            style={{ minHeight: "56px" }}
            data-testid="osm-clip-btn-seek-back"
            disabled={!playableClip}
            onClick={() => performLocalSeek(-5000)}
          >
            ↺ -5s
          </button>
          <button
            type="button"
            className="osm-btn osm-clip-transport-btn"
            style={{ minHeight: "56px" }}
            data-testid="osm-clip-btn-play-pause"
            disabled={!playableClip}
            onClick={handleTogglePlayPause}
          >
            {isPlaying ? "⏸ Pause" : "▶ Play"}
          </button>
          <button
            type="button"
            className={`osm-btn osm-clip-transport-btn ${loopStep ? "osm-btn--primary" : ""}`}
            style={{ minHeight: "56px" }}
            data-testid="osm-clip-btn-loop"
            aria-pressed={loopStep}
            disabled={!playableClip}
            onClick={() => setLoopStep((prev) => !prev)}
          >
            ↻ Loop Step
          </button>
          <button
            type="button"
            className={`osm-btn osm-clip-transport-btn ${!effectiveMuted ? "osm-btn--primary" : ""}`}
            style={{ minHeight: "56px" }}
            data-testid="osm-clip-btn-orig-audio"
            aria-pressed={!effectiveMuted}
            disabled={!playableClip}
            onClick={handleToggleOrigAudio}
          >
            🔊 Orig Audio
          </button>
          <button
            type="button"
            className={`osm-btn osm-clip-transport-btn ${localPttActive ? "osm-btn--ok" : ""}`}
            style={{ minHeight: "56px" }}
            data-testid="osm-clip-btn-ptt"
            aria-pressed={localPttActive}
            onClick={handleTogglePtt}
          >
            🎤 Push to Talk
          </button>
          {queuedClipsCount > 0 ? (
            <button
              type="button"
              className="osm-btn osm-btn--primary osm-clip-transport-btn"
              style={{ minHeight: "56px" }}
              data-testid="osm-clip-btn-next-shot"
              onClick={() => onAdvanceQueuedClip?.()}
              aria-label={
                nextQueuedClipLabel
                  ? `Next Shot (${nextQueuedClipLabel})`
                  : `Next Shot (${queuedClipsCount} queued)`
              }
            >
              ⏭ Next Shot ({queuedClipsCount})
            </button>
          ) : null}
        </div>
      </div>

      {/* ZONE 3: LOWER ACTIVE STEP & WORK ORDER SHEET */}
      <div className="osm-card osm-clip-stage__sheet" data-testid="osm-clip-workorder-sheet">
        <div className="osm-row">
          <h3>
            {activeStep
              ? `Step ${activeStep.stepIndex + 1}: ${activeStep.title}`
              : "Active Procedure & Work Order"}
          </h3>
          {activeStep ? (
            <span className="osm-pill" data-testid="osm-clip-step-status">
              {mismatchHalted ? "mismatch_halted" : activeStep.status}
            </span>
          ) : null}
          {activeStep?.lotoRef ? (
            <span className="osm-mono" data-testid="osm-clip-loto-ref">
              LOTO: {activeStep.lotoRef}
            </span>
          ) : null}
        </div>

        {/* OSHA 1910.147 Safety Isolation Gate */}
        <div
          className="osm-banner osm-banner--safety"
          data-testid="osm-clip-osha-gate"
          role="region"
          aria-label="OSHA 1910.147 safety check"
        >
          <strong>OSHA 1910.147 Energy Isolation Check</strong>
          {activeStep?.lotoRef ? <span> · Ref {activeStep.lotoRef}</span> : null}
          <label className="osm-row">
            <input
              type="checkbox"
              data-testid="osm-clip-confirm-isolation"
              checked={isolationConfirmed}
              onChange={(e) => setIsolationConfirmed(e.target.checked)}
            />
            <span>Confirm Isolation / Stationary-Only Check</span>
          </label>
        </div>

        {/* "Looks Different?" Mismatch Halt + Strictly Opt-In Optional Photo Check */}
        <div className="osm-row">
          <button
            type="button"
            className="osm-btn osm-btn--warn"
            data-testid="osm-clip-looks-different-btn"
            onClick={handleLooksDifferent}
          >
            Looks Different?
          </button>
        </div>

        {mismatchHalted ? (
          <div
            className="osm-banner osm-banner--fault"
            role="alert"
            data-testid="osm-clip-mismatch-banner"
          >
            <p>
              <strong>PM Progression Halted — Equipment Mismatch Logged:</strong>{" "}
              {mismatchReason ?? "Equipment differs from recorded walkthrough."}
            </p>
            <p className="osm-mono">Camera remains OFF unless you explicitly tap Optional Photo Check.</p>
            <div className="osm-row">
              <button
                type="button"
                className="osm-btn osm-btn--primary"
                data-testid="osm-clip-optional-photo-btn"
                onClick={() => onRequestOptionalPhotoCheck?.()}
              >
                Optional Photo Check
              </button>
            </div>
          </div>
        ) : null}

        {/* Finding / Reading Entry per Step */}
        <div className="osm-row">
          <label className="osm-field">
            <span>Step Finding</span>
            <input
              type="text"
              data-testid="osm-clip-finding-input"
              disabled={stepActionsLocked}
              value={findingDraft}
              onChange={(e) => setFindingDraft(e.target.value)}
              placeholder="Record physical check or finding"
            />
          </label>
          <label className="osm-field">
            <span>Reading (optional)</span>
            <input
              type="text"
              data-testid="osm-clip-reading-input"
              disabled={stepActionsLocked}
              value={readingValueDraft}
              onChange={(e) => setReadingValueDraft(e.target.value)}
              placeholder="e.g. 0.0"
            />
          </label>
          <label className="osm-field">
            <span>Unit</span>
            <input
              type="text"
              data-testid="osm-clip-unit-input"
              disabled={stepActionsLocked}
              value={readingUnitDraft}
              onChange={(e) => setReadingUnitDraft(e.target.value)}
              placeholder="VAC"
            />
          </label>
          <button
            type="button"
            className="osm-btn osm-btn--primary"
            data-testid="osm-clip-record-finding-btn"
            disabled={stepActionsLocked || !findingDraft.trim()}
            onClick={handleRecordStepFinding}
          >
            Record Step Finding
          </button>
        </div>

        {stepFindings.length > 0 ? (
          <ul className="osm-clip-stage__findings" data-testid="osm-clip-recorded-findings">
            {stepFindings.map((f, idx) => (
              <li key={`${f.stepIndex}-${idx}`}>
                <strong>Step {f.stepIndex + 1}:</strong> {f.findingText}
                {f.readingValue ? ` (${f.readingValue}${f.readingUnit ? ` ${f.readingUnit}` : ""})` : ""}
              </li>
            ))}
          </ul>
        ) : null}

        {/* Separated Private Note (Excluded from CMMS) */}
        <div className="osm-card" data-testid="osm-clip-private-note-section">
          <label className="osm-row">
            <input
              type="checkbox"
              data-testid="osm-clip-private-note-toggle"
              checked={privateNoteEnabled}
              onChange={(e) => setPrivateNoteEnabled(e.target.checked)}
            />
            <span>Private Note (Excluded from CMMS)</span>
          </label>
          {privateNoteEnabled ? (
            <div className="osm-row">
              <label className="osm-field">
                <span>Technician Private Note (never sent to CMMS passdown)</span>
                <input
                  type="text"
                  data-testid="osm-clip-private-note-input"
                  value={privateNoteDraft}
                  onChange={(e) => setPrivateNoteDraft(e.target.value)}
                  placeholder="Personal note excluded from CMMS"
                />
              </label>
              <button
                type="button"
                className="osm-btn"
                data-testid="osm-clip-save-private-note-btn"
                disabled={!privateNoteDraft.trim()}
                onClick={handleSavePrivateNote}
              >
                Save Private Note
              </button>
            </div>
          ) : null}
          {privateNotes.length > 0 ? (
            <p className="osm-mono" data-testid="osm-clip-private-note-count">
              Private notes saved locally (excluded from CMMS): {privateNotes.length}
            </p>
          ) : null}
        </div>

        {/* Playback-Alone-Cannot-Complete Notice & Explicit Passdown Review Gate */}
        {playbackCompleted && playbackAloneCannotComplete ? (
          <div
            className="osm-banner osm-banner--safety"
            role="status"
            data-testid="osm-clip-playback-alone-notice"
          >
            Video playback completed — record required step findings and confirm review before submitting passdown.
          </div>
        ) : null}

        <label className="osm-row">
          <input
            type="checkbox"
            data-testid="osm-clip-review-confirm"
            disabled={stepFindings.length === 0 || stepActionsLocked}
            checked={reviewConfirmed}
            onChange={(e) => setReviewConfirmed(e.target.checked)}
          />
          <span>I have reviewed all step findings for CMMS passdown</span>
        </label>

        <div className="osm-row">
          <button
            type="button"
            className="osm-btn osm-btn--primary"
            data-testid="osm-clip-submit-passdown-btn"
            disabled={playbackAloneCannotComplete}
            onClick={handleSubmitPassdown}
          >
            {passdownSubmitted ? "Passdown Submitted" : "Review & Submit Passdown"}
          </button>
        </div>
      </div>
    </section>
  );
}
