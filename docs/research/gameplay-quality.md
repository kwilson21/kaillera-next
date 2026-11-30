# Gameplay Quality Index

GQI v1 summarizes a foreground Rollback window on one peer. The authenticated admin session list shows its score. The session summary contains the components, duration and observation counts. Starting the scheduler or returning to the foreground starts a fresh window. The score is descriptive and has no influence on simulation, transport or prediction.

| Component | Measurement |
| --- | --- |
| Forward TPS | Completions of normal, non-replay ticks per elapsed second |
| Application RTT | Latest available median peer ping in milliseconds, potentially measured during startup |
| Frame pacing | 95th percentile of elapsed time between normal tick completions, including waits and replay. The first gap starts at window creation. Whole-millisecond upper bounds are used through 255 ms, then the maximum observed gap. |
| Input stalls | Share of profiled engine ticks that waited for a remote input |
| Replay work | Main-thread replay steps per normal tick |
| Resource cost | Mean elapsed milliseconds inside the normal emulation step |

The index is 100 times the geometric mean of six component scores in [0, 1]. Forward TPS saturates at 60. RTT, pacing and step time use inverse ratios to budgets of two, one and a half, and half a 60 Hz frame, respectively. Stall share and replay work use the reciprocal of one plus the measured rate divided by 0.01 and 1 respectively. The index requires five seconds, 120 forward completions, an RTT measurement and coverage of replay work. Worker-offloaded replay leaves that component unavailable. RTT and frame completion times measure different stages from controller-to-display latency. CPU and GPU utilization are outside this index.

The meter retains counters and a 257-bin histogram in memory. Existing diagnostic summaries carry aggregates through the normal session-log path. There is no input capture or training step in GQI.

## Comparing releases

Run the same checkout of `tools/benchmark_network.py` against each locally served build. Set `KN_BENCH_ENGINE_ROOT` to that build’s checkout when it differs from the harness. Give both runs the same `--quality-rig` label for the device setup and at least three identical `--seed` arguments. Use fixed profiles, browser builds, game fixture, transport and window duration. For a pre-GQI build, use a short battle window, such as 10 seconds, so the local diagnostic tick ring covers the full window.

For a local seeded three- or four-player match, run `tests/rb-mesh.mjs` with `BENCH_GAMEPLAY_QUALITY=1` and `KN_QUERY='&tickProfile=1'`. Each player's `battlePerformance` entry contains its GQI v1 window. A missing score or a window duration that differs from the measured battle duration by more than 50 ms fails the run. Set `KN_BENCH_ENGINE_ROOT` to the served checkout when measuring a historical release.

For a local paired-arrival experiment, run a seeded mixed-battle relay trial with `--record-arrivals`. Replay its `arrival-receipts.json` (keep the sibling `arrival-start.json`) using `--replay-arrivals PATH` on both arms. Optional `--arrival-slack-frames 0..8` adds the same delay to every target in an arm. Match that value and both peers’ resulting receipt digests across arms. The manifest contains only relative input tags and receiver forward-frame numbers for tags 32–599 of the authored tape. Other battle frames lie outside that control. Original RTC packet bytes pass through the usual rollback handler. A missed deadline, bundled future tag, absent native feed, replay-phase feed, changed starting state or incomplete integrity makes the run ineligible. A replay can only delay a packet that physically arrived.

For a local three- or four-player Chromium mesh, run the matrix with `--players 3` or `--players 4`, `--config auto --native-renderer --packet-relay --exclusive` and a latency/jitter profile such as `--profile wan`. Use `--shared-uplink-kbps 256` on both builds to limit each sender across its connections during battle. The comparator reports `host` and each numbered guest (`guest-1` through `guest-3` as applicable). Each guest must agree with the host on every finalized battle frame. Every directed connection must use the relay. For each seed, both builds must negotiate the same native input delay and relay transport.

Run `python3 tools/compare_gameplay_quality.py BASELINE/matrix.json CANDIDATE/matrix.json`. The report compares each component per peer and workload. Its versioned bounds are defined in the comparator. A strict majority of seeds crossing a bound raises a regression. The exit code is 0 for pass, 1 for regression and 2 for inconclusive. Unmatched workloads, failed hash checks, failed rollbacks, recovery or incomplete GQI windows make the comparison inconclusive. Repeated controls and independently labeled release regressions are needed to estimate the detector's sensitivity and false-alert rate. With `--execution-timing` on both matrices, each peer also gets its P99 forward gap, replay-thread CPU milliseconds per forward frame and share of forward frames missing their 60 Hz deadline. The report gives each arm's median and the median of within-seed differences. These measurements are descriptive until matched repeat runs establish alert bounds.

Use `python3 tools/evaluate_gameplay_quality.py cohorts.json` to score independently labeled release pairs. Each entry in the JSON list has a distinct incident `id`, paths to its `baseline` and `candidate` matrices relative to the list, and an `expected` array. Use an empty array for a neutral comparison. For a known regression, list the peer and component observations that would detect it, for example `[{"profile":"wan","config":"dual-4","role":"guest","component":"forwardTps"}]`. An alert must match at least one listed observation. Assign the labels before running the detector. The panel needs at least 20 positive and 20 neutral release pairs, and separately reports inconclusive comparisons.
