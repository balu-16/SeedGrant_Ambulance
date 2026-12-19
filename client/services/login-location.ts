/**
 * Post-login location permission flow (delivery-app pattern).
 *
 * Right after sign-in the driver is asked for foreground location:
 * rationale first (deps.confirm), then the system prompt
 * (deps.requestPermission), then a one-shot GPS prime so the home
 * screen's "waiting for GPS" resolves immediately instead of on the
 * first emergency. Denying or skipping never blocks account access —
 * home keeps its waiting/settings state and emergency start re-asks.
 *
 * Pure orchestration over injected deps so the sequence is unit-tested
 * without native modules; LoginScreen wires the real Alert/expo-location.
 */

export interface LoginLocationDeps {
  /** Show the rationale; resolves true only when the user continues. */
  confirm: () => Promise<boolean>;
  /** True when foreground permission is already granted (no prompt). */
  hasPermission: () => Promise<boolean>;
  /** Show the system permission prompt; resolves with the outcome. */
  requestPermission: () => Promise<boolean>;
  /** Warm up a first GPS fix (best-effort; failures are ignored). */
  primeFix: () => Promise<unknown>;
}

export type LoginLocationOutcome =
  "already-granted" | "granted" | "denied" | "skipped";

export async function requestLocationAfterLogin(
  deps: LoginLocationDeps,
): Promise<LoginLocationOutcome> {
  try {
    if (await deps.hasPermission()) {
      await deps.primeFix().catch(() => undefined);
      return "already-granted";
    }
    if (!(await deps.confirm())) return "skipped";
    const granted = await deps.requestPermission();
    if (granted) {
      await deps.primeFix().catch(() => undefined);
      return "granted";
    }
    return "denied";
  } catch {
    return "skipped";
  }
}
