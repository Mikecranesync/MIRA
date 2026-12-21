// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Camera } from "@capacitor/camera";
import { ServiceManagerWorkspace } from "../ServiceManagerWorkspace";
import {
  HttpIntegratedServiceManagerClient,
  KEY_DEVICE_IDENTITY,
} from "../integrated-client";
import {
  InMemoryStorageBackend,
  hmacSha256BytesHex,
  sha256Hex,
} from "../local-storage";
import {
  createInitialServiceManagerState,
  serviceManagerReducer,
} from "../state-machine";
import {
  ServiceManagerBridgeError,
} from "../../plugins/service-manager-voice";
import { FakeServiceManagerVoicePlugin } from "../../plugins/service-manager-voice-fake";

vi.mock("../../plugins/build-config", () => ({
  resolveApiBase: vi.fn(async () => "https://app-staging.factorylm.com"),
}));

vi.mock("@capacitor/camera", () => ({
  Camera: {
    getPhoto: vi.fn(),
  },
  CameraResultType: { DataUrl: "dataUrl", Uri: "uri", Base64: "base64" },
  CameraSource: { Camera: "CAMERA", Prompt: "PROMPT", Photos: "PHOTOS" },
}));

const mockRenderPageAsImage = vi.fn(
  async (_pdf: unknown, page: number, _opts?: unknown) => `data:image/png;base64,PAGE_${page}_PNG`,
);
const mockGetPage = vi.fn(async () => ({
  getViewport: () => ({ width: 612, height: 792 }),
}));
const mockPdfDestroy = vi.fn(async () => {});
vi.mock("unpdf", () => ({
  getResolvedPDFJS: vi.fn(async () => ({
    getDocument: () => ({
      promise: Promise.resolve({
        numPages: 5,
        getPage: mockGetPage,
      }),
      destroy: mockPdfDestroy,
    }),
  })),
  renderPageAsImage: (pdf: unknown, page: number, opts?: unknown) =>
    mockRenderPageAsImage(pdf, page, opts),
}));

const SCOPE = { tenantId: "tenant-stg-1", userId: "tech-mike" };

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function makeLiveState(
  jobId: string,
  screen: "camera" | "manual" | "field_sheet" | "history" = "camera",
) {
  let st = createInitialServiceManagerState();
  st = serviceManagerReducer(st, {
    type: "RESERVATION_BOUND",
    attemptId: `att-${jobId}`,
    sessionId: `sess-${jobId}`,
    jobId,
    siteId: "site-default",
    assetId: "asset-vfd-1",
  });
  st = serviceManagerReducer(st, {
    type: "APPLY_FIELD_FRAME",
    frame: {
      v: 1,
      type: "snapshot",
      tenant: SCOPE.tenantId,
      site: "site-default",
      session: `sess-${jobId}`,
      job: jobId,
      seq: 1,
      job_revision: 1,
      safety_version: 0,
      site_hold_version: 0,
      asset_hold_version: 0,
      external_latch_version: 0,
      correction_fence_version: 0,
      open_correction_candidate_ids: [],
      lease_epoch: 0,
      lease_state: "none",
      unresolved_correction_fence: false,
      job_hold: "NONE",
      latched_external_hold: "NONE",
      effective_hold: "NONE",
      asset_id: "asset-vfd-1",
      asset_epoch: 1,
      fact_epoch: 1,
      observations: [],
      citations: [],
    },
  });
  st = serviceManagerReducer(st, { type: "FRAME_CONFIRMED_LIFT_VEIL" });
  return serviceManagerReducer(st, { type: "NAVIGATE", screen });
}

class MockWebSocket {
  static readonly OPEN = 1;
  readyState = MockWebSocket.OPEN;
  readonly url: string;
  readonly sent: string[] = [];
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    queueMicrotask(() => {
      this.onopen?.(new Event("open"));
    });
  }

  send(data: string): void {
    this.sent.push(data);
  }

  emitJson(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.({ code: 1000, reason: "" } as CloseEvent);
  }
}

describe("Option 2 Vertical TDD — Lane 3 Mobile Web (Unplugged Cloud, Camera, PDF, Reopen, Correction)", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  // -------------------------------------------------------------------------
  // Slice 3.1: Cloud Staging Client + Auto Device Enrollment + OFFLINE_SYNTHETIC_GRANT
  // -------------------------------------------------------------------------
  it("Slice 3.1a: persists per-install device identity, auto-enrolls once, signs cloud /api/voice/* requests without spoofed identity headers, retries enroll on DEVICE_IDENTITY_MISMATCH, and connects wss://<hub>/integrated/field", async () => {
    const backend = new InMemoryStorageBackend();
    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string; credentials?: RequestCredentials }> = [];
    let settingsAttempts = 0;
    let enrollCount = 0;

    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const method = String(init?.method ?? "GET").toUpperCase();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = typeof init?.body === "string" ? init.body : undefined;
      calls.push({ url, method, headers: { ...headers }, body, credentials: init?.credentials });

      if (url.endsWith("/api/voice/devices/enroll/")) {
        enrollCount += 1;
        const parsed = JSON.parse(body ?? "{}") as { device_id?: string; device_secret_hex?: string };
        return new Response(
          JSON.stringify({
            enrolled: true,
            device_id: parsed.device_id,
            tenant_id: SCOPE.tenantId,
            user_id: SCOPE.userId,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.endsWith("/api/voice/settings/")) {
        settingsAttempts += 1;
        // Simulate server restart / unknown device on 2nd call to verify auto re-enroll retry
        if (settingsAttempts === 2) {
          return new Response(
            JSON.stringify({ detail: "DEVICE_IDENTITY_MISMATCH", message: "Device not enrolled" }),
            { status: 403, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            integrated_voice_enabled: true,
            effective: { display_name: "Service Manager", mode: "integrated", etag: '"1"' },
            managed: { admin_locked: false },
          }),
          { status: 200, headers: { "Content-Type": "application/json", etag: '"1"' } },
        );
      }

      return new Response(JSON.stringify({ detail: "NOT_FOUND" }), { status: 404 });
    });

    const openedSockets: MockWebSocket[] = [];
    const client = new HttpIntegratedServiceManagerClient({
      baseUrl: "https://app-staging.factorylm.com",
      accountScope: SCOPE,
      storageBackend: backend,
      fetchImpl: fetchMock,
      webSocketFactory: (url) => {
        const ws = new MockWebSocket(url);
        openedSockets.push(ws);
        return ws as unknown as WebSocket;
      },
    });

    expect(client.isLocalFixture).toBe(false);

    // First signed call triggers auto-enroll first, then signed GET /api/voice/settings
    const bundle1 = await client.getSettings();
    expect(bundle1.integratedVoiceEnabled).toBe(true);
    expect(enrollCount).toBe(1);

    // Persisted device identity exists in osm.device_identity.v1 with 64-char hex secret
    const rawStored = backend.getItem(KEY_DEVICE_IDENTITY);
    expect(rawStored).toBeTruthy();
    const stored = JSON.parse(rawStored!) as { deviceId: string; deviceSecretHex: string };
    expect(stored.deviceId.length).toBeGreaterThanOrEqual(8);
    expect(stored.deviceSecretHex).toMatch(/^[0-9a-f]{64}$/);

    // Verify enroll request (cloud Hub uses trailingSlash: true)
    const enrollCall = calls[0];
    expect(enrollCall.url).toBe("https://app-staging.factorylm.com/api/voice/devices/enroll/");
    expect(enrollCall.method).toBe("POST");
    expect(enrollCall.credentials).toBe("include");
    expect(JSON.parse(enrollCall.body ?? "{}")).toEqual({
      device_id: stored.deviceId,
      device_secret_hex: stored.deviceSecretHex,
    });

    // Verify signed GET /api/voice/settings/ (trailing slash on Hub URL, NO trailing slash in HMAC canonical path)
    const signedCall = calls[1];
    expect(signedCall.url).toBe("https://app-staging.factorylm.com/api/voice/settings/");
    expect(signedCall.credentials).toBe("include");
    expect(signedCall.headers["X-Mira-Device-Id"]).toBe(stored.deviceId);
    expect(signedCall.headers["X-Mira-Device-Nonce"]).toBeTruthy();
    // MUST NEVER send identity/role headers on non-loopback cloud hosts
    expect(signedCall.headers["X-Mira-Tenant-Id"]).toBeUndefined();
    expect(signedCall.headers["X-Mira-User-Id"]).toBeUndefined();
    expect(signedCall.headers["X-Mira-Roles"]).toBeUndefined();
    expect(signedCall.headers["X-Mira-Entitled"]).toBeUndefined();
    expect(signedCall.headers["X-Mira-Site-Id"]).toBeUndefined();

    // Verify exact HMAC-SHA256 matches backend auth.py (bytes.fromhex(device_secret_hex))
    const expectedSig = hmacSha256BytesHex(
      hexToBytes(stored.deviceSecretHex),
      new TextEncoder().encode(
        `GET|/api/voice/settings|${signedCall.headers["X-Mira-Device-Nonce"]}|${sha256Hex("")}`,
      ),
    );
    expect(signedCall.headers["X-Mira-Device-Signature"]).toBe(expectedSig);

    // Second call receives 403 DEVICE_IDENTITY_MISMATCH -> auto re-enrolls once & succeeds
    const bundle2 = await client.getSettings();
    expect(bundle2.etag).toBe('"1"');
    expect(enrollCount).toBe(2);
    expect(settingsAttempts).toBe(3);

    // WebSocket connects to wss://<hub-host>/integrated/field with zero query creds and sends auth first frame
    const handle = client.openFieldSocket("tk_cloud_abc", {
      onSnapshot: () => {},
    });
    await waitFor(() => {
      expect(openedSockets.length).toBe(1);
      expect(openedSockets[0].url).toBe("wss://app-staging.factorylm.com/integrated/field");
      expect(openedSockets[0].sent).toContain(JSON.stringify({ type: "auth", ticket: "tk_cloud_abc" }));
    });
    handle.close();
  });

  it("Slice 3.1b: defaults to resolved Hub origin without USB fixture and handles native OFFLINE_SYNTHETIC_GRANT honestly while keeping live /integrated/field sheet synced", async () => {
    const backend = new InMemoryStorageBackend();
    const openedSockets: MockWebSocket[] = [];
    const origWebSocket = globalThis.WebSocket;
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = class extends MockWebSocket {
      constructor(url: string) {
        super(url);
        openedSockets.push(this);
      }
    };

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "https://app-staging.factorylm.com/api/voice/devices/enroll/") {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { device_id?: string };
        return new Response(
          JSON.stringify({ enrolled: true, device_id: parsed.device_id }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://app-staging.factorylm.com/api/voice/sessions/") {
        return new Response(
          JSON.stringify({
            attempt_id: "att_cloud_1",
            session_id: "sess_cloud_1",
            job_id: "job_cloud_1",
            site_id: "site-default",
            asset_id: "asset-vfd-1",
            status: "reserved",
            ws_ticket: "tk_cloud_live_1",
            grant: {
              token: "mira_grant_v1.offline_deterministic_token",
              identity: "tech-mike",
              expires_at: new Date(Date.now() + 120_000).toISOString(),
            },
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ detail: "NOT_FOUND" }), { status: 404 });
    });

    try {
      const plugin = new FakeServiceManagerVoicePlugin({
        capabilities: {
          integratedVoiceSupported: true,
          twilioSdkAvailable: true,
          coreTelecomAvailable: true,
          localFixtureAllowed: false,
        },
      });
      vi.spyOn(plugin, "connect").mockRejectedValue(
        new ServiceManagerBridgeError(
          "OFFLINE_SYNTHETIC_GRANT",
          "Offline $0 staging mode: Twilio VoIP SDK is packaged and ready, awaiting live Twilio grant.",
        ),
      );

      let latestPhase = "idle";
      let latestAudio = "disconnected";
      let latestSheet = "disconnected";

      render(
        <ServiceManagerWorkspace
          accountScope={SCOPE}
          voicePlugin={plugin}
          storageBackend={backend}
          onClose={() => {}}
          onStateChange={(s) => {
            latestPhase = s.callPhase;
            latestAudio = s.audioStatus;
            latestSheet = s.sheetStatus;
          }}
        />,
      );

      // Wait for resolveApiBase() to populate default cloud client, then tap Call
      await waitFor(() => {
        expect(screen.getByTestId("osm-primary-call-btn")).toBeTruthy();
      });
      // Give mount effect one microtask tick to resolve hubBaseUrl
      await act(async () => {
        await Promise.resolve();
      });

      fireEvent.click(screen.getByTestId("osm-primary-call-btn"));

      await waitFor(() => {
        expect(screen.getByTestId("osm-status-banner").textContent).toContain(
          "Twilio Voice SDK packaged & ready · Staging server in $0 offline mode · Live Field Sheet synced over Wi-Fi/cell",
        );
      });

      // MUST NEVER fake a connected live voice call
      expect(latestPhase).not.toBe("connected");
      expect(latestAudio).not.toBe("connected");

      // WebSocket to wss://app-staging.factorylm.com/integrated/field MUST stay open and receive live snapshot
      expect(openedSockets.length).toBe(1);
      expect(openedSockets[0].url).toBe("wss://app-staging.factorylm.com/integrated/field");
      act(() => {
        openedSockets[0].emitJson({
          v: 1,
          type: "snapshot",
          tenant: SCOPE.tenantId,
          site: "site-default",
          session: "sess_cloud_1",
          job: "job_cloud_1",
          seq: 1,
          job_revision: 1,
          safety_version: 0,
          site_hold_version: 0,
          asset_hold_version: 0,
          external_latch_version: 0,
          correction_fence_version: 0,
          open_correction_candidate_ids: [],
          lease_epoch: 0,
          lease_state: "none",
          unresolved_correction_fence: false,
          job_hold: "NONE",
          latched_external_hold: "NONE",
          effective_hold: "NONE",
          asset_id: "asset-vfd-1",
          asset_epoch: 1,
          fact_epoch: 1,
          observations: [],
          citations: [],
        });
      });

      await waitFor(() => {
        expect(latestSheet).toBe("live");
      });
    } finally {
      fetchSpy.mockRestore();
      (globalThis as unknown as { WebSocket: unknown }).WebSocket = origWebSocket;
    }
  });

  // -------------------------------------------------------------------------
  // Slice 3.2: Real Camera Capture + Canvas EXIF Strip + Upload (Screen 7)
  // -------------------------------------------------------------------------
  it("Slice 3.2a: captures via @capacitor/camera, strips EXIF APP1 metadata, uploads real JPEG to POST /api/voice/jobs/{id}/attachments, and renders thumbnail + SHA-256 + Private badge", async () => {
    // Build a synthetic JPEG containing an EXIF APP1 header (0xFF 0xE1 "Exif\0\0" GPS marker)
    // followed by minimal JPEG SOS/EOI bytes so we prove EXIF is genuinely stripped before upload.
    const jpegWithExif = new Uint8Array([
      0xff, 0xd8, // SOI
      0xff, 0xe1, 0x00, 0x10, // APP1 length 16
      0x45, 0x78, 0x69, 0x66, 0x00, 0x00, // "Exif\0\0"
      0x47, 0x50, 0x53, 0x2d, 0x4c, 0x41, 0x54, 0x31, // "GPS-LAT1"
      0xff, 0xdb, 0x00, 0x04, 0x00, 0x01, // DQT
      0xff, 0xd9, // EOI
    ]);
    let rawBin = "";
    for (const b of jpegWithExif) rawBin += String.fromCharCode(b);
    const exifDataUrl = `data:image/jpeg;base64,${btoa(rawBin)}`;

    vi.mocked(Camera.getPhoto).mockResolvedValueOnce({
      dataUrl: exifDataUrl,
      format: "jpeg",
      saved: false,
    } as never);

    let uploadedPayload: Record<string, unknown> | null = null;
    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/voice/devices/enroll/")) {
        return new Response(JSON.stringify({ enrolled: true }), { status: 200 });
      }
      if (url.endsWith("/api/voice/jobs/job-cam-1/attachments/")) {
        uploadedPayload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            attachment_id: "att_photo_99",
            job_id: "job-cam-1",
            filename: uploadedPayload.filename,
            content_type: uploadedPayload.content_type,
            size_bytes: 12,
            sha256: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
            is_private: true,
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ detail: "NOT_FOUND" }), { status: 404 });
    });

    const backend = new InMemoryStorageBackend();
    const client = new HttpIntegratedServiceManagerClient({
      baseUrl: "https://app-staging.factorylm.com",
      accountScope: SCOPE,
      storageBackend: backend,
      fetchImpl: fetchMock,
    });

    const st = makeLiveState("job-cam-1", "camera");

    render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={new FakeServiceManagerVoicePlugin()}
        storageBackend={backend}
        integratedClient={client}
        initialState={st}
        onClose={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Capture Still Photo/i }));

    await waitFor(() => {
      expect(Camera.getPhoto).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("osm-photo-preview-img")).toBeTruthy();
    });

    // Must NOT be the old hardcoded 1px PNG stub
    const previewImg = screen.getByTestId("osm-photo-preview-img") as HTMLImageElement;
    expect(previewImg.src).not.toContain("iVBORw0KGgo=");

    // Consent & attach
    fireEvent.click(screen.getByLabelText(/I consent to upload this sanitized still/i));
    fireEvent.click(screen.getByRole("button", { name: /Attach Photo/i }));

    await waitFor(() => {
      expect(uploadedPayload).not.toBeNull();
      expect(screen.getByTestId("osm-photo-sha256").textContent).toContain("a1b2c3d4");
      expect(screen.getByTestId("osm-photo-private-badge").textContent).toMatch(/Private/i);
    });

    // Verify uploaded bytes contain NO EXIF APP1 marker (0xFF 0xE1 "Exif\0\0")
    expect(uploadedPayload!.content_type).toBe("image/jpeg");
    expect(uploadedPayload!.is_private).toBe(true);
    const decodedBin = atob(String(uploadedPayload!.data_base64));
    expect(decodedBin).not.toContain("Exif\0\0");
    expect(decodedBin).not.toContain("GPS-LAT1");
  });

  it("Slice 3.2b: handles camera permission denial honestly without staging a fake photo", async () => {
    vi.mocked(Camera.getPhoto).mockRejectedValueOnce(new Error("User denied access to camera"));

    const st = makeLiveState("job-cam-2", "camera");

    render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={new FakeServiceManagerVoicePlugin()}
        storageBackend={new InMemoryStorageBackend()}
        integratedClient={null}
        initialState={st}
        onClose={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Capture Still Photo/i }));

    await waitFor(() => {
      expect(screen.getByTestId("osm-status-banner").textContent).toMatch(/Camera permission denied/i);
    });
    expect(screen.queryByTestId("osm-photo-preview-img")).toBeNull();
  });

  // -------------------------------------------------------------------------
  // Slice 3.3: Real OEM Manual PDF Viewer + Working Zoom + Prev/Next + Unavailable Notice
  // -------------------------------------------------------------------------
  it("Slice 3.3a: renders real PDF page via unpdf, visibly scales viewport with Zoom In/Out (75%..200%), and navigates Prev/Next pages", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]), {
        status: 200,
        headers: { "Content-Type": "application/pdf" },
      }),
    );

    try {
      let st = makeLiveState("job-pdf-1", "field_sheet");
      st = serviceManagerReducer(st, {
        type: "APPLY_FIELD_FRAME",
        frame: {
          v: 1,
          type: "snapshot",
          tenant: SCOPE.tenantId,
          site: "site-default",
          session: "sess-job-pdf-1",
          job: "job-pdf-1",
          seq: 2,
          job_revision: 2,
          safety_version: 0,
          site_hold_version: 0,
          asset_hold_version: 0,
          external_latch_version: 0,
          correction_fence_version: 0,
          open_correction_candidate_ids: [],
          lease_epoch: 0,
          lease_state: "none",
          unresolved_correction_fence: false,
          job_hold: "NONE",
          latched_external_hold: "NONE",
          effective_hold: "NONE",
          asset_id: "asset-vfd-1",
          asset_epoch: 1,
          fact_epoch: 1,
          observations: [],
          citations: [
            {
              id: "cit-pdf-1",
              model: "PowerFlex 525",
              edition: "520-UM001 Rev M",
              documentHash: "sha256:pf525doc",
              pageLabel: "p. 2",
              pageNumber: 2,
              fileUrl: "https://app-staging.factorylm.com/api/files/pf525.pdf",
              title: "Fault F004 Undervoltage",
              available: true,
              excerpt: "Verify DC bus voltage and 3-phase line input.",
              assetEpoch: 1,
              effectiveFactEpoch: 1,
            },
          ],
        },
      });
      st = serviceManagerReducer(st, { type: "FRAME_CONFIRMED_LIFT_VEIL" });
      st = serviceManagerReducer(st, { type: "OPEN_MANUAL", citationId: "cit-pdf-1" });

      render(
        <ServiceManagerWorkspace
          accountScope={SCOPE}
          voicePlugin={new FakeServiceManagerVoicePlugin()}
          storageBackend={new InMemoryStorageBackend()}
          integratedClient={null}
          initialState={st}
          onClose={() => {}}
        />,
      );

      // Wait for real unpdf rasterized page 2
      await waitFor(() => {
        const img = screen.getByTestId("osm-manual-pdf-page-img") as HTMLImageElement;
        expect(img.src).toContain("PAGE_2_PNG");
      });
      expect(screen.getByTestId("osm-manual-page-label").textContent).toContain("Page 2 of 5");

      // Working Zoom In / Zoom Out visibly updates viewport scale transform (100% -> 125% -> 150% -> 125%)
      const surface = screen.getByTestId("osm-manual-zoom-surface");
      expect(surface.style.transform).toBe("scale(1)");
      fireEvent.click(screen.getByRole("button", { name: /Zoom In/i }));
      expect(screen.getByTestId("osm-manual-zoom-value").textContent).toBe("125%");
      expect(screen.getByTestId("osm-manual-zoom-surface").style.transform).toBe("scale(1.25)");
      fireEvent.click(screen.getByRole("button", { name: /Zoom In/i }));
      expect(screen.getByTestId("osm-manual-zoom-value").textContent).toBe("150%");
      expect(screen.getByTestId("osm-manual-zoom-surface").style.transform).toBe("scale(1.5)");
      fireEvent.click(screen.getByRole("button", { name: /Zoom Out/i }));
      expect(screen.getByTestId("osm-manual-zoom-value").textContent).toBe("125%");

      // Prev / Next page controls re-render via unpdf
      fireEvent.click(screen.getByRole("button", { name: /Next Page/i }));
      await waitFor(() => {
        const img = screen.getByTestId("osm-manual-pdf-page-img") as HTMLImageElement;
        expect(img.src).toContain("PAGE_3_PNG");
      });
      expect(screen.getByTestId("osm-manual-page-label").textContent).toContain("Page 3 of 5");

      fireEvent.click(screen.getByRole("button", { name: /Prev Page/i }));
      await waitFor(() => {
        const img = screen.getByTestId("osm-manual-pdf-page-img") as HTMLImageElement;
        expect(img.src).toContain("PAGE_2_PNG");
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("Slice 3.3b: displays an honest unavailable-PDF notice when a citation has no downloadable file URL", () => {
    let st = makeLiveState("job-pdf-2", "field_sheet");
    st = serviceManagerReducer(st, {
      type: "APPLY_FIELD_FRAME",
      frame: {
        v: 1,
        type: "snapshot",
        tenant: SCOPE.tenantId,
        site: "site-default",
        session: "sess-job-pdf-2",
        job: "job-pdf-2",
        seq: 2,
        job_revision: 2,
        safety_version: 0,
        site_hold_version: 0,
        asset_hold_version: 0,
        external_latch_version: 0,
        correction_fence_version: 0,
        open_correction_candidate_ids: [],
        lease_epoch: 0,
        lease_state: "none",
        unresolved_correction_fence: false,
        job_hold: "NONE",
        latched_external_hold: "NONE",
        effective_hold: "NONE",
        asset_id: "asset-vfd-1",
        asset_epoch: 1,
        fact_epoch: 1,
        observations: [],
        citations: [
          {
            id: "cit-no-url",
            model: "ABB ACS150",
            edition: "3AFE68576032 Rev C",
            documentHash: "sha256:acs150",
            pageLabel: "p. 88",
            title: "F0001 Overcurrent",
            available: true,
            excerpt: "Check motor load, acceleration time, and cables.",
            assetEpoch: 1,
            effectiveFactEpoch: 1,
          },
        ],
      },
    });
    st = serviceManagerReducer(st, { type: "FRAME_CONFIRMED_LIFT_VEIL" });
    st = serviceManagerReducer(st, { type: "OPEN_MANUAL", citationId: "cit-no-url" });

    render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={new FakeServiceManagerVoicePlugin()}
        storageBackend={new InMemoryStorageBackend()}
        integratedClient={null}
        initialState={st}
        onClose={() => {}}
      />,
    );

    expect(screen.getByTestId("osm-manual-pdf-unavailable").textContent).toMatch(
      /no downloadable PDF/i,
    );
    expect(screen.queryByTestId("osm-manual-pdf-page-img")).toBeNull();
    // Verified excerpt still zooms visibly
    expect(screen.getByTestId("osm-manual-zoom-surface").textContent).toContain("Check motor load");
  });

  // -------------------------------------------------------------------------
  // Slice 3.4: Real Reopen Job (No Call), Real Isolated Correction Submit, & gateDurationMs
  // -------------------------------------------------------------------------
  it("Slice 3.4a: Reopen Job (No Call) fetches GET /api/voice/jobs/{id}/ and hydrates observations, citations, equipment, holds, and report grants without creating a voice session", async () => {
    const requestedUrls: string[] = [];
    const fetchMock: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.endsWith("/api/voice/devices/enroll/")) {
        return new Response(JSON.stringify({ enrolled: true }), { status: 200 });
      }
      if (url.endsWith("/api/voice/jobs/")) {
        return new Response(
          JSON.stringify({
            jobs: [
              {
                job_id: "job-hist-42",
                session_id: "sess-hist-42",
                asset_id: "pump-motor-42",
                created_at: "2026-12-20T12:00:00Z",
                effective_hold: "NONE",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/api/voice/jobs/job-hist-42/")) {
        return new Response(
          JSON.stringify({
            v: 1,
            type: "snapshot",
            tenant: SCOPE.tenantId,
            site: "site-default",
            session: "sess-hist-42",
            job: "job-hist-42",
            seq: 9,
            job_revision: 4,
            safety_version: 0,
            site_hold_version: 0,
            asset_hold_version: 0,
            external_latch_version: 0,
            correction_fence_version: 0,
            open_correction_candidate_ids: [],
            lease_epoch: 0,
            lease_state: "none",
            unresolved_correction_fence: false,
            job_hold: "NONE",
            latched_external_hold: "NONE",
            effective_hold: "NONE",
            asset_id: "pump-motor-42",
            asset_epoch: 2,
            fact_epoch: 3,
            shift_grant_generation: 3,
            management_grant_generation: 2,
            observations: [
              {
                id: "obs-reopen-1",
                asset_id: "pump-motor-42",
                text: "Checked motor windings — phase B open",
                provenance: "technician_report",
                saveStatus: "saved",
              },
            ],
            citations: [
              {
                id: "cit-reopen-1",
                model: "ABB ACS150",
                edition: "3AFE68576032",
                document_hash: "sha256:acs150",
                page_label: "p. 44",
                title: "Phase loss troubleshooting",
                available: true,
                excerpt: "Measure phase-to-phase resistance across U/V/W.",
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ detail: "NOT_FOUND" }), { status: 404 });
    });

    const backend = new InMemoryStorageBackend();
    const client = new HttpIntegratedServiceManagerClient({
      baseUrl: "https://app-staging.factorylm.com",
      accountScope: SCOPE,
      storageBackend: backend,
      fetchImpl: fetchMock,
    });
    const plugin = new FakeServiceManagerVoicePlugin();
    const connectSpy = vi.spyOn(plugin, "connect");

    let st = createInitialServiceManagerState();
    st = serviceManagerReducer(st, {
      type: "SET_HISTORY",
      history: [
        {
          jobId: "job-hist-42",
          sessionId: "sess-hist-42",
          assetLabel: "pump-motor-42",
          startedAtIso: "2026-12-20T12:00:00Z",
          effectiveHold: "NONE",
          status: "settled",
        },
      ],
    });
    st = serviceManagerReducer(st, { type: "NAVIGATE", screen: "history" });

    let latestState = st;
    render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={plugin}
        storageBackend={backend}
        integratedClient={client}
        initialState={st}
        onClose={() => {}}
        onStateChange={(next) => {
          latestState = next;
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Reopen Job \(No Call\)/i }));

    await waitFor(() => {
      expect(screen.getByTestId("osm-screen-field-sheet").textContent).toContain(
        "Checked motor windings — phase B open",
      );
      expect(screen.getByTestId("osm-screen-field-sheet").textContent).toContain("ABB ACS150");
    });

    expect(requestedUrls).toContain("https://app-staging.factorylm.com/api/voice/jobs/job-hist-42/");
    expect(requestedUrls.some((u) => u.includes("/api/voice/sessions"))).toBe(false);
    expect(connectSpy).not.toHaveBeenCalled();
    expect(latestState.callPhase).toBe("idle");
    expect(latestState.assetId).toBe("pump-motor-42");
    expect(latestState.shiftReport.grantGeneration).toBe(3);
    expect(latestState.managementReport.grantGeneration).toBe(2);
  });

  it("Slice 3.4b + F2: Isolated Correction reserves lease -> submits correct_equipment with top-level lease_epoch -> clears fence -> releases lease (even on 409 error)", async () => {
    let shouldFail = true;
    const callOrder: string[] = [];
    const opsSent: Record<string, unknown>[] = [];
    const clearsSent: Record<string, unknown>[] = [];
    let activeLeaseEpoch = 0;

    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.endsWith("/api/voice/devices/enroll/")) {
        return new Response(JSON.stringify({ enrolled: true }), { status: 200 });
      }
      if (url.endsWith("/api/voice/jobs/job-corr-1/lease/reserve/")) {
        callOrder.push("reserve");
        activeLeaseEpoch += 1;
        return new Response(
          JSON.stringify({
            lease_state: "lease_active",
            lease_epoch: activeLeaseEpoch,
            reservation_epoch: activeLeaseEpoch,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/api/voice/jobs/job-corr-1/lease/release/")) {
        callOrder.push("release");
        return new Response(
          JSON.stringify({
            v: 1,
            type: "snapshot",
            tenant: SCOPE.tenantId,
            site: "site-default",
            session: "sess-job-corr-1",
            job: "job-corr-1",
            seq: 6,
            job_revision: shouldFail ? 1 : 4,
            safety_version: 0,
            site_hold_version: 0,
            asset_hold_version: 0,
            external_latch_version: 0,
            correction_fence_version: 2,
            open_correction_candidate_ids: shouldFail ? ["cand_eq_7"] : [],
            lease_epoch: activeLeaseEpoch,
            lease_state: "none",
            unresolved_correction_fence: shouldFail,
            job_hold: "NONE",
            latched_external_hold: "NONE",
            effective_hold: "NONE",
            asset_id: shouldFail ? "asset-vfd-1" : "ABB ACS150",
            asset_epoch: shouldFail ? 1 : 2,
            fact_epoch: shouldFail ? 1 : 2,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/api/voice/jobs/job-corr-1/operations/")) {
        callOrder.push("submit");
        opsSent.push(body);
        if (body.lease_epoch !== activeLeaseEpoch) {
          return new Response(
            JSON.stringify({ detail: "LEASE_REVOKED", message: "No active correction lease" }),
            { status: 409 },
          );
        }
        if (shouldFail) {
          return new Response(
            JSON.stringify({
              detail: "CORRECTION_FENCE_STALE",
              message: "Correction fence version mismatch",
            }),
            { status: 409 },
          );
        }
        return new Response(
          JSON.stringify({
            applied: true,
            job_revision: 3,
            asset_epoch: 2,
            fact_epoch: 2,
            unresolved_correction_fence: true,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/api/voice/jobs/job-corr-1/correction-fence/clear/")) {
        callOrder.push("clear");
        clearsSent.push(body);
        return new Response(
          JSON.stringify({
            v: 1,
            type: "snapshot",
            tenant: SCOPE.tenantId,
            site: "site-default",
            session: "sess-job-corr-1",
            job: "job-corr-1",
            seq: 5,
            job_revision: 4,
            safety_version: 0,
            site_hold_version: 0,
            asset_hold_version: 0,
            external_latch_version: 0,
            correction_fence_version: 2,
            open_correction_candidate_ids: [],
            lease_epoch: activeLeaseEpoch,
            lease_state: "lease_active",
            unresolved_correction_fence: false,
            job_hold: "NONE",
            latched_external_hold: "NONE",
            effective_hold: "NONE",
            asset_id: "ABB ACS150",
            asset_epoch: 2,
            fact_epoch: 2,
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ detail: "NOT_FOUND" }), { status: 404 });
    });

    const backend = new InMemoryStorageBackend();
    const client = new HttpIntegratedServiceManagerClient({
      baseUrl: "https://app-staging.factorylm.com",
      accountScope: SCOPE,
      storageBackend: backend,
      fetchImpl: fetchMock,
    });

    let st = makeLiveState("job-corr-1", "field_sheet");
    st = serviceManagerReducer(st, {
      type: "SPOKEN_CORRECTION_DETECTED",
      candidateId: "cand_eq_7",
      correctionFenceVersion: 2,
    });

    render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={new FakeServiceManagerVoicePlugin()}
        storageBackend={backend}
        integratedClient={client}
        initialState={st}
        onClose={() => {}}
      />,
    );

    expect(screen.getByTestId("osm-isolated-correction")).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText("e.g. ABB ACS150"), {
      target: { value: "ABB ACS150 F0001" },
    });
    fireEvent.change(screen.getByPlaceholderText("e.g. 480 VAC"), {
      target: { value: "480 VAC" },
    });

    // First attempt rejected by server (409) -> MUST reserve -> submit -> release (finally) & stay on isolated correction
    fireEvent.click(screen.getByRole("button", { name: /Submit Correction/i }));
    await waitFor(() => {
      expect(screen.getByTestId("osm-status-banner").textContent).toContain(
        "Correction fence version mismatch",
      );
    });
    expect(callOrder).toEqual(["reserve", "submit", "release"]);
    expect(opsSent[0].lease_epoch).toBe(1);
    expect(screen.getByTestId("osm-isolated-correction")).toBeTruthy();

    // Second attempt succeeds -> reserve -> submit (lease_epoch: 2) -> clear -> release & exits isolated surface
    shouldFail = false;
    fireEvent.click(screen.getByRole("button", { name: /Submit Correction/i }));
    await waitFor(() => {
      expect(clearsSent.length).toBe(1);
      expect(screen.queryByTestId("osm-isolated-correction")).toBeNull();
    });

    expect(callOrder).toEqual(["reserve", "submit", "release", "reserve", "submit", "clear", "release"]);
    expect(opsSent[1].kind).toBe("correct_equipment");
    expect(opsSent[1].lease_epoch).toBe(2);
    expect((opsSent[1].payload as Record<string, unknown>).model).toBe("ABB ACS150 F0001");
    expect(clearsSent[0]).toMatchObject({
      resolved_candidate_ids: ["cand_eq_7"],
      expected_correction_fence_version: 2,
    });
  });

  it("Slice 3.4c: passes gateDurationMs & gateUntilEpochMs to setPlaybackGate and preserves no-trailing-slash on loopback URLs", async () => {
    // 1. Verify loopback 127.0.0.1 keeps NO trailing slash (per #70)
    const loopbackUrls: string[] = [];
    const loopbackClient = new HttpIntegratedServiceManagerClient({
      baseUrl: "http://127.0.0.1:18090",
      fetchImpl: vi.fn(async (input) => {
        loopbackUrls.push(String(input));
        return new Response(
          JSON.stringify({
            integrated_voice_enabled: true,
            effective: { display_name: "Service Manager", mode: "integrated", etag: '"1"' },
            managed: { admin_locked: false },
          }),
          { status: 200 },
        );
      }),
    });
    await loopbackClient.getSettings();
    expect(loopbackUrls[0]).toBe("http://127.0.0.1:18090/api/voice/settings");

    // 2. Verify setPlaybackGate receives gateDurationMs + gateUntilEpochMs on sheet_ack_granted
    const openedSockets: MockWebSocket[] = [];
    const plugin = new FakeServiceManagerVoicePlugin({
      capabilities: {
        integratedVoiceSupported: true,
        twilioSdkAvailable: true,
        coreTelecomAvailable: true,
      },
    });
    const gateSpy = vi.spyOn(plugin, "setPlaybackGate").mockResolvedValue({
      playbackGate: "open",
      readinessGeneration: 1,
      lastRenewalSeq: 1,
      veilRaised: false,
    });

    const cloudClient = new HttpIntegratedServiceManagerClient({
      baseUrl: "https://app-staging.factorylm.com",
      accountScope: SCOPE,
      storageBackend: new InMemoryStorageBackend(),
      fetchImpl: vi.fn(async (input) => {
        const url = String(input);
        if (url.endsWith("/api/voice/devices/enroll/")) {
          return new Response(JSON.stringify({ enrolled: true }), { status: 200 });
        }
        if (url.endsWith("/api/voice/sessions/")) {
          return new Response(
            JSON.stringify({
              attempt_id: "att_gate_1",
              session_id: "sess_gate_1",
              job_id: "job_gate_1",
              site_id: "site-default",
              asset_id: "asset-vfd-1",
              status: "reserved",
              ws_ticket: "tk_gate_1",
              grant: {
                token: "eyJhbGciOiJIUzI1NiJ9.eyJpc3MiOiJTSzEyMyJ9.sig",
                identity: "tech-mike",
                expires_at: new Date(Date.now() + 120_000).toISOString(),
              },
            }),
            { status: 201 },
          );
        }
        return new Response(JSON.stringify({ detail: "NOT_FOUND" }), { status: 404 });
      }),
      webSocketFactory: (url) => {
        const ws = new MockWebSocket(url);
        openedSockets.push(ws);
        return ws as unknown as WebSocket;
      },
    });

    render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={plugin}
        storageBackend={new InMemoryStorageBackend()}
        integratedClient={cloudClient}
        onClose={() => {}}
      />,
    );

    fireEvent.click(screen.getByTestId("osm-primary-call-btn"));

    await waitFor(() => {
      expect(openedSockets.length).toBe(1);
    });

    act(() => {
      openedSockets[0].emitJson({
        type: "sheet_ack_granted",
        renewal_seq: 1,
        readiness_generation: 1,
        granted_audio_ttl_ms: 3500,
        granted_display_ttl_ms: 5000,
        server_lease_expires_at_ms: Date.now() + 5000,
        mediaBoundaryProof: "a".repeat(64),
      });
    });

    await waitFor(() => {
      expect(gateSpy).toHaveBeenCalledTimes(1);
    });
    const gateArg = gateSpy.mock.calls[0][0];
    expect(gateArg.gateDurationMs).toBe(3500);
    expect(typeof gateArg.gateUntilEpochMs).toBe("number");
    expect(gateArg.gateUntilEpochMs).toBeGreaterThan(Date.now() - 1000);
  });

  // -------------------------------------------------------------------------
  // F3: Same-Origin PDF Cookie Guard
  // -------------------------------------------------------------------------
  it("F3 security guard: omits session cookies on external OEM PDF URLs and includes credentials only for same-origin Hub URLs", async () => {
    const fetchCalls: Array<{ url: string; credentials?: RequestCredentials; headers?: HeadersInit }> = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      fetchCalls.push({
        url: String(input),
        credentials: init?.credentials,
        headers: init?.headers,
      });
      return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]), {
        status: 200,
        headers: { "Content-Type": "application/pdf" },
      });
    });

    try {
      // 1. External OEM URL -> MUST use credentials: "omit" and zero Cookie header
      let extState = makeLiveState("job-pdf-ext", "field_sheet");
      extState = serviceManagerReducer(extState, {
        type: "APPLY_FIELD_FRAME",
        frame: {
          v: 1,
          type: "snapshot",
          tenant: SCOPE.tenantId,
          site: "site-default",
          session: "sess-job-pdf-ext",
          job: "job-pdf-ext",
          seq: 2,
          job_revision: 2,
          safety_version: 0,
          site_hold_version: 0,
          asset_hold_version: 0,
          external_latch_version: 0,
          correction_fence_version: 0,
          open_correction_candidate_ids: [],
          lease_epoch: 0,
          lease_state: "none",
          unresolved_correction_fence: false,
          job_hold: "NONE",
          latched_external_hold: "NONE",
          effective_hold: "NONE",
          asset_id: "asset-vfd-1",
          asset_epoch: 1,
          fact_epoch: 1,
          observations: [],
          citations: [
            {
              id: "cit-ext",
              model: "Rockwell PF525",
              edition: "520-UM001",
              documentHash: "sha256:ext",
              pageLabel: "p. 1",
              pageNumber: 1,
              fileUrl: "https://oem.example.com/manual.pdf",
              title: "External OEM PDF",
              available: true,
              assetEpoch: 1,
              effectiveFactEpoch: 1,
            },
          ],
        },
      });
      extState = serviceManagerReducer(extState, { type: "FRAME_CONFIRMED_LIFT_VEIL" });
      extState = serviceManagerReducer(extState, { type: "OPEN_MANUAL", citationId: "cit-ext" });

      render(
        <ServiceManagerWorkspace
          accountScope={SCOPE}
          voicePlugin={new FakeServiceManagerVoicePlugin()}
          storageBackend={new InMemoryStorageBackend()}
          integratedClient={null}
          initialState={extState}
          onClose={() => {}}
        />,
      );

      await waitFor(() => {
        expect(screen.getByTestId("osm-manual-pdf-page-img")).toBeTruthy();
      });
      expect(fetchCalls[0].url).toBe("https://oem.example.com/manual.pdf");
      expect(fetchCalls[0].credentials).toBe("omit");
      expect(JSON.stringify(fetchCalls[0].headers ?? {})).not.toMatch(/cookie/i);

      cleanup();

      // 2. Same-origin Hub URL (https://app-staging.factorylm.com) -> MUST use credentials: "include"
      let sameState = makeLiveState("job-pdf-same", "field_sheet");
      sameState = serviceManagerReducer(sameState, {
        type: "APPLY_FIELD_FRAME",
        frame: {
          v: 1,
          type: "snapshot",
          tenant: SCOPE.tenantId,
          site: "site-default",
          session: "sess-job-pdf-same",
          job: "job-pdf-same",
          seq: 2,
          job_revision: 2,
          safety_version: 0,
          site_hold_version: 0,
          asset_hold_version: 0,
          external_latch_version: 0,
          correction_fence_version: 0,
          open_correction_candidate_ids: [],
          lease_epoch: 0,
          lease_state: "none",
          unresolved_correction_fence: false,
          job_hold: "NONE",
          latched_external_hold: "NONE",
          effective_hold: "NONE",
          asset_id: "asset-vfd-1",
          asset_epoch: 1,
          fact_epoch: 1,
          observations: [],
          citations: [
            {
              id: "cit-same",
              model: "Rockwell PF525",
              edition: "520-UM001",
              documentHash: "sha256:same",
              pageLabel: "p. 1",
              pageNumber: 1,
              fileUrl: "https://app-staging.factorylm.com/api/files/pf525.pdf",
              title: "Hub OEM PDF",
              available: true,
              assetEpoch: 1,
              effectiveFactEpoch: 1,
            },
          ],
        },
      });
      sameState = serviceManagerReducer(sameState, { type: "FRAME_CONFIRMED_LIFT_VEIL" });
      sameState = serviceManagerReducer(sameState, { type: "OPEN_MANUAL", citationId: "cit-same" });

      render(
        <ServiceManagerWorkspace
          accountScope={SCOPE}
          voicePlugin={new FakeServiceManagerVoicePlugin()}
          storageBackend={new InMemoryStorageBackend()}
          integratedClient={null}
          initialState={sameState}
          onClose={() => {}}
        />,
      );

      await waitFor(() => {
        expect(screen.getByTestId("osm-manual-pdf-page-img")).toBeTruthy();
      });
      expect(fetchCalls[1].url).toBe("https://app-staging.factorylm.com/api/files/pf525.pdf");
      expect(fetchCalls[1].credentials).toBe("include");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  // -------------------------------------------------------------------------
  // C1 + C2 + C3: Real Pixel Unplugged Cloud Fixes
  // -------------------------------------------------------------------------
  it("C1+C2+C3 Pixel cloud fixes: listJobs reads row.job/row.session, Save Settings uses fresh remote ETag over stale local managedVersion, and Audio pill renders 'SDK Ready ($0)' when SDK is packaged", async () => {
    const putIfMatchHeaders: string[] = [];
    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (url.endsWith("/api/voice/devices/enroll/")) {
        return new Response(JSON.stringify({ enrolled: true }), { status: 200 });
      }
      if (url.endsWith("/api/voice/jobs/")) {
        // Real backend snapshot row shape uses `job` & `session` (NOT `job_id`/`session_id`)
        return new Response(
          JSON.stringify({
            jobs: [
              {
                job: "ijob_real_backend_1",
                session: "isess_real_backend_1",
                asset_id: "ABB-ACS150",
                created_at: "2026-12-20T18:30:00Z",
                effective_hold: "NONE",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/api/voice/settings/") && (init?.method ?? "GET") === "GET") {
        return new Response(
          JSON.stringify({
            integrated_voice_enabled: true,
            effective: { display_name: "Service Manager", mode: "integrated", etag: '"0"' },
            managed: { admin_locked: false },
          }),
          { status: 200, headers: { etag: '"0"' } },
        );
      }
      if (url.endsWith("/api/voice/settings/") && init?.method === "PUT") {
        putIfMatchHeaders.push(headers["If-Match"] ?? "");
        if (headers["If-Match"] !== '"0"') {
          return new Response(
            JSON.stringify({ detail: "ETAG_MISMATCH", message: "If-Match version 1 does not match current version 0" }),
            { status: 412 },
          );
        }
        return new Response(JSON.stringify({ etag: '"1"' }), { status: 200, headers: { etag: '"1"' } });
      }
      if (url.endsWith("/api/voice/sessions/")) {
        return new Response(
          JSON.stringify({
            attempt_id: "att_c3",
            session_id: "sess_c3",
            job_id: "job_c3",
            site_id: "site-default",
            asset_id: "unassigned",
            status: "reserved",
            ws_ticket: "tk_c3",
            grant: {
              token: "mira_grant_v1.offline",
              identity: "tech-mike",
              expires_at: new Date(Date.now() + 120_000).toISOString(),
            },
          }),
          { status: 201 },
        );
      }
      return new Response(JSON.stringify({ detail: "NOT_FOUND" }), { status: 404 });
    });

    const backend = new InMemoryStorageBackend();
    const client = new HttpIntegratedServiceManagerClient({
      baseUrl: "https://app-staging.factorylm.com",
      accountScope: SCOPE,
      storageBackend: backend,
      fetchImpl: fetchMock,
      webSocketFactory: (url) => new MockWebSocket(url) as unknown as WebSocket,
    });

    // C1: listJobs() must hydrate `jobId` and `sessionId` from real backend `{ job, session }` rows
    const jobs = await client.listJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0].jobId).toBe("ijob_real_backend_1");
    expect(jobs[0].sessionId).toBe("isess_real_backend_1");

    // C2: Save Settings with stale local managedVersion '"1"' must send fresh server etag '"0"'
    let st = createInitialServiceManagerState({
      displayName: "Service Manager",
      mode: "integrated_mira",
      primaryPhoneE164: "",
      secondaryContactName: "Plant Control",
      secondaryContactPhoneE164: "",
      preferredAudioRoute: "earpiece",
      scope: "personal",
      managedLocked: false,
      managedVersion: '"1"', // stale ETag from prior local fixture backend
      managedStaleOffline: false,
    });
    st = serviceManagerReducer(st, { type: "NAVIGATE", screen: "settings" });

    const plugin = new FakeServiceManagerVoicePlugin({
      capabilities: {
        integratedVoiceSupported: true,
        twilioSdkAvailable: true,
        coreTelecomAvailable: true,
        voiceSdkPackaged: true,
      },
    });
    vi.spyOn(plugin, "connect").mockRejectedValue(
      new ServiceManagerBridgeError("OFFLINE_SYNTHETIC_GRANT", "Offline $0 staging mode"),
    );

    render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={plugin}
        storageBackend={backend}
        integratedClient={client}
        initialState={st}
        onClose={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Save Settings/i }));
    await waitFor(() => {
      expect(screen.getByTestId("osm-status-banner").textContent).toBe("Settings saved and synced.");
    });
    expect(putIfMatchHeaders).toEqual(['"0"']);

    // C3: On OFFLINE_SYNTHETIC_GRANT with packaged Twilio SDK, Audio pill shows "SDK Ready ($0)" (not "No VoIP SDK")
    fireEvent.click(screen.getByRole("button", { name: "Home" }));
    fireEvent.click(screen.getByTestId("osm-primary-call-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("osm-status-banner").textContent).toContain("Twilio Voice SDK packaged & ready");
      expect(screen.getByTestId("osm-workspace").textContent).toContain("Audio: SDK Ready ($0)");
    });
  });

  // -------------------------------------------------------------------------
  // Live Voice Pre-Flight: Periodic 2000ms sheet_ack Renewal Heartbeat
  // -------------------------------------------------------------------------
  it("Live voice heartbeat: periodically renews sheet_ack every 2000ms with monotonic renewal_seq while clean, and stops immediately on hold/fence/close", async () => {
    vi.useFakeTimers();
    try {
      const openedSockets: MockWebSocket[] = [];
      const plugin = new FakeServiceManagerVoicePlugin({
        capabilities: {
          integratedVoiceSupported: true,
          twilioSdkAvailable: true,
          coreTelecomAvailable: true,
          voiceSdkPackaged: true,
        },
      });
      const client = new HttpIntegratedServiceManagerClient({
        baseUrl: "https://app-staging.factorylm.com",
        accountScope: SCOPE,
        storageBackend: new InMemoryStorageBackend(),
        fetchImpl: vi.fn(async (input) => {
          const url = String(input);
          if (url.endsWith("/api/voice/devices/enroll/")) {
            return new Response(JSON.stringify({ enrolled: true }), { status: 200 });
          }
          if (url.endsWith("/api/voice/sessions/")) {
            return new Response(
              JSON.stringify({
                attempt_id: "att_hb_1",
                session_id: "sess_hb_1",
                job_id: "job_hb_1",
                site_id: "site-default",
                asset_id: "asset-vfd-1",
                status: "reserved",
                ws_ticket: "tk_hb_1",
                grant: {
                  token: "eyJhbGciOiJIUzI1NiJ9.eyJpc3MiOiJTSzEyMyJ9.sig",
                  identity: "tech-mike",
                  expires_at: new Date(Date.now() + 120_000).toISOString(),
                },
              }),
              { status: 201 },
            );
          }
          return new Response(JSON.stringify({ detail: "NOT_FOUND" }), { status: 404 });
        }),
        webSocketFactory: (url) => {
          const ws = new MockWebSocket(url);
          openedSockets.push(ws);
          return ws as unknown as WebSocket;
        },
      });

      const { unmount } = render(
        <ServiceManagerWorkspace
          accountScope={SCOPE}
          voicePlugin={plugin}
          storageBackend={new InMemoryStorageBackend()}
          integratedClient={client}
          onClose={() => {}}
        />,
      );

      fireEvent.click(screen.getByTestId("osm-primary-call-btn"));
      // Flush async start call promises
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(openedSockets).toHaveLength(1);
      const ws = openedSockets[0];

      // Emit a clean snapshot -> immediate sheet_ack (renewal_seq: 1)
      act(() => {
        ws.emitJson({
          v: 1,
          type: "snapshot",
          tenant: SCOPE.tenantId,
          site: "site-default",
          session: "sess_hb_1",
          job: "job_hb_1",
          seq: 1,
          job_revision: 1,
          safety_version: 0,
          site_hold_version: 0,
          asset_hold_version: 0,
          external_latch_version: 0,
          correction_fence_version: 0,
          open_correction_candidate_ids: [],
          lease_epoch: 0,
          lease_state: "none",
          unresolved_correction_fence: false,
          job_hold: "NONE",
          latched_external_hold: "NONE",
          effective_hold: "NONE",
          asset_id: "asset-vfd-1",
          asset_epoch: 1,
          fact_epoch: 1,
        });
      });

      const getSheetAcks = () =>
        ws.sent
          .map((s) => JSON.parse(s) as Record<string, unknown>)
          .filter((m) => m.type === "sheet_ack");

      expect(getSheetAcks()).toHaveLength(1);
      expect(getSheetAcks()[0].renewal_seq).toBe(1);

      // Advance 2000ms -> renewal_seq: 2; advance another 2000ms -> renewal_seq: 3
      act(() => {
        vi.advanceTimersByTime(2000);
      });
      expect(getSheetAcks()).toHaveLength(2);
      expect(getSheetAcks()[1].renewal_seq).toBe(2);

      act(() => {
        vi.advanceTimersByTime(2000);
      });
      expect(getSheetAcks()).toHaveLength(3);
      expect(getSheetAcks()[2].renewal_seq).toBe(3);

      // Spoken correction detected -> MUST immediately stop periodic sheet_ack renewals
      act(() => {
        ws.emitJson({
          type: "spoken_correction_detected",
          candidate_id: "cand_stop_hb",
          correction_fence_version: 1,
        });
        vi.advanceTimersByTime(6000);
      });
      expect(getSheetAcks()).toHaveLength(3);

      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  // -------------------------------------------------------------------------
  // L2: Intentional WebSocket close() must NOT fire onError and clobber bridge errors
  // -------------------------------------------------------------------------
  it("L2 WebSocket close guard: suppresses onError and onClose after intentional close() so real native bridge errors stay visible", () => {
    const errors: string[] = [];
    const closes: number[] = [];
    let rawWs: MockWebSocket | null = null;

    const client = new HttpIntegratedServiceManagerClient({
      baseUrl: "https://app-staging.factorylm.com",
      accountScope: SCOPE,
      storageBackend: new InMemoryStorageBackend(),
      webSocketFactory: (url) => {
        rawWs = new MockWebSocket(url);
        // Simulate Android WebView firing onerror when closing a still-connecting WS
        const origClose = rawWs.close.bind(rawWs);
        rawWs.close = () => {
          rawWs!.onerror?.(new Event("error"));
          origClose();
        };
        return rawWs as unknown as WebSocket;
      },
    });

    const handle = client.openFieldSocket("tk_l2", {
      onSnapshot: () => {},
      onError: (msg) => errors.push(msg),
      onClose: (code) => closes.push(code),
    });

    handle.close();
    expect(errors).toEqual([]);
    expect(closes).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // L3 + L3b: confirmRenderedFrame native veil lift + immediate post-connect sheet_ack
  // -------------------------------------------------------------------------
  it("L3+L3b live veil lift: calls confirmRenderedFrame after setPlaybackGate to lift native black veil and immediately re-sends sheet_ack with connect() readinessGeneration", async () => {
    const openedSockets: MockWebSocket[] = [];
    let resolveConnect!: (res: {
      attemptId: string;
      operationKey: string;
      accountGeneration: number;
      readinessGeneration: number;
      state: "connecting" | "connected";
    }) => void;

    const plugin = new FakeServiceManagerVoicePlugin({
      capabilities: {
        integratedVoiceSupported: true,
        twilioSdkAvailable: true,
        coreTelecomAvailable: true,
        voiceSdkPackaged: true,
      },
    });
    vi.spyOn(plugin, "connect").mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveConnect = resolve;
        }),
    );
    const gateSpy = vi.spyOn(plugin, "setPlaybackGate").mockResolvedValue({
      playbackGate: "open",
      readinessGeneration: 2,
      lastRenewalSeq: 2,
      veilRaised: true,
    });
    const confirmSpy = vi.spyOn(plugin, "confirmRenderedFrame").mockResolvedValue({
      confirmed: true,
      veilRaised: false,
      readinessGeneration: 2,
    });

    const client = new HttpIntegratedServiceManagerClient({
      baseUrl: "https://app-staging.factorylm.com",
      accountScope: SCOPE,
      storageBackend: new InMemoryStorageBackend(),
      fetchImpl: vi.fn(async (input) => {
        const url = String(input);
        if (url.endsWith("/api/voice/devices/enroll/")) {
          return new Response(JSON.stringify({ enrolled: true }), { status: 200 });
        }
        if (url.endsWith("/api/voice/sessions/")) {
          return new Response(
            JSON.stringify({
              attempt_id: "att_l3_1",
              session_id: "sess_l3_1",
              job_id: "job_l3_1",
              site_id: "site-default",
              asset_id: "asset-vfd-1",
              status: "reserved",
              ws_ticket: "tk_l3_1",
              grant: {
                token: "eyJhbGciOiJIUzI1NiJ9.eyJpc3MiOiJTSzEyMyJ9.sig",
                identity: "tech-mike",
                expires_at: new Date(Date.now() + 120_000).toISOString(),
              },
            }),
            { status: 201 },
          );
        }
        return new Response(JSON.stringify({ detail: "NOT_FOUND" }), { status: 404 });
      }),
      webSocketFactory: (url) => {
        const ws = new MockWebSocket(url);
        openedSockets.push(ws);
        return ws as unknown as WebSocket;
      },
    });

    let latestVeilRaised = true;
    render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={plugin}
        storageBackend={new InMemoryStorageBackend()}
        integratedClient={client}
        onClose={() => {}}
        onStateChange={(s) => {
          latestVeilRaised = s.proceduralVeilRaised;
        }}
      />,
    );

    fireEvent.click(screen.getByTestId("osm-primary-call-btn"));

    await waitFor(() => {
      expect(openedSockets).toHaveLength(1);
      expect(typeof resolveConnect).toBe("function");
    });

    const ws = openedSockets[0];
    const getSheetAcks = () =>
      ws.sent
        .map((s) => JSON.parse(s) as Record<string, unknown>)
        .filter((m) => m.type === "sheet_ack");

    // Clean snapshot arrives BEFORE connect() finishes (uses readiness_generation: 1)
    act(() => {
      ws.emitJson({
        v: 1,
        type: "snapshot",
        tenant: SCOPE.tenantId,
        site: "site-default",
        session: "sess_l3_1",
        job: "job_l3_1",
        seq: 1,
        job_revision: 1,
        safety_version: 0,
        site_hold_version: 0,
        asset_hold_version: 0,
        external_latch_version: 0,
        correction_fence_version: 0,
        open_correction_candidate_ids: [],
        lease_epoch: 0,
        lease_state: "none",
        unresolved_correction_fence: false,
        job_hold: "NONE",
        latched_external_hold: "NONE",
        effective_hold: "NONE",
        asset_id: "asset-vfd-1",
        asset_epoch: 1,
        fact_epoch: 1,
      });
    });
    expect(getSheetAcks()).toHaveLength(1);
    expect(getSheetAcks()[0].readiness_generation).toBe(1);

    // L3b: connect() resolves with bumped readinessGeneration: 2 -> MUST immediately send fresh sheet_ack with gen 2!
    await act(async () => {
      resolveConnect({
        attemptId: "att_l3_1",
        operationKey: "op_l3",
        accountGeneration: 1,
        readinessGeneration: 2,
        state: "connecting",
      });
      await Promise.resolve();
    });

    await waitFor(() => {
      const acks = getSheetAcks();
      expect(acks).toHaveLength(2);
      expect(acks[1].readiness_generation).toBe(2);
    });

    // L3: sheet_ack_granted -> setPlaybackGate -> confirmRenderedFrame -> native + React veil lifted!
    act(() => {
      ws.emitJson({
        type: "sheet_ack_granted",
        renewal_seq: 2,
        readiness_generation: 2,
        granted_audio_ttl_ms: 3500,
        granted_display_ttl_ms: 5000,
        server_lease_expires_at_ms: Date.now() + 5000,
        mediaBoundaryProof: "b".repeat(64),
      });
    });

    await waitFor(() => {
      expect(gateSpy).toHaveBeenCalledTimes(1);
      expect(confirmSpy).toHaveBeenCalledTimes(1);
      expect(latestVeilRaised).toBe(false);
    });

    expect(confirmSpy.mock.calls[0][0]).toMatchObject({
      expectedAttemptId: "att_l3_1",
      expectedReadinessGeneration: 2,
      effectiveHold: "NONE",
      unresolvedCorrectionFence: false,
      leaseState: "none",
      jobId: "job_l3_1",
    });
  });
});
