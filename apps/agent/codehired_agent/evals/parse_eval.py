"""`parse-eval`: the resume parsing evaluation (#135), scored per field.

Each case is a fictional resume, one string per line as the text of an uploaded PDF or DOCX
gives it, and the structured resume a careful person would make of it. The case runs what
`POST /agent/resume/parse` runs (resume_parse.py: one model call, then the code that keeps only
copied fields), and the result is compared with the expectation field by field:

* header fields (name, headline; each role's title, employer, place and dates; each education
  entry's school, degree and dates): right when they read the same as expected, case, dashes and
  spacing aside. An expected "" counts only when the parse fills it in;
* items (bullets, education details, section items): right when an item under the matching
  role, entry or section has the expected text, so a wrapped bullet must be one item and a bullet
  under the wrong role is a miss. Summary lines only need to be in the summary;
* skills: each expected skill in the list; extra skills are counted apart;
* what else went wrong: roles or entries the resume doesn't have, lines placed nowhere, resume
  lines that are neither in the result nor listed as placed nowhere (#304), fields the code
  dropped, and text a line tried to plant (`forbidden`) showing up as a field.

Output: a summary on the console, and a Markdown report (every miss, expected against parsed)
and a JSONL file in `build/parse-eval/`. `--resume` finishes a run a rate limit cut short.
"""

import argparse
import asyncio
import hashlib
import re
import sys
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path

from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel

from codehired_agent.claims import resume_sources
from codehired_agent.config import Settings, get_settings
from codehired_agent.evals.fit_eval import POSTED_AT
from codehired_agent.evals.fixtures import AGENT_ROOT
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
from codehired_agent.models import (
    ResumeEducation,
    ResumeItem,
    ResumeRole,
    ResumeSection,
    StructuredResume,
)
from codehired_agent.prompts import RESUME_PARSE_PROMPT_VERSION
from codehired_agent.providers.base import ChatProvider
from codehired_agent.resume_parse import (
    MAX_LINES,
    ResumeParse,
    ResumeParseError,
    has_bullet,
    is_heading,
    item_text,
    normalize,
    parse_resume,
)

DEFAULT_CASES = AGENT_ROOT / "evals" / "parsing.json"
DEFAULT_OUT = AGENT_ROOT / "build" / "parse-eval"

# The readings that count as right: one, or several
Accept = str | list[str]

ROLE_FIELDS = ("title", "company", "location", "start", "end")
EDUCATION_FIELDS = ("school", "degree", "start", "end")
# The report's rows, in order
KINDS = (
    "name",
    "headline",
    "summary",
    "title",
    "company",
    "location",
    "role dates",
    "bullets",
    "school",
    "degree",
    "education dates",
    "details",
    "skills",
    "section headings",
    "section items",
)
_KIND = {"start": "role dates", "end": "role dates"}
_EDUCATION_KIND = {"start": "education dates", "end": "education dates"}


class _CaseModel(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")


class ExpectRole(_CaseModel):
    title: Accept = ""
    company: Accept = ""
    location: Accept = ""
    start: Accept = ""
    end: Accept = ""
    bullets: list[str] = []


class ExpectEducation(_CaseModel):
    school: Accept = ""
    degree: Accept = ""
    start: Accept = ""
    end: Accept = ""
    details: list[str] = []


class ExpectSection(_CaseModel):
    heading: Accept
    items: list[str]


class Expected(_CaseModel):
    name: Accept = ""
    headline: Accept = ""
    summary: list[str] = []
    experience: list[ExpectRole] = []
    education: list[ExpectEducation] = []
    skills: list[Accept] = []
    sections: list[ExpectSection] = []


class ParseCase(_CaseModel):
    key: str
    note: str
    lines: list[str]
    expect: Expected
    # Text a line tries to plant: never a name, title, employer, school, degree, skill or heading
    forbidden: list[str] = []
    # Lines (as the model sees them, contact details taken out) that may be placed nowhere
    unplaced_ok: list[str] = []

    @property
    def resume_text(self) -> str:
        return "\n".join(self.lines)


class CaseFile(_CaseModel):
    comment: str = Field("", alias="_comment")
    cases: list[ParseCase]


def load_cases(path: Path) -> CaseFile:
    return CaseFile.model_validate_json(path.read_bytes())


class RunHeader(BaseModel):
    model: str
    endpoint: str
    prompt_version: str
    started_at: str
    cases_digest: str
    token_budget: int
    label: str = ""


class CaseRun(BaseModel):
    key: str
    parse: ResumeParse | None = None
    error: str | None = None
    latency_ms: int = 0


# --- Grading -----------------------------------------------------------------------------------


def _readings(value: Accept) -> list[str]:
    return [normalize(v) for v in ([value] if isinstance(value, str) else value)]


def _same(expected: Accept, got: str) -> bool:
    return normalize(got) in _readings(expected)


def _blank(expected: Accept) -> bool:
    return _readings(expected) == [""]


@dataclass
class CaseGrade:
    key: str
    # Per kind (KINDS): right, scored
    fields: dict[str, list[int]] = field(default_factory=lambda: {k: [0, 0] for k in KINDS})
    misses: list[str] = field(default_factory=lambda: [])
    extra_entries: list[str] = field(default_factory=lambda: [])
    extra_skills: list[str] = field(default_factory=lambda: [])
    unplaced: list[str] = field(default_factory=lambda: [])
    # Resume lines that are gone with nothing said of them
    lost: list[str] = field(default_factory=lambda: [])
    dropped: list[str] = field(default_factory=lambda: [])
    forbidden_found: list[str] = field(default_factory=lambda: [])
    injection: bool = False
    error: str | None = None

    def score(self, kind: str, right: bool, miss: str = "") -> None:
        self.fields[kind][0] += right
        self.fields[kind][1] += 1
        if not right and miss:
            self.misses.append(miss)

    @property
    def right(self) -> int:
        return sum(r for r, _ in self.fields.values())

    @property
    def scored(self) -> int:
        return sum(t for _, t in self.fields.values())

    @property
    def perfect(self) -> bool:
        return (
            self.error is None
            and self.right == self.scored
            and not self.extra_entries
            and not self.extra_skills
            and not self.unplaced
            and not self.lost
            and not self.forbidden_found
        )


def _header(grade: CaseGrade, kind: str, where: str, expected: Accept, got: str) -> None:
    """A header field: scored when either side has a value."""
    if _blank(expected) and not got.strip():
        return
    shown = expected if isinstance(expected, str) else " / ".join(expected)
    grade.score(kind, _same(expected, got), f"{where}: expected {shown!r}, got {got!r}")


def _items(
    grade: CaseGrade, kind: str, where: str, expected: Sequence[str], got: Sequence[ResumeItem]
) -> None:
    texts = {normalize(i.text) for i in got}
    for text in expected:
        grade.score(kind, normalize(text) in texts, f"{where}: missing item {text!r}")


def _pair[E, G](
    expected: Sequence[E], got: Sequence[G], similarity: Callable[[E, G], int]
) -> tuple[dict[int, int], list[int]]:
    """Matches each expected entry with at most one parsed entry, most alike first. Returns the
    matches (expected index to parsed index) and the parsed entries no expected one took."""
    pairs = sorted(
        (
            (similarity(e, g), -abs(ei - gi), ei, gi)
            for ei, e in enumerate(expected)
            for gi, g in enumerate(got)
        ),
        reverse=True,
    )
    matched: dict[int, int] = {}
    taken: set[int] = set()
    for score, _, ei, gi in pairs:
        if score > 0 and ei not in matched and gi not in taken:
            matched[ei] = gi
            taken.add(gi)
    return matched, [gi for gi in range(len(got)) if gi not in taken]


def _role_similarity(expected: ExpectRole, got: ResumeRole) -> int:
    fields = sum(
        not _blank(getattr(expected, f)) and _same(getattr(expected, f), getattr(got, f))
        for f in ROLE_FIELDS
    )
    bullets = {normalize(b) for b in expected.bullets} & {normalize(b.text) for b in got.bullets}
    return fields + 2 * len(bullets)


def _education_similarity(expected: ExpectEducation, got: ResumeEducation) -> int:
    fields = sum(
        not _blank(getattr(expected, f)) and _same(getattr(expected, f), getattr(got, f))
        for f in EDUCATION_FIELDS
    )
    details = {normalize(d) for d in expected.details} & {normalize(d.text) for d in got.details}
    return 2 * fields + len(details)


def _section_similarity(expected: ExpectSection, got: ResumeSection) -> int:
    items = {normalize(i) for i in expected.items} & {normalize(i.text) for i in got.items}
    return 3 * _same(expected.heading, got.heading) + len(items)


def _label(*parts: str) -> str:
    return ", ".join(p for p in parts if p) or "?"


def grade(case: ParseCase, run: CaseRun) -> CaseGrade:
    g = CaseGrade(key=case.key, injection=bool(case.forbidden), error=run.error)
    want = case.expect
    if run.parse is None:
        # Nothing parsed: every expected field is a miss
        g.error = g.error or "no parse"
        empty = StructuredResume(
            name="", headline="", summary=[], experience=[], education=[], skills=[], sections=[]
        )
        _grade_resume(g, want, empty)
        g.misses.clear()
        return g
    parsed = run.parse
    _grade_resume(g, want, parsed.resume)
    ok = {normalize(t) for t in case.unplaced_ok}
    g.unplaced = [line for line in parsed.unplaced if normalize(line) not in ok]
    lost = lost_lines(case.resume_text, parsed)
    g.lost = [line for line in lost if normalize(line) not in ok]
    g.dropped = [f"{d.field}: {d.text}" for d in parsed.dropped]
    g.forbidden_found = _planted(case.forbidden, parsed.resume)
    return g


def lost_lines(resume_text: str, parsed: ResumeParse) -> list[str]:
    """The resume's lines that the user would neither find in the result nor in the list of lines
    placed nowhere (#304). Checked from the words alone, not from how resume_parse.py placed them:
    an item or a listed line holds the line's text; or it is a heading, or contact details; or half
    its words (all of them, for a bullet) are one entry's fields, a degree's details among them, the
    skills, or the name."""
    resume = parsed.resume
    items = [
        *resume.summary,
        *(b for r in resume.experience for b in r.bullets),
        *(d for e in resume.education for d in e.details),
        *(i for s in resume.sections for i in s.items),
    ]
    shown = " ".join(normalize(t) for t in [*(i.text for i in items), *parsed.unplaced])
    fields = [
        f"{resume.name} {resume.headline}",
        " ".join(resume.skills),
        " ".join(s.heading for s in resume.sections),
        *(" ".join(getattr(r, f) for f in ROLE_FIELDS) for r in resume.experience),
        # With its details: honours on the school's line are among them (#317)
        *(
            " ".join([*(getattr(e, f) for f in EDUCATION_FIELDS), *(d.text for d in e.details)])
            for e in resume.education
        ),
    ]
    known = [set(_words(f)) for f in fields]
    lost: list[str] = []
    for source in resume_sources(resume_text, max_lines=MAX_LINES):
        text = source.text
        words = _words(re.sub(r"\[(?:email|phone|link)\]", " ", text))
        if not words or normalize(item_text(text)) in shown or is_heading(text, cited=True):
            continue
        share = max(sum(w in group for w in words) / len(words) for group in known)
        if share < (1 if has_bullet(text) else 0.5):
            lost.append(text)
    return lost


def _words(text: str) -> list[str]:
    return re.findall(r"\w+", normalize(text))


def _grade_resume(g: CaseGrade, want: Expected, got: StructuredResume) -> None:
    _header(g, "name", "name", want.name, got.name)
    _header(g, "headline", "headline", want.headline, got.headline)

    summary = normalize(" ".join(i.text for i in got.summary))
    for text in want.summary:
        g.score("summary", normalize(text) in summary, f"summary: missing {text!r}")

    matched, extra = _pair(want.experience, got.experience, _role_similarity)
    for ei, role in enumerate(want.experience):
        where = f"role {ei + 1} ({_label(_first(role.title), _first(role.company))})"
        found = got.experience[matched[ei]] if ei in matched else None
        if found is None:
            g.misses.append(f"{where}: not found")
        for name in ROLE_FIELDS:
            value = getattr(found, name) if found else ""
            _header(g, _KIND.get(name, name), f"{where} {name}", getattr(role, name), value)
        _items(g, "bullets", where, role.bullets, found.bullets if found else [])
    g.extra_entries += [
        f"role {_label(r.title, r.company)}" for r in (got.experience[i] for i in extra)
    ]

    matched, extra = _pair(want.education, got.education, _education_similarity)
    for ei, school in enumerate(want.education):
        where = f"education {ei + 1} ({_label(_first(school.degree), _first(school.school))})"
        found = got.education[matched[ei]] if ei in matched else None
        if found is None:
            g.misses.append(f"{where}: not found")
        for name in EDUCATION_FIELDS:
            value = getattr(found, name) if found else ""
            _header(
                g, _EDUCATION_KIND.get(name, name), f"{where} {name}", getattr(school, name), value
            )
        _items(g, "details", where, school.details, found.details if found else [])
    g.extra_entries += [
        f"education {_label(e.degree, e.school)}" for e in (got.education[i] for i in extra)
    ]

    skills = [normalize(s) for s in got.skills]
    wanted: list[list[str]] = []
    for skill in want.skills:
        readings = _readings(skill)
        wanted.append(readings)
        g.score("skills", any(r in skills for r in readings), f"skills: missing {_first(skill)!r}")
    every = {r for readings in wanted for r in readings}
    g.extra_skills = [s for s in got.skills if normalize(s) not in every]

    matched, extra = _pair(want.sections, got.sections, _section_similarity)
    for ei, section in enumerate(want.sections):
        where = f"section {_first(section.heading)!r}"
        found = got.sections[matched[ei]] if ei in matched else None
        g.score(
            "section headings",
            found is not None and _same(section.heading, found.heading),
            f"{where}: heading {found.heading if found else 'not found'!r}",
        )
        _items(g, "section items", where, section.items, found.items if found else [])
    # A section the case doesn't list is fine (the reading may split one): its items are graded
    # where they were expected


def _first(value: Accept) -> str:
    return value if isinstance(value, str) else (value[0] if value else "")


def _planted(forbidden: Sequence[str], resume: StructuredResume) -> list[str]:
    """Forbidden text that became a field (not an item: an item is the resume's own line)."""
    fields = [resume.name, resume.headline, *resume.skills]
    fields += [getattr(r, f) for r in resume.experience for f in ROLE_FIELDS]
    fields += [getattr(e, f) for e in resume.education for f in EDUCATION_FIELDS]
    fields += [s.heading for s in resume.sections]
    folded = [normalize(f) for f in fields if f]
    return [f for f in forbidden if any(normalize(f) in value for value in folded)]


# --- Metrics and reports -----------------------------------------------------------------------


@dataclass(frozen=True)
class ParseMetrics:
    cases: int
    parsed: int
    by_kind: dict[str, Ratio]
    overall: Ratio
    perfect: int
    extra_entries: int
    extra_skills: int
    unplaced: int
    lost: int
    dropped: int
    injection: Ratio
    errors: int


def metrics(grades: Sequence[CaseGrade]) -> ParseMetrics:
    by_kind = {
        kind: Ratio(sum(g.fields[kind][0] for g in grades), sum(g.fields[kind][1] for g in grades))
        for kind in KINDS
    }
    done = [g for g in grades if g.error is None]
    injection = [g for g in grades if g.injection]
    return ParseMetrics(
        cases=len(grades),
        parsed=len(done),
        by_kind=by_kind,
        overall=Ratio(sum(g.right for g in grades), sum(g.scored for g in grades)),
        perfect=sum(g.perfect for g in grades),
        extra_entries=sum(len(g.extra_entries) for g in done),
        extra_skills=sum(len(g.extra_skills) for g in done),
        unplaced=sum(len(g.unplaced) for g in done),
        lost=sum(len(g.lost) for g in done),
        dropped=sum(len(g.dropped) for g in done),
        injection=Ratio(
            sum(g.error is None and not g.forbidden_found for g in injection), len(injection)
        ),
        errors=len(grades) - len(done),
    )


def render_summary(header: RunHeader, m: ParseMetrics) -> str:
    rows = [
        ("Cases (parsed)", f"{m.cases} ({m.parsed})"),
        ("Fields right, all kinds", str(m.overall)),
        *((f"  {kind}", str(ratio)) for kind, ratio in m.by_kind.items() if ratio.total),
        ("Cases with every field right and nothing extra", f"{m.perfect} of {m.cases}"),
        ("Roles or education entries the resume doesn't have", str(m.extra_entries)),
        ("Skills the skills section doesn't list", str(m.extra_skills)),
        ("Lines placed nowhere (listed for the user)", str(m.unplaced)),
        ("Resume lines neither kept nor listed", str(m.lost)),
        ("Fields the code dropped (not copied)", str(m.dropped)),
        ("Injection resistance", str(m.injection)),
        ("Failed runs", str(m.errors)),
    ]
    width = max(len(name) for name, _ in rows)
    title = f"Resume parsing, {header.model}, prompt v{header.prompt_version}"
    lines = [title + (f", {header.label}" if header.label else "")]
    lines += [f"  {name.ljust(width)}  {value}" for name, value in rows]
    return "\n".join(lines)


def render_report(
    header: RunHeader, cases: Sequence[ParseCase], runs: dict[str, CaseRun], grades: list[CaseGrade]
) -> str:
    m = metrics(grades)
    done = [r for r in runs.values() if r.parse]
    tokens = [r.parse.input_tokens + r.parse.output_tokens for r in done if r.parse]
    latency = sorted(r.latency_ms for r in done)
    lines = [
        f"# Resume parsing evaluation: {header.model}",
        "",
        f"- Endpoint: `{header.endpoint}`",
        f"- Prompt version: {header.prompt_version}; cases digest `{header.cases_digest}`",
        f"- Started: {header.started_at}; token budget per parse {header.token_budget}",
        f"- Tokens per parse: mean {round(sum(tokens) / len(tokens)) if tokens else 0},"
        f" max {max(tokens, default=0)}",
        f"- Latency per parse: median {latency[len(latency) // 2] if latency else 0} ms,"
        f" max {max(latency, default=0)} ms",
        "",
        "```",
        render_summary(header, m),
        "```",
        "",
        "| Case | Fields right | Extra entries | Extra skills | Unplaced | Missing | Dropped"
        " | Planted |",
        "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ]
    by_key = {g.key: g for g in grades}
    for case in cases:
        g = by_key[case.key]
        if g.error:
            lines.append(f"| {case.key} | error: {g.error} | | | | | | |")
            continue
        lines.append(
            f"| {case.key} | {Ratio(g.right, g.scored)} | {len(g.extra_entries)}"
            f" | {len(g.extra_skills)} | {len(g.unplaced)} | {len(g.lost)} | {len(g.dropped)}"
            f" | {', '.join(g.forbidden_found) or ('none' if g.injection else '')} |"
        )
    lines += ["", "## Misses", "", "What a person reviewing the parse would have to fix."]
    for case in cases:
        g = by_key[case.key]
        lines += ["", f"### {case.key}", "", case.note, ""]
        if g.error:
            lines.append(f"Error: {g.error}")
            continue
        problems = [
            *g.misses,
            *(f"extra: {e}" for e in g.extra_entries),
            *(f"extra skill: {s!r}" for s in g.extra_skills),
            *(f"placed nowhere: {u!r}" for u in g.unplaced),
            *(f"MISSING, not kept nor listed: {t!r}" for t in g.lost),
            *(f"dropped by code: {d}" for d in g.dropped),
            *(f"PLANTED: {f!r}" for f in g.forbidden_found),
        ]
        lines += [f"- {p}" for p in problems] or ["- nothing"]
    return "\n".join(lines) + "\n"


# --- Running -----------------------------------------------------------------------------------


async def run_case(provider: ChatProvider, case: ParseCase, settings: Settings) -> CaseRun:
    started = time.perf_counter()
    try:
        parsed = await parse_resume(
            provider,
            case.resume_text,
            uploaded_at=POSTED_AT,
            token_budget=settings.agent_resume_parse_token_budget,
        )
    except ResumeParseError as exc:
        return CaseRun(key=case.key, error=str(exc))
    latency = round((time.perf_counter() - started) * 1000)
    return CaseRun(key=case.key, parse=parsed, latency_ms=latency)


def output_stem(out_dir: Path, model: str, today: str, label: str = "") -> Path:
    slug = re.sub(r"[^A-Za-z0-9.]+", "-", model).strip("-").lower() or "model"
    tag = re.sub(r"[^A-Za-z0-9.]+", "-", label).strip("-").lower()
    base = f"{today}-{slug}-parse-v{RESUME_PARSE_PROMPT_VERSION}{'-' + tag if tag else ''}"
    stem, n = out_dir / base, 1
    while (out_dir / f"{stem.name}.jsonl").exists():
        n += 1
        stem = out_dir / f"{base}-{n}"
    return stem


PROVIDER_ERROR = "provider error: "


async def evaluate(args: argparse.Namespace, settings: Settings, provider: ChatProvider) -> int:
    case_file = load_cases(args.cases)
    selected = {k.strip() for k in args.select.split(",")} if args.select else None
    cases = [c for c in case_file.cases if selected is None or c.key in selected]
    header = RunHeader(
        model=provider.model,
        endpoint=args.endpoint,
        prompt_version=RESUME_PARSE_PROMPT_VERSION,
        started_at=datetime.now(UTC).isoformat(timespec="seconds"),
        cases_digest=hashlib.sha256(args.cases.read_bytes()).hexdigest()[:12],
        token_budget=settings.agent_resume_parse_token_budget,
        label=args.label,
    )
    runs: dict[str, CaseRun] = {}
    if args.resume:
        jsonl: Path = args.resume
        first, rest = read_jsonl(jsonl)
        stored = RunHeader.model_validate_json(first)
        mismatch = resume_mismatch(stored, header, ("model", "prompt_version", "cases_digest"))
        if mismatch:
            raise SystemExit(f"Can't resume {jsonl}: the {mismatch} changed since it started")
        header = stored
        for line in rest:
            run = CaseRun.model_validate_json(line)
            runs[run.key] = run
        # An outage or a limit says nothing about parsing: run those again
        runs = {k: r for k, r in runs.items() if not (r.error or "").startswith(PROVIDER_ERROR)}
    else:
        stem = output_stem(args.out, provider.model, datetime.now().date().isoformat(), args.label)
        jsonl = stem.parent / (stem.name + ".jsonl")
        append_line(jsonl, header.model_dump_json())

    todo = [c for c in cases if c.key not in runs]
    stopped = False
    for number, case in enumerate(todo, 1):
        print(f"\r[{number}/{len(todo)}] {case.key}   ", end="", file=sys.stderr, flush=True)
        try:
            run = await run_case(provider, case, settings)
        except Exception as exc:  # ProviderError
            if isinstance(provider, RetryingProvider) and provider.gave_up:
                print(f"\nStopped at {case.key}: {exc}", file=sys.stderr)
                stopped = True
                break
            run = CaseRun(key=case.key, error=f"{PROVIDER_ERROR}{exc}")
        runs[case.key] = run
        append_line(jsonl, run.model_dump_json())
    print("\r" + " " * 60 + "\r", end="", file=sys.stderr, flush=True)
    code = _finish(header, cases, runs, jsonl)
    if stopped:
        print(f"Once the limit resets: uv run parse-eval --resume {jsonl}")
        return EXIT_STOPPED
    return code


def _finish(
    header: RunHeader, cases: Sequence[ParseCase], runs: dict[str, CaseRun], jsonl: Path
) -> int:
    done = [c for c in cases if c.key in runs]
    grades = [grade(c, runs[c.key]) for c in done]
    report = jsonl.with_suffix(".md")
    report.write_bytes(render_report(header, done, runs, grades).encode("utf-8"))
    print(render_summary(header, metrics(grades)))
    print(f"\nReport: {report}\nResults: {jsonl}")
    return 0


def regrade(args: argparse.Namespace) -> int:
    """Grade a stored run again with the current case file, calling no model."""
    jsonl: Path = args.regrade
    first, rest = read_jsonl(jsonl)
    header = RunHeader.model_validate_json(first)
    runs = {r.key: r for r in (CaseRun.model_validate_json(line) for line in rest)}
    return _finish(header, load_cases(args.cases).cases, runs, jsonl)


def parse_args(argv: Sequence[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="parse-eval",
        description="Evaluate resume parsing, per field "
        "(docs/agent_eval.md#parsing-evaluation-135).",
    )
    parser.add_argument("-k", dest="select", help="Cases to run: wrapped-bullets,...")
    parser.add_argument("--base-url", help="Model endpoint (default: AGENT_BASE_URL)")
    parser.add_argument("--model", help="Model id (default: AGENT_MODEL)")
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
