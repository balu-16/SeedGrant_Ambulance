/**
 * Native LiveRouteMap — bundled Ola basemap via react-native-webview.
 * Renders a deterministic html document (MapLibre UMD + renderer) with
 * EXPO_PUBLIC_API_URL as baseUrl and a strict navigation policy. The
 * renderer handles [longitude, latitude] geometry, marker/route updates,
 * and disposal; this host only ships validated JSON through the bridge.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { RouteMap } from "@/components/Artwork";
import { Txt } from "@/components/ui";
import { apiBaseUrl } from "@/services/api";
import { MAP_DOCUMENT_HTML } from "@/services/mapDocument.generated";
import {
  fetchMapStyle,
  resolveStyleAssets,
  mapsApiBase,
  type LatLon,
  type MapStyleGrant,
} from "@/services/routing";

export interface LiveRouteMapProps {
  origin: LatLon | null | undefined;
  destination: LatLon | null | undefined;
  route?: LatLon[];
  height?: number;
  active?: boolean;
  /** Optional externally-supplied style grant; when omitted the map fetches its own */
  styleGrant?: MapStyleGrant | null;
  /** Stable key for fit requests; destination change implies fit */
  destinationKey?: string | null;
}

function usable(p: LatLon | null | undefined): p is LatLon {
  return (
    !!p &&
    Number.isFinite(p.latitude) &&
    Number.isFinite(p.longitude) &&
    !(p.latitude === 0 && p.longitude === 0) &&
    Math.abs(p.latitude) <= 90 &&
    Math.abs(p.longitude) <= 180
  );
}

function copyLL(p: LatLon | null | undefined): LatLon | null {
  if (!usable(p)) return null;
  return {
    latitude: (p as LatLon).latitude,
    longitude: (p as LatLon).longitude,
  };
}

// Lazily resolve WebView so Metro doesn't bundle it for web / SSR probes.
function getWebView(): React.ComponentType<Record<string, unknown>> | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require("react-native-webview");
    return (mod.WebView ?? null) as React.ComponentType<
      Record<string, unknown>
    >;
  } catch {
    return null;
  }
}

export function LiveRouteMap({
  origin,
  destination,
  route: routeProp,
  height = 110,
  active = false,
  styleGrant: styleGrantProp,
  destinationKey,
}: LiveRouteMapProps) {
  const WebView = useMemo(() => getWebView(), []);
  const [externalGrant, setExternalGrant] = useState<MapStyleGrant | null>(
    styleGrantProp ?? null,
  );
  const [ready, setReady] = useState(false);
  const [initSent, setInitSent] = useState(false);
  const [basemapError, setBasemapError] = useState<string | null>(null);
  const basemapRetriesRef = useRef(0);
  const webRef = useRef<unknown>(null);
  const didFitRef = useRef(false);
  const prevDestKeyRef = useRef<string | null>(null);
  const grantTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const apiBase = mapsApiBase() || apiBaseUrl();

  // Style grant lifecycle — fetch when not supplied, refresh 1m before expiry,
  // clear on unmount/logout, never remount the WebView on token refresh.
  useEffect(() => {
    if (styleGrantProp !== undefined) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setExternalGrant(styleGrantProp);
      return;
    }
    let cancelled = false;
    const ctrl = new AbortController();
    const load = async () => {
      const g = await fetchMapStyle(ctrl.signal);
      if (cancelled || ctrl.signal.aborted) return;
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setExternalGrant(g);
      if (!g) {
        setBasemapError("Basemap unavailable — showing route status");
        return;
      }
      // schedule refresh 60s before expiry, or 15s if already within 75s window
      const exp = Date.parse(g.expires_at);
      const ms = Number.isFinite(exp) ? exp - Date.now() - 60_000 : 60_000;
      const delay = Math.max(5_000, Math.min(ms, 5 * 60_000));
      grantTimerRef.current = setTimeout(() => {
        if (cancelled) return;
        const retry = new AbortController();
        void fetchMapStyle(retry.signal).then((ng) => {
          if (cancelled || retry.signal.aborted) return;
          if (ng) setExternalGrant(ng);
        });
      }, delay);
    };
    void load();
    return () => {
      cancelled = true;
      ctrl.abort();
      if (grantTimerRef.current) clearTimeout(grantTimerRef.current);
    };
  }, [styleGrantProp]);

  const sendInit = useCallback(() => {
    if (!externalGrant || !apiBase) return;
    const w = webRef.current as unknown as {
      injectJavaScript?: (js: string) => void;
    } | null;
    if (!w?.injectJavaScript) return;
    const style = resolveStyleAssets(externalGrant.style, apiBase);
    const destKey =
      destinationKey ??
      (usable(destination)
        ? `${(destination as LatLon).latitude}:${(destination as LatLon).longitude}`
        : "");
    const isDestChange =
      prevDestKeyRef.current !== null && prevDestKeyRef.current !== destKey;
    const shouldFit = !didFitRef.current || isDestChange;
    const payload = {
      type: "init",
      style,
      asset_token: externalGrant.asset_token,
      apiBase,
      origin: copyLL(origin),
      destination: copyLL(destination),
      route: Array.isArray(routeProp)
        ? routeProp.filter((p): p is LatLon => usable(p))
        : [],
      fit: shouldFit,
    };
    w.injectJavaScript(
      `window.__seedgrantReceive(${JSON.stringify(payload)}); true;`,
    );
    if (shouldFit) {
      didFitRef.current = true;
      prevDestKeyRef.current = destKey;
    }
    if (shouldFit && destKey) prevDestKeyRef.current = destKey;
    // If first successful route fits, later GPS-only updates don't refit.
    if (Array.isArray(routeProp) && routeProp.length >= 2)
      didFitRef.current = true;
    setInitSent(true);
  }, [externalGrant, apiBase, origin, destination, routeProp, destinationKey]);

  const sendUpdate = useCallback(() => {
    if (!ready || !initSent) return;
    const w = webRef.current as unknown as {
      injectJavaScript?: (js: string) => void;
    } | null;
    if (!w?.injectJavaScript) return;
    const destKey =
      destinationKey ??
      (usable(destination)
        ? `${(destination as LatLon).latitude}:${(destination as LatLon).longitude}`
        : "");
    // Fit only on a genuine destination change (or first destination
    // arrival) — never on empty→empty GPS-only updates, which would
    // yank the camera on every fix.
    const isDestChange =
      (prevDestKeyRef.current === null && destKey !== "") ||
      (prevDestKeyRef.current !== null && prevDestKeyRef.current !== destKey);
    const shouldFit = !!isDestChange;
    const payload: Record<string, unknown> = {
      type: "update",
      apiBase,
    };
    if (externalGrant?.asset_token)
      payload.asset_token = externalGrant.asset_token;
    payload.origin = copyLL(origin);
    payload.destination = copyLL(destination);
    payload.route = Array.isArray(routeProp)
      ? routeProp.filter((p): p is LatLon => usable(p))
      : [];
    payload.fit = shouldFit;
    w.injectJavaScript(
      `window.__seedgrantReceive(${JSON.stringify(payload)}); true;`,
    );
    if (shouldFit) {
      prevDestKeyRef.current = destKey;
      didFitRef.current = true;
    }
  }, [
    ready,
    initSent,
    apiBase,
    externalGrant,
    origin,
    destination,
    routeProp,
    destinationKey,
  ]);

  useEffect(() => {
    if (ready && externalGrant && !initSent) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      sendInit();
    }
  }, [ready, externalGrant, initSent, sendInit]);

  useEffect(() => {
    if (ready && initSent) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      sendUpdate();
    }
  }, [ready, initSent, origin, destination, routeProp, externalGrant]);

  // Dispose renderer on unmount.
  useEffect(() => {
    return () => {
      if (grantTimerRef.current) clearTimeout(grantTimerRef.current);
      const w = webRef.current as unknown as {
        injectJavaScript?: (js: string) => void;
      } | null;
      if (w?.injectJavaScript) {
        try {
          w.injectJavaScript(
            `window.__seedgrantDispose && window.__seedgrantDispose(); true;`,
          );
        } catch {}
      }
    };
  }, []);

  // Never surface renderer/MapLibre raw error text (URLs, status codes) —
  // retry the basemap init a couple of times (transient tile failures are
  // common), then fall back in plain language.
  const handleBasemapError = useCallback(() => {
    if (basemapRetriesRef.current < 2) {
      basemapRetriesRef.current += 1;
      setBasemapError(null);
      setInitSent(false);
    } else {
      setBasemapError("Map couldn't load right now — showing route status");
    }
  }, []);

  const onMessage = useCallback(
    (e: { nativeEvent: { data: string } }) => {
      try {
        const msg = JSON.parse(e.nativeEvent.data) as {
          type?: string;
          message?: string;
        };
        if (msg.type === "ready") setReady(true);
        else if (msg.type === "style-loaded") {
          // Recovery clears the error and rearms the retry budget.
          basemapRetriesRef.current = 0;
          setBasemapError(null);
        } else if (msg.type === "error") handleBasemapError();
      } catch {}
    },
    [handleBasemapError],
  );

  const onShouldStartLoadWithRequest = useCallback(
    (request: { url: string }) => {
      const url = request.url ?? "";
      if (url.startsWith("about:blank")) return true;
      if (!apiBase) return url.startsWith("about:blank");
      if (url.startsWith(apiBase)) return true;
      // Block external navigation; renderer never navigates.
      return false;
    },
    [apiBase],
  );

  const hasCoord = usable(origin) || usable(destination);
  const fallback = useMemo(
    () => <RouteMap active={active} large={height > 160} />,
    [active, height],
  );

  if (!WebView) {
    return (
      <View
        style={[s.wrap, { height }]}
        accessibilityLabel="Route map fell back"
      >
        {fallback}
        {hasCoord && (
          <View style={s.statusBar}>
            <Txt style={s.statusText}>
              {basemapError ? `${basemapError} · ` : ""}
              {usable(origin)
                ? `${(origin as LatLon).latitude.toFixed(4)}, ${(origin as LatLon).longitude.toFixed(4)}`
                : ""}
              {usable(destination) && usable(origin) ? " → " : ""}
              {usable(destination)
                ? `${(destination as LatLon).latitude.toFixed(4)}, ${(destination as LatLon).longitude.toFixed(4)}`
                : ""}
            </Txt>
          </View>
        )}
      </View>
    );
  }

  // WebView requires originWhitelist ["*"] for static HTML (Reference.md)
  const WV = WebView as unknown as React.ComponentType<{
    source: { html: string; baseUrl: string };
    originWhitelist: string[];
    javaScriptEnabled: boolean;
    domStorageEnabled: boolean;
    mixedContentMode: string;
    allowFileAccessFromFileURLs: boolean;
    allowUniversalAccessFromFileURLs: boolean;
    allowingReadAccessToURL: string;
    onMessage: (e: { nativeEvent: { data: string } }) => void;
    onShouldStartLoadWithRequest: (r: { url: string }) => boolean;
    onError: () => void;
    injectedJavaScript: string;
    style: Record<string, unknown>;
    containerStyle: Record<string, unknown>;
  }>;

  if (basemapError) {
    return (
      <View
        style={[s.wrap, { height }]}
        accessibilityLabel="Live route to hospital"
      >
        {fallback}
        <View style={s.statusBar}>
          <Txt style={s.statusText}>
            {basemapError} · Route data in memory
            {usable(origin)
              ? ` · ${(origin as LatLon).latitude.toFixed(4)}, ${(origin as LatLon).longitude.toFixed(4)}`
              : ""}
            {usable(destination)
              ? ` → ${(destination as LatLon).latitude.toFixed(4)}, ${(destination as LatLon).longitude.toFixed(4)}`
              : ""}
          </Txt>
        </View>
      </View>
    );
  }

  return (
    <View
      style={[s.wrap, { height }]}
      accessibilityLabel="Live route to hospital"
    >
      <WV
        source={{ html: MAP_DOCUMENT_HTML, baseUrl: apiBase }}
        originWhitelist={["*"]}
        javaScriptEnabled
        domStorageEnabled
        mixedContentMode="never"
        allowFileAccessFromFileURLs={false}
        allowUniversalAccessFromFileURLs={false}
        allowingReadAccessToURL={apiBase}
        injectedJavaScript="true;"
        onMessage={onMessage}
        onShouldStartLoadWithRequest={onShouldStartLoadWithRequest}
        onError={handleBasemapError}
        style={{ width: "100%", height: "100%" }}
        containerStyle={{ width: "100%", height: "100%" }}
        // @ts-expect-error ref forwarding for injection
        ref={(r: unknown) => {
          webRef.current = r as never;
        }}
      />
    </View>
  );
}

const s = StyleSheet.create({
  wrap: { width: "100%", overflow: "hidden", position: "relative" },
  statusBar: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: "rgba(255,255,255,0.9)",
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  statusText: { fontSize: 10, color: "#333", textAlign: "center" },
});
