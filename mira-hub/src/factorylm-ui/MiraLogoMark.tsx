import type { SVGProps } from "react";

export type MiraLogoSize = "sm" | "md" | "lg";
export type MiraLogoLayout = "inline" | "stacked";

export interface MiraMonogramProps extends SVGProps<SVGSVGElement> {
  readonly sizePx?: number;
}

/**
 * Canonical orange `#FF6B1A` `[M]` monogram matching factorylm.com.
 * Uses the exact path geometry from the marketing favicon so web and app
 * surfaces render one unified identity.
 */
export function MiraMonogram({ sizePx = 36, className, ...rest }: MiraMonogramProps) {
  return (
    <svg
      width={sizePx}
      height={sizePx}
      viewBox="0 0 28 28"
      fill="none"
      aria-hidden="true"
      className={className}
      {...rest}
    >
      <rect width="28" height="28" rx="7" fill="#FF6B1A" />
      <path d="M7 20V8h3.2l3.8 6 3.8-6H21v12h-3v-7.2l-4 6.2-4-6.2V20z" fill="#0B1220" />
    </svg>
  );
}

const SIZE_STYLES: Readonly<
  Record<MiraLogoSize, { iconPx: number; titleClass: string; subtitleClass: string; gapClass: string }>
> = {
  sm: {
    iconPx: 32,
    titleClass: "text-base font-extrabold tracking-tight text-[#F4F6FA] leading-none",
    subtitleClass: "text-[11px] font-medium text-slate-300 leading-tight",
    gapClass: "gap-2.5",
  },
  md: {
    iconPx: 40,
    titleClass: "text-xl font-extrabold tracking-tight text-[#F4F6FA] leading-none",
    subtitleClass: "text-xs font-medium text-slate-300 leading-tight",
    gapClass: "gap-3",
  },
  lg: {
    iconPx: 52,
    titleClass: "text-2xl font-extrabold tracking-tight text-[#F4F6FA] leading-none",
    subtitleClass: "text-xs font-semibold uppercase tracking-[0.12em] text-slate-300 leading-tight mt-1",
    gapClass: "gap-3.5",
  },
};

export interface MiraLogoMarkProps {
  readonly size?: MiraLogoSize;
  readonly layout?: MiraLogoLayout;
  readonly subtitle?: string;
  readonly asHeading?: boolean;
  readonly className?: string;
}

/**
 * Canonical `[M] MIRA · by FactoryLM` mark for app.factorylm.com surfaces.
 */
export function MiraLogoMark({
  size = "md",
  layout = "inline",
  subtitle = "by FactoryLM",
  asHeading = false,
  className,
}: MiraLogoMarkProps) {
  const styles = SIZE_STYLES[size];
  const isStacked = layout === "stacked";

  return (
    <div
      className={[
        "inline-flex",
        isStacked ? "flex-col items-center text-center" : "items-center",
        styles.gapClass,
        className ?? "",
      ]
        .filter(Boolean)
        .join(" ")}
    >
      <span
        className="inline-flex shrink-0 rounded-[9px]"
        style={{ boxShadow: "0 6px 20px rgba(255, 107, 26, 0.28)" }}
      >
        <MiraMonogram sizePx={styles.iconPx} />
      </span>
      <span className={isStacked ? "flex flex-col items-center" : "flex flex-col"}>
        {asHeading ? (
          <h1 className={styles.titleClass}>MIRA</h1>
        ) : (
          <span className={styles.titleClass}>MIRA</span>
        )}
        {subtitle ? <span className={styles.subtitleClass}>{subtitle}</span> : null}
      </span>
    </div>
  );
}
