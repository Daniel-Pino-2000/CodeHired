from __future__ import annotations

import math

import pandas as pd

from clean import (
    add_derived,
    add_salary,
    clean,
    explode_technologies,
    load_technology_labels,
    parse_dates,
    parse_technologies,
)


def jobs(**columns: list[object]) -> pd.DataFrame:
    return pd.DataFrame(columns)


def test_salary_midpoint_uses_both_bounds_or_the_one_stated() -> None:
    out, report = add_salary(
        jobs(salary_min=[100_000, 80_000, None, None], salary_max=[140_000, None, 90_000, None])
    )
    assert out["salary_mid"].tolist()[:3] == [120_000, 80_000, 90_000]
    assert math.isnan(out["salary_mid"].iloc[3])
    assert out["salary_flag"].tolist() == ["ok", "ok", "ok", "missing"]
    assert report.with_salary == 3
    assert report.implausible_salary == 0


def test_implausible_ranges_are_excluded_and_counted() -> None:
    out, report = add_salary(
        jobs(
            salary_min=[40, 150_000, 900_000, 14_999, 15_000],
            salary_max=[60, 120_000, 1_200_000, 20_000, 1_000_000],
        )
    )
    assert out["salary_flag"].tolist() == [
        "out_of_range",
        "min_above_max",
        "out_of_range",
        "out_of_range",
        "ok",
    ]
    assert out["salary_mid"].isna().tolist() == [True, True, True, True, False]
    assert (report.implausible_salary, report.min_above_max, report.out_of_range) == (4, 1, 3)
    assert report.with_salary == 1


def test_technologies_explode_with_labels_once_per_job() -> None:
    labels = {"postgresql": "PostgreSQL", "react": "React"}
    frame = jobs(
        id=["a", "b", "c", "d"],
        technologies=['["react","postgresql","react"]', "[]", "not json", '["unknown"]'],
    )
    out = explode_technologies(frame, labels)
    assert out.to_dict("records") == [
        {"id": "a", "technology": "react", "label": "React"},
        {"id": "a", "technology": "postgresql", "label": "PostgreSQL"},
        {"id": "d", "technology": "unknown", "label": "unknown"},
    ]


def test_parse_technologies_accepts_lists_and_rejects_other_json() -> None:
    assert parse_technologies(["go"]) == ["go"]
    assert parse_technologies('{"a": 1}') == []
    assert parse_technologies(None) == []


def test_labels_come_from_the_shared_dictionary() -> None:
    labels = load_technology_labels()
    assert labels["postgresql"] == "PostgreSQL"
    assert labels["node"] == "Node.js"


def test_dates_are_parsed_to_utc() -> None:
    out = parse_dates(
        jobs(
            posted_at=["2026-12-01T10:00:00Z", "2026-12-01T05:00:00-05:00", "garbage", None],
            created_at=["2026-12-01T00:00:00Z"] * 4,
        )
    )
    assert str(out["posted_at"].dt.tz) == "UTC"
    assert out["posted_at"].iloc[0] == out["posted_at"].iloc[1]
    assert out["posted_at"].iloc[2:].isna().all()


def test_derived_columns() -> None:
    frame = parse_dates(
        jobs(
            id=["a", "b", "c"],
            level=["junior", "senior", "intern"],
            workplace=["remote", "onsite", "hybrid"],
            state=[None, None, "CA"],
            posted_at=["2026-12-02T00:00:00Z", None, "2026-12-10T00:00:00Z"],
            created_at=["2026-12-03T00:00:00Z", "2026-12-09T00:00:00Z", "2026-12-10T00:00:00Z"],
            last_seen_at=[None] * 3,
            closed_at=["2026-12-12T00:00:00Z", "2026-12-12T00:00:00Z", "2026-12-01T00:00:00Z"],
        )
    )
    out = add_derived(frame)
    # Wednesday 2026-12-02 is in the week of Monday 2026-11-30
    assert out["week"].iloc[0] == pd.Timestamp("2026-11-30", tz="UTC")
    # No posted_at: the date CodeHired first saw it, but no time open
    assert out["posted_date"].iloc[1] == pd.Timestamp("2026-12-09", tz="UTC")
    assert out["days_open"].iloc[0] == 10
    assert math.isnan(out["days_open"].iloc[1])
    assert math.isnan(out["days_open"].iloc[2])  # closed before posted: a data error
    assert out["is_entry_level"].tolist() == [True, False, True]
    assert out["has_location"].tolist() == [True, False, True]
    assert out["has_posted_at"].tolist() == [True, False, True]


def test_clean_runs_the_whole_pass(export_dir) -> None:  # type: ignore[no-untyped-def]
    raw = pd.read_parquet(export_dir / "jobs.parquet")
    out, report = clean(raw)
    assert report.jobs == len(raw) == len(out)
    assert report.implausible_salary > 0
    assert out["salary_mid"].dropna().between(15_000, 1_000_000).all()
