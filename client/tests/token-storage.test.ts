/**
 * Unit tests for token persistence branch logic (services/tokenStorage.ts
 * persistTokens/loadTokens helpers) — injected fake stores only, no native
 * modules. Covers the device-verified failure: expo-secure-store throwing
 * on-device after a successful login must never lose the session.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  loadTokens,
  persistTokens,
  type TokenLoadDeps,
  type TokenPersistDeps,
} from "../services/tokenStorage";

const RAW = JSON.stringify({ access_token: "a", refresh_token: "r" });
const TOKENS = { access_token: "a", refresh_token: "r" };

function persistFakes(overrides: Partial<TokenPersistDeps> = {}) {
  const calls: string[] = [];
  const deps: TokenPersistDeps = {
    writeSecure: async () => {
      calls.push("secure");
    },
    writeFallback: async () => {
      calls.push("fallback");
    },
    removePlaintext: async () => {
      calls.push("remove");
    },
    ...overrides,
  };
  return { deps, calls };
}

test("persist: secure write succeeds, plaintext removed, no fallback", async () => {
  const { deps, calls } = persistFakes();
  await persistTokens(RAW, deps);
  assert.deepEqual(calls, ["secure", "remove"]);
});

test("persist: secure write throws, falls back to AsyncStorage write", async () => {
  const { deps, calls } = persistFakes({
    writeSecure: async () => {
      calls.push("secure");
      throw new Error("keystore broken");
    },
  });
  await persistTokens(RAW, deps);
  assert.deepEqual(calls, ["secure", "fallback"]);
});

test("persist: no secure store (web/unavailable) writes fallback only", async () => {
  const { deps, calls } = persistFakes({ writeSecure: null });
  await persistTokens(RAW, deps);
  assert.deepEqual(calls, ["fallback"]);
});

function loadFakes(overrides: Partial<TokenLoadDeps> = {}) {
  const calls: string[] = [];
  const deps: TokenLoadDeps = {
    getSecure: async () => {
      calls.push("getSecure");
      return RAW;
    },
    readPlaintext: async () => {
      calls.push("readPlain");
      return null;
    },
    writeSecure: async () => {
      calls.push("writeSecure");
    },
    removePlaintext: async () => {
      calls.push("remove");
    },
    ...overrides,
  };
  return { deps, calls };
}

test("load: secure hit returns tokens without touching plaintext", async () => {
  const { deps, calls } = loadFakes();
  assert.deepEqual(await loadTokens(deps), TOKENS);
  assert.deepEqual(calls, ["getSecure"]);
});

test("load: secure miss migrates plaintext, then removes it", async () => {
  const { deps, calls } = loadFakes({
    getSecure: async () => {
      calls.push("getSecure");
      return null;
    },
    readPlaintext: async () => {
      calls.push("readPlain");
      return RAW;
    },
  });
  assert.deepEqual(await loadTokens(deps), TOKENS);
  assert.deepEqual(calls, ["getSecure", "readPlain", "writeSecure", "remove"]);
});

test("load: persistent secure failure keeps plaintext and still returns tokens", async () => {
  const { deps, calls } = loadFakes({
    getSecure: async () => {
      calls.push("getSecure");
      throw new Error("keystore broken");
    },
    readPlaintext: async () => {
      calls.push("readPlain");
      return RAW;
    },
    writeSecure: async () => {
      calls.push("writeSecure");
      throw new Error("keystore broken");
    },
  });
  assert.deepEqual(await loadTokens(deps), TOKENS);
  // Plaintext copy must survive: removePlaintext never called.
  assert.deepEqual(calls, ["getSecure", "readPlain", "writeSecure"]);
});

test("load: nothing stored anywhere returns null", async () => {
  const { deps } = loadFakes({
    getSecure: async () => null,
    readPlaintext: async () => null,
  });
  assert.equal(await loadTokens(deps), null);
});
