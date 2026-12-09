"use client";

import { useEffect, useMemo, useState } from "react";
import { NAV_ITEMS, labsEnabled } from "@/providers/access-control";
import { API_BASE } from "@/lib/config";

/**
 * The `More ›` destinations.
 *
 * The V3 shell reduces 13 primary nav items to 5 plus `More ›` (2026-09-07 UX
 * recon: a category ceiling of 5-6, against ChatGPT 5 / Claude 5 / Gemini 6).
 * That reduction shipped before its destination did, so `More ›` was a row
 * advertising a submenu that did not exist — worse than the 13 items it
 * replaced, because it breaks a promise the interface makes.
 *
 * Driven by `NAV_ITEMS`, deliberately. The Hub already carries TWO nav
 * definitions — `NAV_ITEMS` and a hand-written `MORE_ITEMS` array in
 * `(hub)/more/page.tsx` which has already drifted (missing Command Center,
 * Namespace, Notebooks, Visual Workspace, PLC Import). A third hand-written
 * list here would drift the same way, so this reads the canonical one.
 *
 * Gating is server-authoritative: role and capabilities come from `/api/me`,
 * the same contract the Hub nav and mobile screens consume. A row appears only
 * when the caller's role is listed AND any declared capability is held. The
 * destination re-checks server-side regardless — this is presentation, never
 * enforcement (#1932: the nav once offered what the API then refused).
 */

type Me = { role?: string; capabilities?: string[] };

/** Words a technician already uses, replacing invented vocabulary the recon
 *  flagged. Anything absent keeps its existing label. */
const PLAIN_LABEL: Record<string, string> = {
  knowledge: "Manuals",
  namespace: "Equipment map",
  workorders: "Work orders",
  ctx: "Import mapping",
  "ctx-review": "Import review",
};

/**
 * The V3 sidebar's rows, in order, as canonical `NAV_ITEMS` keys.
 *
 * ONE list, read by both the sidebar and `moreDestinations`, so the two can
 * never disagree — a destination is in exactly one of them.
 *
 * This is deliberately NOT `group === "primary"`. That group is the LEGACY
 * Hub's five, which are not V3's five, and excluding it from More while the
 * sidebar rows were inert left `feed`, `namespace`, `command-center` and
 * `channels` reachable from neither place. Keying the exclusion to what the
 * sidebar actually renders is what closes that gap. Adversarial review F2 on
 * PR #3683.
 */
export const SIDEBAR_KEYS = ["notebooks", "assets", "knowledge", "workorders"] as const;

/** The sidebar's own words, over the canonical labels. Same intent as
 *  `PLAIN_LABEL`: say what a technician would say. */
const SIDEBAR_LABEL: Record<string, string> = {
  notebooks: "Projects",
  assets: "Machines",
  knowledge: "Manuals",
  workorders: "Work orders",
};

function visibleTo(item: (typeof NAV_ITEMS)[number], me: Me, labs: boolean): boolean {
  const role = me.role ?? "";
  const caps = new Set(me.capabilities ?? []);
  // Labs are mock-data surfaces, hidden on prod builds. Never offer a
  // destination backed by fixtures as though it were real.
  if (item.group === "labs" && !labs) return false;
  if (!item.roles.includes(role as never)) return false;
  const cap = (item as { capability?: string }).capability;
  if (cap && !caps.has(cap)) return false;
  return true;
}

/**
 * The sidebar's primary destinations, resolved from `NAV_ITEMS` and gated by
 * the same server-authoritative role/capability contract as More. A row the
 * caller may not reach is not rendered, rather than rendered and then refused.
 */
export function sidebarDestinations(me: Me, labs: boolean) {
  return SIDEBAR_KEYS.map((key) => NAV_ITEMS.find((i) => i.key === key))
    .filter((item): item is (typeof NAV_ITEMS)[number] => Boolean(item))
    .filter((item) => visibleTo(item, me, labs))
    .map((item) => ({
      key: item.key,
      href: item.href,
      label: SIDEBAR_LABEL[item.key] ?? item.label,
    }));
}

export function moreDestinations(me: Me, labs: boolean) {
  const role = me.role ?? "";
  const caps = new Set(me.capabilities ?? []);
  return NAV_ITEMS.filter((item) => {
    // Whatever the sidebar already shows lives there; More carries the rest.
    if ((SIDEBAR_KEYS as readonly string[]).includes(item.key)) return false;
    // Labs are mock-data surfaces, hidden on prod builds. Never offer a
    // destination backed by fixtures as though it were real.
    if (item.group === "labs" && !labs) return false;
    if (!item.roles.includes(role as never)) return false;
    const cap = (item as { capability?: string }).capability;
    if (cap && !caps.has(cap)) return false;
    return true;
  }).map((item) => ({
    key: item.key,
    href: item.href,
    label: PLAIN_LABEL[item.key] ?? item.label,
  }));
}

/**
 * "v3.478.2 · 27d4cd2" from the /api/version payload (#6408), so a tester can say
 * which build they are on. On staging builds where `version` is missing or
 * "unknown" but `gitSha` is present (#6419), falls back to "build 27d4cd2".
 * Null only when neither version nor gitSha identifies a build, or the payload
 * is not an object.
 */
export function versionLabel(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  const { version, gitSha } = payload as { version?: unknown; gitSha?: unknown };
  const v = typeof version === "string" ? version.trim() : "";
  const sha = typeof gitSha === "string" ? gitSha.trim() : "";
  const hasVersion = Boolean(v) && v.toLowerCase() !== "unknown";
  const hasSha = Boolean(sha) && sha.toLowerCase() !== "unknown";
  if (!hasVersion) return hasSha ? `build ${sha.slice(0, 7)}` : null;
  const label = /^v/i.test(v) ? v : `v${v}`;
  return hasSha ? `${label} · ${sha.slice(0, 7)}` : label;
}

export default function MoreSheet({ onClose }: { onClose: () => void }) {
  const [me, setMe] = useState<Me | null>(null);
  const [failed, setFailed] = useState(false);
  const [build, setBuild] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    fetch(`${API_BASE}/api/me`, { headers: { accept: "application/json" } })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((d) => live && setMe(d as Me))
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, []);

  // Which build is this? Public, unauthenticated probe; a failure shows nothing.
  useEffect(() => {
    let live = true;
    fetch(`${API_BASE}/api/version`, { headers: { accept: "application/json" } })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => live && setBuild(versionLabel(d)))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  const items = useMemo(() => (me ? moreDestinations(me, labsEnabled()) : []), [me]);

  return (
    <div className="v3-sheet" role="dialog" aria-modal="true" aria-label="More destinations">
      <div className="v3-sheet__head">
        <b>More</b>
        <button className="v3-icon" aria-label="Close" onClick={onClose}>✕</button>
      </div>
      {failed && (
        // Plain language, and it says what still works. Never a status code.
        <p className="v3-sheet__note">Couldn&apos;t load your destinations. Everything else still works.</p>
      )}
      {!failed && !me && <p className="v3-sheet__note">Loading…</p>}
      {me && items.length === 0 && (
        <p className="v3-sheet__note">Nothing else is available for your role.</p>
      )}
      <nav className="v3-sheet__list">
        {items.map((i) => (
          <a key={i.key} className="v3-item" href={`${API_BASE}${i.href}`}>{i.label}</a>
        ))}
      </nav>
      {build && <p className="v3-sheet__note">{build}</p>}
    </div>
  );
}
