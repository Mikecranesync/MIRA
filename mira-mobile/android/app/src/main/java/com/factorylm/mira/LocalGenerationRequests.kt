package com.factorylm.mira

import java.util.concurrent.atomic.AtomicBoolean

/** Cancellation belongs to an individual queued or running native generation. */
internal class LocalGenerationRequests {
    private val pending = mutableMapOf<String, AtomicBoolean>()

    @Synchronized
    fun register(requestId: String): AtomicBoolean? {
        if (requestId in pending) return null
        return AtomicBoolean(false).also { pending[requestId] = it }
    }

    @Synchronized
    fun cancel(requestId: String) {
        pending[requestId]?.set(true)
    }

    @Synchronized
    fun cancelAll() {
        pending.values.forEach { it.set(true) }
    }

    @Synchronized
    fun finish(requestId: String): Boolean = pending.remove(requestId)?.get() != false
}
