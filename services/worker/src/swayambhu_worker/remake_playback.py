"""Queue new playback copies for interviews whose video copy was made with older settings.

Run it where the worker runs, after a change to how playback copies are encoded (such as
keyframe spacing). It only queues `playback` jobs; the worker re-encodes from the original
upload, and the player keeps streaming the old copy until the new one replaces it:

    python -m swayambhu_worker.remake_playback --dry-run   # list what would be queued
    python -m swayambhu_worker.remake_playback             # queue them

Only video copies are queued: audio copies have no keyframes to change. Interviews with a
`playback` job already queued or running are skipped.
"""

import argparse
import uuid

from sqlalchemy import exists, select
from sqlalchemy.orm import Session
from swayambhu_core import jobs
from swayambhu_core.models import JobRow, MediaFileRow

from swayambhu_worker.config import WorkerSettings
from swayambhu_worker.db import session_factory


def video_playback(session: Session) -> list[uuid.UUID]:
    """Interviews with a video playback copy and no playback job waiting or running."""
    busy = exists().where(
        JobRow.interview_id == MediaFileRow.interview_id,
        JobRow.kind == "playback",
        JobRow.state.in_(("queued", "running")),
    )
    query = select(MediaFileRow.interview_id).where(
        MediaFileRow.kind == "playback", MediaFileRow.content_type.startswith("video/"), ~busy
    )
    return list(session.scalars(query.order_by(MediaFileRow.id)))


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--dry-run", action="store_true", help="list, don't queue")
    args = parser.parse_args(argv)

    with session_factory(WorkerSettings())() as session:
        ids = video_playback(session)
        for interview_id in ids:
            print(interview_id)
            if not args.dry_run:
                jobs.enqueue(session, "playback", interview_id, jobs.Priority.NEW)
        session.commit()
    verb = "Would queue" if args.dry_run else "Queued"
    print(f"{verb} {len(ids)} interview(s) for a new playback copy")


if __name__ == "__main__":
    main()
