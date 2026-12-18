"""Cloud contract tests (M16/M20/M33 Pi side): bounded attempt dedupe,
ack-failure visibility, MQTT identity presentation, detections upload.

Network/paho are faked (urllib.request.urlopen monkeypatched, fake paho
module injected into build_mqtt_client). No broker is contacted.
"""
import json
import sys
from pathlib import Path
from types import SimpleNamespace

PI = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PI / "src"))
sys.path.insert(0, str(PI / "config"))

from cloud import CloudClient, Command, mqtt_payload_signature, sign_mqtt_payload  # noqa: E402


def _settings(**kw):
    base = {"backend_url": "http://localhost:9", "device_api_key": "key-1",
            "junction_id": "j1", "mqtt_broker_url": "mqtts://localhost:8883",
            "mqtt_username": "", "mqtt_password": "", "mqtt_qos": 1,
            "command_poll_interval_s": 8.0, "dedupe_max_size": 512}
    base.update(kw)
    return SimpleNamespace(**base)


class _Res:
    def __init__(self, data=None):
        self._data = {"success": True, "data": data if data is not None else {}}

    def read(self):
        return json.dumps(self._data).encode()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def _cmd(cid="cmd-1", attempt=1, ctype="PRIORITY_REQUEST"):
    return {"id": cid, "type": ctype, "approach": "north",
            "attempt": attempt, "correlation_id": "corr", "expires_at": ""}


# ---- bounded dedupe / repeat-until-ack ------------------------------------

def test_dedupe_map_is_bounded_oldest_evicted():
    c = CloudClient(_settings(dedupe_max_size=3))
    for i in range(5):
        assert c._should_deliver(Command(_cmd(cid=f"cmd-{i}")))
    assert len(c._seen) == 3
    assert "cmd-0:1" not in c._seen  # oldest evicted
    assert "cmd-4:1" in c._seen


def test_unacked_attempt_redelivered_acked_attempt_deduped(monkeypatch):
    c = CloudClient(_settings())
    monkeypatch.setattr("urllib.request.urlopen",
                        lambda req, timeout=None: _Res([_cmd()]))
    first = c.poll_pending()
    assert len(first) == 1
    # no ack yet -> server repeat is delivered again (re-ack path)
    assert len(c.poll_pending()) == 1
    # ack failure -> still pending, still delivered next poll
    def boom(req, timeout=None):
        raise OSError("network down")

    monkeypatch.setattr("urllib.request.urlopen", boom)
    assert c.ack(first[0]) is False
    assert c._seen[first[0].dedupe_key()] == "pending"
    monkeypatch.setattr("urllib.request.urlopen",
                        lambda req, timeout=None: _Res([_cmd()]))
    assert len(c.poll_pending()) == 1
    # successful ack -> acked, repeats deduped
    monkeypatch.setattr("urllib.request.urlopen",
                        lambda req, timeout=None: _Res({}))
    assert c.ack(first[0]) is True
    assert c._seen[first[0].dedupe_key()] == "acked"
    monkeypatch.setattr("urllib.request.urlopen",
                        lambda req, timeout=None: _Res([_cmd()]))
    assert c.poll_pending() == []


def test_mqtt_message_unacked_redelivered_acked_dropped(monkeypatch):
    c = CloudClient(_settings())
    msg = SimpleNamespace(payload=json.dumps(_cmd()).encode())
    c._on_message(None, None, msg)
    c._on_message(None, None, msg)  # redelivery before ack -> delivered again
    assert c.inbox.qsize() == 2
    c.drain()
    monkeypatch.setattr("urllib.request.urlopen",
                        lambda req, timeout=None: _Res({}))
    assert c.ack(Command(_cmd())) is True
    c._on_message(None, None, msg)  # after ack -> deduped
    assert c.inbox.qsize() == 0


# ---- MQTT identity (M20) ---------------------------------------------------

class _FakeCli:
    def __init__(self, args, kwargs):
        self.args = args
        self.kwargs = kwargs
        self.username = None
        self.password = None
        self.tls = False

    def username_pw_set(self, username, password):
        self.username, self.password = username, password

    def tls_set(self, **kw):
        self.tls = kw

    def get_client_id(self):
        if "client_id" in self.kwargs:
            return self.kwargs["client_id"]
        return self.args[1] if len(self.args) > 1 else self.args[0]


def _fake_paho_v2():
    mod = SimpleNamespace()
    mod.CallbackAPIVersion = SimpleNamespace(VERSION2="v2", VERSION1="v1")

    def Client(*args, **kwargs):
        return _FakeCli(args, kwargs)

    mod.Client = Client
    return mod


def test_mqtt_identity_defaults_to_junction():
    c = CloudClient(_settings())
    cli = c.build_mqtt_client(_fake_paho_v2())
    assert cli.get_client_id() == "seedgrant-pi-j1"
    assert cli.username == "j1"          # junction identity presented
    assert cli.password == "key-1"       # DEVICE_API_KEY fallback password
    assert c.mqtt_topic() == "junction/j1/command"
    assert cli.on_message == c._on_message


def test_mqtt_identity_explicit_settings_win():
    c = CloudClient(_settings(device_id="pi-07", mqtt_username="broker-user",
                              mqtt_password="broker-pass"))
    cli = c.build_mqtt_client(_fake_paho_v2())
    assert cli.get_client_id() == "pi-07"
    assert cli.username == "broker-user"
    assert cli.password == "broker-pass"


def test_mqtt_identity_device_id_used_as_username_when_unconfigured():
    c = CloudClient(_settings(device_id="pi-07"))
    cli = c.build_mqtt_client(_fake_paho_v2())
    assert cli.username == "pi-07"
    assert cli.password == "key-1"


def test_mqtt_client_v1_signature_fallback():
    mod = SimpleNamespace()  # no CallbackAPIVersion, like paho v1

    def Client(*args, **kwargs):
        return _FakeCli(args, kwargs)

    mod.Client = Client
    c = CloudClient(_settings(mqtt_broker_url="mqtt://localhost:1883"))
    cli = c.build_mqtt_client(mod)
    assert cli.get_client_id() == "seedgrant-pi-j1"
    assert cli.tls is False  # plain mqtt:// -> no TLS forced


# ---- telemetry / detections upload -----------------------------------------

def test_send_detections_posts_rows_and_caps_at_200(monkeypatch):
    captured = {}

    def fake_urlopen(req, timeout=None):
        captured["url"] = req.full_url
        captured["body"] = json.loads(req.data.decode())
        return _Res({})

    monkeypatch.setattr("urllib.request.urlopen", fake_urlopen)
    c = CloudClient(_settings())
    rows = [{"vehicle_class": "car"}] * 250
    assert c.send_detections(rows) is True
    assert captured["url"].endswith("/api/v1/vision/detections")
    assert len(captured["body"]) == 200  # server cap
    assert c.send_detections([]) is True  # empty: no call, not a failure


def test_send_failures_return_false_not_silent(monkeypatch):
    def boom(req, timeout=None):
        raise OSError("down")

    monkeypatch.setattr("urllib.request.urlopen", boom)
    c = CloudClient(_settings())
    assert c.send_telemetry({"x": 1}) is False
    assert c.send_detections([{"vehicle_class": "car"}]) is False
    assert c.send_heartbeat({"at": "t"}) is False


def test_mqtt_payload_signature_matches_server_algorithm():
    # Independent recomputation of the server's _mqtt_signature spec:
    # key = sha256(raw device api key) hex; msg = topic|kind|canonical json.
    import hashlib
    import hmac

    topic = "junction/j1/telemetry"
    payload = {"junction_id": "j1", "state": "ok", "n": 3}
    key = hashlib.sha256("key-1".encode()).hexdigest()
    msg = f"{topic}|telemetry|".encode() + json.dumps(
        payload, sort_keys=True, separators=(",", ":"), default=str
    ).encode()
    expected = hmac.new(key.encode(), msg, hashlib.sha256).hexdigest()
    assert mqtt_payload_signature("key-1", topic, "telemetry", payload) == expected
    signed = sign_mqtt_payload(payload, "key-1", topic, "telemetry")
    assert signed["_sig"] == expected
    assert signed["state"] == "ok"
    # re-signing a signed payload is idempotent (body excludes _sig)
    assert sign_mqtt_payload(signed, "key-1", topic, "telemetry")["_sig"] == expected
    # wrong key / wrong topic produce different signatures
    assert mqtt_payload_signature("other", topic, "telemetry", payload) != expected
    assert (
        mqtt_payload_signature("key-1", "junction/j2/telemetry", "telemetry", payload)
        != expected
    )
