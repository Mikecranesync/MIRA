// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Camera } from "@capacitor/camera";
import { ServiceManagerWorkspace } from "../ServiceManagerWorkspace";
import { HttpIntegratedServiceManagerClient } from "../integrated-client";
import { InMemoryStorageBackend } from "../local-storage";
import {
  createInitialServiceManagerState,
  serviceManagerReducer,
} from "../state-machine";
import { ServiceManagerBridgeError } from "../../plugins/service-manager-voice";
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

const SCOPE = { tenantId: "tenant-stg-1", userId: "tech-mike" };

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

function makeMinimalJpegDataUrl(): string {
  const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x04, 0x00, 0x01, 0xff, 0xd9]);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return `data:image/jpeg;base64,${btoa(bin)}`;
}

function makeCleanSnapshot(jobId: string, sessionId: string, seq = 1) {
  return {
    v: 1,
    type: "snapshot",
    tenant: SCOPE.tenantId,
    site: "site-default",
    session: sessionId,
    job: jobId,
    seq,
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
  };
}

describe("Slice 1 TDD — Camera Checkmark Black-Screen Freeze Fix (React/TS)", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("Slice 1a: wraps Camera.getPhoto in beginCameraCapture({ graceMs: 30000 }) / endCameraCapture() on both success and cancel", async () => {
    const callOrder: string[] = [];
    const plugin = new FakeServiceManagerVoicePlugin();

    const beginSpy = vi.spyOn(plugin, "beginCameraCapture").mockImplementation(async (opts) => {
      callOrder.push(`begin:${opts?.graceMs ?? "default"}`);
      return { active: true, graceMs: opts?.graceMs ?? 30_000, graceUntilMonoMs: Date.now() + 30_000 };
    });
    const endSpy = vi.spyOn(plugin, "endCameraCapture").mockImplementation(async () => {
      callOrder.push("end");
      return { active: false };
    });

    vi.mocked(Camera.getPhoto).mockImplementationOnce(async () => {
      callOrder.push("getPhoto:ok");
      return { dataUrl: makeMinimalJpegDataUrl(), format: "jpeg", saved: false } as never;
    });

    let st = createInitialServiceManagerState();
    st = serviceManagerReducer(st, {
      type: "RESERVATION_BOUND",
      attemptId: "att-cam-wrap",
      sessionId: "sess-cam-wrap",
      jobId: "job-cam-wrap",
      siteId: "site-default",
      assetId: "asset-vfd-1",
    });
    st = serviceManagerReducer(st, {
      type: "APPLY_FIELD_FRAME",
      frame: makeCleanSnapshot("job-cam-wrap", "sess-cam-wrap") as never,
    });
    st = serviceManagerReducer(st, { type: "FRAME_CONFIRMED_LIFT_VEIL" });
    st = serviceManagerReducer(st, { type: "NAVIGATE", screen: "camera" });

    render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={plugin}
        storageBackend={new InMemoryStorageBackend()}
        integratedClient={null}
        initialState={st}
        onClose={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Capture Still Photo/i }));
    await waitFor(() => {
      expect(screen.getByTestId("osm-photo-preview-img")).toBeTruthy();
    });

    expect(beginSpy).toHaveBeenCalledWith({ graceMs: 30_000 });
    expect(endSpy).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual(["begin:30000", "getPhoto:ok", "end"]);

    // Cancel staged photo, then simulate Camera.getPhoto throwing cancel error -> endCameraCapture MUST still run!
    fireEvent.click(screen.getByRole("button", { name: /^Cancel$/i }));
    vi.mocked(Camera.getPhoto).mockImplementationOnce(async () => {
      callOrder.push("getPhoto:cancel");
      throw new Error("User cancelled photos app");
    });

    fireEvent.click(screen.getByRole("button", { name: /Capture Still Photo/i }));
    await waitFor(() => {
      expect(endSpy).toHaveBeenCalledTimes(2);
    });
    expect(callOrder).toEqual(["begin:30000", "getPhoto:ok", "end", "begin:30000", "getPhoto:cancel", "end"]);
  });

  it("Slice 1b: recovers from readiness_suppressed (and STALE_READINESS_GENERATION) after camera return, restores sheetStatus='live', lifts React veil, and preserves staged nameplate photo", async () => {
    const openedSockets: MockWebSocket[] = [];
    const plugin = new FakeServiceManagerVoicePlugin({
      capabilities: {
        integratedVoiceSupported: true,
        twilioSdkAvailable: true,
        coreTelecomAvailable: true,
        voiceSdkPackaged: true,
      },
    });

    const gateSpy = vi.spyOn(plugin, "setPlaybackGate");
    const confirmSpy = vi.spyOn(plugin, "confirmRenderedFrame");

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
              attempt_id: "att_cam_rec",
              session_id: "sess_cam_rec",
              job_id: "job_cam_rec",
              site_id: "site-default",
              asset_id: "asset-vfd-1",
              status: "reserved",
              ws_ticket: "tk_cam_rec",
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

    vi.mocked(Camera.getPhoto).mockResolvedValueOnce({
      dataUrl: makeMinimalJpegDataUrl(),
      format: "jpeg",
      saved: false,
    } as never);

    let latestState = createInitialServiceManagerState();
    render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={plugin}
        storageBackend={new InMemoryStorageBackend()}
        integratedClient={client}
        onClose={() => {}}
        onStateChange={(s) => {
          latestState = s;
        }}
      />,
    );

    // Start live call
    fireEvent.click(screen.getByTestId("osm-primary-call-btn"));
    await waitFor(() => {
      expect(openedSockets).toHaveLength(1);
    });
    const ws = openedSockets[0];

    const getSheetAcks = () =>
      ws.sent
        .map((s) => JSON.parse(s) as Record<string, unknown>)
        .filter((m) => m.type === "sheet_ack");

    // Initial clean snapshot -> sheet_ack -> sheet_ack_granted -> veil lifts
    act(() => {
      plugin.simulateMediaConnected();
      ws.emitJson(makeCleanSnapshot("job_cam_rec", "sess_cam_rec", 1));
    });
    await waitFor(() => {
      expect(getSheetAcks().length).toBeGreaterThanOrEqual(1);
    });
    const firstAck = getSheetAcks()[getSheetAcks().length - 1];
    act(() => {
      ws.emitJson({
        type: "sheet_ack_granted",
        renewal_seq: firstAck.renewal_seq,
        readiness_generation: firstAck.readiness_generation,
        granted_audio_ttl_ms: 3000,
        granted_display_ttl_ms: 5000,
        server_lease_expires_at_ms: Date.now() + 5000,
        mediaBoundaryProof: "a".repeat(64),
      });
    });

    await waitFor(() => {
      expect(latestState.proceduralVeilRaised).toBe(false);
      expect(latestState.sheetStatus).toBe("live");
    });

    // Verify decoupled audioGateDurationMs & displayGateDurationMs were passed to setPlaybackGate
    expect(gateSpy.mock.calls[0][0]).toMatchObject({
      audioGateDurationMs: 3000,
      displayGateDurationMs: 5000,
    });

    // Navigate to Camera and capture nameplate photo
    fireEvent.click(screen.getAllByRole("button", { name: /^Camera$/i })[0]);
    fireEvent.click(screen.getByRole("button", { name: /Capture Still Photo/i }));
    await waitFor(() => {
      expect(screen.getByTestId("osm-photo-preview-img")).toBeTruthy();
    });

    // Simulate camera >30s or non-camera backgrounding firing native readiness_suppressed (bumps readinessGen)
    const ackCountBeforeSuppress = getSheetAcks().length;
    await act(async () => {
      await plugin.suppressReadiness({
        expectedAccountScope: SCOPE,
        expectedAttemptId: "att_cam_rec",
        reason: "resume_deadline_check",
      });
    });

    // MUST immediately trigger a fresh sheet_ack with the bumped readinessGeneration (NO 2s deadlock!)
    await waitFor(() => {
      expect(getSheetAcks().length).toBeGreaterThan(ackCountBeforeSuppress);
    });
    const recoveryAck = getSheetAcks()[getSheetAcks().length - 1];
    expect(Number(recoveryAck.readiness_generation)).toBeGreaterThan(Number(firstAck.readiness_generation));

    // Also simulate a stale-generation sheet_ack_granted arriving first -> must retry with fresh sheet_ack instead of swallowing!
    const ackCountBeforeStale = getSheetAcks().length;
    act(() => {
      ws.emitJson({
        type: "sheet_ack_granted",
        renewal_seq: Number(recoveryAck.renewal_seq),
        readiness_generation: Number(firstAck.readiness_generation), // stale!
        granted_audio_ttl_ms: 3000,
        granted_display_ttl_ms: 5000,
        server_lease_expires_at_ms: Date.now() + 5000,
        mediaBoundaryProof: "c".repeat(64),
      });
    });
    await waitFor(() => {
      expect(getSheetAcks().length).toBeGreaterThan(ackCountBeforeStale);
    });

    const retriedAck = getSheetAcks()[getSheetAcks().length - 1];
    act(() => {
      ws.emitJson({
        type: "sheet_ack_granted",
        renewal_seq: retriedAck.renewal_seq,
        readiness_generation: retriedAck.readiness_generation,
        granted_audio_ttl_ms: 3000,
        granted_display_ttl_ms: 5000,
        server_lease_expires_at_ms: Date.now() + 5000,
        mediaBoundaryProof: "d".repeat(64),
      });
    });

    // React veil MUST lift, sheetStatus MUST return to "live", and staged nameplate photo MUST still be visible!
    await waitFor(() => {
      expect(confirmSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(latestState.sheetStatus).toBe("live");
      expect(latestState.proceduralVeilRaised).toBe(false);
      expect(screen.queryByTestId("osm-procedural-veil")).toBeNull();
      expect(screen.getByTestId("osm-photo-preview-img")).toBeTruthy();
    });
  });
});

describe("Slice 2 TDD — Call-Start Dead Air: Speakerphone Default, Call Ringing, & Handshake-Gated Greeting", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("Slice 2a: defaults connect() audio route to speakerphone, handles call_ringing -> connected -> greeting_ready, and stops ringback on greeting_ready", async () => {
    const openedSockets: MockWebSocket[] = [];
    const plugin = new FakeServiceManagerVoicePlugin({
      capabilities: {
        integratedVoiceSupported: true,
        twilioSdkAvailable: true,
        coreTelecomAvailable: true,
        voiceSdkPackaged: true,
      },
    });
    const connectSpy = vi.spyOn(plugin, "connect");
    const stopRingbackSpy = vi.spyOn(plugin, "stopRingback");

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
              attempt_id: "att_s2_1",
              session_id: "sess_s2_1",
              job_id: "job_s2_1",
              site_id: "site-default",
              asset_id: "asset-vfd-1",
              status: "reserved",
              ws_ticket: "tk_s2_1",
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

    let latestState = createInitialServiceManagerState();
    render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={plugin}
        storageBackend={new InMemoryStorageBackend()}
        integratedClient={client}
        onClose={() => {}}
        onStateChange={(s) => {
          latestState = s;
        }}
      />,
    );

    // Default preferred endpoint is speaker
    expect(latestState.endpoint).toBe("speaker");

    fireEvent.click(screen.getByTestId("osm-primary-call-btn"));
    await waitFor(() => {
      expect(connectSpy).toHaveBeenCalledTimes(1);
      expect(openedSockets).toHaveLength(1);
    });
    expect(connectSpy.mock.calls[0][0]).toMatchObject({ preferredEndpoint: "speaker" });

    // Native call_ringing event -> ringing state visible on Connecting screen
    act(() => {
      plugin.simulateRinging();
    });
    await waitFor(() => {
      expect(latestState.isRinging).toBe(true);
      expect(latestState.audioStatus).toBe("ringing");
      expect(screen.getByTestId("osm-screen-connecting").textContent).toMatch(/Ringing/i);
    });

    // Media connected + clean snapshot + sheet_ack_granted -> Active Call visible (awaiting MIRA greeting)
    const ws = openedSockets[0];
    act(() => {
      plugin.simulateMediaConnected();
      ws.emitJson(makeCleanSnapshot("job_s2_1", "sess_s2_1", 1));
    });
    await waitFor(() => {
      const acks = ws.sent.map((s) => JSON.parse(s)).filter((m) => m.type === "sheet_ack");
      expect(acks.length).toBeGreaterThanOrEqual(1);
    });
    const lastAck = ws.sent
      .map((s) => JSON.parse(s) as Record<string, unknown>)
      .filter((m) => m.type === "sheet_ack")
      .pop()!;
    act(() => {
      ws.emitJson({
        type: "sheet_ack_granted",
        renewal_seq: lastAck.renewal_seq,
        readiness_generation: lastAck.readiness_generation,
        granted_audio_ttl_ms: 3000,
        granted_display_ttl_ms: 5000,
        server_lease_expires_at_ms: Date.now() + 5000,
        mediaBoundaryProof: "e".repeat(64),
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId("osm-screen-active")).toBeTruthy();
      expect(latestState.greetingReady).toBe(false);
    });

    // Backend /integrated/field greeting_ready frame arrives -> stops ringback + shows MIRA greeting/listening!
    act(() => {
      ws.emitJson({
        type: "greeting_ready",
        session_id: "sess_s2_1",
        job_id: "job_s2_1",
        text: "MIRA here — tell me the fault code or equipment tag you are looking at.",
        ts: "2026-12-21T20:55:00Z",
      });
    });

    await waitFor(() => {
      expect(latestState.greetingReady).toBe(true);
      expect(stopRingbackSpy).toHaveBeenCalled();
      expect(screen.getByTestId("osm-active-phase-badge").textContent).toMatch(/MIRA.*listening|greeting/i);
      expect(screen.getByTestId("osm-screen-active").textContent).toContain(
        "MIRA here — tell me the fault code",
      );
    });
  });
});

describe("Slice 3 TDD — Active Call UI/UX & Intelligence Suite", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("Slice 3a: pure reducer merges/dedupes activeCitations across snapshot + transcript + photo_analysis and handles voice commands", () => {
    let st = createInitialServiceManagerState();
    st = serviceManagerReducer(st, {
      type: "APPLY_FIELD_FRAME",
      frame: {
        ...makeCleanSnapshot("job-s3-red", "sess-s3-red", 1),
        citations: [
          {
            id: "cit-shared",
            model: "PowerFlex 525",
            edition: "520-UM001",
            documentHash: "sha256:pf",
            pageLabel: "p. 112",
            title: "F004 Undervoltage",
            available: true,
            assetEpoch: 1,
            effectiveFactEpoch: 1,
          },
        ],
      } as never,
    });
    expect(st.activeCitations).toHaveLength(1);

    // Transcript adds a turn with 1 duplicate citation and 1 new citation
    st = serviceManagerReducer(st, {
      type: "APPEND_TRANSCRIPT_TURN",
      turn: {
        turnId: "turn-1",
        sessionId: "sess-s3-red",
        jobId: "job-s3-red",
        speaker: "mira",
        text: "Check DC bus voltage per PowerFlex 525 p. 112.",
        final: true,
        ts: "2026-12-21T21:00:00Z",
        citations: [
          {
            id: "cit-shared",
            model: "PowerFlex 525",
            edition: "520-UM001",
            documentHash: "sha256:pf",
            pageLabel: "p. 112",
            title: "F004 Undervoltage",
            available: true,
            assetEpoch: 1,
            effectiveFactEpoch: 1,
          },
          {
            id: "cit-transcript-2",
            model: "PowerFlex 525",
            edition: "520-UM001",
            documentHash: "sha256:pf",
            pageLabel: "p. 118",
            title: "Line Input Check",
            available: true,
            assetEpoch: 1,
            effectiveFactEpoch: 1,
          },
        ],
      },
    });
    expect(st.transcriptTurns).toHaveLength(1);
    expect(st.activeCitations.map((c) => c.id)).toEqual(["cit-shared", "cit-transcript-2"]);

    // Photo analysis adds nameplate metadata and a third unique citation
    st = serviceManagerReducer(st, {
      type: "RECEIVE_PHOTO_ANALYSIS",
      analysis: {
        jobId: "job-s3-red",
        attachmentId: "att-np-1",
        vendor: "Allen-Bradley",
        model: "PowerFlex 525",
        faultCode: "F004",
        spoken: true,
        ts: "2026-12-21T21:01:00Z",
        citations: [
          {
            id: "cit-photo-3",
            model: "PowerFlex 525",
            edition: "520-UM001",
            documentHash: "sha256:pf",
            pageLabel: "p. 120",
            title: "DC Bus Precharge",
            available: true,
            assetEpoch: 1,
            effectiveFactEpoch: 1,
          },
        ],
      },
    });
    expect(st.lastPhotoAnalysis?.faultCode).toBe("F004");
    expect(st.activeCitations.map((c) => c.id)).toEqual([
      "cit-shared",
      "cit-transcript-2",
      "cit-photo-3",
    ]);

    // Voice command updates notice and route
    st = serviceManagerReducer(st, {
      type: "RECEIVE_VOICE_COMMAND",
      notice: {
        command: "set_audio_route",
        route: "bluetooth",
        status: "executed",
        message: "Switched audio route to bluetooth",
        ts: "2026-12-21T21:02:00Z",
      },
    });
    expect(st.voiceCommandNotice?.command).toBe("set_audio_route");
    expect(st.endpoint).toBe("bluetooth");
  });

  it("Slice 3b: renders Active Call transcript, OEM citation cards (tapping opens OemManualViewer), nameplate fault card, audio/mute/snap controls, and wires voice_command actions", async () => {
    const openedSockets: MockWebSocket[] = [];
    let endSessionCalled = false;

    const plugin = new FakeServiceManagerVoicePlugin({
      capabilities: {
        integratedVoiceSupported: true,
        twilioSdkAvailable: true,
        coreTelecomAvailable: true,
        voiceSdkPackaged: true,
      },
    });
    const endpointSpy = vi.spyOn(plugin, "requestEndpoint");
    const muteSpy = vi.spyOn(plugin, "mute");
    const endSpy = vi.spyOn(plugin, "end");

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
              attempt_id: "att_s3_ui",
              session_id: "sess_s3_ui",
              job_id: "job_s3_ui",
              site_id: "site-default",
              asset_id: "asset-vfd-1",
              status: "reserved",
              ws_ticket: "tk_s3_ui",
              grant: {
                token: "eyJhbGciOiJIUzI1NiJ9.eyJpc3MiOiJTSzEyMyJ9.sig",
                identity: "tech-mike",
                expires_at: new Date(Date.now() + 120_000).toISOString(),
              },
            }),
            { status: 201 },
          );
        }
        if (url.endsWith("/api/voice/sessions/sess_s3_ui/end/")) {
          endSessionCalled = true;
          return new Response(JSON.stringify({ status: "settled" }), { status: 200 });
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
        integratedClient={client}
        onClose={() => {}}
      />,
    );

    fireEvent.click(screen.getByTestId("osm-primary-call-btn"));
    await waitFor(() => {
      expect(openedSockets).toHaveLength(1);
    });
    const ws = openedSockets[0];

    act(() => {
      plugin.simulateMediaConnected();
      ws.emitJson(makeCleanSnapshot("job_s3_ui", "sess_s3_ui", 1));
    });
    await waitFor(() => {
      const acks = ws.sent.map((s) => JSON.parse(s)).filter((m) => m.type === "sheet_ack");
      expect(acks.length).toBeGreaterThanOrEqual(1);
    });
    const ack = ws.sent
      .map((s) => JSON.parse(s) as Record<string, unknown>)
      .filter((m) => m.type === "sheet_ack")
      .pop()!;
    act(() => {
      ws.emitJson({
        type: "sheet_ack_granted",
        renewal_seq: ack.renewal_seq,
        readiness_generation: ack.readiness_generation,
        granted_audio_ttl_ms: 3000,
        granted_display_ttl_ms: 5000,
        server_lease_expires_at_ms: Date.now() + 5000,
        mediaBoundaryProof: "f".repeat(64),
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId("osm-screen-active")).toBeTruthy();
    });

    // Emit transcript turns (technician + mira with OEM citation) and photo_analysis
    act(() => {
      ws.emitJson({
        type: "transcript",
        turn_id: "t-tech-1",
        session_id: "sess_s3_ui",
        job_id: "job_s3_ui",
        speaker: "technician",
        text: "PowerFlex 525 is flashing F004 on conveyor 3.",
        final: true,
        ts: "2026-12-21T21:05:00Z",
        citations: [],
      });
      ws.emitJson({
        type: "transcript",
        turn_id: "t-mira-1",
        session_id: "sess_s3_ui",
        job_id: "job_s3_ui",
        speaker: "mira",
        text: "F004 is DC Bus Undervoltage. Check 3-phase line input per page 112.",
        final: true,
        ts: "2026-12-21T21:05:02Z",
        citations: [
          {
            id: "cit-pf525-f004",
            model: "PowerFlex 525",
            edition: "520-UM001 Rev M",
            document_hash: "sha256:pf525",
            page_label: "p. 112",
            title: "Fault F004 Undervoltage",
            available: true,
            excerpt: "Monitor incoming AC line for low voltage or line power interruption.",
          },
        ],
      });
      ws.emitJson({
        type: "photo_analysis",
        job_id: "job_s3_ui",
        attachment_id: "att-np-99",
        vendor: "Allen-Bradley",
        model: "PowerFlex 525",
        fault_code: "F004",
        citations: [
          {
            id: "cit-pf525-f004",
            model: "PowerFlex 525",
            edition: "520-UM001 Rev M",
            document_hash: "sha256:pf525",
            page_label: "p. 112",
            title: "Fault F004 Undervoltage",
            available: true,
          },
        ],
        spoken: true,
        ts: "2026-12-21T21:05:05Z",
      });
    });

    await waitFor(() => {
      const feed = screen.getByTestId("osm-transcript-feed");
      expect(feed.textContent).toContain("PowerFlex 525 is flashing F004");
      expect(feed.textContent).toContain("DC Bus Undervoltage");
      const npCard = screen.getByTestId("osm-photo-analysis-card");
      expect(npCard.textContent).toContain("Allen-Bradley");
      expect(npCard.textContent).toContain("PowerFlex 525");
      expect(npCard.textContent).toContain("F004");
      // Citation is deduped (only 1 card for cit-pf525-f004)
      expect(screen.getAllByTestId("osm-active-citation-cit-pf525-f004")).toHaveLength(1);
    });

    // Quick Snap Nameplate, Audio route & Mute toggles right on Active Call
    expect(screen.getByTestId("osm-active-snap-nameplate-btn")).toBeTruthy();
    fireEvent.click(screen.getByTestId("osm-active-mute-btn"));
    await waitFor(() => {
      expect(muteSpy).toHaveBeenCalledWith(expect.objectContaining({ muted: true }));
    });

    // voice_command: set_audio_route -> earpiece
    act(() => {
      ws.emitJson({
        type: "voice_command",
        command: "set_audio_route",
        route: "earpiece",
        status: "executed",
        message: "Switched audio to earpiece",
        ts: "2026-12-21T21:05:10Z",
      });
    });
    await waitFor(() => {
      expect(endpointSpy).toHaveBeenCalledWith(expect.objectContaining({ endpoint: "earpiece" }));
      expect(screen.getByTestId("osm-voice-command-notice").textContent).toContain(
        "Switched audio to earpiece",
      );
    });

    // voice_command: email_manual -> confirmation notice
    act(() => {
      ws.emitJson({
        type: "voice_command",
        command: "email_manual",
        status: "sent",
        message: "Emailed PowerFlex 525 manual (p. 112).",
        ts: "2026-12-21T21:05:12Z",
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId("osm-voice-command-notice").textContent).toContain(
        "Emailed PowerFlex 525 manual",
      );
    });

    // Tap OEM citation card -> opens OemManualViewer!
    fireEvent.click(screen.getByTestId("osm-active-citation-cit-pf525-f004"));
    await waitFor(() => {
      expect(screen.getByTestId("osm-screen-manual")).toBeTruthy();
      expect(screen.getByTestId("osm-screen-manual").textContent).toContain("Fault F004 Undervoltage");
    });

    // voice_command: end_call -> ends native call + backend session + moves to completed
    act(() => {
      ws.emitJson({
        type: "voice_command",
        command: "end_call",
        status: "executed",
        message: "Ending call by voice command.",
        ts: "2026-12-21T21:05:15Z",
      });
    });
    await waitFor(() => {
      expect(endSpy).toHaveBeenCalled();
      expect(endSessionCalled).toBe(true);
      expect(screen.getByTestId("osm-screen-completed")).toBeTruthy();
    });
  });

  it("Slice 3c: handleAttachStagedPhoto forwards model_opt_in when checked and hydrates extracted nameplate + citations from UploadAttachmentResponse", async () => {
    vi.mocked(Camera.getPhoto).mockResolvedValueOnce({
      dataUrl: makeMinimalJpegDataUrl(),
      format: "jpeg",
      saved: false,
    } as never);

    let uploadedBody: Record<string, unknown> | null = null;
    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/voice/devices/enroll/")) {
        return new Response(JSON.stringify({ enrolled: true }), { status: 200 });
      }
      if (url.endsWith("/api/voice/jobs/job-optin-1/attachments/")) {
        uploadedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            attachment_id: "att-optin-1",
            job_id: "job-optin-1",
            filename: uploadedBody.filename,
            content_type: uploadedBody.content_type,
            size_bytes: 10,
            sha256: "1".repeat(64),
            is_private: true,
            extracted: {
              vendor: "ABB",
              model: "ACS150",
              fault_code: "F0001",
            },
            citations: [
              {
                id: "cit-abb-f0001",
                model: "ABB ACS150",
                edition: "3AFE68576032",
                document_hash: "sha256:abb150",
                page_label: "p. 88",
                title: "F0001 Overcurrent",
                available: true,
              },
            ],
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
    });

    let st = createInitialServiceManagerState();
    st = serviceManagerReducer(st, {
      type: "RESERVATION_BOUND",
      attemptId: "att-optin",
      sessionId: "sess-optin",
      jobId: "job-optin-1",
      siteId: "site-default",
      assetId: "asset-vfd-1",
    });
    st = serviceManagerReducer(st, {
      type: "APPLY_FIELD_FRAME",
      frame: makeCleanSnapshot("job-optin-1", "sess-optin", 1) as never,
    });
    st = serviceManagerReducer(st, { type: "FRAME_CONFIRMED_LIFT_VEIL" });
    st = serviceManagerReducer(st, { type: "NAVIGATE", screen: "camera" });

    let latestState = st;
    render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={new FakeServiceManagerVoicePlugin()}
        storageBackend={backend}
        integratedClient={client}
        initialState={st}
        onClose={() => {}}
        onStateChange={(s) => {
          latestState = s;
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Capture Still Photo/i }));
    await waitFor(() => {
      expect(screen.getByTestId("osm-photo-preview-img")).toBeTruthy();
    });

    fireEvent.click(screen.getByLabelText(/I consent to upload this sanitized still/i));
    fireEvent.click(screen.getByLabelText(/allow AI model inspection/i));
    fireEvent.click(screen.getByRole("button", { name: /Attach Photo/i }));

    await waitFor(() => {
      expect(uploadedBody).not.toBeNull();
      expect(uploadedBody!.model_opt_in).toBe(true);
      expect(latestState.lastPhotoAnalysis?.vendor).toBe("ABB");
      expect(latestState.lastPhotoAnalysis?.model).toBe("ACS150");
      expect(latestState.lastPhotoAnalysis?.faultCode).toBe("F0001");
      expect(latestState.activeCitations.map((c) => c.id)).toContain("cit-abb-f0001");
    });
  });

  it("Slice 3d: service-manager.css uses strictly --fl-* / --flm-* tokens with ZERO hardcoded hex colors", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const css = fs.readFileSync(
      path.resolve(__dirname, "../service-manager.css"),
      "utf8",
    );
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });
});
