import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatTurn } from "../../lib/sse";
import { answerOffline } from "../../offline/offline-router";
import { UnifiedChat } from "../../screens/UnifiedChat";

const META = {
  notebookId: "",
  threadId: "offline",
  projectId: "",
  title: "MIRA Offline",
  asset: null,
  identityConfirmed: false,
};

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
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const initialQuestionSent = useRef(false);

  const send = useCallback(async (raw: string) => {
    const q = raw.trim();
    if (!q || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      const a = await answerOffline(q);
      setTurns((current) => [...current, { q, a }]);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    if (!initialQuestion || initialQuestionSent.current) return;
    initialQuestionSent.current = true;
    void send(initialQuestion);
  }, [initialQuestion, send]);

  return (
    <div className="unified-root offline-chat" data-testid="offline-chat">
      <UnifiedChat
        turns={[]}
        liveTurns={turns}
        pending={null}
        busy={busy}
        canStop={false}
        canRetry={false}
        chatError={null}
        handlers={{ onSend: (text) => void send(text), onStop: () => {}, onCitation: () => {} }}
        host={{
          projects: [],
          machines: [],
          onOpenItem: () => {},
          navigationFooter: onExit && <button type="button" className="btn-link" onClick={onExit}>{exitLabel}</button>,
        }}
        meta={META}
        attachmentNotebookId={null}
        groundingLine={() => "Public drive packs · this conversation stays on this screen"}
      />
    </div>
  );
}
