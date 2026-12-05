/**
 * Stage 1 direct photo-to-OpenAI-vision tests.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DIRECT_PHOTO_VISION_MAX_BYTES,
  directPhotoVisionEnabled,
  loadPhotoDataUrl,
  withDirectPhotoForProvider,
} from "../photo-vision-messages";
import { IMAGE_PART_MAX_TOKENS_BY_MODEL } from "../openai-run-budget";

const TENANT = "11111111-1111-4111-8111-111111111111";
const FILE_ID = "22222222-2222-4222-8222-222222222222";
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SVG_BYTES = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>");

const ENV = { ...process.env };
afterEach(() => {
  process.env = { ...ENV };
});

describe("directPhotoVisionEnabled", () => {
  it("defaults to true and honors MIRA_DIRECT_PHOTO_VISION=0 kill switch", () => {
    delete process.env.MIRA_DIRECT_PHOTO_VISION;
    expect(directPhotoVisionEnabled()).toBe(true);
    process.env.MIRA_DIRECT_PHOTO_VISION = "0";
    expect(directPhotoVisionEnabled()).toBe(false);
  });
});

describe("loadPhotoDataUrl", () => {
  it("loads a valid JPEG or PNG and derives MIME from magic bytes", async () => {
    const client = {
      query: vi.fn(async () => ({ rows: [{ content: JPEG_BYTES, size_bytes: JPEG_BYTES.length }] })),
    };
    const res = await loadPhotoDataUrl(client as never, TENANT, FILE_ID);
    expect(client.query).toHaveBeenCalledWith(expect.stringContaining("tenant_id = $2::uuid"), [FILE_ID, TENANT]);
    expect(res).toEqual({
      dataUrl: `data:image/jpeg;base64,${JPEG_BYTES.toString("base64")}`,
      mimeType: "image/jpeg",
      bytes: JPEG_BYTES.length,
    });

    const pngClient = {
      query: vi.fn(async () => ({ rows: [{ content: PNG_BYTES, size_bytes: PNG_BYTES.length }] })),
    };
    const pngRes = await loadPhotoDataUrl(pngClient as never, TENANT, FILE_ID);
    expect(pngRes?.mimeType).toBe("image/png");
  });

  it("rejects non-raster bytes (SVG), oversized payloads, missing rows, and non-UUID ids", async () => {
    const svgClient = { query: vi.fn(async () => ({ rows: [{ content: SVG_BYTES, size_bytes: SVG_BYTES.length }] })) };
    expect(await loadPhotoDataUrl(svgClient as never, TENANT, FILE_ID)).toBeNull();

    const bigBuf = Buffer.concat([JPEG_BYTES, Buffer.alloc(DIRECT_PHOTO_VISION_MAX_BYTES)]);
    const bigClient = { query: vi.fn(async () => ({ rows: [{ content: bigBuf, size_bytes: bigBuf.length }] })) };
    expect(await loadPhotoDataUrl(bigClient as never, TENANT, FILE_ID)).toBeNull();

    const emptyClient = { query: vi.fn(async () => ({ rows: [] })) };
    expect(await loadPhotoDataUrl(emptyClient as never, TENANT, FILE_ID)).toBeNull();
    expect(await loadPhotoDataUrl(emptyClient as never, "not-a-uuid", FILE_ID)).toBeNull();
    expect(emptyClient.query).not.toHaveBeenCalledTimes(2);
  });
});

describe("withDirectPhotoForProvider", () => {
  const baseMessages = [
    { role: "system", content: "You are MIRA." },
    { role: "user", content: "Earlier question" },
    { role: "assistant", content: "Earlier answer" },
    { role: "user", content: "What fault is on this screen?" },
  ];
  const dataUrl = `data:image/jpeg;base64,${JPEG_BYTES.toString("base64")}`;

  it("attaches image_url to the final user message for OpenAI gpt-5.4-mini with verified token bound", () => {
    const shaped = withDirectPhotoForProvider(baseMessages, { name: "OpenAI", model: "gpt-5.4-mini" }, dataUrl);
    expect(shaped.attachedImage).toBe(true);
    expect(shaped.extraImageTokens).toBe(IMAGE_PART_MAX_TOKENS_BY_MODEL["gpt-5.4-mini"]);
    expect(shaped.messages[0]).toEqual(baseMessages[0]);
    expect(shaped.messages[1]).toEqual(baseMessages[1]);
    expect(shaped.messages[3]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "What fault is on this screen?" },
        { type: "image_url", image_url: { url: dataUrl } },
      ],
    });
  });

  it("keeps text-only messages for non-OpenAI fallback providers, unverified OpenAI models, and turns without a photo", () => {
    for (const provider of [
      { name: "OpenRouter", model: "meta-llama/llama-3.3-70b-instruct" },
      { name: "Groq", model: "openai/gpt-oss-120b" },
      { name: "Together", model: "meta-llama/Llama-3.3-70B-Instruct-Turbo" },
      { name: "OpenAI", model: "gpt-unverified-future" },
    ]) {
      const res = withDirectPhotoForProvider(baseMessages, provider, dataUrl);
      expect(res.attachedImage).toBe(false);
      expect(res.extraImageTokens).toBe(0);
      expect(res.messages).toBe(baseMessages);
    }

    const noPhoto = withDirectPhotoForProvider(baseMessages, { name: "OpenAI", model: "gpt-5.4-mini" }, null);
    expect(noPhoto.attachedImage).toBe(false);
    expect(noPhoto.extraImageTokens).toBe(0);
    expect(noPhoto.messages).toBe(baseMessages);
  });
});
