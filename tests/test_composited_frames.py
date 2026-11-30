"""Ground truth for the frame tag and game crop emitted by Chromium."""

import io

from composited_frames import compare, read_frame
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
