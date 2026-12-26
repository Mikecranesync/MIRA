package com.factorylm.mira;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.PluginCall;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Map;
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
    public void reportsTwilioSdkPackagedAndCapabilitiesHonest() throws Exception {
        assertTrue(
            "Twilio Voice Android SDK must be packaged in this build",
            ServiceManagerVoicePlugin.isTwilioVoiceSdkAvailable()
        );

        ServiceManagerVoicePlugin plugin = new ServiceManagerVoicePlugin();
        final JSObject[] resolved = new JSObject[1];
        PluginCall spyCall = new PluginCall(null, "ServiceManagerVoice", "cb-caps", "capabilities", new JSObject()) {
            @Override
            public void resolve(JSObject data) {
                resolved[0] = data;
            }
        };

        plugin.capabilities(spyCall);
        assertNotNull("capabilities() must resolve a payload", resolved[0]);
        assertTrue("voiceSdkPackaged must be true", Boolean.TRUE.equals(resolved[0].getBool("voiceSdkPackaged")));
        assertTrue("twilioSdkAvailable must be true", Boolean.TRUE.equals(resolved[0].getBool("twilioSdkAvailable")));
        assertTrue(
            "integratedVoiceSupported must be true",
            Boolean.TRUE.equals(resolved[0].getBool("integratedVoiceSupported"))
        );
        assertEquals(
            ServiceManagerVoicePlugin.isCoreTelecomAvailable(),
            Boolean.TRUE.equals(resolved[0].getBool("coreTelecomSupported"))
        );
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

    @Test
    public void manifestDeclaresVoicePermissionsAndMicrophoneForegroundService() throws Exception {
        File manifestFile = new File("src/main/AndroidManifest.xml");
        assertTrue("AndroidManifest.xml must exist at " + manifestFile.getAbsolutePath(), manifestFile.exists());
        String manifest = new String(Files.readAllBytes(manifestFile.toPath()), StandardCharsets.UTF_8);

        assertTrue("Missing FOREGROUND_SERVICE permission", manifest.contains("android.permission.FOREGROUND_SERVICE\""));
        assertTrue(
            "Missing FOREGROUND_SERVICE_MICROPHONE permission",
            manifest.contains("android.permission.FOREGROUND_SERVICE_MICROPHONE\"")
        );
        assertTrue(
            "Missing MODIFY_AUDIO_SETTINGS permission",
            manifest.contains("android.permission.MODIFY_AUDIO_SETTINGS\"")
        );
        assertTrue(
            "Missing BLUETOOTH_CONNECT permission",
            manifest.contains("android.permission.BLUETOOTH_CONNECT\"")
        );
        assertTrue(
            "Missing POST_NOTIFICATIONS permission",
            manifest.contains("android.permission.POST_NOTIFICATIONS\"")
        );
        assertTrue(
            "Missing ServiceManagerCallService declaration",
            manifest.contains("android:name=\".ServiceManagerCallService\"")
        );
        assertTrue(
            "ServiceManagerCallService must declare foregroundServiceType=microphone",
            manifest.contains("android:foregroundServiceType=\"microphone\"")
        );
        assertTrue(
            "AndroidManifest must keep allowBackup=false (#3732)",
            manifest.contains("android:allowBackup=\"false\"")
        );

        Class<?> serviceClass = Class.forName("com.factorylm.mira.ServiceManagerCallService");
        assertTrue(
            "ServiceManagerCallService must extend android.app.Service",
            android.app.Service.class.isAssignableFrom(serviceClass)
        );
    }

    @Test
    public void connectRejectsOfflineSyntheticGrantWithoutInvokingTwilioOrStartingService() throws Exception {
        final boolean[] bridgeCalled = { false };
        final boolean[] serviceStarted = { false };

        TwilioVoiceBridge fakeBridge = (ctx, token, params, listener) -> {
            bridgeCalled[0] = true;
            return null;
        };
        ServiceManagerVoicePlugin.CallServiceController fakeService =
            new ServiceManagerVoicePlugin.CallServiceController() {
                @Override
                public void start(android.content.Context context, String attemptId, String jobId) {
                    serviceStarted[0] = true;
                }

                @Override
                public void stop(android.content.Context context) {}
            };

        ServiceManagerVoicePlugin plugin = new ServiceManagerVoicePlugin(fakeBridge, fakeService);

        JSObject payload = new JSObject();
        payload.put("operationKey", "op-offline-1");
        payload.put("expectedAccountGeneration", 1L);
        JSObject scope = new JSObject();
        scope.put("tenantId", "tenant-1");
        scope.put("userId", "user-1");
        payload.put("accountScope", scope);
        JSObject attempt = new JSObject();
        attempt.put("attemptId", "att-offline-1");
        attempt.put("jobId", "job-offline-1");
        payload.put("attempt", attempt);
        JSObject grant = new JSObject();
        grant.put("token", "mira_grant_v1.deterministic_staging_payload.sig");
        grant.put("identity", "user-1");
        payload.put("grant", grant);

        final String[] rejected = new String[2];
        final boolean[] resolved = { false };
        PluginCall spyCall = new PluginCall(null, "ServiceManagerVoice", "cb-off", "connect", payload) {
            @Override
            public void resolve(JSObject data) {
                resolved[0] = true;
            }

            @Override
            public void reject(String msg, String code, Exception ex, JSObject data) {
                rejected[0] = msg;
                rejected[1] = code;
            }
        };

        plugin.connect(spyCall);

        assertFalse("connect() must not resolve for mira_grant_v1.* token", resolved[0]);
        assertEquals("OFFLINE_SYNTHETIC_GRANT", rejected[1]);
        assertEquals(
            "Offline $0 staging mode: Twilio VoIP SDK is packaged and ready, awaiting live Twilio grant.",
            rejected[0]
        );
        assertFalse("TwilioVoiceBridge must NEVER be invoked for offline synthetic grant", bridgeCalled[0]);
        assertFalse("ServiceManagerCallService must NEVER be started for offline synthetic grant", serviceStarted[0]);
    }

    private static final class RecordingCallHandle implements TwilioVoiceBridge.CallHandle {
        boolean muted = false;
        boolean disconnected = false;
        final String sid = "CA_test_sid_001";

        @Override
        public String getSid() {
            return sid;
        }

        @Override
        public void mute(boolean m) {
            muted = m;
        }

        @Override
        public boolean isMuted() {
            return muted;
        }

        @Override
        public void disconnect() {
            disconnected = true;
        }
    }

    private static final class TestableVoicePlugin extends ServiceManagerVoicePlugin {
        final List<String> eventNames = new ArrayList<>();
        final List<JSObject> eventPayloads = new ArrayList<>();

        TestableVoicePlugin(TwilioVoiceBridge bridge, CallServiceController serviceController) {
            super(bridge, serviceController);
        }

        TestableVoicePlugin(
            TwilioVoiceBridge bridge,
            CallServiceController serviceController,
            AudioRouteController audioRouteController,
            Clock clock
        ) {
            super(bridge, serviceController, audioRouteController, clock);
        }

        TestableVoicePlugin(
            TwilioVoiceBridge bridge,
            CallServiceController serviceController,
            AudioRouteController audioRouteController,
            Clock clock,
            RingbackToneController ringbackToneController
        ) {
            super(bridge, serviceController, audioRouteController, clock, ringbackToneController);
        }

        @Override
        protected void notifyListeners(String eventName, JSObject data) {
            eventNames.add(eventName);
            eventPayloads.add(data);
        }

        boolean hasVoiceEventType(String type) {
            for (int i = 0; i < eventNames.size(); i++) {
                if ("voiceEvent".equals(eventNames.get(i)) && type.equals(eventPayloads.get(i).getString("type"))) {
                    return true;
                }
            }
            return false;
        }
    }

    private static JSObject buildConnectPayload(String opKey, String attemptId, String jobId, String token) {
        JSObject payload = new JSObject();
        payload.put("operationKey", opKey);
        payload.put("expectedAccountGeneration", 1L);
        JSObject scope = new JSObject();
        scope.put("tenantId", "tenant-1");
        scope.put("userId", "user-1");
        payload.put("accountScope", scope);
        JSObject attempt = new JSObject();
        attempt.put("attemptId", attemptId);
        attempt.put("jobId", jobId);
        payload.put("attempt", attempt);
        JSObject grant = new JSObject();
        grant.put("token", token);
        grant.put("identity", "user-1");
        payload.put("grant", grant);
        return payload;
    }

    private static String syntheticThreePartJwt() {
        Base64.Encoder enc = Base64.getUrlEncoder().withoutPadding();
        String header = enc.encodeToString("{\"alg\":\"HS256\",\"typ\":\"JWT\"}".getBytes(StandardCharsets.UTF_8));
        String body = enc.encodeToString("{\"iss\":\"test-issuer\",\"sub\":\"test-account\"}".getBytes(StandardCharsets.UTF_8));
        String sig = enc.encodeToString("synthetic-unit-test-sig".getBytes(StandardCharsets.UTF_8));
        return header + "." + body + "." + sig;
    }

    private static final String FAKE_REAL_JWT = syntheticThreePartJwt();

    @Test
    public void connectWithRealJwtWiresBridgeLifecycleMuteEndAndDuplicateGuard() throws Exception {
        final String[] capturedToken = new String[1];
        @SuppressWarnings("unchecked")
        final Map<String, String>[] capturedParams = new Map[1];
        final TwilioVoiceBridge.CallEventListener[] capturedListener = new TwilioVoiceBridge.CallEventListener[1];
        final RecordingCallHandle callHandle = new RecordingCallHandle();
        final int[] serviceStarts = { 0 };
        final int[] serviceStops = { 0 };
        final String[] startedAttemptJob = new String[2];

        TwilioVoiceBridge fakeBridge = (ctx, token, params, listener) -> {
            capturedToken[0] = token;
            capturedParams[0] = params;
            capturedListener[0] = listener;
            return callHandle;
        };
        ServiceManagerVoicePlugin.CallServiceController fakeService =
            new ServiceManagerVoicePlugin.CallServiceController() {
                @Override
                public void start(android.content.Context context, String attemptId, String jobId) {
                    serviceStarts[0]++;
                    startedAttemptJob[0] = attemptId;
                    startedAttemptJob[1] = jobId;
                }

                @Override
                public void stop(android.content.Context context) {
                    serviceStops[0]++;
                }
            };

        TestableVoicePlugin plugin = new TestableVoicePlugin(fakeBridge, fakeService);

        // 1. Connect with real JWT
        final JSObject[] connectResolved = new JSObject[1];
        plugin.connect(
            new PluginCall(
                null,
                "ServiceManagerVoice",
                "cb-1",
                "connect",
                buildConnectPayload("op-live-1", "att-live-1", "job-live-1", FAKE_REAL_JWT)
            ) {
                @Override
                public void resolve(JSObject data) {
                    connectResolved[0] = data;
                }
            }
        );

        assertNotNull("connect() must resolve for valid JWT", connectResolved[0]);
        assertEquals(FAKE_REAL_JWT, capturedToken[0]);
        assertNotNull("ConnectOptions params must be passed", capturedParams[0]);
        assertEquals("att-live-1", capturedParams[0].get("attemptId"));
        assertEquals("job-live-1", capturedParams[0].get("jobId"));
        assertEquals(1, serviceStarts[0]);
        assertEquals("att-live-1", startedAttemptJob[0]);
        assertEquals("job-live-1", startedAttemptJob[1]);
        assertTrue(plugin.eventNames.contains("callConnecting"));
        assertTrue(plugin.hasVoiceEventType("call_connecting"));

        // 2. Duplicate connect while active rejects with DUPLICATE_CALL_ATTEMPT
        final String[] dupReject = new String[2];
        plugin.connect(
            new PluginCall(
                null,
                "ServiceManagerVoice",
                "cb-dup",
                "connect",
                buildConnectPayload("op-live-2", "att-live-2", "job-live-2", FAKE_REAL_JWT)
            ) {
                @Override
                public void reject(String msg, String code, Exception ex, JSObject data) {
                    dupReject[0] = msg;
                    dupReject[1] = code;
                }
            }
        );
        assertEquals("DUPLICATE_CALL_ATTEMPT", dupReject[1]);
        assertEquals(1, serviceStarts[0]);

        // 3. Connected + Reconnecting callbacks emit both named and voiceEvent streams
        capturedListener[0].onConnected(callHandle);
        assertTrue(plugin.eventNames.contains("callConnected"));
        assertTrue(plugin.hasVoiceEventType("call_connected"));

        capturedListener[0].onReconnecting(callHandle, 53001, "network drop");
        assertTrue(plugin.eventNames.contains("callReconnecting"));
        assertTrue(plugin.hasVoiceEventType("call_reconnecting"));

        // 4. setMuted(true) and setMuted(false) drive real Twilio CallHandle
        JSObject muteOn = new JSObject();
        JSObject scope = new JSObject();
        scope.put("tenantId", "tenant-1");
        scope.put("userId", "user-1");
        muteOn.put("expectedAccountScope", scope);
        muteOn.put("expectedAttemptId", "att-live-1");
        muteOn.put("muted", true);
        plugin.setMuted(new PluginCall(null, "ServiceManagerVoice", "cb-m1", "setMuted", muteOn) {
            @Override
            public void resolve(JSObject data) {}
        });
        assertTrue("CallHandle must be muted after setMuted(true)", callHandle.isMuted());

        JSObject muteOff = new JSObject();
        muteOff.put("expectedAccountScope", scope);
        muteOff.put("expectedAttemptId", "att-live-1");
        muteOff.put("muted", false);
        plugin.setMuted(new PluginCall(null, "ServiceManagerVoice", "cb-m2", "setMuted", muteOff) {
            @Override
            public void resolve(JSObject data) {}
        });
        assertFalse("CallHandle must be unmuted after setMuted(false)", callHandle.isMuted());

        // 5. end() disconnects active call, stops foreground service, emits disconnected/ended
        JSObject endPayload = new JSObject();
        endPayload.put("expectedAccountScope", scope);
        endPayload.put("expectedAttemptId", "att-live-1");
        final JSObject[] endResolved = new JSObject[1];
        plugin.end(new PluginCall(null, "ServiceManagerVoice", "cb-end", "end", endPayload) {
            @Override
            public void resolve(JSObject data) {
                endResolved[0] = data;
            }
        });
        assertNotNull("end() must resolve", endResolved[0]);
        assertTrue("CallHandle.disconnect() must be called on end()", callHandle.disconnected);
        assertTrue("Foreground service must stop on end()", serviceStops[0] >= 1);
        assertTrue(plugin.eventNames.contains("callDisconnected"));
        assertTrue(plugin.hasVoiceEventType("call_ended"));
    }

    @Test
    public void connectFailureEmitsFailureStopsServiceAndReleasesActiveSlot() {
        final TwilioVoiceBridge.CallEventListener[] capturedListener = new TwilioVoiceBridge.CallEventListener[1];
        final RecordingCallHandle callHandle = new RecordingCallHandle();
        final int[] serviceStops = { 0 };

        TwilioVoiceBridge fakeBridge = (ctx, token, params, listener) -> {
            capturedListener[0] = listener;
            return callHandle;
        };
        ServiceManagerVoicePlugin.CallServiceController fakeService =
            new ServiceManagerVoicePlugin.CallServiceController() {
                @Override
                public void start(android.content.Context context, String attemptId, String jobId) {}

                @Override
                public void stop(android.content.Context context) {
                    serviceStops[0]++;
                }
            };

        TestableVoicePlugin plugin = new TestableVoicePlugin(fakeBridge, fakeService);
        plugin.connect(
            new PluginCall(
                null,
                "ServiceManagerVoice",
                "cb-f1",
                "connect",
                buildConnectPayload("op-fail-1", "att-fail-1", "job-fail-1", FAKE_REAL_JWT)
            ) {
                @Override
                public void resolve(JSObject data) {}
            }
        );

        capturedListener[0].onConnectFailure(callHandle, 31005, "Signaling connection failed");
        assertTrue(plugin.eventNames.contains("callConnectFailure"));
        assertTrue(plugin.hasVoiceEventType("call_ended"));
        assertEquals(1, serviceStops[0]);

        // Subsequent connect should succeed (active attempt was cleared)
        final JSObject[] retryResolved = new JSObject[1];
        plugin.connect(
            new PluginCall(
                null,
                "ServiceManagerVoice",
                "cb-f2",
                "connect",
                buildConnectPayload("op-fail-2", "att-fail-2", "job-fail-2", FAKE_REAL_JWT)
            ) {
                @Override
                public void resolve(JSObject data) {
                    retryResolved[0] = data;
                }
            }
        );
        assertNotNull("New connect must succeed after prior connect failure", retryResolved[0]);
    }

    @Test
    public void setAudioRouteAndRequestEndpointSwitchHardwareRouteAndResetOnEnd() throws Exception {
        final RecordingCallHandle callHandle = new RecordingCallHandle();
        final List<String> appliedRoutes = new ArrayList<>();
        final int[] resetCount = { 0 };

        TwilioVoiceBridge fakeBridge = (ctx, token, params, listener) -> callHandle;
        ServiceManagerVoicePlugin.CallServiceController noopService =
            new ServiceManagerVoicePlugin.CallServiceController() {
                @Override
                public void start(android.content.Context context, String attemptId, String jobId) {}

                @Override
                public void stop(android.content.Context context) {}
            };
        AudioRouteController fakeAudio = new AudioRouteController() {
            @Override
            public boolean applyRoute(android.content.Context context, String route) {
                appliedRoutes.add(route);
                return true;
            }

            @Override
            public void reset(android.content.Context context) {
                resetCount[0]++;
            }
        };

        TestableVoicePlugin plugin = new TestableVoicePlugin(fakeBridge, noopService, fakeAudio, null);
        plugin.connect(
            new PluginCall(
                null,
                "ServiceManagerVoice",
                "cb-ar-conn",
                "connect",
                buildConnectPayload("op-ar-1", "att-ar-1", "job-ar-1", FAKE_REAL_JWT)
            ) {
                @Override
                public void resolve(JSObject data) {}
            }
        );

        JSObject scope = new JSObject();
        scope.put("tenantId", "tenant-1");
        scope.put("userId", "user-1");

        // Switch via setAudioRoute("speaker")
        JSObject toSpeaker = new JSObject();
        toSpeaker.put("expectedAccountScope", scope);
        toSpeaker.put("expectedAttemptId", "att-ar-1");
        toSpeaker.put("route", "speaker");
        final JSObject[] speakerRes = new JSObject[1];
        plugin.setAudioRoute(new PluginCall(null, "ServiceManagerVoice", "cb-ar-1", "setAudioRoute", toSpeaker) {
            @Override
            public void resolve(JSObject data) {
                speakerRes[0] = data;
            }
        });
        assertEquals("speaker", speakerRes[0].getString("endpoint"));
        assertEquals("speaker", speakerRes[0].getString("route"));

        // Switch via requestEndpoint("bluetooth") and then "earpiece"
        JSObject toBt = new JSObject();
        toBt.put("expectedAccountScope", scope);
        toBt.put("expectedAttemptId", "att-ar-1");
        toBt.put("endpoint", "bluetooth");
        plugin.requestEndpoint(new PluginCall(null, "ServiceManagerVoice", "cb-ar-2", "requestEndpoint", toBt) {
            @Override
            public void resolve(JSObject data) {}
        });

        JSObject toEarpiece = new JSObject();
        toEarpiece.put("expectedAccountScope", scope);
        toEarpiece.put("expectedAttemptId", "att-ar-1");
        toEarpiece.put("route", "earpiece");
        plugin.setAudioRoute(new PluginCall(null, "ServiceManagerVoice", "cb-ar-3", "setAudioRoute", toEarpiece) {
            @Override
            public void resolve(JSObject data) {}
        });

        // Reject invalid audio route
        JSObject invalidRoute = new JSObject();
        invalidRoute.put("expectedAccountScope", scope);
        invalidRoute.put("expectedAttemptId", "att-ar-1");
        invalidRoute.put("route", "hdmi_bogus");
        final String[] invalidReject = new String[2];
        plugin.setAudioRoute(new PluginCall(null, "ServiceManagerVoice", "cb-ar-bad", "setAudioRoute", invalidRoute) {
            @Override
            public void reject(String msg, String code, Exception ex, JSObject data) {
                invalidReject[0] = msg;
                invalidReject[1] = code;
            }
        });
        assertEquals("INVALID_AUDIO_ROUTE", invalidReject[1]);

        assertEquals(4, appliedRoutes.size());
        assertEquals("speaker", appliedRoutes.get(0));
        assertEquals("speaker", appliedRoutes.get(1));
        assertEquals("bluetooth", appliedRoutes.get(2));
        assertEquals("earpiece", appliedRoutes.get(3));
        assertTrue(plugin.hasVoiceEventType("endpoint_changed"));

        // End call resets audio route cleanly
        JSObject endPayload = new JSObject();
        endPayload.put("expectedAccountScope", scope);
        endPayload.put("expectedAttemptId", "att-ar-1");
        plugin.end(new PluginCall(null, "ServiceManagerVoice", "cb-ar-end", "end", endPayload) {
            @Override
            public void resolve(JSObject data) {}
        });
        assertEquals(1, resetCount[0]);
    }

    private static final class MutableClock implements ServiceManagerVoicePlugin.Clock {
        long monoMs;
        long wallMs;

        MutableClock(long monoMs, long wallMs) {
            this.monoMs = monoMs;
            this.wallMs = wallMs;
        }

        @Override
        public long elapsedRealtime() {
            return monoMs;
        }

        @Override
        public long currentTimeMillis() {
            return wallMs;
        }
    }

    private static JSObject buildOpenGatePayload(
        String attemptId,
        long readinessGen,
        long renewalSeq
    ) {
        JSObject scope = new JSObject();
        scope.put("tenantId", "tenant-1");
        scope.put("userId", "user-1");

        JSObject payload = new JSObject();
        payload.put("expectedAccountScope", scope);
        payload.put("expectedAttemptId", attemptId);
        payload.put("expectedReadinessGeneration", readinessGen);
        payload.put("state", "open");
        payload.put("renewalSeq", renewalSeq);
        payload.put("tenantId", "tenant-1");
        payload.put("siteId", "site-1");
        payload.put("assetId", "asset-1");
        payload.put("jobRevision", 1L);
        payload.put("safetyVersion", 1L);
        payload.put("siteHoldVersion", 1L);
        payload.put("assetHoldVersion", 1L);
        payload.put("externalLatchVersion", 1L);
        payload.put("effectiveHold", "NONE");
        payload.put("correctionFenceVersion", 1L);
        payload.put("unresolvedCorrectionFence", false);
        payload.put("leaseEpoch", 1L);
        payload.put("leaseState", "none");
        payload.put("assetEpoch", 1L);
        payload.put("factEpoch", 1L);
        payload.put("mediaBoundaryProof", "0123456789abcdef0123456789abcdef");
        return payload;
    }

    @Test
    public void setPlaybackGateAnchorsOnMonotonicClockAndSurvivesWallClockJumps() throws Exception {
        MutableClock clock = new MutableClock(50_000L, 1_790_000_000_000L);
        RecordingCallHandle callHandle = new RecordingCallHandle();
        TwilioVoiceBridge fakeBridge = (ctx, token, params, listener) -> callHandle;
        ServiceManagerVoicePlugin.CallServiceController noopService =
            new ServiceManagerVoicePlugin.CallServiceController() {
                @Override
                public void start(android.content.Context context, String attemptId, String jobId) {}

                @Override
                public void stop(android.content.Context context) {}
            };
        AudioRouteController noopAudio = new AudioRouteController() {
            @Override
            public boolean applyRoute(android.content.Context context, String route) {
                return true;
            }

            @Override
            public void reset(android.content.Context context) {}
        };

        TestableVoicePlugin plugin = new TestableVoicePlugin(fakeBridge, noopService, noopAudio, clock);

        final JSObject[] connRes = new JSObject[1];
        plugin.connect(
            new PluginCall(
                null,
                "ServiceManagerVoice",
                "cb-mg-conn",
                "connect",
                buildConnectPayload("op-mg-1", "att-mg-1", "job-mg-1", FAKE_REAL_JWT)
            ) {
                @Override
                public void resolve(JSObject data) {
                    connRes[0] = data;
                }
            }
        );
        long readinessGen = connRes[0].getLong("readinessGeneration");

        // Open gate using gateDurationMs=5000 -> anchored strictly at mono 50_000 + 5_000 = 55_000
        JSObject openPayload = buildOpenGatePayload("att-mg-1", readinessGen, 1L);
        openPayload.put("gateDurationMs", 5_000L);
        final JSObject[] gateRes = new JSObject[1];
        plugin.setPlaybackGate(new PluginCall(null, "ServiceManagerVoice", "cb-mg-1", "setPlaybackGate", openPayload) {
            @Override
            public void resolve(JSObject data) {
                gateRes[0] = data;
            }
        });

        assertNotNull("setPlaybackGate with gateDurationMs must resolve", gateRes[0]);
        assertEquals("open", gateRes[0].getString("playbackGate"));
        assertEquals(55_000L, gateRes[0].getLong("audioDeadlineMonoMs"));
        assertFalse("Call must not be muted while gate is open", callHandle.isMuted());

        // Jump wall clock +1 hour forward while monotonic clock advances only +2000ms -> gate MUST stay open!
        clock.wallMs += 3_600_000L;
        clock.monoMs = 52_000L;

        JSObject scope = new JSObject();
        scope.put("tenantId", "tenant-1");
        scope.put("userId", "user-1");
        JSObject curPayload = new JSObject();
        curPayload.put("expectedAccountScope", scope);
        final JSObject[] curRes1 = new JSObject[1];
        plugin.currentCall(new PluginCall(null, "ServiceManagerVoice", "cb-mg-cur1", "currentCall", curPayload) {
            @Override
            public void resolve(JSObject data) {
                curRes1[0] = data;
            }
        });
        assertEquals("open", curRes1[0].getJSObject("call").getString("playbackGate"));
        assertFalse("Call must remain unmuted before monotonic deadline", callHandle.isMuted());

        // Advance monotonic clock past 55_000ms -> gate closes AND active call is immediately muted!
        clock.monoMs = 55_001L;
        final JSObject[] curRes2 = new JSObject[1];
        plugin.currentCall(new PluginCall(null, "ServiceManagerVoice", "cb-mg-cur2", "currentCall", curPayload) {
            @Override
            public void resolve(JSObject data) {
                curRes2[0] = data;
            }
        });
        assertEquals("closed", curRes2[0].getJSObject("call").getString("playbackGate"));
        assertTrue("Active call must be muted immediately when gate expires", callHandle.isMuted());
    }

    @Test
    public void setPlaybackGateFallsBackToEpochDeadlineAndMutesImmediatelyOnHoldOrClose() throws Exception {
        MutableClock clock = new MutableClock(10_000L, 1_790_000_000_000L);
        RecordingCallHandle callHandle = new RecordingCallHandle();
        TwilioVoiceBridge fakeBridge = (ctx, token, params, listener) -> callHandle;
        ServiceManagerVoicePlugin.CallServiceController noopService =
            new ServiceManagerVoicePlugin.CallServiceController() {
                @Override
                public void start(android.content.Context context, String attemptId, String jobId) {}

                @Override
                public void stop(android.content.Context context) {}
            };
        AudioRouteController noopAudio = new AudioRouteController() {
            @Override
            public boolean applyRoute(android.content.Context context, String route) {
                return true;
            }

            @Override
            public void reset(android.content.Context context) {}
        };

        TestableVoicePlugin plugin = new TestableVoicePlugin(fakeBridge, noopService, noopAudio, clock);

        final JSObject[] connRes = new JSObject[1];
        plugin.connect(
            new PluginCall(
                null,
                "ServiceManagerVoice",
                "cb-ep-conn",
                "connect",
                buildConnectPayload("op-ep-1", "att-ep-1", "job-ep-1", FAKE_REAL_JWT)
            ) {
                @Override
                public void resolve(JSObject data) {
                    connRes[0] = data;
                }
            }
        );
        long readinessGen = connRes[0].getLong("readinessGeneration");

        // Fallback to gateUntilEpochMs = wall + 4000ms -> anchored to mono 10_000 + 4_000 = 14_000
        JSObject epochPayload = buildOpenGatePayload("att-ep-1", readinessGen, 1L);
        epochPayload.put("gateUntilEpochMs", clock.wallMs + 4_000L);
        final JSObject[] gateRes = new JSObject[1];
        plugin.setPlaybackGate(new PluginCall(null, "ServiceManagerVoice", "cb-ep-1", "setPlaybackGate", epochPayload) {
            @Override
            public void resolve(JSObject data) {
                gateRes[0] = data;
            }
        });
        assertNotNull("setPlaybackGate with gateUntilEpochMs must resolve", gateRes[0]);
        assertEquals(14_000L, gateRes[0].getLong("audioDeadlineMonoMs"));
        assertFalse(callHandle.isMuted());

        // Jump wall clock backwards -10 hours; monotonic deadline still governs
        clock.wallMs -= 36_000_000L;
        clock.monoMs = 12_000L;

        // Hazard hold on setPlaybackGate rejects AND immediately enforces local mute
        JSObject hazardPayload = buildOpenGatePayload("att-ep-1", readinessGen, 2L);
        hazardPayload.put("gateDurationMs", 5_000L);
        hazardPayload.put("effectiveHold", "HAZARD_TERMINAL");
        final String[] holdReject = new String[2];
        plugin.setPlaybackGate(
            new PluginCall(null, "ServiceManagerVoice", "cb-ep-hold", "setPlaybackGate", hazardPayload) {
                @Override
                public void reject(String msg, String code, Exception ex, JSObject data) {
                    holdReject[0] = msg;
                    holdReject[1] = code;
                }
            }
        );
        assertEquals("EFFECTIVE_HOLD_ACTIVE", holdReject[1]);
        assertTrue("Active call must be muted immediately on safety hold", callHandle.isMuted());

        // Closing the gate explicitly also enforces local mute
        JSObject closePayload = new JSObject();
        JSObject scope = new JSObject();
        scope.put("tenantId", "tenant-1");
        scope.put("userId", "user-1");
        closePayload.put("expectedAccountScope", scope);
        closePayload.put("expectedAttemptId", "att-ep-1");
        closePayload.put("state", "closed");
        final JSObject[] closeRes = new JSObject[1];
        plugin.setPlaybackGate(
            new PluginCall(null, "ServiceManagerVoice", "cb-ep-close", "setPlaybackGate", closePayload) {
                @Override
                public void resolve(JSObject data) {
                    closeRes[0] = data;
                }
            }
        );
        assertEquals("closed", closeRes[0].getString("playbackGate"));
        assertTrue("Active call must be muted when gate is closed", callHandle.isMuted());
    }

    @Test
    public void connectAndPlaybackGateAcceptBoxedIntegerJsonParams() throws Exception {
        MutableClock clock = new MutableClock(10_000L, 1_790_000_000_000L);
        RecordingCallHandle callHandle = new RecordingCallHandle();
        TwilioVoiceBridge fakeBridge = (ctx, token, params, listener) -> callHandle;
        ServiceManagerVoicePlugin.CallServiceController noopService =
            new ServiceManagerVoicePlugin.CallServiceController() {
                @Override
                public void start(android.content.Context context, String attemptId, String jobId) {}

                @Override
                public void stop(android.content.Context context) {}
            };
        AudioRouteController noopAudio = new AudioRouteController() {
            @Override
            public boolean applyRoute(android.content.Context context, String route) {
                return true;
            }

            @Override
            public void reset(android.content.Context context) {}
        };

        TestableVoicePlugin plugin = new TestableVoicePlugin(fakeBridge, noopService, noopAudio, clock);

        // Real Android org.json.JSONObject parses small JS integers (e.g. 1, 3500) as java.lang.Integer,
        // NOT java.lang.Long. Capacitor's PluginCall.getLong() only checks `instanceof Long` and returns default!
        JSObject connectPayload = buildConnectPayload("op-int-1", "att-int-1", "job-int-1", FAKE_REAL_JWT);
        connectPayload.put("expectedAccountGeneration", Integer.valueOf(1));

        final JSObject[] connRes = new JSObject[1];
        final String[] connErr = new String[2];
        plugin.connect(
            new PluginCall(null, "ServiceManagerVoice", "cb-int-conn", "connect", connectPayload) {
                @Override
                public void resolve(JSObject data) {
                    connRes[0] = data;
                }

                @Override
                public void reject(String msg, String code, Exception ex, JSObject data) {
                    connErr[0] = msg;
                    connErr[1] = code;
                }
            }
        );

        org.junit.Assert.assertNull(
            "connect must NOT reject with STALE_ACCOUNT_GENERATION on boxed Integer 1 (got: " + connErr[1] + ")",
            connErr[1]
        );
        assertNotNull("connect must resolve with boxed Integer expectedAccountGeneration", connRes[0]);

        int readinessGenInt = (int) connRes[0].getLong("readinessGeneration");
        JSObject gatePayload = buildOpenGatePayload("att-int-1", readinessGenInt, 1L);
        gatePayload.put("expectedReadinessGeneration", Integer.valueOf(readinessGenInt));
        gatePayload.put("renewalSeq", Integer.valueOf(1));
        gatePayload.put("gateDurationMs", Integer.valueOf(3500));
        gatePayload.put("jobRevision", Integer.valueOf(1));
        gatePayload.put("safetyVersion", Integer.valueOf(0));
        gatePayload.put("siteHoldVersion", Integer.valueOf(0));
        gatePayload.put("assetHoldVersion", Integer.valueOf(0));
        gatePayload.put("externalLatchVersion", Integer.valueOf(0));
        gatePayload.put("correctionFenceVersion", Integer.valueOf(0));
        gatePayload.put("leaseEpoch", Integer.valueOf(0));
        gatePayload.put("assetEpoch", Integer.valueOf(1));
        gatePayload.put("factEpoch", Integer.valueOf(1));

        final JSObject[] gateRes = new JSObject[1];
        final String[] gateErr = new String[2];
        plugin.setPlaybackGate(
            new PluginCall(null, "ServiceManagerVoice", "cb-int-gate", "setPlaybackGate", gatePayload) {
                @Override
                public void resolve(JSObject data) {
                    gateRes[0] = data;
                }

                @Override
                public void reject(String msg, String code, Exception ex, JSObject data) {
                    gateErr[0] = msg;
                    gateErr[1] = code;
                }
            }
        );

        org.junit.Assert.assertNull(
            "setPlaybackGate must NOT reject on boxed Integer params (got: " + gateErr[1] + ")",
            gateErr[1]
        );
        assertNotNull("setPlaybackGate must resolve on boxed Integer params", gateRes[0]);
        assertEquals(13_500L, gateRes[0].getLong("audioDeadlineMonoMs"));
    }

    @Test
    public void slice1CameraCaptureGraceWindowPreventsBlackVeilAndKeepsCallLiveOnResume() throws Exception {
        ServiceManagerVoicePlugin.setNativeVeilVisibleForTest(false);
        MutableClock clock = new MutableClock(100_000L, 1_790_000_000_000L);
        RecordingCallHandle callHandle = new RecordingCallHandle();
        TwilioVoiceBridge fakeBridge = (ctx, token, params, listener) -> callHandle;
        ServiceManagerVoicePlugin.CallServiceController noopService =
            new ServiceManagerVoicePlugin.CallServiceController() {
                @Override
                public void start(android.content.Context context, String attemptId, String jobId) {}

                @Override
                public void stop(android.content.Context context) {}
            };
        AudioRouteController noopAudio = new AudioRouteController() {
            @Override
            public boolean applyRoute(android.content.Context context, String route) {
                return true;
            }

            @Override
            public void reset(android.content.Context context) {}
        };

        TestableVoicePlugin plugin = new TestableVoicePlugin(fakeBridge, noopService, noopAudio, clock);

        final JSObject[] connRes = new JSObject[1];
        plugin.connect(
            new PluginCall(
                null,
                "ServiceManagerVoice",
                "cb-cam-conn",
                "connect",
                buildConnectPayload("op-cam-1", "att-cam-1", "job-cam-1", FAKE_REAL_JWT)
            ) {
                @Override
                public void resolve(JSObject data) {
                    connRes[0] = data;
                }
            }
        );
        long genAfterConnect = connRes[0].getLong("readinessGeneration");
        assertTrue("Native veil must be visible during connecting before confirmRenderedFrame", plugin.isVeilOverlayVisible());
        assertTrue("Static native veil accessor must report visible", ServiceManagerVoicePlugin.isNativeVeilVisible());

        // Open gate with decoupled audio (3000ms) and display (5000ms) durations
        JSObject openPayload = buildOpenGatePayload("att-cam-1", genAfterConnect, 1L);
        openPayload.put("audioGateDurationMs", 3_000L);
        openPayload.put("displayGateDurationMs", 5_000L);
        final JSObject[] gateRes = new JSObject[1];
        plugin.setPlaybackGate(new PluginCall(null, "ServiceManagerVoice", "cb-cam-gate", "setPlaybackGate", openPayload) {
            @Override
            public void resolve(JSObject data) {
                gateRes[0] = data;
            }
        });
        assertEquals(103_000L, gateRes[0].getLong("audioDeadlineMonoMs"));
        assertEquals(105_000L, gateRes[0].getLong("displayDeadlineMonoMs"));

        // Confirm rendered frame -> lifts native veil
        JSObject confirmPayload = buildOpenGatePayload("att-cam-1", genAfterConnect, 1L);
        final JSObject[] confirmRes = new JSObject[1];
        plugin.confirmRenderedFrame(new PluginCall(null, "ServiceManagerVoice", "cb-cam-confirm", "confirmRenderedFrame", confirmPayload) {
            @Override
            public void resolve(JSObject data) {
                confirmRes[0] = data;
            }
        });
        assertTrue(Boolean.TRUE.equals(confirmRes[0].getBool("confirmed")));
        assertFalse("Native veil must be cleared after confirmRenderedFrame", plugin.isVeilOverlayVisible());
        assertFalse("Static native veil accessor must be false after confirmRenderedFrame", ServiceManagerVoicePlugin.isNativeVeilVisible());

        // Begin camera capture with grace window (also test clamping on out-of-range values)
        JSObject clampLow = new JSObject();
        clampLow.put("graceMs", 1_000L);
        final JSObject[] lowRes = new JSObject[1];
        plugin.beginCameraCapture(new PluginCall(null, "ServiceManagerVoice", "cb-cam-low", "beginCameraCapture", clampLow) {
            @Override
            public void resolve(JSObject data) {
                lowRes[0] = data;
            }
        });
        assertEquals(5_000L, lowRes[0].getLong("graceMs"));

        JSObject clampHigh = new JSObject();
        clampHigh.put("graceMs", 120_000L);
        final JSObject[] highRes = new JSObject[1];
        plugin.beginCameraCapture(new PluginCall(null, "ServiceManagerVoice", "cb-cam-high", "beginCameraCapture", clampHigh) {
            @Override
            public void resolve(JSObject data) {
                highRes[0] = data;
            }
        });
        assertEquals(60_000L, highRes[0].getLong("graceMs"));

        // Default 30_000ms grace window
        final JSObject[] beginRes = new JSObject[1];
        plugin.beginCameraCapture(new PluginCall(null, "ServiceManagerVoice", "cb-cam-begin", "beginCameraCapture", new JSObject()) {
            @Override
            public void resolve(JSObject data) {
                beginRes[0] = data;
            }
        });
        assertTrue(Boolean.TRUE.equals(beginRes[0].getBool("active")));
        assertEquals(30_000L, beginRes[0].getLong("graceMs"));

        plugin.eventNames.clear();
        plugin.eventPayloads.clear();

        // Pause for camera intent (within grace window): NO native veil, NO mute, NO readiness_suppressed
        clock.monoMs += 2_000L;
        plugin.handleOnPause();
        assertFalse("Camera grace window must NOT raise #FF101317 native veil on pause", plugin.isVeilOverlayVisible());
        assertFalse("Camera grace window must NOT gate-mute on pause", callHandle.isMuted());
        assertFalse("Camera grace window must NOT emit readiness_suppressed on pause", plugin.hasVoiceEventType("readiness_suppressed"));

        // Resume after 8 seconds of taking nameplate photo (still < 30s grace window): call stays live & visible
        clock.monoMs += 8_000L;
        plugin.handleOnResume();
        assertFalse("Camera grace window must keep native veil cleared on resume", plugin.isVeilOverlayVisible());
        assertFalse("Camera grace window must keep call unmuted on resume", callHandle.isMuted());
        assertFalse("Camera grace window must NOT emit readiness_suppressed on resume", plugin.hasVoiceEventType("readiness_suppressed"));

        // End camera capture cleanly
        final JSObject[] endCamRes = new JSObject[1];
        plugin.endCameraCapture(new PluginCall(null, "ServiceManagerVoice", "cb-cam-end", "endCameraCapture", new JSObject()) {
            @Override
            public void resolve(JSObject data) {
                endCamRes[0] = data;
            }
        });
        assertFalse(Boolean.TRUE.equals(endCamRes[0].getBool("active")));
    }

    @Test
    public void slice1NonCameraQuickPauseResumeClearsNativeVeilBeforeDisplayDeadlineAndExpiredGraceSuppresses() throws Exception {
        ServiceManagerVoicePlugin.setNativeVeilVisibleForTest(false);
        MutableClock clock = new MutableClock(200_000L, 1_790_000_000_000L);
        RecordingCallHandle callHandle = new RecordingCallHandle();
        TwilioVoiceBridge fakeBridge = (ctx, token, params, listener) -> callHandle;
        ServiceManagerVoicePlugin.CallServiceController noopService =
            new ServiceManagerVoicePlugin.CallServiceController() {
                @Override
                public void start(android.content.Context context, String attemptId, String jobId) {}

                @Override
                public void stop(android.content.Context context) {}
            };
        AudioRouteController noopAudio = new AudioRouteController() {
            @Override
            public boolean applyRoute(android.content.Context context, String route) {
                return true;
            }

            @Override
            public void reset(android.content.Context context) {}
        };

        TestableVoicePlugin plugin = new TestableVoicePlugin(fakeBridge, noopService, noopAudio, clock);

        final JSObject[] connRes = new JSObject[1];
        plugin.connect(
            new PluginCall(
                null,
                "ServiceManagerVoice",
                "cb-nc-conn",
                "connect",
                buildConnectPayload("op-nc-1", "att-nc-1", "job-nc-1", FAKE_REAL_JWT)
            ) {
                @Override
                public void resolve(JSObject data) {
                    connRes[0] = data;
                }
            }
        );
        long gen = connRes[0].getLong("readinessGeneration");

        // Legacy gateDurationMs=3000 must NOT clamp displayDeadline to 3000ms (decoupled 5000ms display default)
        JSObject openPayload = buildOpenGatePayload("att-nc-1", gen, 1L);
        openPayload.put("gateDurationMs", 3_000L);
        final JSObject[] gateRes = new JSObject[1];
        plugin.setPlaybackGate(new PluginCall(null, "ServiceManagerVoice", "cb-nc-gate", "setPlaybackGate", openPayload) {
            @Override
            public void resolve(JSObject data) {
                gateRes[0] = data;
            }
        });
        assertEquals(203_000L, gateRes[0].getLong("audioDeadlineMonoMs"));
        assertEquals(205_000L, gateRes[0].getLong("displayDeadlineMonoMs"));

        JSObject confirmPayload = buildOpenGatePayload("att-nc-1", gen, 1L);
        plugin.confirmRenderedFrame(new PluginCall(null, "ServiceManagerVoice", "cb-nc-confirm", "confirmRenderedFrame", confirmPayload) {
            @Override
            public void resolve(JSObject data) {}
        });
        assertFalse(plugin.isVeilOverlayVisible());

        // Non-camera quick pause raises native veil, then resume BEFORE displayDeadline MUST clear it!
        clock.monoMs = 201_000L;
        plugin.handleOnPause();
        assertTrue("Non-camera pause must raise native veil", plugin.isVeilOverlayVisible());

        clock.monoMs = 202_000L; // < 205_000 displayDeadline and !veilRaised
        plugin.handleOnResume();
        assertFalse("Non-camera quick resume before displayDeadline must clear #FF101317 overlay", plugin.isVeilOverlayVisible());
        assertFalse("Call must remain unmuted on quick resume before deadline", callHandle.isMuted());

        // If camera grace window expires (>30s), resume MUST fail-closed (suppress + gate-mute + veil)
        plugin.beginCameraCapture(new PluginCall(null, "ServiceManagerVoice", "cb-nc-cam", "beginCameraCapture", new JSObject()) {
            @Override
            public void resolve(JSObject data) {}
        });
        plugin.eventNames.clear();
        plugin.eventPayloads.clear();
        clock.monoMs += 31_000L;
        plugin.handleOnResume();
        assertTrue("Expired camera grace window must raise native veil on resume", plugin.isVeilOverlayVisible());
        assertTrue("Expired camera grace window must gate-mute on resume", callHandle.isMuted());
        assertTrue("Expired camera grace window must emit readiness_suppressed", plugin.hasVoiceEventType("readiness_suppressed"));
    }

    private static final class RecordingRingbackController implements ServiceManagerVoicePlugin.RingbackToneController {
        int starts = 0;
        int stops = 0;
        boolean playing = false;

        @Override
        public void start() {
            starts++;
            playing = true;
        }

        @Override
        public void stop() {
            stops++;
            playing = false;
        }
    }

    @Test
    public void slice2RingbackStartsOnConnectAndRingingAndStopsOnConnectedEndCancelFailureAndDestroy() throws Exception {
        final TwilioVoiceBridge.CallEventListener[] listenerRef = new TwilioVoiceBridge.CallEventListener[1];
        final RecordingCallHandle callHandle = new RecordingCallHandle();
        TwilioVoiceBridge fakeBridge = (ctx, token, params, listener) -> {
            listenerRef[0] = listener;
            return callHandle;
        };
        ServiceManagerVoicePlugin.CallServiceController noopService =
            new ServiceManagerVoicePlugin.CallServiceController() {
                @Override
                public void start(android.content.Context context, String attemptId, String jobId) {}

                @Override
                public void stop(android.content.Context context) {}
            };
        AudioRouteController noopAudio = new AudioRouteController() {
            @Override
            public boolean applyRoute(android.content.Context context, String route) {
                return true;
            }

            @Override
            public void reset(android.content.Context context) {}
        };
        RecordingRingbackController ringback = new RecordingRingbackController();
        TestableVoicePlugin plugin = new TestableVoicePlugin(fakeBridge, noopService, noopAudio, null, ringback);

        // 1. connect() starts ringback immediately; onRinging() emits voiceEvent("call_ringing"); onConnected() stops ringback
        plugin.connect(new PluginCall(null, "ServiceManagerVoice", "cb-rb-1", "connect", buildConnectPayload("op-rb-1", "att-rb-1", "job-rb-1", FAKE_REAL_JWT)) {
            @Override
            public void resolve(JSObject data) {}
        });
        assertTrue("Ringback must start on connect()", ringback.playing);
        assertTrue(ringback.starts >= 1);

        listenerRef[0].onRinging(callHandle);
        assertTrue("onRinging must emit callRinging named event", plugin.eventNames.contains("callRinging"));
        assertTrue("onRinging must emit voiceEvent call_ringing", plugin.hasVoiceEventType("call_ringing"));
        assertTrue("Ringback remains playing while ringing", ringback.playing);

        listenerRef[0].onConnected(callHandle);
        assertFalse("onConnected must unconditionally stop ringback", ringback.playing);

        // 2. JS stopRingback() stops ringback explicitly
        ringback.start();
        final JSObject[] stopRes = new JSObject[1];
        plugin.stopRingback(new PluginCall(null, "ServiceManagerVoice", "cb-rb-stop", "stopRingback", new JSObject()) {
            @Override
            public void resolve(JSObject data) {
                stopRes[0] = data;
            }
        });
        assertFalse("stopRingback() must stop ringback", ringback.playing);
        assertTrue(Boolean.TRUE.equals(stopRes[0].getBool("stopped")));

        // 3. end() stops ringback
        ringback.start();
        JSObject scope = new JSObject();
        scope.put("tenantId", "tenant-1");
        scope.put("userId", "user-1");
        JSObject endPayload = new JSObject();
        endPayload.put("expectedAccountScope", scope);
        endPayload.put("expectedAttemptId", "att-rb-1");
        plugin.end(new PluginCall(null, "ServiceManagerVoice", "cb-rb-end", "end", endPayload) {
            @Override
            public void resolve(JSObject data) {}
        });
        assertFalse("end() must stop ringback", ringback.playing);

        // 4. cancelAttempt() stops ringback
        plugin.connect(new PluginCall(null, "ServiceManagerVoice", "cb-rb-2", "connect", buildConnectPayload("op-rb-2", "att-rb-2", "job-rb-2", FAKE_REAL_JWT)) {
            @Override
            public void resolve(JSObject data) {}
        });
        assertTrue(ringback.playing);
        JSObject cancelPayload = new JSObject();
        cancelPayload.put("operationKey", "op-rb-2");
        plugin.cancelAttempt(new PluginCall(null, "ServiceManagerVoice", "cb-rb-cancel", "cancelAttempt", cancelPayload) {
            @Override
            public void resolve(JSObject data) {}
        });
        assertFalse("cancelAttempt() must stop ringback", ringback.playing);

        // 5. onConnectFailure() stops ringback
        plugin.connect(new PluginCall(null, "ServiceManagerVoice", "cb-rb-3", "connect", buildConnectPayload("op-rb-3", "att-rb-3", "job-rb-3", FAKE_REAL_JWT)) {
            @Override
            public void resolve(JSObject data) {}
        });
        assertTrue(ringback.playing);
        listenerRef[0].onConnectFailure(callHandle, 31005, "failed");
        assertFalse("onConnectFailure() must stop ringback", ringback.playing);

        // 6. onDisconnected() stops ringback
        plugin.connect(new PluginCall(null, "ServiceManagerVoice", "cb-rb-4", "connect", buildConnectPayload("op-rb-4", "att-rb-4", "job-rb-4", FAKE_REAL_JWT)) {
            @Override
            public void resolve(JSObject data) {}
        });
        assertTrue(ringback.playing);
        listenerRef[0].onDisconnected(callHandle, 0, null);
        assertFalse("onDisconnected() must stop ringback", ringback.playing);

        // 7. handleOnDestroy() unconditionally stops ringback
        plugin.connect(new PluginCall(null, "ServiceManagerVoice", "cb-rb-5", "connect", buildConnectPayload("op-rb-5", "att-rb-5", "job-rb-5", FAKE_REAL_JWT)) {
            @Override
            public void resolve(JSObject data) {}
        });
        assertTrue(ringback.playing);
        plugin.handleOnDestroy();
        assertFalse("handleOnDestroy() must stop ringback", ringback.playing);
    }

    @Test
    public void slice2ConnectDefaultsToSpeakerphoneSupportsPreferredEndpointAndResetsEndpointOnTeardown() throws Exception {
        final RecordingCallHandle callHandle = new RecordingCallHandle();
        final List<String> appliedRoutes = new ArrayList<>();
        TwilioVoiceBridge fakeBridge = (ctx, token, params, listener) -> callHandle;
        ServiceManagerVoicePlugin.CallServiceController noopService =
            new ServiceManagerVoicePlugin.CallServiceController() {
                @Override
                public void start(android.content.Context context, String attemptId, String jobId) {}

                @Override
                public void stop(android.content.Context context) {}
            };
        AudioRouteController fakeAudio = new AudioRouteController() {
            @Override
            public boolean applyRoute(android.content.Context context, String route) {
                appliedRoutes.add(route);
                return true;
            }

            @Override
            public void reset(android.content.Context context) {}
        };
        RecordingRingbackController ringback = new RecordingRingbackController();
        TestableVoicePlugin plugin = new TestableVoicePlugin(fakeBridge, noopService, fakeAudio, null, ringback);

        // Default connect() without preferredEndpoint -> speakerphone
        final JSObject[] conn1 = new JSObject[1];
        plugin.connect(new PluginCall(null, "ServiceManagerVoice", "cb-sp-1", "connect", buildConnectPayload("op-sp-1", "att-sp-1", "job-sp-1", FAKE_REAL_JWT)) {
            @Override
            public void resolve(JSObject data) {
                conn1[0] = data;
            }
        });
        assertEquals("speaker", conn1[0].getString("endpoint"));
        assertEquals(1, appliedRoutes.size());
        assertEquals("speaker", appliedRoutes.get(0));

        // Switch to earpiece during call, then end() -> teardownActiveCallLeg must reset endpoint cleanly back to default
        JSObject scope = new JSObject();
        scope.put("tenantId", "tenant-1");
        scope.put("userId", "user-1");
        JSObject toEarpiece = new JSObject();
        toEarpiece.put("expectedAccountScope", scope);
        toEarpiece.put("expectedAttemptId", "att-sp-1");
        toEarpiece.put("endpoint", "earpiece");
        plugin.requestEndpoint(new PluginCall(null, "ServiceManagerVoice", "cb-sp-ear", "requestEndpoint", toEarpiece) {
            @Override
            public void resolve(JSObject data) {}
        });

        JSObject endPayload = new JSObject();
        endPayload.put("expectedAccountScope", scope);
        endPayload.put("expectedAttemptId", "att-sp-1");
        plugin.end(new PluginCall(null, "ServiceManagerVoice", "cb-sp-end", "end", endPayload) {
            @Override
            public void resolve(JSObject data) {}
        });

        // Next connect with explicit preferredEndpoint="bluetooth" honors override
        JSObject btConnect = buildConnectPayload("op-sp-2", "att-sp-2", "job-sp-2", FAKE_REAL_JWT);
        btConnect.put("preferredEndpoint", "bluetooth");
        final JSObject[] conn2 = new JSObject[1];
        plugin.connect(new PluginCall(null, "ServiceManagerVoice", "cb-sp-2", "connect", btConnect) {
            @Override
            public void resolve(JSObject data) {
                conn2[0] = data;
            }
        });
        assertEquals("bluetooth", conn2[0].getString("endpoint"));
        assertEquals("bluetooth", appliedRoutes.get(appliedRoutes.size() - 1));
    }

    @Test
    public void connectWithLiveKitTransportNeverInvokesTwilioAndRetainsCallServiceAudioRouteGateAndEndCall() throws Exception {
        MutableClock clock = new MutableClock(20_000L, 1_790_000_000_000L);
        final int[] twilioConnectCalls = { 0 };
        final int[] serviceStarts = { 0 };
        final int[] serviceStops = { 0 };
        final String[] startedAttemptJob = new String[2];
        final List<String> appliedRoutes = new ArrayList<>();
        final int[] audioResets = { 0 };

        TwilioVoiceBridge failIfCalledBridge = (ctx, token, params, listener) -> {
            twilioConnectCalls[0]++;
            throw new AssertionError("TwilioVoiceBridge.connect() MUST NEVER be called for LiveKit transport");
        };
        ServiceManagerVoicePlugin.CallServiceController fakeService =
            new ServiceManagerVoicePlugin.CallServiceController() {
                @Override
                public void start(android.content.Context context, String attemptId, String jobId) {
                    serviceStarts[0]++;
                    startedAttemptJob[0] = attemptId;
                    startedAttemptJob[1] = jobId;
                }

                @Override
                public void stop(android.content.Context context) {
                    serviceStops[0]++;
                }
            };
        AudioRouteController fakeAudio = new AudioRouteController() {
            @Override
            public boolean applyRoute(android.content.Context context, String route) {
                appliedRoutes.add(route);
                return true;
            }

            @Override
            public void reset(android.content.Context context) {
                audioResets[0]++;
            }
        };

        TestableVoicePlugin plugin = new TestableVoicePlugin(failIfCalledBridge, fakeService, fakeAudio, clock);

        JSObject payload = buildConnectPayload("op-lk-1", "att-lk-1", "job-lk-1", FAKE_REAL_JWT);
        JSObject lkGrant = payload.getJSObject("grant");
        lkGrant.put("transport", "livekit");
        lkGrant.put("url", "wss://lk-staging.factorylm.com");
        lkGrant.put("roomName", "osm_att-lk-1");
        payload.put("grant", lkGrant);

        final JSObject[] connRes = new JSObject[1];
        final String[] connErr = new String[2];
        plugin.connect(
            new PluginCall(null, "ServiceManagerVoice", "cb-lk-conn", "connect", payload) {
                @Override
                public void resolve(JSObject data) {
                    connRes[0] = data;
                }

                @Override
                public void reject(String msg, String code, Exception ex, JSObject data) {
                    connErr[0] = msg;
                    connErr[1] = code;
                }
            }
        );

        org.junit.Assert.assertNull("LiveKit connect must not reject (got: " + connErr[1] + ")", connErr[1]);
        assertNotNull("LiveKit connect must resolve", connRes[0]);
        assertEquals("connected", connRes[0].getString("state"));
        assertEquals("livekit", connRes[0].getString("transport"));
        assertEquals("TwilioVoiceBridge.connect() must have 0 invocations", 0, twilioConnectCalls[0]);
        assertEquals("ServiceManagerCallService FGS must start once", 1, serviceStarts[0]);
        assertEquals("att-lk-1", startedAttemptJob[0]);
        assertEquals("job-lk-1", startedAttemptJob[1]);
        assertTrue(plugin.hasVoiceEventType("call_connecting"));
        assertTrue(plugin.hasVoiceEventType("call_connected"));

        // Verify playback gate stays CLOSED and veil RAISED until sheet_ack opens it
        JSObject scope = new JSObject();
        scope.put("tenantId", "tenant-1");
        scope.put("userId", "user-1");
        JSObject curPayload = new JSObject();
        curPayload.put("expectedAccountScope", scope);
        final JSObject[] curRes = new JSObject[1];
        plugin.currentCall(new PluginCall(null, "ServiceManagerVoice", "cb-lk-cur", "currentCall", curPayload) {
            @Override
            public void resolve(JSObject data) {
                curRes[0] = data;
            }
        });
        assertEquals("closed", curRes[0].getJSObject("call").getString("playbackGate"));
        assertTrue("Veil must remain raised until sheet_ack + confirmRenderedFrame", curRes[0].getBool("veilRaised"));
        assertEquals("livekit", curRes[0].getJSObject("call").getString("transport"));

        // requestEndpoint routes hardware audio (speaker + bluetooth)
        JSObject epPayload = new JSObject();
        epPayload.put("expectedAccountScope", scope);
        epPayload.put("expectedAttemptId", "att-lk-1");
        epPayload.put("endpoint", "speaker");
        final JSObject[] epRes = new JSObject[1];
        plugin.requestEndpoint(new PluginCall(null, "ServiceManagerVoice", "cb-lk-ep", "requestEndpoint", epPayload) {
            @Override
            public void resolve(JSObject data) {
                epRes[0] = data;
            }
        });
        assertEquals("speaker", epRes[0].getString("endpoint"));
        assertEquals(2, appliedRoutes.size());
        assertEquals("speaker", appliedRoutes.get(0));
        assertEquals("speaker", appliedRoutes.get(1));

        // setMuted works cleanly without touching Twilio
        JSObject mutePayload = new JSObject();
        mutePayload.put("expectedAccountScope", scope);
        mutePayload.put("expectedAttemptId", "att-lk-1");
        mutePayload.put("muted", true);
        final JSObject[] muteRes = new JSObject[1];
        plugin.setMuted(new PluginCall(null, "ServiceManagerVoice", "cb-lk-mute", "setMuted", mutePayload) {
            @Override
            public void resolve(JSObject data) {
                muteRes[0] = data;
            }
        });
        assertTrue("LiveKit mute must resolve true", muteRes[0].getBool("muted"));

        // setPlaybackGate opens gate cleanly on monotonic clock
        long readinessGen = connRes[0].getLong("readinessGeneration");
        JSObject openGate = buildOpenGatePayload("att-lk-1", readinessGen, 1L);
        openGate.put("gateDurationMs", 3000L);
        final JSObject[] gateRes = new JSObject[1];
        plugin.setPlaybackGate(new PluginCall(null, "ServiceManagerVoice", "cb-lk-gate", "setPlaybackGate", openGate) {
            @Override
            public void resolve(JSObject data) {
                gateRes[0] = data;
            }
        });
        assertEquals("open", gateRes[0].getString("playbackGate"));

        // endCall() stops FGS, resets audio route, clears active call, still 0 Twilio invocations
        JSObject endPayload = new JSObject();
        endPayload.put("expectedAccountScope", scope);
        endPayload.put("expectedAttemptId", "att-lk-1");
        final JSObject[] endRes = new JSObject[1];
        plugin.endCall(new PluginCall(null, "ServiceManagerVoice", "cb-lk-end", "endCall", endPayload) {
            @Override
            public void resolve(JSObject data) {
                endRes[0] = data;
            }
        });
        assertNotNull("endCall must resolve", endRes[0]);
        assertTrue(endRes[0].getBool("ended"));
        assertEquals(1, serviceStops[0]);
        assertEquals(1, audioResets[0]);
        assertEquals("TwilioVoiceBridge.connect() must remain 0 after endCall", 0, twilioConnectCalls[0]);
    }

    @Test
    public void connectWithOfflineSyntheticLiveKitGrantRespectsStagingDebugVsRelease() {
        final int[] twilioConnectCalls = { 0 };
        final int[] serviceStarts = { 0 };
        final int[] serviceStops = { 0 };
        TwilioVoiceBridge failBridge = (ctx, token, params, listener) -> {
            twilioConnectCalls[0]++;
            throw new AssertionError("Twilio must never be called for LiveKit grant");
        };
        ServiceManagerVoicePlugin.CallServiceController fakeService =
            new ServiceManagerVoicePlugin.CallServiceController() {
                @Override
                public void start(android.content.Context context, String attemptId, String jobId) {
                    serviceStarts[0]++;
                }

                @Override
                public void stop(android.content.Context context) {
                    serviceStops[0]++;
                }
            };

        // 1. Release build (allowOfflineLiveKitSyntheticGrant == false) rejects mira_lk_grant_v1.*
        ServiceManagerVoicePlugin releasePlugin = new ServiceManagerVoicePlugin(failBridge, fakeService) {
            @Override
            boolean allowOfflineLiveKitSyntheticGrant() {
                return false;
            }

            @Override
            protected void notifyListeners(String eventName, JSObject data) {}
        };
        JSObject releasePayload = buildConnectPayload("op-lk-rel", "att-lk-rel", "job-lk-rel", "mira_lk_grant_v1.offline_stub");
        JSObject relGrant = releasePayload.getJSObject("grant");
        relGrant.put("transport", "livekit");
        releasePayload.put("grant", relGrant);
        final String[] relErr = new String[2];
        releasePlugin.connect(
            new PluginCall(null, "ServiceManagerVoice", "cb-lk-rel", "connect", releasePayload) {
                @Override
                public void reject(String msg, String code, Exception ex, JSObject data) {
                    relErr[0] = msg;
                    relErr[1] = code;
                }
            }
        );
        assertEquals("OFFLINE_SYNTHETIC_GRANT", relErr[1]);
        assertEquals(0, serviceStarts[0]);
        assertEquals(0, twilioConnectCalls[0]);

        // 2. StagingDebug build (allowOfflineLiveKitSyntheticGrant == true) accepts mira_lk_grant_v1.*
        ServiceManagerVoicePlugin stagingPlugin = new ServiceManagerVoicePlugin(failBridge, fakeService) {
            @Override
            boolean allowOfflineLiveKitSyntheticGrant() {
                return true;
            }

            @Override
            protected void notifyListeners(String eventName, JSObject data) {}
        };
        JSObject stagingPayload = buildConnectPayload("op-lk-stg", "att-lk-stg", "job-lk-stg", "mira_lk_grant_v1.offline_stub");
        JSObject stgGrant = stagingPayload.getJSObject("grant");
        stgGrant.put("transport", "livekit");
        stagingPayload.put("grant", stgGrant);
        final JSObject[] stgRes = new JSObject[1];
        stagingPlugin.connect(
            new PluginCall(null, "ServiceManagerVoice", "cb-lk-stg", "connect", stagingPayload) {
                @Override
                public void resolve(JSObject data) {
                    stgRes[0] = data;
                }
            }
        );
        assertNotNull("stagingDebug must accept mira_lk_grant_v1.* LiveKit grant", stgRes[0]);
        assertEquals("connected", stgRes[0].getString("state"));
        assertEquals(1, serviceStarts[0]);
        assertEquals(0, twilioConnectCalls[0]);

        // cancelAttempt cleanly stops FGS without touching Twilio
        JSObject cancelPayload = new JSObject();
        cancelPayload.put("operationKey", "op-lk-stg");
        stagingPlugin.cancelAttempt(new PluginCall(null, "ServiceManagerVoice", "cb-lk-cancel", "cancelAttempt", cancelPayload) {
            @Override
            public void resolve(JSObject data) {}
        });
        assertEquals(1, serviceStops[0]);
        assertEquals(0, twilioConnectCalls[0]);
    }
}
