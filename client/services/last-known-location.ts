/**
 * Last-known driver location (persisted across restarts).
 *
 * Every real GPS fix (login prime, idle load, emergency watch) is saved
 * here. When no live fix exists — idle before an emergency, or GPS off —
 * home and the route sheet show this last recorded position with its age
 * instead of "Location Unknown"/0,0. "Unknown" is shown only when no fix
 * was ever recorded. Routing/directions never use this fallback (they
 * require a fresh live fix) — display and map centering only.
 */

import AsyncStorage from "@react-native-async-storage/async-storage";

export interface LastKnownFix {
  latitude: number;
  longitude: number;
  accuracy: number | null;
  speed: number | null;
  heading: number | null;
  /** Device capture time (ms epoch) from the GPS fix itself. */
  timestamp: number;
  /** When this was persisted (ms epoch) — drives the "x ago" label. */
  savedAt: number;
}

export const LAST_KNOWN_KEY = "seedgrant:last-known-fix:v1";

export interface FixLike {
  latitude: number;
  longitude: number;
  accuracy: number | null;
  speed: number | null;
  heading: number | null;
  timestamp: number;
}

export function serializeLastKnown(fix: FixLike, savedAt: number): string {
  const record: LastKnownFix = { ...fix, savedAt };
  return JSON.stringify(record);
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Parse + validate a stored record; null for anything unusable. */
export function parseLastKnown(raw: string | null): LastKnownFix | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<Record<string, unknown>>;
    const latitude = finiteOrNull(v.latitude);
    const longitude = finiteOrNull(v.longitude);
    const timestamp = finiteOrNull(v.timestamp);
    const savedAt = finiteOrNull(v.savedAt);
    if (
      latitude === null ||
      longitude === null ||
      timestamp === null ||
      savedAt === null ||
      latitude < -90 ||
      latitude > 90 ||
      longitude < -180 ||
      longitude > 180 ||
      (latitude === 0 && longitude === 0)
    ) {
      return null;
    }
    return {
      latitude,
      longitude,
      accuracy: finiteOrNull(v.accuracy),
      speed: finiteOrNull(v.speed),
      heading: finiteOrNull(v.heading),
      timestamp,
      savedAt,
    };
  } catch {
    return null;
  }
}

/** "just now" / "5m ago" / "2h ago" / "3d ago" for a saved-fix age. */
export function formatFixAge(savedAt: number, now: number): string {
  const secs = Math.max(0, Math.floor((now - savedAt) / 1000));
  if (secs < 45) return "just now";
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/** Persist a real fix as the last-known location. Never throws. */
export async function saveLastKnownFix(fix: FixLike): Promise<void> {
  try {
    await AsyncStorage.setItem(
      LAST_KNOWN_KEY,
      serializeLastKnown(fix, Date.now()),
    );
  } catch {
    /* storage unavailable — live paths are unaffected */
  }
}

/** Load the last recorded fix, or null when none was ever recorded. */
export async function getLastKnownFix(): Promise<LastKnownFix | null> {
  try {
    return parseLastKnown(await AsyncStorage.getItem(LAST_KNOWN_KEY));
  } catch {
    return null;
  }
}
