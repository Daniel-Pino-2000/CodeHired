"""tailor-eval's grading: the kept letter's length (#282)."""

from codehired_agent.evals.tailor_eval import (
    DEFAULT_CASES,
    CaseRun,
    RunHeader,
    grade,
    load_cases,
    metrics,
    render_summary,
)
from codehired_agent.tailor import LetterParagraph, Tailoring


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
