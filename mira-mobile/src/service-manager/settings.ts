/**
 * Programmable Service Manager settings & non-billable preflight check
 * (Spec §2.1 & §3).
 */

import type {
  AccountScope,
  AudioEndpoint,
  ServiceManagerCapabilities,
} from "../plugins/service-manager-voice";
import {
  deriveCanonicalHmacKey,
  type StorageBackend,
} from "./local-storage";
import {
  DEFAULT_OFFLINE_SAFE_POLICY,
  isBlockedPublicVoiceDestination,
  validateE164Phone,
  type OfflineSafeDestinationPolicy,
} from "./phone-validation";

export type ServiceManagerCallMode = "integrated_mira" | "conventional_tel";
export type ServiceManagerSettingsScope = "personal" | "managed";

export interface ServiceManagerSettings {
  readonly displayName: string;
  readonly mode: ServiceManagerCallMode;
  readonly primaryPhoneE164: string;
  readonly secondaryContactName: string;
  readonly secondaryContactPhoneE164: string;
  readonly preferredAudioRoute: AudioEndpoint;
  readonly scope: ServiceManagerSettingsScope;
  readonly managedLocked: boolean;
  /** ETag / version for Hub GET/PUT /api/voice/settings If-Match concurrency control. */
  readonly managedVersion: string | null;
  /** When offline and managed settings are stale, disable stale managed destinations. */
  readonly managedStaleOffline: boolean;
}

export const DEFAULT_SERVICE_MANAGER_SETTINGS: ServiceManagerSettings = {
  displayName: "Service Manager",
  mode: "integrated_mira",
  primaryPhoneE164: "",
  secondaryContactName: "Plant Control",
  secondaryContactPhoneE164: "",
  preferredAudioRoute: "earpiece",
  scope: "personal",
  managedLocked: false,
  managedVersion: null,
  managedStaleOffline: false,
};

export interface PreflightCheckItem {
  readonly id:
    | "native_capabilities"
    | "apk_safety_floor"
    | "account_authenticated"
    | "server_entitlement"
    | "destination_syntax"
    | "offline_hold_guard";
  readonly label: string;
  readonly status: "pass" | "warn" | "fail";
  readonly detail: string;
}

export interface PreflightReport {
  readonly billable: false;
  readonly effectiveMode: ServiceManagerCallMode;
  readonly canPlaceIntegratedCall: boolean;
  readonly canPlaceConventionalDial: boolean;
  readonly items: readonly PreflightCheckItem[];
}

export interface PreflightInputs {
  readonly capabilities: ServiceManagerCapabilities;
  readonly settings: ServiceManagerSettings;
  readonly authenticated: boolean;
  readonly serverFlagEnabled: boolean;
  readonly userEntitled: boolean;
  readonly online: boolean;
  readonly hasUnresolvedHoldOrFence: boolean;
  readonly policy?: OfflineSafeDestinationPolicy;
}

/**
 * Non-billable preflight check: evaluates native capabilities, APK safety floor,
 * auth, server entitlement, destination syntax, and offline hold guard without
 * creating a reservation or placing a call.
 */
export function runServiceManagerPreflight(inputs: PreflightInputs): PreflightReport {
  const {
    capabilities,
    settings,
    authenticated,
    serverFlagEnabled,
    userEntitled,
    online,
    hasUnresolvedHoldOrFence,
    policy = DEFAULT_OFFLINE_SAFE_POLICY,
  } = inputs;

  const items: PreflightCheckItem[] = [];

  const apkMeetsFloor = capabilities.currentApkVersion >= capabilities.minSafeVoiceApkVersion;
  const nativeComplete =
    capabilities.integratedVoiceSupported &&
    capabilities.secureQueueSupported &&
    capabilities.playbackGateSupported &&
    capabilities.nativeDisplayInterlockSupported &&
    capabilities.offlineLaunchGuardSupported;

  items.push({
    id: "native_capabilities",
    label: "Native voice bridge & display interlock",
    status: nativeComplete ? "pass" : "warn",
    detail: nativeComplete
      ? `Protocol v${capabilities.protocolVersion} ready (${capabilities.nativeFingerprint}).`
      : "Integrated native VoIP unavailable on this shell — falls back to conventional dialer.",
  });

  items.push({
    id: "apk_safety_floor",
    label: "Safe APK version floor",
    status: apkMeetsFloor ? "pass" : "fail",
    detail: apkMeetsFloor
      ? `APK v${capabilities.currentApkVersion} meets minimum v${capabilities.minSafeVoiceApkVersion}.`
      : `APK v${capabilities.currentApkVersion} is below minimum safe floor v${capabilities.minSafeVoiceApkVersion} (Mode A human dialer & static docs only).`,
  });

  items.push({
    id: "account_authenticated",
    label: "Authenticated technician session",
    status: authenticated ? "pass" : "fail",
    detail: authenticated
      ? "Authenticated session active."
      : "Sign in required for integrated MIRA voice; human escalation remains available.",
  });

  items.push({
    id: "server_entitlement",
    label: "Tenant feature flag & entitlement",
    status: serverFlagEnabled && userEntitled && online ? "pass" : "warn",
    detail:
      serverFlagEnabled && userEntitled && online
        ? "Integrated Service Manager enabled for this tenant."
        : !online
          ? "Offline — integrated voice unavailable; verified human dialer available."
          : "Integrated mode not enabled for this account — conventional dialer mode applies.",
  });

  const primaryValidation = settings.primaryPhoneE164
    ? validateE164Phone(settings.primaryPhoneE164)
    : null;
  const primaryBlocked =
    hasUnresolvedHoldOrFence &&
    primaryValidation?.normalizedE164 != null &&
    isBlockedPublicVoiceDestination(primaryValidation.normalizedE164, policy);

  const staleManagedBlocked =
    !online && settings.scope === "managed" && settings.managedStaleOffline;

  items.push({
    id: "destination_syntax",
    label: "Configured phone number (E.164)",
    status: !settings.primaryPhoneE164
      ? "warn"
      : primaryValidation?.valid && !staleManagedBlocked
        ? "pass"
        : "fail",
    detail: !settings.primaryPhoneE164
      ? "No direct phone number configured yet."
      : staleManagedBlocked
        ? "Managed destination is stale while offline and has been disabled."
        : primaryValidation?.valid
          ? `${primaryValidation.normalizedE164} (${primaryValidation.reachabilityNote})`
          : (primaryValidation?.errorMessage ?? "Invalid E.164 phone number."),
  });

  items.push({
    id: "offline_hold_guard",
    label: "Safety hold & launch guard",
    status: primaryBlocked ? "fail" : hasUnresolvedHoldOrFence ? "warn" : "pass",
    detail: primaryBlocked
      ? "Blocked: known public MIRA voice DID cannot be dialed while a safety hold or recovery fence is active."
      : hasUnresolvedHoldOrFence
        ? "Hold or recovery fence active — verified non-voice human escalation and static docs only."
        : "Clear.",
  });

  const canPlaceIntegratedCall =
    settings.mode === "integrated_mira" &&
    nativeComplete &&
    apkMeetsFloor &&
    authenticated &&
    serverFlagEnabled &&
    userEntitled &&
    online &&
    !hasUnresolvedHoldOrFence;

  const canPlaceConventionalDial =
    Boolean(primaryValidation?.valid) && !primaryBlocked && !staleManagedBlocked;

  return {
    billable: false,
    effectiveMode: canPlaceIntegratedCall ? "integrated_mira" : "conventional_tel",
    canPlaceIntegratedCall,
    canPlaceConventionalDial,
    items,
  };
}

const KEY_SETTINGS_MAP = "osm.service_manager_settings.v1";

export function loadScopedServiceManagerSettings(
  backend: StorageBackend,
  scope: AccountScope,
  devicePepper = "flm-keystore-device-pepper-v1",
): ServiceManagerSettings {
  try {
    const raw = backend.getItem(KEY_SETTINGS_MAP);
    if (!raw) return DEFAULT_SERVICE_MANAGER_SETTINGS;
    const map = JSON.parse(raw) as Record<string, ServiceManagerSettings>;
    const key = deriveCanonicalHmacKey(devicePepper, "service_manager_settings:v1", [
      scope.tenantId,
      scope.userId,
    ]);
    const saved = map[key];
    return saved ? { ...DEFAULT_SERVICE_MANAGER_SETTINGS, ...saved } : DEFAULT_SERVICE_MANAGER_SETTINGS;
  } catch {
    return DEFAULT_SERVICE_MANAGER_SETTINGS;
  }
}

export function saveScopedServiceManagerSettings(
  backend: StorageBackend,
  scope: AccountScope,
  settings: ServiceManagerSettings,
  devicePepper = "flm-keystore-device-pepper-v1",
): boolean {
  try {
    const raw = backend.getItem(KEY_SETTINGS_MAP);
    const map = raw ? (JSON.parse(raw) as Record<string, ServiceManagerSettings>) : {};
    const key = deriveCanonicalHmacKey(devicePepper, "service_manager_settings:v1", [
      scope.tenantId,
      scope.userId,
    ]);
    map[key] = settings;
    backend.setItem(KEY_SETTINGS_MAP, JSON.stringify(map));
    return true;
  } catch {
    return false;
  }
}
