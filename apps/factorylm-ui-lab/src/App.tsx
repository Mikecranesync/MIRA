import {
  EQUIPMENT_FIXTURE,
  EQUIPMENT_FIXTURE_DEFAULT_TARGET_ID,
  FIXTURE_IDS,
  findEntry,
  indexEquipment,
  itemKey,
  pushRecent,
  targetFor,
  type BrowserItem,
  type QuestionTarget,
  type ShellAction,
  PROFILES,
  createShellState,
  getFixture,
  shellReducer,
  type FixtureId,
  type ShellState,
  type SurfaceKind,
  type ThemeName,
} from "@factorylm/interaction";
import {
  EquipmentAskNoticeBar,
  EquipmentNavigator,
  FactoryLMShell,
  NAVIGATION_LAYER_QUERY,
  PagedEquipmentNavigator,
  QuestionTargetBar,
  provisionalTarget,
  useEquipmentAsk,
  type ConversationSurface,
} from "@factorylm/ui";
import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import { createLabAdapter } from "./fake-adapter";
import { BENCH_IDS, createFakeEquipmentSource } from "./fake-equipment-source";

export const LAB_SURFACES = ["public", "web", "mobile", "hub"] as const satisfies readonly SurfaceKind[];
export const LAB_THEMES = ["light", "dark"] as const satisfies readonly ThemeName[];
export const LAB_VIEWPORTS = ["fluid", "390x844", "412x915", "768x1024", "1440x900", "1720x1000"] as const;
export const LAB_THREADS = ["classic", "assistant"] as const satisfies readonly ConversationSurface[];
export const LAB_NAVS = ["projects", "equipment", "equipment-paged"] as const;
export type LabViewport = (typeof LAB_VIEWPORTS)[number];
export type LabNav = (typeof LAB_NAVS)[number];

export interface LabState {
  readonly surface: SurfaceKind;
  readonly scenario: FixtureId;
  readonly theme: ThemeName;
  readonly viewport: LabViewport;
  /** Shell-only rendering, used inside the fixed-viewport frame. */
  readonly embed: boolean;
  /** Which conversation surface renders the turns (blueprint: classic list vs assistant-ui primitives). */
  readonly thread: ConversationSurface;
  /** Navigation body: the project tree (default), equipment-first navigation (fixture tree), or the paged source (#5602 contract). */
  readonly nav: LabNav;
}

const DEFAULT_LAB: LabState = { surface: "web", scenario: "grounded-answer", theme: "light", viewport: "fluid", embed: false, thread: "classic", nav: "projects" };

function pick<T extends string>(allowed: readonly T[], value: string | null, fallback: T): T {
  return value !== null && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

/** Every lab control is addressable from the query string; unknown values fall back to the default. */
export function parseLabState(search: string): LabState {
  const params = new URLSearchParams(search);
  return {
    surface: pick(LAB_SURFACES, params.get("surface"), DEFAULT_LAB.surface),
    scenario: pick(FIXTURE_IDS, params.get("scenario"), DEFAULT_LAB.scenario),
    theme: pick(LAB_THEMES, params.get("theme"), DEFAULT_LAB.theme),
    viewport: pick(LAB_VIEWPORTS, params.get("viewport"), DEFAULT_LAB.viewport),
    embed: params.get("embed") === "1",
    thread: pick(LAB_THREADS, params.get("thread"), DEFAULT_LAB.thread),
    nav: pick(LAB_NAVS, params.get("nav"), DEFAULT_LAB.nav),
  };
}

export function labSearch(lab: LabState, options: { readonly embed?: boolean } = {}): string {
  const params = new URLSearchParams({ surface: lab.surface, scenario: lab.scenario, theme: lab.theme });
  if (lab.thread !== "classic") params.set("thread", lab.thread);
  if (lab.nav !== "projects") params.set("nav", lab.nav);
  if (!options.embed && lab.viewport !== "fluid") params.set("viewport", lab.viewport);
  if (options.embed) params.set("embed", "1");
  return `?${params.toString()}`;
}

function initialShell(lab: LabState): ShellState {
  const state = createShellState(getFixture(lab.scenario), PROFILES[lab.surface]);
  return lab.theme === "light" ? state : shellReducer(state, { type: "set-theme", theme: lab.theme });
}

export interface AppProps {
  /** Query string that seeds the lab; defaults to the document location. */
  readonly search?: string;
  /** Receives the mirrored query string; defaults to history.replaceState. */
  readonly onSearch?: (search: string) => void;
}

function replaceSearch(search: string): void {
  window.history.replaceState(null, "", `/${search}`);
}

export function App({ search = window.location.search, onSearch = replaceSearch }: AppProps = {}) {
  const [lab, setLab] = useState(() => parseLabState(search));
  const [state, dispatch] = useReducer(shellReducer, lab, initialShell);
  const [adapterCalls, setAdapterCalls] = useState(0);
  const stateRef = useRef(state);
  stateRef.current = state;

  const adapter = useMemo(() => createLabAdapter(
    () => ({
      activeMachineId: stateRef.current.activeContext.machineId,
      machineIds: stateRef.current.machines.map((machine) => machine.id),
    }),
    () => setAdapterCalls((count) => count + 1),
  ), []);

  // Equipment-first navigation: the lab is the host that owns the question target.
  // Browsing only moves `browsingId`; the target moves on an explicit "Ask about".
  const equipment = useMemo(() => indexEquipment(EQUIPMENT_FIXTURE), []);
  const [target, setTarget] = useState<QuestionTarget | null>(() => {
    const entry = findEntry(equipment, EQUIPMENT_FIXTURE_DEFAULT_TARGET_ID);
    return entry ? targetFor(entry) : null;
  });
  const [browsingId, setBrowsingId] = useState<string | null>(null);
  const [recentIds, setRecentIds] = useState<readonly string[]>([]);
  const targetRef = useRef(target);
  targetRef.current = target;
  const browsingEntry = browsingId ? findEntry(equipment, browsingId) : undefined;
  const browsingTarget = browsingEntry ? targetFor(browsingEntry) : null;
  const askAbout = (next: QuestionTarget, entryId?: string) => {
    setTarget(next);
    setRecentIds((recent) => pushRecent(recent, entryId ?? next.componentId ?? next.machineId));
    adapter.note(`askAbout:${next.machineId}/${next.componentId ?? "whole-machine"}`);
    if (window.matchMedia?.(NAVIGATION_LAYER_QUERY).matches) dispatch({ type: "set-navigation-visible", visible: false });
  };
  // Paged equipment navigation: a disconnected stand-in for the Hub equipment-browser API.
  // The host still owns the target; "Ask about" resolves once through the shared asker.
  const pagedSource = useMemo(() => createFakeEquipmentSource({ latencyMs: 120, onCall: (line) => adapter.note(line) }), [adapter]);
  const [pagedTarget, setPagedTarget] = useState<QuestionTarget | null>({
    machineId: BENCH_IDS.bench, machineLabel: "GS10 bench", componentId: BENCH_IDS.vfd1, componentLabel: "VFD1", location: "Garage › Bench line",
  });
  const [pagedBrowsing, setPagedBrowsing] = useState<BrowserItem | null>(null);
  const pagedTargetRef = useRef(pagedTarget);
  pagedTargetRef.current = pagedTarget;
  const asker = useEquipmentAsk(pagedSource, (next) => {
    setPagedTarget(next);
    adapter.note(`askAbout:${next.machineId}/${next.componentId ?? "whole-machine"}`);
    if (window.matchMedia?.(NAVIGATION_LAYER_QUERY).matches) dispatch({ type: "set-navigation-visible", visible: false });
  });
  const labDispatch = (action: ShellAction) => {
    if (lab.nav === "equipment-paged" && action.type === "mock-send" && stateRef.current.draft.trim()) {
      const current = pagedTargetRef.current;
      dispatch(current ? { type: "mock-send", target: { machineId: current.machineId, componentId: current.componentId } } : action);
      return;
    }
    if (lab.nav === "equipment" && action.type === "mock-send" && stateRef.current.draft.trim()) {
      const current = targetRef.current;
      // The target rides the send itself; the log below is read back from the turn it made.
      dispatch(current ? { type: "mock-send", target: { machineId: current.machineId, componentId: current.componentId } } : action);
      return;
    }
    dispatch(action);
  };
  const lastTurn = state.thread.turns.at(-1);
  const sentTurnId = (lab.nav === "equipment" || lab.nav === "equipment-paged") && lastTurn?.role === "user" && lastTurn.id.startsWith("mock-") ? lastTurn.id : null;
  useEffect(() => {
    if (!sentTurnId || !lastTurn) return;
    const { machineId, componentId } = lastTurn.context;
    adapter.note(`send:target=${machineId ? `${machineId}/${componentId ?? "whole-machine"}` : "none"}`);
    // Keyed on the turn id: one log line per sent turn.
  }, [sentTurnId]);

  useEffect(() => {
    document.documentElement.dataset.theme = state.theme;
  }, [state.theme]);

  useEffect(() => {
    if (lab.embed) return;
    onSearch(labSearch(lab));
  }, [lab, onSearch]);

  const update = (patch: Partial<LabState>) => {
    const next = { ...lab, ...patch };
    setLab(next);
    if (patch.scenario !== undefined) dispatch({ type: "load-fixture", fixture: getFixture(next.scenario), profile: PROFILES[next.surface] });
    if (patch.surface !== undefined) dispatch({ type: "set-profile", profile: PROFILES[next.surface] });
    if (patch.theme !== undefined) dispatch({ type: "set-theme", theme: next.theme });
  };

  // The lab is the host here: Retry is offered only because a host can re-send,
  // and the mock host records the request in the adapter log.
  const shell = <FactoryLMShell
    state={state}
    dispatch={labDispatch}
    {...(lab.nav === "equipment" ? {
      navigationContent: <>
        {/* Fixture plant: say so on screen, so a preview is never read as live equipment. */}
        <p className="lab__sample-note" role="note">Sample equipment for the lab. Not live plant data.</p>
        <EquipmentNavigator
          roots={EQUIPMENT_FIXTURE}
          target={target}
          browsingId={browsingId}
          onBrowse={setBrowsingId}
          onAskAbout={askAbout}
          recentIds={recentIds}
        />
      </>,
      composerAccessory: <QuestionTargetBar
        target={target}
        browsing={browsingTarget}
        onAskAbout={(next) => askAbout(next, browsingId ?? undefined)}
        onChange={() => dispatch({ type: "set-navigation-visible", visible: true })}
      />,
    } : {})}
    {...(lab.nav === "equipment-paged" ? {
      navigationContent: <>
        <p className="lab__sample-note" role="note">Sample equipment for the lab, served one page at a time. Not live plant data.</p>
        <PagedEquipmentNavigator
          source={pagedSource}
          target={pagedTarget}
          browsingKey={pagedBrowsing ? itemKey(pagedBrowsing) : null}
          onBrowse={setPagedBrowsing}
          asker={asker}
        />
      </>,
      composerAccessory: <>
        <EquipmentAskNoticeBar asker={asker} />
        <QuestionTargetBar
          target={pagedTarget}
          browsing={provisionalTarget(pagedBrowsing, pagedSource)}
          onAskAbout={() => { if (pagedBrowsing) asker.ask(pagedBrowsing); }}
          pendingLabel={asker.pendingLabel}
          onChange={() => dispatch({ type: "set-navigation-visible", visible: true })}
        />
      </>,
    } : {})}
    adapter={adapter}
    hooks={{
      onRetry: (turnId) => adapter.note(`onRetry:${turnId}`),
      ...(lab.surface === "mobile" ? { onCreateProject: () => adapter.note("createProject") } : {}),
    }}
    conversationSurface={lab.thread}
    navigationFooter={<>
      <button type="button" onClick={() => adapter.note("openSettings")}>Settings</button>
      <button type="button" onClick={() => adapter.note("openAccount")}>Account · lab technician</button>
      {lab.surface === "mobile" && <button type="button" onClick={() => adapter.note("signOut")}>Sign out</button>}
    </>}
  />;
  if (lab.embed) return shell;

  const [width, height] = lab.viewport === "fluid" ? [0, 0] : lab.viewport.split("x").map(Number);
  const log = adapter.log();
  void adapterCalls;

  return <div className="lab" data-viewport={lab.viewport}>
    <header className="lab__controls" aria-label="Lab controls">
      <span className="lab__brand">FactoryLM UI Lab</span>
      <label>Surface
        <select aria-label="Surface" value={lab.surface} onChange={(event) => update({ surface: event.currentTarget.value as SurfaceKind })}>
          {LAB_SURFACES.map((surface) => <option key={surface} value={surface}>{surface}</option>)}
        </select>
      </label>
      <label>Scenario
        <select aria-label="Scenario" value={lab.scenario} onChange={(event) => update({ scenario: event.currentTarget.value as FixtureId })}>
          {FIXTURE_IDS.map((scenario) => <option key={scenario} value={scenario}>{getFixture(scenario).title}</option>)}
        </select>
      </label>
      <label>Viewport
        <select aria-label="Viewport" value={lab.viewport} onChange={(event) => update({ viewport: event.currentTarget.value as LabViewport })}>
          {LAB_VIEWPORTS.map((viewport) => <option key={viewport} value={viewport}>{viewport}</option>)}
        </select>
        <select aria-label="Navigation" value={lab.nav} onChange={(event) => update({ nav: event.currentTarget.value as LabNav })}>
          {/* Short label: a longer option widens the select and the phone page scrolls sideways. */}
          {LAB_NAVS.map((nav) => <option key={nav} value={nav}>{nav === "equipment-paged" ? "paged" : nav}</option>)}
        </select>
        <select aria-label="Thread" value={lab.thread} onChange={(event) => update({ thread: event.currentTarget.value as ConversationSurface })}>
          {LAB_THREADS.map((thread) => <option key={thread} value={thread}>{thread}</option>)}
        </select>
      </label>
      <button type="button" aria-label={`Theme: ${lab.theme}`} aria-pressed={lab.theme === "dark"} onClick={() => update({ theme: lab.theme === "light" ? "dark" : "light" })}>
        {lab.theme === "light" ? "Light" : "Dark"}
      </button>
      <button type="button" aria-label="Reset scenario" onClick={() => update({ scenario: lab.scenario })}>Reset</button>
      <details className="lab__log">
        <summary>Adapter log ({log.length})</summary>
        <ol aria-label="Adapter log">{log.map((entry, index) => <li key={`${index}-${entry}`}>{entry}</li>)}</ol>
      </details>
    </header>
    <div className="lab__stage">
      {lab.viewport === "fluid"
        ? shell
        : <iframe
          className="lab__frame"
          title={`Lab viewport ${lab.viewport}`}
          src={`/${labSearch(lab, { embed: true })}`}
          width={width}
          height={height}
        />}
    </div>
  </div>;
}
