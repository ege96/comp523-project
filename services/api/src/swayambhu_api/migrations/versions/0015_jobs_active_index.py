"""Index unfinished jobs, so claiming one doesn't scan every finished job.

No index covered running jobs, and `claim` also takes stale running ones, so it scanned the
whole table (about 65 ms at 30,000-100,000 done jobs, under 0.1 ms with this index).

CREATE INDEX blocks writes to `jobs` while it builds, which is milliseconds at this size.

Revision ID: 0015
Revises: 0014
Create Date: 2026-12-05
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0015"
down_revision: str | None = "0014"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_index(
        "jobs_active_idx",
        "jobs",
        [sa.text("priority DESC"), "run_after", "id"],
        postgresql_where=sa.text("state IN ('queued', 'running')"),
    )


def downgrade() -> None:
    op.drop_index("jobs_active_idx", table_name="jobs")
