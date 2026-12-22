from __future__ import annotations

from pathlib import Path

import pandas as pd

import build_tables


def test_star_schema(export_dir: Path, tmp_path: Path) -> None:
    assert build_tables.main(["--data", str(export_dir), "--out", str(tmp_path)]) == 0
    tables = {p.stem: pd.read_csv(p) for p in tmp_path.glob("*.csv")}
    assert set(tables) == {
        "fact_jobs",
        "job_technologies",
        "dim_technology",
        "dim_date",
        "dim_level",
        "dim_workplace",
        "dim_state",
        "dim_source",
        "source_quality",
    }
    fact = tables["fact_jobs"]
    assert len(fact) == 1500
    assert fact["job_key"].is_unique
    # No text that identifies a posting
    assert not {"id", "title", "company", "description_text"} & set(fact.columns)

    # Every foreign key resolves to its dimension
    for key, dim in [
        ("date_key", "dim_date"),
        ("level_key", "dim_level"),
        ("workplace_key", "dim_workplace"),
        ("state_key", "dim_state"),
        ("source_key", "dim_source"),
    ]:
        assert fact[key].notna().all(), key
        assert set(fact[key]) <= set(tables[dim][key]), key
        assert tables[dim][key].is_unique, dim
    closed = fact["closed_date_key"].dropna()
    assert set(closed) <= set(tables["dim_date"]["date_key"])
    bridge = tables["job_technologies"]
    assert set(bridge["job_key"]) <= set(fact["job_key"])
    assert set(bridge["technology_key"]) <= set(tables["dim_technology"]["technology_key"])
    assert not bridge.duplicated().any()

    # Remote jobs with no state get their own member, not a blank
    states = tables["dim_state"].set_index("state")
    assert states.loc["--", "state_name"] == "Remote (no state)"
    assert states.loc["CA", "state_name"] == "California"
    assert tables["dim_level"].set_index("level").loc["junior", "is_entry_level"]
    assert tables["dim_source"].set_index("source").loc["adzuna", "source_kind"] == "Aggregator"
    # A continuous calendar
    dates = pd.to_datetime(tables["dim_date"]["date"])
    assert (dates.diff().dropna() == pd.Timedelta(days=1)).all()
