"""Cleaning rules for the exported jobs (#288). Pure functions, tested in tests/test_clean.py."""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import pandas as pd

HERE = Path(__file__).resolve().parent
TECHNOLOGIES_JSON = HERE.parent / "packages" / "shared" / "technologies.json"

# Pay below or above these yearly amounts is a parsing slip (hourly or monthly pay stored as
# yearly, a typo), not a real salary
SALARY_FLOOR = 15_000
SALARY_CEILING = 1_000_000

LEVELS = ["intern", "junior", "mid", "senior", "staff", "lead"]
ENTRY_LEVELS = {"intern", "junior"}
WORKPLACES = ["remote", "hybrid", "onsite"]
DATE_COLUMNS = ["posted_at", "created_at", "last_seen_at", "closed_at", "closes_at"]


@dataclass
class CleaningReport:
    jobs: int
    with_salary: int
    implausible_salary: int
    min_above_max: int
    out_of_range: int


def load_technology_labels(path: Path = TECHNOLOGIES_JSON) -> dict[str, str]:
    """slug -> label, e.g. 'postgresql' -> 'PostgreSQL'"""
    dictionary = json.loads(path.read_text(encoding="utf-8"))
    return {slug: entry["label"] for slug, entry in dictionary.items()}


def parse_dates(jobs: pd.DataFrame) -> pd.DataFrame:
    """ISO 8601 text to timezone-aware UTC timestamps; unparseable values become NaT."""
    out = jobs.copy()
    for column in DATE_COLUMNS:
        if column in out:
            out[column] = pd.to_datetime(out[column], utc=True, errors="coerce", format="ISO8601")
    return out


def add_salary(jobs: pd.DataFrame) -> tuple[pd.DataFrame, CleaningReport]:
    """Adds `salary_mid` and `salary_flag`.

    The midpoint is the mean of min and max, or the one bound a posting states. A range is
    implausible when min > max, or when a stated bound is under SALARY_FLOOR or over SALARY_CEILING;
    its midpoint is left empty (excluded) and the flag says why.
    """
    out = jobs.copy()
    low = pd.to_numeric(out["salary_min"], errors="coerce")
    high = pd.to_numeric(out["salary_max"], errors="coerce")
    stated = low.notna() | high.notna()

    min_above_max = low.notna() & high.notna() & (low > high)
    bounds = pd.concat([low, high], axis=1)
    out_of_range = (
        stated
        & ~min_above_max
        & ((bounds < SALARY_FLOOR).any(axis=1) | (bounds > SALARY_CEILING).any(axis=1))
    )

    midpoint = bounds.mean(axis=1, skipna=True)
    valid = stated & ~min_above_max & ~out_of_range
    out["salary_mid"] = midpoint.where(valid)
    out["salary_flag"] = np.select(
        [~stated, min_above_max, out_of_range], ["missing", "min_above_max", "out_of_range"], "ok"
    )
    report = CleaningReport(
        jobs=len(out),
        with_salary=int(valid.sum()),
        implausible_salary=int((min_above_max | out_of_range).sum()),
        min_above_max=int(min_above_max.sum()),
        out_of_range=int(out_of_range.sum()),
    )
    return out, report


def parse_technologies(value: object) -> list[str]:
    """The JSON array column as a list of slugs; anything unreadable is an empty list."""
    if isinstance(value, list):
        return [str(v) for v in value]  # type: ignore[reportUnknownVariableType]
    if not isinstance(value, str) or not value:
        return []
    try:
        parsed = json.loads(value)
    except json.JSONDecodeError:
        return []
    return [str(v) for v in parsed] if isinstance(parsed, list) else []  # type: ignore[reportUnknownVariableType]


def explode_technologies(jobs: pd.DataFrame, labels: dict[str, str]) -> pd.DataFrame:
    """One row per job and technology: id, technology (slug), label. Duplicate tags count once."""
    pairs = [
        (job_id, slug)
        for job_id, value in zip(jobs["id"], jobs["technologies"], strict=True)
        for slug in dict.fromkeys(parse_technologies(value))
    ]
    out = pd.DataFrame(pairs, columns=["id", "technology"])
    out["label"] = out["technology"].map(labels).fillna(out["technology"])
    return out


def add_derived(jobs: pd.DataFrame) -> pd.DataFrame:
    """Dates and flags the analysis groups by. Expects parsed dates."""
    out = jobs.copy()
    # The posting date a source states, or when CodeHired first saw the job
    out["posted"] = out["posted_at"].fillna(out["created_at"])
    out["posted_date"] = out["posted"].dt.tz_convert("UTC").dt.normalize()
    out["week"] = out["posted_date"] - pd.to_timedelta(out["posted_date"].dt.day_of_week, unit="D")
    out["is_open"] = out["closed_at"].isna()
    # Only for closed jobs with a stated posting date; negative spans are data errors
    days = (out["closed_at"] - out["posted_at"]).dt.total_seconds() / 86_400
    out["days_open"] = days.where(days >= 0)
    out["is_entry_level"] = out["level"].isin(ENTRY_LEVELS)
    out["is_remote"] = out["workplace"].eq("remote")
    out["has_location"] = out["state"].notna() | out["workplace"].eq("remote")
    out["has_posted_at"] = out["posted_at"].notna()
    out["level"] = pd.Categorical(out["level"], categories=LEVELS, ordered=True)
    out["workplace"] = pd.Categorical(out["workplace"], categories=WORKPLACES)
    return out


def clean(jobs: pd.DataFrame) -> tuple[pd.DataFrame, CleaningReport]:
    """The full cleaning pass: dates, salary, derived columns."""
    with_salary, report = add_salary(parse_dates(jobs))
    return add_derived(with_salary), report
