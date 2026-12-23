package com.factorylm.mira;

import android.Manifest;
import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.media.AudioManager;
import android.media.ToneGenerator;
import android.os.Build;
import android.os.SystemClock;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.WebView;
import android.widget.FrameLayout;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.util.HashMap;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import org.json.JSONArray;

/**
 * Capacitor 8 Android native plugin for One-Touch Service Manager
 * (ADR-0041 & Spec §2.1).
 *
 * Pure Java implementation (matches BuildConfigPlugin.java and MainActivity.java;
 * compiles into classes.dex without requiring Kotlin Gradle plugins).
 *
 * Packages Twilio Voice Android SDK (6.x) behind {@link TwilioVoiceBridge},
 * guards $0 offline synthetic grants ({@code mira_grant_v1.*}) with
 * {@code OFFLINE_SYNTHETIC_GRANT} so zero external VoIP calls are placed in
 * offline staging mode, manages {@link ServiceManagerCallService} microphone
 * foreground lifecycle, switches hardware audio routes via
 * {@link AudioRouteController}, and anchors playback gates strictly on
 * {@link SystemClock#elapsedRealtime()}.
 */
@CapacitorPlugin(
    name = "ServiceManagerVoice",
    permissions = {
        @Permission(alias = "microphone", strings = { Manifest.permission.RECORD_AUDIO })
    }
)
public class ServiceManagerVoicePlugin extends Plugin {

    private static final int PROTOCOL_VERSION = 1;
    private static final String PREFS_NAME = "flm_osm_native_guard_v1";
    private static final String KEY_ACCOUNT_GENERATION = "account_generation";
    private static final String PERM_MICROPHONE = "microphone";
    static final String TRANSPORT_TWILIO = "twilio";
    static final String TRANSPORT_LIVEKIT = "livekit";
    static final String OFFLINE_GRANT_PREFIX = "mira_grant_v1.";
    static final String OFFLINE_LIVEKIT_GRANT_PREFIX = "mira_lk_grant_v1.";
    static final String OFFLINE_GRANT_ERROR_MESSAGE =
        "Offline $0 staging mode: Twilio VoIP SDK is packaged and ready, awaiting live Twilio grant.";
    static final String OFFLINE_LIVEKIT_GRANT_ERROR_MESSAGE =
        "Offline $0 staging mode: synthetic LiveKit grant is not permitted in release builds.";
    static final long DEFAULT_AUDIO_GATE_DURATION_MS = 3_000L;
    static final long DEFAULT_DISPLAY_GATE_DURATION_MS = 5_000L;
    static final long DEFAULT_CAMERA_CAPTURE_GRACE_MS = 30_000L;
    static final long MIN_CAMERA_CAPTURE_GRACE_MS = 5_000L;
    static final long MAX_CAMERA_CAPTURE_GRACE_MS = 60_000L;

    private static volatile boolean sNativeVeilVisible = false;

    interface CallServiceController {
        void start(Context context, String attemptId, String jobId);
        void stop(Context context);
    }

    interface Clock {
        long elapsedRealtime();
        long currentTimeMillis();
    }

    private static final Clock SYSTEM_CLOCK = new Clock() {
        @Override
        public long elapsedRealtime() {
            return SystemClock.elapsedRealtime();
        }

        @Override
        public long currentTimeMillis() {
            return System.currentTimeMillis();
        }
    };

    private static final CallServiceController DEFAULT_CALL_SERVICE_CONTROLLER = new CallServiceController() {
        @Override
        public void start(Context context, String attemptId, String jobId) {
            ServiceManagerCallService.start(context, attemptId, jobId);
        }

        @Override
        public void stop(Context context) {
            ServiceManagerCallService.stop(context);
        }
    };

    interface RingbackToneController {
        void start();
        void stop();
    }

    static final class AndroidRingbackToneController implements RingbackToneController {
        private static final int RINGBACK_VOLUME = 35;
        private ToneGenerator toneGenerator = null;

        @Override
        public synchronized void start() {
            if (toneGenerator != null) {
                return;
            }
            try {
                ToneGenerator tg = new ToneGenerator(AudioManager.STREAM_VOICE_CALL, RINGBACK_VOLUME);
                tg.startTone(ToneGenerator.TONE_SUP_RINGTONE);
                toneGenerator = tg;
            } catch (Throwable ignored) {
                // Safe no-op on headless JVM or device audio edge cases
                toneGenerator = null;
            }
        }

        @Override
        public synchronized void stop() {
            ToneGenerator tg = toneGenerator;
            toneGenerator = null;
            if (tg != null) {
                try {
                    tg.stopTone();
                } catch (Throwable ignored) {
                    // Best-effort tone stop
                }
                try {
                    tg.release();
                } catch (Throwable ignored) {
                    // Best-effort release
                }
            }
        }
    }

    private final TwilioVoiceBridge voiceBridge;
    private final CallServiceController callServiceController;
    private final AudioRouteController audioRouteController;
    private final Clock clock;
    private final RingbackToneController ringbackToneController;

    public ServiceManagerVoicePlugin() {
        this(
            new RealTwilioVoiceBridge(),
            DEFAULT_CALL_SERVICE_CONTROLLER,
            new AndroidAudioRouteController(),
            SYSTEM_CLOCK,
            new AndroidRingbackToneController()
        );
    }

    ServiceManagerVoicePlugin(TwilioVoiceBridge voiceBridge, CallServiceController callServiceController) {
        this(
            voiceBridge,
            callServiceController,
            new AndroidAudioRouteController(),
            SYSTEM_CLOCK,
            new AndroidRingbackToneController()
        );
    }

    ServiceManagerVoicePlugin(
        TwilioVoiceBridge voiceBridge,
        CallServiceController callServiceController,
        AudioRouteController audioRouteController,
        Clock clock
    ) {
        this(
            voiceBridge,
            callServiceController,
            audioRouteController,
            clock,
            new AndroidRingbackToneController()
        );
    }

    ServiceManagerVoicePlugin(
        TwilioVoiceBridge voiceBridge,
        CallServiceController callServiceController,
        AudioRouteController audioRouteController,
        Clock clock,
        RingbackToneController ringbackToneController
    ) {
        this.voiceBridge = voiceBridge != null ? voiceBridge : new RealTwilioVoiceBridge();
        this.callServiceController = callServiceController != null
            ? callServiceController
            : DEFAULT_CALL_SERVICE_CONTROLLER;
        this.audioRouteController = audioRouteController != null
            ? audioRouteController
            : new AndroidAudioRouteController();
        this.clock = clock != null ? clock : SYSTEM_CLOCK;
        this.ringbackToneController = ringbackToneController != null
            ? ringbackToneController
            : new AndroidRingbackToneController();
    }

    private final AtomicLong accountGeneration = new AtomicLong(1L);
    private final AtomicLong readinessGeneration = new AtomicLong(1L);
    private final AtomicLong nativeSeq = new AtomicLong(0L);
    private final AtomicLong lastRenewalSeq = new AtomicLong(0L);
    private final AtomicInteger webViewInstanceCounter = new AtomicInteger(1);

    private final Set<String> canceledOperationKeys = ConcurrentHashMap.newKeySet();
    private final Set<String> consumedConnectOperationKeys = ConcurrentHashMap.newKeySet();
    private final ConcurrentHashMap<String, Long> siteWatermarks = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, Long> assetWatermarks = new ConcurrentHashMap<>();

    private volatile String activeTenantId = null;
    private volatile String activeUserId = null;
    private volatile String activeAttemptId = null;
    private volatile String activeOperationKey = null;
    private volatile String activeJobId = null;
    private volatile String activeTransport = TRANSPORT_TWILIO;
    private volatile String activeCallState = "idle";
    private volatile TwilioVoiceBridge.CallHandle activeCallHandle = null;
    private volatile boolean playbackGateOpen = false;
    private volatile boolean playbackGateMuted = false;
    private volatile boolean veilRaised = true;
    private volatile String veilReason = "initial_restoring";
    private volatile boolean gateRequiresBoundaryProof = true;
    private volatile long audioDeadlineMonoMs = 0L;
    private volatile long displayDeadlineMonoMs = 0L;
    private volatile boolean muted = false;
    private volatile String endpoint = AudioRouteController.ROUTE_SPEAKER;
    private volatile boolean nativeVeilVisible = false;
    private volatile boolean cameraCaptureActive = false;
    private volatile long cameraCaptureGraceUntilMonoMs = 0L;

    // Monotonic incident watermarks
    private volatile long hwmJobRevision = 0L;
    private volatile long hwmSafetyVersion = 0L;
    private volatile long hwmExternalLatchVersion = 0L;
    private volatile long hwmCorrectionFenceVersion = 0L;
    private volatile long hwmLeaseEpoch = 0L;
    private volatile long hwmAssetEpoch = 0L;
    private volatile long hwmFactEpoch = 0L;

    // Native opaque procedural veil view outside WebView renderer
    private View nativeVeilOverlay = null;

    public static boolean isNativeVeilVisible() {
        return sNativeVeilVisible;
    }

    static void setNativeVeilVisibleForTest(boolean visible) {
        sNativeVeilVisible = visible;
    }

    boolean isVeilOverlayVisible() {
        return nativeVeilVisible;
    }

    protected void onNativeVeilOverlayVisibilityChanged(boolean visible) {
        // Overridable hook for deterministic JUnit 4 verification without an Android DecorView.
    }

    private boolean isCameraCaptureGraceActive(long nowMonoMs) {
        return cameraCaptureActive && nowMonoMs < cameraCaptureGraceUntilMonoMs;
    }

    private Context safeContext() {
        return getBridge() != null ? getContext() : null;
    }

    private android.app.Activity safeActivity() {
        return getBridge() != null ? getActivity() : null;
    }

    @Override
    public void load() {
        super.load();
        Context ctx = safeContext();
        if (ctx != null) {
            SharedPreferences prefs = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            accountGeneration.set(prefs.getLong(KEY_ACCOUNT_GENERATION, 1L));
        }
    }

    static boolean isTwilioVoiceSdkAvailable() {
        try {
            Class.forName("com.twilio.voice.Voice");
            return true;
        } catch (Throwable ignored) {
            return false;
        }
    }

    static boolean isCoreTelecomAvailable() {
        try {
            Class.forName("androidx.core.telecom.CallsManager");
            return true;
        } catch (Throwable ignored) {
            return false;
        }
    }

    /**
     * Strictly true ONLY for stagingDebug APKs; always false for production and release builds.
     */
    static boolean isLocalFixtureAllowed() {
        return BuildConfig.DEBUG && "staging".equals(BuildConfig.FLAVOR);
    }

    static String scopeKey(String tenantId, String id) {
        String t = tenantId == null ? "" : tenantId;
        String i = id == null ? "" : id;
        return t.length() + ":" + t + "|" + i.length() + ":" + i;
    }

    private boolean matchesAccount(JSObject expectedScope) {
        if (expectedScope == null) return false;
        String tenantId = expectedScope.getString("tenantId");
        String userId = expectedScope.getString("userId");
        if (tenantId == null || userId == null) return false;
        return tenantId.equals(activeTenantId) && userId.equals(activeUserId);
    }

    private void showNativeVeilOverlay(boolean visible) {
        boolean effectiveVisible = visible && activeAttemptId != null;
        nativeVeilVisible = effectiveVisible;
        sNativeVeilVisible = effectiveVisible;
        onNativeVeilOverlayVisibilityChanged(effectiveVisible);
        android.app.Activity activity = safeActivity();
        if (activity == null) return;
        activity.runOnUiThread(() -> {
            android.app.Activity currentActivity = safeActivity();
            if (currentActivity == null || currentActivity.getWindow() == null) return;
            if (visible) {
                currentActivity.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
                if (activeAttemptId != null) {
                    ViewGroup decor = (ViewGroup) currentActivity.getWindow().getDecorView();
                    if (nativeVeilOverlay == null) {
                        View overlay = new View(currentActivity);
                        overlay.setBackgroundColor(Color.parseColor("#FF101317"));
                        overlay.setClickable(false);
                        overlay.setFocusable(false);
                        overlay.setContentDescription("Procedural guidance concealed");
                        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT,
                            ViewGroup.LayoutParams.MATCH_PARENT
                        );
                        overlay.setLayoutParams(lp);
                        nativeVeilOverlay = overlay;
                    }
                    if (nativeVeilOverlay.getParent() == null) {
                        decor.addView(nativeVeilOverlay);
                    }
                    nativeVeilOverlay.setVisibility(View.VISIBLE);
                }
            } else {
                currentActivity.getWindow().clearFlags(WindowManager.LayoutParams.FLAG_SECURE);
                if (nativeVeilOverlay != null) {
                    nativeVeilOverlay.setVisibility(View.GONE);
                    if (nativeVeilOverlay.getParent() instanceof ViewGroup) {
                        ((ViewGroup) nativeVeilOverlay.getParent()).removeView(nativeVeilOverlay);
                    }
                }
            }
        });
    }

    private long engageVeilAndSuppress(String reason, JSObject watermarks) {
        long nextGen = readinessGeneration.incrementAndGet();
        advanceWatermarks(watermarks);
        playbackGateOpen = false;
        veilRaised = true;
        veilReason = reason;
        gateRequiresBoundaryProof = true;
        showNativeVeilOverlay(true);
        JSObject detail = new JSObject();
        detail.put("reason", reason);
        emitVoiceEvent("readiness_suppressed", detail);
        return nextGen;
    }

    private void advanceWatermarks(JSObject w) {
        if (w == null) return;
        if (w.has("jobRevision")) hwmJobRevision = Math.max(hwmJobRevision, w.optLong("jobRevision", 0L));
        if (w.has("safetyVersion")) hwmSafetyVersion = Math.max(hwmSafetyVersion, w.optLong("safetyVersion", 0L));
        if (w.has("externalLatchVersion")) {
            hwmExternalLatchVersion = Math.max(hwmExternalLatchVersion, w.optLong("externalLatchVersion", 0L));
        }
        if (w.has("correctionFenceVersion")) {
            hwmCorrectionFenceVersion = Math.max(hwmCorrectionFenceVersion, w.optLong("correctionFenceVersion", 0L));
        }
        if (w.has("leaseEpoch")) hwmLeaseEpoch = Math.max(hwmLeaseEpoch, w.optLong("leaseEpoch", 0L));
        if (w.has("assetEpoch")) hwmAssetEpoch = Math.max(hwmAssetEpoch, w.optLong("assetEpoch", 0L));
        if (w.has("factEpoch")) hwmFactEpoch = Math.max(hwmFactEpoch, w.optLong("factEpoch", 0L));

        String tenantId = w.getString("tenantId");
        String siteId = w.getString("siteId");
        String assetId = w.getString("assetId");
        if (tenantId != null && siteId != null && w.has("siteHoldVersion")) {
            long sv = w.optLong("siteHoldVersion", 0L);
            siteWatermarks.merge(scopeKey(tenantId, siteId), sv, Math::max);
        }
        if (tenantId != null && assetId != null && w.has("assetHoldVersion")) {
            long av = w.optLong("assetHoldVersion", 0L);
            assetWatermarks.merge(scopeKey(tenantId, assetId), av, Math::max);
        }
    }

    private void emitVoiceEvent(String type, JSObject detail) {
        JSObject payload = new JSObject();
        payload.put("nativeSeq", nativeSeq.incrementAndGet());
        payload.put("attemptId", activeAttemptId);
        payload.put("readinessGeneration", readinessGeneration.get());
        payload.put("type", type);
        if (detail != null) {
            payload.put("detail", detail);
        }
        notifyListeners("voiceEvent", payload);
    }

    private void emitLifecycleEvent(String namedEvent, String voiceEventType, String attemptId, JSObject detail) {
        JSObject namedPayload = new JSObject();
        namedPayload.put("attemptId", attemptId);
        namedPayload.put("readinessGeneration", readinessGeneration.get());
        if (detail != null) {
            namedPayload.put("detail", detail);
        }
        notifyListeners(namedEvent, namedPayload);

        JSObject payload = new JSObject();
        payload.put("nativeSeq", nativeSeq.incrementAndGet());
        payload.put("attemptId", attemptId);
        payload.put("readinessGeneration", readinessGeneration.get());
        payload.put("type", voiceEventType);
        if (detail != null) {
            payload.put("detail", detail);
        }
        notifyListeners("voiceEvent", payload);
    }

    private void applyEffectiveMute() {
        if (TRANSPORT_LIVEKIT.equals(activeTransport)) {
            return;
        }
        TwilioVoiceBridge.CallHandle handle = activeCallHandle;
        if (handle != null) {
            handle.mute(muted || playbackGateMuted);
        }
    }

    private void engageGateMute() {
        playbackGateOpen = false;
        playbackGateMuted = true;
        applyEffectiveMute();
    }

    static final long EPOCH_THRESHOLD_MS = 1_000_000_000_000L;

    /**
     * Capacitor Android's {@code PluginCall.getLong(name, defaultValue)} only checks
     * {@code value instanceof Long}, whereas {@code org.json.JSONObject} parses small JS
     * integers (e.g. {@code 1}, {@code 3500}) as {@code java.lang.Integer}. Read any JSON
     * {@link Number} safely via {@code opt(key)}.
     */
    static long getLongParam(PluginCall call, String key, long defaultValue) {
        if (call == null || key == null) return defaultValue;
        JSObject data = call.getData();
        if (data == null) return defaultValue;
        Object raw = data.opt(key);
        if (raw instanceof Number) {
            return ((Number) raw).longValue();
        }
        return defaultValue;
    }

    /**
     * Resolves a playback gate deadline strictly onto the monotonic clock
     * ({@code clock.elapsedRealtime()}), immune to NTP / wall-clock jumps:
     * 1. Explicit {@code gateDurationMs} -> {@code nowMonoMs + gateDurationMs}
     * 2. Fallback {@code gateUntilEpochMs} -> {@code nowMonoMs + (gateUntilEpochMs - nowWallMs)}
     * 3. Legacy {@code audioDeadlineMonoMs} / {@code displayDeadlineMonoMs} (converting epoch ms if > 1e12)
     *
     * Returns {@code -1L} when missing or already expired.
     */
    long resolveAudioDeadlineMs(PluginCall call, long nowMonoMs, long nowWallMs) {
        JSObject data = call.getData();
        if (data != null && data.has("audioGateDurationMs")) {
            long durationMs = getLongParam(call, "audioGateDurationMs", -1L);
            return durationMs > 0L ? nowMonoMs + durationMs : -1L;
        }
        return resolveMonotonicDeadlineMs(call, nowMonoMs, nowWallMs, "audioDeadlineMonoMs");
    }

    long resolveDisplayDeadlineMs(PluginCall call, long nowMonoMs, long nowWallMs) {
        JSObject data = call.getData();
        if (data != null && data.has("displayGateDurationMs")) {
            long durationMs = getLongParam(call, "displayGateDurationMs", -1L);
            return durationMs > 0L ? nowMonoMs + durationMs : -1L;
        }
        if (data != null && data.has("displayDeadlineMonoMs")) {
            long raw = getLongParam(call, "displayDeadlineMonoMs", 0L);
            if (raw > EPOCH_THRESHOLD_MS) {
                long durationMs = raw - nowWallMs;
                return durationMs > 0L ? nowMonoMs + durationMs : -1L;
            }
            if (raw > nowMonoMs) {
                return raw;
            }
            return -1L;
        }
        if (data != null && data.has("gateDurationMs")) {
            long durationMs = getLongParam(call, "gateDurationMs", -1L);
            return durationMs > 0L ? nowMonoMs + Math.max(durationMs, DEFAULT_DISPLAY_GATE_DURATION_MS) : -1L;
        }
        if (data != null && data.has("audioGateDurationMs")) {
            long durationMs = getLongParam(call, "audioGateDurationMs", -1L);
            return durationMs > 0L ? nowMonoMs + Math.max(durationMs, DEFAULT_DISPLAY_GATE_DURATION_MS) : -1L;
        }
        return resolveMonotonicDeadlineMs(call, nowMonoMs, nowWallMs, "displayDeadlineMonoMs");
    }

    long resolveMonotonicDeadlineMs(PluginCall call, long nowMonoMs, long nowWallMs, String legacyField) {
        JSObject data = call.getData();
        if (data != null && data.has("gateDurationMs")) {
            long durationMs = getLongParam(call, "gateDurationMs", -1L);
            return durationMs > 0L ? nowMonoMs + durationMs : -1L;
        }
        if (data != null && data.has("gateUntilEpochMs")) {
            long gateUntilEpochMs = getLongParam(call, "gateUntilEpochMs", 0L);
            long durationMs = gateUntilEpochMs - nowWallMs;
            return durationMs > 0L ? nowMonoMs + durationMs : -1L;
        }
        long raw = getLongParam(call, legacyField, 0L);
        if (raw <= 0L) {
            return -1L;
        }
        if (raw > EPOCH_THRESHOLD_MS) {
            long durationMs = raw - nowWallMs;
            return durationMs > 0L ? nowMonoMs + durationMs : -1L;
        }
        return raw > nowMonoMs ? raw : -1L;
    }

    private void teardownActiveCallLeg() {
        boolean isLiveKit = TRANSPORT_LIVEKIT.equals(activeTransport);
        TwilioVoiceBridge.CallHandle handle = activeCallHandle;
        activeCallHandle = null;
        activeAttemptId = null;
        activeOperationKey = null;
        activeJobId = null;
        activeTransport = TRANSPORT_TWILIO;
        activeCallState = "idle";
        muted = false;
        playbackGateMuted = false;
        endpoint = AudioRouteController.ROUTE_SPEAKER;
        cameraCaptureActive = false;
        cameraCaptureGraceUntilMonoMs = 0L;
        ringbackToneController.stop();
        if (!isLiveKit && handle != null) {
            try {
                handle.disconnect();
            } catch (RuntimeException ignored) {
                // Best-effort disconnect on teardown
            }
        }
        callServiceController.stop(safeContext());
        audioRouteController.reset(safeContext());
    }

    /**
     * Capacitor Android's 2-arg PluginCall.reject(String msg, String code) takes the
     * human message FIRST and the machine error code SECOND. Route every rejection
     * through this helper so argument order is guaranteed.
     */
    static void rejectWithCode(PluginCall call, String code, String message) {
        call.reject(message, code);
    }

    /**
     * Maps Capacitor PermissionState to JS string.
     * On Android 16+, tapping "Don't allow" once yields PROMPT_WITH_RATIONALE;
     * both PROMPT_WITH_RATIONALE and any non-GRANTED post-request result MUST map
     * to "denied" so call admission halts and shows Retry Microphone Permission.
     */
    static String mapPermissionState(PermissionState state, boolean afterExplicitRequest) {
        if (state == PermissionState.GRANTED) return "granted";
        if (state == PermissionState.DENIED) return "denied";
        if (state == PermissionState.PROMPT_WITH_RATIONALE) return "denied";
        return afterExplicitRequest ? "denied" : "prompt";
    }

    @PluginMethod
    public void checkMicrophonePermission(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("state", mapPermissionState(getPermissionState(PERM_MICROPHONE), false));
        call.resolve(ret);
    }

    @PluginMethod
    public void requestMicrophonePermission(PluginCall call) {
        PermissionState current = getPermissionState(PERM_MICROPHONE);
        if (current == PermissionState.GRANTED) {
            JSObject ret = new JSObject();
            ret.put("state", "granted");
            call.resolve(ret);
            return;
        }
        requestPermissionForAlias(PERM_MICROPHONE, call, "microphonePermissionCallback");
    }

    @PermissionCallback
    private void microphonePermissionCallback(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("state", mapPermissionState(getPermissionState(PERM_MICROPHONE), true));
        call.resolve(ret);
    }

    @PluginMethod
    public void capabilities(PluginCall call) {
        boolean twilioAvailable = isTwilioVoiceSdkAvailable();
        boolean coreTelecomAvailable = isCoreTelecomAvailable();
        JSObject ret = new JSObject();
        ret.put("protocolVersion", PROTOCOL_VERSION);
        ret.put("nativeFingerprint", "android-osm-java-v1");
        ret.put("minSafeVoiceApkVersion", BuildConfig.VERSION_CODE);
        ret.put("currentApkVersion", BuildConfig.VERSION_CODE);
        ret.put("integratedVoiceSupported", twilioAvailable);
        ret.put("twilioSdkAvailable", twilioAvailable);
        ret.put("voiceSdkPackaged", twilioAvailable);
        ret.put("coreTelecomAvailable", coreTelecomAvailable);
        ret.put("coreTelecomSupported", coreTelecomAvailable);
        ret.put("secureQueueSupported", true);
        ret.put("playbackGateSupported", true);
        ret.put("nativeDisplayInterlockSupported", true);
        ret.put("endpointRoutingSupported", true);
        ret.put("offlineLaunchGuardSupported", true);
        ret.put("localFixtureAllowed", isLocalFixtureAllowed());
        call.resolve(ret);
    }

    @PluginMethod
    public void currentAccountGeneration(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("accountGeneration", accountGeneration.get());
        call.resolve(ret);
    }

    @PluginMethod
    public void currentCall(PluginCall call) {
        JSObject expectedScope = call.getObject("expectedAccountScope");
        if (activeAttemptId != null && !matchesAccount(expectedScope)) {
            rejectWithCode(call, "FOREIGN_ACCOUNT_DENIED", "Foreign account denied");
            return;
        }
        long now = clock.elapsedRealtime();
        if ((playbackGateOpen && now >= audioDeadlineMonoMs) || (!veilRaised && now >= displayDeadlineMonoMs)) {
            engageGateMute();
            engageVeilAndSuppress("deadline_expired", null);
        }
        JSObject ret = new JSObject();
        ret.put("accountGeneration", accountGeneration.get());
        ret.put("readinessGeneration", readinessGeneration.get());
        ret.put("veilRaised", veilRaised);
        if (activeAttemptId == null) {
            ret.put("call", JSObject.NULL);
        } else {
            JSObject callObj = new JSObject();
            callObj.put("operationKey", activeOperationKey);
            callObj.put("attemptId", activeAttemptId);
            callObj.put("transport", activeTransport);
            callObj.put("state", activeCallState);
            callObj.put("muted", TRANSPORT_LIVEKIT.equals(activeTransport) ? muted : (muted || playbackGateMuted));
            callObj.put("endpoint", endpoint);
            callObj.put("readinessGeneration", readinessGeneration.get());
            callObj.put("playbackGate", playbackGateOpen ? "open" : "closed");
            callObj.put("veilRaised", veilRaised);
            callObj.put("audioDeadlineMonoMs", audioDeadlineMonoMs);
            callObj.put("displayDeadlineMonoMs", displayDeadlineMonoMs);
            ret.put("call", callObj);
        }
        call.resolve(ret);
    }

    static boolean isOfflineSyntheticGrant(String token) {
        return token != null && token.startsWith(OFFLINE_GRANT_PREFIX);
    }

    static boolean isOfflineLiveKitSyntheticGrant(String token) {
        return token != null && token.startsWith(OFFLINE_LIVEKIT_GRANT_PREFIX);
    }

    static boolean isValidJwtFormat(String token) {
        if (token == null || !token.startsWith("eyJ")) {
            return false;
        }
        String[] parts = token.split("\\.");
        return parts.length == 3 && !parts[0].isEmpty() && !parts[1].isEmpty() && !parts[2].isEmpty();
    }

    static boolean isRealTwilioJwt(String token) {
        return isValidJwtFormat(token);
    }

    static String extractGrantTransport(PluginCall call) {
        if (call == null) {
            return TRANSPORT_TWILIO;
        }
        JSObject grant = call.getObject("grant");
        String transport = grant != null
            ? grant.getString("transport", TRANSPORT_TWILIO)
            : call.getString("transport", TRANSPORT_TWILIO);
        if (transport == null || transport.trim().isEmpty()) {
            return TRANSPORT_TWILIO;
        }
        return transport.trim();
    }

    boolean allowOfflineLiveKitSyntheticGrant() {
        return isLocalFixtureAllowed();
    }

    private static String extractGrantToken(PluginCall call) {
        JSObject grant = call.getObject("grant");
        if (grant != null) {
            String token = grant.getString("token");
            if (token != null) {
                return token;
            }
        }
        return call.getString("token");
    }

    @PluginMethod
    public void connect(PluginCall call) {
        String transport = extractGrantTransport(call);
        boolean isLiveKit = TRANSPORT_LIVEKIT.equals(transport);
        String token = extractGrantToken(call);

        if (isLiveKit) {
            if (isOfflineLiveKitSyntheticGrant(token)) {
                if (!allowOfflineLiveKitSyntheticGrant()) {
                    rejectWithCode(call, "OFFLINE_SYNTHETIC_GRANT", OFFLINE_LIVEKIT_GRANT_ERROR_MESSAGE);
                    return;
                }
            } else if (isOfflineSyntheticGrant(token)) {
                rejectWithCode(call, "OFFLINE_SYNTHETIC_GRANT", OFFLINE_GRANT_ERROR_MESSAGE);
                return;
            } else if (!isValidJwtFormat(token)) {
                rejectWithCode(call, "INVALID_VOICE_GRANT", "Voice grant is not a valid LiveKit JWT");
                return;
            }
        } else {
            if (!isTwilioVoiceSdkAvailable()) {
                rejectWithCode(
                    call,
                    "UNSUPPORTED_ON_PLATFORM",
                    "Twilio Voice SDK not packaged"
                );
                return;
            }
            if (isOfflineSyntheticGrant(token)) {
                rejectWithCode(call, "OFFLINE_SYNTHETIC_GRANT", OFFLINE_GRANT_ERROR_MESSAGE);
                return;
            }
            if (!isRealTwilioJwt(token)) {
                rejectWithCode(call, "INVALID_VOICE_GRANT", "Voice grant is not a valid Twilio JWT");
                return;
            }
        }

        String operationKey = call.getString("operationKey");
        if (operationKey == null || operationKey.isEmpty()) {
            rejectWithCode(call, "OPERATION_CANCELED", "Missing operation key");
            return;
        }
        long expectedGen = getLongParam(call, "expectedAccountGeneration", -1L);
        if (expectedGen != accountGeneration.get()) {
            rejectWithCode(call, "STALE_ACCOUNT_GENERATION", "Stale account generation");
            return;
        }
        if (canceledOperationKeys.contains(operationKey)) {
            rejectWithCode(call, "OPERATION_CANCELED", "Operation was canceled");
            return;
        }
        if (activeAttemptId != null) {
            rejectWithCode(call, "DUPLICATE_CALL_ATTEMPT", "A voice call attempt is already active");
            return;
        }
        if (!consumedConnectOperationKeys.add(operationKey)) {
            rejectWithCode(call, "DUPLICATE_CONNECT_REPLAY", "Duplicate connect replay");
            return;
        }

        JSObject scope = call.getObject("accountScope");
        JSObject attempt = call.getObject("attempt");
        String attemptId = attempt != null ? attempt.getString("attemptId") : null;
        String jobId = attempt != null ? attempt.getString("jobId") : null;
        String sessionId = attempt != null ? attempt.getString("sessionId") : null;

        String preferredEndpoint = call.getString("preferredEndpoint");
        String initialEndpoint = AudioRouteController.isSupportedRoute(preferredEndpoint)
            ? preferredEndpoint
            : AudioRouteController.ROUTE_SPEAKER;

        activeTenantId = scope != null ? scope.getString("tenantId") : null;
        activeUserId = scope != null ? scope.getString("userId") : null;
        activeOperationKey = operationKey;
        activeAttemptId = attemptId;
        activeJobId = jobId;
        activeTransport = isLiveKit ? TRANSPORT_LIVEKIT : TRANSPORT_TWILIO;
        activeCallHandle = null;
        activeCallState = "connecting";
        muted = false;
        playbackGateMuted = false;
        endpoint = initialEndpoint;

        long nextGen = engageVeilAndSuppress("connecting_restoring", null);
        callServiceController.start(safeContext(), attemptId, jobId);
        audioRouteController.applyRoute(safeContext(), endpoint);

        JSObject connectingDetail = new JSObject();
        connectingDetail.put("operationKey", operationKey);
        connectingDetail.put("transport", activeTransport);
        connectingDetail.put("endpoint", endpoint);
        if (jobId != null) {
            connectingDetail.put("jobId", jobId);
        }
        emitLifecycleEvent("callConnecting", "call_connecting", attemptId, connectingDetail);

        if (isLiveKit) {
            // LiveKit WebRTC owns the media leg inside the WebView while native Android retains
            // microphone FGS, audio routing, operationKey fencing, veil, and playback gate.
            // Playback gate stays CLOSED and veil RAISED until /integrated/field sheet_ack opens it.
            activeCallState = "connected";
            JSObject connectedDetail = new JSObject();
            connectedDetail.put("transport", TRANSPORT_LIVEKIT);
            emitLifecycleEvent("callConnected", "call_connected", attemptId, connectedDetail);

            JSObject ret = new JSObject();
            ret.put("attemptId", activeAttemptId);
            ret.put("operationKey", operationKey);
            ret.put("transport", TRANSPORT_LIVEKIT);
            ret.put("accountGeneration", accountGeneration.get());
            ret.put("readinessGeneration", nextGen);
            ret.put("state", "connected");
            ret.put("endpoint", endpoint);
            call.resolve(ret);
            return;
        }

        Map<String, String> connectParams = new HashMap<>();
        if (attemptId != null) {
            connectParams.put("attemptId", attemptId);
        }
        if (jobId != null) {
            connectParams.put("jobId", jobId);
        }
        if (sessionId != null) {
            connectParams.put("sessionId", sessionId);
        }

        final String boundAttemptId = attemptId;
        TwilioVoiceBridge.CallEventListener listener = new TwilioVoiceBridge.CallEventListener() {
            @Override
            public void onRinging(TwilioVoiceBridge.CallHandle callHandle) {
                if (!isBoundAttempt(boundAttemptId)) return;
                ringbackToneController.start();
                JSObject detail = new JSObject();
                if (callHandle != null && callHandle.getSid() != null) {
                    detail.put("callSid", callHandle.getSid());
                }
                emitLifecycleEvent("callRinging", "call_ringing", boundAttemptId, detail);
            }

            @Override
            public void onConnected(TwilioVoiceBridge.CallHandle callHandle) {
                if (!isBoundAttempt(boundAttemptId)) return;
                ringbackToneController.stop();
                if (callHandle != null) {
                    activeCallHandle = callHandle;
                }
                activeCallState = "connected";
                applyEffectiveMute();
                JSObject detail = new JSObject();
                if (callHandle != null && callHandle.getSid() != null) {
                    detail.put("callSid", callHandle.getSid());
                }
                emitLifecycleEvent("callConnected", "call_connected", boundAttemptId, detail);
            }

            @Override
            public void onReconnecting(TwilioVoiceBridge.CallHandle callHandle, int errorCode, String errorMessage) {
                if (!isBoundAttempt(boundAttemptId)) return;
                activeCallState = "reconnecting";
                JSObject detail = new JSObject();
                detail.put("errorCode", errorCode);
                if (errorMessage != null) {
                    detail.put("errorMessage", errorMessage);
                }
                emitLifecycleEvent("callReconnecting", "call_reconnecting", boundAttemptId, detail);
            }

            @Override
            public void onReconnected(TwilioVoiceBridge.CallHandle callHandle) {
                if (!isBoundAttempt(boundAttemptId)) return;
                if (callHandle != null) {
                    activeCallHandle = callHandle;
                }
                activeCallState = "connected";
                applyEffectiveMute();
                JSObject detail = new JSObject();
                detail.put("reconnected", true);
                if (callHandle != null && callHandle.getSid() != null) {
                    detail.put("callSid", callHandle.getSid());
                }
                emitLifecycleEvent("callConnected", "call_connected", boundAttemptId, detail);
            }

            @Override
            public void onDisconnected(TwilioVoiceBridge.CallHandle callHandle, int errorCode, String errorMessage) {
                if (!isBoundAttempt(boundAttemptId)) return;
                activeCallHandle = null;
                activeAttemptId = null;
                activeOperationKey = null;
                activeJobId = null;
                activeCallState = "idle";
                muted = false;
                playbackGateMuted = false;
                endpoint = AudioRouteController.ROUTE_SPEAKER;
                cameraCaptureActive = false;
                cameraCaptureGraceUntilMonoMs = 0L;
                ringbackToneController.stop();
                callServiceController.stop(safeContext());
                audioRouteController.reset(safeContext());
                engageVeilAndSuppress("call_disconnected", null);
                showNativeVeilOverlay(false);

                JSObject detail = new JSObject();
                detail.put("reason", "disconnected");
                detail.put("errorCode", errorCode);
                if (errorMessage != null) {
                    detail.put("errorMessage", errorMessage);
                }
                emitLifecycleEvent("callDisconnected", "call_ended", boundAttemptId, detail);
            }

            @Override
            public void onConnectFailure(TwilioVoiceBridge.CallHandle callHandle, int errorCode, String errorMessage) {
                if (!isBoundAttempt(boundAttemptId)) return;
                activeCallHandle = null;
                activeAttemptId = null;
                activeOperationKey = null;
                activeJobId = null;
                activeCallState = "idle";
                muted = false;
                playbackGateMuted = false;
                endpoint = AudioRouteController.ROUTE_SPEAKER;
                cameraCaptureActive = false;
                cameraCaptureGraceUntilMonoMs = 0L;
                ringbackToneController.stop();
                callServiceController.stop(safeContext());
                audioRouteController.reset(safeContext());
                engageVeilAndSuppress("call_connect_failure", null);
                showNativeVeilOverlay(false);

                JSObject detail = new JSObject();
                detail.put("reason", "connect_failure");
                detail.put("errorCode", errorCode);
                if (errorMessage != null) {
                    detail.put("errorMessage", errorMessage);
                }
                emitLifecycleEvent("callConnectFailure", "call_ended", boundAttemptId, detail);
            }
        };

        ringbackToneController.start();
        try {
            activeCallHandle = voiceBridge.connect(safeContext(), token, connectParams, listener);
        } catch (RuntimeException e) {
            teardownActiveCallLeg();
            engageVeilAndSuppress("call_connect_failure", null);
            showNativeVeilOverlay(false);
            JSObject failDetail = new JSObject();
            failDetail.put("errorMessage", e.getMessage());
            emitLifecycleEvent("callConnectFailure", "call_ended", boundAttemptId, failDetail);
            rejectWithCode(call, "VOICE_CONNECT_FAILED", "Failed to initiate Twilio voice call");
            return;
        }

        JSObject ret = new JSObject();
        ret.put("attemptId", activeAttemptId);
        ret.put("operationKey", operationKey);
        ret.put("accountGeneration", accountGeneration.get());
        ret.put("readinessGeneration", nextGen);
        ret.put("state", "connecting");
        ret.put("endpoint", endpoint);
        call.resolve(ret);
    }

    private boolean isBoundAttempt(String attemptId) {
        return attemptId != null && attemptId.equals(activeAttemptId);
    }

    @PluginMethod
    public void cancelAttempt(PluginCall call) {
        String operationKey = call.getString("operationKey", "");
        if (operationKey != null && !operationKey.isEmpty()) {
            canceledOperationKeys.add(operationKey);
        }
        boolean terminated = false;
        if (operationKey != null && operationKey.equals(activeOperationKey)) {
            String endedId = activeAttemptId;
            teardownActiveCallLeg();
            engageVeilAndSuppress("attempt_canceled", null);
            showNativeVeilOverlay(false);
            JSObject detail = new JSObject();
            detail.put("reason", "canceled");
            emitLifecycleEvent("callDisconnected", "call_ended", endedId, detail);
            terminated = true;
        }
        JSObject ret = new JSObject();
        ret.put("operationKey", operationKey);
        ret.put("canceled", true);
        ret.put("terminatedActiveLeg", terminated);
        call.resolve(ret);
    }

    @PluginMethod
    public void onAccountChange(PluginCall call) {
        long nextGen = accountGeneration.incrementAndGet();
        Context ctx = safeContext();
        if (ctx != null) {
            ctx
                .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putLong(KEY_ACCOUNT_GENERATION, nextGen)
                .commit();
        }

        boolean terminated = activeAttemptId != null;
        String endedId = activeAttemptId;
        JSONArray fenced = new JSONArray();
        JSONArray queued = new JSONArray();
        if (activeOperationKey != null) {
            canceledOperationKeys.add(activeOperationKey);
            fenced.put(activeOperationKey);
        }
        if (activeAttemptId != null) {
            queued.put(activeAttemptId);
        }

        teardownActiveCallLeg();
        JSObject nextScope = call.getObject("newAccountScope");
        activeTenantId = nextScope != null ? nextScope.getString("tenantId") : null;
        activeUserId = nextScope != null ? nextScope.getString("userId") : null;
        engageVeilAndSuppress("account_changed", null);
        showNativeVeilOverlay(false);
        if (terminated) {
            JSObject detail = new JSObject();
            detail.put("reason", "account_changed");
            emitLifecycleEvent("callDisconnected", "call_ended", endedId, detail);
        }

        JSObject ret = new JSObject();
        ret.put("accountGeneration", nextGen);
        ret.put("terminatedActiveLeg", terminated);
        ret.put("fencedOperationKeys", fenced);
        ret.put("queuedReconciliationIds", queued);
        call.resolve(ret);
    }

    @PluginMethod
    public void setMuted(PluginCall call) {
        mute(call);
    }

    @PluginMethod
    public void mute(PluginCall call) {
        JSObject scope = call.getObject("expectedAccountScope");
        String expectedAttempt = call.getString("expectedAttemptId");
        if (activeAttemptId == null || expectedAttempt == null || !expectedAttempt.equals(activeAttemptId)) {
            rejectWithCode(call, "STALE_ATTEMPT_ID", "Stale or missing attempt ID");
            return;
        }
        if (!matchesAccount(scope)) {
            rejectWithCode(call, "FOREIGN_ACCOUNT_DENIED", "Foreign account denied");
            return;
        }
        muted = Boolean.TRUE.equals(call.getBoolean("muted", false));
        applyEffectiveMute();
        JSObject ret = new JSObject();
        ret.put("muted", TRANSPORT_LIVEKIT.equals(activeTransport) ? muted : (muted || playbackGateMuted));
        call.resolve(ret);
    }

    @PluginMethod
    public void setAudioRoute(PluginCall call) {
        requestEndpoint(call);
    }

    @PluginMethod
    public void requestEndpoint(PluginCall call) {
        JSObject scope = call.getObject("expectedAccountScope");
        String expectedAttempt = call.getString("expectedAttemptId");
        if (activeAttemptId == null || expectedAttempt == null || !expectedAttempt.equals(activeAttemptId)) {
            rejectWithCode(call, "STALE_ATTEMPT_ID", "Stale or missing attempt ID");
            return;
        }
        if (!matchesAccount(scope)) {
            rejectWithCode(call, "FOREIGN_ACCOUNT_DENIED", "Foreign account denied");
            return;
        }
        String requested = call.getString("endpoint");
        if (requested == null || requested.isEmpty()) {
            requested = call.getString("route", AudioRouteController.ROUTE_EARPIECE);
        }
        if (!AudioRouteController.isSupportedRoute(requested)) {
            rejectWithCode(
                call,
                "INVALID_AUDIO_ROUTE",
                "Unsupported audio route: " + requested + " (expected speaker, earpiece, or bluetooth)"
            );
            return;
        }
        audioRouteController.applyRoute(safeContext(), requested);
        endpoint = requested;
        JSObject detail = new JSObject();
        detail.put("endpoint", endpoint);
        detail.put("route", endpoint);
        emitVoiceEvent("endpoint_changed", detail);
        JSObject ret = new JSObject();
        ret.put("endpoint", endpoint);
        ret.put("route", endpoint);
        call.resolve(ret);
    }

    @PluginMethod
    public void endCall(PluginCall call) {
        end(call);
    }

    @PluginMethod
    public void end(PluginCall call) {
        JSObject scope = call.getObject("expectedAccountScope");
        String expectedAttempt = call.getString("expectedAttemptId");
        if (activeAttemptId == null || expectedAttempt == null || !expectedAttempt.equals(activeAttemptId)) {
            rejectWithCode(call, "STALE_ATTEMPT_ID", "Stale or missing attempt ID");
            return;
        }
        if (!matchesAccount(scope)) {
            rejectWithCode(call, "FOREIGN_ACCOUNT_DENIED", "Foreign account denied");
            return;
        }
        String endedId = activeAttemptId;
        teardownActiveCallLeg();
        engageVeilAndSuppress("call_ended", null);
        showNativeVeilOverlay(false);
        JSObject detail = new JSObject();
        detail.put("attemptId", endedId);
        detail.put("reason", "user_end");
        emitLifecycleEvent("callDisconnected", "call_ended", endedId, detail);

        JSObject ret = new JSObject();
        ret.put("ended", true);
        ret.put("attemptId", endedId);
        call.resolve(ret);
    }

    @PluginMethod
    public void suppressReadiness(PluginCall call) {
        JSObject scope = call.getObject("expectedAccountScope");
        String expectedAttempt = call.getString("expectedAttemptId");
        if (activeAttemptId != null) {
            if (!matchesAccount(scope)) {
                rejectWithCode(call, "FOREIGN_ACCOUNT_DENIED", "Foreign account denied");
                return;
            }
            if (expectedAttempt != null && !expectedAttempt.equals(activeAttemptId)) {
                rejectWithCode(call, "STALE_ATTEMPT_ID", "Stale attempt ID");
                return;
            }
        }
        String reason = call.getString("reason", "suppressed");
        engageGateMute();
        long nextGen = engageVeilAndSuppress(reason != null ? reason : "suppressed", call.getObject("watermarks"));
        JSObject ret = new JSObject();
        ret.put("readinessGeneration", nextGen);
        ret.put("playbackGate", "closed");
        ret.put("veilRaised", true);
        ret.put("reason", reason);
        call.resolve(ret);
    }

    private boolean hasValidBoundaryProof(PluginCall call) {
        String strProof = call.getString("mediaBoundaryProof");
        if (strProof != null && strProof.trim().length() >= 32) {
            return true;
        }
        JSObject objProof = call.getObject("mediaBoundaryProof");
        if (objProof != null) {
            String sig = objProof.getString("signature");
            return sig != null && !sig.trim().isEmpty();
        }
        return false;
    }

    @PluginMethod
    public void setPlaybackGate(PluginCall call) {
        JSObject scope = call.getObject("expectedAccountScope");
        String expectedAttempt = call.getString("expectedAttemptId");
        if (activeAttemptId == null || expectedAttempt == null || !expectedAttempt.equals(activeAttemptId)) {
            rejectWithCode(call, "STALE_ATTEMPT_ID", "Stale or missing attempt ID");
            return;
        }
        if (!matchesAccount(scope)) {
            rejectWithCode(call, "FOREIGN_ACCOUNT_DENIED", "Foreign account denied");
            return;
        }
        String gateState = call.getString("state", "closed");
        if ("closed".equals(gateState)) {
            engageGateMute();
            long gen = engageVeilAndSuppress("gate_closed", null);
            JSObject ret = new JSObject();
            ret.put("playbackGate", "closed");
            ret.put("readinessGeneration", gen);
            ret.put("lastRenewalSeq", lastRenewalSeq.get());
            ret.put("veilRaised", true);
            call.resolve(ret);
            return;
        }

        long expectedReadiness = getLongParam(call, "expectedReadinessGeneration", -1L);
        if (expectedReadiness != readinessGeneration.get()) {
            rejectWithCode(call, "STALE_READINESS_GENERATION", "Stale readiness generation");
            return;
        }
        long renewalSeq = getLongParam(call, "renewalSeq", 0L);
        if (renewalSeq <= lastRenewalSeq.get()) {
            rejectWithCode(call, "STALE_RENEWAL_SEQ", "Stale renewal sequence");
            return;
        }
        long nowMono = clock.elapsedRealtime();
        long nowWall = clock.currentTimeMillis();
        long audioDeadline = resolveAudioDeadlineMs(call, nowMono, nowWall);
        long displayDeadline = resolveDisplayDeadlineMs(call, nowMono, nowWall);
        if (audioDeadline < 0L || displayDeadline < 0L || nowMono >= audioDeadline || nowMono >= displayDeadline) {
            engageGateMute();
            rejectWithCode(call, "DEADLINE_EXPIRED", "Readiness deadline expired");
            return;
        }
        String effectiveHold = call.getString("effectiveHold", "");
        if (!"NONE".equals(effectiveHold)) {
            engageGateMute();
            rejectWithCode(call, "EFFECTIVE_HOLD_ACTIVE", "Safety hold active");
            return;
        }
        if (Boolean.TRUE.equals(call.getBoolean("unresolvedCorrectionFence", true))) {
            engageGateMute();
            rejectWithCode(call, "CORRECTION_FENCE_ACTIVE", "Unresolved correction fence active");
            return;
        }
        String leaseState = call.getString("leaseState", "");
        if (!"none".equals(leaseState)) {
            engageGateMute();
            rejectWithCode(call, "LEASE_ACTIVE_OR_RESERVED", "Correction lease active or reserved");
            return;
        }

        long jobRev = getLongParam(call, "jobRevision", 0L);
        long safetyVer = getLongParam(call, "safetyVersion", 0L);
        long extLatch = getLongParam(call, "externalLatchVersion", 0L);
        long corrFence = getLongParam(call, "correctionFenceVersion", 0L);
        long leaseEpoch = getLongParam(call, "leaseEpoch", 0L);
        long assetEpoch = getLongParam(call, "assetEpoch", 0L);
        long factEpoch = getLongParam(call, "factEpoch", 0L);
        String tenantId = call.getString("tenantId", "");
        String siteId = call.getString("siteId", "");
        String assetId = call.getString("assetId", "");
        long siteVer = getLongParam(call, "siteHoldVersion", 0L);
        long assetVer = getLongParam(call, "assetHoldVersion", 0L);

        long siteHwm = siteWatermarks.getOrDefault(scopeKey(tenantId, siteId), 0L);
        long assetHwm = assetWatermarks.getOrDefault(scopeKey(tenantId, assetId), 0L);
        if (
            jobRev < hwmJobRevision ||
            safetyVer < hwmSafetyVersion ||
            extLatch < hwmExternalLatchVersion ||
            corrFence < hwmCorrectionFenceVersion ||
            leaseEpoch < hwmLeaseEpoch ||
            assetEpoch < hwmAssetEpoch ||
            factEpoch < hwmFactEpoch ||
            siteVer < siteHwm ||
            assetVer < assetHwm
        ) {
            rejectWithCode(call, "STALE_READINESS_WATERMARK", "Stale readiness watermark");
            return;
        }

        if (gateRequiresBoundaryProof && !hasValidBoundaryProof(call)) {
            rejectWithCode(call, "MEDIA_BOUNDARY_PROOF_REQUIRED", "Media boundary proof required");
            return;
        }

        hwmJobRevision = Math.max(hwmJobRevision, jobRev);
        hwmSafetyVersion = Math.max(hwmSafetyVersion, safetyVer);
        hwmExternalLatchVersion = Math.max(hwmExternalLatchVersion, extLatch);
        hwmCorrectionFenceVersion = Math.max(hwmCorrectionFenceVersion, corrFence);
        hwmLeaseEpoch = Math.max(hwmLeaseEpoch, leaseEpoch);
        hwmAssetEpoch = Math.max(hwmAssetEpoch, assetEpoch);
        hwmFactEpoch = Math.max(hwmFactEpoch, factEpoch);
        siteWatermarks.put(scopeKey(tenantId, siteId), Math.max(siteHwm, siteVer));
        assetWatermarks.put(scopeKey(tenantId, assetId), Math.max(assetHwm, assetVer));

        lastRenewalSeq.set(renewalSeq);
        audioDeadlineMonoMs = audioDeadline;
        displayDeadlineMonoMs = displayDeadline;
        playbackGateOpen = true;
        playbackGateMuted = false;
        gateRequiresBoundaryProof = false;
        applyEffectiveMute();

        JSObject ret = new JSObject();
        ret.put("playbackGate", "open");
        ret.put("readinessGeneration", readinessGeneration.get());
        ret.put("lastRenewalSeq", renewalSeq);
        ret.put("veilRaised", veilRaised);
        ret.put("audioDeadlineMonoMs", audioDeadlineMonoMs);
        ret.put("displayDeadlineMonoMs", displayDeadlineMonoMs);
        call.resolve(ret);
    }

    @PluginMethod
    public void confirmRenderedFrame(PluginCall call) {
        JSObject scope = call.getObject("expectedAccountScope");
        String expectedAttempt = call.getString("expectedAttemptId");
        if (activeAttemptId == null || expectedAttempt == null || !expectedAttempt.equals(activeAttemptId)) {
            rejectWithCode(call, "STALE_ATTEMPT_ID", "Stale or missing attempt ID");
            return;
        }
        if (!matchesAccount(scope)) {
            rejectWithCode(call, "FOREIGN_ACCOUNT_DENIED", "Foreign account denied");
            return;
        }
        long expectedReadiness = getLongParam(call, "expectedReadinessGeneration", -1L);
        if (expectedReadiness != readinessGeneration.get()) {
            rejectWithCode(call, "STALE_READINESS_GENERATION", "Stale readiness generation");
            return;
        }
        if (!"NONE".equals(call.getString("effectiveHold", ""))) {
            rejectWithCode(call, "EFFECTIVE_HOLD_ACTIVE", "Safety hold active");
            return;
        }
        if (Boolean.TRUE.equals(call.getBoolean("unresolvedCorrectionFence", true))) {
            rejectWithCode(call, "CORRECTION_FENCE_ACTIVE", "Unresolved correction fence active");
            return;
        }
        if (!"none".equals(call.getString("leaseState", ""))) {
            rejectWithCode(call, "LEASE_ACTIVE_OR_RESERVED", "Correction lease active or reserved");
            return;
        }
        if (!playbackGateOpen || clock.elapsedRealtime() >= displayDeadlineMonoMs) {
            JSObject ret = new JSObject();
            ret.put("confirmed", false);
            ret.put("veilRaised", true);
            ret.put("readinessGeneration", readinessGeneration.get());
            call.resolve(ret);
            return;
        }

        Runnable finishCommit = () -> {
            if (expectedReadiness != readinessGeneration.get() || !playbackGateOpen) {
                JSObject ret = new JSObject();
                ret.put("confirmed", false);
                ret.put("veilRaised", true);
                ret.put("readinessGeneration", readinessGeneration.get());
                call.resolve(ret);
                return;
            }
            veilRaised = false;
            veilReason = null;
            showNativeVeilOverlay(false);
            JSObject detail = new JSObject();
            detail.put("veilRaised", false);
            emitVoiceEvent("veil_state_changed", detail);
            JSObject ret = new JSObject();
            ret.put("confirmed", true);
            ret.put("veilRaised", false);
            ret.put("readinessGeneration", readinessGeneration.get());
            call.resolve(ret);
        };

        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        android.app.Activity activity = safeActivity();
        if (webView != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && activity != null) {
            long requestId = nativeSeq.incrementAndGet();
            activity.runOnUiThread(() ->
                webView.postVisualStateCallback(
                    requestId,
                    new WebView.VisualStateCallback() {
                        @Override
                        public void onComplete(long reqId) {
                            finishCommit.run();
                        }
                    }
                )
            );
        } else {
            finishCommit.run();
        }
    }

    @PluginMethod
    public void beginCameraCapture(PluginCall call) {
        long requestedGraceMs = getLongParam(call, "graceMs", DEFAULT_CAMERA_CAPTURE_GRACE_MS);
        long clampedGraceMs = Math.max(
            MIN_CAMERA_CAPTURE_GRACE_MS,
            Math.min(MAX_CAMERA_CAPTURE_GRACE_MS, requestedGraceMs)
        );
        long now = clock.elapsedRealtime();
        cameraCaptureActive = true;
        cameraCaptureGraceUntilMonoMs = now + clampedGraceMs;
        JSObject ret = new JSObject();
        ret.put("active", true);
        ret.put("graceMs", clampedGraceMs);
        ret.put("graceUntilMonoMs", cameraCaptureGraceUntilMonoMs);
        call.resolve(ret);
    }

    @PluginMethod
    public void endCameraCapture(PluginCall call) {
        cameraCaptureActive = false;
        cameraCaptureGraceUntilMonoMs = 0L;
        JSObject ret = new JSObject();
        ret.put("active", false);
        call.resolve(ret);
    }

    @PluginMethod
    public void stopRingback(PluginCall call) {
        ringbackToneController.stop();
        JSObject ret = new JSObject();
        ret.put("stopped", true);
        call.resolve(ret);
    }

    @Override
    protected void handleOnPause() {
        super.handleOnPause();
        if (activeAttemptId != null) {
            if (isCameraCaptureGraceActive(clock.elapsedRealtime())) {
                return;
            }
            showNativeVeilOverlay(true);
        }
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        if (activeAttemptId != null) {
            long now = clock.elapsedRealtime();
            if (isCameraCaptureGraceActive(now)) {
                if (!veilRaised) {
                    showNativeVeilOverlay(false);
                    if (playbackGateOpen) {
                        if (audioDeadlineMonoMs < now + DEFAULT_AUDIO_GATE_DURATION_MS) {
                            audioDeadlineMonoMs = now + DEFAULT_AUDIO_GATE_DURATION_MS;
                        }
                        if (displayDeadlineMonoMs < now + DEFAULT_DISPLAY_GATE_DURATION_MS) {
                            displayDeadlineMonoMs = now + DEFAULT_DISPLAY_GATE_DURATION_MS;
                        }
                    }
                }
                return;
            }
            if (now >= displayDeadlineMonoMs || veilRaised) {
                engageGateMute();
                engageVeilAndSuppress("resume_deadline_check", null);
            } else {
                showNativeVeilOverlay(false);
            }
        }
    }

    @Override
    protected void handleOnDestroy() {
        webViewInstanceCounter.incrementAndGet();
        cameraCaptureActive = false;
        cameraCaptureGraceUntilMonoMs = 0L;
        ringbackToneController.stop();
        if (activeAttemptId != null) {
            teardownActiveCallLeg();
            engageVeilAndSuppress("webview_destroyed", null);
        }
        showNativeVeilOverlay(false);
        super.handleOnDestroy();
    }
}
