"use client";

import { useEffect, useSyncExternalStore } from "react";
import { API_BASE } from "@/lib/config";
import { versionLabel } from "./MoreSheet";

type Listener = () => void;

let cachedLabel: string | null = null;
let inFlight: Promise<string | null> | null = null;
const listeners = new Set<Listener>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function subscribeAppVersion(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getAppVersionSnapshot(): string | null {
  return cachedLabel;
}

const getServerSnapshot = (): string | null => null;

/**
 * Fetch `/api/version` once and broadcast any valid build label to all mounted
 * consumers (`HubAccountFooter` and `NotebookActionsMenu`). Concurrent callers
 * share one in-flight request; transient failures (503/network/empty) clear
 * `inFlight` so a later surface open or `online` event can recover (#6461).
 */
export function ensureAppVersion(fetcher: typeof fetch = fetch): Promise<string | null> {
  if (cachedLabel !== null) return Promise.resolve(cachedLabel);
  if (inFlight) return inFlight;
  const run = Promise.resolve()
    .then(() => fetcher(`${API_BASE}/api/version`, { headers: { accept: "application/json" } }))
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => {
      const label = versionLabel(d);
      if (label) {
        cachedLabel = label;
        emit();
      }
      return label;
    })
    .catch(() => null)
    .finally(() => {
      if (inFlight === run) inFlight = null;
    });
  inFlight = run;
  return run;
}

/** Deduplicated retry for surface opens (drawer / More menu) when no label is cached yet (#6461). */
export function retryAppVersion(fetcher: typeof fetch = fetch): Promise<string | null> {
  if (cachedLabel !== null) return Promise.resolve(cachedLabel);
  return ensureAppVersion(fetcher);
}

/** Test-only store reset so unit tests can exercise failure -> recovery deterministically. */
export function resetAppVersionStoreForTest(): void {
  cachedLabel = null;
  inFlight = null;
  listeners.clear();
}

/**
 * Shared live build label (`v3.481.4 · 60bc433` or `build 60bc433`) from `/api/version` (#6408, #6419, #6461).
 * Shared external store across the /v3 drawer footer and More dialog.
 */
export function useAppVersion(override?: string | null): string | null {
  const loaded = useSyncExternalStore(subscribeAppVersion, getAppVersionSnapshot, getServerSnapshot);
  useEffect(() => {
    if (override !== undefined) return;
    void ensureAppVersion();
    const onOnline = () => {
      if (cachedLabel === null) void retryAppVersion();
    };
    window.addEventListener("online", onOnline);
    return () => {
      window.removeEventListener("online", onOnline);
    };
  }, [override]);
  return override !== undefined ? override : loaded;
}
