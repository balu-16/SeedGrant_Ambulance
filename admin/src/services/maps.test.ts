/**
 * Unit tests — Ola style grant URL resolution, scoped-bearer transformRequest
 * and renewal scheduling (plan §4/§5). The style fixture is the shared
 * contract fixture in /tmp/seedgrant-ola-contracts/ (minimal MapLibre style
 * with a relay-backed source); the live backend rewrites its URLs to
 * /api/v1/maps/assets/... before delivering it.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

import { API_BASE } from "@/services/apiBase";
import { ApiError } from "@/services/ApiError";

vi.mock("@/services/api", () => ({ request: vi.fn() }));

import { request } from "@/services/api";
import {
  fetchMapStyle,
  grantRefetchDelay,
  isAssetRequestUrl,
  makeTransformRequest,
  resolveAssetUrl,
  resolveStyleUrls,
} from "@/services/maps";

const CROSS_ORIGIN_BASE = "https://api.example.com/api/v1";
/** Origin of the default (possibly cross-origin) test API_BASE, if any. */
const DEFAULT_ORIGIN = /^https?:\/\//.test(API_BASE)
  ? new URL(API_BASE).origin
  : "";
const bearer = (token: string) => ["Bearer", token].join(" ");

const REWRITTEN_STYLE = {
  version: 8,
  name: "default-light-standard (synthetic fixture)",
  sources: {
    ola: {
      type: "vector",
      url: "/api/v1/maps/assets/styles/default-light-standard/tiles/{z}/{x}/{y}.pbf",
      attribution: "© Ola Maps",
    },
    tilejson: {
      type: "vector",
      url: "/api/v1/maps/assets/styles/default-light-standard/tiles.json",
      tiles: ["/api/v1/maps/assets/styles/default-light-standard/tiles/{z}/{x}/{y}.pbf"],
    },
  },
  glyphs: "/api/v1/maps/assets/fonts/{fontstack}/{range}.pbf",
  sprite: "/api/v1/maps/assets/styles/default-light-standard/sprite",
  layers: [{ id: "background", type: "background" }],
};

const grant = (overrides: object = {}) => ({
  style: REWRITTEN_STYLE,
  asset_token: "scoped-asset-token",
  expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
  ...overrides,
});

beforeEach(() => {
  vi.mocked(request).mockReset();
});

describe("fetchMapStyle", () => {
  it("fetches /maps/style through the authenticated request service", async () => {
    const payload = grant();
    vi.mocked(request).mockResolvedValue(payload);
    const result = await fetchMapStyle();

    expect(request).toHaveBeenCalledWith("/maps/style");
    expect(result.asset_token).toBe(payload.asset_token);
    expect(result.expires_at).toBe(payload.expires_at);
    expect(
      (result.style.sources as Record<string, { url?: string }>)["ola"]?.url,
    ).toBe(
      `${DEFAULT_ORIGIN}/api/v1/maps/assets/styles/default-light-standard/tiles/{z}/{x}/{y}.pbf`,
    );
  });

  it("rejects an invalid grant shape as a bad response", async () => {
    vi.mocked(request).mockResolvedValue(grant({ asset_token: "" }));
    await expect(fetchMapStyle()).rejects.toBeInstanceOf(ApiError);
    await expect(fetchMapStyle()).rejects.toMatchObject({ code: "BAD_RESPONSE" });
  });
});

describe("resolveStyleUrls", () => {
  it("leaves backend-rewritten asset paths untouched on same-origin", () => {
    const style = resolveStyleUrls(REWRITTEN_STYLE, "/api/v1") as unknown as typeof REWRITTEN_STYLE;
    expect(style.sources.ola.url).toBe(
      "/api/v1/maps/assets/styles/default-light-standard/tiles/{z}/{x}/{y}.pbf",
    );
    expect(style.sources.tilejson.tiles).toEqual([
      "/api/v1/maps/assets/styles/default-light-standard/tiles/{z}/{x}/{y}.pbf",
    ]);
    expect(style.glyphs).toBe("/api/v1/maps/assets/fonts/{fontstack}/{range}.pbf");
    expect(style.sprite).toBe(
      "/api/v1/maps/assets/styles/default-light-standard/sprite",
    );
  });

  it("resolves asset paths against a cross-origin API base", () => {
    const style = resolveStyleUrls(REWRITTEN_STYLE, CROSS_ORIGIN_BASE) as unknown as typeof REWRITTEN_STYLE;
    expect(style.sources.ola.url).toBe(
      `https://api.example.com/api/v1/maps/assets/styles/default-light-standard/tiles/{z}/{x}/{y}.pbf`,
    );
    expect(style.glyphs).toBe(
      `https://api.example.com/api/v1/maps/assets/fonts/{fontstack}/{range}.pbf`,
    );
    expect(style.sprite).toBe(
      `https://api.example.com/api/v1/maps/assets/styles/default-light-standard/sprite`,
    );
  });

  it("never mutates the fetched style object", () => {
    const input = JSON.parse(JSON.stringify(REWRITTEN_STYLE));
    resolveStyleUrls(input, CROSS_ORIGIN_BASE);
    expect(input).toEqual(REWRITTEN_STYLE);
  });

  it("passes foreign, data and blob URLs through untouched", () => {
    const style = {
      version: 8,
      glyphs: "https://tiles.olakrutrim.com/fonts/{fontstack}/{range}.pbf",
      sprite: "data:image/png;base64,AAAA",
      sources: {
        a: { type: "vector", tiles: ["blob:abc", "https://x/{z}/{x}/{y}.pbf"] },
      },
    };
    const out = resolveStyleUrls(style, CROSS_ORIGIN_BASE) as unknown as typeof style;
    expect(out.glyphs).toBe(style.glyphs);
    expect(out.sprite).toBe(style.sprite);
    expect(out.sources.a.tiles).toEqual(["blob:abc", "https://x/{z}/{x}/{y}.pbf"]);
  });
});

describe("resolveAssetUrl", () => {
  it("uses API_BASE as the default base", () => {
    expect(resolveAssetUrl("/api/v1/maps/assets/x.pbf")).toBe(
      `${DEFAULT_ORIGIN}/api/v1/maps/assets/x.pbf`,
    );
    expect(resolveAssetUrl("blob:abc")).toBe("blob:abc");
    expect(resolveAssetUrl("https://other.example/x.pbf")).toBe(
      "https://other.example/x.pbf",
    );
  });
});

describe("isAssetRequestUrl", () => {
  it("matches only the configured SeedGrant asset path", () => {
    expect(isAssetRequestUrl("/api/v1/maps/assets/tiles/1/2/3.pbf")).toBe(true);
    expect(isAssetRequestUrl(`${CROSS_ORIGIN_BASE}/maps/assets/tiles/1/2/3.pbf`, CROSS_ORIGIN_BASE)).toBe(true);
    // Absolute URL on another host never matches, path notwithstanding.
    expect(isAssetRequestUrl("https://evil.example/api/v1/maps/assets/tiles/1/2/3.pbf", CROSS_ORIGIN_BASE)).toBe(false);
    expect(isAssetRequestUrl("/api/v1/maps/style")).toBe(false);
    expect(isAssetRequestUrl("/api/v1/auth/me")).toBe(false);
  });
});

describe("makeTransformRequest", () => {
  it("attaches the scoped bearer only to asset requests", () => {
    const transform = makeTransformRequest(() => "scoped-asset-token");
    const tile = transform("/api/v1/maps/assets/tiles/1/2/3.pbf");
    expect(tile.headers).toEqual({ Authorization: bearer("scoped-asset-token") });

    const other = transform(`${CROSS_ORIGIN_BASE}/maps/style`);
    expect(other.headers).toEqual({});
    const foreign = transform("https://evil.example/api/v1/maps/assets/tiles/1/2/3.pbf");
    expect(foreign.headers).toEqual({});
  });

  it("resolves relative URLs against a cross-origin base and picks up a renewed token", () => {
    let token: string | null = "token-v1";
    const transform = makeTransformRequest(() => token, CROSS_ORIGIN_BASE);
    expect(transform("/api/v1/maps/assets/tiles/1/2/3.pbf").url).toBe(
      `${CROSS_ORIGIN_BASE}/maps/assets/tiles/1/2/3.pbf`,
    );
    token = "token-v2"; // renewal: closure must read the fresh value
    expect(transform("/api/v1/maps/assets/tiles/1/2/3.pbf").headers).toEqual({
      Authorization: bearer("token-v2"),
    });
  });

  it("sends no bearer when there is no token", () => {
    const transform = makeTransformRequest(() => null);
    expect(transform("/api/v1/maps/assets/a.pbf").headers).toEqual({});
  });
});

describe("grantRefetchDelay", () => {
  const now = 1_700_000_000_000;
  const expiresIn = (ms: number) => new Date(now + ms).toISOString();

  it("renews one minute before expiry", () => {
    expect(grantRefetchDelay(grant({ expires_at: expiresIn(5 * 60_000) }) as never, now)).toBe(
      4 * 60_000,
    );
  });

  it("never spins tighter than the minimum delay", () => {
    expect(grantRefetchDelay(grant({ expires_at: expiresIn(30_000) }) as never, now)).toBe(5_000);
    expect(grantRefetchDelay(grant({ expires_at: expiresIn(-60_000) }) as never, now)).toBe(5_000);
  });

  it("falls back on a missing or unparsable expiry", () => {
    expect(grantRefetchDelay(undefined, now)).toBe(30_000);
    expect(grantRefetchDelay(grant({ expires_at: "not-a-date" }) as never, now)).toBe(60_000);
  });
});
