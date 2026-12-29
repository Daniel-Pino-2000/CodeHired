"""The sample demo (#230): the saved results the web app shows, and the script that makes them."""

import json
from datetime import UTC, datetime
from typing import Any

import pytest

from codehired_agent.evals import sample_demo
from codehired_agent.evals.sample_demo import (
    DEFAULT_INPUT,
    DEFAULT_OUT,
    CountingProvider,
    SampleInput,
    rejudge,
    with_tailoring,
)
from codehired_agent.evals.tailor_eval import DEFAULT_CASES, load_cases
from codehired_agent.providers.base import ChatResponse, ProviderRateLimited
from codehired_agent.providers.scripted import ScriptedProvider, answer
from codehired_agent.tailor import Tailoring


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


def test_the_saved_fit_check_and_questions_are_what_the_code_decides_now() -> None:
    # #265: a fix to the comparison (#241, #242) must reach the demo: `sample-demo --rejudge`
    sample = saved()
    inputs = SampleInput.model_validate_json(DEFAULT_INPUT.read_text(encoding="utf-8"))
    checked_at = datetime.fromisoformat(sample["fitCheck"]["checked_at"])
    assert rejudge(sample, inputs, checked_at) == sample


def test_the_saved_demo_has_no_onsite_week_or_missing_terraform_as_a_strength() -> None:
    findings = {f["requirement"]: f for f in saved()["fitCheck"]["findings"]}
    # The profile wants remote or hybrid work: five days on site rules it out (#241)
    onsite = findings["5 days a week onsite"]
    assert (onsite["candidate"], onsite["deal_breaker"]) == ("gap", True)
    # "CI/CD" is no choice of alternatives, and the profile has AWS but not Terraform (#242): the
    # two are listed one by one, each with the whole line as its quote (#301)
    assert findings["AWS"]["quote"] == findings["Terraform"]["quote"]
    assert findings["AWS"]["candidate"] == "meets"
    assert findings["Terraform"]["candidate"] == "gap"
    assert saved()["fitCheck"]["verdict"] == "not_a_fit"


def test_rejudging_changes_only_what_code_decides() -> None:
    sample = saved()
    inputs = SampleInput.model_validate_json(DEFAULT_INPUT.read_text(encoding="utf-8"))
    stale = json.loads(json.dumps(sample))
    stale["fitCheck"]["findings"][0]["candidate"] = "meets"
    stale["fitCheck"]["verdict"] = "stretch"

    out = rejudge(stale, inputs, datetime(2026, 12, 20, tzinfo=UTC))
    assert out["fitCheck"]["findings"] == sample["fitCheck"]["findings"]
    assert out["fitCheck"]["verdict"] == sample["fitCheck"]["verdict"]
    assert out["fitCheck"]["checked_at"] == "2026-12-20T00:00:00+00:00"
    for key in ("resume", "tailoring", "generatedAt", "modelRequests", "tokens", "job"):
        assert out[key] == sample[key]
    model_read = ("requirement", "quote", "required", "category")
    assert [{k: f[k] for k in model_read} for f in out["fitCheck"]["findings"]] == [
        {k: f[k] for k in model_read} for f in stale["fitCheck"]["findings"]
    ]


def test_tailoring_again_changes_only_the_tailoring_and_what_it_took() -> None:
    sample = saved()
    old = Tailoring.model_validate(sample["tailoring"])
    new = old.model_copy(update={"input_tokens": old.input_tokens + 100, "removed": []})

    out = with_tailoring(sample, new, 2, datetime(2026, 12, 29, tzinfo=UTC))

    assert out["tokens"] == sample["tokens"] + 100
    assert out["modelRequests"] == sample["modelRequests"]
    assert out["generatedAt"] == "2026-12-29T00:00:00+00:00"
    assert out["tailoring"]["removed"] == []
    for key in ("resume", "fitCheck", "questions", "job", "profile"):
        assert out[key] == sample[key]
