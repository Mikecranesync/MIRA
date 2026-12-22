"use client";

import "@factorylm/theme/workspace.css";
import "@factorylm/ui/field-sheet.css";

import { useState } from "react";
import Link from "next/link";
import { BookOpenCheck, ShieldAlert } from "lucide-react";
import { FieldSheetCard } from "@factorylm/ui";
import {
  MIRA_LOGIN_PREVIEW_PRESETS,
  type LoginPreviewPresetId,
} from "./mira-login-preview-presets";

export interface MiraLoginPreviewProps {
  readonly defaultPreset?: LoginPreviewPresetId;
}

/**
 * Interactive guest preview shown alongside the /login auth card.
 * Renders the canonical @factorylm/ui <FieldSheetCard> with live toggling
 * between a cited PowerFlex 525 F004 diagnostic and a <1 ms pre-model
 * OSHA 1910.147 / NFPA 70E safety hold, plus a direct zero-login gateway
 * into /quickstart.
 */
export function MiraLoginPreview({ defaultPreset = "oem-fault" }: MiraLoginPreviewProps) {
  const [activeId, setActiveId] = useState<LoginPreviewPresetId>(defaultPreset);
  const activePreset =
    MIRA_LOGIN_PREVIEW_PRESETS.find((preset) => preset.id === activeId) ??
    MIRA_LOGIN_PREVIEW_PRESETS[0];

  return (
    <section
      aria-label="Live MIRA diagnostic field sheet preview"
      className="rounded-2xl border border-[#24314D] bg-[#111A2E]/95 p-5 sm:p-6 shadow-[0_24px_64px_rgba(0,0,0,0.45)] flex flex-col gap-4"
    >
      <div className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-[11px] font-bold uppercase tracking-[0.12em] text-[#FF6B1A]">
            Interactive Field Sheet Preview
          </p>
          <span className="inline-flex items-center rounded-full border border-[#33426A] bg-[#18233B] px-2.5 py-0.5 text-[11px] font-medium text-slate-200">
            Zero-hallucination · Pre-model safety gate
          </span>
        </div>
        <h2 className="text-lg sm:text-xl font-bold tracking-tight text-[#F4F6FA]">
          See how MIRA answers on the plant floor
        </h2>
        <p className="text-sm text-slate-300 leading-relaxed">
          Toggle between a manual-cited VFD fault diagnosis and a deterministic safety hold that
          fires before any LLM call.
        </p>
      </div>

      {/* Preset toggle */}
      <div
        role="tablist"
        aria-label="Diagnostic preview presets"
        className="grid grid-cols-1 sm:grid-cols-2 gap-2"
      >
        {MIRA_LOGIN_PREVIEW_PRESETS.map((preset) => {
          const isSelected = preset.id === activePreset.id;
          const Icon = preset.id === "oem-fault" ? BookOpenCheck : ShieldAlert;
          return (
            <button
              key={preset.id}
              type="button"
              role="tab"
              aria-selected={isSelected}
              aria-controls={`mira-preview-panel-${preset.id}`}
              id={`mira-preview-tab-${preset.id}`}
              data-testid={`login-preview-tab-${preset.id}`}
              onClick={() => setActiveId(preset.id)}
              className={[
                "flex items-center gap-3 rounded-xl border px-3.5 py-2.5 text-left transition-colors min-h-[48px]",
                isSelected
                  ? "border-[#FF6B1A] bg-[#FF6B1A] text-[#0B1220] shadow-[0_6px_18px_rgba(255,107,26,0.25)]"
                  : "border-[#24314D] bg-[#18233B]/80 text-slate-200 hover:border-[#33426A] hover:bg-[#18233B]",
              ].join(" ")}
            >
              <Icon
                className={[
                  "w-4 h-4 shrink-0",
                  isSelected ? "text-[#0B1220]" : "text-[#FF6B1A]",
                ].join(" ")}
                aria-hidden="true"
              />
              <span className="flex flex-col min-w-0">
                <span className="text-xs sm:text-sm font-bold leading-tight truncate">
                  {preset.tabLabel}
                </span>
                <span
                  className={[
                    "text-[11px] leading-tight mt-0.5 truncate",
                    isSelected ? "text-[#0B1220]/80 font-medium" : "text-slate-300",
                  ].join(" ")}
                >
                  {preset.tabSubLabel}
                </span>
              </span>
            </button>
          );
        })}
      </div>

      {/* Sample technician query bar */}
      <div className="rounded-xl border border-[#24314D] bg-[#0B1220] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs sm:text-sm text-[#F4F6FA] leading-snug">
          <span className="text-[#FF8A45] font-semibold mr-1.5">Tech prompt:</span>
          &ldquo;{activePreset.samplePrompt}&rdquo;
        </p>
        <span className="text-[11px] font-mono text-slate-300 shrink-0">
          {activePreset.statusPill}
        </span>
      </div>

      {/* Canonical @factorylm/ui FieldSheetCard rendered in sanctioned dark theme */}
      <div
        role="tabpanel"
        id={`mira-preview-panel-${activePreset.id}`}
        aria-labelledby={`mira-preview-tab-${activePreset.id}`}
        data-theme="dark"
        data-testid="login-preview-field-sheet"
      >
        <FieldSheetCard {...activePreset.card} />
      </div>

      {/* Zero-login sandbox CTA + marketing back-link */}
      <div className="pt-1 flex flex-col gap-3">
        <Link
          href="/quickstart"
          data-testid="login-try-quickstart-cta"
          className="w-full min-h-[48px] px-5 py-3 rounded-xl font-bold text-sm sm:text-base text-[#0B1220] bg-[#FF6B1A] hover:bg-[#FF8A45] transition-colors flex items-center justify-center text-center shadow-[0_8px_24px_rgba(255,107,26,0.28)]"
        >
          Try MIRA live without signing in →
        </Link>
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-300">
          <span>Ask a real fault code against the OEM corpus — no account required.</span>
          <a
            href="https://factorylm.com"
            className="font-medium text-slate-300 hover:text-white transition-colors whitespace-nowrap"
          >
            ← Back to factorylm.com
          </a>
        </div>
      </div>
    </section>
  );
}
