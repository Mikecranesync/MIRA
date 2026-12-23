// @vitest-environment jsdom
import { describe, expect, it, vi, afterEach } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, act, within } from "@testing-library/react";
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
import {
  createInitialServiceManagerState,
  serviceManagerReducer,
  type FieldSnapshotFrame,
  type ManualCitation,
  type OfflineOemPageData,
  type PassdownDraftState,
} from "../state-machine";
import { computeOfflineOemPageDigest } from "../OfflineCitedOemPage";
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
    const incallBar = screen.getByTestId("osm-incall-bar");
    fireEvent.click(within(incallBar).getByRole("button", { name: "Mute" }));
    await waitFor(() => expect(within(incallBar).getByRole("button", { name: "Unmute" })).toBeTruthy());

    // 2. GS10 citation + UNSAVED draft appear together on the same phone (0 saves!)
    const gs10OfflineBase: Omit<OfflineOemPageData, "contentDigest"> = {
      entryId: "automationdirect-gs10-revb-ch6-p6-8-ce10",
      manufacturer: "AutomationDirect",
      model: "DURApulse GS10",
      publicationId: "GS10-M",
      edition: "GS10-M 1st Ed., Rev B",
      chapterLabel: "Ch. 6 Troubleshooting",
      pageNumber: 8,
      printedPageLabel: "6-8",
      pageLabel: "p. 6-8",
      sourceUrl: "https://cdn.automationdirect.com/static/manuals/gs10m/ch6.pdf#page=8",
      pdfSha256: "df9cfc7bf1b9fc1e0f1093122c0d5c358cea921f848d942da8e6fb3f18d43669",
      faultCode: "CE10",
      excerpt:
        "DURApulse GS10 AC Drive User Manual (1st Ed., Rev B, Ch. 6 Troubleshooting, printed p. 6-8): Fault CE10 indicates RS-485 Modbus time-out.",
      safetyNotes:
        "Apply full LOTO, wait for DC bus discharge, and verify zero voltage before touching terminals.",
      nonClaims: "Does not prove cable failure or authorize drive restart without field verification.",
    };
    const gs10Citation: ManualCitation = {
      id: gs10OfflineBase.entryId,
      model: "AutomationDirect DURApulse GS10",
      edition: gs10OfflineBase.edition,
      documentHash: gs10OfflineBase.pdfSha256,
      pageLabel: "p. 6-8",
      printedPageLabel: "6-8",
      pageNumber: 8,
      fileUrl: gs10OfflineBase.sourceUrl,
      sourceUrl: gs10OfflineBase.sourceUrl,
      pdfSha256: gs10OfflineBase.pdfSha256,
      publicationId: "GS10-M",
      chapterLabel: "Ch. 6 Troubleshooting",
      offlinePage: {
        ...gs10OfflineBase,
        contentDigest: computeOfflineOemPageDigest(gs10OfflineBase),
      },
      title: "DURApulse GS10 CE10 — GS10-M",
      available: true,
      excerpt: gs10OfflineBase.excerpt,
      assetEpoch: 1,
      effectiveFactEpoch: 1,
    };

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("NETWORK_DISABLED_OFFLINE_TEST"));

    try {
      const gs10Draft: PassdownDraftState = {
        draftId: "idraft_gs10",
        draftRevision: 1,
        draftDigest: "digest_gs10_rev1",
        equipmentModel: "AutomationDirect DURApulse GS10",
        summaryText:
          "Shift Passdown Draft (UNSAVED) — AutomationDirect DURApulse GS10 (GS10-M 1st Ed., Rev B p. 6-8)",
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
            citations: [gs10Citation],
            passdown_draft: gs10Draft,
          }),
        );
      });

      // Actual digest-verified offline page AND unsaved passdown draft render together with 0 network calls!
      const renderedPage = screen.getByTestId("osm-offline-cited-page");
      expect(renderedPage.getAttribute("data-verified")).toBe("true");
      expect(screen.getByTestId("osm-offline-page-verified-badge").textContent).toContain(
        "Digest Verified · Offline",
      );
      expect(renderedPage.textContent).toContain("DURApulse GS10");
      expect(renderedPage.textContent).toContain("1st Ed., Rev B");
      expect(renderedPage.textContent).toContain("p. 6-8");
      expect(screen.getByTestId("osm-offline-page-body").textContent).toContain("Fault CE10");
      expect(screen.getByTestId("osm-passdown-draft-status").textContent).toContain(
        "Unsaved Draft · Rev 1",
      );
      expect(screen.getByTestId("osm-passdown-draft-text").textContent).toContain("GS10");
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(h.confirmCalls).toHaveLength(0);

      // 3. Tech corrects model -> GS10 offline page removed, ABB ACS150 verified page shown, draft Rev 2 + prior approval invalidated!
      const acsOfflineBase: Omit<OfflineOemPageData, "contentDigest"> = {
        entryId: "abb-acs150-f0001",
        manufacturer: "ABB",
        model: "ACS150",
        publicationId: "3AFE68576032",
        edition: "3AFE68576032 Rev D",
        chapterLabel: "Fault",
        pageNumber: 130,
        printedPageLabel: "130",
        pageLabel: "p. 130",
        sourceUrl:
          "https://library.e.abb.com/public/dff8b3662110475cbbd5363575334004/EN_ACS150_Drives_UM_D_A4.pdf#page=130",
        pdfSha256: "ecc26a17b7f5d3b774263caea016488537ddb1ac7575e9fe38991d551bd4ec95",
        faultCode: "F0001",
        excerpt: "F0001 (OVERCURRENT, FAULT) diagnostic checks on ABB ACS150 Rev D p. 130.",
        safetyNotes: "Complete ABB ACS150 Rev D page 11 electrical isolation before probing.",
        nonClaims: "Motor failure and mechanical jam remain unproved; restart not authorized.",
      };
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
                edition: acsOfflineBase.edition,
                documentHash: acsOfflineBase.pdfSha256,
                pageLabel: "p. 130",
                printedPageLabel: "130",
                pageNumber: 130,
                fileUrl: acsOfflineBase.sourceUrl,
                sourceUrl: acsOfflineBase.sourceUrl,
                pdfSha256: acsOfflineBase.pdfSha256,
                publicationId: "3AFE68576032",
                chapterLabel: "Fault",
                offlinePage: {
                  ...acsOfflineBase,
                  contentDigest: computeOfflineOemPageDigest(acsOfflineBase),
                },
                title: "ACS150 F0001 — 3AFE68576032",
                available: true,
                excerpt: acsOfflineBase.excerpt,
                assetEpoch: 1,
                effectiveFactEpoch: 1,
              },
            ],
            passdown_draft: acs150Draft,
          }),
        );
      });

      const updatedPage = screen.getByTestId("osm-offline-cited-page");
      expect(updatedPage.textContent).toContain("ACS150");
      expect(updatedPage.textContent).not.toContain("GS10");
      expect(screen.getByTestId("osm-passdown-draft-status").textContent).toContain(
        "Unsaved Draft · Rev 2",
      );
      expect(screen.getByTestId("osm-prior-approval-invalidated")).toBeTruthy();
      expect(fetchSpy).not.toHaveBeenCalled();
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
    } finally {
      fetchSpy.mockRestore();
    }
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

  it("P0-06: resets draft, lookup, citation, stop, and approval state on job switch A -> B (no snapshot, empty draft, different draft, and late A confirm)", async () => {
    const draftA: PassdownDraftState = {
      draftId: "idraft_job_A",
      draftRevision: 1,
      draftDigest: "digest_A_1",
      equipmentModel: "AutomationDirect DURApulse GS10",
      summaryText: "Shift Passdown Draft (UNSAVED) — Job A GS10",
      citationStatus: "verified",
      unsupportedNotice: null,
      lookupStatus: "ready",
      lookupQuery: "GS10",
      lookupGeneration: 1,
      status: "unsaved",
      saved: false,
      priorApprovalInvalidated: true,
      approvalVersion: 2,
      savedObsId: null,
      savedAt: null,
    };

    const draftB: PassdownDraftState = {
      draftId: "idraft_job_B",
      draftRevision: 1,
      draftDigest: "digest_B_1",
      equipmentModel: "ABB ACS150",
      summaryText: "Shift Passdown Draft (UNSAVED) — Job B ACS150",
      citationStatus: "verified",
      unsupportedNotice: null,
      lookupStatus: "ready",
      lookupQuery: "ACS150 F0001",
      lookupGeneration: 1,
      status: "unsaved",
      saved: false,
      priorApprovalInvalidated: false,
      approvalVersion: 1,
      savedObsId: null,
      savedAt: null,
    };

    // Hydrate Job A with draft A, error, stop latch, and citation
    let stateA = createInitialServiceManagerState();
    stateA = serviceManagerReducer(stateA, {
      type: "APPLY_FIELD_FRAME",
      frame: makeSnapshot({
        job: "job-A",
        seq: 1,
        lookup_status: "ready",
        playback_stopped: true,
        citations: [
          {
            id: "cit-job-A",
            model: "AutomationDirect DURApulse GS10",
            edition: "GS10-M 1st Ed., Rev B",
            documentHash: "hA",
            pageLabel: "p. 6-8",
            title: "GS10 CE10",
            available: true,
            assetEpoch: 1,
            effectiveFactEpoch: 1,
          },
        ],
        passdown_draft: draftA,
      }),
    });
    stateA = serviceManagerReducer(stateA, {
      type: "PASSDOWN_DRAFT_SAVE_ERROR",
      jobId: "job-A",
      message: "Prior job A save error",
    });
    expect(stateA.jobId).toBe("job-A");
    expect(stateA.passdownDraft?.draftId).toBe("idraft_job_A");

    // 1. Switch A -> B with NO snapshot -> everything from A MUST be cleared
    const stateBNoSnap = serviceManagerReducer(stateA, {
      type: "REOPEN_HISTORY_JOB",
      jobId: "job-B",
    });
    expect(stateBNoSnap.jobId).toBe("job-B");
    expect(stateBNoSnap.passdownDraft).toBeNull();
    expect(stateBNoSnap.citations).toEqual([]);
    expect(stateBNoSnap.lookupStatus).toBe("idle");
    expect(stateBNoSnap.draftSaveError).toBeNull();
    expect(stateBNoSnap.playbackStopped).toBe(false);

    // 2. Switch A -> B with authoritative snapshot having passdown_draft: null -> MUST NOT keep draft A!
    const stateBEmpty = serviceManagerReducer(stateA, {
      type: "REOPEN_HISTORY_JOB",
      jobId: "job-B",
      snapshot: makeSnapshot({
        job: "job-B",
        seq: 1,
        passdown_draft: null,
        citations: [],
        lookup_status: "idle",
        playback_stopped: false,
      }),
    });
    expect(stateBEmpty.jobId).toBe("job-B");
    expect(stateBEmpty.passdownDraft).toBeNull();
    expect(stateBEmpty.citations).toEqual([]);
    expect(stateBEmpty.lookupStatus).toBe("idle");
    expect(stateBEmpty.draftSaveError).toBeNull();
    expect(stateBEmpty.playbackStopped).toBe(false);

    // 3. Switch A -> B with authoritative snapshot carrying different draft B -> ONLY draft B shown
    const stateBDiff = serviceManagerReducer(stateA, {
      type: "REOPEN_HISTORY_JOB",
      jobId: "job-B",
      snapshot: makeSnapshot({
        job: "job-B",
        seq: 1,
        passdown_draft: draftB,
        lookup_status: "ready",
        citations: [],
        playback_stopped: false,
      }),
    });
    expect(stateBDiff.jobId).toBe("job-B");
    expect(stateBDiff.passdownDraft?.draftId).toBe("idraft_job_B");
    expect(stateBDiff.passdownDraft?.equipmentModel).toBe("ABB ACS150");

    // 4. Late confirmation response / snapshot for Job A arriving while Job B is active MUST be ignored!
    const afterLateAConfirm = serviceManagerReducer(stateBDiff, {
      type: "PASSDOWN_DRAFT_SAVED",
      jobId: "job-A",
      obsId: "ipass_stale_A",
      draftRevision: 1,
      draftDigest: "digest_A_1",
    });
    expect(afterLateAConfirm.jobId).toBe("job-B");
    expect(afterLateAConfirm.passdownDraft?.draftId).toBe("idraft_job_B");
    expect(afterLateAConfirm.passdownDraft?.saved).toBe(false);

    const afterLateAFrame = serviceManagerReducer(afterLateAConfirm, {
      type: "APPLY_FIELD_FRAME",
      frame: makeSnapshot({
        job: "job-A",
        seq: 99,
        passdown_draft: { ...draftA, saved: true, status: "saved" },
      }),
    });
    expect(afterLateAFrame.jobId).toBe("job-B");
    expect(afterLateAFrame.passdownDraft?.draftId).toBe("idraft_job_B");
    expect(afterLateAFrame.passdownDraft?.saved).toBe(false);
  });

  it("P1-09: withholds tampered or missing offline page digest honestly with network disabled and clears rendered page on correction", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("NETWORK_DISABLED_OFFLINE_TEST"));

    try {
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
      await h.emitCleanSnapshotAndGrant(makeSnapshot({ seq: 1 }));
      await waitFor(() => expect(screen.getByTestId("osm-screen-active")).toBeTruthy());

      // 1. Tampered contentDigest MUST NOT render verified page body; renders honest unavailable state
      const tamperedPage: OfflineOemPageData = {
        entryId: "automationdirect-gs10-revb-ch6-p6-8-ce10",
        manufacturer: "AutomationDirect",
        model: "DURApulse GS10",
        publicationId: "GS10-M",
        edition: "GS10-M 1st Ed., Rev B",
        chapterLabel: "Ch. 6 Troubleshooting",
        pageNumber: 8,
        printedPageLabel: "6-8",
        pageLabel: "p. 6-8",
        sourceUrl: "https://cdn.automationdirect.com/static/manuals/gs10m/ch6.pdf#page=8",
        pdfSha256: "df9cfc7bf1b9fc1e0f1093122c0d5c358cea921f848d942da8e6fb3f18d43669",
        faultCode: "CE10",
        excerpt: "TAMPERED TEXT THAT MUST NEVER RENDER",
        safetyNotes: "LOTO",
        nonClaims: "None",
        contentDigest: "0".repeat(64),
      };

      act(() => {
        h.getHandlers()?.onSnapshot(
          makeSnapshot({
            seq: 2,
            lookup_status: "ready",
            citations: [
              {
                id: tamperedPage.entryId,
                model: "AutomationDirect DURApulse GS10",
                edition: tamperedPage.edition,
                documentHash: tamperedPage.pdfSha256,
                pageLabel: "p. 6-8",
                offlinePage: tamperedPage,
                title: "GS10 CE10",
                available: true,
                assetEpoch: 1,
                effectiveFactEpoch: 1,
              },
            ],
          }),
        );
      });

      expect(screen.queryByTestId("osm-offline-cited-page")).toBeNull();
      const unavail = screen.getByTestId("osm-offline-page-unavailable");
      expect(unavail.textContent).toContain("digest check failed");
      expect(unavail.textContent).not.toContain("TAMPERED TEXT");
      expect(fetchSpy).not.toHaveBeenCalled();

      // 2. Valid digest-verified offline page renders alongside unsaved draft, then disappears on unsupported correction
      const validBase: Omit<OfflineOemPageData, "contentDigest"> = {
        ...tamperedPage,
        excerpt: "Verified GS10 Rev B Ch. 6 printed p. 6-8: Fault CE10 RS-485 Modbus time-out.",
      };
      act(() => {
        h.getHandlers()?.onSnapshot(
          makeSnapshot({
            seq: 3,
            lookup_status: "ready",
            citations: [
              {
                id: validBase.entryId,
                model: "AutomationDirect DURApulse GS10",
                edition: validBase.edition,
                documentHash: validBase.pdfSha256,
                pageLabel: "p. 6-8",
                offlinePage: {
                  ...validBase,
                  contentDigest: computeOfflineOemPageDigest(validBase),
                },
                title: "GS10 CE10",
                available: true,
                assetEpoch: 1,
                effectiveFactEpoch: 1,
              },
            ],
            passdown_draft: {
              draftId: "idraft_offline_1",
              draftRevision: 1,
              draftDigest: "digest_off_1",
              equipmentModel: "AutomationDirect DURApulse GS10",
              summaryText: "Shift Passdown Draft (UNSAVED) — GS10 CE10",
              citationStatus: "verified",
              unsupportedNotice: null,
              lookupStatus: "ready",
              lookupQuery: "GS10 CE10",
              lookupGeneration: 1,
              status: "unsaved",
              saved: false,
              priorApprovalInvalidated: false,
              approvalVersion: 1,
              savedObsId: null,
              savedAt: null,
            },
          }),
        );
      });

      expect(screen.getByTestId("osm-offline-cited-page")).toBeTruthy();
      expect(screen.getByTestId("osm-passdown-draft-card")).toBeTruthy();
      expect(fetchSpy).not.toHaveBeenCalled();

      // Correction to unsupported model GS99 removes the rendered offline page completely!
      act(() => {
        h.getHandlers()?.onSnapshot(
          makeSnapshot({
            seq: 4,
            lookup_status: "unsupported",
            citations: [],
            passdown_draft: {
              draftId: "idraft_offline_1",
              draftRevision: 2,
              draftDigest: "digest_off_2",
              equipmentModel: "GS99",
              summaryText: "Shift Passdown Draft (UNSAVED) — GS99 (No verified manual)",
              citationStatus: "unsupported_model",
              unsupportedNotice: "No verified OEM manual page available for GS99. Previous citation removed.",
              lookupStatus: "unsupported",
              lookupQuery: "GS99",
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

      expect(screen.queryByTestId("osm-offline-cited-page")).toBeNull();
      expect(screen.getByTestId("osm-unsupported-model-notice").textContent).toContain("GS99");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("P0-06: REOPEN_HISTORY_JOB without snapshot resets Job A fields, preserves unresolved hold, and ignores delayed Job A socket frames with zero side effects", async () => {
    // 1. Reducer unit check: populated Job A -> reopen Job B without snapshot resets ALL Job A fields
    const populatedJobA = {
      ...createInitialServiceManagerState(),
      jobId: "job-a",
      sessionId: "sess-a",
      attemptId: "att-a",
      siteId: "site-a",
      assetId: "asset-a",
      sheetStatus: "live" as const,
      lastAppliedSeq: 9,
      jobRevision: 4,
      safetyVersion: 2,
      siteHoldVersion: 1,
      assetHoldVersion: 1,
      externalLatchVersion: 3,
      correctionFenceVersion: 2,
      openCorrectionCandidateIds: ["cand-a-1"],
      leaseEpoch: 5,
      leaseState: "lease_active" as const,
      unresolvedCorrectionFence: true,
      jobHold: "NONE" as const,
      latchedExternalHold: "NONE" as const,
      effectiveHold: "NONE" as const,
      proceduralVeilRaised: false,
      veilReason: null,
      playbackStopped: true,
    };

    const reopenedClean = serviceManagerReducer(populatedJobA, {
      type: "REOPEN_HISTORY_JOB",
      jobId: "job-b",
    });
    expect(reopenedClean.jobId).toBe("job-b");
    expect(reopenedClean.attemptId).toBeNull();
    expect(reopenedClean.sessionId).toBeNull();
    expect(reopenedClean.siteId).toBeNull();
    expect(reopenedClean.assetId).toBeNull();
    expect(reopenedClean.openCorrectionCandidateIds).toEqual([]);
    expect(reopenedClean.leaseEpoch).toBe(0);
    expect(reopenedClean.leaseState).toBe("none");
    expect(reopenedClean.unresolvedCorrectionFence).toBe(false);
    expect(reopenedClean.sheetStatus).toBe("restoring");
    expect(reopenedClean.proceduralVeilRaised).toBe(true);
    expect(reopenedClean.veilReason).toBe("reopen_restoring");
    expect(reopenedClean.playbackStopped).toBe(false);
    expect(reopenedClean.effectiveHold).toBe("NONE");

    // 1b. Blocking hold variant: unresolved HAZARD_TERMINAL hold is conservatively preserved!
    const heldJobA = {
      ...populatedJobA,
      jobHold: "HAZARD_TERMINAL" as const,
      effectiveHold: "HAZARD_TERMINAL" as const,
    };
    const reopenedHeld = serviceManagerReducer(heldJobA, {
      type: "REOPEN_HISTORY_JOB",
      jobId: "job-b",
    });
    expect(reopenedHeld.jobId).toBe("job-b");
    expect(reopenedHeld.assetId).toBeNull();
    expect(reopenedHeld.siteId).toBeNull();
    expect(reopenedHeld.effectiveHold).toBe("HAZARD_TERMINAL");
    expect(reopenedHeld.proceduralVeilRaised).toBe(true);
    expect(reopenedHeld.veilReason).toBe("safety_hold_active");

    // 2. Workspace integration: delayed Job A socket callbacks after reopening Job B trigger ZERO side effects!
    const h = createFakeWorkspaceHarness();
    const jobBSnap = makeSnapshot({
      job: "job-b",
      session: "",
      site: "site-b",
      asset_id: "asset-b",
      seq: 1,
      observations: [],
      citations: [],
      passdown_draft: null,
      playback_stopped: false,
      effective_hold: "NONE",
    });
    h.client.listJobs = vi.fn(async () => [
      {
        jobId: "job-b",
        sessionId: "sess-b",
        assetLabel: "Asset B",
        startedAtIso: "2026-12-22T10:00:00Z",
        effectiveHold: "NONE" as const,
        status: "settled" as const,
      },
    ]);
    h.client.getJob = vi.fn(async () => jobBSnap);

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
    const staleJobAHandlers = h.getHandlers()!;
    await h.emitCleanSnapshotAndGrant(makeSnapshot({ job: "job-gs10-1", seq: 1 }));
    await waitFor(() => expect(screen.getByTestId("osm-screen-active")).toBeTruthy());

    // Navigate to History and reopen Job B (detaches Job A socket).
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    await waitFor(() => expect(screen.getByText("Reopen Job (No Call)")).toBeTruthy());
    fireEvent.click(screen.getByText("Reopen Job (No Call)"));
    await waitFor(() => expect(h.client.getJob).toHaveBeenCalledWith("job-b"));

    const stopSpy = vi.spyOn(h.room, "disconnect");
    const suppressSpy = vi.spyOn(h.plugin, "suppressReadiness");
    suppressSpy.mockClear();

    // Fire delayed stale Job A socket callbacks AFTER Job B is active.
    act(() => {
      staleJobAHandlers.onSnapshot(
        makeSnapshot({
          job: "job-gs10-1",
          session: "sess-gs10-1",
          seq: 99,
          playback_stopped: true,
          effective_hold: "HAZARD_TERMINAL",
          job_hold: "HAZARD_TERMINAL",
        }),
      );
      staleJobAHandlers.onExternalScopeHold?.(55);
      staleJobAHandlers.onSpokenCorrectionDetected?.("cand-stale", 55);
      staleJobAHandlers.onSheetAckGranted?.({
        readinessGeneration: 1,
        renewalSeq: 99,
        grantedAudioTtlMs: 3000,
        grantedDisplayTtlMs: 5000,
        serverLeaseExpiresAtMs: Date.now() + 5000,
        mediaBoundaryProof: "stale_proof",
      });
    });

    expect(suppressSpy).not.toHaveBeenCalled();
    expect(stopSpy).not.toHaveBeenCalled();
    expect(screen.queryByTestId("osm-playback-stopped-banner")).toBeNull();
  });

  it("P1-09: OfflineCitedOemPage rejects valid mismatched bundle attached to wrong citation and renders honest curated summary + offline SVG preview", async () => {
    const h = createFakeWorkspaceHarness();
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("NETWORK_DISABLED_OFFLINE_TEST"));

    try {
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

      // Genuine digest-valid P01.12 (p. 4-69) bundle attached to a CE10 (p. 6-8) citation!
      const p0112Base: Omit<OfflineOemPageData, "contentDigest"> = {
        entryId: "automationdirect-gs10-revb-ch4-p4-69-p01-12",
        manufacturer: "AutomationDirect",
        model: "DURApulse GS10",
        publicationId: "GS10-M",
        edition: "GS10-M 1st Ed., Rev B",
        chapterLabel: "Ch. 4 Drive Parameters",
        pageNumber: 69,
        printedPageLabel: "4-69",
        pageLabel: "p. 4-69",
        sourceUrl: "https://cdn.automationdirect.com/static/manuals/gs10m/ch4.pdf#page=69",
        pdfSha256: "e02a37a5b3eb5ec38605e604f0b731cfdb5a80f9b205121d4f49fb634625e6f4",
        faultCode: "P01.12",
        excerpt: "P01.12 Acceleration Time 1 parameter page 4-69 content that must not show under CE10.",
        safetyNotes: "LOTO before servicing.",
        nonClaims: "Verify drive parameter table.",
      };
      const validP0112Bundle: OfflineOemPageData = {
        ...p0112Base,
        contentDigest: computeOfflineOemPageDigest(p0112Base),
      };

      const mismatchedCitation: ManualCitation = {
        id: "automationdirect-gs10-revb-ch6-p6-8-ce10",
        model: "AutomationDirect DURApulse GS10",
        edition: "GS10-M 1st Ed., Rev B",
        documentHash: "df9cfc7bf1b9fc1e0f1093122c0d5c358cea921f848d942da8e6fb3f18d43669",
        pageLabel: "p. 6-8",
        printedPageLabel: "6-8",
        pageNumber: 8,
        fileUrl: "https://cdn.automationdirect.com/static/manuals/gs10m/ch6.pdf#page=8",
        sourceUrl: "https://cdn.automationdirect.com/static/manuals/gs10m/ch6.pdf#page=8",
        pdfSha256: "df9cfc7bf1b9fc1e0f1093122c0d5c358cea921f848d942da8e6fb3f18d43669",
        publicationId: "GS10-M",
        chapterLabel: "Ch. 6 Troubleshooting",
        offlinePage: validP0112Bundle,
        title: "GS10 CE10",
        available: true,
        assetEpoch: 1,
        effectiveFactEpoch: 1,
      };

      act(() => {
        h.getHandlers()?.onSnapshot(
          makeSnapshot({
            seq: 2,
            lookup_status: "ready",
            citations: [mismatchedCitation],
          }),
        );
      });

      expect(screen.queryByTestId("osm-offline-cited-page")).toBeNull();
      const mismatchBanner = screen.getByTestId("osm-offline-page-unavailable");
      expect(mismatchBanner.textContent).toContain("does not match");
      expect(mismatchBanner.textContent).not.toContain("Acceleration Time 1");
      expect(fetchSpy).not.toHaveBeenCalled();

      // Now deliver matching digest-valid CE10 (p. 6-8) bundle -> renders honest curated summary + SVG preview
      const ce10Base: Omit<OfflineOemPageData, "contentDigest"> = {
        entryId: "automationdirect-gs10-revb-ch6-p6-8-ce10",
        manufacturer: "AutomationDirect",
        model: "DURApulse GS10",
        publicationId: "GS10-M",
        edition: "GS10-M 1st Ed., Rev B",
        chapterLabel: "Ch. 6 Troubleshooting",
        pageNumber: 8,
        printedPageLabel: "6-8",
        pageLabel: "p. 6-8",
        sourceUrl: "https://cdn.automationdirect.com/static/manuals/gs10m/ch6.pdf#page=8",
        pdfSha256: "df9cfc7bf1b9fc1e0f1093122c0d5c358cea921f848d942da8e6fb3f18d43669",
        faultCode: "CE10",
        excerpt: "Fault CE10 indicates RS-485 Modbus communication time-out on GS10.",
        safetyNotes: "Apply LOTO and verify zero energy.",
        nonClaims: "Does not prove cable failure.",
      };
      const matchingCitation: ManualCitation = {
        ...mismatchedCitation,
        offlinePage: {
          ...ce10Base,
          contentDigest: computeOfflineOemPageDigest(ce10Base),
        },
      };

      act(() => {
        h.getHandlers()?.onSnapshot(
          makeSnapshot({
            seq: 3,
            lookup_status: "ready",
            citations: [matchingCitation],
          }),
        );
      });

      expect(screen.getByTestId("osm-offline-cited-page")).toBeTruthy();
      expect(screen.getByTestId("osm-offline-page-summary-label").textContent).toContain(
        "Curated OEM Summary (Verified Against Source PDF Digest)",
      );
      const previewImg = screen.getByTestId("osm-offline-page-preview") as HTMLImageElement;
      expect(previewImg.getAttribute("src")).toMatch(/^data:image\/svg\+xml;charset=utf-8,/);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("R3-02: reopening Job B during an active Job A call disables microphone, disconnects LiveKit room, ends native leg and session, and resets audio state", async () => {
    // 1. Reducer unit check: REOPEN_HISTORY_JOB resets active call/audio fields in both branches
    const activeCallJobA = {
      ...createInitialServiceManagerState(),
      jobId: "job-a",
      sessionId: "sess-a",
      attemptId: "att-a",
      callPhase: "connected" as const,
      audioStatus: "connected" as const,
      muted: true,
      mediaConnectedAtMs: 123456,
      connectingElapsedSec: 7,
      show15sRecoveryOptions: true,
      terminationStatus: "unknown" as const,
      sheetStatus: "live" as const,
    };

    const reopenedNoSnap = serviceManagerReducer(activeCallJobA, {
      type: "REOPEN_HISTORY_JOB",
      jobId: "job-b",
    });
    expect(reopenedNoSnap.callPhase).toBe("idle");
    expect(reopenedNoSnap.audioStatus).toBe("disconnected");
    expect(reopenedNoSnap.muted).toBe(false);
    expect(reopenedNoSnap.mediaConnectedAtMs).toBeNull();
    expect(reopenedNoSnap.connectingElapsedSec).toBe(0);
    expect(reopenedNoSnap.show15sRecoveryOptions).toBe(false);
    expect(reopenedNoSnap.terminationStatus).toBe("settled");

    const reopenedWithSnap = serviceManagerReducer(activeCallJobA, {
      type: "REOPEN_HISTORY_JOB",
      jobId: "job-b",
      snapshot: makeSnapshot({ job: "job-b", session: "", site: "site-b", asset_id: "asset-b" }),
    });
    expect(reopenedWithSnap.callPhase).toBe("idle");
    expect(reopenedWithSnap.audioStatus).toBe("disconnected");
    expect(reopenedWithSnap.muted).toBe(false);
    expect(reopenedWithSnap.mediaConnectedAtMs).toBeNull();
    expect(reopenedWithSnap.terminationStatus).toBe("settled");

    // 2. Workspace integration: observe LiveKit room, mic, plugin, and session BEFORE switching jobs!
    const h = createFakeWorkspaceHarness();
    const micSpy = vi.spyOn(h.room.localParticipant, "setMicrophoneEnabled");
    const disconnectSpy = vi.spyOn(h.room, "disconnect");
    const pluginEndSpy = vi.spyOn(h.plugin, "end");
    const endSessionSpy = vi.spyOn(h.client, "endSession");

    const jobBSnap = makeSnapshot({
      job: "job-b",
      session: "",
      site: "site-b",
      asset_id: "asset-b",
      seq: 1,
      observations: [],
      citations: [],
      passdown_draft: null,
      playback_stopped: false,
      effective_hold: "NONE",
    });
    h.client.listJobs = vi.fn(async () => [
      {
        jobId: "job-b",
        sessionId: "sess-b",
        assetLabel: "Asset B",
        startedAtIso: "2026-12-22T10:00:00Z",
        effectiveHold: "NONE" as const,
        status: "settled" as const,
      },
    ]);
    h.client.getJob = vi.fn(async () => jobBSnap);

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

    // Connect Job A voice call and verify microphone is enabled once (0 disables, 0 disconnects).
    fireEvent.click(screen.getByTestId("osm-primary-call-btn"));
    await waitFor(() => expect(h.getHandlers()).not.toBeNull());
    await h.emitCleanSnapshotAndGrant(makeSnapshot({ job: "job-gs10-1", seq: 1 }));
    await waitFor(() => expect(screen.getByTestId("osm-screen-active")).toBeTruthy());

    const micEnablesBefore = (micSpy.mock.calls as readonly (readonly unknown[])[]).filter(
      (c) => c[0] === true,
    ).length;
    const micDisablesBefore = (micSpy.mock.calls as readonly (readonly unknown[])[]).filter(
      (c) => c[0] === false,
    ).length;
    expect(micEnablesBefore).toBe(1);
    expect(micDisablesBefore).toBe(0);
    expect(disconnectSpy).toHaveBeenCalledTimes(0);

    // Switch to History and reopen Job B -> MUST tear down Job A's mic, LiveKit room, plugin leg, & session!
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    await waitFor(() => expect(screen.getByText("Reopen Job (No Call)")).toBeTruthy());
    fireEvent.click(screen.getByText("Reopen Job (No Call)"));

    await waitFor(() => {
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
    });

    const micDisablesAfter = (micSpy.mock.calls as readonly (readonly unknown[])[]).filter(
      (c) => c[0] === false,
    ).length;
    expect(micDisablesAfter).toBeGreaterThanOrEqual(1);
    expect(pluginEndSpy).toHaveBeenCalledTimes(1);
    expect(endSessionSpy).toHaveBeenCalledWith("sess-gs10-1");

    // Audio pill must show disconnected (no live microphone/voice session remaining on Job B).
    await waitFor(() => {
      expect(screen.getByText(/Audio:\s*disconnected/i)).toBeTruthy();
    });
  });

  it("R4-01: local microphone/LiveKit/plugin teardown failure and server endSession failure block switching to Job B and preserve uncertain termination status", async () => {
    // 1. Reducer checks: MARK_TERMINATION_UNCERTAIN preserves active audio when unconfirmed,
    //    and REOPEN_HISTORY_JOB preserves uncertain terminationStatus instead of overwriting to settled.
    const activeJobA = {
      ...createInitialServiceManagerState(),
      jobId: "job-a",
      sessionId: "sess-a",
      attemptId: "att-a",
      callPhase: "connected" as const,
      audioStatus: "connected" as const,
      terminationStatus: "unknown" as const,
      sheetStatus: "live" as const,
    };
    const uncertainLocal = serviceManagerReducer(activeJobA, {
      type: "MARK_TERMINATION_UNCERTAIN",
      audioDisconnected: false,
      message: "Local mic shutdown unconfirmed",
    });
    expect(uncertainLocal.terminationStatus).toBe("uncertain");
    expect(uncertainLocal.audioStatus).toBe("connected");
    expect(uncertainLocal.callPhase).toBe("connected");
    expect(uncertainLocal.proceduralVeilRaised).toBe(true);

    const reopenAfterUncertain = serviceManagerReducer(uncertainLocal, {
      type: "REOPEN_HISTORY_JOB",
      jobId: "job-b",
    });
    expect(reopenAfterUncertain.terminationStatus).toBe("uncertain");

    // 2. LiveKitTransport.disconnect propagates setMicrophoneEnabled(false) rejection.
    const hUnit = createFakeWorkspaceHarness();
    const lk = new LiveKitTransport({ roomFactory: () => hUnit.room });
    await lk.connect({ url: "wss://offline.example.test", token: makeThreePartJwt(), roomName: "osm_r4" });
    vi.spyOn(hUnit.room.localParticipant, "setMicrophoneEnabled").mockRejectedValueOnce(
      new Error("MIC_HARDWARE_LOCKED"),
    );
    await expect(lk.disconnect()).rejects.toThrow("LIVEKIT_TEARDOWN_UNCONFIRMED");
    expect(lk.isConnected).toBe(true);
    // Retry succeeds once mic shutdown succeeds.
    await expect(lk.disconnect()).resolves.toBeUndefined();
    expect(lk.isConnected).toBe(false);

    // 3. Workspace integration: injected local microphone shutdown failure BLOCKS opening Job B
    //    and does NOT falsely report Audio: disconnected; retry succeeds once mic shuts down.
    const hMic = createFakeWorkspaceHarness();
    const jobBSnap = makeSnapshot({
      job: "job-b",
      session: "",
      site: "site-b",
      asset_id: "asset-b",
      seq: 1,
      observations: [],
      citations: [],
      passdown_draft: null,
      playback_stopped: false,
      effective_hold: "NONE",
    });
    hMic.client.listJobs = vi.fn(async () => [
      {
        jobId: "job-b",
        sessionId: "sess-b",
        assetLabel: "Asset B",
        startedAtIso: "2026-12-22T10:00:00Z",
        effectiveHold: "NONE" as const,
        status: "settled" as const,
      },
    ]);
    hMic.client.getJob = vi.fn(async () => jobBSnap);
    const endSessionMicSpy = vi.spyOn(hMic.client, "endSession");

    const { unmount: unmountMic } = render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={hMic.plugin}
        storageBackend={hMic.storage}
        integratedClient={hMic.client}
        liveKitRoomFactory={() => hMic.room}
        onClose={() => {}}
      />,
    );

    fireEvent.click(screen.getByTestId("osm-primary-call-btn"));
    await waitFor(() => expect(hMic.getHandlers()).not.toBeNull());
    await hMic.emitCleanSnapshotAndGrant(makeSnapshot({ job: "job-gs10-1", seq: 1 }));
    await waitFor(() => expect(screen.getByTestId("osm-screen-active")).toBeTruthy());

    // Fail setMicrophoneEnabled(false) on first switch attempt!
    const micSpy = vi.spyOn(hMic.room.localParticipant, "setMicrophoneEnabled");
    micSpy.mockRejectedValueOnce(new Error("MIC_SHUTDOWN_FAILED"));

    fireEvent.click(screen.getByRole("button", { name: "History" }));
    await waitFor(() => expect(screen.getByText("Reopen Job (No Call)")).toBeTruthy());
    fireEvent.click(screen.getByText("Reopen Job (No Call)"));

    await waitFor(() => {
      expect(screen.getByText(/local microphone shutdown could not be confirmed/i)).toBeTruthy();
    });
    // MUST NOT open Job B and MUST NOT claim Audio: disconnected!
    expect(screen.queryByText(/asset-b/i)).toBeNull();
    expect(screen.getByText(/Audio:\s*connected/i)).toBeTruthy();
    expect(endSessionMicSpy).not.toHaveBeenCalled();

    // Retrying once mic shutdown succeeds completes the switch to Job B cleanly.
    fireEvent.click(screen.getByText("Reopen Job (No Call)"));
    await waitFor(() => {
      expect(screen.getByText(/Audio:\s*disconnected/i)).toBeTruthy();
    });
    expect(endSessionMicSpy).toHaveBeenCalledWith("sess-gs10-1");
    unmountMic();

    // 4. Workspace integration: injected native plugin.end() failure BLOCKS opening Job B.
    const hPlugin = createFakeWorkspaceHarness();
    hPlugin.client.listJobs = vi.fn(async () => [
      {
        jobId: "job-b",
        sessionId: "sess-b",
        assetLabel: "Asset B",
        startedAtIso: "2026-12-22T10:00:00Z",
        effectiveHold: "NONE" as const,
        status: "settled" as const,
      },
    ]);
    hPlugin.client.getJob = vi.fn(async () => jobBSnap);
    vi.spyOn(hPlugin.plugin, "end").mockRejectedValueOnce(new Error("NATIVE_END_FAILED"));

    const { unmount: unmountPlugin } = render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={hPlugin.plugin}
        storageBackend={hPlugin.storage}
        integratedClient={hPlugin.client}
        liveKitRoomFactory={() => hPlugin.room}
        onClose={() => {}}
      />,
    );

    fireEvent.click(screen.getByTestId("osm-primary-call-btn"));
    await waitFor(() => expect(hPlugin.getHandlers()).not.toBeNull());
    await hPlugin.emitCleanSnapshotAndGrant(makeSnapshot({ job: "job-gs10-1", seq: 1 }));
    await waitFor(() => expect(screen.getByTestId("osm-screen-active")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "History" }));
    await waitFor(() => expect(screen.getByText("Reopen Job (No Call)")).toBeTruthy());
    fireEvent.click(screen.getByText("Reopen Job (No Call)"));

    await waitFor(() => {
      expect(screen.getByText(/native voice session teardown could not be confirmed/i)).toBeTruthy();
    });
    expect(screen.queryByText(/asset-b/i)).toBeNull();
    expect(screen.getByText(/Audio:\s*connected/i)).toBeTruthy();
    unmountPlugin();

    // 5. Workspace integration: injected server endSession() failure BLOCKS opening Job B
    //    and reports uncertain termination instead of settled.
    const hSrv = createFakeWorkspaceHarness();
    hSrv.client.listJobs = vi.fn(async () => [
      {
        jobId: "job-b",
        sessionId: "sess-b",
        assetLabel: "Asset B",
        startedAtIso: "2026-12-22T10:00:00Z",
        effectiveHold: "NONE" as const,
        status: "settled" as const,
      },
    ]);
    hSrv.client.getJob = vi.fn(async () => jobBSnap);
    vi.spyOn(hSrv.client, "endSession").mockRejectedValueOnce(new Error("SERVER_503_TIMEOUT"));

    const { unmount: unmountSrv } = render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={hSrv.plugin}
        storageBackend={hSrv.storage}
        integratedClient={hSrv.client}
        liveKitRoomFactory={() => hSrv.room}
        onClose={() => {}}
      />,
    );

    fireEvent.click(screen.getByTestId("osm-primary-call-btn"));
    await waitFor(() => expect(hSrv.getHandlers()).not.toBeNull());
    await hSrv.emitCleanSnapshotAndGrant(makeSnapshot({ job: "job-gs10-1", seq: 1 }));
    await waitFor(() => expect(screen.getByTestId("osm-screen-active")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "History" }));
    await waitFor(() => expect(screen.getByText("Reopen Job (No Call)")).toBeTruthy());
    fireEvent.click(screen.getByText("Reopen Job (No Call)"));

    await waitFor(() => {
      expect(screen.getByText(/server session termination failed/i)).toBeTruthy();
    });
    expect(screen.queryByText(/asset-b/i)).toBeNull();
    unmountSrv();
  });

  it("R5-01: native call_ended never prematurely reports settled while server endSession is pending or overwrites uncertain after server returns uncertain", async () => {
    // Ordering 1: native call_ended fires while server endSession is STILL pending.
    const hPending = createFakeWorkspaceHarness();
    let resolveEndSession!: (val: { sessionId: string; status: "settled" | "uncertain" }) => void;
    hPending.client.endSession = vi.fn(
      () =>
        new Promise<{ sessionId: string; status: "settled" | "uncertain" }>((resolve) => {
          resolveEndSession = resolve;
        }),
    );

    const statesPending: Array<ReturnType<typeof createInitialServiceManagerState>> = [];
    const { unmount: unmountPending } = render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={hPending.plugin}
        storageBackend={hPending.storage}
        integratedClient={hPending.client}
        liveKitRoomFactory={() => hPending.room}
        onStateChange={(s) => statesPending.push(s)}
        onClose={() => {}}
      />,
    );

    fireEvent.click(screen.getByTestId("osm-primary-call-btn"));
    await waitFor(() => expect(hPending.getHandlers()).not.toBeNull());
    await hPending.emitCleanSnapshotAndGrant(makeSnapshot({ job: "job-gs10-1", seq: 1 }));
    await waitFor(() => expect(screen.getByTestId("osm-screen-active")).toBeTruthy());

    // Click End -> plugin.end() emits call_ended immediately while endSession is still pending!
    fireEvent.click(screen.getByRole("button", { name: "End" }));
    await waitFor(() => expect(hPending.client.endSession).toHaveBeenCalledTimes(1));

    const midState = statesPending[statesPending.length - 1];
    expect(midState.terminationStatus).toBe("ending");
    expect(midState.terminationStatus).not.toBe("settled");

    // Server resolves as uncertain -> final status MUST be uncertain (never settled).
    await act(async () => {
      resolveEndSession({ sessionId: "sess-gs10-1", status: "uncertain" });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(statesPending[statesPending.length - 1].terminationStatus).toBe("uncertain");
    });
    unmountPending();

    // Ordering 2: delayed native call_ended arrives AFTER server already returned uncertain.
    const hDelayed = createFakeWorkspaceHarness();
    let capturedVoiceListener: ((evt: {
      nativeSeq: number;
      attemptId: string | null;
      readinessGeneration: number;
      type: "call_ended";
      detail?: Readonly<Record<string, unknown>>;
    }) => void) | null = null;
    const origAddListener = hDelayed.plugin.addListener.bind(hDelayed.plugin);
    vi.spyOn(hDelayed.plugin, "addListener").mockImplementation(async (eventName, cb) => {
      capturedVoiceListener = cb as typeof capturedVoiceListener;
      return origAddListener(eventName, cb);
    });
    // Suppress synchronous call_ended from plugin.end() so we can deliver it AFTER endSession returns uncertain!
    vi.spyOn(hDelayed.plugin, "end").mockResolvedValueOnce({ status: "settled" } as never);
    hDelayed.client.endSession = vi.fn(async () => ({
      sessionId: "sess-gs10-1",
      status: "uncertain" as const,
    }));

    const statesDelayed: Array<ReturnType<typeof createInitialServiceManagerState>> = [];
    const { unmount: unmountDelayed } = render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={hDelayed.plugin}
        storageBackend={hDelayed.storage}
        integratedClient={hDelayed.client}
        liveKitRoomFactory={() => hDelayed.room}
        onStateChange={(s) => statesDelayed.push(s)}
        onClose={() => {}}
      />,
    );

    fireEvent.click(screen.getByTestId("osm-primary-call-btn"));
    await waitFor(() => expect(hDelayed.getHandlers()).not.toBeNull());
    await hDelayed.emitCleanSnapshotAndGrant(makeSnapshot({ job: "job-gs10-1", seq: 1 }));
    await waitFor(() => expect(screen.getByTestId("osm-screen-active")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "End" }));
    await waitFor(() => {
      expect(statesDelayed[statesDelayed.length - 1].terminationStatus).toBe("uncertain");
    });

    // Now fire delayed native call_ended event -> MUST NOT overwrite uncertain to settled!
    act(() => {
      capturedVoiceListener?.({
        nativeSeq: 999,
        attemptId: statesDelayed[statesDelayed.length - 1].attemptId,
        readinessGeneration: 2,
        type: "call_ended",
        detail: { reason: "delayed_native_end" },
      });
    });

    expect(statesDelayed[statesDelayed.length - 1].terminationStatus).toBe("uncertain");
    expect(screen.getByTestId("osm-screen-completed").textContent).toContain("uncertain");
    expect(screen.getByTestId("osm-screen-completed").textContent).not.toContain("settled");
    unmountDelayed();
  });

  it("R5-02: undefined rejections on mic-only, room-only, and combined teardown failures still throw and block switching to Job B", async () => {
    // 1. Unit checks: mic-only, room-only, and combined Promise.reject(undefined)
    for (const mode of ["mic-only", "room-only", "combined"] as const) {
      const hUnit = createFakeWorkspaceHarness();
      const lk = new LiveKitTransport({ roomFactory: () => hUnit.room });
      await lk.connect({
        url: "wss://offline.example.test",
        token: makeThreePartJwt(),
        roomName: `osm_r5_${mode}`,
      });
      if (mode === "mic-only" || mode === "combined") {
        vi.spyOn(hUnit.room.localParticipant, "setMicrophoneEnabled").mockRejectedValueOnce(
          undefined,
        );
      }
      if (mode === "room-only" || mode === "combined") {
        vi.spyOn(hUnit.room, "disconnect").mockRejectedValueOnce(undefined);
      }
      await expect(lk.disconnect()).rejects.toThrow("LIVEKIT_TEARDOWN_UNCONFIRMED");
      expect(lk.isConnected).toBe(true);
      await expect(lk.disconnect()).resolves.toBeUndefined();
      expect(lk.isConnected).toBe(false);
    }

    // 2. Workspace integration: combined undefined rejections on mic + room MUST block Job B
    //    and report uncertain termination (never settled).
    const hWs = createFakeWorkspaceHarness();
    const jobBSnap = makeSnapshot({
      job: "job-b",
      session: "",
      site: "site-b",
      asset_id: "asset-b",
      seq: 1,
    });
    hWs.client.listJobs = vi.fn(async () => [
      {
        jobId: "job-b",
        sessionId: "sess-b",
        assetLabel: "Asset B",
        startedAtIso: "2026-12-22T10:00:00Z",
        effectiveHold: "NONE" as const,
        status: "settled" as const,
      },
    ]);
    hWs.client.getJob = vi.fn(async () => jobBSnap);

    const statesWs: Array<ReturnType<typeof createInitialServiceManagerState>> = [];
    render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={hWs.plugin}
        storageBackend={hWs.storage}
        integratedClient={hWs.client}
        liveKitRoomFactory={() => hWs.room}
        onStateChange={(s) => statesWs.push(s)}
        onClose={() => {}}
      />,
    );

    fireEvent.click(screen.getByTestId("osm-primary-call-btn"));
    await waitFor(() => expect(hWs.getHandlers()).not.toBeNull());
    await hWs.emitCleanSnapshotAndGrant(makeSnapshot({ job: "job-gs10-1", seq: 1 }));
    await waitFor(() => expect(screen.getByTestId("osm-screen-active")).toBeTruthy());

    vi.spyOn(hWs.room.localParticipant, "setMicrophoneEnabled").mockRejectedValueOnce(undefined);
    vi.spyOn(hWs.room, "disconnect").mockRejectedValueOnce(undefined);

    fireEvent.click(screen.getByRole("button", { name: "History" }));
    await waitFor(() => expect(screen.getByText("Reopen Job (No Call)")).toBeTruthy());
    fireEvent.click(screen.getByText("Reopen Job (No Call)"));

    await waitFor(() => {
      expect(screen.getByText(/local microphone shutdown could not be confirmed/i)).toBeTruthy();
    });
    expect(screen.queryByText(/asset-b/i)).toBeNull();
    expect(screen.getByText(/Audio:\s*connected/i)).toBeTruthy();
    expect(statesWs[statesWs.length - 1].terminationStatus).toBe("uncertain");
  });

  it("INT-03 (reducer): blocks incompatible GS10/PowerFlex citation merging and rejects cross-job, cross-session, and stale-epoch photo/transcript/greeting/voice-command events", () => {
    let st = createInitialServiceManagerState();
    st = serviceManagerReducer(st, {
      type: "RESERVATION_BOUND",
      attemptId: "att-a",
      sessionId: "sess-a",
      jobId: "job-a",
      siteId: "site-1",
      assetId: "asset-gs10",
    });
    const gs10Cit: ManualCitation = {
      id: "automationdirect-gs10-revb-ch6-p6-8-ce10",
      model: "DURApulse GS10",
      edition: "GS10-M 1st Ed., Rev B",
      documentHash: "a".repeat(64),
      pageLabel: "p. 6-8",
      title: "CE10 Communication Error",
      available: true,
      assetEpoch: 2,
      effectiveFactEpoch: 1,
    };
    const pf525Cit: ManualCitation = {
      id: "rockwell-pf525-f004",
      model: "PowerFlex 525",
      edition: "520-UM001 Rev M",
      documentHash: "b".repeat(64),
      pageLabel: "p. 112",
      title: "F004 UnderVoltage",
      available: true,
      assetEpoch: 2,
      effectiveFactEpoch: 1,
    };
    st = serviceManagerReducer(st, {
      type: "APPLY_FIELD_FRAME",
      frame: makeSnapshot({
        job: "job-a",
        session: "sess-a",
        seq: 1,
        asset_epoch: 2,
        citations: [gs10Cit],
        passdown_draft: {
          draftId: "draft-gs10",
          draftRevision: 1,
          draftDigest: "c".repeat(64),
          equipmentModel: "AutomationDirect DURApulse GS10",
          summaryText: "Shift Passdown Draft (UNSAVED): GS10 CE10",
          citationStatus: "verified",
          unsupportedNotice: null,
          lookupStatus: "ready",
          lookupQuery: "GS10 CE10",
          lookupGeneration: 1,
          status: "unsaved",
          saved: false,
          priorApprovalInvalidated: false,
          approvalVersion: 1,
          savedObsId: null,
          savedAt: null,
        },
      }),
    });

    // 1. Conflicting PowerFlex 525 photo analysis on active GS10 job MUST NOT merge citations
    const afterConflictingPhoto = serviceManagerReducer(st, {
      type: "RECEIVE_PHOTO_ANALYSIS",
      analysis: {
        jobId: "job-a",
        sessionId: "sess-a",
        assetEpoch: 2,
        attachmentId: "att-pf",
        vendor: "Allen-Bradley",
        model: "PowerFlex 525",
        faultCode: "F004",
        citations: [pf525Cit],
        spoken: false,
        ts: "2026-12-23T00:01:00Z",
      },
    });
    expect(afterConflictingPhoto.lastPhotoAnalysis).toBeNull();
    expect(afterConflictingPhoto.activeCitations.map((c) => c.id)).toEqual([gs10Cit.id]);
    expect(afterConflictingPhoto.citations.map((c) => c.id)).toEqual([gs10Cit.id]);

    // 2. Stale assetEpoch photo/transcript/greeting/voice-command MUST be ignored
    const afterStaleEpoch = serviceManagerReducer(st, {
      type: "RECEIVE_PHOTO_ANALYSIS",
      analysis: {
        jobId: "job-a",
        sessionId: "sess-a",
        assetEpoch: 1, // stale vs assetEpoch 2
        attachmentId: "att-old-epoch",
        model: "DURApulse GS10",
        citations: [{ ...gs10Cit, id: "stale-cit", assetEpoch: 1 }],
        spoken: false,
        ts: "2026-12-23T00:01:05Z",
      },
    });
    expect(afterStaleEpoch).toBe(st);

    // 3. Switch to Job B -> delayed Job A photo_analysis, transcript, greeting, voice_command rejected
    const jobBState = serviceManagerReducer(st, {
      type: "REOPEN_HISTORY_JOB",
      jobId: "job-b",
      snapshot: makeSnapshot({
        job: "job-b",
        session: "sess-b",
        seq: 1,
        asset_epoch: 1,
        citations: [],
        passdown_draft: null,
      }),
    });
    expect(jobBState.jobId).toBe("job-b");

    const afterDelayedPhoto = serviceManagerReducer(jobBState, {
      type: "RECEIVE_PHOTO_ANALYSIS",
      analysis: {
        jobId: "job-a",
        sessionId: "sess-a",
        assetEpoch: 1,
        attachmentId: "att-job-a",
        vendor: "Allen-Bradley",
        model: "PowerFlex 525",
        faultCode: "F004",
        citations: [{ ...pf525Cit, assetEpoch: 1 }],
        spoken: false,
        ts: "2026-12-23T00:02:00Z",
      },
    });
    expect(afterDelayedPhoto.lastPhotoAnalysis).toBeNull();
    expect(afterDelayedPhoto.activeCitations).toHaveLength(0);
    expect(afterDelayedPhoto.citations).toHaveLength(0);

    const afterDelayedTranscript = serviceManagerReducer(jobBState, {
      type: "APPEND_TRANSCRIPT_TURN",
      turn: {
        turnId: "turn-job-a",
        jobId: "job-a",
        sessionId: "sess-a",
        assetEpoch: 1,
        speaker: "mira",
        text: "Leaked Job A transcript",
        final: true,
        ts: "2026-12-23T00:02:01Z",
        citations: [{ ...pf525Cit, assetEpoch: 1 }],
      },
    });
    expect(afterDelayedTranscript.transcriptTurns).toHaveLength(0);
    expect(afterDelayedTranscript.activeCitations).toHaveLength(0);

    const afterDelayedGreeting = serviceManagerReducer(jobBState, {
      type: "RECEIVE_GREETING_READY",
      jobId: "job-a",
      sessionId: "sess-a",
      text: "Leaked Job A greeting",
    });
    expect(afterDelayedGreeting.greetingReady).toBe(false);

    const afterDelayedVoiceCmd = serviceManagerReducer(jobBState, {
      type: "RECEIVE_VOICE_COMMAND",
      notice: {
        jobId: "job-a",
        sessionId: "sess-a",
        command: "set_audio_route",
        route: "earpiece",
        status: "executed",
        message: "Leaked Job A voice command",
        ts: "2026-12-23T00:02:02Z",
      },
    });
    expect(afterDelayedVoiceCmd.voiceCommandNotice).toBeNull();
    expect(afterDelayedVoiceCmd.endpoint).toBe(jobBState.endpoint);
  });

  it("INT-03 (workspace): rejects delayed Job A photo upload and WS greeting/transcript/photo/voice-command callbacks after switching to Job B with zero side effects", async () => {
    const h = createFakeWorkspaceHarness();
    const jobBSnap = makeSnapshot({
      job: "job-b-iso",
      session: "sess-b-iso",
      site: "site-b",
      asset_id: "asset-b",
      seq: 1,
      asset_epoch: 1,
      citations: [],
      passdown_draft: null,
    });
    h.client.listJobs = vi.fn(async () => [
      {
        jobId: "job-b-iso",
        sessionId: "sess-b-iso",
        assetLabel: "Asset B",
        startedAtIso: "2026-12-22T10:00:00Z",
        effectiveHold: "NONE" as const,
        status: "settled" as const,
      },
    ]);
    h.client.getJob = vi.fn(async () => jobBSnap);

    type UploadRes = {
      attachmentId: string;
      jobId: string;
      filename: string;
      contentType: string;
      sizeBytes: number;
      sha256: string;
      isPrivate: boolean;
      extracted: { vendor: string; model: string; faultCode: string };
      citations: ManualCitation[];
      assetEpoch: number;
    };
    let resolveUpload!: (val: UploadRes) => void;
    h.client.uploadAttachment = vi.fn(
      () =>
        new Promise<UploadRes>((resolve) => {
          resolveUpload = resolve;
        }),
    );

    const states: Array<ReturnType<typeof createInitialServiceManagerState>> = [];
    render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={h.plugin}
        storageBackend={h.storage}
        integratedClient={h.client}
        liveKitRoomFactory={() => h.room}
        onStateChange={(s) => states.push(s)}
        onClose={() => {}}
      />,
    );

    // 1. Start call on Job A
    fireEvent.click(screen.getByTestId("osm-primary-call-btn"));
    await waitFor(() => expect(h.getHandlers()).not.toBeNull());
    const jobAHandlers = h.getHandlers()!;
    await h.emitCleanSnapshotAndGrant(makeSnapshot({ job: "job-gs10-1", seq: 1 }));
    await waitFor(() => expect(screen.getByTestId("osm-screen-active")).toBeTruthy());

    // 2. Stage and start an in-flight photo upload on Job A
    fireEvent.click(screen.getAllByRole("button", { name: /^Camera$/i })[0]);
    await waitFor(() => expect(screen.getByTestId("osm-screen-camera")).toBeTruthy());
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const cleanJpeg = new Uint8Array([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9,
    ]);
    const file = new File([cleanJpeg], "job_a_nameplate.jpg", { type: "image/jpeg" });
    fireEvent.change(fileInput, { target: { files: [file] } });
    await waitFor(() => expect(screen.getByTestId("osm-photo-preview-img")).toBeTruthy());
    fireEvent.click(screen.getByLabelText(/I consent to upload this sanitized still/i));
    fireEvent.click(screen.getByRole("button", { name: /Attach Photo/i }));
    await waitFor(() => expect(h.client.uploadAttachment).toHaveBeenCalledTimes(1));

    // 3. Switch to Job B via History while Job A upload is still in flight
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    await waitFor(() => expect(screen.getByText("Reopen Job (No Call)")).toBeTruthy());
    fireEvent.click(screen.getByText("Reopen Job (No Call)"));
    await waitFor(() => expect(states[states.length - 1].jobId).toBe("job-b-iso"));

    const stopRingbackSpy = vi.spyOn(h.plugin, "stopRingback");
    const endpointSpy = vi.spyOn(h.plugin, "requestEndpoint");
    const endSpy = vi.spyOn(h.plugin, "end");
    const endSessionCountBefore = (h.client.endSession as ReturnType<typeof vi.fn>).mock.calls.length;

    // 4. Delayed Job A WS callbacks fire AFTER Job B is open -> ZERO dispatch, ZERO side effects
    act(() => {
      jobAHandlers.onGreetingReady?.({
        jobId: "job-gs10-1",
        sessionId: "sess-gs10-1",
        text: "Stale Job A greeting",
        ts: "2026-12-23T00:05:00Z",
      });
      jobAHandlers.onTranscript?.({
        turnId: "stale-turn-a",
        jobId: "job-gs10-1",
        sessionId: "sess-gs10-1",
        speaker: "mira",
        text: "Stale Job A transcript",
        final: true,
        ts: "2026-12-23T00:05:01Z",
        citations: [],
      });
      jobAHandlers.onPhotoAnalysis?.({
        jobId: "job-gs10-1",
        sessionId: "sess-gs10-1",
        attachmentId: "att-ws-a",
        vendor: "Allen-Bradley",
        model: "PowerFlex 525",
        faultCode: "F004",
        citations: [
          {
            id: "rockwell-pf525-f004",
            model: "PowerFlex 525",
            edition: "520-UM001",
            documentHash: "e".repeat(64),
            pageLabel: "p. 112",
            title: "F004 UnderVoltage",
            available: true,
            assetEpoch: 1,
            effectiveFactEpoch: 1,
          },
        ],
        spoken: false,
        ts: "2026-12-23T00:05:02Z",
      });
      jobAHandlers.onVoiceCommand?.({
        jobId: "job-gs10-1",
        sessionId: "sess-gs10-1",
        command: "set_audio_route",
        route: "earpiece",
        status: "executed",
        message: "Stale Job A route",
        ts: "2026-12-23T00:05:03Z",
      });
      jobAHandlers.onVoiceCommand?.({
        jobId: "job-gs10-1",
        sessionId: "sess-gs10-1",
        command: "end_call",
        status: "executed",
        message: "Stale Job A end_call",
        ts: "2026-12-23T00:05:04Z",
      });
    });

    // 5. Delayed Job A HTTP uploadAttachment promise resolves AFTER Job B is open -> ZERO pollution
    await act(async () => {
      resolveUpload({
        attachmentId: "att-http-job-a",
        jobId: "job-gs10-1",
        filename: "job_a_nameplate.jpg",
        contentType: "image/jpeg",
        sizeBytes: cleanJpeg.byteLength,
        sha256: "f".repeat(64),
        isPrivate: true,
        extracted: { vendor: "Allen-Bradley", model: "PowerFlex 525", faultCode: "F004" },
        citations: [
          {
            id: "rockwell-pf525-f004",
            model: "PowerFlex 525",
            edition: "520-UM001",
            documentHash: "e".repeat(64),
            pageLabel: "p. 112",
            title: "F004 UnderVoltage",
            available: true,
            assetEpoch: 1,
            effectiveFactEpoch: 1,
          },
        ],
        assetEpoch: 1,
      });
      await Promise.resolve();
    });

    const latest = states[states.length - 1];
    expect(latest.jobId).toBe("job-b-iso");
    expect(latest.lastPhotoAnalysis).toBeNull();
    expect(latest.activeCitations).toHaveLength(0);
    expect(latest.citations).toHaveLength(0);
    expect(latest.transcriptTurns).toHaveLength(0);
    expect(latest.voiceCommandNotice).toBeNull();
    expect(stopRingbackSpy).not.toHaveBeenCalled();
    expect(endpointSpy).not.toHaveBeenCalled();
    expect(endSpy).not.toHaveBeenCalled();
    expect((h.client.endSession as ReturnType<typeof vi.fn>).mock.calls.length).toBe(
      endSessionCountBefore,
    );
  });
});
