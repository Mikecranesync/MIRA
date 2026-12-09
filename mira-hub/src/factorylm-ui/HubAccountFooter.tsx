"use client";

import { useAppVersion } from "./app-version";

/** #4693 / #6408: the drawer footer on web /v3 — signed-in account, Sign out, and live build version. Mirrors the mobile host's footer. */
export function HubAccountFooter({ email, signingOut, onSignOut, build }: {
  email: string | null | undefined;
  signingOut: boolean;
  onSignOut: () => void;
  build?: string | null;
}) {
  const version = useAppVersion(build);
  return (
    <>
      {email ? <p className="fl-card__meta">{email}</p> : null}
      <button type="button" disabled={signingOut} onClick={onSignOut}>
        {signingOut ? "Signing out…" : "Sign out"}
      </button>
      {version ? <p className="fl-card__meta" data-testid="hub-build-version">{version}</p> : null}
    </>
  );
}
