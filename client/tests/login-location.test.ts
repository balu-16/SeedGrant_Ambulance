/**
 * Unit tests for the post-login location permission sequence
 * (services/login-location.ts) — injected fakes only, no native modules.
 * Flow mirrors the delivery partner app: rationale → system prompt →
 * prime a first fix; skipping/denying never blocks sign-in.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  requestLocationAfterLogin,
  type LoginLocationDeps,
} from "../services/login-location";

function fakeDeps(overrides: Partial<LoginLocationDeps> = {}) {
  const calls: string[] = [];
  const deps: LoginLocationDeps = {
    confirm: async () => {
      calls.push("confirm");
      return true;
    },
    hasPermission: async () => {
      calls.push("has");
      return false;
    },
    requestPermission: async () => {
      calls.push("request");
      return true;
    },
    primeFix: async () => {
      calls.push("prime");
      return null;
    },
    ...overrides,
  };
  return { deps, calls };
}

test("already granted: primes a fix, never shows rationale or prompt", async () => {
  const { deps, calls } = fakeDeps({
    hasPermission: async () => {
      calls.push("has");
      return true;
    },
  });
  assert.equal(await requestLocationAfterLogin(deps), "already-granted");
  assert.deepEqual(calls, ["has", "prime"]);
});

test("rationale accepted: prompt runs, then primes", async () => {
  const { deps, calls } = fakeDeps();
  assert.equal(await requestLocationAfterLogin(deps), "granted");
  assert.deepEqual(calls, ["has", "confirm", "request", "prime"]);
});

test("rationale declined: prompt never runs, sign-in unaffected", async () => {
  const { deps, calls } = fakeDeps({
    confirm: async () => {
      calls.push("confirm");
      return false;
    },
  });
  assert.equal(await requestLocationAfterLogin(deps), "skipped");
  assert.deepEqual(calls, ["has", "confirm"]);
});

test("prompt denied: outcome denied and no prime attempt", async () => {
  const { deps, calls } = fakeDeps({
    requestPermission: async () => {
      calls.push("request");
      return false;
    },
  });
  assert.equal(await requestLocationAfterLogin(deps), "denied");
  assert.deepEqual(calls, ["has", "confirm", "request"]);
});

test("prime failure never changes the granted outcome", async () => {
  const { deps } = fakeDeps({
    primeFix: async () => {
      throw new Error("no fix yet");
    },
  });
  assert.equal(await requestLocationAfterLogin(deps), "granted");
});

test("any dep throwing resolves skipped instead of throwing", async () => {
  const { deps } = fakeDeps({
    hasPermission: async () => {
      throw new Error("module unavailable");
    },
  });
  assert.equal(await requestLocationAfterLogin(deps), "skipped");
});
