import Link from "next/link";
import type { NotebookMachineMemorySnapshot } from "@/lib/notebook-chat-types";

const FRESHNESS_LABEL = {
  live: "Live at capture",
  stale: "Stale at capture",
  unavailable: "Unavailable at capture",
} satisfies Record<NotebookMachineMemorySnapshot["freshness"], string>;

const captureTime = new Intl.DateTimeFormat("en", {
  dateStyle: "medium",
  timeStyle: "long",
  timeZone: "UTC",
});

function draftHref(snapshot: NotebookMachineMemorySnapshot): string | null {
  if (snapshot.freshness !== "live" || !snapshot.anomaly || !snapshot.sourceRunDiffId || !snapshot.equipmentId) {
    return null;
  }
  const params = new URLSearchParams({
    prefill_title: snapshot.anomaly,
    prefill_description: `Telemetry snapshot captured at ${captureTime.format(new Date(snapshot.observedAt))}.\nRecorded anomaly — ${snapshot.anomaly}`,
    source_run_diff_id: snapshot.sourceRunDiffId,
    prefill_equipment_id: snapshot.equipmentId,
  });
  return `/workorders/new/?${params}`;
}

export function NotebookMachineMemory({ snapshot, canDraft }: {
  snapshot: NotebookMachineMemorySnapshot;
  canDraft: boolean;
}) {
  const live = snapshot.freshness === "live";
  const stale = snapshot.freshness === "stale";
  const href = canDraft ? draftHref(snapshot) : null;
  const pillStyle = stale ? {
    borderColor: "var(--fl-workspace-warn-line)",
    background: "var(--fl-workspace-warn-tint)",
    color: "var(--fl-workspace-warn-ink)",
  } : undefined;

  return <section
    className="fl-card"
    aria-label="Machine telemetry"
    data-freshness={snapshot.freshness}
    style={{ marginBlockStart: "var(--fl-workspace-space-3)" }}
  >
    <div style={{
      display: "flex",
      alignItems: "center",
      flexWrap: "wrap",
      gap: "var(--fl-workspace-space-2)",
    }}>
      <strong>Machine telemetry</strong>
      <span className={live ? "fl-pill fl-pill--primary" : "fl-pill"} style={pillStyle}>
        {FRESHNESS_LABEL[snapshot.freshness]}
      </span>
      <time className="fl-card__meta" dateTime={snapshot.observedAt}>
        {captureTime.format(new Date(snapshot.observedAt))}
      </time>
    </div>
    {live && snapshot.observations && snapshot.observations.length > 0 ? (
      <ul style={{ margin: "var(--fl-workspace-space-2) 0 0", paddingLeft: "1.1rem" }}>
        {snapshot.observations.map((obs) => (
          <li key={obs.tag} className="fl-card__meta">
            <strong>{obs.tag}</strong> = {obs.value} · Reading {Math.round(obs.ageSeconds)} s old ·{" "}
            {`${obs.quality.charAt(0).toUpperCase()}${obs.quality.slice(1)} quality`} ·{" "}
            <time dateTime={obs.receivedAt}>{captureTime.format(new Date(obs.receivedAt))}</time>
          </li>
        ))}
      </ul>
    ) : (snapshot.ageSeconds !== null || snapshot.quality) && <p className="fl-card__meta">
      {[
        snapshot.ageSeconds !== null ? `Reading ${Math.round(snapshot.ageSeconds)} s old` : null,
        snapshot.quality
          ? `${snapshot.quality.charAt(0).toUpperCase()}${snapshot.quality.slice(1)} quality`
          : null,
      ].filter(Boolean).join(" · ")}
    </p>}
    {live && snapshot.anomaly && <p>
      <span className="fl-card__meta">Recorded anomaly</span> {snapshot.anomaly}
    </p>}
    {href && <Link className="fl-manual-link" href={href} prefetch={false}>Draft Work Order</Link>}
  </section>;
}
