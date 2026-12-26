import { Room, RoomEvent, Track } from "livekit-client";
import type { PlaybackGateState } from "../plugins/service-manager-voice";
import {
  LIVEKIT_CLIP_CONTROL_TOPIC,
  parseClipControlRpc,
  type ClipControlRpc,
} from "./clip-protocol";

export { LIVEKIT_CLIP_CONTROL_TOPIC, type ClipControlRpc };
export const LIVEKIT_VISION_INSPECT_TOPIC = "mira.vision.inspect" as const;
export const LIVEKIT_VISION_REQUEST_TOPIC = "mira.vision.request" as const;
export const MAX_INSPECT_FRAME_BYTES = 2 * 1024 * 1024; // 2 MiB

export const MIC_AUDIO_CAPTURE_OPTIONS = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
} as const;

export const LIVE_VISION_VIDEO_CONSTRAINTS = {
  facingMode: "environment" as const,
  resolution: {
    width: 640,
    height: 480,
    frameRate: 10,
  },
  frameRate: 10,
} as const;

export interface LiveKitRemoteAudioTrackLike {
  readonly kind?: string;
  readonly sid?: string;
  readonly mediaStreamTrack?: { enabled: boolean };
  setVolume?(volume: number): void;
  attach?(element?: HTMLMediaElement): HTMLMediaElement;
  detach?(element?: HTMLMediaElement): HTMLMediaElement[];
}

export interface LiveKitRemoteParticipantLike {
  readonly audioTrackPublications?: ReadonlyMap<
    string,
    { readonly track?: LiveKitRemoteAudioTrackLike }
  >;
}

export interface SharedVideoTrackLike {
  readonly kind?: string;
  enabled?: boolean;
  stop?(): void;
}

export interface LiveKitLocalParticipantLike {
  setMicrophoneEnabled(
    enabled: boolean,
    options?: {
      echoCancellation?: boolean;
      noiseSuppression?: boolean;
      autoGainControl?: boolean;
    },
  ): Promise<unknown>;
  setCameraEnabled?(
    enabled: boolean,
    options?: {
      facingMode?: "environment" | "user";
      resolution?: { width: number; height: number; frameRate?: number };
      frameRate?: number;
    },
  ): Promise<unknown>;
  publishTrack(
    track: MediaStreamTrack | SharedVideoTrackLike,
    options?: { source?: string; [key: string]: unknown },
  ): Promise<unknown>;
  unpublishTrack(
    track: MediaStreamTrack | SharedVideoTrackLike,
    stopOnUnpublish?: boolean,
  ): Promise<unknown>;
  publishData(
    data: Uint8Array,
    options?: { reliable?: boolean; topic?: string },
  ): Promise<void>;
  sendBytes?(
    bytes: Uint8Array,
    options?: {
      topic?: string;
      mimeType?: string;
      name?: string;
      attributes?: Record<string, string>;
    },
  ): Promise<unknown>;
}

export interface LiveKitRoomLike {
  readonly localParticipant: LiveKitLocalParticipantLike;
  readonly remoteParticipants?: ReadonlyMap<string, LiveKitRemoteParticipantLike>;
  connect(url: string, token: string): Promise<void>;
  disconnect(stopTracks?: boolean): Promise<void>;
  startAudio?(): Promise<void>;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off(event: string, listener: (...args: unknown[]) => void): unknown;
}

export type LiveKitRoomFactory = () => LiveKitRoomLike;

export interface VisionRequestEvent {
  readonly reason: string;
  readonly requestedAtMs: number;
  readonly raw?: Readonly<Record<string, unknown>>;
}

export interface InspectFrameMetadata {
  readonly filename?: string;
  readonly caption?: string;
  readonly jobId?: string;
  readonly attemptId?: string;
  readonly sha256?: string;
  readonly capturedAtMs?: number;
}

export interface SendInspectFrameResult {
  readonly bytesSent: number;
  readonly topic: typeof LIVEKIT_VISION_INSPECT_TOPIC;
  readonly transportMethod: "byte_stream" | "data_packet";
}

export interface LiveKitConnectParams {
  readonly url: string;
  readonly token: string;
  readonly roomName?: string;
}

export interface LiveKitTransportCallbacks {
  readonly onConnected?: () => void;
  readonly onReconnecting?: () => void;
  readonly onReconnected?: () => void;
  readonly onDisconnected?: (reason?: unknown) => void;
  readonly onVisionRequest?: (event: VisionRequestEvent) => void;
  readonly onClipControlRpc?: (rpc: ClipControlRpc) => void;
  readonly onError?: (error: Error) => void;
}

export interface LiveKitTransportOptions {
  readonly roomFactory?: LiveKitRoomFactory;
  readonly callbacks?: LiveKitTransportCallbacks;
  readonly initialPlaybackGate?: PlaybackGateState;
}

/**
 * Checks whether JPEG bytes contain an EXIF APP1 header (`0xFF 0xE1` + `Exif\0\0`).
 * Scans both structured JPEG marker segments and raw prefix bytes before SOS/EOI.
 */
export function hasJpegExifApp1(bytes: Uint8Array): boolean {
  if (bytes.length < 12 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return false;
  }

  let offset = 2;
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) break;

    let markerStart = offset;
    while (markerStart + 1 < bytes.length && bytes[markerStart + 1] === 0xff) {
      markerStart += 1;
    }
    if (markerStart + 1 >= bytes.length) break;

    const marker = bytes[markerStart + 1];
    if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      offset = markerStart + 2;
      continue;
    }

    if (markerStart + 4 > bytes.length) break;
    const segLen = (bytes[markerStart + 2] << 8) | bytes[markerStart + 3];
    const segEnd = markerStart + 2 + segLen;
    if (segLen < 2 || segEnd > bytes.length) break;

    if (marker === 0xe1 && markerStart + 10 <= segEnd) {
      // Check for ASCII "Exif\0\0" (0x45 0x78 0x69 0x66 0x00 0x00)
      if (
        bytes[markerStart + 4] === 0x45 &&
        bytes[markerStart + 5] === 0x78 &&
        bytes[markerStart + 6] === 0x69 &&
        bytes[markerStart + 7] === 0x66 &&
        bytes[markerStart + 8] === 0x00 &&
        bytes[markerStart + 9] === 0x00
      ) {
        return true;
      }
    }

    offset = segEnd;
  }

  return false;
}

/**
 * Default LiveKit Room factory backed by `livekit-client`.
 * Injectable so unit tests run 100% offline in Vitest/jsdom with zero network.
 */
export function createDefaultLiveKitRoom(): LiveKitRoomLike {
  const room = new Room({
    adaptiveStream: false,
    dynacast: false,
    audioCaptureDefaults: { ...MIC_AUDIO_CAPTURE_OPTIONS },
    videoCaptureDefaults: {
      facingMode: LIVE_VISION_VIDEO_CONSTRAINTS.facingMode,
      resolution: { ...LIVE_VISION_VIDEO_CONSTRAINTS.resolution },
    },
  });

  // Adapt livekit-client Room to the minimal LiveKitRoomLike surface.
  return room as unknown as LiveKitRoomLike;
}

function isAudioRemoteTrack(track: unknown): track is LiveKitRemoteAudioTrackLike {
  if (!track || typeof track !== "object") return false;
  const kind = (track as { kind?: unknown }).kind;
  return kind === "audio" || kind === undefined;
}

function parseVisionRequestPayload(payload: Uint8Array): VisionRequestEvent {
  const text = new TextDecoder().decode(payload).trim();
  const requestedAtMs = Date.now();
  if (!text) {
    return {
      reason: "Service Manager requested a Tap-to-Inspect photo.",
      requestedAtMs,
    };
  }
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const reason =
        typeof parsed.reason === "string" && parsed.reason.trim()
          ? parsed.reason.trim()
          : typeof parsed.message === "string" && parsed.message.trim()
            ? parsed.message.trim()
            : "Service Manager requested a Tap-to-Inspect photo.";
      return { reason, requestedAtMs, raw: parsed };
    }
  } catch {
    // Plain text fallback
  }
  return { reason: text, requestedAtMs };
}

/**
 * Manages one LiveKit WebRTC room session for Integrated One-Touch Service Manager:
 * - Mic audio publishing with AEC/NS/AGC + mute toggle
 * - Selective rear-camera live video publishing via shared track from InAppCameraController
 *   (OFF by default on connect; NEVER opens a competing second getUserMedia)
 * - Tap-to-Inspect EXIF-free JPEG publishing on topic `"mira.vision.inspect"` (<= 2 MiB)
 * - Agent `"mira.vision.request"` data listener
 * - Fail-closed `playbackGate` remote audio mute/unmute with pre-muted `<audio>` attachment
 *   (zero pre-gate audio blip) and forced close on Reconnecting / Reconnected
 * - Automatic video track unpublish on Android backgrounding while keeping mic alive
 */
export class LiveKitTransport {
  private readonly roomFactory: LiveKitRoomFactory;
  private readonly callbacks: LiveKitTransportCallbacks;
  private room: LiveKitRoomLike | null = null;
  private connected = false;
  private muted = false;
  private desiredLiveVision = false;
  private liveVisionActive = false;
  private videoPausedByBackground = false;
  private publishedVideoTrack: MediaStreamTrack | SharedVideoTrackLike | null = null;
  private gate: PlaybackGateState;
  private userStopped = false;
  private activeUrl: string | null = null;
  private activeRoomName: string | null = null;
  private audioContainerEl: HTMLDivElement | null = null;
  private readonly remoteAudioTracks = new Set<LiveKitRemoteAudioTrackLike>();
  private readonly attachedAudioElements = new Map<LiveKitRemoteAudioTrackLike, HTMLMediaElement>();
  private readonly boundHandlers: Array<{
    event: string;
    listener: (...args: unknown[]) => void;
  }> = [];

  constructor(options?: LiveKitTransportOptions) {
    this.roomFactory = options?.roomFactory ?? createDefaultLiveKitRoom;
    this.callbacks = options?.callbacks ?? {};
    this.gate = options?.initialPlaybackGate ?? "closed";
  }

  get isConnected(): boolean {
    return this.connected;
  }

  get isMuted(): boolean {
    return this.muted;
  }

  get isLiveVisionEnabled(): boolean {
    return this.liveVisionActive;
  }

  get isVideoPausedByBackground(): boolean {
    return this.videoPausedByBackground;
  }

  get publishedCameraTrack(): MediaStreamTrack | SharedVideoTrackLike | null {
    return this.publishedVideoTrack;
  }

  get playbackGate(): PlaybackGateState {
    return this.gate;
  }

  get isPlaybackStopped(): boolean {
    return this.userStopped;
  }

  get url(): string | null {
    return this.activeUrl;
  }

  get roomName(): string | null {
    return this.activeRoomName;
  }

  getAttachedAudioElement(track: LiveKitRemoteAudioTrackLike): HTMLMediaElement | undefined {
    return this.attachedAudioElements.get(track);
  }

  async connect(params: LiveKitConnectParams): Promise<void> {
    const cleanUrl = params.url.trim();
    const cleanToken = params.token.trim();
    if (!cleanUrl || (!cleanUrl.startsWith("wss://") && !cleanUrl.startsWith("ws://"))) {
      throw new Error("LIVEKIT_INVALID_URL: LiveKit URL must start with wss:// or ws://.");
    }
    if (!cleanToken) {
      throw new Error("LIVEKIT_MISSING_TOKEN: LiveKit access token is required.");
    }

    if (this.room) {
      await this.disconnect();
    }

    const room = this.roomFactory();
    this.room = room;
    this.activeUrl = cleanUrl;
    this.activeRoomName = params.roomName ?? null;
    this.muted = false;
    this.userStopped = false;
    this.desiredLiveVision = false;
    this.liveVisionActive = false;
    this.videoPausedByBackground = false;
    this.publishedVideoTrack = null;

    this.attachRoomListeners(room);

    try {
      await room.connect(cleanUrl, cleanToken);
      this.connected = true;

      // Unlock WebView/browser audio context inside the user gesture so gated playback
      // starts reliably once setPlaybackGate("open") runs after /integrated/field sheet_ack.
      if (typeof room.startAudio === "function") {
        await room.startAudio().catch(() => {});
      }

      // Enable microphone with hardware/browser AEC, noise suppression, and AGC.
      // Camera remains strictly OFF on connect so zero video tokens burn during normal voice.
      await room.localParticipant.setMicrophoneEnabled(true, {
        ...MIC_AUDIO_CAPTURE_OPTIONS,
      });

      // Apply current playbackGate (closed by default) to any already-present remote audio tracks.
      this.sweepExistingRemoteAudioTracks(room);
    } catch (err) {
      await this.disconnect().catch(() => {});
      const error = err instanceof Error ? err : new Error(String(err));
      this.callbacks.onError?.(error);
      throw error;
    }
  }

  async setMuted(muted: boolean): Promise<void> {
    this.muted = muted;
    if (!this.room || !this.connected) return;
    await this.room.localParticipant.setMicrophoneEnabled(
      !muted,
      muted ? undefined : { ...MIC_AUDIO_CAPTURE_OPTIONS },
    );
  }

  /**
   * Publishes or unpublishes a single shared rear-camera MediaStreamTrack owned by
   * `InAppCameraController`. NEVER calls `setCameraEnabled(true)` so a competing second
   * `getUserMedia` camera stream is never opened on Android.
   */
  async setLiveVisionEnabled(
    enabled: boolean,
    sharedVideoTrack?: MediaStreamTrack | SharedVideoTrackLike | null,
  ): Promise<void> {
    if (enabled) {
      if (!sharedVideoTrack) {
        this.desiredLiveVision = false;
        this.liveVisionActive = false;
        throw new Error(
          "LIVEKIT_VIDEO_TRACK_REQUIRED: Live vision requires a shared rear-camera track owned by InAppCameraController.",
        );
      }
      this.desiredLiveVision = true;
      if (!this.room || !this.connected) {
        this.liveVisionActive = false;
        return;
      }
      if (this.publishedVideoTrack && this.publishedVideoTrack !== sharedVideoTrack) {
        const previous = this.publishedVideoTrack;
        this.publishedVideoTrack = null;
        await this.room.localParticipant.unpublishTrack(previous, false).catch(() => {});
      }
      await this.room.localParticipant.publishTrack(sharedVideoTrack, {
        source: Track.Source.Camera,
      });
      this.publishedVideoTrack = sharedVideoTrack;
      this.liveVisionActive = true;
      this.videoPausedByBackground = false;
      return;
    }

    this.desiredLiveVision = false;
    this.videoPausedByBackground = false;
    const trackToUnpublish = this.publishedVideoTrack;
    this.publishedVideoTrack = null;
    this.liveVisionActive = false;
    if (this.room && trackToUnpublish) {
      await this.room.localParticipant.unpublishTrack(trackToUnpublish, false);
    }
  }

  /**
   * Android 14-16 WebView safeguard: immediately unpublishes the camera video track on
   * backgrounding while leaving microphone capture untouched (owned by FGS).
   * Never re-opens a second camera via `setCameraEnabled(true)` on foreground; the
   * single camera owner (`InAppCameraController`) controls re-enabling explicitly.
   */
  async handleAppStateChange(isActive: boolean): Promise<void> {
    if (!this.room || !this.connected) return;
    if (!isActive) {
      if (this.liveVisionActive || this.publishedVideoTrack) {
        await this.setLiveVisionEnabled(false);
        this.videoPausedByBackground = true;
      }
      return;
    }
    this.videoPausedByBackground = false;
  }

  /**
   * Latches explicit user Stop during playback: immediately mutes and pauses all
   * remote audio tracks and blocks any subsequent `setPlaybackGate("open")` — even
   * after LiveKit reconnects or new remote tracks subscribe.
   */
  stopPlayback(): void {
    this.userStopped = true;
    this.gate = "closed";
    for (const track of this.remoteAudioTracks) {
      this.applyGateToRemoteAudioTrack(track, false);
    }
  }

  setPlaybackGate(gate: PlaybackGateState): void {
    const effectiveGate: PlaybackGateState = this.userStopped ? "closed" : gate;
    const wasClosed = this.gate !== "open";
    this.gate = effectiveGate;
    const shouldRetryPlay = !this.userStopped && wasClosed && effectiveGate === "open";
    for (const track of this.remoteAudioTracks) {
      this.applyGateToRemoteAudioTrack(track, shouldRetryPlay);
    }
  }

  async sendInspectFrame(
    jpegBytes: Uint8Array,
    metadata?: InspectFrameMetadata,
  ): Promise<SendInspectFrameResult> {
    if (!this.room || !this.connected) {
      throw new Error("LIVEKIT_NOT_CONNECTED: Cannot send inspect frame before room connects.");
    }
    if (jpegBytes.byteLength < 4 || jpegBytes[0] !== 0xff || jpegBytes[1] !== 0xd8) {
      throw new Error("INVALID_JPEG: Inspect frame must be a valid JPEG image.");
    }
    if (jpegBytes.byteLength > MAX_INSPECT_FRAME_BYTES) {
      throw new Error(
        `INSPECT_FRAME_TOO_LARGE: Inspect frame (${jpegBytes.byteLength} bytes) exceeds 2 MiB limit.`,
      );
    }
    if (hasJpegExifApp1(jpegBytes)) {
      throw new Error(
        "EXIF_METADATA_REJECTED: Inspect frame contains EXIF APP1 metadata and must be stripped before transmission.",
      );
    }

    const attributes: Record<string, string> = {};
    if (metadata?.filename) attributes.filename = metadata.filename;
    if (metadata?.caption) attributes.caption = metadata.caption;
    if (metadata?.jobId) attributes.job_id = metadata.jobId;
    if (metadata?.attemptId) attributes.attempt_id = metadata.attemptId;
    if (metadata?.sha256) attributes.sha256 = metadata.sha256;
    if (typeof metadata?.capturedAtMs === "number") {
      attributes.captured_at_ms = String(metadata.capturedAtMs);
    }

    if (typeof this.room.localParticipant.sendBytes === "function") {
      await this.room.localParticipant.sendBytes(jpegBytes, {
        topic: LIVEKIT_VISION_INSPECT_TOPIC,
        mimeType: "image/jpeg",
        name: metadata?.filename ?? "inspect.jpg",
        attributes,
      });
      return {
        bytesSent: jpegBytes.byteLength,
        topic: LIVEKIT_VISION_INSPECT_TOPIC,
        transportMethod: "byte_stream",
      };
    }

    await this.room.localParticipant.publishData(jpegBytes, {
      reliable: true,
      topic: LIVEKIT_VISION_INSPECT_TOPIC,
    });
    return {
      bytesSent: jpegBytes.byteLength,
      topic: LIVEKIT_VISION_INSPECT_TOPIC,
      transportMethod: "data_packet",
    };
  }

  private teardownInProgress = false;

  async disconnect(): Promise<void> {
    const room = this.room;
    const publishedTrack = this.publishedVideoTrack;
    this.desiredLiveVision = false;
    this.liveVisionActive = false;
    this.videoPausedByBackground = false;
    this.publishedVideoTrack = null;
    this.gate = "closed";

    let micFailed = false;
    let micError: unknown = null;
    let disconnectFailed = false;
    let disconnectError: unknown = null;

    this.teardownInProgress = true;
    try {
      if (room && publishedTrack) {
        await room.localParticipant.unpublishTrack(publishedTrack, false).catch(() => {});
      }

      if (room) {
        try {
          await room.localParticipant.setMicrophoneEnabled(false);
        } catch (err) {
          micFailed = true;
          micError = err;
        }
      }

      for (const track of Array.from(this.remoteAudioTracks)) {
        this.untrackRemoteAudio(track);
      }
      this.remoteAudioTracks.clear();
      this.attachedAudioElements.clear();
      this.cleanupAudioContainerIfEmpty(true);

      if (room) {
        try {
          await room.disconnect(true);
        } catch (err) {
          disconnectFailed = true;
          disconnectError = err;
        }
      }
    } finally {
      this.teardownInProgress = false;
    }

    if (micFailed || disconnectFailed) {
      const failure = micFailed ? micError : disconnectError;
      const detail =
        failure instanceof Error
          ? failure.message
          : failure === undefined || failure === null || String(failure).trim() === ""
            ? "rejected without error reason"
            : String(failure);
      const err = new Error(`LIVEKIT_TEARDOWN_UNCONFIRMED: ${detail}`);
      (err as Error & { code?: string }).code = micFailed
        ? "MIC_SHUTDOWN_UNCONFIRMED"
        : "LIVEKIT_DISCONNECT_FAILED";
      throw err;
    }

    if (room) {
      for (const { event, listener } of this.boundHandlers) {
        room.off(event, listener);
      }
      this.boundHandlers.length = 0;
    }

    this.room = null;
    this.connected = false;
    this.muted = false;
    this.activeUrl = null;
    this.activeRoomName = null;
  }

  private ensureHiddenAudioContainer(): HTMLDivElement | null {
    if (typeof document === "undefined" || !document.body) return null;
    if (this.audioContainerEl && this.audioContainerEl.isConnected) {
      return this.audioContainerEl;
    }
    const container = document.createElement("div");
    container.setAttribute("data-osm-livekit-audio-container", "true");
    container.style.display = "none";
    document.body.appendChild(container);
    this.audioContainerEl = container;
    return container;
  }

  private cleanupAudioContainerIfEmpty(force = false): void {
    if (!this.audioContainerEl) return;
    if (force || this.audioContainerEl.childElementCount === 0) {
      if (typeof this.audioContainerEl.remove === "function") {
        this.audioContainerEl.remove();
      }
      this.audioContainerEl = null;
    }
  }

  private registerListener(
    room: LiveKitRoomLike,
    event: string,
    listener: (...args: unknown[]) => void,
  ): void {
    room.on(event, listener);
    this.boundHandlers.push({ event, listener });
  }

  private attachRoomListeners(room: LiveKitRoomLike): void {
    this.registerListener(room, RoomEvent.Connected, () => {
      this.connected = true;
      this.callbacks.onConnected?.();
    });

    this.registerListener(room, RoomEvent.Reconnecting, () => {
      // Fail closed immediately during transport reconnect — no unapproved audio!
      this.setPlaybackGate("closed");
      this.callbacks.onReconnecting?.();
    });

    this.registerListener(room, RoomEvent.Reconnected, () => {
      this.connected = true;
      // Keep playback gate CLOSED after reconnect until a fresh /integrated/field
      // snapshot + sheet_ack explicitly re-opens it.
      this.setPlaybackGate("closed");
      this.sweepExistingRemoteAudioTracks(room);
      this.callbacks.onReconnected?.();
    });

    this.registerListener(room, RoomEvent.Disconnected, (reason?: unknown) => {
      if (this.teardownInProgress) return;
      this.connected = false;
      this.setPlaybackGate("closed");
      this.publishedVideoTrack = null;
      this.desiredLiveVision = false;
      this.liveVisionActive = false;
      this.videoPausedByBackground = false;
      this.callbacks.onDisconnected?.(reason);
    });

    this.registerListener(room, RoomEvent.TrackSubscribed, (track?: unknown) => {
      if (isAudioRemoteTrack(track)) {
        this.trackRemoteAudio(track);
      }
    });

    this.registerListener(room, RoomEvent.TrackUnsubscribed, (track?: unknown) => {
      if (isAudioRemoteTrack(track)) {
        this.untrackRemoteAudio(track);
      }
    });

    this.registerListener(
      room,
      RoomEvent.DataReceived,
      (payload?: unknown, _participant?: unknown, _kind?: unknown, topic?: unknown) => {
        if (
          topic !== LIVEKIT_VISION_REQUEST_TOPIC &&
          topic !== LIVEKIT_CLIP_CONTROL_TOPIC
        ) {
          return;
        }
        let bytes: Uint8Array | null = null;
        if (payload instanceof Uint8Array) {
          bytes = payload;
        } else if (ArrayBuffer.isView(payload)) {
          bytes = new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
        } else if (payload instanceof ArrayBuffer) {
          bytes = new Uint8Array(payload);
        }
        if (!bytes) return;
        if (topic === LIVEKIT_VISION_REQUEST_TOPIC) {
          this.callbacks.onVisionRequest?.(parseVisionRequestPayload(bytes));
          return;
        }
        if (topic === LIVEKIT_CLIP_CONTROL_TOPIC) {
          const rpc = parseClipControlRpc(bytes);
          if (rpc) {
            this.callbacks.onClipControlRpc?.(rpc);
          }
        }
      },
    );
  }

  private sweepExistingRemoteAudioTracks(room: LiveKitRoomLike): void {
    if (!room.remoteParticipants) return;
    for (const participant of room.remoteParticipants.values()) {
      const pubs = participant.audioTrackPublications;
      if (!pubs) continue;
      for (const pub of pubs.values()) {
        if (pub.track && isAudioRemoteTrack(pub.track)) {
          this.trackRemoteAudio(pub.track);
        }
      }
    }
  }

  private trackRemoteAudio(track: LiveKitRemoteAudioTrackLike): void {
    this.remoteAudioTracks.add(track);
    const isClosed = this.gate !== "open" || this.userStopped;

    // Zero pre-gate audio blip: disable the underlying MediaStreamTrack and set volume=0
    // BEFORE attaching to any <audio> element whenever the playback gate is closed.
    if (isClosed) {
      if (track.mediaStreamTrack) {
        track.mediaStreamTrack.enabled = false;
      }
      if (typeof track.setVolume === "function") {
        track.setVolume(0);
      }
    }

    if (typeof track.attach === "function" && !this.attachedAudioElements.has(track)) {
      let preMutedEl: HTMLAudioElement | undefined;
      if (typeof document !== "undefined") {
        try {
          preMutedEl = document.createElement("audio");
          preMutedEl.muted = true;
          preMutedEl.volume = 0;
          preMutedEl.autoplay = !this.userStopped;
          preMutedEl.setAttribute("playsinline", "true");
          preMutedEl.setAttribute("data-osm-livekit-audio", track.sid ?? "remote");
          preMutedEl.style.display = "none";
          const container = this.ensureHiddenAudioContainer();
          container?.appendChild(preMutedEl);
        } catch {
          preMutedEl = undefined;
        }
      }

      try {
        const attached = preMutedEl ? track.attach(preMutedEl) : track.attach();
        if (attached) {
          if (preMutedEl && attached !== preMutedEl) {
            if (typeof preMutedEl.remove === "function") preMutedEl.remove();
            this.cleanupAudioContainerIfEmpty();
          }
          if (isClosed) {
            attached.muted = true;
            attached.volume = 0;
          }
          this.attachedAudioElements.set(track, attached);
        } else if (preMutedEl) {
          if (typeof preMutedEl.remove === "function") preMutedEl.remove();
          this.cleanupAudioContainerIfEmpty();
        }
      } catch {
        if (preMutedEl && typeof preMutedEl.remove === "function") {
          preMutedEl.remove();
        }
        this.cleanupAudioContainerIfEmpty();
      }
    }

    this.applyGateToRemoteAudioTrack(track, false);
  }

  private untrackRemoteAudio(track: LiveKitRemoteAudioTrackLike): void {
    this.remoteAudioTracks.delete(track);
    const el = this.attachedAudioElements.get(track);
    if (el) {
      try {
        el.muted = true;
        el.volume = 0;
      } catch {
        // Ignore read-only test element properties
      }
    }
    try {
      if (el) {
        track.detach?.(el);
      } else {
        track.detach?.();
      }
    } catch {
      // Best-effort cleanup
    }
    if (el) {
      try {
        el.srcObject = null;
      } catch {
        // Ignore jsdom restrictions
      }
      if (typeof el.remove === "function") el.remove();
      this.attachedAudioElements.delete(track);
    }
    this.cleanupAudioContainerIfEmpty();
  }

  private applyGateToRemoteAudioTrack(
    track: LiveKitRemoteAudioTrackLike,
    shouldRetryPlay: boolean,
  ): void {
    const isOpen = this.gate === "open" && !this.userStopped;
    const el = this.attachedAudioElements.get(track);

    if (!isOpen) {
      // Synchronously silence element, MediaStreamTrack, and SDK volume on close.
      if (el) {
        el.muted = true;
        try {
          el.volume = 0;
        } catch {
          // Ignore mock elements with read-only volume
        }
        if (this.userStopped && typeof el.pause === "function") {
          try {
            el.pause();
          } catch {
            // Ignore jsdom pause errors
          }
        }
      }
      if (track.mediaStreamTrack) {
        track.mediaStreamTrack.enabled = false;
      }
      if (typeof track.setVolume === "function") {
        track.setVolume(0);
      }
      return;
    }

    if (track.mediaStreamTrack) {
      track.mediaStreamTrack.enabled = true;
    }
    if (typeof track.setVolume === "function") {
      track.setVolume(1);
    }
    if (el) {
      el.muted = false;
      try {
        el.volume = 1;
      } catch {
        // Ignore mock elements with read-only volume
      }
      if (shouldRetryPlay && typeof el.play === "function") {
        try {
          void Promise.resolve(el.play()).catch(() => {});
        } catch {
          // Ignore autoplay/jsdom play errors
        }
      }
    }
  }
}
