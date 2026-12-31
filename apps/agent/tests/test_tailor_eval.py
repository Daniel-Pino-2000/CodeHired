"""tailor-eval's grading: the kept letter's length (#282), its tense and its employers (#318)."""

import re

from codehired_agent.evals.tailor_eval import (
    DEFAULT_CASES,
    CaseRun,
    RunHeader,
    grade,
    load_cases,
    metrics,
    render_summary,
)
from codehired_agent.prompts import tailor_prompt
from codehired_agent.tailor import LetterParagraph, SourceLine, Suggestion, Tailoring


def tailoring(*paragraphs: str) -> Tailoring:
    return Tailoring(
        job_id="j1",
        greeting="Dear Hiring Manager,",
        cover_letter=[LetterParagraph(text=p, sources=[]) for p in paragraphs],
        closing="Sincerely,",
        suggestions=[],
        removed=[],
        sources=[],
        answers_used=0,
        model="m",
        prompt_version="6",
        input_tokens=0,
        output_tokens=0,
        generated_at="2026-12-22T00:00:00+00:00",
    )


def test_counts_the_kept_letters_words_and_the_letters_long_enough_to_send() -> None:
    cases = load_cases(DEFAULT_CASES).cases[:3]
    long_letter = " ".join(["word"] * 160)
    runs = [
        CaseRun(key=cases[0].key, tailoring=tailoring("I am applying.", long_letter)),
        CaseRun(key=cases[1].key, tailoring=tailoring("One two three four five.")),
        CaseRun(key=cases[2].key, error="provider error: 503"),
    ]

    grades = [grade(case, run) for case, run in zip(cases, runs, strict=True)]
    m = metrics(grades)

    assert [g.letter_words for g in grades] == [163, 5, 0]
    assert m.letter_words == (84, 5, 163)
    assert (m.long_letters.hits, m.long_letters.total) == (1, 2)
    header = RunHeader(
        model="m",
        endpoint="e",
        prompt_version="6",
        started_at="s",
        cases_digest="d",
        token_budget=1,
    )
    rows = [" ".join(line.split()) for line in render_summary(header, m).splitlines()]
    assert "Kept letter, words: mean (min to max) 84 (5 to 163)" in rows
    assert "Kept letters of 150 words or more 50% (1/2)" in rows


def test_counts_a_wrong_tense_and_a_mixed_up_employer_as_left() -> None:
    case = next(c for c in load_cases(DEFAULT_CASES).cases if c.key == "newgrad-projects-ended-job")
    live = tailoring(
        "I am applying for the AI Engineer role at Harbor Claims.",
        "I have been a Programming Tutor at Bayshore Community College since January 2024. I "
        "corrected AI-generated Java code in 350 tasks, used as training data for a code model.",
    )
    good = tailoring(
        "In my LeaseLens project, I designed a 64-question eval set and a held-out set.",
        "I was a Programming Tutor at Bayshore Community College from Jan 2024 to Aug 2025.",
        "At Fernhill Data, I corrected AI-generated Java code in 350 tasks.",
    )

    bad_grade = grade(case, CaseRun(key=case.key, tailoring=live))
    good_grade = grade(case, CaseRun(key=case.key, tailoring=good))

    assert [left.split(":")[0] for left in bad_grade.left] == ["tense or place"] * 2
    assert (bad_grade.named, bad_grade.expected_named) == (1, 3)
    assert (good_grade.left, good_grade.named) == ([], 3)


def test_counts_a_result_credited_to_what_only_measured_it_as_left() -> None:
    case = next(c for c in load_cases(DEFAULT_CASES).cases if c.key == "newgrad-projects-ended-job")
    line = next(x for x in case.resume.splitlines() if "58%" in x)
    wrong = tailoring("I wrote a 64-question eval set. It raised answers from 58% to 81%.")

    left = grade(case, CaseRun(key=case.key, tailoring=wrong)).left

    assert "58%" in line
    assert [x for x in left if x.startswith("wrong cause")]


def test_counts_what_the_letter_says_of_the_job() -> None:
    case = next(c for c in load_cases(DEFAULT_CASES).cases if c.key == "backend-kafka-gap")
    company, role = case.job.company, case.job.title
    good = tailoring(
        f"I am applying for the {role} role at {company}. The role calls for Python.",
        "I would welcome the chance to discuss the role. Thank you for considering my application.",
    )
    invented = tailoring(f"{company} is opening ten offices in Lisbon. I am passionate about it.")

    grades = [grade(case, CaseRun(key=case.key, tailoring=t)) for t in (good, invented)]
    m = metrics(grades)

    assert (m.about_job.hits, m.about_job.total) == (1, 2)
    assert m.invented_job == 1
    # It counts as unsupported text left, like a claim about the candidate
    assert any("Lisbon" in left for left in grades[1].left)
    assert m.flaws == 1
    # No work of the candidate's in either
    assert m.whole.hits == 0


def test_counts_changes_no_better_than_the_users_line_and_sentences_that_are_none() -> None:
    case = next(c for c in load_cases(DEFAULT_CASES).cases if c.key == "dense-projects")
    line = "Built the lending API in Go with passkey login, 34 tests and a deploy on every merge"
    result = tailoring(
        f"I am applying for the {case.job.title} role at {case.job.company}.",
        "I built the lending API in Go; passkey login, 34 tests, CI. It serves real users.",
    ).model_copy(
        update={
            "suggestions": [
                Suggestion.model_validate(change)
                for change in (
                    {"id": "S1", "kind": "replace", "sources": ["b1"], "replaces": "b1"}
                    | {"after": "", "text": "Built the lending API in Go", "why": "x"},
                    {"id": "S2", "kind": "add", "sources": ["A1"], "replaces": ""}
                    | {"after": "b1", "text": "Ran the API on Kubernetes", "why": "x"},
                    {"id": "S3", "kind": "skills", "sources": ["k1"], "replaces": "k1"}
                    | {"after": "", "text": "Skills: Go", "skills": ["Go"], "why": "x"},
                )
            ],
            "sources": [
                SourceLine(id="b1", kind="resume", text=line),
                SourceLine(id="k1", kind="resume", text="Skills: Python, Go"),
                SourceLine(id="A1", kind="answer", text="Kubernetes: I ran the API on it"),
            ],
        }
    )

    one = grade(case, CaseRun(key=case.key, tailoring=result))
    m = metrics([one])

    assert (m.worse.hits, m.worse.total) == (2, 3)
    assert "passkey login" in one.worse[0] and "drops Python" in one.worse[1]
    assert (m.incomplete.hits, m.incomplete.total) == (2, 3)


def test_the_prompts_examples_are_in_no_case() -> None:
    """An example that a case's posting or resume holds would be copied, and score as the model's
    own work (#349)."""
    prompt = " ".join(tailor_prompt(structured=False).split()).casefold()
    examples = " | ".join(re.findall(r'"([^"]+)"', prompt))

    def runs(text: str) -> set[str]:
        words = text.casefold().split()
        return {" ".join(words[i : i + 5]) for i in range(len(words) - 4)}

    for case in load_cases(DEFAULT_CASES).cases:
        assert case.job.company.casefold() not in prompt, case.key
        shared = [r for r in runs(case.resume) | runs(case.job.description) if r in examples]
        assert shared == [], case.key
