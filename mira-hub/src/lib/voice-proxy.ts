import { NextResponse } from "next/server";
import type { Session } from "@/lib/auth/session";

export interface VoiceRouteContext {
  params: Promise<{ path: string[] }>;
}

export const MAX_VOICE_PROXY_BODY_BYTES = 8 * 1024 * 1024; // 8 MiB
const UPSTREAM_TIMEOUT_MS = 30_000;

const ALLOWED_PATH_PATTERNS: readonly RegExp[] = [
  /^settings$/,
  /^devices\/enroll$/,
  /^sessions$/,
  /^sessions\/[^/]+$/,
  /^sessions\/[^/]+\/end$/,
  /^sessions\/[^/]+\/ticket$/,
  /^attempts\/cancel$/,
  /^jobs$/,
  /^jobs\/[^/]+$/,
  /^jobs\/[^/]+\/escalate-hold$/,
  /^jobs\/[^/]+\/external-latch\/clear$/,
  /^jobs\/[^/]+\/lease\/reserve$/,
  /^jobs\/[^/]+\/lease\/release$/,
  /^jobs\/[^/]+\/operations$/,
  /^jobs\/[^/]+\/spoken-correction$/,
  /^jobs\/[^/]+\/correction-fence\/clear$/,
  /^jobs\/[^/]+\/attachments$/,
  /^jobs\/[^/]+\/passdown-draft\/confirm$/,
  /^jobs\/[^/]+\/passdown-draft\/correct-model$/,
  /^jobs\/[^/]+\/stop-playback$/,
  /^jobs\/[^/]+\/preview$/,
  /^jobs\/[^/]+\/share-shift$/,
  /^jobs\/[^/]+\/approve-management-report$/,
  /^jobs\/[^/]+\/revoke$/,
  /^recovery\/reconcile$/,
];

/**
 * Only these client-supplied headers are forwarded to the internal voice service.
 * Identity, role, entitlement, site, and hub-secret headers are NEVER forwarded
 * from the client — they are injected exclusively from the verified Hub session.
 */
const FORWARDED_CLIENT_HEADERS: readonly string[] = [
  "x-mira-device-id",
  "x-mira-device-nonce",
  "x-mira-device-signature",
  "if-match",
  "idempotency-key",
  "content-type",
];

function isSafePathSegment(segment: string): boolean {
  if (!segment || segment === "." || segment === "..") return false;
  if (/[\\/?#\r\n\0]/.test(segment)) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    return false;
  }
  if (!decoded || decoded === "." || decoded === "..") return false;
  if (decoded.includes("..") || /[\\/?#\r\n\0]/.test(decoded)) return false;
  return true;
}

export function resolveAllowedVoiceSubpath(pathSegments: string[]): string | null {
  if (!Array.isArray(pathSegments) || pathSegments.length === 0) {
    return null;
  }
  for (const segment of pathSegments) {
    if (!isSafePathSegment(segment)) {
      return null;
    }
  }
  const subpath = pathSegments.join("/");
  return ALLOWED_PATH_PATTERNS.some((pattern) => pattern.test(subpath)) ? subpath : null;
}

function buildUpstreamHeaders(req: Request, session: Session): Headers {
  const headers = new Headers();

  for (const name of FORWARDED_CLIENT_HEADERS) {
    const val = req.headers.get(name);
    if (val !== null) {
      headers.set(name, val);
    }
  }

  headers.set("x-mira-tenant-id", session.tenantId);
  headers.set("x-mira-user-id", session.userId);
  headers.set("x-mira-roles", session.role);
  headers.set("x-mira-entitled", "true");
  headers.set("x-mira-site-id", "site-default");
  headers.set("x-mira-hub-secret", process.env.MIRA_VOICE_INTERNAL_SECRET ?? "");

  return headers;
}

async function readBoundedRawBody(req: Request, maxBytes: number): Promise<ArrayBuffer | null> {
  const contentLengthHeader = req.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return null;
    }
  }

  if (!req.body) {
    const buf = await req.arrayBuffer();
    return buf.byteLength > maxBytes ? null : buf;
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged.buffer;
}

export async function proxyVoiceRequest(
  req: Request,
  session: Session,
  pathSegments: string[],
): Promise<Response> {
  const subpath = resolveAllowedVoiceSubpath(pathSegments);
  if (!subpath) {
    return NextResponse.json(
      { detail: "VOICE_ROUTE_NOT_FOUND" },
      { status: 404, headers: { "Cache-Control": "no-store" } },
    );
  }

  const upstreamBase = (process.env.MIRA_VOICE_INTERNAL_URL ?? "").trim().replace(/\/+$/, "");
  if (!upstreamBase) {
    return NextResponse.json(
      { detail: "VOICE_UPSTREAM_UNCONFIGURED" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }

  const method = req.method.toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD";
  let rawBody: ArrayBuffer | undefined;
  if (hasBody) {
    const bounded = await readBoundedRawBody(req, MAX_VOICE_PROXY_BODY_BYTES);
    if (bounded === null) {
      return NextResponse.json(
        { detail: "VOICE_PAYLOAD_TOO_LARGE" },
        { status: 413, headers: { "Cache-Control": "no-store" } },
      );
    }
    rawBody = bounded;
  }

  const targetUrl = `${upstreamBase}/api/voice/${subpath}`;
  let upstreamRes: Response;
  let body: ArrayBuffer | null = null;
  try {
    upstreamRes = await fetch(targetUrl, {
      method,
      headers: buildUpstreamHeaders(req, session),
      body: rawBody,
      redirect: "manual",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (upstreamRes.status !== 204 && upstreamRes.status !== 304) {
      body = await upstreamRes.arrayBuffer();
    }
  } catch {
    return NextResponse.json(
      { detail: "VOICE_UPSTREAM_UNAVAILABLE" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }

  const responseHeaders = new Headers();
  responseHeaders.set(
    "Content-Type",
    upstreamRes.headers.get("content-type") ?? "application/json",
  );
  const etag = upstreamRes.headers.get("etag");
  if (etag !== null) {
    responseHeaders.set("ETag", etag);
  }
  responseHeaders.set("Cache-Control", "no-store");

  return new Response(body, {
    status: upstreamRes.status,
    headers: responseHeaders,
  });
}
