/**
 * Ola Maps style grant (plan §4 "Style and assets") — the portal's only path
 * to basemap styles. `GET /api/v1/maps/style` returns `{ style, asset_token,
 * expires_at }` where `style` is a MapLibre style whose source/tile/font/
 * sprite URLs the backend rewrote to `/api/v1/maps/assets/...`. This module
 * resolves those paths against the configured API base (same-origin proxy in
 * dev/demo, Vercel rewrite or cross-origin VITE_API_URL in production) and
 * builds the `transformRequest` that attaches the scoped `asset_token`
 * bearer ONLY to that SeedGrant asset path — never to the session bearer,
 * which only ever travels on the style request itself (via services/api.ts).
 */

import type { StyleSpecification } from "maplibre-gl";

import { API_BASE } from "@/services/apiBase";
import { ApiError } from "@/services/ApiError";
import { request } from "@/services/api";

/** One in-memory style grant (never persisted; cleared with the session). */
export interface MapGrant {
  style: StyleSpecification;
  asset_token: string;
  /** ISO 8601 UTC grant expiry — refresh one minute before this. */
  expires_at: string;
}

/** Renew the grant this long before `expires_at` (plan §4). */
export const GRANT_RENEW_BEFORE_MS = 60_000;
/** Never spin tighter than this between renewals (clock-skew guard). */
const MIN_RENEW_DELAY_MS = 5_000;
/** Fallback interval when the expiry cannot be parsed (never loop). */
const FALLBACK_RENEW_DELAY_MS = 60_000;
/** Interval while the first grant is still pending. */
const PENDING_RENEW_DELAY_MS = 30_000;

/** Absolute or blob/data URLs never need base resolution. */
function isAbsoluteUrl(url: string): boolean {
  return (
    /^https?:\/\//i.test(url) || url.startsWith("data:") || url.startsWith("blob:")
  );
}

/** Origin of the configured API base ("" when same-origin). */
function apiOrigin(apiBase: string): string {
  try {
    return new URL(apiBase).origin;
  } catch {
    // Relative base ("/api/v1") — same origin, paths resolve as-is.
    return "";
  }
}

/**
 * Resolve one style resource URL against the configured API base. Backend-
 * rewritten `/api/v1/maps/assets/...` paths become absolute on a cross-
 * origin deployment and stay relative on same-origin (dev proxy/Vercel
 * rewrite). Tile placeholders `{z}`/`{x}`/`{y}` and sprite suffixes are
 * preserved untouched.
 */
export function resolveAssetUrl(url: string, apiBase: string = API_BASE): string {
  if (isAbsoluteUrl(url)) return url;
  if (url.startsWith("/")) return apiOrigin(apiBase) + url;
  return url;
}

const URL_KEYS = new Set(["url", "glyphs", "sprite"]);
const TILES_KEYS = new Set(["tiles"]);

/**
 * Deep copy of the style with every source/tile/font/sprite URL resolved
 * against the API base, including nested TileJSON `tiles` templates. The
 * fetched object is never mutated (React Query caches it).
 */
export function resolveStyleUrls(style: unknown, apiBase: string = API_BASE): StyleSpecification {
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (value !== null && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        if (URL_KEYS.has(key) && typeof entry === "string") {
          out[key] = resolveAssetUrl(entry, apiBase);
        } else if (TILES_KEYS.has(key) && Array.isArray(entry)) {
          out[key] = entry.map((tile) =>
            typeof tile === "string" ? resolveAssetUrl(tile, apiBase) : walk(tile),
          );
        } else {
          out[key] = walk(entry);
        }
      }
      return out;
    }
    return value;
  };
  return walk(style) as StyleSpecification;
}

/**
 * True only for the configured SeedGrant asset path (`<API_BASE>/maps/
 * assets`, i.e. `/api/v1/maps/assets/...`). Absolute URLs on any other
 * origin never match, so the scoped bearer cannot leak to a foreign host
 * even if a style URL is untrusted.
 */
export function isAssetRequestUrl(url: string, apiBase: string = API_BASE): boolean {
  const base = apiBase.replace(/\/+$/, "") + "/maps/assets";
  if (url === base || url.startsWith(base + "/")) return true;
  const assetPath = "/api/v1/maps/assets";
  if (!isAbsoluteUrl(url)) {
    return url === assetPath || url.startsWith(assetPath + "/");
  }
  // Absolute style URLs (sprite/glyphs rewritten server-side to the API
  // origin) match by pathname — but only from a trusted origin: the
  // configured API origin, this page's origin, or (dev only) another
  // loopback origin, since the vite proxy rewrites the style's Host to
  // the backend-direct localhost:8000. A foreign origin with the same
  // path must never receive the scoped bearer.
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const trusted = new Set<string>();
  const configured = apiOrigin(apiBase);
  if (configured) trusted.add(configured);
  const pageOrigin =
    typeof window !== "undefined" ? (window.location?.origin ?? "") : "";
  if (pageOrigin) trusted.add(pageOrigin);
  if (!trusted.has(parsed.origin)) {
    const loopback = (h: string) => h === "localhost" || h === "127.0.0.1" || h === "::1";
    const pageHost = typeof window !== "undefined" ? window.location.hostname : "";
    if (!(loopback(parsed.hostname) && loopback(pageHost) && parsed.protocol === "http:")) {
      return false;
    }
  }
  const p = parsed.pathname;
  return p === assetPath || p.startsWith(assetPath + "/") || p === base || p.startsWith(base + "/");
}

/**
 * MapLibre `transformRequest` that attaches the scoped asset bearer only to
 * the SeedGrant asset path (and resolves relative style URLs first).
 * `getToken` is read on every request so a renewed grant takes effect
 * without remounting the renderer.
 */
export function makeTransformRequest(
  getToken: () => string | null | undefined,
  apiBase: string = API_BASE,
) {
  return (url: string) => {
    let resolved = resolveAssetUrl(url, apiBase);
    // MapLibre fetches tiles/TileJSON inside its Web Worker, where a
    // relative URL cannot be parsed against the blob: worker base
    // ("Failed to construct 'Request'") — runtime-verified in Chrome.
    // Absolutize same-origin asset paths against the page origin.
    if (resolved.startsWith("/") && typeof window !== "undefined") {
      resolved = window.location.origin + resolved;
    }
    const headers: Record<string, string> = {};
    const token = getToken();
    if (token && isAssetRequestUrl(resolved, apiBase)) {
      headers.Authorization = `Bearer ${token}`;
    }
    return { url: resolved, headers };
  };
}

/**
 * Delay until the next grant renewal (`refetchInterval`): one minute before
 * `expires_at`, clamped so a skewed clock cannot loop. Returns a pending
 * fallback while the first grant loads.
 */
export function grantRefetchDelay(data: MapGrant | undefined, now: number = Date.now()): number {
  if (!data) return PENDING_RENEW_DELAY_MS;
  const expires = Date.parse(data.expires_at);
  if (Number.isNaN(expires)) return FALLBACK_RENEW_DELAY_MS;
  return Math.max(MIN_RENEW_DELAY_MS, expires - now - GRANT_RENEW_BEFORE_MS);
}

/**
 * GET /maps/style through the portal's existing authenticated request
 * service (session bearer attached by services/api.ts; this call itself
 * sends no cookies beyond the same-origin default).
 */
export async function fetchMapStyle(): Promise<MapGrant> {
  const data = await request<{ style: unknown; asset_token?: unknown; expires_at?: unknown }>(
    "/maps/style",
  );
  const style = data?.style;
  const assetToken = data?.asset_token;
  const expiresAt = data?.expires_at;
  if (
    style === null ||
    typeof style !== "object" ||
    typeof assetToken !== "string" ||
    !assetToken ||
    typeof expiresAt !== "string" ||
    !expiresAt
  ) {
    throw new ApiError(
      "Map service returned an invalid style grant — please retry",
      0,
      "BAD_RESPONSE",
    );
  }
  return {
    style: resolveStyleUrls(style),
    asset_token: assetToken,
    expires_at: expiresAt,
  };
}
