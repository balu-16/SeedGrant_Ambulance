"""Main-loop wiring tests (M1/M16/M31/M33 Pi side) with fakes only.

No camera, detector weights, GPIO, broker or network: detector/sources/
cloud/actuator are fakes injected through the same factories main() uses.
These tests prove wiring (inference runs, decide() is called, telemetry +
detections + heartbeat are sent, ack happens after acting, the yaml block
for JUNCTION_ID is selected) — they do NOT prove any hardware ran.
"""
import sys
from pathlib import Path

import pytest

PI = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PI / "src"))
sys.path.insert(0, str(PI / "config"))

import main as pi_main  # noqa: E402
from cloud import Command  # noqa: E402
from controller import AdaptiveController  # noqa: E402
from detector_api import make_detection  # noqa: E402
from settings import Settings  # noqa: E402
from worker import InferenceWorker  # noqa: E402


def _det(raw_id=1, conf=0.9):
    return make_detection(10, 20, 100, 200, conf, raw_id)


class FakeDetector:
    backend_name = "fake"
    model_path = "fake.onnx"
    imgsz = 640
    conf = 0.25
    class_names = ["x"] * 14

    def __init__(self):
        self.infer_calls = 0
        self.closed = False

    def infer(self, frame):
        self.infer_calls += 1
        return list(frame)  # frame carries the fake detections

    def close(self):
        self.closed = True


class FakeSource:
    def __init__(self, frame):
        self.frame = frame
        self.closed = False
        self.reads = 0

    def read(self):
        self.reads += 1
        return True, self.frame

    def is_opened(self):
        return True

    def close(self):
        self.closed = True


class FakeCloud:
    def __init__(self, commands=(), ack_results=(), events=None):
        self._commands = list(commands)
        self._ack_results = list(ack_results)
        self.events = events if events is not None else []
        self.telemetry = []
        self.detections = []
        self.heartbeats = []
        self.ack_calls = []
        self.started = False
        self.stopped = False

    def start_mqtt(self):
        self.started = True

    def start_poll_fallback(self):
        pass

    def stop(self):
        self.stopped = True

    def drain(self):
        out, self._commands = self._commands, []
        return out

    def ack(self, cmd):
        self.ack_calls.append(cmd)
        self.events.append(("ack", cmd.id))
        if self._ack_results:
            return self._ack_results.pop(0)
        return True

    def send_telemetry(self, payload):
        self.telemetry.append(payload)
        return True

    def send_detections(self, detections):
        self.detections.append(list(detections))
        return True

    def send_heartbeat(self, payload=None):
        self.heartbeats.append(payload)
        return True


class FakeActuator:
    name = "fake-gpio"

    def __init__(self):
        self.decisions = []

    def apply(self, decision):
        self.decisions.append({**decision})
        return True


def _settings(**kw):
    base = dict(junction_id="TEST-J", device_api_key="k",
                telemetry_interval_s=0.0, heartbeat_interval_s=0.0)
    base.update(kw)
    return Settings(**base)


def _cmd(ctype, approach="north", attempt=2, cid="cmd-1"):
    return Command({"id": cid, "type": ctype, "approach": approach,
                    "attempt": attempt, "correlation_id": "corr",
                    "expires_at": ""})


def _noop_sleep(_s):
    return None


# --------------------------------------------------------------------------
# run_loop wiring
# --------------------------------------------------------------------------

def test_cycle_inference_decide_telemetry_and_ack_after_act():
    events: list = []
    detector = FakeDetector()
    sources = {
        # north: one car + one Bicycle (vehicle_class None -> ignored)
        "north": FakeSource([_det(1), _det(12)]),
        # east: two buses -> density 5.0 beats north's 1.0 ...
        "east": FakeSource([_det(7), _det(7)]),
    }
    on_result_calls: list = []
    worker = InferenceWorker(detector, sources,
                             on_result=lambda a, r: on_result_calls.append(a))
    ctl = AdaptiveController()
    orig_hold = ctl.hold_green

    def _hold(approach):
        events.append(("hold", approach))
        orig_hold(approach)

    ctl.hold_green = _hold
    cloud = FakeCloud(commands=[_cmd("PRIORITY_REQUEST", "north")], events=events)
    actuator = FakeActuator()

    code = pi_main.run_loop(worker, ctl, cloud, _settings(),
                            actuator=actuator, max_cycles=1,
                            sleep_fn=_noop_sleep, clock=lambda: 0.0)

    assert code == 0
    # inference ran once per camera; on_result fired per approach
    assert detector.infer_calls == 2
    assert on_result_calls == ["north", "east"]
    # act BEFORE ack
    assert events[0] == ("hold", "north")
    assert events[1] == ("ack", "cmd-1")
    # emergency hold takes precedence in decide() despite east density
    assert len(cloud.telemetry) == 1
    payload = cloud.telemetry[0]
    assert payload["junction_id"] == "TEST-J"
    assert payload["decision"]["mode"] == "PRIORITY"
    assert payload["decision"]["phase"] == "north"
    assert payload["per_approach"]["east"]["density"] == 5.0
    assert payload["per_approach"]["north"]["counts"] == {"car": 1}
    # detections: valid classes only, DetectionIn fields + annotations
    vehicles = [d["vehicle_class"] for d in payload["detections"]]
    assert sorted(vehicles) == ["bus", "bus", "car"]
    car = next(d for d in payload["detections"] if d["vehicle_class"] == "car")
    assert set(car) >= {"session_id", "junction_id", "vehicle_class",
                        "class_name", "confidence", "bbox", "approach",
                        "track_id"}
    assert car["confidence"] == 0.9 and car["approach"] == "north"
    assert car["bbox"] == {"x1": 10.0, "y1": 20.0, "x2": 100.0, "y2": 200.0}
    assert payload["ignored_detections"] == 1  # the Bicycle
    # detections endpoint rows: exact DetectionIn fields, no extras
    assert len(cloud.detections) == 1 and len(cloud.detections[0]) == 3
    row = cloud.detections[0][0]
    assert set(row) == {"session_id", "junction_id", "vehicle_class",
                        "class_name", "confidence", "bbox"}
    # heartbeat carries decision/state; actuator honesty flag flows through
    assert cloud.heartbeats[0]["decision_mode"] == "PRIORITY"
    assert cloud.heartbeats[0]["signal"] == {"gpio_applied": True,
                                             "backend": "fake-gpio"}
    assert payload["signal"]["gpio_applied"] is True
    assert actuator.decisions[0]["mode"] == "PRIORITY"


def test_release_priority_releases_override_then_acks():
    events: list = []
    worker = InferenceWorker(FakeDetector(),
                             {"north": FakeSource([_det(1)])})
    ctl = AdaptiveController()
    ctl.hold_green("north")
    orig_release = ctl.release_override

    def _release():
        events.append(("release",))
        orig_release()

    ctl.release_override = _release
    cloud = FakeCloud(commands=[_cmd("RELEASE_PRIORITY", "north")],
                      events=events)
    code = pi_main.run_loop(worker, ctl, cloud, _settings(),
                            actuator=FakeActuator(), max_cycles=1,
                            sleep_fn=_noop_sleep, clock=lambda: 0.0)
    assert code == 0
    assert events == [("release",), ("ack", "cmd-1")]
    assert cloud.telemetry[0]["decision"]["mode"] == "ADAPTIVE"


def test_force_release_is_dead_branch_not_acted_not_acked():
    """Server never publishes FORCE_RELEASE (it translates the officer
    override into a RELEASE_PRIORITY command), so the Pi must not treat it
    as a hold — or ack it as acted-on — if it ever shows up (M31)."""
    worker = InferenceWorker(FakeDetector(),
                             {"north": FakeSource([_det(1)])})
    ctl = AdaptiveController()
    ctl.hold_green("south")  # pre-existing override must survive untouched
    cloud = FakeCloud(commands=[_cmd("FORCE_RELEASE", "north")])
    code = pi_main.run_loop(worker, ctl, cloud, _settings(),
                            actuator=FakeActuator(), max_cycles=1,
                            sleep_fn=_noop_sleep, clock=lambda: 0.0)
    assert code == 0
    assert cloud.ack_calls == []
    assert cloud.telemetry[0]["decision"]["phase"] == "south"
    assert cloud.telemetry[0]["decision"]["mode"] == "PRIORITY"


def test_ack_failure_is_retried_next_cycle():
    worker = InferenceWorker(FakeDetector(),
                             {"north": FakeSource([_det(1)])})
    ctl = AdaptiveController()
    cloud = FakeCloud(commands=[_cmd("PRIORITY_REQUEST")],
                      ack_results=[False, True])
    code = pi_main.run_loop(worker, ctl, cloud, _settings(),
                            actuator=FakeActuator(), max_cycles=2,
                            sleep_fn=_noop_sleep, clock=lambda: 0.0)
    assert code == 0
    assert len(cloud.ack_calls) == 2  # failed ack retried, then succeeded


def test_local_only_run_continues_and_exits_degraded():
    detector = FakeDetector()
    worker = InferenceWorker(detector, {"north": FakeSource([_det(1)])})
    code = pi_main.run_loop(worker, AdaptiveController(), None, _settings(),
                            actuator=FakeActuator(), max_cycles=2,
                            sleep_fn=_noop_sleep, clock=lambda: 0.0)
    assert code == pi_main.EXIT_DEGRADED == 3
    assert detector.infer_calls == 2  # local control kept running


def test_telemetry_and_heartbeat_intervals_gate_sends():
    worker = InferenceWorker(FakeDetector(),
                             {"north": FakeSource([_det(1)])})
    cloud = FakeCloud(commands=[])
    times = iter([0.0, 5.0, 10.0, 15.0])
    settings = _settings(telemetry_interval_s=10.0, heartbeat_interval_s=10.0)
    code = pi_main.run_loop(worker, AdaptiveController(), cloud, settings,
                            actuator=FakeActuator(), max_cycles=4,
                            sleep_fn=_noop_sleep, clock=lambda: next(times))
    assert code == 0
    assert len(cloud.telemetry) == 2  # t=0 and t=10
    assert len(cloud.heartbeats) == 2


def test_default_actuator_reports_not_applied_honestly():
    worker = InferenceWorker(FakeDetector(),
                             {"north": FakeSource([_det(1)])})
    cloud = FakeCloud(commands=[])
    code = pi_main.run_loop(worker, AdaptiveController(), cloud, _settings(),
                            max_cycles=1, sleep_fn=_noop_sleep,
                            clock=lambda: 0.0)  # no actuator injected
    assert code == 0  # no-GPIO is reported in-band, not a degraded exit
    assert cloud.telemetry[0]["signal"] == {"gpio_applied": False,
                                            "backend": "none"}


# --------------------------------------------------------------------------
# junctions.yaml selection + camera sources
# --------------------------------------------------------------------------

YAML = """
junctions:
  BENZ-CIRCLE:
    cameras:
      - id: north
        video_index: 0
        roi: []
        counting_line: []
      - id: east
        video_index: 2
        roi: []
        counting_line: []
  OTHER-J:
    cameras:
      - id: west
        video_index: 5
        roi: []
        counting_line: []
controller:
  min_green_s: 10
  max_green_s: 60
  yellow_s: 4
  smoothing_window_s: 5
"""


def test_yaml_block_selected_by_junction_id(tmp_path):
    p = tmp_path / "junctions.yaml"
    p.write_text(YAML)
    block = pi_main.load_junction_config(p, "BENZ-CIRCLE")
    assert [c["id"] for c in block["cameras"]] == ["north", "east"]
    assert block["controller"]["yellow_s"] == 4
    with pytest.raises(pi_main.JunctionConfigError):
        pi_main.load_junction_config(p, "NOPE")


def test_create_camera_sources_uses_block_and_names_failures(tmp_path):
    p = tmp_path / "junctions.yaml"
    p.write_text(YAML)
    block = pi_main.load_junction_config(p, "BENZ-CIRCLE")
    seen: list = []

    def factory(video_index, cam_cfg):
        seen.append((video_index, cam_cfg["id"]))
        if cam_cfg["id"] == "east":
            raise pi_main.SourceOpenError("no such device")
        return FakeSource([_det(1)])

    sources, errors = pi_main.create_camera_sources(block, factory=factory)
    assert seen == [(0, "north"), (2, "east")]  # only BENZ-CIRCLE block
    assert sorted(sources) == ["north"]
    assert len(errors) == 1 and "east" in errors[0]


class _FakeCapture:
    def __init__(self, opened):
        self._opened = opened
        self.released = False

    def isOpened(self):
        return self._opened

    def read(self):
        return True, "frame"

    def release(self):
        self.released = True


def test_cv2_source_with_injected_capture():
    src = pi_main.Cv2CameraSource(3, capture=_FakeCapture(True))
    src.open()
    assert src.read() == (True, "frame")
    src.close()
    bad = pi_main.Cv2CameraSource(9, capture=_FakeCapture(False))
    with pytest.raises(pi_main.SourceOpenError):
        bad.open()


# --------------------------------------------------------------------------
# main() integration through injected factories
# --------------------------------------------------------------------------

def _write_yaml(tmp_path):
    p = tmp_path / "junctions.yaml"
    p.write_text(YAML)
    return p


def test_main_healthy_run_exit0_and_yaml_controller_params(tmp_path):
    detector = FakeDetector()
    cloud = FakeCloud(commands=[])
    made_sources: list = []

    def source_factory(video_index, cam_cfg):
        made_sources.append((video_index, cam_cfg["id"]))
        return FakeSource([_det(1)])

    settings = _settings(junction_id="BENZ-CIRCLE",
                         junctions_config=str(_write_yaml(tmp_path)))
    code = pi_main.main(settings,
                        detector_factory=lambda s: detector,
                        source_factory=source_factory,
                        cloud_factory=lambda s: cloud,
                        actuator=FakeActuator(), max_cycles=2,
                        sleep_fn=_noop_sleep, clock=lambda: 0.0)
    assert code == 0
    assert made_sources == [(0, "north"), (2, "east")]
    assert detector.infer_calls == 4  # 2 cameras x 2 cycles
    assert len(cloud.telemetry) == 2
    assert cloud.telemetry[0]["decision"]["yellow_s"] == 4  # from yaml
    assert cloud.started and cloud.stopped
    assert detector.closed


def test_main_missing_api_key_local_only_exit3(tmp_path):
    detector = FakeDetector()

    def cloud_factory(_s):  # pragma: no cover - must never be called
        raise AssertionError("cloud must not be constructed without identity")

    settings = _settings(junction_id="BENZ-CIRCLE", device_api_key="",
                         junctions_config=str(_write_yaml(tmp_path)))
    code = pi_main.main(settings,
                        detector_factory=lambda s: detector,
                        source_factory=lambda vi, cfg: FakeSource([_det(1)]),
                        cloud_factory=cloud_factory,
                        actuator=FakeActuator(), max_cycles=1,
                        sleep_fn=_noop_sleep, clock=lambda: 0.0)
    assert code == 3
    assert detector.infer_calls == 2  # local inference/control still ran


def test_main_missing_junction_id_exit2(tmp_path):
    called: list = []
    settings = _settings(junction_id="",
                         junctions_config=str(_write_yaml(tmp_path)))
    code = pi_main.main(settings,
                        detector_factory=lambda s: FakeDetector(),
                        source_factory=lambda vi, cfg: called.append(vi),
                        cloud_factory=lambda s: FakeCloud(),
                        max_cycles=1, sleep_fn=_noop_sleep,
                        clock=lambda: 0.0)
    assert code == 2
    assert called == []  # fail-closed before any camera work


def test_main_all_cameras_fail_exit2(tmp_path):
    def source_factory(_vi, _cfg):
        raise pi_main.SourceOpenError("cannot open")

    settings = _settings(junction_id="BENZ-CIRCLE",
                         junctions_config=str(_write_yaml(tmp_path)))
    code = pi_main.main(settings,
                        detector_factory=lambda s: FakeDetector(),
                        source_factory=source_factory,
                        cloud_factory=lambda s: FakeCloud(),
                        max_cycles=1, sleep_fn=_noop_sleep,
                        clock=lambda: 0.0)
    assert code == 2


def test_main_partial_camera_failure_exit3(tmp_path):
    detector = FakeDetector()

    def source_factory(_vi, cfg):
        if cfg["id"] == "east":
            raise pi_main.SourceOpenError("busy")
        return FakeSource([_det(1)])

    settings = _settings(junction_id="BENZ-CIRCLE",
                         junctions_config=str(_write_yaml(tmp_path)))
    code = pi_main.main(settings,
                        detector_factory=lambda s: detector,
                        source_factory=source_factory,
                        cloud_factory=lambda s: FakeCloud(),
                        actuator=FakeActuator(), max_cycles=1,
                        sleep_fn=_noop_sleep, clock=lambda: 0.0)
    assert code == 3
    assert detector.infer_calls == 1  # north only
