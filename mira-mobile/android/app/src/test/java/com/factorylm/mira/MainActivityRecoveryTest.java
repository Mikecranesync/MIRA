package com.factorylm.mira;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class MainActivityRecoveryTest {

    @Test
    public void repaintLadderNeverBackgroundsTheTask() {
        for (int attempt = 0; attempt < 4; attempt++) {
            assertTrue(MainActivity.shouldKickSurface(attempt));
        }

        assertFalse(MainActivity.shouldKickSurface(4));
        assertFalse(MainActivity.shouldKickSurface(5));
    }

    @Test
    public void paintProbeSkipsKickAndRecoveryWhenNativeVoiceVeilIsVisible() {
        try {
            ServiceManagerVoicePlugin.setNativeVeilVisibleForTest(true);
            assertTrue(
                "probePaint must skip when ServiceManagerVoicePlugin native veil is visible",
                MainActivity.shouldSkipPaintProbeForVeil()
            );
            assertFalse(
                "shouldKickSurface must return false while native voice veil is visible",
                MainActivity.shouldKickSurface(0, true)
            );

            ServiceManagerVoicePlugin.setNativeVeilVisibleForTest(false);
            assertFalse(
                "probePaint must resume normal checks when native voice veil is hidden",
                MainActivity.shouldSkipPaintProbeForVeil()
            );
            assertTrue(
                "shouldKickSurface must allow rung 0 when native voice veil is hidden",
                MainActivity.shouldKickSurface(0, false)
            );
        } finally {
            ServiceManagerVoicePlugin.setNativeVeilVisibleForTest(false);
        }
    }
}
