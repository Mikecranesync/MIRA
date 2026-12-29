// Offline component host. All browser requests are intercepted by the test.
import React from "react";
import { createRoot } from "react-dom/client";
import { NewProjectSetup } from "@/factorylm-ui/NewProjectSetup";
import { uploadPdf, attachSource } from "@/factorylm-ui/new-project-setup-logic";
import { NotebookChat } from "@/components/equipment/NotebookChat";
import { persistedTurns } from "@/components/equipment/notebook-chat-utils";

const root = createRoot(document.getElementById("app")!);
const base = "/hub/api/equipment-notebooks/";
const createNotebook = async (body: object) => {
  const response = await fetch(base, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return (await response.json()).notebook.id;
};
const id = location.search.slice(1);
async function show() {
  const data = await (await fetch(base + id + "/")).json();
  const sources = data.sources.filter((s: { readiness: { canChat: boolean } }) => s.readiness.canChat);
  const deps = { sleep: async () => {}, apiBase: "/hub", fetch: window.fetch.bind(window), createNotebook };
  root.render(
    <>
      <h2>{data.notebook.displayName}</h2>
      {sources.length ? (
        <p>{sources.length} searchable manual</p>
      ) : (
        <label>
          Upload again{" "}
          <input
            type="file"
            onChange={async (event) => {
              const pdf = event.target.files![0];
              await uploadPdf(data.notebook.nodeId, pdf, deps, async (doc, key) => {
                const outcome = await attachSource(id, doc, pdf.name, key, deps);
                if (outcome.attachFailed) throw Error(outcome.message!);
              });
              await show();
            }}
          />
        </label>
      )}
      {sources.length > 0 && (
        <NotebookChat
          notebookId={id}
          enabledDocIds={sources.map((s: { docId: string }) => s.docId)}
          initialTurns={persistedTurns(data.turns)}
          onOpenCitation={async (c) => {
            const result = await (
              await fetch(base + id + "/sources/" + c.docId + "/passage/?page=" + c.page)
            ).json();
            document.querySelector("aside")!.textContent = result.passages
              .map((p: { page: number; text: string }) => "Page " + p.page + " · " + p.text)
              .join("\n");
          }}
        />
      )}
      <aside />
    </>,
  );
}
if (id) void show();
else
  root.render(
    <NewProjectSetup
      open
      notebooks={[]}
      onClose={() => {}}
      onWritten={() => {}}
      createNotebook={createNotebook}
      onOpenProject={(key) => location.assign(new URL("/?" + key, location.origin).href)}
    />,
  );
