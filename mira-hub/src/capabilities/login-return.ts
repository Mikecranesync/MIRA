/** Credentials and Google can return to Hub routes. Emailed links have their own narrower policy. */
export function loginReturnPath(raw: string | null): string {
  const fallback = "/feed";
  if (!raw?.startsWith("/") || raw.startsWith("//") || /[\\\u0000-\u001f\u007f]/.test(raw)) {
    return fallback;
  }
  try {
    const base = "https://hub.invalid";
    const url = new URL(raw, base);
    if (url.origin !== base || url.pathname.startsWith("//")) return fallback;
    return url.pathname + url.search + url.hash;
  } catch {
    return fallback;
  }
}

export function signedInAs(session: unknown, email: string): boolean {
  const user = (session as { user?: { id?: unknown; email?: unknown } } | null)?.user;
  return typeof user?.id === "string" && !!user.id.trim() &&
    typeof user.email === "string" && !!email.trim() &&
    user.email.trim().toLowerCase() === email.trim().toLowerCase();
}
