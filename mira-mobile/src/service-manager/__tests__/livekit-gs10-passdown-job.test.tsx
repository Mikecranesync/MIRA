// @vitest-environment jsdom
import { describe, expect, it, vi, afterEach } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, act } from "@testing-library/react";
import { RoomEvent } from "livekit-client";
import {
  IntegratedApiError,
  normalizeFieldSnapshotFrame,
  type FieldSocketHandle,
  type FieldSocketHandlers,
  type IntegratedServiceManagerClient,
} from "../integrated-client";
import { InMemoryStorageBackend } from "../local-storage";
import { FakeServiceManagerVoicePlugin } from "../../plugins/service-manager-voice-fake";
import type { AccountScope, VoiceGrant } from "../../plugins/service-manager-voice";
import type { FieldSnapshotFrame, PassdownDraftState } from "../state-machine";
import { ServiceManagerWorkspace } from "../ServiceManagerWorkspace";
import {
  LiveKitTransport,
  type LiveKitRemoteAudioTrackLike,
  type LiveKitRoomLike,
} from "../livekit-transport";

vi.mock("@capacitor/app", () => ({
  App: {
    addListener: vi.fn(async () => ({ remove: async () => {} })),
  },
}));

vi.mock("@capacitor/camera", () => ({
  Camera: { getPhoto: vi.fn() },
  CameraResultType: { DataUrl: "dataUrl", Uri: "uri", Base64: "base64" },
  CameraSource: { Camera: "CAMERA", Prompt: "PROMPT", Photos: "PHOTOS" },
}));

const SCOPE: AccountScope = { tenantId: "tenant-gs10", userId: "tech-mike-gs10" };

function makeThreePartJwt(): string {
  const header = btoa(JSON.stringify({ alg: "HS256", typ: "JWT" })).replace(/=+$/, "");
  const payload = btoa(JSON.stringify({ iss: "lk-offline", sub: SCOPE.userId })).replace(/=+$/, "");
  return `${header}.${payload}.offline_sig`;
}

function makeSnapshot(overrides: Partial<FieldSnapshotFrame> = {}): FieldSnapshotFrame {
  return {
    v: 1,
    type: "snapshot",
    tenant: SCOPE.tenantId,
    site: "plant-line-4",
    session: "sess-gs10-1",
    job: "job-gs10-1",
    seq: 1,
    asset_id: "vfd-pump-gs10",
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
    passdown_draft: null,
    lookup_status: "idle",
    playback_stopped: false,
    ...overrides,
  };
}

class FakeRemoteAudioTrack implements LiveKitRemoteAudioTrackLike {
  readonly kind = "audio";
  readonly sid: string;
  volume = 1;
  readonly mediaStreamTrack = { enabled: true };
  attachedEl: HTMLMediaElement | null = null;
  playCalls = 0;
  pauseCalls = 0;

  constructor(sid = "agent-audio-gs10") {
    this.sid = sid;
  }

  setVolume(volume: number): void {
    this.volume = volume;
  }

  attach(element?: HTMLMediaElement): HTMLMediaElement {
    const el = element ?? document.createElement("audio");
    el.play = vi.fn(() => {
      this.playCalls += 1;
      return Promise.resolve();
    });
    el.pause = vi.fn(() => {
      this.pauseCalls += 1;
    });
    this.attachedEl = el;
    return el;
  }

  detach(): HTMLMediaElement[] {
    return this.attachedEl ? [this.attachedEl] : [];
  }
}

class FakeLiveKitRoom implements LiveKitRoomLike {
  private readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  readonly remoteParticipants = new Map<
    string,
    { readonly audioTrackPublications: Map<string, { readonly track?: LiveKitRemoteAudioTrackLike }> }
  >();

  readonly localParticipant = {
    setMicrophoneEnabled: vi.fn(async () => undefined),
    setCameraEnabled: vi.fn(async () => undefined),
    publishTrack: vi.fn(async () => undefined),
    unpublishTrack: vi.fn(async () => undefined),
    publishData: vi.fn(async () => undefined),
    sendBytes: vi.fn(async () => undefined),
  };

  async startAudio(): Promise<void> {}
  async connect(): Promise<void> {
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
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of Array.from(set)) {
      fn(...args);
    }
  }
}

function createFakeWorkspaceHarness(opts?: {
  readonly confirmPassdownDraft?: IntegratedServiceManagerClient["confirmPassdownDraft"];
  readonly stopPlayback?: IntegratedServiceManagerClient["stopPlayback"];
}) {
  const room = new FakeLiveKitRoom();
  let socketHandlers: FieldSocketHandlers | null = null;
  let lastAckPayload: Record<string, unknown> | null = null;
  const confirmCalls: Array<Record<string, unknown>> = [];
  const stopCalls: Array<{ jobId: string; reason?: string }> = [];

  const grant: VoiceGrant = {
    token: makeThreePartJwt(),
    identity: SCOPE.userId,
    expiresAtMonoMs: Date.now() + 120_000,
    transport: "livekit",
    url: "wss://livekit.offline.test",
    roomName: "osm_att-gs10-1",
  };

  const client: IntegratedServiceManagerClient = {
    baseUrl: "http://127.0.0.1:18090",
    isLocalFixture: true,
    getSettings: vi.fn(),
    putSettings: vi.fn(),
    createSession: vi.fn(async () => ({
      attemptId: "att-gs10-1",
      sessionId: "sess-gs10-1",
      jobId: "job-gs10-1",
      siteId: "plant-line-4",
      assetId: "vfd-pump-gs10",
      status: "reserved",
      grant,
      wsTicket: "ticket-gs10-1",
      reservedMicroUsd: 0,
      replay: false,
    })),
    getSession: vi.fn(),
    cancelAttempt: vi.fn(async () => ({ canceled: true })),
    endSession: vi.fn(async () => ({ status: "settled" })),
    issueTicket: vi.fn(async () => ({ wsTicket: "ticket-gs10-reconnect" })),
    listJobs: vi.fn(async () => []),
    escalateHold: vi.fn(async () => undefined),
    submitObservation: vi.fn(async () => undefined),
    createReportPreview: vi.fn(),
    releaseReport: vi.fn(),
    revokeReport: vi.fn(),
    reconcileRecovery: vi.fn(),
    confirmPassdownDraft:
      opts?.confirmPassdownDraft ??
      vi.fn(async (_jobId, payload) => {
        confirmCalls.push(payload);
        return {
          saved: true,
          alreadySaved: confirmCalls.length > 1,
          obsId: "ipass_confirmed_001",
        };
      }),
    stopPlayback:
      opts?.stopPlayback ??
      vi.fn(async (jobId, reason) => {
        stopCalls.push({ jobId, reason });
        return { stopped: true };
      }),
    openFieldSocket: vi.fn((_ticket, handlers): FieldSocketHandle => {
      socketHandlers = handlers;
      return {
        sendSheetAck: (payload) => {
          lastAckPayload = payload;
        },
        requestSnapshot: vi.fn(),
        sendPing: vi.fn(),
        close: vi.fn(),
      };
    }),
  };

  const plugin = new FakeServiceManagerVoicePlugin();
  const storage = new InMemoryStorageBackend();

  const emitCleanSnapshotAndGrant = async (frame: FieldSnapshotFrame) => {
    act(() => {
      socketHandlers?.onSnapshot(frame);
    });
    await waitFor(() => expect(lastAckPayload).not.toBeNull());
    act(() => {
      socketHandlers?.onSheetAckGranted?.({
        renewalSeq: Number(lastAckPayload?.renewal_seq ?? 1),
        readinessGeneration: Number(lastAckPayload?.readiness_generation ?? 1),
        grantedAudioTtlMs: 3000,
        grantedDisplayTtlMs: 5000,
        serverLeaseExpiresAtMs: Date.now() + 5000,
        mediaBoundaryProof: "a".repeat(64),
      });
    });
  };

  return {
    room,
    client,
    plugin,
    storage,
    confirmCalls,
    stopCalls,
    getHandlers: () => socketHandlers,
    emitCleanSnapshotAndGrant,
  };
}

describe("LiveKit Service Manager — GS10 Passdown Job, Model Correction & Stop-After-Reconnect", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("normalizes snake_case passdown_draft, lookup_status, and playback_stopped frames", () => {
    const frame = normalizeFieldSnapshotFrame({
      v: 1,
      type: "snapshot",
      tenant: "t1",
      site: "s1",
      session: "sess1",
      job: "job1",
      seq: 4,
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
      asset_id: "vfd-pump-gs10",
      asset_epoch: 1,
      fact_epoch: 1,
      lookup_status: "ready",
      playback_stopped: true,
      passdown_draft: {
        draft_id: "idraft_1",
        draft_revision: 2,
        draft_digest: "deadbeef",
        equipment_model: "ABB ACS150",
        summary_text: "Shift Passdown Draft (UNSAVED)",
        citation_status: "verified",
        unsupported_notice: null,
        lookup_status: "ready",
        lookup_query: "GS10",
        lookup_generation: 2,
        status: "unsaved",
        saved: false,
        prior_approval_invalidated: true,
        approval_version: 2,
        saved_obs_id: null,
        saved_at: null,
      },
    });

    expect(frame.lookup_status).toBe("ready");
    expect(frame.playback_stopped).toBe(true);
    expect(frame.passdown_draft?.draftId).toBe("idraft_1");
    expect(frame.passdown_draft?.draftRevision).toBe(2);
    expect(frame.passdown_draft?.saved).toBe(false);
    expect(frame.passdown_draft?.priorApprovalInvalidated).toBe(true);
  });

  it("runs complete GS10 job on one phone: responsive lookup, citation + unsaved draft, model correction invalidation, and exact single save", async () => {
    const h = createFakeWorkspaceHarness();
    render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={h.plugin}
        storageBackend={h.storage}
        integratedClient={h.client}
        liveKitRoomFactory={() => h.room}
        onClose={() => {}}
      />,
    );

    // Start LiveKit session & lift veil
    fireEvent.click(screen.getByTestId("osm-primary-call-btn"));
    await waitFor(() => expect(h.getHandlers()).not.toBeNull());
    await h.emitCleanSnapshotAndGrant(makeSnapshot({ seq: 1 }));
    await waitFor(() => expect(screen.getByTestId("osm-screen-active")).toBeTruthy());

    // 1. Lookup in progress -> banner appears while in-call controls remain responsive
    act(() => {
      h.getHandlers()?.onSnapshot(makeSnapshot({ seq: 2, lookup_status: "searching" }));
    });
    expect(screen.getByTestId("osm-lookup-searching").textContent).toContain("Voice remains responsive");
    fireEvent.click(screen.getByRole("button", { name: "Mute" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Unmute" })).toBeTruthy());

    // 2. GS10 citation + UNSAVED draft appear together on the same phone (0 saves!)
    const gs10Draft: PassdownDraftState = {
      draftId: "idraft_gs10",
      draftRevision: 1,
      draftDigest: "digest_gs10_rev1",
      equipmentModel: "AutomationDirect DURApulse GS10",
      summaryText: "Shift Passdown Draft (UNSAVED) — AutomationDirect DURApulse GS10 (GS10-M p. 214)",
      citationStatus: "verified",
      unsupportedNotice: null,
      lookupStatus: "ready",
      lookupQuery: "Find the right GS10 manual page and draft my passdown.",
      lookupGeneration: 1,
      status: "unsaved",
      saved: false,
      priorApprovalInvalidated: false,
      approvalVersion: 1,
      savedObsId: null,
      savedAt: null,
    };
    act(() => {
      h.getHandlers()?.onSnapshot(
        makeSnapshot({
          seq: 3,
          lookup_status: "ready",
          citations: [
            {
              id: "automationdirect-gs10-ch5-p214",
              model: "AutomationDirect DURApulse GS10",
              edition: "GS10-M 2nd Ed.",
              documentHash: "gs10hash",
              pageLabel: "p. 214",
              pageNumber: 214,
              title: "DURApulse GS10 OC — GS10-M",
              available: true,
              excerpt: "DURApulse GS10 Ch. 5 Troubleshooting",
              assetEpoch: 1,
              effectiveFactEpoch: 1,
            },
          ],
          passdown_draft: gs10Draft,
        }),
      );
    });

    expect(screen.getByTestId("osm-cited-oem-card").textContent).toContain("DURApulse GS10");
    expect(screen.getByTestId("osm-cited-oem-card").textContent).toContain("p. 214");
    expect(screen.getByTestId("osm-passdown-draft-status").textContent).toContain("Unsaved Draft · Rev 1");
    expect(screen.getByTestId("osm-passdown-draft-text").textContent).toContain("GS10");
    expect(h.confirmCalls).toHaveLength(0);

    // 3. Tech corrects model -> GS10 citation removed, ABB ACS150 shown, draft Rev 2 + prior approval invalidated!
    const acs150Draft: PassdownDraftState = {
      ...gs10Draft,
      draftRevision: 2,
      draftDigest: "digest_acs150_rev2",
      equipmentModel: "ABB ACS150",
      summaryText: "Shift Passdown Draft (UNSAVED) — ABB ACS150 F0001 (3AFE68576032 Rev D p. 130)",
      priorApprovalInvalidated: true,
      approvalVersion: 2,
    };
    act(() => {
      h.getHandlers()?.onSnapshot(
        makeSnapshot({
          seq: 4,
          lookup_status: "ready",
          citations: [
            {
              id: "abb-acs150-f0001",
              model: "ABB ACS150",
              edition: "3AFE68576032 Rev D",
              documentHash: "acs150hash",
              pageLabel: "p. 130",
              pageNumber: 130,
              title: "ACS150 F0001 — 3AFE68576032",
              available: true,
              excerpt: "F0001 OVERCURRENT diagnostic checks.",
              assetEpoch: 1,
              effectiveFactEpoch: 1,
            },
          ],
          passdown_draft: acs150Draft,
        }),
      );
    });

    expect(screen.getByTestId("osm-cited-oem-card").textContent).toContain("ABB ACS150");
    expect(screen.getByTestId("osm-cited-oem-card").textContent).not.toContain("GS10");
    expect(screen.getByTestId("osm-passdown-draft-status").textContent).toContain("Unsaved Draft · Rev 2");
    expect(screen.getByTestId("osm-prior-approval-invalidated")).toBeTruthy();
    expect(h.confirmCalls).toHaveLength(0);

    // 4. Tech explicitly confirms exact Rev 2 draft on screen -> saves EXACTLY ONCE!
    const confirmBtn = screen.getByTestId("osm-confirm-passdown-draft-btn") as HTMLButtonElement;
    fireEvent.click(confirmBtn);
    await waitFor(() =>
      expect(screen.getByTestId("osm-passdown-draft-status").textContent).toContain("Saved · Rev 2"),
    );
    expect(confirmBtn.disabled).toBe(true);
    fireEvent.click(confirmBtn); // second tap does nothing
    expect(h.confirmCalls).toHaveLength(1);
    expect(h.confirmCalls[0]).toMatchObject({
      draftId: "idraft_gs10",
      draftRevision: 2,
      draftDigest: "digest_acs150_rev2",
    });
  });

  it("handles unsupported model (clears old citation), stale 409 approval rejection (0 saves), and cancel/reconnect cleanly", async () => {
    const staleConfirm = vi.fn(async () => {
      throw new IntegratedApiError(
        409,
        "STALE_DRAFT_APPROVAL",
        "Draft changed; confirm the latest revision on screen.",
      );
    });
    const h = createFakeWorkspaceHarness({ confirmPassdownDraft: staleConfirm });
    render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={h.plugin}
        storageBackend={h.storage}
        integratedClient={h.client}
        liveKitRoomFactory={() => h.room}
        onClose={() => {}}
      />,
    );

    fireEvent.click(screen.getByTestId("osm-primary-call-btn"));
    await waitFor(() => expect(h.getHandlers()).not.toBeNull());
    await h.emitCleanSnapshotAndGrant(makeSnapshot({ seq: 1 }));
    await waitFor(() => expect(screen.getByTestId("osm-screen-active")).toBeTruthy());

    // Unsupported model correction removes GS10 citation & shows honest notice
    act(() => {
      h.getHandlers()?.onSnapshot(
        makeSnapshot({
          seq: 2,
          lookup_status: "unsupported",
          citations: [],
          passdown_draft: {
            draftId: "idraft_unsup",
            draftRevision: 2,
            draftDigest: "digest_unsup_2",
            equipmentModel: "ZetaTron XYZ-9999",
            summaryText: "Shift Passdown Draft (UNSAVED) — ZetaTron XYZ-9999 (No verified manual)",
            citationStatus: "unsupported_model",
            unsupportedNotice:
              "No verified OEM manual page available for ZetaTron XYZ-9999. Previous citation removed.",
            lookupStatus: "unsupported",
            lookupQuery: "ZetaTron XYZ-9999",
            lookupGeneration: 2,
            status: "unsaved",
            saved: false,
            priorApprovalInvalidated: true,
            approvalVersion: 2,
            savedObsId: null,
            savedAt: null,
          },
        }),
      );
    });

    expect(screen.queryByTestId("osm-cited-oem-card")).toBeNull();
    expect(screen.getByTestId("osm-unsupported-model-notice").textContent).toContain("XYZ-9999");

    // Stale 409 approval rejection leaves draft UNSAVED and surfaces error
    fireEvent.click(screen.getByTestId("osm-confirm-passdown-draft-btn"));
    await waitFor(() => expect(screen.getByTestId("osm-draft-save-error")).toBeTruthy());
    expect(screen.getByTestId("osm-passdown-draft-status").textContent).toContain("Unsaved Draft");

    // Cancel + reconnect clears searching state with zero ghost citations
    act(() => {
      h.room.emit(RoomEvent.Reconnecting);
      h.room.emit(RoomEvent.Reconnected);
      h.getHandlers()?.onSnapshot(
        makeSnapshot({ seq: 3, lookup_status: "canceled", citations: [], passdown_draft: null }),
      );
    });
    expect(screen.queryByTestId("osm-lookup-searching")).toBeNull();
    expect(screen.queryByTestId("osm-cited-oem-card")).toBeNull();
  });

  it("halts remote audio on Stop during playback and guarantees ZERO audio resumes after reconnect", async () => {
    // 1. Direct LiveKitTransport Stop + reconnect proof
    const room = new FakeLiveKitRoom();
    const transport = new LiveKitTransport({ roomFactory: () => room });
    await transport.connect({
      url: "wss://livekit.offline.test",
      token: makeThreePartJwt(),
      roomName: "osm_stop_1",
    });

    const track1 = new FakeRemoteAudioTrack("remote-1");
    room.emit(RoomEvent.TrackSubscribed, track1);
    transport.setPlaybackGate("open");
    expect(track1.attachedEl?.muted).toBe(false);
    expect(track1.volume).toBe(1);
    expect(track1.mediaStreamTrack.enabled).toBe(true);
    const playCallsBeforeStop = track1.playCalls;

    // User taps Stop during playback
    transport.stopPlayback();
    expect(transport.isPlaybackStopped).toBe(true);
    expect(transport.playbackGate).toBe("closed");
    expect(track1.attachedEl?.muted).toBe(true);
    expect(track1.volume).toBe(0);
    expect(track1.mediaStreamTrack.enabled).toBe(false);
    expect(track1.pauseCalls).toBeGreaterThanOrEqual(1);

    // Reconnect + new remote audio track + attempt to reopen gate -> MUST STAY SILENT!
    room.emit(RoomEvent.Reconnecting);
    room.emit(RoomEvent.Reconnected);
    const track2 = new FakeRemoteAudioTrack("remote-after-reconnect");
    room.emit(RoomEvent.TrackSubscribed, track2);
    transport.setPlaybackGate("open");

    expect(transport.playbackGate).toBe("closed");
    expect(track1.attachedEl?.muted).toBe(true);
    expect(track1.volume).toBe(0);
    expect(track1.mediaStreamTrack.enabled).toBe(false);
    expect(track1.playCalls).toBe(playCallsBeforeStop);

    expect(track2.attachedEl?.muted).toBe(true);
    expect(track2.volume).toBe(0);
    expect(track2.mediaStreamTrack.enabled).toBe(false);
    expect(track2.playCalls).toBe(0);

    await transport.disconnect();

    // 2. Full ServiceManagerWorkspace UI Stop button + reconnect + fresh sheet_ack proof
    const h = createFakeWorkspaceHarness();
    render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={h.plugin}
        storageBackend={h.storage}
        integratedClient={h.client}
        liveKitRoomFactory={() => h.room}
        onClose={() => {}}
      />,
    );

    fireEvent.click(screen.getByTestId("osm-primary-call-btn"));
    await waitFor(() => expect(h.getHandlers()).not.toBeNull());
    const uiTrack = new FakeRemoteAudioTrack("ui-audio-1");
    act(() => {
      h.room.emit(RoomEvent.TrackSubscribed, uiTrack);
    });
    await h.emitCleanSnapshotAndGrant(makeSnapshot({ seq: 1 }));
    await waitFor(() => expect(uiTrack.attachedEl?.muted).toBe(false));
    const uiPlaysBeforeStop = uiTrack.playCalls;

    // Tap Stop during playback
    fireEvent.click(screen.getByTestId("osm-stop-playback-btn"));
    await waitFor(() => expect(h.stopCalls).toHaveLength(1));
    expect(uiTrack.attachedEl?.muted).toBe(true);
    expect(uiTrack.volume).toBe(0);
    expect(uiTrack.mediaStreamTrack.enabled).toBe(false);

    // Reconnect + fresh sheet_ack -> NO audio resumes!
    act(() => {
      h.room.emit(RoomEvent.Reconnecting);
      h.room.emit(RoomEvent.Reconnected);
    });
    await h.emitCleanSnapshotAndGrant(makeSnapshot({ seq: 2, playback_stopped: true }));
    expect(uiTrack.attachedEl?.muted).toBe(true);
    expect(uiTrack.volume).toBe(0);
    expect(uiTrack.mediaStreamTrack.enabled).toBe(false);
    expect(uiTrack.playCalls).toBe(uiPlaysBeforeStop);
  });
});
