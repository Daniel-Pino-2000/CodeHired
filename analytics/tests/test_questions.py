from __future__ import annotations

from pathlib import Path

import pandas as pd
import pytest

import questions as q
from clean import clean, explode_technologies, load_technology_labels


@pytest.fixture(scope="module")
def data(export_dir: Path) -> dict[str, pd.DataFrame]:
    jobs, _ = clean(pd.read_parquet(export_dir / "jobs.parquet"))
    return {
        "jobs": jobs,
        "techs": explode_technologies(jobs, load_technology_labels()),
        "duplicates": pd.read_parquet(export_dir / "source_duplicates.parquet"),
        "source_rows": pd.read_parquet(export_dir / "source_rows.parquet"),
    }


def test_complete_weeks_leave_out_the_partial_week() -> None:
    weeks = pd.to_datetime(["2026-12-07", "2026-12-14"], utc=True)
    jobs = pd.DataFrame({"week": weeks, "posted_date": weeks + pd.Timedelta(days=2)})
    # Data ends on Wednesday 2026-12-16: the week of 2026-12-14 is not complete
    assert q.complete_weeks(jobs) == [pd.Timestamp("2026-12-07", tz="UTC")]
    # Ending on a Sunday completes the week
    assert len(q.complete_weeks(jobs, as_of=pd.Timestamp("2026-12-20", tz="UTC"))) == 2
    late_start = pd.Timestamp("2026-12-14", tz="UTC")
    assert (
        len(q.complete_weeks(jobs, as_of=pd.Timestamp("2026-12-20", tz="UTC"), start=late_start))
        == 1
    )


def test_coverage_starts_the_monday_after_the_last_source_began() -> None:
    days = pd.to_datetime(["2020-01-01", "2026-12-05", "2026-12-07"], utc=True)
    jobs = pd.DataFrame({"source": ["ats", "adzuna", "adzuna"], "posted_date": days})
    # Adzuna began on Saturday 2026-12-05: its first full week starts Monday 2026-12-07
    assert q.coverage_start(jobs) == pd.Timestamp("2026-12-07", tz="UTC")
    jobs.loc[1, "posted_date"] = pd.Timestamp("2026-12-07", tz="UTC")
    assert q.coverage_start(jobs) == pd.Timestamp("2026-12-07", tz="UTC")


def test_technology_demand(data: dict[str, pd.DataFrame]) -> None:
    demand = q.technology_demand(data["jobs"], data["techs"])
    assert demand.index[0] == "TypeScript"
    assert demand["share"].between(0, 1).all()


def test_growing_technology_has_a_positive_trend(data: dict[str, pd.DataFrame]) -> None:
    trends = q.technology_trends(data["jobs"], data["techs"], min_jobs=10)
    assert {"change_pp", "p_value", "p_holm", "jobs_change"} <= set(trends.columns)
    assert (trends["p_holm"] >= trends["p_value"]).all()
    assert trends.attrs["n_before"] > 0 and trends.attrs["n_after"] > 0


def test_salary_summary_reports_coverage(data: dict[str, pd.DataFrame]) -> None:
    summary = q.salary_summary(data["jobs"], "level")
    assert summary["median"].to_dict()["senior"] > summary["median"].to_dict()["junior"]
    assert summary["coverage"].between(0, 1).all()
    by_source = q.salary_summary(data["jobs"], "source")
    assert by_source.loc["workable", "coverage"] == 0


def test_remote_vs_onsite_per_level(data: dict[str, pd.DataFrame]) -> None:
    result = q.remote_vs_onsite(data["jobs"])
    assert {"mid", "senior"} <= set(result.index)
    assert (result["ci_low"] <= result["difference"]).all()
    assert (result["difference"] <= result["ci_high"]).all()
    assert result["effect_size"].between(-1, 1).all()
    assert (result["p_holm"] >= result["p_value"]).all()


def test_entry_level(data: dict[str, pd.DataFrame]) -> None:
    share = q.entry_level_share(data["jobs"])
    assert abs(share.sum() - 1) < 1e-9
    by_state = q.entry_level_by(data["jobs"], "state")
    assert by_state["share"].between(0, 1).all()
    techs = q.entry_level_technologies(data["jobs"], data["techs"])
    assert (techs["lift"] > 0).all()


def test_time_open(data: dict[str, pd.DataFrame]) -> None:
    by_level = q.time_open(data["jobs"], "level")
    assert (by_level["closed"] <= by_level["jobs"]).all()
    # Counting open postings as censored can only lengthen the median
    assert (by_level["km_median"] >= by_level["median_closed"]).all()
    durations = q.listing_durations(data["jobs"])
    assert (durations["entry"] >= 0).all()
    assert (durations["duration"] >= durations["entry"]).all()


def test_data_quality(data: dict[str, pd.DataFrame]) -> None:
    quality = q.data_quality(data["jobs"], data["source_rows"], data["duplicates"])
    assert quality.loc["workable", "missing_salary"] == 1
    assert quality["duplicate_rate"].to_dict()["jsearch"] > 0
    assert quality.loc["greenhouse", "duplicate_rate"] == 0
    assert quality["missing_posted_at"].to_dict()["adzuna"] > 0
    assert abs(quality["unique_share"].sum() - 1) < 1e-9
    # The synthetic copies are all cross-source (jsearch copies of other sources' jobs)
    assert (quality["same_source"] + quality["cross_source"] == quality["duplicates"]).all()
    matrix = q.duplicate_matrix(data["duplicates"])
    assert int(matrix.to_numpy().sum()) == 150


def test_well_tagged_sources(data: dict[str, pd.DataFrame]) -> None:
    rates = q.tag_rate(data["jobs"], data["techs"])
    assert rates.between(0, 1).all()
    assert set(q.well_tagged_sources(data["jobs"], data["techs"], min_rate=0)) == set(rates.index)
    assert q.well_tagged_sources(data["jobs"], data["techs"], min_rate=1.01) == []


def test_time_open_leaves_out_age_closed_sources(data: dict[str, pd.DataFrame]) -> None:
    by_source = q.time_open(data["jobs"], "source")
    assert not set(q.AGE_CLOSED_SOURCES) & set(by_source.index)
    everything = q.time_open(data["jobs"], "source", exclude=())
    assert {"adzuna", "jsearch"} <= set(everything.index)
