// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ServiceManagerWorkspace } from "../ServiceManagerWorkspace";
import {
  HttpIntegratedServiceManagerClient,
  normalizeFieldSnapshotFrame,
  normalizeLoopbackFixtureBaseUrl,
  signLocalFixtureRequest,
} from "../integrated-client";
import {
  InMemoryStorageBackend,
  ServiceManagerLocalStore,
  sha256Hex,
} from "../local-storage";
import {
  createInitialServiceManagerState,
  serviceManagerReducer,
} from "../state-machine";
import {
  FakeServiceManagerVoicePlugin,
  ServiceManagerVoiceWeb,
} from "../../plugins/service-manager-voice-fake";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const SCOPE = { tenantId: "t1", userId: "u1" };

describe("One-Touch Service Manager end-to-end wiring & Phase 2 regression guards", () => {
  it("call-entry proof: tapping Start invokes bridge.connect() with operationKey + accountGeneration and reacts to voiceEvent", async () => {
    const fake = new FakeServiceManagerVoicePlugin();
    const connectSpy = vi.spyOn(fake, "connect");
    const addListenerSpy = vi.spyOn(fake, "addListener");

    render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={fake}
        storageBackend={new InMemoryStorageBackend()}
        integratedClient={null}
        onClose={() => {}}
      />,
    );

    await waitFor(() => {
      expect(addListenerSpy).toHaveBeenCalledWith("voiceEvent", expect.any(Function));
    });

    fireEvent.click(screen.getByTestId("osm-primary-call-btn"));

    await waitFor(() => {
      expect(connectSpy).toHaveBeenCalledTimes(1);
    });
    const callArg = connectSpy.mock.calls[0][0];
    expect(callArg.operationKey).toMatch(/^op_/);
    expect(callArg.accountScope).toEqual(SCOPE);
    expect(callArg.expectedAccountGeneration).toBe(1);

    // Emit native media-connected event -> UI reflects active call timer (never faked before event)
    act(() => {
      fake.simulateMediaConnected();
    });
    await waitFor(() => {
      expect(screen.getByTestId("osm-workspace").getAttribute("data-screen")).toBe("active");
    });
  });

  it("never enters a dead Connecting spinner or fake Connected state when Twilio SDK is absent and no backend is configured", async () => {
    const webFallback = new ServiceManagerVoiceWeb();
    const connectSpy = vi.spyOn(webFallback, "connect");

    render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={webFallback}
        storageBackend={new InMemoryStorageBackend()}
        integratedClient={null}
        onClose={() => {}}
      />,
    );

    fireEvent.click(screen.getByTestId("osm-primary-call-btn"));

    await waitFor(() => {
      expect(screen.getByTestId("osm-status-banner").textContent).toContain(
        "Twilio Voice SDK not packaged",
      );
    });
    expect(screen.getByTestId("osm-workspace").getAttribute("data-screen")).toBe("home");
    expect(connectSpy).not.toHaveBeenCalled();
  });

  it("enforces microphone permission denial & retry UX before dialing", async () => {
    const fake = new FakeServiceManagerVoicePlugin({ initialMicPermission: "denied" });
    const connectSpy = vi.spyOn(fake, "connect");

    render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={fake}
        storageBackend={new InMemoryStorageBackend()}
        integratedClient={null}
        onClose={() => {}}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("osm-mic-denied-banner")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("osm-primary-call-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("osm-status-banner").textContent).toContain(
        "Microphone permission denied",
      );
    });
    expect(connectSpy).not.toHaveBeenCalled();

    // Grant mic permission and click Retry -> subsequent Start succeeds
    fake.setSimulatedMicPermission("granted");
    fireEvent.click(screen.getByTestId("osm-retry-mic-btn"));
    await waitFor(() => {
      expect(screen.queryByTestId("osm-mic-denied-banner")).toBeNull();
    });
    fireEvent.click(screen.getByTestId("osm-primary-call-btn"));
    await waitFor(() => {
      expect(connectSpy).toHaveBeenCalledTimes(1);
    });
  });

  it("wires real HTTP /api/voice/sessions + /integrated/field WS + flat hex mediaBoundaryProof and labels Audio honestly when SDK absent", async () => {
    const sentWsFrames: Record<string, unknown>[] = [];
    let openedWsUrl = "";
    let wsInstance: {
      readyState: number;
      onopen: (() => void) | null;
      onmessage: ((ev: MessageEvent) => void) | null;
      onclose: ((ev: CloseEvent) => void) | null;
      onerror: (() => void) | null;
      send: (data: string) => void;
      close: () => void;
    } | null = null;

    const fakeWsFactory = (url: string) => {
      openedWsUrl = url;
      wsInstance = {
        readyState: 1, // WebSocket.OPEN
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send: (data: string) => {
          sentWsFrames.push(JSON.parse(data) as Record<string, unknown>);
        },
        close: () => {},
      };
      return wsInstance as unknown as WebSocket;
    };

    const requests: { url: string; method: string; headers: Record<string, string> }[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = String(init?.method ?? "GET");
      const headers = (init?.headers ?? {}) as Record<string, string>;
      requests.push({ url, method, headers });

      if (url.endsWith("/api/voice/sessions") && method === "POST") {
        return new Response(
          JSON.stringify({
            attempt_id: "att-100",
            session_id: "sess-100",
            job_id: "job-100",
            site_id: "site-default",
            asset_id: "pf525-01",
            status: "reserved",
            ws_ticket: "iwst_one_time_ticket",
            reserved_micro_usd: 0,
            grant: {
              token: "mira_grant_v1.id.sig",
              identity: "tech-local-demo",
              expires_at: new Date(Date.now() + 120_000).toISOString(),
            },
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/voice/sessions/sess-100/end") && method === "POST") {
        return new Response(JSON.stringify({ status: "settled" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 200 });
    };

    const client = new HttpIntegratedServiceManagerClient({
      baseUrl: "http://127.0.0.1:18090",
      fetchImpl: fakeFetch,
      webSocketFactory: fakeWsFactory,
    });
    const webPlugin = new ServiceManagerVoiceWeb();

    render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={webPlugin}
        storageBackend={new InMemoryStorageBackend()}
        integratedClient={client}
        onClose={() => {}}
      />,
    );

    fireEvent.click(screen.getByTestId("osm-primary-call-btn"));

    await waitFor(() => {
      expect(requests.some((r) => r.url.endsWith("/api/voice/sessions"))).toBe(true);
    });

    // Verify signed device headers + Idempotency-Key + zero query params on WS URL
    const createReq = requests.find((r) => r.url.endsWith("/api/voice/sessions"))!;
    expect(createReq.headers["Idempotency-Key"]).toMatch(/^op_/);
    expect(createReq.headers["X-Mira-Device-Signature"]).toMatch(/^[0-9a-f]{64}$/);
    expect(openedWsUrl).toBe("ws://127.0.0.1:18090/integrated/field");

    // Simulate WS open -> first-frame ticket auth
    act(() => {
      wsInstance!.onopen?.();
    });
    expect(sentWsFrames[0]).toEqual({ type: "auth", ticket: "iwst_one_time_ticket" });

    // Simulate initial snake_case snapshot from PR #6607 -> triggers sheet_ack
    act(() => {
      wsInstance!.onmessage?.({
        data: JSON.stringify({
          v: 1,
          type: "snapshot",
          tenant: "tenant-local-demo",
          site: "site-default",
          session: "sess-100",
          job: "job-100",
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
          asset_id: "pf525-01",
          asset_epoch: 1,
          fact_epoch: 1,
          observations: [
            {
              obs_id: "obs-1",
              asset_id: "pf525-01",
              actor_user_id: "tech-local-demo",
              created_at: "2026-12-20T18:00:00Z",
              text: "Observed F004 undervoltage on PF525",
            },
          ],
          citations: [],
        }),
      } as MessageEvent);
    });

    expect(sentWsFrames.some((f) => f.type === "sheet_ack")).toBe(true);

    // Simulate sheet_ack_granted with flat 64-hex mediaBoundaryProof
    act(() => {
      wsInstance!.onmessage?.({
        data: JSON.stringify({
          type: "sheet_ack_granted",
          renewal_seq: 1,
          readiness_generation: 1,
          granted_audio_ttl_ms: 3000,
          granted_display_ttl_ms: 5000,
          server_lease_expires_at_ms: Date.now() + 5000,
          mediaBoundaryProof: "a".repeat(64),
        }),
      } as MessageEvent);
    });

    // Field Sheet is live with normalized observation AND Audio honestly shows No VoIP SDK (NEVER "Connected")
    await waitFor(() => {
      expect(screen.getByTestId("osm-screen-field-sheet")).toBeTruthy();
    });
    expect(screen.getByTestId("osm-workspace").textContent).toContain("Audio: No VoIP SDK");
    expect(screen.getByTestId("osm-workspace").textContent).toContain("Sheet: live");
    expect(screen.getByTestId("osm-screen-field-sheet").textContent).toContain(
      "Observed F004 undervoltage on PF525",
    );
  });

  it("blocks stale managed offline tel: destinations and treats SAFETY_CHECK_UNRESOLVED fail-closed", () => {
    const staleState = createInitialServiceManagerState({
      displayName: "Plant Service Manager",
      mode: "conventional_tel",
      primaryPhoneE164: "+15550101234",
      secondaryContactName: "Control Room",
      secondaryContactPhoneE164: "+15550109999",
      preferredAudioRoute: "earpiece",
      scope: "managed",
      managedLocked: true,
      managedVersion: '"2"',
      managedStaleOffline: true,
    });

    render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={new FakeServiceManagerVoicePlugin()}
        storageBackend={new InMemoryStorageBackend()}
        initialState={staleState}
        online={false}
        onClose={() => {}}
      />,
    );

    // Stale managed destination must NOT render a clickable tel: link while offline
    expect(screen.queryByTestId("osm-primary-tel-link")).toBeNull();

    // SAFETY_CHECK_UNRESOLVED from #6607 must fail closed (preempts camera/manual, blocks disclosure, allows revoke)
    let st = createInitialServiceManagerState();
    const frame = normalizeFieldSnapshotFrame({
      v: 1,
      type: "snapshot",
      tenant: "t1",
      site: "site1",
      session: "s1",
      job: "j1",
      seq: 2,
      job_revision: 2,
      safety_version: 1,
      site_hold_version: 0,
      asset_hold_version: 0,
      external_latch_version: 0,
      correction_fence_version: 0,
      open_correction_candidate_ids: [],
      lease_epoch: 0,
      lease_state: "none",
      unresolved_correction_fence: false,
      job_hold: "SAFETY_CHECK_UNRESOLVED",
      latched_external_hold: "NONE",
      effective_hold: "SAFETY_CHECK_UNRESOLVED",
      asset_id: "a1",
      asset_epoch: 1,
      fact_epoch: 1,
    });
    st = serviceManagerReducer(st, { type: "APPLY_FIELD_FRAME", frame });
    expect(st.effectiveHold).toBe("SAFETY_CHECK_UNRESOLVED");
    expect(st.screen).toBe("safety_hold");
    expect(st.proceduralVeilRaised).toBe(true);
    st = serviceManagerReducer(st, { type: "NAVIGATE", screen: "camera" });
    expect(st.screen).toBe("safety_hold");
  });

  it("enforces per-session tenant crash fence so Operator 2 cannot clear Operator 1's fence", () => {
    const backend = new InMemoryStorageBackend();
    const op1 = { tenantId: "tenantA", userId: "op1" };
    const op2 = { tenantId: "tenantA", userId: "op2" };

    const proc1 = new ServiceManagerLocalStore(backend, "pepper", "proc-op1");
    proc1.beginAuthenticatedSession({
      scope: op1,
      expectedServerBootEpoch: 1,
      firstBootVerified: true,
    });

    // Abrupt crash -> Operator 2 boots in same tenant
    const proc2 = new ServiceManagerLocalStore(backend, "pepper", "proc-op2");
    const boot2 = proc2.beginAuthenticatedSession({
      scope: op2,
      expectedServerBootEpoch: 1,
      firstBootVerified: true,
    });
    expect(boot2.tenantFenceBlocked).toBe(true);

    // Operator 2 (non-supervisor) CANNOT clear Operator 1's per-session fence
    const denied = proc2.applyReconciliationAcknowledgement({
      tenantId: "tenantA",
      submittedSafetyEventSeq: proc2.getLocalSafetyEventSeq(),
      callerScope: op2,
      isSupervisor: false,
    });
    expect(denied.cleared).toBe(false);
    expect(proc2.hasUnresolvedTenantFence("tenantA")).toBe(true);

    // Supervisor clearance succeeds
    const approved = proc2.applyReconciliationAcknowledgement({
      tenantId: "tenantA",
      submittedSafetyEventSeq: proc2.getLocalSafetyEventSeq(),
      callerScope: op2,
      isSupervisor: true,
    });
    expect(approved.cleared).toBe(true);
    expect(proc2.hasUnresolvedTenantFence("tenantA")).toBe(false);
  });

  it("validates loopback-only fixture URLs and computes deterministic HMAC-SHA256 matching #6607 auth.py", () => {
    expect(normalizeLoopbackFixtureBaseUrl("http://127.0.0.1:18090/")).toBe("http://127.0.0.1:18090");
    expect(normalizeLoopbackFixtureBaseUrl("http://localhost:18090")).toBe("http://localhost:18090");
    expect(normalizeLoopbackFixtureBaseUrl("https://app.factorylm.com")).toBeNull();
    expect(normalizeLoopbackFixtureBaseUrl("https://evil.example.com")).toBeNull();

    // Empty body SHA-256 must match standard NIST vector used by Python hashlib.sha256(b"").hexdigest()
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    const sig = signLocalFixtureRequest({
      method: "GET",
      path: "/api/voice/settings",
      nonce: "n1",
      rawBody: "",
    });
    expect(sig).toMatch(/^[0-9a-f]{64}$/);
  });

  it("hides Local Synthetic Fixture UI and ignores stale persisted fixture URL in production/default mode, while enabling it in stagingDebug", async () => {
    const storageWithStaleFixture = new InMemoryStorageBackend();
    storageWithStaleFixture.setItem("osm.local_fixture_base_url.v1", "http://127.0.0.1:18090");

    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const prodPlugin = new ServiceManagerVoiceWeb(); // localFixtureAllowed: false

    render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={prodPlugin}
        storageBackend={storageWithStaleFixture}
        onClose={() => {}}
      />,
    );

    // Home must NOT show fixture target badge even with stale persisted URL
    expect(screen.queryByTestId("osm-fixture-target-badge")).toBeNull();

    // Tapping Start in production/default mode must ignore stale persisted URL and NEVER call fetch
    fireEvent.click(screen.getByTestId("osm-primary-call-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("osm-status-banner").textContent).toContain(
        "Twilio Voice SDK not packaged",
      );
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Settings must NOT render the Local Synthetic Fixture section
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(screen.queryByTestId("osm-local-fixture-config")).toBeNull();

    cleanup();
    fetchSpy.mockRestore();

    // In stagingDebug (localFixtureAllowed: true), fixture UI renders and loads persisted URL
    const stagingDebugPlugin = new FakeServiceManagerVoicePlugin({
      capabilities: { localFixtureAllowed: true, integratedVoiceSupported: false, twilioSdkAvailable: false },
    });
    render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={stagingDebugPlugin}
        storageBackend={storageWithStaleFixture}
        onClose={() => {}}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("osm-fixture-target-badge").textContent).toContain(
        "http://127.0.0.1:18090",
      );
    });
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(screen.getByTestId("osm-local-fixture-config")).toBeTruthy();
  });

  it("D1+D2 Pixel regression guard: blocks call admission on non-granted post-request mic state (Android 16 PROMPT_WITH_RATIONALE) and handles exact Capacitor {message, code} reject shape for local fixture Field Sheet", async () => {
    let micRequests = 0;
    let grantOnNextRequest = false;
    const capacitorRejectPlugin = new FakeServiceManagerVoicePlugin({
      capabilities: {
        localFixtureAllowed: true,
        integratedVoiceSupported: false,
        twilioSdkAvailable: false,
      },
    });
    vi.spyOn(capacitorRejectPlugin, "checkMicrophonePermission").mockResolvedValue({
      state: "prompt",
    });
    vi.spyOn(capacitorRejectPlugin, "requestMicrophonePermission").mockImplementation(async () => {
      micRequests += 1;
      // First denial simulates Android 16 PROMPT_WITH_RATIONALE (even if mapped to "prompt" or "denied")
      return { state: grantOnNextRequest ? "granted" : "prompt" };
    });
    vi.spyOn(capacitorRejectPlugin, "connect").mockRejectedValue({
      message: "Twilio Voice SDK / Core-Telecom not packaged",
      code: "UNSUPPORTED_ON_PLATFORM",
    });

    let wsInstance: {
      readyState: number;
      onopen: (() => void) | null;
      onmessage: ((ev: MessageEvent) => void) | null;
      onclose: ((ev: CloseEvent) => void) | null;
      onerror: (() => void) | null;
      send: (data: string) => void;
      close: () => void;
    } | null = null;
    const createSessionCalls: string[] = [];
    const client = new HttpIntegratedServiceManagerClient({
      baseUrl: "http://127.0.0.1:18090",
      fetchImpl: async (input, init) => {
        createSessionCalls.push(`${init?.method ?? "GET"} ${String(input)}`);
        return new Response(
          JSON.stringify({
            attempt_id: "att-d1",
            session_id: "sess-d1",
            job_id: "job-d1",
            site_id: "site-default",
            asset_id: "pf525-01",
            status: "reserved",
            ws_ticket: "iwst_d1",
            reserved_micro_usd: 0,
            grant: {
              token: "mira_grant_v1.d1.sig",
              identity: "tech-local-demo",
              expires_at: new Date(Date.now() + 120_000).toISOString(),
            },
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      },
      webSocketFactory: () => {
        wsInstance = {
          readyState: 1,
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
          send: () => {},
          close: () => {},
        };
        return wsInstance as unknown as WebSocket;
      },
    });

    render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={capacitorRejectPlugin}
        storageBackend={new InMemoryStorageBackend()}
        integratedClient={client}
        allowLocalFixture={true}
        onClose={() => {}}
      />,
    );

    // D2: First tap prompts mic -> non-granted ("prompt" / PROMPT_WITH_RATIONALE) MUST halt before POST /api/voice/sessions
    fireEvent.click(screen.getByTestId("osm-primary-call-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("osm-mic-denied-banner")).toBeTruthy();
    });
    expect(micRequests).toBe(1);
    expect(createSessionCalls).toHaveLength(0);
    expect(screen.getByTestId("osm-retry-mic-btn")).toBeTruthy();

    // Retry mic permission -> now granted -> clears denial banner
    grantOnNextRequest = true;
    fireEvent.click(screen.getByTestId("osm-retry-mic-btn"));
    await waitFor(() => {
      expect(screen.queryByTestId("osm-mic-denied-banner")).toBeNull();
    });

    // D1: Start again -> POST /api/voice/sessions succeeds -> exact Capacitor reject {message, code: "UNSUPPORTED_ON_PLATFORM"} keeps WS live!
    vi.spyOn(capacitorRejectPlugin, "checkMicrophonePermission").mockResolvedValue({
      state: "granted",
    });
    fireEvent.click(screen.getByTestId("osm-primary-call-btn"));
    await waitFor(() => {
      expect(createSessionCalls).toHaveLength(1);
    });
    await waitFor(() => {
      expect(screen.getByTestId("osm-workspace").textContent).toContain("Audio: No VoIP SDK");
    });
    expect(screen.getByTestId("osm-status-banner").textContent).toContain(
      "Field Sheet live over /integrated/field WebSocket",
    );
  });

  it("fails closed with 0 createSession calls and preserves Retry when microphone permission API rejects", async () => {
    const plugin = new FakeServiceManagerVoicePlugin({
      capabilities: {
        localFixtureAllowed: true,
        integratedVoiceSupported: false,
        twilioSdkAvailable: false,
      },
    });
    vi.spyOn(plugin, "checkMicrophonePermission").mockRejectedValue(
      new Error("Android permission bridge error"),
    );
    const connectSpy = vi.spyOn(plugin, "connect");

    const createSessionCalls: string[] = [];
    const client = new HttpIntegratedServiceManagerClient({
      baseUrl: "http://127.0.0.1:18090",
      fetchImpl: async (input, init) => {
        createSessionCalls.push(`${init?.method ?? "GET"} ${String(input)}`);
        return new Response("{}", { status: 201 });
      },
    });

    render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={plugin}
        storageBackend={new InMemoryStorageBackend()}
        integratedClient={client}
        allowLocalFixture={true}
        onClose={() => {}}
      />,
    );

    fireEvent.click(screen.getByTestId("osm-primary-call-btn"));

    await waitFor(() => {
      expect(screen.getByTestId("osm-mic-denied-banner")).toBeTruthy();
    });
    expect(screen.getByTestId("osm-status-banner").textContent).toContain(
      "Microphone permission check failed",
    );
    expect(screen.getByTestId("osm-retry-mic-btn")).toBeTruthy();
    expect(createSessionCalls).toHaveLength(0);
    expect(connectSpy).not.toHaveBeenCalled();
  });

  it("D4+D5 Pixel regression guard: Add Note sends kind='private_note' and Preview->Confirm->Share->Revoke honors server grant_generation without local drift", async () => {
    const sentOps: Record<string, unknown>[] = [];
    const sentReleases: Record<string, unknown>[] = [];

    const client = new HttpIntegratedServiceManagerClient({
      baseUrl: "http://127.0.0.1:18090",
      fetchImpl: async (input, init) => {
        const url = String(input);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        if (url.endsWith("/operations")) {
          sentOps.push(body);
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.endsWith("/preview")) {
          return new Response(
            JSON.stringify({
              preview_id: "prev-1",
              preview_digest: "dig-1",
              rendered_bytes: "Shift Passdown content",
              job_revision: 1,
              grant_generation: 1,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.endsWith("/share-shift")) {
          sentReleases.push(body);
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.endsWith("/revoke")) {
          return new Response(JSON.stringify({ grant_generation: 2 }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("{}", { status: 200 });
      },
    });

    // Apply initial snapshot with job_revision=1 & shift_grant_generation=1 -> grantGeneration MUST stay 1 (not drifted to 2!)
    let initial = createInitialServiceManagerState();
    initial = serviceManagerReducer(initial, {
      type: "APPLY_FIELD_FRAME",
      frame: normalizeFieldSnapshotFrame({
        v: 1,
        type: "snapshot",
        tenant: "tenant-local-demo",
        site: "site-default",
        session: "sess-d5",
        job: "job-d5",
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
        asset_id: "pf525-01",
        asset_epoch: 1,
        fact_epoch: 1,
        shift_grant_generation: 1,
        management_grant_generation: 1,
      }),
    });
    initial = serviceManagerReducer(initial, { type: "FRAME_CONFIRMED_LIFT_VEIL" });
    initial = serviceManagerReducer(initial, { type: "NAVIGATE", screen: "field_sheet" });
    expect(initial.shiftReport.grantGeneration).toBe(1);

    render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={new FakeServiceManagerVoicePlugin()}
        storageBackend={new InMemoryStorageBackend()}
        integratedClient={client}
        initialState={initial}
        allowLocalFixture={true}
        onClose={() => {}}
      />,
    );

    // D4: Add Note sends kind="private_note" and persists cleanly
    fireEvent.change(screen.getByPlaceholderText("Enter exact observation text"), {
      target: { value: "Checked DC bus terminals" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add Note" }));
    await waitFor(() => {
      expect(sentOps).toHaveLength(1);
    });
    expect(sentOps[0].kind).toBe("private_note");
    await waitFor(() => {
      expect(screen.getByTestId("osm-screen-field-sheet").textContent).toContain("saved");
    });

    // D5: Review -> Preview -> Confirm Content -> Share Shift sends grant_generation=1 -> Revoke advances to 2
    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    fireEvent.click(screen.getByRole("button", { name: "Preview Shift Passdown" }));
    await waitFor(() => {
      expect(screen.getByTestId("osm-report-shift").textContent).toContain("Shift Passdown content");
    });
    const shiftCard = screen.getByTestId("osm-report-shift");
    fireEvent.click(shiftCard.querySelector("button:nth-of-type(2)")!); // Confirm Content
    fireEvent.click(shiftCard.querySelector("button:nth-of-type(3)")!); // Share Shift
    await waitFor(() => {
      expect(sentReleases).toHaveLength(1);
    });
    expect(sentReleases[0]).toEqual({
      preview_id: "prev-1",
      preview_digest: "dig-1",
      grant_generation: 1,
    });
    await waitFor(() => {
      expect(screen.getByTestId("osm-report-shift").textContent).toContain("Shared / Approved");
    });

    fireEvent.click(shiftCard.querySelector("button:nth-of-type(4)")!); // Revoke
    await waitFor(() => {
      expect(screen.getByTestId("osm-report-shift").textContent).toContain("Grant Gen: 2");
      expect(screen.getByTestId("osm-report-shift").textContent).toContain("Status: Revoked");
    });
  });

  it("D6 Pixel layout guard: overrides global button width:100% and keeps nav/controls horizontal so .osm-body is never crushed", () => {
    const css = readFileSync(
      resolve(__dirname, "../service-manager.css"),
      "utf8",
    );
    const btnBlock = css.slice(css.indexOf(".osm-workspace .osm-btn"), css.indexOf(".osm-btn:disabled"));
    expect(btnBlock).toMatch(/width:\s*auto/);
    expect(btnBlock).toMatch(/inline-size:\s*auto/);
    expect(btnBlock).toMatch(/flex:\s*0 0 auto/);
    expect(btnBlock).toMatch(/\.osm-nav-strip \.osm-btn,\s*\.osm-controls-bar \.osm-btn/);
    expect(btnBlock).toMatch(/white-space:\s*nowrap/);

    const navBlock = css.slice(css.indexOf(".osm-nav-strip"), css.indexOf(".osm-body"));
    expect(navBlock).toMatch(/flex-wrap:\s*nowrap/);
    expect(navBlock).toMatch(/overflow-x:\s*auto/);

    const bodyBlock = css.slice(css.indexOf(".osm-body"), css.indexOf(".osm-card"));
    expect(bodyBlock).toMatch(/flex:\s*1 1 auto/);
    expect(bodyBlock).toMatch(/min-block-size:\s*0/);

    const controlsBlock = css.slice(
      css.indexOf(".osm-controls-bar"),
      css.indexOf(".osm-procedural-veil"),
    );
    expect(controlsBlock).toMatch(/flex-wrap:\s*nowrap/);
    expect(controlsBlock).toMatch(/overflow-x:\s*auto/);
  });
});
