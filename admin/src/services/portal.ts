/**
 * Portal endpoint functions (typed contracts in types/portal.ts, interface
 * contract in /tmp/seedgrant_baseline/contract.md). Every function routes
 * through services/api.ts request<T>() — no fetch calls anywhere else except
 * exportEmergenciesCsv, which streams a blob with the Authorization header.
 */

import { API_BASE } from "@/services/apiBase";
import { ApiError } from "@/services/ApiError";
import { getAccessToken } from "@/services/portalAuth";
import { request } from "@/services/api";
import type {
  Ambulance,
  AnalyticsOverview,
  AuditEntry,
  CommandRow,
  DetectionRow,
  EmergencyRow,
  Hospital,
  JunctionDetail,
  JunctionSummary,
  LiveData,
  OverrideResult,
  Paged,
  PortalAlert,
  PortalStatus,
  PortalUser,
  TelemetryRow,
  TimelineResponse,
} from "@/types/portal";

// ---- users (ADMIN) ----------------------------------------------------------

export function listUsers(
  params: {
    q?: string;
    role?: string;
    status?: string;
    limit?: number;
    offset?: number;
  } = {},
): Promise<Paged<PortalUser>> {
  const q = new URLSearchParams(
    Object.entries(params)
      .filter(([, v]) => v !== undefined && v !== "")
      .map(([k, v]) => [k, String(v)]),
  );
  return request<Paged<PortalUser>>(`/admin/users?${q}`);
}

export function createUser(body: {
  email: string;
  password: string;
  role: string;
  hospital_id?: string;
  junction_ids?: string[];
}): Promise<PortalUser> {
  return request<PortalUser>("/admin/users", { method: "POST", body });
}

export function patchUser(
  uid: string,
  body: {
    is_active?: boolean;
    role?: string;
    hospital_id?: string | null;
    junction_ids?: string[];
  },
): Promise<PortalUser> {
  return request<PortalUser>(`/admin/users/${uid}`, { method: "PATCH", body });
}

export function resetUserPassword(
  uid: string,
  newPassword?: string,
): Promise<{ user_id: string; password: string }> {
  return request(`/admin/users/${uid}/password-reset`, {
    method: "POST",
    body: newPassword ? { new_password: newPassword } : {},
  });
}

// ---- hospitals --------------------------------------------------------------

export function listHospitals(): Promise<Hospital[]> {
  return request<Hospital[]>("/admin/hospitals");
}

export function patchMyHospital(body: Partial<{
  name: string;
  address: string;
  phone: string;
  latitude: number;
  longitude: number;
}>): Promise<{ id: string; name: string }> {
  return request("/hospitals/mine", { method: "PATCH", body });
}

export function createHospital(body: {
  name: string;
  address?: string;
  latitude?: number;
  longitude?: number;
  phone?: string;
}): Promise<{ id: string }> {
  return request("/admin/hospitals", { method: "POST", body });
}

export function patchHospital(
  hid: string,
  body: Partial<{ name: string; address: string; latitude: number; longitude: number; phone: string }>,
): Promise<{ id: string }> {
  return request(`/admin/hospitals/${hid}`, { method: "PATCH", body });
}

// ---- ambulances (ADMIN all / HOSPITAL own) ----------------------------------

export function listAmbulances(): Promise<Ambulance[]> {
  return request<Ambulance[]>("/ambulances");
}

export function createAmbulance(body: {
  vehicle_no: string;
  driver_id?: string;
  hospital_id?: string;
}): Promise<{ id: string }> {
  return request("/ambulances", { method: "POST", body });
}

export function patchAmbulance(
  aid: string,
  body: Partial<{
    driver_id: string | null;
    hospital_id: string;
    on_duty: boolean;
    vehicle_no: string;
  }>,
): Promise<{ id: string }> {
  return request(`/ambulances/${aid}`, { method: "PATCH", body });
}

/** Drivers directory derived from the visible fleet (ADMIN all / HOSPITAL own). */
export function listFleetDrivers(): Promise<
  { driver_id: string; email: string | null; ambulance_id: string | null; vehicle_no: string | null }[]
> {
  return request("/admin/fleet/drivers");
}

// ---- portal status (contract §1) ---------------------------------------------

/** GET /portal/status — polled once per session (staleTime 60s). */
export function fetchPortalStatus(): Promise<PortalStatus> {
  return request<PortalStatus>("/portal/status");
}

// ---- live operations / alerts / analytics / audit ---------------------------

export function fetchLive(): Promise<LiveData> {
  return request<LiveData>("/admin/live");
}

export function fetchAlerts(limit = 50): Promise<PortalAlert[]> {
  return request<PortalAlert[]>(`/admin/alerts?limit=${limit}`);
}

export function fetchAnalytics(days = 7): Promise<AnalyticsOverview> {
  return request<AnalyticsOverview>(`/admin/analytics/overview?days=${days}`);
}

export function fetchAudit(params: { limit?: number; offset?: number; action?: string } = {}): Promise<
  Paged<AuditEntry>
> {
  const q = new URLSearchParams(
    Object.entries(params).filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => [k, String(v)]),
  );
  return request<Paged<AuditEntry>>(`/admin/audit?${q}`);
}

// ---- emergencies (contract §3): filters, export, timeline --------------------

/** Server-side emergency filters (contract §3) shared by list + export. */
export interface EmergencyFilters {
  status?: string;
  /** ISO datetime (or date) on started_at — inclusive. */
  from?: string;
  to?: string;
  ambulance_id?: string;
  /** Session has ≥1 command at that junction. */
  junction_id?: string;
  /** ADMIN only — hospital scope always wins for HOSPITAL callers. */
  hospital_id?: string;
}

/** Build the query string for the emergencies list/export endpoints. */
export function emergencyFilterParams(
  filters: EmergencyFilters = {},
): URLSearchParams {
  const q = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined && value !== "") q.set(key, value);
  }
  return q;
}

export function fetchEmergencies(
  params: EmergencyFilters & { limit?: number; offset?: number } = {},
): Promise<Paged<EmergencyRow>> {
  const q = emergencyFilterParams(params);
  return request<Paged<EmergencyRow>>(`/admin/emergencies?${q}`);
}

/**
 * Server-side CSV export (contract §3): fetch with the Authorization header →
 * blob → download. Never a bare <a href> to the API — the export must carry
 * credentials and surface failures as catchable errors.
 */
export async function exportEmergenciesCsv(
  filters: EmergencyFilters = {},
): Promise<void> {
  const token = getAccessToken();
  let res: Response;
  try {
    res = await fetch(
      `${API_BASE}/admin/emergencies/export.csv?${emergencyFilterParams(filters)}`,
      {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        credentials: "same-origin",
      },
    );
  } catch (e) {
    throw new ApiError(
      e instanceof Error ? `Network error: ${e.message}` : "Network error",
      0,
      "NETWORK_ERROR",
    );
  }
  if (!res.ok) {
    let message = `Export failed (${res.status})`;
    try {
      const payload = (await res.json()) as { error?: { message?: string } };
      if (payload.error?.message) message = payload.error.message;
    } catch {
      // Not an envelope — keep the generic message.
    }
    throw new ApiError(message, res.status, res.status === 401 ? "UNAUTHORIZED" : "EXPORT_FAILED");
  }
  const blob = await res.blob();
  // Prefer the server's Content-Disposition filename.
  const disposition = res.headers.get("Content-Disposition") ?? "";
  const match = /filename="([^"]+)"/.exec(disposition);
  const filename = match?.[1] ?? "emergencies-export.csv";
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

/** GET /emergencies/{sid}/timeline (contract §4 — admin + owning hospital). */
export function fetchEmergencyTimeline(sid: string): Promise<TimelineResponse> {
  return request<TimelineResponse>(`/emergencies/${sid}/timeline`);
}

// ---- junctions / commands / overrides / devices -----------------------------

export function listJunctions(): Promise<JunctionSummary[]> {
  return request<JunctionSummary[]>("/junctions");
}

export function getJunction(jid: string): Promise<JunctionDetail> {
  return request<JunctionDetail>(`/junctions/${jid}`);
}

export function createJunction(body: {
  name: string;
  latitude: number;
  longitude: number;
  radius_m?: number;
}): Promise<{ id: string }> {
  return request<{ id: string }>("/junctions", { method: "POST", body });
}

export function patchJunction(
  jid: string,
  body: Partial<{ name: string; latitude: number; longitude: number; radius_m: number; is_active: boolean }>,
): Promise<{ id: string }> {
  return request(`/junctions/${jid}`, { method: "PATCH", body });
}

export function patchApproach(
  jid: string,
  direction: string,
  body: Partial<{
    heading_min: number;
    heading_max: number;
    entry_lat: number;
    entry_lon: number;
  }>,
): Promise<{
  junction_id: string;
  direction: string;
  heading_min: number | null;
  heading_max: number | null;
  entry_lat: number | null;
  entry_lon: number | null;
}> {
  return request(`/junctions/${jid}/approaches/${direction}`, {
    method: "PATCH",
    body,
  });
}

export function deleteJunction(jid: string): Promise<{ deleted: boolean }> {
  return request(`/junctions/${jid}`, { method: "DELETE" });
}

export function overrideJunction(
  jid: string,
  action: "FORCE_RELEASE" | "HOLD" | "REISSUE",
  reason: string,
): Promise<OverrideResult> {
  return request<OverrideResult>(`/junctions/${jid}/override`, {
    method: "POST",
    body: { action, reason },
  });
}

export function listCommands(params: {
  junction_id?: string;
  status?: string;
  limit?: number;
  offset?: number;
  since?: string;
  until?: string;
} = {}): Promise<CommandRow[]> {
  const q = new URLSearchParams(
    Object.entries(params).filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => [k, String(v)]),
  );
  return request<CommandRow[]>(`/commands/admin/list?${q}`);
}

export function listDevices(): Promise<
  { id: string; junction_id: string; online: boolean; last_seen: string | null }[]
> {
  return request("/admin/devices/status");
}

export function registerDevice(junctionId: string, name: string): Promise<{ device_id: string; api_key: string }> {
  return request(`/admin/devices/register?junction_id=${junctionId}&name=${encodeURIComponent(name)}`, {
    method: "POST",
  });
}

export function rotateDeviceKey(deviceId: string): Promise<{ device_id: string; api_key: string }> {
  return request(`/admin/devices/${deviceId}/rotate-key`, { method: "POST" });
}

export function fetchMqttHealth(): Promise<{ connected: boolean; outbox: number }> {
  return request("/admin/mqtt/health");
}

export function fetchNotificationPrefs(): Promise<Record<string, boolean>> {
  return request("/admin/notification-prefs");
}

export function saveNotificationPrefs(prefs: Record<string, boolean>): Promise<Record<string, boolean>> {
  return request("/admin/notification-prefs", { method: "PUT", body: { prefs } });
}

export function listTelemetry(junctionId: string, limit = 50): Promise<Paged<TelemetryRow>> {
  return request(`/telemetry?junction_id=${junctionId}&limit=${limit}`);
}

export function listDetections(params: { junction_id?: string; limit?: number; offset?: number } = {}): Promise<
  { items: DetectionRow[]; limit: number; offset: number; total: number } | DetectionRow[]
> {
  const q = new URLSearchParams(
    Object.entries(params).filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => [k, String(v)]),
  );
  return request<DetectionRow[] | { items: DetectionRow[]; limit: number; offset: number; total: number }>(`/vision/detections?${q}`);
}

// ---- self service (HOSPITAL / POLICE) ---------------------------------------

/** Change the signed-in user's password (other sessions are signed out). */
export function changePassword(
  currentPassword: string,
  newPassword: string,
): Promise<{ changed: true }> {
  return request("/auth/change-password", {
    method: "POST",
    body: { current_password: currentPassword, new_password: newPassword },
  });
}

// ---- dashboard counts (M14: real counts, not the capped-100 live list) -----

export interface LiveCounts {
  active_emergencies?: number;
  pending_commands?: number;
  [key: string]: unknown;
}

/**
 * Pure parser for the server counts payload (field names tolerated:
 * active_emergencies/active, pending_commands/commands_pending/pending).
 * Returns undefined fields when the server did not provide them — callers
 * must label any fallback derived from the capped live list as such.
 */
export function parseLiveCounts(data: unknown): LiveCounts {
  if (!data || typeof data !== "object") return {};
  const d = data as Record<string, unknown>;
  const num = (...keys: string[]): number | undefined => {
    for (const k of keys) {
      const v = d[k];
      if (typeof v === "number" && Number.isFinite(v)) return v;
    }
    return undefined;
  };
  return {
    active_emergencies: num("active_emergencies", "active", "total_active"),
    pending_commands: num(
      "pending_commands",
      "commands_pending",
      "pending",
      "current_pending",
    ),
  };
}

/** GET /admin/counts — uncapped headline counts (pending from shown rows is NOT this). */
export async function fetchLiveCounts(): Promise<LiveCounts> {
  return parseLiveCounts(await request<unknown>("/admin/counts"));
}

// ---- hospital-ownership review (ADMIN, M11) ---------------------------------

/** PATCH /admin/emergencies/{sid}/hospital-ownership — NULL-owner sessions only. */
export function reviewHospitalOwnership(
  sid: string,
  hospitalId: string,
  reason: string,
): Promise<{
  id: string;
  owner_hospital_id: string;
  owner_hospital_name: string;
  updated: boolean;
}> {
  return request(`/admin/emergencies/${sid}/hospital-ownership`, {
    method: "PATCH",
    body: { hospital_id: hospitalId, reason },
  });
}

// ---- portal start/simulate emergency (ADMIN on behalf of driver, M28) ------

/** POST /emergencies/start — server allows ADMIN for an ambulance with an assigned driver. */
export function startEmergencyFromPortal(
  ambulanceId: string,
  hospitalName?: string,
): Promise<{ session_id: string; status: string; ambulance_id: string; driver_id?: string }> {
  return request("/emergencies/start", {
    method: "POST",
    body: {
      ambulance_id: ambulanceId,
      ...(hospitalName ? { hospital: hospitalName } : {}),
    },
  });
}

// ---- session tracking: trail + destination (contract #6 / M26) -------------

export interface TrackingPoint {
  latitude: number;
  longitude: number;
  recorded_at: string | null;
}

export interface SessionTracking {
  trail: TrackingPoint[];
  destination: { latitude: number; longitude: number; name?: string } | null;
  route: TrackingPoint[];
  routeAvailable: boolean;
}

/** Pure parser: tolerate trail/gps_trail/points + destination(_hospital) shapes. */
export function parseSessionTracking(data: unknown): SessionTracking {
  const empty: SessionTracking = { trail: [], destination: null, route: [], routeAvailable: false };
  if (!data || typeof data !== "object") return empty;
  const d = data as Record<string, unknown>;
  const points = (v: unknown): TrackingPoint[] => {
    if (!Array.isArray(v)) return [];
    return v
      .map((p) => {
        if (!p || typeof p !== "object") return null;
        const o = p as Record<string, unknown>;
        const lat = typeof o.latitude === "number" ? o.latitude : Number(o.lat);
        const lng =
          typeof o.longitude === "number" ? o.longitude : Number(o.lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
        if (lat === 0 && lng === 0) return null;
        return {
          latitude: lat,
          longitude: lng,
          recorded_at:
            typeof o.recorded_at === "string"
              ? o.recorded_at
              : typeof o.at === "string"
                ? o.at
                : null,
        };
      })
      .filter((p): p is TrackingPoint => p !== null);
  };
  const destRaw = (d.destination ?? d.destination_hospital ?? d.hospital) as
    | Record<string, unknown>
    | null
    | undefined;
  let destination: SessionTracking["destination"] = null;
  if (destRaw && typeof destRaw === "object") {
    const lat =
      typeof destRaw.latitude === "number"
        ? destRaw.latitude
        : Number(destRaw.lat);
    const lng =
      typeof destRaw.longitude === "number"
        ? destRaw.longitude
        : Number(destRaw.lng);
    if (
      Number.isFinite(lat) &&
      Number.isFinite(lng) &&
      !(lat === 0 && lng === 0)
    ) {
      destination = {
        latitude: lat,
        longitude: lng,
        name: typeof destRaw.name === "string" ? destRaw.name : undefined,
      };
    }
  }
  return {
    trail: points(d.trail ?? d.gps_trail ?? d.points ?? d.gps_points),
    destination,
    route: points(d.route ?? d.route_polyline ?? d.polyline),
    routeAvailable: d.route_available === true || d.routeAvailable === true,
  };
}

/** GET /emergencies/{sid}/tracking — recent trail + destination + route. */
export async function fetchSessionTracking(
  sid: string,
): Promise<SessionTracking> {
  return parseSessionTracking(
    await request<unknown>(`/emergencies/${sid}/tracking`),
  );
}
