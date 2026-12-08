# v2 Transport & Room Lifecycle State Machines

Authoritative Stage 2 state-machine specification derived directly from `worker/src/do/room-do.ts`,
`worker/src/domain/room-state.ts`, `worker/src/domain/deadlines.ts`, `worker/src/domain/seal-frame.ts`,
and `web/transport/peer-connection-machine.ts`.

## 1. RoomDO Lifecycle (`worker/src/do/room-do.ts` & `worker/src/domain/room-state.ts`)

```mermaid
stateDiagram-v2
  [*] --> lobby: "create room (roomVersion=1, attemptId=0)"
  lobby --> lobby: "joinPlayer / joinSpectator / release expired lobby seat (30s)"
  lobby --> lobby: "LOBBY_OWNER_GRACE_S=5 -> transfer roomOwnerId to next connected seat"
  lobby --> playing: "start-attempt (roomOwnerId only, attemptId++, solo delay=0 / MP 1..12)"
  playing --> playing: "disconnect -> 30s grace; reconnect with HMAC token (pid, seatGen, attemptId)"
  playing --> playing: "grace expired -> seal-request (3s) -> seal-report -> sealFrame=max+1"
  playing --> playing: "matchHostSlot sealed -> reassign next unsealed connected seat"
  playing --> playing: "match-result votes -> settled or unconfirmed-conflict"
  playing --> lobby: "last connected matchHostSlot seals/expires -> return to lobby"
  lobby --> closed: "SILENT_ROOM_GRACE_S=300 with 0 participants"
  playing --> closed: "SILENT_ROOM_GRACE_S=300 with 0 participants"
```

### RoomDO Authoritative Invariants (D4, D5, D7, D17, D18)

| Area | Rule & Source Anchor |
|---|---|
| Monotonic view & custody | Every mutation increments `roomVersion++` (`room-state.ts`); `RoomDO` pushes snapshots to `LobbyDO` and republishes on alarm/heartbeat. |
| Stale socket close guard | `handleSocketClose` ignores closes unless `(seatGeneration, connectionId)` matches the active seat attachment (`room-state.ts`). |
| Attempt epoch & delay | `attemptId` is immutable per running attempt; solo (`1` connected) requires `delay = 0`, multiplayer requires `1..12` (`constants.ts`). |
| Reconnect vs. sealing | Within `DISCONNECT_GRACE_S = 30`, valid HMAC `reconnectToken` `(pid, seatGeneration, attemptId)` reclaims seat; once sealing begins (`activeSeals` or `sealedAtFrame !== null`), rejoin requires fresh admission. |
| Departed-slot `sealFrame` | After `30s` disconnect grace during `playing`, `RoomDO` sends `seal-request` with `SEAL_REPORT_DEADLINE_S = 3`. Remaining connected peers report `highestContiguousFrame`; `sealFrame = max(reported) + 1`, excluding non-reporters at deadline (`seal-frame.ts`). |
| Result settlement | Conflicting `match-result` votes immediately lock `unconfirmed-conflict` with zero winner rotation (`room-state.ts`). |
| Portable wake deadlines | Alarms never hold sole state; every wake re-evaluates `SILENT_ROOM_GRACE_S = 300`, `LOBBY_OWNER_GRACE_S = 5`, `DISCONNECT_GRACE_S = 30`, and `SEAL_REPORT_DEADLINE_S = 3` (`deadlines.ts`). |

## 2. Per-Peer Connection Machine (`web/transport/peer-connection-machine.ts`)

```mermaid
stateDiagram-v2
  [*] --> idle: "initPeerConnectionState (activePath=sfu)"
  idle --> sfu_attaching: "SFU_ATTACH_START (deadline 10s)"
  sfu_attaching --> sfu_connected: "SFU_OPENED (nowMs < deadline)"
  sfu_attaching --> failed: "TICK or SFU_OPENED >= deadline -> sfu-attach-timeout"
  sfu_connected --> direct_probing: "START_DIRECT_PROBE (activePlayers==2 && !sfuOnly, probeGen++, deadline 4s)"
  direct_probing --> direct_connected: "DIRECT_CHANNEL_OPEN (offer owner localSlot < remoteSlot)"
  direct_probing --> sfu_connected: "SIGNAL_ICE_FAILED / NETWORK_CHANGED / POLICY_UPDATED / TICK >= 4s"
  direct_connected --> sfu_connected: "SIGNAL_ICE_FAILED / NETWORK_CHANGED / POLICY_UPDATED (>2P or sfuOnly)"
  sfu_attaching --> reconnecting: "SFU_LOST (deadline 20s, retry=0)"
  sfu_connected --> reconnecting: "SFU_LOST (deadline 20s, retry=0)"
  direct_probing --> reconnecting: "SFU_LOST (fallback sfu-lost, deadline 20s)"
  direct_connected --> reconnecting: "SFU_LOST (fallback sfu-lost, deadline 20s)"
  reconnecting --> sfu_connected: "SFU_OPENED (nowMs < deadline, incl. retry 1..6)"
  reconnecting --> reconnecting: "RETRY_ATTEMPT (fixed backoff 150..5000ms, retries 1..6)"
  reconnecting --> failed: "RETRY_ATTEMPT after retry 6 (retry-exhausted) or TICK/SFU_OPENED >= 20s"
  failed --> idle: "SESSION_RESET (new attemptId/epoch, probeGen=0)"
```

## 3. Dual DataChannel & Bounded Wait Contracts (D7, D9, `SHELL_WAIT_GAPS`)

| Channel / Wait | Exact Parameters & Guarantees | Source |
|---|---|---|
| `inputs` DataChannel | `ordered: false`, `maxRetransmits: 0`, binary Bit-Packed+RLE (`REDUNDANCY_K = 8`); routed exclusively through `activePath` (`sfu` or `direct-1v1`, never split simultaneously). | `cf-realtime-adapter.ts`, `livekit-adapter.ts`, `dual-path.ts` |
| `control` DataChannel | `ordered: true` pinned to primary `sfu` (`DualPathTransport.sendControl`) so path switches never reorder `hello`, `gap-ask`, hashes, `seal-tail`, or chunks. | `dual-path.ts`, `control-schemas.ts` |
| Chunked transfer & pacing | `DEFAULT_TRANSFER_CHUNK_BYTES = 16_384` (LiveKit `32_768`), `bufferedAmount` pause at `DEFAULT_HIGH_WATER_BYTES = 262_144` / resume at `65_536`, cancellation on `rom-changed` / `attempt-closed` / `recipient-departed`, disconnect resume via `rewindToOffset(offset)` bounded by `DEFAULT_TRANSFER_STALL_DEADLINE_MS = 15_000`. | `resumable-transfer.ts` |
| Offer & signal guards | Strictly `localSlot < remoteSlot` sends offers; glare rejects higher-slot `SIGNAL_OFFER`. Every direct signal carries `(attemptId, remoteSlot, epoch, probeGeneration)` and drops with `stale-attempt`, `stale-epoch`, `stale-probe`, or `wrong-peer` on mismatch. | `peer-connection-machine.ts` |
| Bounded waits (`SHELL_WAIT_GAPS`) | `sfu-attach-connect` (`SFU_ATTACH_DEADLINE_MS = 10000`), `direct-connect-probe` (`DIRECT_CONNECT_DEADLINE_MS = 4000`), `ws-room-connect` (`WS_RECONNECT_DEADLINE_MS = 20000`, `FIXED_RETRY_BACKOFF_MS = [150, 400, 800, 1600, 3200, 5000]`, `6` full retries), `host-return-wait` (`HOST_RETURN_WAIT_MS = 5000`). | `peer-connection-machine.ts`, `shell-waits.ts` |
