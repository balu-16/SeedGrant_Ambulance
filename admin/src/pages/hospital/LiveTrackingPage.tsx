/**
 * HOSPITAL Live Tracking (plan §4.2) — split view: the hospital's active
 * emergency sessions on the left, their latest GPS on the map on the right.
 * Selecting a session opens a Drawer with the command timeline and status.
 * Polls /admin/live every 10s (server scopes to own hospital).
 *
 * Freshness (contract §9): "Last updated Xs ago" + stale banner past
 * portal_stale_seconds, "Stale GPS" badge past gps_stale_seconds, and a
 * failed refetch keeps the last data with an error banner.
 */

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "@/app/auth-context";
import { currentNavItem, type PortalRole } from "@/app/nav";
import { useLocation } from "react-router-dom";
import {
  Badge,
  Card,
  Drawer,
  Empty,
  PageHeader,
  SectionTitle,
  Timeline,
  Txt,
} from "@/components/ui";
import { fetchLive, fetchSessionTracking } from "@/services/portal";
import type { LiveSession } from "@/types/portal";
import {
  FreshnessCaption,
  GpsStaleBadge,
  InlineError,
  Loading,
  StaleBanner,
} from "@/pages/shared/bits";
import { isStale, useFreshnessThresholds } from "@/pages/shared/freshness";
import { MapView, type MapDot } from "@/pages/shared/MapView";
import {
  DEFAULT_CENTER,
  fmtDateTime,
  fmtElapsed,
  fmtRelative,
  statusBadgeTone,
  timelineTone,
  toneColor,
} from "@/pages/shared/format";

const LIVE_REFRESH = 10_000;

export function HospitalLiveTrackingPage() {
  const { user } = useAuth();
  const { pathname } = useLocation();
  const item = currentNavItem(pathname, (user?.role ?? "hospital") as PortalRole);
  const thresholds = useFreshnessThresholds();
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const live = useQuery({
    queryKey: ["live"],
    queryFn: fetchLive,
    refetchInterval: LIVE_REFRESH,
  });

  // M26: trail + destination + route for the selected session (same
  // endpoint the admin LiveMap uses; server scopes it to this hospital).
  const tracking = useQuery({
    queryKey: ["hospital", "tracking", selectedId],
    queryFn: () => fetchSessionTracking(selectedId as string),
    enabled: selectedId !== null,
    retry: false,
    staleTime: 10_000,
    refetchInterval: 15_000,
  });
  const selectedTrail = (tracking.data?.trail ?? []).map(
    (p) => [p.latitude, p.longitude] as [number, number],
  );
  const selectedRoute = (tracking.data?.route ?? []).map(
    (p) => [p.latitude, p.longitude] as [number, number],
  );
  const selectedDest = tracking.data?.destination ?? null;

  const sessions = live.data?.items ?? [];
  const selected: LiveSession | null =
    sessions.find((s) => s.id === selectedId) ?? null;
  const stale =
    live.data !== undefined &&
    isStale(live.dataUpdatedAt, thresholds.portalStaleSeconds);

  const dots: MapDot[] = sessions
    .filter((s) => s.latest_gps)
    .map((s) => ({
      id: s.id,
      latitude: s.latest_gps!.latitude,
      longitude: s.latest_gps!.longitude,
      color: toneColor(statusBadgeTone(s.status)),
      title: s.ambulance.vehicle_no,
      detail: `${s.driver.email} · ${s.status}`,
    }));
  const firstDot = dots[0];

  return (
    <div className="page-body">
      <PageHeader
        title="Live Tracking"
        subtitle={item?.subtitle ?? "Your active emergencies and live positions"}
      />

      {live.error && (
        <InlineError
          error={live.error}
          fallback="Could not refresh live sessions — showing the last loaded positions."
        />
      )}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          flexWrap: "wrap",
        }}
      >
        {live.data && (
          <Txt muted>
            observed {fmtRelative(live.data.observed_at)}
          </Txt>
        )}
        <FreshnessCaption updatedAt={live.dataUpdatedAt} />
      </div>
      <StaleBanner stale={stale} />

      {live.isLoading ? (
        <Loading label="Loading live sessions" />
      ) : live.error && sessions.length === 0 ? null : sessions.length === 0 ? (
        <Empty
          icon="my_location"
          title="No active emergencies"
          body="Live positions and priority state appear here while one of your ambulances is in an emergency."
        />
      ) : (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "minmax(300px, 380px) 1fr",
            gap: 14,
            alignItems: "start",
          }}
        >
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {sessions.map((session) => {
              const isSelected = session.id === selectedId;
              return (
                <div
                  key={session.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => setSelectedId(session.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setSelectedId(session.id);
                    }
                  }}
                  style={{
                    cursor: "pointer",
                    borderRadius: "var(--radius-card)",
                    outline: isSelected ? "2px solid var(--blue)" : undefined,
                  }}
                >
                  <Card style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                      }}
                    >
                      <Txt style={{ fontWeight: 700, fontSize: 16 }}>
                        {session.ambulance.vehicle_no}
                      </Txt>
                      <Badge
                        label={session.status}
                        tone={statusBadgeTone(session.status)}
                      />
                    </div>
                    <Txt muted>{session.driver.email}</Txt>
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        gap: 8,
                        flexWrap: "wrap",
                      }}
                    >
                      <Txt muted>started {fmtRelative(session.started_at)}</Txt>
                      <Txt>elapsed {fmtElapsed(session.started_at)}</Txt>
                    </div>
                    {session.latest_gps && (
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                        }}
                      >
                        <Txt muted style={{ fontSize: 12 }}>
                          last GPS {fmtRelative(session.latest_gps.recorded_at)} ·{" "}
                          {session.latest_gps.latitude.toFixed(5)},{" "}
                          {session.latest_gps.longitude.toFixed(5)}
                        </Txt>
                        <GpsStaleBadge
                          recordedAt={session.latest_gps.recorded_at}
                          gpsStaleSeconds={thresholds.gpsStaleSeconds}
                        />
                      </div>
                    )}
                  </Card>
                </div>
              );
            })}
          </div>

          <MapView
            ariaLabel="Live positions of your ambulances"
            dots={dots}
            trail={selectedId ? selectedTrail : undefined}
            destination={
              selectedId
                ? selectedDest
                  ? { ...selectedDest, label: selectedDest.name }
                  : null
                : undefined
            }
            route={selectedId ? selectedRoute : undefined}
            center={
              selected?.latest_gps
                ? [selected.latest_gps.latitude, selected.latest_gps.longitude]
                : firstDot
                  ? [firstDot.latitude, firstDot.longitude]
                  : DEFAULT_CENTER
            }
            recenterKey={selectedId ?? firstDot?.id ?? "default"}
            height={520}
          />
        </div>
      )}

      <Drawer
        open={selected !== null}
        title={selected ? selected.ambulance.vehicle_no : "Session"}
        onClose={() => setSelectedId(null)}
      >
        {selected && (
          <>
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
              <Badge label={selected.status} tone={statusBadgeTone(selected.status)} />
              <Txt muted>started {fmtDateTime(selected.started_at)}</Txt>
              <Txt>elapsed {fmtElapsed(selected.started_at)}</Txt>
            </div>

            <Card style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <Txt muted style={{ fontSize: 12, textTransform: "uppercase", fontWeight: 600 }}>
                Driver
              </Txt>
              <Txt>{selected.driver.email}</Txt>
              <Txt muted style={{ fontSize: 12, textTransform: "uppercase", fontWeight: 600 }}>
                Ambulance
              </Txt>
              <Txt>{selected.ambulance.vehicle_no}</Txt>
              {selected.latest_gps && (
                <>
                  <Txt muted style={{ fontSize: 12, textTransform: "uppercase", fontWeight: 600 }}>
                    Last GPS
                  </Txt>
                  <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                    <Txt>
                      {selected.latest_gps.latitude.toFixed(5)},{" "}
                      {selected.latest_gps.longitude.toFixed(5)} ·{" "}
                      {fmtRelative(selected.latest_gps.recorded_at)}
                    </Txt>
                    <GpsStaleBadge
                      recordedAt={selected.latest_gps.recorded_at}
                      gpsStaleSeconds={thresholds.gpsStaleSeconds}
                    />
                  </div>
                </>
              )}
            </Card>

            <Card style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <Txt muted style={{ fontSize: 12, textTransform: "uppercase", fontWeight: 600 }}>
                Route &amp; Destination
              </Txt>
              {tracking.isError ? (
                <Txt muted>
                  Trail and route are unavailable right now — showing the
                  latest GPS only.
                </Txt>
              ) : tracking.data ? (
                <>
                  <Txt>
                    {selectedDest
                      ? `Destination: ${selectedDest.name ?? "hospital"} (${selectedDest.latitude.toFixed(5)}, ${selectedDest.longitude.toFixed(5)})`
                      : "Destination not reported for this session"}
                  </Txt>
                  <Txt muted>
                    {selectedTrail.length > 0
                      ? `Trail: ${selectedTrail.length} GPS points shown. `
                      : "No trail points reported yet. "}
                    {tracking.data.routeAvailable && selectedRoute.length >= 2
                      ? "Route to destination shown."
                      : "Live route unavailable — showing GPS trail only."}
                  </Txt>
                </>
              ) : (
                <Txt muted>Loading route…</Txt>
              )}
            </Card>

            <SectionTitle>Priority Commands</SectionTitle>
            {selected.commands.length === 0 ? (
              <Txt muted>
                No priority commands issued for this session yet.
              </Txt>
            ) : (
              <Timeline
                items={selected.commands.map((command) => ({
                  title: `${command.type}${command.approach ? ` · ${command.approach}` : ""}`,
                  meta: command.status,
                  tone: timelineTone(command.status),
                }))}
              />
            )}
            <Txt muted>
              Acknowledged = the junction device received the command, not that
              the signal changed.
            </Txt>
          </>
        )}
      </Drawer>
    </div>
  );
}
