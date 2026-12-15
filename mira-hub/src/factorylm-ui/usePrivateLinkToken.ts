"use client";
import { useLayoutEffect, useRef, useState } from "react";

type LocationLike = { pathname: string; search: string; hash: string };
type HistoryLike = { replaceState: (data: unknown, unused: string, url: string) => void };

const MAX_CACHED_PATHS = 8;
/** In-memory only (never persisted to storage/URL): retains a fragment token
 *  after history.replaceState strips it so a Suspense/StrictMode remount on the
 *  same page does not read an empty hash and falsely fail as expired/used. */
const capturedByPath = new Map<string, string>();

export function resetPrivateLinkTokenCache(): void {
    capturedByPath.clear();
}

export function capturePrivateLinkToken(
    loc: LocationLike,
    hist: HistoryLike,
    legacyQueryToken: string | null = null,
): string | null {
    const key = loc.pathname + loc.search;
    const fragment = new URLSearchParams(loc.hash.startsWith("#") ? loc.hash.slice(1) : loc.hash);
    const fromHash = fragment.get("token")?.trim() || null;
    if (fragment.has("token")) {
        hist.replaceState(null, "", key);
    }
    if (fromHash) {
        if (capturedByPath.size >= MAX_CACHED_PATHS && !capturedByPath.has(key)) {
            const oldest = capturedByPath.keys().next().value;
            if (oldest !== undefined) capturedByPath.delete(oldest);
        }
        capturedByPath.set(key, fromHash);
        return fromHash;
    }
    const cached = capturedByPath.get(key) ?? null;
    if (cached) return cached;
    const fromQuery = legacyQueryToken?.trim() || null;
    return fromQuery;
}

/** Fragments never enter HTTP request URIs or referrers. Capture once, then
 * remove from browser history before presenting/confirming the credential. */
export function usePrivateLinkToken(legacyQueryToken: string | null = null) {
    const captured = useRef(false);
    const [token, setToken] = useState<string | null>(null);
    useLayoutEffect(() => {
        if (captured.current)
            return;
        captured.current = true;
        setToken(capturePrivateLinkToken(window.location, window.history, legacyQueryToken));
    }, [legacyQueryToken]);
    return token;
}
