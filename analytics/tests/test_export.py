from __future__ import annotations

import base64
import json
import sqlite3
from pathlib import Path

import pandas as pd
import pytest

import export


def token(claims: dict[str, object]) -> str:
    def part(value: dict[str, object]) -> str:
        return base64.urlsafe_b64encode(json.dumps(value).encode()).decode().rstrip("=")

    return f"{part({'alg': 'EdDSA'})}.{part(claims)}.signature"


def test_export_keeps_only_canonical_us_jobs(export_dir: Path) -> None:
    jobs = pd.read_parquet(export_dir / "jobs.parquet")
    assert len(jobs) == 1500
    assert jobs["id"].str.startswith("j").all()  # no duplicates (d*), seed (s1) or abroad (f1)
    assert not {"seed", "fixture"} & set(jobs["source"])
    # Remote jobs with no stated country are kept
    assert (jobs["country"].isna() & (jobs["remote"] == 1)).any()


def test_export_has_no_descriptions(export_dir: Path) -> None:
    columns = set(pd.read_parquet(export_dir / "jobs.parquet").columns)
    assert not {"description_text", "description_html"} & columns
    assert columns == set(export.JOB_COLUMNS)


def test_duplicates_are_exported_as_counts_only(export_dir: Path) -> None:
    duplicates = pd.read_parquet(export_dir / "source_duplicates.parquet")
    assert list(duplicates.columns) == ["duplicate_source", "canonical_source", "jobs"]
    assert duplicates["jobs"].sum() == 150
    rows = pd.read_parquet(export_dir / "source_rows.parquet").set_index("source")
    assert rows.loc["jsearch", "duplicates"] == 150
    assert rows.loc["lever", "outside_us_filter"] == 1


def test_export_pages_through_the_jobs(sample_db: Path) -> None:
    result = export.export(export.FileReader(sample_db), page_size=400)
    assert len(result.jobs) == 1500
    assert result.jobs["id"].is_unique


def test_local_database_is_opened_read_only(sample_db: Path) -> None:
    reader = export.FileReader(sample_db)
    with pytest.raises(sqlite3.OperationalError):
        reader.connection.execute("DELETE FROM jobs")


def test_only_a_read_only_token_is_accepted() -> None:
    with pytest.raises(export.ExportError, match="not read-only"):
        export.TursoReader("libsql://db.turso.io", token({"a": "rw"}))
    with pytest.raises(export.ExportError, match="not read-only"):
        export.TursoReader("libsql://db.turso.io", token({"id": "x"}))
    with pytest.raises(export.ExportError, match="not read-only"):
        export.TursoReader("libsql://db.turso.io", "not-a-jwt")
    reader = export.TursoReader("libsql://db-org.turso.io", token({"a": "ro"}))
    assert reader.endpoint == "https://db-org.turso.io/v2/pipeline"


def test_hrana_values_are_converted() -> None:
    frame = export.hrana_result_frame(
        {
            "cols": [{"name": "a"}, {"name": "b"}, {"name": "c"}, {"name": "d"}],
            "rows": [
                [
                    {"type": "integer", "value": "42"},
                    {"type": "text", "value": "x"},
                    {"type": "null"},
                    {"type": "float", "value": 1.5},
                ]
            ],
        }
    )
    assert frame.iloc[0].tolist()[:2] == [42, "x"]
    assert frame.iloc[0]["c"] is None
    assert frame.iloc[0]["d"] == 1.5
    assert export.to_hrana_arg(5) == {"type": "integer", "value": "5"}


def test_missing_settings_explain_what_to_set(capsys: pytest.CaptureFixture[str]) -> None:
    with pytest.raises(export.ExportError, match="ANALYTICS_DATABASE_URL"):
        export.make_reader(None, {})


def test_env_file_is_read(tmp_path: Path) -> None:
    env = tmp_path / ".env"
    env.write_text('# comment\nANALYTICS_DATABASE_URL="libsql://x"\n\nOTHER=1\n')
    assert export.load_env_file(env) == {"ANALYTICS_DATABASE_URL": "libsql://x", "OTHER": "1"}
