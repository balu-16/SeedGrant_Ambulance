import { useCallback, useEffect, useRef, useState } from "react";
import {
  Image,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  View,
  useWindowDimensions,
} from "react-native";
import { useRouter } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import { LinearGradient } from "expo-linear-gradient";
import * as Linking from "expo-linking";
import * as Location from "expo-location";
import * as SMS from "expo-sms";
import { AmbulanceMark, Heartbeat } from "@/components/Artwork";
import { LiveRouteMap } from "@/components/LiveRouteMap";
import { HospitalPicker } from "@/components/HospitalPicker";
import { EventTimeline } from "@/components/EventTimeline";
import {
  Avatar,
  Badge,
  Button,
  Card,
  Field,
  Header,
  Icon,
  IconButton,
  Page,
  Row,
  SectionTitle,
  Sheet,
  Txt,
  type IconName,
} from "@/components/ui";
import { colors as c, images } from "@/constants/theme";
import { useApp } from "@/hooks/useApp";
import { apiUpdateProfile, isBackendLinked } from "@/services/api";
import {
  formatFixAge,
  getLastKnownFix,
  type LastKnownFix,
} from "@/services/last-known-location";
import { listContacts } from "@/services/contacts";
import {
  backendCurrent,
  backendGps,
  backendHospitals,
  backendJunctions,
  backendPatient,
  backendStart,
  backendStop,
  backendCancel,
  backendHeartbeat,
  apiMyAmbulance,
  driverEventFromCommand,
  subscribeEmergencyEvents,
  retrackBackendSession,
  stopActiveBackendSession,
  type NearbyJunction,
} from "@/services/emergency";
import {
  startBackgroundTracking,
  stopBackgroundTracking,
  flushOutbox,
  outboxLength,
} from "@/services/background-location";
import {
  getCurrentFixOnce,
  hasGpsPermission,
  requestGpsPermission,
  watchGps,
  type GpsFix,
} from "@/services/location";
import {
  fetchRoute,
  formatDistance,
  formatEta,
  type LatLon,
  type RouteResult,
} from "@/services/routing";
import { EMPTY_LOCATION } from "@/services/defaultState";
import { duration } from "@/utils/format";
import type { EmergencyContact } from "@/types/models";

/** Backend terminal statuses — the server session is gone when one arrives. */
const TERMINAL_BACKEND_STATUSES = new Set([
  "COMPLETED",
  "CANCELLED",
  "TIMED_OUT",
]);
/** Mirrors server MAX_GPS_ACCURACY_M: worse fixes get 422 BAD_GPS. */
const MAX_USABLE_ACCURACY_M = 50;

function StatusCard({
  icon,
  label,
  value,
  detail,
  green,
  onPress,
  narrow,
}: {
  icon: IconName;
  label: string;
  value: string;
  detail: string;
  green?: boolean;
  onPress: () => void;
  narrow: boolean;
}) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`${label}: ${value}`}
      style={{ width: narrow ? "100%" : "48.5%" }}
    >
      <Card style={s.status}>
        <View
          style={{
            backgroundColor: green ? c.greenLight : c.blueLight,
            padding: 8,
            borderRadius: 25,
            alignSelf: "flex-start",
          }}
        >
          <Icon name={icon} size={26} color={green ? c.green : c.blue} />
        </View>
        <View style={{ flex: 1 }}>
          <Txt
            style={{
              fontSize: 11,
              lineHeight: 16,
              fontWeight: "600",
              marginBottom: 4,
            }}
          >
            {label}
          </Txt>
          <Txt
            numberOfLines={2}
            style={{
              fontSize: 12,
              lineHeight: 17,
              fontWeight: "700",
              color: green ? c.green : c.navy,
            }}
          >
            {value}
          </Txt>
          <Txt
            muted
            numberOfLines={2}
            style={{ fontSize: 10, lineHeight: 15, marginTop: 3 }}
          >
            {detail}
          </Txt>
        </View>
        <Icon name="chevron-right" size={20} color={c.muted} />
      </Card>
    </Pressable>
  );
}
export default function HomeScreen() {
  const { state, dispatch } = useApp();
  const router = useRouter();
  const { width, height: windowHeight, fontScale } = useWindowDimensions();
  const active = state.active;
  const location = active?.location ?? EMPTY_LOCATION;
  const [dialog, setDialog] = useState<
    | "route"
    | "events"
    | "connection"
    | "start"
    | "startFailed"
    | "stop"
    | "ended"
    | "patient"
    | "hospital"
    | "notify"
    | "mapFull"
    | null
  >(null);
  const [startError, setStartError] = useState("");
  const [patientStatus, setPatientStatus] = useState<{
    kind: "idle" | "sending" | "sent" | "error";
    msg: string;
  }>({ kind: "idle", msg: "" });
  const [smsStatus, setSmsStatus] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const activeId = active?.id;
  const persistedBackendSessionId = active?.backendSessionId;
  const hasActiveSession = active !== null;
  // Backend-linked session (real API) — null when unlinked.
  const [backendSessionId, setBackendSessionId] = useState<string | null>(
    active?.backendSessionId ?? null,
  );
  const [backendError, setBackendError] = useState(false);
  const [stopError, setStopError] = useState(false);
  const [linked, setLinked] = useState(false);
  // API-recorded hospital for a restored linked session — the persisted
  // ambulance default can be stale after reinstall/login. Null until reconciled.
  const [restoredHospital, setRestoredHospital] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    void isBackendLinked().then((v) => {
      if (!cancelled) setLinked(v);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  // Reconcile with an in-progress backend session on mount (e.g. app restart).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!(await isBackendLinked())) return;
      try {
        const cur = await backendCurrent();
        if (cancelled) return;
        if (cur.active) {
          setBackendSessionId(cur.session_id);
          // Contract #1 also surfaces the latest ack/override in status.
          const curEvent = driverEventFromCommand(
            "command" in cur ? cur.command : undefined,
            Date.now(),
          );
          if (curEvent && !seenBackendCommandsRef.current.has(curEvent.id)) {
            seenBackendCommandsRef.current.add(curEvent.id);
            if (hasActiveSession)
              dispatch({ type: "sessionEvent", event: curEvent });
          }
          // Use the API-recorded hospital for a restored session so the
          // route destination is not guessed from a stale local default.
          if ("hospital" in cur && cur.hospital)
            setRestoredHospital(cur.hospital as string);
          if (!hasActiveSession) {
            // The backend is authoritative after local storage loss or a
            // fresh device login: recreate the local shell around the live
            // server session instead of leaving the driver on an idle screen.
            dispatch({
              type: "start",
              backendSessionId: cur.session_id,
              now: Date.now(),
            });
          } else if (persistedBackendSessionId !== cur.session_id) {
            dispatch({ type: "linkBackend", sessionId: cur.session_id });
          }
        } else if (cur.release_pending && cur.session_id) {
          // A timeout/deactivation may have ended the database session while
          // MQTT was unavailable. Keep a local emergency shell visible so the
          // driver can retry the idempotent stop and never sees a false
          // "back to normal" state.
          retrackBackendSession(cur.session_id);
          setBackendSessionId(cur.session_id);
          if ("hospital" in cur && cur.hospital)
            setRestoredHospital(cur.hospital as string);
          setBackendError(true);
          setStopError(true);
          if (!hasActiveSession) {
            dispatch({
              type: "start",
              backendSessionId: cur.session_id,
              now: Date.now(),
            });
          } else if (persistedBackendSessionId !== cur.session_id) {
            dispatch({ type: "linkBackend", sessionId: cur.session_id });
          }
        } else if (
          persistedBackendSessionId &&
          (!cur.session_id || cur.session_id === persistedBackendSessionId)
        ) {
          // The server has already ended this session while the app was
          // away. Mirror its terminal status locally so the UI cannot keep
          // presenting an active emergency after reload.
          const terminal =
            cur.status === "TIMED_OUT"
              ? "timed_out"
              : cur.status === "CANCELLED"
                ? "cancelled"
                : "completed";
          dispatch({ type: "stop", now: Date.now(), status: terminal });
          setBackendSessionId(null);
        }
      } catch {
        /* offline — nothing to reconcile yet */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [hasActiveSession, persistedBackendSessionId, dispatch]);
  useEffect(() => {
    if (!activeId) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [activeId]);
  // Stream each new fix to the backend session (geofence/priority runs server-side).
  // Permission is requested for ANY active session (even offline) so the map
  // and distance are live; backend posting additionally needs a session id.
  const [liveFix, setLiveFix] = useState<{ fix: GpsFix; at: number } | null>(
    null,
  );
  const liveFixAt = liveFix?.at ?? 0;
  const [gpsLive, setGpsLive] = useState(false);
  const [gpsMode, setGpsMode] = useState<"live" | "stale">("stale");
  // GPS permission denied (idle or mid-emergency): surfaced with a path to
  // settings / retry — the emergency itself never dead-ends on it.
  const [gpsDenied, setGpsDenied] = useState(false);
  const [idleFix, setIdleFix] = useState<GpsFix | null>(null);
  const [lastKnownFix, setLastKnownFix] = useState<LastKnownFix | null>(null);
  const loadIdleFix = useCallback(async () => {
    const fix = await getCurrentFixOnce();
    setIdleFix(fix);
    if (fix) setLastKnownFix({ ...fix, savedAt: Date.now() });
    setGpsDenied(fix === null && !(await hasGpsPermission()));
    return fix;
  }, []);
  // Idle location load: the Current Location card + route origin should show
  // a real fix before any emergency starts, not "Waiting for GPS" forever.
  useEffect(() => {
    if (active) return;
    let cancelled = false;
    void (async () => {
      const [fix, last] = await Promise.all([
        getCurrentFixOnce(),
        getLastKnownFix(),
      ]);
      if (cancelled) return;
      setIdleFix(fix);
      if (fix) setLastKnownFix({ ...fix, savedAt: Date.now() });
      else if (last) setLastKnownFix(last);
      if (!fix) setGpsDenied(!(await hasGpsPermission()));
    })();
    return () => {
      cancelled = true;
    };
  }, [active]);
  const [bgMode, setBgMode] = useState<string | null>(null);
  const [lastLatencyMs, setLastLatencyMs] = useState<number | null>(null);
  const [queuedCount, setQueuedCount] = useState(0);
  const gpsWatching = !!active;
  useEffect(() => {
    if (!gpsWatching) return;
    let watch: { stop: () => void } | null = null;
    let cancelled = false;
    let staleTimer: ReturnType<typeof setTimeout> | null = null;
    void requestGpsPermission().then((granted) => {
      if (cancelled) return;
      setGpsDenied(!granted);
      if (!granted) return undefined;
      return watchGps((fix) => {
        if (cancelled) return;
        setGpsDenied(false);
        setLiveFix({ fix, at: Date.now() });
        setGpsLive(true);
        setGpsMode("live");
        dispatch({
          type: "liveFix",
          now: Date.now(),
          latitude: fix.latitude,
          longitude: fix.longitude,
          accuracy: fix.accuracy,
          speed: fix.speed,
        });
        if (staleTimer) clearTimeout(staleTimer);
        staleTimer = setTimeout(() => {
          if (!cancelled) {
            setGpsLive(false);
            setGpsMode("stale");
          }
        }, 10000);
      }).then((w) => {
        watch = cancelled ? (w.stop(), null) : w;
      });
    });
    return () => {
      cancelled = true;
      if (staleTimer) clearTimeout(staleTimer);
      setGpsLive(false);
      watch?.stop();
    };
  }, [gpsWatching, dispatch]);
  // Background tracking while a backend session runs (keeps working when the
  // app is backgrounded; foreground watch above covers the live UI).
  useEffect(() => {
    if (!backendSessionId || !activeId) return;
    let cancelled = false;
    void startBackgroundTracking(backendSessionId).then((m) => {
      if (!cancelled) {
        setBgMode(m);
        void outboxLength().then((n) => {
          if (!cancelled) setQueuedCount(n);
        });
      }
    });
    const flush = setInterval(() => {
      void flushOutbox()
        .then((r) => {
          if (!cancelled) setQueuedCount(r.pending);
        })
        .catch(() => undefined);
    }, 60000);
    return () => {
      cancelled = true;
      clearInterval(flush);
      void stopBackgroundTracking();
    };
  }, [backendSessionId, activeId]);
  const liveFresh = gpsLive && liveFix !== null ? liveFix.fix : null;
  // A fix is only usable when fresh AND accurate enough for the backend —
  // worse fixes are rejected server-side with 422 BAD_GPS.
  const gpsUsable =
    liveFresh !== null &&
    (liveFresh.accuracy ?? Infinity) <= MAX_USABLE_ACCURACY_M;
  // Backend truth for the priority card (null = no command seen yet this session).
  const [backendPriority, setBackendPriority] = useState<
    "requested" | "acknowledged" | "override" | "released" | null
  >(null);
  const [stopPending, setStopPending] = useState(false);
  const seenBackendCommandsRef = useRef<Set<string>>(new Set());
  const [serverEnded, setServerEnded] = useState<string | null>(null);
  // Real nearest junction from the backend GPS response; GET /junctions
  // resolves the server-side name for the id.
  const [nearbyJunction, setNearbyJunction] = useState<NearbyJunction | null>(
    null,
  );
  const [junctionNames, setJunctionNames] = useState<Record<string, string>>(
    {},
  );
  const nearest = nearbyJunction
    ? {
        name: junctionNames[nearbyJunction.junction_id] ?? "Junction",
        approach: nearbyJunction.approach,
        distanceM: nearbyJunction.distance_m,
      }
    : null;
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (!(await isBackendLinked())) return;
      try {
        const list = await backendJunctions();
        if (!cancelled) {
          const map: Record<string, string> = {};
          for (const j of list) map[j.id] = j.name;
          setJunctionNames(map);
        }
      } catch {
        /* names stay id-based until the catalog loads */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [linked]);
  useEffect(() => {
    if (!backendSessionId || !active) return;
    // Backend-linked mode posts ONLY real fixes: the server runs its real
    // geofence/priority engine on what we send, so a fabricated fix could
    // trigger signal-priority commands at the wrong junction. Skip posting
    // while GPS is unusable and surface the weak-GPS state in the footer.
    // M22: periodic heartbeat exercises the server heartbeat contract
    // (session liveness without fabricating GPS freshness), including
    // while GPS is unusable. Fire-and-forget: the GPS-post path surfaces
    // terminal session states and connection errors to the footer.
    const hbNow = Date.now();
    if (hbNow - lastHeartbeatAtRef.current >= 30000) {
      lastHeartbeatAtRef.current = hbNow;
      void backendHeartbeat(backendSessionId).catch(() => {});
    }
    if (!gpsUsable || liveFresh === null) return;
    // Throttle: GPS fires ~every 3s; skip if the previous POST is still
    // in-flight or finished <2.5s ago (prevents overlapping/out-of-order fixes
    // on slow networks).
    const now = Date.now();
    if (gpsPostInFlightRef.current) return;
    if (now - lastGpsPostAtRef.current < 2500) return;
    gpsPostInFlightRef.current = true;
    lastGpsPostAtRef.current = now;
    let cancelled = false;
    const t0 = Date.now();
    void backendGps(backendSessionId, {
      latitude: liveFresh.latitude,
      longitude: liveFresh.longitude,
      accuracy: liveFresh.accuracy,
      speed: liveFresh.speed,
      heading: liveFresh.heading,
      timestamp: liveFresh.timestamp,
    })
      .then((res) => {
        if (cancelled) return;
        setBackendError(false);
        setLastLatencyMs(Date.now() - t0);
        setNearbyJunction(res.nearby?.[0] ?? null);
        const t = res.command?.type ?? "";
        // Contract #1: ACK_CONFIRMED (ack:<id>) / OVERRIDE_HOLD
        // (override:<id>) surface here; dedupe by event id below +
        // in the reducer. An ack is never narrated as a physical green.
        const mapped = driverEventFromCommand(res.command, Date.now());
        if (
          !res.duplicate &&
          res.should_publish !== false &&
          mapped &&
          res.command &&
          !seenBackendCommandsRef.current.has(res.command.id)
        ) {
          seenBackendCommandsRef.current.add(res.command.id);
          // The events sheet shows the backend's real command stream.
          dispatch({ type: "sessionEvent", event: mapped });
        }
        if (t === "PRIORITY_REQUEST" || t === "REISSUE") {
          setBackendPriority("requested");
        } else if (t === "ACK_CONFIRMED") {
          setBackendPriority("acknowledged");
        } else if (t === "OVERRIDE_HOLD") {
          setBackendPriority("override");
        } else if (t === "RELEASE_PRIORITY" || t === "FORCE_RELEASE") {
          setBackendPriority("released");
        }
        if (TERMINAL_BACKEND_STATUSES.has(res.status)) {
          // The server session died (inactivity timeout / admin action).
          // End the local session and tell the driver instead of posting
          // into 409s forever while the UI claims "Emergency Active".
          setBackendSessionId(null);
          setBackendPriority(null);
          const terminal =
            res.status === "TIMED_OUT"
              ? "timed_out"
              : res.status === "CANCELLED"
                ? "cancelled"
                : "completed";
          dispatch({ type: "stop", now: Date.now(), status: terminal });
          setServerEnded(res.status);
          setDialog("ended");
        }
      })
      .catch(() => {
        if (!cancelled) setBackendError(true);
      })
      .finally(() => {
        gpsPostInFlightRef.current = false;
      });
    return () => {
      cancelled = true;
      gpsPostInFlightRef.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [backendSessionId, liveFixAt, gpsUsable]);
  // Opportunistic SSE (contract #7): live ack/override events arrive here
  // between GPS posts; polling above stays the guaranteed fallback and
  // both paths dedupe by event id (seen set + reducer).
  useEffect(() => {
    if (!backendSessionId || !active) return;
    const unsubscribe = subscribeEmergencyEvents(backendSessionId, (event) => {
      if (seenBackendCommandsRef.current.has(event.id)) return;
      seenBackendCommandsRef.current.add(event.id);
      dispatch({ type: "sessionEvent", event });
      if (event.kind === "requested") setBackendPriority("requested");
      else if (event.kind === "acknowledged")
        setBackendPriority("acknowledged");
      else if (event.kind === "override_hold") setBackendPriority("override");
      else if (event.kind === "released") setBackendPriority("released");
    });
    return unsubscribe;
  }, [backendSessionId, active, dispatch]);
  // When a backend session is feeding, the priority card shows backend truth —
  // the command stream from the GPS response, never a local guess.
  const backendDriving = !!backendSessionId && !!active;
  const priority = backendDriving
    ? backendPriority === "acknowledged"
      ? "Acknowledged by junction"
      : backendPriority === "override"
        ? "Held by officer"
        : backendPriority === "requested"
          ? "Signal Priority Sent"
          : backendPriority === "released"
            ? "Priority Released"
            : "No priority requested"
    : active?.priority === "acknowledged"
      ? "Acknowledged by junction"
      : active?.priority === "requested"
        ? "Signal Priority Sent"
        : active?.priority === "released"
          ? "Priority Released"
          : "Ready for Emergency";
  const priorityDetail = !active
    ? "No priority requested"
    : priority === "Acknowledged by junction"
      ? "The junction device received your request. Signal timing is controlled by the junction."
      : priority === "Held by officer"
        ? "An officer is holding priority at the junction. Watch Emergency Events for updates."
        : priority === "Signal Priority Sent"
          ? "Waiting for the junction to acknowledge your request."
          : priority === "Priority Released"
            ? "Priority has been released."
            : "Priority is requested automatically as you approach a junction.";
  const startingRef = useRef(false);
  const gpsPostInFlightRef = useRef(false);
  const lastGpsPostAtRef = useRef(0);
  const lastHeartbeatAtRef = useRef(0);
  // Hospital picker (GET /hospitals, free-text fallback) + destination coords.
  const [hospitalOptions, setHospitalOptions] = useState<
    {
      id: string;
      name: string;
      latitude?: number | null;
      longitude?: number | null;
    }[]
  >([]);
  const [patientNotes, setPatientNotes] = useState("");
  const [patientSeverity, setPatientSeverity] = useState("stable");
  // SOS notify prompt: offered once per session right after a successful
  // start. Native only — SMS is unavailable on web, and the contacts list
  // lives on the backend so offline/demo sessions never prompt.
  const [notifyContacts, setNotifyContacts] = useState<EmergencyContact[]>([]);
  const notifiedThisSessionRef = useRef(false);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (!(await isBackendLinked())) return;
      try {
        const list = await backendHospitals();
        if (!cancelled) setHospitalOptions(list);
      } catch {
        /* offline — free text stays */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [linked]);
  const effectiveHospitalName =
    restoredHospital ?? active?.hospital ?? state.ambulance.hospital;
  const destination: LatLon | null = (() => {
    // By id first (picker stores hospitalId): an exact-name match is only
    // the free-text fallback when no id was ever picked.
    const byId = state.ambulance.hospitalId
      ? hospitalOptions.find((h) => h.id === state.ambulance.hospitalId)
      : undefined;
    const match =
      byId ?? hospitalOptions.find((h) => h.name === effectiveHospitalName);
    if (
      match &&
      typeof match.latitude === "number" &&
      typeof match.longitude === "number" &&
      Number.isFinite(match.latitude) &&
      Number.isFinite(match.longitude) &&
      !(match.latitude === 0 && match.longitude === 0)
    )
      return { latitude: match.latitude, longitude: match.longitude };
    // No hospital coordinates yet — no route/ETA until one is picked or the
    // backend list loads. Never fall back to fabricated coordinates.
    // Free-text/unlocated destinations keep their name and show unavailable route.
    return null;
  })();
  const origin: LatLon | null = liveFresh
    ? { latitude: liveFresh.latitude, longitude: liveFresh.longitude }
    : idleFix
      ? { latitude: idleFix.latitude, longitude: idleFix.longitude }
      : active
        ? {
            latitude: active.location.latitude,
            longitude: active.location.longitude,
          }
        : lastKnownFix
          ? // Display/centering fallback only — routing below stays live-only.
            {
              latitude: lastKnownFix.latitude,
              longitude: lastKnownFix.longitude,
            }
          : null;
  // Ola route/ETA via driver API — computed once in Home and shared with
  // the card and the route sheet. Uses a fresh usable GPS fix only.
  const routeOrigin: LatLon | null =
    gpsLive && gpsUsable && liveFresh
      ? { latitude: liveFresh.latitude, longitude: liveFresh.longitude }
      : null;
  const [route, setRoute] = useState<RouteResult | null>(null);
  const routeAbortRef = useRef<AbortController | null>(null);
  const routeSeqRef = useRef(0);
  const lastRouteRef = useRef<{
    sessionKey: string;
    destKey: string;
    at: number;
  } | null>(null);
  useEffect(() => {
    // Session end, stale fix, missing destination, or no usable fix clears
    // ETA/route — navigation is still possible without a route.
    if (!active || !destination || !routeOrigin) {
      routeAbortRef.current?.abort();
      routeAbortRef.current = null;
      lastRouteRef.current = null;
      if (route !== null) {
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setRoute(null);
      }
      return;
    }
    const sessionKey = `${active.id}:${active.backendSessionId ?? ""}`;
    const destKey = `${destination.latitude},${destination.longitude}`;
    const nowAt = Date.now();
    const last = lastRouteRef.current;
    if (
      last &&
      last.sessionKey === sessionKey &&
      last.destKey === destKey &&
      nowAt - last.at < 30_000
    ) {
      // Throttled — refresh at most once per 30s in the same session+destination.
      return;
    }
    // New session or effective destination triggers an immediate request.
    routeAbortRef.current?.abort();
    const ctrl = new AbortController();
    routeAbortRef.current = ctrl;
    const seq = ++routeSeqRef.current;
    lastRouteRef.current = { sessionKey, destKey, at: nowAt };
    void fetchRoute(routeOrigin, destination, ctrl.signal)
      .then((r) => {
        if (ctrl.signal.aborted) return;
        if (routeSeqRef.current !== seq) return;
        if (routeAbortRef.current !== ctrl) return;
        // Provider returning no usable route clears ETA/route.
        setRoute(r);
      })
      .catch(() => {
        if (!ctrl.signal.aborted && routeSeqRef.current === seq) setRoute(null);
      });
    return () => {
      if (routeAbortRef.current === ctrl) {
        ctrl.abort();
        routeAbortRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    active?.id,
    active?.backendSessionId,
    destination?.latitude,
    destination?.longitude,
    routeOrigin?.latitude,
    routeOrigin?.longitude,
    liveFixAt,
    gpsLive,
    gpsUsable,
  ]);
  const destinationKey =
    destination != null
      ? `${destination.latitude},${destination.longitude}`
      : null;
  // Estimated route distance/ETA vs traveled GPS distance are labeled
  // separately so the driver never confuses them.
  const estimatedLabel = route
    ? `${formatDistance(route.distanceM)} · ETA ${formatEta(route.durationS)}`
    : active
      ? "— · ETA —"
      : "— · Estimated arrival in —";
  const traveledLabel = active
    ? `${active.distanceKm.toFixed(1)} km traveled`
    : "";
  const openExternalNav = () => {
    const to = destination
      ? `&to=${destination.latitude}%2C${destination.longitude}`
      : "";
    const url = `https://www.openstreetmap.org/directions?from=${origin?.latitude ?? ""}%2C${origin?.longitude ?? ""}${to}`;
    void Linking.openURL(url);
  };
  // Full-screen map overflow: open the current point in OpenStreetMap in
  // the device browser (map expansion itself stays inside the app).
  const openInOsm = () => {
    const p = origin ?? destination;
    if (!p) return;
    void Linking.openURL(
      `https://www.openstreetmap.org/?mlat=${p.latitude}&mlon=${p.longitude}#map=17/${p.latitude}/${p.longitude}`,
    );
  };
  // Offer to notify the saved emergency contacts once per session (never on
  // web — SMS is unavailable there). Fetches lazily; silently skipped when
  // offline/not backend-linked or the saved list is empty.
  const maybeNotifyContacts = () => {
    if (notifiedThisSessionRef.current || Platform.OS === "web") return;
    void (async () => {
      try {
        const contacts = await listContacts();
        if (notifiedThisSessionRef.current || contacts.length === 0) return;
        notifiedThisSessionRef.current = true;
        setNotifyContacts(contacts);
        setDialog("notify");
      } catch {
        /* offline / not backend-linked — nothing to notify */
      }
    })();
  };
  // Prepare an SMS with the live location for the saved contacts. Coords
  // come from a one-shot GPS fix, falling back to the last watched fix and
  // then the session's last known position; the link is included only when
  // real coordinates exist. Never throws — SMS handoff is best-effort.
  const sendNotifySms = async () => {
    const lastKnown = {
      latitude: location.latitude,
      longitude: location.longitude,
    };
    let coords = liveFix?.fix
      ? { latitude: liveFix.fix.latitude, longitude: liveFix.fix.longitude }
      : lastKnown;
    try {
      const pos = await Location.getCurrentPositionAsync({
        accuracy: Location.Accuracy.Balanced,
      });
      coords = {
        latitude: pos.coords.latitude,
        longitude: pos.coords.longitude,
      };
    } catch {
      /* unpermitted/unavailable — keep the last known position */
    }
    const hasFix =
      Number.isFinite(coords.latitude) &&
      Number.isFinite(coords.longitude) &&
      !(coords.latitude === 0 && coords.longitude === 0);
    const url = hasFix
      ? ` Live location: https://www.openstreetmap.org/?mlat=${coords.latitude}&mlon=${coords.longitude}#map=16/${coords.latitude}/${coords.longitude}`
      : "";
    try {
      const available = await SMS.isAvailableAsync().catch(() => false);
      if (!available) {
        setSmsStatus(
          "SMS is not available on this device, so no message was prepared. You can call your contacts from the contacts list instead.",
        );
        return;
      }
      await SMS.sendSMSAsync(
        notifyContacts.map((contact) => contact.phone),
        `Emergency response in progress via SeedGrant.${url}`,
      );
      // expo-sms opens the composer; it cannot tell us whether the driver
      // actually sent. Say exactly that — never claim "sent".
      setSmsStatus(
        "SMS composer opened with your message ready. It is sent only when you press send in your messaging app.",
      );
    } catch {
      setSmsStatus(
        "Couldn't open SMS, so no message was prepared. Your emergency session is unaffected — you can call your contacts instead.",
      );
    }
  };
  const start = () => {
    if (startingRef.current) return; // no double-tap: two backendStarts
    startingRef.current = true;
    seenBackendCommandsRef.current.clear();
    // A fresh session begins: re-arm the once-per-session emergency-contacts
    // notify prompt (it is set when the prompt is shown, never mid-session).
    notifiedThisSessionRef.current = false;
    // Backend-first: the local record only mirrors what the backend confirms
    // so the UI never shows "Emergency Active" with no priority. Offline
    // starts require explicit confirmation via the offline dialog.
    (async () => {
      const startLocalOnly = () => {
        dispatch({
          type: "start",
          now: Date.now(),
          seed: liveFresh
            ? { latitude: liveFresh.latitude, longitude: liveFresh.longitude }
            : undefined,
        });
        setRestoredHospital(null);
        setBackendError(true);
        setDialog(null);
        maybeNotifyContacts();
      };
      try {
        if (await isBackendLinked()) {
          // Reuse a reconciled in-progress backend session instead of
          // starting a second one server-side (see mount reconcile above).
          if (backendSessionId) {
            dispatch({
              type: "start",
              backendSessionId,
              now: Date.now(),
              seed: liveFresh
                ? {
                    latitude: liveFresh.latitude,
                    longitude: liveFresh.longitude,
                  }
                : undefined,
            });
            // backendSessionId already reconciled — keep restored hospital if set.
            setDialog(null);
            maybeNotifyContacts();
            return;
          }
          try {
            if (hospitalOptions.length === 0) {
              try {
                setHospitalOptions(await backendHospitals());
              } catch {
                /* offline — the server resolves the assigned hospital */
              }
            }
            const amb = await apiMyAmbulance();
            const s = await backendStart(
              amb.id,
              state.ambulance.hospital,
              state.ambulance.hospitalId ?? amb.hospital_id ?? undefined,
            );
            setBackendSessionId(s.session_id);
            setRestoredHospital(
              (s.hospital ?? state.ambulance.hospital) as string | null,
            );
            dispatch({
              type: "start",
              backendSessionId: s.session_id,
              now: Date.now(),
              seed: liveFresh
                ? {
                    latitude: liveFresh.latitude,
                    longitude: liveFresh.longitude,
                  }
                : undefined,
            });
            setDialog(null);
            maybeNotifyContacts();
          } catch (startError) {
            // 409 conflict (the server already has an active session for
            // this driver) or a transient failure: reconcile instead of
            // deadlocking on a stale/absent session id.
            try {
              const cur = await backendCurrent();
              if (cur.active && cur.session_id) {
                setBackendSessionId(cur.session_id);
                if (cur.hospital) setRestoredHospital(cur.hospital as string);
                dispatch({
                  type: "start",
                  backendSessionId: cur.session_id,
                  now: Date.now(),
                  seed: liveFresh
                    ? {
                        latitude: liveFresh.latitude,
                        longitude: liveFresh.longitude,
                      }
                    : undefined,
                });
                setDialog(null);
                maybeNotifyContacts();
              } else {
                // No backend session — do NOT start a local-only emergency
                // silently, and never fake an "Emergency Ended" dialog.
                // Surface the failure so the driver retries.
                setBackendSessionId(null);
                setBackendError(true);
                setStartError(
                  startError instanceof Error
                    ? startError.message
                    : "The control center could not start this emergency.",
                );
                setDialog("startFailed");
              }
            } catch (currentError) {
              const isNetworkFailure = (error: unknown) =>
                typeof error === "object" &&
                error !== null &&
                "code" in error &&
                (error as { code?: unknown }).code === "NETWORK_ERROR";
              if (
                isNetworkFailure(startError) ||
                isNetworkFailure(currentError)
              ) {
                // A signed-in driver may keep a local route alive while the
                // control center is unreachable. No backend session exists,
                // so this cannot create untracked server-side priority.
                setBackendSessionId(null);
                startLocalOnly();
              } else {
                setBackendSessionId(null);
                setBackendError(true);
                setStartError(
                  startError instanceof Error
                    ? startError.message
                    : "The control center could not start this emergency.",
                );
                setDialog("startFailed");
              }
            }
          }
        } else {
          // Fully offline build: local-only tracking has no backend priority.
          startLocalOnly();
        }
      } finally {
        startingRef.current = false;
      }
    })();
  };
  const endConfirmed = async (via: "stop" | "cancel") => {
    if (stopPending) return;
    setStopPending(true);
    setStopError(false);
    try {
      if (backendSessionId) {
        const sid = backendSessionId;
        const result =
          via === "cancel"
            ? await backendCancel(sid, { falseAlarm: true })
            : await backendStop(sid);
        if (result.release_pending) {
          // The session is terminal in the database, but the junction may
          // still be holding priority. Keep the local emergency visible and
          // ask the driver to retry instead of claiming the road is normal.
          retrackBackendSession(sid);
          setBackendError(true);
          setStopError(true);
          return;
        }
        setBackendSessionId(null);
        setBackendPriority(null);
      }
      // Session end clears ETA/route and any restored hospital override —
      // the next trip will resolve from the ambulance default again.
      setRestoredHospital(null);
      dispatch({ type: "stop", now: Date.now() });
      setServerEnded(null);
      setDialog(null);
    } catch {
      if (backendSessionId) retrackBackendSession(backendSessionId);
      setBackendError(true);
      setStopError(true);
    } finally {
      setStopPending(false);
    }
  };
  const stop = () => void endConfirmed("stop");
  // If the app unmounts mid-session (logout tears down the tabs, or the root
  // layout is disposed), end the backend session so it cannot outlive the
  // app. No-op when stop()/logout() already ended it.
  const backendSessionIdRef = useRef(backendSessionId);
  useEffect(() => {
    backendSessionIdRef.current = backendSessionId;
  }, [backendSessionId]);
  useEffect(
    () => () => {
      if (backendSessionIdRef.current) void stopActiveBackendSession();
    },
    [],
  );
  const narrow = width < 350 || fontScale > 1.2;
  return (
    <Page>
      <Header title="Hi, Driver" subtitle="Emergency traffic priority system">
        <View>
          <IconButton
            icon="bell-outline"
            label="Emergency events"
            onPress={() => setDialog("events")}
          />
          {active && (
            <View
              style={{
                position: "absolute",
                top: 8,
                right: 10,
                width: 9,
                height: 9,
                borderRadius: 5,
                backgroundColor: c.red,
              }}
            />
          )}
        </View>
        <Avatar onPress={() => router.navigate("/profile")} />
      </Header>
      <View style={s.hero}>
        <Image source={images.login} style={s.heroCity} resizeMode="cover" />
        <View style={s.sideNote}>
          <Txt style={s.noteText}>
            When a patient{"\n"}is in the ambulance,{"\n"}tap to get traffic
            {"\n"}priority
          </Txt>
          <Icon name="arrow-right-bottom" color="#3C5D87" size={28} />
        </View>
        <View style={s.rightNote}>
          <Heartbeat width={70} />
          <Txt
            muted
            style={{ textAlign: "center", fontSize: 11, lineHeight: 16 }}
          >
            Faster roads{"\n"}for a safer{"\n"}tomorrow
          </Txt>
        </View>
        <View style={[s.halo, active && { backgroundColor: "#FCE8ED" }]}>
          <View style={s.innerHalo}>
            <Pressable
              testID="emergency-control"
              accessibilityRole="button"
              accessibilityLabel={active ? "Stop Emergency" : "START EMERGENCY"}
              onPress={() =>
                active
                  ? state.settings.confirmEmergency
                    ? setDialog("stop")
                    : stop()
                  : state.settings.confirmEmergency
                    ? setDialog("start")
                    : start()
              }
              style={({ pressed }) => ({ opacity: pressed ? 0.8 : 1 })}
            >
              <LinearGradient
                colors={
                  active ? ["#FF5360", "#CD1F2C"] : ["#FF6063", "#E4232D"]
                }
                style={s.emergency}
              >
                <AmbulanceMark size={61} white />
                <Txt style={s.emergencyText}>
                  {active ? "EMERGENCY\nACTIVE" : "START\nEMERGENCY"}
                </Txt>
                <Txt style={{ color: "white", fontSize: 12 }}>
                  {active ? "Tap to stop" : "Tap to start"}
                </Txt>
              </LinearGradient>
            </Pressable>
          </View>
        </View>
        {active && (
          <View style={{ alignSelf: "center", marginTop: 7 }}>
            <Badge
              label={`Emergency Active · ${duration(active.startedAt, now)}`}
              tone="red"
            />
          </View>
        )}
      </View>
      <View style={s.grid}>
        <StatusCard
          narrow={narrow}
          icon="map-marker"
          label="Current Location"
          value={
            active
              ? location.area
              : idleFix
                ? "Live GPS fix"
                : lastKnownFix
                  ? "Last known location"
                  : gpsDenied
                    ? "Location is off"
                    : "Waiting for GPS"
          }
          detail={
            !active && idleFix
              ? `±${Math.round(idleFix.accuracy ?? 0)}m accuracy`
              : !active && lastKnownFix
                ? `${lastKnownFix.latitude.toFixed(4)}, ${lastKnownFix.longitude.toFixed(4)} · ${formatFixAge(lastKnownFix.savedAt, now)}`
                : location.road ||
                  (liveFresh?.accuracy != null
                    ? `±${Math.round(liveFresh.accuracy)}m accuracy`
                    : gpsDenied
                      ? "Turn on location to show your position"
                      : "Waiting for a fix")
          }
          onPress={() => setDialog("route")}
        />
        <StatusCard
          narrow={narrow}
          icon="traffic-light"
          label="Nearest Junction"
          value={nearest ? nearest.name : location.junction.name || "—"}
          detail={
            nearest
              ? `${Math.round(nearest.distanceM)}m · approach ${nearest.approach}`
              : "Shows when the backend reports one"
          }
          onPress={() => setDialog("route")}
        />
        <StatusCard
          narrow={narrow}
          icon="broadcast"
          label="Live Tracking"
          value={active ? "Tracking Active" : "Tracking Standby"}
          detail={
            active
              ? "Sharing location with control center"
              : "Starts with your emergency"
          }
          green={!!active}
          onPress={() => setDialog("connection")}
        />
        <StatusCard
          narrow={narrow}
          icon="traffic-light"
          label="Priority Status"
          value={priority}
          detail={priorityDetail}
          green={!!active}
          onPress={() => setDialog("events")}
        />
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Route to Hospital"
        onPress={() => setDialog("route")}
      >
        <Card style={s.routeCard}>
          <View
            style={{ flex: 1.25, gap: 5, paddingLeft: 12, paddingVertical: 15 }}
          >
            <Row>
              <Icon name="map-marker" color={c.red} size={24} />
              <Txt style={{ fontSize: 11, fontWeight: "600" }}>
                Route to Hospital
              </Txt>
            </Row>
            <Txt style={{ fontSize: 13, fontWeight: "700" }}>
              {effectiveHospitalName || "No hospital selected"}
            </Txt>
            <Txt muted style={{ fontSize: 10 }}>
              {active ? `Estimated: ${estimatedLabel}` : "Distance: — | ETA: —"}
            </Txt>
            {active ? (
              <Txt muted style={{ fontSize: 10 }}>
                {traveledLabel} · GPS {gpsMode === "live" ? "LIVE" : "NO FIX"}
              </Txt>
            ) : null}
            {active && (
              <Badge
                label={gpsMode === "live" ? "LIVE GPS" : "NO FIX"}
                tone={gpsMode === "live" ? "green" : "muted"}
              />
            )}
          </View>
          <View style={{ flex: 1, overflow: "hidden" }}>
            <LiveRouteMap
              origin={origin}
              destination={destination}
              route={route?.polyline}
              height={110}
              active={!!active}
              destinationKey={destinationKey}
            />
            <View style={s.mapEta}>
              <Txt
                style={{
                  color: c.green,
                  fontSize: 11,
                  lineHeight: 15,
                  fontWeight: "700",
                  textAlign: "center",
                }}
              >
                ETA{"\n"}
                {route ? formatEta(route.durationS) : active ? "—" : "—"}
              </Txt>
            </View>
          </View>
        </Card>
      </Pressable>
      <SectionTitle
        action={
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="See all quick actions"
            onPress={() => router.navigate("/history")}
          >
            <Txt style={{ color: c.blue, fontSize: 14, fontWeight: "600" }}>
              See All
            </Txt>
          </Pressable>
        }
      >
        Quick Actions
      </SectionTitle>
      <Row style={{ alignItems: "stretch", gap: 8 }}>
        {(
          [
            {
              title: "Patient Info",
              note: "View / Update",
              icon: "account-plus",
              bg: "#FFF0F2",
              color: c.red,
              onPress: () => setDialog("patient"),
            },
            {
              title: "Navigation",
              note: "Open Maps",
              icon: "navigation",
              bg: c.blueLight,
              color: c.blue,
              onPress: () => (origin ? openExternalNav() : setDialog("route")),
            },
            {
              title: "Trip History",
              note: "Past Trips",
              icon: "history",
              bg: c.greenLight,
              color: c.green,
              onPress: () => router.navigate("/history"),
            },
            {
              title: "Emergency Logs",
              note: "View Records",
              icon: "file-document",
              bg: c.purpleLight,
              color: c.purple,
              onPress: () => setDialog("events"),
            },
          ] as const
        ).map((item) => (
          <Pressable
            key={item.title}
            onPress={item.onPress}
            accessibilityRole="button"
            style={[s.quick, { backgroundColor: item.bg }]}
          >
            <Icon name={item.icon} size={30} color={item.color} />
            <Txt
              style={{
                fontWeight: "600",
                fontSize: 11,
                textAlign: "center",
                lineHeight: 16,
              }}
            >
              {item.title}
            </Txt>
            <Txt muted style={{ fontSize: 10, textAlign: "center" }}>
              {item.note}
            </Txt>
          </Pressable>
        ))}
      </Row>
      <Row style={{ justifyContent: "center" }}>
        <Icon name="shield-check-outline" size={13} color={c.muted} />
        <Txt muted style={{ fontSize: 10 }}>
          {!linked
            ? "Backend not linked — location stays on this device"
            : gpsDenied
              ? "Location is off — tap Current Location for help turning it on"
              : backendDriving && !gpsUsable
                ? "Backend linked · Weak GPS — waiting for a usable fix"
                : backendDriving && backendError
                  ? "Backend linked · Live GPS · connection issues, retrying"
                  : backendDriving
                    ? "Backend linked · Live GPS"
                    : "Backend linked"}
        </Txt>
      </Row>
      <Sheet
        visible={!!dialog && dialog !== "mapFull"}
        title={
          dialog === "route"
            ? "Route to Hospital"
            : dialog === "events"
              ? "Emergency Events"
              : dialog === "connection"
                ? "Control Center Connection"
                : dialog === "start"
                  ? "Start Emergency?"
                  : dialog === "startFailed"
                    ? "Couldn't Start Emergency"
                    : dialog === "ended"
                      ? "Emergency Ended"
                      : dialog === "patient"
                        ? "Patient Handoff"
                        : dialog === "hospital"
                          ? "Destination Hospital"
                          : dialog === "notify"
                            ? "Notify Emergency Contacts?"
                            : "Stop Emergency?"
        }
        onClose={() => setDialog(null)}
      >
        {dialog === "route" && (
          <>
            <LiveRouteMap
              origin={origin}
              destination={destination}
              route={route?.polyline}
              height={230}
              active={!!active}
              destinationKey={destinationKey}
            />
            <Txt style={{ fontSize: 19, fontWeight: "700" }}>
              {effectiveHospitalName || "No hospital selected"}
            </Txt>
            <Txt muted>
              {active
                ? route
                  ? `Estimated ${formatDistance(route.distanceM)} · ETA ${formatEta(route.durationS)} · ${active.distanceKm.toFixed(1)} km traveled`
                  : `Estimated — · ETA — · ${active.distanceKm.toFixed(1)} km traveled`
                : "— · Estimated arrival in —"}
            </Txt>
            {active && !route ? (
              <Txt muted style={{ fontSize: 11 }}>
                {destination
                  ? "Route unavailable — GPS and emergency controls remain usable."
                  : "Destination not located — choose a hospital for routing."}
              </Txt>
            ) : null}
            <Card>
              <Txt>
                {liveFix || active
                  ? `${location.area} · ${location.road}`
                  : lastKnownFix
                    ? "Last known location"
                    : "Location unknown"}
              </Txt>
              {liveFix ? (
                <Txt muted>
                  {location.latitude.toFixed(4)},{" "}
                  {location.longitude.toFixed(4)}
                  {liveFresh?.accuracy != null
                    ? ` · ±${Math.round(liveFresh.accuracy)}m`
                    : ""}
                  {liveFresh?.speed != null
                    ? ` · ${liveFresh.speed.toFixed(1)} m/s`
                    : ""}
                  {` · ${Math.round((now - liveFix.at) / 1000)}s ago`}
                </Txt>
              ) : lastKnownFix ? (
                <Txt muted>
                  {lastKnownFix.latitude.toFixed(4)},{" "}
                  {lastKnownFix.longitude.toFixed(4)}
                  {lastKnownFix.accuracy != null
                    ? ` · ±${Math.round(lastKnownFix.accuracy)}m`
                    : ""}
                  {` · last known ${formatFixAge(lastKnownFix.savedAt, now)}`}
                </Txt>
              ) : (
                <Txt muted>No location recorded yet</Txt>
              )}
              <Txt style={{ marginTop: 10 }}>
                Next:{" "}
                {nearest
                  ? `${nearest.name} · approach ${nearest.approach} · ${Math.round(nearest.distanceM)}m`
                  : location.junction.name || "waiting for backend data"}
              </Txt>
            </Card>
            {gpsDenied && (
              <Card>
                <Txt style={{ fontWeight: "600" }}>
                  Location is off — your emergency controls still work, but live
                  tracking and priority need GPS.
                </Txt>
                <Button
                  title="Turn on Location"
                  tone="quiet"
                  icon="map-marker"
                  onPress={() => void Linking.openSettings()}
                />
                <Button
                  title="Retry"
                  tone="quiet"
                  icon="refresh"
                  onPress={() => void loadIdleFix()}
                />
              </Card>
            )}
            <Txt muted>
              {gpsMode === "live"
                ? "Live GPS + Ola route. No data is fabricated."
                : liveFix || lastKnownFix
                  ? "Showing last known location."
                  : "Waiting for GPS — no location recorded yet."}
            </Txt>
            <Button
              title="Open Full Screen"
              tone="quiet"
              onPress={() => setDialog("mapFull")}
            />
            <Button
              title="Change Hospital"
              tone="quiet"
              onPress={() => setDialog("hospital")}
            />
          </>
        )}
        {dialog === "events" &&
          (active ? (
            <>
              <Badge label="Emergency Active" tone="red" />
              <EventTimeline events={active.events} expanded />
            </>
          ) : (
            <>
              <Txt muted>
                Start an emergency to see live priority events here.
              </Txt>
              <Button
                title="View History"
                tone="quiet"
                onPress={() => {
                  setDialog(null);
                  router.navigate("/history");
                }}
              />
            </>
          ))}
        {dialog === "connection" && (
          <>
            <Badge
              label={
                backendDriving
                  ? `Connected · ${gpsMode === "live" ? "LIVE" : "NO FIX"}${bgMode === "started" ? " + BG" : ""}`
                  : active
                    ? "Not linked · Local only"
                    : "Ready"
              }
            />
            <Txt>{state.ambulance.controlCenter}</Txt>
            <Txt muted>
              {backendDriving
                ? `Session ${backendSessionId} · ${gpsMode === "live" ? `accuracy ±${Math.round(liveFresh?.accuracy ?? 0)}m` : "waiting for fix"}${lastLatencyMs != null ? ` · ${lastLatencyMs}ms` : ""}${queuedCount > 0 ? ` · ${queuedCount} queued` : ""}${backendError ? " · retrying" : ""}`
                : active
                  ? "Backend not linked — fixes stay on this device and no priority is requested."
                  : "Live tracking starts when you activate an emergency."}
            </Txt>
            <Txt muted>
              {bgMode === "started"
                ? "Background tracking active — fixes keep posting when the app is backgrounded."
                : "Foreground fixes every ~2-3s. Background tracking starts when permitted."}
            </Txt>
          </>
        )}
        {(dialog === "start" || dialog === "stop") && (
          <>
            <Txt>
              {dialog === "start"
                ? "Begin live tracking and request traffic signal priority for your route."
                : stopError
                  ? "The backend did not confirm release. Keep this screen open and retry Stop Emergency."
                  : "End this emergency, release priority, and save the session to History."}
            </Txt>
            <Button
              title={dialog === "start" ? "Start Emergency" : "Stop Emergency"}
              tone="red"
              loading={dialog === "stop" && stopPending}
              onPress={dialog === "start" ? start : stop}
            />
            {dialog === "stop" && backendSessionId ? (
              <Button
                title="False Alarm — Cancel Emergency"
                tone="quiet"
                loading={stopPending}
                onPress={() => void endConfirmed("cancel")}
              />
            ) : null}
            <Button
              title="Cancel"
              tone="quiet"
              onPress={() => setDialog(null)}
              icon="close"
            />
          </>
        )}
        {dialog === "startFailed" && (
          <>
            <Badge label="Not started" tone="red" />
            <Txt>
              The control center did not start this emergency
              {startError ? `: ${startError}` : "."} Nothing is being tracked
              and no priority was requested. Check your connection — or that
              your ambulance has an assigned driver — then try again.
            </Txt>
            <Button
              title="Try Again"
              tone="red"
              onPress={() => {
                setDialog(null);
                start();
              }}
            />
            <Button
              title="Close"
              tone="quiet"
              onPress={() => setDialog(null)}
            />
          </>
        )}
        {dialog === "ended" && (
          <>
            <Badge label={`Session ${serverEnded ?? "ENDED"}`} tone="red" />
            <Txt>
              The control center reports this emergency as {serverEnded}. The
              session was ended on this device and saved to History.
            </Txt>
            <Button title="Close" tone="red" onPress={() => setDialog(null)} />
          </>
        )}
        {dialog === "hospital" && (
          <>
            {hospitalOptions.length === 0 ? (
              <Txt muted>
                Hospital list unavailable right now. Your current destination
                stays selected: {effectiveHospitalName || "none"}
              </Txt>
            ) : (
              <HospitalPicker
                hospitals={hospitalOptions}
                selectedId={state.ambulance.hospitalId}
                onPick={(h) => {
                  // Pick by id: routing/ETA resolve from this registry
                  // row, not from re-matching the name text later.
                  dispatch({
                    type: "ambulance",
                    patch: { hospital: h.name, hospitalId: h.id },
                  });
                  void apiUpdateProfile({
                    hospital_id: h.id,
                    hospital: h.name,
                  }).catch(() => undefined);
                  setDialog("route");
                }}
              />
            )}
          </>
        )}
        {dialog === "patient" && (
          <>
            <Txt muted>
              Handoff notes are posted to the active backend session (best
              effort) and never block the emergency.
            </Txt>
            <Field
              label="Patient notes"
              value={patientNotes}
              onChangeText={setPatientNotes}
              placeholder="Age, condition, vitals…"
            />
            <Field
              label="Severity"
              value={patientSeverity}
              onChangeText={(v) => {
                const next = v.trim().toLowerCase();
                if (["stable", "urgent", "critical", ""].includes(next))
                  setPatientSeverity(next || "stable");
              }}
              placeholder="stable / urgent / critical"
            />
            <Button
              title={
                patientStatus.kind === "sending"
                  ? "Sending…"
                  : backendSessionId
                    ? "Send Handoff"
                    : "No Active Backend Session"
              }
              tone="red"
              disabled={patientStatus.kind === "sending"}
              onPress={() => {
                if (!backendSessionId) {
                  setPatientStatus({
                    kind: "error",
                    msg: "There is no active backend session to send this handoff to. Your notes stay on this screen — reconnect and send again.",
                  });
                  return;
                }
                setPatientStatus({ kind: "sending", msg: "" });
                void backendPatient(backendSessionId, {
                  notes: patientNotes,
                  severity: patientSeverity,
                })
                  .then(() => {
                    setPatientStatus({
                      kind: "sent",
                      msg: `Handoff sent to the control center (severity: ${patientSeverity || "not set"}).`,
                    });
                  })
                  .catch((e: unknown) => {
                    setPatientStatus({
                      kind: "error",
                      msg: `Handoff not sent: ${e instanceof Error ? e.message : "the control center could not be reached"}. Your notes are kept here — fix the connection and send again. The emergency continues either way.`,
                    });
                  });
              }}
            />
            {patientStatus.msg ? (
              <Txt
                accessibilityRole="alert"
                style={{
                  color: patientStatus.kind === "error" ? c.red : c.green,
                  fontWeight: "600",
                }}
              >
                {patientStatus.msg}
              </Txt>
            ) : null}
            <Button
              title="Close"
              tone="quiet"
              onPress={() => setDialog(null)}
            />
          </>
        )}
        {dialog === "notify" && (
          <>
            <Txt>Notify your emergency contacts about this response?</Txt>
            <Txt style={{ fontWeight: "600" }}>
              {notifyContacts.map((contact) => contact.name).join(", ")}
            </Txt>
            <Txt muted>
              An SMS with your live location will be prepared for each contact —
              you confirm sending in your messaging app.
            </Txt>
            {smsStatus ? (
              <Txt accessibilityRole="alert" style={{ fontWeight: "600" }}>
                {smsStatus}
              </Txt>
            ) : null}
            <Button
              title="Send SMS"
              tone="red"
              icon="message-text"
              onPress={() => void sendNotifySms()}
            />
            <Button
              title={smsStatus ? "Done" : "Not now"}
              tone="quiet"
              icon="close"
              onPress={() => {
                setSmsStatus("");
                setDialog(null);
              }}
            />
          </>
        )}
      </Sheet>
      <Modal
        visible={dialog === "mapFull"}
        animationType="slide"
        onRequestClose={() => setDialog(null)}
      >
        <SafeAreaView style={{ flex: 1, backgroundColor: "#FFFFFF" }}>
          <Row
            style={{
              paddingHorizontal: 8,
              paddingVertical: 6,
              alignItems: "center",
            }}
          >
            <IconButton
              icon="close"
              label="Close full-screen map"
              onPress={() => setDialog(null)}
            />
            <Txt
              style={{
                flex: 1,
                fontSize: 16,
                fontWeight: "700",
                textAlign: "center",
              }}
            >
              Route to Hospital
            </Txt>
            <IconButton
              icon="open-in-new"
              label="Open in OpenStreetMap"
              onPress={openInOsm}
            />
          </Row>
          <LiveRouteMap
            origin={origin}
            destination={destination}
            route={route?.polyline}
            height={Math.max(320, windowHeight - 120)}
            active={!!active}
            destinationKey={destinationKey}
          />
          <View style={{ paddingHorizontal: 16, paddingVertical: 12, gap: 4 }}>
            <Txt style={{ fontSize: 17, fontWeight: "700" }}>
              {effectiveHospitalName || "No hospital selected"}
            </Txt>
            <Txt muted>
              {active && route
                ? `Estimated ${formatDistance(route.distanceM)} · ETA ${formatEta(route.durationS)}`
                : active
                  ? "Route unavailable — GPS and emergency controls remain usable."
                  : "Start an emergency to see the live route and ETA."}
            </Txt>
          </View>
        </SafeAreaView>
      </Modal>
    </Page>
  );
}
const s = StyleSheet.create({
  hero: {
    minHeight: 195,
    marginHorizontal: -16,
    marginTop: -5,
    paddingBottom: 14,
    alignItems: "center",
  },
  heroCity: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    width: "100%",
    height: 130,
    opacity: 0.19,
  },
  halo: {
    width: 205,
    height: 205,
    borderRadius: 110,
    backgroundColor: "#FFEEEEB0",
    alignItems: "center",
    justifyContent: "center",
  },
  innerHalo: {
    width: 178,
    height: 178,
    borderRadius: 95,
    backgroundColor: "#FFB8BCCC",
    alignItems: "center",
    justifyContent: "center",
  },
  emergency: {
    height: 156,
    width: 156,
    borderRadius: 85,
    borderWidth: 3,
    borderColor: "#FF8C90",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    shadowColor: "#EF2C3B",
    shadowOpacity: 0.28,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 4 },
    elevation: 7,
  },
  emergencyText: {
    fontSize: 18,
    fontWeight: "700",
    lineHeight: 21,
    color: "white",
    textAlign: "center",
  },
  sideNote: {
    position: "absolute",
    left: 16,
    top: 50,
    maxWidth: "24%",
    alignItems: "flex-end",
  },
  noteText: {
    fontSize: 10,
    lineHeight: 15,
    fontStyle: "italic",
    color: "#34547C",
    transform: [{ rotate: "-6deg" }],
  },
  rightNote: {
    position: "absolute",
    right: 8,
    top: 44,
    maxWidth: "22%",
    alignItems: "center",
  },
  grid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 10,
    justifyContent: "space-between",
  },
  status: {
    flexDirection: "row",
    alignItems: "center",
    padding: 11,
    gap: 8,
    height: 112,
  },
  routeCard: { padding: 0, overflow: "hidden", flexDirection: "row", gap: 4 },
  mapEta: {
    position: "absolute",
    bottom: 8,
    right: 8,
    backgroundColor: "#E3FAF0",
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderRadius: 7,
    alignItems: "center",
  },
  quick: {
    flex: 1,
    paddingVertical: 16,
    paddingHorizontal: 5,
    borderRadius: 13,
    alignItems: "center",
    gap: 5,
  },
});
