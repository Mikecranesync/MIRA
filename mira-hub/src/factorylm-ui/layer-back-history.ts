/**
 * Phone web Back closes the shell's open layer (#5069).
 *
 * The shell closes its top layer (citation sheet, drawer, inspector, attachment menu) on its own
 * `BACK_EVENT`; the native app raises that event from the hardware Back button. A browser has no
 * such event: opening a layer added no history entry, so Back left /v3 for whatever page came
 * before it (often /login). This keeps exactly one placeholder history entry while any layer is
 * open. Back pops it and is turned into `BACK_EVENT`; a layer closed some other way (its own
 * button, Escape, the scrim) consumes the placeholder so history does not fill with dead entries.
 * Web only: the native shell keeps its own Back handling.
 */
const MARK = "flLayerBack";
const ENTRY_ID = "flLayerBackEntryId";
const CHILD_ID = "flLayerBackChildId";

export type BackDeps = {
  readonly history: Pick<History, "state" | "pushState" | "replaceState" | "back">;
  /** The address bar now. */
  readonly currentUrl: () => string;
  readonly onPopState: (listener: () => void) => () => void;
  readonly raiseBack: () => void;
};

export type LayerBack = {
  sync(layerOpen: boolean): void;
  /** Run a route change once the layer's own Back has settled. */
  closeThen(afterClose: () => void): void;
  dispose(): void;
};

type HistoryState = Record<string, unknown>;
type LayerEntry = { id: string | null; url: string };
type LayerHistory = {
  dormant: LayerEntry | null;
  active: Set<LayerEntry["id"]>;
  controllers: number;
};

// The shell and project setup each have a controller on the same page. Either
// can reuse a reloaded placeholder, and only one can reconcile a closed one.
const layerHistories = new WeakMap<BackDeps["history"], LayerHistory>();

function historyState(history: BackDeps["history"]): HistoryState {
  const state: unknown = history.state;
  return state && typeof state === "object" ? state as HistoryState : {};
}

function layerEntry(state: HistoryState, url: string): LayerEntry | null {
  if (state[MARK] !== true) return null;
  const id = state[ENTRY_ID];
  return { id: typeof id === "string" ? id : null, url };
}

export function createLayerBack(deps: BackDeps): LayerBack {
  const layers = layerHistories.get(deps.history) ?? {
    dormant: layerEntry(historyState(deps.history), deps.currentUrl()),
    active: new Set<LayerEntry["id"]>(),
    controllers: 0,
  };
  layers.controllers += 1;
  layerHistories.set(deps.history, layers);
  let armed: LayerEntry | null = null;
  // Pops we caused ourselves, each with the address to keep: the host rewrites the address in place
  // when a thread is picked (writeSearch -> replaceState), which can land on the placeholder just
  // before we pop it, so the pop would otherwise restore the previous thread's URL.
  const swallow: { id: LayerEntry["id"]; keep: string; afterClose?: () => void }[] = [];
  const unsubscribe = deps.onPopState(() => {
    const closed = swallow.shift();
    if (closed) {
      layers.active.delete(closed.id);
      if (deps.currentUrl() !== closed.keep) deps.history.replaceState(deps.history.state, "", closed.keep);
      closed.afterClose?.();
      return;
    }
    if (armed) {
      const { id, url } = armed;
      layers.active.delete(id);
      armed = null;
      // A host address change can survive reload on the placeholder alone.
      if (id && historyState(deps.history)[CHILD_ID] === id && deps.currentUrl() !== url) {
        deps.history.replaceState(deps.history.state, "", url);
      }
      deps.raiseBack(); // closes the top layer; sync() re-arms if another layer is still open
      return;
    }
    const entry = layers.dormant;
    const state = historyState(deps.history);
    const url = deps.currentUrl();
    const destination = layerEntry(state, url);
    if (!entry) {
      if (destination && !layers.active.has(destination.id)) layers.dormant = destination;
      return;
    }
    if (destination?.id === entry.id) return; // another controller already handled this pop
    layers.dormant = null;
    // Only skip the paired base. Older bookmarks in the tab may have the boolean
    // marker alone, so reconcile those only when the address still matches.
    if (entry.id ? state[CHILD_ID] === entry.id : url === entry.url && !destination) {
      if (destination && !layers.active.has(destination.id)) layers.dormant = destination;
      deps.history.back();
    }
  });
  const closeLayer = (afterClose?: () => void) => {
    if (!armed) { afterClose?.(); return; }
    swallow.push({ id: armed.id, keep: deps.currentUrl(), afterClose });
    armed = null;
    deps.history.back();
  };

  return {
    sync(layerOpen) {
      if (layerOpen && !armed) {
        const state = historyState(deps.history);
        const url = deps.currentUrl();
        const currentEntry = layerEntry(state, url);
        if (currentEntry && !layers.active.has(currentEntry.id)) {
          armed = currentEntry;
        } else {
          const id = crypto.randomUUID();
          deps.history.replaceState({ ...state, [CHILD_ID]: id }, "");
          const placeholder: HistoryState = { ...state, [MARK]: true, [ENTRY_ID]: id };
          delete placeholder[CHILD_ID];
          deps.history.pushState(placeholder, "");
          armed = { id, url };
        }
        layers.dormant = null;
        layers.active.add(armed.id);
      } else if (!layerOpen) {
        closeLayer();
      }
    },
    closeThen: closeLayer,
    dispose() {
      unsubscribe();
      if (armed) layers.active.delete(armed.id);
      for (const closed of swallow) layers.active.delete(closed.id);
      layers.controllers -= 1;
      if (layers.controllers === 0) layerHistories.delete(deps.history);
    },
  };
}
