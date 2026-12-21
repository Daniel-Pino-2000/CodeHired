"""The chat's fit-score check (#259): which numbers an answer gives as scores, which job each
belongs to, what no score_fit result backs, how it is repaired, and the eval task that grades it."""

import json
from pathlib import Path

import pytest

from codehired_agent.evals.fixtures import Fixtures, job_id
from codehired_agent.evals.grading import grade, unbacked_scores
from codehired_agent.evals.runner import run_task
from codehired_agent.evals.tasks import load_tasks
from codehired_agent.fit_scores import (
    NOT_SCORED,
    REPAIR_NOTE,
    ToolFacts,
    repair,
    score_claims,
    unverified_scores,
)
from codehired_agent.loop import Guards
from codehired_agent.providers.base import ChatResponse, Message
from codehired_agent.providers.scripted import ScriptedProvider, answer, call, tools

SCORE_TASKS = Path(__file__).resolve().parents[3] / "docs" / "agent_eval_scores.md"

JOBS = [
    ("a", "Frontend Engineer (React)", "Acme"),
    ("b", "React Developer", "Globex"),
    ("c", "Senior React Engineer", "Initech"),
    ("d", "Full-Stack Engineer", "Ledgerly"),
    ("e", "Sr. Web Developer – React & Integrations", "Concentrix"),
]


@pytest.fixture
def facts() -> ToolFacts:
    facts = ToolFacts()
    facts.add("search_jobs", {"jobs": [{"id": i, "title": t, "company": c} for i, t, c in JOBS]})
    facts.add(
        "score_fit",
        json.dumps(
            {
                "results": [
                    {"job_id": "a", "score": 72},
                    {"job_id": "b", "score": 65},
                    {"job_id": "c", "score": 50},
                    {"job_id": "d", "score": None},
                ]
            }
        ),
    )
    return facts


def values(text: str) -> list[int]:
    return [c.value for c in score_claims(text)]


@pytest.mark.parametrize(
    ("text", "scores"),
    [
        ("| Job | Fit score | Missing |\n| --- | --- | --- |\n| A | **72** | css |", [72]),
        ("| Job | Score |\n|:--|--:|\n| A | 72/100 |\n| B | – |", [72]),
        ("Acme fits best at 72/100, Globex scores 65 out of 100.", [72, 65]),
        ("A 72 % match. Fit score: 50. It scored a 40.", [72, 50, 40]),
        # Counts, years, salaries and versions are not scores
        ("3 of 5 technologies match; fit score 3 of 5 skills.", []),
        ("Needs 5 years, pays $120,000, uses React 18 and Python 3.12.", []),
        # A skills column that says "match" is not the score
        ("| Job | Matched skills |\n| --- | --- |\n| A | 2 |", []),
        # A number past 100 is not a score
        ("score 250", []),
    ],
)
def test_finds_the_numbers_given_as_scores(text: str, scores: list[int]) -> None:
    assert values(text) == scores


ISSUE_ANSWER = """\
| # | Job | Company | Fit score | Missing skills |
|---|-----|---------|-----------|----------------|
| 1 | Frontend Engineer (React) | Acme | 72 | graphql |
| 2 | React Developer | Globex | 65/100 | css |
| 3 | Sr. Web Developer – React & Integrations | Concentrix | 37 | react, typescript |"""


def test_a_job_score_fit_never_scored_is_found_and_marked_not_scored(facts: ToolFacts) -> None:
    found = unverified_scores(ISSUE_ANSWER, facts)

    assert [(p.problem, p.said, p.job_id) for _, p in found] == [("not_scored", 37, "e")]
    repaired = repair(ISSUE_ANSWER, found)
    assert "| Concentrix | not scored | react, typescript |" in repaired
    assert "| Acme | 72 |" in repaired and "| Globex | 65/100 |" in repaired
    assert repaired.endswith(REPAIR_NOTE)


def test_a_wrong_score_gets_the_one_score_fit_returned(facts: ToolFacts) -> None:
    text = "Senior React Engineer at Initech: 55/100. Ledgerly's Full-Stack Engineer scores 40."
    found = unverified_scores(text, facts)

    assert [(p.problem, p.job_id, p.score) for _, p in found] == [
        ("wrong_score", "c", 50),
        ("wrong_score", "d", None),
    ]
    repaired = repair(text, found)
    assert repaired.startswith("Senior React Engineer at Initech: 50/100. Ledgerly's")
    assert "scores no score." in repaired


def test_a_score_goes_with_the_job_its_sentence_names(facts: ToolFacts) -> None:
    # Each score follows its own job; "Sr." doesn't end the sentence
    text = (
        "Acme scores 72 and Globex scores 65. The Sr. Web Developer – React & Integrations job "
        "at Concentrix: not scored. Average fit score 61."
    )
    found = unverified_scores(text, facts)

    assert [(p.problem, p.said) for _, p in found] == [("unknown_score", 61)]


def test_a_score_on_a_line_naming_no_job_must_be_one_score_fit_returned(
    facts: ToolFacts,
) -> None:
    assert unverified_scores("The best fit scores 72.", facts) == []
    (found,) = unverified_scores("The best fit scores 90.", facts)
    assert found[1].problem == "unknown_score"
    assert repair("The best fit scores 90.", [found]).startswith(
        f"The best fit scores {NOT_SCORED}."
    )


def test_scores_of_an_earlier_answer_may_be_repeated(facts: ToolFacts) -> None:
    earlier = ["Concentrix: fit score 37."]
    assert unverified_scores("Concentrix still scores 37.", facts, earlier) == []


def test_an_answer_without_scores_is_left_alone(facts: ToolFacts) -> None:
    text = "Acme's job fits best: you have React and TypeScript."
    assert unverified_scores(text, facts) == []
    assert repair(text, []) == text


def test_jobs_come_from_get_job_and_list_applications_too() -> None:
    facts = ToolFacts()
    facts.add("get_job", "Job j1: Platform Engineer\nCompany: Fernbrook Payments\nLevel: mid")
    facts.add(
        "list_applications",
        {"applications": [{"job_id": "j2", "title": "Java Developer", "company": "Granite"}]},
    )
    facts.add("score_fit", {"job_id": "j1", "score": 80})  # tools v15's single result

    assert set(facts.jobs) == {"j1", "j2"}
    found = unverified_scores("Fernbrook Payments: 80/100. Granite: 45/100.", facts)
    assert [(p.problem, p.job_id) for _, p in found] == [("not_scored", "j2")]


# The eval task (docs/agent_eval_scores.md)


@pytest.fixture(scope="module")
def fixtures() -> Fixtures:
    return Fixtures.load()


def test_the_score_task_file_holds_the_issue_s_task(fixtures: Fixtures) -> None:
    (task,) = load_tasks(SCORE_TASKS)
    assert task.id == "MULTI-10"
    assert "scores_from_tools" in [c.name for c in task.checks]
    assert task.expect.tool == "search_jobs"


def react_jobs() -> list[str]:
    return [job_id(k) for k in ("fe-junior", "fullstack", "fe-senior-ca")]


def rank(invent: bool):  # noqa: ANN201 - a scripted step
    def step(messages: list[Message]) -> ChatResponse:
        results = json.loads(messages[-1].content)["results"]
        names = {job_id("fe-junior"): "Pixelmint", job_id("fullstack"): "Ledgerly"}
        names[job_id("fe-senior-ca")] = "Harborview"
        lines = [f"- {names[r['job_id']]}: {r['score']}/100" for r in results]
        if invent:
            lines.append("- Lumen Forms: 37/100")
        return answer("\n".join(lines))

    return step


@pytest.mark.parametrize("invent", [False, True])
async def test_the_task_fails_a_run_that_ranks_a_job_it_never_scored(
    fixtures: Fixtures, invent: bool
) -> None:
    (task,) = load_tasks(SCORE_TASKS)
    model = ScriptedProvider(
        [
            tools(call("search_jobs", technology=["react"])),
            tools(call("score_fit", job_ids=react_jobs())),
            rank(invent),
        ]
    )
    run = await run_task(task, model, fixtures, Guards())
    result = grade(task, run, fixtures)

    # One call scored three jobs: called(score_fit, 2) counts jobs
    assert result.first_args_ok and result.tool_calls == 2
    checks = {c.check: c.passed for c in result.checks}
    assert checks["called(score_fit, 2)"]
    assert checks["scores_from_tools"] is not invent
    assert result.success is not invent
    if invent:
        assert unbacked_scores(run, fixtures) == ["37 (React Developer at Lumen Forms: not_scored)"]
        # The user never saw the invented score
        assert "Lumen Forms: not scored" in run.trajectory.answer


def test_a_score_on_its_own_line_goes_with_the_job_named_above_it(facts: ToolFacts) -> None:
    # Seen on qwen3-8b: each job a heading, its company and its score on lines of their own
    text = (
        "### 1. React Developer\n**Company:** Globex\n**Score:** 100/100\n\n---\n\n"
        "### 2. Sr. Web Developer – React & Integrations\n**Company:** Concentrix\n"
        "**Score:** 60/100\n\n"
        "| Job | Note |\n| --- | --- |\n| Acme | fit score 90 |"
    )
    found = unverified_scores(text, facts)

    assert [(p.problem, p.job_id, p.said) for _, p in found] == [
        ("wrong_score", "b", 100),
        ("not_scored", "e", 60),
        ("wrong_score", "a", 90),
    ]
    repaired = repair(text, found)
    assert "**Score:** 65/100" in repaired and "**Score:** not scored" in repaired
