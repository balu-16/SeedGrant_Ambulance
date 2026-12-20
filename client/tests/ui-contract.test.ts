import { test } from "node:test";
import assert from "node:assert/strict";
import { buildProfilePayload } from "../services/api";
import { driverEventFromCommand } from "../services/emergency";
import {
  prependInboxItem,
  routeForPushData,
  toInboxItem,
  withPrefDefaults,
} from "../utils/pushRouting";
import { decodeState } from "../utils/persistence";
import { initialState } from "../services/defaultState";
import { reducer } from "../store/reducer";

test("profile payload is full-object: partial patch never wipes fields", () => {
  const current = {
    name: "A Driver",
    phone: "+91 90000 00000",
    region: "North",
    hospital: "City Hospital",
    control_center: "Central CC",
  };
  assert.deepEqual(buildProfilePayload(current, { phone: "+91 91111 11111" }), {
    ...current,
    phone: "+91 91111 11111",
    hospital_id: null,
  });
  // Explicit empty string in the patch is respected (deliberate clear).
  assert.equal(buildProfilePayload(current, { region: "" }).region, "");
  // hospital_id tri-state: unchanged name keeps the id, typed new name
  // clears it (server re-resolves by normalized name), explicit id wins.
  const withId = { ...current, hospital_id: "h-9" };
  assert.equal(
    buildProfilePayload(withId, { phone: "+91 92222 22222" }).hospital_id,
    "h-9",
  );
  assert.equal(
    buildProfilePayload(withId, { hospital: "City Hospital" }).hospital_id,
    "h-9",
  );
  assert.equal(
    buildProfilePayload(withId, { hospital: "Other Hospital" }).hospital_id,
    null,
  );
  assert.equal(
    buildProfilePayload(withId, { hospital_id: null }).hospital_id,
    null,
  );
  assert.equal(
    buildProfilePayload(withId, { hospital_id: "h-2" }).hospital_id,
    "h-2",
  );
});

test("contract #1 synthetic ack/override map to plain driver events", () => {
  assert.deepEqual(
    driverEventFromCommand(
      { id: "ack:cmd-1", type: "ACK_CONFIRMED", approach: "NORTH" },
      123,
    ),
    {
      id: "ack:cmd-1",
      kind: "acknowledged",
      timestamp: 123,
      approach: "NORTH",
    },
  );
  assert.equal(
    driverEventFromCommand({ id: "override:9", type: "OVERRIDE_HOLD" }, 1)
      ?.kind,
    "override_hold",
  );
  assert.equal(driverEventFromCommand(null, 1), null);
  assert.equal(
    driverEventFromCommand({ id: "x", type: "SOMETHING_ELSE" }, 1),
    null,
  );
});

test("push payloads route by data and are never discarded", () => {
  assert.equal(routeForPushData({ type: "session_ended" }), "/(tabs)/history");
  assert.equal(routeForPushData({ screen: "profile" }), "/(tabs)/profile");
  assert.equal(routeForPushData({ type: "ACK_CONFIRMED" }), "/(tabs)/home");
  assert.equal(routeForPushData(undefined), "/(tabs)/home");
  const item = toInboxItem(
    {
      request: {
        identifier: "n1",
        content: {
          title: "Emergency active",
          body: "Ambulance KA-01",
          data: { session_id: "s1" },
        },
      },
    },
    42,
  );
  assert.equal(item?.id, "n1");
  assert.equal(item?.data.session_id, "s1");
  const again = { ...item!, receivedAt: 43 };
  const list = prependInboxItem([again], item!);
  assert.equal(list.length, 1); // deduped by id
  assert.equal(prependInboxItem([], item!, 0).length, 0);
});

test("notification pref defaults are enabled and partial-safe", () => {
  const prefs = withPrefDefaults({ officer_override: false });
  assert.equal(prefs.officer_override, false);
  assert.equal(prefs.session_started, true);
  assert.deepEqual(Object.keys(prefs).sort(), [
    "junction_crossed",
    "officer_override",
    "priority_granted",
    "priority_requested",
    "session_ended",
    "session_started",
  ]);
});

test("legacy persisted 'granted' migrates to 'acknowledged'", () => {
  const state = reducer(
    reducer(initialState(), {
      type: "login",
      auth: { driverId: "d1", signedInAt: 1000 },
    }),
    { type: "start", now: 2000 },
  );
  const raw = JSON.parse(JSON.stringify(state)) as {
    active: {
      priority: string;
      events: { kind: string; id?: string; timestamp?: number }[];
    };
  };
  raw.active.priority = "granted";
  raw.active.events.push({ kind: "granted", id: "old-ack", timestamp: 3000 });
  const decoded = decodeState(JSON.stringify(raw));
  assert.equal(decoded.active?.priority, "acknowledged");
  assert.equal(decoded.active?.events.at(-1)?.kind, "acknowledged");
});
