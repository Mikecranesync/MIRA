/**
 * Stage 1 direct photo-to-OpenAI-vision on notebook photo turns.
 *
 * When a technician attaches a photo to a chat turn (`visualEntry` already
 * server-verified against the tenant and notebook), pass the raster image
 * directly to the OpenAI answer model as an `image_url` multimodal content
 * part alongside the text context. Non-OpenAI fallback providers (OpenRouter,
 * Groq, Cerebras, Together) and unverified OpenAI models keep the exact
 * text-only messages (using the existing LOOK observation text).
 *
 * Budget safety: image input tokens are accounted for using the verified
 * per-model worst-case table (`imagePartMaxTokens` in `openai-run-budget.ts`)
 * rather than measuring the raw base64 byte length.
 */
import type { PoolClient } from "pg";
import { sniffImageFormat, type SniffedImageFormat } from "./image-format-sniff";
import { imagePartMaxTokens } from "./openai-run-budget";

/** Maximum raw image size inlined as a base64 data URI (4 MB). */
export const DIRECT_PHOTO_VISION_MAX_BYTES = 4 * 1024 * 1024;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SNIFFED_TO_MIME: Partial<Record<SniffedImageFormat, string>> = {
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
};

/** Default ON; set `MIRA_DIRECT_PHOTO_VISION=0` to disable without redeploy. */
export function directPhotoVisionEnabled(): boolean {
  return process.env.MIRA_DIRECT_PHOTO_VISION !== "0";
}

export type DirectPhotoAttachment = {
  dataUrl: string;
  mimeType: string;
  bytes: number;
};

/**
 * Load a server-verified tenant photo from `namespace_direct_uploads` and
 * return a validated `data:<mime>;base64,...` URI derived from magic bytes.
 * Fail-open: returns null on missing/invalid/oversized/non-raster files.
 */
export async function loadPhotoDataUrl(
  client: Pick<PoolClient, "query">,
  tenantId: string,
  fileId: string,
): Promise<DirectPhotoAttachment | null> {
  if (!UUID_RE.test(fileId) || !UUID_RE.test(tenantId)) return null;
  const res = await client.query<{ content: Buffer | Uint8Array | null; size_bytes: string | number | null }>(
    `SELECT content, size_bytes
       FROM namespace_direct_uploads
      WHERE id = $1::uuid AND tenant_id = $2::uuid`,
    [fileId, tenantId],
  );
  const row = res.rows[0];
  if (!row?.content) return null;
  const buf = Buffer.isBuffer(row.content) ? row.content : Buffer.from(row.content);
  if (buf.length === 0 || buf.length > DIRECT_PHOTO_VISION_MAX_BYTES) return null;
  const mimeType = SNIFFED_TO_MIME[sniffImageFormat(buf)];
  if (!mimeType) return null;
  return {
    dataUrl: `data:${mimeType};base64,${buf.toString("base64")}`,
    mimeType,
    bytes: buf.length,
  };
}

export type ProviderMessagesWithPhoto = {
  messages: unknown[];
  attachedImage: boolean;
  extraImageTokens: number;
};

/**
 * Shape `messages` for ONE cascade provider attempt.
 *
 * - Attaches `image_url` to the final `user` message ONLY when `provider.name === "OpenAI"`,
 *   `photoDataUrl` is present, and `imagePartMaxTokens(provider.model)` has a verified bound.
 * - Every other provider (or turns without a photo) receives the exact original `messages`
 *   array untouched with `attachedImage: false` and `extraImageTokens: 0`.
 */
export function withDirectPhotoForProvider(
  messages: ReadonlyArray<{ role: string; content: string }>,
  provider: { name: string; model: string },
  photoDataUrl: string | null,
): ProviderMessagesWithPhoto {
  if (!photoDataUrl || provider.name !== "OpenAI") {
    return { messages: messages as unknown[], attachedImage: false, extraImageTokens: 0 };
  }
  const perImage = imagePartMaxTokens(provider.model);
  if (perImage === null) {
    return { messages: messages as unknown[], attachedImage: false, extraImageTokens: 0 };
  }
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx === -1) {
    return { messages: messages as unknown[], attachedImage: false, extraImageTokens: 0 };
  }
  const shaped: unknown[] = messages.map((m, i) =>
    i === lastUserIdx
      ? {
          role: m.role,
          content: [
            { type: "text", text: m.content },
            { type: "image_url", image_url: { url: photoDataUrl } },
          ],
        }
      : m,
  );
  return {
    messages: shaped,
    attachedImage: true,
    extraImageTokens: perImage,
  };
}
