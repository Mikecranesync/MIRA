package com.factorylm.mira

import android.os.SystemClock
import android.view.WindowManager
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

/**
 * Capacitor 8 Android native plugin scaffold for One-Touch Service Manager
 * (ADR-0041 & Spec §2.1).
 *
 * Cleanly guarded behind runtime capability checks (`isTwilioVoiceSdkAvailable`,
 * `isCoreTelecomAvailable`) so existing Android builds compile and run without
 * Twilio Voice SDK AAR binaries until Slice B / native promotion is authorized.
 *
 * When promoted into `MainActivity.java` (once Kotlin & Twilio SDK dependencies
 * are approved and enabled in `android/app/build.gradle`), this plugin owns:
 *  - Durable monotonic `accountGeneration` across restarts and account switches
 *  - Atomic `operationKey` fencing (`canceledOperationKeys`, `consumedConnectOperationKeys`)
 *  - Attempt-scoped call control (`mute`, `requestEndpoint`, `end`)
 *  - Monotonic `readinessGeneration`, `lastRenewalSeq`, and scope-keyed watermarks
 *  - Opaque native procedural veil (`WindowManager.LayoutParams.FLAG_SECURE` + overlay
 *    outside WebView) evaluated against `SystemClock.elapsedRealtime()` before first frame
 *  - Post-rasterization `WebView.postVisualStateCallback` confirmation before lifting veil
 */
@CapacitorPlugin(name = "ServiceManagerVoice")
class ServiceManagerVoicePlugin : Plugin() {

    companion object {
        private const val PROTOCOL_VERSION = 1
        private const val MIN_SAFE_VOICE_APK_VERSION = 17
        private const val PREFS_NAME = "flm_osm_native_guard_v1"
        private const val KEY_ACCOUNT_GENERATION = "account_generation"
    }

    private val accountGeneration = AtomicLong(1L)
    private val readinessGeneration = AtomicLong(1L)
    private val nativeSeq = AtomicLong(0L)
    private val lastRenewalSeq = AtomicLong(0L)

    private val canceledOperationKeys = ConcurrentHashMap.newKeySet<String>()
    private val consumedConnectOperationKeys = ConcurrentHashMap.newKeySet<String>()
    private val siteWatermarks = ConcurrentHashMap<String, Long>()
    private val assetWatermarks = ConcurrentHashMap<String, Long>()

    @Volatile private var activeTenantId: String? = null
    @Volatile private var activeUserId: String? = null
    @Volatile private var activeAttemptId: String? = null
    @Volatile private var activeOperationKey: String? = null
    @Volatile private var playbackGateOpen: Boolean = false
    @Volatile private var veilRaised: Boolean = true
    @Volatile private var veilReason: String? = "initial_restoring"
    @Volatile private var audioDeadlineMonoMs: Long = 0L
    @Volatile private var displayDeadlineMonoMs: Long = 0L
    @Volatile private var muted: Boolean = false
    @Volatile private var endpoint: String = "earpiece"
    private val webViewInstanceCounter = AtomicInteger(1)

    override fun load() {
        super.load()
        val prefs = context.getSharedPreferences(PREFS_NAME, android.content.Context.MODE_PRIVATE)
        accountGeneration.set(prefs.getLong(KEY_ACCOUNT_GENERATION, 1L))
    }

    private fun isTwilioVoiceSdkAvailable(): Boolean = try {
        Class.forName("com.twilio.voice.Voice")
        true
    } catch (_: Throwable) {
        false
    }

    private fun isCoreTelecomAvailable(): Boolean = try {
        Class.forName("androidx.core.telecom.CallsManager")
        true
    } catch (_: Throwable) {
        false
    }

    private fun scopeKey(tenantId: String, id: String): String =
        "${tenantId.length}:$tenantId|${id.length}:$id"

    private fun matchesAccount(expectedScope: JSObject?): Boolean {
        val tenantId = expectedScope?.getString("tenantId") ?: return false
        val userId = expectedScope.getString("userId") ?: return false
        return activeTenantId == tenantId && activeUserId == userId
    }

    private fun engageVeilAndSuppress(reason: String): Long {
        val nextGen = readinessGeneration.incrementAndGet()
        playbackGateOpen = false
        veilRaised = true
        veilReason = reason
        activity?.runOnUiThread {
            activity?.window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        }
        emitVoiceEvent("readiness_suppressed", JSObject().put("reason", reason))
        return nextGen
    }

    private fun emitVoiceEvent(type: String, detail: JSObject? = null) {
        val payload = JSObject()
            .put("nativeSeq", nativeSeq.incrementAndGet())
            .put("attemptId", activeAttemptId)
            .put("readinessGeneration", readinessGeneration.get())
            .put("type", type)
        if (detail != null) {
            payload.put("detail", detail)
        }
        notifyListeners("voiceEvent", payload)
    }

    @PluginMethod
    fun capabilities(call: PluginCall) {
        val twilioAvailable = isTwilioVoiceSdkAvailable()
        val coreTelecomAvailable = isCoreTelecomAvailable()
        val ret = JSObject()
            .put("protocolVersion", PROTOCOL_VERSION)
            .put("nativeFingerprint", "android-osm-scaffold-v1")
            .put("minSafeVoiceApkVersion", MIN_SAFE_VOICE_APK_VERSION)
            .put("currentApkVersion", BuildConfig.VERSION_CODE)
            .put("integratedVoiceSupported", twilioAvailable && coreTelecomAvailable)
            .put("twilioSdkAvailable", twilioAvailable)
            .put("coreTelecomAvailable", coreTelecomAvailable)
            .put("secureQueueSupported", true)
            .put("playbackGateSupported", true)
            .put("nativeDisplayInterlockSupported", true)
            .put("endpointRoutingSupported", coreTelecomAvailable)
            .put("offlineLaunchGuardSupported", true)
        call.resolve(ret)
    }

    @PluginMethod
    fun currentAccountGeneration(call: PluginCall) {
        call.resolve(JSObject().put("accountGeneration", accountGeneration.get()))
    }

    @PluginMethod
    fun currentCall(call: PluginCall) {
        val expectedScope = call.getObject("expectedAccountScope")
        if (activeAttemptId != null && !matchesAccount(expectedScope)) {
            call.reject("FOREIGN_ACCOUNT_DENIED")
            return
        }
        val now = SystemClock.elapsedRealtime()
        if ((playbackGateOpen && now >= audioDeadlineMonoMs) ||
            (!veilRaised && now >= displayDeadlineMonoMs)
        ) {
            engageVeilAndSuppress("deadline_expired")
        }
        val ret = JSObject()
            .put("accountGeneration", accountGeneration.get())
            .put("readinessGeneration", readinessGeneration.get())
            .put("veilRaised", veilRaised)
        if (activeAttemptId == null) {
            ret.put("call", JSObject.NULL)
        } else {
            ret.put(
                "call",
                JSObject()
                    .put("operationKey", activeOperationKey)
                    .put("attemptId", activeAttemptId)
                    .put("muted", muted)
                    .put("endpoint", endpoint)
                    .put("readinessGeneration", readinessGeneration.get())
                    .put("playbackGate", if (playbackGateOpen) "open" else "closed")
                    .put("veilRaised", veilRaised)
            )
        }
        call.resolve(ret)
    }

    @PluginMethod
    fun connect(call: PluginCall) {
        if (!isTwilioVoiceSdkAvailable() || !isCoreTelecomAvailable()) {
            call.reject("UNSUPPORTED_ON_PLATFORM", "Twilio Voice SDK / Core-Telecom not packaged")
            return
        }
        val operationKey = call.getString("operationKey") ?: run {
            call.reject("OPERATION_CANCELED")
            return
        }
        val expectedGen = call.getLong("expectedAccountGeneration", -1L)
        if (expectedGen != accountGeneration.get()) {
            call.reject("STALE_ACCOUNT_GENERATION")
            return
        }
        if (canceledOperationKeys.contains(operationKey)) {
            call.reject("OPERATION_CANCELED")
            return
        }
        if (!consumedConnectOperationKeys.add(operationKey)) {
            call.reject("DUPLICATE_CONNECT_REPLAY")
            return
        }
        if (activeAttemptId != null) {
            call.reject("CALL_ALREADY_ACTIVE")
            return
        }

        val scope = call.getObject("accountScope")
        val attempt = call.getObject("attempt")
        activeTenantId = scope?.getString("tenantId")
        activeUserId = scope?.getString("userId")
        activeOperationKey = operationKey
        activeAttemptId = attempt?.getString("attemptId")
        val nextGen = engageVeilAndSuppress("connecting_restoring")
        emitVoiceEvent("call_connecting", JSObject().put("operationKey", operationKey))

        call.resolve(
            JSObject()
                .put("attemptId", activeAttemptId)
                .put("operationKey", operationKey)
                .put("accountGeneration", accountGeneration.get())
                .put("readinessGeneration", nextGen)
                .put("state", "connecting")
        )
    }

    @PluginMethod
    fun cancelAttempt(call: PluginCall) {
        val operationKey = call.getString("operationKey") ?: ""
        canceledOperationKeys.add(operationKey)
        var terminated = false
        if (activeOperationKey == operationKey) {
            activeAttemptId = null
            activeOperationKey = null
            engageVeilAndSuppress("attempt_canceled")
            terminated = true
        }
        call.resolve(
            JSObject()
                .put("operationKey", operationKey)
                .put("canceled", true)
                .put("terminatedActiveLeg", terminated)
        )
    }

    @PluginMethod
    fun onAccountChange(call: PluginCall) {
        val nextGen = accountGeneration.incrementAndGet()
        context.getSharedPreferences(PREFS_NAME, android.content.Context.MODE_PRIVATE)
            .edit()
            .putLong(KEY_ACCOUNT_GENERATION, nextGen)
            .commit()

        var terminated = false
        val prevOp = activeOperationKey
        if (prevOp != null) {
            canceledOperationKeys.add(prevOp)
            activeAttemptId = null
            activeOperationKey = null
            terminated = true
        }
        val nextScope = call.getObject("newAccountScope")
        activeTenantId = nextScope?.getString("tenantId")
        activeUserId = nextScope?.getString("userId")
        engageVeilAndSuppress("account_changed")

        call.resolve(
            JSObject()
                .put("accountGeneration", nextGen)
                .put("terminatedActiveLeg", terminated)
        )
    }

    @PluginMethod
    fun mute(call: PluginCall) {
        if (!matchesAccount(call.getObject("expectedAccountScope"))) {
            call.reject("FOREIGN_ACCOUNT_DENIED")
            return
        }
        if (activeAttemptId != call.getString("expectedAttemptId")) {
            call.reject("STALE_ATTEMPT_ID")
            return
        }
        muted = call.getBoolean("muted", false)
        call.resolve(JSObject().put("muted", muted))
    }

    @PluginMethod
    fun requestEndpoint(call: PluginCall) {
        if (!matchesAccount(call.getObject("expectedAccountScope"))) {
            call.reject("FOREIGN_ACCOUNT_DENIED")
            return
        }
        if (activeAttemptId != call.getString("expectedAttemptId")) {
            call.reject("STALE_ATTEMPT_ID")
            return
        }
        endpoint = call.getString("endpoint", "earpiece") ?: "earpiece"
        emitVoiceEvent("endpoint_changed", JSObject().put("endpoint", endpoint))
        call.resolve(JSObject().put("endpoint", endpoint))
    }

    @PluginMethod
    fun end(call: PluginCall) {
        if (!matchesAccount(call.getObject("expectedAccountScope"))) {
            call.reject("FOREIGN_ACCOUNT_DENIED")
            return
        }
        val expectedAttemptId = call.getString("expectedAttemptId")
        if (activeAttemptId != expectedAttemptId) {
            call.reject("STALE_ATTEMPT_ID")
            return
        }
        activeAttemptId = null
        activeOperationKey = null
        engageVeilAndSuppress("call_ended")
        call.resolve(JSObject().put("ended", true).put("attemptId", expectedAttemptId))
    }

    /**
     * Unconditional fail-closed suppression: never rejects on expired deadlines,
     * active holds, correction fences, or stale renewalSeq.
     */
    @PluginMethod
    fun suppressReadiness(call: PluginCall) {
        val reason = call.getString("reason", "suppressed") ?: "suppressed"
        val nextGen = engageVeilAndSuppress(reason)
        call.resolve(
            JSObject()
                .put("readinessGeneration", nextGen)
                .put("playbackGate", "closed")
                .put("veilRaised", true)
                .put("reason", reason)
        )
    }

    @PluginMethod
    fun setPlaybackGate(call: PluginCall) {
        if (!matchesAccount(call.getObject("expectedAccountScope"))) {
            call.reject("FOREIGN_ACCOUNT_DENIED")
            return
        }
        if (activeAttemptId != call.getString("expectedAttemptId")) {
            call.reject("STALE_ATTEMPT_ID")
            return
        }
        val state = call.getString("state", "closed")
        if (state != "open") {
            val gen = engageVeilAndSuppress("gate_closed_explicit")
            call.resolve(
                JSObject()
                    .put("playbackGate", "closed")
                    .put("readinessGeneration", gen)
                    .put("lastRenewalSeq", lastRenewalSeq.get())
                    .put("veilRaised", true)
            )
            return
        }
        if (call.getLong("expectedReadinessGeneration", -1L) != readinessGeneration.get()) {
            call.reject("STALE_READINESS_GENERATION")
            return
        }
        val renewalSeq = call.getLong("renewalSeq", 0L)
        if (renewalSeq <= lastRenewalSeq.get()) {
            call.reject("STALE_RENEWAL_SEQ")
            return
        }
        val effectiveHold = call.getString("effectiveHold", "HAZARD_TERMINAL")
        if (effectiveHold != "NONE") {
            call.reject("EFFECTIVE_HOLD_ACTIVE")
            return
        }
        if (call.getBoolean("unresolvedCorrectionFence", true)) {
            call.reject("CORRECTION_FENCE_ACTIVE")
            return
        }
        if (call.getString("leaseState", "") != "none") {
            call.reject("LEASE_ACTIVE_OR_RESERVED")
            return
        }
        val now = SystemClock.elapsedRealtime()
        val audioDeadline = call.getLong("audioDeadlineMonoMs", 0L)
        val displayDeadline = call.getLong("displayDeadlineMonoMs", 0L)
        if (now >= audioDeadline || now >= displayDeadline) {
            call.reject("DEADLINE_EXPIRED")
            return
        }

        val tenantId = call.getString("tenantId", "") ?: ""
        val siteId = call.getString("siteId", "") ?: ""
        val assetId = call.getString("assetId", "") ?: ""
        val siteVer = call.getLong("siteHoldVersion", 0L)
        val assetVer = call.getLong("assetHoldVersion", 0L)
        val sKey = scopeKey(tenantId, siteId)
        val aKey = scopeKey(tenantId, assetId)
        if (siteVer < (siteWatermarks[sKey] ?: 0L) || assetVer < (assetWatermarks[aKey] ?: 0L)) {
            call.reject("STALE_READINESS_WATERMARK")
            return
        }
        siteWatermarks[sKey] = siteVer
        assetWatermarks[aKey] = assetVer

        lastRenewalSeq.set(renewalSeq)
        audioDeadlineMonoMs = audioDeadline
        displayDeadlineMonoMs = displayDeadline
        playbackGateOpen = true
        call.resolve(
            JSObject()
                .put("playbackGate", "open")
                .put("readinessGeneration", readinessGeneration.get())
                .put("lastRenewalSeq", renewalSeq)
                .put("veilRaised", veilRaised)
        )
    }

    @PluginMethod
    fun confirmRenderedFrame(call: PluginCall) {
        if (!matchesAccount(call.getObject("expectedAccountScope"))) {
            call.reject("FOREIGN_ACCOUNT_DENIED")
            return
        }
        if (activeAttemptId != call.getString("expectedAttemptId")) {
            call.reject("STALE_ATTEMPT_ID")
            return
        }
        if (call.getLong("expectedReadinessGeneration", -1L) != readinessGeneration.get()) {
            call.reject("STALE_READINESS_GENERATION")
            return
        }
        if (call.getString("effectiveHold", "HAZARD_TERMINAL") != "NONE") {
            call.reject("EFFECTIVE_HOLD_ACTIVE")
            return
        }
        if (call.getBoolean("unresolvedCorrectionFence", true)) {
            call.reject("CORRECTION_FENCE_ACTIVE")
            return
        }
        if (call.getString("leaseState", "") != "none") {
            call.reject("LEASE_ACTIVE_OR_RESERVED")
            return
        }
        val expectedWv = "wv-${webViewInstanceCounter.get()}"
        if (call.getString("webViewInstanceId") != expectedWv || !playbackGateOpen) {
            call.resolve(
                JSObject()
                    .put("confirmed", false)
                    .put("veilRaised", true)
                    .put("readinessGeneration", readinessGeneration.get())
            )
            return
        }
        // Post-rasterization commit via WebView.postVisualStateCallback before lowering veil
        activity?.runOnUiThread {
            val wv = bridge?.webView
            if (wv != null && android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.M) {
                wv.postVisualStateCallback(readinessGeneration.get(), object : android.webkit.WebView.VisualStateCallback() {
                    override fun onComplete(requestId: Long) {
                        if (requestId == readinessGeneration.get() && playbackGateOpen) {
                            veilRaised = false
                            veilReason = null
                            activity?.window?.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
                            emitVoiceEvent("veil_state_changed", JSObject().put("veilRaised", false))
                        }
                    }
                })
            }
        }
        call.resolve(
            JSObject()
                .put("confirmed", true)
                .put("veilRaised", veilRaised)
                .put("readinessGeneration", readinessGeneration.get())
        )
    }
}
