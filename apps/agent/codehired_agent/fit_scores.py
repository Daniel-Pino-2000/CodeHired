"""The code half of "never invent a score" for the chat (#259): every fit score in an answer must be
one score_fit returned, for that job, in the same request.

A model that ranks jobs can still write a score no tool gave: live, gpt-oss-120b scored four jobs
and ranked five, the fifth with a made-up 37. So after the model answers, code reads the scores
the answer gives and checks each against the request's tool results:

* a score is a number in a score column of a Markdown table ("Fit", "Score", "Fit score"), or a
  number written as one: `72/100`, `72 % match`, `fit score 72`, `scores 72`;
* the job it belongs to is the job the line names, by company or title, from the jobs the
  request's tools returned (search_jobs, get_job, list_applications, score_fit). When a line names
  several jobs, a score goes with the nearest one before it; when it names none, with the job
  named above it in its paragraph ("**Company:** Acme" then "**Score:** 72/100");
* the score holds when score_fit returned that number for that job. A score on a line that names
  no known job holds when some score_fit result of the request had that number.

A score of an earlier answer in the conversation (the history the client sends) may be repeated:
it was checked when it was given.

What doesn't hold is repaired in place, without another model call: a job score_fit scored gets
the score it returned, a job it never scored gets "not scored", and a note under the answer says
scores were corrected. The trajectory records each one (`unverified_scores`), and the eval's
`scores_from_tools` check runs the same check on the model's own answer.
"""

import json
import re
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal

from pydantic import BaseModel

NOT_SCORED = "not scored"
NO_SCORE = "no score"
REPAIR_NOTE = (
    "_Note: CodeHired corrected fit scores in this answer that its fit scoring didn't return._"
)

# A table's separator row: | --- | :---: |
_SEPARATOR = re.compile(r"^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$")
_SCORE_HEADER = re.compile(r"\b(fit|score|match)\b", re.I)
# "Matched skills", "Level match" and "Missing skills" are not the score
_NOT_SCORE_HEADER = re.compile(
    r"skill|reason|level|workplace|missing|gap|why|note|location|salary", re.I
)
# A score is a whole number from 0 to 100, not part of 3.5, 1,000, $90 or 2026
_NUMBER = r"(?<![\d.,$])(\d{1,3})(?![\d]|[.,]\d)"
_SUFFIX = re.compile(r"\s*(?:/\s*100\b|%|\s+out of 100\b)")
_CELL_NUMBER = re.compile(_NUMBER)
_WRITTEN = (
    # 72/100, 72 out of 100
    re.compile(_NUMBER + r"(?=\s*/\s*100\b|\s+out of 100\b)", re.I),
    # 72% fit, 72 % match
    re.compile(_NUMBER + r"(?=\s*%\s*(?:fit|match)\b)", re.I),
    # fit score 72, score: 72, scored 72, scores a 72, fit of 72
    re.compile(
        r"\b(?:fit(?:\s+score)?|scores?|scored|scoring)\b[*_`]*\s*"
        r"(?:of|is|was|=|:|-|–|—|at|with)?\s*(?:an?\s+)?[*_`]*\s*" + _NUMBER,
        re.I,
    ),
)
# After "score 3": "of 5 technologies", "skills", "years": a count, not a score
_COUNT_AFTER = re.compile(
    r"\s*(?:of\b|out of (?!100)|technolog|skills?\b|years?\b|jobs?\b|steps?\b|tools?\b)", re.I
)
# A blank line or a rule (---, ***) ends a paragraph
_RULE = re.compile(r"^\s*([-*_])(\s*\1){2,}\s*$")
_SENTENCE_END = re.compile(r"([.!?;])\s+")
_DASHES = re.compile(r"[‐‑‒–—―]")
_MARKUP = re.compile(r"[*_`]")
_SPACES = re.compile(r"\s+")
_COMPANY_SUFFIX = re.compile(r",?\s+(inc|llc|ltd|corp|co|gmbh)\.?$", re.I)


@dataclass(frozen=True)
class KnownJob:
    id: str
    title: str
    company: str


@dataclass
class ToolFacts:
    """What a request's tools said about jobs: their names, and the scores score_fit gave."""

    jobs: dict[str, KnownJob] = field(default_factory=lambda: {})
    # Job id -> its score (None: score_fit had nothing to compare)
    scores: dict[str, int | None] = field(default_factory=lambda: {})

    def add(self, tool: str, result: Mapping[str, Any] | str) -> None:
        """One successful tool result: its structured content, or its text."""
        data = _as_data(result)
        if tool == "get_job" and isinstance(result, str):
            self._add_job_text(result)
            return
        if data is None:
            return
        if tool == "search_jobs":
            for job in _dicts(data.get("jobs")):
                self._add_job(job.get("id"), job.get("title"), job.get("company"))
        elif tool == "list_applications":
            for app in _dicts(data.get("applications")):
                self._add_job(app.get("job_id"), app.get("title"), app.get("company"))
        elif tool == "score_fit":
            # Tools v16 answer {results: [...]}; earlier versions one result
            results = _dicts(data.get("results")) if "results" in data else [data]
            for fit in results:
                job_id, value = fit.get("job_id"), fit.get("score")
                if isinstance(job_id, str) and (value is None or isinstance(value, int)):
                    self.scores[job_id] = value

    def _add_job(self, job_id: object, title: object, company: object) -> None:
        if isinstance(job_id, str) and isinstance(title, str) and isinstance(company, str):
            self.jobs[job_id] = KnownJob(job_id, title, company)

    def _add_job_text(self, text: str) -> None:
        # get_job's text: "Job <id>: <title>" then "Company: <company>"
        head = re.match(r"Job (\S+): (.+)\nCompany: (.+)", text)
        if head:
            self._add_job(head.group(1), head.group(2).strip(), head.group(3).strip())


Problem = Literal["not_scored", "wrong_score", "unknown_score"]


class UnverifiedScore(BaseModel):
    """A score the answer gave that no score_fit result backs."""

    problem: Problem
    # The number the answer gave
    said: int
    # The job the line names, when the check could tell
    job_id: str | None = None
    job: str = ""
    # What score_fit returned for it, when it scored that job
    score: int | None = None
    line: str


@dataclass(frozen=True)
class ScoreClaim:
    """A score in an answer: the number's span (with any /100 or %), and the span of the text that
    names its job (its table row, line or sentence)."""

    value: int
    start: int
    end: int
    context_start: int
    context_end: int
    # Where its paragraph starts: a score on a line that names no job ("**Score:** 72/100" under
    # "**Company:** Acme") goes with the job named above it in the paragraph
    block_start: int


def score_claims(answer: str) -> list[ScoreClaim]:
    claims: dict[int, ScoreClaim] = {}
    columns: list[int] | None = None
    previous: str | None = None
    offset = block = 0
    for line in answer.split("\n"):
        line_end = offset + len(line)
        is_row = line.lstrip().startswith("|")
        if not line.strip() or _RULE.match(line):
            block = line_end + 1
        if is_row and _SEPARATOR.match(line) and previous is not None:
            columns = [
                i
                for i, (text, _, _) in enumerate(_cells(previous))
                if _SCORE_HEADER.search(text) and not _NOT_SCORE_HEADER.search(text)
            ]
        elif is_row and columns:
            cells = _cells(line)
            for index in columns:
                if index < len(cells):
                    text, start, _ = cells[index]
                    number = _CELL_NUMBER.search(text)
                    if number:
                        _keep(claims, line, offset, line_end, start + number.start(1), offset)
        elif not is_row:
            columns = None
        for pattern in _WRITTEN:
            for match in pattern.finditer(line):
                if not _COUNT_AFTER.match(line, match.end(1)):
                    # In prose a score goes with the jobs its sentence names; a row is one job
                    first, last = (0, len(line)) if is_row else _sentence(line, match.start(1))
                    # A table row is one job: its scores never go with the row above
                    start = offset if is_row else block
                    _keep(claims, line, offset, line_end, match.start(1), start, first, last)
        previous = line if is_row else None
        offset = line_end + 1
    return sorted(claims.values(), key=lambda c: c.start)


def unverified_scores(
    answer: str, facts: ToolFacts, earlier: Iterable[str] = ()
) -> list[tuple[ScoreClaim, UnverifiedScore]]:
    """The answer's scores that the request's score_fit results don't back. `earlier` are the
    conversation's earlier answers, whose scores may be repeated."""
    claims = score_claims(answer)
    if not claims:
        return []
    repeated = {c.value for text in earlier for c in score_claims(text)}
    returned = {v for v in facts.scores.values() if v is not None}
    found: list[tuple[ScoreClaim, UnverifiedScore]] = []
    for claim in claims:
        line = answer[claim.context_start : claim.context_end]
        candidates = _named_jobs(line, claim.start - claim.context_start, facts.jobs.values())
        line_start = answer.rfind("\n", 0, claim.start) + 1
        if not candidates and claim.block_start < line_start:
            # The lines above in its paragraph, not the sentences before it on its own line
            above = answer[claim.block_start : line_start]
            candidates = _named_jobs(above, len(above), facts.jobs.values())
        scored = [j for j in candidates if j.id in facts.scores]
        if any(facts.scores[j.id] == claim.value for j in scored):
            continue
        if scored:
            job = scored[0] if len(scored) == 1 else None
            found.append(
                (
                    claim,
                    UnverifiedScore(
                        problem="wrong_score",
                        said=claim.value,
                        job_id=job.id if job else None,
                        job=_label(job) if job else "",
                        score=facts.scores[job.id] if job else None,
                        line=line.strip(),
                    ),
                )
            )
        elif candidates:
            if claim.value in repeated:
                continue
            job = candidates[0] if len(candidates) == 1 else None
            found.append(
                (
                    claim,
                    UnverifiedScore(
                        problem="not_scored",
                        said=claim.value,
                        job_id=job.id if job else None,
                        job=_label(job) if job else "",
                        line=line.strip(),
                    ),
                )
            )
        elif claim.value not in returned | repeated:
            found.append(
                (
                    claim,
                    UnverifiedScore(problem="unknown_score", said=claim.value, line=line.strip()),
                )
            )
    return found


def repair(answer: str, found: Sequence[tuple[ScoreClaim, UnverifiedScore]]) -> str:
    """The answer with each unverified score replaced, and a note saying so."""
    if not found:
        return answer
    text = answer
    for claim, problem in sorted(found, key=lambda f: f[0].start, reverse=True):
        start, end, value = claim.start, claim.end, NOT_SCORED
        if problem.problem == "wrong_score" and problem.job_id is not None:
            if problem.score is None:
                value = NO_SCORE
            else:
                # 72/100 stays x/100: only the number changes
                end, value = start + len(str(claim.value)), str(problem.score)
        text = text[:start] + value + text[end:]
    return text.rstrip() + "\n\n" + REPAIR_NOTE


def _keep(
    claims: dict[int, ScoreClaim],
    line: str,
    line_start: int,
    line_end: int,
    at: int,
    block_start: int,
    first: int = 0,
    last: int | None = None,
) -> None:
    """Keeps the score at `at` in the line; `first` and `last` bound the text that names its
    job (by default the whole line)."""
    number = _CELL_NUMBER.match(line, at)
    if number is None:
        return
    value = int(number.group(1))
    if value > 100:
        return
    end = number.end(1)
    suffix = _SUFFIX.match(line, end)
    if suffix:
        end = suffix.end()
    start = line_start + at
    context_end = line_end if last is None else line_start + last
    claims.setdefault(
        start,
        ScoreClaim(value, start, line_start + end, line_start + first, context_end, block_start),
    )


def _sentence(line: str, at: int) -> tuple[int, int]:
    """The bounds of the sentence around `at`. "Sr." or "Inc." in a job's name ends none."""
    first, last = 0, len(line)
    for stop in _SENTENCE_END.finditer(line):
        word = re.search(r"(\w+)\W*$", line[: stop.start() + 1])
        if stop.group(1) == "." and word and len(word.group(1)) <= 3 and word.group(1)[0].isupper():
            continue
        if stop.end() <= at:
            first = stop.end()
        elif stop.start() >= at:
            last = stop.start()
            break
    return first, last


def _cells(row: str) -> list[tuple[str, int, int]]:
    """A table row's cells: text, start and end in the row."""
    cells: list[tuple[str, int, int]] = []
    bars = [i for i, ch in enumerate(row) if ch == "|"]
    starts = bars if row.lstrip().startswith("|") else [-1, *bars]
    for i, bar in enumerate(starts):
        end = starts[i + 1] if i + 1 < len(starts) else len(row)
        if i + 1 == len(starts) and not row[bar + 1 :].strip():
            break
        cells.append((row[bar + 1 : end], bar + 1, end))
    return cells


def _normal(text: str) -> str:
    text = _DASHES.sub("-", text)
    text = _MARKUP.sub("", text)
    return _SPACES.sub(" ", text).strip().lower()


def _mentions(line: str, name: str) -> list[int]:
    """Where `name` occurs in the line as whole words (positions in the normalized line)."""
    name = _normal(name)
    if len(name) < 3:
        return []
    pattern = re.compile(r"(?<!\w)" + re.escape(name) + r"(?!\w)")
    return [m.end() for m in pattern.finditer(line)]


def _named_jobs(line: str, at: int, jobs: Iterable[KnownJob]) -> list[KnownJob]:
    """The jobs a line names, best first: the ones named by title and company, else by either;
    when several are named at different places, the nearest before `at`."""
    normal = _normal(line)
    point = len(_normal(line[:at]))
    named: list[tuple[int, int, KnownJob]] = []
    for job in jobs:
        company = _COMPANY_SUFFIX.sub("", job.company)
        by_company = _mentions(normal, company)
        by_title = _mentions(normal, job.title) or _mentions(normal, _short_title(job.title))
        if not by_company and not by_title:
            continue
        strength = (2 if by_company else 0) + (1 if by_title else 0)
        positions = by_company + by_title
        before = [p for p in positions if p <= point]
        distance = point - max(before) if before else len(normal) + min(positions) - point
        named.append((strength, distance, job))
    if not named:
        return []
    best = max(s for s, _, _ in named)
    strongest = [(d, j) for s, d, j in named if s == best]
    nearest = min(d for d, _ in strongest)
    return [j for d, j in strongest if d == nearest]


def _short_title(title: str) -> str:
    """'Backend Engineer (Python)' -> 'Backend Engineer': answers often drop the brackets."""
    return re.sub(r"\s*\(.*?\)\s*", " ", title).strip()


def _label(job: KnownJob) -> str:
    return f"{job.title} at {job.company}"


def _as_data(result: Mapping[str, Any] | str) -> Mapping[str, Any] | None:
    if not isinstance(result, str):
        return result
    try:
        data = json.loads(result)
    except ValueError:
        return None
    return data if isinstance(data, dict) else None  # pyright: ignore[reportUnknownVariableType]


def _dicts(value: object) -> list[dict[str, Any]]:
    if not isinstance(value, list):
        return []
    return [v for v in value if isinstance(v, dict)]  # pyright: ignore[reportUnknownVariableType]
