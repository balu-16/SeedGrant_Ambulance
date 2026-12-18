import { describe, expect, it } from "vitest";
import {
  parseLiveCounts,
  parseSessionTracking,
} from "@/services/portal";
import {
  peakHourRows,
  timelineEventLabel,
} from "@/pages/shared/format";
import { withNotificationDefaults } from "@/pages/shared/format";

describe("parseLiveCounts (M14)", () => {
  it("reads canonical field names", () => {
    expect(
      parseLiveCounts({ active_emergencies: 4, pending_commands: 7 }),
    ).toMatchObject({ active_emergencies: 4, pending_commands: 7 });
  });
  it("tolerates alternate names and ignores junk", () => {
    expect(parseLiveCounts({ pending: 2 }).pending_commands).toBe(2);
    expect(parseLiveCounts({ pending: "x" }).pending_commands).toBeUndefined();
    expect(parseLiveCounts(null)).toEqual({});
    expect(parseLiveCounts(42)).toEqual({});
  });
});

describe("parseSessionTracking (M26)", () => {
  it("parses trail + destination and drops unusable points", () => {
    const t = parseSessionTracking({
      trail: [
        { latitude: 12.97, longitude: 77.59, recorded_at: "2026-01-01T00:00:00Z" },
        { latitude: 0, longitude: 0 },
        { latitude: "bad", longitude: 77.6 },
      ],
      destination: { latitude: 13.01, longitude: 77.62, name: "City Hospital" },
    });
    expect(t.trail).toHaveLength(1);
    expect(t.destination).toMatchObject({ name: "City Hospital" });
  });
  it("tolerates gps_trail/destination_hospital shapes", () => {
    const t = parseSessionTracking({
      gps_trail: [{ lat: 1, lng: 2 }],
      destination_hospital: { lat: 3, lng: 4 },
    });
    expect(t.trail).toEqual([{ latitude: 1, longitude: 2, recorded_at: null }]);
    expect(t.destination).toMatchObject({ latitude: 3, longitude: 4 });
  });
  it("returns empty on garbage", () => {
    expect(parseSessionTracking(null)).toEqual({
      trail: [],
      destination: null,
      route: [],
      routeAvailable: false,
    });
  });
});

describe("peakHourRows (M30)", () => {
  it("produces 24 labelled rows, padding missing data", () => {
    const rows = peakHourRows([3]);
    expect(rows).toHaveLength(24);
    expect(rows[0]).toEqual({ label: "00:00", value: 3 });
    expect(rows[23]).toEqual({ label: "23:00", value: 0 });
    expect(peakHourRows(undefined)[5].value).toBe(0);
    expect(peakHourRows([Number.NaN])[0].value).toBe(0);
  });
});

describe("timelineEventLabel (M27)", () => {
  it("renders patient handoffs readably from detail", () => {
    expect(
      timelineEventLabel({
        kind: "audit",
        type: "emergency.patient",
        detail: { severity: "urgent", notes: "Adult, breathing difficulty" },
      }),
    ).toBe("Patient handoff severity urgent — Adult, breathing difficulty");
  });
  it("humanizes raw action codes without JSON dumps", () => {
    expect(
      timelineEventLabel({ kind: "audit", type: "emergency.started" }),
    ).toBe("Started");
    expect(
      timelineEventLabel({
        kind: "command",
        type: "PRIORITY_REQUEST",
        approach: "NORTH",
      }),
    ).toBe("PRIORITY REQUEST · NORTH");
  });
});

describe("withNotificationDefaults (M12)", () => {
  it("defaults every known key to enabled, respecting mutes", () => {
    const prefs = withNotificationDefaults({ officer_override: false });
    expect(prefs.officer_override).toBe(false);
    expect(prefs.session_started).toBe(true);
    expect(Object.keys(prefs)).toHaveLength(6);
  });
});
