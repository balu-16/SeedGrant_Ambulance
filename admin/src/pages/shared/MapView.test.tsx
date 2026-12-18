/**
 * Component tests — MapView keeps the operational Leaflet overlays (markers
 * + popups) while mounting the Ola basemap. react-leaflet is faked with
 * document-rendering placeholders (real rendering is covered by the
 * Playwright e2e journeys); the GL adapter factory is mocked.
 */

import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const glMap = { on: vi.fn(), remove: vi.fn() };
  const layer = { addTo: vi.fn(), remove: vi.fn(), getMaplibreMap: () => glMap };
  const maplibreGL = vi.fn(() => layer);
  const fakeLeafletMap = { setView: vi.fn() };
  return { maplibreGL, layer, fakeLeafletMap };
});

vi.mock("react-leaflet", () => ({
  MapContainer: ({ children }: { children?: ReactNode }) => (
    <div className="leaflet-container">{children}</div>
  ),
  Marker: ({
    position,
    children,
    icon,
  }: {
    position: [number, number];
    children?: ReactNode;
    icon?: { options?: { html?: string } };
  }) => (
    <span
      className="leaflet-marker-icon"
      data-lat={position[0]}
      data-lng={position[1]}
      data-icon-html={icon?.options?.html ?? ""}
    >
      {children}
    </span>
  ),
  Popup: ({ children }: { children?: ReactNode }) => (
    <span className="leaflet-popup-content">{children}</span>
  ),
  Polyline: () => <span className="leaflet-polyline" />,
  useMap: () => mocks.fakeLeafletMap,
}));

vi.mock("@maplibre/maplibre-gl-leaflet", () => ({ default: mocks.maplibreGL }));
vi.mock("@/pages/shared/useMapStyle", () => ({
  useMapStyle: () => ({
    data: {
      style: { version: 8, sources: {}, layers: [] },
      asset_token: "unit-token",
      expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
    },
    error: null,
    isError: false,
    isPending: false,
    refetch: vi.fn(async () => undefined),
  }),
}));

import { MapView } from "@/pages/shared/MapView";

beforeEach(() => {
  mocks.maplibreGL.mockClear();
  mocks.layer.addTo.mockClear();
  mocks.fakeLeafletMap.setView.mockClear();
});

describe("MapView", () => {
  it("renders one marker with a popup per dot over the Ola basemap", async () => {
    render(
      <MapView
        ariaLabel="Live positions"
        dots={[
          {
            id: "s1",
            latitude: 12.9716,
            longitude: 77.5946,
            color: "var(--red)",
            title: "AP-01-AB-1234",
            detail: "driver@example.com · ACTIVE",
          },
          {
            id: "j1",
            latitude: 12.9352,
            longitude: 77.6245,
            color: "var(--navy)",
            title: "MG Road Junction",
            detail: "Junction",
          },
        ]}
        center={[12.9716, 77.5946]}
        height={300}
      />,
    );

    const markers = document.querySelectorAll(".leaflet-marker-icon");
    expect(markers).toHaveLength(2);
    expect(markers[0]?.getAttribute("data-lat")).toBe("12.9716");
    expect(markers[1]?.getAttribute("data-lng")).toBe("77.6245");

    // Popups carry the vehicle/junction title and detail (drawer openers).
    expect(screen.getByText("AP-01-AB-1234")).toBeVisible();
    expect(screen.getByText("MG Road Junction")).toBeVisible();
    expect(screen.getByText(/driver@example\.com · ACTIVE/)).toBeVisible();

    // Marker icon keeps the caller's dot color.
    expect(markers[0]?.getAttribute("data-icon-html")).toContain("var(--red)");

    // The Ola basemap layer was mounted through the mocked adapter.
    await vi.waitFor(() => expect(mocks.maplibreGL).toHaveBeenCalledTimes(1));
    expect(mocks.layer.addTo).toHaveBeenCalledTimes(1);
  });

  it("does not re-center on poll-driven center changes, only on recenterKey changes (M36)", () => {
    const { rerender } = render(
      <MapView
        ariaLabel="t"
        dots={[]}
        center={[12.0, 77.0]}
        recenterKey="s1"
        height={200}
      />,
    );
    expect(mocks.fakeLeafletMap.setView).toHaveBeenCalledWith([12.0, 77.0]);
    mocks.fakeLeafletMap.setView.mockClear();
    // Same selection, fresher GPS: camera must NOT jump.
    rerender(
      <MapView
        ariaLabel="t"
        dots={[]}
        center={[13.5, 78.5]}
        recenterKey="s1"
        height={200}
      />,
    );
    expect(mocks.fakeLeafletMap.setView).not.toHaveBeenCalled();
    // Selection changed: camera follows to the new target.
    rerender(
      <MapView
        ariaLabel="t"
        dots={[]}
        center={[13.5, 78.5]}
        recenterKey="s2"
        height={200}
      />,
    );
    expect(mocks.fakeLeafletMap.setView).toHaveBeenCalledWith([13.5, 78.5]);
  });

  it("renders trail polyline and destination marker (M26)", () => {
    render(
      <MapView
        ariaLabel="t"
        dots={[]}
        center={[12.0, 77.0]}
        height={200}
        trail={[
          [12.0, 77.0],
          [12.5, 77.5],
        ]}
        destination={{ latitude: 13.0, longitude: 78.0, label: "City Hospital" }}
      />,
    );
    expect(document.querySelector(".leaflet-polyline")).not.toBeNull();
    expect(screen.getByText("City Hospital")).toBeVisible();
  });
});
