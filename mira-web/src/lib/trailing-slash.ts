function firstHeaderValue(value: string | null): string | null {
  if (!value) return null;
  const first = value.split(",")[0]?.trim();
  return first || null;
}

const PRODUCTION_REDIRECT_HOSTS = new Set([
  "factorylm.com",
  "www.factorylm.com",
  "app.factorylm.com",
]);

const STAGING_REDIRECT_HOSTS = new Set([
  "staging.factorylm.com",
  "app-staging.factorylm.com",
]);

const LOCAL_REDIRECT_HOSTS = new Set([
  "localhost:3000",
  "localhost:3200",
  "127.0.0.1:3000",
  "127.0.0.1:3200",
]);

function activePublicHostSet(): Set<string> {
  const raw = process.env.PUBLIC_URL?.trim();
  if (raw) {
    try {
      const hostname = new URL(raw).hostname.toLowerCase();
      if (STAGING_REDIRECT_HOSTS.has(hostname)) {
        return STAGING_REDIRECT_HOSTS;
      }
    } catch {
      // fall through to production host set
    }
  }
  return PRODUCTION_REDIRECT_HOSTS;
}

function configuredPublicHost(): string {
  const raw = process.env.PUBLIC_URL?.trim();
  if (raw) {
    try {
      const parsed = new URL(raw);
      const hostname = parsed.hostname.toLowerCase();
      if (STAGING_REDIRECT_HOSTS.has(hostname) || PRODUCTION_REDIRECT_HOSTS.has(hostname)) {
        return hostname;
      }
      if (LOCAL_REDIRECT_HOSTS.has(parsed.host.toLowerCase())) {
        return parsed.host.toLowerCase();
      }
    } catch {
      // ignore invalid PUBLIC_URL and fall back safely
    }
  }
  return "factorylm.com";
}

function firstTrustedHost(
  value: string | null,
  opts: { allowLocal: boolean; allowedPublic: Set<string> },
): string | null {
  if (!value) return null;
  try {
    const hostUrl = new URL(`https://${value}`);
    const host = hostUrl.host.toLowerCase();
    const hostname = hostUrl.hostname.toLowerCase();
    if (opts.allowedPublic.has(host) || opts.allowedPublic.has(hostname)) {
      return hostname;
    }
    if (opts.allowLocal && (LOCAL_REDIRECT_HOSTS.has(host) || LOCAL_REDIRECT_HOSTS.has(hostname))) {
      return host;
    }
  } catch {
    return null;
  }
  return null;
}

export function trailingSlashRedirectTarget(requestUrl: string, headers: Headers): string | null {
  const url = new URL(requestUrl);
  if (url.pathname === "/" || !url.pathname.endsWith("/")) return null;

  url.pathname = url.pathname.replace(/\/+$/, "") || "/";

  const forwardedProto = firstHeaderValue(headers.get("x-forwarded-proto"))?.toLowerCase();
  if (forwardedProto === "http" || forwardedProto === "https") {
    url.protocol = `${forwardedProto}:`;
  }

  const allowedPublic = activePublicHostSet();
  const forwardedHost = firstHeaderValue(headers.get("x-forwarded-host"));
  const allowLocalFallback =
    !forwardedHost && (!process.env.PUBLIC_URL?.trim() || LOCAL_REDIRECT_HOSTS.has(configuredPublicHost()));
  const host = firstTrustedHost(forwardedHost, { allowLocal: false, allowedPublic })
    ?? firstTrustedHost(firstHeaderValue(headers.get("host")), { allowLocal: allowLocalFallback, allowedPublic })
    ?? firstTrustedHost(url.host, { allowLocal: allowLocalFallback, allowedPublic })
    ?? configuredPublicHost();

  if (host) {
    const hostUrl = new URL(`${url.protocol}//${host}`);
    url.hostname = hostUrl.hostname;
    url.port = hostUrl.port;
  }

  return url.toString();
}
