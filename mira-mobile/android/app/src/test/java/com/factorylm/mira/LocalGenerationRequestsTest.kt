package com.factorylm.mira

import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit.SECONDS
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LocalGenerationRequestsTest {
    @Test
    fun queuedGenerationSurvivesCancellationAndLateCancelOfEarlierRequest() {
        val requests = LocalGenerationRequests()
        val worker = Executors.newSingleThreadExecutor()
        val firstStarted = CountDownLatch(1)
        val secondStarted = CountDownLatch(1)
        val releaseFirst = CountDownLatch(1)
        val releaseSecond = CountDownLatch(1)
        try {
            val first = checkNotNull(requests.register("A"))
            assertNull(requests.register("A"))
            val firstResult = worker.submit<Boolean> {
                firstStarted.countDown()
                check(releaseFirst.await(5, SECONDS))
                first.get() && requests.finish("A")
            }
            assertTrue(firstStarted.await(5, SECONDS))
            requests.cancel("A")
            val second = checkNotNull(requests.register("B"))
            val secondResult = worker.submit<Boolean> {
                secondStarted.countDown()
                check(releaseSecond.await(5, SECONDS))
                second.get() || requests.finish("B")
            }
            releaseFirst.countDown()
            assertTrue(firstResult.get(5, SECONDS))
            assertTrue(secondStarted.await(5, SECONDS))
            requests.cancel("A")
            releaseSecond.countDown()
            assertFalse(secondResult.get(5, SECONDS))
        } finally {
            releaseFirst.countDown()
            releaseSecond.countDown()
            worker.shutdownNow()
        }
    }

    @Test
    fun lifecycleCancellationCancelsAllPendingGenerations() {
        val requests = LocalGenerationRequests()
        val first = checkNotNull(requests.register("A"))
        val second = checkNotNull(requests.register("B"))
        requests.cancelAll()
        assertTrue(first.get())
        assertTrue(second.get())
        assertTrue(requests.finish("A"))
        assertTrue(requests.finish("B"))
        assertFalse(checkNotNull(requests.register("C")).get())
    }
}
