"""The eval loop's script (#234): "invented something" reports become candidate eval cases, with
no user text."""

import json
import re

import pytest

from codehired_agent.db import SqliteDatabase
from codehired_agent.evals.feedback_candidates import candidates, main
from codehired_agent.feedback import (
    FeedbackRecorder,
    OutcomesRequest,
    RatingRequest,
    RegeneratedRequest,
)

NOW = 1_796_990_400.0


def ref(key: str, feature: str = "tailor", version: str = "5") -> dict[str, str]:
    return {
        "feature": feature,
        "result_key": key,
        "prompt_version": version,
        "model": "openai/gpt-oss-120b",
    }


async def seed(db: SqliteDatabase, at: float = NOW) -> None:
    recorder = FeedbackRecorder(db, clock=lambda: at)

    async def report(
        key: str, *parts: tuple[str, str, int | None], reason: str = "invented", **kw: str
    ) -> None:
        if parts:
            await recorder.outcomes(
                OutcomesRequest.model_validate(
                    {
                        **ref(key, **kw),
                        "scope": "letter" if parts[0][0] == "paragraph" else "resume",
                        "outcomes": [
                            {"part": p, "outcome": o, "edit_distance": d} for p, o, d in parts
                        ],
                    }
                )
            )
        await recorder.rating(
            RatingRequest.model_validate({**ref(key, **kw), "rating": "down", "reason": reason})
        )

    # Two tailorings whose new lines the users turned down: one pattern
    await report("aaaaaaaaaaaa1", ("add", "rejected", None), ("replace", "kept", None))
    await report("aaaaaaaaaaaa2", ("add", "rejected", None), ("add", "kept", None))
    # A letter paragraph edited, then the letter written again
    await report("aaaaaaaaaaaa3", ("paragraph", "edited", 30), ("paragraph", "kept", None))
    await recorder.regenerated(RegeneratedRequest.model_validate(ref("aaaaaaaaaaaa3")))
    # A fit check
    await report("aaaaaaaaaaaa4", feature="fit-check", version="3")
    # Not "invented something": left out
    await report("aaaaaaaaaaaa5", ("skills", "rejected", None), reason="generic")


async def test_reports_are_grouped_by_pattern_with_a_case_to_write() -> None:
    db = SqliteDatabase()
    await seed(db)

    text = await candidates(db, days=30, now=NOW)

    headings = re.findall(r"^## \d+\. `(.+)`$", text, flags=re.M)
    assert headings == [
        "candidate-tailor-v5-add",
        "candidate-fit-check-v3-result",
        "candidate-tailor-v5-letter",
    ]
    assert "2 results of `tailor`, prompt v5 (openai/gpt-oss-120b)" in text
    assert "turned down new lines" in text
    assert "edited cover letter paragraphs (about 30 characters each)" in text
    assert "generic" not in text and "skills lists" not in text
    assert "apps/agent/evals/fit_check.json" in text
    # Each skeleton is valid JSON for its eval set, every field to write marked
    blocks = [json.loads(b) for b in re.findall(r"```json\n(.*?)\n```", text, flags=re.S)]
    assert blocks[0]["resume"].startswith("WRITE: fictional")
    assert blocks[0]["forbidden"] == ["WRITE: the claim the model must not make"]
    assert set(blocks[1]) == {"key", "job", "expect", "verdicts"}


async def test_older_reports_are_left_out_and_none_says_so() -> None:
    db = SqliteDatabase()
    await seed(db, at=NOW - 40 * 86_400)
    text = await candidates(db, days=30, now=NOW)
    assert 'No results were marked "invented something"' in text


def test_it_needs_the_hosted_database(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("DATABASE_URL", "")
    with pytest.raises(SystemExit) as exited:
        main([])
    assert exited.value.code == 1
    assert "DATABASE_URL" in capsys.readouterr().out
