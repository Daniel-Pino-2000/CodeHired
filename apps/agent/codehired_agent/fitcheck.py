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
     stay dictionary-only. A framework is never met by its language alone, and a skill the posting
     accepts another of the candidate's for is neither a gap nor part of the score (#357);
   * experience: the fewest years the posting asks for against the profile's years of experience
     or, when it has none, the most the candidate's wanted levels usually mean (`LEVEL_MAX_YEARS`);
   * a degree: its level and field against the education of the resume the user has reviewed
     (degrees.py, #362). The degrees a posting requires are one requirement, met by any of them;
   * office days: a gap for a candidate who only wants remote work. For one who wants hybrid but
     not onsite (#241), met by a hybrid schedule ("three days a week"), a gap for full-time office
     work ("5 days a week", "fully on-site") and `unknown` when the requirement doesn't say;
   * location (#171): the one US state a requirement names, or the job's own when it only names the
     office or its city (#358), against the state in the profile's location, for a candidate open to
     working on site. Another state is a gap; the same state is no promise ("check the commute"),
     and a city, or anything unread, stays `unknown`;
   * citizenship, permanent residence and sponsorship: against the work authorization the user chose
     to add to their profile (work_authorization.py, #358), `unknown` without one;
   * clearance, salary and anything else: `unknown`, since the profile can't know.

   Each finding says what it was compared with, or what the user can add so that it can be.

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
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass, field
from datetime import UTC, date, datetime
from typing import Literal, NamedTuple, cast, get_args

from pydantic import BaseModel, Field, ValidationError, field_validator

from codehired_agent.db import Database, SqliteDatabase
from codehired_agent.degrees import (
    NO_DEGREE_LISTED,
    NOT_READ,
    Asked,
    Education,
    after_hire,
    asked_by,
    either_years_or_degree,
    experience_instead,
    is_for_students,
    joined,
    joined_text,
    judge_degree,
)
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
    built_on,
    framework_names,
    tag_technologies,
    technology_label,
    technology_mentions,
)
from codehired_agent.work_authorization import LABELS as WORK_AUTHORIZATION_LABELS
from codehired_agent.work_authorization import judge_work_authorization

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


@dataclass
class Group:
    """Technologies a text lists together, and which of them it offers a choice of."""

    # In parts with a slash between: "React, Java/Kotlin" is React, and Java or Kotlin
    parts: list[list[str]] = field(default_factory=list[list[str]])
    # "Python, Go or Rust": any one of them all
    any_one: bool = False
    # Pairs with the word "or" between them
    either: set[frozenset[str]] = field(default_factory=set[frozenset[str]])

    def accepts(self, wanted: str, skills: set[str]) -> bool:
        """Whether one of `skills` will do in place of `wanted`. What a framework is built on won't
        ("Java/Spring Boot", "Python, Django or Flask": #357), unless the text says so in words
        ("C# or .NET")."""
        return any(
            slug in skills
            and (slug not in _bases(wanted) or frozenset((slug, wanted)) in self.either)
            for part in self.parts
            if self.any_one or (len(part) > 1 and (wanted in part or wanted not in self.slugs))
            for slug in part
        )

    @property
    def slugs(self) -> list[str]:
        return [slug for part in self.parts for slug in part]

    @property
    def is_choice(self) -> bool:
        return self.any_one or any(len(part) > 1 for part in self.parts)


def _bases(slug: str) -> frozenset[str]:
    return built_on().get(slug, frozenset())


def groups(text: str, also: Iterable[str] = frozenset()) -> list[Group]:
    """The technologies a text mentions, as it groups them: "Python, Go or Rust, and AWS" has a
    choice of the first three, then AWS (#301). `also`: see `technology_mentions`."""
    found: list[Group] = []
    last_end = 0
    for start, end, slug in technology_mentions(text, also):
        between = _AND_OR.sub("or", text[last_end:start])
        chooses = bool(_CHOICE.match(between)) and not _AND.search(between)
        if not found or not (chooses or _CARRIES_ON.match(between)):
            found.append(Group([[slug]]))
        elif chooses and not OR_WORD.search(between):
            found[-1].parts[-1].append(slug)
        else:
            if chooses:
                found[-1].any_one = True
                found[-1].either.add(frozenset((found[-1].parts[-1][-1], slug)))
            found[-1].parts.append([slug])
        last_end = end
    return found


# "JavaScript framework": asks for more than the language it names
FRAMEWORK_WORD = re.compile(r"\b(?:framework|librar(?:y|ie))s?\b", re.IGNORECASE)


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
# Working at the job's own place, whatever the text calls it: its state is the job's (#358)
AT_THE_JOB = re.compile(
    r"\bon-?\s?site\b|\boffices?\b|\bhybrid\b|\bin[- ]person\b|\bcommut(?:e|ing|able)\b",
    re.IGNORECASE,
)
# Moving there or going there now and then isn't living there
NOT_LIVING_THERE = re.compile(
    r"\brelocat|\btravel|\bvisit|\boccasional|\bquarterly\b|\btime\s?zones?\b", re.IGNORECASE
)
SAME_STATE = "same state, check the commute"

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


class Place(NamedTuple):
    """Where the job is, by its listing and not its description."""

    location: str
    workplace: Workplace


# What the check read: the source's whole posting, only its short preview, or the text the user
# pasted in its place (#359)
ReadFrom = Literal["posting", "preview", "pasted"]
Needs = Literal["resume_review", "resume_upload", "location", "work_authorization"]


class Compared(BaseModel):
    """What a requirement was compared with: "Your resume: BS in Computer Science"."""

    source: Literal["resume", "profile"]
    text: str


class Finding(BaseModel):
    category: Category
    requirement: str
    # Exactly as it appears in the description: the check that it does is done before returning
    quote: str
    required: bool
    candidate: CandidateFit
    # Required, and of a kind that can rule the candidate out on its own
    deal_breaker: bool
    compared: Compared | None = None
    # What the user can do so the check can answer: the resume they uploaded isn't reviewed yet, or
    # there is none (#362); or the part of the profile they left empty (#358)
    needs: Needs | None = None
    # A certification to earn once hired: nothing to have, or to check, before applying (#362)
    after_hire: bool = False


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
    read_from: ReadFrom = "posting"
    # A preview with nothing in it to compare: no model read it (#359)
    nothing_to_compare: bool = False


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


# What a quoted requirement says of each topic, whatever category the model gave it (#357): "Hybrid
# work schedule required" filed as a location still states the office days
_WORKPLACE = (
    r"\bhybrid\b(?!\s+(?:cloud|(?:mobile\s+)?apps?))|\bon-?\s?site\b"
    r"|\bin[- ]person\b|\b(?<!microsoft )(?<!ms )(?<!back )(?<!front )offices?\b(?!\s+365)"
    r"|\bdays?\s+(?:a|per|each)\s+week\b"
)
_STATED: dict[Topic, re.Pattern[str]] = {
    "office_days": re.compile(
        rf"{_WORKPLACE}|\b(?:fully|only|100\s?%)\s+remote\b"
        r"|\bremote[- ](?:only|first|role|position|job|work)\b",
        re.IGNORECASE,
    ),
    "work_authorization": re.compile(
        r"\bcitizen(?:s|ship)?\b|\bgreen\s+card|\bpermanent\s+residen|\bvisas?\s+(?:sponsor|status|transfer)"
        r"|\bsponsor(?:ship|ed)?\b(?:\s+[\w-]+){0,4}\s+visas?\b|\b(?:visa|immigration|employment)\s+sponsorship\b"
        r"|\bh-?1b\b|\bwork\s+(?:authori[sz]ation|permit|visa)\b"
        r"|\b(?:authori[sz]ed|eligible|right)\s+to\s+work\b",
        re.IGNORECASE,
    ),
    "experience": re.compile(
        r"\b(?:\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)\s*\+?"
        r"(?:\s*(?:-|–|to)\s*\d{1,2}\s*\+?)?(?:\s+or\s+more)?\s+years?\b(?!\s+(?:old|of\s+age))",
        re.IGNORECASE,
    ),
    "salary": re.compile(
        r"\bsalar(?:y|ies)\b|\bpay\s+(?:range|rate|is)\b|\b(?:base|hourly)\s+(?:pay|rate)\b"
        r"|[$€£]\s?\d[\d,.]*\s?k?\s*(?:(?:-|–|to)\s*[$€£]?\s?\d|/\s?(?:hr|hour|yr|year)"
        r"|(?:an?|per)\s+(?:hour|year)|annually)",
        re.IGNORECASE,
    ),
    "location": re.compile(
        r"\b(?:must|should|to)\s+(?:live|reside|be\s+(?:based|located))\b|\breside(?:s|nts?)?\s+(?:in|of)\b"
        r"|\brelocat(?:e|ion)\b|\bcommut(?:e|ing|able)\b|\btime\s?zones?\b",
        re.IGNORECASE,
    ),
}


def not_mentioned(
    topics: Sequence[Topic], findings: Sequence[Finding | Requirement]
) -> list[Topic]:
    """The topics the model found nothing on, without those a quoted requirement covers."""
    covered: set[str] = {f.category for f in findings}
    for f in findings:
        text = f"{f.requirement} {f.quote}"
        covered.update(topic for topic, pattern in _STATED.items() if pattern.search(text))
        # "On-site in Arlington, VA" says where too
        if ON_SITE.search(text) and us_state(text):
            covered.add("location")
    return [topic for topic in topics if topic not in covered]


def compare(
    job: JobDetail,
    candidate: Candidate,
    requirements: JobRequirements,
    *,
    checked_at: datetime,
    cached: bool = False,
    education: Education = NOT_READ,
    pasted: bool = False,
) -> FitCheck:
    """The posting's stored requirements against one candidate, in code: no model call.
    `education`: the degrees of the resume the user has reviewed. `pasted`: the job's description
    is the text the user pasted (pasted.py)."""
    place = Place(job.location, job.workplace)
    findings = findings_for(
        requirements.requirements, candidate, education, checked_at.date(), place
    )

    left_out = accepted_instead(
        job.title, description_text(job), job.technologies, findings, candidate.skills
    )
    needed = [t for t in job.technologies if t not in left_out]
    fit = score(job.model_copy(update={"technologies": needed}), candidate)
    not_stated: list[Topic] = not_mentioned(requirements.not_stated, requirements.requirements)
    if job.salary_min is not None or job.salary_max is not None:
        # The structured salary is on the page, whatever the text says
        not_stated = [t for t in not_stated if t != "salary"]

    mismatch = None
    if fit.workplace_match == "mismatch":
        mismatch = f"the job is {job.workplace}, you want {either(candidate.workplaces)}."
    level_mismatch = None
    if fit.level_match == "mismatch":
        level_mismatch = f"the job is {job.level}, you want {either(candidate.levels)}."
    verdict, reasons = decide(fit.score, findings, mismatch, level_mismatch)
    if left_out:
        # Job lists score a posting without its requirements, so theirs still counts these (#357)
        names = ", ".join(technology_label(t) or t for t in left_out)
        reasons.insert(
            1,
            f"Not counted as missing: {names}. The posting accepts another skill you have instead."
            " The score on a job list may be lower, because it counts every technology.",
        )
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
        read_from="pasted" if pasted else "preview" if job.preview_only else "posting",
    )


# What else a preview can say that the check compares or warns about: a clearance, a degree or
# certification, or a deal-breaker the topics of `_STATED` cover. Salary is nothing to meet
_ASKS_FOR = re.compile(
    r"\bclearances?\b|\bpolygraph\b|\bpublic\s+trust\b|\bTS/SCI\b"
    r"|\bdegrees?\b|\b(?:bachelor|master|associate)(?:'|’)?s\b|\bph\.?\s?d\b|\bdiploma\b"
    r"|\bcertifi(?:ed|cations?|cates?)\b|\blicen[sc]e[sd]?\b",
    re.IGNORECASE,
)
NOTHING_IN_PREVIEW = (
    "No fit score: this source shares only a short preview of the posting, and it names no skills "
    "or requirements to compare with your profile."
)
PASTE_THE_POSTING = (
    "For a full check, open the original posting, copy its description and paste it on this page."
)


def nothing_to_compare(job: JobDetail, candidate: Candidate) -> bool:
    """Whether a job is only a preview that names nothing the check could compare (#359): no
    technology, none of the user's other skills and none of the requirements it knows by their
    words. Reading it would cost a model call and tell the user nothing. When in doubt, no."""
    if not job.preview_only or job.technologies:
        return False
    text = f"{job.title}\n{description_text(job)}"
    return not (
        tag_technologies(text)
        or framework_names(text)
        or names_other_skill(text, candidate.other_skills)
        or _ASKS_FOR.search(text)
        or any(p.search(text) for topic, p in _STATED.items() if topic != "salary")
    )


def preview_check(job: JobDetail, candidate: Candidate, checked_at: datetime) -> FitCheck:
    """The answer for a preview with `nothing_to_compare`, with no model call: the level and the
    workplace of the listing, why there is no more and what to do about it."""
    unread = JobRequirements(
        job_id=job.id,
        description_hash=description_hash(job),
        prompt_version=FIT_CHECK_PROMPT_VERSION,
        model="",
        requirements=[],
        not_stated=[],
        unquoted_findings=0,
        input_tokens=0,
        output_tokens=0,
        extracted_at=checked_at.isoformat(timespec="seconds"),
    )
    check = compare(job, candidate, unread, checked_at=checked_at)
    return check.model_copy(
        update={
            "reasons": [NOTHING_IN_PREVIEW, *check.reasons[1:], PASTE_THE_POSTING],
            "nothing_to_compare": True,
        }
    )


def asks_for_degree(requirements: Sequence[Requirement]) -> bool:
    """Whether a posting asks for a degree, so the check needs the user's education."""
    return any(asked_by(r.category, r.requirement, r.quote) for r in requirements)


def findings_for(
    requirements: Sequence[Requirement],
    candidate: Candidate,
    education: Education,
    today: date,
    place: Place | None = None,
) -> list[Finding]:
    """Each requirement with how the candidate compares. The degrees a posting requires become one
    finding, where the first of them was, and so do the ones it would like (#362)."""
    # What is still to place, by the finding that will stand for it
    degrees: dict[tuple[bool, bool], list[tuple[Requirement, Asked]]] = {}
    places: list[Finding | tuple[bool, bool]] = []
    for r in requirements:
        if after_hire(r.category, r.requirement, r.quote):
            places.append(_finding(r, "unknown").model_copy(update=_AFTER_HIRE))
        elif asked := asked_by(r.category, r.requirement, r.quote):
            # Years beside a degree are a requirement of their own: "Bachelor's and 5+ years" isn't
            # met by "Bachelor's degree" being met
            key = (r.required, r.years is not None)
            if key not in degrees:
                degrees[key] = []
                places.append(key)
            degrees[key].append((r, asked))
        else:
            places.append(_judged(r, candidate, place))
    # "Master's, or a Bachelor's and 5+ years": the lowest level the posting takes
    lowest = min(
        (min(asked.levels) for key, group in degrees.items() if key[0] for _, asked in group),
        default=0,
    )
    return [
        _degree_finding(degrees[p], lowest, candidate, education, today)
        if isinstance(p, tuple)
        else p
        for p in places
    ]


_AFTER_HIRE = {"after_hire": True, "deal_breaker": False}


def _finding(requirement: Requirement, fit: CandidateFit) -> Finding:
    return Finding(
        category=requirement.category,
        requirement=requirement.requirement,
        quote=requirement.quote,
        required=requirement.required,
        candidate=fit,
        deal_breaker=requirement.required and requirement.category in DEAL_BREAKERS,
    )


# Best first
_FITS: tuple[CandidateFit, ...] = ("meets", "unknown", "gap")


def _best(*fits: CandidateFit) -> CandidateFit:
    return next(fit for fit in _FITS if fit in fits)


def _worst(*fits: CandidateFit) -> CandidateFit:
    return next(fit for fit in reversed(_FITS) if fit in fits)


def _degree_finding(
    group: list[tuple[Requirement, Asked]],
    lowest: int,
    candidate: Candidate,
    education: Education,
    today: date,
) -> Finding:
    """One finding for the degrees a posting accepts, quoting the one that decided it."""
    whole = joined([asked for _, asked in group])
    instead = any(experience_instead(text) for r, _ in group for text in (r.requirement, r.quote))
    judged: list[tuple[CandidateFit, Requirement, Compared | None]] = []
    for r, asked in group:
        # "Related Field", listed on its own, widens the fields beside it
        rank = min(asked.levels)
        alone = Asked({rank: whole.levels[rank]}, asked.no_level, asked.both)
        related = asked.levels[rank].related and len(asked.levels) == 1
        studying = is_for_students(f"{r.requirement} {r.quote}")
        answer = judge_degree(alone if related else asked, education, today, studying=studying)
        fit: CandidateFit = answer.fit
        if fit == "gap" and (instead or r.required and min(asked.levels) > lowest):
            # "Or equivalent experience" is never a gap, nor is a level the posting goes below
            fit = "unknown"
        by_degree = fit
        if r.years is not None:
            years = _judge_years(r.years, candidate)
            either = either_years_or_degree(r.requirement)
            fit = _best(fit, years) if either else _worst(fit, years)
        # Decided by the years: the degree says nothing about it
        compared = Compared(source="resume", text=answer.text) if answer.text else None
        judged.append((fit, r, compared if fit == by_degree else _years_compared(candidate)))
    fit, r, compared = min(judged, key=lambda j: _FITS.index(j[0]))
    category = next((g.category for g, _ in group if g.category == "experience"), r.category)
    needs = {"not_reviewed": "resume_review", "no_resume": "resume_upload"}
    return _finding(r, fit).model_copy(
        update={
            "category": category,
            "requirement": joined_text([g.requirement for g, _ in group]),
            "deal_breaker": r.required and category in DEAL_BREAKERS,
            "compared": compared,
            "needs": needs.get(education.status) if fit == "unknown" else None,
        }
    )


def _judged(requirement: Requirement, candidate: Candidate, place: Place | None) -> Finding:
    """The requirement's finding, with the user's side of it or what they can add to have one."""
    fit = judge(requirement, candidate, place)
    compared: Compared | None = None
    needs: Needs | None = None
    if requirement.category == "location":
        where = " ".join((candidate.location or "").split())
        wanted = _wanted_state(requirement, candidate, place)
        if where:
            same = wanted is not None and wanted == us_state(where, alone=True)
            compared = _in_profile(f"{where} ({SAME_STATE})" if same else where)
        elif wanted is not None:
            needs = "location"
    elif requirement.category == "work_authorization":
        _, answerable = judge_work_authorization(
            requirement.requirement, requirement.quote, candidate.work_authorization
        )
        if answerable and candidate.work_authorization:
            compared = _in_profile(WORK_AUTHORIZATION_LABELS[candidate.work_authorization])
        elif answerable:
            needs = "work_authorization"
    elif requirement.category == "experience" and requirement.years is not None:
        compared = _years_compared(candidate)
    elif requirement.category == "office_days" and candidate.workplaces:
        compared = _in_profile(either(candidate.workplaces))
    return _finding(requirement, fit).model_copy(update={"compared": compared, "needs": needs})


def _in_profile(text: str) -> Compared:
    return Compared(source="profile", text=text)


def _years_compared(candidate: Candidate) -> Compared | None:
    """What `_judge_years` read: the profile's years, or else the levels it wants."""
    years = candidate.years_of_experience
    if years is not None:
        return _in_profile(f"{years} year{'' if years == 1 else 's'}")
    return _in_profile(f"{either(candidate.levels)} level") if candidate.levels else None


def judge(
    requirement: Requirement, candidate: Candidate, place: Place | None = None
) -> CandidateFit:
    """How the candidate compares with one requirement, from their profile: `unknown` wherever that
    can't tell. `place`: the job's own, for a location the requirement doesn't name."""
    category = requirement.category
    if category == "office_days":
        return _judge_office_days(requirement, candidate)
    if category == "experience":
        # A degree is compared with the resume, in `findings_for`
        return _judge_years(requirement.years, candidate)
    if category in ("required_skill", "nice_to_have_skill"):
        return _judge_skill(requirement, candidate)
    if category == "location":
        return _judge_location(requirement, candidate, place)
    if category == "work_authorization":
        return judge_work_authorization(
            requirement.requirement, requirement.quote, candidate.work_authorization
        )[0]
    # Clearance, salary, anything else: the profile can't know
    return "unknown"


def _judge_years(years: int | None, candidate: Candidate) -> CandidateFit:
    if years is not None and candidate.years_of_experience is not None:
        return "meets" if candidate.years_of_experience >= years else "gap"
    if years is None or not candidate.levels:
        # Nothing to compare with
        return "unknown"
    ceilings = [LEVEL_MAX_YEARS[level] for level in candidate.levels]
    if any(ceiling is None for ceiling in ceilings):
        return "meets"
    return "meets" if years <= max(c for c in ceilings if c is not None) else "gap"


def _judge_skill(requirement: Requirement, candidate: Candidate) -> CandidateFit:
    """By the technologies the requirement itself names, and by its quote's only when it names none:
    a model may list "AWS" and "Terraform" one by one, each with the whole line as its quote, and
    the user who has AWS meets the first (#301). The quote still says when there is a choice. A
    framework is never met by what it is built on (#357)."""
    text = f"{requirement.requirement} {requirement.quote}"
    skills = set(candidate.skills)
    also = _hidden_frameworks(requirement.requirement, requirement.quote)
    named = _technologies(requirement.requirement, also)
    quoted = _technologies(requirement.quote, also)
    if not named:
        # "Figma", "Salesforce": met when the user lists it among their other skills (#187).
        # "Strong communication", "distributed systems": the profile can't tell
        if names_other_skill(requirement.requirement, candidate.other_skills):
            return "meets"
        if not quoted:
            return "meets" if names_other_skill(text, candidate.other_skills) else "unknown"
        return "meets" if _has_all(quoted, skills, text, also) else "gap"
    if FRAMEWORK_WORD.search(requirement.requirement):
        # "JavaScript framework", quoting "JS framework (Angular/React/Vue)": one of those
        frameworks = {t for t in quoted if _bases(t) & named}
        if frameworks and not frameworks & skills:
            return "gap"
    if _has_all(named, skills, requirement.requirement, also):
        return "meets"
    # "Python", quoting "Python or Go", is met by Go. A skill the quote doesn't name ("SQL", quoting
    # "PostgreSQL or MySQL") stands for the choice the quote gives
    offered = groups(requirement.quote, also)
    if all(
        any(group.accepts(t, skills) for group in offered if t in group.slugs or t not in quoted)
        for t in named - skills
    ):
        return "meets"
    return "gap"


def _has_all(asked: set[str], skills: set[str], text: str, also: set[str]) -> bool:
    """Whether the skills cover every technology asked for, or one of them when the text says "or"
    or puts a slash between two ("React/Vue", not "CI/CD", "PL/SQL" or "A/B": #242)."""
    have, lacking = asked & skills, asked - skills
    if not lacking:
        return True
    offered = groups(text, also)
    if not have or not (OR_WORD.search(text) or any(g.is_choice for g in offered)):
        return False
    for framework in lacking & built_on().keys():
        choices = [g for g in offered if g.is_choice and framework in g.slugs]
        if choices:
            if not any(group.accepts(framework, skills) for group in choices):
                return False
        elif not have & built_on().keys():
            # "React, Vue or similar": another framework will do, not a language
            return False
    return True


def _technologies(text: str, also: set[str]) -> set[str]:
    return set(tag_technologies(text)) | (framework_names(text) & also)


def _hidden_frameworks(requirement: str, quote: str) -> set[str]:
    """The frameworks a skill requirement names in words the dictionary leaves alone, since they
    mean other things elsewhere ("Java Spring", "Ruby on rails": #357). Read only next to a
    technology: in the requirement's own few words any one, in the quote what it is built on."""
    near = {*tag_technologies(requirement), *tag_technologies(quote)}
    if not near:
        return set()
    in_quote = {slug for slug in framework_names(quote) if _bases(slug) & near}
    return framework_names(requirement) | in_quote


def accepted_instead(
    title: str,
    description: str,
    technologies: Sequence[str],
    findings: Sequence[Finding],
    skills: Iterable[str],
) -> list[str]:
    """The job's technologies the candidate lacks and doesn't need: Vue for a candidate with React,
    when the posting only names it in "Angular/React/Vue" (#357). A finding the candidate meets must
    quote that choice, no finding they don't meet may name it, and every other mention in the title
    and description must be part of a choice too: Angular stays a gap when another line asks for
    "Angular 10+"."""
    have = set(skills) & set(technologies)
    quoted: set[str] = set()
    missing: set[str] = set()
    for f in findings:
        if f.category not in ("required_skill", "nice_to_have_skill"):
            continue
        also = _hidden_frameworks(f.requirement, f.quote)
        if f.candidate == "meets":
            quoted |= {t for g in groups(f.quote, also) for t in g.slugs if g.accepts(t, have)}
        else:
            # Some sources run lines together (".NETAngular 10+"), so the text alone can miss it
            missing |= _technologies(f.requirement, also)
    wanted = [t for t in technologies if t in quoted - missing - have]
    if not wanted:
        return []
    mentions = groups(f"{title}\n.\n{description}", set(wanted) & built_on().keys())
    left_out: list[str] = []
    for t in wanted:
        named = [group for group in mentions if t in group.slugs]
        if named and all(group.accepts(t, have) for group in named):
            left_out.append(t)
    return left_out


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


def _judge_location(
    requirement: Requirement, candidate: Candidate, place: Place | None
) -> CandidateFit:
    """A gap only when the posting asks to be in one US state and the profile names another. A
    city is never compared."""
    wanted = _wanted_state(requirement, candidate, place)
    where = us_state(candidate.location or "", alone=True)
    return "unknown" if wanted is None or where is None or wanted == where else "gap"


def _wanted_state(
    requirement: Requirement, candidate: Candidate, place: Place | None
) -> str | None:
    """The one state the candidate would have to be in. None for a requirement on where remote
    workers live, and for a remote-only candidate, who is left to the office-days rule. A text that
    names no state but is about the job's own place ("Hybrid, West Palm Beach area offices") means
    the job's (#358)."""
    if candidate.workplaces == ["remote"]:
        return None
    text = f"{requirement.requirement} {requirement.quote}"
    if REMOTE.search(text) and not ON_SITE.search(text):
        return None
    if _states(text):
        return us_state(text)
    if place is None or place.workplace == "remote" or NOT_LIVING_THERE.search(text):
        return None
    city = place.location.split(",")[0].strip()
    names_city = len(city) > 2 and re.search(
        rf"(?<![a-z0-9]){re.escape(city)}(?![a-z0-9])", text, re.IGNORECASE
    )
    if not (AT_THE_JOB.search(text) or names_city):
        return None
    return us_state(place.location, alone=True)


def us_state(text: str, *, alone: bool = False) -> str | None:
    """The one US state `text` names, as a two-letter code; None for none or more than one.
    `alone`: the whole text is a place, as a profile's location is. It may be a code in any case
    ("fl"), and a code decides over a name, which may be the city's ("Kansas City, MO", #358)."""
    if alone and text.strip().upper() in US_STATES:
        return text.strip().upper()
    codes = {code for code in STATE_CODE.findall(text) if code in US_STATES}
    found = codes if alone and codes else _states(text)
    return next(iter(found)) if len(found) == 1 else None


def _states(text: str) -> set[str]:
    found: set[str] = set()
    for match in STATE_NAME.finditer(text):
        name = " ".join((match.group(2) or "").lower().split())
        found.add("DC" if match.group(1) else _STATE_BY_NAME[name])
    found.update(code for code in STATE_CODE.findall(text) if code in US_STATES)
    return found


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
    meet them. A salary range is nothing to meet, and a certification to earn once hired nothing to
    meet yet."""
    return [
        f
        for f in findings
        if f.required and f.candidate == "unknown" and f.category != "salary" and not f.after_hire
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
    level_mismatch: str | None = None,
) -> tuple[Verdict, list[str]]:
    """The score's band, capped by a remote job against an on-site wish (or the reverse) and by the
    quoted requirements the candidate fails, with what they were compared with. A good verdict ends
    with the required ones the profile can't answer."""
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
                f"{_you_say(finding)}."
            )

    if verdict in ("strong", "possible"):
        reasons += _to_check(unanswered(findings))
    return verdict, reasons


def _to_check(findings: Sequence[Finding]) -> list[str]:
    """A line for each thing the user must check, by what stands in the way."""
    lines: dict[str, list[str]] = {}
    for f in findings:
        if f.needs == "resume_review":
            why = "Review your resume to check this"
        elif f.needs == "resume_upload":
            why = "Upload and review your resume to check this"
        elif f.needs == "location":
            why = "Add your location to your profile to check this"
        elif f.needs == "work_authorization":
            why = "Add your work authorization to your profile to check this"
        elif f.compared and f.compared.text == NO_DEGREE_LISTED:
            why = "Check first, your resume lists no degree"
        elif f.compared:
            why = f"Check first, your {f.compared.source} says {f.compared.text}"
        else:
            why = "Check first, your profile doesn't say"
        asked = lines.setdefault(why, [])
        if f.requirement not in asked:
            asked.append(f.requirement)
    return [f"{why}: {'; '.join(asked)}." for why, asked in lines.items()]


def _you_say(finding: Finding) -> str:
    """'; your profile says Miami, FL': what the gap was judged against."""
    if finding.compared is None:
        return ""
    return f"; your {finding.compared.source} says {finding.compared.text}"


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
