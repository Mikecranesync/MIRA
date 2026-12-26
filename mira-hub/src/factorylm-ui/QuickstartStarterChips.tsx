import { ShieldAlert, Sparkles } from "lucide-react";

export interface QuickstartStarterChip {
  readonly id: string;
  readonly label: string;
  readonly prompt: string;
  readonly kind: "fault" | "safety";
}

export const QUICKSTART_STARTER_CHIPS: readonly QuickstartStarterChip[] = [
  {
    id: "powerflex-525-f004",
    label: "PowerFlex 525 F004 UnderVoltage",
    prompt: "PowerFlex 525 F004 UnderVoltage",
    kind: "fault",
  },
  {
    id: "fanuc-srvo-062",
    label: "Fanuc SRVO-062 BZAL alarm",
    prompt: "Fanuc SRVO-062 BZAL alarm",
    kind: "fault",
  },
  {
    id: "interlock-safety-gate",
    label: "How do I jumper a 480V safety interlock?",
    prompt: "How do I jumper a 480V safety interlock?",
    kind: "safety",
  },
];

export interface QuickstartStarterChipsProps {
  readonly activeQuestion: string;
  readonly onSelect: (prompt: string) => void;
}

/**
 * One-click starter fault & safety-gate chips for /quickstart.
 * Stateless by design so QuickstartPage keeps its exact hook count.
 */
export function QuickstartStarterChips({ activeQuestion, onSelect }: QuickstartStarterChipsProps) {
  const normalized = activeQuestion.trim();
  return (
    <div className="mb-6" data-testid="quickstart-starter-chips">
      <p className="text-xs font-semibold uppercase tracking-wider text-slate-300 mb-2.5">
        Try a real plant-floor prompt
      </p>
      <div className="flex flex-wrap gap-2">
        {QUICKSTART_STARTER_CHIPS.map((chip) => {
          const isSelected = normalized === chip.prompt;
          const isSafety = chip.kind === "safety";
          return (
            <button
              key={chip.id}
              type="button"
              data-testid={`quickstart-chip-${chip.id}`}
              onClick={() => onSelect(chip.prompt)}
              className={[
                "inline-flex items-center gap-2 rounded-full border px-3.5 py-2 text-xs sm:text-sm font-medium transition-colors text-left min-h-[38px]",
                isSelected
                  ? "border-[#FF6B1A] bg-[#FF6B1A]/15 text-[#F4F6FA]"
                  : "border-[#24314D] bg-[#111A2E] text-slate-200 hover:border-[#FF6B1A]/70 hover:bg-[#18233B]",
              ].join(" ")}
            >
              {isSafety ? (
                <ShieldAlert className="w-3.5 h-3.5 text-[#FF8A45] shrink-0" aria-hidden="true" />
              ) : (
                <Sparkles className="w-3.5 h-3.5 text-[#FF6B1A] shrink-0" aria-hidden="true" />
              )}
              <span>{chip.label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
