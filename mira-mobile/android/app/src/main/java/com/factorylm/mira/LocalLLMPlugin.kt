package com.factorylm.mira

import android.app.ActivityManager
import android.content.Context
import android.os.StatFs
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

/** Native bridge for device memory. The pack-only build includes no inference engine. */
@CapacitorPlugin(name = "LocalLLM")
class LocalLLMPlugin : Plugin() {
    @PluginMethod
    fun getDeviceMemory(call: PluginCall) {
        val am = context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
        val mi = ActivityManager.MemoryInfo()
        am.getMemoryInfo(mi)
        val totalMb = mi.totalMem / (1024L * 1024L)
        val availMb = mi.availMem / (1024L * 1024L)
        val stat = StatFs(context.filesDir.absolutePath)
        val freeStorageMb = stat.availableBytes / (1024L * 1024L)
        // Safe cap: ~42% of total RAM on 6 GB devices (~2.5 GB), up to 4.8 GB on 12+ GB tablets
        val recommendedMaxBytes = if (totalMb <= 6500L) 2_600_000_000L else 4_800_000_000L

        val ret = JSObject()
        ret.put("totalRamMb", totalMb)
        ret.put("availableRamMb", availMb)
        ret.put("freeStorageMb", freeStorageMb)
        ret.put("recommendedMaxModelBytes", recommendedMaxBytes)
        call.resolve(ret)
    }

    @PluginMethod
    fun loadModel(call: PluginCall) = call.unavailable("Local model inference is unavailable in this build.")

    @PluginMethod
    fun generateStream(call: PluginCall) = call.unavailable("Local model inference is unavailable in this build.")

    @PluginMethod
    fun cancelGeneration(call: PluginCall) = call.resolve()

    @PluginMethod
    fun unloadModel(call: PluginCall) = call.resolve()
}
