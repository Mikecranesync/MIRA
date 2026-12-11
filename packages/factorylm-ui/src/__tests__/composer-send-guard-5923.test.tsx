import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { act, useReducer, useState, type Dispatch, type SetStateAction } from "react";
import { createRoot } from "react-dom/client";
import {
  createShellState, getFixture, PROFILES, shellReducer,
  type ShellAction, type ShellState,
} from "@factorylm/interaction";
import { Composer } from "../Composer";
import type { HostHooks } from "../parts";
import { fakeAdapter } from "./harness";

// Black-box bound: an intentional Stop must work after this short interval.
// Do not import a production timer constant or replace the repaired handler.
const LATER_STOP_MS = 1250;
const QUESTION = "what is the maximum baud rate?";
const cleanup: (() => void)[] = [];
const restoreClocks: (() => void)[] = [];

afterEach(() => {
  cleanup.splice(0).forEach(dispose => dispose());
  restoreClocks.splice(0).reverse().forEach(restore => restore());
});

function renderHost(options: {
  initialBusy?: boolean; checked?: boolean; throwSend?: boolean;
  opensThreadOnSend?: boolean; homeCreationPending?: boolean;
  identifiesOperation?: boolean; initialOperationId?: string;
} = {}) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const adapter = fakeAdapter();
  const calls = { sends: [] as string[], checks: [] as string[], accepted: 0, stops: 0 };
  let setBusy!: Dispatch<SetStateAction<boolean>>;
  let setOperationId!: Dispatch<SetStateAction<string | undefined>>;
  let dispatch!: Dispatch<ShellAction>;
  let current!: ShellState;
  let pending: { resolve: () => void; reject: (error: Error) => void } | undefined;

  function Host() {
    const [state, dispatchState] = useReducer(shellReducer, undefined, () => createShellState(getFixture(options.opensThreadOnSend || options.homeCreationPending ? "empty" : "general-ask"), PROFILES.web));
    const [busy, updateBusy] = useState(Boolean(options.initialBusy));
    const [operationId, updateOperationId] = useState(options.initialOperationId);
    current = state;
    dispatch = dispatchState;
    setBusy = updateBusy;
    setOperationId = updateOperationId;
    const hooks: HostHooks & { readonly busyOperationId?: string } = {
      busy,
      ...(options.identifiesOperation ? { busyOperationId: operationId } : {}),
      onSend: text => {
        if (options.throwSend) throw new Error("Send was declined.");
        calls.sends.push(text);
        if (options.identifiesOperation) updateOperationId("out-1");
        // The Home host creates the conversation while accepting this send;
        // Stop first appears with the new thread, not the Home thread.
        if (options.opensThreadOnSend) dispatchState({ type: "load-fixture", fixture: getFixture("general-ask") });
        updateBusy(true);
      },
      onStop: () => { calls.stops++; updateBusy(false); },
      ...(options.checked ? {
        onComposerSend: (text: string) => {
          calls.checks.push(text);
          updateBusy(true);
          return new Promise<void>((resolve, reject) => { pending = { resolve, reject }; });
        },
      } : {}),
    };
    return <Composer state={state} dispatch={dispatchState} adapter={adapter} hooks={hooks} />;
  }

  act(() => { root.render(<Host />); });
  cleanup.push(() => { act(() => root.unmount()); container.remove(); });

  const button = (name: string) => {
    const found = Array.from(container.querySelectorAll("button")).find(button => button.getAttribute("aria-label") === name);
    if (!found) throw new Error(`Expected a ${name} button.`);
    return found;
  };
  const click = (name: string, detail = 1, activationTime = performance.now(), pointerType?: string) => act(() => {
    const event = new MouseEvent("click", { bubbles: true, cancelable: true, detail });
    // Keep physical activation time in the same clock as the host, including
    // when a queued-input test advances the handler clock independently.
    Object.defineProperty(event, "timeStamp", { value: activationTime });
    if (pointerType) Object.defineProperty(event, "pointerType", { value: pointerType });
    button(name).dispatchEvent(event);
  });
  const type = (text: string) => {
    const field = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Ask MIRA"]');
    if (!field) throw new Error("Expected the real Composer message field.");
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, text);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  return {
    calls, container, button, click, type,
    draft: () => current.draft,
    threadId: () => current.thread.id,
    begin: (text = QUESTION) => {
      type(text);
      expect(button("Send").disabled).toBe(false);
      click("Send");
      button("Stop");
    },
    complete: () => act(() => setBusy(false)),
    externalRequest: () => act(() => setBusy(true)),
    identify: (id: string | undefined) => act(() => setOperationId(id)),
    finishHomeCreation: () => act(() => {
      setBusy(false);
      dispatch({ type: "load-fixture", fixture: getFixture("general-ask") });
      setBusy(true);
    }),
    switchThread: () => act(() => dispatch({ type: "load-fixture", fixture: getFixture("grounded-answer") })),
    accept: async () => {
      if (!pending) throw new Error("No checked send is pending.");
      const accepted = pending; pending = undefined;
      await act(async () => {
        calls.accepted++;
        accepted.resolve();
        await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
      });
    },
    reject: async () => {
      if (!pending) throw new Error("No checked send is pending.");
      const rejected = pending; pending = undefined;
      await act(async () => {
        setBusy(false);
        rejected.reject(new Error("Send was declined."));
        await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
      });
    },
  };
}

const later = () => new Promise<void>(resolve => setTimeout(resolve, LATER_STOP_MS));
const counts = (host: ReturnType<typeof renderHost>) => ({ send: host.calls.sends.length, check: host.calls.checks.length, stop: host.calls.stops });

describe("#5923 Send-to-Stop pointer guard", () => {
  for (const detail of [1, 2]) {
    it(`two immediate pointer activations send once and do not stop the answer (second click detail ${detail})`, () => {
      const host = renderHost();
      host.begin();
      host.click("Stop", detail);
      expect(counts(host)).toEqual({ send: 1, check: 0, stop: 0 });
    });
  }

  it("protects a second tap when Home opens the answer's thread, then allows Stop after an unrelated thread switch", () => {
    const host = renderHost({ opensThreadOnSend: true });
    const homeThread = host.threadId();
    host.begin();
    const answerThread = host.threadId();
    expect(answerThread).not.toBe(homeThread);
    host.click("Stop", 1);
    expect(counts(host)).toEqual({ send: 1, check: 0, stop: 0 });

    host.switchThread();
    expect(host.threadId()).not.toBe(answerThread);
    host.click("Stop", 1);
    expect(counts(host)).toEqual({ send: 1, check: 0, stop: 1 });
  });

  it("does not cancel on a second pointer tap 450ms after Send", async () => {
    const host = renderHost();
    host.begin();
    // An ordinary slower double-tap must not fall through to Stop. This
    // behavioral probe is independent of the implementation's timer constant.
    await new Promise<void>(resolve => setTimeout(resolve, 450));
    host.click("Stop", 1);
    expect(counts(host)).toEqual({ send: 1, check: 0, stop: 0 });
  });

  it("preserves deliberate pointer Stop after the short guard interval", async () => {
    const host = renderHost();
    host.begin();
    await later();
    host.click("Stop");
    expect(counts(host)).toEqual({ send: 1, check: 0, stop: 1 });
    expect(host.button("Send").disabled).toBe(true);
  });

  it("treats a detail-zero touch event as a pointer tap (#5923)", () => {
    const host = renderHost();
    host.begin();
    host.click("Stop", 0, performance.now(), "touch");
    expect(counts(host)).toEqual({ send: 1, check: 0, stop: 0 });
  });

  it("preserves immediate keyboard or assistive activation of Stop (click detail 0)", () => {
    const host = renderHost();
    host.begin();
    // Real Enter/Space browser activation is covered by the independent
    // Chromium suite; its generated click has detail0, unlike a pointer click.
    host.click("Stop", 0);
    expect(counts(host)).toEqual({ send: 1, check: 0, stop: 1 });
  });

  it("lets a host that mounted already busy Stop immediately", () => {
    const host = renderHost({ initialBusy: true });
    host.click("Stop");
    expect(counts(host)).toEqual({ send: 0, check: 0, stop: 1 });
  });

  it("guards the second pointer tap while onComposerSend is still awaiting acceptance", () => {
    const host = renderHost({ checked: true });
    host.begin();
    host.click("Stop", 2);
    expect(counts(host)).toEqual({ send: 0, check: 1, stop: 0 });
    expect(host.draft()).toBe(QUESTION);
    expect(host.calls.accepted).toBe(0);
  });

  it("does not restart the guard when slow acceptance resolves after the interval", async () => {
    const host = renderHost({ checked: true });
    host.begin();
    await later();
    await host.accept();
    expect(host.draft()).toBe("");
    host.click("Stop");
    expect(counts(host)).toEqual({ send: 0, check: 1, stop: 1 });
    expect(host.calls.accepted).toBe(1);
  });

  it("re-arms for a new send immediately after a fast completed answer", () => {
    const host = renderHost();
    host.begin();
    host.complete();
    host.begin("and how many drops?");
    host.click("Stop", 2);
    expect(counts(host)).toEqual({ send: 2, check: 0, stop: 0 });
  });

  it("re-arms a new send after the previous guard interval has expired", async () => {
    const host = renderHost();
    host.begin();
    host.complete();
    await later();
    host.begin("and how many drops?");
    host.click("Stop", 2);
    expect(counts(host)).toEqual({ send: 2, check: 0, stop: 0 });
  });

  it("clears completed-send protection before a different host request becomes busy", () => {
    const host = renderHost();
    host.begin();
    host.complete();
    host.externalRequest();
    host.click("Stop");
    expect(counts(host)).toEqual({ send: 1, check: 0, stop: 1 });
  });

  it("clears rejected-send protection and keeps the rejected question", async () => {
    const host = renderHost({ checked: true });
    host.begin();
    await host.reject();
    expect(host.draft()).toBe(QUESTION);
    host.externalRequest();
    host.click("Stop");
    expect(counts(host)).toEqual({ send: 0, check: 1, stop: 1 });
    expect(host.draft()).toBe(QUESTION);
  });

  it("does not carry a previous thread's protection into an already-busy thread", () => {
    const host = renderHost();
    host.begin();
    const previous = host.threadId();
    host.switchThread();
    expect(host.threadId()).not.toBe(previous);
    host.click("Stop");
    expect(counts(host)).toEqual({ send: 1, check: 0, stop: 1 });
  });

  it("clears protection after keyboard Stop before another external request", () => {
    const host = renderHost();
    host.begin();
    host.click("Stop", 0);
    host.externalRequest();
    host.click("Stop");
    expect(counts(host)).toEqual({ send: 1, check: 0, stop: 2 });
  });

  it("does not protect an external request after a synchronous send error", () => {
    const host = renderHost({ throwSend: true });
    host.type(QUESTION);
    host.click("Send");
    expect(host.draft()).toBe(QUESTION);
    host.externalRequest();
    host.click("Stop");
    expect(counts(host)).toEqual({ send: 0, check: 0, stop: 1 });
  });

  it("keeps one identified Home submission protected after busy first rendered on Home and creation opens its thread", () => {
    const host = renderHost({ identifiesOperation: true, homeCreationPending: true });
    host.begin();
    const firstBusyThread = host.threadId();
    host.finishHomeCreation();
    expect(host.threadId()).not.toBe(firstBusyThread);
    host.click("Stop", 1);
    expect(counts(host)).toEqual({ send: 1, check: 0, stop: 0 });
  });

  it("lets a different identified operation in the same thread Stop immediately", () => {
    const host = renderHost({ identifiesOperation: true });
    host.begin();
    const thread = host.threadId();
    host.identify("out-2");
    expect(host.threadId()).toBe(thread);
    host.click("Stop", 1);
    expect(counts(host)).toEqual({ send: 1, check: 0, stop: 1 });
  });

  it("ends protection when a known operation identity clears while the host remains busy", () => {
    const host = renderHost({ identifiesOperation: true });
    host.begin();
    host.identify(undefined);
    host.click("Stop", 1);
    expect(counts(host)).toEqual({ send: 1, check: 0, stop: 1 });
  });

  for (const laterId of ["out-1", "out-2"]) {
    it(`never re-arms a retired guard when cleared identity is later followed by ${laterId}`, () => {
      const host = renderHost({ identifiesOperation: true });
      host.begin();
      host.identify(undefined);
      host.identify(laterId);
      host.click("Stop", 1);
      expect(counts(host)).toEqual({ send: 1, check: 0, stop: 1 });
    });
  }

  it("adopts the checked send's first identity on its original thread and preserves its own thread handoff", () => {
    const host = renderHost({ checked: true, identifiesOperation: true, homeCreationPending: true });
    host.begin();
    // The check was busy before it published an outgoing composition.
    host.identify("out-1");
    host.finishHomeCreation();
    host.click("Stop", 1);
    expect(counts(host)).toEqual({ send: 0, check: 1, stop: 0 });
  });

  it("does not adopt a checked wait's first identity after an unrelated thread switch", () => {
    const host = renderHost({ checked: true, identifiesOperation: true });
    host.begin();
    const submittedThread = host.threadId();
    host.switchThread();
    expect(host.threadId()).not.toBe(submittedThread);
    host.identify("out-2");
    host.click("Stop", 1);
    expect(counts(host)).toEqual({ send: 0, check: 1, stop: 1 });
  });

  it("does not restart an expired deadline when a checked send first publishes its identity", async () => {
    const host = renderHost({ checked: true, identifiesOperation: true });
    host.begin();
    await later();
    host.identify("out-1");
    host.click("Stop", 1);
    expect(counts(host)).toEqual({ send: 0, check: 1, stop: 1 });
  });

  it("lets an unrelated thread Stop when the host filters away the previous operation's identity", () => {
    const host = renderHost({ identifiesOperation: true });
    host.begin();
    host.switchThread();
    host.identify(undefined);
    host.click("Stop", 1);
    expect(counts(host)).toEqual({ send: 1, check: 0, stop: 1 });
  });

  it("does not arm a guard merely because an initially-busy host publishes an identity", () => {
    const host = renderHost({ initialBusy: true, identifiesOperation: true, initialOperationId: "out-1" });
    host.click("Stop", 1);
    expect(counts(host)).toEqual({ send: 0, check: 0, stop: 1 });
  });
});

/** Only the clocks/input metadata are controlled; the actual Composer runs. */
function inputClock() {
  let now = 1000;
  const origin = performance.timeOrigin;
  const monotonic = spyOn(performance, "now").mockImplementation(() => now);
  const wall = spyOn(Date, "now").mockImplementation(() => Math.trunc(origin + now));
  restoreClocks.push(() => monotonic.mockRestore(), () => wall.mockRestore());
  return { origin, at: (value: number) => { now = value; } };
}

describe("#5923 queued pointer activation uses event time (review F2)", () => {
  for (const firstStamp of ["monotonic", "epoch", "invalid zero"] as const) {
    it(`allows deliberate post-window Stop with a ${firstStamp} first Send timestamp`, () => {
      const clock = inputClock();
      const host = renderHost({ identifiesOperation: true });
      host.type(QUESTION);
      host.click("Send", 1, firstStamp === "invalid zero" ? 0 : firstStamp === "epoch" ? clock.origin + 1000 : 1000);
      host.button("Stop");
      clock.at(1900);
      host.click("Stop", 1, 1650);
      expect(counts(host)).toEqual({ send: 1, check: 0, stop: 1 });
    });
  }

  for (const domain of ["monotonic", "epoch"] as const) {
    for (const identifiesOperation of [false, true]) {
      it(`suppresses a450ms activation handled at700ms (${domain}, identified=${identifiesOperation})`, () => {
        const clock = inputClock();
        const host = renderHost({ identifiesOperation });
        host.begin();
        clock.at(1700);
        host.click("Stop", 1, (domain === "epoch" ? clock.origin : 0) + 1450);
        expect(counts(host)).toEqual({ send: 1, check: 0, stop: 0 });
        // An earlier queued click must never create an indefinite Stop lock.
        clock.at(2200);
        host.click("Stop", 1, (domain === "epoch" ? clock.origin : 0) + 2100);
        expect(counts(host)).toEqual({ send: 1, check: 0, stop: 1 });
      });
    }

    it(`allows deliberate650ms activation handled at900ms (${domain})`, () => {
      const clock = inputClock();
      const host = renderHost({ identifiesOperation: true });
      host.begin();
      clock.at(1900);
      host.click("Stop", 1, (domain === "epoch" ? clock.origin : 0) + 1650);
      expect(counts(host)).toEqual({ send: 1, check: 0, stop: 1 });
    });

    it(`preserves immediate keyboard/assistive Stop regardless of queued timestamp (${domain})`, () => {
      const clock = inputClock();
      const host = renderHost({ identifiesOperation: true });
      host.begin();
      clock.at(1300);
      host.click("Stop", 0, (domain === "epoch" ? clock.origin : 0) + 1250);
      expect(counts(host)).toEqual({ send: 1, check: 0, stop: 1 });
    });
  }

  for (const [name, value] of [
    ["zero", () => 0], ["negative", () => -1], ["NaN", () => NaN], ["infinity", () => Infinity],
    ["future monotonic", () => 1800], ["future epoch", (origin: number) => origin + 1800],
    ["pre-submission monotonic", () => 999], ["pre-submission epoch", (origin: number) => origin + 999],
  ] as const) {
    it(`falls back to current time for ${name} timestamp after expiry`, () => {
      const clock = inputClock();
      const host = renderHost({ identifiesOperation: true });
      host.begin();
      clock.at(1700);
      host.click("Stop", 1, value(clock.origin));
      expect(counts(host)).toEqual({ send: 1, check: 0, stop: 1 });
    });
  }

  for (const value of [0, NaN, -1]) {
    it(`keeps the owned submission protected when invalid timestamp ${value} falls back inside its interval`, () => {
      const clock = inputClock();
      const host = renderHost({ identifiesOperation: true });
      host.begin();
      clock.at(1300);
      host.click("Stop", 1, value);
      expect(counts(host)).toEqual({ send: 1, check: 0, stop: 0 });
    });
  }

  it("does not apply an old activation timestamp to a different current operation", () => {
    const clock = inputClock();
    const host = renderHost({ identifiesOperation: true });
    host.begin();
    clock.at(1700);
    host.identify("out-2");
    host.click("Stop", 1, 1450);
    expect(counts(host)).toEqual({ send: 1, check: 0, stop: 1 });
  });

  it("does not apply an old activation timestamp after unrelated legacy-thread navigation", () => {
    const clock = inputClock();
    const host = renderHost();
    host.begin();
    clock.at(1700);
    host.switchThread();
    host.click("Stop", 1, 1450);
    expect(counts(host)).toEqual({ send: 1, check: 0, stop: 1 });
  });
});
