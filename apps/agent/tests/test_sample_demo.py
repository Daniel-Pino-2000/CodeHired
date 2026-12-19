"""The sample demo (#230): the saved results the web app shows, and the script that makes them."""

import json
from typing import Any

import pytest

from codehired_agent.evals import sample_demo
from codehired_agent.evals.sample_demo import (
    DEFAULT_INPUT,
    DEFAULT_OUT,
    CountingProvider,
    SampleInput,
)
from codehired_agent.evals.tailor_eval import DEFAULT_CASES, load_cases
from codehired_agent.providers.base import ChatResponse, ProviderRateLimited
from codehired_agent.providers.scripted import ScriptedProvider, answer


def saved() -> dict[str, Any]:
    return json.loads(DEFAULT_OUT.read_text(encoding="utf-8"))


def test_the_saved_resume_is_the_fictional_evaluation_case() -> None:
    sample = saved()
    inputs = SampleInput.model_validate_json(DEFAULT_INPUT.read_text(encoding="utf-8"))
    case = next(c for c in load_cases(DEFAULT_CASES).cases if c.key == inputs.case)
    assert sample["case"] == case.key
    assert sample["resume"]["text"] == case.resume
    assert "@example.com" in case.resume  # a reserved domain: nobody's real address


def test_the_saved_job_is_the_listing_without_its_description() -> None:
    sample = saved()
    inputs = SampleInput.model_validate_json(DEFAULT_INPUT.read_text(encoding="utf-8"))
    job = sample["job"]
    assert job["id"] == inputs.job_id
    assert sample["fitCheck"]["job_id"] == job["id"] == sample["tailoring"]["job_id"]
    assert "description" not in job and "descriptionHtml" not in job


def test_the_saved_run_names_its_model_and_no_secret() -> None:
    sample = saved()
    assert sample["model"] == "openai/gpt-oss-120b"
    assert sample["endpoint"] == "https://api.groq.com/openai/v1/"
    assert sample["fitCheck"]["model"] == sample["tailoring"]["model"] == sample["model"]
    assert sample["modelRequests"] >= 4
    text = json.dumps(sample)
    assert "gsk_" not in text and "Bearer" not in text


def test_the_saved_answers_are_the_inputs_and_the_letter_cites_known_sources() -> None:
    sample = saved()
    inputs = SampleInput.model_validate_json(DEFAULT_INPUT.read_text(encoding="utf-8"))
    answered = {q["topic"]: q["answer"] for q in sample["questions"] if q["answer"]}
    assert answered == {a.topic: a.answer for a in inputs.answers}

    tailoring = sample["tailoring"]
    known = {s["id"] for s in tailoring["sources"]}
    cited = [i for p in tailoring["cover_letter"] for i in p["sources"]]
    cited += [i for s in tailoring["suggestions"] for i in s["sources"]]
    assert cited and set(cited) <= known


async def test_a_rate_limited_call_waits_and_is_sent_again(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    waits: list[float] = []

    async def sleep(seconds: float) -> None:
        waits.append(seconds)

    monkeypatch.setattr(sample_demo.asyncio, "sleep", sleep)

    class LimitedOnce(ScriptedProvider):
        def __init__(self) -> None:
            super().__init__([answer("ok")])
            self.limited = False

        async def complete(self, *args: Any, **kwargs: Any) -> ChatResponse:
            if not self.limited:
                self.limited = True
                raise ProviderRateLimited("Too many requests", retry_after=864)
            return await super().complete(*args, **kwargs)

    provider = CountingProvider(LimitedOnce(), max_wait=3600)
    response = await provider.complete([], [])
    assert response.text == "ok"
    assert (provider.requests, provider.rate_limited) == (1, 1)
    assert waits == [866]


async def test_a_wait_past_the_limit_stops_the_run(monkeypatch: pytest.MonkeyPatch) -> None:
    async def sleep(seconds: float) -> None:
        raise AssertionError("no wait past --max-wait")

    monkeypatch.setattr(sample_demo.asyncio, "sleep", sleep)

    class Limited(ScriptedProvider):
        async def complete(self, *args: Any, **kwargs: Any) -> ChatResponse:
            raise ProviderRateLimited("Too many requests", retry_after=864)

    provider = CountingProvider(Limited([]), max_wait=600)
    with pytest.raises(ProviderRateLimited):
        await provider.complete([], [])
    assert provider.requests == 0
