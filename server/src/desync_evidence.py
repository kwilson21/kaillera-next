"""Classify gameplay-hash checks already present in a rotated match's peer logs."""

from __future__ import annotations

import re
from dataclasses import dataclass, field

# Old pages emitted signed hex and omitted the other slot. The message frame
# identifies the state compared; the enclosing entry's f is the logging tick.
_CHECK = re.compile(r"^RB-CHECK f=([0-9]{1,10}) (MATCH|MISMATCH)(?: |$)")
_LAST_GOOD = re.compile(r"\blastGood=([0-9]{1,10})(?: |$)")
_PEER = re.compile(r"\bslot=([0-3])(?: |$)")
_HASHES = re.compile(r"\bpeer=0x(-?[a-fA-F0-9]{1,8}) local=0x(-?[a-fA-F0-9]{1,8})(?: |$)")
_SKIP = re.compile(
    r"^(?:\[C\] )?DEEP-MISPREDICT-SKIP slot=([0-3]) f=[0-9]{1,10} target=([0-9]{1,10}) myF=([0-9]{1,10}) "
)


@dataclass
class GameplayChecks:
    matches: int = 0
    mismatches: int = 0
    first_frame: int | None = None
    last_good: int | None = None
    pairs: set[tuple[int, int]] = field(default_factory=set)

    # Each log direction has at most one unambiguous hash pair at the earliest frame.
    reports: dict[tuple[int, int | None], tuple[int, int] | None] = field(default_factory=dict)

    def observe(self, msg: str, slot: object) -> None:
        check = _CHECK.match(msg)
        if not check:
            return
        if check[2] == "MATCH":
            self.matches += 1
            return
        self.mismatches += 1
        frame = int(check[1])
        if self.first_frame is None or frame < self.first_frame:
            self.first_frame = frame
            self.last_good = None
            self.pairs.clear()
            self.reports.clear()
        if frame != self.first_frame:
            return
        good = _LAST_GOOD.search(msg)
        if good and int(good[1]) < frame:
            self.last_good = max(self.last_good or 0, int(good[1]))
        peer = _PEER.search(msg)
        if type(slot) is not int or not 0 <= slot < 4:
            return
        remote = int(peer[1]) if peer else None
        if remote == slot or (remote is None and " slot=" in msg):
            return
        if remote is not None:
            self.pairs.add((slot, remote))
        values = _HASHES.search(msg)
        if values:
            key = (slot, remote)
            local, other = int(values[2], 16), int(values[1], 16)
            if min(local, other) < -(1 << 31):
                return
            pair = (local & 0xFFFFFFFF, other & 0xFFFFFFFF)
            if self.reports.setdefault(key, pair) != pair or pair[0] == pair[1]:
                self.reports[key] = None

    def corroborating_slots(self, recorded_slots: set[int]) -> tuple[int, int] | None:
        known_slots = recorded_slots | {slot for direction in self.pairs for slot in direction}
        for left in range(4):
            for right in range(left + 1, 4):
                # A legacy report has no target. Use it only when the other
                # slot is unambiguous and no targeted report supersedes it.
                legacy = known_slots <= {left, right}
                forward = (left, right)
                reverse = (right, left)
                a = self.reports.get((left, None) if legacy and forward not in self.pairs else forward)
                b = self.reports.get((right, None) if legacy and reverse not in self.pairs else reverse)
                if a and b and a == (b[1], b[0]):
                    return left, right
        return None

    def diagnosis(self, entries: list[dict], recorded_slots: set[int]) -> str:
        if self.first_frame is None:
            if self.matches:
                return f"{self.matches} gameplay-hash comparisons reported agreement. Coverage is limited to sampled frames."
            return "No comparable gameplay-hash results were recorded. Check both peers' log coverage."
        # A skipped correction can affect the state *after* its target tick.
        # Limit attribution to a reporting peer and the remote slot it compared.
        # The input may have had no gameplay effect, so this stays a hypothesis.
        skipped = None
        if self.pairs:
            pending = {}
            previous_seq = {}
            for entry in entries:
                msg, slot = entry.get("msg"), entry.get("slot")
                if not isinstance(msg, str) or type(slot) is not int or not 0 <= slot < 4:
                    continue
                seq = entry.get("seq")
                # The same slot can reload or install the host's state and
                # then report a second comparison at the same frame number.
                restarted = type(seq) is int and seq <= previous_seq.get(slot, -1)
                if type(seq) is int:
                    previous_seq[slot] = seq
                native = msg.removeprefix("[C] ")
                if restarted or native.startswith(("kn_set_frame:", "kn_rollback_init:", "C-LOG-DROPPED ")):
                    for remote in range(4):
                        pending.pop((slot, remote), None)
                if skip := _SKIP.match(msg):
                    remote, target, current = map(int, skip.groups())
                    if (slot, remote) in self.pairs and target < self.first_frame <= current:
                        pending[slot, remote] = target
                elif msg.startswith("RB-CHECK "):
                    check = _CHECK.match(msg)
                    peer = _PEER.search(msg)
                    if check and check[2] == "MISMATCH" and int(check[1]) == self.first_frame and peer:
                        remote = int(peer[1])
                        if (slot, remote) in pending:
                            witness = (pending[slot, remote], slot, remote)
                            if skipped is None or witness < skipped:
                                skipped = witness
        finding = f"Gameplay hashes differed at compared frame {self.first_frame}."
        if witnesses := self.corroborating_slots(recorded_slots):
            left, right = witnesses
            finding += f" P{left} and P{right} logged reversed local and remote hash values at that frame."
        if skipped:
            target, slot, remote = skipped
            return (
                f"{finding} Suspected cause: P{slot} skipped a correction for P{remote} targeting frame {target}. "
                "Replay that input from the preceding checkpoint to verify its effect."
            )
        return f"{finding} Cause unconfirmed. Compare authoritative input receipts and replay state for this frame."
