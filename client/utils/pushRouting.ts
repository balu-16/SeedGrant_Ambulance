/**
 * Pure push-notification helpers (no native imports — unit-testable in node).
 * services/notifications.ts re-exports these; screens import from there.
 */

export const NOTIFICATION_PREFS: readonly {
  key: string;
  label: string;
  detail: string;
}[] = [
  {
    key: "session_started",
    label: "Emergency started",
    detail: "When an emergency session starts on your ambulance.",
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
    detail: "When your emergency sends a priority request to a junction.",
  },
  {
    key: "junction_crossed",
    label: "Junction crossed",
    detail: "When your ambulance crosses a junction during an emergency.",
  },
  {
    key: "officer_override",
    label: "Officer overrides",
    detail: "When an officer holds or releases priority manually.",
  },
];

export type NotificationPrefs = Record<string, boolean>;

/** Fill a (possibly partial) server prefs map with enabled defaults. */
export function withPrefDefaults(
  prefs: Partial<NotificationPrefs> | null | undefined,
): NotificationPrefs {
  const out: NotificationPrefs = {};
  for (const p of NOTIFICATION_PREFS) out[p.key] = prefs?.[p.key] ?? true;
  return out;
}

export interface PushData {
  type?: string;
  event_key?: string;
  session_id?: string;
  emergency_id?: string;
  screen?: string;
  [key: string]: unknown;
}

export interface PushInboxItem {
  id: string;
  title: string;
  body: string;
  data: PushData;
  receivedAt: number;
}

export const PUSH_INBOX_MAX = 50;

/** Pure: pick the in-app destination for a push payload (tap or foreground). */
export function routeForPushData(data: PushData | null | undefined): string {
  const d = data ?? {};
  const screen = typeof d.screen === "string" ? d.screen : "";
  if (screen === "history") return "/(tabs)/history";
  if (screen === "profile") return "/(tabs)/profile";
  const type = String(d.type ?? d.event_key ?? "").toLowerCase();
  if (
    type.includes("history") ||
    type.includes("ended") ||
    type.includes("completed")
  )
    return "/(tabs)/history";
  // Emergency / priority / override pushes land on the live home screen.
  return "/(tabs)/home";
}

/** Pure: normalize a received notification into an inbox item (or null). */
export function toInboxItem(
  notification: {
    request?: {
      identifier?: string;
      content?: {
        title?: string | null;
        body?: string | null;
        data?: unknown;
      };
    };
  },
  receivedAt: number,
): PushInboxItem | null {
  const content = notification?.request?.content;
  if (!content) return null;
  const data = (
    content.data && typeof content.data === "object" ? content.data : {}
  ) as PushData;
  return {
    id: notification.request?.identifier ?? `push-${receivedAt}`,
    title: content.title ?? "Notification",
    body: content.body ?? "",
    data,
    receivedAt,
  };
}

/** Pure: prepend an item to an inbox list, deduped by id, capped. */
export function prependInboxItem(
  list: readonly PushInboxItem[],
  item: PushInboxItem,
  max = PUSH_INBOX_MAX,
): PushInboxItem[] {
  return [item, ...list.filter((i) => i.id !== item.id)].slice(0, max);
}
