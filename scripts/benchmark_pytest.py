"""Compare pytest worker counts on one runner, keeping test and coverage evidence."""

import argparse
import hashlib
import json
import os
import platform
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
from pathlib import Path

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
    outcomes = sorted(
        (
            case.get("classname"),
            case.get("name"),
            next(
                (
                    state
                    for state in ("failure", "error", "skipped")
                    if case.find(state) is not None
                ),
                "passed",
            ),
        )
        for case in cases
    )
    coverage = json.loads((directory / "coverage.json").read_text())
    executed = {
        name: {key: file.get(key, []) for key in ("executed_lines", "executed_branches")}
        for name, file in coverage["files"].items()
    }
    digest = hashlib.sha256(json.dumps(executed, sort_keys=True).encode()).hexdigest()
    return {
        "tests": len(cases),
        "test_identities": identities,
        "test_outcomes": outcomes,
        "failures": sum(case.find("failure") is not None for case in cases),
        "errors": sum(case.find("error") is not None for case in cases),
        "skipped": sum(case.find("skipped") is not None for case in cases),
        "coverage_percent": coverage["totals"]["percent_covered"],
        "executed_coverage_sha256": digest,
    }


def run(suite: str, workers: int, output: Path) -> dict[str, object]:
    directory = output / f"workers-{workers}"
    directory.mkdir()
    env = dict(os.environ, COVERAGE_FILE=str(directory / ".coverage"))
    result: dict[str, object] = {"suite": suite, "workers": workers, "success": False}
    try:
        # The same pytest setup provisions and cleans databases in every configuration.
        result["test_step_seconds"] = command(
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
        result.update(evidence(directory))
        result["success"] = True
    except (subprocess.SubprocessError, OSError, ValueError) as error:
        result["error"] = str(error)
    (directory / "result.json").write_text(json.dumps(result, indent=2) + "\n")
    print(
        json.dumps(
            {
                key: value
                for key, value in result.items()
                if key not in {"test_identities", "test_outcomes"}
            }
        ),
        flush=True,
    )
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--suite", choices=("api", "worker"), required=True)
    parser.add_argument("--trial", type=int, choices=range(3), required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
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
    results = [run(args.suite, workers, output) for workers in ORDERS[args.trial]]
    successful = all(result["success"] for result in results)
    same_tests = successful and all(
        result["test_identities"] == results[0]["test_identities"]
        and result["test_outcomes"] == results[0]["test_outcomes"]
        for result in results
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
    print(f"Identical tests and outcomes: {same_tests}; identical coverage: {same_coverage}")
    return 0 if successful and same_tests and same_coverage else 1


if __name__ == "__main__":
    raise SystemExit(main())
