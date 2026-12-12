import { useEffect, useState } from "react";
import { getAssetLiveTrend, type DriveSample } from "../../api/asset-live-trend";
import "./live-drive-trend.css";

const POLL_MS = 1_000;
const MAX_RESPONSE_AGE_MS = 2_000;
const SAMPLE_WINDOW_MS = 60_000;
const MAX_SAMPLE_GAP_MS = 5_000;

type TrendPoint = DriveSample & { startsSegment: boolean };
type Series = "torquePct" | "speedRpm";

function TrendLine({ points, series, label }: {
  points: TrendPoint[];
  series: Series;
  label: string;
}) {
  const values = points.map((point) => point[series]);
  const low = Math.min(0, ...values);
  const high = Math.max(0, ...values);
  const start = points[points.length - 1].at - SAMPLE_WINDOW_MS;
  const width = 240;
  const height = 26;
  const line = points.map((point, index) => {
    const x = 2 + (point.at - start) / SAMPLE_WINDOW_MS * (width - 4);
    const y = 2 + (high - point[series]) / (high - low || 1) * (height - 4);
    const startsSegment = index === 0 || point.startsSegment;
    return startsSegment ? `M${x},${y} h0.01` : `L${x},${y}`;
  }).join(" ");
  return (
    <svg role="img" aria-label={label} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none">
      <path d={line} fill="none" stroke="currentColor" strokeWidth="2"
        strokeLinecap="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

export function LiveDriveTrend({ assetId }: { assetId: string }) {
  const [points, setPoints] = useState<TrendPoint[]>([]);
  const [live, setLive] = useState(false);

  useEffect(() => {
    let closed = false;
    let inFlight = false;
    let lastResponseAt = -Infinity;
    let startsSegment = true;
    let latestAt = -Infinity;

    function stale() {
      lastResponseAt = -Infinity;
      startsSegment = true;
      setLive(false);
    }

    async function poll() {
      if (document.visibilityState === "hidden") return;
      const requestedAt = Date.now();
      if (requestedAt - lastResponseAt >= MAX_RESPONSE_AGE_MS) stale();
      if (inFlight) return;
      inFlight = true;
      try {
        const sample = await getAssetLiveTrend(assetId);
        if (closed || document.hidden) return;
        const receivedAt = Date.now();
        if (!sample || receivedAt - requestedAt >= MAX_RESPONSE_AGE_MS) {
          stale();
          return;
        }
        lastResponseAt = receivedAt;
        setLive(true);
        if (sample.at <= latestAt) return;
        const point = { ...sample, startsSegment: startsSegment || sample.at - latestAt > MAX_SAMPLE_GAP_MS };
        latestAt = sample.at;
        startsSegment = false;
        setPoints((previous) => [
          ...previous.filter((entry) => entry.at > sample.at - SAMPLE_WINDOW_MS),
          point,
        ].slice(-60));
      } catch {
        if (!closed) stale();
      } finally {
        inFlight = false;
      }
    }

    function onVisibilityChange() {
      if (document.hidden) stale();
      else void poll();
    }

    void poll();
    const timer = window.setInterval(() => void poll(), POLL_MS);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      closed = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [assetId]);

  const latest = points[points.length - 1];
  return (
    <section className="live-drive-trend" aria-label="Drive trend">
      <header>
        <strong>Drive trend</strong>
        <span className="live-drive-freshness" data-live={live} aria-live="polite">{live ? "Live" : "Stale"}</span>
      </header>
      {latest ? (
        <>
          <div className="live-drive-series">
            <span>Torque</span><strong>{latest.torquePct} %</strong>
            <TrendLine points={points} series="torquePct" label="Torque % trend" />
          </div>
          <div className="live-drive-series">
            <span>Speed</span><strong>{latest.speedRpm} RPM</strong>
            <TrendLine points={points} series="speedRpm" label="Speed RPM trend" />
          </div>
          <small>{live ? "Last 60 s" : "Last recorded samples"}</small>
        </>
      ) : (
        <small>Waiting for current torque and speed readings.</small>
      )}
    </section>
  );
}
