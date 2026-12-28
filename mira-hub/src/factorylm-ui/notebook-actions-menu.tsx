"use client";
/**
 * One "More" button for the notebook's tools (Mike, 2026-11-20: the pills cluttered the screen).
 *
 * Each tool keeps its own availability check and its own open state; it registers an item here with
 * `useMenuItem` and stops drawing its own pill while inside the provider. What it opens (a dialog, a
 * panel, a sheet) is unchanged and still draws where it did. The list is a native modal <dialog>,
 * not a popover, because the shell's Back handler closes `dialog[open]` and nothing else
 * (FactoryLMShell): Back, Escape and a tap outside all close it, and focus returns to More.
 * Not role=menu: the items open views, so it is a disclosure button over a plain list of buttons.
 */
import { createContext, useContext, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { retryAppVersion, useAppVersion } from "./app-version";
import { groupItems, moreBadge, orderItems, type MenuItem, type MenuItemId } from "./notebook-actions-menu-logic";

interface Entry { item: MenuItem; open: () => void }
/** The part the next question is about, beside More. None while the whole machine is the subject. */
export interface MenuChip { label: string; onOpen: () => void; onClear: (() => void) | null }
interface Registry {
  register: (item: MenuItem, open: () => void) => () => void;
  setChip: (chip: MenuChip | null) => void;
  focusMore: () => void;
}

const RegistryContext = createContext<Registry | null>(null);
const EntriesContext = createContext<ReadonlyMap<MenuItemId, Entry>>(new Map());
const ChipContext = createContext<MenuChip | null>(null);
const MoreRefContext = createContext<RefObject<HTMLButtonElement | null> | null>(null);

export function NotebookActionsMenuProvider({ children }: { children: ReactNode }) {
  const [entries, setEntries] = useState<ReadonlyMap<MenuItemId, Entry>>(new Map());
  const [chip, setChip] = useState<MenuChip | null>(null);
  const moreRef = useRef<HTMLButtonElement | null>(null);
  const registry = useMemo<Registry>(() => ({
    register: (item, open) => {
      const entry: Entry = { item, open };
      setEntries((m) => new Map(m).set(item.id, entry));
      // Remove only this registration: a later one for the same tool (its label changed) stays.
      return () => setEntries((m) => {
        if (m.get(item.id) !== entry) return m;
        const next = new Map(m);
        next.delete(item.id);
        return next;
      });
    },
    setChip,
    focusMore: () => moreRef.current?.focus(),
  }), []);
  return (
    <RegistryContext.Provider value={registry}>
      <EntriesContext.Provider value={entries}>
        <ChipContext.Provider value={chip}>
          <MoreRefContext.Provider value={moreRef}>{children}</MoreRefContext.Provider>
        </ChipContext.Provider>
      </EntriesContext.Provider>
    </RegistryContext.Provider>
  );
}

/**
 * Put a tool in the More list while `item` is non-null. Call it above every early return.
 * `inMenu` is true inside the provider: the tool then draws no pill of its own.
 * `focusMore` is where focus goes back to when the tool's own dialog closes.
 */
export function useMenuItem(item: MenuItem | null, onOpen: () => void): { inMenu: boolean; focusMore: () => void } {
  const registry = useContext(RegistryContext);
  const onOpenRef = useRef(onOpen);
  useEffect(() => {
    onOpenRef.current = onOpen;
  });
  const key = item ? JSON.stringify(item) : null;
  useEffect(() => {
    if (!registry || key === null) return;
    return registry.register(JSON.parse(key) as MenuItem, () => onOpenRef.current());
  }, [registry, key]);
  return { inMenu: registry !== null, focusMore: registry?.focusMore ?? NOOP };
}
const NOOP = () => {};

/** Show `chip` beside More while it is non-null. Returns true inside the provider. */
export function useMenuChip(chip: MenuChip | null): boolean {
  const registry = useContext(RegistryContext);
  const latest = useRef(chip);
  useEffect(() => {
    latest.current = chip;
  });
  const key = chip ? `${chip.label}\u0000${chip.onClear ? 1 : 0}` : null;
  useEffect(() => {
    if (!registry || key === null) return;
    registry.setChip({
      label: latest.current!.label,
      onOpen: () => latest.current?.onOpen(),
      onClear: latest.current!.onClear ? () => latest.current?.onClear?.() : null,
    });
    return () => registry.setChip(null);
  }, [registry, key]);
  return registry !== null;
}

/** The More button and its list. Renders nothing while no tool is available. */
export function NotebookActionsMenu({ covered, build }: { covered: boolean; build?: string | null }) {
  const version = useAppVersion(build);
  const registry = useContext(RegistryContext);
  const entries = useContext(EntriesContext);
  const chip = useContext(ChipContext);
  const moreRef = useContext(MoreRefContext);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<{ top: number; right: number } | null>(null);
  // A choice closes the list and hands focus to what it opens; only a plain close returns it to More.
  const choosing = useRef(false);

  const items = useMemo(() => orderItems([...entries.values()].map((e) => e.item)), [entries]);

  const show = () => {
    const more = moreRef?.current;
    const d = dialogRef.current;
    if (!more || !d) return;
    const r = more.getBoundingClientRect();
    setPlace({ top: Math.round(r.bottom + 8), right: Math.max(12, Math.round(window.innerWidth - r.right)) });
    setOpen(true);
    if (build === undefined) void retryAppVersion();
    if (!d.open) d.showModal();
  };

  // A layer covering the column (#5546) closes the list; the button itself stays mounted.
  useEffect(() => {
    if (covered) dialogRef.current?.close();
  }, [covered]);

  // The last tool can go while the list is open (#5697). The dialog stays mounted, so it is closed
  // here and its close event resets `open`; More then comes back collapsed when a tool returns.
  const empty = items.length === 0;
  useEffect(() => {
    if (empty) dialogRef.current?.close();
  }, [empty]);

  if (!registry) return null;
  const hidden = empty && !chip;
  const choose = (id: MenuItemId) => {
    choosing.current = true;
    // Closed first, so the shell's Back finds the tool's own dialog, not this one.
    dialogRef.current?.close();
    entries.get(id)?.open();
  };

  return (
    <div data-testid="notebook-more-row" aria-hidden={covered || undefined}
      style={hidden ? HIDDEN_ROW : covered ? { ...ROW, visibility: "hidden" } : ROW}>
      <style>{MENU_CSS}</style>
      {chip ? (
        <span style={CHIP} data-testid="notebook-chip">
          <button type="button" style={CHIP_LABEL} data-testid="bench-asking-about" onClick={chip.onOpen}>{chip.label}</button>
          {chip.onClear ? (
            <button type="button" style={CHIP_CLEAR} aria-label="Back to whole machine" data-testid="notebook-chip-clear" onClick={chip.onClear}>
              <Icon d={CROSS} />
            </button>
          ) : null}
        </span>
      ) : null}
      {items.length > 0 ? <button
        type="button"
        ref={moreRef}
        data-testid="notebook-more"
        aria-haspopup="dialog"
        aria-expanded={open}
        style={open ? { ...MORE, ...MORE_OPEN } : MORE}
        onClick={() => (dialogRef.current?.open ? dialogRef.current.close() : show())}
      >
        <Icon d={DOTS} />
        More
        {moreBadge(items) ? <span data-testid="notebook-more-dot" aria-label="Something is under way" style={DOT} /> : null}
      </button> : null}
      <dialog
        ref={dialogRef}
        className="fl-more"
        aria-label="Notebook tools"
        data-testid="notebook-more-menu"
        style={place ? { ...SHEET, top: place.top, right: place.right, maxHeight: `calc(100dvh - ${place.top + 12}px)` } : SHEET}
        onClick={(e) => { if (e.target === dialogRef.current) dialogRef.current?.close(); }}
        onClose={() => {
          setOpen(false);
          if (!choosing.current) registry.focusMore();
          choosing.current = false;
        }}
      >
        {/* Rendered while closed too (a closed dialog shows nothing), so its items can be found and counted. */}
        {groupItems(items).map(({ group, items: groupItemsList }) => (
          <div key={group} className={`fl-more__group fl-more__group--${group.toLowerCase()}`} role="group" aria-label={group}>
            <h2 style={HEADING}>{group}</h2>
            {groupItemsList.map((item) => (
              <button key={item.id} type="button" style={ITEM} data-testid={`notebook-more-item-${item.id}`} onClick={() => choose(item.id)}>
                <span style={ICON_BOX}><Icon d={ICONS[item.id]} /></span>
                <span style={{ minWidth: 0 }}>
                  <span style={LABEL}>
                    {item.label}
                    {item.status ? <span style={STATUS}>{item.status}</span> : null}
                  </span>
                  <span style={DESCRIPTION}>{item.description}</span>
                </span>
              </button>
            ))}
          </div>
        ))}
        {version ? (
          <p className="fl-more__version" data-testid="notebook-more-version" style={BUILD_VERSION}>
            {version}
          </p>
        ) : null}
      </dialog>
    </div>
  );
}

function Icon({ d }: { d: string }) {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d={d} />
    </svg>
  );
}

const DOTS = "M5 12h.01M12 12h.01M19 12h.01";
const CROSS = "M6 6l12 12M18 6L6 18";
const ICONS: Record<MenuItemId, string> = {
  equipment: "M11 4.5a6.5 6.5 0 1 0 0 13a6.5 6.5 0 1 0 0-13M20 20l-4.2-4.2",
  part: "M4 7h16M4 12h16M4 17h10M17 15l2 2 3-4",
  guided: "M5 4h10l4 4v12H5zM9 12h6M9 16h4",
  "cv101-hmi": "M3 6h18v10H3zM7 20h10M12 16v4M7 11h3l1.5-2.5L13.5 13l1.5-2h2",
  "machine-state": "M3 12h4l2-6 4 12 2-6h6",
  "saved-fixes": "M6 4h12v16l-6-4-6 4z",
  "record-shift-passdown": "M9 5h6M9 3h6v4H9zM5 7h14v14H5zM9 14l2 2 4-4",
  "work-packet": "M4 7h16v13H4zM9 7V5h6v2",
  "job-sheet": "M5 3h14v18H5zM9 8h6M9 12h6M9 16h3",
};

// Two columns on a short, wide screen (a tablet in landscape), so every tool shows without scrolling.
const MENU_CSS = `
.fl-more::backdrop { background: transparent; }
.fl-more { width: min(360px, calc(100vw - 24px)); }
@media (min-width: 900px) and (max-height: 760px) {
  .fl-more[open] { width: min(680px, calc(100vw - 24px)); display: grid; grid-template-columns: 1fr 1fr; column-gap: 8px; }
  .fl-more__group--find { grid-column: 1; grid-row: 1; }
  .fl-more__group--fix { grid-column: 2; grid-row: 1 / span 2; }
  .fl-more__group--job { grid-column: 1; grid-row: 2; }
  .fl-more__version { grid-column: 1 / -1; }
}`;

const ROW: CSSProperties = { display: "flex", justifyContent: "flex-end", alignItems: "center", gap: 8 };
// Kept mounted with nothing to show, so an open list can still be closed (#5697).
const HIDDEN_ROW: CSSProperties = { display: "none" };
const CHIP: CSSProperties = {
  display: "inline-flex", alignItems: "center", minHeight: 48, maxWidth: "min(30vw, 16rem)", paddingInlineEnd: 4,
  borderRadius: "var(--fl-workspace-radius-pill)", background: "var(--fl-workspace-accent-tint)", color: "var(--fl-workspace-accent-ink)",
  border: "1px solid var(--fl-workspace-accent-line)",
};
const CHIP_LABEL: CSSProperties = {
  minHeight: 46, padding: "0 6px 0 16px", border: 0, background: "none", color: "inherit", font: "inherit", fontWeight: 600,
  whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", cursor: "pointer", textAlign: "start", minWidth: 0,
};
const CHIP_CLEAR: CSSProperties = {
  flex: "none", width: 40, height: 40, borderRadius: "50%", border: 0, background: "none", color: "inherit",
  display: "grid", placeItems: "center", cursor: "pointer",
};
const MORE: CSSProperties = {
  position: "relative", display: "inline-flex", alignItems: "center", gap: 8, minHeight: 48, padding: "0 18px",
  borderRadius: "var(--fl-workspace-radius-pill)", border: "1px solid var(--fl-workspace-line-strong)",
  background: "var(--fl-workspace-surface)", color: "var(--fl-workspace-ink)", font: "inherit", fontWeight: 600, cursor: "pointer",
  boxShadow: "var(--fl-workspace-shadow)",
};
const MORE_OPEN: CSSProperties = { background: "var(--fl-workspace-accent-tint)", color: "var(--fl-workspace-accent-ink)" };
const DOT: CSSProperties = {
  position: "absolute", top: 8, right: 10, width: 9, height: 9, borderRadius: "50%",
  background: "var(--fl-workspace-warn)", border: "2px solid var(--fl-workspace-surface)",
};
const SHEET: CSSProperties = {
  position: "fixed", margin: 0, left: "auto", bottom: "auto",
  maxHeight: "calc(100dvh - 140px)", overflowY: "auto", padding: 8, color: "var(--fl-workspace-ink)",
  background: "var(--fl-workspace-surface)", border: "1px solid var(--fl-workspace-line-strong)", borderRadius: "var(--fl-workspace-radius-card)",
  boxShadow: "var(--fl-workspace-shadow-pop)",
};
const HEADING: CSSProperties = {
  margin: "6px 10px", fontSize: 12, letterSpacing: ".06em", textTransform: "uppercase", color: "var(--fl-workspace-muted)", fontWeight: 700,
};
const ITEM: CSSProperties = {
  display: "flex", gap: 14, alignItems: "center", width: "100%", minHeight: 60, padding: "8px 10px", border: 0,
  background: "none", borderRadius: 12, textAlign: "start", font: "inherit", color: "inherit", cursor: "pointer",
};
const ICON_BOX: CSSProperties = {
  flex: "none", width: 40, height: 40, borderRadius: 10, display: "grid", placeItems: "center", background: "var(--fl-workspace-bg)",
};
const LABEL: CSSProperties = { display: "block", fontSize: 16, fontWeight: 600 };
const DESCRIPTION: CSSProperties = { display: "block", fontSize: 13.5, color: "var(--fl-workspace-muted)", marginTop: 2 };
const STATUS: CSSProperties = {
  display: "inline-block", marginInlineStart: 6, verticalAlign: 2, padding: "3px 9px", borderRadius: 999,
  fontSize: 11.5, fontWeight: 700, color: "var(--fl-workspace-warn-ink)", background: "var(--fl-workspace-warn-tint)", border: "1px solid var(--fl-workspace-warn-line)",
};
const BUILD_VERSION: CSSProperties = {
  margin: "8px 0 0", padding: "8px 12px 2px", borderTop: "1px solid var(--fl-workspace-line)",
  fontSize: 12, color: "var(--fl-workspace-muted)", fontVariantNumeric: "tabular-nums",
};
