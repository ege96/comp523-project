"""Compare pytest worker counts on one runner, keeping test and coverage evidence."""

import argparse
import hashlib
import json
import os
import platform
import subprocess
import sys
import time
import uuid
import xml.etree.ElementTree as ET
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

import psycopg
from psycopg import sql

ROOT = Path(__file__).resolve().parents[1]
ORDERS = ((0, 2, 4), (2, 4, 0), (4, 0, 2))


def command(args: list[str], env: dict[str, str], log: Path) -> float:
    started = time.perf_counter()
    with log.open("w") as output:
        subprocess.run(  # noqa: S603 -- executable and arguments are constructed in this script.
            args, env=env, stdout=output, stderr=subprocess.STDOUT, check=True, timeout=600
        )
    return time.perf_counter() - started


def evidence(directory: Path) -> dict[str, object]:
    # This file is produced by our pytest subprocess, rather than supplied externally.
    cases = ET.parse(directory / "junit.xml").findall(".//testcase")  # noqa: S314
    identities = sorted((case.get("classname"), case.get("name")) for case in cases)
    coverage = json.loads((directory / "coverage.json").read_text())
    executed = {
        name: {key: file.get(key, []) for key in ("executed_lines", "executed_branches")}
        for name, file in coverage["files"].items()
    }
    digest = hashlib.sha256(json.dumps(executed, sort_keys=True).encode()).hexdigest()
    return {
        "tests": len(cases),
        "test_identities": identities,
        "failures": sum(case.find("failure") is not None for case in cases),
        "errors": sum(case.find("error") is not None for case in cases),
        "skipped": sum(case.find("skipped") is not None for case in cases),
        "coverage_percent": coverage["totals"]["percent_covered"],
        "executed_coverage_sha256": digest,
    }


def run(suite: str, workers: int, output: Path, base_url: str) -> dict[str, object]:
    directory = output / f"workers-{workers}"
    directory.mkdir()
    parts = urlsplit(base_url)
    name = f"bench_{suite}_{uuid.uuid4().hex[:12]}_test"
    url = urlunsplit(parts._replace(path=f"/{name}"))
    admin_url = urlunsplit(parts._replace(path="/postgres"))
    env = dict(os.environ, DATABASE_URL=url)
    result: dict[str, object] = {"suite": suite, "workers": workers, "success": False}
    created = False
    try:
        with psycopg.connect(admin_url, autocommit=True) as connection:
            connection.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(name)))
        created = True
        with psycopg.connect(url, autocommit=True) as connection:
            connection.execute((ROOT / "db/init/001_extensions.sql").read_text())
        started = time.perf_counter()
        # Serial CI migrates before pytest; parallel workers migrate their own databases.
        if suite == "api" and workers == 0:
            command(
                [sys.executable, "-m", "swayambhu_api.migrate", "upgrade", "head"],
                env,
                directory / "migration.log",
            )
        result["pytest_seconds"] = command(
            [
                sys.executable,
                "-m",
                "pytest",
                "-q",
                "--cov",
                "-m",
                "",
                "-n",
                str(workers),
                "--dist",
                "load",
                "--max-worker-restart=0",
                f"--junitxml={directory / 'junit.xml'}",
                f"--cov-report=json:{directory / 'coverage.json'}",
                "--cov-report=term",
            ],
            env,
            directory / "pytest.log",
        )
        result["test_step_seconds"] = time.perf_counter() - started
        result.update(evidence(directory))
        result["success"] = True
    except (subprocess.SubprocessError, OSError, psycopg.Error, ValueError) as error:
        result["error"] = str(error)
    finally:
        if created:
            with psycopg.connect(admin_url, autocommit=True) as connection:
                connection.execute(
                    sql.SQL("DROP DATABASE {} WITH (FORCE)").format(sql.Identifier(name))
                )
    (directory / "result.json").write_text(json.dumps(result, indent=2) + "\n")
    print(
        json.dumps({key: value for key, value in result.items() if key != "test_identities"}),
        flush=True,
    )
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--suite", choices=("api", "worker"), required=True)
    parser.add_argument("--trial", type=int, choices=range(3), required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    base_url = os.environ["DATABASE_URL"]
    if not urlsplit(base_url).path.endswith("_test"):
        parser.error("DATABASE_URL must name a disposable *_test database")
    output = args.output.resolve()
    output.mkdir(parents=True)
    os.chdir(ROOT / "services" / args.suite)
    metadata = {
        "suite": args.suite,
        "trial": args.trial,
        "worker_order": ORDERS[args.trial],
        "cpu_count": os.cpu_count(),
        "platform": platform.platform(),
        "python": sys.version,
        "runner_image": os.environ.get("ImageVersion"),  # noqa: SIM112 -- runner-provided name.
        "github_sha": os.environ.get("GITHUB_SHA"),
        "github_run_id": os.environ.get("GITHUB_RUN_ID"),
        "github_run_attempt": os.environ.get("GITHUB_RUN_ATTEMPT"),
    }
    (output / "metadata.json").write_text(json.dumps(metadata, indent=2) + "\n")
    results = [run(args.suite, workers, output, base_url) for workers in ORDERS[args.trial]]
    successful = all(result["success"] for result in results)
    same_tests = successful and all(
        result["test_identities"] == results[0]["test_identities"] for result in results
    )
    same_coverage = (
        successful and len({result["executed_coverage_sha256"] for result in results}) == 1
    )
    summary = {
        "metadata": metadata,
        "results": results,
        "same_tests": same_tests,
        "same_executed_lines_and_branches": same_coverage,
    }
    (output / "summary.json").write_text(json.dumps(summary, indent=2) + "\n")
    print(f"Identical test identities: {same_tests}; identical coverage: {same_coverage}")
    return 0 if successful and same_tests and same_coverage else 1


if __name__ == "__main__":
    raise SystemExit(main())
