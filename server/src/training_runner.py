"""Entry point for the isolated scheduled Rollback input-training job."""

from __future__ import annotations

import asyncio
import logging
import os
from pathlib import Path

from src import db
from src.dbbackend import backend_from_env
from src.training_dataset import TrainingDataset
from src.training_evaluate import evaluate_manifest
from src.training_jobs import Job
from src.training_manifest import Manifest
from src.training_native import NativeReplay, matches_live_baseline
from src.training_scheduler import run_scheduled_check
from src.training_store import configured_store


async def run() -> None:
    backend = backend_from_env()
    if backend.name != "d1":
        raise RuntimeError("The scheduled input-training job requires D1")
    store = configured_store()
    if store is None:
        raise RuntimeError("The scheduled input-training job requires its private R2 bucket")
    native = NativeReplay(Path(os.environ.get("KN_TRAINING_REPLAY_LIBRARY", "/app/training-replay.so")))
    dataset = TrainingDataset(store, verify_window=lambda window: matches_live_baseline(native, window))

    async def evaluate(_job: Job, manifest: Manifest) -> dict:
        return await evaluate_manifest(dataset, native, manifest)

    await db.init_db(backend=backend)
    try:
        await run_scheduled_check(dataset, evaluate)
    finally:
        native.close()
        await db.close_db()


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    logging.getLogger("httpx").setLevel(logging.WARNING)
    asyncio.run(run())
