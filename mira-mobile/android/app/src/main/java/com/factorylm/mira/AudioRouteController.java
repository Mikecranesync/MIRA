package com.factorylm.mira;

import android.content.Context;

/**
 * Hardware audio route abstraction ("speaker" | "earpiece" | "bluetooth")
 * so audio routing is cleanly implemented with Android API 31+ communication
 * device APIs (with legacy fallback) and unit-testable on the JVM.
 */
public interface AudioRouteController {
    String ROUTE_EARPIECE = "earpiece";
    String ROUTE_SPEAKER = "speaker";
    String ROUTE_BLUETOOTH = "bluetooth";

    static boolean isSupportedRoute(String route) {
        return ROUTE_EARPIECE.equals(route) || ROUTE_SPEAKER.equals(route) || ROUTE_BLUETOOTH.equals(route);
    }

    boolean applyRoute(Context context, String route);

    void reset(Context context);
}
