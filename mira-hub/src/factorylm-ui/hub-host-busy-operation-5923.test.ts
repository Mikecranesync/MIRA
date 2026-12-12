/** Execute the actual optional hooks property with controlled render inputs.
 * No send/stop/recovery callback, request store or transport is replaced. */
import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { HOME_THREAD, createOutgoingOwner, type Outgoing } from "./outgoing-turn";
import { threadItemId } from "./notebook-tree";

const hostSource = readFileSync(new URL("./hub-host.tsx", import.meta.url), "utf8");
const host = ts.createSourceFile("hub-host.tsx", hostSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const logicSource = readFileSync(new URL("./hub-host-logic.ts", import.meta.url), "utf8");
const logic = ts.createSourceFile("hub-host-logic.ts", logicSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const compilerOptions = { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS };
let operationExpression: string | undefined;
let foundHooks = false;
function visitHost(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(host) === "hooks" && node.initializer && ts.isObjectLiteralExpression(node.initializer)) {
    foundHooks = true;
    const property = node.initializer.properties.find(property => ts.isPropertyAssignment(property) && property.name.getText(host) === "busyOperationId");
    if (property && ts.isPropertyAssignment(property)) operationExpression = property.initializer.getText(host);
  }
  ts.forEachChild(node, visitHost);
}
visitHost(host);
if (!foundHooks) throw new Error("The actual Hub HostHooks object must be read.");

// Reuse the existing identity conversion itself, without importing the full
// host or its network/auth dependencies into this isolated expression test.
const threadFunction = logic.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "shellThreadId");
if (!threadFunction) throw new Error("The actual shellThreadId function must be read.");
const threadCode = ts.transpileModule(threadFunction.getText(logic).replace(/^export\s+/, ""), { compilerOptions }).outputText;
const shellThreadId = new Function("threadItemId", threadCode + "\nreturn shellThreadId;")(threadItemId) as (selection: Selection) => string;
const operationCode = operationExpression === undefined ? undefined : ts.transpileModule(`function read() { return (${operationExpression}); }`, { compilerOptions }).outputText;
const evaluate = operationCode === undefined ? undefined : new Function(
  "busy", "waitingToSend", "outgoing", "selection", "shellThreadId", "HOME_THREAD", "view", operationCode + "\nreturn read();",
);

interface Selection { notebookId: string; threadId: string }
const FIRST: Selection = { notebookId: "notebook-1", threadId: "thread-1" };
const OTHER: Selection = { notebookId: "notebook-1", threadId: "thread-2" };
const message = (threadId = shellThreadId(FIRST)): Outgoing => ({
  id: "out-1", threadId, question: "max baud?", attachments: [], startedAt: "2026-11-28T00:00:00.000Z",
});
function operation(outgoing: Outgoing | null, selection: Selection | null, busy = true, waitingToSend = false) {
  // Home's real shell ID differs from outgoing's logical HOME_THREAD.
  const view = { thread: { id: selection ? shellThreadId(selection) : "hub-empty:thread" } };
  return evaluate?.(busy, waitingToSend, outgoing, selection, shellThreadId, HOME_THREAD, view);
}

describe("#5923 Hub exposes only the current busy outgoing composition", () => {
  it("exposes Home creation's existing ID despite its different visible shell-thread ID", () => {
    expect(operation(message(HOME_THREAD), null)).toBe("out-1");
  });

  it("exposes an ordinary selected-thread send's existing ID", () => {
    expect(operation(message(), FIRST)).toBe("out-1");
  });

  it("keeps the existing owner's ID across its real Home-to-created-thread migration", () => {
    const owner = createOutgoingOwner(() => {}, () => {});
    owner.put(message(HOME_THREAD));
    const home = operation(owner.current, null);
    owner.put({ ...owner.current!, threadId: shellThreadId(FIRST) });
    const created = operation(owner.current, FIRST);
    expect(owner.current?.id).toBe("out-1");
    expect([home, created]).toEqual(["out-1", "out-1"]);
  });

  it("filters a retained outgoing ID after selection moves to another thread", () => {
    const owner = createOutgoingOwner(() => {}, () => {});
    owner.put(message());
    // select() aborts the old transport but does not synchronously drop this.
    expect(owner.current?.id).toBe("out-1");
    expect(operation(owner.current, OTHER)).toBeUndefined();
  });

  it("filters a selected thread's hidden outgoing ID when Home is displayed", () => {
    expect(operation(message(), null)).toBeUndefined();
  });

  it("does not expose a retained stopped outgoing ID during only a checked-send wait", () => {
    expect(operation(message(), FIRST, false, true)).toBeUndefined();
  });

  it("does not expose a retained outgoing ID when the host is idle", () => {
    expect(operation(message(), FIRST, false, false)).toBeUndefined();
  });

  it("leaves identity absent while no new outgoing composition exists", () => {
    expect(operation(null, FIRST, false, true)).toBeUndefined();
    expect(operation(null, FIRST, true, false)).toBeUndefined();
  });
});
