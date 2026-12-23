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
export const DEFAULT_FRAME_READY_TIMEOUT_MS = 2000;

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
  readonly frameReadyTimeoutMs?: number;
  readonly now?: () => number;
  readonly canvasEncoder?: CanvasEncoderLike;
  readonly fallbackCapture?: () => Promise<string | null>;
}

export interface CaptureStillWithFallbackResult {
  readonly frame: CleanCapturedFrame;
  readonly source: "in_app_stream" | "fallback_camera";
}

interface ImageCaptureCtorLike {
  new (track: unknown): {
    grabFrame(): Promise<VideoFrameSourceLike & { close?(): void }>;
  };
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

/**
 * Returns `true` if RGBA pixel data is blank (empty, all-transparent, all-black/all-zero,
 * or completely uniform single color with zero spatial contrast).
 */
export function isImageDataBlank(data: Uint8ClampedArray | ArrayLike<number>): boolean {
  const len = data.length;
  if (len < 4) return true;

  const pixelCount = Math.floor(len / 4);
  const stridePixels = Math.max(1, Math.floor(pixelCount / 2048));
  let anyNonZeroAlpha = false;
  let anyNonZeroRgb = false;
  let firstR = -1;
  let firstG = -1;
  let firstB = -1;
  let hasVariance = false;

  for (let px = 0; px < pixelCount; px += stridePixels) {
    const i = px * 4;
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const a = data[i + 3];

    if (a > 0) anyNonZeroAlpha = true;
    if (r > 0 || g > 0 || b > 0) anyNonZeroRgb = true;

    if (firstR < 0) {
      firstR = r;
      firstG = g;
      firstB = b;
    } else if (r !== firstR || g !== firstG || b !== firstB) {
      hasVariance = true;
    }

    if (anyNonZeroAlpha && anyNonZeroRgb && hasVariance) {
      return false;
    }
  }

  return true;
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
  const width = videoEl.videoWidth || videoEl.width || 0;
  const height = videoEl.videoHeight || videoEl.height || 0;
  if (width <= 0 || height <= 0) {
    throw new InAppCameraError(
      "CAPTURE_FAILED",
      "Camera video frame is not ready (zero dimensions).",
    );
  }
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

  if (typeof ctx.getImageData === "function") {
    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    if (isImageDataBlank(imageData.data)) {
      throw new InAppCameraError(
        "CAPTURE_FAILED",
        "Captured camera frame was blank (all-zero or uniform pixels).",
      );
    }
  }

  const dataUrl = canvas.toDataURL("image/jpeg", quality);
  if (!dataUrl || !dataUrl.startsWith("data:image/jpeg;base64,")) {
    throw new InAppCameraError(
      "CAPTURE_FAILED",
      "Canvas did not produce a JPEG data URL.",
    );
  }
  return dataUrl;
}

async function waitForVideoFrameReady(
  videoEl: HTMLVideoElement,
  timeoutMs: number,
): Promise<void> {
  if (videoEl.readyState >= 2 && videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
    return;
  }

  if (typeof videoEl.play === "function") {
    try {
      void Promise.resolve(videoEl.play()).catch(() => {});
    } catch {
      // Ignore autoplay/jsdom play restrictions
    }
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      videoEl.removeEventListener("loadeddata", onReady);
      videoEl.removeEventListener("loadedmetadata", onMetadata);
      videoEl.removeEventListener("canplay", onReady);
      videoEl.removeEventListener("playing", onReady);
      videoEl.removeEventListener("error", onError);
      clearTimeout(timer);
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onReady = () => {
      if (videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
        finish();
      }
    };
    const onMetadata = () => {
      if (videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
        finish();
      }
    };
    const onError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new InAppCameraError("CAPTURE_FAILED", "Offscreen camera video element failed to load."));
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      if (videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
        resolve();
      } else {
        reject(
          new InAppCameraError(
            "CAPTURE_FAILED",
            "Timed out waiting for a nonblank camera video frame.",
          ),
        );
      }
    }, Math.max(10, timeoutMs));

    videoEl.addEventListener("loadeddata", onReady);
    videoEl.addEventListener("loadedmetadata", onMetadata);
    videoEl.addEventListener("canplay", onReady);
    videoEl.addEventListener("playing", onReady);
    videoEl.addEventListener("error", onError);
  });
}

function getStreamPrimaryVideoTrack(stream: MediaStreamLike | null): MediaStreamTrackLike | null {
  if (!stream) return null;
  if (typeof stream.getVideoTracks === "function") {
    const videoTracks = stream.getVideoTracks();
    if (videoTracks.length > 0) return videoTracks[0];
  }
  const tracks = stream.getTracks();
  return tracks.find((t) => t.kind === "video") ?? tracks[0] ?? null;
}

/**
 * Renders the current video frame onto an offscreen canvas as JPEG, verifies the frame is
 * nonblank, and runs it through `reencodeStripExifToJpeg` + `stripJpegExifApp1` (`camera-exif.ts`)
 * to guarantee zero EXIF/GPS metadata on the returned bytes.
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
 * Sole rear-camera owner backed by `navigator.mediaDevices.getUserMedia`.
 * Replaces the external Android Camera Activity (`Camera.getPhoto`) as the primary
 * capture path during active Service Manager sessions to prevent Android WebView
 * compositor stalls and competing camera opens, while preserving graceful fallback
 * ONLY when `getUserMedia` is unavailable or denied.
 */
export class InAppCameraController {
  private readonly mediaDevices: MediaDevicesLike | null;
  private readonly minIntervalMs: number;
  private readonly frameReadyTimeoutMs: number;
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
    this.frameReadyTimeoutMs = Math.max(
      50,
      options?.frameReadyTimeoutMs ?? DEFAULT_FRAME_READY_TIMEOUT_MS,
    );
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

  getActiveVideoTrack(): MediaStreamTrackLike | null {
    return getStreamPrimaryVideoTrack(this.stream);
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
   * Captures a single nonblank EXIF-free JPEG still using the in-app `getUserMedia` camera as
   * the primary path. When Live Camera is OFF, opens a temporary stream, binds it to an
   * offscreen `<video>` (or uses `ImageCapture.grabFrame()`), waits for frame readiness,
   * validates the captured pixels are nonblank, strips EXIF, and unconditionally stops every
   * temporary `MediaStreamTrack` in `finally`. Falls back to `fallbackCapture` ONLY when
   * `getUserMedia` is unavailable or permission is denied.
   */
  async captureStillWithFallback(opts?: {
    readonly videoEl?: VideoFrameSourceLike | null;
    readonly quality?: number;
    readonly frameReadyTimeoutMs?: number;
  }): Promise<CaptureStillWithFallbackResult> {
    const quality = opts?.quality ?? 0.88;
    const timeoutMs = opts?.frameReadyTimeoutMs ?? this.frameReadyTimeoutMs;
    const hadStream = this.stream !== null;

    if (this.isSupported()) {
      let acquiredTemporary = false;
      let offscreenVideo: HTMLVideoElement | null = null;
      try {
        const activeStream = hadStream ? this.stream! : await this.start();
        acquiredTemporary = !hadStream;

        // 1. Prefer ImageCapture.grabFrame() for temporary off-screen stills when available
        //    and no custom canvas encoder override is installed.
        if (acquiredTemporary && !this.canvasEncoder) {
          const ImageCaptureCtor = (
            globalThis as unknown as { ImageCapture?: ImageCaptureCtorLike }
          ).ImageCapture;
          const videoTrack = getStreamPrimaryVideoTrack(activeStream);
          if (typeof ImageCaptureCtor === "function" && videoTrack) {
            let bitmap: (VideoFrameSourceLike & { close?(): void }) | null = null;
            try {
              const ic = new ImageCaptureCtor(videoTrack);
              if (typeof ic.grabFrame === "function") {
                bitmap = await ic.grabFrame();
                const frame = await captureFrameAsCleanJpeg(bitmap, { quality });
                this.lastCaptureAtMs = this.now();
                return { frame, source: "in_app_stream" };
              }
            } catch (icErr) {
              // If ImageCapture explicitly caught a blank frame, propagate immediately;
              // otherwise fall through to offscreen <video> binding.
              if (icErr instanceof InAppCameraError && /blank/i.test(icErr.message)) {
                throw icErr;
              }
            } finally {
              try {
                bitmap?.close?.();
              } catch {
                // Ignore bitmap close error
              }
            }
          }
        }

        // 2. Bind temporary stream to an offscreen <video> element and wait for frame readiness
        //    so we never draw an unbound/hidden <video> and upload a blank black JPEG.
        let sourceVideo: VideoFrameSourceLike;
        if (acquiredTemporary) {
          if (typeof document !== "undefined") {
            offscreenVideo = document.createElement("video");
            offscreenVideo.muted = true;
            offscreenVideo.autoplay = true;
            offscreenVideo.playsInline = true;
            offscreenVideo.setAttribute("playsinline", "true");
            offscreenVideo.style.display = "none";
            try {
              offscreenVideo.srcObject = activeStream as unknown as MediaProvider;
            } catch {
              // Non-native mock streams in jsdom may not satisfy HTMLMediaElement.srcObject setter
            }
            if (!this.canvasEncoder) {
              await waitForVideoFrameReady(offscreenVideo, timeoutMs);
            }
            sourceVideo = offscreenVideo;
          } else {
            sourceVideo = opts?.videoEl ?? { videoWidth: 640, videoHeight: 480 };
          }
        } else {
          sourceVideo = opts?.videoEl ?? { videoWidth: 640, videoHeight: 480 };
        }

        const frame = await captureFrameAsCleanJpeg(sourceVideo, {
          quality,
          canvasEncoder: this.canvasEncoder,
        });
        this.lastCaptureAtMs = this.now();
        return { frame, source: "in_app_stream" };
      } catch (err) {
        const shouldFallback =
          err instanceof InAppCameraError &&
          (err.code === "UNAVAILABLE" || err.code === "PERMISSION_DENIED");
        if (!shouldFallback || !this.fallbackCapture) {
          throw err;
        }
      } finally {
        if (offscreenVideo) {
          try {
            offscreenVideo.srcObject = null;
          } catch {
            // Ignore jsdom restrictions
          }
          if (typeof offscreenVideo.remove === "function") {
            offscreenVideo.remove();
          }
        }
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
