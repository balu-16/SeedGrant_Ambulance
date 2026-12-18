"""Pi entrypoint: detector + cameras + controller + cloud, wired in one loop.

Startup order (fail-fast, never silently healthy):
  1. Load the selected detector ONCE (DetectorConfigError -> exit 2).
  2. Select this junction's block from config/junctions.yaml by JUNCTION_ID
     (missing junction/block -> exit 2; a Pi with no junction cannot honestly
     pick cameras).
  3. Build one camera source per configured camera through an injectable
     factory (default: cv2.VideoCapture). No camera opens -> exit 2.
     Some open -> degraded run, exit 3 on shutdown.
  4. Cloud identity (DEVICE_API_KEY) unset -> LOCAL-ONLY degraded run:
     inference + controller still run, nothing is uploaded, exit 3 on
     shutdown (never exit 0 as if healthy — see M33). The systemd unit uses
     Restart=on-failure with start limits, so exit 3 shows up as a
     failed/degraded service in journalctl instead of a clean success.

Per cycle (run_loop):
  drain commands -> act on each -> ack AFTER acting (failed acks are logged
  and retried next cycle; server re-ack is idempotent) -> one inference pass
  over all camera sources (tracking + counting inside InferenceWorker) ->
  controller.decide(scores) (an emergency hold_green override takes
  precedence inside decide()) -> actuator -> telemetry + detections +
  heartbeat at their configured intervals.

Command types actually published by the server are only PRIORITY_REQUEST
and RELEASE_PRIORITY (EmergencyCommand.command_type). The officer
FORCE_RELEASE override is translated server-side into a RELEASE_PRIORITY
command before publishing, so a FORCE_RELEASE-typed command never arrives
at the Pi — the old branch handling it (as a hold!) was dead and wrong.

Exit codes: 0 healthy shutdown, 2 fatal config/hardware, 3 degraded
shutdown (missing cloud identity and/or some cameras failed to open).

Hardware note: this module never pretends hardware ran. Camera sources and
the signal actuator are injectable factories; unit tests substitute fakes.
On a host without cameras/GPIO the startup checks above fail honestly.
"""
from __future__ import annotations

import sys
import time
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "config"))

from settings import PI_ROOT, load_settings, log_active_config  # noqa: E402

from detector_api import DetectorConfigError, create_detector  # noqa: E402

EXIT_OK = 0
EXIT_FATAL = 2
EXIT_DEGRADED = 3

ACK_MAX_RETRIES = 10


class JunctionConfigError(RuntimeError):
    pass


class SourceOpenError(RuntimeError):
    pass


def _iso_now() -> str:
    return datetime.now(timezone.utc).isoformat()


# --------------------------------------------------------------------------
# Junction config (config/junctions.yaml, block selected by JUNCTION_ID)
# --------------------------------------------------------------------------

def load_junction_config(path, junction_id: str) -> dict:
    """Load junctions.yaml and select the block for ``junction_id``.

    Returns {"cameras": [...], "controller": {...}}. The controller block is
    the top-level one unless the junction block overrides it. Raises
    JunctionConfigError on any missing/invalid piece (fail-closed).
    """
    p = Path(path)
    if not p.is_absolute():
        p = PI_ROOT / p
    if not p.is_file():
        raise JunctionConfigError(f"junctions config not found: '{p}'")
    try:
        import yaml
    except ImportError as e:  # pragma: no cover - pyyaml is a Pi requirement
        raise JunctionConfigError(
            "pyyaml is required to load junctions.yaml "
            "(pip install -r requirements-pi.txt)") from e
    try:
        doc = yaml.safe_load(p.read_text()) or {}
    except Exception as e:
        raise JunctionConfigError(f"junctions config '{p}' is not valid YAML: {e}") from e
    junctions = doc.get("junctions") or {}
    if junction_id not in junctions:
        raise JunctionConfigError(
            f"JUNCTION_ID '{junction_id}' has no block in '{p}' "
            f"(known: {sorted(junctions)})")
    block = junctions[junction_id] or {}
    cameras = block.get("cameras") or []
    if not cameras:
        raise JunctionConfigError(
            f"junction '{junction_id}' in '{p}' configures no cameras")
    seen: set[str] = set()
    for cam in cameras:
        cam_id = str(cam.get("id", "")).strip()
        if not cam_id:
            raise JunctionConfigError(
                f"junction '{junction_id}' has a camera without an id")
        if cam_id in seen:
            raise JunctionConfigError(
                f"junction '{junction_id}' has duplicate camera id '{cam_id}'")
        seen.add(cam_id)
        try:
            int(cam["video_index"])
        except (KeyError, TypeError, ValueError) as e:
            raise JunctionConfigError(
                f"camera '{cam_id}' at junction '{junction_id}' has no valid "
                f"video_index") from e
    controller = dict(doc.get("controller") or {})
    controller.update(block.get("controller") or {})
    return {"cameras": cameras, "controller": controller}


# --------------------------------------------------------------------------
# Camera sources (injectable factory; cv2 only in the default factory)
# --------------------------------------------------------------------------

class Cv2CameraSource:
    """One /dev/videoN capture. ``capture`` is injectable for tests."""

    def __init__(self, video_index: int, capture=None):
        self.video_index = int(video_index)
        self._capture = capture

    def open(self) -> None:
        if self._capture is None:
            import cv2

            self._capture = cv2.VideoCapture(self.video_index)
        opened = (self._capture.isOpened() if hasattr(self._capture, "isOpened")
                  else self._capture.is_opened())
        if not opened:
            raise SourceOpenError(
                f"camera /dev/video{self.video_index} did not open")

    def read(self):
        if self._capture is None:
            return False, None
        return self._capture.read()

    def close(self) -> None:
        if self._capture is not None and hasattr(self._capture, "release"):
            self._capture.release()


def default_source_factory(video_index: int, cam_cfg: dict) -> Cv2CameraSource:
    src = Cv2CameraSource(video_index)
    src.open()
    return src


def create_camera_sources(block: dict, factory=None) -> tuple[dict, list[str]]:
    """Build approach -> source from the junction block's camera list.

    ``factory(video_index, cam_cfg) -> source`` is injectable so tests can
    fake frames. Returns (sources, errors): cameras whose factory raised or
    that report not-opened are excluded and named in errors — never silently
    dropped.
    """
    factory = factory or default_source_factory
    sources: dict[str, object] = {}
    errors: list[str] = []
    for cam in block["cameras"]:
        approach = str(cam["id"])
        try:
            src = factory(int(cam["video_index"]), cam)
            is_opened = getattr(src, "is_opened", None)
            if callable(is_opened) and not is_opened():
                raise SourceOpenError(
                    f"camera '{approach}' (/dev/video{cam['video_index']}) "
                    f"did not open")
            sources[approach] = src
        except Exception as e:
            errors.append(f"camera '{approach}': {e}")
    return sources, errors


# --------------------------------------------------------------------------
# Signal actuator (injectable; honest when no GPIO backend exists)
# --------------------------------------------------------------------------

class LoggingActuator:
    """Log-only actuator: logs the decision and reports applied=False.

    The real GPIO backend lives in gpio_actuator.py (created by main()
    via create_actuator when pins/library are present); this class remains
    the run_loop default for injected/test setups. Telemetry/heartbeat
    carry the applied flag verbatim — a dashboard must never be told a
    physical signal ran when it did not."""

    name = "none"

    def apply(self, decision: dict) -> bool:
        print(f"[pi] signal decision phase={decision.get('phase')} "
              f"mode={decision.get('mode')} green_s={decision.get('green_s')} "
              f"(no GPIO backend configured; not applied to hardware)",
              flush=True)
        return False


# --------------------------------------------------------------------------
# Commands: act first, ack after acting (contract #2)
# --------------------------------------------------------------------------

def apply_command(ctl, cmd) -> bool:
    """Act on one command. Returns True if the command was acted on.

    Only two types are ever published by the server (see module docstring).
    Unknown types (including the never-published FORCE_RELEASE) are logged
    and NOT acked — acking would tell the server we acted when we did not.
    """
    if cmd.type == "PRIORITY_REQUEST":
        ctl.hold_green(cmd.approach)
        return True
    if cmd.type == "RELEASE_PRIORITY":
        ctl.release_override()
        return True
    print(f"[pi] WARNING: ignoring unsupported command type '{cmd.type}' "
          f"approach={cmd.approach} (not acking)", flush=True)
    return False


# --------------------------------------------------------------------------
# Telemetry payload (M9) — documented contract, mirrors the server schemas
# (inspected read-only in server/app/schemas/common.py + api/v1/devices.py):
#   POST /api/v1/devices/telemetry  TelemetryIn {junction_id, payload: dict}
#     — cloud.send_telemetry adds junction_id; the dict built here is payload.
#   POST /api/v1/vision/detections  list[DetectionIn] {session_id,
#     junction_id, vehicle_class, class_name, confidence, bbox{x1,y1,x2,y2}}
#     — entries in "detections" below use exactly those fields plus
#     approach/track_id annotations; detections with vehicle_class=None
#     (Bicycle/Other) are excluded because DetectionIn requires a valid
#     project vehicle_class, and are counted in "ignored_detections".
# --------------------------------------------------------------------------

def build_telemetry_payload(results: dict, decision: dict, *,
                            junction_id: str, gpio_applied: bool,
                            actuator_name: str, degraded: list[str],
                            at: str | None = None) -> dict:
    detections: list[dict] = []
    per_approach: dict = {}
    ignored = 0
    for approach, r in results.items():
        per_approach[approach] = {
            "counts": dict(r.get("counts") or {}),
            "density": float(r.get("density") or 0.0),
            "tracks": len(r.get("tracks") or []),
            "latency_s": float(r.get("latency_s") or 0.0),
        }
        # Tracks align 1:1 with detections (tracker appends one track per
        # detection, in order) — zip so confidence comes from the Detection.
        raw_dets = r.get("detections") or []
        tracks = r.get("tracks") or []
        for idx, t in enumerate(tracks):
            if not getattr(t, "vehicle_class", None):
                ignored += 1
                continue
            conf = 0.0
            if idx < len(raw_dets):
                conf = float(getattr(raw_dets[idx], "confidence", 0.0) or 0.0)
            detections.append({
                "session_id": None,
                "junction_id": junction_id,
                "vehicle_class": t.vehicle_class,
                "class_name": t.class_name,
                "confidence": conf,
                "bbox": {"x1": float(t.x1), "y1": float(t.y1),
                         "x2": float(t.x2), "y2": float(t.y2)},
                "approach": approach,
                "track_id": int(t.track_id),
            })
    return {
        "at": at or _iso_now(),
        "junction_id": junction_id,
        "detections": detections,
        "ignored_detections": ignored,
        "per_approach": per_approach,
        "decision": dict(decision),
        "signal": {"gpio_applied": bool(gpio_applied),
                   "backend": actuator_name},
        "heartbeat": {
            "junction_id": junction_id,
            "cameras": sorted(results.keys()),
            "decision_mode": decision.get("mode"),
            "degraded": list(degraded),
        },
        "degraded": list(degraded),
    }


def detection_payloads(results: dict, junction_id: str) -> list[dict]:
    """DetectionIn-shaped rows for POST /vision/detections (exact fields)."""
    out: list[dict] = []
    for r in results.values():
        for d in (r.get("detections") or []):
            if getattr(d, "vehicle_class", None):
                out.append(d.to_backend_payload(junction_id=junction_id))
    return out


# --------------------------------------------------------------------------
# Main loop
# --------------------------------------------------------------------------

def _settings_get(settings, name, default):
    return getattr(settings, name, default)


def run_loop(worker, ctl, cloud, settings, *, actuator=None,
             max_cycles: int | None = None, sleep_fn=time.sleep,
             clock=time.monotonic) -> int:
    """Run inference/control/upload cycles. Returns EXIT_OK or EXIT_DEGRADED.

    ``cloud`` may be None (local-only degraded mode). Cycle pacing and the
    telemetry/heartbeat intervals come from settings; ``clock``/``sleep_fn``
    are injectable for deterministic tests.
    """
    actuator = actuator or LoggingActuator()
    junction_id = _settings_get(settings, "junction_id", "") or ""
    telemetry_interval = float(_settings_get(settings, "telemetry_interval_s", 3.0))
    heartbeat_interval = float(_settings_get(settings, "heartbeat_interval_s", 30.0))
    cycle_interval = float(_settings_get(settings, "cycle_interval_s", 0.5))

    degraded: list[str] = []
    if cloud is None:
        degraded.append("cloud_identity_missing")

    # Commands acted on but not yet acked: key -> [cmd, tries]. Retried at
    # the top of every cycle; dropped (loudly logged) after ACK_MAX_RETRIES.
    pending_acks: dict[str, list] = {}
    last_telemetry_at = None
    last_heartbeat_at = None
    cycle = 0

    def _ack(cmd) -> None:
        key = cmd.dedupe_key() if hasattr(cmd, "dedupe_key") else str(getattr(cmd, "id", cmd))
        if cloud.ack(cmd):
            pending_acks.pop(key, None)
        else:
            # ack() already logged the failure; queue an explicit retry so
            # the failure is never silently dropped (M33).
            entry = pending_acks.setdefault(key, [cmd, 0])
            entry[1] += 1
            if entry[1] > ACK_MAX_RETRIES:
                print(f"[pi] WARNING: giving up ack for {key} after "
                      f"{ACK_MAX_RETRIES} retries (command will expire "
                      f"server-side)", flush=True)
                pending_acks.pop(key, None)
            else:
                print(f"[pi] ack for {key} will be retried "
                      f"(attempt {entry[1]}/{ACK_MAX_RETRIES})", flush=True)

    try:
        while max_cycles is None or cycle < max_cycles:
            now = clock()

            # 1. Drain commands: act first, ack after acting. Retry any
            #    previously failed acks first (idempotent server-side).
            if cloud is not None:
                for _key, entry in list(pending_acks.items()):
                    _ack(entry[0])
                for cmd in cloud.drain():
                    print(f"[pi] command {cmd.type} approach={cmd.approach}",
                          flush=True)
                    if apply_command(ctl, cmd):
                        _ack(cmd)

            # 2. Perception: one round-robin inference pass (tracking +
            #    counting happen inside InferenceWorker.loop_once).
            results = worker.loop_once()

            # 3. Control: emergency hold takes precedence inside decide().
            scores = {a: float(r.get("density") or 0.0)
                      for a, r in results.items()}
            decision = ctl.decide(scores)
            gpio_applied = bool(actuator.apply(decision))

            # 4. Upload: detections (vision schema) + telemetry + heartbeat.
            if cloud is not None:
                mqtt_ok = getattr(cloud, "_mqtt_ok", None)
                mqtt_connected = bool(mqtt_ok.is_set()) if mqtt_ok is not None else None
                if last_telemetry_at is None or now - last_telemetry_at >= telemetry_interval:
                    payload = build_telemetry_payload(
                        results, decision, junction_id=junction_id,
                        gpio_applied=gpio_applied,
                        actuator_name=getattr(actuator, "name", "unknown"),
                        degraded=degraded)
                    cloud.send_telemetry(payload)
                    dets = detection_payloads(results, junction_id)
                    if dets:
                        cloud.send_detections(dets)
                    last_telemetry_at = now
                if last_heartbeat_at is None or now - last_heartbeat_at >= heartbeat_interval:
                    cloud.send_heartbeat({
                        "at": _iso_now(),
                        "junction_id": junction_id,
                        "decision": dict(decision),
                        "decision_mode": decision.get("mode"),
                        "signal": {"gpio_applied": gpio_applied,
                                   "backend": getattr(actuator, "name", "unknown")},
                        "cameras": sorted(results.keys()),
                        "mqtt_connected": mqtt_connected,
                        "degraded": list(degraded),
                    })
                    last_heartbeat_at = now

            cycle += 1
            if max_cycles is not None and cycle >= max_cycles:
                break
            sleep_fn(cycle_interval)
    except KeyboardInterrupt:
        print("[pi] interrupted", flush=True)

    if degraded:
        print(f"[pi] DEGRADED shutdown reasons={degraded} "
              f"(exit {EXIT_DEGRADED})", flush=True)
        return EXIT_DEGRADED
    return EXIT_OK


def main(settings=None, *, detector_factory=None, source_factory=None,
         cloud_factory=None, actuator=None, max_cycles: int | None = None,
         sleep_fn=time.sleep, clock=time.monotonic) -> int:
    """Wire everything and run. All factories are injectable for tests."""
    settings = settings or load_settings()
    log_active_config(settings)
    detector_factory = detector_factory or create_detector

    try:
        detector = detector_factory(settings)
    except DetectorConfigError as e:
        print(f"[pi] FATAL: {e}", flush=True)
        return EXIT_FATAL
    print(f"[pi] loaded backend={detector.backend_name} "
          f"model={detector.model_path} imgsz={detector.imgsz} "
          f"conf={detector.conf} classes={len(detector.class_names)}",
          flush=True)

    cloud = None
    sources: dict = {}
    try:
        if not settings.junction_id:
            print("[pi] FATAL DEGRADED: JUNCTION_ID unset — cannot select a "
                  "junction block/cameras from junctions.yaml; refusing to "
                  "run as a healthy service", flush=True)
            return EXIT_FATAL

        try:
            block = load_junction_config(
                _settings_get(settings, "junctions_config",
                              "config/junctions.yaml"),
                _settings_get(settings, "junction_name", "")
                or settings.junction_id)
        except JunctionConfigError as e:
            print(f"[pi] FATAL: {e}", flush=True)
            return EXIT_FATAL

        sources, cam_errors = create_camera_sources(block, factory=source_factory)
        for err in cam_errors:
            print(f"[pi] DEGRADED: {err}", flush=True)
        if not sources:
            print("[pi] FATAL: no camera could be opened "
                  f"({cam_errors}); fail-closed", flush=True)
            return EXIT_FATAL

        from controller import AdaptiveController  # noqa: E402
        from worker import InferenceWorker  # noqa: E402

        cparams = block["controller"]
        ctl = AdaptiveController(
            min_green_s=float(cparams.get("min_green_s", 10)),
            max_green_s=float(cparams.get("max_green_s", 60)),
            yellow_s=float(cparams.get("yellow_s", 4)),
        )

        if actuator is None:
            try:
                from gpio_actuator import create_actuator

                actuator = create_actuator(settings, block)
            except Exception as e:
                print(f"[pi] FATAL: GPIO actuator unavailable: {e}", flush=True)
                return EXIT_FATAL

        if not settings.device_api_key:
            print("[pi] DEGRADED: DEVICE_API_KEY unset — cloud upload "
                  "disabled, local control continues (exit will be "
                  f"{EXIT_DEGRADED}, not a healthy {EXIT_OK})", flush=True)
        else:
            from cloud import CloudClient  # noqa: E402

            cloud = (cloud_factory or CloudClient)(settings)
            cloud.start_mqtt()
            cloud.start_poll_fallback()

        latest: dict = {}

        def _on_result(approach, result):
            latest[approach] = result

        worker = InferenceWorker(detector, sources, on_result=_on_result)
        print(f"[pi] running junction={settings.junction_id} "
              f"cameras={sorted(sources)} "
              f"{'(local-only, degraded)' if cloud is None else '(mqtt primary; http poll fallback)'}",
              flush=True)
        code = run_loop(worker, ctl, cloud, settings, actuator=actuator,
                        max_cycles=max_cycles, sleep_fn=sleep_fn, clock=clock)
        if cam_errors and code == EXIT_OK:
            code = EXIT_DEGRADED
            print(f"[pi] DEGRADED shutdown: partial cameras {cam_errors} "
                  f"(exit {code})", flush=True)
        return code
    finally:
        _cleanup = getattr(actuator, "cleanup", None)
        if callable(_cleanup):
            try:
                _cleanup()
            except Exception:
                pass
        if cloud is not None:
            cloud.stop()
        for src in sources.values():
            close = getattr(src, "close", None)
            if callable(close):
                close()
        close = getattr(detector, "close", None)
        if callable(close):
            close()


if __name__ == "__main__":
    raise SystemExit(main())
