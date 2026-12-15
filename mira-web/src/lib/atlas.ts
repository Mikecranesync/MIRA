/**
 * Atlas CMMS client — REST API with JWT auth.
 *
 * Mirrors the pattern from mira-mcp/cmms/atlas.py but in TypeScript.
 * Handles: admin signin, user signup, work order + asset creation.
 */
import { deriveAtlasPassword } from "./crypto.js";
import type { AtlasEntitledTenant } from "../capabilities/stripe-events.js";

const ATLAS_URL =
  process.env.ATLAS_API_URL || "http://atlas-api:8080";

let _adminToken = "";
let _adminTokenExpires = 0;

export interface AtlasAuth {
  accessToken: string;
  companyId: number;
  userId: number;
}

async function adminToken(): Promise<string> {
  if (_adminToken && Date.now() < _adminTokenExpires) return _adminToken;

  const user = process.env.PLG_ATLAS_ADMIN_USER;
  const pass = process.env.PLG_ATLAS_ADMIN_PASSWORD;
  if (!user || !pass) throw new Error("PLG_ATLAS_ADMIN credentials not set");

  const resp = await fetch(`${ATLAS_URL}/auth/signin`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: user, password: pass }),
  });

  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Atlas admin signin failed (${resp.status}): ${text}`);
  }

  const data = await resp.json();
  _adminToken = data.accessToken || data.token || "";
  _adminTokenExpires = Date.now() + 82800_000; // 23 hours
  return _adminToken;
}

function headers(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
}

/**
 * Create a new user in Atlas CMMS via the signup endpoint.
 * Returns the user's auth data (token, companyId, userId).
 */
export async function signupUser(
  email: string,
  password: string,
  firstName: string,
  lastName: string,
  companyName: string
): Promise<AtlasAuth> {
  const resp = await fetch(`${ATLAS_URL}/auth/signup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email,
      password,
      firstName: firstName || email.split("@")[0],
      lastName: lastName || "",
      companyName,
    }),
  });

  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Atlas signup failed (${resp.status}): ${text}`);
  }

  const data = await resp.json();
  return {
    accessToken: data.accessToken || data.token || "",
    companyId: data.companyId || data.company?.id || 0,
    userId: data.userId || data.user?.id || data.id || 0,
  };
}

/**
 * Sign in an existing Atlas user.
 */
export async function signinUser(
  email: string,
  password: string
): Promise<AtlasAuth> {
  const resp = await fetch(`${ATLAS_URL}/auth/signin`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });

  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Atlas signin failed (${resp.status}): ${text}`);
  }

  const data = await resp.json();
  return {
    accessToken: data.accessToken || data.token || "",
    companyId: data.companyId || data.company?.id || 0,
    userId: data.userId || data.user?.id || data.id || 0,
  };
}

/** Sign in as the Atlas user recorded for this exact Web tenant. */
export async function signinTenantAtlas(tenant: AtlasEntitledTenant): Promise<AtlasAuth> {
  if (tenant.atlas_company_id <= 0 || tenant.atlas_user_id <= 0 || !tenant.email) {
    throw new Error("Tenant Atlas credentials are unavailable");
  }
  const session = await signinUser(tenant.email, deriveAtlasPassword(tenant.id));
  if (!session.accessToken.trim() || session.companyId !== tenant.atlas_company_id ||
      session.userId !== tenant.atlas_user_id) {
    throw new Error("Atlas account does not match the bound tenant");
  }
  return session;
}

/**
 * Create a work order with the tenant's Atlas session.
 */
export async function createWorkOrder(wo: {
  title: string;
  description: string;
  priority: "NONE" | "LOW" | "MEDIUM" | "HIGH";
  status?: string;
  category?: string;
  companyId?: number;
}, authToken: string): Promise<Record<string, unknown>> {
  if (!authToken.trim()) throw new Error("Tenant Atlas authorization is required");
  const resp = await fetch(`${ATLAS_URL}/work-orders`, {
    method: "POST",
    headers: headers(authToken),
    body: JSON.stringify({
      title: wo.title,
      description: wo.description,
      priority: wo.priority,
      status: wo.status || "OPEN",
    }),
  });

  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Atlas WO creation failed (${resp.status}): ${text}`);
  }

  return resp.json();
}

/**
 * Create an asset with the tenant's Atlas session.
 */
export async function createAsset(asset: {
  name: string;
  description?: string;
  model?: string;
  area?: string;
}, authToken: string): Promise<Record<string, unknown>> {
  if (!authToken.trim()) throw new Error("Tenant Atlas authorization is required");
  const resp = await fetch(`${ATLAS_URL}/assets`, {
    method: "POST",
    headers: headers(authToken),
    body: JSON.stringify({
      name: asset.name,
      description: asset.description || "",
      model: asset.model || "",
      area: asset.area || "",
    }),
  });

  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Atlas asset creation failed (${resp.status}): ${text}`);
  }

  return resp.json();
}

export async function getAtlasUserRole(atlasUserId: number): Promise<"ADMIN" | "USER"> {
  // Atlas returns user details including role name; fall back to USER on any failure.
  try {
    const res = await fetch(`${ATLAS_URL}/users/${atlasUserId}`, {
      headers: { Authorization: `Bearer ${await adminToken()}` },
    });
    if (!res.ok) return "USER";
    const data = (await res.json()) as { role?: { name?: string } };
    const name = data.role?.name?.toUpperCase() ?? "";
    return name.includes("ADMIN") ? "ADMIN" : "USER";
  } catch {
    return "USER";
  }
}

export async function getAsset(atlasAssetId: number): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(`${ATLAS_URL}/assets/${atlasAssetId}`, {
      headers: { Authorization: `Bearer ${await adminToken()}` },
    });
    if (!res.ok) return null;
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** List assets in the company verified by signinTenantAtlas. */
export async function listTenantAssets(
  session: AtlasAuth,
  limit: number,
  assetIds: readonly number[] = [],
): Promise<Array<{ id: number; name: string }>> {
  if (!session.accessToken.trim() || !Number.isSafeInteger(session.companyId) || session.companyId < 1) {
    throw new Error("Tenant Atlas authorization is required");
  }
  const filterFields: Array<{ field: string; operation: string; value: number; values?: readonly number[] }> = [
    { field: "company.id", operation: "eq", value: session.companyId },
  ];
  if (assetIds.length) {
    // The Atlas criteria parser requires a value even for an "in" filter.
    filterFields.push({ field: "id", operation: "in", value: assetIds[0], values: assetIds });
  }
  const res = await fetch(`${ATLAS_URL}/assets/search`, {
    method: "POST",
    headers: headers(session.accessToken),
    body: JSON.stringify({ pageSize: limit, pageNum: 0, filterFields }),
    redirect: "error",
  });
  if (!res.ok) throw new Error(`Atlas asset lookup failed (${res.status})`);
  const data = (await res.json()) as { content?: unknown };
  if (!Array.isArray(data.content)) throw new Error("Atlas asset lookup returned an invalid page");
  return data.content.filter((asset): asset is { id: number; name: string } =>
    Number.isSafeInteger(asset?.id) && asset.id > 0 && typeof asset.name === "string",
  );
}

/**
 * List work orders in the signed-in Atlas user's company.
 */
export async function listWorkOrders(
  authToken: string,
  status?: string,
  limit = 50
): Promise<Record<string, unknown>> {
  if (!authToken.trim()) throw new Error("Tenant Atlas authorization is required");
  const params = new URLSearchParams();
  if (status) params.set("status", status);
  params.set("limit", String(limit));

  const resp = await fetch(
    `${ATLAS_URL}/work-orders/search?${params}`,
    { headers: headers(authToken) }
  );

  if (!resp.ok) return { error: `Failed to list WOs (${resp.status})` };
  return resp.json();
}
