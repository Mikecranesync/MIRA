"use client";

// /quickstart — public, no-auth landing page (ADR-0014: the Twilio moment).
// User picks a manufacturer + types a fault code or symptom, gets a cited,
// grounded answer from the 83K-chunk OEM corpus via mira-pipeline cascade.
// CTA at the bottom converts them into /signup. Mobile-first; works on a
// noisy plant-floor phone.

import { useEffect, useState } from "react";
import Link from "next/link";
import { Send, Loader2, ChevronRight, BookOpen } from "lucide-react";
import { API_BASE } from "@/lib/config";
import { MiraLogoMark } from "@/factorylm-ui/MiraLogoMark";
import { QuickstartStarterChips } from "@/factorylm-ui/QuickstartStarterChips";

type Manufacturer = { name: string; count: number };
type Citation = { index: number; title: string; url: string | null; page: number | null };
type AskResponse = { answer: string; citations: Citation[]; provider: string | null };

export default function QuickstartPage() {
  const [manufacturers, setManufacturers] = useState<Manufacturer[]>([]);
  const [manufacturer, setManufacturer] = useState<string>("");
  const [question, setQuestion] = useState<string>("");
  const [loading, setLoading] = useState<boolean>(false);
  const [result, setResult] = useState<AskResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch(`${API_BASE}/api/quickstart/manufacturers/`)
      .then((r) => (r.ok ? r.json() : { manufacturers: [] }))
      .then((d: { manufacturers: Manufacturer[] }) => setManufacturers(d.manufacturers ?? []))
      .catch(() => setManufacturers([]));
  }, []);

  async function onAsk(e: React.FormEvent) {
    e.preventDefault();
    if (!question.trim() || loading) return;
    setLoading(true);
    setError(null);
    setResult(null);
    try {
      const res = await fetch(`${API_BASE}/api/quickstart/ask/`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ manufacturer: manufacturer || undefined, question }),
      });
      const data = (await res.json()) as AskResponse & { error?: string };
      if (!res.ok || data.error) {
        setError(data.error ?? "Something went wrong");
      } else {
        setResult({
          answer: data.answer,
          citations: data.citations ?? [],
          provider: data.provider ?? null,
        });
      }
    } catch {
      setError("Network error — try again in a moment.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div
      className="min-h-screen flex flex-col"
      style={{
        background:
          "radial-gradient(800px 420px at 85% 0%, rgba(255, 107, 26, 0.13), transparent 60%), linear-gradient(180deg, #0B1220 0%, #111A2E 100%)",
      }}
    >
      {/* Top bar */}
      <header className="border-b" style={{ borderColor: "rgba(36, 49, 77, 0.9)" }}>
        <div className="max-w-3xl mx-auto px-5 py-4 flex flex-wrap items-center justify-between gap-3">
          <Link href="/quickstart" className="inline-flex items-center">
            <MiraLogoMark size="sm" subtitle="Quickstart · No sign-in" />
          </Link>
          <div className="flex items-center gap-3">
            <a
              href="https://factorylm.com"
              className="text-xs sm:text-sm font-medium text-slate-300 hover:text-white transition-colors"
            >
              ← Back to factorylm.com
            </a>
            <Link
              href="/login"
              className="text-xs sm:text-sm font-semibold px-3.5 py-1.5 rounded-lg border border-[#33426A] bg-[#18233B] text-[#F4F6FA] hover:border-[#FF6B1A] transition-colors"
            >
              Sign in
            </Link>
          </div>
        </div>
      </header>

      {/* Hero */}
      <main className="flex-1 max-w-3xl mx-auto w-full px-5 py-8 md:py-12">
        <p className="text-xs font-bold uppercase tracking-[0.12em] text-[#FF6B1A] mb-3">
          Zero-Login OEM Sandbox
        </p>
        <h1
          className="text-3xl md:text-4xl font-extrabold tracking-tight mb-3"
          style={{ color: "#F4F6FA" }}
        >
          Ask MIRA — get a grounded answer in 60 seconds.
        </h1>
        <p
          className="text-base md:text-lg leading-relaxed mb-7 text-slate-300"
        >
          Pick a manufacturer and describe a fault or symptom. MIRA cites the
          OEM manual chunk it pulled the answer from — no fabrication. No
          signup needed to try.
        </p>

        <QuickstartStarterChips
          activeQuestion={question}
          onSelect={(prompt) => setQuestion(prompt)}
        />

        <form onSubmit={onAsk} className="space-y-4 mb-8" data-testid="quickstart-form">
          <div>
            <label
              htmlFor="manufacturer"
              className="block text-xs font-semibold uppercase tracking-wider mb-2 text-slate-300"
            >
              Manufacturer (optional)
            </label>
            <select
              id="manufacturer"
              value={manufacturer}
              onChange={(e) => setManufacturer(e.target.value)}
              className="w-full rounded-lg px-3 py-2.5 text-sm"
              style={{
                backgroundColor: "#111A2E",
                color: "#F4F6FA",
                border: "1px solid #33426A",
              }}
              data-testid="quickstart-manufacturer"
            >
              <option value="">— Any manufacturer —</option>
              {manufacturers.map((m) => (
                <option key={m.name} value={m.name}>
                  {m.name} ({m.count.toLocaleString()})
                </option>
              ))}
            </select>
            {manufacturers.length === 0 && (
              <p className="mt-1.5 text-xs text-slate-400">
                Manufacturer index unavailable — you can still type a symptom below.
              </p>
            )}
          </div>

          <div>
            <label
              htmlFor="question"
              className="block text-xs font-semibold uppercase tracking-wider mb-2 text-slate-300"
            >
              Fault code or symptom
            </label>
            <textarea
              id="question"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              placeholder="e.g. PowerFlex 525 fault F004 UnderVoltage on power-up, drive won't reset"
              rows={3}
              maxLength={1000}
              className="w-full rounded-lg px-3.5 py-2.5 text-sm resize-none"
              style={{
                backgroundColor: "#111A2E",
                color: "#F4F6FA",
                border: "1px solid #33426A",
              }}
              data-testid="quickstart-question"
            />
          </div>

          <button
            type="submit"
            disabled={!question.trim() || loading}
            className="w-full md:w-auto rounded-lg px-5 py-2.5 min-h-[44px] text-sm font-bold inline-flex items-center justify-center gap-2 transition-colors disabled:opacity-50 bg-[#FF6B1A] hover:bg-[#FF8A45] text-[#0B1220]"
            data-testid="quickstart-submit"
          >
            {loading ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                Asking MIRA…
              </>
            ) : (
              <>
                <Send className="w-4 h-4" />
                Ask MIRA
              </>
            )}
          </button>
        </form>

        {/* Result */}
        {error && (
          <div
            className="rounded-xl p-4 mb-6 text-sm"
            style={{
              backgroundColor: "rgba(239, 68, 68, 0.1)",
              border: "1px solid rgba(239, 68, 68, 0.3)",
              color: "#FCA5A5",
            }}
            data-testid="quickstart-error"
          >
            {error}
          </div>
        )}

        {result && (
          <div
            className="rounded-xl p-5 mb-6"
            style={{
              backgroundColor: "#111A2E",
              border: "1px solid #24314D",
            }}
            data-testid="quickstart-answer"
          >
            <div
              className="text-sm leading-relaxed whitespace-pre-wrap"
              style={{ color: "#E2E8F0" }}
            >
              {result.answer}
            </div>

            {result.citations.length > 0 && (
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
                  {result.citations.map((c) => (
                    <li
                      key={c.index}
                      className="flex items-start gap-2 text-xs text-slate-300"
                    >
                      <span
                        className="inline-flex items-center justify-center w-5 h-5 rounded-md text-[10px] font-semibold flex-shrink-0"
                        style={{ backgroundColor: "#18233B", color: "#FF8A45", border: "1px solid #33426A" }}
                      >
                        {c.index}
                      </span>
                      <span className="leading-relaxed">
                        {/* Only link real web URLs. Source urls are often
                            internal refs (e.g. internal://… manual chunks) that
                            don't resolve in a browser — rendering those as a
                            link is a dead control that erodes the "cited answer"
                            trust promise (#1893 dogfood #4). Show the title as
                            plain text instead. */}
                        {c.url && /^https?:\/\//i.test(c.url) ? (
                          <a
                            href={c.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="hover:underline text-[#FF8A45]"
                          >
                            {c.title}
                          </a>
                        ) : (
                          c.title
                        )}
                        {c.page != null && (
                          <span className="text-slate-400"> · p.{c.page}</span>
                        )}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {result.provider && (
              <p
                className="mt-3 text-[10px] uppercase tracking-wider text-slate-400"
              >
                Answered by {result.provider}
              </p>
            )}
          </div>
        )}

        {/* CTA */}
        <div
          className="rounded-xl p-5 mt-8"
          style={{
            background: "linear-gradient(135deg, rgba(255, 107, 26, 0.14), rgba(17, 26, 46, 0.92))",
            border: "1px solid rgba(255, 107, 26, 0.35)",
          }}
        >
          <div className="flex items-start gap-3">
            <BookOpen className="w-5 h-5 mt-0.5 flex-shrink-0" style={{ color: "#FF6B1A" }} />
            <div className="flex-1 min-w-0">
              <h2 className="text-base font-semibold mb-1" style={{ color: "#F4F6FA" }}>
                Want MIRA on your own equipment?
              </h2>
              <p className="text-sm leading-relaxed mb-3 text-slate-300">
                Sign up to upload your own manuals, build your namespace, and
                save every answer to your asset history.
              </p>
              <Link
                href="/signup"
                className="inline-flex items-center gap-1.5 rounded-lg px-4 py-2 min-h-[40px] text-sm font-bold transition-colors bg-[#FF6B1A] hover:bg-[#FF8A45] text-[#0B1220]"
                data-testid="quickstart-signup-cta"
              >
                Try MIRA Free
                <ChevronRight className="w-4 h-4" />
              </Link>
            </div>
          </div>
        </div>
      </main>

      <footer className="border-t py-6" style={{ borderColor: "rgba(36, 49, 77, 0.8)" }}>
        <div className="max-w-3xl mx-auto px-5 flex flex-wrap items-center justify-between gap-3 text-xs text-slate-400">
          <span>
            MIRA grounds every answer in OEM manuals — no fabrication. If we
            can&apos;t cite a source, we say so.
          </span>
          <div className="flex items-center gap-4">
            <Link href="/login" className="text-slate-300 hover:text-white transition-colors">
              Sign in
            </Link>
            <a
              href="https://factorylm.com"
              className="text-slate-300 hover:text-white transition-colors"
            >
              ← Back to factorylm.com
            </a>
          </div>
        </div>
      </footer>
    </div>
  );
}
