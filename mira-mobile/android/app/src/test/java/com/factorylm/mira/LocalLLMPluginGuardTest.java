package com.factorylm.mira;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class LocalLLMPluginGuardTest {

    private static final long TAB_S9_FE_RAM_MB = 6000L;
    private static final long HIGH_RAM_TABLET_MB = 12000L;
    private static final long QWEN25_15B_EXACT_BYTES = 986_048_768L;
    private static final long QWEN25_15B_UPPER_BYTES = 1_120_000_000L;
    private static final long PHI4_MINI_BYTES = 2_491_874_688L;

    @Rule
    public TemporaryFolder tmp = new TemporaryFolder();

    @Test
    public void lowRamThresholdCapsModelBytesAt1500Mb() {
        assertEquals(1_500_000_000L, LocalLLMGuards.recommendedMaxModelBytes(TAB_S9_FE_RAM_MB));
        assertEquals(1_500_000_000L, LocalLLMGuards.recommendedMaxModelBytes(6500L));
        assertEquals(4_800_000_000L, LocalLLMGuards.recommendedMaxModelBytes(HIGH_RAM_TABLET_MB));
    }

    @Test
    public void contextTokensClampedTo1024OnSixGbDevices() {
        assertEquals(1024, LocalLLMGuards.clampContextTokens(4096, TAB_S9_FE_RAM_MB));
        assertEquals(1024, LocalLLMGuards.clampContextTokens(2048, TAB_S9_FE_RAM_MB));
        assertEquals(1024, LocalLLMGuards.clampContextTokens(1024, TAB_S9_FE_RAM_MB));
        assertEquals(512, LocalLLMGuards.clampContextTokens(512, TAB_S9_FE_RAM_MB));
        assertEquals(256, LocalLLMGuards.clampContextTokens(64, TAB_S9_FE_RAM_MB));
        assertEquals(2048, LocalLLMGuards.clampContextTokens(2048, HIGH_RAM_TABLET_MB));
        assertEquals(4096, LocalLLMGuards.clampContextTokens(4096, HIGH_RAM_TABLET_MB));
    }

    @Test
    public void loadPreconditionsAcceptQwenOnSixGbAndPhi4OnTwelveGb() {
        assertNull(
            LocalLLMGuards.validateLoadPreconditions(
                QWEN25_15B_EXACT_BYTES,
                TAB_S9_FE_RAM_MB,
                2_400_000_000L,
                false
            )
        );
        assertNull(
            LocalLLMGuards.validateLoadPreconditions(
                QWEN25_15B_UPPER_BYTES,
                TAB_S9_FE_RAM_MB,
                2_400_000_000L,
                false
            )
        );

        // 6 GB device rejects 2.49 GB phi4-mini
        assertNotNull(
            LocalLLMGuards.validateLoadPreconditions(
                PHI4_MINI_BYTES,
                TAB_S9_FE_RAM_MB,
                2_400_000_000L,
                false
            )
        );

        // 12 GB device allows 2.49 GB phi4-mini
        assertNull(
            LocalLLMGuards.validateLoadPreconditions(
                PHI4_MINI_BYTES,
                HIGH_RAM_TABLET_MB,
                4_000_000_000L,
                false
            )
        );

        assertNotNull(
            LocalLLMGuards.validateLoadPreconditions(
                QWEN25_15B_EXACT_BYTES,
                TAB_S9_FE_RAM_MB,
                900_000_000L,
                false
            )
        );
        assertNotNull(
            LocalLLMGuards.validateLoadPreconditions(
                QWEN25_15B_EXACT_BYTES,
                TAB_S9_FE_RAM_MB,
                2_400_000_000L,
                true
            )
        );
    }

    @Test
    public void downloadStorageGuardEnforcesSafetyMargin() {
        assertNull(
            LocalLLMGuards.validateDownloadStorage(
                QWEN25_15B_EXACT_BYTES,
                TAB_S9_FE_RAM_MB,
                QWEN25_15B_EXACT_BYTES + 600_000_000L
            )
        );
        assertNotNull(
            LocalLLMGuards.validateDownloadStorage(
                QWEN25_15B_EXACT_BYTES,
                TAB_S9_FE_RAM_MB,
                QWEN25_15B_EXACT_BYTES + 100_000_000L
            )
        );
        assertNotNull(
            LocalLLMGuards.validateDownloadStorage(
                PHI4_MINI_BYTES,
                TAB_S9_FE_RAM_MB,
                PHI4_MINI_BYTES + 600_000_000L
            )
        );
        assertNull(
            LocalLLMGuards.validateDownloadStorage(
                PHI4_MINI_BYTES,
                HIGH_RAM_TABLET_MB,
                PHI4_MINI_BYTES + 600_000_000L
            )
        );
    }

    @Test
    public void sha256DownloadFinalizationDeletesPartOnMismatchAndAcceptsValidMatch() throws Exception {
        File dir = tmp.newFolder("models");
        File part = new File(dir, "phi4.gguf.part");
        File target = new File(dir, "phi4.gguf");
        File sidecar = new File(dir, "phi4.gguf.sha256");

        byte[] payload = "phi4-gguf-test-payload".getBytes(StandardCharsets.UTF_8);
        Files.write(part.toPath(), payload);
        String actualSha = LocalLLMGuards.sha256Hex(part);

        // Mismatch deletes .part and refuses to promote target
        String wrongSha = "0".repeat(64);
        assertFalse(LocalLLMGuards.finalizeVerifiedDownload(part, target, sidecar, wrongSha, actualSha));
        assertFalse(part.exists());
        assertFalse(target.exists());
        assertFalse(sidecar.exists());

        // Matching SHA-256 promotes .part atomically and writes .sha256 sidecar
        Files.write(part.toPath(), payload);
        assertTrue(LocalLLMGuards.finalizeVerifiedDownload(part, target, sidecar, actualSha, actualSha));
        assertFalse(part.exists());
        assertTrue(target.exists());
        assertTrue(sidecar.exists());
        assertNull(LocalLLMGuards.verifyInstalledModelIntegrity(target, sidecar, actualSha));

        // Tampering with model bytes fails integrity verification
        Files.write(target.toPath(), "tampered-bytes".getBytes(StandardCharsets.UTF_8));
        assertNotNull(LocalLLMGuards.verifyInstalledModelIntegrity(target, sidecar, actualSha));
    }

    @Test
    public void artifactNameSanitizerRejectsPathTraversal() {
        assertNull(LocalLLMGuards.sanitizeArtifactName("../etc/passwd"));
        assertNull(LocalLLMGuards.sanitizeArtifactName("foo/bar.gguf"));
        assertNull(LocalLLMGuards.sanitizeArtifactName(".."));
        assertEquals("phi4-mini-q4", LocalLLMGuards.sanitizeArtifactName("phi4-mini-q4"));
        assertEquals("qwen2.5-1.5b-q4", LocalLLMGuards.sanitizeArtifactName("qwen2.5-1.5b-q4"));
    }
}
