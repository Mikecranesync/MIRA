"use client";

import { useEffect } from "react";
import Link from "next/link";
import { retryAppVersion, useAppVersion } from "./app-version";

/** #4693 / #6408 / #6461: the drawer footer on web /v3 — signed-in account, Sign out, and live build version. Mirrors the mobile host's footer. */
export function HubAccountFooter({ email, signingOut, onSignOut, build, open }: {
  email: string | null | undefined;
  signingOut: boolean;
  onSignOut: () => void;
  build?: string | null;
  open?: boolean;
}) {
  const version = useAppVersion(build);
  useEffect(() => {
    if (open && build === undefined) void retryAppVersion();
  }, [open, build]);
  return (
    <>
      {email ? <>
        <p className="fl-card__meta">{email}</p>
        <Link href="/upgrade/" prefetch={false} className="text-current underline">Plans and billing</Link>
      </> : null}
      <button type="button" disabled={signingOut} onClick={onSignOut}>
        {signingOut ? "Signing out…" : "Sign out"}
      </button>
      {version ? <p className="fl-card__meta" data-testid="hub-build-version">{version}</p> : null}
    </>
  );
}
