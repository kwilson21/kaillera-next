"""Offline use of the C rollback engine against verified receiver traces."""

from __future__ import annotations

import ctypes
import os
import subprocess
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


class NativeReplay:
    """One replay at a time in the isolated trainer process."""

    def __init__(self, library: Path) -> None:
        self._native = ctypes.CDLL(str(library.resolve()))
        functions = {
            "kn_training_start": (5, None),
            "kn_training_hold": (1, ctypes.c_int),
            "kn_training_replay": (1, ctypes.c_int),
            "kn_training_forward": (7, ctypes.c_int),
            "kn_training_checksum": (0, ctypes.c_uint64),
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

    def start(self, maximum: int, delay: int, receiver: int, first: int, true_mode: bool) -> None:
        if not (1 <= maximum <= 128 and 0 <= delay <= 64 and 0 <= receiver < 4 and 0 <= first < 0x7FFFFFFF):
            raise ReplayMismatch("Native replay configuration is out of range")
        self._native.kn_training_start(maximum, delay, receiver, first, int(true_mode))

    def close(self) -> None:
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
        )

    def rollback_count(self) -> int:
        return self._native.kn_get_rollback_count()

    def checksum(self) -> int:
        return self._native.kn_training_checksum()


def verify_baseline(native: NativeReplay, window: Window) -> Counts:
    """Require the live rewind sequence and counters after the history warms."""
    engine = window.engine
    if engine is None:
        raise ReplayMismatch("Receiver trace lacks native replay markers")
    warmup = window.warmup
    if len(window.frames) <= warmup:
        raise ReplayMismatch("Too few frames to verify the native baseline")

    native.start(engine.maxFrames, window.delay, window.receiver, window.first_frame, engine.trueRollback)
    try:
        previous_native = previous_live = 0
        initial = Counts(0, 0, 0, 0)
        for offset, record in enumerate(window.frames):
            strict = offset >= warmup
            if offset == warmup:
                initial = native.counts()
            frame = window.first_frame + offset
            if record.owner_input is None or record.forward_adv is None or record.baseline_rollbacks is None:
                raise ReplayMismatch("Incomplete native forward marker")
            for action in record.actions:
                if isinstance(action, Feed):
                    native.feed(action.slot, action.tag, action.input)
                elif action.replay_frame is None:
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
            native.forward(frame, record.owner_input, record.forward_adv if strict else -1)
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
        )
    finally:
        native.close()


def matches_live_baseline(native: NativeReplay, window: Window) -> bool:
    try:
        return verify_baseline(native, window).failed == 0
    except ReplayMismatch:
        return False
