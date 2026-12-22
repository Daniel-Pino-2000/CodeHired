"""Export CodeHired's canonical US job postings to `data/jobs.parquet` (#288).

Read-only by construction:

- a local database file is opened with SQLite's `mode=ro`;
- a hosted Turso database is read over its HTTP API with a token whose claims say read-only
  (`turso db tokens create <db> --read-only`). Any other token is refused before a request is sent,
  so the app's write token can never be used here by mistake.

Only the `jobs` table is read: no user table. Descriptions are never selected. Duplicates are not
exported row by row, only counted per source pair (`data/source_duplicates.parquet`).

Usage, from `analytics/`:

    uv run python export.py                       # ANALYTICS_DATABASE_URL (+ _AUTH_TOKEN), or .env
    uv run python export.py --db ../apps/api/codehired.db
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import sqlite3
import sys
import urllib.request
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pandas as pd

HERE = Path(__file__).resolve().parent
DATA_DIR = HERE / "data"

# Never the description columns, and nothing that points at a person
JOB_COLUMNS = [
    "id",
    "title",
    "company",
    "level",
    "workplace",
    "remote",
    "employment_type",
    "salary_min",
    "salary_max",
    "currency",
    "technologies",
    "source",
    "publisher",
    "city",
    "state",
    "country",
    "posted_at",
    "created_at",
    "last_seen_at",
    "closed_at",
    "closes_at",
]

# Sources that are not real postings: the fictional seed jobs and test fixtures
EXCLUDED_SOURCES = ("seed", "fixture")

# Canonical US jobs. Ingestion keeps only jobs in the US or remote and open to the US; a remote job
# with no stated country ("Remote, US-eligible") has `country` NULL, so it is kept as US too, or the
# remote vs. onsite comparison would lose most remote jobs.
US_CANONICAL_WHERE = f"""
    duplicate_of IS NULL
    AND source NOT IN ({", ".join(f"'{s}'" for s in EXCLUDED_SOURCES)})
    AND (country = 'US' OR (country IS NULL AND remote = 1))
"""

JOBS_SQL = f"""
    SELECT {", ".join(JOB_COLUMNS)}
    FROM jobs
    WHERE {US_CANONICAL_WHERE}
    ORDER BY id
    LIMIT ? OFFSET ?
"""

# Aggregates only: how many listings of each source are copies of a job kept from another source
DUPLICATES_SQL = f"""
    SELECT d.source AS duplicate_source, c.source AS canonical_source, COUNT(*) AS jobs
    FROM jobs d JOIN jobs c ON c.id = d.duplicate_of
    WHERE d.source NOT IN ({", ".join(f"'{s}'" for s in EXCLUDED_SOURCES)})
    GROUP BY d.source, c.source
    ORDER BY d.source, c.source
"""

# Every non-test row per source, canonical or not, open or closed: the denominator of the
# duplicate rate, and how many rows the US filter leaves out
SOURCE_ROWS_SQL = f"""
    SELECT source,
           COUNT(*) AS listed,
           SUM(duplicate_of IS NOT NULL) AS duplicates,
           SUM(duplicate_of IS NULL AND NOT (country = 'US' OR (country IS NULL AND remote = 1)))
             AS outside_us_filter
    FROM jobs
    WHERE source NOT IN ({", ".join(f"'{s}'" for s in EXCLUDED_SOURCES)})
    GROUP BY source
    ORDER BY source
"""

PAGE_SIZE = 2000


class ExportError(Exception):
    pass


# --- Connections ----------------------------------------------------------------------------------


class Reader:
    def query(self, sql: str, args: Sequence[Any] = ()) -> pd.DataFrame:
        raise NotImplementedError


class FileReader(Reader):
    """A local SQLite/libSQL file, opened read-only."""

    def __init__(self, path: Path) -> None:
        if not path.exists():
            raise ExportError(f"No database file at {path}")
        self.connection = sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True)

    def query(self, sql: str, args: Sequence[Any] = ()) -> pd.DataFrame:
        cursor = self.connection.execute(sql, tuple(args))
        columns = [d[0] for d in cursor.description]
        return pd.DataFrame(cursor.fetchall(), columns=columns)


def token_access(token: str) -> str | None:
    """The `a` (access) claim of a Turso token: "ro" for a read-only token."""
    parts = token.split(".")
    if len(parts) != 3:
        return None
    payload = parts[1] + "=" * (-len(parts[1]) % 4)
    try:
        claims = json.loads(base64.urlsafe_b64decode(payload))
    except (ValueError, json.JSONDecodeError):
        return None
    access = claims.get("a") if isinstance(claims, dict) else None
    return access if isinstance(access, str) else None


def http_url(url: str) -> str:
    """libsql://db-org.turso.io -> https://db-org.turso.io"""
    if url.startswith("libsql://"):
        return "https://" + url.removeprefix("libsql://")
    if url.startswith(("https://", "http://")):
        return url
    raise ExportError(f"Not a hosted database URL: {url!r} (expected libsql:// or https://)")


def to_hrana_arg(value: Any) -> dict[str, Any]:
    if value is None:
        return {"type": "null"}
    if isinstance(value, bool | int):
        return {"type": "integer", "value": str(int(value))}
    if isinstance(value, float):
        return {"type": "float", "value": value}
    return {"type": "text", "value": str(value)}


def from_hrana_value(cell: dict[str, Any]) -> Any:
    kind = cell.get("type")
    if kind == "null":
        return None
    if kind == "integer":
        return int(cell["value"])
    if kind == "float":
        return float(cell["value"])
    if kind == "blob":
        return base64.b64decode(cell["base64"])
    return cell.get("value")


def hrana_result_frame(result: dict[str, Any]) -> pd.DataFrame:
    columns = [c["name"] for c in result["cols"]]
    rows = [[from_hrana_value(cell) for cell in row] for row in result["rows"]]
    return pd.DataFrame(rows, columns=columns)


class TursoReader(Reader):
    """A hosted Turso database, read over the HTTP pipeline API with a read-only token."""

    def __init__(self, url: str, token: str) -> None:
        if token_access(token) != "ro":
            raise ExportError(
                "The token is not read-only. Create one with "
                "`turso db tokens create <database> --read-only` (or 'Read only' in the Turso "
                "dashboard) and set it as ANALYTICS_DATABASE_AUTH_TOKEN. Never use the app's token."
            )
        self.endpoint = http_url(url).rstrip("/") + "/v2/pipeline"
        self.token = token

    def query(self, sql: str, args: Sequence[Any] = ()) -> pd.DataFrame:
        body = {
            "requests": [
                {"type": "execute", "stmt": {"sql": sql, "args": [to_hrana_arg(a) for a in args]}},
                {"type": "close"},
            ]
        }
        request = urllib.request.Request(
            self.endpoint,
            data=json.dumps(body).encode(),
            headers={"Authorization": f"Bearer {self.token}", "Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(request, timeout=60) as response:
            payload = json.load(response)
        first = payload["results"][0]
        if first.get("type") != "ok":
            raise ExportError(f"Turso refused the query: {first.get('error')}")
        return hrana_result_frame(first["response"]["result"])


# --- Export -------------------------------------------------------------------------------------


@dataclass
class Export:
    jobs: pd.DataFrame
    duplicates: pd.DataFrame
    source_rows: pd.DataFrame


def read_pages(reader: Reader, page_size: int = PAGE_SIZE) -> Iterable[pd.DataFrame]:
    offset = 0
    while True:
        page = reader.query(JOBS_SQL, (page_size, offset))
        if page.empty:
            return
        yield page
        if len(page) < page_size:
            return
        offset += page_size


def export(reader: Reader, page_size: int = PAGE_SIZE) -> Export:
    pages = list(read_pages(reader, page_size))
    jobs = pd.concat(pages, ignore_index=True) if pages else pd.DataFrame(columns=JOB_COLUMNS)
    return Export(
        jobs=jobs,
        duplicates=reader.query(DUPLICATES_SQL),
        source_rows=reader.query(SOURCE_ROWS_SQL),
    )


def write(result: Export, out_dir: Path) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    result.jobs.to_parquet(out_dir / "jobs.parquet", index=False)
    result.duplicates.to_parquet(out_dir / "source_duplicates.parquet", index=False)
    result.source_rows.to_parquet(out_dir / "source_rows.parquet", index=False)


def load_env_file(path: Path) -> dict[str, str]:
    """KEY=value lines of a .env file; no interpolation."""
    if not path.exists():
        return {}
    values: dict[str, str] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        values[key.strip()] = value.strip().strip('"').strip("'")
    return values


def make_reader(db: str | None, env: dict[str, str]) -> Reader:
    if db:
        return FileReader(Path(db))
    url = env.get("ANALYTICS_DATABASE_URL")
    if not url:
        raise ExportError(
            "Set ANALYTICS_DATABASE_URL and ANALYTICS_DATABASE_AUTH_TOKEN (a read-only token) in "
            "analytics/.env, or pass --db with a local database file."
        )
    if url.startswith("file:"):
        return FileReader(Path(url.removeprefix("file:")))
    return TursoReader(url, env.get("ANALYTICS_DATABASE_AUTH_TOKEN", ""))


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    parser.add_argument("--db", help="a local database file instead of ANALYTICS_DATABASE_URL")
    parser.add_argument("--out", default=str(DATA_DIR), help="output folder (default: data/)")
    args = parser.parse_args(argv)

    env = {**load_env_file(HERE / ".env"), **os.environ}
    try:
        result = export(make_reader(args.db, env))
    except ExportError as error:
        print(f"export: {error}", file=sys.stderr)
        return 1
    write(result, Path(args.out))
    print(
        f"Exported {len(result.jobs):,} canonical US jobs from "
        f"{result.jobs['source'].nunique()} sources to {Path(args.out) / 'jobs.parquet'}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
