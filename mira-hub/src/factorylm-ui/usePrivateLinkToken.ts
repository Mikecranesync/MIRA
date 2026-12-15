"use client";
import { useLayoutEffect, useRef, useState } from "react";

type LocationLike = { pathname: string; search: string; hash: string };
type HistoryLike = { replaceState: (data: unknown, unused: string, url: string) => void };

const MAX_CACHED_PATHS = 8;
const REMOUNT_CACHE_TTL_MS = 5_000;
/** In-memory only (never persisted to storage/URL): retains a fragment token
 *  briefly after history.replaceState strips it so a Suspense/StrictMode remount
 *  on the same page does not read an empty hash and falsely fail as expired/used,
 *  without letting secrets linger across later SPA navigations. */
const capturedByPath = new Map<string, { token: string; capturedAt: number }>();

export function resetPrivateLinkTokenCache(): void {
    capturedByPath.clear();
}

export function capturePrivateLinkToken(
    loc: LocationLike,
    hist: HistoryLike,
    legacyQueryToken: string | null = null,
    now: number = Date.now(),
): string | null {
    const key = loc.pathname + loc.search;
    const fragment = new URLSearchParams(loc.hash.startsWith("#") ? loc.hash.slice(1) : loc.hash);
    const fromHash = fragment.get("token")?.trim() || null;
    if (fragment.has("token")) {
        hist.replaceState(null, "", key);
    }
    for (const [k, entry] of capturedByPath) {
        if (now - entry.capturedAt > REMOUNT_CACHE_TTL_MS) {
            capturedByPath.delete(k);
        }
    }
    if (fromHash) {
        if (capturedByPath.size >= MAX_CACHED_PATHS && !capturedByPath.has(key)) {
            const oldest = capturedByPath.keys().next().value;
            if (oldest !== undefined) capturedByPath.delete(oldest);
        }
        capturedByPath.set(key, { token: fromHash, capturedAt: now });
        return fromHash;
    }
    const cached = capturedByPath.get(key);
    if (cached && now - cached.capturedAt <= REMOUNT_CACHE_TTL_MS) {
        return cached.token;
    }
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
