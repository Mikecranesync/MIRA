"use client";

/**
 * Safe Markdown + Full-Manual-Title Citation renderer for /quickstart.
 *
 * Uses `react-markdown` (no `rehype-raw`, zero `dangerouslySetInnerHTML`) with
 * `remark-gfm`, `remark-breaks`, and the shared `remarkCitationChips` plugin so:
 *  - `**bold**`, `*italic*`, headings, bullet/numbered lists, code blocks, and
 *    GFM tables render cleanly instead of raw markdown punctuation.
 *  - Raw HTML (`<script>`, `<img onerror=...>`, `<svg onload=...>`) is escaped
 *    as text, never executed.
 *  - Non-http(s)/mailto links (`javascript:`, `data:`, `vbscript:`) are neutered
 *    and markdown images never emit `<img>` network beacons.
 *  - Inline `[n]` markers matching a returned citation become accessible pills
 *    carrying the full OEM manual title + page, jumping to the matching source
 *    footnote below; every source footnote always shows the full OEM manual
 *    title alongside edition metadata (when available) and page number.
 */

import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkBreaks from "remark-breaks";
import { CITE_HREF_PREFIX, remarkCitationChips } from "@/components/equipment/notebook-markdown";

export interface QuickstartCitation {
  index: number;
  title: string;
  manualTitle?: string | null;
  url: string | null;
  page: number | null;
  pageLabel?: string | null;
  edition?: {
    publication?: string | null;
    revision?: string | null;
  } | null;
  verified?: boolean;
  unverifiedReason?: string | null;
}

export interface QuickstartAnswerProps {
  answer: string;
  citations: QuickstartCitation[];
  provider: string | null;
}

const BLOCKED_HOST_NAMES = new Set([
  "localhost",
  "metadata.google.internal",
  "metadata",
  "instance-data",
]);
const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".localdomain"];

function parseIpv4Octets(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    octets.push(n);
  }
  return octets;
}

function isBlockedIpv4(o: number[]): boolean {
  const [a, b] = o;
  if (a === 0 || a === 127 || a === 10 || a >= 224) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isBlockedCitationHost(rawHostname: string): boolean {
  const stripped = rawHostname.startsWith("[") && rawHostname.endsWith("]")
    ? rawHostname.slice(1, -1)
    : rawHostname;
  const host = stripped.trim().toLowerCase().replace(/\.$/, "");
  if (!host) return true;
  if (BLOCKED_HOST_NAMES.has(host)) return true;
  if (BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) return true;
  const v4 = parseIpv4Octets(host);
  if (v4) return isBlockedIpv4(v4);
  if (host.includes(":")) {
    const clean = host.split("%")[0] ?? host;
    if (clean === "::" || clean === "::1" || clean.startsWith("fe80:") || clean.startsWith("fc") || clean.startsWith("fd") || clean.startsWith("ff")) {
      return true;
    }
    const mappedV4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(clean);
    if (mappedV4) {
      const octets = parseIpv4Octets(mappedV4[1]);
      return !octets || isBlockedIpv4(octets);
    }
    return true;
  }
  if (!host.includes(".")) return true;
  return false;
}

/**
 * Validate a verified public HTTPS OEM citation URL (matches server-side
 * `safe-download.ts` policy without Node built-in imports): valid HTTPS URL,
 * default port only, no embedded credentials, dotted non-private public host.
 */
export function isVerifiedPublicHttpsUrl(url: string | null | undefined): boolean {
  const trimmed = (url ?? "").trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username !== "" || parsed.password !== "") return false;
  if (parsed.port !== "" && parsed.port !== "443") return false;
  if (isBlockedCitationHost(parsed.hostname)) return false;
  return true;
}

/** Return a safe external URL or null (blocks javascript:, data:, vbscript:, internal://, malformed URLs, credentials, and private/loopback hosts). */
export function safeExternalHref(url: string | null | undefined): string | null {
  const trimmed = (url ?? "").trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol === "mailto:") {
    return parsed.pathname.trim().length > 0 ? trimmed : null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  if (isBlockedCitationHost(parsed.hostname)) return null;
  return trimmed;
}

/** Derive a clean manual title from a URL filename when citation.title is blank or raw URL. */
function fallbackTitleFromUrl(url: string | null | undefined): string | null {
  const trimmed = (url ?? "").trim();
  if (!trimmed) return null;
  let segment = trimmed;
  try {
    const parsed = new URL(trimmed);
    const pathPart = parsed.pathname.replace(/^\/+/, "");
    segment = pathPart ? pathPart.split("/").filter(Boolean).at(-1) ?? "" : parsed.hostname;
  } catch {
    segment = trimmed.split("/").filter(Boolean).at(-1) ?? "";
  }
  const cleaned = decodeURIComponentSafe(segment)
    .replace(/\.[a-z0-9]{2,5}$/i, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length >= 3 && /[a-z]/i.test(cleaned) ? cleaned : null;
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Always return a readable OEM manual title for display so a page number never
 * renders orphaned without its manual title.
 */
export function displayCitationTitle(c: Pick<QuickstartCitation, "title" | "manualTitle" | "url">): string {
  for (const candidate of [c.manualTitle, c.title]) {
    const trimmed = (candidate ?? "").trim();
    if (trimmed && !/^(?:https?|gdrive|mira|internal|file|s3):\/\//i.test(trimmed)) {
      return trimmed;
    }
  }
  return fallbackTitleFromUrl(c.url) ?? "OEM Manual";
}

/** Format edition string when publication/revision metadata is present. */
export function displayCitationEdition(edition: QuickstartCitation["edition"]): string | null {
  if (!edition) return null;
  const pub = (edition.publication ?? "").trim();
  const rev = (edition.revision ?? "").trim();
  if (pub && rev) return `${pub} (${rev})`;
  return pub || rev || null;
}

/** Format page indicator (e.g. "p.206" or "p.4-9 (PDF p.33)"). */
export function displayCitationPage(c: Pick<QuickstartCitation, "page" | "pageLabel">): string | null {
  const label = (c.pageLabel ?? "").trim();
  if (label && c.page != null && label !== String(c.page)) {
    return `p.${label} (PDF p.${c.page})`;
  }
  if (c.page != null) return `p.${c.page}`;
  if (label) return `p.${label}`;
  return null;
}

export function QuickstartAnswer({ answer, citations, provider }: QuickstartAnswerProps) {
  const citationById = new Map<string, QuickstartCitation>(
    citations.map((c) => [String(c.index), c]),
  );
  const citationIds = new Set(citationById.keys());

  const components: Components = {
    a: ({ href, children }) => {
      if (href?.startsWith(CITE_HREF_PREFIX)) {
        const id = href.slice(CITE_HREF_PREFIX.length);
        const cite = citationById.get(id);
        if (cite) {
          const fullTitle = displayCitationTitle(cite);
          const pageText = displayCitationPage(cite);
          const isResolvedHttps = isVerifiedPublicHttpsUrl(cite.url);
          const isUnverified = cite.verified === false || !isResolvedHttps;
          const baseLabel = pageText ? `${fullTitle}, ${pageText}` : fullTitle;
          const label = isUnverified ? `${baseLabel} (unverified source)` : baseLabel;
          return (
            <a
              href={`#quickstart-source-${cite.index}`}
              className="mx-0.5 inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-semibold align-baseline no-underline transition-opacity hover:opacity-90"
              style={{ backgroundColor: "#18233B", color: "#FF8A45", border: "1px solid #33426A" }}
              title={label}
              aria-label={`Source ${cite.index}: ${label}`}
              data-testid={`quickstart-citation-pill-${cite.index}`}
            >
              [{cite.index}]
            </a>
          );
        }
        return <>{children}</>;
      }

      const safeHref = safeExternalHref(href);
      if (!safeHref) {
        return <span>{children}</span>;
      }
      return (
        <a
          href={safeHref}
          target="_blank"
          rel="noopener noreferrer"
          className="underline hover:opacity-90"
          style={{ color: "#FF8A45" }}
        >
          {children}
        </a>
      );
    },
    // Block markdown images to prevent tracking pixels / network egress beacons.
    img: ({ alt }) => <span>{alt ? `[image: ${alt}]` : ""}</span>,
    p: ({ children }) => <p className="my-2 first:mt-0 last:mb-0">{children}</p>,
    strong: ({ children }) => <strong className="font-semibold text-white">{children}</strong>,
    em: ({ children }) => <em className="italic">{children}</em>,
    ul: ({ children }) => <ul className="my-2 list-disc pl-5 space-y-1">{children}</ul>,
    ol: ({ children }) => <ol className="my-2 list-decimal pl-5 space-y-1">{children}</ol>,
    li: ({ children }) => <li className="leading-relaxed">{children}</li>,
    h1: ({ children }) => <h3 className="mt-3 mb-1.5 text-base font-semibold text-white">{children}</h3>,
    h2: ({ children }) => <h3 className="mt-3 mb-1.5 text-sm font-semibold text-white">{children}</h3>,
    h3: ({ children }) => <h4 className="mt-2.5 mb-1 text-sm font-semibold text-white">{children}</h4>,
    blockquote: ({ children }) => (
      <blockquote
        className="my-2 pl-3 text-slate-300"
        style={{ borderLeft: "3px solid #475569" }}
      >
        {children}
      </blockquote>
    ),
    pre: ({ children }) => (
      <pre
        className="my-2 overflow-x-auto rounded-lg p-3 text-xs font-mono leading-relaxed"
        style={{ backgroundColor: "#0B1220", border: "1px solid #24314D", color: "#E2E8F0" }}
      >
        {children}
      </pre>
    ),
    code: ({ className, children }) =>
      className ? (
        <code className={`${className} font-mono`}>{children}</code>
      ) : (
        <code
          className="rounded px-1 py-0.5 font-mono text-[0.9em]"
          style={{ backgroundColor: "#0B1220", color: "#FF8A45" }}
        >
          {children}
        </code>
      ),
    table: ({ children }) => (
      <div className="my-2 overflow-x-auto">
        <table className="w-full border-collapse text-xs" style={{ border: "1px solid #24314D" }}>
          {children}
        </table>
      </div>
    ),
    th: ({ children }) => (
      <th
        className="px-2 py-1 text-left font-semibold text-white"
        style={{ border: "1px solid #24314D", backgroundColor: "#0B1220" }}
      >
        {children}
      </th>
    ),
    td: ({ children }) => (
      <td className="px-2 py-1 align-top" style={{ border: "1px solid #24314D" }}>
        {children}
      </td>
    ),
  };

  return (
    <div
      className="rounded-xl p-5 mb-6"
      style={{
        backgroundColor: "#111A2E",
        border: "1px solid #24314D",
      }}
      data-testid="quickstart-answer"
    >
      <div
        className="text-sm leading-relaxed"
        style={{ color: "#E2E8F0" }}
        data-testid="quickstart-answer-body"
      >
        <ReactMarkdown
          remarkPlugins={[remarkGfm, remarkBreaks, [remarkCitationChips, { citationIds }]]}
          urlTransform={(url) => {
            if (url.startsWith(CITE_HREF_PREFIX)) return url;
            return safeExternalHref(url) ?? "";
          }}
          components={components}
        >
          {answer}
        </ReactMarkdown>
      </div>

      {citations.length > 0 && (
        <div
          className="mt-5 pt-4"
          style={{ borderTop: "1px solid #24314D" }}
          data-testid="quickstart-citations"
        >
          <p
            className="text-[10px] font-semibold uppercase tracking-wider mb-2 text-slate-400"
          >
            Sources
          </p>
          <ul className="space-y-1.5">
            {citations.map((c) => {
              const fullTitle = displayCitationTitle(c);
              const editionText = displayCitationEdition(c.edition);
              const pageText = displayCitationPage(c);
              const verifiedPublicHref = isVerifiedPublicHttpsUrl(c.url) ? c.url!.trim() : null;
              const isUnverified = c.verified === false || !verifiedPublicHref;
              return (
                <li
                  key={c.index}
                  id={`quickstart-source-${c.index}`}
                  className="flex items-start gap-2 text-xs"
                  style={{ color: "#CBD5E1" }}
                  data-testid={`quickstart-source-${c.index}`}
                >
                  <span
                    className="inline-flex items-center justify-center w-5 h-5 rounded-md text-[10px] font-semibold flex-shrink-0"
                    style={{ backgroundColor: "#18233B", color: "#FF8A45", border: "1px solid #33426A" }}
                  >
                    {c.index}
                  </span>
                  <span className="leading-relaxed">
                    {/* Only link verified public HTTPS URLs. Internal refs (e.g. gdrive://)
                        and invalid/plaintext/private HTTP URLs render as plain text. */}
                    {verifiedPublicHref ? (
                      <a
                        href={verifiedPublicHref}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-medium hover:underline"
                        style={{ color: "#FF8A45" }}
                        data-testid={`quickstart-citation-title-${c.index}`}
                      >
                        {fullTitle}
                      </a>
                    ) : (
                      <span
                        className="font-medium"
                        style={{ color: "#E2E8F0" }}
                        data-testid={`quickstart-citation-title-${c.index}`}
                      >
                        {fullTitle}
                      </span>
                    )}
                    {editionText && (
                      <span
                        style={{ color: "#94A3B8" }}
                        data-testid={`quickstart-citation-edition-${c.index}`}
                      >
                        {" "}· {editionText}
                      </span>
                    )}
                    {pageText && (
                      <span
                        style={{ color: "#94A3B8" }}
                        data-testid={`quickstart-citation-page-${c.index}`}
                      >
                        {" "}· {pageText}
                      </span>
                    )}
                    {isUnverified && (
                      <span
                        className="ml-1.5 inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-medium"
                        style={{
                          backgroundColor: "#2A1F12",
                          color: "#FBBF24",
                          border: "1px solid #78350F",
                        }}
                        data-testid={`quickstart-citation-unverified-${c.index}`}
                      >
                        Unverified source
                      </span>
                    )}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {provider && (
        <p
          className="mt-3 text-[10px] uppercase tracking-wider text-slate-400"
        >
          Answered by {provider}
        </p>
      )}
    </div>
  );
}
