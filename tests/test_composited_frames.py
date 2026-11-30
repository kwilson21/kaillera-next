"""Ground truth for the frame tag and game crop emitted by Chromium."""

import io

from composited_frames import compare, read_frame, read_spool
from PIL import Image, ImageDraw


def screenshot(tag, game, surrounding):
    surface = Image.new("RGB", (400, 250), surrounding)
    draw = ImageDraw.Draw(surface)
    draw.rectangle((0, 20, 399, 249), fill=game)
    for i in range(26):
        bit = ((tag << 1) | 1) & (1 << i)
        draw.rectangle((i * 6, 0, i * 6 + 5, 5), fill="white" if bit else "black")
    blob = io.BytesIO()
    surface.save(blob, format="PNG")
    return blob.getvalue()


def test_game_crop_and_completed_frame_use_same_compositor_image():
    geo = {"viewport": [800, 500], "crop": [0, 40, 800, 500]}
    roles = {}
    for role in ("host", "guest"):
        frames = {}
        for frame in (505, 506):
            changed = role == "host" and frame == 505
            tag, pixels = read_frame(
                screenshot(
                    frame,
                    "white" if changed else "black",
                    "green" if role == "guest" else "blue",
                ),
                geo,
            )
            assert tag == frame
            frames[tag] = pixels
        roles[role] = {
            "geometry": geo,
            "frames": frames,
            "unreadable": 0,
            "stats": {
                "replayed": [505] if role == "host" else [],
                "fighters": [
                    [505, 7 if role == "host" else 1, 1, 93, 42],
                    [506, 8, 8, 94, 43],
                ],
                "startFrame": 504,
                "endFrame": 506,
                "geometryChanged": False,
                "timelineChanged": False,
                "predictions": int(role == "host"),
                "dropped": 0,
            },
        }
    result = compare(roles)
    assert result["sameFramePairs"] == 2
    assert result["fighterState"]["host"]["framesWithFourChangedCells"] == 1
    assert result["fighterState"]["unchanged"]["framesWithFourChangedCells"] == 0
    missing = roles["guest"]["frames"].pop(505)
    host_result = compare(roles)["fighterState"]["host"]
    assert host_result["eligibleFrames"] == 1
    assert host_result["pairedCoverage"] == 0
    roles["guest"]["frames"][505] = missing
    # A different finalized hash leaves the visible difference unattributed.
    roles["guest"]["stats"]["fighters"][0][-1] += 1
    assert compare(roles)["fighterState"]["unverified"]["frames"] == 1
    roles["guest"]["stats"]["geometryChanged"] = True
    assert compare(roles)["fighterState"]["unverified"]["frames"] == 2
    roles["guest"]["stats"]["geometryChanged"] = False
    roles["guest"]["stats"]["timelineChanged"] = True
    assert compare(roles)["fighterState"]["unverified"]["frames"] == 2


def test_paced_and_burst_delivery_and_failed_capture_cleanup(tmp_path):
    import json
    import os
    import random
    import resource
    import signal
    import subprocess
    import sys
    from pathlib import Path

    scratch = tmp_path / "scratch"
    scratch.mkdir()
    (scratch / "unrelated-capture").write_text("keep")
    background = Image.frombytes("RGB", (400, 250), random.Random(75341).randbytes(400 * 250 * 3))
    for role in ("host", "guest"):
        for frame in range(505, 511):
            image = background.copy()
            draw = ImageDraw.Draw(image)
            for i in range(26):
                bit = ((frame << 1) | 1) & (1 << i)
                draw.rectangle((i * 6, 0, i * 6 + 5, 5), fill="white" if bit else "black")
            if frame == 506 and role == "host":
                draw.rectangle((20, 30, 80, 90), fill="white")
            image.save(tmp_path / f"{role}-{frame}.png", compress_level=1)

    fixture = Path(__file__).parent / "fixtures/compositor-capture.mjs"

    def limit_file_size():
        signal.signal(signal.SIGXFSZ, signal.SIG_IGN)
        resource.setrlimit(resource.RLIMIT_FSIZE, (65536, 65536))

    results = []
    for mode in (
        "paced",
        "burst",
        "limit",
        "crash",
        "browser-stop",
        "decoder",
        "spawn",
        "disk-error",
        "ack",
    ):
        python = {"decoder": "false", "spawn": "missing-compositor-executable"}.get(mode, sys.executable)
        env = {
            **os.environ,
            "KN_BENCH_PYTHON": python,
            "TMPDIR": str(scratch),
            "KN_COMPOSITOR_SCRATCH_MIB": "1" if mode == "limit" else "8",
        }
        call = subprocess.run(
            ["node", str(fixture), str(tmp_path), mode],
            env=env,
            check=False,
            capture_output=True,
            text=True,
            preexec_fn=limit_file_size if mode == "disk-error" else None,
        )
        assert call.returncode == 0, call.stderr
        if mode in ("paced", "burst"):
            report = json.loads(call.stdout)
            assert report["capture"]["scratchLimitBytes"] == 8 * 1024**2
            assert 2 * 1024**2 < report["capture"]["scratchBytes"] <= report["capture"]["scratchLimitBytes"]
            assert report["capture"]["peakPendingBytes"] <= report["capture"]["pendingLimitBytes"]
            assert all(p["duplicateTags"] == 1 and p["received"] == 5 for p in report["peers"].values())
            host = report["fighterState"]["host"]
            assert host["missing"] == {"hostOnly": 1, "guestOnly": 1, "both": 1}
            assert host["framesWithFourChangedCells"] == 1
            results.append(report["fighterState"])
        else:
            assert not call.stdout
    assert results[0] == results[1]


def test_spool_requires_complete_records_and_all_receipts(tmp_path):
    import struct

    import pytest

    path = tmp_path / "frames.bin"
    roles = {
        r: {"stats": {"received": 1}, "geometry": {}, "frames": {}, "duplicates": 0, "unreadable": 0}
        for r in ("host", "guest")
    }
    path.write_bytes(struct.pack(">BI", 0, 32) + b"short")
    with pytest.raises(ValueError, match="Incomplete"):
        read_spool(path, roles)
    path.write_bytes(b"")
    with pytest.raises(ValueError, match="Missing"):
        read_spool(path, roles)
