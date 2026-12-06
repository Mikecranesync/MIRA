import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChatTurn } from "../../lib/sse";
import { answerOffline, supportsOfflinePacks } from "../../offline/offline-router";
import {
  assertModelFitsDevice,
  LocalLLM,
  PHI4_MINI_Q4_MANIFEST,
  type ModelDownloadProgressEvent,
  type ModelStatus,
} from "../../plugins/local-llm";
import { UnifiedChat } from "../../screens/UnifiedChat";

const META = {
  notebookId: "",
  threadId: "offline",
  projectId: "",
  title: "MIRA Offline",
  asset: null,
  identityConfirmed: false,
};

function formatMb(bytes: number): string {
  return `${Math.round(bytes / 1_000_000).toLocaleString()} MB`;
}

export function OfflineChat({
  onExit,
  exitLabel = "Back",
  initialQuestion,
}: {
  onExit?: () => void;
  exitLabel?: string;
  initialQuestion?: string | null;
}) {
  const [turns, setTurns] = useState<{ q: string; a: ChatTurn }[]>([]);
  const [pending, setPending] = useState<{ q: string; a: ChatTurn } | null>(null);
  const [busy, setBusy] = useState(false);
  const [streaming, setStreaming] = useState(false);

  const [modelStatus, setModelStatus] = useState<ModelStatus | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<ModelDownloadProgressEvent | null>(null);
  const [modelBusy, setModelBusy] = useState(false);
  const [modelError, setModelError] = useState<string | null>(null);

  const inFlight = useRef(false);
  const abortCtlRef = useRef<AbortController | null>(null);
  const initialQuestionSent = useRef(false);
  const androidSupported = supportsOfflinePacks();

  const refreshModelStatus = useCallback(async () => {
    if (!androidSupported) return;
    try {
      const status = await LocalLLM.getModelStatus({ modelId: PHI4_MINI_Q4_MANIFEST.modelId });
      setModelStatus(status);
    } catch {
      setModelStatus(null);
    }
  }, [androidSupported]);

  useEffect(() => {
    if (!androidSupported) return;
    let alive = true;
    let handle: { remove: () => Promise<void> } | null = null;

    void LocalLLM.getModelStatus({ modelId: PHI4_MINI_Q4_MANIFEST.modelId })
      .then((status) => {
        if (alive) setModelStatus(status);
      })
      .catch(() => {
        if (alive) setModelStatus(null);
      });

    void LocalLLM.addListener("downloadProgress", (ev) => {
      if (!alive || ev.modelId !== PHI4_MINI_Q4_MANIFEST.modelId) return;
      setDownloadProgress(ev);
      if (ev.phase === "error" && ev.error) {
        setModelError(ev.error);
      }
      if (ev.phase === "ready") {
        void refreshModelStatus();
      }
    })
      .then((h) => {
        if (alive) handle = h;
        else void h.remove().catch(() => {});
      })
      .catch(() => {});

    return () => {
      alive = false;
      abortCtlRef.current?.abort();
      if (handle) void handle.remove().catch(() => {});
    };
  }, [androidSupported, refreshModelStatus]);

  const send = useCallback(async (raw: string) => {
    const q = raw.trim();
    if (!q || inFlight.current) return;
    inFlight.current = true;
    const ctl = new AbortController();
    abortCtlRef.current = ctl;
    setBusy(true);
    setStreaming(false);
    setPending({ q, a: { answer: "", citations: [], status: "" } });
    try {
      const a = await answerOffline(q, undefined, {
        signal: ctl.signal,
        onRequestStarted: () => {
          if (!ctl.signal.aborted) setStreaming(true);
        },
        onToken: (partial) => {
          if (ctl.signal.aborted) return;
          setStreaming(true);
          setPending({ q, a: { answer: partial, citations: [], status: "" } });
        },
      });
      setTurns((current) => [...current, { q, a }]);
    } finally {
      abortCtlRef.current = null;
      inFlight.current = false;
      setStreaming(false);
      setPending(null);
      setBusy(false);
    }
  }, []);

  const stop = useCallback(() => {
    abortCtlRef.current?.abort();
    setStreaming(false);
  }, []);

  const downloadModel = useCallback(async () => {
    if (modelBusy) return;
    setModelError(null);
    setModelBusy(true);
    try {
      const device = await LocalLLM.getDeviceMemory();
      assertModelFitsDevice(PHI4_MINI_Q4_MANIFEST, device);
      setDownloadProgress({
        modelId: PHI4_MINI_Q4_MANIFEST.modelId,
        bytesDownloaded: 0,
        totalBytes: PHI4_MINI_Q4_MANIFEST.sizeBytes,
        phase: "downloading",
      });
      const status = await LocalLLM.downloadModel({
        modelId: PHI4_MINI_Q4_MANIFEST.modelId,
        url: PHI4_MINI_Q4_MANIFEST.downloadUrl,
        sha256: PHI4_MINI_Q4_MANIFEST.sha256,
        sizeBytes: PHI4_MINI_Q4_MANIFEST.sizeBytes,
        wifiOnly: true,
        filename: PHI4_MINI_Q4_MANIFEST.filename,
      });
      setModelStatus(status);
      setDownloadProgress(null);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setModelError(message || "Could not download offline AI model.");
      setDownloadProgress(null);
    } finally {
      setModelBusy(false);
    }
  }, [modelBusy]);

  const deleteModel = useCallback(async () => {
    if (modelBusy) return;
    setModelError(null);
    setModelBusy(true);
    try {
      await LocalLLM.deleteModel({ modelId: PHI4_MINI_Q4_MANIFEST.modelId });
      setDownloadProgress(null);
      await refreshModelStatus();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setModelError(message || "Could not delete offline AI model.");
    } finally {
      setModelBusy(false);
    }
  }, [modelBusy, refreshModelStatus]);

  useEffect(() => {
    if (!initialQuestion || initialQuestionSent.current) return;
    initialQuestionSent.current = true;
    void send(initialQuestion);
  }, [initialQuestion, send]);

  const modelCard = useMemo(() => {
    const installed = Boolean(modelStatus?.installed);
    const verified = Boolean(modelStatus?.sha256Verified);
    const loaded = Boolean(modelStatus?.loaded);
    const activePhase = downloadProgress?.phase;
    const isWorking = modelBusy || activePhase === "downloading" || activePhase === "verifying";
    const total = downloadProgress?.totalBytes || PHI4_MINI_Q4_MANIFEST.sizeBytes;
    const downloaded = downloadProgress?.bytesDownloaded ?? 0;
    const pct = total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : 0;

    let statusLine = `Not installed (${formatMb(PHI4_MINI_Q4_MANIFEST.sizeBytes)})`;
    if (!androidSupported) {
      statusLine = "Available on Android tablets";
    } else if (activePhase === "verifying") {
      statusLine = "Verifying SHA-256…";
    } else if (activePhase === "downloading") {
      statusLine = `Downloading… ${pct}%`;
    } else if (installed && verified) {
      statusLine = loaded
        ? `Ready (SHA-256 verified · ${modelStatus?.residentRamMb ?? 0} MB loaded)`
        : "Ready (SHA-256 verified)";
    } else if (installed) {
      statusLine = "Installed (verification required)";
    }

    return (
      <section className="offline-model-card" aria-label="Offline AI Model" data-testid="offline-model-card">
        <h2 className="offline-model-card__title">Offline AI Model</h2>
        <p className="offline-model-card__name">phi4-mini</p>
        <p className="offline-model-card__status" data-testid="offline-model-status">{statusLine}</p>
        {(activePhase === "downloading" || activePhase === "verifying") && (
          <progress
            className="offline-model-card__progress"
            max={total}
            value={activePhase === "verifying" ? total : downloaded}
            aria-label="Offline model download progress"
          />
        )}
        {modelError && (
          <p className="offline-model-card__error" role="status">{modelError}</p>
        )}
        {androidSupported && !installed && (
          <button
            type="button"
            className="offline-model-card__action offline-model-card__action--primary"
            disabled={isWorking}
            onClick={() => void downloadModel()}
          >
            {isWorking ? "Downloading…" : "Download over Wi-Fi"}
          </button>
        )}
        {androidSupported && installed && (
          <button
            type="button"
            className="offline-model-card__action"
            disabled={isWorking}
            onClick={() => void deleteModel()}
          >
            Delete
          </button>
        )}
      </section>
    );
  }, [androidSupported, deleteModel, downloadModel, downloadProgress, modelBusy, modelError, modelStatus]);

  return (
    <div className="unified-root offline-chat" data-testid="offline-chat">
      <UnifiedChat
        turns={[]}
        liveTurns={turns}
        pending={pending}
        busy={busy}
        canStop={streaming}
        canRetry={false}
        chatError={null}
        handlers={{ onSend: (text) => void send(text), onStop: stop, onCitation: () => {} }}
        host={{
          projects: [],
          machines: [],
          onOpenItem: () => {},
          navigationContent: modelCard,
          navigationFooter: onExit && <button type="button" className="btn-link" onClick={onExit}>{exitLabel}</button>,
        }}
        meta={META}
        attachmentNotebookId={null}
        groundingLine={() => "Public drive packs · this conversation stays on this screen"}
      />
    </div>
  );
}
