"""Work authorization rules (#358), against the cases the API's port is tested with too
(apps/api/test/work-authorization.test.ts)."""

import json
from pathlib import Path
from typing import Any

import pytest

from codehired_agent.work_authorization import (
    STATUSES,
    judge_work_authorization,
    read_work_authorization,
)

VECTORS: dict[str, Any] = json.loads(
    (
        Path(__file__).resolve().parents[3]
        / "packages"
        / "shared"
        / "work-authorization-vectors.json"
    ).read_text(encoding="utf-8")
)


@pytest.mark.parametrize(
    "case", VECTORS["cases"], ids=lambda c: c["text"] + (f" / {c['quote']}" if "quote" in c else "")
)
def test_work_authorization_vector(case: dict[str, Any]) -> None:
    reading = read_work_authorization(case["text"], case.get("quote", case["text"]))
    fits = [reading[status] for status in STATUSES] if reading else None
    assert (VECTORS["order"], fits) == (list(STATUSES), case["fits"])


def test_no_answer_is_never_a_guess() -> None:
    for text in ("US citizens only", "No visa sponsorship", "Visa sponsorship available"):
        assert judge_work_authorization(text, text, None) == ("unknown", True)
    # An answer wouldn't help here
    assert judge_work_authorization("Background check", "Background check", None) == (
        "unknown",
        False,
    )
