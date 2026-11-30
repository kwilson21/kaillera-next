"""Read local screencast frames from stdin. Retain only a small gameplay crop per tag."""

import base64
import io
import json
import statistics
import struct
import sys

from PIL import Image, ImageChops


def read_frame(png, geometry):
    with Image.open(io.BytesIO(png)) as bitmap:
        width, height = geometry["viewport"]
        sx, sy = bitmap.width / width, bitmap.height / height
        if abs(sx - sy) > 0.01:
            raise ValueError("Viewport changed during compositor capture")
        rgb = bitmap.convert("RGB")
        bits = []
        for i in range(26):
            pixel = rgb.getpixel((round((i * 12 + 6) * sx), round(6 * sy)))
            if max(pixel) < 32:
                bits.append(0)
            elif min(pixel) > 223:
                bits.append(1)
            else:
                return None
        if bits[0] != 1 or bits[-1] != 0:
            return None
        tag = sum(bit << i for i, bit in enumerate(bits[1:-1]))
        left, top, right, bottom = geometry["crop"]
        # Crop below the optical marker, including when the game fills the page.
        box = (
            round(max(left, 0) * sx),
            round(max(12, top) * sy),
            round(min(width, right) * sx),
            round(min(height, bottom) * sy),
        )
        if box[2] <= box[0] or box[3] <= box[1]:
            raise ValueError("Game canvas has no visible area")
        return tag, rgb.crop(box).resize((64, 48), Image.Resampling.BOX)


def compare(roles):
    host, guest = roles["host"], roles["guest"]
    paired = sorted(host["frames"].keys() & guest["frames"].keys())
    first = max(r["stats"]["startFrame"] for r in roles.values()) + 1
    last = min(r["stats"]["endFrame"] for r in roles.values())
    paired = [frame for frame in paired if first <= frame <= last]
    overlap = max(0, last - first + 1)
    fingerprints = {
        role: {frame: hashes for frame, *hashes in rows["stats"]["fighters"]} for role, rows in roles.items()
    }
    groups = {k: [] for k in ("unchanged", "host", "guest", "both", "unverified")}
    replayed_by = {role: set(r["stats"]["replayed"]) for role, r in roles.items()}
    geometry_ok = host["geometry"] == guest["geometry"] and not any(
        r["stats"]["geometryChanged"] or r["stats"]["timelineChanged"] for r in roles.values()
    )
    eligible = dict.fromkeys(groups, 0)
    missing = {k: {"hostOnly": 0, "guestOnly": 0, "both": 0} for k in groups}
    for frame in range(first, last + 1):
        a, b = (fingerprints[role].get(frame) for role in ("host", "guest"))
        label = "unverified"
        # Hashes 1..3 are the last fighter hash for the frame and both
        # lagged peer-agreement checks. Hash 0 describes its first forward run.
        if geometry_ok and a and b and a[1:] == b[1:]:
            changed = [role for role, row in (("host", a), ("guest", b)) if row[0] != row[1]]
            if all(frame in replayed_by[role] for role in changed):
                label = "both" if len(changed) == 2 else changed[0] if changed else "unchanged"
        eligible[label] += 1
        host_missing = frame not in host["frames"]
        guest_missing = frame not in guest["frames"]
        if host_missing or guest_missing:
            reason = "both" if host_missing and guest_missing else "hostOnly" if host_missing else "guestOnly"
            missing[label][reason] += 1
            continue
        delta = ImageChops.difference(host["frames"][frame], guest["frames"][frame])
        red, green, blue = delta.split()
        maximum = ImageChops.lighter(ImageChops.lighter(red, green), blue)
        groups[label].append(sum(maximum.histogram()[16:]))
    return {
        "sameFramePairs": len(paired),
        "cropSize": [64, 48],
        "channelDifferenceThreshold": 16,
        "fighterState": {
            label: {
                "frames": len(v),
                "eligibleFrames": eligible[label],
                "missing": missing[label],
                "pairedCoverage": len(v) / eligible[label] if eligible[label] else None,
                "framesWithFourChangedCells": sum(n >= 4 for n in v),
                "medianChangedCells": statistics.median(v) if v else None,
            }
            for label, v in groups.items()
        },
        "overlapFrames": overlap,
        "pairedCoverage": len(paired) / overlap if overlap else None,
        "peers": {
            role: {
                "uniqueFrames": len(r["frames"]),
                "unreadableTags": r["unreadable"],
                "duplicateTags": r.get("duplicates", 0),
                "received": r["stats"].get("received"),
                "dropped": r["stats"]["dropped"],
                "predictions": r["stats"]["predictions"],
                "replayedFrames": len(set(r["stats"]["replayed"])),
                "geometryChanged": r["stats"]["geometryChanged"],
                "timelineChanged": r["stats"]["timelineChanged"],
            }
            for role, r in roles.items()
        },
    }


def add_png(role, png):
    frame = read_frame(png, role["geometry"])
    if frame is None:
        role["unreadable"] += 1
        return
    tag, crop = frame
    # The paired metric compares the first captured presentation of each tag.
    if tag in role["frames"]:
        role["duplicates"] += 1
    else:
        role["frames"][tag] = crop


def read_spool(path, roles):
    record = struct.Struct(">BI")
    with open(path, "rb") as source:
        while header := source.read(record.size):
            index, size = record.unpack(header)
            if index > 1 or size == 0:
                raise ValueError("Invalid compositor record")
            data = source.read(size)
            if len(data) != size:
                raise ValueError("Incomplete compositor record")
            add_png(roles[("host", "guest")[index]], data)
    for role in roles.values():
        decoded = len(role["frames"]) + role["duplicates"] + role["unreadable"]
        if role["stats"]["received"] != decoded:
            raise ValueError("Missing compositor callbacks")


def main():
    roles = {role: {"frames": {}, "unreadable": 0, "duplicates": 0} for role in ("host", "guest")}
    if sys.argv[1:] == ["--capture-fd"]:
        for key, value in json.load(sys.stdin).items():
            roles[key].update(value)
        read_spool(3, roles)
    else:
        for line in sys.stdin:
            item = json.loads(line)
            role = roles[item["role"]]
            if "geometry" in item:
                role["geometry"] = item["geometry"]
            elif "stats" in item:
                role["stats"] = item["stats"]
            else:
                add_png(role, base64.b64decode(item["data"], validate=True))
    print(json.dumps(compare(roles)))


if __name__ == "__main__":
    main()
