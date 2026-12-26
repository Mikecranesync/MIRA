// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, act, within } from "@testing-library/react";
import { Camera } from "@capacitor/camera";
import {
  HttpIntegratedServiceManagerClient,
  normalizeGrant,
  type FieldSocketHandlers,
  type FieldSocketHandle,
  type IntegratedServiceManagerClient,
} from "../integrated-client";
import { InMemoryStorageBackend } from "../local-storage";
import { FakeServiceManagerVoicePlugin } from "../../plugins/service-manager-voice-fake";
import type { AccountScope, VoiceGrant } from "../../plugins/service-manager-voice";
import { createInitialServiceManagerState, type ServiceManagerState } from "../state-machine";
import { DEFAULT_SERVICE_MANAGER_SETTINGS } from "../settings";
import { ServiceManagerWorkspace } from "../ServiceManagerWorkspace";
import {
  LIVEKIT_VISION_INSPECT_TOPIC,
  LIVEKIT_VISION_REQUEST_TOPIC,
  MAX_INSPECT_FRAME_BYTES,
  LiveKitTransport,
  hasJpegExifApp1,
  type LiveKitRemoteAudioTrackLike,
  type LiveKitRoomLike,
  type VisionRequestEvent,
} from "../livekit-transport";
import {
  IN_APP_CAMERA_CONSTRAINTS,
  InAppCameraController,
  captureFrameAsCleanJpeg,
  type MediaDevicesLike,
  type MediaStreamLike,
} from "../in-app-camera";

vi.mock("@capacitor/camera", () => ({
  Camera: {
    getPhoto: vi.fn(),
  },
  CameraResultType: { DataUrl: "dataUrl", Uri: "uri", Base64: "base64" },
  CameraSource: { Camera: "CAMERA", Prompt: "PROMPT", Photos: "PHOTOS" },
}));

const SCOPE: AccountScope = { tenantId: "tenant-lk", userId: "tech-lk-1" };

function buildJpegWithExifBytes(): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8, // SOI
    0xff, 0xe1, 0x00, 0x10, // APP1 length 16
    0x45, 0x78, 0x69, 0x66, 0x00, 0x00, // "Exif\0\0"
    0x47, 0x50, 0x53, 0x2d, 0x4c, 0x41, 0x54, 0x31, // "GPS-LAT1"
    0xff, 0xdb, 0x00, 0x04, 0x00, 0x01, // DQT
    0xff, 0xd9, // EOI
  ]);
}

function buildCleanJpegBytes(): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8, // SOI
    0xff, 0xdb, 0x00, 0x04, 0x00, 0x01, // DQT
    0xff, 0xd9, // EOI
  ]);
}

function bytesToDataUrl(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  return `data:image/jpeg;base64,${btoa(bin)}`;
}

class FakeRemoteAudioTrack implements LiveKitRemoteAudioTrackLike {
  readonly kind = "audio";
  readonly sid: string;
  volume = 1;
  readonly mediaStreamTrack = { enabled: true };
  readonly attachedEl = { muted: false } as unknown as HTMLMediaElement;
  detached = false;

  constructor(sid = "remote-audio-1") {
    this.sid = sid;
  }

  setVolume(volume: number): void {
    this.volume = volume;
  }

  attach(): HTMLMediaElement {
    return this.attachedEl;
  }

  detach(): HTMLMediaElement[] {
    this.detached = true;
    return [this.attachedEl];
  }
}

class FakeLiveKitRoom implements LiveKitRoomLike {
  connectedUrl: string | null = null;
  connectedToken: string | null = null;
  disconnected = false;
  startAudioCalls = 0;
  readonly micCalls: Array<{ enabled: boolean; options?: Record<string, unknown> }> = [];
  readonly camCalls: Array<{ enabled: boolean; options?: Record<string, unknown> }> = [];
  readonly publishedTracks: Array<{ track: unknown; options?: Record<string, unknown> }> = [];
  readonly unpublishedTracks: Array<{ track: unknown; stopOnUnpublish?: boolean }> = [];
  readonly sentBytes: Array<{ bytes: Uint8Array; options?: Record<string, unknown> }> = [];
  readonly publishedData: Array<{ data: Uint8Array; options?: Record<string, unknown> }> = [];
  private readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  readonly remoteParticipants = new Map<
    string,
    { readonly audioTrackPublications: Map<string, { readonly track?: LiveKitRemoteAudioTrackLike }> }
  >();
  useByteStream: boolean;

  constructor(opts?: { useByteStream?: boolean }) {
    this.useByteStream = opts?.useByteStream ?? true;
  }

  readonly localParticipant = {
    setMicrophoneEnabled: async (enabled: boolean, options?: Record<string, unknown>) => {
      this.micCalls.push({ enabled, options });
      return undefined;
    },
    setCameraEnabled: async (enabled: boolean, options?: Record<string, unknown>) => {
      this.camCalls.push({ enabled, options });
      return undefined;
    },
    publishTrack: async (track: unknown, options?: Record<string, unknown>) => {
      this.publishedTracks.push({ track, options });
      return { track };
    },
    unpublishTrack: async (track: unknown, stopOnUnpublish?: boolean) => {
      this.unpublishedTracks.push({ track, stopOnUnpublish });
      return undefined;
    },
    publishData: async (data: Uint8Array, options?: Record<string, unknown>) => {
      this.publishedData.push({ data, options });
    },
    sendBytes: async (bytes: Uint8Array, options?: Record<string, unknown>) => {
      if (!this.useByteStream) {
        throw new Error("sendBytes disabled in test");
      }
      this.sentBytes.push({ bytes, options });
      return { id: "stream-1" };
    },
  };

  async startAudio(): Promise<void> {
    this.startAudioCalls += 1;
  }

  async connect(url: string, token: string): Promise<void> {
    this.connectedUrl = url;
    this.connectedToken = token;
    this.emit("connected");
  }

  async disconnect(): Promise<void> {
    this.disconnected = true;
    this.emit("disconnected");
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

function makeLiveState(jobId: string, screenName: ServiceManagerState["screen"]): ServiceManagerState {
  const base = createInitialServiceManagerState(DEFAULT_SERVICE_MANAGER_SETTINGS);
  return {
    ...base,
    screen: screenName,
    callPhase: "connected",
    audioStatus: "connected",
    sheetStatus: "live",
    proceduralVeilRaised: false,
    attemptId: "att-lk-1",
    sessionId: "sess-lk-1",
    jobId,
    siteId: "site-default",
    assetId: "VFD-402",
    effectiveHold: "NONE",
    leaseState: "none",
    unresolvedCorrectionFence: false,
  };
}

describe("Phase 3 Vertical TDD — Mobile LiveKit WebRTC Room + Selective In-App Camera Vision", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  // -------------------------------------------------------------------------
  // Slice 1: VoiceGrant & integrated-client.ts
  // -------------------------------------------------------------------------
  describe("Slice 1: VoiceGrant & integrated-client.ts LiveKit grant parsing", () => {
    it("parses LiveKit transport, url, and room_name from POST /api/voice/sessions grant", async () => {
      const normalized = normalizeGrant({
        transport: "livekit",
        token: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZWNoLTEifQ.sig",
        identity: "tech-lk-1",
        expires_at: "2026-12-21T10:30:00Z",
        url: "wss://lk-staging.factorylm.com",
        room_name: "osm_att_123",
      });

      expect(normalized).not.toBeNull();
      expect(normalized!.transport).toBe("livekit");
      expect(normalized!.url).toBe("wss://lk-staging.factorylm.com");
      expect(normalized!.roomName).toBe("osm_att_123");
      expect(normalized!.identity).toBe("tech-lk-1");

      const fetchMock: typeof fetch = vi.fn(async (input) => {
        const url = String(input);
        if (url.endsWith("/api/voice/devices/enroll/")) {
          return new Response(JSON.stringify({ enrolled: true }), { status: 200 });
        }
        if (url.endsWith("/api/voice/sessions/")) {
          return new Response(
            JSON.stringify({
              attempt_id: "att_lk_9",
              session_id: "sess_lk_9",
              job_id: "job_lk_9",
              site_id: "site-default",
              asset_id: "VFD-101",
              status: "reserved",
              ws_ticket: "wst_lk_9",
              reserved_micro_usd: 220000,
              grant: {
                transport: "livekit",
                token: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZWNoLTEifQ.sig",
                identity: "tech-lk-1",
                expires_at: "2026-12-21T10:30:00Z",
                url: "wss://lk-staging.factorylm.com",
                room_name: "osm_att_lk_9",
              },
            }),
            { status: 201, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("{}", { status: 404 });
      });

      const client = new HttpIntegratedServiceManagerClient({
        baseUrl: "https://app-staging.factorylm.com",
        accountScope: SCOPE,
        storageBackend: new InMemoryStorageBackend(),
        fetchImpl: fetchMock,
      });

      const sess = await client.createSession({ operationKey: "op-lk-1" });
      expect(sess.grant?.transport).toBe("livekit");
      expect(sess.grant?.url).toBe("wss://lk-staging.factorylm.com");
      expect(sess.grant?.roomName).toBe("osm_att_lk_9");
    });

    it("preserves legacy Twilio grants without transport/url/room_name 100% compatible and rejects invalid transports", () => {
      const legacy = normalizeGrant({
        token: "twilio-jwt",
        identity: "tech-1",
        expires_at: "2026-12-21T10:30:00Z",
      });
      expect(legacy).not.toBeNull();
      expect(legacy!.token).toBe("twilio-jwt");
      expect(legacy!.transport).toBeUndefined();
      expect(legacy!.url).toBeUndefined();
      expect(legacy!.roomName).toBeUndefined();

      const explicitTwilio = normalizeGrant({
        transport: "twilio",
        token: "twilio-jwt-2",
        identity: "tech-2",
      });
      expect(explicitTwilio!.transport).toBe("twilio");

      const bogus = normalizeGrant({
        transport: "unknown_proto",
        token: "tok-3",
        identity: "tech-3",
      });
      expect(bogus!.transport).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // Slice 2: LiveKitTransport
  // -------------------------------------------------------------------------
  describe("Slice 2: LiveKitTransport (offline WebRTC room, selective vision, EXIF guard, playbackGate, backgrounding)", () => {
    it("connects mic with AEC/NS/AGC, keeps video OFF by default, toggles selective rear camera (640x480 @ 10fps), and supports mute + disconnect", async () => {
      const fakeRoom = new FakeLiveKitRoom();
      const transport = new LiveKitTransport({
        roomFactory: () => fakeRoom,
      });

      await transport.connect({
        url: "wss://lk.example.com",
        token: "eyJ.lk.token",
        roomName: "osm_att_1",
      });

      expect(transport.isConnected).toBe(true);
      expect(fakeRoom.connectedUrl).toBe("wss://lk.example.com");
      expect(fakeRoom.connectedToken).toBe("eyJ.lk.token");
      expect(fakeRoom.micCalls).toHaveLength(1);
      expect(fakeRoom.micCalls[0]).toEqual({
        enabled: true,
        options: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      // Zero video tokens burned on connect!
      expect(transport.isLiveVisionEnabled).toBe(false);
      expect(fakeRoom.camCalls).toHaveLength(0);

      // Mute / Unmute mic
      await transport.setMuted(true);
      expect(transport.isMuted).toBe(true);
      expect(fakeRoom.micCalls[1]?.enabled).toBe(false);
      await transport.setMuted(false);
      expect(transport.isMuted).toBe(false);
      expect(fakeRoom.micCalls[2]?.enabled).toBe(true);

      // Toggle selective live vision ON without shared track -> rejects (never opens a 2nd camera!)
      await expect(transport.setLiveVisionEnabled(true)).rejects.toThrow(/LIVEKIT_VIDEO_TRACK_REQUIRED/i);
      expect(fakeRoom.camCalls).toHaveLength(0);

      // Toggle selective live vision ON with single shared rear-camera track -> publishTrack(Camera)
      const sharedTrack = { kind: "video", enabled: true, stop: vi.fn() };
      await transport.setLiveVisionEnabled(true, sharedTrack);
      expect(transport.isLiveVisionEnabled).toBe(true);
      expect(fakeRoom.camCalls).toHaveLength(0);
      expect(fakeRoom.publishedTracks).toHaveLength(1);
      expect(fakeRoom.publishedTracks[0]).toEqual({
        track: sharedTrack,
        options: { source: "camera" },
      });

      // Toggle selective live vision OFF -> unpublishTrack
      await transport.setLiveVisionEnabled(false);
      expect(transport.isLiveVisionEnabled).toBe(false);
      expect(fakeRoom.unpublishedTracks).toHaveLength(1);
      expect(fakeRoom.unpublishedTracks[0].track).toBe(sharedTrack);

      // Clean disconnect
      await transport.disconnect();
      expect(transport.isConnected).toBe(false);
      expect(fakeRoom.disconnected).toBe(true);
    });

    it("enforces EXIF-free JPEG and 2 MiB size cap on sendInspectFrame and publishes on topic mira.vision.inspect", async () => {
      const fakeRoom = new FakeLiveKitRoom();
      const transport = new LiveKitTransport({ roomFactory: () => fakeRoom });
      await transport.connect({
        url: "wss://lk.example.com",
        token: "eyJ.lk.token",
        roomName: "osm_att_2",
      });

      // Rejects JPEG containing EXIF APP1 (0xFF 0xE1 "Exif\0\0")
      const exifJpeg = buildJpegWithExifBytes();
      expect(hasJpegExifApp1(exifJpeg)).toBe(true);
      await expect(transport.sendInspectFrame(exifJpeg)).rejects.toThrow(/EXIF/i);
      expect(fakeRoom.sentBytes).toHaveLength(0);

      // Rejects payloads > 2 MiB
      const oversized = new Uint8Array(MAX_INSPECT_FRAME_BYTES + 10);
      oversized[0] = 0xff;
      oversized[1] = 0xd8;
      await expect(transport.sendInspectFrame(oversized)).rejects.toThrow(/2 MiB|too large/i);

      // Accepts clean EXIF-free JPEG and publishes on topic "mira.vision.inspect"
      const cleanJpeg = buildCleanJpegBytes();
      expect(hasJpegExifApp1(cleanJpeg)).toBe(false);
      const res = await transport.sendInspectFrame(cleanJpeg, {
        filename: "vfd_fault.jpg",
        caption: "F004 fault code",
        jobId: "job-1",
      });
      expect(res.topic).toBe(LIVEKIT_VISION_INSPECT_TOPIC);
      expect(res.bytesSent).toBe(cleanJpeg.byteLength);
      expect(fakeRoom.sentBytes).toHaveLength(1);
      expect(fakeRoom.sentBytes[0].options?.topic).toBe("mira.vision.inspect");
      expect(fakeRoom.sentBytes[0].options?.mimeType).toBe("image/jpeg");
    });

    it("receives agent mira.vision.request data messages and notifies UI callback", async () => {
      const fakeRoom = new FakeLiveKitRoom();
      const requests: VisionRequestEvent[] = [];
      const transport = new LiveKitTransport({
        roomFactory: () => fakeRoom,
        callbacks: {
          onVisionRequest: (req) => requests.push(req),
        },
      });
      await transport.connect({
        url: "wss://lk.example.com",
        token: "eyJ.lk.token",
        roomName: "osm_att_3",
      });

      const payload = new TextEncoder().encode(
        JSON.stringify({ reason: "Please aim at the VFD fault code display" }),
      );
      fakeRoom.emit("dataReceived", payload, undefined, undefined, LIVEKIT_VISION_REQUEST_TOPIC);

      expect(requests).toHaveLength(1);
      expect(requests[0].reason).toBe("Please aim at the VFD fault code display");
    });

    it("honors playbackGate closed/open on existing and newly subscribed remote agent audio tracks", async () => {
      const fakeRoom = new FakeLiveKitRoom();
      const transport = new LiveKitTransport({
        roomFactory: () => fakeRoom,
        initialPlaybackGate: "closed",
      });
      await transport.connect({
        url: "wss://lk.example.com",
        token: "eyJ.lk.token",
        roomName: "osm_att_4",
      });

      // Remote audio track arrives while gate is closed -> muted immediately!
      const remoteTrack = new FakeRemoteAudioTrack("agent-voice-1");
      fakeRoom.emit("trackSubscribed", remoteTrack);
      expect(remoteTrack.volume).toBe(0);
      expect(remoteTrack.mediaStreamTrack.enabled).toBe(false);
      expect(remoteTrack.attachedEl.muted).toBe(true);

      // Gate opens -> remote audio unmutes immediately
      transport.setPlaybackGate("open");
      expect(remoteTrack.volume).toBe(1);
      expect(remoteTrack.mediaStreamTrack.enabled).toBe(true);
      expect(remoteTrack.attachedEl.muted).toBe(false);

      // Gate closes (e.g. safety hold) -> remote audio mutes immediately
      transport.setPlaybackGate("closed");
      expect(remoteTrack.volume).toBe(0);
      expect(remoteTrack.mediaStreamTrack.enabled).toBe(false);
      expect(remoteTrack.attachedEl.muted).toBe(true);
    });

    it("automatically unpublishes video track on app backgrounding while keeping mic alive and never calling setCameraEnabled", async () => {
      const fakeRoom = new FakeLiveKitRoom();
      const transport = new LiveKitTransport({ roomFactory: () => fakeRoom });
      await transport.connect({
        url: "wss://lk.example.com",
        token: "eyJ.lk.token",
        roomName: "osm_att_5",
      });

      const sharedTrack = { kind: "video", enabled: true, stop: vi.fn() };
      await transport.setLiveVisionEnabled(true, sharedTrack);
      expect(fakeRoom.publishedTracks).toHaveLength(1);
      expect(fakeRoom.camCalls).toHaveLength(0);
      const micCountBeforeBg = fakeRoom.micCalls.length;

      // App goes to background -> camera unpublishes, mic stays untouched!
      await transport.handleAppStateChange(false);
      expect(transport.isVideoPausedByBackground).toBe(true);
      expect(transport.isLiveVisionEnabled).toBe(false);
      expect(fakeRoom.unpublishedTracks).toHaveLength(1);
      expect(fakeRoom.unpublishedTracks[0].track).toBe(sharedTrack);
      expect(fakeRoom.micCalls).toHaveLength(micCountBeforeBg);

      // App returns to foreground -> never opens a competing second camera via setCameraEnabled
      await transport.handleAppStateChange(true);
      expect(transport.isVideoPausedByBackground).toBe(false);
      expect(transport.isLiveVisionEnabled).toBe(false);
      expect(fakeRoom.camCalls).toHaveLength(0);
    });
  });

  // -------------------------------------------------------------------------
  // Slice 3: In-App Selective Camera Capture
  // -------------------------------------------------------------------------
  describe("Slice 3: InAppCameraController & captureFrameAsCleanJpeg (1 FPS throttle, EXIF strip, fallback)", () => {
    it("opens rear camera with 640x480 @ max 10fps audio:false, strips EXIF, and enforces 1 FPS max frame throttle", async () => {
      let stopped = false;
      const fakeStream: MediaStreamLike = {
        getTracks: () => [
          {
            kind: "video",
            stop: () => {
              stopped = true;
            },
          },
        ],
      };
      const getUserMedia = vi.fn(async () => fakeStream);
      const mediaDevices: MediaDevicesLike = { getUserMedia };

      let nowMs = 10_000;
      const exifDataUrl = bytesToDataUrl(buildJpegWithExifBytes());
      const controller = new InAppCameraController({
        mediaDevices,
        minIntervalMs: 1000,
        now: () => nowMs,
        canvasEncoder: () => exifDataUrl,
      });

      const stream = await controller.start();
      expect(stream).toBe(fakeStream);
      expect(getUserMedia).toHaveBeenCalledWith(IN_APP_CAMERA_CONSTRAINTS);
      expect(IN_APP_CAMERA_CONSTRAINTS).toEqual({
        video: {
          facingMode: "environment",
          width: { ideal: 640 },
          height: { ideal: 480 },
          frameRate: { ideal: 10, max: 10 },
        },
        audio: false,
      });

      const videoEl = { videoWidth: 640, videoHeight: 480 };
      const frame1 = await controller.captureThrottledFrame(videoEl);
      expect(frame1).not.toBeNull();
      expect(hasJpegExifApp1(frame1!.bytes)).toBe(false);
      expect(frame1!.contentType).toBe("image/jpeg");

      // Within 1000ms -> throttled (returns null, zero duplicate frame spam!)
      nowMs = 10_400;
      const throttled = await controller.captureThrottledFrame(videoEl);
      expect(throttled).toBeNull();

      // At >= 1000ms -> allowed again
      nowMs = 11_000;
      const frame2 = await controller.captureThrottledFrame(videoEl);
      expect(frame2).not.toBeNull();
      expect(hasJpegExifApp1(frame2!.bytes)).toBe(false);

      controller.stop();
      expect(stopped).toBe(true);
    });

    it("falls back to Camera.getPhoto ONLY when getUserMedia is unavailable or denied", async () => {
      const exifDataUrl = bytesToDataUrl(buildJpegWithExifBytes());
      const fallbackCapture = vi.fn(async () => exifDataUrl);

      // Case A: getUserMedia unavailable
      const noMediaCtrl = new InAppCameraController({
        mediaDevices: null,
        fallbackCapture,
      });
      const resA = await noMediaCtrl.captureStillWithFallback();
      expect(resA.source).toBe("fallback_camera");
      expect(fallbackCapture).toHaveBeenCalledTimes(1);
      expect(hasJpegExifApp1(resA.frame.bytes)).toBe(false);

      // Case B: getUserMedia denied -> graceful fallback
      const deniedDevices: MediaDevicesLike = {
        getUserMedia: vi.fn(async () => {
          throw new DOMException("Permission denied", "NotAllowedError");
        }),
      };
      const deniedCtrl = new InAppCameraController({
        mediaDevices: deniedDevices,
        fallbackCapture,
      });
      const resB = await deniedCtrl.captureStillWithFallback();
      expect(resB.source).toBe("fallback_camera");
      expect(fallbackCapture).toHaveBeenCalledTimes(2);
      expect(hasJpegExifApp1(resB.frame.bytes)).toBe(false);

      // Case C: direct captureFrameAsCleanJpeg helper strips EXIF
      const direct = await captureFrameAsCleanJpeg(
        { videoWidth: 640, videoHeight: 480 },
        { canvasEncoder: () => exifDataUrl },
      );
      expect(hasJpegExifApp1(direct.bytes)).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // Slice 4: ServiceManagerWorkspace.tsx LiveKit + Screen 7 Vision Integration
  // -------------------------------------------------------------------------
  describe("Slice 4: ServiceManagerWorkspace LiveKit transport & Screen 7 Live Camera + Tap-to-Inspect wiring", () => {
    function makeMockClient(overrides: Partial<IntegratedServiceManagerClient>): IntegratedServiceManagerClient {
      return {
        baseUrl: "https://app-staging.factorylm.com",
        isLocalFixture: false,
        getSettings: vi.fn(),
        putSettings: vi.fn(),
        createSession: vi.fn(),
        getSession: vi.fn(),
        cancelAttempt: vi.fn(async () => ({ canceled: true })),
        endSession: vi.fn(async () => ({ status: "settled" })),
        issueTicket: vi.fn(async () => ({ wsTicket: "wst-renewed" })),
        listJobs: vi.fn(async () => []),
        getJob: vi.fn(),
        escalateHold: vi.fn(async () => {}),
        submitObservation: vi.fn(async () => {}),
        createReportPreview: vi.fn(),
        releaseReport: vi.fn(async () => {}),
        revokeReport: vi.fn(async () => ({ grantGeneration: 2 })),
        reconcileRecovery: vi.fn(async () => ({ reconciled: true })),
        openFieldSocket: vi.fn((): FieldSocketHandle => ({
          sendSheetAck: () => {},
          requestSnapshot: () => {},
          sendPing: () => {},
          close: () => {},
        })),
        ...overrides,
      };
    }

    it("connects LiveKitTransport when grant.transport === livekit, honors playbackGate + vision request + Tap-to-Inspect + optional ledger upload, and does NOT use LiveKit for Twilio grants", async () => {
      const fakeRoom = new FakeLiveKitRoom();
      const roomFactory = vi.fn(() => fakeRoom);
      let fieldHandlers: FieldSocketHandlers | null = null;
      const uploadedAttachments: Array<Record<string, unknown>> = [];

      const mockClient = makeMockClient({
        createSession: vi.fn(async () => ({
          attemptId: "att-lk-ui-1",
          sessionId: "sess-lk-ui-1",
          jobId: "job-lk-ui-1",
          siteId: "site-default",
          assetId: "VFD-900",
          status: "reserved",
          grant: {
            transport: "livekit" as const,
            token: "eyJ.lk.ui.token",
            identity: SCOPE.userId,
            expiresAtMonoMs: Date.now() + 120_000,
            url: "wss://lk-staging.factorylm.com",
            roomName: "osm_att-lk-ui-1",
          } satisfies VoiceGrant,
          wsTicket: "wst-lk-1",
          reservedMicroUsd: 220_000,
          replay: false,
        })),
        uploadAttachment: vi.fn(async (_jobId, opts) => {
          uploadedAttachments.push(opts as unknown as Record<string, unknown>);
          return {
            attachmentId: "att_lk_img_1",
            jobId: _jobId,
            filename: opts.filename,
            contentType: opts.contentType,
            sizeBytes: 12,
            sha256: "deadbeef1234567890abcdef1234567890abcdef1234567890abcdef12345678",
            isPrivate: true,
          };
        }),
        openFieldSocket: vi.fn((_ticket, handlers): FieldSocketHandle => {
          fieldHandlers = handlers;
          return {
            sendSheetAck: () => {},
            requestSnapshot: () => {},
            sendPing: () => {},
            close: () => {},
          };
        }),
      });

      const fakeStream: MediaStreamLike = {
        getTracks: () => [{ kind: "video", stop: () => {} }],
      };
      const fakeMediaDevices: MediaDevicesLike = {
        getUserMedia: vi.fn(async () => fakeStream),
      };
      const exifDataUrl = bytesToDataUrl(buildJpegWithExifBytes());
      const plugin = new FakeServiceManagerVoicePlugin();

      render(
        <ServiceManagerWorkspace
          accountScope={SCOPE}
          voicePlugin={plugin}
          storageBackend={new InMemoryStorageBackend()}
          integratedClient={mockClient}
          liveKitRoomFactory={roomFactory}
          mediaDevices={fakeMediaDevices}
          inAppCameraEncoder={() => exifDataUrl}
          onClose={() => {}}
        />,
      );

      // Start call -> LiveKit room connects with mic on & camera off
      fireEvent.click(screen.getByTestId("osm-primary-call-btn"));

      await waitFor(() => {
        expect(roomFactory).toHaveBeenCalledTimes(1);
        expect(fakeRoom.connectedUrl).toBe("wss://lk-staging.factorylm.com");
      });
      expect(fakeRoom.camCalls).toHaveLength(0);

      // Remote audio track subscribes while veil/gate is closed -> muted
      const remoteAudio = new FakeRemoteAudioTrack("agent-1");
      act(() => {
        fakeRoom.emit("trackSubscribed", remoteAudio);
      });
      expect(remoteAudio.volume).toBe(0);

      // Clean snapshot + sheet_ack_granted opens playbackGate and lifts veil
      const callState = await plugin.currentCall({ expectedAccountScope: SCOPE });
      const activeReadinessGen = callState.readinessGeneration;
      act(() => {
        fieldHandlers?.onSnapshot({
          v: 1,
          type: "snapshot",
          tenant: SCOPE.tenantId,
          site: "site-default",
          session: "sess-lk-ui-1",
          job: "job-lk-ui-1",
          seq: 1,
          asset_id: "VFD-900",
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
        });
      });

      act(() => {
        fieldHandlers?.onSheetAckGranted?.({
          readinessGeneration: activeReadinessGen,
          renewalSeq: 1,
          grantedAudioTtlMs: 3000,
          grantedDisplayTtlMs: 5000,
          serverLeaseExpiresAtMs: Date.now() + 5000,
          mediaBoundaryProof: "a".repeat(64),
        });
      });

      await waitFor(() => {
        expect(remoteAudio.volume).toBe(1);
      });

      // Mute button propagates to LiveKit room mic
      fireEvent.click(
        within(screen.getByTestId("osm-incall-bar")).getByRole("button", { name: /^Mute$/i }),
      );
      await waitFor(() => {
        expect(fakeRoom.micCalls.some((c) => c.enabled === false)).toBe(true);
      });

      // Agent sends mira.vision.request -> UI surfaces prompt
      act(() => {
        const reqBytes = new TextEncoder().encode(
          JSON.stringify({ reason: "Show the VFD keypad fault display" }),
        );
        fakeRoom.emit("dataReceived", reqBytes, undefined, undefined, LIVEKIT_VISION_REQUEST_TOPIC);
      });

      await waitFor(() => {
        expect(screen.getByTestId("osm-vision-request-banner").textContent).toContain(
          "Show the VFD keypad fault display",
        );
      });

      // Navigate to Screen 7 (Camera)
      fireEvent.click(screen.getAllByRole("button", { name: /^Camera$/i })[0]);
      await waitFor(() => {
        expect(screen.getByTestId("osm-screen-camera")).toBeTruthy();
      });

      // Toggle Live Camera (1 FPS) ON -> publishes single shared rear-camera track (0 setCameraEnabled calls!)
      fireEvent.click(screen.getByTestId("osm-live-vision-toggle"));
      await waitFor(() => {
        expect(fakeRoom.publishedTracks).toHaveLength(1);
      });
      expect(fakeRoom.publishedTracks[0].options).toEqual({ source: "camera" });
      expect(fakeRoom.camCalls).toHaveLength(0);
      expect(fakeMediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
      expect(plugin.voiceConnectInvocations).toBe(0);
      expect(plugin.liveKitConnectInvocations).toBe(1);

      // Opt into saving Tap-to-Inspect to incident ledger + click Tap-to-Inspect
      fireEvent.click(screen.getByTestId("osm-inspect-save-ledger-checkbox"));
      fireEvent.click(screen.getByTestId("osm-tap-to-inspect-btn"));

      await waitFor(() => {
        expect(fakeRoom.sentBytes).toHaveLength(1);
        expect(uploadedAttachments).toHaveLength(1);
      });
      // EXIF-stripped JPEG sent over LiveKit topic "mira.vision.inspect"
      expect(fakeRoom.sentBytes[0].options?.topic).toBe(LIVEKIT_VISION_INSPECT_TOPIC);
      expect(hasJpegExifApp1(fakeRoom.sentBytes[0].bytes)).toBe(false);
      // Primary in-app camera was used — external Camera.getPhoto was NOT called!
      expect(Camera.getPhoto).not.toHaveBeenCalled();

      // End call -> disconnects LiveKit room cleanly
      fireEvent.click(screen.getByRole("button", { name: /^End$/i }));
      await waitFor(() => {
        expect(fakeRoom.disconnected).toBe(true);
      });
    });

    it("does NOT instantiate LiveKit room when grant.transport !== livekit (Twilio backwards-compat)", async () => {
      const roomFactory = vi.fn(() => new FakeLiveKitRoom());
      const mockClient = makeMockClient({
        createSession: vi.fn(async () => ({
          attemptId: "att-tw-1",
          sessionId: "sess-tw-1",
          jobId: "job-tw-1",
          siteId: "site-default",
          assetId: "VFD-100",
          status: "reserved",
          grant: {
            transport: "twilio" as const,
            token: "eyJ.twilio.token",
            identity: SCOPE.userId,
            expiresAtMonoMs: Date.now() + 120_000,
          },
          wsTicket: null,
          reservedMicroUsd: 1_067_000,
          replay: false,
        })),
      });

      render(
        <ServiceManagerWorkspace
          accountScope={SCOPE}
          voicePlugin={new FakeServiceManagerVoicePlugin()}
          storageBackend={new InMemoryStorageBackend()}
          integratedClient={mockClient}
          liveKitRoomFactory={roomFactory}
          onClose={() => {}}
        />,
      );

      fireEvent.click(screen.getByTestId("osm-primary-call-btn"));
      await waitFor(() => {
        expect(mockClient.createSession).toHaveBeenCalledTimes(1);
      });
      expect(roomFactory).not.toHaveBeenCalled();
    });

    it("uses in-app camera as primary capture path on Screen 7 when getUserMedia is available (avoiding Camera.getPhoto)", async () => {
      const fakeStream: MediaStreamLike = {
        getTracks: () => [{ kind: "video", stop: () => {} }],
      };
      const fakeMediaDevices: MediaDevicesLike = {
        getUserMedia: vi.fn(async () => fakeStream),
      };
      const exifDataUrl = bytesToDataUrl(buildJpegWithExifBytes());

      render(
        <ServiceManagerWorkspace
          accountScope={SCOPE}
          voicePlugin={new FakeServiceManagerVoicePlugin()}
          storageBackend={new InMemoryStorageBackend()}
          integratedClient={null}
          initialState={makeLiveState("job-inapp-1", "camera")}
          mediaDevices={fakeMediaDevices}
          inAppCameraEncoder={() => exifDataUrl}
          onClose={() => {}}
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: /Capture Still Photo/i }));

      await waitFor(() => {
        expect(screen.getByTestId("osm-photo-preview-img")).toBeTruthy();
      });
      expect(fakeMediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
      expect(Camera.getPhoto).not.toHaveBeenCalled();
    });

    it("falls back to publishData when room lacks sendBytes, fails closed on invalid URL/token, and immediately mutes remote audio + disables camera on Safety Hazard", async () => {
      // 1. Fail-closed URL / token validation
      const transport = new LiveKitTransport({ roomFactory: () => new FakeLiveKitRoom() });
      await expect(
        transport.connect({ url: "https://not-websocket.example.com", token: "tok" }),
      ).rejects.toThrow(/LIVEKIT_INVALID_URL/i);
      await expect(
        transport.connect({ url: "wss://lk.example.com", token: "   " }),
      ).rejects.toThrow(/LIVEKIT_MISSING_TOKEN/i);

      // 2. publishData fallback when sendBytes is absent
      const dataOnlyRoom = new FakeLiveKitRoom();
      (dataOnlyRoom.localParticipant as { sendBytes?: unknown }).sendBytes = undefined;
      const fallbackTransport = new LiveKitTransport({ roomFactory: () => dataOnlyRoom });
      await fallbackTransport.connect({ url: "wss://lk.example.com", token: "eyJ.tok" });
      const cleanJpeg = buildCleanJpegBytes();
      const sendRes = await fallbackTransport.sendInspectFrame(cleanJpeg);
      expect(sendRes.transportMethod).toBe("data_packet");
      expect(dataOnlyRoom.publishedData).toHaveLength(1);
      expect(dataOnlyRoom.publishedData[0].options).toEqual({
        reliable: true,
        topic: LIVEKIT_VISION_INSPECT_TOPIC,
      });

      // 3. Safety hazard immediately closes LiveKit playbackGate and turns off camera
      const hazardRoom = new FakeLiveKitRoom();
      let handlers: FieldSocketHandlers | null = null;
      const client = makeMockClient({
        createSession: vi.fn(async () => ({
          attemptId: "att-haz-1",
          sessionId: "sess-haz-1",
          jobId: "job-haz-1",
          siteId: "site-default",
          assetId: "VFD-55",
          status: "reserved",
          grant: {
            transport: "livekit" as const,
            token: "eyJ.haz.tok",
            identity: SCOPE.userId,
            expiresAtMonoMs: Date.now() + 120_000,
            url: "wss://lk-staging.factorylm.com",
            roomName: "osm_att-haz-1",
          },
          wsTicket: "wst-haz-1",
          reservedMicroUsd: 220_000,
          replay: false,
        })),
        openFieldSocket: vi.fn((_ticket, h): FieldSocketHandle => {
          handlers = h;
          return {
            sendSheetAck: () => {},
            requestSnapshot: () => {},
            sendPing: () => {},
            close: () => {},
          };
        }),
      });
      const plugin = new FakeServiceManagerVoicePlugin();
      render(
        <ServiceManagerWorkspace
          accountScope={SCOPE}
          voicePlugin={plugin}
          storageBackend={new InMemoryStorageBackend()}
          integratedClient={client}
          liveKitRoomFactory={() => hazardRoom}
          onClose={() => {}}
        />,
      );

      fireEvent.click(screen.getByTestId("osm-primary-call-btn"));
      await waitFor(() => {
        expect(hazardRoom.connectedUrl).toBe("wss://lk-staging.factorylm.com");
      });

      const remoteTrack = new FakeRemoteAudioTrack("agent-haz");
      act(() => {
        hazardRoom.emit("trackSubscribed", remoteTrack);
      });

      const callState = await plugin.currentCall({ expectedAccountScope: SCOPE });
      const gen = callState.readinessGeneration;
      act(() => {
        handlers?.onSnapshot({
          v: 1,
          type: "snapshot",
          tenant: SCOPE.tenantId,
          site: "site-default",
          session: "sess-haz-1",
          job: "job-haz-1",
          seq: 1,
          asset_id: "VFD-55",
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
        });
      });
      act(() => {
        handlers?.onSheetAckGranted?.({
          readinessGeneration: gen,
          renewalSeq: 1,
          grantedAudioTtlMs: 3000,
          grantedDisplayTtlMs: 5000,
          serverLeaseExpiresAtMs: Date.now() + 5000,
          mediaBoundaryProof: "b".repeat(64),
        });
      });

      await waitFor(() => {
        expect(remoteTrack.volume).toBe(1);
      });

      // Trigger local safety hazard -> remote audio mutes immediately & safety hold renders
      fireEvent.click(screen.getByRole("button", { name: /^Hazard$/i }));
      await waitFor(() => {
        expect(remoteTrack.volume).toBe(0);
        expect(screen.getByTestId("osm-screen-safety-hold")).toBeTruthy();
      });
    });
  });
});
