/**
 * Component tests — OlaBasemap lifecycle: shared style grant loading, one
 * layer per mount, token renewal without remount, error + retry + recovery,
 * and disposal. The Leaflet adapter and `useMap` are mocked; the React
 * Query hook and the maps service are real (fetchMapStyle stubbed).
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  type Handler = (event: { error?: Error }) => void;
  const handlers = new Map<string, Handler[]>();
  const glMap = {
    on: vi.fn((type: string, handler: Handler) => {
      const list = handlers.get(type) ?? [];
      list.push(handler);
      handlers.set(type, list);
    }),
    remove: vi.fn(),
  };
  const layer = {
    addTo: vi.fn(),
    remove: vi.fn(),
    getMaplibreMap: () => glMap,
  };
  const maplibreGL = vi.fn((_opts: unknown) => layer);
  const fire = (type: string, event: { error?: Error } = {}) => {
    (handlers.get(type) ?? []).forEach((h) => h(event));
  };
  const fakeLeafletMap = {};
  return { handlers, glMap, layer, maplibreGL, fire, fakeLeafletMap };
});

vi.mock("react-leaflet", () => ({ useMap: () => mocks.fakeLeafletMap }));
vi.mock("@maplibre/maplibre-gl-leaflet", () => ({ default: mocks.maplibreGL }));
vi.mock("@/services/maps", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/maps")>();
  return { ...actual, fetchMapStyle: vi.fn() };
});

import { fetchMapStyle, type MapGrant } from "@/services/maps";
import { OlaBasemap } from "@/pages/shared/OlaMap";

const TOKEN_A = "token-a".concat("aaa");
const TOKEN_B = "token-b".concat("bbb");

const STYLE = {
  version: 8,
  name: "fixture",
  sources: { ola: { type: "vector", url: "/api/v1/maps/assets/x.pbf" } },
  layers: [],
};

const grant = (token: string): MapGrant => ({
  style: STYLE as MapGrant["style"],
  asset_token: token,
  expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
});

function Harness({ children }: { children: ReactNode }) {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  );
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

beforeEach(() => {
  mocks.maplibreGL.mockClear();
  mocks.layer.addTo.mockClear();
  mocks.layer.remove.mockClear();
  mocks.glMap.on.mockClear();
  mocks.handlers.clear();
  vi.mocked(fetchMapStyle).mockReset();
});

afterEach(() => vi.restoreAllMocks());

type TransformRequest = (url: string) => {
  url: string;
  headers: Record<string, string>;
};

function layerOptions() {
  return mocks.maplibreGL.mock.calls[0][0] as unknown as {
    style: MapGrant["style"];
    interactive: boolean;
    transformRequest: TransformRequest;
  };
}

describe("OlaBasemap", () => {
  it("shows a loading state while the grant is pending", () => {
    vi.mocked(fetchMapStyle).mockReturnValue(new Promise(() => {}));
    render(
      <Harness>
        <OlaBasemap />
      </Harness>,
    );
    expect(screen.getByRole("status")).toHaveTextContent(/loading map basemap/i);
    expect(mocks.maplibreGL).not.toHaveBeenCalled();
  });

  it("mounts the GL layer with the grant style once ready", async () => {
    vi.mocked(fetchMapStyle).mockResolvedValue(grant(TOKEN_A));
    render(
      <Harness>
        <OlaBasemap />
      </Harness>,
    );

    await waitFor(() => expect(mocks.maplibreGL).toHaveBeenCalledTimes(1));
    expect(layerOptions().style.sources).toBeDefined();
    expect(layerOptions().interactive).toBe(false);
    expect(layerOptions().transformRequest("/api/v1/maps/assets/x.pbf").headers).toEqual({
      Authorization: ["Bearer", TOKEN_A].join(" "),
    });
    expect(mocks.layer.addTo).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  });

  it("renewed grants update the token in place without remounting", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    vi.mocked(fetchMapStyle)
      .mockResolvedValueOnce(grant(TOKEN_A))
      .mockResolvedValueOnce(grant(TOKEN_B));
    render(
      <QueryClientProvider client={client}>
        <OlaBasemap />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(mocks.maplibreGL).toHaveBeenCalledTimes(1));

    // Simulate the renewal refetch completing with a fresh token.
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["maps", "style"] });
    });
    await waitFor(() =>
      expect(
        layerOptions().transformRequest("/api/v1/maps/assets/x.pbf").headers,
      ).toEqual({ Authorization: ["Bearer", TOKEN_B].join(" ") }),
    );
    expect(mocks.maplibreGL).toHaveBeenCalledTimes(1);
    expect(mocks.layer.addTo).toHaveBeenCalledTimes(1);
    expect(mocks.layer.remove).not.toHaveBeenCalled();
  });

  it("shows the grant failure reason with a retry that recovers", async () => {
    const user = userEvent.setup();
    vi.mocked(fetchMapStyle)
      .mockRejectedValueOnce(new Error("Map service unavailable"))
      .mockResolvedValue(grant(TOKEN_A));
    render(
      <Harness>
        <OlaBasemap />
      </Harness>,
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/map service unavailable/i);
    expect(screen.getByRole("button", { name: "Retry" })).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(mocks.maplibreGL).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("surfaces runtime layer errors and clears them on recovery", async () => {
    vi.mocked(fetchMapStyle).mockResolvedValue(grant(TOKEN_A));
    render(
      <Harness>
        <OlaBasemap />
      </Harness>,
    );
    await waitFor(() => expect(mocks.maplibreGL).toHaveBeenCalledTimes(1));

    act(() => mocks.fire("error", { error: new Error("tile load failed") }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/tile load failed/i);

    act(() => mocks.fire("load"));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("reports a WebGL/start failure with a retry action", async () => {
    mocks.maplibreGL.mockImplementationOnce(() => {
      throw new Error("WebGL is not supported");
    });
    vi.mocked(fetchMapStyle).mockResolvedValue(grant(TOKEN_A));
    render(
      <Harness>
        <OlaBasemap />
      </Harness>,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(/webgl is not supported/i);
    expect(screen.getByRole("button", { name: "Retry" })).toBeVisible();
  });

  it("removes the layer on unmount", async () => {
    vi.mocked(fetchMapStyle).mockResolvedValue(grant(TOKEN_A));
    const { unmount } = render(
      <Harness>
        <OlaBasemap />
      </Harness>,
    );
    await waitFor(() => expect(mocks.maplibreGL).toHaveBeenCalledTimes(1));
    unmount();
    expect(mocks.layer.remove).toHaveBeenCalledTimes(1);
  });

  it("shares one in-memory grant between two mounted maps", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    vi.mocked(fetchMapStyle).mockResolvedValue(grant(TOKEN_A));
    render(
      <QueryClientProvider client={client}>
        <OlaBasemap />
        <OlaBasemap />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(mocks.maplibreGL).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(fetchMapStyle).toHaveBeenCalledTimes(1));
  });
});
