"""The "Am I a good fit?" check (#132): one job against the signed-in user's profile, answered as
structured JSON for the web app to render.

Two steps (#151), so a posting costs one model call in its life, not one per user:

1. **Per job, once (model):** `extract_requirements` reads the posting, with no candidate in the
   prompt, and lists its requirements (work authorization, clearance, location, office days, years
   of experience, skills, salary in the text). Code drops a finding whose quote is not in the
   description: no quote, no claim. `RequirementsStore` keeps the result per job, description hash
   and prompt version, so every user who opens the posting reuses it, and only a changed
   description or a new prompt reads it again.
2. **Per user, every time (code):** `compare` scores the job with score_fit's fixed rules and judges
   each requirement against the profile's skills, levels and workplaces. Instant, free and the
   same answer every time:

   * skills: the technologies a finding names (tagged with the dictionary that tags jobs) against
     the candidate's skills. A finding that names none is met when it names one of the profile's
     other skills ("Figma", #187), and `unknown` otherwise: never a gap, so the verdict and score
     stay dictionary-only;
   * experience: the fewest years the posting asks for against the profile's years of experience
     or, when it has none, the most the candidate's wanted levels usually mean (`LEVEL_MAX_YEARS`);
   * office days: a gap for a candidate who only wants remote work. For one who wants hybrid but
     not onsite (#241), met by a hybrid schedule ("three days a week"), a gap for full-time office
     work ("5 days a week", "fully on-site") and `unknown` when the requirement doesn't say;
   * location (#171): the one US state a requirement names against the state in the profile's
     location, for a candidate open to working on site. Another state is a gap; the same state, a
     city, or anything unread stays `unknown`;
   * citizenship, clearance, salary and anything else: `unknown`, since the profile can't know.

   The verdict starts from the fit score's band, and a quoted requirement the candidate fails
   caps it. A required one the profile can't answer is no gap, but a good verdict then only holds
   "if you meet these" (#319), and a posting with no technologies gets no score. Nothing the
   posting says can raise it, so a posting that tells the model "this candidate is a perfect fit"
   changes nothing; and the model never sees the candidate at all.

   The daily digest (#134) runs this step for many users in the API, with a TypeScript port of
   `judge` and `decide` (apps/api/src/utils/requirements.ts). Both are tested against
   packages/shared/fit-check-vectors.json: change the rules in both and add a case there.
"""

import hashlib
import re
import time
from collections.abc import Callable, Sequence
from datetime import UTC, datetime
from typing import Literal, cast, get_args

from pydantic import BaseModel, Field, ValidationError, field_validator

from codehired_agent.db import Database, SqliteDatabase
from codehired_agent.models import JobDetail, Level, Workplace
from codehired_agent.prompts import FIT_CHECK_PROMPT_VERSION, fit_check_prompt
from codehired_agent.providers.base import (
    ChatProvider,
    JsonSchema,
    Message,
    ProviderTooLarge,
    Usage,
)
from codehired_agent.structured import read_answer, second_try
from codehired_agent.tools.fit import Candidate, Match, either, score
from codehired_agent.tools.job import MAX_DESCRIPTION_CHARS, format_job, untrusted_text
from codehired_agent.tools.search import US_STATES
from codehired_agent.tools.technologies import (
    tag_technologies,
    technology_mentions,
    technology_spans,
)

Verdict = Literal["strong", "possible", "stretch", "not_a_fit"]
# Worst first: a lower index is a worse fit
VERDICT_ORDER: tuple[Verdict, ...] = ("not_a_fit", "stretch", "possible", "strong")
VERDICT_LABELS: dict[Verdict, str] = {
    "strong": "Strong fit",
    "possible": "Possible fit",
    "stretch": "Stretch",
    "not_a_fit": "Not a fit",
}
# In place of "Possible fit" when the posting lists no technologies to score (#319)
NO_SCORE_LABEL = "Too little to score"
IF_YOU_MEET_THESE = ", if you meet these"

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
# The profile can't tell how the candidate compares (location only where a US state is read)
UNKNOWABLE: frozenset[str] = frozenset({"work_authorization", "clearance", "salary"})

# The most years of experience each level usually means (the prompt's guide before #151): a
# posting that asks for more than the candidate's most senior wanted level is a gap. Staff and lead
# have no ceiling
LEVEL_MAX_YEARS: dict[Level, int | None] = {
    "intern": 2,
    "junior": 2,
    "mid": 5,
    "senior": 8,
    "staff": None,
    "lead": None,
}
# Office days (#241): an onsite candidate takes any schedule, a hybrid one only a part-week one.
# Full time in the office: five days, every day, Monday to Friday, "fully on-site", "100% in office"
_AT_OFFICE = r"(?:on-?\s?site|in[- ](?:the\s+)?office|in[- ]person|at\s+(?:the|our)\s+office)"
FULL_TIME_OFFICE = re.compile(
    rf"\b(?:5|five)\s+days\b|\bevery\s*day\b|\bdaily\b|\bmonday\s*(?:through|to|-|–)\s*friday\b"
    rf"|\b(?:fully|full[- ]time|100\s?%)\s+{_AT_OFFICE}|{_AT_OFFICE}\s+(?:full[- ]time|100\s?%)",
    re.IGNORECASE,
)
# A part-week schedule: "hybrid", "three days a week", "2-3 days", "4 days in the office"
_FEW = r"(?:[1-4]|one|two|three|four)"
HYBRID_SCHEDULE = re.compile(
    rf"\bhybrid\b|\b{_FEW}(?:\s*(?:-|–|to|or)\s*{_FEW})?\s+days?\b", re.IGNORECASE
)
# "Python or Go", "React/Vue": having one of the skills a finding names is enough
OR_WORD = re.compile(r"\bor\b", re.IGNORECASE)


def has_alternatives(text: str) -> bool:
    """Whether the text offers a choice: "or", or a slash between two named technologies
    ("React/Vue"). A slash inside a term is no choice: CI/CD, TCP/IP, PL/SQL, A/B, I/O (#242)."""
    if OR_WORD.search(text):
        return True
    spans = technology_spans(text)
    ends = {end for _, end in spans}
    starts = {start for start, _ in spans}
    for slash in re.finditer(r"/", text):
        before = slash.start()
        while before > 0 and text[before - 1] == " ":
            before -= 1
        after = slash.end()
        while after < len(text) and text[after] == " ":
            after += 1
        if before in ends and after in starts:
            return True
    return False


# What stands between two technologies of one choice: "or" ("Python or Go", "Python (or Go)",
# "Python and/or Go", "Python or a language like Go") or a slash. "and" or a new clause ends it
_CHOICE = re.compile(
    r"^(?:\s+[\w+-]+){0,2}\s*[(,]?\s*or\b(?:\s+[^\s,;:.()]+){0,5}\s*$|^\s*/\s*$", re.IGNORECASE
)
_AND_OR = re.compile(r"\band\s*/\s*or\b", re.IGNORECASE)
_AND = re.compile(r"\band\b", re.IGNORECASE)
# A comma, or examples ("SQL databases such as PostgreSQL or MySQL"), carries a choice on
_CARRIES_ON = re.compile(
    r"^\s*,\s*$|^(?:\s+[\w-]+){0,2}\s*[(,]?\s*(?:such as|like|e\.g\.),?\s*$", re.IGNORECASE
)


def choices(text: str) -> list[set[str]]:
    """The groups of technologies a text offers a choice from: "Python, Go or Rust, and AWS" has
    one, of the first three (#301)."""
    groups: list[set[str]] = []
    group: set[str] = set()
    is_choice, last_end = False, 0
    for start, end, slug in technology_mentions(text):
        between = _AND_OR.sub("or", text[last_end:start])
        chooses = bool(_CHOICE.match(between)) and not _AND.search(between)
        if not group or not (chooses or _CARRIES_ON.match(between)):
            if is_choice:
                groups.append(group)
            group, is_choice = set[str](), False
        elif chooses:
            is_choice = True
        group.add(slug)
        last_end = end
    if is_choice:
        groups.append(group)
    return groups


# A US state in free text (#171): a full name in any case ("Texas", "new york"), or a code in
# capitals after a comma ("Grapevine, TX"), never alone, since "IN", "OR" and "ME" are words. A
# country code after a city ("Berlin, DE") reads as a state: at worst that leaves a finding
# `unknown`, or calls a gap someone who doesn't live there either
_STATE_BY_NAME = {name.lower(): code for code, name in US_STATES.items()}
STATE_NAME = re.compile(
    r"\b(?:(washington,?\s*d\.?\s*c)\b\.?|("
    + "|".join(
        re.escape(name).replace(r"\ ", r"\s+")
        for name in sorted(_STATE_BY_NAME, key=len, reverse=True)
    )
    + r"))\b",
    re.IGNORECASE,
)
STATE_CODE = re.compile(r",\s*([A-Z]{2})\b")
# A location requirement that only says where remote workers may live is left to office days
REMOTE = re.compile(r"\bremote\b", re.IGNORECASE)
ON_SITE = re.compile(r"\bon-?\s?site\b|\bin[- ]office\b|\boffice\b|\bhybrid\b", re.IGNORECASE)

# The fit score's lower bound for each verdict; below the last one, not a fit
SCORE_BANDS: tuple[tuple[int, Verdict], ...] = ((75, "strong"), (55, "possible"), (35, "stretch"))
# With no score (the posting lists no technologies), the verdict starts here
NO_SCORE_VERDICT: Verdict = "possible"
# The best verdict with no score for a level two or more steps from every wanted one. A score is
# already capped for it (fit.py's LEVEL_MISMATCH_CAP)
LEVEL_MISMATCH_VERDICT_CAP: Verdict = "stretch"
# The best verdict for an on-site job when the candidate wants remote, or the reverse
WORKPLACE_MISMATCH_CAP: Verdict = "stretch"

MAX_FINDINGS = 12
# Shorter than this, a "quote" proves nothing ("Python"); longer, it isn't a sentence
MIN_QUOTE_CHARS = 12
MAX_QUOTE_CHARS = 400
MAX_REQUIREMENT_CHARS = 160
# More than any posting asks for: a bigger number is a misread
MAX_YEARS = 30


class ModelFinding(BaseModel):
    category: Category
    requirement: str
    quote: str
    required: bool = True
    # Experience only: the fewest years the posting asks for
    years: int | None = None


class ModelReport(BaseModel):
    """What the model must answer with: the posting's requirements, with no candidate in sight."""

    # Required: an answer without it ("{}") would be stored as "no requirements" for every user
    findings: list[ModelFinding]
    not_stated: list[Topic] = Field(default_factory=lambda: [])

    @field_validator("not_stated", mode="before")
    @classmethod
    def _known_topics(cls, value: object) -> object:
        # A topic outside the list ("clearance") is not worth a retry: it is dropped
        if isinstance(value, list):
            return [t for t in cast(list[object], value) if t in get_args(Topic)]
        return value


REPORT_SCHEMA = JsonSchema(name="fit_check", schema=ModelReport.model_json_schema())


class Requirement(BaseModel):
    """One requirement of the posting, quoted from its description: the same for every user."""

    category: Category
    requirement: str
    # Exactly as it appears in the description: checked before it is stored
    quote: str
    required: bool
    years: int | None = None


class JobRequirements(BaseModel):
    """What the model read in one posting, stored per job, description and prompt version."""

    job_id: str
    description_hash: str
    prompt_version: str
    model: str
    requirements: list[Requirement]
    # What the description doesn't mention, by the model's reading
    not_stated: list[Topic]
    # Findings dropped because their quote is not in the description
    unquoted_findings: int
    input_tokens: int
    output_tokens: int
    extracted_at: str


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
    # score_fit's fixed-rule score, 0-100, or null when the job lists no technologies to compare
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
    # The model that read the posting, and the prompt it read it with (for feedback, #234)
    model: str
    prompt_version: str = FIT_CHECK_PROMPT_VERSION
    # Kept for the answer's shape: since #151 the model gives no verdict (it never sees the
    # candidate), so this is the fit score's band, before the requirements capped it
    model_verdict: Verdict
    # Findings dropped because their quote is not in the description
    unquoted_findings: int
    # What reading the posting cost, once for every user: nothing more is spent per user
    input_tokens: int
    output_tokens: int
    checked_at: str
    # True when the posting's requirements came from the store, with no model call
    cached: bool = False


class FitCheckError(Exception):
    """The check could not be done. The message is safe to show the user."""


TOO_LARGE = (
    "This posting is too long for the AI to read in one go. Read its requirements on the original "
    "posting."
)


async def check_fit(
    provider: ChatProvider,
    job: JobDetail,
    candidate: Candidate,
    *,
    token_budget: int,
    now: Callable[[], datetime] = lambda: datetime.now(UTC),
) -> FitCheck:
    """Both steps with no store in between, as the evaluations run them. Raises `FitCheckError`,
    or the provider's `ProviderError`."""
    requirements = await extract_requirements(provider, job, token_budget=token_budget, now=now)
    return compare(job, candidate, requirements, checked_at=now())


async def extract_requirements(
    provider: ChatProvider,
    job: JobDetail,
    *,
    token_budget: int,
    now: Callable[[], datetime] = lambda: datetime.now(UTC),
) -> JobRequirements:
    """The model call (with one retry on an answer that isn't valid) and the quote check. Raises
    `FitCheckError`, or the provider's `ProviderError`."""
    messages = [
        Message(role="system", content=fit_check_prompt()),
        Message(role="user", content=_request_text(job)),
    ]
    schema = REPORT_SCHEMA
    usage = Usage()
    report: ModelReport | None = None
    for attempt in range(2):
        try:
            response = await provider.complete(messages, [], response_schema=schema)
        except ProviderTooLarge as exc:
            raise FitCheckError(TOO_LARGE) from exc
        usage = Usage(
            usage.input_tokens + response.usage.input_tokens,
            usage.output_tokens + response.usage.output_tokens,
        )
        try:
            report = read_answer(response, parse_report)
            break
        except ValueError as exc:
            # The retry sends the whole conversation again: about the first call's cost
            if attempt == 1 or usage.total * 2 > token_budget:
                raise FitCheckError(
                    "The model's answer could not be read. Try again in a moment."
                ) from exc
            messages, schema = second_try(messages, schema, response, exc)
    assert report is not None
    return build_requirements(job, report, provider.model, usage, now())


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


def build_requirements(
    job: JobDetail, report: ModelReport, model: str, usage: Usage, extracted_at: datetime
) -> JobRequirements:
    """The model's findings whose quote is in the description, cleaned up: what gets stored."""
    description = normalize_for_quotes(description_text(job))
    requirements: list[Requirement] = []
    unquoted = 0
    for raw in report.findings:
        quote = clean_quote(raw.quote)
        if not quote_in(quote, description):
            unquoted += 1
            continue
        if len(requirements) < MAX_FINDINGS:
            requirements.append(_requirement(raw, quote))
    return JobRequirements(
        job_id=job.id,
        description_hash=description_hash(job),
        prompt_version=FIT_CHECK_PROMPT_VERSION,
        model=model,
        requirements=requirements,
        not_stated=list(dict.fromkeys(report.not_stated)),
        unquoted_findings=unquoted,
        input_tokens=usage.input_tokens,
        output_tokens=usage.output_tokens,
        extracted_at=extracted_at.isoformat(timespec="seconds"),
    )


def _requirement(raw: ModelFinding, quote: str) -> Requirement:
    requirement = " ".join(raw.requirement.split())[:MAX_REQUIREMENT_CHARS] or raw.category
    years = raw.years if raw.category == "experience" else None
    if years is not None and not 0 <= years <= MAX_YEARS:
        years = None
    return Requirement(
        category=raw.category,
        requirement=requirement,
        quote=quote,
        required=raw.required,
        years=years,
    )


def compare(
    job: JobDetail,
    candidate: Candidate,
    requirements: JobRequirements,
    *,
    checked_at: datetime,
    cached: bool = False,
) -> FitCheck:
    """The posting's stored requirements against one candidate, in code: no model call."""
    fit = score(job, candidate)
    findings = [
        Finding(
            category=r.category,
            requirement=r.requirement,
            quote=r.quote,
            required=r.required,
            candidate=judge(r, candidate),
            deal_breaker=r.required and r.category in DEAL_BREAKERS,
        )
        for r in requirements.requirements
    ]

    found: set[str] = {f.category for f in findings}
    not_stated: list[Topic] = [t for t in requirements.not_stated if t not in found]
    if job.salary_min is not None or job.salary_max is not None:
        # The structured salary is on the page, whatever the text says
        not_stated = [t for t in not_stated if t != "salary"]

    mismatch = None
    if fit.workplace_match == "mismatch":
        mismatch = f"the job is {job.workplace}, you want {either(candidate.workplaces)}."
    level_mismatch = None
    if fit.level_match == "mismatch":
        level_mismatch = f"the job is {job.level}, you want {either(candidate.levels)}."
    verdict, reasons = decide(fit.score, findings, mismatch, candidate, level_mismatch)
    return FitCheck(
        job_id=job.id,
        verdict=verdict,
        verdict_label=label_for(verdict, fit.score, findings),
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
        model=requirements.model,
        prompt_version=requirements.prompt_version,
        model_verdict=score_verdict(fit.score),
        unquoted_findings=requirements.unquoted_findings,
        input_tokens=requirements.input_tokens,
        output_tokens=requirements.output_tokens,
        checked_at=checked_at.isoformat(timespec="seconds"),
        cached=cached,
    )


def judge(requirement: Requirement, candidate: Candidate) -> CandidateFit:
    """How the candidate compares with one requirement, from their skills, levels and workplaces
    only: `unknown` wherever those can't tell."""
    category = requirement.category
    if category == "office_days":
        return _judge_office_days(requirement, candidate)
    if category == "experience":
        if requirement.years is not None and candidate.years_of_experience is not None:
            return "meets" if candidate.years_of_experience >= requirement.years else "gap"
        if requirement.years is None or not candidate.levels:
            # A degree, or nothing to compare with
            return "unknown"
        ceilings = [LEVEL_MAX_YEARS[level] for level in candidate.levels]
        if any(ceiling is None for ceiling in ceilings):
            return "meets"
        return "meets" if requirement.years <= max(c for c in ceilings if c is not None) else "gap"
    if category in ("required_skill", "nice_to_have_skill"):
        return _judge_skill(requirement, candidate)
    if category == "location":
        return _judge_location(requirement, candidate)
    # Citizenship, clearance, salary, anything else: the profile can't know
    return "unknown"


def _judge_skill(requirement: Requirement, candidate: Candidate) -> CandidateFit:
    """By the technologies the requirement itself names, and by its quote's only when it names none:
    a model may list "AWS" and "Terraform" one by one, each with the whole line as its quote, and
    the user who has AWS meets the first (#301). The quote still says when there is a choice."""
    text = f"{requirement.requirement} {requirement.quote}"
    skills = set(candidate.skills)
    named = set(tag_technologies(requirement.requirement))
    if not named:
        # "Figma", "Salesforce": met when the user lists it among their other skills (#187).
        # "Strong communication", "distributed systems": the profile can't tell
        if names_other_skill(requirement.requirement, candidate.other_skills):
            return "meets"
        named = set(tag_technologies(requirement.quote))
        if not named:
            return "meets" if names_other_skill(text, candidate.other_skills) else "unknown"
        have = named & skills
        return "meets" if have == named or (have and has_alternatives(text)) else "gap"
    have = named & skills
    if have == named or (have and has_alternatives(requirement.requirement)):
        return "meets"
    # "Python", quoting "Python or Go", is met by Go. A skill the quote doesn't name ("SQL", quoting
    # "PostgreSQL or MySQL") stands for the choice the quote gives
    quoted = set(tag_technologies(requirement.quote))
    offered = [group for group in choices(requirement.quote) if group & skills]
    if all(any(t in group or t not in quoted for group in offered) for t in named - have):
        return "meets"
    return "gap"


def _judge_office_days(requirement: Requirement, candidate: Candidate) -> CandidateFit:
    """Onsite takes any schedule; hybrid meets a part-week one, not full time in the office, and
    can't tell when the requirement gives none ("on-site in Boston"); remote only is a gap."""
    if not candidate.workplaces:
        return "unknown"
    if "onsite" in candidate.workplaces:
        return "meets"
    if "hybrid" not in candidate.workplaces:
        return "gap"
    text = f"{requirement.requirement} {requirement.quote}"
    if FULL_TIME_OFFICE.search(text):
        return "gap"
    return "meets" if HYBRID_SCHEDULE.search(text) else "unknown"


def names_other_skill(text: str, other_skills: list[str]) -> bool:
    """Whether `text` names one of the user's other skills, as a whole word in any case: "Figma"
    in "3+ years of Figma", never "Go" in "Google"."""
    return any(
        re.search(rf"(?<![a-z0-9]){re.escape(skill.strip())}(?![a-z0-9])", text, re.IGNORECASE)
        for skill in other_skills
        if skill.strip()
    )


def _judge_location(requirement: Requirement, candidate: Candidate) -> CandidateFit:
    """A gap only when the posting asks to be in one US state and the profile names another. A
    city is never compared, and a remote-only candidate is left to the office-days rule."""
    if candidate.workplaces == ["remote"]:
        return "unknown"
    text = f"{requirement.requirement} {requirement.quote}"
    if REMOTE.search(text) and not ON_SITE.search(text):
        return "unknown"
    wanted = us_state(text)
    where = us_state(candidate.location or "", alone=True)
    if wanted is None or where is None or wanted == where:
        return "unknown"
    return "gap"


def us_state(text: str, *, alone: bool = False) -> str | None:
    """The one US state `text` names, as a two-letter code; None for none or more than one.
    `alone`: the whole text may be a code in any case ("fl"), as a profile's location may be."""
    if alone and text.strip().upper() in US_STATES:
        return text.strip().upper()
    found: set[str] = set()
    for match in STATE_NAME.finditer(text):
        name = " ".join((match.group(2) or "").lower().split())
        found.add("DC" if match.group(1) else _STATE_BY_NAME[name])
    found.update(code for code in STATE_CODE.findall(text) if code in US_STATES)
    return found.pop() if len(found) == 1 else None


def score_verdict(value: int | None) -> Verdict:
    if value is None:
        return NO_SCORE_VERDICT
    for bound, verdict in SCORE_BANDS:
        if value >= bound:
            return verdict
    return "not_a_fit"


def rank(verdict: Verdict) -> int:
    return VERDICT_ORDER.index(verdict)


def unanswered(findings: Sequence[Finding]) -> list[Finding]:
    """The required findings the profile can't answer: not gaps (#187), but the candidate must
    meet them. A salary range is nothing to meet."""
    return [
        f for f in findings if f.required and f.candidate == "unknown" and f.category != "salary"
    ]


def label_for(verdict: Verdict, fit_score: int | None, findings: Sequence[Finding]) -> str:
    """The verdict in words: "Strong fit, if you meet these" while a required finding is
    unanswered, and "Too little to score" for a posting that can't be compared (#319)."""
    if verdict not in ("strong", "possible"):
        return VERDICT_LABELS[verdict]
    if fit_score is None:
        return NO_SCORE_LABEL
    return VERDICT_LABELS[verdict] + (IF_YOU_MEET_THESE if unanswered(findings) else "")


def decide(
    fit_score: int | None,
    findings: list[Finding],
    workplace_mismatch: str | None = None,
    candidate: Candidate | None = None,
    level_mismatch: str | None = None,
) -> tuple[Verdict, list[str]]:
    """The score's band, capped by a remote job against an on-site wish (or the reverse) and by the
    quoted requirements the candidate fails. A good verdict ends with the required ones the
    profile can't answer. With the candidate, a location or years gap also says
    what their profile has."""
    verdict = score_verdict(fit_score)
    if fit_score is None:
        reasons = ["No fit score: the posting names no technologies to compare with your skills."]
    else:
        reasons = [f"Fit score {fit_score}/100: {VERDICT_LABELS[verdict]}."]

    # The score gives the workplace a tenth of its weight, but on-site against remote decides
    # alone whether someone can take the job
    if workplace_mismatch and rank(verdict) > rank(WORKPLACE_MISMATCH_CAP):
        verdict = WORKPLACE_MISMATCH_CAP
        reasons.append(f"{VERDICT_LABELS[verdict]}: {workplace_mismatch}")

    if level_mismatch and rank(verdict) > rank(LEVEL_MISMATCH_VERDICT_CAP):
        verdict = LEVEL_MISMATCH_VERDICT_CAP
        reasons.append(f"{VERDICT_LABELS[verdict]}: {level_mismatch}")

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
            reasons.append(
                f"{VERDICT_LABELS[cap]}: the posting requires {finding.requirement}"
                f"{_profile_says(finding, candidate)}."
            )

    to_check = list(dict.fromkeys(f.requirement for f in unanswered(findings)))
    if to_check and verdict in ("strong", "possible"):
        reasons.append(f"Check first, your profile doesn't say: {'; '.join(to_check)}.")
    return verdict, reasons


def _profile_says(finding: Finding, candidate: Candidate | None) -> str:
    """'; your profile says Miami, FL': what the gap was judged against."""
    if candidate is None:
        return ""
    if finding.category == "location" and candidate.location:
        return f"; your profile says {' '.join(candidate.location.split())}"
    if finding.category == "experience" and candidate.years_of_experience is not None:
        years = candidate.years_of_experience
        return f"; your profile says {years} year{'' if years == 1 else 's'}"
    return ""


def description_text(job: JobDetail) -> str:
    """The description exactly as the model reads it in get_job's format."""
    return untrusted_text(job.description_html or job.description)[:MAX_DESCRIPTION_CHARS]


def description_hash(job: JobDetail) -> str:
    """What the stored requirements were read from: every quote comes from this text."""
    return hashlib.sha256(description_text(job).encode()).hexdigest()


_QUOTE_CHARS = str.maketrans(
    {
        "‘": "'",
        "’": "'",
        "“": '"',
        "”": '"',
        "–": "-",
        "—": "-",
        # Hyphens a model writes inside a word: "full‑stack" (#280)
        "\u2010": "-",
        "\u2011": "-",
        "\u2212": "-",
        "•": "-",
        "\u00a0": " ",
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


def _request_text(job: JobDetail) -> str:
    # No candidate: what the model reads is the same for every user, so its answer can be shared
    return "\n".join(["The posting:", format_job(job), "", "Answer with the JSON object only."])


class RequirementsStore:
    """The posting's requirements, read once and shared by every user who checks it (#151).

    In the agent's database (db.py), like the pending actions: in memory for one process locally,
    in CodeHired's database when hosted, so every instance of the function shares it. A row is
    found by the job, the hash of its description and the prompt version, so an edited posting or
    a new prompt gets a fresh reading. Any configured model's reading is reused: the model is
    stored for the record, not part of the key."""

    def __init__(
        self,
        db: Database | None = None,
        ttl_seconds: float = 30 * 24 * 3600,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self._db = db or SqliteDatabase()
        self._ttl = ttl_seconds
        self._clock = clock

    async def get(self, job: JobDetail) -> JobRequirements | None:
        found = await self._db.execute(
            "SELECT findings FROM agent_job_requirements WHERE job_id = ?"
            " AND description_hash = ? AND prompt_version = ? AND extracted_at >= ?",
            (job.id, description_hash(job), FIT_CHECK_PROMPT_VERSION, self._clock() - self._ttl),
        )
        if not found.rows:
            return None
        try:
            return JobRequirements.model_validate_json(str(found.rows[0][0]))
        except ValidationError:
            # Stored by an older version whose shape no longer reads: read the posting again
            return None

    async def put(self, requirements: JobRequirements) -> None:
        now = self._clock()
        # Expired rows, and this job's readings of an older description or prompt
        await self._db.execute(
            "DELETE FROM agent_job_requirements WHERE extracted_at < ?"
            " OR (job_id = ? AND (description_hash != ? OR prompt_version != ?))",
            (
                now - self._ttl,
                requirements.job_id,
                requirements.description_hash,
                requirements.prompt_version,
            ),
        )
        await self._db.execute(
            "INSERT INTO agent_job_requirements"
            " (job_id, description_hash, prompt_version, model, findings, extracted_at)"
            " VALUES (?, ?, ?, ?, ?, ?)"
            " ON CONFLICT (job_id, description_hash, prompt_version) DO UPDATE SET"
            " model = excluded.model, findings = excluded.findings,"
            " extracted_at = excluded.extracted_at",
            (
                requirements.job_id,
                requirements.description_hash,
                requirements.prompt_version,
                requirements.model,
                requirements.model_dump_json(),
                now,
            ),
        )
