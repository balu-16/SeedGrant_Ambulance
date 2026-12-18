"""GPIO signal actuator for the Pi (deep-check G1).

The Pi computes signal decisions every cycle (controller.decide) and
telemeters them, but shipping no GPIO backend meant a deployed Pi could
not actually change a light. This module adds the real backend:

- ``GpioActuator`` drives per-approach red/yellow/green lamps through
  RPi.GPIO (BCM numbering). Pin mapping comes from the junction block:
  ``controller.gpio_pins: {NORTH: {red: 17, yellow: 27, green: 22}, ...}``
  in junctions.yaml.
- ``create_actuator(settings, block)`` picks the backend honestly:
  ``GPIO_BACKEND=log`` (or no pins configured) -> log-only actuator whose
  ``apply()`` returns False, so telemetry keeps reporting
  ``gpio_applied=false`` / ``backend="none"`` — a dashboard is never told
  hardware ran when it did not. ``GPIO_BACKEND=auto`` (default) uses GPIO
  when pins are configured AND RPi.GPIO imports; otherwise it falls back
  to log-only with a loud log line. ``GPIO_BACKEND=gpio`` makes a missing
  library/pins fatal (``GpioUnavailable``) — the operator asked for real
  hardware and must not silently get a logger.

Yellow is driven LOW: ``decide()`` returns only the green phase (yellow
timing is the controller's internal green-duration math), so this backend
asserts exactly one green (or all-red when idle) and never invents a
yellow state the controller did not decide.
"""
from __future__ import annotations


class GpioUnavailable(Exception):
    """GPIO backend was explicitly required but cannot be used."""


def _load_rpi_gpio():
    try:
        import RPi.GPIO as GPIO  # noqa: N813 (vendor module name)
    except Exception as e:  # ImportError on non-Pi, RuntimeError off-Pi
        raise GpioUnavailable(f"RPi.GPIO unavailable: {e}") from e
    return GPIO


class _LogOnlyActuator:
    """Fallback identical in contract to main.LoggingActuator."""

    name = "none"

    def apply(self, decision: dict) -> bool:
        print(
            f"[pi] signal decision phase={decision.get('phase')} "
            f"mode={decision.get('mode')} green_s={decision.get('green_s')} "
            "(no GPIO backend configured; not applied to hardware)",
            flush=True,
        )
        return False


def _valid_pins(raw) -> dict[str, dict[str, int]]:
    pins: dict[str, dict[str, int]] = {}
    if not isinstance(raw, dict):
        return pins
    for approach, lamps in raw.items():
        if not isinstance(lamps, dict):
            continue
        ok: dict[str, int] = {}
        bad = False
        for color in ("red", "yellow", "green"):
            if color not in lamps:
                continue
            try:
                ok[color] = int(lamps[color])
            except (TypeError, ValueError):
                bad = True
                break
        if bad or not ok:
            print(f"[pi] DEGRADED: ignoring malformed gpio_pins for {approach!r}", flush=True)
            continue
        pins[str(approach).upper()] = ok
    return pins


class GpioActuator:
    """Drive red/yellow/green lamps per approach via RPi.GPIO (BCM)."""

    name = "gpio"

    def __init__(self, pins: dict, gpio=None):
        self._pins = _valid_pins(pins)
        if not self._pins:
            raise GpioUnavailable("no valid gpio_pins configured")
        self._gpio = gpio if gpio is not None else _load_rpi_gpio()
        self._gpio.setwarnings(False)
        self._gpio.setmode(self._gpio.BCM)
        for lamps in self._pins.values():
            for pin in lamps.values():
                self._gpio.setup(pin, self._gpio.OUT)

    def _set(self, pin, on: bool) -> None:
        if pin is not None:
            self._gpio.output(pin, self._gpio.HIGH if on else self._gpio.LOW)

    def apply(self, decision: dict) -> bool:
        phase = decision.get("phase")
        try:
            for approach, lamps in self._pins.items():
                green = approach == phase
                self._set(lamps.get("green"), green)
                self._set(lamps.get("red"), not green)
                self._set(lamps.get("yellow"), False)
        except Exception as e:
            print(f"[pi] GPIO apply FAILED: {e}", flush=True)
            return False
        return True

    def cleanup(self) -> None:
        try:
            self._gpio.cleanup()
        except Exception:
            pass


def create_actuator(settings, junction_block, *, gpio_loader=None):
    """Pick the actuator for this Pi (see module docstring for the rules).

    ``gpio_loader`` is a test seam: a callable returning a GPIO module
    (or raising ``GpioUnavailable``). Defaults to importing RPi.GPIO.
    """
    backend = str(getattr(settings, "gpio_backend", "") or "auto").lower()
    if backend == "log":
        return _LogOnlyActuator()
    controller_cfg = (junction_block or {}).get("controller") or {}
    pins = _valid_pins(controller_cfg.get("gpio_pins"))
    if not pins:
        if backend == "gpio":
            raise GpioUnavailable(
                "GPIO_BACKEND=gpio but no valid controller.gpio_pins in junctions.yaml"
            )
        print(
            "[pi] DEGRADED: no gpio_pins configured — using log-only actuator "
            "(decisions are NOT applied to hardware)",
            flush=True,
        )
        try:
            from main import LoggingActuator

            return LoggingActuator()
        except Exception:
            return _LogOnlyActuator()
    loader = gpio_loader or _load_rpi_gpio
    try:
        gpio_module = loader()
    except GpioUnavailable:
        if backend == "gpio":
            raise
        print(
            "[pi] DEGRADED: RPi.GPIO unavailable — using log-only actuator "
            "(decisions are NOT applied to hardware)",
            flush=True,
        )
        return _LogOnlyActuator()
    return GpioActuator(pins, gpio=gpio_module)
