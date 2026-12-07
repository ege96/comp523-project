from collections.abc import Iterator
from pathlib import Path

import pytest
from postgres_test_db import configure_test_database, require_test_database
from swayambhu_core.models import Base, LanguageRow
from swayambhu_core.storage import LocalMediaStore

from swayambhu_worker.config import WorkerSettings
from swayambhu_worker.db import session_factory
from swayambhu_worker.runner import SessionFactory


@pytest.hookimpl(tryfirst=True)
def pytest_sessionstart(session: pytest.Session) -> None:
    configure_test_database(session, WorkerSettings().database_url)


@pytest.fixture
def new_session(pytestconfig: pytest.Config) -> Iterator[SessionFactory]:
    """Sessions on an empty copy of the schema, built from the models.

    The API's migrations are the real schema; its tests check that they match the models.
    Every table is dropped, so this requires the database assigned by this pytest run.
    """
    url = require_test_database(pytestconfig)
    factory = session_factory(WorkerSettings(database_url=url))
    with factory() as session:
        engine = session.get_bind()
    try:
        Base.metadata.drop_all(engine)
        Base.metadata.create_all(engine)
        with factory() as session:
            session.add_all(
                [
                    LanguageRow(code="en", english_name="English"),
                    LanguageRow(code="ne", english_name="Nepali"),
                    LanguageRow(code="new", english_name="Nepal Bhasa"),
                ]
            )
            session.commit()
        yield factory
    finally:
        engine.dispose()


@pytest.fixture
def store(tmp_path: Path) -> LocalMediaStore:
    return LocalMediaStore(tmp_path / "media")
