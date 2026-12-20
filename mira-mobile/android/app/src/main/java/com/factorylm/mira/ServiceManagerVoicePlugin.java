package com.factorylm.mira;

import android.Manifest;
import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.Color;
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
 * Cleanly guarded behind runtime Twilio Voice SDK / Core-Telecom availability
 * checks so $0 builds honestly report twilioSdkAvailable=false and reject
 * connect() with UNSUPPORTED_ON_PLATFORM instead of faking VoIP media.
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
    private volatile boolean playbackGateOpen = false;
    private volatile boolean veilRaised = true;
    private volatile String veilReason = "initial_restoring";
    private volatile boolean gateRequiresBoundaryProof = true;
    private volatile long audioDeadlineMonoMs = 0L;
    private volatile long displayDeadlineMonoMs = 0L;
    private volatile boolean muted = false;
    private volatile String endpoint = "earpiece";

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

    @Override
    public void load() {
        super.load();
        SharedPreferences prefs = getContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        accountGeneration.set(prefs.getLong(KEY_ACCOUNT_GENERATION, 1L));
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
        if (getActivity() == null) return;
        getActivity().runOnUiThread(() -> {
            if (getActivity() == null || getActivity().getWindow() == null) return;
            if (visible) {
                getActivity().getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
                if (activeAttemptId != null) {
                    ViewGroup decor = (ViewGroup) getActivity().getWindow().getDecorView();
                    if (nativeVeilOverlay == null) {
                        View overlay = new View(getContext());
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
                getActivity().getWindow().clearFlags(WindowManager.LayoutParams.FLAG_SECURE);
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
        ret.put("integratedVoiceSupported", twilioAvailable && coreTelecomAvailable);
        ret.put("twilioSdkAvailable", twilioAvailable);
        ret.put("coreTelecomAvailable", coreTelecomAvailable);
        ret.put("secureQueueSupported", true);
        ret.put("playbackGateSupported", true);
        ret.put("nativeDisplayInterlockSupported", true);
        ret.put("endpointRoutingSupported", coreTelecomAvailable);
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
        long now = SystemClock.elapsedRealtime();
        if ((playbackGateOpen && now >= audioDeadlineMonoMs) || (!veilRaised && now >= displayDeadlineMonoMs)) {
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
            callObj.put("muted", muted);
            callObj.put("endpoint", endpoint);
            callObj.put("readinessGeneration", readinessGeneration.get());
            callObj.put("playbackGate", playbackGateOpen ? "open" : "closed");
            callObj.put("veilRaised", veilRaised);
            ret.put("call", callObj);
        }
        call.resolve(ret);
    }

    @PluginMethod
    public void connect(PluginCall call) {
        if (!isTwilioVoiceSdkAvailable() || !isCoreTelecomAvailable()) {
            rejectWithCode(
                call,
                "UNSUPPORTED_ON_PLATFORM",
                "Twilio Voice SDK / Core-Telecom not packaged"
            );
            return;
        }
        String operationKey = call.getString("operationKey");
        if (operationKey == null || operationKey.isEmpty()) {
            rejectWithCode(call, "OPERATION_CANCELED", "Missing operation key");
            return;
        }
        long expectedGen = call.getLong("expectedAccountGeneration", -1L);
        if (expectedGen != accountGeneration.get()) {
            rejectWithCode(call, "STALE_ACCOUNT_GENERATION", "Stale account generation");
            return;
        }
        if (canceledOperationKeys.contains(operationKey)) {
            rejectWithCode(call, "OPERATION_CANCELED", "Operation was canceled");
            return;
        }
        if (!consumedConnectOperationKeys.add(operationKey)) {
            rejectWithCode(call, "DUPLICATE_CONNECT_REPLAY", "Duplicate connect replay");
            return;
        }
        if (activeAttemptId != null) {
            rejectWithCode(call, "CALL_ALREADY_ACTIVE", "Call already active");
            return;
        }

        JSObject scope = call.getObject("accountScope");
        JSObject attempt = call.getObject("attempt");
        activeTenantId = scope != null ? scope.getString("tenantId") : null;
        activeUserId = scope != null ? scope.getString("userId") : null;
        activeOperationKey = operationKey;
        activeAttemptId = attempt != null ? attempt.getString("attemptId") : null;
        activeJobId = attempt != null ? attempt.getString("jobId") : null;

        long nextGen = engageVeilAndSuppress("connecting_restoring", null);
        JSObject detail = new JSObject();
        detail.put("operationKey", operationKey);
        emitVoiceEvent("call_connecting", detail);

        JSObject ret = new JSObject();
        ret.put("attemptId", activeAttemptId);
        ret.put("operationKey", operationKey);
        ret.put("accountGeneration", accountGeneration.get());
        ret.put("readinessGeneration", nextGen);
        ret.put("state", "connecting");
        call.resolve(ret);
    }

    @PluginMethod
    public void cancelAttempt(PluginCall call) {
        String operationKey = call.getString("operationKey", "");
        if (operationKey != null && !operationKey.isEmpty()) {
            canceledOperationKeys.add(operationKey);
        }
        boolean terminated = false;
        if (operationKey != null && operationKey.equals(activeOperationKey)) {
            activeAttemptId = null;
            activeOperationKey = null;
            activeJobId = null;
            engageVeilAndSuppress("attempt_canceled", null);
            showNativeVeilOverlay(false);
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
        getContext()
            .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putLong(KEY_ACCOUNT_GENERATION, nextGen)
            .commit();

        boolean terminated = activeAttemptId != null;
        JSONArray fenced = new JSONArray();
        JSONArray queued = new JSONArray();
        if (activeOperationKey != null) {
            canceledOperationKeys.add(activeOperationKey);
            fenced.put(activeOperationKey);
        }
        if (activeAttemptId != null) {
            queued.put(activeAttemptId);
        }

        activeAttemptId = null;
        activeOperationKey = null;
        activeJobId = null;
        JSObject nextScope = call.getObject("newAccountScope");
        activeTenantId = nextScope != null ? nextScope.getString("tenantId") : null;
        activeUserId = nextScope != null ? nextScope.getString("userId") : null;
        engageVeilAndSuppress("account_changed", null);
        showNativeVeilOverlay(false);

        JSObject ret = new JSObject();
        ret.put("accountGeneration", nextGen);
        ret.put("terminatedActiveLeg", terminated);
        ret.put("fencedOperationKeys", fenced);
        ret.put("queuedReconciliationIds", queued);
        call.resolve(ret);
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
        JSObject ret = new JSObject();
        ret.put("muted", muted);
        call.resolve(ret);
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
        String requested = call.getString("endpoint", "earpiece");
        endpoint = requested != null ? requested : "earpiece";
        JSObject detail = new JSObject();
        detail.put("endpoint", endpoint);
        emitVoiceEvent("endpoint_changed", detail);
        JSObject ret = new JSObject();
        ret.put("endpoint", endpoint);
        call.resolve(ret);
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
        activeAttemptId = null;
        activeOperationKey = null;
        activeJobId = null;
        engageVeilAndSuppress("call_ended", null);
        showNativeVeilOverlay(false);
        JSObject detail = new JSObject();
        detail.put("attemptId", endedId);
        emitVoiceEvent("call_ended", detail);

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
            long gen = engageVeilAndSuppress("gate_closed", null);
            JSObject ret = new JSObject();
            ret.put("playbackGate", "closed");
            ret.put("readinessGeneration", gen);
            ret.put("lastRenewalSeq", lastRenewalSeq.get());
            ret.put("veilRaised", true);
            call.resolve(ret);
            return;
        }

        long expectedReadiness = call.getLong("expectedReadinessGeneration", -1L);
        if (expectedReadiness != readinessGeneration.get()) {
            rejectWithCode(call, "STALE_READINESS_GENERATION", "Stale readiness generation");
            return;
        }
        long renewalSeq = call.getLong("renewalSeq", 0L);
        if (renewalSeq <= lastRenewalSeq.get()) {
            rejectWithCode(call, "STALE_RENEWAL_SEQ", "Stale renewal sequence");
            return;
        }
        long now = SystemClock.elapsedRealtime();
        long audioDeadline = call.getLong("audioDeadlineMonoMs", 0L);
        long displayDeadline = call.getLong("displayDeadlineMonoMs", 0L);
        if (now >= audioDeadline || now >= displayDeadline) {
            rejectWithCode(call, "DEADLINE_EXPIRED", "Readiness deadline expired");
            return;
        }
        String effectiveHold = call.getString("effectiveHold", "");
        if (!"NONE".equals(effectiveHold)) {
            rejectWithCode(call, "EFFECTIVE_HOLD_ACTIVE", "Safety hold active");
            return;
        }
        if (Boolean.TRUE.equals(call.getBoolean("unresolvedCorrectionFence", true))) {
            rejectWithCode(call, "CORRECTION_FENCE_ACTIVE", "Unresolved correction fence active");
            return;
        }
        String leaseState = call.getString("leaseState", "");
        if (!"none".equals(leaseState)) {
            rejectWithCode(call, "LEASE_ACTIVE_OR_RESERVED", "Correction lease active or reserved");
            return;
        }

        long jobRev = call.getLong("jobRevision", 0L);
        long safetyVer = call.getLong("safetyVersion", 0L);
        long extLatch = call.getLong("externalLatchVersion", 0L);
        long corrFence = call.getLong("correctionFenceVersion", 0L);
        long leaseEpoch = call.getLong("leaseEpoch", 0L);
        long assetEpoch = call.getLong("assetEpoch", 0L);
        long factEpoch = call.getLong("factEpoch", 0L);
        String tenantId = call.getString("tenantId", "");
        String siteId = call.getString("siteId", "");
        String assetId = call.getString("assetId", "");
        long siteVer = call.getLong("siteHoldVersion", 0L);
        long assetVer = call.getLong("assetHoldVersion", 0L);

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
        gateRequiresBoundaryProof = false;

        JSObject ret = new JSObject();
        ret.put("playbackGate", "open");
        ret.put("readinessGeneration", readinessGeneration.get());
        ret.put("lastRenewalSeq", renewalSeq);
        ret.put("veilRaised", veilRaised);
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
        long expectedReadiness = call.getLong("expectedReadinessGeneration", -1L);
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
        if (!playbackGateOpen || SystemClock.elapsedRealtime() >= displayDeadlineMonoMs) {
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
        if (webView != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && getActivity() != null) {
            long requestId = nativeSeq.incrementAndGet();
            getActivity().runOnUiThread(() ->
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

    @Override
    protected void handleOnPause() {
        super.handleOnPause();
        if (activeAttemptId != null) {
            showNativeVeilOverlay(true);
        }
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        if (activeAttemptId != null) {
            long now = SystemClock.elapsedRealtime();
            if (now >= displayDeadlineMonoMs || veilRaised) {
                engageVeilAndSuppress("resume_deadline_check", null);
            }
        }
    }

    @Override
    protected void handleOnDestroy() {
        webViewInstanceCounter.incrementAndGet();
        if (activeAttemptId != null) {
            engageVeilAndSuppress("webview_destroyed", null);
        }
        showNativeVeilOverlay(false);
        super.handleOnDestroy();
    }
}
