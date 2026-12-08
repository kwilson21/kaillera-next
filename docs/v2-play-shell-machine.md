# v2 Play Shell State Machine

Generated directly from `web/play/shell-machine.ts` and `web/play/shell-waits.ts`.
Do not edit by hand (`tests/ts/v2-play-shell-machine.test.ts` enforces byte equality).

```mermaid
stateDiagram-v2
  [*] --> lobby
  [*] --> loading: "?solo=1"
  [*] --> unsupported: "compat fail"
  lobby --> unsupported: "COMPAT_UNSUPPORTED"
  lobby --> lobby: "SET_ROLE"
  lobby --> lobby: "SET_MODE"
  lobby --> lobby: "SET_ROSTER"
  lobby --> loading: "START_CLICK (host && startEnabled)"
  lobby --> loading: "MATCH_STARTED (role !== host)"
  lobby --> lobby: "OPEN_DIALOG (host-return or training-consent)"
  lobby --> lobby: "CLOSE_DIALOG"
  lobby --> lobby: "SET_BANNER"
  lobby --> error: "FATAL_ERROR"
  lobby --> lobby: "recovery:transfer-stall-cancel"
  lobby --> lobby: "recovery:clipboard-toast"
  lobby --> lobby: "recovery:ws-connect-timeout"
  lobby --> lobby: "recovery:sfu-attach-timeout"
  lobby --> lobby: "recovery:host-return-timeout"
  loading --> gesture: "NEED_GESTURE"
  loading --> playing: "CORE_READY"
  loading --> lobby: "RETURN_TO_LOBBY"
  loading --> error: "FATAL_ERROR"
  loading --> loading: "SET_BANNER"
  loading --> lobby: "recovery:teardown-forced"
  loading --> loading: "recovery:direct-fallback-sfu"
  loading --> lobby: "recovery:transfer-stall-cancel"
  loading --> lobby: "recovery:ws-connect-timeout"
  loading --> lobby: "recovery:sfu-attach-timeout"
  gesture --> loading: "GESTURE_ACK"
  gesture --> lobby: "RETURN_TO_LOBBY"
  gesture --> error: "FATAL_ERROR"
  playing --> lobby: "RETURN_TO_LOBBY"
  playing --> error: "FATAL_ERROR"
  playing --> playing: "SET_ROLE"
  playing --> playing: "OPEN_DIALOG (host && host-leave-dialog)"
  playing --> playing: "CLOSE_DIALOG"
  playing --> playing: "TOGGLE_OVERLAY (activeDialog === none)"
  playing --> playing: "CLOSE_OVERLAY"
  playing --> playing: "recovery:clipboard-toast"
  playing --> playing: "SET_BANNER"
  playing --> lobby: "recovery:teardown-forced"
  playing --> playing: "recovery:seal-timeout"
  playing --> lobby: "recovery:lockstep-absent-abort"
  playing --> playing: "recovery:direct-fallback-sfu"
  playing --> playing: "recovery:freeze-recover"
  playing --> lobby: "recovery:ws-connect-timeout"
  error --> lobby: "RETURN_TO_LOBBY"
```

## Bounded Waits (`SHELL_WAITS`)

| ID | Constant | Deadline (ms) | Recovery Event | Active Screens | Owner |
|---|---|---:|---|---|---|
| `worker-teardown` | `DEFAULT_TEARDOWN_TIMEOUT_MS` | 1500 | `recovery:teardown-forced` | loading, playing | `web/play/core-host.ts` |
| `seal-report` | `SEAL_REPORT_DEADLINE_S * 1000` | 3000 | `recovery:seal-timeout` | playing | `shared/constants.ts` |
| `lockstep-absent-bound` | `LOCKSTEP_ABSENT_BOUND_S * 1000` | 5000 | `recovery:lockstep-absent-abort` | playing | `shared/constants.ts` |
| `direct-connect-probe` | `DIRECT_CONNECT_DEADLINE_MS` | 4000 | `recovery:direct-fallback-sfu` | loading, playing | `web/transport/dual-path.ts` |
| `transfer-stall` | `DEFAULT_TRANSFER_STALL_DEADLINE_MS` | 15000 | `recovery:transfer-stall-cancel` | lobby, loading | `web/transport/resumable-transfer.ts` |
| `frame-clock-freeze` | `FREEZE_RECOVERY_MS` | 1000 | `recovery:freeze-recover` | playing | `web/workers/frame-clock.ts` |
| `core-worker-boot-ready` | `DEFAULT_BOOT_READY_TIMEOUT_MS` | 30000 | `recovery:teardown-forced` | loading | `web/play/core-host.ts` |
| `rom-hash-load` | `DEFAULT_ROM_LOAD_TIMEOUT_MS` | 15000 | `recovery:transfer-stall-cancel` | lobby, loading | `web/play/rom-loader.ts` |
| `site-meta-fetch` | `DEFAULT_SITE_META_FETCH_TIMEOUT_MS` | 5000 | `recovery:transfer-stall-cancel` | lobby | `web/play/site-meta-binder.ts` |
| `clipboard-copy` | `DEFAULT_CLIPBOARD_COPY_TIMEOUT_MS` | 2000 | `recovery:clipboard-toast` | lobby, playing | `web/play/clipboard.ts` |
| `idb-rom-library` | `DEFAULT_IDB_OP_TIMEOUT_MS` | 5000 | `recovery:transfer-stall-cancel` | lobby | `web/play/rom-library.ts` |
| `ws-room-connect` | `WS_CONNECT_DEADLINE_MS` | 10000 | `recovery:ws-connect-timeout` | lobby, loading, playing | `web/transport/room-ws-client.ts` |
| `sfu-attach-connect` | `DEFAULT_SFU_ATTACH_TIMEOUT_MS` | 10000 | `recovery:sfu-attach-timeout` | lobby, loading | `web/transport/deferred-sfu-transport.ts` |
| `host-return-wait` | `LOBBY_OWNER_GRACE_S * 1000` | 5000 | `recovery:host-return-timeout` | lobby | `web/play/room-connect-guards.ts` |
