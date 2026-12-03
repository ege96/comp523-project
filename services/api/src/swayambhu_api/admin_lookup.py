"""Finding the interview an admin route works on."""

import uuid

from fastapi import HTTPException, status
from sqlalchemy import select
from sqlalchemy.orm import Session
from swayambhu_core.models import InterviewRow


def interview_or_404(
    session: Session, interview_id: uuid.UUID, *, lock: bool = False
) -> InterviewRow:
    """The interview, or a 404 when there is none.

    With `lock`, the row stays locked until the transaction ends (the same lock as
    `swayambhu_core.transcripts.lock_interview`, which doesn't block foreign keys). A route
    that changes the interview or queues work for it takes the lock, so a delete committing
    at the same moment makes it wait and then answer 404, instead of writing to a row that is
    gone (a 500) or reporting success for an interview that no longer exists.
    """
    query = select(InterviewRow).where(InterviewRow.id == interview_id)
    if lock:
        query = query.with_for_update(key_share=True).execution_options(populate_existing=True)
    interview = session.scalar(query)
    if interview is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Interview not found")
    return interview
