"use client";

import { useEffect, useState } from "react";
import { API_BASE } from "@/lib/config";
import { versionLabel } from "./MoreSheet";

let cachedPromise: Promise<string | null> | null = null;

function loadAppVersion(): Promise<string | null> {
  if (!cachedPromise) {
    cachedPromise = fetch(`${API_BASE}/api/version`, { headers: { accept: "application/json" } })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        const label = versionLabel(d);
        if (!label) cachedPromise = null;
        return label;
      })
      .catch(() => {
        cachedPromise = null;
        return null;
      });
  }
  return cachedPromise;
}

/**
 * Shared live build label (`v3.481.4 · 60bc433` or `build 60bc433`) from `/api/version` (#6408, #6419).
 * One request per page load, shared across the /v3 drawer footer and More dialog.
 */
export function useAppVersion(override?: string | null): string | null {
  const [loaded, setLoaded] = useState<string | null>(null);
  useEffect(() => {
    if (override !== undefined) return;
    let live = true;
    void loadAppVersion().then((label) => {
      if (live) setLoaded(label);
    });
    return () => {
      live = false;
    };
  }, [override]);
  return override !== undefined ? override : loaded;
}
