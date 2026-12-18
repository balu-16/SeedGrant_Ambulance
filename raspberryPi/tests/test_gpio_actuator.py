"""GPIO actuator tests (G1): fake RPi.GPIO module, no hardware contacted."""
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

PI = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PI / "src"))
sys.path.insert(0, str(PI / "config"))

from gpio_actuator import (  # noqa: E402
    GpioActuator,
    GpioUnavailable,
    create_actuator,
)


class FakeGpio:
    BCM = "BCM"
    OUT = "OUT"
    HIGH = 1
    LOW = 0

    def __init__(self):
        self.warnings_off = False
        self.mode = None
        self.setups = []
        self.outputs = []
        self.cleaned = False

    def setwarnings(self, flag):
        self.warnings_off = flag

    def setmode(self, mode):
        self.mode = mode

    def setup(self, pin, mode):
        self.setups.append((pin, mode))

    def output(self, pin, level):
        self.outputs.append((pin, level))

    def cleanup(self):
        self.cleaned = True


PINS = {
    "NORTH": {"red": 17, "yellow": 27, "green": 22},
    "SOUTH": {"red": 5, "yellow": 6, "green": 13},
}
BLOCK = {"controller": {"gpio_pins": PINS}}


def _settings(backend="auto"):
    return SimpleNamespace(gpio_backend=backend)


def test_apply_drives_only_phase_green():
    gpio = FakeGpio()
    act = GpioActuator(PINS, gpio=gpio)
    assert gpio.mode == "BCM"
    assert (22, "OUT") in gpio.setups and (17, "OUT") in gpio.setups
    assert act.apply({"phase": "NORTH", "mode": "PRIORITY"}) is True
    out = dict(gpio.outputs)
    assert out[22] == 1 and out[17] == 0 and out[27] == 0  # NORTH green on
    assert out[13] == 0 and out[5] == 1  # SOUTH red on
    act.cleanup()
    assert gpio.cleaned is True


def test_apply_idle_phase_is_all_red():
    gpio = FakeGpio()
    act = GpioActuator(PINS, gpio=gpio)
    assert act.apply({"phase": None, "mode": "IDLE"}) is True
    out = dict(gpio.outputs)
    assert out[17] == 1 and out[22] == 0 and out[5] == 1 and out[13] == 0


def test_create_actuator_gpio_when_pins_and_library_present():
    gpio = FakeGpio()
    act = create_actuator(_settings("auto"), BLOCK, gpio_loader=lambda: gpio)
    assert isinstance(act, GpioActuator)
    assert act.name == "gpio"


def test_create_actuator_log_fallbacks_are_honest():
    # backend=log never drives
    act = create_actuator(_settings("log"), BLOCK, gpio_loader=lambda: FakeGpio())
    assert act.name == "none"
    assert act.apply({"phase": "NORTH"}) is False
    # no pins -> log-only, applied stays False
    act = create_actuator(_settings("auto"), {"controller": {}}, gpio_loader=lambda: FakeGpio())
    assert act.name == "none"
    assert act.apply({"phase": "NORTH"}) is False
    # library missing in auto mode -> log-only fallback, not a crash
    def _boom():
        raise GpioUnavailable("no lib")

    act = create_actuator(_settings("auto"), BLOCK, gpio_loader=_boom)
    assert act.name == "none"
    assert act.apply({"phase": "NORTH"}) is False


def test_create_actuator_gpio_required_is_fatal_when_unavailable():
    def _boom():
        raise GpioUnavailable("no lib")

    with pytest.raises(GpioUnavailable):
        create_actuator(_settings("gpio"), BLOCK, gpio_loader=_boom)
    with pytest.raises(GpioUnavailable):
        create_actuator(_settings("gpio"), {"controller": {}}, gpio_loader=lambda: FakeGpio())
