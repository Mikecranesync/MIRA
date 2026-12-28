import type { OfflineState } from "@factorylm/interaction";
import { useEffect, useMemo, useState } from "react";
import { pendingCount, preferencesStore } from "../lib/offline-queue";

export interface MobileOfflineInput {
  readonly online: boolean;
  readonly pendingChanges: number;
}

export function computeMobileOfflineState({ online, pendingChanges }: MobileOfflineInput): OfflineState {
  const pending = Math.max(0, Math.floor(pendingChanges));
  if (!online) {
    return {
      state: "offline",
      pendingChanges: pending,
      detail:
        pending > 0
          ? "Queued work orders stay on this device until reconnected."
          : "Live answers unavailable until reconnected.",
    };
  }
  if (pending > 0) {
    return {
      state: "syncing",
      pendingChanges: pending,
      detail: "Queued work orders waiting to sync.",
    };
  }
  return { state: "online", pendingChanges: 0 };
}

function readNavigatorOnline(): boolean {
  if (typeof navigator === "undefined" || typeof navigator.onLine !== "boolean") {
    return true;
  }
  return navigator.onLine;
}

/**
 * Live connectivity + offline work-order queue snapshot for the unified mobile
 * chat shell. Replaces the hardcoded `{ state: "online", pendingChanges: 0 }`
 * default so technicians see an honest status banner when offline or syncing.
 */
export function useMobileOfflineState(tenantId?: string | null): OfflineState {
  const [online, setOnline] = useState<boolean>(readNavigatorOnline);
  const [pendingChanges, setPendingChanges] = useState<number>(0);

  useEffect(() => {
    let alive = true;

    const refreshPending = async () => {
      if (!tenantId) {
        if (alive) setPendingChanges(0);
        return;
      }
      try {
        const count = await pendingCount(preferencesStore, tenantId);
        if (alive) setPendingChanges(count);
      } catch {
        // Storage plugin unavailable in test/web contexts — keep last known count.
      }
    };

    const onOnline = () => {
      setOnline(true);
      void refreshPending();
    };
    const onOffline = () => {
      setOnline(false);
      void refreshPending();
    };
    const onFocusOrVisible = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      setOnline(readNavigatorOnline());
      void refreshPending();
    };

    setOnline(readNavigatorOnline());
    void refreshPending();

    if (typeof window !== "undefined") {
      window.addEventListener("online", onOnline);
      window.addEventListener("offline", onOffline);
      window.addEventListener("focus", onFocusOrVisible);
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onFocusOrVisible);
    }

    return () => {
      alive = false;
      if (typeof window !== "undefined") {
        window.removeEventListener("online", onOnline);
        window.removeEventListener("offline", onOffline);
        window.removeEventListener("focus", onFocusOrVisible);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onFocusOrVisible);
      }
    };
  }, [tenantId]);

  return useMemo(
    () => computeMobileOfflineState({ online, pendingChanges }),
    [online, pendingChanges],
  );
}
