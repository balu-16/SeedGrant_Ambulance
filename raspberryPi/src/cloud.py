"""Cloud link: MQTT subscribe (primary) + HTTP poll/ack/telemetry (truth + fallback).

Backend contract:
- MQTT sub: junction/{JUNCTION_ID}/command (QoS from .env). The Pi presents
  its configured identity on connect: client_id from DEVICE_ID (or
  ``seedgrant-pi-{JUNCTION_ID}``) and username from MQTT_USERNAME (or
  DEVICE_ID/JUNCTION_ID), so the server/broker can validate the
  topic<->device binding instead of trusting a shared credential (M20).
  Password precedence: MQTT_PASSWORD, else DEVICE_API_KEY.
- HTTP: GET /api/v1/commands/pending?junction_id= (fallback poll; server
  returns a command until it is acked, so the Pi dedupes by attempt)
        POST /api/v1/commands/{id}/ack  (acked AFTER acting; body
        {"attempt": n} when the payload carried one, {} legacy; re-ack of an
        already-acked attempt is idempotent server-side)
        POST /api/v1/devices/telemetry {junction_id, payload} — payload
        shape is built/documented in main.build_telemetry_payload (M9)
        POST /api/v1/vision/detections [DetectionIn, ...] (max 200/call)
        POST /api/v1/devices/heartbeat {payload}
All device calls carry X-Device-Api-Key. Offline -> failures are logged and
reported (ack/telemetry/detections return False); controller keeps running
locally (never latch priority without valid command).

Dedupe (M16/M33): an attempt key is remembered in a BOUNDED ordered map
(settings.dedupe_max_size, oldest evicted). A key is only treated as done
once its ack succeeded; until then a repeated delivery (poll repeat or MQTT
redelivery) is delivered again so the Pi can re-ack idempotently.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import queue
import threading
import urllib.parse
from collections import OrderedDict
from datetime import datetime, timezone


def _iso_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def mqtt_payload_signature(
    device_api_key: str, topic: str, kind: str, payload: dict
) -> str:
    """HMAC-SHA256 signature the server requires on MQTT ingest (M20).

    Key material is ``sha256(device_api_key)`` hex — exactly the server's
    stored ``api_key_hash`` — so the raw key is never sent. Message is
    ``topic|kind|canonical-json(payload sans _sig)`` with sorted keys and
    compact separators; this must match server ``_mqtt_signature`` byte
    for byte. The Pi's own telemetry/heartbeat go over authenticated HTTP,
    so this helper is for MQTT telemetry publishers (e.g. a junction
    controller publishing ``junction/{id}/telemetry`` directly).
    """
    key = hashlib.sha256(device_api_key.encode()).hexdigest()
    body = {k: v for k, v in payload.items() if k != "_sig"}
    msg = f"{topic}|{kind}|".encode() + json.dumps(
        body, sort_keys=True, separators=(",", ":"), default=str
    ).encode()
    return hmac.new(key.encode(), msg, hashlib.sha256).hexdigest()


def sign_mqtt_payload(
    payload: dict, device_api_key: str, topic: str, kind: str
) -> dict:
    """Return a copy of ``payload`` with a valid ``_sig`` field attached."""
    signed = dict(payload)
    signed["_sig"] = mqtt_payload_signature(device_api_key, topic, kind, payload)
    return signed


class Command:
    def __init__(self, raw: dict):
        self.id = str(raw.get("id", ""))
        self.type = str(raw.get("type", raw.get("command_type", "")))
        self.approach = str(raw.get("approach", ""))
        self.correlation_id = str(raw.get("correlation_id", ""))
        self.expires_at = str(raw.get("expires_at", ""))
        # 1-based attempt number (retry_count+1 on the server). Absent on
        # legacy payloads → 1. Remember whether the payload carried it so the
        # ack body stays {} for legacy commands (contract §10).
        self.attempt = int(raw.get("attempt", 1))
        self._attempt_given = "attempt" in raw

    def dedupe_key(self) -> str:
        """Uniquely identifies one delivery ATTEMPT of one command.

        Key = f"{id}:{attempt}" so a re-issued attempt of the same command is
        never treated as an already-seen duplicate. Falls back to the
        correlation id when the payload carries no command id.
        """
        if self.id:
            return f"{self.id}:{self.attempt}"
        return self.correlation_id

    def ack_body(self) -> dict:
        """Ack body: {"attempt": n} when the payload carried an attempt,
        empty {} for legacy commands (server acks the outstanding attempt)."""
        return {"attempt": self.attempt} if self._attempt_given else {}

    def is_expired(self) -> bool:
        if not self.expires_at:
            return False
        try:
            exp = datetime.fromisoformat(self.expires_at)
            if exp.tzinfo is None:
                exp = exp.replace(tzinfo=timezone.utc)
            return exp <= datetime.now(timezone.utc)
        except ValueError:
            return True

    def to_dict(self) -> dict:
        return {"id": self.id, "type": self.type, "approach": self.approach,
                "correlation_id": self.correlation_id, "expires_at": self.expires_at,
                "attempt": self.attempt}


class CloudClient:
    """Synchronous client (runs in its own thread; main loop never blocks)."""

    def __init__(self, settings):
        self.s = settings
        self.inbox: queue.Queue[Command] = queue.Queue()
        # Bounded dedupe map: attempt key -> "pending" | "acked". Ordered by
        # last touch; oldest evicted beyond the cap so memory cannot grow
        # without bound on a long-running Pi (M33). An evicted acked key may
        # be redelivered once — re-acting/re-acking is idempotent.
        self._dedupe_max = max(1, int(getattr(settings, "dedupe_max_size", 512) or 512))
        self._seen: OrderedDict[str, str] = OrderedDict()
        self._stop = threading.Event()
        self._mqtt_thread: threading.Thread | None = None
        # Unset until a CONNACK succeeds; cleared on disconnect / connect fail.
        # Poll fallback runs only while this is unset (MQTT down or unavailable).
        self._mqtt_ok = threading.Event()

    # ---- HTTP helpers (stdlib only -> zero extra deps on Pi) ----
    def _http(self, method: str, path: str, body=None):
        import urllib.request
        url = self.s.backend_url.rstrip("/") + path
        data = json.dumps(body or {}).encode() if body is not None else None
        req = urllib.request.Request(url, data=data, method=method, headers={
            "Content-Type": "application/json",
            "X-Device-Api-Key": self.s.device_api_key,
        })
        with urllib.request.urlopen(req, timeout=10) as r:
            return json.loads(r.read().decode())

    # ---- attempt dedupe (bounded; done only after a successful ack) ----
    def _remember(self, key: str, state: str) -> None:
        if not key:
            return
        self._seen[key] = state
        self._seen.move_to_end(key)
        while len(self._seen) > self._dedupe_max:
            self._seen.popitem(last=False)

    def _is_acked(self, key: str) -> bool:
        return bool(key) and self._seen.get(key) == "acked"

    def _should_deliver(self, cmd: Command) -> bool:
        """True unless this attempt was already acked (or is expired).

        A delivered-but-unacked attempt (ack failed / not yet acked) is
        delivered again on poll repeat or MQTT redelivery so the main loop
        can re-ack idempotently (contract #2), instead of the command
        becoming invisible after a single lost ack (M16).
        """
        if cmd.is_expired():
            return False
        key = cmd.dedupe_key()
        if self._is_acked(key):
            return False
        self._remember(key, "pending")
        return True

    def poll_pending(self) -> list[Command]:
        try:
            q = urllib.parse.urlencode({"junction_id": self.s.junction_id})
            res = self._http("GET", f"/api/v1/commands/pending?{q}", None)
        except Exception as e:
            print(f"[pi] poll failed: {e}", flush=True)
            return []
        out = []
        for raw in (res.get("data") or []):
            c = Command(raw)
            if not self._should_deliver(c):
                continue
            out.append(c)
            self.inbox.put(c)
        return out

    def ack(self, command) -> bool:
        """Acknowledge a command AFTER the main loop has acted on it.

        Returns True only when the server accepted the ack (the attempt is
        then remembered as acked and repeats are deduped). On failure the
        attempt stays "pending": the failure is logged here and the caller
        (main loop) retries — never silently ignored (M33). Re-acking an
        already-acked attempt is idempotent server-side.
        """
        if isinstance(command, Command):
            command_id = command.id
            body = command.ack_body()
            key = command.dedupe_key()
        else:
            command_id = str(command)
            body = {}
            key = ""
        try:
            self._http("POST", f"/api/v1/commands/{command_id}/ack", body)
            print(f"[pi] acked {command_id}"
                  + (f" attempt={body['attempt']}" if "attempt" in body else ""),
                  flush=True)
            self._remember(key, "acked")
            return True
        except Exception as e:
            print(f"[pi] ack FAILED {command_id}: {e} "
                  f"(attempt stays pending; will be retried)", flush=True)
            self._remember(key, "pending")
            return False

    def send_telemetry(self, payload: dict) -> bool:
        """POST /devices/telemetry. Payload shape: main.build_telemetry_payload."""
        try:
            self._http("POST", "/api/v1/devices/telemetry",
                       {"junction_id": self.s.junction_id, "payload": payload})
            return True
        except Exception as e:
            print(f"[pi] telemetry failed: {e}", flush=True)
            return False

    def send_detections(self, detections: list[dict]) -> bool:
        """POST /vision/detections with DetectionIn rows (server caps at 200)."""
        if not detections:
            return True
        rows = list(detections)
        if len(rows) > 200:
            print(f"[pi] detections truncated {len(rows)} -> 200 (server cap)",
                  flush=True)
            rows = rows[:200]
        try:
            self._http("POST", "/api/v1/vision/detections", rows)
            return True
        except Exception as e:
            print(f"[pi] detections failed: {e}", flush=True)
            return False

    def send_heartbeat(self, payload: dict | None = None) -> bool:
        try:
            self._http("POST", "/api/v1/devices/heartbeat",
                       {"payload": payload or {"at": _iso_now()}})
            return True
        except Exception as e:
            print(f"[pi] heartbeat failed: {e}", flush=True)
            return False

    # ---- MQTT primary ----
    @staticmethod
    def _connack_ok(*extra) -> bool:
        """True on CONNACK success. paho v1: (rc,); v2: (reason_code, props)."""
        rc = extra[0] if extra else 0
        if isinstance(rc, bool):
            return rc
        if isinstance(rc, int):
            return rc == 0
        is_failure = getattr(rc, "is_failure", None)
        if is_failure is not None:
            return not bool(is_failure)
        try:
            return int(rc) == 0
        except (TypeError, ValueError):
            return False

    def _on_connect(self, _cli, _u, _flags, *extra) -> None:
        if self._connack_ok(*extra):
            self._mqtt_ok.set()
            print("[pi] mqtt connected; poll fallback idle", flush=True)
        else:
            self._mqtt_ok.clear()
            print(f"[pi] mqtt connect refused rc={extra[0] if extra else '?'}",
                  flush=True)

    def _on_disconnect(self, _cli, _u, *extra) -> None:
        self._mqtt_ok.clear()
        print("[pi] mqtt disconnected; poll fallback resumes", flush=True)

    def _on_message(self, _cli, _u, msg) -> None:
        try:
            raw = json.loads(msg.payload.decode())
            c = Command(raw)
            if not self._should_deliver(c):
                return
            self.inbox.put(c)
            print(f"[pi] mqtt command {c.type} {c.approach} "
                  f"attempt={c.attempt}", flush=True)
        except Exception as e:
            print(f"[pi] bad mqtt msg: {e}", flush=True)

    # ---- MQTT identity (M20): present configured device/junction identity ----
    def mqtt_client_id(self) -> str:
        device_id = str(getattr(self.s, "device_id", "") or "").strip()
        if device_id:
            return device_id
        junction_id = str(getattr(self.s, "junction_id", "") or "").strip()
        return f"seedgrant-pi-{junction_id}" if junction_id else "seedgrant-pi"

    def mqtt_username(self) -> str:
        """MQTT_USERNAME if configured, else DEVICE_ID, else JUNCTION_ID."""
        configured = str(getattr(self.s, "mqtt_username", "") or "").strip()
        if configured:
            return configured
        device_id = str(getattr(self.s, "device_id", "") or "").strip()
        if device_id:
            return device_id
        return str(getattr(self.s, "junction_id", "") or "").strip()

    def mqtt_password(self):
        configured = getattr(self.s, "mqtt_password", "") or ""
        if configured:
            return configured
        return getattr(self.s, "device_api_key", "") or None

    def build_mqtt_client(self, mqtt):
        """Create a paho client carrying this Pi's identity. Pure factory
        (no connect) so tests can assert identity with a fake paho module.
        Compatible with paho-mqtt v1 and v2 Client signatures."""
        client_id = self.mqtt_client_id()
        cli = None
        callback_api = getattr(mqtt, "CallbackAPIVersion", None)
        if callback_api is not None:
            cli = mqtt.Client(callback_api.VERSION2, client_id=client_id)
        else:
            try:
                cli = mqtt.Client(client_id=client_id)
            except TypeError:
                cli = mqtt.Client(client_id)
        username = self.mqtt_username()
        if username:
            cli.username_pw_set(username, self.mqtt_password())
        u = urllib.parse.urlparse(self.s.mqtt_broker_url)
        if u.scheme == "mqtts":
            import ssl

            cli.tls_set(cert_reqs=ssl.CERT_REQUIRED)
        cli.on_connect = self._on_connect
        cli.on_disconnect = self._on_disconnect
        cli.on_message = self._on_message
        return cli

    def mqtt_topic(self) -> str:
        return f"junction/{self.s.junction_id}/command"

    def start_mqtt(self) -> None:
        def _loop():
            try:
                import paho.mqtt.client as mqtt
            except ImportError:
                print("[pi] paho-mqtt missing; MQTT disabled, using HTTP poll",
                      flush=True)
                return
            u = urllib.parse.urlparse(self.s.mqtt_broker_url)
            host, port = u.hostname or "localhost", u.port or 1883
            while not self._stop.is_set():
                try:
                    cli = self.build_mqtt_client(mqtt)
                    topic = self.mqtt_topic()
                    cli.connect(host, port, keepalive=60)
                    cli.subscribe(topic, qos=self.s.mqtt_qos)
                    print(f"[pi] mqtt subscribed {topic}", flush=True)
                    cli.loop_forever(retry_first_connection=False)
                except Exception as e:
                    print(f"[pi] mqtt error: {e}; retry in 5s", flush=True)
                    self._stop.wait(5)
        self._mqtt_thread = threading.Thread(target=_loop, daemon=True)
        self._mqtt_thread.start()

    def start_poll_fallback(self) -> None:
        def _loop():
            while not self._stop.wait(self.s.command_poll_interval_s):
                # MQTT healthy -> skip HTTP poll (MQTT is primary).
                # Unset (down / never connected / paho missing) -> poll.
                if self._mqtt_ok.is_set():
                    continue
                self.poll_pending()
        threading.Thread(target=_loop, daemon=True).start()

    def drain(self) -> list[Command]:
        out = []
        try:
            while True:
                out.append(self.inbox.get_nowait())
        except queue.Empty:
            pass
        return out

    def stop(self) -> None:
        self._stop.set()
