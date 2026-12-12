/**
 * What the Stranger Walk reads from a settled /v3 turn on top of the fidelity
 * harness's `extractTurn` (#4460). Shared by the live walk and the replay so
 * both score the same element.
 *
 * `extractTurn` returns citations sorted by id ("11" < "4"); the citation a
 * technician opens is the first chip in READING order. Markers are excerpt
 * indices (e.g. [6] then [5]), so the two differ — the walk scores this one.
 */
import type { Locator } from "@playwright/test";
import type { Observation } from "./score";

export async function firstChipOf(turn: Locator): Promise<Observation["firstChip"]> {
  const labels = await turn.getByRole("button", { name: /^Open citation / }).evaluateAll(
    (els) => els.map((e) => e.getAttribute("aria-label") ?? ""),
  );
  for (const l of labels) {
    const m = /^Open citation (\S+): (.*?)(?:, page (\S+))?$/.exec(l);
    if (m) return { n: m[1], title: m[2], page: m[3] ?? null };
  }
  return null;
}

export async function cardsOf(turn: Locator): Promise<Observation["cards"]> {
  return turn.locator('[data-part-type="source"]').evaluateAll((els) => els.map((e) => ({
    title: (e.querySelector(".fl-source__title")?.textContent ?? "").trim(),
    page: /\bp\.\s*(\d+)/.exec(e.querySelector(".fl-source__locator")?.textContent ?? "")?.[1] ?? null,
  })));
}

/** The parked file and page requested by the cited-page viewer or an older raw-file frame. */
export async function viewerTargetOf(frame: Pick<Locator, "getAttribute">): Promise<{ fileId: string | null; page: string | null }> {
  const src = await frame.getAttribute("src");
  const empty = { fileId: null, page: null };
  if (!src || !URL.canParse(src, "https://app-staging.factorylm.com")) return empty;
  const url = new URL(src, "https://app-staging.factorylm.com");
  const viewer = /^(?:\/hub)?\/v3\/source\/?$/.test(url.pathname);
  const params = viewer ? url.searchParams : new URLSearchParams(url.hash.slice(1));
  const files = url.searchParams.getAll("file");
  if (viewer && (files.length !== 1 || params.has("oem"))) return empty;
  const legacyFile = /^(?:\/hub)?\/api\/namespace\/files\/([^/]+)\/?$/.exec(url.pathname)?.[1];
  const fileId = viewer ? files[0] : legacyFile;
  if (!fileId || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(fileId)) return empty;
  const raw = params.get("page");
  const page = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
  return { fileId, page: Number.isSafeInteger(page) && page > 0 ? String(page) : null };
}
