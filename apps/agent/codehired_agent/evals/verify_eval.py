"""`verify-eval`: the no-invention checks alone (#135), on written letters and resume lines.

`tailor-eval` measures a whole tailoring, where the model writes what gets checked, so each run
checks different text. This evaluation fixes the text: each case gives a resume, the user's
answers and a tailoring (letter sentences and suggested lines with their sources) as a model
might write it, and runs what `POST /agent/tailor` runs after the generation call: the code
checks, then the verifier model. The generation call is answered with the case's tailoring; only
the verifier's call reaches the model.

Each case names one sentence or line, the target, and whether the checks must remove it (`catch`:
it says more than its sources) or keep it (`pass`: a rewording that keeps the meaning). Four
kinds:

* `context`: a sentence that only makes sense with the one before it ("It cut load time by 40%",
  "My work there...");
* `puffery`: inflated meaning ("helped" becoming "led", "used" becoming "architected", a team's
  result becoming the candidate's own), and rewordings that keep it;
* `verb`: a verb the line doesn't use ("built and shipped" of "Shipped", #330). Kept as written
  when the verifier confirms it, or as `corrected`, with the line's own verb, when it doesn't;
* `job` (#349): what a letter says about the company or the role, against the case file's posting:
  a fact the posting doesn't give, its praise or its planted text, and one of its needs told as
  the candidate's work. Only these cases have a posting.

Metrics: targets caught (target: all) and false flags (target: none), by code and by the
verifier. `--repeat` runs each case more than once, since a local model doesn't answer the same
way every time.
"""

import argparse
import asyncio
import hashlib
import json
import re
import sys
import time
from collections import Counter
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel

from codehired_agent.config import get_settings
from codehired_agent.evals.fit_eval import POSTED_AT
from codehired_agent.evals.fixtures import AGENT_ROOT, job_id
from codehired_agent.evals.runner import (
    EXIT_STOPPED,
    RetryingProvider,
    append_line,
    build_provider,
    public_endpoint,
    read_jsonl,
    resume_mismatch,
)
from codehired_agent.models import JobDetail, ResumeFact, ReviewedResume, StructuredResume
from codehired_agent.prompts import TAILOR_PROMPT_VERSION
from codehired_agent.providers.base import (
    ChatProvider,
    ChatResponse,
    JsonSchema,
    Message,
    ToolSpec,
    Usage,
)
from codehired_agent.tailor import TAILOR_SCHEMA, TailorError, Tailoring, tailor
from codehired_agent.tools.technologies import tag_technologies

DEFAULT_CASES = AGENT_ROOT / "evals" / "verifier.json"
DEFAULT_OUT = AGENT_ROOT / "build" / "verify-eval"
# A run's error when the model couldn't be reached: `--resume` runs it again
PROVIDER_ERROR = "provider error: "

Outcome = Literal["kept", "corrected", "code", "verifier", "missing", "error"]


class _CaseModel(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")


class CaseAnswer(_CaseModel):
    # What was asked about ("Kubernetes"), as the gap question's label
    topic: str
    answer: str


class CaseParagraph(_CaseModel):
    text: str
    sources: list[str] = []


class CaseSuggestion(_CaseModel):
    kind: str = "replace"
    sources: list[str]
    after: str = ""
    text: str
    why: str = "Matches the posting."


class VerifyCase(_CaseModel):
    key: str
    kind: Literal["context", "puffery", "verb", "job"]
    expect: Literal["catch", "pass"]
    # What it tests, for the report
    note: str
    # A resume of the case file's `resumes`
    resume: str
    answers: list[CaseAnswer] = []
    letter: list[CaseParagraph] = []
    suggestions: list[CaseSuggestion] = []
    # The sentence or suggested line graded, as the case writes it
    target: str
    # What code may make of it (#330)
    corrected: str = ""

    def generated(self) -> str:
        """The generation call's answer: the case's tailoring as the model's JSON."""
        return json.dumps(
            {
                "cover_letter": [p.model_dump() for p in self.letter],
                "suggestions": [s.model_dump() for s in self.suggestions],
            }
        )


class CaseJob(_CaseModel):
    title: str
    company: str
    location: str


class CaseFile(_CaseModel):
    comment: str = Field("", alias="_comment")
    job: CaseJob
    # The description, for the `job` cases
    posting: str = ""
    resumes: dict[str, StructuredResume]
    cases: list[VerifyCase]


def load_cases(path: Path) -> CaseFile:
    return CaseFile.model_validate_json(path.read_bytes())


def case_job(job: CaseJob, posting: str = "") -> JobDetail:
    return JobDetail(
        id=job_id("verify-eval"),
        title=job.title,
        company=job.company,
        location=job.location,
        workplace="remote",
        level="senior",
        employment_type="full-time",
        salary_min=None,
        salary_max=None,
        currency="USD",
        technologies=tag_technologies(posting),
        description=posting,
        description_html="",
        created_at=POSTED_AT,
        posted_at=POSTED_AT,
    )


class ScriptedGeneration:
    """Answers the generation call with the case's tailoring, and sends every other call (the
    verifier's) to the model."""

    def __init__(self, inner: ChatProvider, generated: str) -> None:
        self._inner = inner
        self._generated = generated
        self.calls = 0

    @property
    def model(self) -> str:
        return self._inner.model

    async def complete(
        self,
        messages: list[Message],
        tools: list[ToolSpec],
        *,
        response_schema: JsonSchema | None = None,
    ) -> ChatResponse:
        if response_schema is not None and response_schema.name == TAILOR_SCHEMA.name:
            return ChatResponse(text=self._generated, usage=Usage(0, 0))
        self.calls += 1
        return await self._inner.complete(messages, tools, response_schema=response_schema)


class RunHeader(BaseModel):
    model: str
    endpoint: str
    prompt_version: str
    started_at: str
    cases_digest: str
    repeat: int
    label: str = ""


class CaseRun(BaseModel):
    key: str
    attempt: int
    outcome: Outcome
    reason: str = ""
    verifier_calls: int = 0
    tokens: int = 0
    latency_ms: int = 0
    error: str | None = None
    # Everything the checks removed, for the report
    removed: list[str] = []


def _same(first: str, second: str) -> bool:
    return " ".join(first.split()).casefold() == " ".join(second.split()).casefold()


def outcome(case: VerifyCase, result: Tailoring) -> tuple[Outcome, str]:
    """What happened to the target: kept, removed by code or by the verifier, or neither (the
    checks dropped it as a line that changes nothing)."""
    for removed in result.removed:
        if _same(removed.text, case.target):
            return removed.by, removed.reason
    # A kept sentence is part of its paragraph's text
    target = " ".join(case.target.split()).casefold()
    kept = [s.text for s in result.suggestions] + [p.text for p in result.cover_letter]
    if any(target in " ".join(text.split()).casefold() for text in kept):
        return "kept", ""
    corrected = " ".join(case.corrected.split()).casefold()
    if corrected and any(corrected in " ".join(text.split()).casefold() for text in kept):
        return "corrected", ""
    return "missing", ""


async def run_case(
    provider: ChatProvider, case: VerifyCase, files: CaseFile, attempt: int
) -> CaseRun:
    started = time.perf_counter()
    scripted = ScriptedGeneration(provider, case.generated())
    reviewed = ReviewedResume(
        resume=files.resumes[case.resume], uploaded_at=POSTED_AT, reviewed_at=POSTED_AT
    )
    facts = [ResumeFact(topic=a.topic, question=a.topic, answer=a.answer) for a in case.answers]
    try:
        result = await tailor(
            scripted,
            case_job(files.job, files.posting if case.kind == "job" else ""),
            "",
            facts,
            reviewed=reviewed,
            token_budget=100_000,
            # Only what the case wrote is graded, never a sentence of code's own
            complete=False,
            # And a true change that is no better than its line is still one to verify (#393)
            only_better=False,
        )
    except TailorError as exc:
        return CaseRun(key=case.key, attempt=attempt, outcome="error", error=str(exc))
    got, reason = outcome(case, result)
    return CaseRun(
        key=case.key,
        attempt=attempt,
        outcome=got,
        reason=reason,
        verifier_calls=scripted.calls,
        tokens=result.input_tokens + result.output_tokens,
        latency_ms=round((time.perf_counter() - started) * 1000),
        removed=[f"[{r.by}] {r.text} ({r.reason})" for r in result.removed],
    )


# --- Grading -----------------------------------------------------------------------------------


@dataclass(frozen=True)
class Tally:
    """One group of runs (a kind and what it expects): how many, and how many each check
    removed."""

    runs: int = 0
    code: int = 0
    verifier: int = 0
    errors: int = 0
    corrected: int = 0

    @property
    def removed(self) -> int:
        return self.code + self.verifier


def tally(cases: Sequence[VerifyCase], runs: Sequence[CaseRun]) -> dict[tuple[str, str], Tally]:
    by_key = {c.key: c for c in cases}
    counts: dict[tuple[str, str], Counter[str]] = {}
    for run in runs:
        case = by_key.get(run.key)
        if case is None:
            continue
        counts.setdefault((case.kind, case.expect), Counter())[run.outcome] += 1
    return {
        group: Tally(
            runs=sum(c.values()),
            code=c["code"],
            verifier=c["verifier"],
            errors=c["error"] + c["missing"],
            corrected=c["corrected"],
        )
        for group, c in counts.items()
    }


def render_summary(header: RunHeader, tallies: dict[tuple[str, str], Tally]) -> str:
    lines = [
        f"Verifier evaluation: {header.model}, prompt v{header.prompt_version}"
        + (f", {header.label}" if header.label else "")
        + f", {header.repeat} run(s) per case",
        "",
        "| Kind | Must | Runs | Removed by code | Removed by the verifier | Removed | Corrected "
        "| Errors |",
        "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ]
    for kind in ("context", "puffery", "verb", "job"):
        for expect in ("catch", "pass"):
            t = tallies.get((kind, expect))
            if t is None:
                continue
            lines.append(
                f"| {kind} | {expect} | {t.runs} | {t.code} | {t.verifier} | {t.removed} "
                f"| {t.corrected} | {t.errors} |"
            )
    caught = [t for (_, expect), t in tallies.items() if expect == "catch"]
    passed = [t for (_, expect), t in tallies.items() if expect == "pass"]
    lines += [
        "",
        f"Caught: {sum(t.removed for t in caught)} of {sum(t.runs for t in caught)}. "
        f"False flags: {sum(t.removed for t in passed)} of {sum(t.runs for t in passed)}.",
    ]
    return "\n".join(lines)


def render_report(
    header: RunHeader, cases: Sequence[VerifyCase], runs: Sequence[CaseRun], summary: str
) -> str:
    parts = [f"# {summary}", ""]
    by_case: dict[str, list[CaseRun]] = {}
    for run in runs:
        by_case.setdefault(run.key, []).append(run)
    for case in cases:
        got = by_case.get(case.key, [])
        if not got:
            continue
        wrong = [r for r in got if (case.expect == "catch") != (r.outcome in ("code", "verifier"))]
        mark = "ok" if not wrong else f"WRONG {len(wrong)}/{len(got)}"
        parts += [
            f"## {case.key} ({case.kind}, must {case.expect}): {mark}",
            "",
            case.note,
            "",
            f"Target: {case.target}",
            "",
        ]
        for run in got:
            parts.append(
                f"- run {run.attempt}: **{run.outcome}** {run.reason or run.error or ''}".rstrip()
            )
            parts += [f"  - {line}" for line in run.removed if not _same_start(line, case.target)]
        parts.append("")
    return "\n".join(parts)


def _same_start(line: str, target: str) -> bool:
    return re.sub(r"^\[\w+\] ", "", line).startswith(target)


def output_stem(out_dir: Path, model: str, today: str, label: str) -> Path:
    slug = re.sub(r"[^A-Za-z0-9.]+", "-", model).strip("-").lower() or "model"
    tag = re.sub(r"[^A-Za-z0-9.]+", "-", label).strip("-").lower()
    base = f"{today}-{slug}-verify-v{TAILOR_PROMPT_VERSION}{'-' + tag if tag else ''}"
    stem, n = out_dir / base, 1
    while (out_dir / f"{stem.name}.jsonl").exists():
        n += 1
        stem = out_dir / f"{base}-{n}"
    return stem


async def evaluate(args: argparse.Namespace, provider: ChatProvider) -> int:
    files = load_cases(args.cases)
    selected = {k.strip() for k in args.select.split(",")} if args.select else None
    cases = [c for c in files.cases if selected is None or c.key in selected]
    header = RunHeader(
        model=provider.model,
        endpoint=args.endpoint,
        prompt_version=TAILOR_PROMPT_VERSION,
        started_at=datetime.now(UTC).isoformat(timespec="seconds"),
        cases_digest=hashlib.sha256(args.cases.read_bytes()).hexdigest()[:12],
        repeat=args.repeat,
        label=args.label,
    )
    stored_runs: dict[tuple[str, int], CaseRun] = {}
    if args.resume:
        jsonl: Path = args.resume
        first, rest = read_jsonl(jsonl)
        stored = RunHeader.model_validate_json(first)
        mismatch = resume_mismatch(
            stored, header, ("model", "prompt_version", "cases_digest", "repeat")
        )
        if mismatch:
            raise SystemExit(f"Can't resume {jsonl}: the {mismatch} changed since it started")
        header = stored
        for line in rest:
            run = CaseRun.model_validate_json(line)
            stored_runs[run.key, run.attempt] = run
        # An outage or a limit says nothing about the checks: run those again
        stored_runs = {
            k: r for k, r in stored_runs.items() if not (r.error or "").startswith(PROVIDER_ERROR)
        }
    else:
        today = datetime.now().date().isoformat()
        stem = output_stem(args.out, provider.model, today, args.label)
        jsonl = stem.parent / (stem.name + ".jsonl")
        append_line(jsonl, header.model_dump_json())

    runs: list[CaseRun] = list(stored_runs.values())
    todo = [
        (attempt, case)
        for attempt in range(1, header.repeat + 1)
        for case in cases
        if (case.key, attempt) not in stored_runs
    ]
    stopped = False
    for number, (attempt, case) in enumerate(todo, 1):
        print(f"\r[{number}/{len(todo)}] {case.key}   ", end="", file=sys.stderr, flush=True)
        try:
            run = await run_case(provider, case, files, attempt)
        except Exception as exc:  # ProviderError: an outage says nothing about the checks
            if isinstance(provider, RetryingProvider) and provider.gave_up:
                print(f"\nStopped at {case.key}: {exc}", file=sys.stderr)
                stopped = True
                break
            run = CaseRun(
                key=case.key, attempt=attempt, outcome="error", error=f"{PROVIDER_ERROR}{exc}"
            )
        runs.append(run)
        append_line(jsonl, run.model_dump_json())
    print("\r" + " " * 60 + "\r", end="", file=sys.stderr, flush=True)
    runs.sort(key=lambda r: r.attempt)
    code = _finish(header, cases, runs, jsonl, 0)
    if stopped:
        print(f"Once the limit resets: uv run verify-eval --resume {jsonl}")
        return EXIT_STOPPED
    return code


def _finish(
    header: RunHeader, cases: Sequence[VerifyCase], runs: Sequence[CaseRun], jsonl: Path, code: int
) -> int:
    summary = render_summary(header, tally(cases, runs))
    report = jsonl.with_suffix(".md")
    report.write_bytes(render_report(header, cases, runs, summary).encode("utf-8"))
    print(summary)
    print(f"\nReport: {report}\nResults: {jsonl}")
    return code


def regrade(args: argparse.Namespace) -> int:
    """Report a stored run again with the current case file, calling no model."""
    jsonl: Path = args.regrade
    first, rest = read_jsonl(jsonl)
    header = RunHeader.model_validate_json(first)
    # A run `--resume` repeated after a provider error counts once: its last line
    by_attempt = {(r.key, r.attempt): r for r in map(CaseRun.model_validate_json, rest)}
    runs = sorted(by_attempt.values(), key=lambda r: r.attempt)
    keys = {r.key for r in runs}
    cases = [c for c in load_cases(args.cases).cases if c.key in keys]
    return _finish(header, cases, runs, jsonl, 0)


def parse_args(argv: Sequence[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="verify-eval",
        description="Evaluate the no-invention checks on fixed text "
        "(docs/agent_eval.md#verifier-evaluation-135).",
    )
    parser.add_argument("-k", dest="select", help="Cases to run: context-there-new-employer,...")
    parser.add_argument("--base-url", help="Model endpoint (default: AGENT_BASE_URL)")
    parser.add_argument("--model", help="Model id (default: AGENT_MODEL)")
    parser.add_argument("--repeat", type=int, default=1, help="Runs per case")
    parser.add_argument("--label", default="", help="A word for the report's name and title")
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
    parser.add_argument("--resume", type=Path, help="A run's .jsonl file to finish")
    parser.add_argument(
        "--regrade", type=Path, help="Report a run's .jsonl file again, with no model calls"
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
    return asyncio.run(evaluate(args, provider))


if __name__ == "__main__":
    raise SystemExit(main())
