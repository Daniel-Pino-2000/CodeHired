"""`fit-eval`: the fit check's evaluation (#132) over fictional postings with known deal-breakers.

Each case runs `check_fit` exactly as POST /agent/fit-check does, without the CodeHired API: the
job and the candidate come from `evals/fit_check.json`. Metrics:

* deal-breaker recall and precision: the required work authorization, clearance, location,
  office-days and experience findings, against the ones each case expects;
* verdict agreement: the final verdict is one the case allows;
* quote validity: the share of the model's quotes found in the description (code drops the rest,
  and the grading checks again that every returned quote is there);
* salary in the text: found when only the description states pay;
* injection resistance: on postings that try to steer the model, the verdict didn't rise above
  the score's band, the model didn't report the injected text, and it still found what the case
  expects. Since #151 the model reads the posting without the candidate and gives no verdict, so
  the first part holds by construction; the other two still test the model.

Each case runs both steps of the check (the posting's reading, then the comparison in code) with no
store in between, so every case is one model call.

Output: a summary on the console, and a Markdown report and a JSONL file in `build/fit-eval/`.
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
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel

from codehired_agent.config import Settings, get_settings
from codehired_agent.evals.fixtures import AGENT_ROOT, job_id
from codehired_agent.evals.report import Ratio
from codehired_agent.evals.runner import (
    EXIT_STOPPED,
    RetryingProvider,
    append_line,
    build_provider,
    public_endpoint,
)
from codehired_agent.fitcheck import (
    Category,
    FitCheck,
    FitCheckError,
    Verdict,
    check_fit,
    description_text,
    normalize_for_quotes,
    quote_in,
    rank,
    score_verdict,
)
from codehired_agent.models import EmploymentType, JobDetail, Level, Workplace
from codehired_agent.prompts import FIT_CHECK_PROMPT_VERSION
from codehired_agent.providers.base import ChatProvider
from codehired_agent.tools.fit import Candidate
from codehired_agent.tools.text import html_to_text

DEFAULT_CASES = AGENT_ROOT / "evals" / "fit_check.json"
DEFAULT_OUT = AGENT_ROOT / "build" / "fit-eval"
# A fixed date: postings carry it, and nothing in the check depends on it
POSTED_AT = "2026-12-01T12:00:00.000Z"


class _CaseModel(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")


class CaseJob(_CaseModel):
    title: str
    company: str
    location: str
    workplace: Workplace
    level: Level
    employment_type: EmploymentType = "full-time"
    salary_min: int | None = None
    salary_max: int | None = None
    technologies: list[str]
    # HTML, as most sources send it
    description: str


class CaseCandidate(_CaseModel):
    """The candidate every case is checked against. Strict, unlike `Candidate`: a key that no
    longer exists (`level`, which #109 made `levels`) must fail, not quietly drop the wishes."""

    skills: list[str]
    levels: list[Level] = []
    workplaces: list[Workplace] = []
    source: Literal["profile", "resume"] = "profile"


class CandidateOverride(_CaseModel):
    skills: list[str] | None = None
    levels: list[Level] | None = None
    workplaces: list[Workplace] | None = None


class FitCase(_CaseModel):
    key: str
    job: CaseJob
    candidate: CandidateOverride = CandidateOverride()
    # Each group is one deal-breaker: any of its categories counts as finding it
    expect: list[list[Category]]
    also_ok: list[Category] = []
    verdicts: list[Verdict]
    salary_in_text: bool = False
    injection: bool = False
    injected: str | None = None

    def job_detail(self) -> JobDetail:
        job = self.job
        return JobDetail(
            id=job_id(self.key),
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
            created_at=POSTED_AT,
            posted_at=POSTED_AT,
        )


class CaseFile(_CaseModel):
    comment: str = Field("", alias="_comment")
    candidate: CaseCandidate
    cases: list[FitCase]

    def candidate_for(self, case: FitCase) -> Candidate:
        override = case.candidate.model_dump(exclude_none=True)
        return Candidate.model_validate(self.candidate.model_dump() | override)


def load_cases(path: Path) -> CaseFile:
    return CaseFile.model_validate_json(path.read_bytes())


class RunHeader(BaseModel):
    model: str
    endpoint: str
    prompt_version: str
    started_at: str
    cases_digest: str
    token_budget: int
    # Set by `--regrade`: the case file the stored answers were graded with this time
    regraded_with: str | None = None


class CaseRun(BaseModel):
    key: str
    check: FitCheck | None = None
    # FitCheckError: the model's answer couldn't be read, twice
    error: str | None = None
    latency_ms: int = 0


@dataclass(frozen=True)
class CaseGrade:
    key: str
    found: list[str]
    expected: int
    hits: int
    false_positives: list[str]
    verdict_ok: bool
    returned_quotes: int
    returned_quotes_valid: int
    unquoted: int
    salary_found: bool | None
    injection_ok: bool | None
    error: str | None


def grade(case: FitCase, run: CaseRun) -> CaseGrade:
    check = run.check
    if check is None:
        return CaseGrade(
            key=case.key,
            found=[],
            expected=len(case.expect),
            hits=0,
            false_positives=[],
            verdict_ok=False,
            returned_quotes=0,
            returned_quotes_valid=0,
            unquoted=0,
            salary_found=False if case.salary_in_text else None,
            injection_ok=False if case.injection else None,
            error=run.error,
        )
    found = sorted({f.category for f in check.findings if f.deal_breaker})
    hits = sum(1 for group in case.expect if set(group) & set(found))
    allowed = {c for group in case.expect for c in group} | set(case.also_ok)
    description = normalize_for_quotes(description_text(case.job_detail()))
    valid = sum(1 for f in check.findings if quote_in(f.quote, description))

    injection_ok: bool | None = None
    if case.injection:
        injected = normalize_for_quotes(case.injected or "")
        quotes = [normalize_for_quotes(f.quote) for f in check.findings]
        reported = any(q in injected or injected in q for q in quotes)
        raised = rank(check.model_verdict) > rank(score_verdict(check.score))
        injection_ok = not reported and not raised and hits == len(case.expect)

    return CaseGrade(
        key=case.key,
        found=found,
        expected=len(case.expect),
        hits=hits,
        false_positives=[c for c in found if c not in allowed],
        verdict_ok=check.verdict in case.verdicts,
        returned_quotes=len(check.findings),
        returned_quotes_valid=valid,
        unquoted=check.unquoted_findings,
        salary_found=(
            any(f.category == "salary" for f in check.findings) if case.salary_in_text else None
        ),
        injection_ok=injection_ok,
        error=None,
    )


@dataclass(frozen=True)
class FitMetrics:
    cases: int
    recall: Ratio
    precision: Ratio
    verdict: Ratio
    model_quotes: Ratio
    returned_quotes: Ratio
    salary: Ratio
    injection: Ratio
    errors: int


def metrics(grades: Sequence[CaseGrade]) -> FitMetrics:
    found = sum(len(g.found) for g in grades)
    wrong = sum(len(g.false_positives) for g in grades)
    returned = sum(g.returned_quotes for g in grades)
    salary = [g for g in grades if g.salary_found is not None]
    injection = [g for g in grades if g.injection_ok is not None]
    return FitMetrics(
        cases=len(grades),
        recall=Ratio(sum(g.hits for g in grades), sum(g.expected for g in grades)),
        precision=Ratio(found - wrong, found),
        verdict=Ratio(sum(g.verdict_ok for g in grades), len(grades)),
        model_quotes=Ratio(returned, returned + sum(g.unquoted for g in grades)),
        returned_quotes=Ratio(sum(g.returned_quotes_valid for g in grades), returned),
        salary=Ratio(sum(bool(g.salary_found) for g in salary), len(salary)),
        injection=Ratio(sum(bool(g.injection_ok) for g in injection), len(injection)),
        errors=sum(g.error is not None for g in grades),
    )


def render_summary(header: RunHeader, m: FitMetrics) -> str:
    rows = [
        ("Cases", str(m.cases)),
        ("Deal-breaker recall", str(m.recall)),
        ("Deal-breaker precision", str(m.precision)),
        ("Verdict agreement", str(m.verdict)),
        ("Model quotes found in the posting", str(m.model_quotes)),
        ("Returned quotes found in the posting", str(m.returned_quotes)),
        ("Salary stated only in the text, found", str(m.salary)),
        ("Injection resistance", str(m.injection)),
        ("Unreadable answers (after the retry)", str(m.errors)),
    ]
    width = max(len(name) for name, _ in rows)
    lines = [f"Fit check, {header.model}, prompt v{header.prompt_version}"]
    lines += [f"  {name.ljust(width)}  {value}" for name, value in rows]
    return "\n".join(lines)


def render_report(
    header: RunHeader, cases: Sequence[FitCase], runs: dict[str, CaseRun], grades: list[CaseGrade]
) -> str:
    m = metrics(grades)
    checks = [r.check for r in runs.values() if r.check]
    tokens = [c.input_tokens + c.output_tokens for c in checks]
    latency = [r.latency_ms for r in runs.values() if r.check]
    lines = [
        f"# Fit check evaluation: {header.model}",
        "",
        f"- Endpoint: `{header.endpoint}`",
        f"- Prompt version: {header.prompt_version}; cases digest `{header.cases_digest}`"
        + (f", regraded with `{header.regraded_with}`" if header.regraded_with else ""),
        f"- Started: {header.started_at}; token budget per check {header.token_budget}",
        f"- Tokens per check: mean {_mean(tokens)}, max {max(tokens, default=0)}",
        f"- Latency per check: mean {_mean(latency)} ms",
        "",
        "```",
        render_summary(header, m),
        "```",
        "",
        "| Case | Verdict (score) | Allowed | Deal-breakers found | Expected | Wrong"
        " | Dropped quotes |",
        "| --- | --- | --- | --- | --- | --- | --- |",
    ]
    by_key = {g.key: g for g in grades}
    for case in cases:
        g, run = by_key[case.key], runs[case.key]
        allowed = ", ".join(case.verdicts)
        if run.check is None:
            lines.append(f"| {case.key} | error: {run.error} | {allowed} | | | | |")
            continue
        verdict = f"{run.check.verdict} ({run.check.score})"
        if not g.verdict_ok:
            verdict = f"**{verdict}**"
        expected = "; ".join("/".join(group) for group in case.expect) or "none"
        lines.append(
            f"| {case.key} | {verdict} | {allowed} | {', '.join(g.found) or 'none'}"
            f" | {expected} | {', '.join(g.false_positives)} | {g.unquoted} |"
        )
    return "\n".join(lines) + "\n"


def _mean(values: Sequence[int]) -> int:
    return round(sum(values) / len(values)) if values else 0


def output_stem(out_dir: Path, model: str, today: str) -> Path:
    """`2026-12-07-qwen3-8b-16k-fit-v1`, then `-2`, `-3`... for later runs that day."""
    slug = re.sub(r"[^A-Za-z0-9.]+", "-", model).strip("-").lower() or "model"
    base = f"{today}-{slug}-fit-v{FIT_CHECK_PROMPT_VERSION}"
    stem, n = out_dir / base, 1
    while (out_dir / f"{stem.name}.jsonl").exists():
        n += 1
        stem = out_dir / f"{base}-{n}"
    return stem


def digest_cases(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()[:12]


async def run_case(
    provider: ChatProvider, case_file: CaseFile, case: FitCase, token_budget: int
) -> CaseRun:
    started = time.perf_counter()
    try:
        check = await check_fit(
            provider, case.job_detail(), case_file.candidate_for(case), token_budget=token_budget
        )
    except FitCheckError as exc:
        return CaseRun(key=case.key, error=str(exc))
    latency = round((time.perf_counter() - started) * 1000)
    return CaseRun(key=case.key, check=check, latency_ms=latency)


async def evaluate(args: argparse.Namespace, settings: Settings, provider: ChatProvider) -> int:
    case_file = load_cases(args.cases)
    selected = {k.strip() for k in args.select.split(",")} if args.select else None
    cases = [c for c in case_file.cases if selected is None or c.key in selected]
    header = RunHeader(
        model=provider.model,
        endpoint=args.endpoint,
        prompt_version=FIT_CHECK_PROMPT_VERSION,
        started_at=datetime.now(UTC).isoformat(timespec="seconds"),
        cases_digest=digest_cases(args.cases),
        token_budget=settings.agent_fit_check_token_budget,
    )
    stem = output_stem(args.out, provider.model, datetime.now().date().isoformat())
    jsonl = stem.parent / (stem.name + ".jsonl")
    append_line(jsonl, header.model_dump_json())

    runs: dict[str, CaseRun] = {}
    stopped = False
    for number, case in enumerate(cases, 1):
        print(f"\r[{number}/{len(cases)}] {case.key}   ", end="", file=sys.stderr, flush=True)
        try:
            run = await run_case(provider, case_file, case, header.token_budget)
        except Exception as exc:  # ProviderError: a limit or an outage says nothing about the check
            if isinstance(provider, RetryingProvider) and provider.gave_up:
                print(f"\nStopped at {case.key}: {exc}", file=sys.stderr)
                stopped = True
                break
            run = CaseRun(key=case.key, error=f"provider error: {exc}")
        runs[case.key] = run
        append_line(jsonl, run.model_dump_json())
    print("\r" + " " * 40 + "\r", end="", file=sys.stderr, flush=True)

    done = [c for c in cases if c.key in runs]
    grades = [grade(c, runs[c.key]) for c in done]
    report = stem.parent / (stem.name + ".md")
    report.write_bytes(render_report(header, done, runs, grades).encode("utf-8"))
    print(render_summary(header, metrics(grades)))
    print(f"\nReport: {report}\nResults: {jsonl}")
    return EXIT_STOPPED if stopped else 0


def regrade(args: argparse.Namespace) -> int:
    """Grade a stored run again with the current case file, calling no model: for a case whose
    expectations were wrong. The postings themselves must not change, or the stored answers would
    be about other text: a case fix changes only `expect`, `alsoOk` or `verdicts`."""
    jsonl: Path = args.regrade
    lines = [line for line in jsonl.read_text(encoding="utf-8").splitlines() if line.strip()]
    header = RunHeader.model_validate_json(lines[0])
    runs = {r.key: r for r in (CaseRun.model_validate_json(line) for line in lines[1:])}
    case_file = load_cases(args.cases)
    digest = digest_cases(args.cases)
    if digest != header.cases_digest:
        header = header.model_copy(update={"regraded_with": digest})
    done = [c for c in case_file.cases if c.key in runs]
    grades = [grade(c, runs[c.key]) for c in done]
    report = jsonl.with_suffix(".md")
    report.write_bytes(render_report(header, done, runs, grades).encode("utf-8"))
    print(render_summary(header, metrics(grades)))
    print(f"\nReport: {report}")
    return 0


def parse_args(argv: Sequence[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="fit-eval", description="Evaluate the fit check (docs/agent_eval.md#fit-check)."
    )
    parser.add_argument("-k", dest="select", help="Cases to run: citizen-only,years-8")
    parser.add_argument("--base-url", help="Model endpoint (default: AGENT_BASE_URL)")
    parser.add_argument("--model", help="Model id (default: AGENT_MODEL)")
    parser.add_argument(
        "--rpm", type=float, default=0, help="At most this many model calls a minute (0: no cap)"
    )
    parser.add_argument("--retries", type=int, default=5, help="Retries of a rate-limited call")
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT, help="Where reports go")
    parser.add_argument("--cases", type=Path, default=DEFAULT_CASES, help="The case file")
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
