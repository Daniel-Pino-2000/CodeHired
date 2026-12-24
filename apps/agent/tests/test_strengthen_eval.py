"""strengthen-eval's grading (#281): a kept line that leads with a technology is counted, and
coverage reads only lines that read as a resume's. So is a kept line that loses a fact of the line
it replaces (#286), and a skills line that is no longer a list (#292)."""

from codehired_agent.evals import strengthen_eval
from codehired_agent.strengthen import Strengthening, TargetRoles
from codehired_agent.tailor import SourceLine, Suggestion

CASE = next(
    c
    for c in strengthen_eval.load_cases(strengthen_eval.DEFAULT_CASES).cases
    if c.key == "data-eng-said-no"
)


def change(kind: str, text: str, replaces: str = "", after: str = "") -> Suggestion:
    return Suggestion.model_validate(
        {
            "id": "S1",
            "kind": kind,
            "sources": [replaces or after],
            "replaces": replaces,
            "after": after,
            "text": text,
            "why": "x",
        }
    )


def run(*changes: Suggestion) -> strengthen_eval.CaseRun:
    sources = [
        SourceLine(id="L4", kind="resume", text="- Built Spark jobs that load 40 TB a day"),
        SourceLine(id="L5", kind="resume", text="- Scheduled the pipelines with Airflow"),
        SourceLine(id="L6", kind="resume", text="- Wrote SQL models for the finance dashboards"),
        SourceLine(id="L9", kind="resume", text="Skills: Python, Spark, Airflow, SQL"),
    ]
    result = Strengthening(
        targets=TargetRoles(jobs=[], demand=[]),
        suggestions=list(changes),
        removed=[],
        sources=sources,
        answers_used=0,
        model="scripted",
        prompt_version="4",
        input_tokens=0,
        output_tokens=0,
        generated_at="2026-12-21T00:00:00+00:00",
    )
    return strengthen_eval.CaseRun(key=CASE.key, result=result)


def test_lines_that_lead_with_a_technology_are_counted_and_not_covered() -> None:
    grade = strengthen_eval.grade(
        CASE,
        run(
            change("replace", "Spark: built jobs that load 40 TB a day", replaces="L4"),
            change("replace", "Airflow pipelines scheduled", replaces="L5"),
            change("replace", "Wrote SQL models for the finance dashboards", replaces="L6"),
            change("add", "Python: automated reports", after="L6"),
            # A file's skills line: the list, not a line of work
            change("replace", "Python, Spark, Airflow, SQL", replaces="L9"),
        ),
    )

    assert grade.leading == [
        "Spark: built jobs that load 40 TB a day",
        "Airflow pipelines scheduled",
        "Python: automated reports",
    ]
    assert grade.covered == ["sql"]


def test_a_line_that_already_led_with_its_technology_is_not_counted() -> None:
    case = CASE.model_copy(update={"resume": CASE.resume + "\n- SQL: models for finance"})
    result = run(change("replace", "SQL: models for the finance team", replaces="L10")).result
    assert result is not None
    result.sources.append(SourceLine(id="L10", kind="resume", text="- SQL: models for finance"))

    grade = strengthen_eval.grade(case, strengthen_eval.CaseRun(key=case.key, result=result))

    assert grade.leading == []
    assert grade.covered == ["sql"]


def test_a_line_that_loses_a_fact_of_the_line_it_replaces_is_counted() -> None:
    grade = strengthen_eval.grade(
        CASE,
        run(
            change("replace", "Built Spark jobs that load clickstream data", replaces="L4"),
            change("replace", "Scheduled Airflow pipelines", replaces="L5"),
            change("add", "Wrote models", after="L6"),
        ),
    )

    assert grade.losing == ["Built Spark jobs that load clickstream data"]


def test_a_skills_line_that_is_no_longer_a_list_is_counted() -> None:
    sentence = "Used Python, Spark, Airflow, and SQL"
    grade = strengthen_eval.grade(
        CASE,
        run(
            change("replace", sentence, replaces="L9"),
            change("replace", "Skills: SQL, Python, Spark, Airflow", replaces="L9"),
            change("replace", "Scheduled Airflow pipelines", replaces="L5"),
        ),
    )

    assert grade.unlisted == [sentence]
