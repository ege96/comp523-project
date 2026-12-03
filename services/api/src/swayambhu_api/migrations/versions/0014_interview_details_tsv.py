"""Index the interview details that search matches, instead of parsing them on every search.

Search lists interviews whose title, description, interviewer, location or interviewee name
contain the query's words. Each search parsed those fields of every interview twice
(English and `simple`), so the step grew with the archive: about 50-100 ms at 900
interviews with short descriptions, measured locally with perf/.

Two stored tsvector columns now hold the parsed details, with a GIN index on each. A
generated column can't read the interviewee's name from another table, so triggers keep
them current: one on `interviews` when a details field or the interviewee changes, and one
on `interviewees` when a name changes.

Lock cost: adding the columns takes a brief ACCESS EXCLUSIVE lock on `interviews`, and the
backfill and index builds hold row and SHARE locks for the length of the migration. The
table has one row per recording (tens today, hundreds at most), so this is milliseconds;
CREATE INDEX CONCURRENTLY can't run inside the migration's transaction and isn't needed at
this size. The backfill fires the live-progress trigger (0012), so open admin pages refetch
once.

Revision ID: 0014
Revises: 0013
Create Date: 2026-12-03
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0014"
down_revision: str | None = "0013"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("interviews", sa.Column("details_english_tsv", postgresql.TSVECTOR()))
    op.add_column("interviews", sa.Column("details_simple_tsv", postgresql.TSVECTOR()))
    op.execute("""
        CREATE FUNCTION interview_details_tsv() RETURNS trigger
        LANGUAGE plpgsql AS $$
        DECLARE
            details text := concat_ws(
                ' ', NEW.title, NEW.description, NEW.interviewer, NEW.location,
                (SELECT display_name FROM interviewees WHERE id = NEW.interviewee_id)
            );
        BEGIN
            NEW.details_english_tsv := to_tsvector('english'::regconfig, details);
            NEW.details_simple_tsv := to_tsvector('simple'::regconfig, details);
            RETURN NEW;
        END
        $$
    """)
    op.execute("""
        CREATE TRIGGER interviews_details_tsv
        BEFORE INSERT OR UPDATE OF title, description, interviewer, location, interviewee_id
        ON interviews
        FOR EACH ROW EXECUTE FUNCTION interview_details_tsv()
    """)
    # Naming interviewee_id in the SET list fires the trigger above for each interview.
    op.execute("""
        CREATE FUNCTION interviewee_renamed() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
            UPDATE interviews SET interviewee_id = interviewee_id
            WHERE interviewee_id = NEW.id;
            RETURN NULL;
        END
        $$
    """)
    op.execute("""
        CREATE TRIGGER interviewees_renamed
        AFTER UPDATE OF display_name ON interviewees
        FOR EACH ROW
        WHEN (OLD.display_name IS DISTINCT FROM NEW.display_name)
        EXECUTE FUNCTION interviewee_renamed()
    """)
    op.execute("UPDATE interviews SET title = title")
    op.create_index(
        "interviews_details_english_tsv_idx",
        "interviews",
        ["details_english_tsv"],
        postgresql_using="gin",
    )
    op.create_index(
        "interviews_details_simple_tsv_idx",
        "interviews",
        ["details_simple_tsv"],
        postgresql_using="gin",
    )


def downgrade() -> None:
    op.drop_index("interviews_details_simple_tsv_idx", table_name="interviews")
    op.drop_index("interviews_details_english_tsv_idx", table_name="interviews")
    op.execute("DROP TRIGGER interviewees_renamed ON interviewees")
    op.execute("DROP FUNCTION interviewee_renamed()")
    op.execute("DROP TRIGGER interviews_details_tsv ON interviews")
    op.execute("DROP FUNCTION interview_details_tsv()")
    op.drop_column("interviews", "details_simple_tsv")
    op.drop_column("interviews", "details_english_tsv")
