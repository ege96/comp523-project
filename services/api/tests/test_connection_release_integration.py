"""Read routes give their pooled connection back before the response is serialized."""

import asyncio
from collections.abc import Iterator

import anyio.to_thread
import httpx2
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, delete
from sqlalchemy.orm import Session
from swayambhu_core.models import AdminRow, InterviewRow, SegmentRow

from swayambhu_api import db
from swayambhu_api.auth import get_token_verifier
from swayambhu_api.config import Settings
from swayambhu_api.main import app
from tests.fakes import TokenSigner

pytestmark = pytest.mark.integration


@pytest.fixture
def interview(db_session: Session) -> Iterator[InterviewRow]:
    db_session.execute(delete(InterviewRow))
    db_session.execute(delete(AdminRow))
    db_session.add(AdminRow(email="a@example.org", auth_provider="firebase", auth_subject="uid-1"))
    row = InterviewRow(title="A story", visibility="public")
    db_session.add(row)
    db_session.flush()
    db_session.add(
        SegmentRow(interview_id=row.id, seq=0, start_ms=0, end_ms=1000, original_machine="x")
    )
    db_session.commit()
    yield row
    db_session.rollback()
    db_session.execute(delete(InterviewRow))
    db_session.execute(delete(AdminRow))
    db_session.commit()


@pytest.fixture
def one_connection(settings: Settings, monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    engine = create_engine(
        db.sqlalchemy_url(settings.database_url), pool_size=1, max_overflow=0, pool_timeout=2
    )
    monkeypatch.setattr(db, "get_engine", lambda _settings: engine)
    yield
    engine.dispose()


@pytest.mark.parametrize(
    ("path", "signed_in"),
    [
        ("/api/interviews", False),
        ("/api/interviews/{id}", False),
        ("/api/interviews/{id}/segments", False),
        ("/api/search/filters", False),
        ("/api/interviews/{id}", True),
        ("/api/auth/me", True),
        ("/api/admin/interview-counts", True),
        ("/api/interviews/{id}/jobs", True),
        ("/api/interviews/{id}/transcript", True),
    ],
)
def test_concurrent_requests_share_a_tiny_pool(
    client: TestClient,
    interview: InterviewRow,
    one_connection: None,
    path: str,
    signed_in: bool,
) -> None:
    signer = TokenSigner()
    verifier = signer.verifier()
    app.dependency_overrides[get_token_verifier] = lambda: verifier
    headers = {"Authorization": f"Bearer {signer.token()}"} if signed_in else {}

    async def burst() -> list[int]:
        # Fewer threads than requests, so threads waiting for a connection can use them all up.
        anyio.to_thread.current_default_thread_limiter().total_tokens = 4
        transport = httpx2.ASGITransport(app=app, raise_app_exceptions=False)
        async with httpx2.AsyncClient(transport=transport, base_url="http://test") as http:
            url = path.format(id=interview.id)
            responses = await asyncio.gather(*(http.get(url, headers=headers) for _ in range(16)))
        return [r.status_code for r in responses]

    assert asyncio.run(burst()) == [200] * 16
