import asyncio
import hashlib
import time
from itertools import cycle

from db_test_support import run_async
from sqlalchemy import select, update
from src import db, training_consent, training_jobs
from src.blobstore import LocalBlobStore
from src.schema import TrainingJob, TrainingJobMatch
from src.training_dataset import TrainingDataset
from src.training_manifest import Manifest, ManifestMatch, player_split, select_manifest
from src.training_scheduler import run_scheduled_check
from src.training_store import CaptureChunk, StagedChunk, TrainingStore

GAMES = ("ssb64", "smash-remix")


def _coverage_matches(size):
    ids = [hashlib.sha256(f"test-{i}".encode()).hexdigest()[:32] for i in range(100)]
    train = cycle(value for value in ids if player_split(value) == "train")
    test = cycle(value for value in ids if player_split(value) == "test")
    for index in range(size):
        players = test if index >= size - size // 5 else train
        yield ManifestMatch(
            f"{index:032x}",
            GAMES[index % 2],
            frozenset((next(players), next(players))),
            frozenset((f"{index:064x}",)),
            600,
            200,
        )


def test_milestone_counts_distinct_matches_with_disjoint_players_and_coverage_in_both_games():
    matches = list(_coverage_matches(250))
    first = select_manifest(matches, 100)
    assert (len(first.train), len(first.test)) == (80, 20)
    for partition, selected in (("train", first.train), ("test", first.test)):
        assert all(player_split(player) == partition for match in selected for player in match.contributors)
        assert {match.game for match in selected} == set(GAMES)
    assert first.fingerprint == select_manifest(reversed(matches), 100).fingerprint
    assert select_manifest(matches, 250).count == 250
    assert select_manifest(matches, 500) is None
    assert select_manifest((m for m in matches if m.game == "ssb64"), 100) is None
    assert select_manifest([*matches[:99], matches[0]], 100) is None

    base = list(_coverage_matches(100))
    crossed = ManifestMatch("x", "ssb64", base[0].contributors | base[-1].contributors, base[-1].sources, 600, 200)
    assert select_manifest([*base[:-1], crossed], 100) is None
    sparse = [
        ManifestMatch(old.id, old.game, base[-1].contributors if i % 2 else base[0].contributors, old.sources, 600, 200)
        for i, old in enumerate(base)
    ]
    assert select_manifest(sparse, 100) is None


async def _source(store, receipt, *, match="1" * 32):
    assert await training_consent.grant_consent(receipt, 0, 1)
    grant = await training_consent.get_consent(receipt)
    source = CaptureChunk(match, "2" * 32, 0, "owner", 0, 20, 25, "ssb64", "test", int(time.time()), (grant,))
    staged = await store.stage(source, b"{}")
    assert isinstance(staged, StagedChunk) and await store.publish(staged)
    return ManifestMatch(match, "ssb64", frozenset((grant.contributor_id,)), frozenset((staged.chunk_id,)), 600, 200)


def test_one_job_runs_and_only_its_current_attempt_can_finish(tmp_path):
    async def scenario():
        await db.init_db(str(tmp_path / "jobs.db"))
        try:
            store = TrainingStore(LocalBlobStore(tmp_path / "input"))
            source = await _source(store, "ab" * 32)
            manifest = Manifest((source,), ())
            attempts = await asyncio.gather(training_jobs.claim(1, manifest), training_jobs.claim(1, manifest))
            running = [attempt for attempt in attempts if attempt is not None]
            assert len(running) == 1
            first = running[0]
            assert await training_jobs.renew(first)
            await db.run(update(TrainingJob).values(lease_until=0))
            restarted = await training_jobs.claim(1, manifest)
            assert restarted.attempt != first.attempt
            assert not await training_jobs.record_result(first, {"bad": True})
            assert not await training_jobs.renew(first)
            await training_jobs.abandon(first)
            assert await training_jobs.record_result(restarted, {"better": False})
            assert await training_jobs.result(1) == {"better": False}
            assert await training_jobs.remaining_milestones((1, 2)) == (2,)
            assert await training_jobs.claim(1, manifest) is None
            await training_jobs.retire_invalid()
            assert await db.count(select(TrainingJobMatch.attempt)) == 1
        finally:
            await db.close_db()

    run_async(scenario())


def test_withdrawal_hides_completed_result_and_invalidates_active_result(tmp_path):
    async def scenario():
        await db.init_db(str(tmp_path / "jobs.db"))
        try:
            store = TrainingStore(LocalBlobStore(tmp_path / "input"))
            a = await _source(store, "ab" * 32)
            b = await _source(store, "bc" * 32, match="3" * 32)
            done = await training_jobs.claim(1, Manifest((a,), ()))
            assert await training_jobs.record_result(done, {"qualified": True})
            ongoing = await training_jobs.claim(2, Manifest((a,), (b,)))
            assert ongoing and await training_jobs.result(1) == {"qualified": True}

            await training_consent.withdraw_consent("ab" * 32)
            assert await training_jobs.result(1) is None
            assert not await training_jobs.record_result(ongoing, {"qualified": True})
            await training_jobs.abandon(ongoing)
            await training_jobs.retire_invalid()
            assert await training_jobs.remaining_milestones((1, 2)) == (1, 2)
            retry = await training_jobs.claim(1, Manifest((b,), ()))
            assert retry and await training_jobs.record_result(retry, {"qualified": False})
        finally:
            await db.close_db()

    run_async(scenario())


def test_job_result_checks_exact_sources_and_their_match(tmp_path):
    async def scenario():
        await db.init_db(str(tmp_path / "jobs.db"))
        try:
            store = TrainingStore(LocalBlobStore(tmp_path / "input"))
            a = await _source(store, "ab" * 32)
            b = await _source(store, "bc" * 32, match="3" * 32)
            relabelled = ManifestMatch(b.id, b.game, b.contributors, a.sources, b.frames, b.late_inputs)
            assert await training_jobs.claim(1, Manifest((relabelled,), ())) is None
            original = await training_jobs.claim(1, Manifest((a,), ()))
            assert original and await training_jobs.record_result(original, {"qualified": True})
            await store.exclude_after(b.id, "2" * 32, -1)
            assert await training_jobs.result(1) == {"qualified": True}
            await store.exclude_after(a.id, "2" * 32, -1)
            assert await training_jobs.result(1) is None
            await training_jobs.retire_invalid()
            assert await db.count(select(TrainingJobMatch.attempt)) == 0
        finally:
            await db.close_db()

    run_async(scenario())


def test_scheduler_waits_without_fetching_objects_or_running_training(tmp_path):
    async def scenario():
        await db.init_db(str(tmp_path / "jobs.db"))
        try:
            store = TrainingStore(LocalBlobStore(tmp_path / "input"))
            await _source(store, "ab" * 32)

            async def evaluate(*args):
                raise AssertionError("no viable milestone")

            assert not await run_scheduled_check(TrainingDataset(store), evaluate)
            assert await db.count(select(TrainingJob.milestone)) == 0
        finally:
            await db.close_db()

    run_async(scenario())


def test_scheduled_milestone_runs_once_with_verified_storage_and_reloadable_sources(tmp_path):
    from src.api.payloads import TrainingTimingEvent
    from src.training_manifest import load_manifest_match
    from test_training_dataset import GUEST_INPUT, HOST_INPUT, Fixture

    async def scenario():
        await db.init_db(str(tmp_path / "jobs.db"))
        try:
            data = Fixture(tmp_path)
            grants = {"train": [], "test": []}
            for i in range(160):
                grant = await data.grant(f"{i:064x}")
                grants[player_split(grant.contributor_id)].append(grant)
                if len(grants["train"]) >= 8 and len(grants["test"]) >= 4:
                    break
            train, test = (cycle(grants[split]) for split in ("train", "test"))
            events = [
                event
                for frame in range(100, 630)
                for event in (
                    TrainingTimingEvent(kind="feed", slot=1, frame=frame, tag=frame - 4),
                    TrainingTimingEvent(kind="advance", slot=None, frame=frame, tag=frame - 3),
                )
            ]
            for i in range(100):
                players = train if i < 80 else test
                host, guest = next(players), next(players)
                match_id, game = f"{i:032x}", GAMES[i % 2]
                await data.owner("2", 0, host, 90, 630, HOST_INPUT, match=match_id, game=game)
                await data.owner("3", 1, guest, 90, 630, GUEST_INPUT, match=match_id, game=game)
                await data.put(
                    "4", "timing", 0, [(0, host), (1, guest)], 100, 629, match=match_id, game=game, events=events
                )

            dataset = TrainingDataset(data.store)
            evaluations = []

            async def evaluate(job, manifest):
                evaluations.append(job.milestone)
                assert len(manifest.train) == 80
                assert len(manifest.test) == 20
                assert manifest.fingerprint == job.manifest
                for item in (*manifest.train[:1], *manifest.test[:1]):
                    reloaded = await load_manifest_match(dataset, item)
                    assert reloaded and reloaded.scored_frames == 498
                return {"passed": False, "evaluated": 100}

            assert await run_scheduled_check(dataset, evaluate)
            assert not await run_scheduled_check(dataset, evaluate)
            assert evaluations == [100]
            report = await training_jobs.result(100)
            assert report["evaluation"] == {"passed": False, "evaluated": 100}
            assert report["coverage"]["test"]["games"] == {"ssb64": 10, "smash-remix": 10}
        finally:
            await db.close_db()

    run_async(scenario())
