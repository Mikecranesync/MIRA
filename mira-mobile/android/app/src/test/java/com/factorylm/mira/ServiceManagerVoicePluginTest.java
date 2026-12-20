package com.factorylm.mira;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNotNull;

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
}
