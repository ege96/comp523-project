"""Resumable recording uploads using the tus protocol (https://tus.io), served by
tuspyserver.

An admin's browser (tus-js-client) or script (tuspy, or curl) creates an upload at
`POST /api/uploads` with the interview's metadata, then sends the file in chunks with
`PATCH /api/uploads/{id}`. A dropped connection resumes from the last byte the server holds
(`HEAD` reports it). Partial uploads live in `<MEDIA_ROOT>/uploads`, on the same volume as
the media, so a finished one is hard-linked into place rather than copied. Only then is the
interview created and its processing queued, so an abandoned upload leaves no interview
behind; the worker deletes abandoned uploads after `UPLOAD_RETENTION_DAYS`.

Finishing is retryable: the interview's id is derived from the upload's id, and the upload
is deleted only after the interview is committed. If that commit fails, the client sends
an empty PATCH at the final offset and the same interview is created again.

Every tus route is admin-only. The final PATCH's response carries the new interview's
id in `Upload-Interview-Id`.
"""

import asyncio
import errno
import json
import mimetypes
import os
import re
import shutil
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager, suppress
from pathlib import Path, PurePosixPath
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator
from sqlalchemy import exists, select
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool
from swayambhu_core.languages import sync_interview_languages
from swayambhu_core.models import IntervieweeRow, InterviewRow, LanguageRow
from swayambhu_core.recordings import add_original, original_key
from swayambhu_core.storage import LocalMediaStore
from tuspyserver import create_tus_router
from tuspyserver.storage.local import LocalFileStorage

from swayambhu_api.admins import Admin
from swayambhu_api.auth import CurrentAdmin
from swayambhu_api.config import Settings, get_settings
from swayambhu_api.db import DbSession
from swayambhu_api.recording_dates import DATE_PATTERN, recorded_date

SettingsDep = Annotated[Settings, Depends(get_settings)]
INTERVIEW_ID_HEADER = "Upload-Interview-Id"
CHUNK_CONTENT_TYPE = "application/offset+octet-stream"
# Interview ids are uuid5(UPLOAD_NAMESPACE, upload id), so a retried finish finds its interview.
UPLOAD_NAMESPACE = uuid.UUID("5f0c1e8e-6d0a-4b1e-9a57-3c2f4e7d8b10")


class UploadMetadata(BaseModel):
    """Recording metadata received as strings in the tus Upload-Metadata header."""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    title: str = Field(min_length=1, max_length=500)
    # The file's content type, as tus-js-client sends it.
    filetype: str = Field(pattern=r"^(audio|video)/[\w.+-]+$")
    # The original file name, for its extension. tuspyserver requires it (and filetype) to
    # answer HEAD, which is how a client resumes; tus-js-client sends both by default.
    filename: str = Field(min_length=1, max_length=255)
    # Language code (en, ne, new) when known; otherwise the worker detects it.
    language: str | None = None
    # An existing interviewee, or the name of a new one. Names aren't unique, so a name
    # always creates a new person.
    interviewee_id: int | None = None
    interviewee_name: str | None = Field(default=None, min_length=1, max_length=500)
    # YYYY, YYYY-MM or YYYY-MM-DD: as much of the date as is known.
    recorded_on: str | None = Field(default=None, pattern=DATE_PATTERN)

    @model_validator(mode="after")
    def _consistent(self) -> "UploadMetadata":
        if self.interviewee_id is not None and self.interviewee_name is not None:
            raise ValueError("Send interviewee_id or interviewee_name, not both")
        if self.recorded_on is not None:
            recorded_date(self.recorded_on)  # rejects impossible dates such as 2024-02-30
        return self

    @property
    def suffix(self) -> str:
        """A short, safe extension for the stored original, or ''."""
        suffix = PurePosixPath(self.filename).suffix.lower()
        if re.fullmatch(r"\.[a-z0-9]{1,8}", suffix):
            return suffix
        return mimetypes.guess_extension(self.filetype) or ""


def _parse(metadata: dict[str, str]) -> UploadMetadata:
    try:
        return UploadMetadata.model_validate({k: v for k, v in metadata.items() if v != ""})
    except ValidationError as e:
        errors = e.errors(include_url=False, include_context=False, include_input=False)
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, errors) from None


def _check_references(session: Session, metadata: UploadMetadata) -> None:
    if metadata.language is not None and session.get(LanguageRow, metadata.language) is None:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "Unknown language")
    if metadata.interviewee_id is not None and not session.scalar(
        select(exists().where(IntervieweeRow.id == metadata.interviewee_id))
    ):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "Unknown interviewee")


def require_upload_admin(request: Request, admin: CurrentAdmin, settings: SettingsDep) -> Admin:
    """The admin check on every tus route, plus the request checks that must come first.

    As a router dependency (see main.py) this runs before tuspyserver's PATCH dependency,
    which writes the body to storage and advances the offset before its route checks any
    headers. So everything that can refuse a PATCH is checked here, and a refused one leaves
    the upload exactly as it was.

    tuspyserver streams a PATCH body to disk in chunks; the per-request cap keeps each
    PATCH short, so it finishes within proxy timeouts and holds the upload's lock briefly.
    Its creation-with-upload and concatenation extensions read whole bodies into memory,
    so they're refused: create empty, then PATCH.
    """
    headers = request.headers
    if "upload-concat" in headers:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Concatenated uploads aren't supported")
    if "upload-defer-length" in headers:
        # A length sent later would skip the size and free-space checks made at creation.
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Send Upload-Length when creating")
    if request.method == "POST" and int(headers.get("content-length") or 0) > 0:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST, "Create the upload without a body, then PATCH it"
        )
    if request.method == "PATCH":
        _check_chunk_headers(request, settings)
    return admin


def _check_chunk_headers(request: Request, settings: Settings) -> None:
    headers = request.headers
    if headers.get("tus-resumable") != "1.0.0":
        raise HTTPException(
            status.HTTP_412_PRECONDITION_FAILED,
            "Unsupported tus version. Expected 1.0.0",
            headers={"Tus-Version": "1.0.0"},
        )
    if headers.get("content-type") != CHUNK_CONTENT_TYPE:
        raise HTTPException(
            status.HTTP_415_UNSUPPORTED_MEDIA_TYPE, f"Content-Type must be {CHUNK_CONTENT_TYPE}"
        )
    if not re.fullmatch(r"\d+", headers.get("upload-offset", "")):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Upload-Offset is required")
    length = headers.get("content-length", "")
    if not re.fullmatch(r"\d+", length):
        raise HTTPException(status.HTTP_411_LENGTH_REQUIRED, "Content-Length is required")
    if int(length) > settings.upload_chunk_max_bytes:
        raise HTTPException(
            status.HTTP_413_CONTENT_TOO_LARGE,
            f"Send chunks of at most {settings.upload_chunk_max_bytes} bytes",
        )


PreCreate = Callable[[dict[str, str], dict[str, object]], Awaitable[None]]


def check_new_upload(session: DbSession, settings: SettingsDep) -> PreCreate:
    """Refuse a bad upload when it is created, before any of the file is sent."""

    async def check(metadata: dict[str, str], info: dict[str, object]) -> None:
        parsed = _parse(metadata)
        size = info.get("size")
        if not isinstance(size, int):
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "Upload-Length is required")
        if size <= 0:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "The file is empty")
        if size > settings.max_upload_bytes:
            raise HTTPException(
                status.HTTP_413_CONTENT_TOO_LARGE,
                f"Recordings can be at most {settings.max_upload_bytes} bytes",
            )
        if size > usable_bytes(settings):
            raise HTTPException(
                status.HTTP_507_INSUFFICIENT_STORAGE,
                "There isn't enough storage space left for this recording. "
                "Ask the archive's operator to add storage.",
            )
        await run_in_threadpool(_check_references, session, parsed)
        await run_in_threadpool(session.rollback)  # don't hold a connection between requests

    return check


def _finish(
    session: Session, admin: Admin, settings: Settings, metadata: UploadMetadata, upload: Path
) -> uuid.UUID:
    """Create the finished upload's interview, unless a previous attempt already committed
    it, then delete the upload."""
    interview_id = uuid.uuid5(UPLOAD_NAMESPACE, upload.name)
    if session.get(InterviewRow, interview_id) is None:
        _create_interview(session, admin, settings, metadata, upload, interview_id)
    upload.unlink(missing_ok=True)
    upload.with_name(upload.name + ".info").unlink(missing_ok=True)
    return interview_id


def _create_interview(
    session: Session,
    admin: Admin,
    settings: Settings,
    metadata: UploadMetadata,
    upload: Path,
    interview_id: uuid.UUID,
) -> None:
    """Store the upload as the interview's original and commit its interview and jobs. The
    upload itself stays, so a failed commit can be retried."""
    _check_references(session, metadata)  # an interviewee may have gone since creation
    interviewee_id = metadata.interviewee_id
    if metadata.interviewee_name is not None:
        person = IntervieweeRow(display_name=metadata.interviewee_name)
        session.add(person)
        session.flush()
        interviewee_id = person.id
    recorded_on, precision = (
        recorded_date(metadata.recorded_on) if metadata.recorded_on else (None, None)
    )
    interview = InterviewRow(
        id=interview_id,
        title=metadata.title,
        language_confirmed=metadata.language,
        interviewee_id=interviewee_id,
        recorded_on=recorded_on,
        recorded_on_precision=precision,
        created_by=admin.id,
    )
    session.add(interview)
    sync_interview_languages(session, interview.id)  # filed under its confirmed language
    key = original_key(interview.id, metadata.suffix)
    size = upload.stat().st_size
    # Hashing a multi-GB file here would outlast the router's request timeout.
    add_original(
        session, interview.id, key=key, content_type=metadata.filetype, size_bytes=size,
        sha256=None,
    )  # fmt: skip
    store = LocalMediaStore(settings.media_root)
    store.put_keeping_source(key, upload)
    try:
        session.commit()
    except BaseException:
        _discard_uncommitted(session, store, interview_id, key)
        raise


def _discard_uncommitted(
    session: Session, store: LocalMediaStore, interview_id: uuid.UUID, key: str
) -> None:
    """Delete the stored original of an interview whose commit failed, unless a concurrent
    attempt committed that interview. A retry stores the same key again."""
    with suppress(Exception):  # the database may be unreachable; a retry replaces the file
        session.rollback()
        if session.get(InterviewRow, interview_id) is None:
            store.delete(key)


Complete = Callable[[str, dict[str, str]], Awaitable[None]]


def finish_upload(
    admin: CurrentAdmin, session: DbSession, settings: SettingsDep, response: Response
) -> Complete:
    async def finish(path: str, metadata: dict[str, str]) -> None:
        interview_id = await run_in_threadpool(
            _finish, session, admin, settings, _parse(metadata), Path(path)
        )
        response.headers[INTERVIEW_ID_HEADER] = str(interview_id)

    return finish


def uploads_dir(settings: Settings) -> Path:
    return settings.media_root / "uploads"


def free_bytes(settings: Settings) -> int:
    """Free space on the volume that holds the media (and the uploads in progress)."""
    path = settings.media_root
    while not path.exists() and path != path.parent:
        path = path.parent  # nothing uploaded yet: the volume is mounted further up
    return shutil.disk_usage(path).free


def usable_bytes(settings: Settings) -> int:
    """How much a new upload may take: free space less the margin kept for playback copies.

    Checked when each upload is created. Two admins uploading at once could still overfill
    the volume, since neither upload counts the bytes the other has yet to send.
    """
    return max(0, free_bytes(settings) - settings.upload_free_space_margin_bytes)


class StorageSpace(BaseModel):
    # What a new upload may take now; a batch larger than this won't all fit.
    usable_bytes: int
    # The largest single recording the API accepts.
    max_upload_bytes: int


space_router = APIRouter(tags=["uploads"])


@space_router.get("/api/storage", response_model=StorageSpace)
def storage_space(_admin: CurrentAdmin, settings: SettingsDep) -> StorageSpace:
    """Room for uploads, so the upload page can warn before a batch starts."""
    return StorageSpace(
        usable_bytes=usable_bytes(settings), max_upload_bytes=settings.max_upload_bytes
    )


class UploadStorage(LocalFileStorage):
    """tuspyserver's local storage, changed so a PATCH never counts bytes that aren't on disk.

    The stock class buffers the whole PATCH body in memory, and when writing it fails (a full
    volume) tuspyserver still advances the offset and may finish the upload: a truncated
    original. Here each piece goes straight to the file, a failed write refuses the PATCH
    without counting anything, and taking the upload's lock trims the file back to its saved
    offset, dropping whatever a refused or interrupted PATCH left past it.
    """

    @asynccontextmanager
    async def lock(self, uid: str) -> AsyncIterator[None]:  # type: ignore[override]
        async with super().lock(uid):
            await asyncio.to_thread(self._trim_to_offset, uid)
            yield

    async def append(self, uid: str, chunk: bytes) -> None:
        await asyncio.to_thread(self._write, uid, chunk)

    async def flush(self, uid: str) -> None:
        await asyncio.to_thread(self._write, uid, b"")

    def _write(self, uid: str, chunk: bytes) -> None:
        try:
            with open(self._path(uid), "ab") as f:
                f.write(chunk)
                if not chunk:
                    os.fsync(f.fileno())
        except OSError as e:
            self._trim_to_offset(uid)
            full = e.errno in (errno.ENOSPC, errno.EDQUOT)
            raise HTTPException(
                status.HTTP_507_INSUFFICIENT_STORAGE
                if full
                else status.HTTP_500_INTERNAL_SERVER_ERROR,
                "The storage is full" if full else "Could not save this part of the upload",
            ) from e

    def _trim_to_offset(self, uid: str) -> None:
        with suppress(OSError, ValueError):
            offset = json.loads(Path(self._info_path(uid)).read_text())["offset"]
            path = Path(self._path(uid))
            if isinstance(offset, int) and 0 <= offset < path.stat().st_size:
                os.truncate(path, offset)


# Built once at import: tuspyserver fixes its directory and size limit when the router is
# made. Tests point `storage.files_dir` somewhere else.
storage = UploadStorage(str(uploads_dir(get_settings())))
# tuspyserver's hints say the hooks return None and `auth` takes no arguments; at runtime it
# runs them as FastAPI dependencies and awaits what they return.
router = create_tus_router(
    prefix="/api/uploads",
    max_size=get_settings().max_upload_bytes,
    auth=require_upload_admin,  # type: ignore[arg-type]
    pre_create_dep=check_new_upload,  # type: ignore[arg-type]
    upload_complete_dep=finish_upload,  # type: ignore[arg-type]
    days_to_keep=get_settings().upload_retention_days,
    storage=storage,
    tags=["uploads"],
)
