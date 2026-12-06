# Trial: replacing mypy with ty

## Assessment

A replacement is feasible for this repository, but it is a change in checking policy,
not an exact translation of mypy strict. This branch trials ty 1.2.0 in all five Python
projects: API, worker, core, providers and perf. It starts from `main`, independently of
the hardening and performance PRs.

The existing mypy checks passed in all five projects before the migration. There are
no configured mypy plugins to replace. The first ty run found differences at SQLAlchemy,
HTTP and FastAPI callback boundaries, context-manager annotations and psycopg SQL strings.
They were small enough to address without global rule exclusions or a diagnostic baseline.

Recommendation: review this as a draft migration, then adopt if the coverage tradeoffs below
are acceptable and CI passes. Faster feedback is a reason to consider ty, but this trial
makes no measured speedup claim.

## Checking policy

Run `uv sync --frozen`, `uv run ruff check .` and `uv run ty check` from any Python project.
Each project pins ty to 1.2.0 and commits its lockfile. All five CI jobs use those commands.
The checked scope remains `src`; tests were not checked by the previous mypy configuration.

Beyond ty's default rules, the configuration enables `dynamic-function-decorator-return`,
`missing-type-argument`, `possibly-unresolved-reference` and `unsound-return` as errors.
Warnings also fail the command by default. No broad third-party import exemptions are added;
the old pyarrow mypy override is unnecessary for this trial.

Ruff's ANN rules enforce function parameter and return annotations in source files.
Tests retain their existing annotation policy. ANN401 is excluded because explicit `Any`
was allowed by mypy strict too. We deliberately do not enable every ty rule, Ruff preview,
or unrelated lint families merely to perform this migration.

## Compatibility and tradeoffs

Astral's [migration guide](https://docs.astral.sh/ty/coming-from-mypy-or-pyright/)
and [typing FAQ](https://docs.astral.sh/ty/reference/typing-faq/)
explain why ty has no direct `--strict` equivalent. In particular:

- Ruff replaces missing-function-annotation enforcement, not all of mypy strict.
- ty analyzes unannotated bodies and can infer types from libraries without `py.typed`.
  This removes mypy's explicit untyped-import boundary; it is not equivalent enforcement.
- Checks such as mypy's `no-untyped-call`, `var-annotated`, and implicit re-export restrictions
  have no direct equivalent in the documented mapping. This branch accepts those gaps.
- `unsound-return` restores an important check at dynamic return boundaries, but some
  SQLAlchemy and JSON boundaries still need explicit casts. Those casts are reviewed trust
  boundaries, not additional runtime validation.
- Existing exceptions for dynamic HTTP kwargs, tuspyserver callbacks and the worker's session
  bind are retained as narrow `ty: ignore[invalid-argument-type]` comments. Redundant mypy
  suppressions in checked source are removed. Existing test-only mypy comments are outside
  the checked scope.
- A ty upgrade can change diagnostics. Update all five pins together and run all checks;
  do not silence a whole rule merely to make an upgrade pass.

The SQLAlchemy query annotations now describe variable-length result rows rather than a
single column. Context-manager functions declare generator return types. Benchmark callback,
list, manifest and SQL annotations are more precise. The COPY helper accepts only literal
SQL fragments; SQLAlchemy-generated EXPLAIN text is explicitly trusted while parameter values
remain bound separately. Application interfaces and database schema are unchanged.

## Validation

All five configurations pass ty, Ruff lint and formatting checks. Temporary negative probes
were placed in each project's `src` directory, checked with the normal commands, and removed:
ty rejected a wrong argument and return type; Ruff rejected unannotated parameters and returns.
This verifies that the configured source scope actually reports errors.

The existing suites pass locally: API 255, worker 57, core 21, providers 46 and perf 4
(383 total). API, worker and perf include integration tests against PostgreSQL with pgvector.
The API used a fresh test database because the existing database contained migrations from
the unmerged performance branch. CI remains responsible for coverage, dependency audits
and container builds.

To revert the trial, revert the migration commit as a whole: it includes the checker dependency,
configuration, CI commands, lockfiles and checker-specific annotations.
