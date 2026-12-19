/**
 * Auth-token storage: Keychain/Keystore via expo-secure-store on native,
 * AsyncStorage on web (SecureStore does not exist on web, and the Playwright
 * e2e suite runs on web — web behavior must stay identical).
 *
 * Same key and same getTokens/saveTokens/clearTokens contract as before; only
 * the backing store changes on native so JWTs are no longer plaintext in
 * AsyncStorage.
 *
 * Implementation note: this module intentionally avoids importing
 * `react-native` (Platform) and `expo-secure-store` statically. The react-native
 * entry is Flow syntax that cannot load under the node unit-test runner, and
 * services/api.ts (which re-exports this storage) is part of that import
 * graph. Web/native detection uses `document` (present in browsers only —
 * React Native and node never define it), and the native module is imported
 * lazily on first use.
 */

import AsyncStorage from "@react-native-async-storage/async-storage";
import type { BackendTokens } from "./api";

export const TOKENS_KEY = "ambulance-driver:tokens:v1";

const isWeb = typeof document !== "undefined";

type SecureStoreModule = typeof import("expo-secure-store");
let secureStorePromise: Promise<SecureStoreModule | null> | null = null;

/** Lazily resolve expo-secure-store on native (null when unavailable/web). */
function getSecureStore(): Promise<SecureStoreModule | null> {
  if (isWeb) return Promise.resolve(null);
  if (!secureStorePromise) {
    secureStorePromise = import("expo-secure-store")
      .then((mod) => {
        const store = (mod as { default?: SecureStoreModule }).default ?? mod;
        return store;
      })
      .catch(() => null);
  }
  return secureStorePromise;
}

function parseTokens(raw: string): BackendTokens | null {
  try {
    const v = JSON.parse(raw) as Partial<BackendTokens>;
    return typeof v.access_token === "string" &&
      typeof v.refresh_token === "string"
      ? { access_token: v.access_token, refresh_token: v.refresh_token }
      : null;
  } catch {
    return null;
  }
}

/** Persistence deps for the pure helpers below (unit-tested branch logic). */
export interface TokenPersistDeps {
  writeSecure: ((raw: string) => Promise<void>) | null;
  writeFallback: (raw: string) => Promise<void>;
  removePlaintext: () => Promise<void>;
}

export interface TokenLoadDeps {
  getSecure: () => Promise<string | null>;
  readPlaintext: () => Promise<string | null>;
  writeSecure: (raw: string) => Promise<void>;
  removePlaintext: () => Promise<void>;
}

/**
 * Persist tokens: SecureStore first, AsyncStorage fallback on ANY
 * SecureStore failure (a broken keystore must never block sign-in —
 * runtime-verified on device). Plaintext copy is removed only after a
 * successful SecureStore write.
 */
export async function persistTokens(
  raw: string,
  deps: TokenPersistDeps,
): Promise<void> {
  if (deps.writeSecure) {
    try {
      await deps.writeSecure(raw);
      await deps.removePlaintext().catch(() => undefined);
      return;
    } catch {
      // Fall through to the AsyncStorage fallback below.
    }
  }
  await deps.writeFallback(raw);
}

/**
 * Load tokens: SecureStore first; on miss/throw consult the plaintext
 * fallback. A legacy fallback copy is migrated into SecureStore and
 * removed ONLY when that write succeeds — if SecureStore keeps failing
 * the plaintext copy stays and its tokens are still returned (the
 * session must survive a persistently broken keystore).
 */
export async function loadTokens(
  deps: TokenLoadDeps,
): Promise<BackendTokens | null> {
  let raw: string | null = null;
  try {
    raw = await deps.getSecure();
  } catch {
    raw = null;
  }
  if (raw) return parseTokens(raw);
  let legacy: string | null = null;
  try {
    legacy = await deps.readPlaintext();
  } catch {
    return null;
  }
  if (!legacy) return null;
  const tokens = parseTokens(legacy);
  if (!tokens) return null;
  try {
    await deps.writeSecure(legacy);
    await deps.removePlaintext().catch(() => undefined);
  } catch {
    // Keep the plaintext copy; tokens are still returned above.
  }
  return tokens;
}

export async function getTokens(): Promise<BackendTokens | null> {
  try {
    const store = await getSecureStore();
    if (!store) {
      const raw = await AsyncStorage.getItem(TOKENS_KEY);
      return raw ? parseTokens(raw) : null;
    }
    return await loadTokens({
      getSecure: () => store.getItemAsync(TOKENS_KEY),
      readPlaintext: () => AsyncStorage.getItem(TOKENS_KEY),
      writeSecure: (raw) => store.setItemAsync(TOKENS_KEY, raw),
      removePlaintext: async () => {
        await AsyncStorage.removeItem(TOKENS_KEY);
      },
    });
  } catch {
    return null;
  }
}

export async function saveTokens(tokens: BackendTokens): Promise<void> {
  const raw = JSON.stringify(tokens);
  const store = await getSecureStore();
  await persistTokens(raw, {
    writeSecure: store
      ? (value) => store.setItemAsync(TOKENS_KEY, value)
      : null,
    writeFallback: (value) => AsyncStorage.setItem(TOKENS_KEY, value),
    removePlaintext: async () => {
      await AsyncStorage.removeItem(TOKENS_KEY);
    },
  });
}

export async function clearTokens(): Promise<void> {
  const store = await getSecureStore();
  const tasks: Promise<void>[] = [AsyncStorage.removeItem(TOKENS_KEY)];
  if (store) tasks.push(store.deleteItemAsync(TOKENS_KEY));
  await Promise.all(tasks.map((task) => task.catch(() => undefined)));
}
