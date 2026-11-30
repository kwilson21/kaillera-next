#!/usr/bin/env bash
# Model-check the Quint specs in specs/.
#
# Local runs keep the built-in TypeScript evaluator without downloading a
# binary. CI verifies and installs a pinned native evaluator, then opts in
# explicitly with QUINT_BACKEND=rust.
set -euo pipefail
cd "$(dirname "$0")/.."

BACKEND="${QUINT_BACKEND:-typescript}"
case "$BACKEND" in
  rust|typescript) ;;
  *) echo "QUINT_BACKEND must be rust or typescript" >&2; exit 2 ;;
esac
SPEC=specs/room_lifecycle.qnt
# Every invocation below belongs to exactly one shard. Split the run/test/
# typecheck streams separately, so cheap typechecks do not displace expensive
# simulations. Each round reverses direction to spread adjacent expensive
# checks instead of repeatedly loading the same lanes. New checks are included
# automatically, without a second list.
# No arguments runs the entire suite, as before.
shard=1
shards=1
list=false
if [ "${1:-}" = --list ]; then
  list=true
  shift
fi
if [ "$#" -ne 0 ]; then
  if [ "$#" -ne 3 ] || [ "$1" != --shard ] ||
    ! [[ "$2" =~ ^[1-9][0-9]{0,2}$ && "$3" =~ ^[1-9][0-9]{0,2}$ ]] ||
    [ "$2" -gt "$3" ] || [ "$3" -gt 256 ]; then
    echo "usage: $0 [--list] [--shard N COUNT] (1 <= N <= COUNT <= 256)" >&2
    exit 2
  fi
  shard=$2
  shards=$3
fi
selected=0
# Indexed arrays also work with the Bash 3 shipped on macOS.
counts=(0 0 0)
quint_check() {
  local kind
  case "$1" in
    typecheck) kind=0 ;;
    test) kind=1 ;;
    run) kind=2 ;;
    *) echo "unsupported Quint check kind: $1" >&2; exit 2 ;;
  esac
  local index="${counts[$kind]}"
  counts[$kind]=$((index + 1))
  local position=$((index % (2 * shards)))
  if [ "$position" -ge "$shards" ]; then
    position=$((2 * shards - 1 - position))
  fi
  if [ "$((position + 1))" -ne "$shard" ]; then
    return 0
  fi
  selected=$((selected + 1))
  if "$list"; then
    printf '%q ' "$@"
    printf '\n'
    return 0
  fi
  printf '== quint '; printf '%q ' "$@"; printf '\n'
  local started=$SECONDS
  # Use the locked, installed CLI directly: spawning npm for every check
  # adds startup work but contributes no verification. A missing CLI fails.
  node node_modules/@informalsystems/quint/dist/src/cli.js "$@"
  echo "== completed in $((SECONDS - started))s"
}
QUINT=quint_check

$QUINT typecheck "$SPEC"

# Scenario tests: today's code and the three earlier variants (the scenarios
# show what each fix changed).
$QUINT test "$SPEC" --main=room_current --backend="$BACKEND"
$QUINT test "$SPEC" --main=room_before_owner_invite_fix --backend="$BACKEND"
$QUINT test "$SPEC" --main=room_before_serve_timeout_fix --backend="$BACKEND"
$QUINT test "$SPEC" --main=room_before_grace_wait --backend="$BACKEND"
$QUINT test "$SPEC" --main=room_before_abandoned_end --backend="$BACKEND"
$QUINT test "$SPEC" --main=room_before_resume_flag --backend="$BACKEND"
$QUINT test "$SPEC" --main=room_before_start_fix --backend="$BACKEND"
$QUINT test "$SPEC" --main=room_before_reconcile --backend="$BACKEND"
$QUINT test "$SPEC" --main=room_before_duplicate_start_fix --backend="$BACKEND"
$QUINT test "$SPEC" --main=room_before_104 --backend="$BACKEND"

check() { # module invariant
  $QUINT run "$SPEC" --main="$1" --invariant="$2" \
    --max-samples=20000 --max-steps=25 --backend="$BACKEND"
}

# Today: the host is never in the lobby of a playing room; a late joiner
# always joins the match the server is running; every connected page agrees
# with the server about lobby vs playing. The last two were violated before
# the page reconciled on reconnect (room_before_reconcile).
check room_current ownerSeesGame
check room_current ownerDoesNotLateJoinItsOwnMatch
check room_current aLiveMatchCannotStartAgain
check room_current lateJoinersChaseTheCurrentMatch
check room_current pagesAgreeWithServer
# A joiner asking for state while the others are still loading always has a
# way forward (violated on room_before_start_fix).
check room_current joinersAreNotLeftWaitingAtTheStart
# Players who have synced the start are not held up by someone who joined
# after the sync began (violated on room_before_start_fix).
check room_current startIsNotHeldUpByALateJoiner
# A page whose rejoin the server answered is never left showing a match the
# room dropped it from (violated on room_before_resume_flag).
check room_current nobodyIsStrandedInADroppedMatch
# A playing room nobody is running is ended by the server (violated on
# room_before_abandoned_end).
check room_current anAbandonedMatchIsEnded
# A signaling outage that hits every player does not cost them the match:
# the grace window never empties a playing room whose last player is still
# in it (violated on room_before_grace_wait).
check room_current aMatchIsNotLostToTheGraceWindow
# Nobody loads for the start of a match someone is already running: a late
# joiner the host dropped after its serve timed out starts its late join again
# (violated on room_before_serve_timeout_fix).
check room_current nobodyLoadsIntoARunningMatch

DISCONNECT=specs/room_disconnect_cleanup.qnt
$QUINT typecheck "$DISCONNECT"
for variant in room_disconnect_cleanup_before room_disconnect_cleanup_lifespan_only room_disconnect_cleanup_fixed; do
  $QUINT test "$DISCONNECT" --main="$variant" --backend="$BACKEND"
done
$QUINT run "$DISCONNECT" --main=room_disconnect_cleanup_fixed --invariant=allHold \
  --max-samples=1000 --max-steps=10 --backend="$BACKEND"

$QUINT test specs/room_hydration.qnt --main=room_hydration_before_order_fix --backend="$BACKEND"
for model in room_hydration room_expiry room_owner_seat room_departure_log room_member_return reconnect_attempt spectator_publication; do
  file="specs/${model}.qnt"
  $QUINT typecheck "$file"
  for variant in before fixed; do
    $QUINT test "$file" --main="${model}_${variant}" --backend="$BACKEND"
  done
  $QUINT run "$file" --main="${model}_fixed" --invariant=allHold \
    --max-samples=5000 --max-steps=15 --backend="$BACKEND"
done
for variant in spectator_media_before spectator_media_fixed; do
  $QUINT test specs/spectator_publication.qnt --main="$variant" --backend="$BACKEND"
done
$QUINT run specs/spectator_publication.qnt --main=spectator_media_fixed --invariant=negotiationHasRecovery \
  --max-samples=5000 --max-steps=15 --backend="$BACKEND"
for variant in before fixed; do
  $QUINT test specs/room_member_return.qnt --main="room_return_match_${variant}" --backend="$BACKEND"
  $QUINT test specs/room_member_return.qnt --main="room_host_traffic_${variant}" --backend="$BACKEND"
  $QUINT test specs/room_member_return.qnt --main="room_late_join_host_${variant}" --backend="$BACKEND"
  $QUINT test specs/room_member_return.qnt --main="room_return_identity_${variant}" --backend="$BACKEND"
done
$QUINT run specs/room_member_return.qnt --main=room_return_identity_fixed --invariant=visibleSeatHasItsIdentity \
  --max-steps=8 --max-samples=5000 --backend="$BACKEND"
$QUINT run specs/room_member_return.qnt --main=room_late_join_host_fixed --invariant=allHold \
  --max-steps=5 --max-samples=1000 --backend="$BACKEND"
$QUINT run specs/room_member_return.qnt --main=room_host_traffic_fixed --invariant=staleHostCannotAdvance \
  --max-steps=15 --max-samples=5000 --backend="$BACKEND"
$QUINT test specs/room_member_return.qnt --main=room_saved_fight --backend="$BACKEND"
$QUINT run specs/room_member_return.qnt --main=room_saved_fight --invariant=everyoneInstalled \
  --max-steps=12 --max-samples=5000 --backend="$BACKEND"

for variant in room_saved_delay_before room_saved_delay_fixed; do
  $QUINT test specs/room_member_return.qnt --main="$variant" --backend="$BACKEND"
done
$QUINT run specs/room_member_return.qnt --main=room_saved_delay_fixed --invariant=startMatchesInputHistory \
  --max-steps=6 --max-samples=1000 --backend="$BACKEND"

for variant in room_saved_seat_before room_saved_seat_fixed; do
  $QUINT test specs/room_member_return.qnt --main="$variant" --backend="$BACKEND"
done
$QUINT run specs/room_member_return.qnt --main=room_saved_seat_fixed --invariant=releaseNeedsBoth \
  --max-steps=6 --max-samples=1000 --backend="$BACKEND"

# ── Peer identity: which connection a rejoining player keeps ────────────────
PEERS=specs/peer_identity.qnt
$QUINT typecheck "$PEERS"
for variant in peer_identity_before peer_identity_untagged peer_identity_current; do
  $QUINT test "$PEERS" --main="$variant" --backend="$BACKEND"
done
# Today: signaling coming and going, in any order, never costs a player a
# connection that is up. Violated before #119 and by #119 as first written.
for invariant in neverEvictsLiveConnection oneConnectionPerGuest; do
  $QUINT run "$PEERS" --main=peer_identity_current --invariant="$invariant" \
    --max-samples=20000 --max-steps=25 --backend="$BACKEND"
done

# ── ROM transfer: a guest waiting on the host always has a way out ──────────
ROM=specs/rom_transfer.qnt
$QUINT typecheck "$ROM"
for variant in rom_transfer_before rom_transfer_short_kept rom_transfer_nothing_received_waits \
  rom_transfer_retry_outlives_sharing rom_transfer_current; do
  $QUINT test "$ROM" --main="$variant" --backend="$BACKEND"
done
# Today: every waiting state has a running timer or a Retry button. Violated
# before the request sent over the engine channel was given a deadline. And
# what the receiver counts is what the page holds; violated while a short
# file kept its count (rom_transfer_short_kept). And the guest is asked to
# press Retry only once its automatic retries are used up or the host stopped
# sharing; violated while a transfer with nothing received was not resumed
# after a close or the host sharing again (rom_transfer_nothing_received_waits;
# closedBeforeAnyByteTest, sharingAgainBeforeAnyByteTest). And nothing asks
# the host again by itself once it stopped sharing; violated while sharing off
# did not cancel a retry the guest's close had scheduled first
# (rom_transfer_retry_outlives_sharing; closeBeforeSharingOffTest).
for invariant in waitingHasAWayOut timersAloneStop countIsHeld retriesBeforeAsking noRetryWhileHostStopped; do
  $QUINT run "$ROM" --main=rom_transfer_current --invariant="$invariant" \
    --max-samples=20000 --max-steps=25 --backend="$BACKEND"
done
# ── A game start: a page never boots without a ROM ───────────────────────────
ROM_START=specs/rom_at_start.qnt
$QUINT typecheck "$ROM_START"
for variant in rom_at_start_before rom_at_start_clear_only rom_at_start_no_rejoin rom_at_start_current; do
  $QUINT test "$ROM_START" --main="$variant" --backend="$BACKEND"
done
# Today: the server knows whether a page has a ROM once its messages are in,
# a page never boots without one, and a page a started game left out is
# asked for one. The first was VIOLATED while clearing a ROM told the server
# nothing (rom_at_start_before; deletedRomTest), and while a page that
# rejoined without a ROM said nothing (rom_at_start_no_rejoin;
# clearedWhileDownTest); the second while the start plan answered `play`
# without a ROM, even once clearing told the server (rom_at_start_clear_only;
# startBeforeTheClearArrivesTest).
$QUINT run "$ROM_START" --main=rom_at_start_current --invariant=allHold \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"

# ── A guest's ROM: judged and announced by its own hash ──────────────────────
ROM_IDENTITY=specs/rom_identity.qnt
$QUINT typecheck "$ROM_IDENTITY"
for variant in rom_identity_before rom_identity_judge_only rom_identity_no_retract rom_identity_first_push \
  rom_identity_host_silent rom_identity_no_library rom_identity_no_cache_lookup rom_identity_current; do
  $QUINT test "$ROM_IDENTITY" --main="$variant" --backend="$BACKEND"
done
# Today: a page never announces a hash that is not its ROM's, never clears
# the host's ROM, once nothing is being hashed holds the host's ROM (or
# none) with its own hash, a start never counts it ready on the previous
# ROM's word, it never boots a ROM that is not the host's, and the host never
# starts on its previous hash. VIOLATED while every check read `_romHash`
# whatever load it was for (rom_identity_before; rightOverWrongTest), while a
# late hash was still taken as the loaded ROM's (rom_identity_judge_only;
# twoDropsTest), while a drop left the server holding the previous ROM's word
# (rom_identity_no_retract; startWhileHashingTest), and in #289 as first
# pushed, which booted a ROM still being hashed, let the host start on its
# previous hash, left a failed hash pending for good and a rejoin with the
# previous ROM's word (rom_identity_first_push; bootWhileHashingTest,
# hostStartsWhileHashingTest, hashFailsTest, rejoinWhileHashingTest,
# hostChangesThenStartsTest). And while the host's own drop said nothing, the
# room named the host's previous ROM until its new one was hashed: a guest's
# ROM that is the new one was refused against it, and the server counted a
# guest ready on the previous one (rom_identity_host_silent;
# hostChangesToTheGuestsRomTest, hostChangesAwayFromTheGuestsRomTest). And a
# page holding no ROM when the room named the host's did not look for it in
# its library, so a guest who dropped it first had to drop it again
# (rom_identity_no_library; guestDroppedFirstTest), nor again when the
# dropped file's copy landed there a moment after the room named it
# (rom_identity_no_cache_lookup; cacheLandsLateTest).
$QUINT run "$ROM_IDENTITY" --main=rom_identity_current --invariant=allHold \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"

# ── A game start: who a page waits for before its match runs ─────────────────
START_GROUP=specs/start_group.qnt
$QUINT typecheck "$START_GROUP"
for variant in start_group_before start_group_give_up_only start_group_untold_no_load start_group_untold \
  start_group_deadline_only start_group_no_rejoin start_group_open_after_give_up \
  start_group_deadline_with_the_connection start_group_lost_dropped start_group_apart_unarbitrated \
  start_group_deadline_once start_group_absolute_deadline start_group_resync \
  start_group_running_ignores_left_out start_group_current; do
  $QUINT test "$START_GROUP" --main="$variant" --backend="$BACKEND"
done
# Today: a host that has started a game always has a way on, a late joiner
# is held as one, and a running match waited for no silent player. The first
# was VIOLATED while the startup watchdog's give-up waited on
# (start_group_before; aFrozenGuestTest: in a room of two the host never
# started), and while the deadline stopped once the game sequence had started
# (start_group_give_up_only; aThirdPlayerFrozenTest), and while the host
# told the other players nobody it left out and had no load deadline
# (start_group_untold_no_load; anOldGuestTest: the other guest waited for the
# frozen one, and the host for that guest). With the load deadline the host's
# match runs even beside pages that ignore `left-out:`, ones from before it
# existed (start_group_untold holds neverStuck), though such a page can end in
# neither the start nor the late join until it reloads. Nobody alive is in
# neither the start nor the late join: VIOLATED while a left-out page that had
# started normally waited for the host's offer for ever (start_group_no_rejoin;
# aSlowGuestTest), while the give-up left the connection open to complete later
# (start_group_open_after_give_up; aLateOpenTest), and while the guest's
# deadline went with a connection that failed
# (start_group_deadline_with_the_connection; aGuestLosesTheHostTest). The host
# never stuck: VIOLATED while a connection lost after the game sequence had
# started was dropped without a word (start_group_lost_dropped;
# aLostAfterTheSequenceTest), and while two guests that could not reach each
# other waited for each other with nobody deciding (start_group_apart_unarbitrated;
# aPairApartTest), and while the load deadline ran once and a sync that timed
# out sent the host back to an emu-ready wait nothing looked at again
# (start_group_deadline_once; aSyncTimesOutTest). No player making progress
# is left out: VIOLATED while the load deadline was one time for every player
# (start_group_absolute_deadline; aSlowStateTest: a guest still taking the
# host's state in was cut) and while the host synced again after a timeout
# (start_group_resync; aReadyThenATimeoutTest: a guest that had said it was
# ready never said so again, and was cut). A guest the host left out runs no
# match of its own once it has heard so: VIOLATED while a page whose match
# ran ignored the word (start_group_running_ignores_left_out;
# aReadyCrossesTheCutTest: its ready crossed the host's cut at the barrier).
# It all holds without the ROM prompt's word too (start_group_deadline_only),
# only later.
for variant in start_group_deadline_only start_group_current; do
  $QUINT run "$START_GROUP" --main="$variant" --invariant=allHold \
    --max-samples=20000 --max-steps=25 --backend="$BACKEND"
done
$QUINT run "$START_GROUP" --main=start_group_untold --invariant=neverStuck \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"

# ── Desync digests: which frame a peer may report a hash for ────────────────
DIGEST=specs/desync_digest.qnt
$QUINT typecheck "$DIGEST"
for variant in desync_digest_before desync_digest_lag_only desync_digest_unsimulated \
  desync_digest_worker_replay desync_digest_current; do
  $QUINT test "$DIGEST" --main="$variant" --backend="$BACKEND"
done
# Today: a healthy peer never reports a hash for a frame it may still replay.
# Violated when the digest is built for the newest frame; with the wait alone,
# while replays leave the history as first written; when a late joiner
# reports frames it never simulated; and with the detector on under Mode 2.
$QUINT run "$DIGEST" --main=desync_digest_current --invariant=neverReportsAnUnconfirmedHash \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"
for variant in desync_digest_wire_unscoped desync_digest_wire_current; do
  $QUINT test "$DIGEST" --main="$variant" --backend="$BACKEND"
done
$QUINT run "$DIGEST" --main=desync_digest_wire_current --invariant=everyDigestIsReadable \
  --max-samples=2000 --max-steps=12 --backend="$BACKEND"

# ── RB-CHECK: the rollback engine's cross-peer gameplay-hash check ──────────
RBCHECK=specs/rb_check.qnt
$QUINT typecheck "$RBCHECK"
for variant in rb_check_before rb_check_current; do
  $QUINT test "$RBCHECK" --main="$variant" --backend="$BACKEND"
done
# Today: a MISMATCH means the peers' final states differ, and a frame whose
# final states differ is never logged MATCH or dropped uncompared. Violated
# when each page sent the frame it had just simulated and the receiver
# compared it with its ring a few frames later, dropping it past the window.
$QUINT run "$RBCHECK" --main=rb_check_current --invariant=rbCheckIsSound \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"

# ── Desync screenshots: which frame each peer captures ──────────────────────
CAPTURE=specs/desync_capture.qnt
$QUINT typecheck "$CAPTURE"
for variant in desync_capture_before desync_capture_current; do
  $QUINT test "$CAPTURE" --main="$variant" --backend="$BACKEND"
done
# Today: two pictures that are compared show the same frame. Violated when
# each peer captured at the moment it flagged.
$QUINT run "$CAPTURE" --main=desync_capture_current --invariant=comparedPicturesShowOneFrame \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"

# ── Peer connection: one pair of pages, offers and answers between them ─────
PAIR=specs/peer_connection.qnt
$QUINT typecheck "$PAIR"
# The scenarios say what each variant does with the same ordering.
for variant in peer_connection_before_119 peer_connection_before_startup_flag peer_connection_current \
  peer_connection_heal_one_side peer_connection_counter_only peer_connection_fixed; do
  $QUINT test "$PAIR" --main="$variant" --backend="$BACKEND"
done
pair() { # module invariant init
  $QUINT run "$PAIR" --main="$1" --invariant="$2" --init="$3" \
    --max-samples=10000 --max-steps=25 --backend="$BACKEND"
}
# Today: a reconnect leaves the guest's input state clean, a roster update
# never replaces a connection that is up, and a startup retry is never
# handled as a gameplay reconnect. The other four properties are violated
# today (the scenarios above show how) and hold on peer_connection_fixed, the
# rules the per-peer machine is built to.
pair peer_connection_current holdToday init
pair peer_connection_current holdToday initLobby
# startupRetryIsNotAReconnect was VIOLATED, from the lobby, while the server
# dropped the startupReconnect flag (peer_connection_before_startup_flag): a
# startup retry that reaches a page whose game has started (its channel with
# a third player opened) is taken for a reconnect
# (startupRetryToAStartedPageTest).
pair peer_connection_fixed allHold init
pair peer_connection_fixed allHold initLobby
# The per-peer machine deciding `heal` alone (the lower slot's health check
# offers, the higher slot's notices a drop): what holds today, and the pair
# no longer offers to each other at once or is left with nothing pending. A
# new higher slot meeting an old lower slot during a deploy is this module;
# an old higher slot with either is peer_connection_current.
pair peer_connection_heal_one_side holdWithHealOneSide init
pair peer_connection_heal_one_side holdWithHealOneSide initLobby
# With attempts told apart by the offering page's counter alone (the per-peer
# machine as first written), staleSignalsAreNotApplied is VIOLATED: a page
# that replaces another numbers its offers from 1 again, and what was sent for
# the old page's attempt passes for the new one's
# (oldAnswerTakenByReplacementPageTest, oldCandidateReachesReplacementConnectionTest).
# The other five still hold there. peer_connection_fixed names the page
# beside the counter. A page from before signals carried an attempt
# (`reloadOld`) sends none; only pages that check labels are held to
# staleSignalsAreNotApplied, and oldPageAnswersWithNoLabelTest shows that a
# page that checks them never connects to an old one.
pair peer_connection_counter_only holdWithACounterAlone init
pair peer_connection_counter_only holdWithACounterAlone initLobby

# ── Streaming connection: the host and the pages it streams to ──────────────
STREAM=specs/streaming_connection.qnt
$QUINT typecheck "$STREAM"
# The scenarios say what each variant does with the same ordering.
for variant in streaming_connection_before_220 streaming_connection_before_reoffer streaming_connection_current; do
  $QUINT test "$STREAM" --main="$variant" --backend="$BACKEND"
done
stream() { # module invariant init
  $QUINT run "$STREAM" --main="$1" --invariant="$2" --init="$3" \
    --max-samples=10000 --max-steps=25 --backend="$BACKEND"
}
# Today every property holds. Before the host had a deadline to offer again
# and signals named their connection (streaming_connection_before_reoffer),
# two were VIOLATED (the scenarios above show how):
# neverLeftWithNothingPending (a dropped connection was forgotten on both
# pages and nothing offered again, droppedGuestTest) and
# staleSignalsAreNotApplied (an offer for a new connection was applied to the
# old one, newConnectionTakenAsRenegotiationTest). receiversConnectOnlyToTheHost
# was VIOLATED before #220, when a page answered any member's offer
# (streaming_connection_before_220, strayOfferTest).
stream streaming_connection_current allHold init
stream streaming_connection_current allHold initLate

for variant in streaming_media_before streaming_media_fixed; do
  $QUINT test "$STREAM" --main="$variant" --backend="$BACKEND"
done
stream streaming_media_fixed recoveryPending init
$QUINT typecheck specs/emulator_boot.qnt
for variant in emulator_boot_before emulator_boot_fixed; do
  $QUINT test specs/emulator_boot.qnt --main="$variant" --backend="$BACKEND"
done
$QUINT run specs/emulator_boot.qnt --main=emulator_boot_fixed --invariant=oneCurrentEmulator \
  --max-samples=10000 --max-steps=25 --backend="$BACKEND"

# ── The pause around a late join ────────────────────────────────────────────
PAUSE=specs/late_join_pause.qnt
$QUINT typecheck "$PAUSE"
for variant in late_join_pause_before late_join_pause_host_side late_join_pause_before_resync \
  late_join_pause_marker_at_send late_join_pause_current \
  late_join_serve_failure_before late_join_serve_failure_fixed \
  late_join_admission_clock_before late_join_admission_clock_fixed; do
  $QUINT test "$PAUSE" --main="$variant" --backend="$BACKEND"
done
$QUINT run "$PAUSE" --main=late_join_admission_clock_fixed --invariant=servicedAdmissionDeadlineReleasesHold \
  --max-samples=2000 --max-steps=12 --backend="$BACKEND"
$QUINT run "$PAUSE" --main=late_join_serve_failure_fixed --invariant=obsoleteFailurePreservesReplacement \
  --max-samples=2000 --max-steps=8 --backend="$BACKEND"
# Today: the game stays paused while a joiner has yet to load, a joiner who
# is playing is never disconnected, the host's pause has a deadline that a
# repeated request does not push back, a paused guest resumes on the host's
# word or at its own deadline, and so does a joiner, including one made a
# player while the host is paused for another (it waits with the rest). The
# first three were violated before the pause belonged to the joiners being
# served (late_join_pause_before); the guest's with only the host's side
# changed (late_join_pause_host_side). And a joiner that lost its channel
# to the host during its serve is not made a player on a state the host has
# run past without a resync on its way: violated before the joiner resynced
# (late_join_pause_before_resync; joinerLosesTheHostAfterTheStateIsSentTest,
# timerFiresWhileTheStateIsOnItsWayTest), and again while the joiner's
# marker went with its first request: one that went unanswered left it
# behind for good (late_join_pause_marker_at_send;
# resyncRequestUnansweredTest). Today the marker stays until a state is
# applied, the joiner asks again, and gives up visibly after three.
$QUINT run "$PAUSE" --main=late_join_pause_current --invariant=allHold \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"
$QUINT run "$PAUSE" --main=late_join_pause_marker_at_send --invariant=holdBeforeTheResyncFix \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"
$QUINT run "$PAUSE" --main=late_join_pause_before_resync --invariant=holdBeforeTheResyncFix \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"

# ── A resync from request to apply ──────────────────────────────────────────
FLOW=specs/resync_flow.qnt
RECONNECT_DEBT=specs/reconnect_answer_debt.qnt
$QUINT typecheck "$RECONNECT_DEBT"
for variant in reconnect_answer_debt protected_reconnect_clock_before protected_reconnect_clock_fixed; do
  $QUINT test "$RECONNECT_DEBT" --main="$variant" --backend="$BACKEND"
done
HOST_RECONNECT_CLOCK=specs/reconnect_settle.qnt
$QUINT typecheck "$HOST_RECONNECT_CLOCK"
for variant in host_reconnect_clock_before host_reconnect_clock_fixed host_reconnect_pacing_proof_before host_reconnect_pacing_proof_fixed; do
  $QUINT test "$HOST_RECONNECT_CLOCK" --main="$variant" --backend="$BACKEND"
done
$QUINT run "$HOST_RECONNECT_CLOCK" --main=host_reconnect_clock_fixed --invariant=noCaptureBeforeProof \
  --max-samples=1000 --max-steps=8 --backend="$BACKEND"
for variant in coordinated_guest_hold_clock_before coordinated_guest_hold_clock_fixed guest_restore_clock_before guest_restore_clock_fixed; do
  $QUINT test "$FLOW" --main="$variant" --backend="$BACKEND"
done
$QUINT typecheck "$FLOW"
for variant in resync_flow_before resync_flow_any_answer resync_flow_frame_named resync_flow_drop_older \
  resync_flow_asked_from resync_flow_unnumbered resync_flow_rewinds resync_flow_current \
  resync_replay_boundary_before resync_replay_boundary_revoked_before \
  resync_replay_boundary_native_before resync_replay_boundary_fixed; do
  $QUINT test "$FLOW" --main="$variant" --backend="$BACKEND"
done
$QUINT run "$FLOW" --main=resync_replay_boundary_fixed --invariants futureStateHasNoReplayDeadline rejectedStateKeepsReplay \
  --max-samples=2000 --max-steps=10 --backend="$BACKEND"
# A guest stopped at its target has a deadline, a state no newer than the
# last one applied is never applied, and a request that is out can always
# end. The last was violated before the request had a deadline of its own
# (resync_flow_before): the host drops a request inside its rate limit and
# the guest never asked again. These held before requests were numbered too.
$QUINT run "$FLOW" --main=resync_flow_any_answer --invariant=holdWithoutNumbers \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"
# And only its own answer ends a request, a late answer does not take the
# guest back (below its frame, or below the frame its newest request named,
# at the target or after the target's deadline), and a late answer does not
# take the place of the awaited one. All three were violated before a
# request had a number its answer carries (resync_flow_any_answer;
# lateAnswerTest, lateAnswerAfterTheTargetDeadlineTest and
# lateAnswerOverTheAwaitedOneTest hold the orderings). The second was
# violated too while only the frame a request named was checked
# (resync_flow_frame_named; immediateLateAnswerTest), is by rule b
# (resync_flow_asked_from; lateAnswerFromAfterTheAskTest), and was while the
# boot sync and the input stall's request went out with no number
# (resync_flow_unnumbered; bootAnswerAfterANewerRequestTest). Nor is the guest
# rewound by any state, its own request's answer included, which it was before
# it caught up from a state behind it (resync_flow_rewinds; ownAnswerBehindTest).
$QUINT run "$FLOW" --main=resync_flow_current --invariant=allHold \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"
# Rule a, not taken, holds them too; it drops the only state coming in
# onlyStateComingTest.
$QUINT run "$FLOW" --main=resync_flow_drop_older --invariant=allHold \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"

# ── The tick loop's deadlines and a page that freezes ───────────────────────
TICK=specs/tick_deadlines.qnt
$QUINT typecheck "$TICK"
for variant in tick_deadlines_before tick_deadlines_before_lockstep_mode tick_deadlines_current optional_input_close_before optional_input_close_current peer_reset_wait_before peer_reset_wait_fixed; do
  $QUINT test "$TICK" --main="$variant" --backend="$BACKEND"
done
$QUINT run "$TICK" --main=optional_input_close_current --invariant=deadlineHasNotMoved \
  --max-samples=2000 --max-steps=12 --backend="$BACKEND"
$QUINT run "$TICK" --main=peer_reset_wait_fixed --invariant=otherWaitsStayArmed \
  --max-samples=2000 --max-steps=12 --backend="$BACKEND"
# Today: a page's own freeze is never held against its peer. Violated before
# the pacing-throttle deadline was credited (tick_deadlines_before).
$QUINT run "$TICK" --main=tick_deadlines_current --invariant=ownFreezeIsNotHeldAgainstAPeer \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"
# Today: no wait outlasts its deadline without one. Violated before the
# lockstep wait had one (tick_deadlines_before_lockstep_mode).
$QUINT run "$TICK" --main=tick_deadlines_current --invariant=everyWaitHasADeadline \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"
# The peer-stale clock: a peer catching up is not stale, a peer that only
# repeats itself still is (peer_staleness_before; peer_staleness_any_input).
for variant in peer_staleness_before peer_staleness_any_input peer_staleness_current; do
  $QUINT test "$TICK" --main="$variant" --backend="$BACKEND"
done
$QUINT run "$TICK" --main=peer_staleness_current --invariant=allHold \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"
# A state transfer and the host's inputs behind it on one connection.
for variant in input_link_burst input_link_paced_unguarded input_link_paced_whole_deadline input_link_paced; do
  $QUINT test "$TICK" --main="$variant" --backend="$BACKEND"
done
# With the chunks handed over one at a time, a host that is sending is never
# given up on and none of its inputs arrives deeper than the cap. Both were
# VIOLATED while a state went into the connection all at once
# (input_link_burst; twoAnswersBackToBackTest holds the ordering of the
# two-player run that found it).
# Also: a transfer queued before a reconnect never reaches the new
# connection, and the guest's inputs are settled only for a state that was
# sent. Both VIOLATED by #236 as first written (input_link_paced_unguarded;
# transferQueuedBeforeAResetTest and abandonedTransferTest hold the orderings).
# And: a transfer still arriving is not given up by the guest, and the host
# hands over no chunk of a transfer the guest told it it dropped. Both
# VIOLATED while the guest's chunk deadline ran over the whole state
# (input_link_paced_whole_deadline; progressingTransferAbandonedTest).
$QUINT run "$TICK" --main=input_link_paced --invariant=allHold \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"


# ── Inputs around a resync: what a page may wait for afterwards ─────────────
RESYNC=specs/resync_inputs.qnt
$QUINT typecheck "$RESYNC"
for variant in resync_inputs_before resync_inputs_solo_holes resync_inputs_only_new \
  resync_inputs_no_refeed resync_inputs_no_ask resync_inputs_current; do
  $QUINT test "$RESYNC" --main="$variant" --backend="$BACKEND"
done
# Today: after a resync nobody waits for an input that cannot arrive, and the
# two pages are never both waiting on nothing. Both were violated before a
# resync settled the inputs from before its frame (resync_inputs_before): a
# resync that moved the guest forward left holes on both pages. A page also
# applies for itself what it sent: violated while a page that ran alone did
# not keep its own inputs (resync_inputs_solo_holes).
# The guest's inputs for the frames a resync moves it over all reach the host:
# violated while it sent only the ones it had never made
# (resync_inputs_only_new).
# And the guest applies them itself: violated while a resync did not hand its
# engine the ones it already had, which the engine's ring may have written
# over (resync_inputs_no_refeed).
# A due resync is never left to its deadline: violated while a page waiting
# on inputs it had dropped as out of range did not ask for them
# (resync_inputs_no_ask; guestWaitsOnInputsItDroppedTest holds the ordering).
$QUINT run "$RESYNC" --main=resync_inputs_current --invariant=allHold \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"

# The same from a third page's side, and across matches.
MESH=specs/resync_mesh.qnt
$QUINT typecheck "$MESH"
for variant in resync_mesh_untold resync_mesh_kept resync_mesh_current; do
  $QUINT test "$MESH" --main="$variant" --backend="$BACKEND"
done
# Today: no page waits on a hole the moved guest will never fill (violated
# while only the host was told the settled point, resync_mesh_untold), and
# the settled point never runs ahead of the inputs still to be made (violated
# while a new match kept the last one's, resync_mesh_kept).
$QUINT run "$MESH" --main=resync_mesh_current --invariant=allHold \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"

# A guest dropped as a phantom comes back: the host and every other guest end
# up having run its frames on the same inputs.
BYSTANDER=specs/recovery_bystander.qnt
$QUINT typecheck "$BYSTANDER"
for variant in recovery_bystander_before recovery_bystander_broadcast_only \
  recovery_bystander_broadcast_lossless recovery_bystander_fixed; do
  $QUINT test "$BYSTANDER" --main="$variant" --backend="$BACKEND"
done
# Fixed: the host's PEER-RECOVERED resync goes to every guest, and a guest
# that hears again from any player it held as a phantom asks for one. VIOLATED
# before the fix, when the host's resync went to the returning guest alone and settled
# its late inputs, while a bystander applied them
# (recovery_bystander_before; onlyTheHostDroppedItTest,
# bystanderAppliesWhatTheHostSettledTest; tests/rb-mesh.mjs
# RECOVERY_BYSTANDER=1 drives the first on the real ROM). With
# inputs lost, VIOLATED too while only the host was heard from again
# (recovery_bystander_broadcast_only; bystanderStillPhantomTest). 150 steps:
# most runs play the model to its end (LAST frames, nothing on the way).
$QUINT run "$BYSTANDER" --main=recovery_bystander_fixed --invariant=allHold \
  --max-samples=3000 --max-steps=150 --backend="$BACKEND"
$QUINT run "$BYSTANDER" --main=recovery_bystander_broadcast_lossless --invariant=allHold \
  --max-samples=2000 --max-steps=150 --backend="$BACKEND"

CONSENT=specs/capture_consent.qnt
$QUINT typecheck "$CONSENT"
for variant in capture_consent_current capture_consent_before; do
  $QUINT test "$CONSENT" --main="$variant" --backend="$BACKEND"
done
$QUINT run "$CONSENT" --main=capture_consent_current --invariant=allHold \
  --max-samples=1000 --max-steps=25 --backend="$BACKEND"

# Local controller assignment, key remaps and virtual button sampling.
LOCAL_INPUT=specs/local_input.qnt
$QUINT typecheck "$LOCAL_INPUT"
for variant in local_input_current local_input_previous touch_button_sampling_current touch_button_sampling_fixed; do
  $QUINT test "$LOCAL_INPUT" --main="$variant" --backend="$BACKEND"
done
$QUINT run "$LOCAL_INPUT" --main=local_input_current --invariant=allHold \
  --max-samples=2000 --max-steps=30 --backend="$BACKEND"
$QUINT run "$LOCAL_INPUT" --main=touch_button_sampling_fixed --invariant=bufferedOnlyWhileEnabled \
  --max-samples=1000 --max-steps=20 --backend="$BACKEND"

# ── Inputs on the unreliable channel, and the switch to the reliable one ────
INPUTS=specs/input_transport.qnt
$QUINT typecheck "$INPUTS"
for variant in input_transport_before_ask input_transport_current input_transport_until_acked \
  input_transport_resend_once input_transport_fixed input_transport_dual_bare input_transport_dual \
  input_transport_repeat_history; do
  $QUINT test "$INPUTS" --main="$variant" --backend="$BACKEND"
done
# Today with the fix: every input the peer had not acked when the page
# switched to the reliable channel reaches it without the peer asking, and
# no input is lost for good. The first was violated while the switch let the
# history go (input_transport_current; lostThenFallbackTest and
# lostThenChannelClosesTest hold the orderings), and is with redundancy kept
# until the ack instead (input_transport_until_acked;
# stuckChannelBeyondTheCapTest). The second was violated before #235, when
# the peer did not ask for a hole (input_transport_before_ask). The first is
# violated too when a send that throws partway through the resend drops the
# frames after it (input_transport_resend_once; resendFailsPartwayTest).
$QUINT run "$INPUTS" --main=input_transport_fixed --invariant=allHold \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"
$QUINT run "$INPUTS" --main=input_transport_current --invariant=noInputIsLostForGood \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"

# ── A "now" resync request asked again at its deadline ─────────────────────
REASK=specs/resync_reask.qnt
$QUINT typecheck "$REASK"
for variant in resync_reask_current resync_reask_unguarded resync_reask_guard_lets_go resync_reask_coordinated_let_go \
  resync_reask_fixed resync_retry_clock_before resync_retry_clock_fixed; do
  $QUINT test "$REASK" --main="$variant" --backend="$BACKEND"
done
$QUINT run "$REASK" --main=resync_retry_clock_fixed --invariant=retriesFollowRecoveryClock \
  --max-samples=2000 --max-steps=12 --backend="$BACKEND"
# With the fix: an owed resync is asked for again or given up visibly, the
# deadline does not cut an answer being decoded, and the asks again are
# bounded. Today the deadline let the request go and asked nothing
# (resync_reask_current; lateAnswerBehindTest, lostRequestTest); asking again
# without holding the deadline while an answer decodes cuts it
# (resync_reask_unguarded; askAgainCutsTheDecodeTest), and the lifecycle
# guard's timeout letting the request go forgets it again
# (resync_reask_guard_lets_go; guardLetsGoOfTheAskAgainTest), and a request
# coordinated at a frame was never owed, so its lost answer was let go
# (resync_reask_coordinated_let_go; coordinatedAnswerLostTest).
$QUINT run "$REASK" --main=resync_reask_fixed --invariant=allHold \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"

# ── The follow-up to an answer sent unconfirmed ────────────────────────────
FOLLOW=specs/sync_follow_up.qnt
$QUINT typecheck "$FOLLOW"
for variant in sync_follow_up_current sync_follow_up_from_send sync_follow_up_direct_unwatched sync_follow_up_socket_unwatched sync_follow_up_socket_over_channel sync_follow_up_socket_undelivered sync_follow_up_delay_unaware sync_follow_up_owed_unflagged sync_follow_up_fixed; do
  $QUINT test "$FOLLOW" --main="$variant" --backend="$BACKEND"
done
# With the fix: a follow-up goes out only for a state an input changed after
# it was taken, the guest ends on the host's state, and at most one answer is
# on the channel. Today every unconfirmed answer is followed up
# (sync_follow_up_current; unchangedFollowUpTest); recording the change from
# the send only misses one made while the state is compressed
# (sync_follow_up_from_send; mispredictWhileCompressingTest).
# A direct request's answer (BOOT-SYNC, reconnect) was never followed up
# (sync_follow_up_direct_unwatched; directUnconfirmedAnswerTest).
# Nor was one asked over the signaling socket (sync_follow_up_socket_unwatched;
# socketUnconfirmedAnswerTest); watched there but never recorded delivered, an
# unchanged follow-up goes out anyway (sync_follow_up_socket_undelivered).
# Its follow-up sent on the channel only waits for good while the channel is
# down (sync_follow_up_socket_over_channel; aWatchedAnswerCanBeFollowedUp).
# Counting every input at or before the frame, not only those that ran
# before it (labelled at most F - 1 - delay), sends a follow-up with the same
# state (sync_follow_up_delay_unaware; differsAtFMinusDelayTest).
# A state taken while a correction is owed is not the host's, and nothing fed
# after the take flags it: unflagged, its follow-up is skipped and the guest
# keeps a state the host rolled back (sync_follow_up_owed_unflagged, and
# today's sync_follow_up_delay_unaware; owedAtTakeTest).
$QUINT run "$FOLLOW" --main=sync_follow_up_fixed --invariant=allHold \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"

# A newer prediction does not invalidate evidence for the snapshot already sent.
for variant in sent_snapshot_confirmation_before sent_snapshot_confirmation_fixed; do
  $QUINT test "$FOLLOW" --main="$variant" --backend="$BACKEND"
done
$QUINT run "$FOLLOW" --main=sent_snapshot_confirmation_fixed \
  --invariants onlyKnownUnchangedIsSkipped noFollowUpForAConfirmedSnapshot \
  --max-samples=2000 --max-steps=6 --backend="$BACKEND"

# Async transfer admission can reach the native capture during a replay.
for variant in sync_capture_boundary_before sync_capture_boundary_fixed; do
  $QUINT test "$FOLLOW" --main="$variant" --backend="$BACKEND"
done
$QUINT run "$FOLLOW" --main=sync_capture_boundary_fixed --invariant=onlyStableSnapshots \
  --max-samples=10000 --max-steps=20 --backend="$BACKEND"

for variant in sync_publication_boundary_before sync_publication_boundary_fixed; do
  $QUINT test "$FOLLOW" --main="$variant" --backend="$BACKEND"
done
$QUINT run "$FOLLOW" --main=sync_publication_boundary_fixed --invariant=onlyCurrentSnapshotsStart \
  --max-samples=10000 --max-steps=15 --backend="$BACKEND"

OWNER_RECEIPT=specs/owner_input_receipt.qnt
$QUINT typecheck "$OWNER_RECEIPT"
for variant in owner_input_receipt_before owner_input_receipt_fixed; do
  $QUINT test "$OWNER_RECEIPT" --main="$variant" --backend="$BACKEND"
done

# The host can service a capture deadline independently of frame ticks.
for variant in coordinated_capture_clock_before coordinated_capture_clock_fixed coordinated_capture_clock_confirmed; do
  $QUINT test "$FOLLOW" --main="$variant" --backend="$BACKEND"
done

# ── A catch-up waiting on a hole after a reconnect ────────────────────────
WAIT=specs/catch_up_wait.qnt
$QUINT typecheck "$WAIT"
for variant in catch_up_wait_current catch_up_wait_yield_only catch_up_wait_resend_limited_only catch_up_wait_fixed; do
  $QUINT test "$WAIT" --main="$variant" --backend="$BACKEND"
done
# Today a catch-up waiting on a missing input spins (each tick replay-only,
# run again at once) and every tick sends the same frame's input on the
# reliable channel, burying the ask for the hole (catch_up_wait_current;
# spinThenAskTest). Yielding alone still sends the same frame every slot; limiting
# the resend alone still spins.
$QUINT run "$WAIT" --main=catch_up_wait_fixed --invariant=allHold \
  --max-samples=20000 --max-steps=30 --backend="$BACKEND"

# ── An ask for a missing input that is never answered ────────────────────
ESC=specs/ask_escalation.qnt
$QUINT typecheck "$ESC"
for variant in ask_escalation_current ask_escalation_push_once ask_escalation_fixed_host ask_escalation_fixed_guest; do
  $QUINT test "$ESC" --main="$variant" --backend="$BACKEND"
done
# The push's deadline in detail (push_deadline_before: armed on a push that
# never went out, run on through a reconnect, unsettled by a late
# acknowledgement) and whom the state reaches in three players
# (escalation_peers_one).
for variant in push_deadline_before push_deadline_before_resync_off push_deadline_current \
  push_deadline_current_resync_off escalation_peers_one escalation_peers_all; do
  $QUINT test "$ESC" --main="$variant" --backend="$BACKEND"
done
$QUINT run "$ESC" --main=push_deadline_current --invariant=allHold \
  --max-samples=20000 --max-steps=20 --backend="$BACKEND"
$QUINT run "$ESC" --main=push_deadline_current_resync_off --invariant=allHold \
  --max-samples=20000 --max-steps=20 --backend="$BACKEND"
$QUINT run "$ESC" --main=escalation_peers_all --invariant=everyPeerOnTheHostState \
  --max-samples=2000 --max-steps=5 --backend="$BACKEND"
# Today an ask never answered is predicted for the rest of the match
# (ask_escalation_current; lostForGoodTest); a push with no deadline ends at
# its lost acknowledgement (ask_escalation_push_once; pushAckLostTest).
for variant in ask_escalation_fixed_host ask_escalation_fixed_guest; do
  $QUINT run "$ESC" --main="$variant" --invariant=allHold \
    --max-samples=20000 --max-steps=25 --backend="$BACKEND"
done

# ── The escalation push as a transfer that takes time ────────────────────
ESCP=specs/escalation_push.qnt
$QUINT test "$ESCP" --main=recovery_wake_visibility --backend="$BACKEND"
for variant in escalation_clock_before escalation_clock_fixed; do
  $QUINT test "$ESCP" --main="$variant" --backend="$BACKEND"
done
$QUINT typecheck "$ESCP"
# Before #286's second round, its second and third rounds, and the fix with
# each part left out alone (queuedBehindTest, progressingTest, twoAheadTest,
# lostReportTest, slowOtherGuestTest,
# earlierMarksTest, freezeTest, failTwiceTest); the host's delta base with a
# state sent to one guest (sync_base; otherGuestAsksTest); pushes counted per
# hole (hole_counts; alternatingHolesTest).
for variant in escalation_push_current escalation_push_round_two escalation_push_round_three \
  escalation_push_count_resets \
  escalation_push_timer_let_go escalation_push_backstop escalation_push_reported_together \
  escalation_push_any_hand_over escalation_push_no_credit escalation_push_fixed \
  sync_base_current sync_base_esc_clears sync_base_fixed hole_counts_one_record hole_counts_fixed; do
  $QUINT test "$ESCP" --main="$variant" --backend="$BACKEND"
done
$QUINT run "$ESCP" --main=escalation_push_fixed --invariant=allHold \
  --max-samples=20000 --max-steps=20 --backend="$BACKEND"
$QUINT run "$ESCP" --main=sync_base_fixed --invariant=noDeltaOnAForeignBase \
  --max-samples=5000 --max-steps=10 --backend="$BACKEND"
$QUINT run "$ESCP" --main=hole_counts_fixed --invariant=pushesAreBoundedForEveryHole \
  --max-samples=5000 --max-steps=15 --backend="$BACKEND"

# ── After a reconnect, frames run before the peer's inputs ────────────────
REC=specs/reconnect_inputs.qnt
$QUINT typecheck "$REC"
for variant in reconnect_inputs_current reconnect_inputs_fixed reconnect_inputs_keeps_history \
  reconnect_history_before reconnect_history_as_real reconnect_history_current reconnect_history_fixed; do
  $QUINT test "$REC" --main="$variant" --backend="$BACKEND"
done
# Today the reset leaves the C slot inactive and the page runs frames on the
# peer's missing input, recording no prediction (reconnect_inputs_current;
# runBeforeFirstInputTest).
$QUINT run "$REC" --main=reconnect_inputs_fixed --invariant=allHold \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"
# The same with the reset that puts the ring's inputs back (de361fd, the
# scheduled rule): the slot may be active at once; the first-input wait is JS's.
$QUINT run "$REC" --main=reconnect_inputs_keeps_history --invariant=allHold \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"
# The frames run before the reset: an emptied slot loses the predictions C
# would check and a replay runs those frames neutral (reconnect_history_before);
# the ring's inputs put back as real ones make a prediction real, so the
# peer's real input is stored over it unchecked (reconnect_history_as_real;
# predictionPutBackAsRealTest). Today a reconnect keeps the C slot and every
# one is checked (reconnect_history_current, everyInputItDidNotMakeIsChecked).
$QUINT run "$REC" --main=reconnect_history_current --invariant=allHold \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"
$QUINT run "$REC" --main=reconnect_history_fixed --invariant=allHold \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"

# Repeated native-slot resets and the bounded first-input wait, even absent.
KEEP=specs/kept_slot_recovery.qnt
$QUINT typecheck "$KEEP"
$QUINT test "$KEEP" --main=kept_slot_recovery_before --backend="$BACKEND"
$QUINT test "$KEEP" --main=kept_slot_recovery_fixed --backend="$BACKEND"
$QUINT run "$KEEP" --main=kept_slot_recovery_fixed --invariant=allHold \
  --max-samples=10000 --max-steps=20 --backend="$BACKEND"

# Protected reconnect answers must not degrade to legacy or accept stale proof.
PROOF=specs/reconnect_proof.qnt
$QUINT typecheck "$PROOF"
$QUINT test "$PROOF" --main=reconnect_proof --backend="$BACKEND"

CHECKPOINT=specs/checkpoint_recovery.qnt
$QUINT typecheck "$CHECKPOINT"
for variant in checkpoint_recovery checkpoint_replay_budget_before checkpoint_clock_before checkpoint_clock_fixed \
  checkpoint_journal_retry checkpoint_release_pacing; do
  $QUINT test "$CHECKPOINT" --main="$variant" --backend="$BACKEND"
done
$QUINT run "$CHECKPOINT" --main=checkpoint_journal_retry --invariant=safe \
  --max-samples=2000 --max-steps=12 --backend="$BACKEND"

# ── A player dropped in a running match comes back only late ──────────────
INTEGRITY=specs/reconnect_integrity.qnt
$QUINT typecheck "$INTEGRITY"
$QUINT test "$INTEGRITY" --main=reconnect_integrity --backend="$BACKEND"
$QUINT run "$INTEGRITY" --main=reconnect_integrity \
  --invariants unsafeMatchNeverCaptures oldUnverifiedMatchIsNotHealthy \
  --max-samples=5000 --max-steps=12 --backend="$BACKEND"

DROP=specs/drop_is_final.qnt
$QUINT typecheck "$DROP"
for variant in drop_is_final_before drop_is_final_skip_everywhere drop_is_final_fixed; do
  $QUINT test "$DROP" --main="$variant" --backend="$BACKEND"
done
# Before #286 the mesh check added a dropped player back outside the roster
# (drop_is_final_before; desyncThenHealTest); #286 as first written left a
# guest that gave up on its host playing alone and blocked guest links
# (drop_is_final_skip_everywhere).
$QUINT run "$DROP" --main=drop_is_final_fixed --invariant=allHold \
  --max-samples=20000 --max-steps=20 --backend="$BACKEND"

# ── A channel that dies in a match with no event ───────────────────────────
MESH=specs/mesh_heal.qnt
$QUINT typecheck "$MESH"
for variant in mesh_heal_current mesh_heal_c_tick_only mesh_heal_no_reset_on_open mesh_heal_fresh_entry \
  mesh_heal_fixed mesh_heal_fixed_guest_lower; do
  $QUINT test "$MESH" --main="$variant" --backend="$BACKEND"
done
# Today a C-rollback tick never reaches the mesh health check, so a channel
# that dies with no event leaves a phantom for the rest of the match
# (mesh_heal_current; phantomForeverTest). Run on C ticks but still skipping
# phantoms it rarely acts, since frames are frozen until the player is one
# (mesh_heal_c_tick_only). Without the guest's reset when the reconnected
# channel opens, PEER-RECOVERED asks for a second resync
# (mesh_heal_no_reset_on_open; secondRequestTest). A lower slot that is not
# the host made a fresh entry when it healed, so it played on from its
# predictions instead of asking the host for state (mesh_heal_fresh_entry;
# nonHostLowerTest).
for variant in mesh_heal_fixed mesh_heal_fixed_guest_lower; do
  $QUINT run "$MESH" --main="$variant" --invariant=allHold \
    --max-samples=20000 --max-steps=20 --backend="$BACKEND"
done

# ── The rollback ring across a resync that loads the host's state ─────────
RING=specs/ring_after_resync.qnt
$QUINT typecheck "$RING"
for variant in ring_after_resync_before ring_after_resync_save_only ring_after_resync_current; do
  $QUINT test "$RING" --main="$variant" --backend="$BACKEND"
done
# Today: every frame a page runs again after a resync has the host's state in
# its ring, each ring copy is of the frame it is filed under, and the sparse
# save mode can rebuild every copy. The first was VIOLATED while kn_set_frame
# kept the last save: a resync landing one frame behind the page left the
# page's own copy of that frame (ring_after_resync_before; oneFrameBackTest
# holds the ordering, which a two-player run found at frame 1021 in #232).
# It was VIOLATED too while the page skipped kn_set_frame for a state of the
# frame it was on, after kn_pre_tick had saved that frame and it did not run
# (ring_after_resync_save_only; savedFrameDidNotRunTest). The last was
# VIOLATED while kn_set_frame kept the sparse baseline
# (ring_after_resync_save_only; oneFrameBackTest, twoFramesBackTest).
$QUINT run "$RING" --main=ring_after_resync_current --invariant=allHold \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"

REPLAY=specs/replay_preemption.qnt
$QUINT typecheck "$REPLAY"
for variant in replay_preemption_before replay_preemption_fixed; do
  $QUINT test "$REPLAY" --main="$variant" --backend="$BACKEND"
done
$QUINT run "$REPLAY" --main=replay_preemption_fixed --invariant=allHold \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"

VIDEO=specs/early_video_presentation.qnt
$QUINT typecheck "$VIDEO"
for variant in early_video_presentation_before early_video_presentation_headless_only early_video_presentation_fixed; do
  $QUINT test "$VIDEO" --main="$variant" --backend="$BACKEND"
done
# Repeated full sync can promote an old buffer. The legacy last replay paint can run with headless off.
$QUINT run "$VIDEO" --main=early_video_presentation_fixed --invariant=earlyPresentationSafe \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"

TICK_PACING=specs/rollback_tick_pacing.qnt
$QUINT typecheck "$TICK_PACING"
for variant in rollback_tick_pacing_before rollback_tick_pacing_from_start rollback_tick_pacing_fixed; do
  $QUINT test "$TICK_PACING" --main="$variant" --backend="$BACKEND"
done
# The timer-only scheduler can run a second forward frame in one callback.
$QUINT run "$TICK_PACING" --main=rollback_tick_pacing_fixed --invariant=forwardFramesAreSpaced \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"

# ── The ring while a page plays alone ──────────────────────────────────────
SOLO=specs/solo_save.qnt
$QUINT typecheck "$SOLO"
for variant in solo_save_before solo_save_roster solo_save_keep_baseline solo_save_cut_feed solo_save_current; do
  $QUINT test "$SOLO" --main="$variant" --backend="$BACKEND"
done
# kn_pre_tick skips the save while no other slot is active: no rollback
# loses a frame today's ring has, and the first save after a skipped stretch
# is whole. The first is VIOLATED when JS switches the saves off from the
# room's roster: a player's first input can come before the roster that
# lists them (solo_save_roster; inputBeforeRosterTest). The second is
# VIOLATED when a skipped save keeps the sparse baseline
# (solo_save_keep_baseline; firstSaveAfterAStretchTest).
$QUINT run "$SOLO" --main=solo_save_current --invariant=allHold \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"

# ── How a page's C engine starts ───────────────────────────────────────────
ARCHIVE=specs/core_archive.qnt
$QUINT typecheck "$ARCHIVE"
for variant in core_archive_before core_archive_fixed; do
  $QUINT test "$ARCHIVE" --main="$variant" --backend="$BACKEND"
done
$QUINT run "$ARCHIVE" --main=core_archive_fixed --invariant=allHold \
  --max-samples=10000 --max-steps=20 --backend="$BACKEND"

HANDOFF=specs/manual_scheduler_handoff.qnt
$QUINT typecheck "$HANDOFF"
for variant in manual_scheduler_handoff_before manual_scheduler_handoff_late_join_before manual_scheduler_handoff_fixed; do
  $QUINT test "$HANDOFF" --main="$variant" --backend="$BACKEND"
done
$QUINT run "$HANDOFF" --main=manual_scheduler_handoff_fixed --invariant=safeHandoff \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"

ADAPTIVE_START=specs/adaptive_network_start.qnt
$QUINT typecheck "$ADAPTIVE_START"
$QUINT test "$ADAPTIVE_START" --backend="$BACKEND"
$QUINT run "$ADAPTIVE_START" --invariant=allHold --max-samples=10000 --max-steps=20 --backend="$BACKEND"

QUALITY_SHADOW=specs/network_quality_shadow.qnt
$QUINT typecheck "$QUALITY_SHADOW"
$QUINT test "$QUALITY_SHADOW" --backend="$BACKEND"
$QUINT run "$QUALITY_SHADOW" --invariant=allHold --max-samples=10000 --max-steps=20 --backend="$BACKEND"

START=specs/engine_start.qnt
$QUINT typecheck "$START"
for variant in engine_start_before engine_start_stop_only engine_start_jump_on_return engine_start_no_zero_bridge engine_start_no_rearm engine_start_current replacement_start_transport_before replacement_start_transport_fixed start_delay_preference_before start_delay_preference_fixed; do
  $QUINT test "$START" --main="$variant" --backend="$BACKEND"
done
# Today: every frame of a match runs on the C engine, a guest arms with the
# host's delay on the frame the host gave it, and stops only when it cannot
# reach the armed host. The first was VIOLATED while a delay of 0 ran on the
# old JS lockstep path: every solo match, and a friend who joined it
# (engine_start_before; soloTest, lateJoinIntoSoloTest). The second was
# VIOLATED while a guest that heard nothing by the deadline armed with its
# own delay (engine_start_before; lostDelayTest). Stopping at the deadline
# without the host sending the delay and start frame again on every open
# stops a guest the host could reach (engine_start_stop_only; lostDelayTest).
# So does arming at 0 with the late join's input bridge defined only for a
# delay of 1 or more: a friend joining a solo match fails its input wait as
# it arrives (engine_start_no_zero_bridge; lateJoinIntoSoloTest), and the
# lifecycle return moving a waiting page's frame when its tab comes back: it
# then stops on the host's start (engine_start_jump_on_return;
# tabReturnWhileWaitingTest). That jump was the only way the host's start
# frame differed from the guest's own (theHostsStartIsWhereTheGuestIs,
# VIOLATED before), which is why RB-INIT-CATCHUP and the overshoot went.
# A match a friend joined runs at a match delay, and no rollback reaches
# back before the frame the host armed at again (aJoinedMatchRunsAboveZero,
# VIOLATED without the re-arm: engine_start_no_rearm; noRollbackBeforeTheRearm).
$QUINT run "$START" --main=engine_start_current --invariant=allHold \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"

# Recovery broadcast obligations and untrusted acknowledgement ordering.
DELIVERY=specs/recovery_delivery.qnt
$QUINT typecheck "$DELIVERY"
for variant in recovery_source_budget_before recovery_source_budget_fixed recovery_delivery_before recovery_delivery_fixed recovery_capacity_before recovery_capacity_fixed recovery_reservation_together recovery_reservation_unowned recovery_reservation_fixed recovery_actor_enabled recovery_actor_disabled recovery_followup_before recovery_followup_fixed recovery_skipped_current recovery_skipped_fixed recovery_partial_before recovery_partial_fixed; do
  $QUINT test "$DELIVERY" --main="$variant" --backend="$BACKEND"
done
$QUINT run "$DELIVERY" --main=recovery_delivery_fixed --invariant=allHold \
  --max-samples=20000 --max-steps=20 --backend="$BACKEND"

$QUINT run "$DELIVERY" --main=recovery_capacity_fixed --invariant=atMostOneTransferPerSlot \
  --max-samples=20000 --max-steps=20 --backend="$BACKEND"

$QUINT run "$DELIVERY" --main=recovery_reservation_fixed --invariant=allHold \
  --max-samples=10000 --max-steps=6 --backend="$BACKEND"

for variant in recovery_actor_enabled recovery_actor_disabled; do
  $QUINT run "$DELIVERY" --main="$variant" --invariant=allHold \
    --max-samples=10000 --max-steps=20 --backend="$BACKEND"
done

$QUINT run "$DELIVERY" --main=recovery_followup_fixed --invariant=allHold --max-samples=10000 --max-steps=15 --backend="$BACKEND"
# VIOLATED on recovery_skipped_current: a recipient skipped by a follow-up
# broadcast settles on its earlier state (skippedThenAckedTest).
$QUINT run "$DELIVERY" --main=recovery_skipped_fixed --invariant=allHold --max-samples=10000 --max-steps=12 --backend="$BACKEND"

# Only the current host channel may mutate incoming state assembly.
$QUINT typecheck specs/sync_channel_owner.qnt
for variant in sync_channel_owner_before sync_channel_owner_fixed; do
  $QUINT test specs/sync_channel_owner.qnt --main="$variant" --backend="$BACKEND"
done
$QUINT run specs/sync_channel_owner.qnt --main=sync_channel_owner_fixed --invariant=allHold --max-samples=10000 --max-steps=10 --backend="$BACKEND"
LIFECYCLE=specs/recovery_lifecycle.qnt
$QUINT typecheck "$LIFECYCLE"
for variant in recovery_lifecycle_before recovery_lifecycle_fixed; do
  $QUINT test "$LIFECYCLE" --main="$variant" --backend="$BACKEND"
done
$QUINT run "$LIFECYCLE" --main=recovery_lifecycle_fixed --invariant=allHold --max-samples=10000 --max-steps=10 --backend="$BACKEND"

# Neutral JS placeholders must not suppress the first real native input.
$QUINT typecheck specs/input_placeholder.qnt
$QUINT test specs/input_placeholder.qnt --main=input_placeholder_before --backend="$BACKEND"
$QUINT test specs/input_placeholder.qnt --main=input_placeholder_fixed --backend="$BACKEND"
$QUINT run specs/input_placeholder.qnt --main=input_placeholder_fixed --invariant=allHold --max-samples=10000 --max-steps=10 --backend="$BACKEND"

# A replay applies a confirmed input's real value: the prediction flag is read
# together with the tag it was set for. VIOLATED while the replay branch read
# the bare flag, which a prediction 256 tags older could leave set
# (stale_prediction_flag_before; staleFlagTest).
STALE=specs/stale_prediction_flag.qnt
$QUINT typecheck "$STALE"
for variant in stale_prediction_flag_before stale_prediction_flag_fixed; do
  $QUINT test "$STALE" --main="$variant" --backend="$BACKEND"
done
$QUINT run "$STALE" --main=stale_prediction_flag_fixed --invariant=allHold \
  --max-samples=20000 --max-steps=20 --backend="$BACKEND"
ACK=specs/recovery_ack.qnt
$QUINT typecheck "$ACK"
for variant in recovery_ack_before recovery_ack_fixed; do
  $QUINT test "$ACK" --main="$variant" --backend="$BACKEND"
done
$QUINT run "$ACK" --main=recovery_ack_fixed --invariant=exactAttemptOnly --max-samples=10000 --max-steps=10 --backend="$BACKEND"

# Recovery state application retains ordering and requires native alignment.
$QUINT typecheck specs/recovery_apply_boundary.qnt
$QUINT test specs/recovery_apply_boundary.qnt --main=recovery_apply_boundary_before --backend="$BACKEND"
$QUINT test specs/recovery_apply_boundary.qnt --main=recovery_apply_boundary_fixed --backend="$BACKEND"
$QUINT run specs/recovery_apply_boundary.qnt --main=recovery_apply_boundary_fixed --invariant=allHold --max-samples=10000 --max-steps=10 --backend="$BACKEND"

$QUINT run specs/recovery_delivery.qnt --main=recovery_source_budget_fixed --invariant=allHold --max-samples=10000 --max-steps=20 --backend="$BACKEND"

$QUINT typecheck specs/game_end.qnt
$QUINT test specs/game_end.qnt --main=game_end_before --backend="$BACKEND"
$QUINT test specs/game_end.qnt --main=game_end_fixed --backend="$BACKEND"

$QUINT typecheck specs/late_join_drop_ready.qnt
$QUINT test specs/late_join_drop_ready.qnt --main=late_join_drop_ready_before --backend="$BACKEND"
$QUINT test specs/late_join_drop_ready.qnt --main=late_join_drop_ready_fixed --backend="$BACKEND"
$QUINT run specs/late_join_drop_ready.qnt --main=late_join_drop_ready_fixed --invariant=noUnreadyMeshAdmission --max-samples=10000 --max-steps=10 --backend="$BACKEND"
# Host roster input-ownership window in front of the delayed apply frame.
$QUINT typecheck specs/late_join_input_admission.qnt
$QUINT test specs/late_join_input_admission.qnt --main=late_join_input_admission_before --backend="$BACKEND"
$QUINT test specs/late_join_input_admission.qnt --main=late_join_input_admission_fixed --backend="$BACKEND"

# Touch shortcut input ownership: release/cancel cannot clear real controls.
$QUINT test specs/reset_combo.qnt --backend="$BACKEND"
$QUINT run specs/reset_combo.qnt --invariant='otherInputPreserved and releasedMeansNoShortcut' --max-samples=1000 --max-steps=20 --backend="$BACKEND"
# Reconnecting sockets cannot reset the server-roster player's capture budget.
$QUINT test specs/recovery_delivery.qnt --main=recovery_budget_identity_before --backend="$BACKEND"
$QUINT test specs/recovery_delivery.qnt --main=recovery_budget_identity_fixed --backend="$BACKEND"
$QUINT run specs/recovery_delivery.qnt --main=recovery_budget_identity_fixed --invariant=rotationCannotRenew --max-samples=10000 --max-steps=20 --backend="$BACKEND"

# Review orderings: repeated serves, deferred readiness, roster gaps and identity churn.
$QUINT typecheck specs/recovery_review.qnt
$QUINT test specs/recovery_review.qnt --main=recovery_review_before --backend="$BACKEND"
$QUINT test specs/recovery_review.qnt --main=recovery_review_fixed --backend="$BACKEND"
$QUINT run specs/recovery_review.qnt --main=recovery_review_fixed --invariant=allHold --max-samples=10000 --max-steps=30 --backend="$BACKEND"

# Match notices expire and never follow a player back to the room.
$QUINT test specs/play_notices.qnt --main=play_notices_before --backend="$BACKEND"
$QUINT test specs/play_notices.qnt --main=play_notices_fixed --backend="$BACKEND"
$QUINT run specs/play_notices.qnt --main=play_notices_fixed --invariant=currentMatchOnly --max-samples=1000 --max-steps=20 --backend="$BACKEND"

# Native paused-game helper: phase/owner changes always release and rearm.
$QUINT test specs/contextual_reset.qnt --main=contextual_reset_before --backend="$BACKEND"
$QUINT test specs/contextual_reset.qnt --main=contextual_reset_fixed --backend="$BACKEND"
$QUINT run specs/contextual_reset.qnt --main=contextual_reset_fixed --invariant='safeHold and physicalPreserved' --max-samples=1000 --max-steps=30 --backend="$BACKEND"

# A late join seeds only the original peers' same-generation confirmed input.
$QUINT test specs/late_join_input_bridge.qnt --main=late_join_input_bridge_before --backend="$BACKEND"
$QUINT test specs/late_join_input_bridge.qnt --main=late_join_input_bridge_fixed --backend="$BACKEND"
$QUINT run specs/late_join_input_bridge.qnt --main=late_join_input_bridge_fixed --invariant='separateReadyFromBridge and snapshotGenerationOnly and noConfirmedPlaceholder' --max-samples=1000 --max-steps=10 --backend="$BACKEND"

# A new guest can answer Ready but may not play with an original input missing.
$QUINT test specs/late_join_input_bootstrap.qnt --main=late_join_input_bootstrap_before --backend="$BACKEND"
$QUINT test specs/late_join_input_bootstrap.qnt --main=late_join_input_bootstrap_fixed --backend="$BACKEND"
$QUINT run specs/late_join_input_bootstrap.qnt --main=late_join_input_bootstrap_fixed --invariant=neverAdvanceOnMissing --max-samples=1000 --max-steps=10 --backend="$BACKEND"

# Around a join every page applies the host's inputs for every slot: before,
# each page's bootstrap window started at the frame it heard of the join and
# its placeholders ran as real inputs (late_join_input_agreement_before;
# joinerMissesTheTagsBelowFirstLiveTest, pagesHearAtDifferentFramesTest,
# rosterAfterTheStateTest, aPageThatHearsLateTakesTheHostsStateTest).
AGREEMENT=specs/late_join_input_agreement.qnt
$QUINT typecheck "$AGREEMENT"
$QUINT test "$AGREEMENT" --main=late_join_input_agreement_before --backend="$BACKEND"
$QUINT test "$AGREEMENT" --main=late_join_input_agreement_fixed --backend="$BACKEND"
$QUINT run "$AGREEMENT" --main=late_join_input_agreement_fixed --invariant=allHold --max-samples=10000 --max-steps=2 --backend="$BACKEND"

BOOT_CONTINUATION=specs/late_join_boot_continuation.qnt
$QUINT typecheck "$BOOT_CONTINUATION"
$QUINT test "$BOOT_CONTINUATION" --main=late_join_boot_continuation_before --backend="$BACKEND"
$QUINT test "$BOOT_CONTINUATION" --main=late_join_boot_continuation_fixed --backend="$BACKEND"
$QUINT run "$BOOT_CONTINUATION" --main=late_join_boot_continuation_fixed --invariant=noGenericBootAfterValidatedHandoff --max-samples=1000 --max-steps=10 --backend="$BACKEND"

# ── Which controllers the game sees as plugged in, frame by frame ─────────
MASK=specs/controller_mask.qnt
$QUINT typecheck "$MASK"
for variant in controller_mask_before controller_mask_unversioned controller_mask_fixed \
  roster_prelude_lane_before roster_prelude_lane_fixed; do
  $QUINT test "$MASK" --main="$variant" --backend="$BACKEND"
done
# Before, each page set the mask when it heard the roster: pages ran the
# frames between their arrival points with different masks
# (controller_mask_before; arrivalOrderTest), and a rollback across the change
# ran earlier frames again with the new one (rollbackAcrossTheChangeTest).
# Today the change takes effect at the roster frame + LEAD on every page, and
# a guest that hears it late asks for the host's state (lateArrivalTest).
# Scheduling whatever the other pages did put a match that spans a deploy on
# two rules (controller_mask_unversioned; oldGuestTest, oldHostTest,
# oldJoinerTest); today the host's rule is the match's, scheduled only while
# every player page can.
$QUINT run "$MASK" --main=controller_mask_fixed --invariant=allHold \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"

# An incomplete roster prelude never follows a replacement primary channel.
$QUINT run "$MASK" --main=roster_prelude_lane_fixed --invariant=rosterPreludeStaysOnItsLane \
  --max-samples=2000 --max-steps=10 --backend="$BACKEND"

# ── What a removed player's slot is fed with, frame by frame ──────────────
REMOVED=specs/removed_input.qnt
$QUINT typecheck "$REMOVED"
for variant in removed_input_before removed_input_fixed removed_input_mid_replay \
  removed_input_delay_one_unheld removed_input_delay_one_fixed; do
  $QUINT test "$REMOVED" --main="$variant" --backend="$BACKEND"
done
# Before, each page cut the removed player's input when it learned of the
# removal: a guest ahead of the host ran frames past the host's cut with the
# real inputs (removed_input_before; guestAheadTest), one behind went neutral
# early (guestBehindTest), and a replay after a page's cut ran earlier frames
# again neutral (replayAfterTheCutTest). Today the cut is at the host's
# roster frame on every page, below it the host's inputs, and a guest that
# ran frames otherwise runs them again (removedInputAgrees).
$QUINT run "$REMOVED" --main=removed_input_fixed --invariant=allHold \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"
# A replay is run a few frames a tick, so the host can cut (and a guest hear
# the cut) in the middle of one: the cut is at the replay's frame or the last
# roster's, the word is what the ring holds, and the replay runs the rest
# with the cut (hostCutsMidReplayTest, cutAboveTheReplayTest).
$QUINT run "$REMOVED" --main=removed_input_mid_replay --invariant=allHold \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"
# Delay 1 with the admission at the cut's roster frame: the admission's first
# tag is C + 1, which the cut fed neutral as a real input, so the rejoined
# player's input there is stored with no check (removed_input_delay_one_unheld;
# delayOneCollisionTest). The joiner holds its own input neutral below its
# roster frame + MASK_LEAD (#330), so what ran is what it sent (joinerInputRuns).
$QUINT run "$REMOVED" --main=removed_input_delay_one_fixed --invariant=allHold \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"

# ── Opt-in rollback training capture and scheduling ────────────────────────
TRAINING_CAPTURE=specs/training_capture_consent.qnt
$QUINT typecheck "$TRAINING_CAPTURE"
for variant in training_capture_consent_check_at_begin training_capture_consent_fixed; do
  $QUINT test "$TRAINING_CAPTURE" --main="$variant" --backend="$BACKEND"
done
$QUINT run "$TRAINING_CAPTURE" --main=training_capture_consent_fixed --invariant=everyPublicationIsAuthorized \
  --max-samples=5000 --max-steps=15 --backend="$BACKEND"
for variant in training_receipt_owner_live_sockets training_receipt_owner_fixed; do
  $QUINT test "$TRAINING_CAPTURE" --main="$variant" --backend="$BACKEND"
done
$QUINT run "$TRAINING_CAPTURE" --main=training_receipt_owner_fixed --invariant=oneOwnerPerReceipt \
  --max-samples=5000 --max-steps=15 --backend="$BACKEND"

TRAINING_PROMPT=specs/training_consent_prompt.qnt
$QUINT typecheck "$TRAINING_PROMPT"
$QUINT test "$TRAINING_PROMPT" --backend="$BACKEND"
$QUINT run "$TRAINING_PROMPT" --invariant=allHold --max-samples=5000 --max-steps=15 --backend="$BACKEND"

TRAINING_QUALITY=specs/training_capture_quality.qnt
$QUINT typecheck "$TRAINING_QUALITY"
$QUINT test "$TRAINING_QUALITY" --main=training_capture_quality --backend="$BACKEND"
$QUINT run "$TRAINING_QUALITY" --main=training_capture_quality --invariant=allHold \
  --max-samples=10000 --max-steps=20 --backend="$BACKEND"
$QUINT test "$TRAINING_QUALITY" --main=training_capture_checkpoint --backend="$BACKEND"
$QUINT run "$TRAINING_QUALITY" --main=training_capture_checkpoint --invariant=verifiedPrefix \
  --max-samples=10000 --max-steps=12 --backend="$BACKEND"

TRAINING_STORAGE=specs/training_storage.qnt
$QUINT typecheck "$TRAINING_STORAGE"
for variant in training_storage_fixed training_storage_without_fence; do
  $QUINT test "$TRAINING_STORAGE" --main="$variant" --backend="$BACKEND"
done
$QUINT run "$TRAINING_STORAGE" --main=training_storage_fixed --invariant=allHold \
  --max-samples=10000 --max-steps=20 --backend="$BACKEND"

TRAINING_SCHEDULE=specs/training_schedule.qnt
$QUINT typecheck "$TRAINING_SCHEDULE"
$QUINT test "$TRAINING_SCHEDULE" --main=training_schedule --backend="$BACKEND"
$QUINT run "$TRAINING_SCHEDULE" --main=training_schedule --invariant=allHold \
  --max-samples=10000 --max-steps=20 --backend="$BACKEND"
$QUINT test "$TRAINING_SCHEDULE" --main=training_dataset_join --backend="$BACKEND"
$QUINT run "$TRAINING_SCHEDULE" --main=training_dataset_join --invariant=everyLabelHasTheRightOwner \
  --max-samples=10000 --max-steps=8 --backend="$BACKEND"
$QUINT test "$TRAINING_SCHEDULE" --main=training_schedule_lease --backend="$BACKEND"
$QUINT run "$TRAINING_SCHEDULE" --main=training_schedule_lease --invariant=safePublication \
  --max-samples=10000 --max-steps=14 --backend="$BACKEND"

TRAINING_REPLAY=specs/training_replay.qnt
$QUINT typecheck "$TRAINING_REPLAY"
$QUINT test "$TRAINING_REPLAY" --main=training_replay --backend="$BACKEND"
$QUINT run "$TRAINING_REPLAY" --main=training_replay --invariant=accountsForEveryCorrection \
  --max-samples=10000 --max-steps=12 --backend="$BACKEND"
$QUINT test "$TRAINING_REPLAY" --main=training_policy --backend="$BACKEND"
$QUINT run "$TRAINING_REPLAY" --main=training_policy --invariant=testDoesNotTrain \
  --max-samples=10000 --max-steps=12 --backend="$BACKEND"

# ── The server's store for a player's session log ──────────────────────────
STORE=specs/session_log_store.qnt
$QUINT typecheck "$STORE"
for variant in session_log_store_before session_log_store_per_flush session_log_store_unrecorded \
  session_log_store_unbounded session_log_store_current; do
  $QUINT test "$STORE" --main="$variant" --backend="$BACKEND"
done
# Each run of JS lines or of C lines is its own row, in order, and each kind
# has its own store: the rows come back in the order the page logged them,
# and neither kind's volume evicts the other's lines. The second and third
# are VIOLATED with one store (session_log_store_before;
# jsLinesPushACLineOutTest, cLinesPushAJsLineOutTest), the first with a JS
# row and a C row per flush (session_log_store_per_flush;
# cLinesInTheMiddleOfAFlushTest). A reader can tell what a cap deleted
# (truncationIsVisible): VIOLATED with no record of it
# (session_log_store_unrecorded; evictionIsRecordedTest). No flush adds more
# than its bound of rows (rowsPerFlushBounded): VIOLATED with one row per run
# and no bound (session_log_store_unbounded; alternatingLinesTest).
for variant in session_log_page_exit_before session_log_page_exit_current \
  session_log_native_sample_before session_log_native_sample_fixed; do
  $QUINT test "$STORE" --main="$variant" --backend="$BACKEND"
done
$QUINT run "$STORE" --main=session_log_page_exit_current --invariant=newestWasSubmitted \
  --max-samples=1000 --max-steps=5 --backend="$BACKEND"
$QUINT run "$STORE" --main=session_log_native_sample_fixed --invariant=submissionPreservesBufferedRecords \
  --max-samples=1000 --max-steps=6 --backend="$BACKEND"
$QUINT run "$STORE" --main=session_log_store_current --invariant=allHold \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"

# ── Archiving a match's log off D1, and evicting it ────────────────────────
ARCHIVE=specs/log_archive.qnt
$QUINT typecheck "$ARCHIVE"
for variant in log_archive_record_first log_archive_evict_all log_archive_archive_only \
  log_archive_ignore_tombstone log_archive_read_all_tail log_archive_delete_by_id_only \
  log_archive_key_by_through log_archive_any_store log_archive_current; do
  $QUINT test "$ARCHIVE" --main="$variant" --backend="$BACKEND"
done
# A match's log is always readable, from exactly one place: D1 until it is
# evicted, then the archive the record's token names and the D1 chunks it
# does not hold. VIOLATED by an eviction of every chunk and by a reader of
# the archive alone (log_archive_evict_all, log_archive_archive_only;
# lateChunkTest), by a reader of every chunk left in D1 after an eviction
# that stopped part-way (log_archive_read_all_tail; partialEvictionTest), and
# by a DELETE by id alone run again after a chunk reused an archived id
# (log_archive_delete_by_id_only; deleteAgainAfterReuseTest), and by an
# archive and eviction into a store a deploy wipes (log_archive_any_store;
# localStoreTest). The archive is
# recorded only once complete and nothing takes it back after
# (archivedOnlyWhenComplete): VIOLATED by recording it before the uploads are
# confirmed (log_archive_record_first; failedUploadTest) and by two archivers
# sharing keys (log_archive_key_by_through; twoArchiversAtOnceTest).
# Retention leaves nothing behind (retentionLeavesNothing): VIOLATED by an
# archive that keeps its objects after finding the match tombstoned
# (log_archive_ignore_tombstone; deleteDuringArchiveTest).
$QUINT run "$ARCHIVE" --main=log_archive_current --invariant=allHold \
  --max-samples=20000 --max-steps=25 --backend="$BACKEND"

# An out-of-date matrix must not produce a green job that checked nothing.
if [ "$selected" -eq 0 ]; then
  echo "shard $shard of $shards selected no checks" >&2
  exit 2
fi
