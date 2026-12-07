"""Safety checks for the disposable databases shared by both service test suites."""

from contextlib import ExitStack
from urllib.parse import urlsplit

import psycopg
import pytest
from postgres_test_db import _Databases, require_test_database


@pytest.mark.parametrize(
    "url",
    [
        "sqlite:///database",
        "postgresql://localhost/source?dbname=another_database",
        "postgresql://localhost/source#fragment",
    ],
)
def test_ambiguous_database_urls_are_rejected(url: str) -> None:
    with ExitStack() as cleanup, pytest.raises(pytest.UsageError):
        _Databases(url, cleanup)


@pytest.mark.integration
def test_database_lifecycle_preserves_connection_template(pytestconfig: pytest.Config) -> None:
    source_url = require_test_database(pytestconfig)
    with psycopg.connect(source_url, autocommit=True) as source:
        source.execute("CREATE TABLE test_database_lifecycle_sentinel (value text)")
        try:
            source.execute("INSERT INTO test_database_lifecycle_sentinel VALUES ('preserved')")
            extensions = source.execute(
                "SELECT extname FROM pg_extension ORDER BY extname"
            ).fetchall()
            with ExitStack() as cleanup:
                databases = _Databases(source_url, cleanup)
                urls = [databases.create(), databases.create()]
                names = [urlsplit(url).path.removeprefix("/") for url in urls]
                assert len(set(names)) == 2
                assert all(name.endswith("_test") for name in names)
                assert urlsplit(source_url).path.removeprefix("/") not in names
                for url in urls:
                    with psycopg.connect(url) as owned:
                        assert owned.execute(
                            "SELECT extname FROM pg_extension WHERE extname = 'vector'"
                        ).fetchone() == ("vector",)
            assert (
                source.execute(
                    "SELECT datname FROM pg_database WHERE datname = ANY(%s)", (names,)
                ).fetchall()
                == []
            )
            assert source.execute(
                "SELECT value FROM test_database_lifecycle_sentinel"
            ).fetchone() == ("preserved",)
            assert (
                source.execute("SELECT extname FROM pg_extension ORDER BY extname").fetchall()
                == extensions
            )
        finally:
            source.execute("DROP TABLE test_database_lifecycle_sentinel")
