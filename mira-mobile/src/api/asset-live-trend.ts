import { request } from "./client";

export interface DriveSample {
  at: number;
  torquePct: number;
  speedRpm: number;
}

export async function getAssetLiveTrend(assetId: string): Promise<DriveSample | null> {
  const { data } = await request(
    `/api/assets/${encodeURIComponent(assetId)}/machine-memory?view=live-trend`,
    { method: "GET", timeoutMs: 2500 },
  );
  const sample = (data as { sample?: Record<string, unknown> } | null)?.sample;
  if (
    typeof sample?.at !== "string"
    || typeof sample.torquePct !== "number" || !Number.isFinite(sample.torquePct)
    || typeof sample.speedRpm !== "number" || !Number.isFinite(sample.speedRpm)
  ) return null;
  const at = Date.parse(sample.at);
  return Number.isFinite(at) ? { at, torquePct: sample.torquePct, speedRpm: sample.speedRpm } : null;
}
