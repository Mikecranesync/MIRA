import { Room, RoomEvent } from "livekit-client";
import type { PlaybackGateState } from "../plugins/service-manager-voice";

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
  attach?(): HTMLMediaElement;
  detach?(): HTMLMediaElement[];
}

export interface LiveKitRemoteParticipantLike {
  readonly audioTrackPublications?: ReadonlyMap<
    string,
    { readonly track?: LiveKitRemoteAudioTrackLike }
  >;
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
  setCameraEnabled(
    enabled: boolean,
    options?: {
      facingMode?: "environment" | "user";
      resolution?: { width: number; height: number; frameRate?: number };
      frameRate?: number;
    },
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
 * - Selective rear-camera live video publishing (OFF by default on connect)
 * - Tap-to-Inspect EXIF-free JPEG publishing on topic `"mira.vision.inspect"` (<= 2 MiB)
 * - Agent `"mira.vision.request"` data listener
 * - Fail-closed `playbackGate` remote audio mute/unmute
 * - Automatic video track pause on Android backgrounding while keeping mic alive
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
  private gate: PlaybackGateState;
  private activeUrl: string | null = null;
  private activeRoomName: string | null = null;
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

  get playbackGate(): PlaybackGateState {
    return this.gate;
  }

  get url(): string | null {
    return this.activeUrl;
  }

  get roomName(): string | null {
    return this.activeRoomName;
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
    this.desiredLiveVision = false;
    this.liveVisionActive = false;
    this.videoPausedByBackground = false;

    this.attachRoomListeners(room);

    try {
      await room.connect(cleanUrl, cleanToken);
      this.connected = true;

      // Enable microphone with hardware/browser AEC, noise suppression, and AGC.
      // Camera remains strictly OFF on connect so zero video tokens burn during normal voice.
      await room.localParticipant.setMicrophoneEnabled(true, {
        ...MIC_AUDIO_CAPTURE_OPTIONS,
      });

      // Apply current playbackGate to any already-present remote audio tracks.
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

  async setLiveVisionEnabled(enabled: boolean): Promise<void> {
    this.desiredLiveVision = enabled;
    if (!enabled) {
      this.videoPausedByBackground = false;
    }
    if (!this.room || !this.connected) {
      this.liveVisionActive = false;
      return;
    }
    if (enabled) {
      await this.room.localParticipant.setCameraEnabled(true, {
        facingMode: LIVE_VISION_VIDEO_CONSTRAINTS.facingMode,
        resolution: { ...LIVE_VISION_VIDEO_CONSTRAINTS.resolution },
        frameRate: LIVE_VISION_VIDEO_CONSTRAINTS.frameRate,
      });
      this.liveVisionActive = true;
      this.videoPausedByBackground = false;
    } else {
      await this.room.localParticipant.setCameraEnabled(false);
      this.liveVisionActive = false;
    }
  }

  /**
   * Android 14-16 WebView safeguard: automatically pauses the camera video track when the
   * app goes to background while leaving microphone capture untouched (owned by FGS).
   * Restores live video cleanly on foreground if the technician had enabled it.
   */
  async handleAppStateChange(isActive: boolean): Promise<void> {
    if (!this.room || !this.connected) return;
    if (!isActive) {
      if (this.liveVisionActive) {
        await this.room.localParticipant.setCameraEnabled(false);
        this.liveVisionActive = false;
        this.videoPausedByBackground = true;
      }
      return;
    }

    if (this.videoPausedByBackground && this.desiredLiveVision) {
      await this.room.localParticipant.setCameraEnabled(true, {
        facingMode: LIVE_VISION_VIDEO_CONSTRAINTS.facingMode,
        resolution: { ...LIVE_VISION_VIDEO_CONSTRAINTS.resolution },
        frameRate: LIVE_VISION_VIDEO_CONSTRAINTS.frameRate,
      });
      this.liveVisionActive = true;
      this.videoPausedByBackground = false;
    }
  }

  setPlaybackGate(gate: PlaybackGateState): void {
    this.gate = gate;
    for (const track of this.remoteAudioTracks) {
      this.applyGateToRemoteAudioTrack(track);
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

  async disconnect(): Promise<void> {
    const room = this.room;
    this.room = null;
    this.connected = false;
    this.muted = false;
    this.desiredLiveVision = false;
    this.liveVisionActive = false;
    this.videoPausedByBackground = false;
    this.activeUrl = null;
    this.activeRoomName = null;

    if (room) {
      for (const { event, listener } of this.boundHandlers) {
        room.off(event, listener);
      }
      this.boundHandlers.length = 0;
    }

    for (const track of this.remoteAudioTracks) {
      try {
        track.detach?.();
      } catch {
        // Best-effort element cleanup
      }
      const el = this.attachedAudioElements.get(track);
      if (el && typeof el.remove === "function") {
        el.remove();
      }
    }
    this.remoteAudioTracks.clear();
    this.attachedAudioElements.clear();

    if (room) {
      await room.disconnect(true);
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
      this.callbacks.onReconnecting?.();
    });

    this.registerListener(room, RoomEvent.Reconnected, () => {
      this.connected = true;
      this.callbacks.onReconnected?.();
    });

    this.registerListener(room, RoomEvent.Disconnected, (reason?: unknown) => {
      this.connected = false;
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
        if (topic !== LIVEKIT_VISION_REQUEST_TOPIC) return;
        let bytes: Uint8Array | null = null;
        if (payload instanceof Uint8Array) {
          bytes = payload;
        } else if (ArrayBuffer.isView(payload)) {
          bytes = new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
        } else if (payload instanceof ArrayBuffer) {
          bytes = new Uint8Array(payload);
        }
        if (!bytes) return;
        this.callbacks.onVisionRequest?.(parseVisionRequestPayload(bytes));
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
    if (typeof track.attach === "function" && !this.attachedAudioElements.has(track)) {
      try {
        const el = track.attach();
        if (el) {
          this.attachedAudioElements.set(track, el);
        }
      } catch {
        // Non-DOM test environments may omit audio element attachment
      }
    }
    this.applyGateToRemoteAudioTrack(track);
  }

  private untrackRemoteAudio(track: LiveKitRemoteAudioTrackLike): void {
    this.remoteAudioTracks.delete(track);
    try {
      track.detach?.();
    } catch {
      // Best-effort cleanup
    }
    const el = this.attachedAudioElements.get(track);
    if (el) {
      if (typeof el.remove === "function") el.remove();
      this.attachedAudioElements.delete(track);
    }
  }

  private applyGateToRemoteAudioTrack(track: LiveKitRemoteAudioTrackLike): void {
    const isOpen = this.gate === "open";
    if (typeof track.setVolume === "function") {
      track.setVolume(isOpen ? 1 : 0);
    }
    if (track.mediaStreamTrack) {
      track.mediaStreamTrack.enabled = isOpen;
    }
    const el = this.attachedAudioElements.get(track);
    if (el) {
      el.muted = !isOpen;
    }
  }
}
