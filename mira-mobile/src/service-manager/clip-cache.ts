/**
 * Offline Equipment Clip Pack Cache & Manifest Revocation Enforcement (Issue #6673).
 *
 * Guarantees:
 * - Playable clip resolution requires exact match on BOTH `assetId` AND `componentId`,
 *   non-expired `validUntilMs`, and absence of any revocation tombstone.
 * - Any clip reported as `'revoked'`, `'superseded'`, or `'expired'` by server manifest
 *   sync or `clip.revoke` RPC is immediately tombstoned and deleted from cache + local storage.
 * - Explicit telemetry mode separation banner whenever offline or stale.
 */

import { Filesystem } from "@capacitor/filesystem";
import { Preferences } from "@capacitor/preferences";

export const CLIP_CACHE_MANIFEST_KEY = "flm.osm.clip_pack_cache.v1" as const;

export const TELEMETRY_OFFLINE_BANNER =
  "LIVE TELEMETRY OFFLINE — TRAINING / PROCEDURE MODE ONLY" as const;

export type TelemetryFreshnessStatus = "LIVE" | "REPLAY" | "STALE" | "OFFLINE";

export type ClipManifestServerStatus =
  | "active"
  | "revoked"
  | "superseded"
  | "expired";

export interface CachedClipPackEntry {
  readonly mediaId: string;
  readonly version: string;
  readonly sha256: string;
  readonly assetId: string;
  readonly componentId: string;
  readonly tenantId?: string;
  readonly siteId?: string;
  readonly sharedOem?: boolean;
  readonly localUri: string;
  readonly cachedAtMs: number;
  readonly validUntilMs: number;
}

export interface PlayableClipRequirements {
  readonly expectedVersion: string;
  readonly expectedSha256: string;
  readonly expectedTenantId: string;
  readonly expectedSiteId: string;
  readonly allowSharedOem?: boolean;
}

export interface ClipRevocationTombstone {
  readonly mediaId: string;
  readonly version: string | null;
  readonly status: Exclude<ClipManifestServerStatus, "active">;
  readonly reason: string;
  readonly revokedAtMs: number;
}

export interface ServerClipManifestResult {
  readonly mediaId: string;
  readonly version?: string;
  readonly status: ClipManifestServerStatus;
  readonly reason?: string;
}

export interface ClipCacheStorageAdapter {
  readManifest(): Promise<string | null>;
  writeManifest(serialized: string): Promise<void>;
  deleteFile(localUri: string): Promise<void>;
}

interface PersistedClipCacheManifest {
  readonly v: 1;
  readonly entries: Record<string, CachedClipPackEntry>;
  readonly tombstones: Record<string, ClipRevocationTombstone>;
}

/**
 * Default native storage adapter backed by Capacitor Preferences + Filesystem.
 */
export class CapacitorClipCacheStorage implements ClipCacheStorageAdapter {
  private readonly manifestKey: string;

  constructor(manifestKey: string = CLIP_CACHE_MANIFEST_KEY) {
    this.manifestKey = manifestKey;
  }

  async readManifest(): Promise<string | null> {
    try {
      const { value } = await Preferences.get({ key: this.manifestKey });
      return value ?? null;
    } catch {
      return null;
    }
  }

  async writeManifest(serialized: string): Promise<void> {
    await Preferences.set({ key: this.manifestKey, value: serialized });
  }

  async deleteFile(localUri: string): Promise<void> {
    const trimmed = localUri.trim();
    if (!trimmed) return;
    try {
      await Filesystem.deleteFile({ path: trimmed });
    } catch {
      // File may already be purged or unavailable on web preview
    }
  }
}

/**
 * Clean in-memory storage adapter for deterministic offline unit tests.
 */
export class InMemoryClipCacheStorage implements ClipCacheStorageAdapter {
  private manifestJson: string | null = null;
  readonly files = new Set<string>();
  readonly deletedUris: string[] = [];

  registerFile(localUri: string): void {
    if (localUri.trim()) {
      this.files.add(localUri.trim());
    }
  }

  async readManifest(): Promise<string | null> {
    return this.manifestJson;
  }

  async writeManifest(serialized: string): Promise<void> {
    this.manifestJson = serialized;
  }

  async deleteFile(localUri: string): Promise<void> {
    const trimmed = localUri.trim();
    if (!trimmed) return;
    this.files.delete(trimmed);
    this.deletedUris.push(trimmed);
  }
}

function emptyManifest(): PersistedClipCacheManifest {
  return { v: 1, entries: {}, tombstones: {} };
}

function parseManifest(raw: string | null): PersistedClipCacheManifest {
  if (!raw) return emptyManifest();
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedClipCacheManifest>;
    if (
      parsed &&
      parsed.v === 1 &&
      parsed.entries &&
      typeof parsed.entries === "object" &&
      parsed.tombstones &&
      typeof parsed.tombstones === "object"
    ) {
      return {
        v: 1,
        entries: { ...parsed.entries },
        tombstones: { ...parsed.tombstones },
      };
    }
  } catch {
    // Fail closed with empty manifest on corruption
  }
  return emptyManifest();
}

function tombstoneKey(mediaId: string, version?: string | null): string {
  return version ? `${mediaId}::${version}` : `${mediaId}::*`;
}

function cacheEntryKey(params: {
  readonly mediaId: string;
  readonly version: string;
  readonly sha256: string;
  readonly tenantId?: string;
  readonly siteId?: string;
  readonly sharedOem?: boolean;
}): string {
  const scope = params.sharedOem
    ? "shared_oem"
    : `${params.tenantId ?? ""}::${params.siteId ?? ""}`;
  return `${scope}::${params.mediaId}::${params.version}::${params.sha256.toLowerCase()}`;
}

/**
 * Explicit mode separation helper ensuring technicians never mistake offline/stale
 * cached walkthrough playback for live plant telemetry.
 */
export function getTelemetryModeBanner(params: {
  readonly telemetryOnline: boolean;
  readonly freshnessStatus: TelemetryFreshnessStatus;
}): string | null {
  if (
    !params.telemetryOnline ||
    params.freshnessStatus === "OFFLINE" ||
    params.freshnessStatus === "STALE"
  ) {
    return TELEMETRY_OFFLINE_BANNER;
  }
  return null;
}

export class OfflineClipCache {
  private readonly storage: ClipCacheStorageAdapter;

  constructor(storage?: ClipCacheStorageAdapter) {
    this.storage = storage ?? new CapacitorClipCacheStorage();
  }

  private async load(): Promise<PersistedClipCacheManifest> {
    return parseManifest(await this.storage.readManifest());
  }

  private async save(manifest: PersistedClipCacheManifest): Promise<void> {
    await this.storage.writeManifest(JSON.stringify(manifest));
  }

  private findTombstone(
    manifest: PersistedClipCacheManifest,
    mediaId: string,
    version?: string | null,
  ): ClipRevocationTombstone | null {
    const wildcard = manifest.tombstones[tombstoneKey(mediaId, null)];
    if (wildcard) return wildcard;
    if (version) {
      const exact = manifest.tombstones[tombstoneKey(mediaId, version)];
      if (exact) return exact;
    }
    return null;
  }

  async savePack(entry: CachedClipPackEntry): Promise<boolean> {
    const mediaId = entry.mediaId.trim();
    const version = entry.version.trim();
    const sha256 = entry.sha256.trim().toLowerCase();
    const assetId = entry.assetId.trim();
    const componentId = entry.componentId.trim();
    const localUri = entry.localUri.trim();
    const sharedOem = Boolean(entry.sharedOem);
    const tenantId = (entry.tenantId ?? "").trim();
    const siteId = (entry.siteId ?? "").trim();
    if (
      !mediaId ||
      !version ||
      !sha256 ||
      !assetId ||
      !componentId ||
      !localUri ||
      (!sharedOem && (!tenantId || !siteId)) ||
      !Number.isFinite(entry.cachedAtMs) ||
      !Number.isFinite(entry.validUntilMs)
    ) {
      return false;
    }

    const manifest = await this.load();
    // Never resurrect a tombstoned/revoked clip or version
    if (this.findTombstone(manifest, mediaId, version)) {
      await this.storage.deleteFile(localUri);
      return false;
    }

    const key = cacheEntryKey({
      mediaId,
      version,
      sha256,
      tenantId: sharedOem ? undefined : tenantId,
      siteId: sharedOem ? undefined : siteId,
      sharedOem,
    });
    manifest.entries[key] = {
      mediaId,
      version,
      sha256,
      assetId,
      componentId,
      ...(sharedOem ? { sharedOem: true } : { tenantId, siteId, sharedOem: false }),
      localUri,
      cachedAtMs: entry.cachedAtMs,
      validUntilMs: entry.validUntilMs,
    };
    await this.save(manifest);
    return true;
  }

  async getPlayableClip(
    mediaId: string,
    expectedAssetId: string,
    expectedComponentId: string,
    nowMs: number = Date.now(),
    requirements?: PlayableClipRequirements,
  ): Promise<CachedClipPackEntry | null> {
    const cleanMediaId = mediaId.trim();
    const cleanAssetId = expectedAssetId.trim();
    const cleanComponentId = expectedComponentId.trim();
    const cleanVersion = requirements?.expectedVersion?.trim() ?? "";
    const cleanSha256 = requirements?.expectedSha256?.trim().toLowerCase() ?? "";
    const cleanTenantId = requirements?.expectedTenantId?.trim() ?? "";
    const cleanSiteId = requirements?.expectedSiteId?.trim() ?? "";
    const allowSharedOem = Boolean(requirements?.allowSharedOem);

    if (
      !cleanMediaId ||
      !cleanAssetId ||
      !cleanComponentId ||
      !cleanVersion ||
      !cleanSha256 ||
      (!allowSharedOem && (!cleanTenantId || !cleanSiteId)) ||
      !Number.isFinite(nowMs)
    ) {
      return null;
    }

    const manifest = await this.load();
    if (this.findTombstone(manifest, cleanMediaId, cleanVersion)) {
      return null;
    }

    let entry: CachedClipPackEntry | undefined;
    if (cleanTenantId && cleanSiteId) {
      const privateKey = cacheEntryKey({
        mediaId: cleanMediaId,
        version: cleanVersion,
        sha256: cleanSha256,
        tenantId: cleanTenantId,
        siteId: cleanSiteId,
        sharedOem: false,
      });
      entry = manifest.entries[privateKey];
    }
    if (!entry && allowSharedOem) {
      const sharedKey = cacheEntryKey({
        mediaId: cleanMediaId,
        version: cleanVersion,
        sha256: cleanSha256,
        sharedOem: true,
      });
      entry = manifest.entries[sharedKey];
    }
    if (!entry) return null;

    if (nowMs > entry.validUntilMs) {
      return null;
    }

    if (
      entry.mediaId !== cleanMediaId ||
      entry.version !== cleanVersion ||
      entry.sha256.trim().toLowerCase() !== cleanSha256 ||
      entry.assetId !== cleanAssetId ||
      entry.componentId !== cleanComponentId
    ) {
      return null;
    }

    if (entry.sharedOem) {
      if (!allowSharedOem) return null;
    } else {
      if (
        !cleanTenantId ||
        !cleanSiteId ||
        (entry.tenantId ?? "").trim() !== cleanTenantId ||
        (entry.siteId ?? "").trim() !== cleanSiteId
      ) {
        return null;
      }
    }

    return entry;
  }

  async isTombstoned(mediaId: string, version?: string): Promise<boolean> {
    const cleanMediaId = mediaId.trim();
    if (!cleanMediaId) return false;
    const manifest = await this.load();
    return this.findTombstone(manifest, cleanMediaId, version) !== null;
  }

  async getRevocationRecord(
    mediaId: string,
    version?: string,
  ): Promise<ClipRevocationTombstone | null> {
    const cleanMediaId = mediaId.trim();
    if (!cleanMediaId) return null;
    const manifest = await this.load();
    return this.findTombstone(manifest, cleanMediaId, version);
  }

  async revokeClip(
    mediaId: string,
    version: string,
    reason: string,
    nowMs: number = Date.now(),
  ): Promise<boolean> {
    const deleted = await this.applyManifestCheck(
      [
        {
          mediaId,
          version,
          status: "revoked",
          reason,
        },
      ],
      nowMs,
    );
    return deleted.includes(mediaId.trim());
  }

  /**
   * Immediately tombstones and deletes any cached clip whose server status is
   * `'revoked'`, `'superseded'`, or `'expired'`, returning the list of deleted clip IDs.
   */
  async applyManifestCheck(
    serverResults: readonly ServerClipManifestResult[],
    nowMs: number = Date.now(),
  ): Promise<string[]> {
    const manifest = await this.load();
    const deletedIds: string[] = [];
    const seen = new Set<string>();
    let mutated = false;

    for (const item of serverResults) {
      const mediaId = item.mediaId.trim();
      if (!mediaId) continue;

      if (
        item.status === "revoked" ||
        item.status === "superseded" ||
        item.status === "expired"
      ) {
        const version = item.version?.trim() || null;
        const reason =
          item.reason?.trim() || `Clip ${item.status} by server manifest check.`;
        const record: ClipRevocationTombstone = {
          mediaId,
          version,
          status: item.status,
          reason,
          revokedAtMs: nowMs,
        };
        manifest.tombstones[tombstoneKey(mediaId, version)] = record;
        // Also tombstone wildcard if no specific version was given
        if (!version) {
          manifest.tombstones[tombstoneKey(mediaId, null)] = record;
        }
        mutated = true;

        for (const [entryKey, existing] of Object.entries(manifest.entries)) {
          if (
            existing &&
            existing.mediaId === mediaId &&
            (!version || existing.version === version)
          ) {
            delete manifest.entries[entryKey];
            await this.storage.deleteFile(existing.localUri);
            if (!seen.has(mediaId)) {
              seen.add(mediaId);
              deletedIds.push(mediaId);
            }
          }
        }
      }
    }

    if (mutated) {
      await this.save(manifest);
    }
    return deletedIds;
  }
}
