/**
 * Leaflet map wrapper shared by HOSPITAL Live Tracking and POLICE Junction
 * Live (plan §4.2/§4.3). Ola Maps basemap (OlaBasemap) behind colored
 * L.divIcon dots and a popup per dot. The container gets an explicit height
 * (react-leaflet requirement); the view recenters when the caller's center
 * changes.
 *
 * Basemap failures (plan §5): OlaBasemap renders the reason + Retry inside
 * the map area — markers, popups and the caller's list stay usable.
 */

import { useEffect, useRef } from "react";
import * as L from "leaflet";
import { MapContainer, Marker, Polyline, Popup, useMap } from "react-leaflet";
import "leaflet/dist/leaflet.css";
import { DEFAULT_CENTER } from "@/pages/shared/format";
import { OlaBasemap } from "@/pages/shared/OlaMap";

export interface MapDot {
  id: string;
  latitude: number;
  longitude: number;
  /** CSS color of the dot (theme var or hex). */
  color: string;
  /** Popup title (bold first line). */
  title: string;
  /** Optional popup second line. */
  detail?: string;
}

/**
 * Recenter ONLY when the caller signals a new view target via
 * `recenterKey` (selection change) — never on every poll-driven coordinate
 * update, which yanked the camera every 10s (M36).
 */
function Recenter({
  lat,
  lng,
  recenterKey,
}: {
  lat: number;
  lng: number;
  recenterKey?: string;
}) {
  const map = useMap();
  const prevKeyRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (recenterKey === undefined) return;
    if (prevKeyRef.current === recenterKey) return;
    prevKeyRef.current = recenterKey;
    map.setView([lat, lng]);
  }, [lat, lng, map, recenterKey]);
  return null;
}

let iconCache: Map<string, L.DivIcon> | null = null;

function dotIcon(color: string): L.DivIcon {
  if (!iconCache) iconCache = new Map();
  const cached = iconCache.get(color);
  if (cached) return cached;
  const icon = L.divIcon({
    className: "map-dot", // custom class → no default white leaflet box
    html: `<span style="display:block;width:16px;height:16px;border-radius:50%;background:${color};border:2.5px solid var(--white);box-shadow:0 1px 5px rgba(10,27,70,0.45)"></span>`,
    iconSize: [18, 18],
    iconAnchor: [9, 9],
    popupAnchor: [0, -11],
  });
  iconCache.set(color, icon);
  return icon;
}

const destinationIcon = L.divIcon({
  className: "map-dot",
  html: `<span style="display:block;width:18px;height:18px;border-radius:4px;background:var(--green,#1a9e54);border:2.5px solid var(--white);box-shadow:0 1px 5px rgba(10,27,70,0.45)"></span>`,
  iconSize: [20, 20],
  iconAnchor: [10, 10],
  popupAnchor: [0, -11],
});

export function MapView({
  dots,
  center = DEFAULT_CENTER,
  zoom = 14,
  height = 420,
  ariaLabel,
  recenterKey,
  trail,
  destination,
  route,
}: {
  dots: MapDot[];
  center?: [number, number];
  zoom?: number;
  height?: number;
  ariaLabel?: string;
  /** Change to explicitly recenter the camera (selection change). */
  recenterKey?: string;
  /** GPS trail polyline points (M26), oldest → newest. */
  trail?: readonly [number, number][];
  /** Destination hospital marker (M26), rendered as a labelled square. */
  destination?: { latitude: number; longitude: number; label?: string } | null;
  /** Planned route polyline to the destination (M26), rendered amber. */
  route?: readonly [number, number][];
}) {
  return (
    <MapContainer
      center={center}
      zoom={zoom}
      scrollWheelZoom
      style={{
        height,
        width: "100%",
        borderRadius: "var(--radius-card)",
        border: "1px solid var(--card-border)",
        boxShadow: "var(--shadow-card)",
        zIndex: 0,
      }}
      aria-label={ariaLabel}
    >
      <OlaBasemap />
      <Recenter lat={center[0]} lng={center[1]} recenterKey={recenterKey} />
      {route && route.length >= 2 ? (
        <Polyline positions={[...route]} color="#D97706" weight={3} opacity={0.9} />
      ) : null}
      {trail && trail.length >= 2 ? (
        <Polyline positions={[...trail]} color="#1475FF" weight={3} opacity={0.85} />
      ) : null}
      {destination ? (
        <Marker
          position={[destination.latitude, destination.longitude]}
          icon={destinationIcon}
        >
          <Popup>
            <strong>{destination.label ?? "Destination hospital"}</strong>
          </Popup>
        </Marker>
      ) : null}
      {dots.map((dot) => (
        <Marker
          key={dot.id}
          position={[dot.latitude, dot.longitude]}
          icon={dotIcon(dot.color)}
        >
          <Popup>
            <strong>{dot.title}</strong>
            {dot.detail ? (
              <>
                <br />
                {dot.detail}
              </>
            ) : null}
          </Popup>
        </Marker>
      ))}
    </MapContainer>
  );
}
