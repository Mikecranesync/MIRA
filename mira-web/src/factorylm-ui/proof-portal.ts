/**
 * Canonical FactoryLM Proof Portal (/proof) & Self-Hosted Partner API Docs (/docs/*).
 *
 * Lives under `src/factorylm-ui/` (canonical adapter root) so new proof surfaces
 * never expand frozen legacy presentation trees, and decouples public partner API
 * docs + llms.txt crawler endpoints from private GitHub repository blob URLs.
 */
import { Hono } from "hono";
import { readFile } from "node:fs/promises";
import { hubOrigin, hubUrl, PRODUCTION_HUB_ORIGIN } from "../capabilities/hub-origin.js";

const PROOF_HTML_URL = new URL("./proof.html", import.meta.url);
const PUBLIC_DOCS_DIR = new URL("../../public/docs/", import.meta.url);
const MARKETING_NEXT_SITE_DIR = new URL("./marketing-next/site/", import.meta.url);

export const PARTNER_DOC_FILES: Readonly<Record<string, { readonly contentType: string }>> = {
  "FACTORYLM_API_AND_MCP_QUICKSTART.md": { contentType: "text/markdown; charset=utf-8" },
  "factorylm-partner-api-v1.openapi.yaml": { contentType: "application/yaml; charset=utf-8" },
  "factorylm-api-quickstart.md": { contentType: "text/markdown; charset=utf-8" },
};

const PRIVATE_REPO_DOC_PREFIXES = [
  "https://github.com/Mikecranesync/MIRA/blob/main/docs/developer/",
  "https://github.com/Mikecranesync/MIRA/blob/main/docs/partners/",
] as const;

const SELF_HOSTED_DOCS_PREFIX = "https://factorylm.com/docs/";

/** Rewrite legacy GitHub MIRA blob URLs for Partner API docs to self-hosted factorylm.com/docs/ URLs. */
export function rewritePrivateRepoDocLinks(text: string): string {
  let out = text;
  for (const prefix of PRIVATE_REPO_DOC_PREFIXES) {
    out = out.replaceAll(prefix, SELF_HOSTED_DOCS_PREFIX);
  }
  return out;
}

/** Load and environment-adjust the canonical /proof HTML document. */
export async function renderProofPortalHtml(): Promise<string> {
  const raw = await readFile(PROOF_HTML_URL, "utf8");
  if (hubOrigin() === PRODUCTION_HUB_ORIGIN) return raw;
  return raw
    .replaceAll(`${PRODUCTION_HUB_ORIGIN}/quickstart`, hubUrl("/quickstart"))
    .replaceAll(`${PRODUCTION_HUB_ORIGIN}/signup/`, hubUrl("/signup/"));
}

export function createProofAndDocsRouter(): Hono {
  const router = new Hono();

  // Ensure live /llms.txt and /llms-full.txt responses never leak private-bound
  // GitHub MIRA blob URLs, even while marketing-next static copies await manifest sync.
  router.use("*", async (c, next) => {
    const path = c.req.path;
    const method = c.req.method;
    if ((path !== "/llms.txt" && path !== "/llms-full.txt") || (method !== "GET" && method !== "HEAD")) {
      return next();
    }
    await next();
    if (c.res.status !== 200) return;

    if (method === "HEAD") {
      if (c.res.headers.get("x-factorylm-site")) {
        const currentLen = Number(c.res.headers.get("content-length"));
        if (Number.isFinite(currentLen) && currentLen > 0) {
          const fileName = path.slice(1);
          const rawStatic = await readFile(new URL(fileName, MARKETING_NEXT_SITE_DIR), "utf8").catch(() => null);
          if (rawStatic !== null) {
            const rewrittenStatic = rewritePrivateRepoDocLinks(rawStatic);
            const delta = Buffer.byteLength(rawStatic) - Buffer.byteLength(rewrittenStatic);
            if (delta !== 0) {
              const newLen = String(currentLen - delta);
              const headers = new Headers(c.res.headers);
              headers.set("content-length", newLen);
              c.res = new Response(null, { status: c.res.status, headers });
              c.res.headers.set("content-length", newLen);
            }
          }
        }
      }
      return;
    }

    const original = await c.res.text();
    const rewritten = rewritePrivateRepoDocLinks(original);
    const newLen = String(Buffer.byteLength(rewritten));
    const headers = new Headers(c.res.headers);
    headers.set("content-length", newLen);
    c.res = new Response(rewritten, { status: c.res.status, headers });
    c.res.headers.set("content-length", newLen);
  });

  // Canonical interactive /proof portal (GET + HEAD)
  const serveProof = async (method: string): Promise<Response> => {
    const html = await renderProofPortalHtml();
    const staging = hubOrigin() !== PRODUCTION_HUB_ORIGIN;
    const headers: Record<string, string> = {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": String(Buffer.byteLength(html)),
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
    };
    if (staging) headers["X-Robots-Tag"] = "noindex, nofollow";
    return new Response(method === "HEAD" ? null : html, { status: 200, headers });
  };

  router.get("/proof", () => serveProof("GET"));
  router.on("HEAD", "/proof", () => serveProof("HEAD"));
  router.get("/proof.html", (c) =>
    new Response(null, {
      status: 302,
      headers: { Location: "/proof" + new URL(c.req.url).search, "Cache-Control": "no-store" },
    }),
  );

  // Self-hosted Partner API & OpenAPI documentation (/docs/*) — strict allowlist
  const serveDoc = async (filename: string, method: string): Promise<Response | null> => {
    if (!Object.hasOwn(PARTNER_DOC_FILES, filename)) return null;
    const meta = PARTNER_DOC_FILES[filename];
    const bytes = await readFile(new URL(filename, PUBLIC_DOCS_DIR));
    return new Response(method === "HEAD" ? null : bytes, {
      status: 200,
      headers: {
        "Content-Type": meta.contentType,
        "Content-Length": String(bytes.byteLength),
        "Cache-Control": "public, max-age=86400",
        "X-Content-Type-Options": "nosniff",
      },
    });
  };

  router.get("/docs/:filename", async (c) => {
    const res = await serveDoc(c.req.param("filename"), "GET");
    return res ?? c.notFound();
  });

  router.on("HEAD", "/docs/:filename", async (c) => {
    const res = await serveDoc(c.req.param("filename"), "HEAD");
    return res ?? c.notFound();
  });

  return router;
}
