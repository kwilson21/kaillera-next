"""Run one covered training milestone in an isolated scheduled process."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable

from src import training_jobs
from src.training_dataset import TrainingDataset
from src.training_jobs import Job
from src.training_manifest import MILESTONES, Manifest, scan_manifest_inputs, select_manifest

log = logging.getLogger(__name__)
Evaluate = Callable[[Job, Manifest], Awaitable[dict]]
HEARTBEAT_SECONDS = 60


class LeaseExpired(RuntimeError):
    pass


async def _keep_lease(job: Job) -> None:
    while True:
        await asyncio.sleep(HEARTBEAT_SECONDS)
        if not await training_jobs.renew(job):
            raise LeaseExpired("Input-training job lost its lease")


async def _evaluate(job: Job, manifest: Manifest, evaluate: Evaluate) -> dict:
    work = asyncio.create_task(evaluate(job, manifest))
    heartbeat = asyncio.create_task(_keep_lease(job))
    try:
        done, _ = await asyncio.wait((work, heartbeat), return_when=asyncio.FIRST_COMPLETED)
        if heartbeat in done:
            await heartbeat
        return await work
    finally:
        work.cancel()
        heartbeat.cancel()
        await asyncio.gather(work, heartbeat, return_exceptions=True)


async def run_scheduled_check(
    dataset: TrainingDataset,
    evaluate: Evaluate,
    *,
    milestones: tuple[int, ...] = MILESTONES,
) -> bool:
    await training_jobs.retire_invalid()
    pending = await training_jobs.remaining_milestones(milestones)
    if not pending:
        return False
    first = pending[0]
    if len(await dataset.store.candidate_matches(limit=first)) < first:
        log.info("Input training is waiting for more matches with consented receiver timing")
        return False
    verified = await scan_manifest_inputs(dataset)
    manifest = select_manifest(verified, first)
    if manifest is None:
        log.info("Input training is waiting for verified match and held-out player coverage")
        return False
    job = await training_jobs.claim(first, manifest)
    if job is None:
        return False
    try:
        metrics = await _evaluate(job, manifest, evaluate)
        result = {"coverage": manifest.coverage(), "evaluation": metrics}
        accepted = await training_jobs.record_result(job, result)
        if accepted:
            log.info("Input training evaluated milestone %d", first)
        else:
            log.info("Input training result was discarded after its eligibility changed")
        return accepted
    finally:
        await training_jobs.abandon(job)
