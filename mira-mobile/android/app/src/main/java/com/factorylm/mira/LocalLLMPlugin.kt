package com.factorylm.mira

import android.app.ActivityManager
import android.content.ComponentCallbacks2
import android.content.Context
import android.content.res.Configuration
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.StatFs
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Capacitor native plugin bridging embedded `llama.cpp` JNI inference (`libmira_llama.so`),
 * Wi-Fi GGUF provisioning with SHA-256 verification, and 6 GB Tab S9 FE memory guards.
 */
@CapacitorPlugin(name = "LocalLLM")
class LocalLLMPlugin : Plugin(), ComponentCallbacks2 {

    interface TokenCallback {
        fun onToken(token: String): Boolean
    }

    companion object {
        init {
            System.loadLibrary("mira_llama")
        }

        private const val MODELS_DIR = "models"
        private const val QWEN25_15B_ID = "qwen2.5-1.5b-q4"
        private const val QWEN25_15B_FILENAME = "Qwen2.5-1.5B-Instruct-Q4_K_M.gguf"
        private const val PHI4_MINI_ID = "phi4-mini-q4"
        private const val PHI4_MINI_FILENAME = "microsoft_Phi-4-mini-instruct-Q4_K_M.gguf"
        private const val PROGRESS_INTERVAL_MS = 250L
        private const val MAX_REDIRECTS = 5
    }

    private val worker = Executors.newSingleThreadExecutor()
    private val downloadExecutor = Executors.newSingleThreadExecutor()
    private val generationRequests = LocalGenerationRequests()
    private val downloadCancelFlag = AtomicBoolean(false)
    private val downloadInFlight = AtomicBoolean(false)

    @Volatile private var nativeCtxPtr: Long = 0L
    @Volatile private var loadedModelPath: String? = null

    private external fun nativeLoadModel(path: String, nCtx: Int, nThreads: Int, nGpuLayers: Int): Long
    private external fun nativeGenerate(
        ctxPtr: Long,
        systemPrompt: String,
        roles: Array<String>,
        contents: Array<String>,
        maxTokens: Int,
        temperature: Float,
        callback: TokenCallback
    )
    private external fun nativeUnloadModel(ctxPtr: Long)

    override fun load() {
        super.load()
        context.applicationContext.registerComponentCallbacks(this)
    }

    override fun handleOnDestroy() {
        runCatching { context.applicationContext.unregisterComponentCallbacks(this) }
        generationRequests.cancelAll()
        downloadCancelFlag.set(true)
        worker.execute { unloadInternal() }
        worker.shutdown()
        downloadExecutor.shutdownNow()
        super.handleOnDestroy()
    }

    override fun onTrimMemory(level: Int) {
        if (level >= ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN) {
            generationRequests.cancelAll()
            worker.execute { unloadInternal() }
        }
    }

    override fun onConfigurationChanged(newConfig: Configuration) = Unit

    override fun onLowMemory() {
        generationRequests.cancelAll()
        worker.execute { unloadInternal() }
    }

    @PluginMethod
    fun getDeviceMemory(call: PluginCall) {
        val mi = readMemoryInfo()
        val totalMb = mi.totalMem / (1024L * 1024L)
        val availMb = mi.availMem / (1024L * 1024L)
        val stat = StatFs(context.filesDir.absolutePath)
        val freeStorageMb = stat.availableBytes / (1024L * 1024L)
        val recommendedMaxBytes = LocalLLMGuards.recommendedMaxModelBytes(totalMb)

        val ret = JSObject()
        ret.put("totalRamMb", totalMb)
        ret.put("availableRamMb", availMb)
        ret.put("freeStorageMb", freeStorageMb)
        ret.put("recommendedMaxModelBytes", recommendedMaxBytes)
        call.resolve(ret)
    }

    @PluginMethod
    fun getModelStatus(call: PluginCall) {
        val rawModelId = call.getString("modelId") ?: return call.reject("modelId required")
        val modelId = LocalLLMGuards.sanitizeArtifactName(rawModelId)
            ?: return call.reject("Invalid modelId")

        val modelFile = resolveModelFile(modelId)
        call.resolve(buildModelStatus(modelId, modelFile))
    }

    @PluginMethod
    fun downloadModel(call: PluginCall) {
        val rawModelId = call.getString("modelId") ?: return call.reject("modelId required")
        val modelId = LocalLLMGuards.sanitizeArtifactName(rawModelId)
            ?: return call.reject("Invalid modelId")
        val urlStr = call.getString("url")?.trim() ?: return call.reject("url required")
        if (!urlStr.startsWith("https://")) {
            return call.reject("Model download url must use https://")
        }
        val expectedSha256 = call.getString("sha256")?.trim()?.lowercase(Locale.US)
            ?: return call.reject("sha256 required")
        if (!LocalLLMGuards.isValidSha256Hex(expectedSha256)) {
            return call.reject("sha256 must be a 64-character hex digest")
        }
        val sizeBytes = call.getLong("sizeBytes") ?: return call.reject("sizeBytes required")
        val wifiOnly = call.getBoolean("wifiOnly", true) ?: true

        val rawFilename = call.getString("filename")
        val targetFilename = if (!rawFilename.isNullOrBlank()) {
            LocalLLMGuards.sanitizeArtifactName(rawFilename)
                ?: return call.reject("Invalid filename")
        } else if (modelId == QWEN25_15B_ID) {
            QWEN25_15B_FILENAME
        } else if (modelId == PHI4_MINI_ID) {
            PHI4_MINI_FILENAME
        } else {
            "$modelId.gguf"
        }

        if (wifiOnly && !isWifiConnected()) {
            return call.reject("Wi-Fi connection required to download offline model")
        }

        val mi = readMemoryInfo()
        val totalMb = mi.totalMem / (1024L * 1024L)
        val stat = StatFs(context.filesDir.absolutePath)
        val storageErr = LocalLLMGuards.validateDownloadStorage(sizeBytes, totalMb, stat.availableBytes)
        if (storageErr != null) {
            return call.reject(storageErr)
        }

        if (!downloadInFlight.compareAndSet(false, true)) {
            return call.reject("A model download is already in progress")
        }
        downloadCancelFlag.set(false)

        val dir = modelsDir()
        dir.mkdirs()
        val targetFile = File(dir, targetFilename)
        val partFile = File(dir, "$targetFilename.part")
        val sidecarFile = sidecarFor(targetFile)
        val refFile = File(dir, "$modelId.ref")

        downloadExecutor.execute {
            var bytesDownloaded = 0L
            try {
                if (partFile.exists()) {
                    partFile.delete()
                }
                emitDownloadProgress(modelId, 0L, sizeBytes, "downloading", null)

                val conn = openHttpsWithRedirects(urlStr)
                try {
                    val code = conn.responseCode
                    if (code !in 200..299) {
                        throw IllegalStateException("HTTP $code downloading model")
                    }
                    val digest = MessageDigest.getInstance("SHA-256")
                    val buf = ByteArray(65536)
                    var lastEmitMs = System.currentTimeMillis()

                    conn.inputStream.use { input ->
                        FileOutputStream(partFile).use { output ->
                            while (true) {
                                if (downloadCancelFlag.get()) {
                                    throw IllegalStateException("Download cancelled")
                                }
                                if (wifiOnly && !isWifiConnected()) {
                                    throw IllegalStateException("Wi-Fi disconnected during download")
                                }
                                val read = input.read(buf)
                                if (read <= 0) break
                                output.write(buf, 0, read)
                                digest.update(buf, 0, read)
                                bytesDownloaded += read

                                val now = System.currentTimeMillis()
                                if (now - lastEmitMs >= PROGRESS_INTERVAL_MS) {
                                    lastEmitMs = now
                                    emitDownloadProgress(modelId, bytesDownloaded, sizeBytes, "downloading", null)
                                }
                            }
                            output.flush()
                        }
                    }

                    if (bytesDownloaded != sizeBytes) {
                        throw IllegalStateException("Downloaded size ($bytesDownloaded) does not match expected ($sizeBytes)")
                    }

                    emitDownloadProgress(modelId, bytesDownloaded, sizeBytes, "verifying", null)
                    val computedHex = digest.digest().joinToString("") { "%02x".format(it) }
                    if (!LocalLLMGuards.finalizeVerifiedDownload(partFile, targetFile, sidecarFile, expectedSha256, computedHex)) {
                        throw IllegalStateException("SHA-256 verification failed")
                    }
                    refFile.writeText(targetFilename, Charsets.UTF_8)
                    emitDownloadProgress(modelId, bytesDownloaded, sizeBytes, "ready", null)
                    call.resolve(buildModelStatus(modelId, targetFile))
                } finally {
                    conn.disconnect()
                }
            } catch (t: Throwable) {
                partFile.delete()
                val msg = t.message ?: "Model download failed"
                emitDownloadProgress(modelId, bytesDownloaded, sizeBytes, "error", msg)
                call.reject(msg)
            } finally {
                downloadInFlight.set(false)
            }
        }
    }

    @PluginMethod
    fun deleteModel(call: PluginCall) {
        val rawModelId = call.getString("modelId") ?: return call.reject("modelId required")
        val modelId = LocalLLMGuards.sanitizeArtifactName(rawModelId)
            ?: return call.reject("Invalid modelId")

        if (downloadInFlight.get()) {
            downloadCancelFlag.set(true)
        }

        val dir = modelsDir()
        val modelFile = resolveModelFile(modelId)
        val sidecarFile = sidecarFor(modelFile)
        val partFile = File(dir, "${modelFile.name}.part")
        val refFile = File(dir, "$modelId.ref")

        generationRequests.cancelAll()
        worker.execute {
            try {
                if (loadedModelPath == modelFile.absolutePath) {
                    unloadInternal()
                }
                partFile.delete()
                sidecarFile.delete()
                modelFile.delete()
                refFile.delete()
                call.resolve()
            } catch (t: Throwable) {
                call.reject("Failed deleting model: ${t.message}")
            }
        }
    }

    @PluginMethod
    fun loadModel(call: PluginCall) {
        val path = call.getString("modelPath")?.trim()
        if (path.isNullOrEmpty()) {
            return call.reject("modelPath required")
        }
        val file = File(path)
        if (!file.isFile) {
            return call.reject("Model file not found: $path")
        }

        val mi = readMemoryInfo()
        val totalMb = mi.totalMem / (1024L * 1024L)
        val guardError = LocalLLMGuards.validateLoadPreconditions(
            fileSizeBytes = file.length(),
            totalRamMb = totalMb,
            availRamBytes = mi.availMem,
            isLowMemory = mi.lowMemory
        )
        if (guardError != null) {
            return call.reject(guardError)
        }

        val requestedCtx = call.getInt("contextTokens", LocalLLMGuards.LOW_RAM_MAX_N_CTX)
            ?: LocalLLMGuards.LOW_RAM_MAX_N_CTX
        val effectiveNCtx = LocalLLMGuards.clampContextTokens(requestedCtx, totalMb)
        val nThreads = (call.getInt("threads", LocalLLMGuards.DEFAULT_N_THREADS)
            ?: LocalLLMGuards.DEFAULT_N_THREADS).coerceIn(1, 8)
        val nGpuLayers = (call.getInt("gpuLayers", 0) ?: 0).coerceAtLeast(0)
        val expectedSha256 = call.getString("sha256")
        val sidecarFile = sidecarFor(file)

        worker.execute {
            try {
                val integrityErr = LocalLLMGuards.verifyInstalledModelIntegrity(file, sidecarFile, expectedSha256)
                if (integrityErr != null) {
                    call.reject(integrityErr)
                    return@execute
                }

                // Re-check memory availability on the worker right before native allocation
                val freshMi = readMemoryInfo()
                val freshErr = LocalLLMGuards.validateLoadPreconditions(
                    fileSizeBytes = file.length(),
                    totalRamMb = freshMi.totalMem / (1024L * 1024L),
                    availRamBytes = freshMi.availMem,
                    isLowMemory = freshMi.lowMemory
                )
                if (freshErr != null) {
                    call.reject(freshErr)
                    return@execute
                }

                unloadInternal()
                val ptr = nativeLoadModel(file.absolutePath, effectiveNCtx, nThreads, nGpuLayers)
                if (ptr == 0L) {
                    call.reject("llama.cpp failed to load GGUF model")
                    return@execute
                }
                nativeCtxPtr = ptr
                loadedModelPath = file.absolutePath

                val res = JSObject()
                res.put("loaded", true)
                res.put("residentRamMb", file.length() / (1024L * 1024L))
                res.put("effectiveContextTokens", effectiveNCtx)
                call.resolve(res)
            } catch (t: Throwable) {
                call.reject("Failed loading local model: ${t.message}")
            }
        }
    }

    @PluginMethod
    fun generateStream(call: PluginCall) {
        val reqId = call.getString("requestId")?.trim()
        if (reqId.isNullOrEmpty()) {
            return call.reject("requestId required")
        }
        val systemPrompt = call.getString("systemPrompt") ?: ""
        val msgArray: JSArray = call.getArray("messages") ?: return call.reject("messages required")
        val maxTokens = (call.getInt("maxTokens", 512) ?: 512).coerceIn(1, 2048)
        val temp = (call.getFloat("temperature", 0.0f) ?: 0.0f).coerceIn(0.0f, 2.0f)

        val rolesList = ArrayList<String>(msgArray.length())
        val contentsList = ArrayList<String>(msgArray.length())
        for (i in 0 until msgArray.length()) {
            val item = msgArray.optJSONObject(i) ?: continue
            val role = item.optString("role", "")
            val content = item.optString("content", "")
            if (role.isNotEmpty() && content.isNotEmpty()) {
                rolesList.add(role)
                contentsList.add(content)
            }
        }
        if (rolesList.isEmpty()) {
            return call.reject("messages must contain at least one non-empty message")
        }
        if (nativeCtxPtr == 0L) {
            return call.reject("No local model loaded")
        }

        val roles = rolesList.toTypedArray()
        val contents = contentsList.toTypedArray()

        val cancelled = generationRequests.register(reqId)
            ?: return call.reject("Duplicate local generation requestId")
        val generate = Runnable {
            val ptr = nativeCtxPtr
            val t0 = System.nanoTime()
            var count = 0
            try {
                if (ptr != 0L && !cancelled.get()) {
                    nativeGenerate(
                        ptr,
                        systemPrompt,
                        roles,
                        contents,
                        maxTokens,
                        temp,
                        object : TokenCallback {
                            override fun onToken(token: String): Boolean {
                                if (cancelled.get()) return false
                                count++
                                val ev = JSObject().apply {
                                    put("requestId", reqId)
                                    put("token", token)
                                    put("done", false)
                                }
                                notifyListeners("token", ev)
                                return !cancelled.get()
                            }
                        }
                    )
                }
            } catch (error: RuntimeException) {
                cancelled.set(true)
            } finally {
                val wasCancelled = generationRequests.finish(reqId)
                val secs = (System.nanoTime() - t0) / 1e9
                val doneEv = JSObject().apply {
                    put("requestId", reqId)
                    put("token", "")
                    put("done", true)
                    put("cancelled", wasCancelled || ptr == 0L)
                    put("tokensPerSec", if (secs > 0.0) count / secs else 0.0)
                }
                notifyListeners("token", doneEv)
            }
        }
        try {
            worker.execute(generate)
        } catch (error: RejectedExecutionException) {
            generationRequests.finish(reqId)
            return call.reject("Local generation worker unavailable")
        }
        call.resolve(JSObject().apply { put("requestId", reqId) })
    }

    @PluginMethod
    fun cancelGeneration(call: PluginCall) {
        val reqId = call.getString("requestId")?.trim()
        if (reqId.isNullOrEmpty()) return call.reject("requestId required")
        generationRequests.cancel(reqId)
        call.resolve()
    }

    @PluginMethod
    fun unloadModel(call: PluginCall) {
        generationRequests.cancelAll()
        worker.execute {
            unloadInternal()
            call.resolve()
        }
    }

    private fun unloadInternal() {
        val ptr = nativeCtxPtr
        if (ptr != 0L) {
            nativeCtxPtr = 0L
            loadedModelPath = null
            nativeUnloadModel(ptr)
        }
    }

    private fun readMemoryInfo(): ActivityManager.MemoryInfo {
        val am = context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
        val mi = ActivityManager.MemoryInfo()
        am.getMemoryInfo(mi)
        return mi
    }

    private fun isWifiConnected(): Boolean {
        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val active = cm.activeNetwork ?: return false
        val caps = cm.getNetworkCapabilities(active) ?: return false
        return caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
    }

    private fun modelsDir(): File = File(context.filesDir, MODELS_DIR)

    private fun sidecarFor(modelFile: File): File = File(modelFile.parentFile, "${modelFile.name}.sha256")

    private fun resolveModelFile(modelId: String): File {
        val dir = modelsDir()
        val refFile = File(dir, "$modelId.ref")
        if (refFile.isFile) {
            val recordedName = LocalLLMGuards.sanitizeArtifactName(
                runCatching { refFile.readText(Charsets.UTF_8) }.getOrNull()
            )
            if (recordedName != null) {
                return File(dir, recordedName)
            }
        }
        val byId = File(dir, "$modelId.gguf")
        if (byId.isFile) return byId
        if (modelId == QWEN25_15B_ID) {
            val qwen = File(dir, QWEN25_15B_FILENAME)
            if (qwen.isFile) return qwen
        }
        if (modelId == PHI4_MINI_ID) {
            val phi4 = File(dir, PHI4_MINI_FILENAME)
            if (phi4.isFile) return phi4
        }
        return byId
    }

    private fun buildModelStatus(modelId: String, modelFile: File): JSObject {
        val installed = modelFile.isFile && modelFile.length() > 0L
        val verified = installed && LocalLLMGuards.hasValidSidecar(sidecarFor(modelFile))
        val isLoaded = installed && nativeCtxPtr != 0L && loadedModelPath == modelFile.absolutePath
        val residentMb = if (isLoaded) modelFile.length() / (1024L * 1024L) else 0L

        return JSObject().apply {
            put("installed", installed)
            put("modelId", modelId)
            put("path", if (installed) modelFile.absolutePath else null)
            put("sizeBytes", if (installed) modelFile.length() else 0L)
            put("sha256Verified", verified)
            put("loaded", isLoaded)
            put("residentRamMb", residentMb)
        }
    }

    private fun emitDownloadProgress(
        modelId: String,
        bytesDownloaded: Long,
        totalBytes: Long,
        phase: String,
        error: String?
    ) {
        val ev = JSObject().apply {
            put("modelId", modelId)
            put("bytesDownloaded", bytesDownloaded)
            put("totalBytes", totalBytes)
            put("phase", phase)
            if (error != null) {
                put("error", error)
            }
        }
        notifyListeners("downloadProgress", ev)
    }

    private fun openHttpsWithRedirects(initialUrl: String): HttpURLConnection {
        var currentUrl = initialUrl
        for (hop in 0 until MAX_REDIRECTS) {
            if (!currentUrl.startsWith("https://")) {
                throw SecurityException("Refusing non-HTTPS redirect: $currentUrl")
            }
            val conn = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
                instanceFollowRedirects = false
                connectTimeout = 20_000
                readTimeout = 30_000
                requestMethod = "GET"
                setRequestProperty("User-Agent", "MIRA-Android/1.2")
            }
            val code = conn.responseCode
            if (code == HttpURLConnection.HTTP_MOVED_PERM ||
                code == HttpURLConnection.HTTP_MOVED_TEMP ||
                code == HttpURLConnection.HTTP_SEE_OTHER ||
                code == 307 ||
                code == 308
            ) {
                val loc = conn.getHeaderField("Location")
                conn.disconnect()
                if (loc.isNullOrBlank()) {
                    throw IllegalStateException("HTTP $code redirect missing Location")
                }
                currentUrl = URL(URL(currentUrl), loc).toString()
                continue
            }
            return conn
        }
        throw IllegalStateException("Too many HTTP redirects downloading model")
    }
}
