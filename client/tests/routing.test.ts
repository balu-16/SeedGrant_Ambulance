/**
 * Unit tests for Ola routing — response mapping, validation, abort,
 * throttling, and style resolution. The API client seams reuse the same
 * node:test surface as api-refresh.test.ts (no network).
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { requestCore, type ApiDeps } from "../services/api";
import {
  fetchRoute,
  fetchMapStyle,
  resolveStyleAssets,
  shouldRefreshRoute,
  formatDistance,
  formatEta,
} from "../services/routing";

process.env.EXPO_PUBLIC_API_URL = "http://testserver";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function withFetch(
  impl: typeof fetch,
  run: () => Promise<void>,
): Promise<void> {
  const real = globalThis.fetch;
  globalThis.fetch = impl;
  return run().finally(() => {
    globalThis.fetch = real;
  });
}

const FROM = { latitude: 16.5058, longitude: 80.652 };
const TO = { latitude: 16.5193, longitude: 80.6305 };

const directionsPayload = {
  success: true,
  data: {
    polyline: [
      { latitude: 16.5058, longitude: 80.652 },
      { latitude: 16.514, longitude: 80.6422 },
      { latitude: 16.5193, longitude: 80.6305 },
    ],
    distance_m: 4500,
    duration_s: 720,
  },
};

test("fetchRoute maps distance_m/duration_s to display types", async () => {
  await withFetch(
    (async () => jsonResponse(directionsPayload)) as typeof fetch,
    async () => {
      const r = await fetchRoute(FROM, TO);
      assert.ok(r);
      assert.equal(r!.distanceM, 4500);
      assert.equal(r!.durationS, 720);
      assert.equal(r!.polyline.length, 3);
      assert.equal(r!.polyline[0].latitude, 16.5058);
      assert.equal(r!.polyline[0].longitude, 80.652);
    },
  );
});

test("fetchRoute returns null on no-route null data", async () => {
  await withFetch(
    (async () => jsonResponse({ success: true, data: null })) as typeof fetch,
    async () => {
      const r = await fetchRoute(FROM, TO);
      assert.equal(r, null);
    },
  );
});

test("fetchRoute rejects (0,0) and out-of-range coordinates without network", async () => {
  let hits = 0;
  await withFetch(
    (async () => {
      hits++;
      return jsonResponse(directionsPayload);
    }) as typeof fetch,
    async () => {
      assert.equal(await fetchRoute({ latitude: 0, longitude: 0 }, TO), null);
      assert.equal(await fetchRoute(FROM, { latitude: 0, longitude: 0 }), null);
      assert.equal(
        await fetchRoute({ latitude: 91, longitude: 80.652 }, TO),
        null,
      );
      assert.equal(hits, 0);
    },
  );
});

test("fetchRoute validates polyline, distance and duration", async () => {
  // Empty or single-point polyline is unusable.
  await withFetch(
    (async () =>
      jsonResponse({
        success: true,
        data: {
          polyline: [{ latitude: 16.5, longitude: 80.6 }],
          distance_m: 100,
          duration_s: 60,
        },
      })) as typeof fetch,
    async () => {
      assert.equal(await fetchRoute(FROM, TO), null);
    },
  );
  // Zero distance/duration is unusable.
  await withFetch(
    (async () =>
      jsonResponse({
        success: true,
        data: {
          polyline: [
            { latitude: 16.5, longitude: 80.6 },
            { latitude: 16.6, longitude: 80.7 },
          ],
          distance_m: 0,
          duration_s: 0,
        },
      })) as typeof fetch,
    async () => {
      assert.equal(await fetchRoute(FROM, TO), null);
    },
  );
});

test("fetchRoute returns null on 503 MAPS_UNAVAILABLE without throwing", async () => {
  await withFetch(
    (async () =>
      jsonResponse(
        {
          success: false,
          error: { code: "MAPS_UNAVAILABLE", message: "Maps disabled" },
        },
        503,
      )) as typeof fetch,
    async () => {
      const r = await fetchRoute(FROM, TO);
      assert.equal(r, null);
    },
  );
});

test("fetchMapStyle returns grant with expiry and rejects malformed", async () => {
  const style = {
    version: 8,
    sources: {
      ola: { type: "vector", url: "/api/v1/maps/assets/tiles/{z}/{x}/{y}.pbf" },
    },
    layers: [],
  };
  await withFetch(
    (async () =>
      jsonResponse({
        success: true,
        data: {
          style,
          asset_token: "tkn",
          expires_at: new Date(Date.now() + 60_000).toISOString(),
        },
      })) as typeof fetch,
    async () => {
      const g = await fetchMapStyle();
      assert.ok(g);
      assert.equal(g!.asset_token, "tkn");
      assert.deepEqual(g!.style, style);
    },
  );
  await withFetch(
    (async () =>
      jsonResponse({
        success: true,
        data: { style: null, asset_token: "", expires_at: "bad" },
      })) as typeof fetch,
    async () => {
      assert.equal(await fetchMapStyle(), null);
    },
  );
  await withFetch(
    (async () =>
      jsonResponse(
        { success: false, error: { code: "MAPS_UNAVAILABLE", message: "off" } },
        503,
      )) as typeof fetch,
    async () => {
      assert.equal(await fetchMapStyle(), null);
    },
  );
});

test("resolveStyleAssets prefixes relative paths against the API base", () => {
  const style = {
    version: 8,
    sources: {
      ola: { type: "vector", url: "/api/v1/maps/assets/tiles/{z}/{x}/{y}.pbf" },
    },
    glyphs: "/api/v1/maps/assets/fonts/{fontstack}/{range}.pbf",
    layers: [{ id: "bg", type: "background" }],
  };
  const resolved = resolveStyleAssets(
    style,
    "http://127.0.0.1:8787",
  ) as typeof style;
  assert.equal(
    (resolved.sources.ola as { url: string }).url,
    "http://127.0.0.1:8787/api/v1/maps/assets/tiles/{z}/{x}/{y}.pbf",
  );
  assert.equal(
    resolved.glyphs,
    "http://127.0.0.1:8787/api/v1/maps/assets/fonts/{fontstack}/{range}.pbf",
  );
  // Absolute URLs are untouched.
  const abs = {
    sources: {
      ola: { type: "vector", url: "https://cdn.example.com/{z}.pbf" },
    },
  };
  const r2 = resolveStyleAssets(abs, "http://api") as typeof abs;
  assert.equal(r2.sources.ola.url, "https://cdn.example.com/{z}.pbf");
});

test("shouldRefreshRoute allows first, ignores within throttle, allows after and on dest change", () => {
  assert.equal(shouldRefreshRoute(null, "s1", "d1", 1000), true);
  const last = { sessionKey: "s1", destKey: "d1", at: 1000 };
  assert.equal(shouldRefreshRoute(last, "s1", "d1", 1000 + 10_000), false);
  assert.equal(shouldRefreshRoute(last, "s1", "d1", 1000 + 30_001), true);
  assert.equal(shouldRefreshRoute(last, "s1", "d2", 1000 + 5_000), true);
  assert.equal(shouldRefreshRoute(last, "s2", "d1", 1000 + 5_000), true);
});

test("format helpers keep the previous contract", () => {
  assert.equal(formatDistance(4500), "4.5 km");
  assert.equal(formatDistance(250), "250 m");
  assert.equal(formatEta(720), "12 min");
  assert.equal(formatEta(0), "—");
});

// Abort plumbing — requestCore exits promptly before retry/refresh.
test("requestCore aborts before fetch and does not call fetch", async () => {
  const deps: ApiDeps = {
    getTokens: async () => ({ access_token: "AT", refresh_token: "RT" }),
    saveTokens: async () => undefined,
    clearTokens: async () => undefined,
    fetchImpl: (async () => {
      throw new Error("should not be called");
    }) as typeof fetch,
  };
  const ctrl = new AbortController();
  ctrl.abort();
  await assert.rejects(
    requestCore(deps, "/maps/directions", { signal: ctrl.signal }),
    (e: unknown) => {
      assert.ok(
        e && typeof e === "object" && "code" in (e as Record<string, unknown>),
      );
      assert.equal((e as { code: string }).code, "ABORTED");
      return true;
    },
  );
});

test("requestCore aborts the GET 5xx retry delay promptly", async () => {
  const deps: ApiDeps = {
    getTokens: async () => ({ access_token: "AT", refresh_token: "RT" }),
    saveTokens: async () => undefined,
    clearTokens: async () => undefined,
    fetchImpl: (async () =>
      jsonResponse({ success: false, error: {} }, 503)) as typeof fetch,
  };
  const ctrl = new AbortController();
  // Start a GET that will 503 then wait 800ms before retry; abort during that window.
  const pending = requestCore(deps, "/maps/style", {
    signal: ctrl.signal,
  }).then(
    () => "resolved" as const,
    (e: unknown) => (e as { code?: string }).code ?? "unknown",
  );
  setTimeout(() => ctrl.abort(), 100);
  const outcome = await pending;
  assert.equal(outcome, "ABORTED");
  // Listener cleanup: after abort, the external signal should have no lingering abort listeners from this request.
  // We cannot directly count listeners in Node, but a second abort must not throw.
  ctrl.abort();
});

test("fetchRoute respects a pre-aborted signal without network", async () => {
  let hits = 0;
  await withFetch(
    (async () => {
      hits++;
      return jsonResponse(directionsPayload);
    }) as typeof fetch,
    async () => {
      const ctrl = new AbortController();
      ctrl.abort();
      const r = await fetchRoute(FROM, TO, ctrl.signal);
      assert.equal(r, null);
      assert.equal(hits, 0);
    },
  );
});

test("superseded fetchRoute result is ignored when aborted mid-flight", async () => {
  const ctrl = new AbortController();
  let resolveFetch: (v: Response) => void = () => undefined;
  const gate = new Promise<Response>((res) => {
    resolveFetch = res;
  });
  await withFetch(
    ((_input: unknown, init?: RequestInit) => {
      if (init?.signal?.aborted)
        return Promise.reject(new DOMException("Aborted", "AbortError"));
      (init?.signal as AbortSignal | undefined)?.addEventListener(
        "abort",
        () => {
          // Mimic fetch behavior: reject on abort (gate never resolves for this call)
        },
      );
      return gate.then(() => jsonResponse(directionsPayload));
    }) as typeof fetch,
    async () => {
      const pending = fetchRoute(FROM, TO, ctrl.signal);
      // Abort before the gate resolves.
      ctrl.abort();
      resolveFetch(jsonResponse(directionsPayload));
      const r = await pending;
      // The aborted request resolves to null (superseded), not the late payload.
      assert.equal(r, null);
    },
  );
});
