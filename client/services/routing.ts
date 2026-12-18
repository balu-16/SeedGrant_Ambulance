/**
 * Driver Ola routing via SeedGrant FastAPI.
 *
 * POST /api/v1/maps/directions (DRIVER bearer) — {origin, destination}
 *   -> {polyline, distance_m, duration_s} where polyline is
 *      ordered {latitude, longitude} points.
 * GET /api/v1/maps/style -> {style, asset_token, expires_at}
 *
 * Malformed, no-route, disabled, or unreachable responses surface as null
 * so callers can show an unavailable ETA while keeping emergency controls
 * usable. The provider response is validated; never throws except for
 * API_DISABLED which is also downgraded to null for route callers.
 */

import { apiBaseUrl, request, ApiError } from "./api";

export interface LatLon {
  latitude: number;
  longitude: number;
}

export interface RouteResult {
  polyline: LatLon[];
  distanceM: number;
  durationS: number;
}

export interface MapStyleGrant {
  style: unknown;
  asset_token: string;
  expires_at: string;
}

const LAT_LIMIT = 90;
const LON_LIMIT = 180;

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function isUsableCoord(p: LatLon | null | undefined): p is LatLon {
  return (
    !!p &&
    Number.isFinite(p.latitude) &&
    Number.isFinite(p.longitude) &&
    !(
      (p.latitude === 0 || p.longitude === 0) &&
      p.latitude === 0 &&
      p.longitude === 0
    ) &&
    Math.abs(p.latitude) <= LAT_LIMIT &&
    Math.abs(p.longitude) <= LON_LIMIT
  );
}

function validatePolyline(raw: unknown): LatLon[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: LatLon[] = [];
  for (const p of raw) {
    if (
      p &&
      typeof p === "object" &&
      isFiniteNumber((p as Record<string, unknown>).latitude) &&
      isFiniteNumber((p as Record<string, unknown>).longitude) &&
      Math.abs((p as { latitude: number }).latitude) <= LAT_LIMIT &&
      Math.abs((p as { longitude: number }).longitude) <= LON_LIMIT &&
      !(
        (p as { latitude: number }).latitude === 0 &&
        (p as { longitude: number }).longitude === 0
      )
    ) {
      out.push({
        latitude: (p as { latitude: number }).latitude,
        longitude: (p as { longitude: number }).longitude,
      });
    }
  }
  return out.length >= 2 ? out : null;
}

function validateDirectionsData(data: unknown): {
  polyline: LatLon[];
  distance_m: number;
  duration_s: number;
} | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  const poly = validatePolyline(d.polyline);
  if (!poly) return null;
  if (!isFiniteNumber(d.distance_m) || d.distance_m <= 0) return null;
  if (!isFiniteNumber(d.duration_s) || d.duration_s <= 0) return null;
  return {
    polyline: poly,
    distance_m: d.distance_m as number,
    duration_s: d.duration_s as number,
  };
}

/**
 * Fetch a driving route via the driver API.
 * Returns null on any failure (including invalid coords, no route,
 * disabled maps, or aborted requests) — never throws for routing failures.
 * If the caller aborts, the underlying request is cancelled and null is
 * returned promptly; the caller should treat aborts as superseded.
 */
export async function fetchRoute(
  from: LatLon,
  to: LatLon,
  signal?: AbortSignal,
): Promise<RouteResult | null> {
  if (!isUsableCoord(from) || !isUsableCoord(to)) return null;
  if (signal?.aborted) return null;
  try {
    const data = await request<unknown>("/maps/directions", {
      method: "POST",
      body: {
        origin: { latitude: from.latitude, longitude: from.longitude },
        destination: { latitude: to.latitude, longitude: to.longitude },
      },
      signal,
    });
    // Backend may return {success:true, data:null} for documented no-route.
    if (data === null) return null;
    const validated = validateDirectionsData(data);
    if (!validated) return null;
    // If the caller abandoned the request while in-flight, ignore late data.
    if (signal?.aborted) return null;
    return {
      polyline: validated.polyline,
      distanceM: validated.distance_m,
      durationS: validated.duration_s,
    };
  } catch (e) {
    // Cancellation is a superseded request — surface as null, never as
    // a routing failure that would clear still-usable ETA. The caller
    // distinguishes via signal.aborted if it needs the distinction.
    if (e instanceof ApiError && e.code === "ABORTED") return null;
    if (signal?.aborted) return null;
    return null;
  }
}

/**
 * Fetch the basemap style grant (style + scoped asset token).
 * Returns null on any failure; callers should show a recoverable message.
 */
export async function fetchMapStyle(
  signal?: AbortSignal,
): Promise<MapStyleGrant | null> {
  if (signal?.aborted) return null;
  try {
    const data = await request<unknown>("/maps/style", { signal });
    if (!data || typeof data !== "object") return null;
    const d = data as Record<string, unknown>;
    const style = d.style;
    const token = d.asset_token;
    const expires = d.expires_at;
    if (!style || typeof style !== "object") return null;
    if (typeof token !== "string" || token.length === 0) return null;
    if (typeof expires !== "string" || Number.isNaN(Date.parse(expires)))
      return null;
    if (signal?.aborted) return null;
    return { style, asset_token: token, expires_at: expires };
  } catch (e) {
    if (e instanceof ApiError && e.code === "ABORTED") return null;
    if (signal?.aborted) return null;
    return null;
  }
}

/**
 * Resolve rewritten SeedGrant asset paths in a MapLibre style against the
 * configured API base. The backend rewrites TileJSON URLs to
 * `/api/v1/maps/assets/...`; this prefixes the base so the renderer can
 * fetch them from the correct origin.
 *
 * Idempotent — absolute http(s) and data/blob URLs are left untouched.
 */
export function resolveStyleAssets(style: unknown, base: string): unknown {
  const apiBase = base.replace(/\/+$/, "");
  const resolve = (v: unknown): unknown => {
    if (typeof v === "string") {
      if (v.startsWith("/") && !v.startsWith("//")) {
        return apiBase + v;
      }
      return v;
    }
    if (Array.isArray(v)) return v.map(resolve);
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        out[k] = resolve(val);
      }
      return out;
    }
    return v;
  };
  return resolve(style);
}

/** Current configured API base (origin only, no /api/v1 suffix). */
export function mapsApiBase(): string {
  return apiBaseUrl().replace(/\/+$/, "");
}

/** Throttle gate for route refresh — at most once per 30s per session+destination. */
export function shouldRefreshRoute(
  last: { sessionKey: string; destKey: string; at: number } | null,
  sessionKey: string,
  destKey: string,
  now: number,
  throttleMs = 30_000,
): boolean {
  if (!last) return true;
  if (last.sessionKey !== sessionKey || last.destKey !== destKey) return true;
  return now - last.at >= throttleMs;
}

export function formatDistance(m: number | null | undefined): string {
  if (m == null || !Number.isFinite(m) || m <= 0) return "—";
  return m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`;
}

export function formatEta(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return "—";
  const min = Math.max(1, Math.round(seconds / 60));
  return min >= 60 ? `${Math.floor(min / 60)}h ${min % 60}m` : `${min} min`;
}
