from collections.abc import Iterator
from pathlib import Path

import pytest
from alembic import command
from fastapi.testclient import TestClient
from postgres_test_db import configure_test_database, require_test_database
from sqlalchemy.orm import Session

from swayambhu_api.config import Settings, get_settings
from swayambhu_api.db import new_session
from swayambhu_api.migrate import alembic_config


@pytest.hookimpl(tryfirst=True)
def pytest_sessionstart(session: pytest.Session) -> None:
    # main imports uploads, which calls and caches get_settings() at import time.
    url = configure_test_database(session, Settings().database_url)
    if url is not None:
        if get_settings.cache_info().currsize and get_settings().database_url != url:
            raise pytest.UsageError("API settings were cached before test database setup.")
        command.upgrade(alembic_config(url), "head")


@pytest.fixture
def integration_settings(pytestconfig: pytest.Config) -> Settings:
    """Settings for integration tests that wipe tables and exercise migrations."""
    return Settings(database_url=require_test_database(pytestconfig))


@pytest.fixture
def database_url(integration_settings: Settings) -> str:
    """The integration database's URL, migrated to the latest schema."""
    url = integration_settings.database_url
    command.upgrade(alembic_config(url), "head")
    return url


@pytest.fixture
def db_session(integration_settings: Settings, database_url: str) -> Iterator[Session]:
    with new_session(integration_settings) as session:
        yield session


@pytest.fixture
def settings(integration_settings: Settings, tmp_path: Path) -> Settings:
    return integration_settings.model_copy(
        update={"media_root": tmp_path, "media_url_secret": None}
    )


@pytest.fixture
def client(settings: Settings) -> Iterator[TestClient]:
    from swayambhu_api.main import app

    app.dependency_overrides[get_settings] = lambda: settings
    yield TestClient(app)
    app.dependency_overrides.clear()
