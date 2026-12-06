import asyncio
import base64
import errno
import shutil
import uuid
from collections.abc import Callable, Iterator
from datetime import date
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from httpx2 import Response
from sqlalchemy import delete, select
from sqlalchemy.orm import Session
from swayambhu_core.models import (
    AdminRow,
    IntervieweeRow,
    InterviewRow,
    JobRow,
    MediaFileRow,
)

from swayambhu_api import uploads
from swayambhu_api.admins import Admin
from swayambhu_api.auth import Viewer, get_viewer, require_admin
from swayambhu_api.config import Settings, get_settings
from swayambhu_api.main import app

RECORDING = bytes(range(256)) * 400  # 100 KiB
TUS = {"Tus-Resumable": "1.0.0"}


@pytest.fixture
def settings(tmp_path: Path) -> Iterator[Settings]:
    settings = Settings(
        media_root=tmp_path, max_upload_bytes=2 * len(RECORDING), upload_chunk_max_bytes=60_000
    )
    original = uploads.storage.files_dir
    uploads.storage.files_dir = str(uploads.uploads_dir(settings))
    yield settings
    uploads.storage.files_dir = original


@pytest.fixture
def client(settings: Settings) -> Iterator[TestClient]:
    app.dependency_overrides[get_settings] = lambda: settings
    yield TestClient(app)
    app.dependency_overrides.clear()


def metadata(**values: str) -> str:
    values = {"filename": "dawn.mp3", **values}
    return ",".join(f"{k} {base64.b64encode(v.encode()).decode()}" for k, v in values.items())


def create(client: TestClient) -> Response:
    meta = metadata(title="Dawn", filetype="audio/mpeg")
    return client.post(
        "/api/uploads",
        headers={**TUS, "Upload-Length": str(len(RECORDING)), "Upload-Metadata": meta},
    )


def send(client: TestClient, location: str, offset: int, chunk: bytes) -> Response:
    return client.patch(
        location,
        content=chunk,
        headers={**TUS, "Upload-Offset": str(offset),
                 "Content-Type": "application/offset+octet-stream"},
    )  # fmt: skip


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("POST", "/api/uploads"),
        ("HEAD", "/api/uploads/0123456789abcdef0123456789abcdef"),
        ("PATCH", "/api/uploads/0123456789abcdef0123456789abcdef"),
        ("DELETE", "/api/uploads/0123456789abcdef0123456789abcdef"),
        ("PATCH", f"/api/interviews/{uuid.uuid4()}"),
        ("GET", f"/api/interviews/{uuid.uuid4()}/jobs"),
        ("GET", "/api/storage"),
        ("GET", "/api/admin/interview-counts"),
    ],
)
def test_anonymous_visitors_are_refused(
    client: TestClient, settings: Settings, method: str, path: str
) -> None:
    headers = {
        **TUS, "Upload-Length": "5", "Upload-Offset": "0",
        "Upload-Metadata": metadata(title="x", filetype="audio/mpeg"),
        "Content-Type": "application/offset+octet-stream",
    }  # fmt: skip
    body = b'{"visibility": "public"}' if path.startswith("/api/interviews") else b"audio"
    res = client.request(method, path, content=body, headers=headers)
    assert res.status_code == 401
    assert not settings.media_root.exists() or not any(settings.media_root.rglob("*"))


@pytest.fixture
def admin(db_session: Session, client: TestClient) -> Iterator[Admin]:
    """Requests from `client` come from a signed-in admin; the tables start empty."""
    for table in (InterviewRow, IntervieweeRow, AdminRow):
        db_session.execute(delete(table))
    row = AdminRow(email="lead@example.org")
    db_session.add(row)
    db_session.commit()
    signed_in = Admin(row.id, row.email)
    app.dependency_overrides[require_admin] = lambda: signed_in
    yield signed_in
    db_session.rollback()
    for table in (InterviewRow, IntervieweeRow, AdminRow):
        db_session.execute(delete(table))
    db_session.commit()


@pytest.mark.integration
def test_resumed_upload_queues_processing_and_publishing_shows_it_to_visitors(
    client: TestClient, admin: Admin, settings: Settings, db_session: Session
) -> None:
    meta = metadata(
        title=" स्वयम्भूको बिहान ", filetype="audio/mpeg", filename="Dawn.MP3", language="ne",
        interviewee_name="Maya Shakya", recorded_on="2019-05",
    )  # fmt: skip
    res = client.post(
        "/api/uploads",
        headers={**TUS, "Upload-Length": str(len(RECORDING)), "Upload-Metadata": meta},
    )
    assert res.status_code == 201, res.text
    location = res.headers["location"]

    # The first chunk arrives, the connection drops, and the client asks where to resume.
    assert send(client, location, 0, RECORDING[:50_000]).status_code == 204
    assert client.head(location, headers=TUS).headers["upload-offset"] == "50000"
    assert send(client, location, 0, RECORDING[:50_000]).status_code == 409  # stale offset
    assert db_session.scalars(select(InterviewRow)).all() == []  # nothing until it's whole
    res = send(client, location, 50_000, RECORDING[50_000:])
    assert res.status_code == 204, res.text
    interview_id = uuid.UUID(res.headers[uploads.INTERVIEW_ID_HEADER])

    interview = db_session.get(InterviewRow, interview_id)
    assert interview is not None
    assert (interview.title, interview.language_confirmed, interview.visibility) == (
        "स्वयम्भूको बिहान", "ne", "private",
    )  # fmt: skip
    assert (interview.recorded_on, interview.recorded_on_precision) == (date(2019, 5, 1), "month")
    assert (interview.status, interview.created_by) == ("processing", admin.id)
    media = db_session.scalars(select(MediaFileRow)).one()
    key = f"interviews/{interview_id}/original.mp3"
    assert (media.storage_key, media.content_type, media.size_bytes) == (
        key, "audio/mpeg", len(RECORDING),
    )  # fmt: skip
    assert (settings.media_root / key).read_bytes() == RECORDING
    leftovers = [p.name for p in uploads.uploads_dir(settings).iterdir() if p.is_file()]
    assert leftovers == []  # moved into place, sidecar removed

    jobs = client.get(f"/api/interviews/{interview_id}/jobs").json()["items"]
    assert [(j["kind"], j["state"], j["attempts"]) for j in jobs] == [
        ("transcribe", "queued", 0), ("playback", "queued", 0),
    ]  # fmt: skip
    assert client.get(f"/api/interviews/{uuid.uuid4()}/jobs").status_code == 404

    # Admins can list what's processing; visitors see nothing until it's published.
    app.dependency_overrides[get_viewer] = lambda: Viewer(admin=admin)
    assert client.get("/api/interviews?status=processing").json()["total"] == 1
    assert client.get("/api/interviews?status=done").json()["total"] == 0
    assert client.get("/api/interviews?status=processing&visibility=private").json()["total"] == 1
    assert client.get("/api/interviews?visibility=public").json()["total"] == 0
    app.dependency_overrides[get_viewer] = lambda: Viewer(admin=None)
    path = f"/api/interviews/{interview_id}"
    assert client.get(path).status_code == 404
    assert client.patch(path, json={"visibility": "public"}).status_code == 204
    assert client.get(path).json()["interviewee"] == "Maya Shakya"
    assert client.patch(path, json={"visibility": "private"}).status_code == 204
    assert client.get(path).status_code == 404
    assert client.patch(path, json={"visibility": "restricted"}).status_code == 422
    unknown = f"/api/interviews/{uuid.uuid4()}"
    assert client.patch(unknown, json={"visibility": "public"}).status_code == 404


@pytest.mark.integration
@pytest.mark.parametrize(
    ("meta", "headers", "expected"),
    [
        ({"filetype": "text/plain"}, {}, 422),
        ({"filename": ""}, {}, 422),
        ({"title": " "}, {}, 422),
        ({"language": "fr"}, {}, 422),
        ({"interviewee_id": "1", "interviewee_name": "A"}, {}, 422),
        ({"interviewee_id": "1000000000"}, {}, 422),
        ({"recorded_on": "2024-02-30"}, {}, 422),
        ({}, {"Upload-Length": str(3 * len(RECORDING))}, 413),
        ({}, {"Upload-Length": "0"}, 400),
        ({}, {"Upload-Length": "-5"}, 400),
        ({}, {"Upload-Defer-Length": "1"}, 400),  # a later length would skip the checks
        ({}, {"Upload-Defer-Length": "1", "Upload-Length": ""}, 400),
        ({}, {"Upload-Concat": "partial"}, 400),
    ],
)
def test_bad_uploads_are_refused_before_any_bytes_arrive(
    client: TestClient,
    admin: Admin,
    settings: Settings,
    meta: dict[str, str],
    headers: dict[str, str],
    expected: int,
) -> None:
    headers = {
        **TUS, "Upload-Length": str(len(RECORDING)),
        "Upload-Metadata": metadata(**{"title": "Dawn", "filetype": "audio/mpeg", **meta}),
        **headers,
    }  # fmt: skip
    res = client.post("/api/uploads", headers={k: v for k, v in headers.items() if v})
    assert res.status_code == expected, res.text
    assert not uploads.uploads_dir(settings).exists()


@pytest.mark.integration
def test_uploads_that_would_fill_the_volume_are_refused(
    client: TestClient, admin: Admin, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    margin = settings.upload_free_space_margin_bytes
    free = margin + len(RECORDING) - 1
    usage = shutil.disk_usage(settings.media_root)._replace(free=free)
    monkeypatch.setattr(uploads.shutil, "disk_usage", lambda _path: usage)

    space = client.get("/api/storage")
    assert space.json() == {
        "usable_bytes": len(RECORDING) - 1, "max_upload_bytes": settings.max_upload_bytes,
    }  # fmt: skip
    res = create(client)
    assert res.status_code == 507
    assert "storage space" in res.json()["detail"]
    assert not uploads.uploads_dir(settings).exists()


@pytest.mark.integration
def test_oversized_chunks_and_bodies_on_create_are_refused(
    client: TestClient, admin: Admin, db_session: Session
) -> None:
    with_body = client.post(
        "/api/uploads",
        content=RECORDING[:10],
        headers={**TUS, "Upload-Length": "10",
                 "Upload-Metadata": metadata(title="Dawn", filetype="audio/mpeg")},
    )  # fmt: skip
    assert with_body.status_code == 400  # creation-with-upload would read it all into memory
    location = create(client).headers["location"]
    assert client.delete(location, headers=TUS).status_code == 204
    assert db_session.scalars(select(JobRow)).all() == []


def _chunked(data: bytes) -> Iterator[bytes]:
    yield data  # a streamed body, so no Content-Length is sent


@pytest.mark.integration
@pytest.mark.parametrize(
    ("headers", "body", "expected"),
    [
        ({}, _chunked, 411),  # no Content-Length
        ({"Content-Type": "application/octet-stream"}, bytes, 415),
        ({"Tus-Resumable": "0.2.2"}, bytes, 412),
        ({}, lambda data: data + RECORDING[: 70_000 - len(data)], 413),  # over 60 000
    ],
)
def test_refused_chunks_leave_the_offset_and_stored_bytes_unchanged(
    client: TestClient,
    admin: Admin,
    settings: Settings,
    headers: dict[str, str],
    body: Callable[[bytes], bytes | Iterator[bytes]],
    expected: int,
) -> None:
    location = create(client).headers["location"]
    assert send(client, location, 0, RECORDING[:1000]).status_code == 204
    res = client.patch(
        location,
        content=body(RECORDING[1000:2000]),
        headers={**TUS, "Upload-Offset": "1000",
                 "Content-Type": "application/offset+octet-stream", **headers},
    )  # fmt: skip
    assert res.status_code == expected, res.text
    assert client.head(location, headers=TUS).headers["upload-offset"] == "1000"
    staged = uploads.uploads_dir(settings) / location.rsplit("/", 1)[1]
    assert staged.read_bytes() == RECORDING[:1000]


@pytest.mark.integration
def test_a_failed_write_counts_nothing_and_the_retry_completes_the_upload(
    client: TestClient,
    admin: Admin,
    settings: Settings,
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    location = create(client).headers["location"]
    staged = uploads.uploads_dir(settings) / location.rsplit("/", 1)[1]
    assert send(client, location, 0, RECORDING[:50_000]).status_code == 204

    class FullVolume:
        """Writes half of what it is given, then fails like a full disk."""

        def __init__(self, path: str, mode: str) -> None:
            self._file = open(path, mode)  # noqa: SIM115

        def __enter__(self) -> "FullVolume":
            return self

        def __exit__(self, *_: object) -> None:
            self._file.close()

        def write(self, data: bytes) -> None:
            self._file.write(data[: len(data) // 2])
            raise OSError(errno.ENOSPC, "No space left on device")

    monkeypatch.setattr(uploads, "open", FullVolume, raising=False)
    res = send(client, location, 50_000, RECORDING[50_000:])
    assert res.status_code == 507, res.text
    assert uploads.INTERVIEW_ID_HEADER not in res.headers
    assert client.head(location, headers=TUS).headers["upload-offset"] == "50000"
    assert staged.read_bytes() == RECORDING[:50_000]
    assert db_session.scalars(select(InterviewRow)).all() == []

    monkeypatch.undo()
    res = send(client, location, 50_000, RECORDING[50_000:])
    assert res.status_code == 204, res.text
    media = db_session.scalars(select(MediaFileRow)).one()
    assert (settings.media_root / media.storage_key).read_bytes() == RECORDING


@pytest.mark.integration
def test_bytes_from_a_refused_patch_never_reach_the_recording(
    client: TestClient, admin: Admin, settings: Settings, db_session: Session
) -> None:
    location = create(client).headers["location"]
    uid = location.rsplit("/", 1)[1]
    assert send(client, location, 0, RECORDING[:50_000]).status_code == 204
    # What a PATCH refused part-way leaves: a piece taken in before the refusal (tuspyserver
    # checks each piece against Upload-Length only as it arrives), never counted.
    asyncio.run(uploads.storage.append(uid, b"X" * 8))

    assert send(client, location, 50_000, RECORDING[50_000:]).status_code == 204
    media = db_session.scalars(select(MediaFileRow)).one()
    assert (settings.media_root / media.storage_key).read_bytes() == RECORDING


@pytest.mark.integration
def test_finishing_is_retried_after_a_failed_commit_without_losing_the_upload(
    client: TestClient,
    admin: Admin,
    settings: Settings,
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    location = create(client).headers["location"]
    staged = uploads.uploads_dir(settings) / location.rsplit("/", 1)[1]
    commit = Session.commit

    def fail_once(session: Session) -> None:
        monkeypatch.setattr(Session, "commit", commit)
        raise OSError("database went away")

    assert send(client, location, 0, RECORDING[:50_000]).status_code == 204
    monkeypatch.setattr(Session, "commit", fail_once)
    failing = TestClient(app, raise_server_exceptions=False)
    assert send(failing, location, 50_000, RECORDING[50_000:]).status_code == 500
    assert staged.read_bytes() == RECORDING  # still there to retry
    assert db_session.scalars(select(InterviewRow)).all() == []
    assert not (settings.media_root / "interviews").exists() or not any(
        (settings.media_root / "interviews").rglob("*.mp3")
    )

    res = send(client, location, len(RECORDING), b"")  # the client's retry
    assert res.status_code == 204, res.text
    interview_id = uuid.UUID(res.headers[uploads.INTERVIEW_ID_HEADER])
    media = db_session.scalars(select(MediaFileRow)).one()
    assert media.interview_id == interview_id
    assert (settings.media_root / media.storage_key).read_bytes() == RECORDING
    assert not staged.exists()


@pytest.mark.integration
def test_counts_by_status_and_visibility_include_private_interviews(
    client: TestClient, admin: Admin, db_session: Session
) -> None:
    db_session.add_all(
        [
            InterviewRow(title="a", status="done", visibility="public"),
            InterviewRow(title="b", status="done", visibility="private"),
            InterviewRow(title="c", status="done", visibility="private"),
            InterviewRow(title="d", status="failed", visibility="public"),
        ]
    )
    db_session.commit()
    res = client.get("/api/admin/interview-counts")
    assert res.status_code == 200
    assert res.json() == {
        "items": [
            {"status": "done", "visibility": "private", "count": 2},
            {"status": "done", "visibility": "public", "count": 1},
            {"status": "failed", "visibility": "public", "count": 1},
        ]
    }
