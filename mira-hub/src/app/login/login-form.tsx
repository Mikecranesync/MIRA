"use client";

import { useState, Suspense } from "react";
import Link from "next/link";
import { CreateAccountLink, signInLinkFailure } from "@/factorylm-ui/CreateAccountLink";
import { MiraLogoMark } from "@/factorylm-ui/MiraLogoMark";
import { MiraLoginPreview } from "@/factorylm-ui/MiraLoginPreview";
import { useRouter, useSearchParams } from "next/navigation";
import { signIn } from "next-auth/react";
import { Loader2, Eye, EyeOff, Mail, ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { API_BASE } from "@/lib/config";
import { magicLinkRequestBody } from "@/capabilities/magic-link-return";

const MIN_PW = 8;
// Matches the server-side check in api/auth/magic-link.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isValidEmail(value: string): boolean {
  return EMAIL_RE.test(value.trim());
}

// NextAuth surfaces raw provider error codes (e.g. "CredentialsSignin") via the
// `result.error` / `?error=` channels. Customers shouldn't see auth-provider
// codes (#1893 dogfood / #1957) — translate the ones we expect to plain text.
function friendlyAuthError(code: string | null | undefined): string {
  switch (code) {
    case "CredentialsSignin":
      return "Email or password is incorrect.";
    case "AccessDenied":
      return "This account isn't allowed to sign in.";
    case "Configuration":
    case "OAuthSignin":
    case "OAuthCallback":
      return "Sign-in is temporarily unavailable. Please try again.";
    default:
      return "Email or password is incorrect.";
  }
}

function LoginFormInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const callbackUrl = searchParams.get("callbackUrl") || "/feed";
  const initialError = searchParams.get("error");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [loading, setLoading] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  // #1956: email is captured ONCE in `email` and shared by the magic-link and
  // password forms, so switching method never asks the user to retype it.
  const [magicLoading, setMagicLoading] = useState(false);
  const [magicSent, setMagicSent] = useState(false);
  const [showPasswordForm, setShowPasswordForm] = useState(false);
  // Inline, app-level validation (#1957) — no browser-native popups.
  const [emailError, setEmailError] = useState("");
  const [passwordError, setPasswordError] = useState("");
  const [error, setError] = useState(initialError ? friendlyAuthError(initialError) : "");

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setEmailError("");
    setPasswordError("");
    let ok = true;
    if (!isValidEmail(email)) {
      setEmailError("Enter a valid work email.");
      ok = false;
    }
    if (password.length < MIN_PW) {
      setPasswordError(`Password must be at least ${MIN_PW} characters.`);
      ok = false;
    }
    if (!ok) return;

    setLoading(true);
    const result = await signIn("credentials", {
      email: email.trim(),
      password,
      redirect: false,
    });
    setLoading(false);
    if (!result || result.error) {
      setError(friendlyAuthError(result?.error));
      return;
    }
    router.push(callbackUrl);
    router.refresh();
  }

  async function handleGoogle() {
    setGoogleLoading(true);
    setError("");
    await signIn("google", { callbackUrl });
  }

  async function handleMagicLink(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setEmailError("");
    if (!isValidEmail(email)) {
      setEmailError("Enter a valid work email.");
      return;
    }
    setMagicLoading(true);
    try {
      const res = await fetch(`${API_BASE}/api/auth/magic-link/`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // #5744: the sign-in link returns to the page that sent you here.
        body: JSON.stringify(magicLinkRequestBody(email, searchParams.get("callbackUrl"))),
      });
      // The canonical account adapter owns offer and setup guidance.
      if (res.ok) {
        setMagicSent(true);
      } else if (res.status === 400) {
        setEmailError("Enter a valid work email.");
      } else {
        setError(signInLinkFailure(res.status));
      }
    } catch {
      setError("Network error. Please try again.");
    } finally {
      setMagicLoading(false);
    }
  }

  return (
    <div
      className="relative min-h-screen flex flex-col px-4 py-6 sm:px-6 lg:px-8"
      style={{
        background:
          "radial-gradient(900px 500px at 85% 12%, rgba(255, 107, 26, 0.14), transparent 60%), radial-gradient(700px 480px at 5% 95%, rgba(56, 100, 200, 0.14), transparent 60%), linear-gradient(180deg, #0B1220 0%, #111A2E 100%)",
      }}
    >
      <div
        className="pointer-events-none absolute inset-0 opacity-[0.04]"
        style={{
          backgroundImage:
            "linear-gradient(#fff 1px, transparent 1px), linear-gradient(90deg, #fff 1px, transparent 1px)",
          backgroundSize: "48px 48px",
        }}
      />

      <header className="relative w-full max-w-6xl mx-auto flex items-center justify-between gap-4 pb-6">
        <a
          href="https://factorylm.com"
          className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-300 hover:text-white transition-colors"
        >
          ← Back to factorylm.com
        </a>
        <Link
          href="/quickstart"
          className="lg:hidden inline-flex items-center rounded-lg border border-[#FF6B1A]/60 bg-[#FF6B1A]/15 px-3 py-1.5 text-xs font-semibold text-[#FF8A45] hover:bg-[#FF6B1A]/25 transition-colors"
        >
          Try live without signing in →
        </Link>
        <span className="hidden lg:inline-flex items-center gap-2 text-xs font-medium text-slate-300">
          <span className="inline-block w-2 h-2 rounded-full bg-[#FF6B1A]" aria-hidden="true" />
          app.factorylm.com · Industrial Maintenance AI
        </span>
      </header>

      <main className="relative flex-1 w-full max-w-6xl mx-auto flex items-center py-2 lg:py-6">
        <div className="w-full grid grid-cols-1 lg:grid-cols-[minmax(0,410px)_minmax(0,1fr)] gap-8 lg:gap-10 items-start">
          {/* Left column — Sign-in card */}
          <div
            className="rounded-2xl border border-[#24314D] p-7 sm:p-8"
            style={{
              background: "rgba(17, 26, 46, 0.95)",
              backdropFilter: "blur(12px)",
              boxShadow: "0 24px 64px rgba(0,0,0,0.45)",
            }}
          >
            <div className="mb-6">
              <MiraLogoMark size="lg" layout="inline" asHeading />
              <p className="text-slate-200 text-sm font-medium mt-4">
                Sign in to your maintenance workspace
              </p>
              <p className="text-slate-300 text-xs mt-1.5 leading-relaxed">
                Faults, work orders, assets, OEM manuals, and shift handoffs — grounded in your
                factory namespace.
              </p>
            </div>

            {/* Google */}
            <button
              type="button"
              onClick={handleGoogle}
              disabled={googleLoading}
              className="w-full h-11 min-h-[44px] mb-4 flex items-center justify-center gap-3 rounded-lg bg-white text-slate-900 font-semibold hover:bg-slate-100 transition-colors disabled:opacity-60"
            >
              {googleLoading ? (
                <Loader2 className="w-5 h-5 animate-spin" />
              ) : (
                <svg className="w-5 h-5" viewBox="0 0 48 48" aria-hidden="true">
                  <path fill="#FFC107" d="M43.611 20.083H42V20H24v8h11.303C33.972 32.91 29.418 36 24 36c-6.627 0-12-5.373-12-12s5.373-12 12-12c3.059 0 5.842 1.154 7.961 3.039l5.657-5.657C34.046 6.053 29.268 4 24 4 12.955 4 4 12.955 4 24s8.955 20 20 20 20-8.955 20-20c0-1.341-.138-2.65-.389-3.917z" />
                  <path fill="#FF3D00" d="M6.306 14.691l6.571 4.819C14.655 15.108 18.961 12 24 12c3.059 0 5.842 1.154 7.961 3.039l5.657-5.657C34.046 6.053 29.268 4 24 4 16.318 4 9.656 8.337 6.306 14.691z" />
                  <path fill="#4CAF50" d="M24 44c5.166 0 9.86-1.977 13.409-5.192l-6.19-5.238C29.211 35.091 26.715 36 24 36c-5.398 0-9.937-3.057-11.291-7.946l-6.522 5.025C9.505 39.556 16.227 44 24 44z" />
                  <path fill="#1976D2" d="M43.611 20.083H42V20H24v8h11.303c-.792 2.237-2.231 4.166-4.087 5.571l.003-.002 6.19 5.238C36.971 39.205 44 34 44 24c0-1.341-.138-2.65-.389-3.917z" />
                </svg>
              )}
              <span>Continue with Google</span>
            </button>

            <div className="flex items-center gap-3 mb-4">
              <div className="flex-1 h-px bg-[#24314D]" />
              <span className="text-xs text-slate-400">or</span>
              <div className="flex-1 h-px bg-[#24314D]" />
            </div>

            {/* Magic link */}
            {magicSent ? (
              <div className="text-center py-2 mb-4">
                <Mail className="w-8 h-8 text-[#FF6B1A] mx-auto mb-2" />
                <p className="text-white font-semibold text-sm">Check your inbox</p>
                <p className="text-slate-300 text-xs mt-1">
                  If an account exists for <strong>{email}</strong>, a sign-in link is on its way.
                </p>
                <button
                  onClick={() => setMagicSent(false)}
                  className="inline-flex items-center justify-center min-h-[44px] px-4 mt-1 text-[#FF8A45] text-sm font-semibold hover:text-[#FF6B1A]"
                >
                  Send again
                </button>
              </div>
            ) : (
              /* noValidate suppresses browser-native popups in favour of inline errors (#1957) */
              <form onSubmit={handleMagicLink} method="post" noValidate className="mb-4">
                <label htmlFor="magic-email" className="block text-xs font-medium text-slate-300 mb-1.5">
                  Email magic link
                </label>
                <div className="space-y-2.5">
                  <Input
                    id="magic-email"
                    type="email"
                    inputMode="email"
                    value={email}
                    onChange={(e) => {
                      setEmail(e.target.value);
                      if (emailError) setEmailError("");
                    }}
                    placeholder="you@company.com"
                    autoComplete="email"
                    aria-invalid={!!emailError}
                    aria-describedby={emailError ? "login-email-error" : undefined}
                    className="w-full h-11 min-h-[44px] bg-[#0B1220] border-[#33426A] text-[#F4F6FA] placeholder:text-slate-400 focus:ring-[#FF6B1A]"
                  />
                  <button
                    type="submit"
                    disabled={magicLoading}
                    className="w-full h-11 min-h-[44px] rounded-lg font-bold text-[#0B1220] bg-[#FF6B1A] hover:bg-[#FF8A45] transition-colors text-sm disabled:opacity-50 flex items-center justify-center gap-2"
                  >
                    {magicLoading ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" /> <span>Sending link…</span>
                      </>
                    ) : (
                      <>
                        <Mail className="w-4 h-4" /> <span>Send link</span>
                      </>
                    )}
                  </button>
                </div>
                {emailError && (
                  <p id="login-email-error" className="text-xs text-red-400 mt-1.5">
                    {emailError}
                  </p>
                )}
              </form>
            )}

            <div className="flex items-center gap-3 mb-4">
              <div className="flex-1 h-px bg-[#24314D]" />
              <span className="text-xs text-slate-400">or</span>
              <div className="flex-1 h-px bg-[#24314D]" />
            </div>

            {/* Password — collapsible */}
            <button
              type="button"
              onClick={() => setShowPasswordForm((v) => !v)}
              aria-expanded={showPasswordForm}
              aria-controls="password-signin-form"
              className="w-full flex items-center justify-between min-h-[44px] px-4 py-2 rounded-lg border border-[#33426A] bg-[#18233B]/70 text-sm font-medium text-slate-200 hover:bg-[#18233B] hover:border-[#475C8A] transition-colors mb-3"
            >
              <span>Sign in with password</span>
              <ChevronDown className={`w-4 h-4 transition-transform ${showPasswordForm ? "rotate-180" : ""}`} />
            </button>

            {showPasswordForm && (
              <form id="password-signin-form" onSubmit={handleSubmit} method="post" noValidate className="space-y-4">
                <div>
                  <label htmlFor="login-email" className="block text-xs font-medium text-slate-300 mb-1.5">
                    Email
                  </label>
                  <Input
                    id="login-email"
                    type="email"
                    inputMode="email"
                    value={email}
                    onChange={(e) => {
                      setEmail(e.target.value);
                      if (emailError) setEmailError("");
                    }}
                    placeholder="you@company.com"
                    autoComplete="email"
                    aria-invalid={!!emailError}
                    aria-describedby={emailError ? "login-pw-email-error" : undefined}
                    className="h-11 min-h-[44px] bg-[#0B1220] border-[#33426A] text-[#F4F6FA] placeholder:text-slate-400 focus:ring-[#FF6B1A]"
                  />
                  {emailError && (
                    <p id="login-pw-email-error" className="text-xs text-red-400 mt-1.5">
                      {emailError}
                    </p>
                  )}
                </div>

                <div>
                  <label htmlFor="login-password" className="block text-xs font-medium text-slate-300 mb-1.5">
                    Password
                  </label>
                  <div className="relative">
                    <Input
                      id="login-password"
                      type={showPw ? "text" : "password"}
                      value={password}
                      onChange={(e) => {
                        setPassword(e.target.value);
                        if (passwordError) setPasswordError("");
                      }}
                      placeholder="••••••••"
                      autoComplete="current-password"
                      aria-invalid={!!passwordError}
                      aria-describedby={passwordError ? "login-password-error" : undefined}
                      className="h-11 min-h-[44px] pr-11 bg-[#0B1220] border-[#33426A] text-[#F4F6FA] placeholder:text-slate-400 focus:ring-[#FF6B1A]"
                    />
                    <button
                      type="button"
                      aria-label={showPw ? "Hide password" : "Show password"}
                      onClick={() => setShowPw((v) => !v)}
                      className="absolute inset-y-0 right-0 flex items-center justify-center w-11 min-w-[44px] text-slate-300 hover:text-white transition-colors"
                    >
                      {showPw ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                  {passwordError && (
                    <p id="login-password-error" className="text-xs text-red-400 mt-1.5">
                      {passwordError}
                    </p>
                  )}
                </div>

                <Button
                  type="submit"
                  className="w-full h-11 min-h-[44px] text-base font-bold bg-[#FF6B1A] hover:bg-[#FF8A45] text-[#0B1220]"
                  disabled={loading}
                >
                  {loading ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" /> Signing in…
                    </>
                  ) : (
                    "Sign in"
                  )}
                </Button>
              </form>
            )}

            {error && (
              <div className="rounded-lg bg-red-500/10 border border-red-500/30 px-3 py-2 text-sm text-red-300 mt-4">
                {error}
              </div>
            )}

            <p className="text-center text-sm text-slate-300 mt-6">
              Don&apos;t have an account?{" "}
              <CreateAccountLink />
            </p>
          </div>

          {/* Right column — Interactive FieldSheetCard Guest Preview + Zero-Login Sandbox CTA */}
          <MiraLoginPreview />
        </div>
      </main>
    </div>
  );
}

export default function LoginForm() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-[#0B1220]" />}>
      <LoginFormInner />
    </Suspense>
  );
}
