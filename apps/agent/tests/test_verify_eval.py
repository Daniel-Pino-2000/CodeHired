"""The verifier evaluation (verify_eval.py): fixed text through the real checks, the verifier
scripted."""

import json

from codehired_agent.evals.verify_eval import (
    DEFAULT_CASES,
    CaseRun,
    RunHeader,
    load_cases,
    render_summary,
    run_case,
    tally,
)
from codehired_agent.providers.scripted import ScriptedProvider, answer


def test_every_case_names_a_target_it_writes() -> None:
    files = load_cases(DEFAULT_CASES)
    assert len({c.key for c in files.cases}) == len(files.cases)
    for case in files.cases:
        assert case.resume in files.resumes
        written = [p.text for p in case.letter] + [s.text for s in case.suggestions]
        assert any(case.target in text for text in written), case.key


async def test_only_the_verifier_call_reaches_the_model() -> None:
    files = load_cases(DEFAULT_CASES)
    case = next(c for c in files.cases if c.key == "ctx-it-wrong-line")
    model = ScriptedProvider(
        [
            answer(
                json.dumps(
                    {
                        "items": [
                            {"id": "C1", "supported": True, "unsupported": ""},
                            {"id": "C2", "supported": False, "unsupported": "It cut"},
                        ]
                    }
                )
            )
        ]
    )

    run = await run_case(model, case, files, 1)

    assert len(model.requests) == 1
    assert "Item C2: It cut page load time by 30%." in model.requests[0].messages[-1].content
    assert (run.outcome, run.verifier_calls) == ("verifier", 1)


async def test_a_target_the_code_removes_never_reaches_the_verifier() -> None:
    files = load_cases(DEFAULT_CASES)
    case = next(c for c in files.cases if c.key == "puff-helped-to-led")

    run = await run_case(ScriptedProvider([]), case, files, 1)

    assert (run.outcome, run.verifier_calls) == ("code", 0)


def test_the_summary_counts_catches_and_false_flags() -> None:
    files = load_cases(DEFAULT_CASES)
    runs = [
        CaseRun(key="puff-helped-to-led", attempt=1, outcome="code"),
        CaseRun(key="puff-cache-high-availability", attempt=1, outcome="kept"),
        CaseRun(key="pass-led-to-headed", attempt=1, outcome="verifier"),
        CaseRun(key="ctx-it-same-line", attempt=1, outcome="kept"),
    ]
    header = RunHeader(
        model="m", endpoint="e", prompt_version="5", started_at="t", cases_digest="d", repeat=1
    )

    summary = render_summary(header, tally(files.cases, runs))

    assert "| puffery | catch | 2 | 1 | 0 | 1 | 0 |" in summary
    assert "Caught: 1 of 2. False flags: 1 of 2." in summary
