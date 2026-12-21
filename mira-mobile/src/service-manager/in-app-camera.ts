import {
  reencodeStripExifToJpeg,
  stripJpegExifApp1,
  type SanitizedJpegResult,
} from "./camera-exif";

export const IN_APP_CAMERA_CONSTRAINTS: MediaStreamConstraints = {
  video: {
    facingMode: "environment",
    width: { ideal: 640 },
    height: { ideal: 480 },
    frameRate: { ideal: 10, max: 10 },
  },
  audio: false,
};

export const DEFAULT_MIN_CAPTURE_INTERVAL_MS = 1000;

export interface MediaStreamTrackLike {
  readonly kind?: string;
  enabled?: boolean;
  stop(): void;
}

export interface MediaStreamLike {
  getTracks(): MediaStreamTrackLike[];
  getVideoTracks?(): MediaStreamTrackLike[];
}

export interface MediaDevicesLike {
  getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStreamLike>;
}

export interface VideoFrameSourceLike {
  readonly videoWidth?: number;
  readonly videoHeight?: number;
  readonly width?: number;
  readonly height?: number;
}

export type CanvasEncoderLike = (
  videoEl: VideoFrameSourceLike,
  quality: number,
) => string;

export interface CleanCapturedFrame extends SanitizedJpegResult {
  readonly bytes: Uint8Array;
}

export type InAppCameraErrorCode =
  | "UNAVAILABLE"
  | "PERMISSION_DENIED"
  | "CAPTURE_FAILED";

export class InAppCameraError extends Error {
  readonly code: InAppCameraErrorCode;

  constructor(code: InAppCameraErrorCode, message: string) {
    super(message);
    this.name = "InAppCameraError";
    this.code = code;
  }
}

export interface InAppCameraControllerOptions {
  readonly mediaDevices?: MediaDevicesLike | null;
  readonly minIntervalMs?: number;
  readonly now?: () => number;
  readonly canvasEncoder?: CanvasEncoderLike;
  readonly fallbackCapture?: () => Promise<string | null>;
}

export interface CaptureStillWithFallbackResult {
  readonly frame: CleanCapturedFrame;
  readonly source: "in_app_stream" | "fallback_camera";
}

function base64ToUint8Array(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/g, "");
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function defaultCanvasEncodeVideoFrame(
  videoEl: VideoFrameSourceLike,
  quality: number,
): string {
  if (typeof document === "undefined") {
    throw new InAppCameraError(
      "CAPTURE_FAILED",
      "Document canvas is unavailable for frame capture.",
    );
  }
  const width = videoEl.videoWidth || videoEl.width || 640;
  const height = videoEl.videoHeight || videoEl.height || 480;
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new InAppCameraError(
      "CAPTURE_FAILED",
      "Canvas 2D context is unavailable for frame capture.",
    );
  }
  ctx.drawImage(videoEl as unknown as CanvasImageSource, 0, 0, canvas.width, canvas.height);
  const dataUrl = canvas.toDataURL("image/jpeg", quality);
  if (!dataUrl || !dataUrl.startsWith("data:image/jpeg;base64,")) {
    throw new InAppCameraError(
      "CAPTURE_FAILED",
      "Canvas did not produce a JPEG data URL.",
    );
  }
  return dataUrl;
}

/**
 * Renders the current video frame onto an offscreen canvas as JPEG and runs it through
 * `reencodeStripExifToJpeg` + `stripJpegExifApp1` (`camera-exif.ts`) to guarantee
 * zero EXIF/GPS metadata on the returned bytes.
 */
export async function captureFrameAsCleanJpeg(
  videoEl: VideoFrameSourceLike,
  opts?: { readonly quality?: number; readonly canvasEncoder?: CanvasEncoderLike },
): Promise<CleanCapturedFrame> {
  const quality = opts?.quality ?? 0.88;
  const encoder = opts?.canvasEncoder ?? defaultCanvasEncodeVideoFrame;
  const rawDataUrl = encoder(videoEl, quality);
  const sanitized = await reencodeStripExifToJpeg(rawDataUrl, quality);
  const cleanBytes = stripJpegExifApp1(base64ToUint8Array(sanitized.base64));
  return {
    ...sanitized,
    sizeBytes: cleanBytes.byteLength,
    bytes: cleanBytes,
  };
}

function isPermissionDeniedError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = String((err as { name?: unknown }).name ?? "");
  const message = String((err as { message?: unknown }).message ?? "");
  return (
    name === "NotAllowedError" ||
    name === "PermissionDeniedError" ||
    /denied|permission|not authorized|unauthorized/i.test(message)
  );
}

/**
 * In-app selective camera controller backed by `navigator.mediaDevices.getUserMedia`.
 * Replaces the external Android Camera Activity (`Camera.getPhoto`) as the primary
 * capture path during active Service Manager sessions to prevent Android WebView
 * compositor stalls, while preserving graceful fallback when `getUserMedia` is
 * unavailable or denied.
 */
export class InAppCameraController {
  private readonly mediaDevices: MediaDevicesLike | null;
  private readonly minIntervalMs: number;
  private readonly now: () => number;
  private readonly canvasEncoder?: CanvasEncoderLike;
  private readonly fallbackCapture?: () => Promise<string | null>;
  private stream: MediaStreamLike | null = null;
  private lastCaptureAtMs: number | null = null;

  constructor(options?: InAppCameraControllerOptions) {
    if (options && "mediaDevices" in options) {
      this.mediaDevices = options.mediaDevices ?? null;
    } else if (typeof navigator !== "undefined" && navigator.mediaDevices) {
      this.mediaDevices = navigator.mediaDevices as unknown as MediaDevicesLike;
    } else {
      this.mediaDevices = null;
    }
    this.minIntervalMs = Math.max(0, options?.minIntervalMs ?? DEFAULT_MIN_CAPTURE_INTERVAL_MS);
    this.now = options?.now ?? (() => Date.now());
    this.canvasEncoder = options?.canvasEncoder;
    this.fallbackCapture = options?.fallbackCapture;
  }

  isSupported(): boolean {
    return Boolean(this.mediaDevices && typeof this.mediaDevices.getUserMedia === "function");
  }

  get activeStream(): MediaStreamLike | null {
    return this.stream;
  }

  async start(): Promise<MediaStreamLike> {
    if (this.stream) return this.stream;
    if (!this.isSupported() || !this.mediaDevices) {
      throw new InAppCameraError(
        "UNAVAILABLE",
        "In-app getUserMedia camera is unavailable in this environment.",
      );
    }

    try {
      const stream = await this.mediaDevices.getUserMedia(IN_APP_CAMERA_CONSTRAINTS);
      this.stream = stream;
      return stream;
    } catch (err) {
      if (isPermissionDeniedError(err)) {
        throw new InAppCameraError(
          "PERMISSION_DENIED",
          err instanceof Error ? err.message : "Camera permission denied.",
        );
      }
      throw new InAppCameraError(
        "CAPTURE_FAILED",
        err instanceof Error ? err.message : "Failed to start in-app camera stream.",
      );
    }
  }

  stop(): void {
    const current = this.stream;
    this.stream = null;
    if (!current) return;
    for (const track of current.getTracks()) {
      try {
        track.stop();
      } catch {
        // Best-effort track teardown
      }
    }
  }

  canCaptureNow(): boolean {
    if (this.lastCaptureAtMs === null) return true;
    return this.now() - this.lastCaptureAtMs >= this.minIntervalMs;
  }

  msUntilNextCapture(): number {
    if (this.lastCaptureAtMs === null) return 0;
    return Math.max(0, this.minIntervalMs - (this.now() - this.lastCaptureAtMs));
  }

  /**
   * Captures a clean EXIF-free JPEG frame while enforcing a 1 FPS maximum capture rate
   * (`minIntervalMs = 1000` by default). Returns `null` if called before the throttle
   * window elapses (unless `force: true` is passed for an explicit user Tap-to-Inspect).
   */
  async captureThrottledFrame(
    videoEl: VideoFrameSourceLike,
    opts?: { readonly force?: boolean; readonly quality?: number },
  ): Promise<CleanCapturedFrame | null> {
    const currentMs = this.now();
    if (
      !opts?.force &&
      this.lastCaptureAtMs !== null &&
      currentMs - this.lastCaptureAtMs < this.minIntervalMs
    ) {
      return null;
    }

    const frame = await captureFrameAsCleanJpeg(videoEl, {
      quality: opts?.quality,
      canvasEncoder: this.canvasEncoder,
    });
    this.lastCaptureAtMs = currentMs;
    return frame;
  }

  /**
   * Captures a single EXIF-free JPEG still using the in-app `getUserMedia` camera as the
   * primary path, falling back to `fallbackCapture` (e.g. `@capacitor/camera`) ONLY if
   * `getUserMedia` is unavailable or denied.
   */
  async captureStillWithFallback(opts?: {
    readonly videoEl?: VideoFrameSourceLike | null;
    readonly quality?: number;
  }): Promise<CaptureStillWithFallbackResult> {
    const quality = opts?.quality ?? 0.88;
    const hadStream = this.stream !== null;

    if (this.isSupported()) {
      let acquiredTemporary = false;
      try {
        if (!hadStream) {
          await this.start();
          acquiredTemporary = true;
        }
        const sourceVideo = opts?.videoEl ?? { videoWidth: 640, videoHeight: 480 };
        const frame = await captureFrameAsCleanJpeg(sourceVideo, {
          quality,
          canvasEncoder: this.canvasEncoder,
        });
        this.lastCaptureAtMs = this.now();
        return { frame, source: "in_app_stream" };
      } catch (err) {
        if (
          !(err instanceof InAppCameraError) ||
          (err.code !== "UNAVAILABLE" && err.code !== "PERMISSION_DENIED")
        ) {
          // If stream started but canvas/capture failed and fallback is available, still fall back gracefully.
          if (!this.fallbackCapture) throw err;
        }
        if (!this.fallbackCapture) throw err;
      } finally {
        if (acquiredTemporary) {
          this.stop();
        }
      }
    }

    if (!this.fallbackCapture) {
      throw new InAppCameraError(
        "UNAVAILABLE",
        "Camera is unavailable and no fallback capture provider is configured.",
      );
    }

    const rawDataUrl = await this.fallbackCapture();
    if (!rawDataUrl) {
      throw new InAppCameraError(
        "CAPTURE_FAILED",
        "Camera did not return an image.",
      );
    }
    const sanitized = await reencodeStripExifToJpeg(rawDataUrl, quality);
    const cleanBytes = stripJpegExifApp1(base64ToUint8Array(sanitized.base64));
    return {
      frame: {
        ...sanitized,
        sizeBytes: cleanBytes.byteLength,
        bytes: cleanBytes,
      },
      source: "fallback_camera",
    };
  }
}
