# Raspberry Pi edge controller (`raspberryPi/` in the SeedGrant monorepo)

One folder serves **all junctions** — a Pi selects its junction via `.env`
(`JUNCTION_ID` + `DEVICE_API_KEY`), plus `config/junctions.yaml` for cameras/ROI.

## Detector backend (single-variable switch)

| `.env` | Behavior |
|---|---|
| `DETECTOR_BACKEND=onnx` (default) | `weights/best.onnx` via ONNX Runtime — Pi deployment |
| `DETECTOR_BACKEND=pt` | `weights/best.pt` via Ultralytics — dev/debug fallback |

Switching needs **only** that one variable — no code changes. The selected
model loads **once** at startup; missing/unloadable file exits non-zero
(`DetectorConfigError`), never silently falls back. Startup always logs
`backend + model path + imgsz/conf`.

Both backends share `preprocess.py` (letterbox 640, NCHW float32),
`class_map.py` (14→5), and emit identical `Detection`
`{x1,y1,x2,y2,confidence,detector_id,detector_name,vehicle_class,class_name}`.
Tracking (`tracking.py`), counting (`counting.py`), control (`controller.py`),
and upload (`to_backend_payload()` → `DetectionIn`) are format-blind.

## Setup

```bash
cp .env.example .env   # set JUNCTION_ID, DEVICE_API_KEY, BACKEND_URL, MQTT_*
pip install -r requirements-pi.txt
# weights (laptop step): python scripts/export_onnx.py --weights ../best.pt
# copy best.onnx + best.pt into weights/
python src/main.py
```

## Verify parity

```bash
pytest tests/ -q
python scripts/verify_backends.py --image sample.jpg
```

## Cloud

MQTT `junction/{ID}/command` is primary (sub-second priority); HTTP
`GET /commands/pending` polls every `COMMAND_POLL_INTERVAL_S` as fallback;
ack/telemetry/heartbeat are always HTTP with `X-Device-Api-Key`. Offline →
local adaptive control continues, no priority latch.

The MQTT client presents this Pi's configured identity on connect
(client_id from `DEVICE_ID` or `seedgrant-pi-{JUNCTION_ID}`; username from
`MQTT_USERNAME` or `DEVICE_ID`/`JUNCTION_ID`; password `MQTT_PASSWORD` or
`DEVICE_API_KEY`) so the server/broker can validate the topic↔device
binding.

## Main loop, exit codes, telemetry payload

`src/main.py` wires the whole pipeline each cycle: drain commands → act →
ack **after** acting (failed acks are logged and retried; dedupe is by
attempt and bounded by `DEDUPE_MAX_SIZE`) → inference over the configured
cameras (`InferenceWorker`: tracking + counting) → `controller.decide()`
(emergency `hold_green` takes precedence; published command types are only
`PRIORITY_REQUEST`/`RELEASE_PRIORITY`) → telemetry + detections + heartbeat.

Telemetry payload (POST `/devices/telemetry`, builder:
`main.build_telemetry_payload`):

```json
{
  "at": "<iso8601>", "junction_id": "<id>",
  "detections": [{"session_id": null, "junction_id": "<id>",
                  "vehicle_class": "car", "class_name": "car",
                  "confidence": 0.9, "bbox": {"x1":0,"y1":0,"x2":0,"y2":0},
                  "approach": "north", "track_id": 1}],
  "ignored_detections": 0,
  "per_approach": {"north": {"counts": {"car": 1}, "density": 1.0,
                             "tracks": 1, "latency_s": 0.01}},
  "decision": {"phase": "north", "green_s": 20.0, "mode": "ADAPTIVE",
               "yellow_s": 4},
  "signal": {"gpio_applied": false, "backend": "none"},
  "heartbeat": {"junction_id": "<id>", "cameras": ["north"],
                "decision_mode": "ADAPTIVE", "degraded": []},
  "degraded": []
}
```

Valid detections are also POSTed to `/vision/detections` as exact
`DetectionIn` rows. `signal.gpio_applied` is honest: there is no GPIO
backend in this repo by default (`LoggingActuator` reports `false`).

Exit codes: `0` healthy, `2` fatal config/hardware (detector, junction
block, no camera opens), `3` degraded (local-only run without
`DEVICE_API_KEY`, or some cameras failed). `DEVICE_API_KEY` unset still
runs local control but never exits `0` as if healthy.
