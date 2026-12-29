"""`digest-eval`: the daily digest (#134) over fixture days, with a real model reading the postings.

Each fixture day (`evals/digest_days.json`) holds the jobs CodeHired first saw around one digest's
window: postings from the fit check's evaluation set (`evals/fit_check.json`, with their allowed
verdicts) and jobs that must stay out (no shared skill, first seen outside the window, too many for
the shortlist). For each day the eval does what the digest does, for the fit check's candidate:

1. **Select and rank** the new jobs that use a skill of the candidate's, best fit score first, and
   keep the best 10 (`apps/api/src/digest/build.ts` `shortlist`, mirrored here);
2. **Read** each shortlisted posting once with the model, through the fit check's own extraction
   (`extract_requirements`: the prompt, schema and quote check `digest-read` uses);
3. **Assemble** the sections in code: worth applying to (up to 3), looks good but (up to 3, with the
   quoted requirement), not checked yet (`build.ts` `assemble`, mirrored here, with the fit
   check's `compare`, which the API's port is tested against in `fit-check-vectors.json`).

Grading:

* **Selection:** the shortlist holds exactly the day's expected jobs;
* **Ranking:** in the expected order;
* **Never worth applying when ruled out:** no job whose case allows only stretch or not a fit lands
  in "worth applying" (the target is none);
* **Good jobs kept:** jobs whose case allows only strong or possible fits end with one (not
  ruled out by something the model misread);
* **Ruled out with a quote:** jobs with a good score that the posting rules out land in "looks
  good, but", with a quote found in the posting.

The mirrors keep the eval in Python, next to the model; `apps/api/test/digest-eval.test.ts` runs
the API's own selection, ranking and assembly over the same days with a recorded run's readings
(`--save-readings`), and checks they give the sections this eval recorded.

Output: a summary on the console, and a Markdown report and a JSONL file in `build/digest-eval/`.
"""

import argparse
import asyncio
import json
import sys
import time
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from functools import cmp_to_key
from pathlib import Path

from pydantic import BaseModel, Field

from codehired_agent.config import Settings, get_settings
from codehired_agent.evals.fit_eval import (
    DEFAULT_CASES,
    CaseFile,
    CaseJob,
    FitCase,
    _CaseModel,  # pyright: ignore[reportPrivateUsage]
    digest_cases,
    load_cases,
    output_stem,
)
from codehired_agent.evals.fixtures import AGENT_ROOT
from codehired_agent.evals.report import Ratio
from codehired_agent.evals.runner import (
    EXIT_STOPPED,
    RetryingProvider,
    append_line,
    build_provider,
    public_endpoint,
)
from codehired_agent.fitcheck import (
    WORKPLACE_MISMATCH_CAP,
    FitCheckError,
    JobRequirements,
    Requirement,
    Verdict,
    compare,
    description_text,
    extract_requirements,
    normalize_for_quotes,
    quote_in,
    rank,
    score_verdict,
)
from codehired_agent.models import JobDetail
from codehired_agent.prompts import FIT_CHECK_PROMPT_VERSION
from codehired_agent.providers.base import ChatProvider
from codehired_agent.tools.fit import Candidate, FitResult, score
from codehired_agent.tools.text import html_to_text

DEFAULT_DAYS = AGENT_ROOT / "evals" / "digest_days.json"
DEFAULT_OUT = AGENT_ROOT / "build" / "digest-eval"

# apps/api/src/digest/build.ts
SHORTLIST_SIZE = 10
MAX_WORTH_APPLYING = 3
MAX_RULED_OUT = 3
MAX_NOT_CHECKED = 3
GOOD: frozenset[Verdict] = frozenset({"strong", "possible"})


class DayJob(_CaseModel):
    first_seen: str
    # One of the fit check's cases, by key...
    case: str | None = None
    # ...or a job of the day's own
    key: str | None = None
    job: CaseJob | None = None


class Day(_CaseModel):
    key: str
    since: str
    until: str
    jobs: list[DayJob]
    # By hand, in rank order
    shortlist: list[str]


class DayFile(_CaseModel):
    comment: str = Field("", alias="_comment")
    days: list[Day]


@dataclass(frozen=True)
class EvalJob:
    key: str
    detail: JobDetail
    first_seen: str
    # The case's allowed verdicts for the shared candidate; None: a job of the day's own, or a case
    # that changes the candidate (its verdicts are about another one)
    allowed: list[Verdict] | None


def load_days(path: Path) -> DayFile:
    return DayFile.model_validate_json(path.read_bytes())


def day_jobs(day: Day, cases: dict[str, FitCase]) -> list[EvalJob]:
    jobs: list[EvalJob] = []
    for item in day.jobs:
        if item.case is not None:
            case = cases[item.case]
            job, key = case.job, case.key
            allowed = case.verdicts if case.candidate.model_dump(exclude_none=True) == {} else None
        elif item.key is not None and item.job is not None:
            job, key, allowed = item.job, item.key, None
        else:
            raise ValueError(f"{day.key}: each job needs a case, or a key and a job")
        detail = JobDetail(
            # The key, as the API's test uses it: ties in rank are broken by id
            id=key,
            title=job.title,
            company=job.company,
            location=job.location,
            workplace=job.workplace,
            level=job.level,
            employment_type=job.employment_type,
            salary_min=job.salary_min,
            salary_max=job.salary_max,
            currency="USD",
            technologies=job.technologies,
            description=html_to_text(job.description),
            description_html=job.description,
            created_at=item.first_seen,
            posted_at=item.first_seen,
        )
        jobs.append(EvalJob(key=key, detail=detail, first_seen=item.first_seen, allowed=allowed))
    return jobs


def _by_fit(a: tuple[EvalJob, FitResult], b: tuple[EvalJob, FitResult]) -> int:
    """RecommendationModel's order: best score first; then the newest; then by id."""
    score_a = a[1].score if a[1].score is not None else -1
    score_b = b[1].score if b[1].score is not None else -1
    if score_a != score_b:
        return score_b - score_a
    if a[0].first_seen != b[0].first_seen:
        return -1 if a[0].first_seen > b[0].first_seen else 1
    return -1 if a[0].key < b[0].key else (1 if a[0].key > b[0].key else 0)


def shortlist(
    day: Day, jobs: Sequence[EvalJob], candidate: Candidate
) -> list[tuple[EvalJob, FitResult]]:
    """The jobs first seen in (since, until] that use one of the candidate's skills, best first."""
    skills = set(candidate.skills)
    new = [
        job
        for job in jobs
        if day.since < job.first_seen <= day.until
        and skills & {t.lower() for t in job.detail.technologies}
    ]
    ranked = sorted(((job, score(job.detail, candidate)) for job in new), key=cmp_to_key(_by_fit))
    return ranked[:SHORTLIST_SIZE]


class Placed(BaseModel):
    key: str
    score: int | None
    # None while the posting is unread
    verdict: Verdict | None
    # The quote of the requirement that ruled the job out, in "looks good, but"
    ruled_out_by: str | None = None


class Sections(BaseModel):
    worth_applying: list[Placed] = []
    ruled_out: list[Placed] = []
    not_checked: list[Placed] = []
    # Every read job's final verdict, before the sections' caps
    verdicts: dict[str, Verdict] = {}


def _capped_by(
    check_score: int | None,
    verdict: Verdict,
    gaps: Sequence[tuple[Requirement, bool]],
    mismatch: bool,
) -> str | None:
    """The quote of the requirement that set the final verdict, as `decide` in the API's port
    returns it (`cappedBy`); None when no requirement lowered it."""
    current = score_verdict(check_score)
    if mismatch and rank(current) > rank(WORKPLACE_MISMATCH_CAP):
        current = WORKPLACE_MISMATCH_CAP
    capped: str | None = None
    for requirement, deal_breaker in gaps:
        cap: Verdict | None = None
        if deal_breaker:
            cap = "not_a_fit"
        elif requirement.category == "required_skill":
            cap = "stretch"
        if cap is not None and rank(cap) < rank(current):
            current = cap
            capped = requirement.quote
    assert current == verdict, "the mirror of decide() drifted from compare()"
    return capped


def assemble(
    ranked: Sequence[tuple[EvalJob, FitResult]],
    readings: dict[str, JobRequirements],
    candidate: Candidate,
) -> Sections:
    sections = Sections()
    for job, fit in ranked:
        reading = readings.get(job.key)
        if reading is None:
            if score_verdict(fit.score) in GOOD:
                sections.not_checked.append(Placed(key=job.key, score=fit.score, verdict=None))
            continue
        check = compare(job.detail, candidate, reading, checked_at=datetime.now(UTC))
        sections.verdicts[job.key] = check.verdict
        gaps = [
            (
                Requirement(
                    category=f.category,
                    requirement=f.requirement,
                    quote=f.quote,
                    required=f.required,
                ),
                f.deal_breaker,
            )
            for f in check.findings
            if f.candidate == "gap" and f.required
        ]
        capped = _capped_by(check.score, check.verdict, gaps, check.workplace_match == "mismatch")
        placed = Placed(key=job.key, score=check.score, verdict=check.verdict, ruled_out_by=capped)
        if check.verdict in GOOD:
            sections.worth_applying.append(placed)
        elif score_verdict(check.score) in GOOD and capped is not None:
            sections.ruled_out.append(placed)
    sections.worth_applying = sections.worth_applying[:MAX_WORTH_APPLYING]
    sections.ruled_out = sections.ruled_out[:MAX_RULED_OUT]
    sections.not_checked = sections.not_checked[:MAX_NOT_CHECKED]
    return sections


@dataclass
class DayGrade:
    key: str
    selection_ok: bool
    ranking_ok: bool
    shortlist: list[str]
    # Jobs whose case allows no good verdict, found in "worth applying"
    wrongly_worth: list[str]
    # Jobs whose case allows only good verdicts: kept with one, out of all of them that were read
    good_kept: list[str] = field(default_factory=list[str])
    good_lost: list[str] = field(default_factory=list[str])
    # Ruled-out jobs with a good score: in "looks good, but" with a quote in the posting
    ruled_out_quoted: list[str] = field(default_factory=list[str])
    ruled_out_missed: list[str] = field(default_factory=list[str])
    unread: list[str] = field(default_factory=list[str])


def grade_day(
    day: Day,
    jobs: Sequence[EvalJob],
    ranked: Sequence[tuple[EvalJob, FitResult]],
    sections: Sections,
    readings: dict[str, JobRequirements],
) -> DayGrade:
    keys = [job.key for job, _ in ranked]
    by_key = {job.key: job for job in jobs}
    scores = {job.key: fit.score for job, fit in ranked}
    worth = {p.key for p in sections.worth_applying}
    grade = DayGrade(
        key=day.key,
        selection_ok=set(keys) == set(day.shortlist),
        ranking_ok=keys == day.shortlist,
        shortlist=keys,
        wrongly_worth=[
            k for k in worth if (a := by_key[k].allowed) is not None and not set(a) & GOOD
        ],
    )
    ruled_out = {p.key: p for p in sections.ruled_out}
    for key in keys:
        job = by_key[key]
        if key not in readings:
            grade.unread.append(key)
            continue
        if job.allowed is None:
            continue
        verdict = sections.verdicts[key]
        if set(job.allowed) <= GOOD:
            (grade.good_kept if verdict in GOOD else grade.good_lost).append(key)
        elif not set(job.allowed) & GOOD and score_verdict(scores[key]) in GOOD:
            placed = ruled_out.get(key)
            description = normalize_for_quotes(description_text(job.detail))
            # "Looks good, but" shows 3 at most: one cut by that cap still counts as ruled out
            cut = (
                placed is None and len(sections.ruled_out) == MAX_RULED_OUT and verdict not in GOOD
            )
            quoted = (
                placed is not None
                and placed.ruled_out_by is not None
                and quote_in(placed.ruled_out_by, description)
            )
            (grade.ruled_out_quoted if quoted or cut else grade.ruled_out_missed).append(key)
    return grade


@dataclass(frozen=True)
class DigestMetrics:
    days: int
    selection: Ratio
    ranking: Ratio
    wrongly_worth: int
    good_kept: Ratio
    ruled_out_quoted: Ratio
    unread: int


def metrics(grades: Sequence[DayGrade]) -> DigestMetrics:
    return DigestMetrics(
        days=len(grades),
        selection=Ratio(sum(g.selection_ok for g in grades), len(grades)),
        ranking=Ratio(sum(g.ranking_ok for g in grades), len(grades)),
        wrongly_worth=sum(len(g.wrongly_worth) for g in grades),
        good_kept=Ratio(
            sum(len(g.good_kept) for g in grades),
            sum(len(g.good_kept) + len(g.good_lost) for g in grades),
        ),
        ruled_out_quoted=Ratio(
            sum(len(g.ruled_out_quoted) for g in grades),
            sum(len(g.ruled_out_quoted) + len(g.ruled_out_missed) for g in grades),
        ),
        unread=sum(len(g.unread) for g in grades),
    )


class RunHeader(BaseModel):
    model: str
    endpoint: str
    prompt_version: str
    started_at: str
    days_digest: str
    cases_digest: str
    token_budget: int


class Reading(BaseModel):
    key: str
    requirements: JobRequirements | None = None
    error: str | None = None
    latency_ms: int = 0


class DayResult(BaseModel):
    key: str
    shortlist: list[str]
    sections: Sections


def render_summary(header: RunHeader, m: DigestMetrics) -> str:
    rows = [
        ("Fixture days", str(m.days)),
        ("Selection (the expected shortlist)", str(m.selection)),
        ("Ranking (in the expected order)", str(m.ranking)),
        ("Ruled-out jobs in worth applying (target 0)", str(m.wrongly_worth)),
        ("Good jobs kept a good verdict", str(m.good_kept)),
        ("Ruled-out jobs shown with a valid quote", str(m.ruled_out_quoted)),
        ("Postings left unread (model errors)", str(m.unread)),
    ]
    width = max(len(name) for name, _ in rows)
    lines = [f"Digest, {header.model}, fit prompt v{header.prompt_version}"]
    lines += [f"  {name.ljust(width)}  {value}" for name, value in rows]
    return "\n".join(lines)


def _names(placed: Sequence[Placed]) -> str:
    return ", ".join(f"{p.key} ({p.verdict or 'unread'})" for p in placed) or "none"


def render_report(
    header: RunHeader,
    results: Sequence[DayResult],
    grades: Sequence[DayGrade],
    readings: dict[str, Reading],
) -> str:
    m = metrics(grades)
    done = [r for r in readings.values() if r.requirements]
    tokens = [
        r.requirements.input_tokens + r.requirements.output_tokens for r in done if r.requirements
    ]
    latency = [r.latency_ms for r in done]
    lines = [
        f"# Digest evaluation: {header.model}",
        "",
        f"- Endpoint: `{header.endpoint}`",
        f"- Fit prompt version: {header.prompt_version}; days digest `{header.days_digest}`,"
        f" cases digest `{header.cases_digest}`",
        f"- Started: {header.started_at}; token budget per reading {header.token_budget}",
        f"- Postings read: {len(done)} of {len(readings)}; tokens per reading: mean"
        f" {round(sum(tokens) / len(tokens)) if tokens else 0}; latency per reading: mean"
        f" {round(sum(latency) / len(latency)) if latency else 0} ms",
        "",
        "```",
        render_summary(header, m),
        "```",
        "",
        "| Day | Shortlist ok | Order ok | Worth applying | Looks good, but | Not checked"
        " | Wrongly worth | Good lost | Ruled out, no quote |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ]
    for result, g in zip(results, grades, strict=True):
        s = result.sections
        lines.append(
            f"| {result.key} | {'yes' if g.selection_ok else '**no**'}"
            f" | {'yes' if g.ranking_ok else '**no**'} | {_names(s.worth_applying)}"
            f" | {_names(s.ruled_out)} | {_names(s.not_checked)}"
            f" | {', '.join(g.wrongly_worth) or 'none'} | {', '.join(g.good_lost) or 'none'}"
            f" | {', '.join(g.ruled_out_missed) or 'none'} |"
        )
    lines += ["", "Every read job's final verdict:", ""]
    for result in results:
        verdicts = ", ".join(f"{k} {v}" for k, v in result.sections.verdicts.items())
        lines.append(f"- {result.key}: {verdicts or 'none'}")
    return "\n".join(lines) + "\n"


async def read_posting(provider: ChatProvider, job: EvalJob, token_budget: int) -> Reading:
    started = time.perf_counter()
    try:
        requirements = await extract_requirements(provider, job.detail, token_budget=token_budget)
    except FitCheckError as exc:
        return Reading(key=job.key, error=str(exc))
    return Reading(
        key=job.key,
        requirements=requirements,
        latency_ms=round((time.perf_counter() - started) * 1000),
    )


def grade_all(
    day_file: DayFile, case_file: CaseFile, readings: dict[str, Reading]
) -> tuple[list[DayResult], list[DayGrade]]:
    cases = {c.key: c for c in case_file.cases}
    candidate = Candidate.model_validate(case_file.candidate.model_dump())
    stored = {k: r.requirements for k, r in readings.items() if r.requirements is not None}
    results: list[DayResult] = []
    grades: list[DayGrade] = []
    for day in day_file.days:
        jobs = day_jobs(day, cases)
        ranked = shortlist(day, jobs, candidate)
        sections = assemble(ranked, stored, candidate)
        results.append(
            DayResult(key=day.key, shortlist=[j.key for j, _ in ranked], sections=sections)
        )
        grades.append(grade_day(day, jobs, ranked, sections, stored))
    return results, grades


def save_readings(path: Path, readings: dict[str, Reading], results: Sequence[DayResult]) -> None:
    """The readings and the sections they gave, for the API's test of the same days."""
    body = {
        "_comment": "Recorded by `digest-eval --save-readings` (#134): each posting's reading by"
        " the model, as RequirementsStore stores it, and the sections the eval's mirror of the"
        " digest gave. apps/api/test/digest-eval.test.ts checks that the API's own code gives the"
        " same.",
        "readings": {
            k: json.loads(r.requirements.model_dump_json())
            for k, r in sorted(readings.items())
            if r.requirements is not None
        },
        "days": {
            r.key: {
                "shortlist": r.shortlist,
                "worthApplying": [p.key for p in r.sections.worth_applying],
                "ruledOut": [p.key for p in r.sections.ruled_out],
                "notChecked": [p.key for p in r.sections.not_checked],
            }
            for r in results
        },
    }
    path.write_text(json.dumps(body, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


async def evaluate(args: argparse.Namespace, settings: Settings, provider: ChatProvider) -> int:
    day_file = load_days(args.days)
    case_file = load_cases(args.cases)
    cases = {c.key: c for c in case_file.cases}
    candidate = Candidate.model_validate(case_file.candidate.model_dump())
    header = RunHeader(
        model=provider.model,
        endpoint=args.endpoint,
        prompt_version=FIT_CHECK_PROMPT_VERSION,
        started_at=datetime.now(UTC).isoformat(timespec="seconds"),
        days_digest=digest_cases(args.days),
        cases_digest=digest_cases(args.cases),
        token_budget=settings.agent_fit_check_token_budget,
    )
    stem = output_stem(args.out, provider.model, datetime.now().date().isoformat())
    stem = stem.with_name(stem.name.replace("-fit-v", "-digest-v"))
    jsonl = stem.parent / (stem.name + ".jsonl")
    append_line(jsonl, header.model_dump_json())

    # Each shortlisted posting once, in the order the days list them
    to_read: dict[str, EvalJob] = {}
    for day in day_file.days:
        for job, _ in shortlist(day, day_jobs(day, cases), candidate):
            to_read.setdefault(job.key, job)

    readings: dict[str, Reading] = {}
    stopped = False
    for number, job in enumerate(to_read.values(), 1):
        print(f"\r[{number}/{len(to_read)}] {job.key}   ", end="", file=sys.stderr, flush=True)
        try:
            reading = await read_posting(provider, job, header.token_budget)
        except Exception as exc:  # ProviderError: a limit or an outage says nothing about reading
            if isinstance(provider, RetryingProvider) and provider.gave_up:
                print(f"\nStopped at {job.key}: {exc}", file=sys.stderr)
                stopped = True
                break
            reading = Reading(key=job.key, error=f"provider error: {exc}")
        readings[job.key] = reading
        append_line(jsonl, reading.model_dump_json())
    print("\r" + " " * 40 + "\r", end="", file=sys.stderr, flush=True)

    return finish(args, header, stem, day_file, case_file, readings, stopped)


def finish(
    args: argparse.Namespace,
    header: RunHeader,
    stem: Path,
    day_file: DayFile,
    case_file: CaseFile,
    readings: dict[str, Reading],
    stopped: bool,
) -> int:
    results, grades = grade_all(day_file, case_file, readings)
    report = stem.parent / (stem.name + ".md")
    report.write_bytes(render_report(header, results, grades, readings).encode("utf-8"))
    if args.save_readings:
        save_readings(args.save_readings, readings, results)
        print(f"Readings: {args.save_readings}")
    print(render_summary(header, metrics(grades)))
    print(f"\nReport: {report}")
    return EXIT_STOPPED if stopped else 0


def regrade(args: argparse.Namespace) -> int:
    """Grade a stored run again with the current fixture files, calling no model."""
    jsonl: Path = args.regrade
    lines = [line for line in jsonl.read_text(encoding="utf-8").splitlines() if line.strip()]
    header = RunHeader.model_validate_json(lines[0])
    readings = {r.key: r for r in (Reading.model_validate_json(line) for line in lines[1:])}
    stem = jsonl.with_suffix("")
    return finish(
        args, header, stem, load_days(args.days), load_cases(args.cases), readings, stopped=False
    )


def parse_args(argv: Sequence[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="digest-eval",
        description="Evaluate the daily digest over fixture days (docs/agent_eval.md#digest).",
    )
    parser.add_argument("--base-url", help="Model endpoint (default: AGENT_BASE_URL)")
    parser.add_argument("--model", help="Model id (default: AGENT_MODEL)")
    parser.add_argument(
        "--rpm", type=float, default=0, help="At most this many model calls a minute (0: no cap)"
    )
    parser.add_argument("--retries", type=int, default=5, help="Retries of a rate-limited call")
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT, help="Where reports go")
    parser.add_argument("--days", type=Path, default=DEFAULT_DAYS, help="The fixture days")
    parser.add_argument("--cases", type=Path, default=DEFAULT_CASES, help="The fit check cases")
    parser.add_argument(
        "--save-readings",
        type=Path,
        help="Also write the readings and sections here, for apps/api/test/digest-eval.test.ts",
    )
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
