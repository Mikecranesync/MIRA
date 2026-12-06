package com.factorylm.mira

import java.io.File
import java.io.FileInputStream
import java.security.MessageDigest
import java.util.Locale

/**
 * Pure JVM memory, context-window, storage, and SHA-256 verification guards
 * for on-device GGUF models (Samsung Galaxy Tab S9 FE 6 GB target).
 *
 * Kept free of Android framework imports so unit tests run directly on the JVM.
 */
object LocalLLMGuards {
    const val LOW_RAM_THRESHOLD_MB = 6500L
    const val LOW_RAM_MAX_MODEL_BYTES = 1_500_000_000L
    const val HIGH_RAM_MAX_MODEL_BYTES = 4_800_000_000L
    const val MIN_AVAILABLE_RAM_BYTES = 1_200_000_000L
    const val STORAGE_SAFETY_MARGIN_BYTES = 512_000_000L
    const val LOW_RAM_MAX_N_CTX = 1024
    const val HIGH_RAM_MAX_N_CTX = 8192
    const val MIN_N_CTX = 256
    const val DEFAULT_N_THREADS = 4

    private val SHA256_REGEX = Regex("^[0-9a-f]{64}$")
    private val MODEL_ID_REGEX = Regex("^[a-zA-Z0-9._-]{1,64}$")

    @JvmStatic
    fun recommendedMaxModelBytes(totalRamMb: Long): Long =
        if (totalRamMb <= LOW_RAM_THRESHOLD_MB) LOW_RAM_MAX_MODEL_BYTES else HIGH_RAM_MAX_MODEL_BYTES

    @JvmStatic
    fun clampContextTokens(requestedNCtx: Int, totalRamMb: Long): Int {
        val maxAllowed = if (totalRamMb <= LOW_RAM_THRESHOLD_MB) LOW_RAM_MAX_N_CTX else HIGH_RAM_MAX_N_CTX
        return requestedNCtx.coerceIn(MIN_N_CTX, maxAllowed)
    }

    @JvmStatic
    fun validateLoadPreconditions(
        fileSizeBytes: Long,
        totalRamMb: Long,
        availRamBytes: Long,
        isLowMemory: Boolean
    ): String? {
        if (fileSizeBytes <= 0L) {
            return "Model file is empty"
        }
        val maxBytes = recommendedMaxModelBytes(totalRamMb)
        if (fileSizeBytes > maxBytes) {
            return "Model (${fileSizeBytes} bytes) exceeds safe RAM limit (${maxBytes} bytes) for ${totalRamMb} MB device"
        }
        if (isLowMemory) {
            return "Device is currently under Android low-memory pressure"
        }
        if (availRamBytes < MIN_AVAILABLE_RAM_BYTES) {
            return "Insufficient available RAM (${availRamBytes} bytes < ${MIN_AVAILABLE_RAM_BYTES} bytes required)"
        }
        return null
    }

    @JvmStatic
    fun validateDownloadStorage(
        modelSizeBytes: Long,
        totalRamMb: Long,
        freeStorageBytes: Long
    ): String? {
        if (modelSizeBytes <= 0L) {
            return "Model size must be positive"
        }
        val maxBytes = recommendedMaxModelBytes(totalRamMb)
        if (modelSizeBytes > maxBytes) {
            return "Model (${modelSizeBytes} bytes) exceeds safe RAM limit (${maxBytes} bytes) for ${totalRamMb} MB device"
        }
        val requiredStorage = modelSizeBytes + STORAGE_SAFETY_MARGIN_BYTES
        if (freeStorageBytes < requiredStorage) {
            return "Insufficient free storage (${freeStorageBytes} bytes < ${requiredStorage} bytes required)"
        }
        return null
    }

    @JvmStatic
    fun isValidSha256Hex(digest: String?): Boolean {
        if (digest == null) return false
        return SHA256_REGEX.matches(digest.trim().lowercase(Locale.US))
    }

    @JvmStatic
    fun sanitizeArtifactName(raw: String?): String? {
        if (raw == null) return null
        val trimmed = raw.trim()
        if (trimmed.isEmpty() || trimmed == "." || trimmed == ".." || trimmed.contains("..")) {
            return null
        }
        return if (MODEL_ID_REGEX.matches(trimmed)) trimmed else null
    }

    @JvmStatic
    fun sha256Hex(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        val buf = ByteArray(65536)
        FileInputStream(file).use { input ->
            while (true) {
                val read = input.read(buf)
                if (read <= 0) break
                digest.update(buf, 0, read)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    @JvmStatic
    fun hasValidSidecar(sidecarFile: File): Boolean {
        if (!sidecarFile.isFile) return false
        return isValidSha256Hex(runCatching { sidecarFile.readText(Charsets.UTF_8) }.getOrNull())
    }

    @JvmStatic
    fun finalizeVerifiedDownload(
        partFile: File,
        targetFile: File,
        sidecarFile: File,
        expectedSha256: String,
        computedSha256: String
    ): Boolean {
        val expected = expectedSha256.trim().lowercase(Locale.US)
        val actual = computedSha256.trim().lowercase(Locale.US)
        if (!isValidSha256Hex(expected) || expected != actual || !partFile.isFile) {
            partFile.delete()
            return false
        }
        targetFile.parentFile?.mkdirs()
        if (targetFile.exists() && !targetFile.delete()) {
            partFile.delete()
            return false
        }
        if (!partFile.renameTo(targetFile)) {
            partFile.delete()
            return false
        }
        sidecarFile.writeText(actual, Charsets.UTF_8)
        return true
    }

    @JvmStatic
    fun verifyInstalledModelIntegrity(
        modelFile: File,
        sidecarFile: File,
        expectedSha256: String? = null
    ): String? {
        if (!modelFile.isFile || modelFile.length() <= 0L) {
            return "Model file missing or empty: ${modelFile.name}"
        }
        if (!sidecarFile.isFile) {
            return "Model SHA-256 sidecar missing for ${modelFile.name}"
        }
        val recorded = runCatching { sidecarFile.readText(Charsets.UTF_8).trim().lowercase(Locale.US) }
            .getOrNull()
        if (!isValidSha256Hex(recorded)) {
            return "Model SHA-256 sidecar invalid for ${modelFile.name}"
        }
        if (expectedSha256 != null) {
            val expected = expectedSha256.trim().lowercase(Locale.US)
            if (!isValidSha256Hex(expected) || recorded != expected) {
                return "Model SHA-256 mismatch against expected digest"
            }
        }
        val actual = sha256Hex(modelFile)
        if (actual != recorded) {
            return "Model SHA-256 integrity check failed (expected $recorded, got $actual)"
        }
        return null
    }
}
