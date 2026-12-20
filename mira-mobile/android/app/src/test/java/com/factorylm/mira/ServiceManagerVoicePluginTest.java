package com.factorylm.mira;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNotNull;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.PluginCall;
import com.getcapacitor.annotation.CapacitorPlugin;
import org.junit.Test;

public class ServiceManagerVoicePluginTest {

    @Test
    public void pluginAnnotationMatchesJsBridgeName() {
        CapacitorPlugin ann = ServiceManagerVoicePlugin.class.getAnnotation(CapacitorPlugin.class);
        assertNotNull("ServiceManagerVoicePlugin must carry @CapacitorPlugin", ann);
        assertEquals("ServiceManagerVoice", ann.name());
    }

    @Test
    public void scopeKeyPreventsTupleCollisions() {
        String a = ServiceManagerVoicePlugin.scopeKey("ab", "c");
        String b = ServiceManagerVoicePlugin.scopeKey("a", "bc");
        assertNotEquals(a, b);
    }

    @Test
    public void reportsTwilioSdkAbsentWhenNotPackaged() {
        assertFalse(ServiceManagerVoicePlugin.isTwilioVoiceSdkAvailable());
    }

    @Test
    public void localFixtureSwitchMatchesStagingDebugOnly() {
        boolean expected = BuildConfig.DEBUG && "staging".equals(BuildConfig.FLAVOR);
        assertEquals(expected, ServiceManagerVoicePlugin.isLocalFixtureAllowed());
    }

    @Test
    public void rejectWithCodePassesHumanMessageFirstAndMachineCodeSecond() {
        final String[] captured = new String[2];
        PluginCall spyCall = new PluginCall(null, "ServiceManagerVoice", "cb-1", "connect", new JSObject()) {
            @Override
            public void reject(String msg, String code, Exception ex, JSObject data) {
                captured[0] = msg;
                captured[1] = code;
            }
        };

        ServiceManagerVoicePlugin.rejectWithCode(
            spyCall,
            "UNSUPPORTED_ON_PLATFORM",
            "Twilio Voice SDK / Core-Telecom not packaged"
        );
        assertEquals("Twilio Voice SDK / Core-Telecom not packaged", captured[0]);
        assertEquals("UNSUPPORTED_ON_PLATFORM", captured[1]);

        ServiceManagerVoicePlugin.rejectWithCode(
            spyCall,
            "STALE_ATTEMPT_ID",
            "Stale or missing attempt ID"
        );
        assertEquals("Stale or missing attempt ID", captured[0]);
        assertEquals("STALE_ATTEMPT_ID", captured[1]);
    }

    @Test
    public void mapPermissionStateMapsPromptWithRationaleAndPostRequestNonGrantToDenied() {
        assertEquals("granted", ServiceManagerVoicePlugin.mapPermissionState(PermissionState.GRANTED, false));
        assertEquals("granted", ServiceManagerVoicePlugin.mapPermissionState(PermissionState.GRANTED, true));
        assertEquals("denied", ServiceManagerVoicePlugin.mapPermissionState(PermissionState.DENIED, false));
        assertEquals("denied", ServiceManagerVoicePlugin.mapPermissionState(PermissionState.DENIED, true));
        // Android 16 first "Don't allow" returns PROMPT_WITH_RATIONALE -> MUST map to "denied"
        assertEquals(
            "denied",
            ServiceManagerVoicePlugin.mapPermissionState(PermissionState.PROMPT_WITH_RATIONALE, false)
        );
        assertEquals(
            "denied",
            ServiceManagerVoicePlugin.mapPermissionState(PermissionState.PROMPT_WITH_RATIONALE, true)
        );
        // Before asking, PROMPT stays "prompt"; after an explicit request, non-GRANTED becomes "denied"
        assertEquals("prompt", ServiceManagerVoicePlugin.mapPermissionState(PermissionState.PROMPT, false));
        assertEquals("denied", ServiceManagerVoicePlugin.mapPermissionState(PermissionState.PROMPT, true));
    }
}
