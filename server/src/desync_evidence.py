"""Classify gameplay-hash checks already present in a rotated match's peer logs."""

from __future__ import annotations

import re
from dataclasses import dataclass, field

# Old pages emitted signed hex and omitted the other slot. The message frame
# identifies the state compared; the enclosing entry's f is the logging tick.
_CHECK = re.compile(r"^RB-CHECK f=([0-9]{1,10}) (MATCH|MISMATCH)(?: |$)")
_LAST_GOOD = re.compile(r"\blastGood=([0-9]{1,10})(?: |$)")
_PEER = re.compile(r"\bslot=([0-3])(?: |$)")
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
        if frame != self.first_frame:
            return
        good = _LAST_GOOD.search(msg)
        if good and int(good[1]) < frame:
            self.last_good = max(self.last_good or 0, int(good[1]))
        peer = _PEER.search(msg)
        if peer and type(slot) is int and 0 <= slot < 4 and slot != int(peer[1]):
            self.pairs.add((slot, int(peer[1])))

    def diagnosis(self, entries: list[dict]) -> str:
        if self.first_frame is None:
            if self.matches:
                return f"{self.matches} gameplay-hash comparisons reported agreement. Coverage is limited to sampled frames."
            return "No comparable gameplay-hash results were recorded. Check both peers' log coverage."
        # A skipped correction can affect the state *after* its target tick.
        # Limit attribution to a reporting peer and the remote slot it compared.
        # The input may have had no gameplay effect, so this stays a hypothesis.
        skipped = None
        if self.pairs:
            for entry in entries:
                msg = entry.get("msg")
                if not isinstance(msg, str) or not (skip := _SKIP.match(msg)):
                    continue
                slot = entry.get("slot")
                remote, target, current = map(int, skip.groups())
                if type(slot) is int and (slot, remote) in self.pairs and target < self.first_frame <= current:
                    witness = (target, slot, remote)
                    if skipped is None or witness < skipped:
                        skipped = witness
        finding = f"Gameplay hashes differed at compared frame {self.first_frame}."
        if skipped:
            target, slot, remote = skipped
            return (
                f"{finding} Suspected cause: P{slot} skipped a correction for P{remote} targeting frame {target}. "
                "Replay that input from the preceding checkpoint to verify its effect."
            )
        return f"{finding} Cause unconfirmed. Compare authoritative input receipts and replay state for this frame."
