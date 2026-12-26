// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, act } from "@testing-library/react";
import { Camera } from "@capacitor/camera";
import { RoomEvent } from "livekit-client";
import type {
  FieldSocketHandle,
  FieldSocketHandlers,
  IntegratedServiceManagerClient,
} from "../integrated-client";
import { InMemoryStorageBackend } from "../local-storage";
import { FakeServiceManagerVoicePlugin } from "../../plugins/service-manager-voice-fake";
import type { AccountScope, VoiceGrant } from "../../plugins/service-manager-voice";
import {
  createInitialServiceManagerState,
  serviceManagerReducer,
  type FieldSnapshotFrame,
} from "../state-machine";
import { DEFAULT_SERVICE_MANAGER_SETTINGS } from "../settings";
import { ServiceManagerWorkspace } from "../ServiceManagerWorkspace";
import {
  LIVEKIT_VISION_INSPECT_TOPIC,
  LiveKitTransport,
  hasJpegExifApp1,
  type LiveKitRemoteAudioTrackLike,
  type LiveKitRoomLike,
} from "../livekit-transport";
import {
  InAppCameraController,
  isImageDataBlank,
  type MediaDevicesLike,
  type MediaStreamLike,
  type MediaStreamTrackLike,
} from "../in-app-camera";

const appStateListeners: Array<(evt: { isActive: boolean }) => void> = [];

vi.mock("@capacitor/app", () => ({
  App: {
    addListener: vi.fn(async (_event: string, cb: (evt: { isActive: boolean }) => void) => {
      appStateListeners.push(cb);
      return {
        remove: async () => {
          const idx = appStateListeners.indexOf(cb);
          if (idx >= 0) appStateListeners.splice(idx, 1);
        },
      };
    }),
  },
}));

vi.mock("@capacitor/camera", () => ({
  Camera: {
    getPhoto: vi.fn(),
  },
  CameraResultType: { DataUrl: "dataUrl", Uri: "uri", Base64: "base64" },
  CameraSource: { Camera: "CAMERA", Prompt: "PROMPT", Photos: "PHOTOS" },
}));

const SCOPE: AccountScope = { tenantId: "tenant-repair", userId: "tech-repair-1" };

function buildJpegWithExifBytes(): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8,
    0xff, 0xe1, 0x00, 0x10,
    0x45, 0x78, 0x69, 0x66, 0x00, 0x00,
    0x47, 0x50, 0x53, 0x2d, 0x4c, 0x41, 0x54, 0x31,
    0xff, 0xdb, 0x00, 0x04, 0x00, 0x01,
    0xff, 0xd9,
  ]);
}

function bytesToDataUrl(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  return `data:image/jpeg;base64,${btoa(bin)}`;
}

function makeThreePartJwt(): string {
  const header = btoa(JSON.stringify({ alg: "HS256", typ: "JWT" })).replace(/=+$/, "");
  const payload = btoa(JSON.stringify({ iss: "lk-staging", sub: SCOPE.userId })).replace(/=+$/, "");
  return `${header}.${payload}.synthetic_sig`;
}

function makeCleanSnapshot(overrides: Partial<FieldSnapshotFrame> = {}): FieldSnapshotFrame {
  return {
    v: 1,
    type: "snapshot",
    tenant: SCOPE.tenantId,
    site: "site-default",
    session: "sess-rep-1",
    job: "job-rep-1",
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

/**
 * Local Audio Media Fixture that records the EXACT state of the `<audio>` element
 * and `mediaStreamTrack` AT THE INSTANT `track.attach(el)` is called — proving
 * zero pre-gate unmuted audio blip before `sheet_ack` opens the gate.
 */
class InstrumentedRemoteAudioTrack implements LiveKitRemoteAudioTrackLike {
  readonly kind = "audio";
  readonly sid: string;
  volume = 1;
  readonly mediaStreamTrack = { enabled: true };
  attachedEl: HTMLMediaElement | null = null;
  playCalls = 0;
  detachCalls = 0;
  attachSnapshot: {
    elProvided: boolean;
    elMutedAtAttach: boolean;
    elVolumeAtAttach: number;
    elAutoplayAtAttach: boolean;
    elPlaysInlineAtAttach: string | null;
    elConnectedAtAttach: boolean;
    trackEnabledAtAttach: boolean;
    volumeAtAttach: number;
  } | null = null;

  constructor(sid = "agent-audio-1") {
    this.sid = sid;
  }

  setVolume(volume: number): void {
    this.volume = volume;
  }

  attach(element?: HTMLMediaElement): HTMLMediaElement {
    const el = element ?? document.createElement("audio");
    // Instrument play() on this DOM audio element so we can verify play retry on gate open.
    el.play = vi.fn(() => {
      this.playCalls += 1;
      return Promise.resolve();
    });
    this.attachSnapshot = {
      elProvided: Boolean(element),
      elMutedAtAttach: el.muted,
      elVolumeAtAttach: el.volume,
      elAutoplayAtAttach: el.autoplay,
      elPlaysInlineAtAttach: el.getAttribute("playsinline"),
      elConnectedAtAttach: el.isConnected,
      trackEnabledAtAttach: this.mediaStreamTrack.enabled,
      volumeAtAttach: this.volume,
    };
    this.attachedEl = el;
    return el;
  }

  detach(): HTMLMediaElement[] {
    this.detachCalls += 1;
    return this.attachedEl ? [this.attachedEl] : [];
  }
}

class LocalFixtureLiveKitRoom implements LiveKitRoomLike {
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
      this.sentBytes.push({ bytes, options });
      return { id: "stream-rep" };
    },
  };

  async startAudio(): Promise<void> {
    this.startAudioCalls += 1;
  }

  async connect(url: string, token: string): Promise<void> {
    this.connectedUrl = url;
    this.connectedToken = token;
    this.emit(RoomEvent.Connected);
  }

  async disconnect(): Promise<void> {
    this.disconnected = true;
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
): {
  client: IntegratedServiceManagerClient;
  requestSnapshotCalls: number[];
} {
  const requestSnapshotCalls: number[] = [];
  const client: IntegratedServiceManagerClient = {
    baseUrl: "https://app-staging.factorylm.com",
    isLocalFixture: false,
    getSettings: vi.fn(),
    putSettings: vi.fn(),
    createSession: vi.fn(async () => ({
      attemptId: "att-rep-1",
      sessionId: "sess-rep-1",
      jobId: "job-rep-1",
      siteId: "site-default",
      assetId: "VFD-700",
      status: "reserved" as const,
      grant,
      wsTicket: "wst-rep-1",
      reservedMicroUsd: 220_000,
      replay: false,
    })),
    getSession: vi.fn(),
    cancelAttempt: vi.fn(async () => ({ canceled: true })),
    endSession: vi.fn(async () => ({ status: "settled" as const })),
    issueTicket: vi.fn(async () => ({ wsTicket: "wst-rep-renewed" })),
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
        requestSnapshot: () => {
          requestSnapshotCalls.push(Date.now());
        },
        sendPing: () => {},
        close: () => {},
      };
    }),
  };
  return { client, requestSnapshotCalls };
}

describe("PR #6617 Blocker Repairs — Transport Selection, Fail-Closed Audio Gate & Single Camera Owner ($0 Offline)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    appStateListeners.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    // Clean up any hidden audio container left in document.body
    document.querySelectorAll("[data-osm-livekit-audio-container]").forEach((el) => el.remove());
  });

  // ---------------------------------------------------------------------------
  // 1. Local Audio Media Fixture: Zero Pre-Gate Blip + Mid-Playback Interruption
  // ---------------------------------------------------------------------------
  describe("Blocker 2: Local Audio Media Fixture — Gate Closed From First Attachment & Fail-Closed Interruption", () => {
    it("attaches remote audio to a pre-muted hidden DOM <audio> BEFORE attach() completes (zero blip), retries play() on open, and silences on Reconnecting/Reconnected", async () => {
      const room = new LocalFixtureLiveKitRoom();
      const onReconnecting = vi.fn();
      const onReconnected = vi.fn();
      const transport = new LiveKitTransport({
        roomFactory: () => room,
        initialPlaybackGate: "closed",
        callbacks: { onReconnecting, onReconnected },
      });

      await transport.connect({
        url: "wss://lk-staging.factorylm.com",
        token: makeThreePartJwt(),
        roomName: "osm_att_zero_blip",
      });
      expect(room.startAudioCalls).toBe(1);

      // Subscribe remote audio BEFORE gate opens -> ZERO pre-gate blip!
      const track1 = new InstrumentedRemoteAudioTrack("agent-voice-1");
      room.emit(RoomEvent.TrackSubscribed, track1);

      expect(track1.attachSnapshot).not.toBeNull();
      expect(track1.attachSnapshot!.elProvided).toBe(true);
      expect(track1.attachSnapshot!.elMutedAtAttach).toBe(true);
      expect(track1.attachSnapshot!.elVolumeAtAttach).toBe(0);
      expect(track1.attachSnapshot!.elAutoplayAtAttach).toBe(true);
      expect(track1.attachSnapshot!.elPlaysInlineAtAttach).toBe("true");
      expect(track1.attachSnapshot!.elConnectedAtAttach).toBe(true);
      expect(track1.attachSnapshot!.trackEnabledAtAttach).toBe(false);
      expect(track1.attachSnapshot!.volumeAtAttach).toBe(0);

      // Open gate -> unmutes, enables MediaStreamTrack, sets volume=1, retries play()
      transport.setPlaybackGate("open");
      expect(track1.attachedEl!.muted).toBe(false);
      expect(track1.attachedEl!.volume).toBe(1);
      expect(track1.mediaStreamTrack.enabled).toBe(true);
      expect(track1.volume).toBe(1);
      expect(track1.playCalls).toBe(1);

      // Reconnecting -> immediately silences already-playing audio
      room.emit(RoomEvent.Reconnecting);
      expect(onReconnecting).toHaveBeenCalledTimes(1);
      expect(transport.playbackGate).toBe("closed");
      expect(track1.attachedEl!.muted).toBe(true);
      expect(track1.attachedEl!.volume).toBe(0);
      expect(track1.mediaStreamTrack.enabled).toBe(false);
      expect(track1.volume).toBe(0);

      // Reconnected -> MUST stay closed until fresh sheet_ack explicitly re-opens it
      room.emit(RoomEvent.Reconnected);
      expect(onReconnected).toHaveBeenCalledTimes(1);
      expect(transport.playbackGate).toBe("closed");
      expect(track1.attachedEl!.muted).toBe(true);
      expect(track1.mediaStreamTrack.enabled).toBe(false);

      // Newly subscribed remote track arriving while closed stays muted from instant 0
      const track2 = new InstrumentedRemoteAudioTrack("agent-voice-2");
      room.emit(RoomEvent.TrackSubscribed, track2);
      expect(track2.attachSnapshot!.elMutedAtAttach).toBe(true);
      expect(track2.attachSnapshot!.elVolumeAtAttach).toBe(0);
      expect(track2.attachSnapshot!.trackEnabledAtAttach).toBe(false);

      // Disconnect cleans up DOM elements & hidden container
      await transport.disconnect();
      expect(track1.detachCalls).toBe(1);
      expect(track2.detachCalls).toBe(1);
      expect(document.querySelector("[data-osm-livekit-audio-container]")).toBeNull();
    });

    it("mid-playback: (a) safety hold, (b) /integrated/field WS drop, (c) 3s grantedAudioTtlMs expiry, (d) LiveKit reconnect, and native suppression each immediately silence playing audio and block newly subscribed tracks", async () => {
      const room = new LocalFixtureLiveKitRoom();
      let fieldHandlers: FieldSocketHandlers | null = null;
      const { client, requestSnapshotCalls } = makeMockClient(
        {
          transport: "livekit",
          token: makeThreePartJwt(),
          identity: SCOPE.userId,
          expiresAtMonoMs: Date.now() + 120_000,
          url: "wss://lk-staging.factorylm.com",
          roomName: "osm_att_gate_matrix",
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
          onClose={() => {}}
        />,
      );

      // Start call -> connect LiveKit + native (0 Twilio calls!)
      fireEvent.click(screen.getByTestId("osm-primary-call-btn"));
      await waitFor(() => {
        expect(room.connectedUrl).toBe("wss://lk-staging.factorylm.com");
      });
      expect(plugin.voiceConnectInvocations).toBe(0);
      expect(plugin.liveKitConnectInvocations).toBe(1);
      expect(plugin.callServiceStartCount).toBe(1);

      // Remote audio attaches before sheet_ack -> pre-muted with zero blip
      const track1 = new InstrumentedRemoteAudioTrack("agent-main");
      act(() => {
        room.emit(RoomEvent.TrackSubscribed, track1);
      });
      expect(track1.attachSnapshot!.elMutedAtAttach).toBe(true);
      expect(track1.attachSnapshot!.elVolumeAtAttach).toBe(0);
      expect(track1.attachSnapshot!.trackEnabledAtAttach).toBe(false);

      // Helper to deliver a fresh clean snapshot + sheet_ack_granted
      let nextSeq = 1;
      let nextRenewal = 1;
      const grantCleanAck = async (audioTtlMs = 3000) => {
        const curCall = await plugin.currentCall({ expectedAccountScope: SCOPE });
        const gen = curCall.readinessGeneration;
        const seq = nextSeq++;
        const renewalSeq = nextRenewal++;
        act(() => {
          fieldHandlers?.onSnapshot(makeCleanSnapshot({ seq }));
        });
        act(() => {
          fieldHandlers?.onSheetAckGranted?.({
            readinessGeneration: gen,
            renewalSeq,
            grantedAudioTtlMs: audioTtlMs,
            grantedDisplayTtlMs: Math.max(audioTtlMs, 5000),
            serverLeaseExpiresAtMs: Date.now() + 5000,
            mediaBoundaryProof: "f".repeat(64),
          });
        });
        await waitFor(() => {
          expect(track1.attachedEl!.muted).toBe(false);
          expect(track1.attachedEl!.volume).toBe(1);
          expect(track1.mediaStreamTrack.enabled).toBe(true);
        });
      };

      // Open gate initially via clean sheet_ack
      await grantCleanAck(3000);

      // (d) LiveKit Reconnecting -> Reconnected: silences immediately and stays closed after Reconnected
      act(() => {
        room.emit(RoomEvent.Reconnecting);
      });
      expect(track1.attachedEl!.muted).toBe(true);
      expect(track1.attachedEl!.volume).toBe(0);
      expect(track1.mediaStreamTrack.enabled).toBe(false);

      act(() => {
        room.emit(RoomEvent.Reconnected);
      });
      // Still silenced after Reconnected until fresh snapshot + sheet_ack!
      expect(track1.attachedEl!.muted).toBe(true);
      expect(track1.mediaStreamTrack.enabled).toBe(false);
      expect(requestSnapshotCalls.length).toBeGreaterThanOrEqual(1);

      // New track arriving while waiting for fresh post-reconnect sheet_ack stays muted!
      const trackAfterReconnect = new InstrumentedRemoteAudioTrack("agent-post-reconn");
      act(() => {
        room.emit(RoomEvent.TrackSubscribed, trackAfterReconnect);
      });
      expect(trackAfterReconnect.attachSnapshot!.elMutedAtAttach).toBe(true);
      expect(trackAfterReconnect.mediaStreamTrack.enabled).toBe(false);

      // Fresh snapshot + sheet_ack re-opens gate
      await grantCleanAck(3000);
      expect(trackAfterReconnect.attachedEl!.muted).toBe(false);

      // Native headset_lost_media_suspended immediately silences audio
      act(() => {
        plugin.simulateHeadsetLoss();
      });
      expect(track1.attachedEl!.muted).toBe(true);
      expect(track1.attachedEl!.volume).toBe(0);
      expect(track1.mediaStreamTrack.enabled).toBe(false);

      // Re-open with fresh clean ack (short 80ms TTL for deterministic client-side TTL watchdog proof)
      await grantCleanAck(80);
      expect(track1.attachedEl!.muted).toBe(false);

      // (c) Client-side grantedAudioTtlMs watchdog expiry automatically silences audio!
      await waitFor(
        () => {
          expect(track1.attachedEl!.muted).toBe(true);
          expect(track1.attachedEl!.volume).toBe(0);
          expect(track1.mediaStreamTrack.enabled).toBe(false);
        },
        { timeout: 1000 },
      );

      // Re-open with 3000ms TTL, then simulate (b) /integrated/field WebSocket disconnect
      await grantCleanAck(3000);
      expect(track1.attachedEl!.muted).toBe(false);

      act(() => {
        fieldHandlers?.onClose?.(1006, "network_drop");
      });
      expect(track1.attachedEl!.muted).toBe(true);
      expect(track1.attachedEl!.volume).toBe(0);
      expect(track1.mediaStreamTrack.enabled).toBe(false);

      // Newly subscribed track while WS is dropped MUST stay muted!
      const trackDuringWsDrop = new InstrumentedRemoteAudioTrack("agent-ws-drop");
      act(() => {
        room.emit(RoomEvent.TrackSubscribed, trackDuringWsDrop);
      });
      expect(trackDuringWsDrop.attachSnapshot!.elMutedAtAttach).toBe(true);
      expect(trackDuringWsDrop.attachedEl!.muted).toBe(true);
      expect(trackDuringWsDrop.mediaStreamTrack.enabled).toBe(false);

      // Reconnect WS via fresh ticket isn't needed for (a) safety hold: test remote hold directly
      // on a fresh session to also verify (a) safety hold interrupts playing audio & blocks new track!
      cleanup();

      const holdRoom = new LocalFixtureLiveKitRoom();
      let holdHandlers: FieldSocketHandlers | null = null;
      const { client: holdClient } = makeMockClient(
        {
          transport: "livekit",
          token: makeThreePartJwt(),
          identity: SCOPE.userId,
          expiresAtMonoMs: Date.now() + 120_000,
          url: "wss://lk-staging.factorylm.com",
          roomName: "osm_att_hold_check",
        },
        (h) => {
          holdHandlers = h;
        },
      );
      const holdPlugin = new FakeServiceManagerVoicePlugin();
      render(
        <ServiceManagerWorkspace
          accountScope={SCOPE}
          voicePlugin={holdPlugin}
          storageBackend={new InMemoryStorageBackend()}
          integratedClient={holdClient}
          liveKitRoomFactory={() => holdRoom}
          onClose={() => {}}
        />,
      );

      fireEvent.click(screen.getByTestId("osm-primary-call-btn"));
      await waitFor(() => {
        expect(holdRoom.connectedUrl).toBe("wss://lk-staging.factorylm.com");
      });
      const holdTrack1 = new InstrumentedRemoteAudioTrack("agent-hold-1");
      act(() => {
        holdRoom.emit(RoomEvent.TrackSubscribed, holdTrack1);
      });

      const cur = await holdPlugin.currentCall({ expectedAccountScope: SCOPE });
      act(() => {
        holdHandlers?.onSnapshot(makeCleanSnapshot({ seq: 5 }));
      });
      act(() => {
        holdHandlers?.onSheetAckGranted?.({
          readinessGeneration: cur.readinessGeneration,
          renewalSeq: 1,
          grantedAudioTtlMs: 3000,
          grantedDisplayTtlMs: 5000,
          serverLeaseExpiresAtMs: Date.now() + 5000,
          mediaBoundaryProof: "c".repeat(64),
        });
      });
      await waitFor(() => {
        expect(holdTrack1.attachedEl!.muted).toBe(false);
      });

      // (a) Remote safety hold with duplicate seq (M3!) and job_hold="NONE" / effective_hold="HAZARD_TERMINAL"
      act(() => {
        holdHandlers?.onSnapshot(
          makeCleanSnapshot({
            seq: 5, // duplicate seq!
            job_hold: "NONE",
            latched_external_hold: "HAZARD_TERMINAL",
            effective_hold: "HAZARD_TERMINAL",
            external_latch_version: 2,
          }),
        );
      });

      await waitFor(() => {
        expect(screen.getByTestId("osm-screen-safety-hold")).toBeTruthy();
      });
      expect(holdTrack1.attachedEl!.muted).toBe(true);
      expect(holdTrack1.attachedEl!.volume).toBe(0);
      expect(holdTrack1.mediaStreamTrack.enabled).toBe(false);

      // New track arriving while held MUST remain silenced
      const holdTrack2 = new InstrumentedRemoteAudioTrack("agent-hold-2");
      act(() => {
        holdRoom.emit(RoomEvent.TrackSubscribed, holdTrack2);
      });
      expect(holdTrack2.attachSnapshot!.elMutedAtAttach).toBe(true);
      expect(holdTrack2.attachedEl!.muted).toBe(true);
      expect(holdTrack2.mediaStreamTrack.enabled).toBe(false);
    });

    it("M3 reducer check: APPLY_FIELD_FRAME never drops duplicate-seq blocking effective_hold even when job_hold is NONE", () => {
      let st = createInitialServiceManagerState(DEFAULT_SERVICE_MANAGER_SETTINGS);
      st = serviceManagerReducer(st, {
        type: "APPLY_FIELD_FRAME",
        frame: makeCleanSnapshot({ seq: 10, job_hold: "NONE", effective_hold: "NONE" }),
      });
      expect(st.effectiveHold).toBe("NONE");
      expect(st.lastAppliedSeq).toBe(10);

      // Same seq=10 with effective_hold=SAFETY_CHECK_UNRESOLVED (and job_hold=NONE) MUST apply!
      st = serviceManagerReducer(st, {
        type: "APPLY_FIELD_FRAME",
        frame: makeCleanSnapshot({
          seq: 10,
          job_hold: "NONE",
          latched_external_hold: "SAFETY_CHECK_UNRESOLVED",
          effective_hold: "SAFETY_CHECK_UNRESOLVED",
          external_latch_version: 3,
        }),
      });
      expect(st.effectiveHold).toBe("SAFETY_CHECK_UNRESOLVED");
      expect(st.screen).toBe("safety_hold");
      expect(st.proceduralVeilRaised).toBe(true);
    });

    it("full supervisor-stop -> reconnect -> external-latch clear WITHOUT sheet_ack -> explicit sheet_ack resume keeps <audio> muted until explicit sheet_ack_granted", async () => {
      const room = new LocalFixtureLiveKitRoom();
      let fieldHandlers: FieldSocketHandlers | null = null;
      const sentAcks: Array<Record<string, unknown>> = [];
      const { client, requestSnapshotCalls } = makeMockClient(
        {
          transport: "livekit",
          token: makeThreePartJwt(),
          identity: SCOPE.userId,
          expiresAtMonoMs: Date.now() + 120_000,
          url: "wss://lk-staging.factorylm.com",
          roomName: "osm_att_supervisor_stop_lifecycle",
        },
        (h) => {
          fieldHandlers = h;
        },
      );
      const origOpenFieldSocket = client.openFieldSocket;
      client.openFieldSocket = vi.fn((ticket, handlers) => {
        const baseHandle = origOpenFieldSocket(ticket, handlers);
        return {
          ...baseHandle,
          sendSheetAck: (ack: Parameters<FieldSocketHandle["sendSheetAck"]>[0]) => {
            sentAcks.push(ack as unknown as Record<string, unknown>);
          },
        };
      });

      const plugin = new FakeServiceManagerVoicePlugin();

      render(
        <ServiceManagerWorkspace
          accountScope={SCOPE}
          voicePlugin={plugin}
          storageBackend={new InMemoryStorageBackend()}
          integratedClient={client}
          liveKitRoomFactory={() => room}
          onClose={() => {}}
        />,
      );

      // 1. Connect LiveKit call & attach initial remote audio track (pre-muted)
      fireEvent.click(screen.getByTestId("osm-primary-call-btn"));
      await waitFor(() => {
        expect(room.connectedUrl).toBe("wss://lk-staging.factorylm.com");
      });

      const track1 = new InstrumentedRemoteAudioTrack("agent-sup-stop-1");
      act(() => {
        room.emit(RoomEvent.TrackSubscribed, track1);
      });
      expect(track1.attachedEl!.muted).toBe(true);
      expect(track1.attachedEl!.volume).toBe(0);
      expect(track1.mediaStreamTrack.enabled).toBe(false);

      // Open gate initially via clean snapshot + explicit sheet_ack_granted
      const callBeforeStop = await plugin.currentCall({ expectedAccountScope: SCOPE });
      const genBeforeStop = callBeforeStop.readinessGeneration;
      act(() => {
        fieldHandlers?.onSnapshot(makeCleanSnapshot({ seq: 1, external_latch_version: 1 }));
      });
      act(() => {
        fieldHandlers?.onSheetAckGranted?.({
          readinessGeneration: genBeforeStop,
          renewalSeq: 1,
          grantedAudioTtlMs: 30_000,
          grantedDisplayTtlMs: 30_000,
          serverLeaseExpiresAtMs: Date.now() + 30_000,
          mediaBoundaryProof: "e".repeat(64),
        });
      });
      await waitFor(() => {
        expect(track1.attachedEl!.muted).toBe(false);
        expect(track1.attachedEl!.volume).toBe(1);
        expect(track1.mediaStreamTrack.enabled).toBe(true);
      });
      expect(plugin.isPlaybackGateOpen()).toBe(true);

      // 2. Supervisor Stop (external latch HAZARD_TERMINAL) -> immediate mute + safety hold screen
      act(() => {
        fieldHandlers?.onSnapshot(
          makeCleanSnapshot({
            seq: 2,
            job_hold: "NONE",
            latched_external_hold: "HAZARD_TERMINAL",
            effective_hold: "HAZARD_TERMINAL",
            external_latch_version: 2,
            safety_version: 2,
          }),
        );
      });
      await waitFor(() => {
        expect(screen.getByTestId("osm-screen-safety-hold")).toBeTruthy();
        expect(plugin.isPlaybackGateOpen()).toBe(false);
      });
      expect(track1.attachedEl!.muted).toBe(true);
      expect(track1.attachedEl!.volume).toBe(0);
      expect(track1.mediaStreamTrack.enabled).toBe(false);

      // 3. Reconnect while under Supervisor Stop -> audio stays muted across Reconnecting & Reconnected
      act(() => {
        room.emit(RoomEvent.Reconnecting);
      });
      expect(track1.attachedEl!.muted).toBe(true);
      expect(track1.attachedEl!.volume).toBe(0);
      expect(track1.mediaStreamTrack.enabled).toBe(false);

      act(() => {
        room.emit(RoomEvent.Reconnected);
      });
      expect(requestSnapshotCalls.length).toBeGreaterThanOrEqual(1);
      expect(track1.attachedEl!.muted).toBe(true);
      expect(track1.attachedEl!.volume).toBe(0);
      expect(track1.mediaStreamTrack.enabled).toBe(false);

      // Post-reconnect newly subscribed remote audio track MUST also stay strictly muted
      const track2 = new InstrumentedRemoteAudioTrack("agent-sup-stop-2");
      act(() => {
        room.emit(RoomEvent.TrackSubscribed, track2);
      });
      expect(track2.attachSnapshot!.elMutedAtAttach).toBe(true);
      expect(track2.attachSnapshot!.elVolumeAtAttach).toBe(0);
      expect(track2.attachSnapshot!.trackEnabledAtAttach).toBe(false);
      expect(track2.attachedEl!.muted).toBe(true);
      expect(track2.attachedEl!.volume).toBe(0);
      expect(track2.mediaStreamTrack.enabled).toBe(false);

      // 4. Supervisor clears external latch WITHOUT sheet_ack_granted -> MUST remain muted!
      act(() => {
        fieldHandlers?.onSnapshot(
          makeCleanSnapshot({
            seq: 3,
            job_hold: "NONE",
            latched_external_hold: "NONE",
            effective_hold: "NONE",
            external_latch_version: 3,
            safety_version: 2,
          }),
        );
      });

      // Even a stale pre-stop sheet_ack_granted MUST NOT open audio!
      act(() => {
        fieldHandlers?.onSheetAckGranted?.({
          readinessGeneration: genBeforeStop,
          renewalSeq: 2,
          grantedAudioTtlMs: 30_000,
          grantedDisplayTtlMs: 30_000,
          serverLeaseExpiresAtMs: Date.now() + 30_000,
          mediaBoundaryProof: "f".repeat(64),
        });
      });

      // Flush microtasks/rAF to prove neither cleared snapshot nor stale ack opens the gate
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(sentAcks.some((a) => a.external_latch_version === 3)).toBe(true);
      expect(plugin.isPlaybackGateOpen()).toBe(false);
      expect(plugin.isVeilRaised()).toBe(true);
      expect(track1.attachedEl!.muted).toBe(true);
      expect(track1.attachedEl!.volume).toBe(0);
      expect(track1.mediaStreamTrack.enabled).toBe(false);
      expect(track2.attachedEl!.muted).toBe(true);
      expect(track2.attachedEl!.volume).toBe(0);
      expect(track2.mediaStreamTrack.enabled).toBe(false);

      // 5. Explicit fresh sheet_ack_granted with post-stop/post-reconnect readinessGeneration -> opens <audio>!
      const callAfterClear = await plugin.currentCall({ expectedAccountScope: SCOPE });
      expect(callAfterClear.readinessGeneration).toBeGreaterThan(genBeforeStop);
      act(() => {
        fieldHandlers?.onSheetAckGranted?.({
          readinessGeneration: callAfterClear.readinessGeneration,
          renewalSeq: 3,
          grantedAudioTtlMs: 30_000,
          grantedDisplayTtlMs: 30_000,
          serverLeaseExpiresAtMs: Date.now() + 30_000,
          mediaBoundaryProof: "a".repeat(64),
        });
      });

      await waitFor(() => {
        expect(track1.attachedEl!.muted).toBe(false);
        expect(track1.attachedEl!.volume).toBe(1);
        expect(track1.mediaStreamTrack.enabled).toBe(true);
        expect(track2.attachedEl!.muted).toBe(false);
        expect(track2.attachedEl!.volume).toBe(1);
        expect(track2.mediaStreamTrack.enabled).toBe(true);
        expect(plugin.isVeilRaised()).toBe(false);
      });
      expect(plugin.isPlaybackGateOpen()).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: /^Field Sheet$/i }));
      await waitFor(() => {
        expect(screen.getByTestId("osm-screen-field-sheet")).toBeTruthy();
      });
    });
  });

  // ---------------------------------------------------------------------------
  // 2. Mobile Transport Selection
  // ---------------------------------------------------------------------------
  describe("Blocker 1: Mobile Transport Selection — Zero Twilio Calls for LiveKit While Retaining FGS / Route / Veil / Gate", () => {
    it("accepts both real 3-part HS256 JWT and offline mira_lk_grant_v1.* LiveKit grants with 0 Twilio invocations, retaining FGS, audio routing, veil, gate, and teardown", async () => {
      const plugin = new FakeServiceManagerVoicePlugin();
      const { accountGeneration } = await plugin.currentAccountGeneration();

      // 1. Offline synthetic LiveKit grant (allowed in test fake / stagingDebug)
      const res1 = await plugin.connect({
        operationKey: "op-lk-offline-1",
        accountScope: SCOPE,
        expectedAccountGeneration: accountGeneration,
        attempt: {
          attemptId: "att-lk-off-1",
          sessionId: "sess-lk-off-1",
          jobId: "job-lk-off-1",
          siteId: "site-1",
          assetId: "asset-1",
        },
        grant: {
          transport: "livekit",
          token: "mira_lk_grant_v1.staging_offline_payload",
          identity: SCOPE.userId,
          expiresAtMonoMs: Date.now() + 60_000,
          url: "wss://lk-staging.factorylm.com",
          roomName: "osm_att_off_1",
        },
      });
      expect(res1.state).toBe("connected");
      expect(plugin.voiceConnectInvocations).toBe(0);
      expect(plugin.liveKitConnectInvocations).toBe(1);
      expect(plugin.callServiceStartCount).toBe(1);
      expect(plugin.isPlaybackGateOpen()).toBe(false);
      expect(plugin.isVeilRaised()).toBe(true);

      // Hardware audio route works on LiveKit call
      const ep = await plugin.requestEndpoint({
        expectedAccountScope: SCOPE,
        expectedAttemptId: "att-lk-off-1",
        endpoint: "speaker",
      });
      expect(ep.endpoint).toBe("speaker");

      // End call stops FGS cleanly with 0 Twilio invocations
      await plugin.end({ expectedAccountScope: SCOPE, expectedAttemptId: "att-lk-off-1" });
      expect(plugin.callServiceStopCount).toBe(1);
      expect(plugin.voiceConnectInvocations).toBe(0);

      // 2. Real 3-part HS256 JWT LiveKit grant
      const res2 = await plugin.connect({
        operationKey: "op-lk-jwt-2",
        accountScope: SCOPE,
        expectedAccountGeneration: accountGeneration,
        attempt: {
          attemptId: "att-lk-jwt-2",
          sessionId: "sess-lk-jwt-2",
          jobId: "job-lk-jwt-2",
          siteId: "site-1",
          assetId: "asset-1",
        },
        grant: {
          transport: "livekit",
          token: makeThreePartJwt(),
          identity: SCOPE.userId,
          expiresAtMonoMs: Date.now() + 60_000,
          url: "wss://lk-staging.factorylm.com",
          roomName: "osm_att_jwt_2",
        },
      });
      expect(res2.state).toBe("connected");
      expect(plugin.voiceConnectInvocations).toBe(0);
      expect(plugin.liveKitConnectInvocations).toBe(2);
      expect(plugin.callServiceStartCount).toBe(2);

      // 3. Release mode simulation rejects mira_lk_grant_v1.* cleanly with OFFLINE_SYNTHETIC_GRANT
      const releasePlugin = new FakeServiceManagerVoicePlugin({
        rejectOfflineSyntheticGrant: true,
      });
      await expect(
        releasePlugin.connect({
          operationKey: "op-lk-rel",
          accountScope: SCOPE,
          expectedAccountGeneration: 1,
          attempt: {
            attemptId: "att-lk-rel",
            sessionId: "sess-lk-rel",
            jobId: "job-lk-rel",
            siteId: "site-1",
            assetId: "asset-1",
          },
          grant: {
            transport: "livekit",
            token: "mira_lk_grant_v1.release_blocked",
            identity: SCOPE.userId,
            expiresAtMonoMs: Date.now() + 60_000,
            url: "wss://lk.factorylm.com",
          },
        }),
      ).rejects.toMatchObject({ code: "OFFLINE_SYNTHETIC_GRANT" });
      expect(releasePlugin.voiceConnectInvocations).toBe(0);
      expect(releasePlugin.callServiceStartCount).toBe(0);
    });
  });

  // ---------------------------------------------------------------------------
  // 3. Single Rear-Camera Owner + Zero Leaks + Nonblank Tap-to-Inspect
  // ---------------------------------------------------------------------------
  describe("Blocker 3: Single Rear-Camera Owner, Full Hardware Release & Nonblank Tap-to-Inspect", () => {
    function createSingleCameraRig() {
      const createdTracks: Array<MediaStreamTrackLike & { stopCalls: number }> = [];
      const getUserMedia = vi.fn(async (): Promise<MediaStreamLike> => {
        const track: MediaStreamTrackLike & { stopCalls: number } = {
          kind: "video",
          enabled: true,
          stopCalls: 0,
          stop() {
            this.stopCalls += 1;
          },
        };
        createdTracks.push(track);
        return {
          getTracks: () => [track],
          getVideoTracks: () => [track],
        };
      });
      return { mediaDevices: { getUserMedia } satisfies MediaDevicesLike, getUserMedia, createdTracks };
    }

    async function mountLiveCameraSession(opts?: {
      inAppCameraEncoder?: () => string;
    }) {
      const room = new LocalFixtureLiveKitRoom();
      let fieldHandlers: FieldSocketHandlers | null = null;
      const { client } = makeMockClient(
        {
          transport: "livekit",
          token: makeThreePartJwt(),
          identity: SCOPE.userId,
          expiresAtMonoMs: Date.now() + 120_000,
          url: "wss://lk-staging.factorylm.com",
          roomName: "osm_att_cam",
        },
        (h) => {
          fieldHandlers = h;
        },
      );
      const plugin = new FakeServiceManagerVoicePlugin();
      const camRig = createSingleCameraRig();
      const exifDataUrl = bytesToDataUrl(buildJpegWithExifBytes());

      render(
        <ServiceManagerWorkspace
          accountScope={SCOPE}
          voicePlugin={plugin}
          storageBackend={new InMemoryStorageBackend()}
          integratedClient={client}
          liveKitRoomFactory={() => room}
          mediaDevices={camRig.mediaDevices}
          inAppCameraEncoder={opts?.inAppCameraEncoder ?? (() => exifDataUrl)}
          onClose={() => {}}
        />,
      );

      fireEvent.click(screen.getByTestId("osm-primary-call-btn"));
      await waitFor(() => {
        expect(room.connectedUrl).toBe("wss://lk-staging.factorylm.com");
      });

      const cur = await plugin.currentCall({ expectedAccountScope: SCOPE });
      act(() => {
        fieldHandlers?.onSnapshot(makeCleanSnapshot({ seq: 1 }));
      });
      act(() => {
        fieldHandlers?.onSheetAckGranted?.({
          readinessGeneration: cur.readinessGeneration,
          renewalSeq: 1,
          grantedAudioTtlMs: 30_000,
          grantedDisplayTtlMs: 30_000,
          serverLeaseExpiresAtMs: Date.now() + 30_000,
          mediaBoundaryProof: "d".repeat(64),
        });
      });

      await waitFor(() => {
        expect(screen.getByTestId("osm-screen-active")).toBeTruthy();
      });

      // Navigate to Screen 7 (Camera)
      fireEvent.click(screen.getAllByRole("button", { name: /^Camera$/i })[0]);
      await waitFor(() => {
        expect(screen.getByTestId("osm-screen-camera")).toBeTruthy();
      });

      return { room, plugin, camRig, getHandlers: () => fieldHandlers! };
    }

    it("opens getUserMedia EXACTLY ONCE on Live Camera ON, publishes that exact track, and unpublishes + stops track on Toggle OFF, Backgrounding, Screen Navigation, Remote Hold, and LiveKit Disconnect", async () => {
      const { room, camRig, getHandlers } = await mountLiveCameraSession();

      // 1. Toggle Live Camera ON -> getUserMedia called ONCE, publishes exact shared track, 0 setCameraEnabled
      fireEvent.click(screen.getByTestId("osm-live-vision-toggle"));
      await waitFor(() => {
        expect(room.publishedTracks).toHaveLength(1);
      });
      expect(camRig.getUserMedia).toHaveBeenCalledTimes(1);
      expect(room.camCalls).toHaveLength(0);
      expect(room.publishedTracks[0].track).toBe(camRig.createdTracks[0]);
      expect(room.publishedTracks[0].options).toEqual({ source: "camera" });

      // Trigger A: Manual Toggle OFF -> unpublishes AND calls track.stop()
      fireEvent.click(screen.getByTestId("osm-live-vision-toggle"));
      await waitFor(() => {
        expect(room.unpublishedTracks).toHaveLength(1);
        expect(camRig.createdTracks[0].stopCalls).toBe(1);
      });

      // Turn ON again (track #2) -> Trigger B: App backgrounding via Capacitor App.appStateChange
      fireEvent.click(screen.getByTestId("osm-live-vision-toggle"));
      await waitFor(() => {
        expect(room.publishedTracks).toHaveLength(2);
      });
      expect(camRig.getUserMedia).toHaveBeenCalledTimes(2);
      act(() => {
        for (const cb of appStateListeners) cb({ isActive: false });
      });
      await waitFor(() => {
        expect(room.unpublishedTracks).toHaveLength(2);
        expect(camRig.createdTracks[1].stopCalls).toBe(1);
      });

      // Turn ON again (track #3) -> Trigger C: Screen navigation away from Camera
      fireEvent.click(screen.getByTestId("osm-live-vision-toggle"));
      await waitFor(() => {
        expect(room.publishedTracks).toHaveLength(3);
      });
      fireEvent.click(screen.getByRole("button", { name: /^Field Sheet$/i }));
      await waitFor(() => {
        expect(room.unpublishedTracks).toHaveLength(3);
        expect(camRig.createdTracks[2].stopCalls).toBe(1);
      });

      // Return to Camera, turn ON again (track #4) -> Trigger D: LiveKit Disconnect
      fireEvent.click(screen.getAllByRole("button", { name: /^Camera$/i })[0]);
      await waitFor(() => {
        expect(screen.getByTestId("osm-screen-camera")).toBeTruthy();
      });
      fireEvent.click(screen.getByTestId("osm-live-vision-toggle"));
      await waitFor(() => {
        expect(room.publishedTracks).toHaveLength(4);
      });
      act(() => {
        room.emit(RoomEvent.Disconnected);
      });
      await waitFor(() => {
        expect(camRig.createdTracks[3].stopCalls).toBe(1);
      });

      // Fresh session for Trigger E: Remote safety hold releases camera & unpublishes
      cleanup();
      const holdRig = await mountLiveCameraSession();
      fireEvent.click(screen.getByTestId("osm-live-vision-toggle"));
      await waitFor(() => {
        expect(holdRig.room.publishedTracks).toHaveLength(1);
      });
      act(() => {
        holdRig.getHandlers().onSnapshot(
          makeCleanSnapshot({
            seq: 2,
            job_hold: "HAZARD_TERMINAL",
            effective_hold: "HAZARD_TERMINAL",
            safety_version: 2,
          }),
        );
      });
      await waitFor(() => {
        expect(holdRig.room.unpublishedTracks).toHaveLength(1);
        expect(holdRig.camRig.createdTracks[0].stopCalls).toBe(1);
      });
      expect(holdRig.room.camCalls).toHaveLength(0);
    });

    it("rejects blank all-zero/uniform frames instead of uploading a black JPEG, and delivers ONE nonblank EXIF-free JPEG on Tap-to-Inspect while Camera is OFF without enabling continuous LiveKit video", async () => {
      // 1. Unit proof of blank frame detection
      expect(isImageDataBlank(new Uint8ClampedArray(16))).toBe(true); // all-zero black/transparent
      expect(isImageDataBlank(new Uint8ClampedArray([42, 42, 42, 255, 42, 42, 42, 255]))).toBe(
        true,
      ); // uniform solid color
      expect(isImageDataBlank(new Uint8ClampedArray([10, 20, 30, 255, 200, 180, 160, 255]))).toBe(
        false,
      ); // real varied scene

      // 2. Canvas blank-frame rejection when using default canvas encoder (no custom encoder override!)
      const exifDataUrl = bytesToDataUrl(buildJpegWithExifBytes());
      const origCreateElement = document.createElement.bind(document);
      let mockPixels = new Uint8ClampedArray(4 * 4 * 4); // all zeros = blank!

      const createElementSpy = vi
        .spyOn(document, "createElement")
        .mockImplementation(((tagName: string, options?: ElementCreationOptions) => {
          const el = origCreateElement(tagName, options);
          if (tagName.toLowerCase() === "canvas") {
            (el as HTMLCanvasElement).getContext = (() => ({
              drawImage: vi.fn(),
              getImageData: () => ({ data: mockPixels }),
            })) as unknown as HTMLCanvasElement["getContext"];
            (el as HTMLCanvasElement).toDataURL = () => exifDataUrl;
          }
          if (tagName.toLowerCase() === "video") {
            Object.defineProperty(el, "videoWidth", { value: 640, configurable: true });
            Object.defineProperty(el, "videoHeight", { value: 480, configurable: true });
            Object.defineProperty(el, "readyState", { value: 4, configurable: true });
          }
          return el;
        }) as typeof document.createElement);

      try {
        const blankRig = createSingleCameraRig();
        const ctrl = new InAppCameraController({
          mediaDevices: blankRig.mediaDevices,
          frameReadyTimeoutMs: 200,
        });

        // Blank pixels -> REJECTS with CAPTURE_FAILED and STILL stops temporary camera track in finally!
        await expect(ctrl.captureStillWithFallback()).rejects.toThrow(/blank/i);
        expect(blankRig.createdTracks).toHaveLength(1);
        expect(blankRig.createdTracks[0].stopCalls).toBe(1);

        // Nonblank varied pixels -> succeeds, strips EXIF, and stops temporary track immediately!
        mockPixels = new Uint8ClampedArray([
          12, 34, 56, 255,
          240, 210, 190, 255,
          88, 99, 110, 255,
          255, 255, 255, 255,
        ]);
        const nonBlankRes = await ctrl.captureStillWithFallback();
        expect(nonBlankRes.source).toBe("in_app_stream");
        expect(hasJpegExifApp1(nonBlankRes.frame.bytes)).toBe(false);
        expect(blankRig.createdTracks).toHaveLength(2);
        expect(blankRig.createdTracks[1].stopCalls).toBe(1);
      } finally {
        createElementSpy.mockRestore();
      }

      // 3. Full ServiceManagerWorkspace Tap-to-Inspect while Live Camera is OFF:
      //    - Delivers ONE EXIF-free JPEG on "mira.vision.inspect"
      //    - NEVER enables LiveKit continuous video (0 publishedTracks, 0 camCalls)
      //    - Immediately stops temporary hardware track (0 subsequent frames while off)
      const { room, camRig } = await mountLiveCameraSession();
      expect(room.publishedTracks).toHaveLength(0);
      expect(room.camCalls).toHaveLength(0);

      fireEvent.click(screen.getByTestId("osm-tap-to-inspect-btn"));

      await waitFor(() => {
        expect(room.sentBytes).toHaveLength(1);
      });
      expect(room.sentBytes[0].options?.topic).toBe(LIVEKIT_VISION_INSPECT_TOPIC);
      expect(hasJpegExifApp1(room.sentBytes[0].bytes)).toBe(false);
      // Continuous video NEVER enabled
      expect(room.publishedTracks).toHaveLength(0);
      expect(room.camCalls).toHaveLength(0);
      // Temporary rear-camera track immediately stopped -> 0 subsequent frames
      expect(camRig.getUserMedia).toHaveBeenCalledTimes(1);
      expect(camRig.createdTracks).toHaveLength(1);
      expect(camRig.createdTracks[0].stopCalls).toBe(1);
      expect(Camera.getPhoto).not.toHaveBeenCalled();
    });
  });
});
