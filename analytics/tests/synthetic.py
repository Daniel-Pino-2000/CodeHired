"""A fictional jobs database with the production schema's columns, for tests and CI smoke runs."""

from __future__ import annotations

import json
import sqlite3
from datetime import UTC, datetime, timedelta
from pathlib import Path

import numpy as np

SCHEMA = """
CREATE TABLE jobs (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, company TEXT NOT NULL, location TEXT NOT NULL,
  workplace TEXT NOT NULL, level TEXT NOT NULL, employment_type TEXT NOT NULL DEFAULT 'full-time',
  salary_min INTEGER, salary_max INTEGER, currency TEXT NOT NULL DEFAULT 'USD',
  technologies TEXT NOT NULL DEFAULT '[]', description_text TEXT NOT NULL,
  created_at TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'seed', source_id TEXT, source_url TEXT,
  publisher TEXT, remote INTEGER NOT NULL DEFAULT 0, city TEXT, state TEXT, country TEXT,
  posted_at TEXT, last_seen_at TEXT, closed_at TEXT, content_hash TEXT, description_html TEXT,
  fingerprint TEXT, duplicate_of TEXT, company_id INTEGER, closes_at TEXT
);
CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL);
INSERT INTO users VALUES ('u1', 'someone@example.com');
"""

SOURCES = ["greenhouse", "lever", "ashby", "adzuna", "jsearch", "himalayas", "workable"]
NO_PAY = {"workable"}
LEVELS = ["intern", "junior", "mid", "senior", "staff", "lead"]
LEVEL_WEIGHTS = [0.04, 0.1, 0.36, 0.35, 0.1, 0.05]
LEVEL_PAY = {
    "intern": 60_000,
    "junior": 90_000,
    "mid": 130_000,
    "senior": 170_000,
    "staff": 210_000,
    "lead": 190_000,
}
STATES = ["CA", "NY", "TX", "WA", "MA", "CO", "IL"]
TECHS = ["python", "javascript", "typescript", "react", "aws", "sql", "java", "go", "kubernetes"]

END = datetime(2026, 12, 20, 12, tzinfo=UTC)


def iso(value: datetime | None) -> str | None:
    return value.strftime("%Y-%m-%dT%H:%M:%SZ") if value else None


def build_database(path: Path, jobs: int = 1500, seed: int = 7) -> Path:
    """A database at `path`: `jobs` canonical rows plus duplicates, a seed and a foreign row."""
    rng = np.random.default_rng(seed)
    connection = sqlite3.connect(path)
    connection.executescript(SCHEMA)
    rows = []
    for i in range(jobs):
        source = str(rng.choice(SOURCES))
        level = str(rng.choice(LEVELS, p=LEVEL_WEIGHTS))
        workplace = str(rng.choice(["remote", "hybrid", "onsite"], p=[0.35, 0.25, 0.4]))
        state = None if workplace == "remote" and rng.random() < 0.6 else str(rng.choice(STATES))
        country = None if workplace == "remote" and state is None else "US"
        posted = END - timedelta(days=float(rng.uniform(0, 63)))
        closed = posted + timedelta(days=float(rng.exponential(20)))
        closed = closed if closed < END else None
        pay = LEVEL_PAY[level] * (1.05 if workplace == "remote" else 1) * rng.lognormal(0, 0.15)
        has_pay = source not in NO_PAY and rng.random() < 0.55
        low, high = (int(pay * 0.85), int(pay * 1.15)) if has_pay else (None, None)
        if has_pay and i % 97 == 0:
            low, high = 40, 60  # hourly pay stored as yearly: implausible
        weight = 2.0 if i > jobs / 2 else 1.0  # typescript grows in the second half
        n_techs = int(rng.integers(0, 4))
        techs = list(rng.choice(TECHS, size=n_techs, replace=False))
        if rng.random() < 0.15 * weight:
            techs.append("typescript")
        rows.append(
            (
                f"j{i}",
                f"Engineer {i}",
                f"Company {i % 90}",
                state or "Remote",
                workplace,
                level,
                json.dumps(sorted(set(techs))),
                "A long description",
                iso(posted),
                source,
                1 if workplace == "remote" else 0,
                state,
                country,
                None if source == "adzuna" and i % 5 == 0 else iso(posted),
                iso(closed or END),
                iso(closed),
                low,
                high,
                None,
            )
        )
    # Copies of earlier jobs on lower-priority sources, a seed job and a job outside the US
    for i in range(0, jobs, 10):
        rows.append(
            (
                f"d{i}",
                f"Engineer {i}",
                "x",
                "x",
                "onsite",
                "mid",
                "[]",
                "copy",
                iso(END),
                "jsearch",
                0,
                "CA",
                "US",
                iso(END),
                iso(END),
                None,
                None,
                None,
                f"j{i}",
            )
        )
    rows.append(
        (
            "s1",
            "Seed",
            "x",
            "x",
            "onsite",
            "mid",
            "[]",
            "seed",
            iso(END),
            "seed",
            0,
            "CA",
            "US",
            iso(END),
            iso(END),
            None,
            100_000,
            120_000,
            None,
        )
    )
    rows.append(
        (
            "f1",
            "Abroad",
            "x",
            "x",
            "onsite",
            "mid",
            "[]",
            "abroad",
            iso(END),
            "lever",
            0,
            None,
            "DE",
            iso(END),
            iso(END),
            None,
            None,
            None,
            None,
        )
    )
    connection.executemany(
        """INSERT INTO jobs (id, title, company, location, workplace, level, technologies,
           description_text, created_at, source, remote, state, country, posted_at, last_seen_at,
           closed_at, salary_min, salary_max, duplicate_of)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        rows,
    )
    connection.commit()
    connection.close()
    return path
