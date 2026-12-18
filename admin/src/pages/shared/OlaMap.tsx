/**
 * Ola Maps basemap mounted through Leaflet (maplibre-gl-leaflet), shared by
 * Admin Live Map (+ its session drawer), Hospital Live Tracking and Police
 * Junction Live. The Leaflet overlays (markers, popups) stay the operational
 * source of truth — this component only replaces the basemap layer and its
 * loading/error/retry presentation inside the map area.
 *
 * Style + grant: one React Query entry (queryKey ["maps", "style"]) shared
 * by every mounted map in the portal session, renewed one minute before
 * `expires_at` while a map is mounted. Renewals update the renderer's
 * scoped asset token in place (via a live token ref read by the
 * `transformRequest` closure) — no remount, no view reset. The grant lives
 * in memory only; logout clears it with the rest of the query cache
 * (AuthContext's hard sign-out).
 *
 * Failures never hide the operational data: the reason and a Retry action
 * render inside the map area while markers, popups and the caller's lists
 * stay visible. The message clears on recovery (successful load) or retry.
 */

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type * as L from "leaflet";
import { useMap } from "react-leaflet";

import { Button, Icon } from "@/components/ui";
import { makeTransformRequest, type MapGrant } from "@/services/maps";
import { useMapStyle } from "@/pages/shared/useMapStyle";
import "maplibre-gl/dist/maplibre-gl.css";

interface GlMap {
  on: (type: string, handler: (event: { error?: Error }) => void) => unknown;
}

interface OlaLayer {
  addTo: (map: L.Map) => unknown;
  remove: () => void;
  getMaplibreMap: () => GlMap;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/**
 * Basemap child for an existing MapContainer (sibling of the Leaflet
 * markers). Fetches the shared style grant, lazily loads the MapLibre
 * adapter with the (already lazy) map view chunk, and renders loading /
 * error overlays in the map area without ever unmounting the markers.
 */
export function OlaBasemap() {
  const map = useMap();
  const grantQuery = useMapStyle();
  const grant = grantQuery.data;

  const tokenRef = useRef<string | null>(null);
  const styleRef = useRef<MapGrant["style"] | null>(null);
  // Layout effects run before the passive creation effect below, so the
  // first layer is built with the fresh token and the captured style.
  // The style content is stable across grant renewals (only the token and
  // expiry change), so capture the first grant's style once and keep it.
  useLayoutEffect(() => {
    tokenRef.current = grant?.asset_token ?? tokenRef.current;
  }, [grant]);
  useLayoutEffect(() => {
    if (grant && !styleRef.current) styleRef.current = grant.style;
  }, [grant]);

  const layerRef = useRef<OlaLayer | null>(null);
  const creatingRef = useRef(false);
  const disposedRef = useRef(false);
  const [layerReady, setLayerReady] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [layerError, setLayerError] = useState<string | null>(null);

  // Create the GL layer once per mount (renewals only refresh tokenRef —
  // the transformRequest closure reads it, so tiles get the fresh token
  // without remounting or resetting the view). Effect re-runs (renewed grant
  // object) must NOT cancel the in-flight creation or the registered error
  // handlers, hence the ref-based guards instead of an effect-local flag.
  useEffect(() => {
    // StrictMode (dev) simulated unmount sets disposedRef=true on the first
    // mount; refs survive the remount, so reset it BEFORE the guards below
    // or an in-flight creation (creatingRef still true) aborts silently
    // forever with no error (perpetual "Loading map basemap...").
    disposedRef.current = false;
    const style = styleRef.current;
    if (!style || layerRef.current || creatingRef.current) return;
    creatingRef.current = true;
    void (async () => {
      try {
        const { default: maplibreGL } = await import(
          "@maplibre/maplibre-gl-leaflet"
        );
        if (disposedRef.current) return;
        const layer = maplibreGL({
          style,
          interactive: false,
          transformRequest: makeTransformRequest(() => tokenRef.current),
        }) as unknown as OlaLayer;
        layer.addTo(map);
        layerRef.current = layer;
        const glMap = layer.getMaplibreMap();
        glMap.on("error", (event) => {
          if (!disposedRef.current) {
            setLayerError(
              event.error?.message ?? "Map tiles could not be loaded",
            );
          }
        });
        // Recovery clears the message (plan §5: clear on recovery).
        glMap.on("load", () => {
          if (!disposedRef.current) setLayerError(null);
        });
        if (!disposedRef.current) setLayerReady(true);
      } catch (error) {
        if (!disposedRef.current) {
          setLayerError(
            errorMessage(
              error,
              "Map basemap could not be started (WebGL unavailable?)",
            ),
          );
        }
      } finally {
        creatingRef.current = false;
      }
    })();
  }, [map, grant, attempt]);

  // Dispose the renderer when the map unmounts (route change, drawer close).
  useEffect(
    () => () => {
      disposedRef.current = true;
      const layer = layerRef.current;
      layerRef.current = null;
      if (layer) layer.remove();
    },
    [],
  );

  const retry = () => {
    setLayerError(null);
    setLayerReady(false);
    creatingRef.current = false;
    const layer = layerRef.current;
    layerRef.current = null;
    if (layer) layer.remove();
    void grantQuery.refetch();
    setAttempt((value) => value + 1);
  };

  // While a grant exists a failed renewal keeps rendering with it (the
  // interval retries); only a grant-less failure blocks the basemap.
  const grantError =
    !grant && grantQuery.isError
      ? errorMessage(grantQuery.error, "Map style could not be loaded")
      : null;
  const error = layerError ?? grantError;
  const loading = !layerReady && error === null;

  if (loading) {
    return (
      <div className="map-ola-fallback" role="status">
        <span className="spinner" aria-hidden />
        <span>Loading map basemap…</span>
      </div>
    );
  }
  if (error !== null) {
    return (
      <div className="map-ola-fallback" role="alert">
        <Icon name="map" size={18} color="var(--heading)" />
        <span>
          Map basemap unavailable — {error} Markers and the session list
          remain available.
        </span>
        <Button title="Retry" tone="quiet" onClick={retry} />
      </div>
    );
  }
  return null;
}
