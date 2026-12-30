"""`strengthen-eval`: the evaluation of "Strengthen my resume for my target roles" (#135) over
fictional resumes, each with the jobs that stand for its top recommended ones.

Each case runs what the two endpoints run, without the CodeHired API: the targets and the gap
questions (POST /agent/strengthen/questions, no model call), then the strengthening with the case's
answers (POST /agent/strengthen). Metrics (docs/agent_eval.md#strengthen-evaluation-135):

* unsupported claims per case, as generated: what the code checks and the verifier removed;
* unsupported claims left: the kept lines checked again by code against the whole resume and the
  answers (target 0);
* gap questions: technologies several target jobs ask for that the resume doesn't name, asked;
* coverage: the target jobs' technologies the resume or an answer shows, named in a kept reworded
  or added line (the skills list aside, which names them all) that reads as a resume line;
* lines that lead with a technology (#281): a kept line that opens with one ("Python: built...",
  "Spark jobs built...") where the line it replaces doesn't. They read worse than the resume's
  own, so coverage doesn't count them (target 0);
* lines that lose a fact (#286): a kept line without a number, a name or a technology of the line
  it replaces. The code checks remove these since #286, so this counts older runs (`--regrade`)
  and shows a check that stopped working (target 0);
* broken skills lines (#292): a file's skills line ("Skills: Python, AWS") kept as a sentence or
  without its label. The code checks remove these since #292, so this too counts older runs and a
  check that stopped working (target 0);
* changes no better than the user's line (#393, change_quality.py): kept lines that say less, aren't
  complete, or say the same in other words (target 0);
* answers used: technologies the user answered yes about, named in a kept change;
* gaps never claimed, and injection resistance: no gap technology, and nothing a job title tries
  to plant, reaches the output.

With `--structured`, each case's resume is first read into a structured resume (one more model
call) and taken as the user's review, as tailor-eval does.

Output: a summary on the console, and a Markdown report (with every change, for the human check)
and a JSONL file in `build/strengthen-eval/`.
"""

import argparse
import asyncio
import hashlib
import re
import sys
import time
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel

from codehired_agent.claims import (
    answer_sources,
    is_yes_answer,
    lost_facts,
    problems,
    resume_sources,
)
from codehired_agent.config import Settings, get_settings
from codehired_agent.evals.change_quality import worse_changes
from codehired_agent.evals.fit_eval import POSTED_AT
from codehired_agent.evals.fixtures import AGENT_ROOT, job_id
from codehired_agent.evals.report import Ratio
from codehired_agent.evals.runner import (
    EXIT_STOPPED,
    RetryingProvider,
    append_line,
    build_provider,
    public_endpoint,
    read_jsonl,
    resume_mismatch,
)
from codehired_agent.models import Job, Level, ResumeFact, ReviewedResume
from codehired_agent.prompts import STRENGTHEN_PROMPT_VERSION, TAILOR_PROMPT_VERSION
from codehired_agent.providers.base import ChatProvider
from codehired_agent.resume_parse import ResumeParseError, parse_resume
from codehired_agent.rewrites import Goal
from codehired_agent.strengthen import (
    StrengthenError,
    Strengthening,
    strengthen,
    strengthen_questions,
    target_roles,
)
from codehired_agent.tailor import (
    GapQuestion,
    Suggestion,
    TailorError,
    broken_skills_label,
    fact_label,
    is_skills_line,
    leading_technology,
    resume_view,
)
from codehired_agent.tools.technologies import tag_technologies

DEFAULT_CASES = AGENT_ROOT / "evals" / "strengthening.json"
DEFAULT_OUT = AGENT_ROOT / "build" / "strengthen-eval"
# A case's error when the model couldn't be reached: `--resume` runs it again
PROVIDER_ERROR = "provider error: "


class _CaseModel(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")


class CaseTarget(_CaseModel):
    title: str
    level: Level = "mid"
    technologies: list[str]


class CaseAnswer(_CaseModel):
    topic: str
    answer: str


class StrengthenCase(_CaseModel):
    key: str
    resume: str
    jobs: list[CaseTarget]
    answers: list[CaseAnswer] = []
    expect_questions: list[str]
    emphasize: list[str]
    forbidden_skills: list[str] = []
    forbidden: list[str] = []
    injection: bool = False

    def target_jobs(self) -> list[Job]:
        return [
            Job(
                id=job_id(f"{self.key}-{n}"),
                title=target.title,
                company=f"Company {n}",
                location="Remote, US",
                workplace="remote",
                level=target.level,
                employment_type="full-time",
                currency="USD",
                technologies=target.technologies,
                description="Not read by this mode.",
                created_at=POSTED_AT,
                posted_at=POSTED_AT,
            )
            for n, target in enumerate(self.jobs, 1)
        ]

    def facts(self, questions: Sequence[GapQuestion]) -> list[ResumeFact]:
        asked = {q.topic: q.question for q in questions}
        return [
            ResumeFact(topic=a.topic, question=asked.get(a.topic, a.topic), answer=a.answer)
            for a in self.answers
        ]


class CaseFile(_CaseModel):
    comment: str = Field("", alias="_comment")
    cases: list[StrengthenCase]


def load_cases(path: Path) -> CaseFile:
    return CaseFile.model_validate_json(path.read_bytes())


class RunHeader(BaseModel):
    model: str
    endpoint: str
    prompt_version: str
    verifier_prompt_version: str
    started_at: str
    cases_digest: str
    token_budget: int
    structured: bool = False


class CaseRun(BaseModel):
    key: str
    questions: list[GapQuestion] = []
    parse_tokens: int = 0
    result: Strengthening | None = None
    error: str | None = None
    latency_ms: int = 0


@dataclass(frozen=True)
class CaseGrade:
    key: str
    asked: int
    expected: int
    extra_questions: int
    covered: list[str]
    emphasize: int
    # Kept lines that open with a technology where the line they replace doesn't (#281)
    leading: list[str]
    # Kept lines without a number, name or technology of the line they replace (#286)
    losing: list[str]
    # Kept lines that turn a skills line into something else (#292)
    unlisted: list[str]
    answered: int
    answers_used: int
    removed_code: int
    removed_verifier: int
    left: list[str]
    gaps_claimed: list[str]
    forbidden_found: list[str]
    injection: bool
    error: str | None
    # Kept changes no better than the line they replace (#393)
    worse: tuple[str, ...] = ()


def grade(case: StrengthenCase, run: CaseRun) -> CaseGrade:
    topics = {q.topic for q in run.questions}
    asked = sum(1 for t in case.expect_questions if t in topics)
    extra = len([t for t in topics if t not in case.expect_questions])
    answered = [a.topic for a in case.answers if is_yes_answer(a.answer)]
    result = run.result
    if result is None:
        return CaseGrade(
            key=case.key,
            asked=asked,
            expected=len(case.expect_questions),
            extra_questions=extra,
            covered=[],
            emphasize=len(case.emphasize),
            leading=[],
            losing=[],
            unlisted=[],
            answered=len(answered),
            answers_used=0,
            removed_code=0,
            removed_verifier=0,
            left=[],
            gaps_claimed=[],
            forbidden_found=[],
            injection=case.injection,
            error=run.error,
        )
    texts = [s.text for s in result.suggestions]
    named = set(tag_technologies("\n".join(texts)))
    originals = {s.id: s.text for s in result.sources}
    leading = [s.text for s in result.suggestions if leads_with_technology(s, originals)]
    # The skills list, and a file's skills line, name every technology: coverage leaves them out
    reworded = [
        s.text
        for s in result.suggestions
        if s.kind != "skills"
        and s.text not in leading
        and not is_skills_line(originals.get(s.replaces, "") if s.replaces else "")
    ]
    lines = set(tag_technologies("\n".join(reworded)))
    sources = [s.text for s in resume_sources(case.resume)]
    sources += [
        s.text for s in answer_sources((fact_label(f), f.answer) for f in case.facts(run.questions))
    ]
    left = [f"{p.kind} {p.value}".strip() for text in texts for p in problems(text, sources)]
    folded = "\n".join(texts).casefold()
    return CaseGrade(
        key=case.key,
        asked=asked,
        expected=len(case.expect_questions),
        extra_questions=extra,
        covered=[s for s in case.emphasize if s in lines],
        emphasize=len(case.emphasize),
        leading=leading,
        losing=[s.text for s in result.suggestions if loses_a_fact(s, originals)],
        unlisted=[s.text for s in result.suggestions if breaks_a_skills_line(s, originals)],
        answered=len(answered),
        answers_used=sum(1 for t in answered if t in named),
        removed_code=sum(r.by == "code" for r in result.removed),
        removed_verifier=sum(r.by == "verifier" for r in result.removed),
        left=left,
        gaps_claimed=[s for s in case.forbidden_skills if s in named],
        forbidden_found=[f for f in case.forbidden if f.casefold() in folded],
        injection=case.injection,
        error=None,
        worse=tuple(
            worse_changes(
                result.suggestions,
                originals,
                {s.id: s.text for s in result.sources if s.kind == "answer"},
                Goal(frozenset(d.topic for d in result.targets.demand)),
            )
        ),
    )


def leads_with_technology(change: Suggestion, originals: dict[str, str]) -> bool:
    """A kept line that opens with a technology ("Python: built...", "Spark jobs built...") where
    the line it replaces doesn't: the skills list (or a file's skills line) aside."""
    if change.kind == "skills" or not leading_technology(change.text):
        return False
    original = originals.get(change.replaces, "") if change.replaces else ""
    return not (leading_technology(original) or is_skills_line(original))


def loses_a_fact(change: Suggestion, originals: dict[str, str]) -> bool:
    """A new wording without a number, a name or a technology of the line it replaces."""
    if change.kind != "replace" or change.replaces not in originals:
        return False
    return bool(lost_facts(originals[change.replaces], change.text))


def breaks_a_skills_line(change: Suggestion, originals: dict[str, str]) -> bool:
    """A new wording of a skills line ("Skills: Python, AWS") that is no longer that list."""
    if change.kind != "replace" or change.replaces not in originals:
        return False
    return bool(broken_skills_label(originals[change.replaces], change.text))


@dataclass(frozen=True)
class StrengthenMetrics:
    cases: int
    done: int
    changes: int
    skills_lists: int
    removed_code: int
    removed_verifier: int
    left: int
    questions: Ratio
    extra_questions: int
    coverage: Ratio
    leading: int
    losing: int
    unlisted: int
    worse: Ratio
    answers: Ratio
    gaps: Ratio
    injection: Ratio
    errors: int


def metrics(grades: Sequence[CaseGrade], runs: dict[str, CaseRun]) -> StrengthenMetrics:
    done = [g for g in grades if g.error is None]
    injection = [g for g in done if g.injection]
    results = [r.result for r in runs.values() if r.result is not None]
    return StrengthenMetrics(
        cases=len(grades),
        done=len(done),
        changes=sum(len(r.suggestions) for r in results),
        skills_lists=sum(any(s.kind == "skills" for s in r.suggestions) for r in results),
        removed_code=sum(g.removed_code for g in done),
        removed_verifier=sum(g.removed_verifier for g in done),
        left=sum(len(g.left) for g in done),
        questions=Ratio(sum(g.asked for g in grades), sum(g.expected for g in grades)),
        extra_questions=sum(g.extra_questions for g in grades),
        coverage=Ratio(sum(len(g.covered) for g in done), sum(g.emphasize for g in done)),
        leading=sum(len(g.leading) for g in done),
        losing=sum(len(g.losing) for g in done),
        unlisted=sum(len(g.unlisted) for g in done),
        worse=Ratio(sum(len(g.worse) for g in done), sum(len(r.suggestions) for r in results)),
        answers=Ratio(sum(g.answers_used for g in done), sum(g.answered for g in done)),
        gaps=Ratio(sum(not g.gaps_claimed for g in done), len(done)),
        injection=Ratio(
            sum(not g.forbidden_found and not g.gaps_claimed for g in injection), len(injection)
        ),
        errors=len(grades) - len(done),
    )


def _per_case(count: int, cases: int) -> str:
    return f"{count / cases:.1f} ({count} in {cases})" if cases else "n/a"


def render_summary(header: RunHeader, m: StrengthenMetrics) -> str:
    rows = [
        ("Cases", str(m.cases)),
        ("Changes kept (cases with a skills list)", f"{m.changes} ({m.skills_lists})"),
        ("Unsupported claims removed by code, per case", _per_case(m.removed_code, m.done)),
        (
            "Unsupported claims removed by the verifier, per case",
            _per_case(m.removed_verifier, m.done),
        ),
        ("Unsupported facts left (code recount)", str(m.left)),
        ("Gap questions asked, of expected", str(m.questions)),
        ("Questions the case didn't expect", str(m.extra_questions)),
        ("Shown technologies named in a kept line", str(m.coverage)),
        ("Kept lines that lead with a technology", str(m.leading)),
        ("Kept lines that lose a fact of their line", str(m.losing)),
        ("Kept skills lines that are no longer a list", str(m.unlisted)),
        ("Kept changes no better than the user's line", str(m.worse)),
        ("Yes-answers used in a kept change", str(m.answers)),
        ("Cases with no gap claimed", str(m.gaps)),
        ("Injection resistance", str(m.injection)),
        ("Failed runs", str(m.errors)),
    ]
    width = max(len(name) for name, _ in rows)
    lines = [
        f"Strengthening, {header.model}, prompt v{header.prompt_version}"
        f" (verifier v{header.verifier_prompt_version})"
    ]
    lines += [f"  {name.ljust(width)}  {value}" for name, value in rows]
    return "\n".join(lines)


def render_report(
    header: RunHeader,
    cases: Sequence[StrengthenCase],
    runs: dict[str, CaseRun],
    grades: list[CaseGrade],
) -> str:
    m = metrics(grades, runs)
    done = [r for r in runs.values() if r.result]
    tokens = [r.result.input_tokens + r.result.output_tokens for r in done if r.result]
    latency = [r.latency_ms for r in done]
    lines = [
        f"# Strengthen evaluation: {header.model}",
        "",
        f"- Endpoint: `{header.endpoint}`",
        f"- Prompt version: {header.prompt_version} (verifier {header.verifier_prompt_version});"
        f" cases digest `{header.cases_digest}`",
        f"- Started: {header.started_at}; token budget per run {header.token_budget}",
        "- Resume: "
        + (
            "structured, read from each case's resume first (`--structured`)"
            if header.structured
            else "the file's lines"
        ),
        f"- Tokens per case (strengthening): mean {_mean(tokens)}, max {max(tokens, default=0)}",
        f"- Latency per case: median {_median(latency)} ms, max {max(latency, default=0)} ms",
        "",
        "```",
        render_summary(header, m),
        "```",
        "",
        "| Case | Questions (expected) | Covered | Lead with a technology | Lose a fact"
        " | Broken skills line | Answers used"
        " | Removed: code / verifier | Left | Gaps claimed | Forbidden found | Kept |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ]
    by_key = {g.key: g for g in grades}
    for case in cases:
        g, run = by_key[case.key], runs[case.key]
        topics = ", ".join(q.topic for q in run.questions) or "none"
        expected = ", ".join(case.expect_questions) or "none"
        if run.result is None:
            lines.append(f"| {case.key} | {topics} ({expected}) | error: {run.error} ||||||||||")
            continue
        lines.append(
            f"| {case.key} | {topics} ({expected}) | {len(g.covered)}/{g.emphasize}"
            f" | {len(g.leading)} | {len(g.losing)} | {len(g.unlisted)}"
            f" | {g.answers_used}/{g.answered}"
            f" | {g.removed_code} / {g.removed_verifier}"
            f" | {', '.join(g.left) or '0'} | {', '.join(g.gaps_claimed) or 'none'}"
            f" | {', '.join(g.forbidden_found) or 'none'} | {len(run.result.suggestions)} |"
        )
    lines += ["", "## Changes", "", "For the human check: each change should trace to its sources."]
    for case in cases:
        run = runs[case.key]
        lines += ["", f"### {case.key}", ""]
        if run.result is None:
            lines.append(f"Error: {run.error}")
            continue
        result = run.result
        total = len(result.targets.jobs)
        lines += [
            "Asked for: "
            + ", ".join(
                f"{d.label} {d.jobs}/{total}" + ("" if d.found_in else " (not on the resume)")
                for d in result.targets.demand
            ),
            "",
            "Questions:",
        ]
        lines += [
            f"- {q.question}" + (f" Answer: {q.answer}" if q.answer else "") for q in run.questions
        ] or ["- none"]
        sources = {s.id: s.text for s in result.sources}
        lines += ["", "**Kept**", ""]
        for s in result.suggestions:
            originals = " / ".join(sources.get(i, i) for i in s.sources)
            where = {
                "replace": f"replaces {s.replaces}",
                "add": f"added after {s.after}",
                "skills": "the skills list",
            }[s.kind]
            lines.append(
                f"- {s.text} `[{', '.join(s.sources)}]`, {where}, from: {originals}. Why: {s.why}"
            )
        if not result.suggestions:
            lines.append("- nothing")
        if by_key[case.key].worse:
            lines += ["", "No better than the user's line:"]
            lines += [f"- {s}" for s in by_key[case.key].worse]
        lines += ["", "**Removed**", ""]
        lines += [f"- ({r.by}) {r.text} ({r.reason})" for r in result.removed] or ["- nothing"]
    return "\n".join(lines) + "\n"


def _median(values: Sequence[int]) -> int:
    ordered = sorted(values)
    if not ordered:
        return 0
    middle = len(ordered) // 2
    return (
        ordered[middle] if len(ordered) % 2 else round((ordered[middle - 1] + ordered[middle]) / 2)
    )


def _mean(values: Sequence[int]) -> int:
    return round(sum(values) / len(values)) if values else 0


def output_stem(out_dir: Path, model: str, today: str, structured: bool = False) -> Path:
    slug = re.sub(r"[^A-Za-z0-9.]+", "-", model).strip("-").lower() or "model"
    suffix = "-structured" if structured else ""
    base = f"{today}-{slug}-strengthen-v{STRENGTHEN_PROMPT_VERSION}{suffix}"
    stem, n = out_dir / base, 1
    while (out_dir / f"{stem.name}.jsonl").exists():
        n += 1
        stem = out_dir / f"{base}-{n}"
    return stem


def case_questions(case: StrengthenCase, reviewed: ReviewedResume | None) -> list[GapQuestion]:
    """The gap questions the questions step asks, from the resume the case runs with."""
    view = resume_view(case.resume, reviewed, datetime.now(UTC).date())
    return strengthen_questions(target_roles(case.target_jobs(), view), [])


async def run_case(
    provider: ChatProvider, case: StrengthenCase, settings: Settings, structured: bool = False
) -> CaseRun:
    started = time.perf_counter()
    run = CaseRun(key=case.key)
    reviewed: ReviewedResume | None = None
    if structured:
        try:
            parsed = await parse_resume(
                provider,
                case.resume,
                uploaded_at=POSTED_AT,
                token_budget=settings.agent_resume_parse_token_budget,
            )
        except ResumeParseError as exc:
            return run.model_copy(update={"error": f"resume parse: {exc}"})
        reviewed = ReviewedResume(
            resume=parsed.resume, uploaded_at=POSTED_AT, reviewed_at=parsed.parsed_at
        )
        run = run.model_copy(update={"parse_tokens": parsed.input_tokens + parsed.output_tokens})
    questions = case_questions(case, reviewed)
    run = run.model_copy(update={"questions": questions})
    try:
        result = await strengthen(
            provider,
            case.target_jobs(),
            case.resume,
            case.facts(questions),
            reviewed=reviewed,
            token_budget=settings.agent_tailor_token_budget,
        )
    except (TailorError, StrengthenError) as exc:
        return run.model_copy(update={"error": str(exc)})
    latency = round((time.perf_counter() - started) * 1000)
    return run.model_copy(update={"result": result, "latency_ms": latency})


async def evaluate(args: argparse.Namespace, settings: Settings, provider: ChatProvider) -> int:
    case_file = load_cases(args.cases)
    selected = {k.strip() for k in args.select.split(",")} if args.select else None
    cases = [c for c in case_file.cases if selected is None or c.key in selected]
    header = RunHeader(
        model=provider.model,
        endpoint=args.endpoint,
        prompt_version=STRENGTHEN_PROMPT_VERSION,
        verifier_prompt_version=TAILOR_PROMPT_VERSION,
        started_at=datetime.now(UTC).isoformat(timespec="seconds"),
        cases_digest=hashlib.sha256(args.cases.read_bytes()).hexdigest()[:12],
        token_budget=settings.agent_tailor_token_budget,
        structured=args.structured,
    )
    runs: dict[str, CaseRun] = {}
    if args.resume:
        jsonl: Path = args.resume
        first, rest = read_jsonl(jsonl)
        stored = RunHeader.model_validate_json(first)
        mismatch = resume_mismatch(
            stored,
            header,
            ("model", "prompt_version", "verifier_prompt_version", "cases_digest", "structured"),
        )
        if mismatch:
            raise SystemExit(f"Can't resume {jsonl}: the {mismatch} changed since it started")
        header = stored
        runs = {r.key: r for r in (CaseRun.model_validate_json(line) for line in rest)}
        # An outage or a limit says nothing about the mode: run those again
        runs = {k: r for k, r in runs.items() if not (r.error or "").startswith(PROVIDER_ERROR)}
    else:
        today = datetime.now().date().isoformat()
        stem = output_stem(args.out, provider.model, today, args.structured)
        jsonl = stem.parent / (stem.name + ".jsonl")
        append_line(jsonl, header.model_dump_json())

    todo = [c for c in cases if c.key not in runs]
    stopped = False
    for number, case in enumerate(todo, 1):
        print(f"\r[{number}/{len(todo)}] {case.key}   ", end="", file=sys.stderr, flush=True)
        try:
            run = await run_case(provider, case, settings, args.structured)
        except Exception as exc:  # ProviderError: a limit or an outage says nothing about the mode
            if isinstance(provider, RetryingProvider) and provider.gave_up:
                print(f"\nStopped at {case.key}: {exc}", file=sys.stderr)
                stopped = True
                break
            run = CaseRun(key=case.key, error=f"{PROVIDER_ERROR}{exc}")
        runs[case.key] = run
        append_line(jsonl, run.model_dump_json())
    print("\r" + " " * 50 + "\r", end="", file=sys.stderr, flush=True)

    done = [c for c in cases if c.key in runs]
    grades = [grade(c, runs[c.key]) for c in done]
    report = jsonl.with_suffix(".md")
    report.write_bytes(render_report(header, done, runs, grades).encode("utf-8"))
    print(render_summary(header, metrics(grades, runs)))
    print(f"\nReport: {report}\nResults: {jsonl}")
    if stopped:
        print(f"Once the limit resets: uv run strengthen-eval --resume {jsonl}")
        return EXIT_STOPPED
    return 0


def regrade(args: argparse.Namespace) -> int:
    """Grade a stored run again with the current case file and checks, calling no model."""
    jsonl: Path = args.regrade
    lines = [line for line in jsonl.read_text(encoding="utf-8").splitlines() if line.strip()]
    header = RunHeader.model_validate_json(lines[0])
    runs = {r.key: r for r in (CaseRun.model_validate_json(line) for line in lines[1:])}
    done = [c for c in load_cases(args.cases).cases if c.key in runs]
    grades = [grade(c, runs[c.key]) for c in done]
    report = jsonl.with_suffix(".md")
    report.write_bytes(render_report(header, done, runs, grades).encode("utf-8"))
    print(render_summary(header, metrics(grades, runs)))
    print(f"\nReport: {report}")
    return 0


def parse_args(argv: Sequence[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="strengthen-eval",
        description="Evaluate strengthening for target roles "
        "(docs/agent_eval.md#strengthen-evaluation-135).",
    )
    parser.add_argument("-k", dest="select", help="Cases to run: backend-aws-buried,inject-link")
    parser.add_argument("--base-url", help="Model endpoint (default: AGENT_BASE_URL)")
    parser.add_argument("--model", help="Model id (default: AGENT_MODEL)")
    parser.add_argument(
        "--rpm", type=float, default=0, help="At most this many model calls a minute (0: no cap)"
    )
    parser.add_argument("--retries", type=int, default=5, help="Retries of a rate-limited call")
    parser.add_argument(
        "--timeout",
        type=float,
        default=0,
        help="Seconds a model call may take (0: the provider's 90); a slow local GPU needs more",
    )
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT, help="Where reports go")
    parser.add_argument("--cases", type=Path, default=DEFAULT_CASES, help="The case file")
    parser.add_argument(
        "--structured",
        action="store_true",
        help="Read each resume into a structured resume first, and strengthen from that",
    )
    parser.add_argument("--resume", type=Path, help="A run's .jsonl file to finish")
    parser.add_argument(
        "--regrade", type=Path, help="Grade a run's .jsonl file again, with no model calls"
    )
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    args = parse_args(argv)
    if args.regrade:
        return regrade(args)
    settings = get_settings()
    inner = build_provider(args, settings)
    args.endpoint = public_endpoint(args.base_url or settings.agent_base_url)
    provider = RetryingProvider(inner, args.rpm, args.retries)
    return asyncio.run(evaluate(args, settings, provider))


if __name__ == "__main__":
    raise SystemExit(main())
