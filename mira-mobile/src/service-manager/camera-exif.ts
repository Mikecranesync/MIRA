import { sha256Bytes } from "./local-storage";

export interface SanitizedJpegResult {
  readonly dataUrl: string;
  readonly base64: string;
  readonly contentType: "image/jpeg";
  readonly sha256: string;
  readonly sizeBytes: number;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function base64ToUint8Array(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/g, "");
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    const slice = bytes.subarray(i, Math.min(i + step, bytes.length));
    let chunk = "";
    for (let j = 0; j < slice.length; j += 1) {
      chunk += String.fromCharCode(slice[j]);
    }
    chunks.push(chunk);
  }
  return btoa(chunks.join(""));
}

/**
 * Strips EXIF/GPS/XMP APP1 (0xFF 0xE1) and COM (0xFF 0xFE) metadata segments
 * from raw JPEG bytes while preserving SOI, image tables, scan data, and EOI.
 */
export function stripJpegExifApp1(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return bytes;
  }

  const parts: Uint8Array[] = [bytes.subarray(0, 2)];
  let offset = 2;

  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      // Unexpected byte — preserve remainder verbatim
      parts.push(bytes.subarray(offset));
      break;
    }

    // Skip padding 0xFF fill bytes
    let markerStart = offset;
    while (markerStart + 1 < bytes.length && bytes[markerStart + 1] === 0xff) {
      markerStart += 1;
    }
    if (markerStart + 1 >= bytes.length) {
      parts.push(bytes.subarray(offset));
      break;
    }

    const marker = bytes[markerStart + 1];
    // EOI (0xD9) or SOS (0xDA): copy remainder through end of image
    if (marker === 0xd9 || marker === 0xda) {
      parts.push(bytes.subarray(offset));
      break;
    }
    // Standalone markers without length (RST0..RST7, TEM)
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      parts.push(bytes.subarray(offset, markerStart + 2));
      offset = markerStart + 2;
      continue;
    }

    if (markerStart + 4 > bytes.length) {
      parts.push(bytes.subarray(offset));
      break;
    }
    const segLen = (bytes[markerStart + 2] << 8) | bytes[markerStart + 3];
    const segEnd = markerStart + 2 + segLen;
    if (segLen < 2 || segEnd > bytes.length) {
      parts.push(bytes.subarray(offset));
      break;
    }

    // Drop APP1 (EXIF/GPS/XMP), APP2 (ICC/MPF), APP13 (IPTC), COM (0xFE)
    const isMetadataSegment =
      marker === 0xe1 || marker === 0xe2 || marker === 0xed || marker === 0xfe;
    if (!isMetadataSegment) {
      parts.push(bytes.subarray(offset, segEnd));
    }
    offset = segEnd;
  }

  const totalLen = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

async function tryCanvasReencodeToJpeg(dataUrl: string, quality = 0.88): Promise<string | null> {
  if (typeof document === "undefined" || typeof Image === "undefined") return null;
  try {
    const probe = document.createElement("canvas");
    if (!probe || typeof probe.getContext !== "function" || !probe.getContext("2d")) {
      return null;
    }
  } catch {
    return null;
  }

  return new Promise<string | null>((resolve) => {
    const img = new Image();
    const timer = setTimeout(() => resolve(null), 2000);

    img.onload = () => {
      clearTimeout(timer);
      try {
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        if (!w || !h) {
          resolve(null);
          return;
        }
        const maxDim = 1600;
        const scale = Math.min(1, maxDim / Math.max(w, h));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(w * scale));
        canvas.height = Math.max(1, Math.round(h * scale));
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(null);
          return;
        }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const out = canvas.toDataURL("image/jpeg", quality);
        resolve(out.startsWith("data:image/jpeg;base64,") ? out : null);
      } catch {
        resolve(null);
      }
    };

    img.onerror = () => {
      clearTimeout(timer);
      resolve(null);
    };

    img.src = dataUrl;
  });
}

function extractBase64FromDataUrl(dataUrl: string): string {
  const comma = dataUrl.indexOf(",");
  return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
}

/**
 * Re-encodes a captured image via `<canvas>` to JPEG (stripping EXIF/GPS) and
 * also runs a binary JPEG APP1 stripper as a belt-and-suspenders guarantee.
 */
export async function reencodeStripExifToJpeg(
  rawDataUrl: string,
  quality = 0.88,
): Promise<SanitizedJpegResult> {
  const canvasDataUrl = await tryCanvasReencodeToJpeg(rawDataUrl, quality);
  const sourceBase64 = extractBase64FromDataUrl(canvasDataUrl ?? rawDataUrl);
  const rawBytes = base64ToUint8Array(sourceBase64);
  const cleanBytes = stripJpegExifApp1(rawBytes);
  const cleanBase64 = uint8ArrayToBase64(cleanBytes);
  const sha256 = bytesToHex(sha256Bytes(cleanBytes));

  return {
    dataUrl: `data:image/jpeg;base64,${cleanBase64}`,
    base64: cleanBase64,
    contentType: "image/jpeg",
    sha256,
    sizeBytes: cleanBytes.byteLength,
  };
}

export async function fileToDataUrl(file: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error("Could not read selected image file."));
    reader.readAsDataURL(file);
  });
}
