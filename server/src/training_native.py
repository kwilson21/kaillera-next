"""Offline use of the C rollback engine against verified receiver traces."""

from __future__ import annotations

import ctypes
import os
import subprocess
from array import array
from dataclasses import dataclass
from pathlib import Path

from src.api.payloads import TrainingOwnerFrame
from src.training_dataset import Feed, Window


def build_replay_library(core: Path, output: Path) -> None:
    subprocess.run(
        [
            os.environ.get("CC", "cc"),
            "-std=c11",
            "-O2",
            "-fPIC",
            "-shared",
            "-DKN_OFFLINE_TRAINING",
            str(core / "kn_rollback.c"),
            str(core / "kn_training_replay.c"),
            "-o",
            str(output),
        ],
        check=True,
    )


def _fields(input_value: TrainingOwnerFrame) -> tuple[int, int, int, int, int]:
    return input_value.buttons, input_value.lx, input_value.ly, input_value.cx, input_value.cy


class ReplayMismatch(RuntimeError):
    """The recorded trace failed to reproduce the native baseline."""


@dataclass(frozen=True)
class Counts:
    rollbacks: int
    failed: int
    predictions: int
    maximum_depth: int
    deep_rollbacks: int = 0
    replay_steps: int = 0
    extra_replay_steps: int = 0

    def __add__(self, other: Counts) -> Counts:
        return Counts(
            self.rollbacks + other.rollbacks,
            self.failed + other.failed,
            self.predictions + other.predictions,
            max(self.maximum_depth, other.maximum_depth),
            self.deep_rollbacks + other.deep_rollbacks,
            self.replay_steps + other.replay_steps,
            self.extra_replay_steps + other.extra_replay_steps,
        )


class NativeReplay:
    """One replay at a time in the isolated trainer process."""

    def __init__(self, library: Path) -> None:
        self._native = ctypes.CDLL(str(library.resolve()))
        self._labels: array | None = None
        functions = {
            "kn_training_start": (5, None),
            "kn_training_hold": (1, ctypes.c_int),
            "kn_training_replay": (1, ctypes.c_int),
            "kn_training_forward": (7, ctypes.c_int),
            "kn_training_checksum": (0, ctypes.c_uint64),
            "kn_training_deep": (0, ctypes.c_int),
            "kn_training_steps": (0, ctypes.c_int),
            "kn_training_policy_size": (0, ctypes.c_int),
            "kn_training_reset_fit": (0, None),
            "kn_feed_input": (7, ctypes.c_int),
            "kn_get_frame": (0, ctypes.c_int),
            "kn_get_replay_depth": (0, ctypes.c_int),
            "kn_peek_pending_rollback": (0, ctypes.c_int),
            "kn_get_rollback_count": (0, ctypes.c_int),
            "kn_get_failed_rollbacks": (0, ctypes.c_int),
            "kn_get_prediction_count": (0, ctypes.c_int),
            "kn_get_max_depth": (0, ctypes.c_int),
            "kn_rollback_shutdown": (0, None),
        }
        for name, (argc, result) in functions.items():
            fn = getattr(self._native, name)
            fn.argtypes = [ctypes.c_int] * argc
            fn.restype = result
        self._native.kn_training_labels.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_int)]
        self._native.kn_training_labels.restype = None
        for name in ("kn_training_set_policy", "kn_training_export_policy"):
            fn = getattr(self._native, name)
            fn.argtypes = [ctypes.POINTER(ctypes.c_uint8), ctypes.c_int]
            fn.restype = ctypes.c_int

    def start(self, maximum: int, delay: int, receiver: int, first: int, true_mode: bool) -> None:
        if not (1 <= maximum <= 128 and 0 <= delay <= 64 and 0 <= receiver < 4 and 0 <= first < 0x7FFFFFFF):
            raise ReplayMismatch("Native replay configuration is out of range")
        self._native.kn_training_start(maximum, delay, receiver, first, int(true_mode))

    def close(self) -> None:
        self._native.kn_training_labels(0, 0, None)
        self._labels = None
        self._native.kn_rollback_shutdown()

    def feed(self, slot: int, tag: int, value: TrainingOwnerFrame) -> None:
        if not 0 <= slot < 4 or not 0 <= tag <= 0x7FFFFFFF:
            raise ReplayMismatch("Invalid controller feed in trace")
        self._native.kn_feed_input(slot, tag, *_fields(value))

    def hold(self, frame_adv: int) -> bool:
        return bool(self._native.kn_training_hold(frame_adv))

    def replay(self, frame_adv: int = -1) -> int:
        return self._native.kn_training_replay(frame_adv)

    def forward(self, frame: int, own: TrainingOwnerFrame, frame_adv: int = -1) -> None:
        if not 0 <= frame < 0x7FFFFFFF:
            raise ReplayMismatch("Native frame is out of range")
        if self._native.kn_training_forward(frame, frame_adv, *_fields(own)) != frame + 1:
            raise ReplayMismatch(f"Native engine did not advance at frame {frame}")

    def pending(self) -> bool:
        return self._native.kn_get_replay_depth() > 0 or self._native.kn_peek_pending_rollback() >= 0

    def counts(self) -> Counts:
        return Counts(
            self.rollback_count(),
            self._native.kn_get_failed_rollbacks(),
            self._native.kn_get_prediction_count(),
            self._native.kn_get_max_depth(),
            self._native.kn_training_deep(),
            self._native.kn_training_steps(),
        )

    def rollback_count(self) -> int:
        return self._native.kn_get_rollback_count()

    def checksum(self) -> int:
        return self._native.kn_training_checksum()

    def begin_fit(self) -> None:
        self._native.kn_training_reset_fit()

    def load_labels(self, window: Window) -> None:
        scored = window.frames[window.warmup :]
        words = array("i", [0]) * (len(scored) * 4 * 5)
        for offset, record in enumerate(scored):
            for (slot, _, _), value in zip(window.seats, record.inputs, strict=True):
                start = (offset * 4 + slot) * 5
                words[start : start + 5] = array("i", _fields(value))
        self._labels = words
        pointer = (ctypes.c_int * len(words)).from_buffer(words)
        self._native.kn_training_labels(scored[0].applied_tag, len(scored), pointer)

    def fitted_policy(self) -> bytes:
        size = self._native.kn_training_policy_size()
        values = (ctypes.c_uint8 * size)()
        if not self._native.kn_training_export_policy(values, size):
            raise RuntimeError("Could not export the fitted prediction policy")
        return bytes(values)

    def set_policy(self, policy: bytes | None) -> None:
        length = len(policy) if policy else 0
        values = (ctypes.c_uint8 * length).from_buffer_copy(policy) if policy else None
        if not self._native.kn_training_set_policy(values, length):
            raise ValueError("Invalid native prediction policy")


def _run_window(native: NativeReplay, window: Window, *, fit: bool, policy: bytes | None) -> Counts:
    engine = window.engine
    if engine is None:
        raise ReplayMismatch("Receiver trace lacks native replay markers")
    warmup = window.warmup
    if len(window.frames) <= warmup:
        raise ReplayMismatch("Too few frames to verify the native baseline")

    native.set_policy(policy)
    native.start(engine.maxFrames, window.delay, window.receiver, window.first_frame, engine.trueRollback)
    try:
        if fit:
            native.load_labels(window)
        previous_native = previous_live = 0
        initial = Counts(0, 0, 0, 0)
        extra_replay_steps = 0
        for offset, record in enumerate(window.frames):
            scored = offset >= warmup
            strict = scored and policy is None
            if offset == warmup:
                initial = native.counts()
            frame = window.first_frame + offset
            if record.owner_input is None or record.forward_adv is None or record.baseline_rollbacks is None:
                raise ReplayMismatch("Incomplete native forward marker")
            for action in record.actions:
                if isinstance(action, Feed):
                    native.feed(action.slot, action.tag, action.input)
                elif action.replay_frame is None:
                    if policy is not None and native.pending():
                        native.replay(action.frame_adv)
                        continue
                    held = not native.pending() and native.hold(action.frame_adv)
                    if strict and not held:
                        raise ReplayMismatch(f"Native pacing differs at frame {frame}")
                elif strict or native.pending():
                    replayed = native.replay(action.frame_adv)
                    if strict and replayed != action.replay_frame:
                        raise ReplayMismatch(f"Native replay cursor differs at frame {frame}")
            if not strict:
                for _ in range(engine.maxFrames * 2):
                    if not native.pending() or native.replay() < 0:
                        break
                    extra_replay_steps += int(scored)
            native.forward(frame, record.owner_input, record.forward_adv if scored else -1)
            rollbacks = native.rollback_count()
            if strict and rollbacks - previous_native != record.baseline_rollbacks - previous_live:
                raise ReplayMismatch(f"Native rollback count differs at frame {frame}")
            previous_native = rollbacks
            previous_live = record.baseline_rollbacks

        final = native.counts()
        return Counts(
            final.rollbacks - initial.rollbacks,
            final.failed - initial.failed,
            final.predictions - initial.predictions,
            final.maximum_depth,
            final.deep_rollbacks - initial.deep_rollbacks,
            final.replay_steps - initial.replay_steps,
            extra_replay_steps,
        )
    finally:
        native.close()


def verify_baseline(native: NativeReplay, window: Window) -> Counts:
    """Require the live rewind sequence and counters after the history warms."""
    return _run_window(native, window, fit=False, policy=None)


def fit_window(native: NativeReplay, window: Window) -> None:
    _run_window(native, window, fit=True, policy=None)


def evaluate_policy(native: NativeReplay, window: Window, policy: bytes) -> Counts:
    if not policy:
        raise ValueError("Missing prediction policy")
    return _run_window(native, window, fit=False, policy=policy)


def matches_live_baseline(native: NativeReplay, window: Window) -> bool:
    try:
        return verify_baseline(native, window).failed == 0
    except ReplayMismatch:
        return False
