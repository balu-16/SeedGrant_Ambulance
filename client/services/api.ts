/**
 * Centralized backend API client (FastAPI, `/api/v1`).
 *
 * Single place for the base URL, auth headers, token refresh, envelope
 * unwrapping, and error mapping. Screens/services must use this module —
 * no hardcoded URLs elsewhere.
 *
 * Offline behavior: when `EXPO_PUBLIC_API_URL` is empty or the backend is
 * unreachable, calls throw `ApiError` (`API_DISABLED` / `NETWORK_ERROR`)
 * callers surface an error instead of fabricating data.
 */

import { clearTokens, getTokens, saveTokens } from "./tokenStorage";

export { clearTokens, getTokens, saveTokens } from "./tokenStorage";

export interface BackendTokens {
  access_token: string;
  refresh_token: string;
}

export interface BackendUser {
  id: string;
  email: string;
  role: string;
}

export function apiBaseUrl(): string {
  const raw = (process.env.EXPO_PUBLIC_API_URL ?? "").trim();
  let base = raw.replace(/\/+$/, "");
  // Accept bare origin (https://host) or full prefix (https://host/api/v1);
  // never double the prefix when users paste the Swagger URL.
  base = base.replace(/\/api\/v1\/?$/i, "");
  return base;
}

/** False when no backend is configured — the app shows its config-required screen. */
export function isApiEnabled(): boolean {
  return apiBaseUrl().length > 0;
}

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 0, code = "UNKNOWN") {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

/** True when API is configured AND we hold tokens from a backend login. */
export async function isBackendLinked(): Promise<boolean> {
  return isApiEnabled() && (await getTokens()) !== null;
}

export interface RequestOptions {
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  body?: unknown;
  /** Attach Bearer token (default true). */
  auth?: boolean;
  /** Retry once after refresh on 401 (default true). */
  retry?: boolean;
  /** Cooperative cancellation — resolves to ApiError(ABORTED) before retry/refresh. */
  signal?: AbortSignal;
}

/**
 * Storage + fetch seams — injectable so node unit tests can exercise the
 * refresh/401 machinery without the native token stores. Production callers
 * use request(), which wires the real implementations.
 */
export interface ApiDeps {
  getTokens(): Promise<BackendTokens | null>;
  saveTokens(tokens: BackendTokens): Promise<void>;
  clearTokens(): Promise<void>;
  fetchImpl: typeof fetch;
}

function defaultDeps(): ApiDeps {
  // Bind the browser global. Some web runtimes throw "Illegal invocation"
  // when an unbound `window.fetch` is passed around as a function.
  return {
    getTokens,
    saveTokens,
    clearTokens,
    fetchImpl: (...args) => fetch(...args),
  };
}

/** Core request client — exported for sibling services (see emergency.ts). */
export function request<T>(
  path: string,
  opts: RequestOptions = {},
): Promise<T> {
  return requestCore<T>(defaultDeps(), path, opts);
}

/** The request loop with injectable seams (exported for node unit tests). */
export async function requestCore<T>(
  deps: ApiDeps,
  path: string,
  opts: RequestOptions = {},
): Promise<T> {
  const base = apiBaseUrl();
  if (!base) {
    throw new ApiError("Backend not configured", 0, "API_DISABLED");
  }
  const {
    method = "GET",
    body,
    auth = true,
    retry = true,
    signal: outer,
  } = opts;
  if (outer?.aborted) {
    throw new ApiError("Request aborted", 0, "ABORTED");
  }
  const tokens = auth ? await deps.getTokens() : null;
  const TIMEOUT_MS = 15000;
  const doFetch = async (): Promise<Response> => {
    const ctrl = new AbortController();
    const timer = setTimeout(
      () => ctrl.abort(new Error("timeout")),
      TIMEOUT_MS,
    );
    const onOuterAbort = () => {
      try {
        ctrl.abort(outer?.reason ?? new DOMException("Aborted", "AbortError"));
      } catch {
        ctrl.abort();
      }
    };
    if (outer) {
      if (outer.aborted) {
        clearTimeout(timer);
        throw new ApiError("Request aborted", 0, "ABORTED");
      }
      outer.addEventListener("abort", onOuterAbort, { once: true });
    }
    try {
      return await deps.fetchImpl(`${base}/api/v1${path}`, {
        method,
        headers: {
          "Content-Type": "application/json",
          ...(tokens ? { Authorization: `Bearer ${tokens.access_token}` } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: ctrl.signal as never,
      });
    } finally {
      clearTimeout(timer);
      if (outer) outer.removeEventListener("abort", onOuterAbort);
    }
  };
  let res: Response;
  try {
    res = await doFetch();
    // One idempotent retry for transient 5xx on GET (e.g. Render cold start).
    if (res.status >= 500 && method === "GET" && retry) {
      if (outer?.aborted) throw new ApiError("Request aborted", 0, "ABORTED");
      // Abortable delay — exits promptly on cancellation before retry.
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          clearTimeout(timer);
          reject(new ApiError("Request aborted", 0, "ABORTED"));
        };
        const timer = setTimeout(() => {
          if (outer) outer.removeEventListener("abort", onAbort);
          resolve();
        }, 800);
        if (outer) {
          outer.addEventListener("abort", onAbort, { once: true });
        }
        // If signal already aborted, onAbort will fire via Promise reject path.
      });
      if (outer?.aborted) throw new ApiError("Request aborted", 0, "ABORTED");
      res = await doFetch();
    }
  } catch (e) {
    if (e instanceof ApiError && e.code === "ABORTED") throw e;
    if (outer?.aborted) throw new ApiError("Request aborted", 0, "ABORTED");
    // AbortError from the internal timeout is still a network-style failure;
    // an external abort was already converted above.
    throw new ApiError(
      e instanceof Error
        ? e.name === "AbortError"
          ? "Request timed out — please retry"
          : `Network error: ${e.message}`
        : "Network error",
      0,
      "NETWORK_ERROR",
    );
  }
  // Refresh once on expired access token, then retry the original request.
  if (res.status === 401 && auth && retry && tokens) {
    if (outer?.aborted) throw new ApiError("Request aborted", 0, "ABORTED");
    const refreshed = await tryRefresh(deps, tokens.refresh_token);
    if (outer?.aborted) throw new ApiError("Request aborted", 0, "ABORTED");
    if (refreshed === "ok") {
      return requestCore<T>(deps, path, { ...opts, retry: false });
    }
    if (refreshed === "rejected") {
      // The server explicitly revoked/rejected the refresh token — the
      // session is truly gone, so drop the tokens and force a login.
      await deps.clearTokens();
      throw new ApiError(
        "Session expired — please log in again",
        401,
        "UNAUTHORIZED",
      );
    }
    // Transient network/server failure during refresh: the tokens may still
    // be perfectly valid, so keep them and surface a retryable error.
    throw new ApiError(
      "Connection lost while refreshing the session",
      0,
      "NETWORK_ERROR",
    );
  }
  let payload: {
    success?: boolean;
    data?: T;
    error?: { code?: string; message?: string };
  };
  try {
    payload = (await res.json()) as typeof payload;
  } catch {
    throw new ApiError(
      `Bad response (${res.status})`,
      res.status,
      "BAD_RESPONSE",
    );
  }
  if (!res.ok || payload.success === false || payload.data === undefined) {
    throw new ApiError(
      payload.error?.message ?? `Request failed (${res.status})`,
      res.status,
      payload.error?.code ?? "REQUEST_FAILED",
    );
  }
  return payload.data;
}

type RefreshOutcome = "ok" | "rejected" | "offline";

/**
 * Single-flight refresh: concurrent 401s share one POST /auth/refresh call.
 * The server rotates refresh tokens on every refresh, so without this a
 * burst of expired requests would burn several tokens and log the user out.
 */
let refreshInFlight: Promise<RefreshOutcome> | null = null;

function tryRefresh(
  deps: ApiDeps,
  refreshToken: string,
): Promise<RefreshOutcome> {
  if (!refreshInFlight) {
    refreshInFlight = (async (): Promise<RefreshOutcome> => {
      try {
        const base = apiBaseUrl();
        const res = await deps.fetchImpl(`${base}/api/v1/auth/refresh`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ refresh_token: refreshToken }),
        });
        const payload = (await res.json()) as {
          success?: boolean;
          data?: BackendTokens;
        };
        if (res.ok && payload.success && payload.data?.access_token) {
          await deps.saveTokens(payload.data);
          return "ok";
        }
        // Explicit rejection means the token is revoked/invalid; anything
        // else (5xx, malformed body, transport error) is treated as offline.
        return res.status === 401 || res.status === 400
          ? "rejected"
          : "offline";
      } catch {
        return "offline";
      } finally {
        refreshInFlight = null;
      }
    })();
  }
  return refreshInFlight;
}

// ---- Auth (backend field names match server schemas) ----

export interface LoginResponse {
  access_token: string;
  refresh_token: string;
  user: BackendUser;
}

export async function apiLogin(
  email: string,
  password: string,
): Promise<LoginResponse> {
  const data = await request<LoginResponse>("/auth/login", {
    method: "POST",
    body: { email, password },
    auth: false,
    retry: false,
  });
  await saveTokens({
    access_token: data.access_token,
    refresh_token: data.refresh_token,
  });
  return data;
}

export async function apiLogout(): Promise<void> {
  try {
    await request("/auth/logout", { method: "POST" });
  } catch {
    // Best effort — tokens are cleared regardless (see below).
  } finally {
    await clearTokens();
  }
}

export async function apiMe(): Promise<BackendUser> {
  return request<BackendUser>("/auth/me");
}

export async function apiChangePassword(
  currentPassword: string,
  newPassword: string,
): Promise<{ changed: boolean }> {
  return request<{ changed: boolean }>("/auth/change-password", {
    method: "POST",
    body: { current_password: currentPassword, new_password: newPassword },
  });
}

export interface BackendProfile {
  name: string;
  phone: string;
  region: string;
  hospital: string;
  hospital_id?: string | null;
  control_center: string;
}

export async function apiGetProfile(): Promise<BackendProfile> {
  return request<BackendProfile>("/auth/profile");
}

export async function apiUpdateProfile(
  patch: Partial<BackendProfile>,
  current?: BackendProfile,
): Promise<BackendProfile> {
  // The server's ProfileIn REPLACES every field (omitted = ""), so a partial
  // patch would wipe untouched fields. Contract-safe payload: start from the
  // caller's known current profile (or fetch it), apply the patch, and send
  // the FULL object. Callers without a current snapshot trigger a GET first.
  const base: BackendProfile = current ?? (await apiGetProfile());
  const hospitalChanged =
    patch.hospital !== undefined && patch.hospital !== (base.hospital ?? "");
  const body: BackendProfile = {
    name: patch.name ?? base.name ?? "",
    phone: patch.phone ?? base.phone ?? "",
    region: patch.region ?? base.region ?? "",
    hospital: patch.hospital ?? base.hospital ?? "",
    hospital_id:
      "hospital_id" in patch
        ? (patch.hospital_id ?? null)
        : hospitalChanged
          ? null
          : (base.hospital_id ?? null),
    control_center: patch.control_center ?? base.control_center ?? "",
  };
  return request<BackendProfile>("/auth/profile", {
    method: "PATCH",
    body,
  });
}

/**
 * Pure full-object payload builder (unit-test seam): patch wins per-field,
 * missing fields fall back to `current`, never to "" when current has a value.
 */
export function buildProfilePayload(
  current: BackendProfile,
  patch: Partial<BackendProfile>,
): BackendProfile {
  const hospitalChanged =
    patch.hospital !== undefined && patch.hospital !== (current.hospital ?? "");
  return {
    name: patch.name ?? current.name ?? "",
    phone: patch.phone ?? current.phone ?? "",
    region: patch.region ?? current.region ?? "",
    hospital: patch.hospital ?? current.hospital ?? "",
    hospital_id:
      "hospital_id" in patch
        ? (patch.hospital_id ?? null)
        : hospitalChanged
          ? null
          : (current.hospital_id ?? null),
    control_center: patch.control_center ?? current.control_center ?? "",
  };
}

// ---- Driver resources ----

export interface BackendAmbulance {
  id: string;
  vehicle_no: string;
  driver_id: string | null;
  hospital_id: string | null;
}

export async function apiMyAmbulance(): Promise<BackendAmbulance> {
  return request<BackendAmbulance>("/ambulances/mine");
}
