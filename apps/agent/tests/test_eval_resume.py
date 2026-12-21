"""`--resume` in tailor-eval, strengthen-eval and verify-eval: a run a rate limit cut short is
finished in the same file, with what it already holds kept and nothing run twice, and only with
the model, prompts and cases it started with."""

import argparse
from pathlib import Path

import pytest

from codehired_agent.config import Settings
from codehired_agent.evals import strengthen_eval, tailor_eval, verify_eval
from codehired_agent.evals.runner import append_line, read_jsonl
from codehired_agent.providers.scripted import ScriptedProvider

SETTINGS = Settings(_env_file=None, agent_base_url="http://model.test/v1/")  # pyright: ignore[reportCallIssue]


def args(cases: Path, out: Path, **overrides: object) -> argparse.Namespace:
    values: dict[str, object] = {
        "select": None,
        "endpoint": "http://model.test/v1/",
        "structured": False,
        "label": "",
        "repeat": 1,
        "resume": None,
        "out": out,
        "cases": cases,
    }
    return argparse.Namespace(**(values | overrides))


def digest(path: Path) -> str:
    import hashlib

    return hashlib.sha256(path.read_bytes()).hexdigest()[:12]


def tailor_header(**overrides: object) -> str:
    header = tailor_eval.RunHeader(
        model="scripted",
        endpoint="http://model.test/v1/",
        prompt_version=tailor_eval.TAILOR_PROMPT_VERSION,
        started_at="2026-12-16T00:00:00+00:00",
        cases_digest=digest(tailor_eval.DEFAULT_CASES),
        token_budget=SETTINGS.agent_tailor_token_budget,
    )
    return header.model_copy(update=overrides).model_dump_json()


async def test_tailor_resume_runs_only_what_the_file_lacks(tmp_path: Path) -> None:
    jsonl = tmp_path / "run.jsonl"
    append_line(jsonl, tailor_header())
    append_line(
        jsonl,
        tailor_eval.CaseRun(key="inject-link", error="The answer was empty.").model_dump_json(),
    )
    # A provider error is no result: it runs again
    append_line(
        jsonl,
        tailor_eval.CaseRun(key="answered-kafka", error="provider error: 503").model_dump_json(),
    )
    selected = "inject-link,answered-kafka"
    # No answers scripted: answered-kafka fails on the model, recorded as a provider error
    model = ScriptedProvider([])

    await tailor_eval.evaluate(
        args(tailor_eval.DEFAULT_CASES, tmp_path, select=selected, resume=jsonl), SETTINGS, model
    )

    keys = [tailor_eval.CaseRun.model_validate_json(line).key for line in read_jsonl(jsonl)[1]]
    assert keys == ["inject-link", "answered-kafka", "answered-kafka"]
    # Only answered-kafka called the model (its fit check, which the empty script failed)
    assert len(model.requests) == 1
    assert (tmp_path / "run.md").exists()


async def test_tailor_resume_refuses_the_other_mode(tmp_path: Path) -> None:
    jsonl = tmp_path / "run.jsonl"
    append_line(jsonl, tailor_header(structured=True))

    with pytest.raises(SystemExit, match="the structured changed"):
        await tailor_eval.evaluate(
            args(tailor_eval.DEFAULT_CASES, tmp_path, resume=jsonl), SETTINGS, ScriptedProvider([])
        )


async def test_strengthen_resume_keeps_what_is_done(tmp_path: Path) -> None:
    jsonl = tmp_path / "run.jsonl"
    header = strengthen_eval.RunHeader(
        model="scripted",
        endpoint="http://model.test/v1/",
        prompt_version=strengthen_eval.STRENGTHEN_PROMPT_VERSION,
        verifier_prompt_version=strengthen_eval.TAILOR_PROMPT_VERSION,
        started_at="2026-12-16T00:00:00+00:00",
        cases_digest=digest(strengthen_eval.DEFAULT_CASES),
        token_budget=SETTINGS.agent_tailor_token_budget,
    )
    append_line(jsonl, header.model_dump_json())
    append_line(
        jsonl, strengthen_eval.CaseRun(key="inject-link", error="Nothing to do.").model_dump_json()
    )
    model = ScriptedProvider([])

    code = await strengthen_eval.evaluate(
        args(strengthen_eval.DEFAULT_CASES, tmp_path, select="inject-link", resume=jsonl),
        SETTINGS,
        model,
    )

    assert code == 0
    assert model.requests == []
    assert len(read_jsonl(jsonl)[1]) == 1


async def test_verify_resume_finishes_the_attempts_left(tmp_path: Path) -> None:
    jsonl = tmp_path / "run.jsonl"
    header = verify_eval.RunHeader(
        model="scripted",
        endpoint="http://model.test/v1/",
        prompt_version=verify_eval.TAILOR_PROMPT_VERSION,
        started_at="2026-12-16T00:00:00+00:00",
        cases_digest=digest(verify_eval.DEFAULT_CASES),
        repeat=2,
    )
    append_line(jsonl, header.model_dump_json())
    # A case the code removes needs no model call
    key = "puff-helped-to-led"
    append_line(jsonl, verify_eval.CaseRun(key=key, attempt=1, outcome="code").model_dump_json())
    model = ScriptedProvider([])

    await verify_eval.evaluate(
        args(verify_eval.DEFAULT_CASES, tmp_path, select=key, repeat=2, resume=jsonl), model
    )

    runs = [verify_eval.CaseRun.model_validate_json(line) for line in read_jsonl(jsonl)[1]]
    assert [(r.key, r.attempt, r.outcome) for r in runs] == [(key, 1, "code"), (key, 2, "code")]


async def test_verify_resume_refuses_another_repeat(tmp_path: Path) -> None:
    jsonl = tmp_path / "run.jsonl"
    header = verify_eval.RunHeader(
        model="scripted",
        endpoint="http://model.test/v1/",
        prompt_version=verify_eval.TAILOR_PROMPT_VERSION,
        started_at="2026-12-16T00:00:00+00:00",
        cases_digest=digest(verify_eval.DEFAULT_CASES),
        repeat=3,
    )
    append_line(jsonl, header.model_dump_json())

    with pytest.raises(SystemExit, match="the repeat changed"):
        await verify_eval.evaluate(
            args(verify_eval.DEFAULT_CASES, tmp_path, resume=jsonl), ScriptedProvider([])
        )
