from __future__ import annotations

import sys
from pathlib import Path

import pytest

# The scripts live in analytics/, one folder up
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from synthetic import build_database  # noqa: E402


@pytest.fixture(scope="session")
def sample_db(tmp_path_factory: pytest.TempPathFactory) -> Path:
    return build_database(tmp_path_factory.mktemp("db") / "jobs.db")


@pytest.fixture(scope="session")
def export_dir(sample_db: Path, tmp_path_factory: pytest.TempPathFactory) -> Path:
    import export

    out = tmp_path_factory.mktemp("data")
    assert export.main(["--db", str(sample_db), "--out", str(out)]) == 0
    return out
