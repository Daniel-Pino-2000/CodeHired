from __future__ import annotations

from pathlib import Path

import nbformat
import pytest
from nbclient import NotebookClient

ANALYTICS = Path(__file__).resolve().parent.parent


def test_notebook_runs_top_to_bottom(export_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """On the fictional export: every cell runs, and every question prints its number."""
    monkeypatch.setenv("ANALYTICS_DATA_DIR", str(export_dir))
    monkeypatch.setenv("MPLBACKEND", "Agg")
    notebook = nbformat.read(ANALYTICS / "analysis.ipynb", as_version=4)
    NotebookClient(
        notebook, timeout=300, kernel_name="python3", resources={"metadata": {"path": ANALYTICS}}
    ).execute()
    printed = "".join(
        "".join(output.get("text", ""))
        for cell in notebook.cells
        for output in cell.get("outputs", [])
    )
    assert printed.count("Number: ") == 5


def test_committed_notebook_shows_no_job_rows() -> None:
    """Committed outputs are aggregates: no job ids, titles or descriptions."""
    text = (ANALYTICS / "analysis.ipynb").read_text(encoding="utf-8")
    for forbidden in ("description_text", "description_html", "source_url", '"title"'):
        assert forbidden not in text
