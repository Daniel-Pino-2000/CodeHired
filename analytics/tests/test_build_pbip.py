from __future__ import annotations

from pathlib import Path

import pandas as pd

import build_pbip
import build_tables


def test_model_columns_match_the_csvs(export_dir: Path, tmp_path: Path) -> None:
    build_tables.main(["--data", str(export_dir), "--out", str(tmp_path)])
    model = {t.name: [c.name for c in t.columns] for t in build_pbip.TABLES}
    csvs = {p.stem: list(pd.read_csv(p, nrows=0).columns) for p in tmp_path.glob("*.csv")}
    assert model == csvs


def test_relationships_join_existing_columns() -> None:
    columns = {f"{t.name}.{c.name}" for t in build_pbip.TABLES for c in t.columns}
    for source, target, _, _ in build_pbip.RELATIONSHIPS:
        assert source in columns and target in columns


def test_the_measures_the_issue_asks_for_exist() -> None:
    names = {m.name for t in build_pbip.TABLES for m in t.measures}
    assert {
        "Jobs",
        "Median Salary",
        "% Remote",
        "% Entry-Level",
        "Week-over-Week Change",
        "Median Days Open",
    } <= names


def test_pages_and_slicers() -> None:
    pages = [display for _, display, _ in build_pbip.PAGES]
    assert pages == ["Overview", "Technologies", "Salaries", "Entry Level", "Data Quality"]
    assert [name for name, _ in build_pbip.SLICERS] == [
        "level",
        "workplace",
        "state",
        "source",
        "date",
    ]
