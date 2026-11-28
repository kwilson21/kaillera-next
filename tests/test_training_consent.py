import asyncio

import httpx
import pytest
from db_test_support import make_backend, run_async
from src import db, training_consent
from src.api.app import create_app

RECEIPT = "a1" * 32


@pytest.mark.parametrize("kind", ["sqlite", "d1"])
def test_withdrawal_blocks_stale_grants_and_preserves_contributor_id(kind, tmp_path):
    async def scenario():
        await db.init_db(str(tmp_path / "consent.db"), backend=make_backend(kind, tmp_path))
        try:
            assert await training_consent.get_consent(RECEIPT) is None
            assert await training_consent.grant_consent(RECEIPT, expected_revision=0, notice_version=1)
            first = await training_consent.get_consent(RECEIPT)
            assert first is not None and first.revision == 1 and first.notice_version == 1

            await training_consent.withdraw_consent(RECEIPT)
            assert not await training_consent.grant_consent(RECEIPT, expected_revision=1, notice_version=1)
            assert await training_consent.get_consent(RECEIPT) == training_consent.Consent(
                first.contributor_id, 2, None
            )

            assert await training_consent.grant_consent(RECEIPT, expected_revision=2, notice_version=2)
            assert await training_consent.get_consent(RECEIPT) == training_consent.Consent(first.contributor_id, 3, 2)
            assert await training_consent.get_consent("b2" * 32) is None
        finally:
            await db.close_db()

    run_async(scenario())


@pytest.mark.parametrize("kind", ["sqlite", "d1"])
def test_withdrawal_fences_the_first_grant_even_if_requests_race(kind, tmp_path):
    async def scenario():
        await db.init_db(str(tmp_path / "consent.db"), backend=make_backend(kind, tmp_path))
        try:
            await asyncio.gather(
                training_consent.withdraw_consent(RECEIPT),
                training_consent.grant_consent(RECEIPT, expected_revision=0, notice_version=1),
            )
            current = await training_consent.get_consent(RECEIPT)
            assert current is not None and current.notice_version is None
            assert not await training_consent.grant_consent(RECEIPT, expected_revision=0, notice_version=1)
        finally:
            await db.close_db()

    run_async(scenario())


def test_malformed_receipts_are_rejected_before_database_access():
    with pytest.raises(ValueError, match="Invalid training consent receipt"):
        run_async(training_consent.get_consent("a room or player ID"))


def test_http_choice_requires_the_current_notice_and_withdrawal_stays_available(tmp_path, monkeypatch):
    async def scenario():
        await db.init_db(str(tmp_path / "consent.db"))
        transport = httpx.ASGITransport(app=create_app())
        try:
            async with httpx.AsyncClient(transport=transport, base_url="http://localhost") as client:
                path = "/api/input-training/consent"
                headers = {"Authorization": f"Bearer {RECEIPT}"}
                choice = {"noticeVersion": training_consent.NOTICE_VERSION, "expectedRevision": 0}
                assert (await client.get(path)).status_code == 401
                initial = await client.get(path, headers=headers)
                assert initial.json() == {
                    "enabled": False,
                    "noticeVersion": training_consent.NOTICE_VERSION,
                    "acceptedNoticeVersion": None,
                    "revision": 0,
                }
                assert "no-store" in initial.headers["cache-control"]
                assert (await client.post(path, headers=headers, json=choice)).status_code == 404

                monkeypatch.setenv("KN_INPUT_TRAINING_ENABLED", "1")
                stale = {**choice, "noticeVersion": training_consent.NOTICE_VERSION + 1}
                assert (await client.post(path, headers=headers, json=stale)).status_code == 409
                assert (await client.post(path, headers=headers, json=choice)).status_code == 204
                assert (await client.post(path, headers=headers, json=choice)).status_code == 409
                accepted = (await client.get(path, headers=headers)).json()
                assert accepted["acceptedNoticeVersion"] == choice["noticeVersion"]

                monkeypatch.delenv("KN_INPUT_TRAINING_ENABLED", raising=False)
                assert (await client.post("/api/input-training/withdraw", headers=headers)).status_code == 204
                withdrawn = (await client.get(path, headers=headers)).json()
                assert withdrawn["acceptedNoticeVersion"] is None and withdrawn["revision"] == 2
        finally:
            await db.close_db()

    monkeypatch.delenv("KN_INPUT_TRAINING_ENABLED", raising=False)
    run_async(scenario())
