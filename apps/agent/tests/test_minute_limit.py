"""Every structured call within Groq's tokens a minute (#329): a long posting with a full resume,
the retry after a cut-off, and what the user reads when even the shortest prompt is too large.

The fake Groq answers 413 to a request whose prompt and answer limit pass 8,000 tokens together, as
the real one may."""

import json
from pathlib import Path
from typing import Any

import httpx
import pytest
import respx

from codehired_agent.fitcheck import FitCheckError, extract_requirements
from codehired_agent.hosted import GROQ_BASE_URL
from codehired_agent.models import Job, JobDetail, ReviewedResume
from codehired_agent.providers.base import ProviderTooLarge
from codehired_agent.providers.openai_compat import OpenAICompatProvider
from codehired_agent.providers.room import MINUTE_TOKENS, estimated_tokens
from codehired_agent.providers.scripted import ScriptedProvider, answer
from codehired_agent.resume_parse import ResumeParseError, parse_resume
from codehired_agent.strengthen import strengthen
from codehired_agent.structured import CUT_OFF_MESSAGE
from codehired_agent.tailor import RESUME_TOO_LARGE, TAILOR_SCHEMA, TailorError, tailor
from tests.conftest import job_detail_json, job_json
from tests.test_fit_check_endpoint import AgentFactory, make_agent
from tests.test_tailor_endpoint import CHECKED, LETTER, NO_SECOND, mock_api, post

__all__ = ["make_agent"]

FIXTURES = Path(__file__).parent / "fixtures"
POSTING = (FIXTURES / "long_posting.txt").read_text("utf-8")
RESUME: dict[str, Any] = json.loads((FIXTURES / "dense_resume.json").read_text("utf-8"))
REVIEWED = ReviewedResume.model_validate(RESUME)
JOB = JobDetail.model_validate(
    job_detail_json(
        title="Platform Engineer",
        company="Northquay",
        technologies=["python", "kafka", "postgresql"],
        description=POSTING,
    )
)
LINES = [
    item["text"]
    for part in (*RESUME["resume"]["experience"], *RESUME["resume"]["sections"])
    for item in part.get("bullets") or part.get("items")
]


def completion(content: str, finish_reason: str = "stop") -> httpx.Response:
    message = {"role": "assistant", "content": content}
    return httpx.Response(
        200,
        json={
            "choices": [{"index": 0, "message": message, "finish_reason": finish_reason}],
            "usage": {"prompt_tokens": 100, "completion_tokens": 100},
        },
    )


TAILORED = completion(
    json.dumps({"cover_letter": [{"text": "I am applying for the Platform Engineer role."}]})
)
CUT_OFF = completion("{}", "length")


class Groq:
    """Answers in turn, unless the request is too large for the minute."""

    def __init__(self, *answers: httpx.Response) -> None:
        self.bodies: list[dict[str, Any]] = []
        self._answers = list(answers)

    def __call__(self, request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        self.bodies.append(body)
        if self.asked(body) > MINUTE_TOKENS:
            return httpx.Response(413, json={"error": {"message": "Request too large"}})
        return self._answers.pop(0) if self._answers else completion('{"items": []}')

    @staticmethod
    def asked(body: dict[str, Any]) -> int:
        texts = [m["content"] for m in body["messages"]]
        texts.append(json.dumps(body["response_format"]["json_schema"]["schema"]))
        return sum(map(estimated_tokens, texts)) + body["max_completion_tokens"]

    @staticmethod
    def prompt(body: dict[str, Any]) -> str:
        return body["messages"][1]["content"]


def hosted(groq: Groq, router: respx.MockRouter) -> OpenAICompatProvider:
    router.post(f"{GROQ_BASE_URL}chat/completions").mock(side_effect=groq)
    return OpenAICompatProvider(GROQ_BASE_URL, "m")


@pytest.fixture
def router() -> Any:
    with respx.mock(assert_all_mocked=True, assert_all_called=False) as mocked:
        yield mocked


def longer_resume(times: int) -> ReviewedResume:
    """The full page's roles, `times` over, each line with its own id."""
    body = json.loads(json.dumps(RESUME))
    body["resume"]["experience"] = [
        {
            **role,
            "id": f"r{n}{role['id'][1:]}",
            "bullets": [{**b, "id": f"b{n}{b['id'][1:]:0>2}"} for b in role["bullets"]],
        }
        for n in range(1, times + 1)
        for role in RESUME["resume"]["experience"]
    ]
    return ReviewedResume.model_validate(body)


async def test_a_long_posting_with_a_full_resume_leaves_the_answer_room(
    router: respx.MockRouter,
) -> None:
    groq = Groq(TAILORED)
    await tailor(hosted(groq, router), JOB, "", reviewed=REVIEWED, token_budget=24_000)

    body = groq.bodies[0]
    prompt = groq.prompt(body)
    assert body["max_completion_tokens"] >= TAILOR_SCHEMA.needs - 100
    assert body["reasoning_effort"] == "low"
    # Every line of the resume, and what the posting asks for in its own words
    assert [line for line in LINES if line not in prompt] == []
    assert "- Strong hands-on skills in Python, and in at least one other language" in prompt
    assert "- Experience with event streaming systems such as Kafka" in prompt
    assert "401(k)" not in prompt
    assert "Only what the description says of the work" in prompt


async def test_a_short_posting_is_sent_whole(router: respx.MockRouter) -> None:
    groq = Groq(TAILORED)
    job = JOB.model_copy(update={"description": "About us\nBoats.\nBenefits\n401(k) match."})
    await tailor(hosted(groq, router), job, "", reviewed=REVIEWED, token_budget=24_000)
    assert "About us\nBoats.\nBenefits\n401(k) match." in groq.prompt(groq.bodies[0])


async def test_the_retry_after_a_cut_off_asks_for_less_and_still_fits(
    router: respx.MockRouter,
) -> None:
    groq = Groq(CUT_OFF, TAILORED)
    await tailor(hosted(groq, router), JOB, "", reviewed=REVIEWED, token_budget=24_000)

    first, retry = groq.bodies[:2]
    assert max(groq.asked(first), groq.asked(retry)) <= MINUTE_TOKENS
    assert len(groq.prompt(retry)) < len(groq.prompt(first))
    assert retry["max_completion_tokens"] > first["max_completion_tokens"]
    assert retry["messages"][-1]["content"] == f"{CUT_OFF_MESSAGE} {TAILOR_SCHEMA.shorter_answer}"
    assert [line for line in LINES if line not in groq.prompt(retry)] == []


async def test_the_retry_after_an_invalid_answer_still_fits(router: respx.MockRouter) -> None:
    groq = Groq(completion('{"cover_letter": "' + "Python and Kafka. " * 300 + '"}'), TAILORED)
    await tailor(hosted(groq, router), JOB, "", reviewed=REVIEWED, token_budget=24_000)

    retry = groq.bodies[1]
    assert groq.asked(retry) <= MINUTE_TOKENS
    assert retry["max_completion_tokens"] >= TAILOR_SCHEMA.needs - 100
    # The answer itself would take the room of the next one
    assert [m["role"] for m in retry["messages"]] == ["system", "user", "user"]
    assert "not valid" in retry["messages"][-1]["content"]


async def test_a_two_page_resume_still_fits(router: respx.MockRouter) -> None:
    groq = Groq(CUT_OFF, TAILORED)
    await tailor(hosted(groq, router), JOB, "", reviewed=longer_resume(2), token_budget=24_000)
    assert len(groq.bodies) >= 2
    assert all(groq.asked(body) <= MINUTE_TOKENS for body in groq.bodies)


async def test_a_resume_too_long_for_any_answer_is_said_plainly(router: respx.MockRouter) -> None:
    groq = Groq()
    with pytest.raises(TailorError) as failed:
        await tailor(hosted(groq, router), JOB, "", reviewed=longer_resume(7), token_budget=24_000)
    assert str(failed.value) == RESUME_TOO_LARGE
    # Nothing was sent, so no tokens or requests of the day were spent
    assert groq.bodies == []


async def test_strengthening_a_cut_off_answer_stays_within_the_minute(
    router: respx.MockRouter,
) -> None:
    groq = Groq(CUT_OFF, completion('{"suggestions": []}'))
    jobs = [Job.model_validate(job_json(technologies=["python", "kafka"]))]
    provider = hosted(groq, router)
    await strengthen(provider, jobs, "", reviewed=longer_resume(3), token_budget=24_000)

    first, retry = groq.bodies
    assert first["reasoning_effort"] == retry["reasoning_effort"] == "low"
    assert max(map(groq.asked, groq.bodies)) <= MINUTE_TOKENS
    assert "at most 4 changes" in retry["messages"][-1]["content"]


async def test_the_fit_check_and_the_resume_reading_stay_within_the_minute(
    router: respx.MockRouter,
) -> None:
    groq = Groq(
        CUT_OFF,
        completion('{"findings": [], "not_stated": []}'),
        CUT_OFF,
        completion('{"name": "Mara Quill"}'),
    )
    provider = hosted(groq, router)
    long = JOB.model_copy(update={"description": POSTING * 2})
    await extract_requirements(provider, long, token_budget=24_000)
    text = "\n".join(["Mara Quill", "EXPERIENCE", *(f"- {n} {x}" for n in (1, 2) for x in LINES)])
    await parse_resume(provider, text, uploaded_at="", token_budget=24_000)

    assert len(groq.bodies) == 4
    assert all(groq.asked(body) <= MINUTE_TOKENS for body in groq.bodies)


async def test_each_feature_says_what_was_too_long(router: respx.MockRouter) -> None:
    router.post(f"{GROQ_BASE_URL}chat/completions").respond(413, json={"error": {}})
    provider = OpenAICompatProvider(GROQ_BASE_URL, "m")
    jobs = [Job.model_validate(job_json(technologies=["python"]))]

    with pytest.raises(FitCheckError, match="This posting is too long"):
        await extract_requirements(provider, JOB, token_budget=24_000)
    with pytest.raises(ResumeParseError, match="Your resume is too long"):
        await parse_resume(provider, "Ana Smith", uploaded_at="", token_budget=24_000)
    with pytest.raises(TailorError, match="Your resume is too long"):
        await strengthen(provider, jobs, "", reviewed=REVIEWED, token_budget=24_000)


async def test_a_request_too_large_gives_the_messages_back(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    mock_api(api)

    class TooLargeOnce(ScriptedProvider):
        refused = False

        async def complete(self, *args: Any, **kwargs: Any) -> Any:
            if not self.refused:
                self.refused = True
                raise ProviderTooLarge
            return await super().complete(*args, **kwargs)

    provider = TooLargeOnce([answer(LETTER), NO_SECOND, answer(CHECKED)])
    agent = make_agent(provider, agent_chats_per_user_per_day=2)

    failed = await post(agent, "/agent/tailor")
    assert failed.status_code == 502
    assert failed.json()["detail"] == RESUME_TOO_LARGE
    # Both of the day's messages are still there
    assert (await post(agent, "/agent/tailor")).status_code == 200
