/** #4680: preserve intentional reading position while following new content. */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { getFixture } from "@factorylm/interaction";
import { renderHarness, type HarnessView } from "./harness";
import type { HostHooks } from "../parts";
const base = getFixture("grounded-answer").thread;
const turn = (id: string, role: "user" | "assistant", text = "Diagnostic answer") => ({
  ...base.turns[0], id, role, parts: [{ type: "text" as const, text }],
});
const frames = async () => {
  for (let i = 0; i < 12; i += 1) await new Promise((resolve) => requestAnimationFrame(resolve));
};
for (const surface of ["classic", "assistant"] as const) {
  describe(`#4680 ${surface} conversation follow`, () => {
    let view: HarnessView | undefined;
    let position = 0;
    let height = 2000;
    let viewportWidth = 390;
    const scrolled: string[] = [];
    const originalScroll = Element.prototype.scrollIntoView;
    const originals = new Map<string, PropertyDescriptor | undefined>();
    beforeEach(() => {
      position = 0; height = 2000; viewportWidth = 390; scrolled.length = 0;
      for (const [key, get] of Object.entries({ scrollHeight: (): number => height, clientHeight: (): number => 600, clientWidth: (): number => viewportWidth, scrollTop: (): number => position })) {
        originals.set(key, Object.getOwnPropertyDescriptor(document.documentElement, key));
        Object.defineProperty(document.documentElement, key, { configurable: true, get });
      }
      originals.set("scrollingElement", Object.getOwnPropertyDescriptor(document, "scrollingElement"));
      Object.defineProperty(document, "scrollingElement", { configurable: true, get: () => document.documentElement });
      Element.prototype.scrollIntoView = function () {
        const id = this.getAttribute("data-turn-id");
        if (id) scrolled.push(id);
        position = height - 600;
        document.dispatchEvent(new Event("scroll"));
      };
    });
    afterEach(() => {
      view?.cleanup(); view = undefined;
      Element.prototype.scrollIntoView = originalScroll;
      for (const [key, descriptor] of originals) {
        const target = key === "scrollingElement" ? document : document.documentElement;
        if (descriptor) Object.defineProperty(target, key, descriptor);
        else Reflect.deleteProperty(target, key);
      }
      originals.clear();
    });
    async function setup(empty = false, hooks?: HostHooks) {
      view = renderHarness({ surface: "web", fixture: "grounded-answer", conversationSurface: surface,
        hooks,
        transformFixture: (fixture) => ({ ...fixture, thread: { ...fixture.thread, turns: empty ? [] : base.turns } }),
      });
      await frames();
    }
    function scrollTo(top: number) {
      position = top;
      document.dispatchEvent(new Event("scroll"));
    }
    function hydrate(turns: typeof base.turns, id = base.id) {
      view!.dispatch({ type: "hydrate", data: { thread: { ...base, id, turns } } });
    }
    function submit(text = "A new question") {
      view!.type(view!.container.querySelector<HTMLTextAreaElement>("textarea")!, text);
      view!.submit(view!.container.querySelector<HTMLFormElement>('form[aria-label="Composer"]')!);
    }
    it("keeps following when rotation clamps the scroll position upward (#4680)", async () => {
      await setup();
      scrolled.length = 0;
      viewportWidth = 844;
      scrollTo(150);
      window.dispatchEvent(new Event("resize"));
      await frames();
      expect(scrolled).toContain(base.turns.at(-1)!.id);
    });

    it("still respects an intentional scroll-away after rotation", async () => {
      await setup();
      scrollTo(150);
      scrolled.length = 0;
      viewportWidth = 844;
      scrollTo(100);
      window.dispatchEvent(new Event("resize"));
      await frames();
      expect(scrolled).toEqual([]);
    });

    it("opens populated conversations at latest", async () => {
      await setup(); expect(scrolled).toContain(base.turns.at(-1)!.id);
    });
    it("opens switched threads at latest", async () => {
      await setup(); scrollTo(0); scrolled.length = 0;
      hydrate([turn("other-question", "user"), turn("other-answer", "assistant")], "other-thread");
      await frames(); expect(scrolled).toContain("other-answer");
    });
    it("follows a sent user turn even after reading older messages", async () => {
      let calls = 0;
      await setup(false, { onSend: () => { calls += 1; hydrate([...base.turns, turn("sent-question", "user")]); } });
      scrollTo(0); scrolled.length = 0;
      submit();
      expect(calls).toBe(1);
      await frames(); expect(scrolled).toContain("sent-question");
    });
    it("follows delayed host hydration after an accepted Composer send", async () => {
      let calls = 0;
      await setup(false, { onSend: () => { calls += 1; } });
      scrollTo(0); scrolled.length = 0;
      submit();
      expect(calls).toBe(1);
      await frames();
      scrolled.length = 0;
      hydrate([...base.turns, turn("sent-question", "user"), turn("new-answer", "assistant")]);
      await frames(); expect(scrolled).toContain("new-answer");
    });
    it("follows a Composer mock send after reading older messages", async () => {
      await setup(); scrollTo(100); scrolled.length = 0;
      submit();
      await frames();
      const last = Array.from(view!.container.querySelectorAll<HTMLElement>("[data-turn-id]")).at(-1)!;
      expect(last.dataset.role).toBe("user");
      expect(scrolled).toContain(last.dataset.turnId!);
    });
    for (const rejection of ["busy", "empty", "throw"] as const) {
      it(`keeps follow paused after a ${rejection} Composer submission`, async () => {
        let calls = 0;
        await setup(false, { busy: rejection === "busy", onSend: () => {
          calls += 1;
          if (rejection === "throw") throw new Error("Project is still loading");
        } });
        scrollTo(100); scrolled.length = 0;
        submit(rejection === "empty" ? "" : "Keep this question");
        await frames();
        expect(calls).toBe(rejection === "throw" ? 1 : 0);
        hydrate([...base.turns, turn("background-answer", "assistant")]);
        await frames();
        expect(scrolled).toEqual([]); expect(position).toBe(100);
        expect(view!.outputs().draft).toBe(rejection === "empty" ? "" : "Keep this question");
      });
    }
    it("keeps follow paused when the live exchange receives persisted IDs", async () => {
      await setup();
      hydrate([...base.turns, turn("live-1-q", "user", "Same question"), turn("live-1-a", "assistant")]);
      await frames(); scrollTo(100); scrolled.length = 0;
      hydrate([...base.turns, turn("row-1-q", "user", "Same question"), turn("row-1-a", "assistant")]);
      await frames(); expect(scrolled).toEqual([]); expect(position).toBe(100);
    });
    it("keeps follow paused through the host's persisted-plus-live settlement frame", async () => {
      await setup();
      const live = [turn("live-1-q", "user", "Same question"), turn("live-1-a", "assistant")];
      const persisted = [turn("row-1-q", "user", "Same question"), turn("row-1-a", "assistant")];
      hydrate([...base.turns, ...live]); await frames(); scrollTo(100); scrolled.length = 0;
      hydrate([...base.turns, ...persisted, ...live]);
      await frames(); expect(scrolled).toEqual([]); expect(position).toBe(100);
      hydrate([...base.turns, ...persisted]);
      await frames(); expect(scrolled).toEqual([]); expect(position).toBe(100);
    });
    it("keeps follow paused when older history is prepended", async () => {
      await setup(); scrollTo(100); scrolled.length = 0;
      hydrate([turn("older-q", "user"), turn("older-a", "assistant"), ...base.turns]);
      await frames(); expect(scrolled).toEqual([]); expect(position).toBe(100);
    });
    it("follows an appended answer when reading latest", async () => {
      await setup(); scrollTo(height - 600); scrolled.length = 0; height += 400;
      hydrate([...base.turns, turn("new-answer", "assistant")]);
      await frames(); expect(scrolled).toContain("new-answer");
    });
    it("follows same-turn streamed content", async () => {
      await setup(); hydrate([...base.turns, turn("stream-answer", "assistant", "First chunk")]); await frames();
      scrollTo(height - 600); scrolled.length = 0; height += 400;
      hydrate([...base.turns, turn("stream-answer", "assistant", "First chunk, now continued")]);
      await frames(); expect(scrolled).toContain("stream-answer");
    });
    it("does not yank a reader deliberately scrolled up", async () => {
      await setup(); scrollTo(100); scrolled.length = 0;
      hydrate([...base.turns, turn("unread-answer", "assistant")]);
      await frames(); expect(scrolled).toEqual([]); expect(position).toBe(100);
    });
    it("honors the first upward scroll even when initial follow emits no scroll event", async () => {
      Element.prototype.scrollIntoView = function () {
        const id = this.getAttribute("data-turn-id");
        if (id) scrolled.push(id);
        position = height - 600;
      };
      await setup();
      scrollTo(100); scrolled.length = 0;
      hydrate([...base.turns, turn("first-away-answer", "assistant")]);
      await frames(); expect(scrolled).toEqual([]); expect(position).toBe(100);
    });
    it("does not yank older content when the same answer streams", async () => {
      await setup();
      hydrate([...base.turns, turn("stream-answer", "assistant", "First chunk")]); await frames();
      scrollTo(100); scrolled.length = 0;
      hydrate([...base.turns, turn("stream-answer", "assistant", "First chunk plus continuation")]);
      await frames(); expect(scrolled).toEqual([]); expect(position).toBe(100);
    });
    it("honors deliberate scrolling in a constrained conversation container", async () => {
      await setup();
      const container = view!.container.querySelector<HTMLElement>(".fl-thread__viewport, .fl-conversation")!;
      let containerTop = 1400;
      container.style.overflowY = "auto";
      Object.defineProperties(container, {
        scrollHeight: { configurable: true, get: () => 2000 },
        clientHeight: { configurable: true, get: () => 600 },
        scrollTop: { configurable: true, get: () => containerTop },
      });
      container.dispatchEvent(new Event("scroll"));
      containerTop = 100;
      container.dispatchEvent(new Event("scroll"));
      scrolled.length = 0;
      hydrate([...base.turns, turn("container-answer", "assistant")]);
      await frames(); expect(scrolled).toEqual([]); expect(containerTop).toBe(100);
    });
    it("resumes follow after returning to bottom", async () => {
      await setup(); scrollTo(100);
      hydrate([...base.turns, turn("answer", "assistant", "First chunk")]); await frames();
      scrollTo(height - 600); scrolled.length = 0; height += 400;
      hydrate([...base.turns, turn("answer", "assistant", "First chunk plus continuation")]);
      await frames(); expect(scrolled).toContain("answer");
    });
    it("leaves empty threads alone", async () => {
      await setup(true); expect(scrolled).toEqual([]);
    });
    describe("#4710 composer growth shrinks the viewport", () => {
      type Callback = (entries: unknown[]) => void;
      let observers: { callback: Callback; targets: Element[] }[] = [];
      const OriginalRO = (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
      beforeEach(() => {
        observers = [];
        (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
          private record: { callback: Callback; targets: Element[] };
          constructor(callback: Callback) { this.record = { callback, targets: [] }; observers.push(this.record); }
          observe(target: Element) { this.record.targets.push(target); }
          disconnect() {}
          unobserve() {}
        };
      });
      afterEach(() => {
        (globalThis as { ResizeObserver?: unknown }).ResizeObserver = OriginalRO;
      });
      function composerGrowthObserver(lastTurnId: string) {
        // The observer the hook uses to re-follow on resize watches BOTH the
        // latest turn and the composer — that is the fix this test proves.
        // #5572: the composer sits in the sticky dock with any send error, and
        // the dock (the whole pinned box) is what is watched.
        return observers.find((entry) =>
          entry.targets.some((t) => t.classList.contains("fl-shell__dock")) &&
          entry.targets.some((t) => (t as HTMLElement).dataset.turnId === lastTurnId));
      }
      it("re-follows the latest answer when the composer alone grows (mobile host, fixed height)", async () => {
        await setup();
        const lastId = base.turns.at(-1)!.id;
        scrolled.length = 0;
        const observer = composerGrowthObserver(lastId);
        expect(observer).toBeDefined();
        observer!.callback([]);
        await frames();
        expect(scrolled).toContain(lastId);
      });
      it("does not resume following on composer growth after a deliberate scroll-away", async () => {
        await setup();
        const lastId = base.turns.at(-1)!.id;
        scrollTo(100); scrolled.length = 0;
        const observer = composerGrowthObserver(lastId);
        expect(observer).toBeDefined();
        observer!.callback([]);
        await frames();
        expect(scrolled).toEqual([]); expect(position).toBe(100);
      });
      it("#4714 re-observes the composer after it is replaced (remount) without a new turn", async () => {
        await setup();
        const lastId = base.turns.at(-1)!.id;
        const observer = composerGrowthObserver(lastId);
        expect(observer).toBeDefined();
        const oldComposer = view!.container.querySelector(".fl-shell__dock")!;
        const newComposer = oldComposer.cloneNode(true) as HTMLElement;
        oldComposer.replaceWith(newComposer);
        // No thread/turns/sendRevision change — only a window resize re-runs
        // follow(), the same trigger a composer-swapping re-render would emit.
        window.dispatchEvent(new Event("resize"));
        await frames();
        expect(observer!.targets).toContain(newComposer);
      });
      it("tracks a remounted composer even while the latest turn is transiently absent from the DOM", async () => {
        await setup();
        const lastId = base.turns.at(-1)!.id;
        const turnNode = view!.container.querySelector<HTMLElement>(`[data-turn-id="${lastId}"]`)!;
        turnNode.remove(); // transient DOM absence — no thread/turns/sendRevision change
        const oldComposer = view!.container.querySelector(".fl-shell__dock")!;
        const newComposer = oldComposer.cloneNode(true) as HTMLElement;
        oldComposer.replaceWith(newComposer); // composer remounts during the same gap
        // The turn stays missing for this trigger; a prior design only
        // re-checked the composer inside the turn-found branch, so this
        // resize alone would never pick up the remounted composer.
        window.dispatchEvent(new Event("resize"));
        await frames();
        expect(observers.some((entry) => entry.targets.includes(newComposer))).toBe(true);
      });
    });
  });
}
