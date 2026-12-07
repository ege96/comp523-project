"""Disposable PostgreSQL databases for the API and worker test suites."""

import ast
import os
from contextlib import ExitStack
from itertools import count
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import psycopg
import pytest
from psycopg import sql
from xdist import is_xdist_controller
from xdist.workermanage import WorkerController

_DATABASE_URL = pytest.StashKey[str]()
_WORKER_URL_KEY = "swayambhu_test_database_url"


def _may_select_integration(expression: str) -> bool:
    """Conservatively evaluate the marker expression with integration present."""
    expression = expression.strip()
    if not expression:
        return True
    try:
        tree = ast.parse(expression, mode="eval")
    except SyntaxError:
        # Pytest also accepts marker names that are not Python identifiers.
        return True

    def possible(node: ast.AST) -> set[bool]:
        if isinstance(node, ast.Name) and node.id == "integration":
            return {True}
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.Not):
            return {not value for value in possible(node.operand)}
        if isinstance(node, ast.BoolOp):
            conjunction = isinstance(node.op, ast.And)
            values = {conjunction}
            for child in node.values:
                values = {
                    (left and right) if conjunction else (left or right)
                    for left in values
                    for right in possible(child)
                }
            return values
        return {False, True}

    return True in possible(tree.body)


class _Databases:
    """Only the pytest controller (or serial runner) creates and drops databases."""

    def __init__(self, source_url: str, cleanup: ExitStack) -> None:
        self._source = urlsplit(source_url)
        if (
            self._source.scheme not in {"postgresql", "postgres"}
            or self._source.fragment
            or "dbname" in parse_qs(self._source.query, keep_blank_values=True)
        ):
            raise pytest.UsageError("Set DATABASE_URL to a PostgreSQL URL with a database path.")
        self._maintenance_url = self._url("postgres")
        self._prefix = f"pytest_{uuid4().hex}"
        self._sequence = count()
        self._cleanup = cleanup

    def _url(self, database: str) -> str:
        # geturl() collapses postgresql:///db to postgresql:/db, which libpq rejects.
        url = f"{self._source.scheme}://{self._source.netloc}/{database}"
        return f"{url}?{self._source.query}" if self._source.query else url

    def create(self) -> str:
        name = f"{self._prefix}_{next(self._sequence)}_test"
        url = self._url(name)
        try:
            with psycopg.connect(self._maintenance_url, autocommit=True, connect_timeout=5) as conn:
                conn.execute(
                    sql.SQL("CREATE DATABASE {} TEMPLATE template0").format(sql.Identifier(name))
                )
                self._cleanup.callback(self._drop, name)
            with psycopg.connect(url, autocommit=True, connect_timeout=5) as conn:
                conn.execute("CREATE EXTENSION IF NOT EXISTS vector")
        except psycopg.Error as exc:
            raise pytest.UsageError(
                "Test database setup requires access to the postgres maintenance database, "
                f"CREATEDB and permission to install pgvector. PostgreSQL reported {exc}"
            ) from exc
        return url

    def _drop(self, name: str) -> None:
        with psycopg.connect(self._maintenance_url, autocommit=True, connect_timeout=5) as conn:
            conn.execute(
                sql.SQL("DROP DATABASE IF EXISTS {} WITH (FORCE)").format(sql.Identifier(name))
            )

    @pytest.hookimpl(optionalhook=True)
    def pytest_configure_node(self, node: WorkerController) -> None:
        # This hook also runs for replacement workers. Record ownership before handing off.
        node.workerinput[_WORKER_URL_KEY] = self.create()


def configure_test_database(session: pytest.Session, source_url: str) -> str | None:
    """Select a database before pytest imports the test modules and their application code."""
    config = session.config
    # Collection and selections excluding integration need no server.
    if config.getoption("collectonly") or not _may_select_integration(config.getoption("markexpr")):
        return None

    workerinput = getattr(config, "workerinput", None)
    if workerinput is not None:
        url = workerinput[_WORKER_URL_KEY]
    else:
        cleanup = ExitStack()
        config.add_cleanup(cleanup.close)
        databases = _Databases(source_url, cleanup)
        if config.getoption("tx", ()) and is_xdist_controller(session):
            config.pluginmanager.register(databases)
            return None
        url = databases.create()

    environment = pytest.MonkeyPatch()
    config.add_cleanup(environment.undo)
    environment.setenv("DATABASE_URL", url)
    config.stash[_DATABASE_URL] = url
    return url


def require_test_database(config: pytest.Config) -> str:
    """Destructive fixtures may only use the database assigned by this run."""
    url = config.stash.get(_DATABASE_URL, None)
    if url is None or os.environ.get("DATABASE_URL") != url:
        pytest.fail("No isolated test database is active. Run with -m integration or -m ''.")
    return url
