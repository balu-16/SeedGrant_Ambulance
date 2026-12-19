/**
 * Unit tests for last-known-location pure helpers (parse/serialize/age).
 * Storage wrappers swallow native errors by design; the pure branch logic
 * (validation, 0,0 rejection, age buckets) is what must stay correct.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  formatFixAge,
  parseLastKnown,
  serializeLastKnown,
  type FixLike,
} from "../services/last-known-location";

const FIX: FixLike = {
  latitude: 15.9909,
  longitude: 80.2977,
  accuracy: 15,
  speed: 0,
  heading: null,
  timestamp: 1_700_000_000_000,
};

test("serialize/parse round-trips a valid fix", () => {
  const raw = serializeLastKnown(FIX, 1_700_000_100_000);
  assert.deepEqual(parseLastKnown(raw), { ...FIX, savedAt: 1_700_000_100_000 });
});

test("parse rejects null, garbage, and missing fields", () => {
  assert.equal(parseLastKnown(null), null);
  assert.equal(parseLastKnown("not json"), null);
  assert.equal(parseLastKnown(JSON.stringify({ latitude: 1 })), null);
});

test("parse rejects the 0,0 no-fix sentinel and out-of-range coords", () => {
  const base = { ...FIX, savedAt: 1_700_000_100_000 };
  assert.equal(
    parseLastKnown(JSON.stringify({ ...base, latitude: 0, longitude: 0 })),
    null,
  );
  assert.equal(parseLastKnown(JSON.stringify({ ...base, latitude: 91 })), null);
  assert.equal(
    parseLastKnown(JSON.stringify({ ...base, longitude: -181 })),
    null,
  );
});

test("parse nulls non-finite optional fields instead of trusting them", () => {
  const raw = JSON.stringify({
    ...FIX,
    accuracy: "high",
    speed: null,
    savedAt: 1_700_000_100_000,
  });
  const parsed = parseLastKnown(raw);
  assert.equal(parsed?.accuracy, null);
  assert.equal(parsed?.speed, null);
  assert.equal(parsed?.latitude, FIX.latitude);
});

test("formatFixAge buckets seconds/minutes/hours/days", () => {
  const t0 = 1_700_000_000_000;
  assert.equal(formatFixAge(t0, t0 + 10_000), "just now");
  assert.equal(formatFixAge(t0, t0 + 5 * 60_000), "5m ago");
  assert.equal(formatFixAge(t0, t0 + 2 * 3_600_000), "2h ago");
  assert.equal(formatFixAge(t0, t0 + 3 * 86_400_000), "3d ago");
  // Clock skew into the future never goes negative-silly.
  assert.equal(formatFixAge(t0, t0 - 60_000), "just now");
});
