/**
 * Pure display helpers for the HOSPITAL / POLICE pages (dates, durations,
 * severity/status → tone mappings shared by badges and timelines).
 */

import { statusTone, type BadgeTone } from "@/components/helpers";
import type { TimelineItem } from "@/components/ui";

const DASH = "—";

/** Serving-region center (Hyderabad) — the single fallback when a
 * junction/session has no coordinates yet, shared by every map surface. */
export const DEFAULT_CENTER: [number, number] = [17.385, 78.4868];

export function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return DASH;
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? DASH
    : date.toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
}

/** "just now" / "5m ago" / "3h ago" / "2d ago" (— for null). */
export function fmtRelative(iso: string | null | undefined): string {
  if (!iso) return DASH;
  const ms = Date.now() - new Date(iso).getTime();
  if (Number.isNaN(ms)) return DASH;
  if (ms < 45_000) return "just now";
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/** Elapsed/duration text between two ISO stamps ("4m 32s", "1h 05m"). */
export function fmtElapsed(
  startIso: string | null | undefined,
  endIso?: string | null,
): string {
  if (!startIso) return DASH;
  const start = new Date(startIso).getTime();
  if (Number.isNaN(start)) return DASH;
  const end = endIso ? new Date(endIso).getTime() : Date.now();
  if (Number.isNaN(end)) return DASH;
  const totalSeconds = Math.max(0, Math.floor((end - start) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  return `${seconds}s`;
}

/** Minutes between start/end (null when unknown — used for CSV/averages). */
export function durationMinutes(
  startIso: string | null | undefined,
  endIso: string | null | undefined,
): number | null {
  if (!startIso || !endIso) return null;
  const ms = new Date(endIso).getTime() - new Date(startIso).getTime();
  return Number.isNaN(ms) ? null : Math.round((ms / 60_000) * 10) / 10;
}

/** Alert severity → Badge tone (plan §4.2 Alerts feed). The backend emits
 * "info" (emergency started/ended), "warning" | "critical" — anything else
 * falls through to neutral. */
export function severityTone(severity: string): BadgeTone {
  if (severity === "critical") return "red";
  if (severity === "warning") return "purple";
  if (severity === "info") return "blue";
  return "neutral";
}

/** Badge tone color, for map dot fills and bar charts. */
export function toneColor(tone: BadgeTone): string {
  switch (tone) {
    case "green":
      return "var(--green)";
    case "red":
      return "var(--red)";
    case "purple":
      return "var(--purple)";
    case "blue":
      return "var(--blue)";
    default:
      return "var(--muted)";
  }
}

/** Status string → Badge tone (ui kit mapping). */
export function statusBadgeTone(status: string): BadgeTone {
  return statusTone(status);
}

/** Status → Timeline dot tone (purple renders as blue on the timeline rail). */
export function timelineTone(status: string): TimelineItem["tone"] {
  const tone = statusTone(status);
  return tone === "purple" ? "blue" : tone;
}

/** Notification event keys a user can mute (mirrors server NOTIFICATION_EVENT_KEYS). */
export const NOTIFICATION_PREF_OPTIONS: readonly {
  key: string;
  label: string;
  detail: string;
}[] = [
  {
    key: "session_started",
    label: "Emergency started",
    detail: "When an emergency session starts.",
  },
  {
    key: "session_ended",
    label: "Emergency ended",
    detail: "When an emergency session ends or times out.",
  },
  {
    key: "priority_granted",
    label: "Priority updates",
    detail: "When a junction receives or acknowledges a priority request.",
  },
  {
    key: "priority_requested",
    label: "Priority requested",
    detail: "When an emergency sends a priority request to a junction.",
  },
  {
    key: "junction_crossed",
    label: "Junction crossed",
    detail: "When an ambulance crosses a junction during an emergency.",
  },
  {
    key: "officer_override",
    label: "Officer overrides",
    detail: "When an officer holds or releases priority manually.",
  },
];

/** Pure: fill partial server prefs with enabled defaults for known keys. */
export function withNotificationDefaults(
  prefs: Record<string, boolean> | null | undefined,
): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const p of NOTIFICATION_PREF_OPTIONS) out[p.key] = prefs?.[p.key] ?? true;
  return out;
}

/**
 * Peak-hours rows for the analytics chart (M30): the server's 24-bucket
 * hourly histogram rendered as "00:00".."23:00" bars. Missing/short data
 * pads with zeroes; non-finite values count as 0.
 */
export function peakHourRows(
  histogram: readonly number[] | null | undefined,
): { label: string; value: number }[] {
  return Array.from({ length: 24 }, (_, h) => ({
    label: `${String(h).padStart(2, "0")}:00`,
    value: Number.isFinite(histogram?.[h]) ? Math.max(0, histogram![h]) : 0,
  }));
}

/**
 * Readable timeline label for an audit/command event (M27): patient
 * handoffs read as "Patient handoff · severity X — notes" when the server
 * includes detail; raw action codes are humanized, never dumped as JSON.
 */
export function timelineEventLabel(event: {
  kind: string;
  type: string;
  approach?: string | null;
  detail?: Record<string, unknown> | null;
}): string {
  const detail = event.detail ?? {};
  const text = (v: unknown): string | null =>
    typeof v === "string" && v.trim() ? v.trim() : null;
  if (event.kind === "audit" && event.type === "emergency.patient") {
    const severity = text(detail.severity);
    const notes = text(detail.notes) ?? text(detail.note);
    return [
      "Patient handoff",
      severity ? `severity ${severity}` : null,
      notes ? `— ${notes}` : null,
    ]
      .filter(Boolean)
      .join(" ");
  }
  const human = event.type
    .replace(/^emergency\./, "")
    .replaceAll("_", " ")
    .replace(/^\w/, (c) => c.toUpperCase());
  return event.approach ? `${human} · ${event.approach}` : human;
}
