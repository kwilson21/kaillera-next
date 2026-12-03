# Encore Pre-Ship Scope Fence (`docs/encore.md`)

> [!IMPORTANT]
> **STRICT NON-GOAL THROUGH PHASE 3:** Encore UI, the 7-slot FIFO queue, lobby/room chat UI, and the Smash Remix Encore ROM patch are **strictly OUT OF SCOPE** until Phase 3 finishes and `v1` rooms drain to zero (`activePhase: "complete"` in `governance/gates.json`).
>
> **CI Enforcement (K3):** `scripts/check-path-guards.ts` fails any PR that creates or edits Encore paths (`**/encore/**`, `**/*encore*` other than `docs/encore.md`) before `activePhase === "complete"`.

## Purpose of This File

This file records the minimal architectural seams reserved during Phases 0–3 so that post-redesign Encore features can land cleanly without re-coupling the room, roster, or transport layers:

1. **`RoomDO` SQLite Extensibility (D5):** Keep DO SQLite migrations numbered cleanly (`schema_version`) and reserve the `encore_*` and `chat_*` table prefixes for post-Phase-3 migrations. Do **not** create Encore or chat tables, routes, or UI during Phases 0–3.
2. **Confirmed-History RAM Telemetry Seam (D6):** `core/kn_telemetry_watch.c` publishes confirmed-frame RAM snapshots and diffs keyed by verified ROM SHA-256 and `scene_curr`. Post-Phase-3 Encore match automation will consume this exact confirmed-history stream without adding new hooks into the tick loop.
3. **Result Settlement Seam (D5):** `RoomDO` already isolates `roomOwnerId` from `matchHostSlot` (P1) and enforces conflict-safe result settlement (conflicting results settle unconfirmed/retry rather than rotating winners). Post-Phase-3 7-slot FIFO queue rotation plugs directly into `RoomDO`'s settled-result event.
4. **Protocol Additive Evolution (D3):** Capability-negotiated additive handshake (`capabilities: string[]`, `wireVersion: 2`) allows post-Phase-3 clients to advertise Encore/chat capabilities without breaking older v2 clients.

## Unlock Criterion

Encore implementation begins only after:

- Phase 3 exits with `governance/retire.json` clean, `governance/design-matrix.json` decoupled (`largestScc === 1`), and `activePhase: "complete"` committed by the repository owner in `governance/gates.json`.
