// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, act } from "@testing-library/react";
import { Camera } from "@capacitor/camera";
import { RoomEvent } from "livekit-client";
import {
  LIVEKIT_CLIP_CONTROL_TOPIC,
  formatSourceBadge,
  parseClipControlRpc,
  type ClipControlRpc,
  type ClipFreezeLandmarkRpc,
  type ClipPlayRpc,
  type ProcedureStepUpdateRpc,
} from "../clip-protocol";
import {
  InMemoryClipCacheStorage,
  OfflineClipCache,
  TELEMETRY_OFFLINE_BANNER,
  getTelemetryModeBanner,
} from "../clip-cache";
import {
  EquipmentClipStage,
  type DiscrepancyReport,
  type PassdownSubmissionPayload,
} from "../EquipmentClipStage";
import {
  LIVEKIT_VISION_REQUEST_TOPIC,
  LiveKitTransport,
  type LiveKitRoomLike,
} from "../livekit-transport";
import { ServiceManagerWorkspace } from "../ServiceManagerWorkspace";
import { FakeServiceManagerVoicePlugin } from "../../plugins/service-manager-voice-fake";
import { InMemoryStorageBackend } from "../local-storage";
import type { AccountScope, VoiceGrant } from "../../plugins/service-manager-voice";
import type {
  FieldSocketHandle,
  FieldSocketHandlers,
  IntegratedServiceManagerClient,
} from "../integrated-client";
import {
  createInitialServiceManagerState,
  type FieldSnapshotFrame,
  type ServiceManagerState,
} from "../state-machine";
import { DEFAULT_SERVICE_MANAGER_SETTINGS } from "../settings";

vi.mock("@capacitor/app", () => ({
  App: {
    addListener: vi.fn(async () => ({ remove: async () => {} })),
  },
}));

vi.mock("@capacitor/camera", () => ({
  Camera: {
    getPhoto: vi.fn(),
  },
  CameraResultType: { DataUrl: "dataUrl", Uri: "uri", Base64: "base64" },
  CameraSource: { Camera: "CAMERA", Prompt: "PROMPT", Photos: "PHOTOS" },
}));

const SCOPE: AccountScope = { tenantId: "tenant-6673", userId: "tech-6673-1" };

function encodeRpc(payload: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(payload));
}

function makeSampleClip(overrides: Partial<ClipPlayRpc> = {}): ClipPlayRpc {
  return {
    type: "clip.play",
    mediaId: "clip-vfd700-filter-01",
    version: "v1",
    sha256: "a".repeat(64),
    assetId: "VFD-700",
    componentId: "cooling-fan-intake",
    startMs: 10_000,
    endMs: 45_000,
    sourceType: "RECORDED_WALKTHROUGH",
    approvedDate: "2026-04-01",
    captions: [
      { startMs: 0, endMs: 18_000, text: "Locate the lower intake filter latch on VFD-700." },
      { startMs: 18_001, endMs: 45_000, text: "Verify zero bus voltage before opening cover." },
    ],
    url: "https://media.factorylm.test/clips/vfd700-filter-v1.mp4",
    ...overrides,
  };
}

function makeSampleStep(
  overrides: Partial<ProcedureStepUpdateRpc> = {},
): ProcedureStepUpdateRpc {
  return {
    type: "procedure.step_update",
    sessionId: "sess-6673-1",
    stepIndex: 0,
    title: "Isolate VFD-700 & inspect cooling fan intake",
    requiresIsolation: true,
    lotoRef: "LOTO-480V-VFD700",
    status: "active",
    ...overrides,
  };
}

function makeCleanSnapshot(overrides: Partial<FieldSnapshotFrame> = {}): FieldSnapshotFrame {
  return {
    v: 1,
    type: "snapshot",
    tenant: SCOPE.tenantId,
    site: "site-default",
    session: "sess-6673-1",
    job: "job-6673-1",
    seq: 1,
    asset_id: "VFD-700",
    job_revision: 1,
    safety_version: 1,
    site_hold_version: 0,
    asset_hold_version: 0,
    external_latch_version: 0,
    job_hold: "NONE",
    latched_external_hold: "NONE",
    effective_hold: "NONE",
    correction_fence_version: 0,
    open_correction_candidate_ids: [],
    unresolved_correction_fence: false,
    lease_epoch: 0,
    lease_state: "none",
    asset_epoch: 1,
    fact_epoch: 1,
    observations: [],
    citations: [],
    ...overrides,
  };
}

function makeThreePartJwt(): string {
  const header = btoa(JSON.stringify({ alg: "HS256", typ: "JWT" })).replace(/=+$/, "");
  const payload = btoa(JSON.stringify({ iss: "lk-6673", sub: SCOPE.userId })).replace(/=+$/, "");
  return `${header}.${payload}.sig`;
}

class FakeClipLiveKitRoom implements LiveKitRoomLike {
  connectedUrl: string | null = null;
  connectedToken: string | null = null;
  readonly camCalls: Array<{ enabled: boolean; options?: Record<string, unknown> }> = [];
  readonly publishedTracks: Array<{ track: unknown; options?: Record<string, unknown> }> = [];
  private readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>();

  readonly localParticipant = {
    setMicrophoneEnabled: async () => undefined,
    setCameraEnabled: async (enabled: boolean, options?: Record<string, unknown>) => {
      this.camCalls.push({ enabled, options });
      return undefined;
    },
    publishTrack: async (track: unknown, options?: Record<string, unknown>) => {
      this.publishedTracks.push({ track, options });
      return { track };
    },
    unpublishTrack: async () => undefined,
    publishData: async () => undefined,
    sendBytes: async () => ({ id: "stream-6673" }),
  };

  async startAudio(): Promise<void> {}

  async connect(url: string, token: string): Promise<void> {
    this.connectedUrl = url;
    this.connectedToken = token;
    this.emit(RoomEvent.Connected);
  }

  async disconnect(): Promise<void> {
    this.emit(RoomEvent.Disconnected);
  }

  on(event: string, listener: (...args: unknown[]) => void): this {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return this;
  }

  off(event: string, listener: (...args: unknown[]) => void): this {
    this.listeners.get(event)?.delete(listener);
    return this;
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) {
      listener(...args);
    }
  }
}

function makeMockClient(
  grant: VoiceGrant,
  onOpenSocket?: (handlers: FieldSocketHandlers) => void,
): IntegratedServiceManagerClient {
  return {
    baseUrl: "https://app-staging.factorylm.com",
    isLocalFixture: false,
    getSettings: vi.fn(),
    putSettings: vi.fn(),
    createSession: vi.fn(async () => ({
      attemptId: "att-6673-1",
      sessionId: "sess-6673-1",
      jobId: "job-6673-1",
      siteId: "site-default",
      assetId: "VFD-700",
      status: "reserved" as const,
      grant,
      wsTicket: "wst-6673-1",
      reservedMicroUsd: 100_000,
      replay: false,
    })),
    getSession: vi.fn(),
    cancelAttempt: vi.fn(async () => ({ canceled: true })),
    endSession: vi.fn(async () => ({ status: "settled" as const })),
    issueTicket: vi.fn(async () => ({ wsTicket: "wst-6673-renewed" })),
    listJobs: vi.fn(async () => []),
    getJob: vi.fn(),
    escalateHold: vi.fn(async () => {}),
    submitObservation: vi.fn(async () => {}),
    createReportPreview: vi.fn(),
    releaseReport: vi.fn(async () => {}),
    revokeReport: vi.fn(async () => ({ grantGeneration: 2 })),
    reconcileRecovery: vi.fn(async () => ({ reconciled: true })),
    openFieldSocket: vi.fn((_ticket, handlers): FieldSocketHandle => {
      onOpenSocket?.(handlers);
      return {
        sendSheetAck: () => {},
        requestSnapshot: () => {},
        sendPing: () => {},
        close: () => {},
      };
    }),
  };
}

describe("Issue #6673 — Mobile Synchronized Equipment Clip Stage, Voice Seek RPC, Offline Revocation Cache & Camera-Off PM Flow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    document.querySelectorAll("[data-osm-livekit-audio-container]").forEach((el) => el.remove());
  });

  // ---------------------------------------------------------------------------
  // 1. Typed Clip Protocol & Source Labeling
  // ---------------------------------------------------------------------------
  describe("1. Typed Clip Control Protocol & Source Labeling", () => {
    it("formats unmistakable source badges for all four MediaSourceType values", () => {
      expect(
        formatSourceBadge("RECORDED_WALKTHROUGH", {
          version: "v1",
          approvedDate: "2026-04-01",
        }),
      ).toBe("RECORDED WALKTHROUGH · Rev v1 · Approved 2026-04-01");

      expect(formatSourceBadge("LIVE_CAMERA")).toBe("LIVE CAMERA · NOT RECORDED");
      expect(formatSourceBadge("OEM_MANUAL_SCHEMATIC")).toBe(
        "OEM MANUAL / SCHEMATIC ONLY",
      );
      expect(formatSourceBadge("AI_AVATAR")).toBe("AI AVATAR (SYNTHETIC PRESENTER)");
    });

    it("parses valid ClipControlRpc variants and fails closed on malformed payloads", () => {
      const play = makeSampleClip();
      expect(parseClipControlRpc(encodeRpc(play))).toEqual(play);
      expect(
        parseClipControlRpc(
          JSON.stringify({
            type: "clip.seek_relative",
            deltaMs: -5000,
            mediaId: play.mediaId,
            version: play.version,
            sha256: play.sha256,
          }),
        ),
      ).toEqual({
        type: "clip.seek_relative",
        deltaMs: -5000,
        mediaId: play.mediaId,
        version: play.version,
        sha256: play.sha256,
      });
      expect(parseClipControlRpc({ type: "clip.pause" })).toEqual({ type: "clip.pause" });

      const freeze: ClipFreezeLandmarkRpc = {
        type: "clip.freeze_landmark",
        mediaId: play.mediaId,
        version: play.version,
        sha256: play.sha256,
        atMs: 14_500,
        landmarkLabel: "Lower cooling fan filter latch",
        assetHandle: "VFD-700 · Line 2 Main Drive",
        modelRevision: "Rev B",
      };
      expect(parseClipControlRpc(encodeRpc(freeze))).toEqual(freeze);

      expect(
        parseClipControlRpc({
          type: "clip.revoke",
          mediaId: play.mediaId,
          version: "v1",
          reason: "Superseded by v2 LOTO update",
        }),
      ).toEqual({
        type: "clip.revoke",
        mediaId: play.mediaId,
        version: "v1",
        reason: "Superseded by v2 LOTO update",
      });

      const step = makeSampleStep();
      expect(parseClipControlRpc(encodeRpc(step))).toEqual(step);

      // Fail-closed checks on malformed payloads (including missing clip identity on seek/freeze)
      expect(parseClipControlRpc("not-json")).toBeNull();
      expect(parseClipControlRpc(null)).toBeNull();
      expect(parseClipControlRpc({ type: "clip.unknown" })).toBeNull();
      expect(parseClipControlRpc({ type: "clip.seek_relative", deltaMs: -5000 })).toBeNull();
      expect(parseClipControlRpc({ type: "clip.seek_relative", deltaMs: 0, mediaId: play.mediaId, version: play.version, sha256: play.sha256 })).toBeNull();
      expect(parseClipControlRpc({ type: "clip.seek_relative", deltaMs: Number.NaN, mediaId: play.mediaId, version: play.version, sha256: play.sha256 })).toBeNull();
      expect(parseClipControlRpc({ ...freeze, mediaId: "" })).toBeNull();
      expect(parseClipControlRpc({ ...freeze, version: "" })).toBeNull();
      expect(parseClipControlRpc({ ...freeze, sha256: "" })).toBeNull();
      expect(
        parseClipControlRpc({ ...play, url: "javascript:alert(1)" }),
      ).toBeNull();
      expect(
        parseClipControlRpc({ ...play, endMs: play.startMs }),
      ).toBeNull();
      expect(
        parseClipControlRpc({ ...play, sourceType: "SYNTHETIC_UNKNOWN" }),
      ).toBeNull();
      expect(
        parseClipControlRpc({ ...step, status: "invalid_status" }),
      ).toBeNull();
    });
  });

  // ---------------------------------------------------------------------------
  // 2. Offline Clip Pack Cache & Manifest Revocation
  // ---------------------------------------------------------------------------
  describe("2. Offline Clip Pack Cache, Wrong-Asset Rejection & Immediate Revocation", () => {
    it("resolves valid cached clips offline, rejects wrong asset/component/expired clips, and immediately tombstones & deletes revoked/superseded packs", async () => {
      const storage = new InMemoryClipCacheStorage();
      const cache = new OfflineClipCache(storage);
      const now = 1_750_000_000_000;

      const localUri = "file:///cache/clips/vfd700-filter-v1.mp4";
      storage.registerFile(localUri);

      const saved = await cache.savePack({
        mediaId: "clip-vfd700-filter-01",
        version: "v1",
        sha256: "b".repeat(64),
        assetId: "VFD-700",
        componentId: "cooling-fan-intake",
        tenantId: SCOPE.tenantId,
        siteId: "site-default",
        localUri,
        cachedAtMs: now - 10_000,
        validUntilMs: now + 3_600_000,
      });
      expect(saved).toBe(true);

      const reqs = {
        expectedVersion: "v1",
        expectedSha256: "b".repeat(64),
        expectedTenantId: SCOPE.tenantId,
        expectedSiteId: "site-default",
      };

      // Valid exact assetId + componentId + version + sha256 + tenant/site + unexpired -> playable offline
      const playable = await cache.getPlayableClip(
        "clip-vfd700-filter-01",
        "VFD-700",
        "cooling-fan-intake",
        now,
        reqs,
      );
      expect(playable?.localUri).toBe(localUri);

      // Wrong assetId -> rejected!
      expect(
        await cache.getPlayableClip(
          "clip-vfd700-filter-01",
          "VFD-999",
          "cooling-fan-intake",
          now,
          reqs,
        ),
      ).toBeNull();

      // Wrong componentId -> rejected!
      expect(
        await cache.getPlayableClip(
          "clip-vfd700-filter-01",
          "VFD-700",
          "dc-bus-capacitor",
          now,
          reqs,
        ),
      ).toBeNull();

      // Expired -> rejected!
      expect(
        await cache.getPlayableClip(
          "clip-vfd700-filter-01",
          "VFD-700",
          "cooling-fan-intake",
          now + 3_600_001,
          reqs,
        ),
      ).toBeNull();

      // Server manifest reports 'superseded' -> immediately tombstones + deletes cached file!
      const deleted = await cache.applyManifestCheck(
        [
          {
            mediaId: "clip-vfd700-filter-01",
            version: "v1",
            status: "superseded",
            reason: "Superseded by v2 LOTO revision",
          },
        ],
        now + 5_000,
      );
      expect(deleted).toEqual(["clip-vfd700-filter-01"]);
      expect(storage.deletedUris).toContain(localUri);
      expect(storage.files.has(localUri)).toBe(false);
      expect(await cache.isTombstoned("clip-vfd700-filter-01", "v1")).toBe(true);
      expect(
        await cache.getPlayableClip(
          "clip-vfd700-filter-01",
          "VFD-700",
          "cooling-fan-intake",
          now,
          reqs,
        ),
      ).toBeNull();

      // Tombstoned version cannot be resurrected by savePack
      const resurrected = await cache.savePack({
        mediaId: "clip-vfd700-filter-01",
        version: "v1",
        sha256: "b".repeat(64),
        assetId: "VFD-700",
        componentId: "cooling-fan-intake",
        tenantId: SCOPE.tenantId,
        siteId: "site-default",
        localUri,
        cachedAtMs: now,
        validUntilMs: now + 3_600_000,
      });
      expect(resurrected).toBe(false);
    });

    it("returns explicit training/procedure mode separation banner whenever offline or stale", () => {
      expect(
        getTelemetryModeBanner({ telemetryOnline: false, freshnessStatus: "OFFLINE" }),
      ).toBe(TELEMETRY_OFFLINE_BANNER);
      expect(
        getTelemetryModeBanner({ telemetryOnline: true, freshnessStatus: "STALE" }),
      ).toBe(TELEMETRY_OFFLINE_BANNER);
      expect(
        getTelemetryModeBanner({ telemetryOnline: false, freshnessStatus: "LIVE" }),
      ).toBe(TELEMETRY_OFFLINE_BANNER);
      expect(
        getTelemetryModeBanner({ telemetryOnline: true, freshnessStatus: "LIVE" }),
      ).toBeNull();
    });
  });

  // ---------------------------------------------------------------------------
  // 3. All 5 Technician Interactions on One Phone with Camera OFF
  // ---------------------------------------------------------------------------
  describe("3. 3-Zone Portrait EquipmentClipStage — 5 Technician Interactions (Camera OFF)", () => {
    it("Utterance 1 & 2: renders locating clip with RECORDED WALKTHROUGH badge, replaces AI avatar, seeks locally in <150ms on -5s, and never opens camera", () => {
      const clip = makeSampleClip({ startMs: 12_000, endMs: 45_000 });
      const avatar = <div data-testid="synthetic-avatar-node">AI Avatar Presenter</div>;

      // Before equipment clip is active, optional avatar is shown with AI AVATAR badge
      const { rerender } = render(
        <EquipmentClipStage
          assetHandle="VFD-700 · Line 2 Main Drive"
          expectedAssetId="VFD-700"
          expectedComponentId="cooling-fan-intake"
          telemetryOnline={true}
          freshnessStatus="LIVE"
          activeClip={null}
          avatarPresenter={avatar}
        />,
      );

      expect(screen.getByTestId("synthetic-avatar-node")).toBeTruthy();
      expect(screen.getByTestId("osm-clip-source-badge").textContent).toBe(
        "AI AVATAR (SYNTHETIC PRESENTER)",
      );

      // Locating clip becomes active -> replaces avatar completely (NEVER overlaid!)
      rerender(
        <EquipmentClipStage
          assetHandle="VFD-700 · Line 2 Main Drive"
          expectedAssetId="VFD-700"
          expectedComponentId="cooling-fan-intake"
          telemetryOnline={true}
          freshnessStatus="LIVE"
          activeClip={clip}
          avatarPresenter={avatar}
        />,
      );

      expect(screen.queryByTestId("synthetic-avatar-node")).toBeNull();
      expect(screen.queryByTestId("osm-clip-avatar-presenter")).toBeNull();
      expect(screen.getByTestId("osm-clip-source-badge").textContent).toBe(
        "RECORDED WALKTHROUGH · Rev v1 · Approved 2026-04-01",
      );
      expect(screen.getByTestId("osm-clip-captions").textContent).toContain(
        "Locate the lower intake filter latch on VFD-700.",
      );

      // Verify all 5 glove-friendly transport buttons enforce >= 56px height
      for (const id of [
        "osm-clip-btn-seek-back",
        "osm-clip-btn-play-pause",
        "osm-clip-btn-loop",
        "osm-clip-btn-orig-audio",
        "osm-clip-btn-ptt",
      ]) {
        const btn = screen.getByTestId(id);
        expect(parseInt(btn.style.minHeight, 10)).toBeGreaterThanOrEqual(56);
      }

      // Utterance 2: "Back up five seconds" -> clip.seek_relative(-5000) seeks locally <150ms & shows ↺ -5s toast
      const video = screen.getByTestId("osm-clip-video") as HTMLVideoElement;
      video.currentTime = 20;

      const t0 = performance.now();
      rerender(
        <EquipmentClipStage
          assetHandle="VFD-700 · Line 2 Main Drive"
          expectedAssetId="VFD-700"
          expectedComponentId="cooling-fan-intake"
          telemetryOnline={true}
          freshnessStatus="LIVE"
          activeClip={clip}
          avatarPresenter={avatar}
          seekCommand={{ seq: 1, deltaMs: -5000 }}
        />,
      );
      const elapsedMs = performance.now() - t0;

      expect(elapsedMs).toBeLessThan(150);
      expect(video.currentTime).toBe(15);
      expect(screen.getByTestId("osm-clip-seek-toast").textContent).toBe("↺ -5s");
      expect(Camera.getPhoto).not.toHaveBeenCalled();
    });

    it("Utterance 3: enforces audio ducking while MIRA speaks and pauses MIRA when Orig Audio is toggled", () => {
      const clip = makeSampleClip();
      const onRequestPauseAgent = vi.fn();

      const { rerender } = render(
        <EquipmentClipStage
          assetHandle="VFD-700 · Line 2 Main Drive"
          expectedAssetId="VFD-700"
          expectedComponentId="cooling-fan-intake"
          telemetryOnline={true}
          freshnessStatus="LIVE"
          activeClip={clip}
          agentSpeaking={true}
          onRequestPauseAgent={onRequestPauseAgent}
        />,
      );

      const video = screen.getByTestId("osm-clip-video") as HTMLVideoElement;
      // MIRA speaking -> clip audio strictly muted & volume <= 0.06
      expect(video.muted).toBe(true);
      expect(video.volume).toBeLessThanOrEqual(0.06);

      // Tech taps Orig Audio -> fires onRequestPauseAgent() so two voices never collide
      fireEvent.click(screen.getByTestId("osm-clip-btn-orig-audio"));
      expect(onRequestPauseAgent).toHaveBeenCalledTimes(1);
      // While agentSpeaking is still true, fail-safe keeps clip muted/ducked
      expect(video.muted).toBe(true);
      expect(video.volume).toBeLessThanOrEqual(0.06);

      // Once MIRA pauses (agentSpeaking=false), original clip audio unmutes cleanly
      rerender(
        <EquipmentClipStage
          assetHandle="VFD-700 · Line 2 Main Drive"
          expectedAssetId="VFD-700"
          expectedComponentId="cooling-fan-intake"
          telemetryOnline={true}
          freshnessStatus="LIVE"
          activeClip={clip}
          agentSpeaking={false}
          onRequestPauseAgent={onRequestPauseAgent}
        />,
      );
      expect(video.muted).toBe(false);
      expect(video.volume).toBe(1);

      // When MIRA speaks again, clip immediately re-ducks/mutes
      rerender(
        <EquipmentClipStage
          assetHandle="VFD-700 · Line 2 Main Drive"
          expectedAssetId="VFD-700"
          expectedComponentId="cooling-fan-intake"
          telemetryOnline={true}
          freshnessStatus="LIVE"
          activeClip={clip}
          agentSpeaking={true}
          onRequestPauseAgent={onRequestPauseAgent}
        />,
      );
      expect(video.muted).toBe(true);
      expect(video.volume).toBeLessThanOrEqual(0.06);
    });

    it("Utterance 4: displays landmark freeze callout for 'Which one is mine?' and halts PM with camera strictly OFF on 'Looks Different?' until Optional Photo Check is explicitly clicked", () => {
      const clip = makeSampleClip();
      const step = makeSampleStep();
      const freeze: ClipFreezeLandmarkRpc = {
        type: "clip.freeze_landmark",
        mediaId: clip.mediaId,
        version: clip.version,
        sha256: clip.sha256,
        atMs: 16_000,
        landmarkLabel: "Lower cooling fan intake latch (bottom-right)",
        assetHandle: "VFD-700 · Line 2 Main Drive",
        modelRevision: "Rev B",
      };
      const onLogDiscrepancy = vi.fn<(r: DiscrepancyReport) => void>();
      const onRequestOptionalPhotoCheck = vi.fn();

      render(
        <EquipmentClipStage
          assetHandle="VFD-700 · Line 2 Main Drive"
          expectedAssetId="VFD-700"
          expectedComponentId="cooling-fan-intake"
          telemetryOnline={true}
          freshnessStatus="LIVE"
          activeClip={clip}
          landmarkFreeze={freeze}
          activeStep={step}
          onLogDiscrepancy={onLogDiscrepancy}
          onRequestOptionalPhotoCheck={onRequestOptionalPhotoCheck}
        />,
      );

      // Landmark freeze callout visible and video sought to 16s
      const callout = screen.getByTestId("osm-clip-landmark-callout");
      expect(callout.textContent).toContain("Lower cooling fan intake latch (bottom-right)");
      expect(callout.textContent).toContain("VFD-700 · Line 2 Main Drive");
      expect(callout.textContent).toContain("Rev B");
      const video = screen.getByTestId("osm-clip-video") as HTMLVideoElement;
      expect(video.currentTime).toBe(16);

      // Confirm OSHA isolation first, then click "Looks Different?"
      fireEvent.click(screen.getByTestId("osm-clip-confirm-isolation"));
      fireEvent.click(screen.getByTestId("osm-clip-looks-different-btn"));

      // Halts PM progression, logs discrepancy, keeps camera strictly OFF!
      expect(onLogDiscrepancy).toHaveBeenCalledTimes(1);
      expect(onLogDiscrepancy.mock.calls[0][0].assetId).toBe("VFD-700");
      expect(screen.getByTestId("osm-clip-mismatch-banner")).toBeTruthy();
      expect((screen.getByTestId("osm-clip-finding-input") as HTMLInputElement).disabled).toBe(true);
      expect((screen.getByTestId("osm-clip-submit-passdown-btn") as HTMLButtonElement).disabled).toBe(
        true,
      );
      expect(onRequestOptionalPhotoCheck).not.toHaveBeenCalled();
      expect(Camera.getPhoto).not.toHaveBeenCalled();

      // Only when technician explicitly taps "Optional Photo Check" does photo check trigger
      fireEvent.click(screen.getByTestId("osm-clip-optional-photo-btn"));
      expect(onRequestOptionalPhotoCheck).toHaveBeenCalledTimes(1);
    });

    it("Utterance 5: playback completion alone cannot submit PM; requires OSHA isolation + step finding + review confirmation, and excludes Private Note from CMMS passdown", () => {
      const clip = makeSampleClip();
      const step = makeSampleStep({ requiresIsolation: true, lotoRef: "LOTO-480V-VFD700" });
      const onSubmitPassdown = vi.fn<(p: PassdownSubmissionPayload) => void>();
      const onSavePrivateNote = vi.fn();

      render(
        <EquipmentClipStage
          assetHandle="VFD-700 · Line 2 Main Drive"
          expectedAssetId="VFD-700"
          expectedComponentId="cooling-fan-intake"
          sessionId="sess-6673-1"
          telemetryOnline={true}
          freshnessStatus="LIVE"
          activeClip={clip}
          activeStep={step}
          onSubmitPassdown={onSubmitPassdown}
          onSavePrivateNote={onSavePrivateNote}
        />,
      );

      // OSHA 1910.147 gate locks finding entry before isolation is confirmed
      expect((screen.getByTestId("osm-clip-finding-input") as HTMLInputElement).disabled).toBe(true);
      expect((screen.getByTestId("osm-clip-submit-passdown-btn") as HTMLButtonElement).disabled).toBe(
        true,
      );

      // Fire video `ended` event -> playback completion alone MUST NOT enable passdown submission!
      const video = screen.getByTestId("osm-clip-video") as HTMLVideoElement;
      fireEvent.ended(video);
      expect(screen.getByTestId("osm-clip-playback-alone-notice")).toBeTruthy();
      expect((screen.getByTestId("osm-clip-submit-passdown-btn") as HTMLButtonElement).disabled).toBe(
        true,
      );

      // Confirm OSHA 1910.147 isolation -> unlocks step finding entry
      fireEvent.click(screen.getByTestId("osm-clip-confirm-isolation"));
      expect((screen.getByTestId("osm-clip-finding-input") as HTMLInputElement).disabled).toBe(false);

      // Record step finding + reading
      fireEvent.change(screen.getByTestId("osm-clip-finding-input"), {
        target: { value: "Intake filter dusted and latch secured" },
      });
      fireEvent.change(screen.getByTestId("osm-clip-reading-input"), {
        target: { value: "0.0" },
      });
      fireEvent.change(screen.getByTestId("osm-clip-unit-input"), {
        target: { value: "VAC" },
      });
      fireEvent.click(screen.getByTestId("osm-clip-record-finding-btn"));

      // Still blocked until technician explicitly confirms review!
      expect((screen.getByTestId("osm-clip-submit-passdown-btn") as HTMLButtonElement).disabled).toBe(
        true,
      );

      // Save a Private Note (Excluded from CMMS)
      fireEvent.click(screen.getByTestId("osm-clip-private-note-toggle"));
      fireEvent.change(screen.getByTestId("osm-clip-private-note-input"), {
        target: { value: "PRIVATE_TECH_NOTE_DO_NOT_EXPORT" },
      });
      fireEvent.click(screen.getByTestId("osm-clip-save-private-note-btn"));
      expect(onSavePrivateNote).toHaveBeenCalledTimes(1);
      expect(onSavePrivateNote.mock.calls[0][0].excludedFromCmms).toBe(true);

      // Confirm explicit review & submit passdown
      fireEvent.click(screen.getByTestId("osm-clip-review-confirm"));
      const submitBtn = screen.getByTestId("osm-clip-submit-passdown-btn") as HTMLButtonElement;
      expect(submitBtn.disabled).toBe(false);
      fireEvent.click(submitBtn);

      expect(onSubmitPassdown).toHaveBeenCalledTimes(1);
      const payload = onSubmitPassdown.mock.calls[0][0];
      expect(payload.assetId).toBe("VFD-700");
      expect(payload.stepFindings).toHaveLength(1);
      expect(payload.stepFindings[0].findingText).toBe("Intake filter dusted and latch secured");
      expect(payload.stepFindings[0].readingValue).toBe("0.0");
      expect(payload.stepFindings[0].readingUnit).toBe("VAC");
      // Private note MUST NOT appear anywhere in CMMS passdown payload!
      expect(JSON.stringify(payload)).not.toContain("PRIVATE_TECH_NOTE_DO_NOT_EXPORT");
    });
  });

  // ---------------------------------------------------------------------------
  // 4. End-to-End LiveKit DataChannel + ServiceManagerWorkspace Wiring
  // ---------------------------------------------------------------------------
  describe("4. LiveKit DataChannel ('mira.clip.control') & ServiceManagerWorkspace Integration", () => {
    it("subscribes to mira.clip.control cleanly alongside mira.vision.request without affecting playbackGate", async () => {
      const room = new FakeClipLiveKitRoom();
      const clipRpcs: ClipControlRpc[] = [];
      const visionReasons: string[] = [];

      const transport = new LiveKitTransport({
        roomFactory: () => room,
        initialPlaybackGate: "closed",
        callbacks: {
          onClipControlRpc: (rpc) => clipRpcs.push(rpc),
          onVisionRequest: (evt) => visionReasons.push(evt.reason),
        },
      });

      await transport.connect({
        url: "wss://lk-6673.factorylm.com",
        token: makeThreePartJwt(),
        roomName: "osm_clip_test",
      });

      // Valid clip RPC -> delivered
      room.emit(
        RoomEvent.DataReceived,
        encodeRpc({
          type: "clip.seek_relative",
          deltaMs: -5000,
          mediaId: "clip-vfd700-filter-01",
          version: "v1",
          sha256: "a".repeat(64),
        }),
        undefined,
        undefined,
        LIVEKIT_CLIP_CONTROL_TOPIC,
      );
      // Malformed clip RPC -> fails closed (not delivered)
      room.emit(
        RoomEvent.DataReceived,
        new TextEncoder().encode("{bad-json"),
        undefined,
        undefined,
        LIVEKIT_CLIP_CONTROL_TOPIC,
      );
      // Existing vision request topic -> untouched
      room.emit(
        RoomEvent.DataReceived,
        encodeRpc({ reason: "Check motor nameplate" }),
        undefined,
        undefined,
        LIVEKIT_VISION_REQUEST_TOPIC,
      );

      expect(clipRpcs).toEqual([
        {
          type: "clip.seek_relative",
          deltaMs: -5000,
          mediaId: "clip-vfd700-filter-01",
          version: "v1",
          sha256: "a".repeat(64),
        },
      ]);
      expect(visionReasons).toEqual(["Check motor nameplate"]);
      expect(transport.playbackGate).toBe("closed");

      await transport.disconnect();
    });

    it("rejects wrong-asset clip RPCs, executes local voice seek with camera OFF, and immediately tombstones & blocks active clip on clip.revoke over LiveKit", async () => {
      const room = new FakeClipLiveKitRoom();
      let fieldHandlers: FieldSocketHandlers | null = null;
      const client = makeMockClient(
        {
          transport: "livekit",
          token: makeThreePartJwt(),
          identity: SCOPE.userId,
          expiresAtMonoMs: Date.now() + 120_000,
          url: "wss://lk-6673.factorylm.com",
          roomName: "osm_clip_stage_room",
        },
        (h) => {
          fieldHandlers = h;
        },
      );
      const plugin = new FakeServiceManagerVoicePlugin();
      const cacheStorage = new InMemoryClipCacheStorage();
      const clipCache = new OfflineClipCache(cacheStorage);
      const localUri = "file:///cache/clips/vfd700-filter-v1.mp4";
      cacheStorage.registerFile(localUri);
      await clipCache.savePack({
        mediaId: "clip-vfd700-filter-01",
        version: "v1",
        sha256: "a".repeat(64),
        assetId: "VFD-700",
        componentId: "cooling-fan-intake",
        tenantId: SCOPE.tenantId,
        siteId: "site-default",
        localUri,
        cachedAtMs: Date.now() - 5_000,
        validUntilMs: Date.now() + 3_600_000,
      });

      render(
        <ServiceManagerWorkspace
          accountScope={SCOPE}
          voicePlugin={plugin}
          storageBackend={new InMemoryStorageBackend()}
          integratedClient={client}
          liveKitRoomFactory={() => room}
          clipCache={clipCache}
          onClose={() => {}}
        />,
      );

      // Connect call & lift veil via clean snapshot + sheet_ack
      fireEvent.click(screen.getByTestId("osm-primary-call-btn"));
      await waitFor(() => {
        expect(room.connectedUrl).toBe("wss://lk-6673.factorylm.com");
      });

      const cur = await plugin.currentCall({ expectedAccountScope: SCOPE });
      act(() => {
        fieldHandlers?.onSnapshot(makeCleanSnapshot({ seq: 1, asset_id: "VFD-700" }));
      });
      act(() => {
        fieldHandlers?.onSheetAckGranted?.({
          readinessGeneration: cur.readinessGeneration,
          renewalSeq: 1,
          grantedAudioTtlMs: 30_000,
          grantedDisplayTtlMs: 30_000,
          serverLeaseExpiresAtMs: Date.now() + 30_000,
          mediaBoundaryProof: "a".repeat(64),
        });
      });

      await waitFor(() => {
        expect(screen.getByTestId("osm-screen-active")).toBeTruthy();
      });

      // 1. Wrong-asset clip RPC MUST be rejected cleanly!
      act(() => {
        room.emit(
          RoomEvent.DataReceived,
          encodeRpc(makeSampleClip({ mediaId: "clip-wrong-999", assetId: "PUMP-999" })),
          undefined,
          undefined,
          LIVEKIT_CLIP_CONTROL_TOPIC,
        );
      });
      expect(screen.queryByTestId("osm-clip-video")).toBeNull();
      expect(screen.getByTestId("osm-status-banner").textContent).toContain("asset mismatch");

      // 2. Matching clip.play RPC resolves cached localUri & mounts EquipmentClipStage
      act(() => {
        room.emit(
          RoomEvent.DataReceived,
          encodeRpc(makeSampleClip()),
          undefined,
          undefined,
          LIVEKIT_CLIP_CONTROL_TOPIC,
        );
      });
      await waitFor(() => {
        expect(screen.getByTestId("osm-clip-video")).toBeTruthy();
      });
      const video = screen.getByTestId("osm-clip-video") as HTMLVideoElement;
      expect(video.getAttribute("src")).toBe(localUri);
      expect(screen.getByTestId("osm-clip-source-badge").textContent).toBe(
        "RECORDED WALKTHROUGH · Rev v1 · Approved 2026-04-01",
      );

      // 3. Voice RPC clip.seek_relative(-5000) seeks locally <150ms & keeps camera OFF
      video.currentTime = 24;
      act(() => {
        room.emit(
          RoomEvent.DataReceived,
          encodeRpc({
            type: "clip.seek_relative",
            deltaMs: -5000,
            mediaId: "clip-vfd700-filter-01",
            version: "v1",
            sha256: "a".repeat(64),
          }),
          undefined,
          undefined,
          LIVEKIT_CLIP_CONTROL_TOPIC,
        );
      });
      expect(video.currentTime).toBe(19);
      expect(screen.getByTestId("osm-clip-seek-toast").textContent).toBe("↺ -5s");
      expect(room.camCalls).toHaveLength(0);
      expect(room.publishedTracks).toHaveLength(0);

      // 4. clip.revoke immediately tombstones cache, deletes localUri, and blocks video playback!
      act(() => {
        room.emit(
          RoomEvent.DataReceived,
          encodeRpc({
            type: "clip.revoke",
            mediaId: "clip-vfd700-filter-01",
            version: "v1",
            reason: "Safety bulletin rev 2 required",
          }),
          undefined,
          undefined,
          LIVEKIT_CLIP_CONTROL_TOPIC,
        );
      });

      await waitFor(async () => {
        expect(screen.queryByTestId("osm-clip-video")).toBeNull();
        expect(screen.getByTestId("osm-clip-revoked-banner").textContent).toContain(
          "Safety bulletin rev 2 required",
        );
        expect(await clipCache.isTombstoned("clip-vfd700-filter-01", "v1")).toBe(true);
      });
      expect(cacheStorage.deletedUris).toContain(localUri);
    });

    it("displays LIVE TELEMETRY OFFLINE — TRAINING / PROCEDURE MODE ONLY banner when running offline with a valid cached clip", () => {
      const offlineState: ServiceManagerState = {
        ...createInitialServiceManagerState(DEFAULT_SERVICE_MANAGER_SETTINGS),
        screen: "field_sheet",
        sheetStatus: "stale",
        proceduralVeilRaised: false,
        jobId: "job-offline-1",
        assetId: "VFD-700",
      };

      render(
        <ServiceManagerWorkspace
          accountScope={SCOPE}
          voicePlugin={new FakeServiceManagerVoicePlugin()}
          storageBackend={new InMemoryStorageBackend()}
          integratedClient={null}
          initialState={offlineState}
          initialClip={makeSampleClip()}
          initialProcedureStep={makeSampleStep()}
          online={false}
          onClose={() => {}}
        />,
      );

      expect(screen.getByTestId("osm-equipment-clip-stage")).toBeTruthy();
      expect(screen.getByTestId("osm-clip-freshness-pill").textContent).toBe("OFFLINE");
      expect(screen.getByTestId("osm-clip-telemetry-offline-banner").textContent).toBe(
        "LIVE TELEMETRY OFFLINE — TRAINING / PROCEDURE MODE ONLY",
      );
      expect(screen.getByTestId("osm-clip-video")).toBeTruthy();
    });

    it("Codex R2 F1: ignores stale clip.seek_relative and clip.freeze_landmark targeting an earlier clip or mismatched version/sha256", async () => {
      const room = new FakeClipLiveKitRoom();
      let fieldHandlers: FieldSocketHandlers | null = null;
      const client = makeMockClient(
        {
          transport: "livekit",
          token: makeThreePartJwt(),
          identity: SCOPE.userId,
          expiresAtMonoMs: Date.now() + 120_000,
          url: "wss://lk-6673.factorylm.com",
          roomName: "osm_r2_f1_room",
        },
        (h) => {
          fieldHandlers = h;
        },
      );
      const plugin = new FakeServiceManagerVoicePlugin();

      render(
        <ServiceManagerWorkspace
          accountScope={SCOPE}
          voicePlugin={plugin}
          storageBackend={new InMemoryStorageBackend()}
          integratedClient={client}
          liveKitRoomFactory={() => room}
          clipCache={new OfflineClipCache(new InMemoryClipCacheStorage())}
          onClose={() => {}}
        />,
      );

      fireEvent.click(screen.getByTestId("osm-primary-call-btn"));
      await waitFor(() => expect(room.connectedUrl).toBe("wss://lk-6673.factorylm.com"));
      const cur = await plugin.currentCall({ expectedAccountScope: SCOPE });
      act(() => {
        fieldHandlers?.onSnapshot(makeCleanSnapshot({ seq: 1, asset_id: "VFD-700" }));
      });
      act(() => {
        fieldHandlers?.onSheetAckGranted?.({
          readinessGeneration: cur.readinessGeneration,
          renewalSeq: 1,
          grantedAudioTtlMs: 30_000,
          grantedDisplayTtlMs: 30_000,
          serverLeaseExpiresAtMs: Date.now() + 30_000,
          mediaBoundaryProof: "a".repeat(64),
        });
      });
      await waitFor(() => expect(screen.getByTestId("osm-screen-active")).toBeTruthy());

      // Play wide shot, then replace with close-up v2
      const wide = makeSampleClip({
        mediaId: "clip-wide",
        version: "v1",
        sha256: "1".repeat(64),
        url: "https://media.factorylm.test/clips/wide.mp4",
      });
      const closeupV2 = makeSampleClip({
        mediaId: "clip-closeup",
        version: "v2",
        sha256: "2".repeat(64),
        url: "https://media.factorylm.test/clips/closeup-v2.mp4",
      });

      act(() => {
        room.emit(
          RoomEvent.DataReceived,
          encodeRpc(wide),
          undefined,
          undefined,
          LIVEKIT_CLIP_CONTROL_TOPIC,
        );
      });
      await waitFor(() => expect(screen.getByTestId("osm-clip-video")).toBeTruthy());

      act(() => {
        room.emit(
          RoomEvent.DataReceived,
          encodeRpc(closeupV2),
          undefined,
          undefined,
          LIVEKIT_CLIP_CONTROL_TOPIC,
        );
      });
      await waitFor(() =>
        expect((screen.getByTestId("osm-clip-video") as HTMLVideoElement).getAttribute("src")).toBe(
          closeupV2.url,
        ),
      );

      const video = screen.getByTestId("osm-clip-video") as HTMLVideoElement;
      video.currentTime = 24;

      // Seek targeting earlier wide clip MUST be ignored (no seek toast, currentTime unchanged)
      act(() => {
        room.emit(
          RoomEvent.DataReceived,
          encodeRpc({
            type: "clip.seek_relative",
            deltaMs: -5000,
            mediaId: wide.mediaId,
            version: wide.version,
            sha256: wide.sha256,
          }),
          undefined,
          undefined,
          LIVEKIT_CLIP_CONTROL_TOPIC,
        );
      });
      expect(video.currentTime).toBe(24);
      expect(screen.queryByTestId("osm-clip-seek-toast")).toBeNull();

      // Freeze targeting earlier wide clip OR same mediaId with stale v1 MUST be ignored
      act(() => {
        room.emit(
          RoomEvent.DataReceived,
          encodeRpc({
            type: "clip.freeze_landmark",
            mediaId: wide.mediaId,
            version: wide.version,
            sha256: wide.sha256,
            atMs: 12_000,
            landmarkLabel: "Wrong Wide Landmark",
            assetHandle: "VFD-700",
            modelRevision: "RevB",
          }),
          undefined,
          undefined,
          LIVEKIT_CLIP_CONTROL_TOPIC,
        );
        room.emit(
          RoomEvent.DataReceived,
          encodeRpc({
            type: "clip.freeze_landmark",
            mediaId: closeupV2.mediaId,
            version: "v1",
            sha256: "9".repeat(64),
            atMs: 12_000,
            landmarkLabel: "Stale Version Landmark",
            assetHandle: "VFD-700",
            modelRevision: "RevB",
          }),
          undefined,
          undefined,
          LIVEKIT_CLIP_CONTROL_TOPIC,
        );
      });
      expect(video.currentTime).toBe(24);
      expect(screen.queryByTestId("osm-clip-landmark-callout")).toBeNull();

      // Exact match on active close-up v2 DOES apply seek and freeze
      act(() => {
        room.emit(
          RoomEvent.DataReceived,
          encodeRpc({
            type: "clip.seek_relative",
            deltaMs: -5000,
            mediaId: closeupV2.mediaId,
            version: closeupV2.version,
            sha256: closeupV2.sha256,
          }),
          undefined,
          undefined,
          LIVEKIT_CLIP_CONTROL_TOPIC,
        );
      });
      expect(video.currentTime).toBe(19);
      expect(screen.getByTestId("osm-clip-seek-toast").textContent).toBe("↺ -5s");

      act(() => {
        room.emit(
          RoomEvent.DataReceived,
          encodeRpc({
            type: "clip.freeze_landmark",
            mediaId: closeupV2.mediaId,
            version: closeupV2.version,
            sha256: closeupV2.sha256,
            atMs: 16_000,
            landmarkLabel: "Verified Close-up Landmark",
            assetHandle: "VFD-700",
            modelRevision: "RevB",
          }),
          undefined,
          undefined,
          LIVEKIT_CLIP_CONTROL_TOPIC,
        );
      });
      expect(video.currentTime).toBe(16);
      expect(screen.getByTestId("osm-clip-landmark-callout").textContent).toContain(
        "Verified Close-up Landmark",
      );
    });

    it("Codex R2 F8: binds mobile cache lookup to exact version, sha256, and authoritative tenant/site scope so stale versions or cross-tenant clips can never substitute", async () => {
      const cacheStorage = new InMemoryClipCacheStorage();
      const clipCache = new OfflineClipCache(cacheStorage);
      const now = Date.now();
      const oldV1Uri = "file:///cache/clips/vfd700-old-v1.mp4";
      const otherTenantUri = "file:///cache/clips/other-tenant-v2.mp4";
      cacheStorage.registerFile(oldV1Uri);
      cacheStorage.registerFile(otherTenantUri);

      // Preload cached version A (v1) for our tenant/site
      await clipCache.savePack({
        mediaId: "clip-vfd700-filter-01",
        version: "v1",
        sha256: "1".repeat(64),
        assetId: "VFD-700",
        componentId: "cooling-fan-intake",
        tenantId: SCOPE.tenantId,
        siteId: "site-default",
        localUri: oldV1Uri,
        cachedAtMs: now - 5_000,
        validUntilMs: now + 3_600_000,
      });

      // Preload identical IDs + version B (v2) + sha256 B under a DIFFERENT tenant scope
      await clipCache.savePack({
        mediaId: "clip-vfd700-filter-01",
        version: "v2",
        sha256: "2".repeat(64),
        assetId: "VFD-700",
        componentId: "cooling-fan-intake",
        tenantId: "tenant-other-plant",
        siteId: "site-other",
        localUri: otherTenantUri,
        cachedAtMs: now - 5_000,
        validUntilMs: now + 3_600_000,
      });

      // Cache MUST reject version mismatch, hash mismatch, and cross-tenant/site mismatch
      expect(
        await clipCache.getPlayableClip(
          "clip-vfd700-filter-01",
          "VFD-700",
          "cooling-fan-intake",
          now,
          {
            expectedVersion: "v2",
            expectedSha256: "2".repeat(64),
            expectedTenantId: SCOPE.tenantId,
            expectedSiteId: "site-default",
          },
        ),
      ).toBeNull();

      // Workspace receives approved play packet for version B (v2) with same IDs
      const room = new FakeClipLiveKitRoom();
      let fieldHandlers: FieldSocketHandlers | null = null;
      const client = makeMockClient(
        {
          transport: "livekit",
          token: makeThreePartJwt(),
          identity: SCOPE.userId,
          expiresAtMonoMs: Date.now() + 120_000,
          url: "wss://lk-6673.factorylm.com",
          roomName: "osm_r2_f8_room",
        },
        (h) => {
          fieldHandlers = h;
        },
      );
      const plugin = new FakeServiceManagerVoicePlugin();

      render(
        <ServiceManagerWorkspace
          accountScope={SCOPE}
          voicePlugin={plugin}
          storageBackend={new InMemoryStorageBackend()}
          integratedClient={client}
          liveKitRoomFactory={() => room}
          clipCache={clipCache}
          onClose={() => {}}
        />,
      );

      fireEvent.click(screen.getByTestId("osm-primary-call-btn"));
      await waitFor(() => expect(room.connectedUrl).toBe("wss://lk-6673.factorylm.com"));
      const cur = await plugin.currentCall({ expectedAccountScope: SCOPE });
      act(() => {
        fieldHandlers?.onSnapshot(makeCleanSnapshot({ seq: 1, asset_id: "VFD-700", site: "site-default" }));
      });
      act(() => {
        fieldHandlers?.onSheetAckGranted?.({
          readinessGeneration: cur.readinessGeneration,
          renewalSeq: 1,
          grantedAudioTtlMs: 30_000,
          grantedDisplayTtlMs: 30_000,
          serverLeaseExpiresAtMs: Date.now() + 30_000,
          mediaBoundaryProof: "a".repeat(64),
        });
      });
      await waitFor(() => expect(screen.getByTestId("osm-screen-active")).toBeTruthy());

      // Deliver approved Version B (v2) play packet -> MUST NOT display cached v1 or otherTenantUri!
      const approvedV2 = makeSampleClip({
        mediaId: "clip-vfd700-filter-01",
        version: "v2",
        sha256: "2".repeat(64),
        url: "https://media.factorylm.test/clips/vfd700-filter-v2.mp4",
      });
      act(() => {
        room.emit(
          RoomEvent.DataReceived,
          encodeRpc(approvedV2),
          undefined,
          undefined,
          LIVEKIT_CLIP_CONTROL_TOPIC,
        );
      });

      await waitFor(() => expect(screen.getByTestId("osm-clip-video")).toBeTruthy());
      const video = screen.getByTestId("osm-clip-video") as HTMLVideoElement;
      expect(video.getAttribute("src")).toBe(approvedV2.url);
      expect(video.getAttribute("src")).not.toBe(oldV1Uri);
      expect(video.getAttribute("src")).not.toBe(otherTenantUri);

      // Cross-tenant packet for tenant-other-plant MUST be rejected cleanly
      act(() => {
        room.emit(
          RoomEvent.DataReceived,
          encodeRpc({
            ...approvedV2,
            mediaId: "clip-cross-tenant",
            tenantId: "tenant-other-plant",
            siteId: "site-other",
            url: "https://media.factorylm.test/clips/other-tenant.mp4",
          }),
          undefined,
          undefined,
          LIVEKIT_CLIP_CONTROL_TOPIC,
        );
      });
      expect((screen.getByTestId("osm-clip-video") as HTMLVideoElement).getAttribute("src")).toBe(
        approvedV2.url,
      );
      expect(screen.getByTestId("osm-status-banner").textContent).toContain("scope mismatch");
    });

    it("Codex R2 F7: preserves ordered wide -> closeup playback queue under delayed first cache lookup, advances on completion or Next Shot, and cancels queued shots on Stop", async () => {
      const storage = new InMemoryClipCacheStorage();
      const now = Date.now();
      const wideUri = "file:///cache/clips/wide-shot.mp4";
      const closeupUri = "file:///cache/clips/closeup-shot.mp4";
      storage.registerFile(wideUri);
      storage.registerFile(closeupUri);

      // Base cache populated with both shots, then wrapped with delayed first-shot lookup
      const baseCache = new OfflineClipCache(storage);
      await baseCache.savePack({
        mediaId: "clip-walkthrough-wide",
        version: "v1",
        sha256: "1".repeat(64),
        assetId: "VFD-700",
        componentId: "cooling-fan-intake",
        tenantId: SCOPE.tenantId,
        siteId: "site-default",
        localUri: wideUri,
        cachedAtMs: now - 5_000,
        validUntilMs: now + 3_600_000,
      });
      await baseCache.savePack({
        mediaId: "clip-walkthrough-closeup",
        version: "v1",
        sha256: "2".repeat(64),
        assetId: "VFD-700",
        componentId: "cooling-fan-intake",
        tenantId: SCOPE.tenantId,
        siteId: "site-default",
        localUri: closeupUri,
        cachedAtMs: now - 5_000,
        validUntilMs: now + 3_600_000,
      });

      let releaseWideLookup: (() => void) | null = null;
      const origGetPlayable = baseCache.getPlayableClip.bind(baseCache);
      vi.spyOn(baseCache, "getPlayableClip").mockImplementation(async (...args) => {
        if (args[0] === "clip-walkthrough-wide") {
          await new Promise<void>((resolve) => {
            releaseWideLookup = resolve;
          });
        }
        return origGetPlayable(...args);
      });

      const room = new FakeClipLiveKitRoom();
      let fieldHandlers: FieldSocketHandlers | null = null;
      const client = makeMockClient(
        {
          transport: "livekit",
          token: makeThreePartJwt(),
          identity: SCOPE.userId,
          expiresAtMonoMs: Date.now() + 120_000,
          url: "wss://lk-6673.factorylm.com",
          roomName: "osm_r2_f7_room",
        },
        (h) => {
          fieldHandlers = h;
        },
      );
      const plugin = new FakeServiceManagerVoicePlugin();

      render(
        <ServiceManagerWorkspace
          accountScope={SCOPE}
          voicePlugin={plugin}
          storageBackend={new InMemoryStorageBackend()}
          integratedClient={client}
          liveKitRoomFactory={() => room}
          clipCache={baseCache}
          onClose={() => {}}
        />,
      );

      fireEvent.click(screen.getByTestId("osm-primary-call-btn"));
      await waitFor(() => expect(room.connectedUrl).toBe("wss://lk-6673.factorylm.com"));
      const cur = await plugin.currentCall({ expectedAccountScope: SCOPE });
      act(() => {
        fieldHandlers?.onSnapshot(makeCleanSnapshot({ seq: 1, asset_id: "VFD-700", site: "site-default" }));
      });
      act(() => {
        fieldHandlers?.onSheetAckGranted?.({
          readinessGeneration: cur.readinessGeneration,
          renewalSeq: 1,
          grantedAudioTtlMs: 30_000,
          grantedDisplayTtlMs: 30_000,
          serverLeaseExpiresAtMs: Date.now() + 30_000,
          mediaBoundaryProof: "a".repeat(64),
        });
      });
      await waitFor(() => expect(screen.getByTestId("osm-screen-active")).toBeTruthy());

      const widePacket = makeSampleClip({
        mediaId: "clip-walkthrough-wide",
        version: "v1",
        sha256: "1".repeat(64),
        url: "https://media.factorylm.test/clips/wide-shot.mp4",
        queueMode: "replace",
        sequenceId: "seq-walk-1",
        sequenceIndex: 0,
        sequenceLength: 2,
        shotType: "locate_wide",
      });
      const closeupPacket = makeSampleClip({
        mediaId: "clip-walkthrough-closeup",
        version: "v1",
        sha256: "2".repeat(64),
        url: "https://media.factorylm.test/clips/closeup-shot.mp4",
        queueMode: "enqueue",
        sequenceId: "seq-walk-1",
        sequenceIndex: 1,
        sequenceLength: 2,
        shotType: "locate_closeup",
      });

      // Deliver BOTH play packets back-to-back while wide lookup is delayed!
      act(() => {
        room.emit(
          RoomEvent.DataReceived,
          encodeRpc(widePacket),
          undefined,
          undefined,
          LIVEKIT_CLIP_CONTROL_TOPIC,
        );
        room.emit(
          RoomEvent.DataReceived,
          encodeRpc(closeupPacket),
          undefined,
          undefined,
          LIVEKIT_CLIP_CONTROL_TOPIC,
        );
      });

      // Wait until wide lookup is parked, then release it
      await waitFor(() => expect(releaseWideLookup).not.toBeNull());
      act(() => {
        releaseWideLookup?.();
        releaseWideLookup = null;
      });

      // Wide shot MUST be displayed FIRST (never overwritten by fast closeup lookup!)
      await waitFor(() => {
        const vid = screen.getByTestId("osm-clip-video") as HTMLVideoElement;
        expect(vid.getAttribute("src")).toBe(wideUri);
        expect(vid.autoplay).toBe(true);
      });
      // Next Shot button is present because closeup is queued
      await waitFor(() => expect(screen.getByTestId("osm-clip-btn-next-shot")).toBeTruthy());

      // Completion of wide shot advances to queued closeup shot
      fireEvent.ended(screen.getByTestId("osm-clip-video"));
      await waitFor(() => {
        expect((screen.getByTestId("osm-clip-video") as HTMLVideoElement).getAttribute("src")).toBe(
          closeupUri,
        );
      });
      expect(screen.queryByTestId("osm-clip-btn-next-shot")).toBeNull();

      // Explicit advancement via Next Shot button also advances wide -> closeup
      act(() => {
        room.emit(
          RoomEvent.DataReceived,
          encodeRpc({ ...widePacket, sequenceId: "seq-walk-btn" }),
          undefined,
          undefined,
          LIVEKIT_CLIP_CONTROL_TOPIC,
        );
        room.emit(
          RoomEvent.DataReceived,
          encodeRpc({ ...closeupPacket, sequenceId: "seq-walk-btn" }),
          undefined,
          undefined,
          LIVEKIT_CLIP_CONTROL_TOPIC,
        );
      });
      await waitFor(() => expect(releaseWideLookup).not.toBeNull());
      act(() => {
        releaseWideLookup?.();
        releaseWideLookup = null;
      });
      await waitFor(() => expect(screen.getByTestId("osm-clip-btn-next-shot")).toBeTruthy());
      fireEvent.click(screen.getByTestId("osm-clip-btn-next-shot"));
      await waitFor(() => {
        expect((screen.getByTestId("osm-clip-video") as HTMLVideoElement).getAttribute("src")).toBe(
          closeupUri,
        );
      });

      // Re-deliver wide + closeup, then issue clip.pause (Stop) -> MUST cancel queued closeup!
      act(() => {
        room.emit(
          RoomEvent.DataReceived,
          encodeRpc({ ...widePacket, sequenceId: "seq-walk-2" }),
          undefined,
          undefined,
          LIVEKIT_CLIP_CONTROL_TOPIC,
        );
        room.emit(
          RoomEvent.DataReceived,
          encodeRpc({ ...closeupPacket, sequenceId: "seq-walk-2" }),
          undefined,
          undefined,
          LIVEKIT_CLIP_CONTROL_TOPIC,
        );
      });
      await waitFor(() => expect(releaseWideLookup).not.toBeNull());
      act(() => {
        releaseWideLookup?.();
        releaseWideLookup = null;
      });
      await waitFor(() =>
        expect((screen.getByTestId("osm-clip-video") as HTMLVideoElement).getAttribute("src")).toBe(
          wideUri,
        ),
      );
      await waitFor(() => expect(screen.getByTestId("osm-clip-btn-next-shot")).toBeTruthy());

      // Stop (clip.pause) cancels queued shot
      act(() => {
        room.emit(
          RoomEvent.DataReceived,
          encodeRpc({ type: "clip.pause" }),
          undefined,
          undefined,
          LIVEKIT_CLIP_CONTROL_TOPIC,
        );
      });
      await waitFor(() => expect(screen.queryByTestId("osm-clip-btn-next-shot")).toBeNull());
      // Ending the paused wide shot MUST NOT advance to the canceled closeup!
      fireEvent.ended(screen.getByTestId("osm-clip-video"));
      expect((screen.getByTestId("osm-clip-video") as HTMLVideoElement).getAttribute("src")).toBe(
        wideUri,
      );
    });
  });
});
