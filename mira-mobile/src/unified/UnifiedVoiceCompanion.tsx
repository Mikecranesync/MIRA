import "@factorylm/theme/workspace.css";
import "@factorylm/ui/conversation.css";
import "./unified.css";
import { useEffect, useState } from "react";
import { preferencesStore } from "../lib/offline-queue";
import {
  VOICE_COMPANION_URL_KEY,
  buildVoiceCompanionJoinUrl,
  buildVoiceCompanionReaderUrl,
  getConfiguredVoiceHotline,
  getDefaultVoiceCompanionBaseUrl,
  normalizeVoiceCompanionBaseUrl,
} from "../lib/voice-companion";

export interface UnifiedVoiceCompanionProps {
  readonly onBack: () => void;
  readonly defaultBaseUrl?: string | null;
  readonly hotline?: { readonly display: string; readonly href: string } | null;
}

export function UnifiedVoiceCompanion({
  onBack,
  defaultBaseUrl,
  hotline,
}: UnifiedVoiceCompanionProps) {
  const envDefault =
    defaultBaseUrl !== undefined
      ? normalizeVoiceCompanionBaseUrl(defaultBaseUrl)
      : getDefaultVoiceCompanionBaseUrl();
  const activeHotline = hotline !== undefined ? hotline : getConfiguredVoiceHotline();

  const [savedBaseUrl, setSavedBaseUrl] = useState<string | null>(envDefault);
  const [urlInput, setUrlInput] = useState<string>(envDefault ?? "");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const stored = await preferencesStore.get(VOICE_COMPANION_URL_KEY);
        if (!live) return;
        const normalized = normalizeVoiceCompanionBaseUrl(stored);
        if (normalized) {
          setSavedBaseUrl(normalized);
          setUrlInput(normalized);
        }
      } catch {
        // Keep build-time default if local storage is unavailable.
      }
    })();
    return () => {
      live = false;
    };
  }, []);

  const ownerJoinUrl = savedBaseUrl ? buildVoiceCompanionJoinUrl(savedBaseUrl) : null;
  const readerJoinUrl = savedBaseUrl ? buildVoiceCompanionReaderUrl(savedBaseUrl) : null;

  const openExternal = (url: string | null) => {
    if (!url) {
      setErrorMessage("Set a valid HTTPS MIRA Voice address first.");
      return;
    }
    setErrorMessage(null);
    // ADR-0034 trust boundary: external voice companion opens in system browser only.
    window.open(url, "_blank", "noopener,noreferrer");
  };

  const handleSaveAddress = async (e: React.FormEvent) => {
    e.preventDefault();
    const normalized = normalizeVoiceCompanionBaseUrl(urlInput);
    if (!normalized) {
      setStatusMessage(null);
      setErrorMessage("Enter a valid HTTPS address (for example https://voice.factorylm.com).");
      return;
    }
    setErrorMessage(null);
    try {
      await preferencesStore.set(VOICE_COMPANION_URL_KEY, normalized);
      setSavedBaseUrl(normalized);
      setUrlInput(normalized);
      setStatusMessage("Companion server address saved.");
    } catch {
      setErrorMessage("Could not save server address on this device.");
    }
  };

  const handleResetAddress = async () => {
    setErrorMessage(null);
    try {
      await preferencesStore.remove(VOICE_COMPANION_URL_KEY);
      setSavedBaseUrl(envDefault);
      setUrlInput(envDefault ?? "");
      setStatusMessage(
        envDefault ? "Reset to default companion server." : "Cleared custom companion server.",
      );
    } catch {
      setErrorMessage("Could not reset server address on this device.");
    }
  };

  return (
    <div className="unified-root unified-updates" data-testid="unified-voice-companion">
      <header className="unified-updates__header">
        <button type="button" className="unified-updates__back" onClick={onBack}>
          <span aria-hidden="true">←</span> Back
        </button>
        <div>
          <p className="fl-card__label">Hands-free phone assistant</p>
          <h1>MIRA Voice Companion</h1>
        </div>
      </header>

      <main className="unified-updates__content">
        <section className="fl-card" aria-labelledby="voice-pair-heading">
          <p className="fl-card__label">Live field sheet</p>
          <h2 id="voice-pair-heading">Pair with an active phone call</h2>
          <p className="fl-card__meta">
            During a MIRA Voice call, say &ldquo;Put the guide on my phone&rdquo; to hear a 6-digit
            one-time code, then open the live field sheet in your browser.
          </p>

          <div className="fl-card__actions unified-updates__actions">
            <button
              type="button"
              className="unified-updates__primary"
              disabled={!ownerJoinUrl}
              onClick={() => openExternal(ownerJoinUrl)}
            >
              Open Owner Field Sheet
            </button>
            <button
              type="button"
              disabled={!readerJoinUrl}
              onClick={() => openExternal(readerJoinUrl)}
            >
              Open Shift / Management Reader
            </button>
            {activeHotline ? (
              <a className="unified-updates__link" href={activeHotline.href}>
                Call MIRA Voice ({activeHotline.display})
              </a>
            ) : null}
          </div>

          {!ownerJoinUrl ? (
            <p className="fl-card__meta" role="status">
              Enter your hosted HTTPS MIRA Voice Companion address below to enable one-tap launch.
            </p>
          ) : null}
        </section>

        <section className="fl-card" aria-labelledby="voice-host-heading">
          <p className="fl-card__label">Server connection</p>
          <h2 id="voice-host-heading">Companion server address</h2>
          <form onSubmit={(e) => void handleSaveAddress(e)}>
            <label htmlFor="voice-companion-url" className="fl-card__meta">
              HTTPS server URL (never includes tokens in the link)
            </label>
            <input
              id="voice-companion-url"
              type="url"
              inputMode="url"
              placeholder="https://voice.factorylm.com"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              style={{
                width: "100%",
                padding: "10px 12px",
                marginTop: "8px",
                marginBottom: "10px",
                borderRadius: "8px",
                border: "1px solid var(--border, #334155)",
                background: "var(--surface, #0f172a)",
                color: "inherit",
              }}
            />
            <div className="fl-card__actions unified-updates__actions">
              <button type="submit" className="unified-updates__primary">
                Save address
              </button>
              <button type="button" onClick={() => void handleResetAddress()}>
                Reset
              </button>
            </div>
          </form>
          {errorMessage ? (
            <p className="fl-card__meta" role="alert">
              {errorMessage}
            </p>
          ) : null}
          {statusMessage ? (
            <p className="unified-updates__result" role="status">
              {statusMessage}
            </p>
          ) : null}
        </section>

        <section className="fl-card" aria-labelledby="voice-safety-heading">
          <p className="fl-card__label">Plant safety rules</p>
          <h2 id="voice-safety-heading">Safety &amp; privacy guarantees</h2>
          <p className="fl-card__meta">
            MIRA never authorizes equipment restart. Emergency safety holds stay locked until
            cleared physically under site lockout/tagout procedures. Shift passdowns stay separate
            from management reports, and private technician coaching notes are never shared with
            management.
          </p>
        </section>
      </main>
    </div>
  );
}
