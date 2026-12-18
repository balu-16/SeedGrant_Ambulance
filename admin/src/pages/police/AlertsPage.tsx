/**
 * POLICE Alerts (M11) — the server-scoped alert feed for the officer's
 * junctions: expired commands, timed-out sessions and offline devices
 * (GET /admin/alerts already scopes POLICE to assigned junctions).
 * Polls every 10s with freshness signalling.
 */

import { useQuery } from "@tanstack/react-query";
import { useAuth } from "@/app/auth-context";
import { currentNavItem, type PortalRole } from "@/app/nav";
import { useLocation } from "react-router-dom";
import { Badge, Card, Empty, PageHeader, Txt } from "@/components/ui";
import { fetchAlerts } from "@/services/portal";
import {
  FreshnessCaption,
  InlineError,
  Loading,
  StaleBanner,
} from "@/pages/shared/bits";
import { useFreshnessThresholds, isStale } from "@/pages/shared/freshness";
import { fmtDateTime, severityTone } from "@/pages/shared/format";

const LIVE_REFRESH = 10_000;

export function PoliceAlertsPage() {
  const { user } = useAuth();
  const { pathname } = useLocation();
  const item = currentNavItem(
    pathname,
    (user?.role ?? "police") as PortalRole,
  );
  const thresholds = useFreshnessThresholds();

  const alerts = useQuery({
    queryKey: ["alerts", 100],
    queryFn: () => fetchAlerts(100),
    refetchInterval: LIVE_REFRESH,
  });

  const rows = alerts.data ?? [];
  const stale =
    alerts.data !== undefined &&
    isStale(alerts.dataUpdatedAt, thresholds.portalStaleSeconds);

  return (
    <div className="page-body">
      <PageHeader
        title="Alerts"
        subtitle={
          item?.subtitle ??
          "Expired commands, timeouts and device-offline alerts for your junctions"
        }
      />

      <div
        style={{
          display: "flex",
          justifyContent: "flex-end",
          marginBottom: 6,
        }}
      >
        <FreshnessCaption updatedAt={alerts.dataUpdatedAt} />
      </div>
      <StaleBanner stale={stale} />

      {alerts.error ? (
        <InlineError
          error={alerts.error}
          fallback="Could not load alerts — showing the last loaded rows."
        />
      ) : null}

      {alerts.isLoading ? (
        <Loading label="Loading alerts" />
      ) : rows.length === 0 && !alerts.error ? (
        <Empty
          icon="notifications_active"
          title="No alerts"
          body="Expired commands, timed-out sessions and offline devices for your junctions appear here."
        />
      ) : (
        rows.map((alert, i) => (
          <Card
            key={`${alert.at}-${i}`}
            style={{ display: "flex", flexDirection: "column", gap: 8 }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
                flexWrap: "wrap",
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 10,
                  flexWrap: "wrap",
                }}
              >
                <Badge
                  label={alert.severity}
                  tone={severityTone(alert.severity)}
                />
                <Txt muted style={{ fontSize: 12 }}>
                  {alert.type.replaceAll("_", " ")}
                </Txt>
              </div>
              <Txt muted>{fmtDateTime(alert.at)}</Txt>
            </div>
            <Txt>{alert.message}</Txt>
          </Card>
        ))
      )}
    </div>
  );
}
