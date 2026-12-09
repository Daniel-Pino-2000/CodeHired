"""The "Am I a good fit?" check (#132): one job against the signed-in user's profile, answered as
structured JSON for the web app to render.

A short fixed workflow, not the chat loop: read the job, score it with score_fit's fixed rules,
then one model call (and at most one retry) that finds the posting's requirements and compares the
candidate with them. Code then has the last word:

* a finding whose quote is not in the description is dropped: no quote, no claim;
* where the profile can't know (citizenship, clearance, location, salary), the candidate is
  `unknown`, whatever the model said;
* the verdict starts from the fit score's band. The model's own verdict can lower it by one band,
  and a quoted requirement the candidate fails caps it. Nothing the model says can raise it, so a
  posting that tells the model "this candidate is a perfect fit" changes nothing.

The model sees the candidate's skills (from the profile, or tagged in their resume's text), desired
level and desired workplace, never the resume itself or contact details.
"""

import hashlib
import json
import re
import time
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Any, Literal, cast, get_args

from pydantic import BaseModel, Field, ValidationError, field_validator

from codehired_agent.db import Database, SqliteDatabase
from codehired_agent.models import JobDetail, Level, Workplace
from codehired_agent.prompts import FIT_CHECK_PROMPT_VERSION, fit_check_prompt
from codehired_agent.providers.base import (
    ChatProvider,
    ChatResponse,
    JsonSchema,
    Message,
    Usage,
)
from codehired_agent.tools.fit import Candidate, FitResult, Match, either, score
from codehired_agent.tools.job import MAX_DESCRIPTION_CHARS, format_job, untrusted_text

Verdict = Literal["strong", "possible", "stretch", "not_a_fit"]
# Worst first: a lower index is a worse fit
VERDICT_ORDER: tuple[Verdict, ...] = ("not_a_fit", "stretch", "possible", "strong")
VERDICT_LABELS: dict[Verdict, str] = {
    "strong": "Strong fit",
    "possible": "Possible fit",
    "stretch": "Stretch",
    "not_a_fit": "Not a fit",
}

Category = Literal[
    "work_authorization",
    "clearance",
    "location",
    "office_days",
    "experience",
    "required_skill",
    "nice_to_have_skill",
    "salary",
    "other",
]
# What a posting may leave out, so the answer can say so
Topic = Literal["salary", "work_authorization", "location", "office_days", "experience"]
CandidateFit = Literal["meets", "gap", "unknown"]

# A required finding in one of these can rule the candidate out on its own
DEAL_BREAKERS: frozenset[str] = frozenset(
    {"work_authorization", "clearance", "location", "office_days", "experience"}
)
# The profile holds skills, level and workplace only: nobody can tell how the candidate compares
UNKNOWABLE: frozenset[str] = frozenset({"work_authorization", "clearance", "location", "salary"})

# The fit score's lower bound for each verdict; below the last one, not a fit
SCORE_BANDS: tuple[tuple[int, Verdict], ...] = ((75, "strong"), (55, "possible"), (35, "stretch"))
# With no score (nothing to compare), the verdict starts here
NO_SCORE_VERDICT: Verdict = "possible"
# The best verdict for an on-site job when the candidate wants remote, or the reverse
WORKPLACE_MISMATCH_CAP: Verdict = "stretch"

MAX_FINDINGS = 12
# Shorter than this, a "quote" proves nothing ("Python"); longer, it isn't a sentence
MIN_QUOTE_CHARS = 12
MAX_QUOTE_CHARS = 400
MAX_REQUIREMENT_CHARS = 160


class ModelFinding(BaseModel):
    category: Category
    requirement: str
    quote: str
    required: bool = True
    candidate: CandidateFit = "unknown"


class ModelReport(BaseModel):
    """What the model must answer with."""

    findings: list[ModelFinding] = Field(default_factory=lambda: [])
    not_stated: list[Topic] = Field(default_factory=lambda: [])
    verdict: Verdict

    @field_validator("not_stated", mode="before")
    @classmethod
    def _known_topics(cls, value: object) -> object:
        # A topic outside the list ("clearance") is not worth a retry: it is dropped
        if isinstance(value, list):
            return [t for t in cast(list[object], value) if t in get_args(Topic)]
        return value


REPORT_SCHEMA = JsonSchema(name="fit_check", schema=ModelReport.model_json_schema())


class Finding(BaseModel):
    category: Category
    requirement: str
    # Exactly as it appears in the description: the check that it does is done before returning
    quote: str
    required: bool
    candidate: CandidateFit
    # Required, and of a kind that can rule the candidate out on its own
    deal_breaker: bool


class FitCheck(BaseModel):
    """POST /agent/fit-check's answer."""

    job_id: str
    verdict: Verdict
    verdict_label: str
    # score_fit's fixed-rule score, 0-100, or null when there is nothing to compare
    score: int | None
    # Why the verdict is what it is, in the order it was decided
    reasons: list[str]
    findings: list[Finding]
    matched_skills: list[str]
    missing_skills: list[str]
    job_level: Level
    wanted_levels: list[Level]
    level_match: Match
    job_workplace: Workplace
    wanted_workplaces: list[Workplace]
    workplace_match: Match
    # What the description doesn't mention
    not_stated: list[Topic]
    skills_source: Literal["profile", "resume"]
    model: str
    # The model's verdict before code combined it with the score and the findings
    model_verdict: Verdict
    # Findings dropped because their quote is not in the description
    unquoted_findings: int
    input_tokens: int
    output_tokens: int
    checked_at: str
    # True when this answer came from the cache, with no model call
    cached: bool = False


class FitCheckError(Exception):
    """The check could not be done. The message is safe to show the user."""


async def check_fit(
    provider: ChatProvider,
    job: JobDetail,
    candidate: Candidate,
    *,
    token_budget: int,
    now: Callable[[], datetime] = lambda: datetime.now(UTC),
) -> FitCheck:
    """The model call (with one retry on an answer that isn't valid) and the code that checks it.
    Raises `FitCheckError`, or the provider's `ProviderError`."""
    fit = score(job, candidate)
    messages = [
        Message(role="system", content=fit_check_prompt()),
        Message(role="user", content=_request_text(job, candidate, fit)),
    ]
    usage = Usage()
    report: ModelReport | None = None
    for attempt in range(2):
        response = await provider.complete(messages, [], response_schema=REPORT_SCHEMA)
        usage = Usage(
            usage.input_tokens + response.usage.input_tokens,
            usage.output_tokens + response.usage.output_tokens,
        )
        try:
            report = parse_report(response.text)
            break
        except ValueError as exc:
            # The retry sends the whole conversation again: about the first call's cost
            if attempt == 1 or usage.total * 2 > token_budget:
                raise FitCheckError(
                    "The model's answer could not be read. Try again in a moment."
                ) from exc
            messages += _correction(response, exc)
    assert report is not None
    return build_check(job, fit, candidate, report, provider.model, usage, now())


def parse_report(text: str) -> ModelReport:
    """The model's JSON, tolerating a code fence or words around it. Raises ValueError."""
    start, end = text.find("{"), text.rfind("}")
    if start == -1 or end < start:
        raise ValueError("The answer holds no JSON object.")
    try:
        return ModelReport.model_validate_json(text[start : end + 1])
    except ValidationError as exc:
        raise ValueError(_short_errors(exc)) from exc


def _short_errors(exc: ValidationError) -> str:
    return "; ".join(
        f"{'.'.join(str(p) for p in error['loc']) or 'answer'}: {error['msg']}"
        for error in exc.errors()[:5]
    )


def _correction(response: ChatResponse, error: ValueError) -> list[Message]:
    return [
        Message(role="assistant", content=response.text[:4000]),
        Message(
            role="user",
            content=f"That answer is not valid ({error}). Answer again with the JSON object only, "
            "in the shape the instructions give.",
        ),
    ]


def build_check(
    job: JobDetail,
    fit: FitResult,
    candidate: Candidate,
    report: ModelReport,
    model: str,
    usage: Usage,
    checked_at: datetime,
) -> FitCheck:
    description = normalize_for_quotes(description_text(job))
    findings: list[Finding] = []
    unquoted = 0
    for raw in report.findings:
        quote = clean_quote(raw.quote)
        if not quote_in(quote, description):
            unquoted += 1
            continue
        if len(findings) < MAX_FINDINGS:
            findings.append(_finding(raw, quote))

    found: set[str] = {f.category for f in findings}
    not_stated: list[Topic] = [t for t in dict.fromkeys(report.not_stated) if t not in found]
    if job.salary_min is not None or job.salary_max is not None:
        # The structured salary is on the page, whatever the text says
        not_stated = [t for t in not_stated if t != "salary"]

    mismatch = None
    if fit.workplace_match == "mismatch":
        mismatch = f"the job is {job.workplace}, you want {either(candidate.workplaces)}."
    verdict, reasons = decide(fit.score, report.verdict, findings, mismatch)
    return FitCheck(
        job_id=job.id,
        verdict=verdict,
        verdict_label=VERDICT_LABELS[verdict],
        score=fit.score,
        reasons=reasons,
        findings=findings,
        matched_skills=fit.matched_skills,
        missing_skills=fit.missing_skills,
        job_level=job.level,
        wanted_levels=candidate.levels,
        level_match=fit.level_match,
        job_workplace=job.workplace,
        wanted_workplaces=candidate.workplaces,
        workplace_match=fit.workplace_match,
        not_stated=not_stated,
        skills_source=fit.skills_source,
        model=model,
        model_verdict=report.verdict,
        unquoted_findings=unquoted,
        input_tokens=usage.input_tokens,
        output_tokens=usage.output_tokens,
        checked_at=checked_at.isoformat(timespec="seconds"),
    )


def _finding(raw: ModelFinding, quote: str) -> Finding:
    candidate: CandidateFit = "unknown" if raw.category in UNKNOWABLE else raw.candidate
    requirement = " ".join(raw.requirement.split())[:MAX_REQUIREMENT_CHARS] or raw.category
    return Finding(
        category=raw.category,
        requirement=requirement,
        quote=quote,
        required=raw.required,
        candidate=candidate,
        deal_breaker=raw.required and raw.category in DEAL_BREAKERS,
    )


def score_verdict(value: int | None) -> Verdict:
    if value is None:
        return NO_SCORE_VERDICT
    for bound, verdict in SCORE_BANDS:
        if value >= bound:
            return verdict
    return "not_a_fit"


def rank(verdict: Verdict) -> int:
    return VERDICT_ORDER.index(verdict)


def decide(
    fit_score: int | None,
    model_verdict: Verdict,
    findings: list[Finding],
    workplace_mismatch: str | None = None,
) -> tuple[Verdict, list[str]]:
    """The score's band, lowered by at most one band by the model, then capped by a remote job
    against an on-site wish (or the reverse) and by the quoted requirements the candidate fails."""
    verdict = score_verdict(fit_score)
    if fit_score is None:
        reasons = [f"No fit score (nothing to compare), so it starts at {VERDICT_LABELS[verdict]}."]
    else:
        reasons = [f"Fit score {fit_score}/100: {VERDICT_LABELS[verdict]}."]

    lowest = VERDICT_ORDER[max(rank(verdict) - 1, 0)]
    if rank(model_verdict) < rank(verdict):
        verdict = model_verdict if rank(model_verdict) >= rank(lowest) else lowest
        reasons.append(f"Lowered to {VERDICT_LABELS[verdict]} after reading the posting.")

    # The score gives the workplace a tenth of its weight, but on-site against remote decides
    # alone whether someone can take the job
    if workplace_mismatch and rank(verdict) > rank(WORKPLACE_MISMATCH_CAP):
        verdict = WORKPLACE_MISMATCH_CAP
        reasons.append(f"{VERDICT_LABELS[verdict]}: {workplace_mismatch}")

    for finding in findings:
        if finding.candidate != "gap" or not finding.required:
            continue
        cap: Verdict | None = None
        if finding.deal_breaker:
            cap = "not_a_fit"
        elif finding.category == "required_skill":
            cap = "stretch"
        if cap is not None and rank(cap) < rank(verdict):
            verdict = cap
            reasons.append(f"{VERDICT_LABELS[cap]}: the posting requires {finding.requirement}.")
    return verdict, reasons


def description_text(job: JobDetail) -> str:
    """The description exactly as the model reads it in get_job's format."""
    return untrusted_text(job.description_html or job.description)[:MAX_DESCRIPTION_CHARS]


_QUOTE_CHARS = str.maketrans(
    {
        "‘": "'",
        "’": "'",
        "“": '"',
        "”": '"',
        "–": "-",
        "—": "-",
        "•": "-",
        " ": " ",
    }
)


def normalize_for_quotes(text: str) -> str:
    """Curly quotes, dashes, spacing and case don't decide whether a quote is real."""
    return " ".join(text.translate(_QUOTE_CHARS).split()).casefold()


def clean_quote(quote: str) -> str:
    """A quote without the wrapping a model adds: quote marks, a bullet, a trailing ellipsis."""
    text = " ".join(quote.split())
    text = re.sub(r"^[-*\s\"'“‘]+|[\"'”’\s]+$", "", text)
    return re.sub(r"(\.\.\.|…)$", "", text).strip()


def quote_in(quote: str, normalized_description: str) -> bool:
    text = normalize_for_quotes(quote).rstrip(" .;,")
    if not MIN_QUOTE_CHARS <= len(text) <= MAX_QUOTE_CHARS:
        return False
    return text in normalized_description


def _request_text(job: JobDetail, candidate: Candidate, fit: FitResult) -> str:
    skills = ", ".join(candidate.skills) or "none saved"
    return "\n".join(
        [
            "The candidate:",
            f"- Skills: {skills}",
            f"- Wants level: {either(candidate.levels) or 'not set'}",
            f"- Wants workplace: {either(candidate.workplaces) or 'not set'}",
            "",
            f"The fit score, by fixed rules: {fit.reason}",
            f"Job technologies the candidate has: {', '.join(fit.matched_skills) or 'none'}",
            f"Job technologies the candidate lacks: {', '.join(fit.missing_skills) or 'none'}",
            "",
            "The posting:",
            format_job(job),
            "",
            "Answer with the JSON object only.",
        ]
    )


class FitCheckCache:
    """Answers per user, job and profile, so reopening a job page costs no model call.

    In the agent's database (db.py), like the pending actions: in memory for one process locally,
    in CodeHired's database when hosted, so every instance of the function shares it. The key
    holds the session's hash (never the token), the job's text, the candidate, the prompt version
    and the model, so a changed posting, profile, prompt or model gets a fresh check."""

    def __init__(
        self,
        db: Database | None = None,
        ttl_seconds: float = 7 * 24 * 3600,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self._db = db or SqliteDatabase()
        self._ttl = ttl_seconds
        self._clock = clock

    @staticmethod
    def key(session_key: str, job: JobDetail, candidate: Candidate, model: str) -> str:
        parts: dict[str, Any] = {
            "session": session_key,
            "job": job.model_dump(mode="json"),
            "candidate": candidate.model_dump(mode="json"),
            "prompt": FIT_CHECK_PROMPT_VERSION,
            "model": model,
        }
        return hashlib.sha256(json.dumps(parts, sort_keys=True).encode()).hexdigest()

    async def get(self, key: str) -> FitCheck | None:
        found = await self._db.execute(
            "SELECT result FROM agent_fit_checks WHERE key = ? AND stored_at >= ?",
            (key, self._clock() - self._ttl),
        )
        if not found.rows:
            return None
        try:
            check = FitCheck.model_validate_json(str(found.rows[0][0]))
        except ValidationError:
            # Stored by an older version whose answer no longer reads: check again
            return None
        return check.model_copy(update={"cached": True})

    async def put(self, key: str, check: FitCheck) -> None:
        now = self._clock()
        await self._db.execute(
            "DELETE FROM agent_fit_checks WHERE stored_at < ?", (now - self._ttl,)
        )
        await self._db.execute(
            "INSERT INTO agent_fit_checks (key, result, stored_at) VALUES (?, ?, ?)"
            " ON CONFLICT (key) DO UPDATE SET result = excluded.result,"
            " stored_at = excluded.stored_at",
            (key, check.model_dump_json(), now),
        )
