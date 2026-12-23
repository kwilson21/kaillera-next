# Adaptive network intelligence

Classify a player's observed peer links and recommend a supported Rollback configuration. Keep classification and recommendations local by default. Use measured improvement and shared configuration safety to decide what ships.

## Predictor reference

The [stock predictor](../../build/kn_rollback/kn_rollback.c) repeats buttons and extrapolates sticks from the last two real inputs. [Input training](https://github.com/kwilson21/kaillera-next/pull/392) verifies that native replay reproduces the live rewind sequence before scoring a 750-byte lookup policy. Its [manifest](../../server/src/training_manifest.py) pins sources at 100, 250, 500, and 1,000 eligible matches, holds out contributors, and requires coverage for both games. Its [evaluator](../../server/src/training_evaluate.py) requires at least 20% fewer rollbacks while bounding failed and deep rollbacks, maximum depth and replay work. A development pilot went from 113 to 105 rewinds and missed that gate.

The separate [neural beta](https://github.com/kwilson21/kaillera-next/pull/397) compared lookup, quantized linear, 12-unit integer neural, and ensemble policies on scripted development replays and seeded simulation. One early held-out synthetic set gave 552 stock rewinds, 348 lookup, 351 linear and 344 neural. A later native stress case exposed a checksum regression in the neural candidate. The released [integer predictor](../../build/kn_rollback/kn_neural_prediction.h) keeps the stock result on low score margins or when the model would center a held C-stick. Its 22 features and 692 weights run in the local core. The beta PR reports 66-prediction p99 bursts of 0.010 ms in Chrome, 0.020 ms in WebKit on one MacBook, and 1.020 ms in Chrome with 6× CPU throttling. These were inference-only measurements. Mixed-predictor multiplayer verified exact correction, and [the play-page checkbox](https://github.com/kwilson21/kaillera-next/pull/403) defaults off. Removing the [digest-pinned model setting](../../deploy/render/README.md#deploys) disables it for new page loads. The beta scores do not establish the effect on organic player matches.

Reuse paired baseline verification, disjoint holdouts, gameplay and work budgets, small versioned artifacts, and explicit fallback. A reduction in headline cost cannot excuse a correctness regression. Keep network training separate from input training and its data.

## Data audit

| Flow | Purpose and evidence | Access and lifetime |
| --- | --- | --- |
| Browser peer probes and input transport | The [Rollback engine](../../web/static/netplay-rollback.js) measures 20 startup application RTT samples after warm-up, on startup and when the player channel is replaced. Periodic in-match probes are disabled. It tracks channel state, duplicate arrivals, per-slot input progress, prediction depth, rollback, stalls and recovery. | Operational browser state. Peer samples stay in memory until peer state is reset. Existing diagnostic summaries can leave the browser through the session-log path. |
| Session diagnostics | [Session logs](../../server/src/api/app.py) support troubleshooting and include connection and engine stats, gameplay-input audit records, identifiers and client context. [Match cleanup](../../server/src/retention.py) defaults to seven days after ordinary match end or flag resolution, and 180 idle days for unresolved flags. | Admin-key access. Cleanup tombstones the match and deletes associated records and blobs, retrying failures. The [privacy notice](../../web/privacy.html) describes other records and provider practices. These logs are outside this initiative's training inputs. |
| Existing input training | A [versioned opt-in](../../web/src/play/training-consent.ts) grants input sharing. [Capture](../../server/src/training_capture.py) scopes input and receiver timing to consenting players and cuts untrusted recovery windows. | Separate private bucket and scoped credentials. [Withdrawal](../../server/src/training_consent.py) increments the grant revision. The [store](../../server/src/training_store.py) excludes affected traces from training and sweeps revoked or expired bytes, with expiry at 18 calendar months. This grant gives no authority for network research. |
| Network baseline lab | The two-player harness uses scripted controllers and aggregates application RTT quantiles, battle-window counters and tick-profile samples. The harness runs separately from the shipped page. | Lab browser memory and operator-local harness outputs. Run with a local server and local database. Network summary fields contain numeric aggregates and a delay label. Existing harness logs and screenshots are separate artifacts. Delete the lab output directory and local database when the experiment no longer needs them. |
| Local connection grade shadow | On an opted-in loopback tab, an active two-player Smash battle with reliable and unreliable input channels contributes arrival intervals and temporary newest frame tags. It reuses startup RTT and diagnostic step timing. | In-memory windows last about ten seconds. A local pause, recovery, source change, leaving the battle, hiding the tab or opt-out discards the window and report. A grade expires after twelve seconds without evaluation. Only the local console can read the rule version and grade. |

Application RTT includes scheduling on both browsers. An IQR filter is useful for baseline delay but can discard the tail relevant to instability. Evaluate a selected ICE candidate-pair RTT where present. The lab reads candidate references to find the pair and exports only candidate types and RTT. DataChannel message totals and redundancy counters cannot measure underlying network packet loss. Measure fast-path delivery gaps and burst lengths only if redundancy-aware application counters or a narrowly scoped probe can estimate them. Treat that signal as application delivery, with a missing value when unsupported. The selected ICE pair RTT is based on STUN connectivity checks. [WebRTC Statistics API](https://www.w3.org/TR/webrtc-stats/#dom-rtcicecandidatepairstats-currentroundtriptime) Validate arrival spacing against sender cadence and local visibility, CPU step cost and scheduler gaps. Keep performance attribution and network classification separate. Count rollback work, depth, stalling and recovery as outcomes and only use past windows of these signals as predictive features.

If local results justify centralized improvement, add a separate, default-off, versioned grant and update the privacy notice before enabling any upload. Define and test an allowlisted aggregate schema, authorized session scope, access and revocation, storage cap, retention and physical deletion with an in-flight withdrawal race test. Choose retention from the evaluation cycle and document it before deployment. Keep chat, ROM data, input values, screenshots, addresses and unrelated identifiers outside the schema. Existing consent for input prediction, diagnostics or images gives no network-training grant.

## Baseline experiment

**Hypothesis.** Delay labels cannot identify degraded gameplay independently of host configuration and emulator load. A different match delay may reduce rollback work at a measurable responsiveness cost.

**Control.** At `61e0ba44`, Auto uses IQR-filtered application RTT. It estimates frames from half the median plus the filtered tail and one frame, subtracts a four-frame rollback budget, and considers the worst peer link. The engine ceiling is 12 frames and the [lobby control](../../web/src/play/delay.ts) offers 1–9. The UI derives its quality label from the effective delay. The host announces the match delay and input transport before guests arm. Saved games keep their saved delay. The demo's live retune is outside the candidate surface.

Use the two-player harness with a local build and a locally supplied Smash 64 ROM. Chrome on an Apple Silicon Mac, software GL, two browsers on the same machine. `LAT` is per direction and `JITTER` is the upper bound of uniform added delay. The reference profiles keep per-channel order. The `unordered-jitter` profile applies the same delay distribution as `wide-jitter` and allows later fast input packets to arrive first when their RTCDataChannel is unordered. Each active fast sender must record a jitter-induced overtake during the battle window. Seeds fix the random streams. Browser scheduling and different message counts can change which messages draw which jitter values.

```sh
KN_URL=http://127.0.0.1:27888 KN_ROM=/path/to/local-game.z64 \
  OUT=/tmp/kn-network-baseline NETWORK_BASELINE=1 NETWORK_SEED=430 BATTLE_SEED=543 \
  LAT=50 JITTER=20 BATTLE_SECONDS=16 KN_QUERY='&knperf=light&tickProfile=1' \
  node tests/rb-two-player.mjs
```

Repeat with `BENCH_FRAME_DELAY=4` to compare one supported setting through the existing host-announced start path. This substitutes the host's start calculation in the harness. Both peers must report the requested effective delay. The harness checks finalized gameplay and game-state hashes with its existing coverage requirement. Its `networkBaseline` record excludes menu rollback counts, reports the retained subset of tick-profile samples in the measurement window, and preserves missing observations. Configured delay is a responsiveness cost in frames. It does not measure controller-to-display latency.

Pass `--execution-timing` to the local Chromium matrix to collect each peer's
P99 forward completion interval, frames completed after their scheduled
60 Hz slot ended, and main-thread CPU and elapsed milliseconds in replay ticks.
The main-thread clock comes from Chromium tracing; incomplete marks fail the run.

Recorded on the same Mac with seeds 430 and 543. Rollbacks and replay ticks are host/guest counts during the measurement window.

| LAT / JITTER (ms) | Match delay | Rollbacks | Replay ticks | Game fps | Finalized battle hashes |
| --- | ---: | ---: | ---: | ---: | ---: |
| 5 / 2 | 1 (Auto) | 17 / 17 | 45 / 59 | 51.7 / 51.7 | 861 |
| 50 / 20 | 4 (Auto) | 27 / 24 | 49 / 65 | 51.0 / 51.4 | 836 |
| 50 / 20 | 4 (fixed) | 20 / 27 | 54 / 86 | 50.7 / 51.0 | 831 |
| 95 / 35 | 6 (Auto) | 40 / 25 | 83 / 54 | 48.5 / 48.6 | 807 |
| 50 / 20 | 2 (fixed) | 41 / 43 | 104 / 83 | 47.5 / 47.7 | 786 |
| 50 / 20 | 4 (fixed repeat) | 29 / 17 | 89 / 29 | 50.7 / 50.9 | 829 |
| 5 / 2, guest interval cap | 1 (Auto) | 27 / 25 | 68 / 66 | 54.9 / 54.7 | 1,767 |

All seven runs had full battle-hash coverage, zero gameplay or game-state mismatches, and zero failed rollbacks, stall ticks or battle-window resyncs. At 5 / 2, the guest's application RTT p95 was 273.75 ms while its p50 was 17.46 ms. Its normal engine step p95 was 30.5 ms. This sample does not distinguish sender scheduling, receiver scheduling and transport effects. The 50 / 20 runs at four frames varied in rollback and replay counts. The two-frame run saved about 33 ms of configured delay and produced 84 rollback events across both peers, versus 46–51 at four frames. More replications and other link and device profiles are needed to choose a policy. The guest's 30 Hz interval cap was armed, and its simulation still ran at 54.7 fps. That experiment didn't establish a CPU-only control.

## Transport and CPU controls

**Hypothesis.** Dual input can limit replay work when ordered app messages wait behind a held one, even with intermittent fast-path loss. A CPU-only fault can lower game fps on both peers and increase rollback work without injecting a network fault.

The following local benchmark starts a four-message fast loss burst with 5% probability on eligible fast messages and holds every 30th ordered input by 100 ms. Both peers run at four frames of delay. `BENCH_TRANSPORT` uses the existing host announcement. Repeat with `reliable` to exercise the same ordered fault with no fast copies. These are app-level faults before SCTP, and do not model lower-layer packet loss, retransmission or congestion control.

```sh
KN_URL=http://127.0.0.1:27888 KN_ROM=/path/to/local-game.z64 OUT=/tmp/kn-network-dual \
  NETWORK_BASELINE=1 NETWORK_SEED=763 BATTLE_SEED=543 BATTLE_SECONDS=16 \
  LAT=50 JITTER=20 BENCH_FRAME_DELAY=4 BENCH_TRANSPORT=dual \
  BENCH_FAST_LOSS_RATE=0.05 BENCH_FAST_BURST_LENGTH=4 \
  BENCH_ORDERED_HOLD_EVERY=30 BENCH_ORDERED_HOLD_MS=100 \
  KN_QUERY='&knperf=light&tickProfile=1' node tests/rb-two-player.mjs
```

| Condition | Fast messages dropped (host / guest) | Ordered messages held (host / guest) | Replay steps (host / guest) | Game fps (host / guest) | Finalized battle hashes |
| --- | ---: | ---: | ---: | ---: | ---: |
| Dual | 128 / 169 | 28 / 28 | 41 / 53 | 52.0 / 52.0 | 866 |
| Reliable | 0 / 0 | 29 / 29 | 70 / 65 | 51.7 / 51.5 | 856 |
| 5 / 2 ms, 4× guest CPU slowdown | 0 / 0 | 0 / 0 | 195 / 0 | 41.7 / 41.5 | 698 |

All three runs had full battle-hash coverage, no gameplay or game-state mismatches, and no failed rollbacks or resyncs in the battle window. Dual used fewer replay steps in this pair. Replicate on other seeds and check genuine transport impairment before drawing a policy conclusion.

The CPU control uses `BENCH_GUEST_CPU_RATE=4` on Chromium, the 5 / 2 ms link and the same seeds as the original 5 / 2 run. It reduced rates from 51.7 fps on both peers to 41.7/41.5 and raised host rollbacks from 17 to 41, while the guest had zero. The delay label remained Excellent on both. Rollback counts and frame rate alone cannot identify a degraded link. Start and end RTT sample aggregates were the same during these runs, so they cannot establish in-match stability.

The [matrix runner](../../tools/benchmark_network.py) expands selected profiles, configuration choices and seeds, then runs one match at a time in a seeded trial order. It writes an aggregate JSON manifest alongside private per-run artifacts. The manifest records the harness checkout, harness source digests, server version and served engine fingerprints. The runner records the ROM digest and launched browser build. After each trial it rechecks the harness, served engine and local fixture fingerprints and checks that the browser build still matches. Input arrival summaries record bounded per-channel gap percentiles without reading controller values. The gaps include browser scheduling and transport behavior. To compare two delays on a WAN, high-jitter link and slowed guest, use the same local server and ROM:

```sh
python3 tools/benchmark_network.py --out /tmp/kn-network-matrix \
  --profile wan --profile tail-jitter --profile guest-cpu \
  --config delay-2 --config delay-4 --seed 8121
```

Set `KN_URL` and `KN_ROM` in the environment. Keep the manifest for evaluation and delete raw logs once their diagnoses are resolved. The trial exit, finalized hash coverage and mismatch counts are recorded with the outcomes so a failed trial cannot qualify a candidate.

The initial seed-8121 sweep passed all six local Chrome trials. Values combine replay steps across both players and show the slower player's game fps.

| Profile | Two frames, replay steps / fps | Four frames, replay steps / fps |
| --- | ---: | ---: |
| 50 / 20 ms WAN | 174 / 50.2 | 88 / 52.2 |
| 30 / 90 ms tail jitter | 210 / 48.5 | 110 / 50.8 |
| 5 / 2 ms with 4× guest CPU slowdown | 169 / 41.1 | 192 / 43.0 |

The six runs compared 4,534 finalized battle hashes with full coverage and no mismatches. Four frames reduced replay work under the two network profiles and added about 33 ms of configured input delay. The CPU-control runs stayed below 44 fps at both delays. These cases support keeping the device observation separate. The trials are too few to estimate out-of-family performance or calibrate a classifier.

For timing-sensitive matrices on macOS or Linux, add `--exclusive` to reserve a turn before fingerprinting the running server. Updated benchmark runners share one reservation across a clone's worktrees. Use the existing timing checks for overlap from browsers or tools outside that reservation.

### Input arrival deadlines

Use `--arrival-deadlines` on the network matrix to score forecasts three normal ticks before an input's first forward use. The receiver observes remote frame tags at native admission, including redundant history. It records aggregate counts and excludes discontinuous forward windows, recovery and failed rollback. The fixed forecast extrapolates from the latest admitted tag at 60 Hz. The adaptive forecast updates its per-tag interval with weight 1/8 on each new high-water mark. Both use the same three-frame time budget.

The local probe also forecasts from the last scored first-use outcome when the target is still missing, starting each window with the nominal forecast. On fresh held-out simulated sessions (293,580 forecasts), this rule made 6,478 errors versus 24,073 nominal with ordered fast delivery, and 7,535 versus 25,879 when fast delivery could reorder. On the metro-mixed family it worsened by 0.55 and 0.17 percentage points, respectively. Selecting the best of the three rules on the last 32 completed forecasts made more errors overall than using the last outcome alone. On native runs the probe counts scored late tags that subsequently reached the input feed, those admitted for a correction, and how often the last-outcome rule anticipated them. Repeated receipts count once. Tags unresolved at the window boundary remain outside the correction count. These simulations do not measure stall reduction.

The probe also asks whether a missing target was already known to have been authored (a later tag had arrived), whether it was still absent at use and whether the measured lead time could accommodate the sampled application RTT. Only the still-late known holes could be rescued by a request at that decision point. The RTT check is an estimate. A request and response may encounter different queueing.

`node tools/simulate_network_quality.mjs --compare-arrival` runs the same probe with seven earlier tags on the fast copy and just the header on the ordered copy. Its scheduled channels preserve order and the receipt clock advances at receiver ticks. Across 293,580 forecasts on five held-out families, observed cadence made 45,275 late/on-time errors against 50,531 at fixed cadence. Development errors increased from 36,171 to 57,094. All held-out gains came from the intermittent family. Neither partition produced a known hole three ticks early. These results give no basis to add speculative traffic on such links.

Two native Chromium matches on an M4 Mac used the same dual-4 configuration, relay and seed 73701. Across 2,389 three-frame forecasts, the WAN host received all 597 tags after their first forward use. The WAN guest and both LAN peers received all 1,792 tags on time. Fixed cadence made zero errors and the adaptive estimate made one. None of the four peer observations found an early hole. All 1,190 finalized battle frame pairs matched at full coverage. This asymmetric result covers one seeded profile pair and does not establish a reduction in stalls or disruptions.

The version-2 probe also checks which of the same tags were missing one or two normal forward ticks before first use. It reports additional late tags at each supported lower delay on the original arrivals and tick schedule. Use direct delay sweeps to measure replay and pacing. A lower delay can deepen already-late inputs even when few new tags miss their deadline.

With the four-frame reference, `--compare-arrival` measured independent synthetic scenario families. Each row contains 58,716 scored first uses.

| Profile | Already late | Additional at three frames | Additional at two frames |
| --- | ---: | ---: | ---: |
| Wired | 0 | 0 | 56 |
| WAN | 23,316 | 16,210 | 33,304 |
| Metro mixed, held out | 29,069 | 16,971 | 28,184 |
| Cross-region, held out | 58,716 | 0 | 0 |

The first version-2 LAN match at four frames scored 1,434 input uses and found no additional late input at either offset. Both players matched all 726 finalized battle frames. Another match shared the host, so this run verifies the live measurement and stays outside timing comparisons.

## Direct comparison with Auto

Use a fixed-delay sweep to measure the gameplay effect of delay on the same profile and seed. The evaluator requires both peers to arm the requested delay and the same transport in both arms. It applies the existing hash coverage, recovery and timing gates before comparing replay work, stalls, local input timing and capture cadence.

```sh
python3 tools/benchmark_network.py --out /tmp/kn-fixed-delay --profile lan --profile wan \
  --config dual-4 --config dual-2 --seed 6904 --order-seed 6904 --seconds 26 \
  --native-renderer --packet-relay --input-timing --presentation-timing
python3 tools/evaluate_network_delay.py /tmp/kn-fixed-delay/matrix.json \
  --fixed-delay-pair dual-4 dual-2 --out /tmp/kn-fixed-delay/evaluation.json
```

For a separate rendered comparison, run both arms with `--composited-frames`. The report counts differences in the same emulated frame when one peer's fighter state was corrected. The upper bound also counts uncaptured eligible corrections to expose capture gaps. Geometry or timeline changes invalidate this measurement. Use the unchanged-fighter frame count as a control and keep these results separate from input timing gathered without compositor capture.

Paired loopback trials compared the current Auto policy to a four-frame control under the same seed and profile. All six passed with full battle coverage and 4,934 matching finalized hashes.

| Profile and seed | Auto delay / slowest peer fps / replay steps | Four-frame control fps / replay steps |
| --- | ---: | ---: |
| 30 ms one-way, up to 90 ms jitter, 6841 | 8 / 50.1 / 35 | 50.7 / 106 |
| 30 ms one-way, up to 90 ms jitter, 1931 | 6 / 51.1 / 59 | 53.0 / 93 |
| 95 ms one-way, up to 35 ms jitter, 6841 | 7 / 50.4 / 112 | 47.8 / 206 |

On the jitter profile, four frames removed 33–67 ms of configured delay at similar simulation rates and increased replay steps. On the higher-latency profile it removed 50 ms of configured delay while reducing frame progress and raising replay work. The comparison identifies a narrow opportunity to reduce Auto's delay on some paths. It measures configured delay, simulation rate and replay work on one machine. Controller-to-display delay and visible corrections still need separate-device checks before selecting a policy.

## Start-only delay candidate

The first selector hypothesis uses startup RTT already collected for Auto. Every player link must have at least 20 finite positive samples and an RTT median at or below 200 ms. At least one link must have an interquartile range of at least 32 ms. When current Auto resolves to six through eight frames, the candidate proposes two fewer. The thresholds cover the earlier jitter wins and exclude the earlier higher-latency loss. Fixed and saved delays are protected. Missing evidence retains the ordinary choice.

The start-selector rules check the two-frame reduction against the unchanged Auto baseline and the current proposal generation. Two independent guests adopt the host's committed delay when admitted, including after a selector change or disable. The engine start protocol covers message delivery, arming and zero-delay rearm.

The loopback harness first runs `selector-shadow`, which records the proposal and arms both peers at the current setting. The paired `selector-lab` configuration lets the test host use the proposal at the existing negotiation boundary. Both paths require the native engine on each peer to arm at the recorded delay. The classifier is independent of this policy.

To exercise the actual startup path, opt in from the loopback host's page with `knDelayShadow(true)` before starting an Auto Rollback match. `knDelayShadow()` reads only the rule version, usual delay and proposal. A result is cleared at match teardown, on page exit, or with `knDelayShadow(false)`. The host broadcasts and arms with its normal delay. `BENCH_DELAY_POLICY=browser-shadow` runs this developer tool through the two-player harness.

Two real-ROM Chromium matches matched 1,424 finalized frames at full coverage. The host and guest armed at two frames in seed 6845 and ten frames in seed 6831. Both shadow suggestions matched Auto. The guest had no report, and opt-out cleared the host's report. The harness found no report field in the sync logs or outbound HTTP and WebSocket payloads it checked. A browser load on a non-loopback hostname had no shadow control. With native rendering and verified TURN on both ends, a repeat of seed 6831 proposed six frames while both peers armed at the ordinary eight. It matched all 947 finalized battle frames at 59.9 / 60 fps.

The trial compares resolved delay, worst-peer simulation rate, replay work and synchronization on fresh seeds. A candidate run with mismatches, failed rollbacks, recovery or a simulation rate more than 2 fps below its paired Auto control cannot support promotion. A pair where the rule retains Auto is a fallback control. Application RTT includes scheduling, and one-machine frame rates and replay counts cannot establish controller-to-display improvement or visible correction quality.

Run `tools/evaluate_network_delay.py MATRIX.json --paired-matrix --out REPORT.json` to compare a seeded shadow/apply sweep. The report checks both peers' committed delay and finalized hash coverage, separates pairs whose Auto delay changed, and reports the worst peer's fps, replay work per second and input-stall share. These are simulation and replay measures.

Native-renderer seeds 6821 and 6822 ran both selector modes on tail jitter and high latency. All eight trials matched 8,763 finalized frames and sustained 60 fps on both peers. The selector retained Auto everywhere. Three pairs had the same Auto delay, and one high-latency pair independently resolved to six in shadow and five in apply. Replay-rate differences in the three unchanged-delay controls ranged from −3.22 to +1.11 steps per second. These trials verify fallback under these links and give a first estimate of repeat-measurement variation.

Four wider-jitter runs at 44 ms one-way with up to 94 ms extra jitter matched 4,302 finalized frames at 60 fps on both peers. Seed 6830 exceeded the median RTT guard in both modes. The selector reduced the applied run from its own Auto value of seven frames to five in seed 6831. The shadow run independently resolved to eight. Both pairs are excluded from estimates of the policy's effect because their Auto values differed.

The paired report now requires full finalized coverage and agreement on both Auto and the proposed delay. With `--input-timing --presentation-timing`, it requires valid samples on both peers and reports changes in input timing, capture gaps, and missed callbacks. The capture probe measures submission timing on the same machine.

Four native TURN trials on `wide-jitter` (38 ms one-way, up to 94 ms extra jitter) matched all 6,254 finalized frames with full coverage. Seed 6872 agreed on Auto seven but proposed five in shadow and seven in apply, so it is excluded from the benefit estimate. Seed 6873 proposed four in both runs from Auto six. Both peers sustained 60 fps. Applying four lowered median input-to-write time by 31.6 ms on the host and 33.9 ms on the guest. Total replay work rose from 4.58 to 9.42 steps per second with no change in stall share. Capture-gap p95 rose by 0.69 and 1.15 ms. This is one admitted comparison on one Mac. Repeat across independent links and devices before a rollout decision.

Before trials on seeds 6875 and 6876, the lab repeat margins were 25 ms minimum median gain on both peers, at most 2 fps loss and 2 ms p95 capture-gap increase, at most 0.5 percentage points more missed callbacks and 1 point more stall share, and at most eight additional replay steps per second across both peers. For a comparable delay reduction with both timing probes requested, the paired report checks these limits and lists exceeded or missing measurements. A pass requires every measurement.

All four repeat matches passed with 6,207 matching finalized frames, exact coverage, and zero unmatched input edges. Seed 6875 agreed on Auto eight and proposed six in shadow and eight in apply. Seed 6876 resolved to Auto six in shadow and seven in apply. Neither pair qualified for a benefit estimate or a margin comparison. Startup probe variation remains a deployment gate.

The evaluator uses exact compared-frame and battle-span counts, rejects unmatched edges, and includes delivered callbacks at the end of a burst in the missed-callback denominator. Old capture records still support missed-count comparisons. Rechecking the earlier seed 6873 with its preserved span and input counts retains the measured timing reduction.

Repeating seed 6873 with the corrected counters matched all 3,132 finalized frames and recorded zero unmatched edges in both trials. It resolved to Auto seven in shadow and six in apply, so it cannot replicate the original benefit estimate. Across these five pairs, one admitted reduction met every available margin and four pairs disagreed on the starting decision. The admitted pair predates the burst-callback counters, so its missed-callback share could not be compared for either peer.

The two pairs that agreed on Auto crossed the selector's 200 ms median RTT guard. The shadow and apply medians were 196.5 and 203.2 ms in seed 6872 and 197.8 and 202.7 ms in seed 6875. Both observations were comfortably above the 32 ms jitter minimum. In the other two rejected pairs both observations passed the RTT and jitter guards, but Auto moved by one frame. These are two distinct sources of startup decision variation to measure on an independently impaired link.

Four exploratory matches used relay-only shaping with the 70 / 45 ms normal packet-jitter profile. All 6,257 finalized battle frames matched at full coverage. Auto was eight in shadow and nine in apply for seed 6880, and twelve in shadow and eight in apply for 6881. The first pair also failed the checkout identity check, and the relay queue counters carried over between starts. These matches show startup disagreement under packet shaping. They contribute no paired timing estimate.

Use `--startup-fixture` with `selector-shadow` and `selector-lab` to estimate the effect of seven versus five synchronized frames with the same synthetic startup observation. This reuses the mesh late-join fixture and keeps the actual gameplay path and measurements. The matrix and paired report record fixture use. An estimate from this mode applies to the two tested settings under that path. Live startup decision repeatability is evaluated on independent observations.

The fixed observation plan uses 26-second battles on a local TURN relay with 60 / 35 ms normal packet jitter in seed 6883 and 70 / 45 ms in seed 6884. Run shadow first in 6883 and apply first in 6884. Use the input timing, presentation, stall and replay margins specified above and require full finalized hash coverage. This tests the two-frame trade-off under packet shaping without selecting comparisons based on the startup probes.

In seed 6883 both peers used the intended seven and five frames and stayed at 60 fps. All 3,126 finalized battle frames matched. Median input-to-write time moved from 116.6 to 83.9 ms on the host and from 115.9 to 84.0 ms on the guest. Another browser match ran on the same Mac during the five-frame arm. Exclude this pair from the margin comparison.

Seed 6884 matched all 3,131 finalized battle frames at 60 fps. Median input-to-write time moved from 117.3 to 83.9 ms on the host and from 117.1 to 83.0 ms on the guest. Both arms overlapped another browser match on the same Mac. The paired report excluded both seeds from qualification.




A separate fixed-delay sweep on the earlier tail-jitter profile compared Auto at five frames against four fixed frames. All four runs sustained 60 fps on both peers and matched 4,313 finalized frames with full coverage. Total replay work changed from 121 to 126 steps on seed 6821 and from 103 to 129 on seed 6822. Four frames removed 16.7 ms of configured delay. Neither pair measures display latency or visible correction frequency.

On a loopback test with scripted play, add `--presentation-timing` to the matrix to compare how each setting affects the local capture video's submission intervals. The lab reuses the canvas cadence probe during the battle and closes its track before reporting. It keeps only callback counts, recent gap p95 and worst gap. The video stays on the lab page. The probe can affect scheduling, and its callbacks measure the local capture video rather than controller-to-display latency or individual visible corrections. Use the same probe in both configurations and check callback loss alongside the intervals.

Four native-rendering tail-jitter trials matched 4,311 finalized frames with full coverage and sustained 60 fps on both peers. Values below show Auto versus four frames. The timing columns use the higher of the two peers' measured gaps, and counts sum both peers.

| Seed | Delay frames | Replay steps | p95 capture gap (ms) | Maximum capture gap (ms) | Missed callbacks |
| --- | ---: | ---: | ---: | ---: | ---: |
| 6848 | 7 / 4 | 134 / 171 | 23.52 / 21.20 | 39.57 / 36.09 | 16 / 14 |
| 6849 | 6 / 4 | 77 / 170 | 20.58 / 21.16 | 29.02 / 36.18 | 2 / 18 |

Four frames reduced configured input delay by 50 ms and 33.3 ms. Capture cadence improved in the first pair and regressed in the second. Replay work rose in both. The experiment measures a presentation trade-off, and the increased missed callbacks in the second pair weaken the p95 comparison. Reproduce on other devices and measure controller-to-display latency before choosing a policy.

The local `--input-timing` comparison measures elapsed time between sampling a scripted A-button edge and the first forward tick that writes it at the negotiated delay. It uses the existing native input trace and keeps only matched and unmatched counts and latency percentiles. The temporary marks contain a frame number and local clock value. A run with recovery, failed rollback, or fewer than five matches per peer cannot qualify. This interval excludes device sampling before the browser and rendering after the input write.

At tail-jitter seed 6860, both four- and six-frame native matches sustained 60 fps and matched 2,874 finalized frames with full coverage. At four frames the host and guest medians were 66.07 and 66.45 ms. At six frames they were 99.47 and 98.77 ms. Each configuration matched five host and seven guest edges with none unmatched. Four frames increased total replay steps from 123 to 161, while the higher capture-gap p95 moved from 22.43 to 20.18 ms in this pair.

At tail-jitter seed 6861, Auto resolved to six frames. Fixed four measured 69.07 / 66.79 ms at the median, compared with 99.33 / 100.81 ms for Auto. All 28 edges matched, both matches held 60 fps, and all 2,875 finalized frames matched. Fixed four raised total replay steps from 125 to 147. Worse-peer capture-gap p95 was 20.58 ms at four and 24.00 ms at six. These two loopback pairs establish the sampling-to-write cost of the extra frames on this Mac.

The first seed-4901 shadow and apply pairs used the current fixed-delay negotiation from `2caf38ab`. These are scripted one-machine sessions with two real ROM instances.

| Network profile | Shadow applied / proposed | Lab Auto / applied | Worst-peer fps, shadow / lab | Replay steps, shadow / lab |
| --- | ---: | ---: | ---: | ---: |
| 30 ms one-way, up to 90 ms jitter | 6 / 4 | 7 / 5 | 53.4 / 52.3 | 61 / 74 |
| 95 ms one-way, up to 35 ms jitter | 6 / 6 | 6 / 6 | 52.4 / 52.9 | 144 / 134 |

All four runs compared 3,342 finalized battle hashes with full coverage and no mismatches, failed rollbacks or resyncs. In the jitter pair the rule removed two frames from the applied run's own Auto calculation. The measured difference against its paired control was one frame because startup probes varied between runs. A separately selected fixed seven-frame delay held at seven on both peers with 640 finalized hashes matched.

A first 50-second peer-disconnect run recovered but had 77.7% hash coverage, below the harness's 80% gate. At 75 seconds the shadow and applied runs both passed. The applied run held its five-frame start through guest reconnect and resync. Both runs matched all eligible finalized hashes, 3,409 at 86.4% coverage in shadow and 3,380 at 86.7% coverage with the rule. The harness excluded the proven disconnected windows. These checks support start and reconnect safety in that lab setup. Separate devices, late join and visible-correction measurements remain qualification gates.

### Late-join delay agreement

Run the existing mesh harness with `PLAYERS=3 LATE_JOIN=1 BATTLE_SEED=6811 BENCH_PACKET_RELAY=1 BENCH_DELAY_POLICY=shadow` against the same local relay. Repeat with `BENCH_DELAY_POLICY=apply`. The harness checks that every native engine init used the host's committed delay and that all active links used the relay, in addition to its applied-input and hash checks around admission.

Both runs on the 60 / 35 ms relay profile resolved Auto to four frames and exercised fallback. All three engines used four frames, and both host–guest pairs matched all 150 finalized frames in the admission window in each run. Every peer applied 91 non-neutral tags from the late joiner.

`BENCH_DELAY_FIXTURE=1` supplies a reproducible eligible observation to the same host decision before three real browser engines start. The policy proposed five frames from seven. The shadow run armed all three engines at seven and the apply run armed all three at five. Every host–guest pair matched all 150 admission frames in both runs. The apply run compared 2,913 battle frames with the starting guest and 943 with the late joiner. This tests the handoff after a reduction. The startup observation is supplied by the fixture, so the value of the policy on a measured path remains a separate experiment.

The native-rendering repeat on the merged harness again armed all three engines at five frames and ran at 60 fps per player. The host compared 1,697 finalized battle frames with the starting guest and 1,394 with the late joiner, with full coverage and zero mismatches. Both pairs matched all 150 admission frames, and all peers agreed on 156 joiner input tags.

### Simulated selector comparison

```sh
node tools/simulate_network_quality.mjs --compare-delay > /tmp/kn-delay-data.json
python3 tools/evaluate_network_delay.py /tmp/kn-delay-data.json --out /tmp/kn-delay-result.json
```

The simulator reuses the classifier's link scenarios. For each later window it compares Auto with one or two fewer frames on the same synthetic arrivals. Among choices introducing no additional timeout or missed visible rollback deadline, it favors the lowest delay whose additional potential replay is at most one step per four input deadlines. This deliberately counts every late input as potential replay. It is a stress bound for comparison, not observed engine work. It cannot verify synchronization or price controller-to-display delay.

| Selector | Changed / 560 held-out windows | Exceeded simulated budget | Changed / 140 CPU controls |
| --- | ---: | ---: | ---: |
| Current Auto | 0 | 0 | 0 |
| Start-only rule | 30 | 30 | 0 |
| Learned lookup | 0 | 0 | 0 |
| Linear regression | 0 | 0 | 0 |

The all-late-input bound admitted zero reductions in 700 development windows, so a learned policy could only reproduce Auto. A sensitivity run priced one in four late inputs as replay work, with the same deadline and timeout gates. This gave the learners 225 development windows with savings. On the held-out families, the lookup saved one frame in 35 windows without exceeding that proxy budget. Regression exceeded it on 45 of 130 changes, and the deterministic rule exceeded it on 25 of 30 changes. Both replay assumptions are synthetic. Their different results show why the learned candidates need real match comparison before rollout.

### Native fixed-delay replay

Run [the offline benchmark](../../tools/benchmark_native_delay.py) with two-player lab summaries from matches with full battle-hash coverage. It uses measured startup RTT p50 and p95 from each receiver to shape synthetic arrivals, assumes symmetric paths and independent packet ages, and generates its own controller inputs. It runs the stock predictor and compares corrected input history with an on-time reference for each delay. Passing requires identical history and zero failed rollbacks.

```sh
PYTHONPATH=server uv run --project server python tools/benchmark_native_delay.py \
  "$LAB_RUN"/{lan,wan,high-latency}-dual-4-6823/summary.json --out /tmp/kn-native-delay.json
```

Each profile has 16 receiver trials across eight synthetic seeds, each simulating 26 seconds of authored inputs. Five frames save 33 ms of configured delay at 60 fps.

| Lab RTT profile | Pass at 5 / 7 frames | Median replay steps at 5 / 7 among passing pairs |
| --- | ---: | ---: |
| LAN, 18–19 ms median | 16 / 16 | 0 / 0 |
| WAN, 126–133 ms median with a 321–324 ms p95 | 0 / 3 | — |
| High latency, 228 ms median with a 262–268 ms p95 | 16 / 16 | 208 / 40 |

The LAN profile admitted the lower delay. The stable high-latency profile incurred over five times the replay work at five frames. Neither delay passed every broad-tail WAN trial. This benchmark measures replay work under the modeled arrivals. Browser tests still measure game-state agreement, stutter and pacing.

## Classifier qualification experiment

The loopback harness separates an early observation from a later engine outcome. The paired windows use the same page clock and a fixed reference of four frames with dual input. The candidates use earlier RTT and arrival-gap quantiles, step cost and, for the pacing comparison, forward progress. The later window measures actual replay depth, forward progress, input stall, timeout and resync. Counter resets, missing coverage and failed integrity runs are excluded. Explicit guest CPU controls are scored separately as abstentions.

The provisional grades use engine outcomes. Excellent covers replay depth p95 of one frame or less. Good covers up to the existing four-frame budget. Fair covers the remaining visible rollback range through seven frames. Poor covers frequent input stalls, deeper or failed replay, or progress below 30 fps with at least a seven-frame forward gap and normal median step cost below one frame slot. Unstable covers a stall timeout or resync in a controlled link trial. These labels need more calibration. Few replays make the tail sensitive to one event, and a receiver cannot always attribute remote scheduling effects from arrival timing.

```sh
node tools/simulate_network_quality.mjs > /tmp/kn-quality-data.json
python3 tools/evaluate_network_quality.py /tmp/kn-quality-data.json --out /tmp/kn-quality-result
```

To add real-ROM evaluation, run the matrix with `--quality-windows --config dual-4` and pass its manifest with `--matrix`. The generated report contains class precision and recall, confusion, calibration, abstention, stability and Python timing. The artifact records the training configuration, dataset digest and ordered feature schema. The generated dataset and model artifacts matched byte for byte on repeat. Those artifacts are kept local.

Start with synthetic development examples shaped by measured lab aggregates. As eligible measured windows accumulate, increase their share in training and compare synthetic-only, mixed and measured-only fits on the same untouched real matches. Split by match, link profile and device before calibrating the generator or fitting a model. Keep generated outages and device controls for targeted stress tests. Contributions from live sessions require separate opt-in before collection.

| Candidate | Synthetic accuracy | Synthetic Good recall | Real-ROM correct / 8 |
| --- | ---: | ---: | ---: |
| Current delay label | 39.6% | 38.8% | 2 |
| Statistical heuristic | 60.2% | 61.2% | 1 |
| Lookup table | 57.7% | 26.5% | 0 |
| Depth-three tree | 70.5% | 0% | 0 |
| Integer linear | 45.5% | 0% | 2 |
| Eight-unit integer neural | 37.3% | 24.5% | 0 |

The simulator held out five entire scenario families with 560 graded windows and 140 device controls. It uses the same message scheduler as the browser harness and derives potential replay and stall from deadlines. It does not reproduce actual input correction, engine pacing or SCTP. The lossy-network heuristic abstained on 135 of 140 synthetic CPU windows, but every candidate graded both CPU windows in the real-ROM check. Two-window hysteresis reduced the heuristic's changes from 15 to five across 427 adjacent windows with stable truth.

Add `--browser-cases` to the evaluator and pass `models.json` and `browser-cases.json` to [the browser benchmark](../../tools/benchmark_network_inference.mjs). It checks both integer kernels against Python on 559 unique held-out vectors. Chromium 158, Chromium at 4× CPU slowdown and WebKit 27.2 matched every score on one Apple Silicon Mac. The p99 of 128 batch averages was 0.29 / 0.59 µs per linear / neural inference in Chromium, 1.17 / 2.05 µs at 4×, and 0.98 / 0.98 µs in WebKit. Each batch runs 1,024 prequantized inferences.

Add `--html /tmp/network-inference.html` to run those same kernels on a device without Playwright. Generate the fixtures from the synthetic simulator and omit `--matrix` and `--train-native-matrix` from the evaluator. Open the generated page offline, select **Run benchmark**, and record the device and browser version with the displayed report. The page embeds the probes and synthetic vectors and blocks network requests. The report includes model and vector hashes.

On Chromium 158, `--heap` measured about 1,031 bytes for the lookup, 799 for the tree, 339 for the linear model and 835 for the neural model. It compares live V8 heap after garbage collection with 4,096 independently parsed copies retained and then released. Five fresh pages per model returned the same estimates. Empty-holder baseline drift was under two bytes per copy. This measures parsed model data on one Mac. Inference allocations, feature extraction, per-peer state and measurements on other physical devices remain open.

Five second-pilot real-ROM trials passed integrity at full hash coverage. The long blackout stayed near 20 fps and had no sampled input stalls. Adding forward progress correctly marked both windows Poor in that controlled condition. A stronger blackout produced six guest integrity events and failed admission despite zero mismatches in the 140 finalized hashes it could compare. The valid real-ROM windows cover Good, Fair and Poor. No candidate qualified. The synthetic accuracy gains did not transfer to the measured browser outcomes. Separate CPU pressure from network effects and broaden the real-ROM outcome set before considering another fit.

### Packet-layer and device controls

Point the loopback game server at a disposable local TURN service. `BENCH_PACKET_RELAY=1` makes each browser use relay-only ICE and verifies the chosen path. Keep `LAT=0 JITTER=0` to isolate the Linux relay's packet shaping. Set a fresh qdisc handle for each trial and save `tc -s qdisc show dev eth0` before and after it. The loss and burst profiles used `delay 20ms loss random 2% 0%` and `delay 20ms loss gemodel 0.7% 30% 100% 0%`, respectively. Use `seed 6812` for the qdisc and the following browser trial. [iproute2 netem guide](https://github.com/iproute2/iproute2/blob/main/man/man8/tc-netem.8)

```sh
KN_URL=http://127.0.0.1:27888 KN_ROM=/path/to/local-game.z64 \
  NETWORK_BASELINE=1 NETWORK_QUALITY_WINDOWS=1 BENCH_PACKET_RELAY=1 \
  BENCH_FRAME_DELAY=4 BENCH_TRANSPORT=dual LAT=0 JITTER=0 \
  NETWORK_SEED=6812 BATTLE_SEED=6812 BATTLE_SECONDS=22 \
  KN_QUERY='&knperf=light&tickProfile=1' OUT=/tmp/kn-relay-trial \
  node tests/rb-two-player.mjs
```

The two real-ROM peers ran Chromium 158 on one Apple Silicon Mac. The midpoint ICE sample belongs to the early observation. Each trial verified the selected relay on both peers at the midpoint and end, with full coverage of the finalized battle hashes below. The packet count covers the relay's egress throughout the trial.

| Relay condition | Dropped / attempted packets | Midpoint ICE RTT, host / guest | Battle fps, host / guest | Matching finalized frames |
| --- | ---: | ---: | ---: | ---: |
| 20 ms fixed | 0 / 10,470 | 46 / 42 ms | 19.6 / 19.2 | 454 |
| Same, 4× guest slowdown | 0 / 11,627 | 43 / 43 ms | 19.4 / 19.2 | 459 |
| 60 ms with 35 ms normal jitter | 0 / 16,922 | 107 / 54 ms | 28.1 / 28.1 | 670 |
| Same, 4× guest slowdown | 0 / 18,522 | 168 / 96 ms | 35.9 / 35.6 | 818 |
| 20 ms with random loss | 269 / 14,774 | 43 / 44 ms | 28.3 / 28.3 | 670 |
| 20 ms with burst loss | 390 / 16,341 | 41 / 42 ms | 40.7 / 40.7 | 931 |

The observed packet loss barely changed the ICE RTT. Use the RTT as a timing feature. Host contention varied substantially across the six trials, with high normal-step tail costs even on the steady link. Both steady-link windows received Poor under the current outcome rule, making this batch unsuitable for fitting or attributing fps changes to the network. Repeat with a quiet device baseline and measure sender cadence alongside received delivery before another fit.

The next trial set paired native `messagesSent` and `messagesReceived` counts for both directions of the same unordered, zero-retransmit data channel. The lab samples at battle start and at the observation midpoint and keeps only directional deltas and read-completion skew. Replaced channels and invalid counters yield a missing observation. Use the counts as a fast-channel delivery signal. Messages in flight at either boundary can shift the result, including cases where received exceeds sent. [WebRTC DataChannel statistics](https://www.w3.org/TR/webrtc-stats/#dom-rtcdatachannelstats-messagessent)

| Seed 6813 condition | Relay egress drops | Fast messages sent / received across both directions | Largest paired read skew |
| --- | ---: | ---: | ---: |
| 20 ms, first control | 0 | 1,021 / 1,028 | 65.60 ms |
| 20 ms, random loss | 327 | 1,033 / 1,020 | 0.05 ms |
| 20 ms, 4× guest slowdown | 0 | 915 / 917 | 6.28 ms |
| 20 ms, burst loss | 416 | 1,267 / 1,230 | 3.81 ms |
| 60 ms, 35 ms jitter | 0 | 1,266 / 1,263 | 0.48 ms |
| 20 ms, repeat control | 0 | 991 / 992 | 0.91 ms |

All six matched 6,389 finalized battle frames with full coverage. The random and burst conditions showed 1.26% and 2.92% message shortfalls. The jitter condition showed 0.24%, and the throttled guest sent fewer messages than the host while both receive counts tracked the corresponding sender counts. Replicate with more seeds and use the browser's stats sampling clock to check the effect of callback delay. These paired counts are available to the local lab. A live classifier would need evidence it can get from one browser or an explicitly designed peer measurement.

The receiver-only probe counts gaps between distinct newest frame tags on the fast channel. It reads the header word, ignores duplicate and reordered tags, and emits counts only. It drops windows spanning a channel replacement or exceeding 1,200 frame numbers. The paired counter report also compares skew on the native stats sampling clock with skew at read completion.

Seeds 6816 and 6817 matched all 8,225 finalized frames over ten trials. Neither steady nor CPU-throttled control had any frame-head gaps. Random and burst loss produced 5–18 gaps per receiver, while jitter alone produced 0–6. This overlap limits attribution to packet loss from one receiver. Timing also affects which messages straddle the sample boundary. Native and read-completion skew differed by 0.08 ms at the median and up to 3.98 ms on this host.

`CHROMIUM_GPU=1` verifies native rendering for a loopback network baseline. The software and native steady controls at seed 6820 reached 53.4 / 53.8 fps and 60 / 60 fps, respectively. The higher peer's normal-step p95 dropped from 21.8 ms to 3.83 ms. With native rendering, the 4× guest CPU control ran at 44.3 / 44.1 fps with zero frame gaps. The 2% packet-loss control ran at 60 / 60 fps with 10 / 14 frame gaps and 366 observed relay egress drops. All four runs matched 4,356 finalized battle frames. Native rendering improves this lab's ability to separate transport effects from software-rendering pressure. The classifier still needs an independent device baseline.

An earlier two-run relay jitter comparison used Auto and the startup candidate with seed 6811 and the same 60 / 35 ms profile. Both peers applied seven frames in shadow and five in the candidate trial. Both runs matched every finalized battle hash, 779 and 828 respectively. The candidate saved about 33 ms of configured delay and raised total replay steps from 18 to 32. Promotion still requires replications across paths and devices.

### Receiver feature comparison

Generate one shared dataset with `tools/simulate_network_quality.mjs --fast-frame-gaps`. Run the evaluator on it with and without `--fast-frame-gaps`. Version 2 adds missing frame share and longest gap, with a missing sentinel for incomplete receiver observations. Both evaluations held out the same synthetic families and used the relay trials only for scoring. Chromium matched Python for all 699 version-2 integer score vectors.

On 700 held-out synthetic windows, the extra features changed lookup accuracy from 56.9% to 71.3%, the tree from 52.4% to 48.1%, integer linear from 46.4% to 51.3%, and the neural model from 50.7% to 60.4%. The original statistical rule scored 66.7%. On relay seed 6816 the lookup stayed at 3/8 and the neural model fell from 4/8 to 2/8. On seed 6817 every statistical and learned candidate abstained on all eight graded windows. Every graded window had a normal emulator step p95 above the existing 24 ms pressure threshold.

The statistical control with cadence abstention returns unknown when fast-channel delivery is complete and falls below 45 distinct frame tags per second. This prototype threshold separates the steady and CPU controls from seed 6816, which was used for development. On seed 6817 it abstained on both CPU controls, versus one of two for the original heuristic. Coverage of the graded windows remained zero. Keep the receiver features and cadence rule experimental. A quieter or separate-device baseline is needed to evaluate real grade accuracy.

With native rendering, seed 6820 scored four network windows. The original delay label and most learned models got 3/4. The statistical rule got 2/4. Adding receiver features left those scores unchanged. The CPU control observed 45.5 / 46.0 distinct frame tags per second with zero gaps, exposing a miss for the 45-tag rule. A 48-tag development check abstained on both CPU-control windows and retained all four graded windows. The seeded native holdout tests this threshold independently.

The native development and holdout panels used disjoint battle seeds 6823 and 6824 at four frames and dual input. All 12 matches passed with full battle-hash coverage and 12,555 matching finalized frames. Each panel had one guest CPU control. The holdout's ten graded peer windows included four Excellent, four Good and two Poor. Its longest recovery-free blackout was about 1.5 seconds, and the two peers progressed at 18.9 and 19.6 fps. Both had a Poor outcome and the statistical rule assigned Unstable from the earlier arrival gaps.

| Holdout candidate | Synthetic fit, original features | Synthetic fit, receiver gaps | Native fit, receiver gaps |
| --- | ---: | ---: | ---: |
| Current delay label | 4/10 | 4/10 | 4/10 |
| Statistical | 6/10 | 6/10 | 6/10 |
| Learned lookup | 6/10 | 6/10 | 6/10 |
| Small tree | 4/10 | 5/10 | 4/10 |
| Integer linear | 5/10 | 4/10 | 6/10 |
| Integer neural | 6/10 | 6/10 | 4/10 |

Every candidate graded all ten network windows. The 48-tag statistical rule retained the same six correct grades and abstained on both CPU-control windows. The original statistical and learned candidates gave both CPU windows a network grade. Receiver gaps and native fitting did not beat the statistical score. The native fit saw four Excellent, four Good and two Fair windows. Neither panel tests Unstable, and the holdout tests no Fair window. The two peer outcomes within each match are related. Use independent repeats and verified recovery cases before qualifying a classifier.

A follow-up baseline reserves Unstable for severe gaps at or beyond the engine's five-second input-stall deadline. The same 48-tag CPU guard applies. Replaying seed 6824 for diagnosis corrected both Poor classifications and scored 8/10. On the 700 synthetic holdouts accuracy stayed at 66.7%, with Unstable recall at 7.9%. The reused native panel was the source of the failure hypothesis. Use a fresh pre-registered severity panel to check the change independently.

Severity seed 6840 independently reproduced both 1.5-second blackout classifications. The deadline rule scored 2/4, versus 0/4 for the prior statistical rule and current delay label. Both versions of the cadence rule withheld both CPU control grades. The deadline rule still called the two Fair starvation outcomes Poor. Three accepted matches compared 2,622 finalized frames. A fourth, repeated 5.6-second hold failed admission with seven failed rollbacks and 15 guest integrity events. No accepted window in this panel represented Unstable.

In a separate seed-6844 relay trial, a single 5.8-second egress blackout after the observation midpoint dropped 222 packets. The guest observed one resync, but the trial recorded 120 guest failed rollbacks, 84 gameplay and 40 game-state mismatches among 1,628 compared frames. Exclude this trial from classifier scoring. It tests the existing four-frame configuration under a severe fault, outside candidate delay selection.

The pacing comparison reuses the lab's early frame and clock readings to record only the average forward rate. It omits the rate when the observation's log coverage is incomplete or rollback failure, a stall timeout or resync occurs. The statistical rule can grade a suspected Poor window Fair when fast delivery is sparse, the early window still advances at 30 fps or more, and normal step p95 fits in one 60 Hz frame. These are the frame-rate and CPU budgets used for lab grading. The later window still provides the reference grade. Earlier artifacts and the synthetic simulator omit this feature and use the deadline rule's result.

Eight native-rendering trial matches on fresh seeds 6846 and 6847 matched 6,751 finalized frames at full coverage. The pacing rule matched 7 of 12 graded peer observations, versus 5 for the deadline rule and 3 for the delay label. Both statistical rules withheld all four CPU controls. Pacing matched 4 of 4 Poor and 2 of 3 Fair observations. It missed both Excellent observations. This single-device test supports the moderate-loss distinction and leaves general classification unqualified.

The replay comparison derives one p95 depth value from the existing early lab logs, with the same coverage and recovery checks as early pacing. For an ordinary grade with observed fast delivery and available device capacity, it uses early replay depth to distinguish Excellent, Good and Fair. It retains the earlier rule on severe grades or missing evidence. The `blackout-shift` profile injects its fault after the early observation to test a sudden link change. A grade based on the earlier interval can lag the new conditions.

Six native-rendering seed-6854 matches passed, matching 6,238 finalized frames with full coverage. The replay rule and pacing baseline each got 4 of 10 grades right and withheld both CPU controls. Replay got all four Excellent grades versus two for pacing, and missed all four Good grades versus two correct for pacing. Keep pacing as the comparison baseline. On `blackout-shift`, both peers advanced at about 60 fps before impairment and 19.3 and 20.5 fps afterwards. Both later outcomes were Poor. Both rules missed them, demonstrating the need for a fresh observation when delivery changes.

The [TypeScript rules](../../web/src/play/network-quality.ts) consume the same aggregate observations as the Python evaluator. `--browser-cases --fast-frame-gaps` exports versioned comparison cases with only the fields needed for inference. The deadline and pacing decisions matched Python on all 856 synthetic and real observations in Chromium 158 and WebKit 27.2, including 4× Chromium CPU throttling. Across these tests and an earlier 848-case run on the same Mac, p99 batch-average costs stayed below 3.3 µs per rule. The timing starts with an already assembled observation.

### Ordered-channel interruption

At four frames with dual input, holding every 150th ordered message by 5.6 seconds left fast delivery active during seed 6898. Both browsers sustained 60 fps without stalls and matched all 1,787 finalized frames. Both later outcome grades were Excellent. The old rule called both earlier observations Unstable because it considered the maximum ordered gap alone.

The pacing rule checks fast delivery and forward progress before using a long ordered gap as a severity signal. It requires the existing 48 Hz cadence on both measures, a normal step p95 within one frame, and fast-frame delivery within the seven-frame rollback limit. The probe bounds silence at both window edges and between advancing fast tags. Duplicate and reordered older tags do not extend coverage. Observations with no timing bound retain the ordered-gap grade. The deadline rule provides the comparison.

Before adding the boundary check, the pacing correction matched both outcomes for seed 6898, retained 7/12 on the earlier severity panels, and withheld all four device controls. With the boundary check, seed 6902 measured an ordered gap of 5.62 seconds and maximum fast-input silence of 28.4 ms on the host and 32.1 ms on the guest. The host shadow reported Excellent and both peers matched all 2,170 finalized frames. Another browser match shared the machine, so the result stays outside timing comparisons.

### Mixed training

Run the evaluator with `--train-native-matrix` for measured-only fitting. Add `--fine-tune-native` to pretrain the linear and neural models on synthetic windows, then run 12 epochs at a learning rate of 0.012. Each epoch uses every eligible measured window once and samples up to that many synthetic windows without replacement. Use `--matrix` for a separate measured panel. The evaluator requires matching lab fixtures and disjoint battle seeds, and records the matrix digests, example counts and training parameters with each artifact.

Fit on seed 6823 and score 6824. Fit on 6846 and score 6847, then reverse that split. The fits used 10, 6 and 6 measured training windows. The three scoring panels contained 22 graded windows and six device controls. These existing lab panels support a development comparison. They cover one physical host and contain no graded Unstable windows.

| Training | Integer linear correct | Integer neural correct | Device controls withheld |
| --- | ---: | ---: | ---: |
| Synthetic only | 6/22 | 8/22 | 0/6 for both |
| Measured only | 10/22 | 8/22 | 0/6 for both |
| Mixed fine-tuning | 6/22 | 8/22 | 0/6 for both |

Mixed fine-tuning lowered Brier error versus synthetic-only training in all three panels for both models, with the same aggregate accuracy. The pacing rule scored 15/22 and withheld all six device controls. Keep it in shadow. As more eligible measured matches accumulate, compare the three fits on a fresh held-out panel split by device and impairment family. Continue using synthetic outages for targeted stress tests.

### Local classifier shadow

With tick profiling enabled on a loopback Rollback page, call `knNetworkQualityShadow(true)` to observe the single remote player during an active Smash battle on dual input. Both input channels must be open and the fast channel must support unordered sends without retransmissions. Read the latest grade with `knNetworkQualityShadow()`. `knNetworkQualityShadow(false)` clears the result and stops observation. The pacing rule requires two complete windows to change an ordinary grade. Insufficient evidence withholds the grade. Pause, recovery and transport replacement discard prior observations. An unverified recovery withholds grades for the rest of that match.

The two-player harness opts in only on the host with `BENCH_QUALITY_SHADOW=1`. The first native relay check at seed 6864 returned Good on the host and no grade on the guest. Opt-out cleared the grade and the checked requests, WebSocket messages, and sync logs carried no grade. Both peers held 60 fps, stayed at four frames, and matched all 1,626 finalized frames. On the integrated branch, seed 6866 again reported Good at 60 fps with 1,564 matching frames. A sustained fast-channel blackout with repeated 1.5-second ordered holds produced Poor at 13.2 / 13.0 fps in seed 6865, with 453 matching frames. Both used verified TURN and retained full hash coverage. A non-loopback load and a loopback load without tick profiling had no shadow control.

With WebKit hosting and Chromium joining over verified TURN, seed 6882 matched all 1,556 finalized battle frames at 60 fps on both peers. The host reported Excellent. A pause and resume in one browser task cleared the report before the next poll. The guest stayed opted out and the checked traffic and sync logs contained no grade.

## Milestones and acceptance

| Milestone | Evidence required |
| --- | --- |
| Audit and seeded lab baseline | Reproduce current Auto and one fixed-delay comparison. Record resolved delay, rollback and pacing outcomes and finalized hash coverage. |
| Classification | Establish gameplay-defined Excellent, Good, Fair, Poor and Unstable from independent outcome windows. Compare the delay label, statistical heuristic, lookup, linear, small tree and integer neural models. Hold out complete impairment families and device classes. Report class support, accuracy, precision, recall, calibration, abstention, oscillation, latency and memory. Include CPU-only controls and separate unknown from a quality grade. |
| Selection in lab and local shadow | Sweep fixed delay first. Evaluate existing reliable versus dual-input mode if there is a validated channel impairment, and stock versus guarded prediction where eligible. Study jitter buffering only where an existing relevant setting is supported. Compare deterministic, lookup and regression policies against equal-seed outcomes. Record only local recommendations until promotion. |
| Safety and controlled promotion | Verify engine start and transport invariants before changing config authority. All armed players use the host-authorized settings, including reconnect and late join. Preserve saved delay, handle stale recommendations and fallback before any configuration change, and verify identical finalized hashes with coverage. For an ineligible run, report the failed gate and exclude the candidate from promotion. |
| Privacy and deployment | Verify local retention and absence of transmission. If adding voluntary uploads, test separate grant, rejection, withdrawal and deletion before activation. Measure in browsers on representative physical devices. Verify real multiplayer, four-player mesh, recovery, reconnect and late join. Rehearse disable and rollback, then verify the exact release publicly. |

Keep synchronization as an admission gate. Among passing runs, compare delay-frame cost, rollback depth and replay work, stall rate, pacing disruption and session interruption on repeated seeded runs. Set practical improvement and regression margins on development runs before scoring held-out cases. Include asymmetric paths, burst loss, local CPU throttling and real physical devices. App simulation currently models ordered message scheduling, not SCTP retransmission or real cross-device contention. The fast-input drop injector exercises message redundancy. Validate packet-loss behavior on an independently impaired transport before promotion.
