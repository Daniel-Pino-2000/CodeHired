"""Strengthen my resume for my target roles (#135): resume changes for the jobs a user wants, with
no one job in mind, under the same hard rule as tailoring: nothing the resume or answers don't say.

The target roles are the jobs CodeHired recommends for the user's profile (#133: its skills, levels
and workplaces), best fit first. A fixed workflow, as tailoring's:

1. Read the targets (`target_roles`), by code: the top recommended jobs, and for each technology
   they list, how many of them list it and where the resume names it. No model call, and no
   posting's description: the jobs' titles and technology tags only, so ten postings' text never
   reaches the model.
2. Gap questions (`strengthen_questions`), by code: a technology several target jobs ask for that
   the resume doesn't name. An answer is saved under the technology, the same topic tailoring for
   one job uses, so it counts for both. A skipped question stays a gap: the page shows those as
   gaps worth learning, and nothing is written about them.
3. Generate (`strengthen`): one model call reads the resume, the answers and the counts, and
   writes up to ten changes that bring out what the target jobs ask for, each citing its sources.
4. Check and verify: the same code checks and the same verifier as tailoring
   (tailor.check_and_verify). Everything removed comes back in `removed`, with the reason.

The answer has the same shape as tailoring's resume part, so the web app opens it in the same diff
and editor, and downloads it the same way. Nothing is stored, and nothing logs the resume's text.
"""

from collections.abc import Callable, Sequence
from datetime import UTC, date, datetime

from pydantic import BaseModel, Field

from codehired_agent.claims import Source, answer_sources, is_yes_answer, source_text
from codehired_agent.models import Job, ResumeFact, ReviewedResume
from codehired_agent.prompts import STRENGTHEN_PROMPT_VERSION, strengthen_prompt
from codehired_agent.providers.base import ChatProvider, JsonSchema, Message, Usage
from codehired_agent.rewrites import Goal
from codehired_agent.structured import ask_json
from codehired_agent.tailor import (
    MAX_QUESTIONS,
    RESUME_END,
    RESUME_START,
    RESUME_TOO_LARGE,
    UNREADABLE,
    GapQuestion,
    ModelSuggestion,
    Removed,
    ResumeView,
    SourceLine,
    Suggestion,
    TailorError,
    background_skills,
    check_and_verify,
    fact_label,
    late_lines,
    resume_view,
    today_line,
)
from codehired_agent.tools.technologies import tag_technologies, technology_label

# The recommended jobs read: enough to see what keeps coming up
MAX_TARGET_JOBS = 10
# Technologies the model reads, most asked first
MAX_DEMAND = 20
# Where the resume names a technology, as the page shows it
MAX_FOUND_IN = 3
MAX_TITLE_CHARS = 100

NO_SKILLS_MESSAGE = (
    "Add your skills to your profile first: your target roles are the jobs CodeHired recommends "
    "for them."
)
NO_TARGETS_MESSAGE = (
    "No jobs on CodeHired match your profile's skills yet, so there are no target roles to "
    "strengthen your resume for. Add more skills, or try again when new jobs come in."
)


class StrengthenError(Exception):
    """Strengthening could not be done. The message is safe to show the user."""


# --- 1. The target roles -----------------------------------------------------------------------


class TargetJob(BaseModel):
    id: str
    title: str
    company: str
    level: str


class Demand(BaseModel):
    """A technology the target jobs list."""

    # The technology's slug: the topic a gap question's answer is saved under
    topic: str
    label: str
    # How many of the target jobs list it
    jobs: int
    # Where the resume names it ("Backend Engineer at Initech", "Skills list", "Line 4"); empty
    # when it doesn't
    found_in: list[str] = Field(default_factory=lambda: [])
    # The user said where they used it, in a saved answer
    answered: bool = False


class TargetRoles(BaseModel):
    jobs: list[TargetJob]
    # Most-asked first
    demand: list[Demand]


def _where(source: Source, view: ResumeView, by_id: dict[str, Source]) -> str:
    """Where a source is, as the user reads it: the role or section it is under, or the line."""
    if source.id == "k1":
        return "Skills list"
    if source.id == "h1":
        return "Headline"
    if source.id.startswith("L"):
        return f"Line {source.id[1:]}"
    header = by_id.get(view.parents.get(source.id, source.id if source.id in view.headers else ""))
    if header is None:
        return "Summary"
    return header.text.rstrip(":")[:80]


def target_roles(
    jobs: Sequence[Job], view: ResumeView, facts: Sequence[ResumeFact] = ()
) -> TargetRoles:
    """The first `MAX_TARGET_JOBS` jobs, and what they ask for, by code."""
    targets = list(jobs[:MAX_TARGET_JOBS])
    counts: dict[str, int] = {}
    first: dict[str, int] = {}
    for job in targets:
        for slug in dict.fromkeys(job.technologies):
            counts[slug] = counts.get(slug, 0) + 1
            first.setdefault(slug, len(first))

    by_id = {s.id: s for s in view.sources}
    found: dict[str, list[str]] = {}
    for source in view.sources:
        for slug in tag_technologies(source.text):
            places = found.setdefault(slug, [])
            place = _where(source, view, by_id)
            if place not in places and len(places) < MAX_FOUND_IN:
                places.append(place)
    answered = {f.topic for f in facts if is_yes_answer(f.answer)}

    demand = [
        Demand(
            topic=slug,
            label=technology_label(slug) or slug,
            jobs=count,
            found_in=found.get(slug, []),
            answered=slug in answered,
        )
        for slug, count in counts.items()
    ]
    # Most asked first; among equals, the order the best-fitting jobs list them
    demand.sort(key=lambda d: (-d.jobs, first[d.topic]))
    return TargetRoles(
        jobs=[
            TargetJob(
                id=job.id,
                title=source_text(job.title)[:MAX_TITLE_CHARS],
                company=source_text(job.company)[:MAX_TITLE_CHARS],
                level=job.level,
            )
            for job in targets
        ],
        demand=demand,
    )


# --- 2. Gap questions --------------------------------------------------------------------------


def _least(targets: TargetRoles) -> int:
    """How many target jobs must ask for a technology for it to be worth a question: two, unless
    there are only one or two jobs."""
    return 2 if len(targets.jobs) >= 3 else 1


def strengthen_questions(
    targets: TargetRoles, facts: Sequence[ResumeFact] = ()
) -> list[GapQuestion]:
    """One question per technology that several target jobs ask for and the resume doesn't name,
    most asked first; saved answers filled in."""
    total = len(targets.jobs)
    answers = {f.topic: f.answer for f in facts}
    questions: list[GapQuestion] = []
    for item in targets.demand:
        if item.found_in or item.jobs < _least(targets):
            continue
        asked = (
            "Your top recommended job asks"
            if total == 1
            else f"{item.jobs} of your {total} top recommended jobs ask"
        )
        questions.append(
            GapQuestion(
                topic=item.topic,
                label=item.label,
                question=f"{asked} for {item.label}, and your resume doesn't mention it. Have you "
                "used it? If so, where and how?",
                required=True,
                answer=answers.get(item.topic),
            )
        )
        if len(questions) >= MAX_QUESTIONS:
            break
    return questions


# --- 3 and 4: generate, check, verify ----------------------------------------------------------


class ModelStrengthening(BaseModel):
    suggestions: list[ModelSuggestion] = Field(default_factory=lambda: [])


STRENGTHEN_SCHEMA = JsonSchema(
    name="strengthening",
    schema=ModelStrengthening.model_json_schema(),
    brief_when_tight=True,
    shorter_answer="Give at most 4 changes, the ones that matter most.",
)


class Strengthening(BaseModel):
    """POST /agent/strengthen's answer: tailoring's resume part, for the target roles."""

    targets: TargetRoles
    suggestions: list[Suggestion]
    removed: list[Removed]
    sources: list[SourceLine]
    resume_reviewed_at: str | None = None
    answers_used: int
    model: str
    prompt_version: str
    input_tokens: int
    output_tokens: int
    generated_at: str


async def strengthen(
    provider: ChatProvider,
    jobs: Sequence[Job],
    resume_text: str,
    facts: Sequence[ResumeFact] = (),
    *,
    reviewed: ReviewedResume | None = None,
    profile_skills: Sequence[str] = (),
    token_budget: int,
    now: Callable[[], datetime] = lambda: datetime.now(UTC),
    only_better: bool = True,
) -> Strengthening:
    """Resume changes for the target jobs (`jobs`, best fit first). `only_better`: as `tailor`'s.
    Raises `StrengthenError`,
    `TailorError` (no resume text, an answer that can't be read) or the provider's
    `ProviderError`."""
    if not jobs:
        raise StrengthenError(NO_TARGETS_MESSAGE)
    today = now().date()
    view = resume_view(resume_text, reviewed, today)
    targets = target_roles(jobs, view, facts)
    answers = answer_sources((fact_label(f), f.answer) for f in facts)
    topics = [f.topic for f in facts if is_yes_answer(f.answer)]

    usage = Usage()
    generated, usage = await ask_json(
        provider,
        [
            Message(role="system", content=strengthen_prompt(structured=reviewed is not None)),
            Message(
                role="user",
                content=_generate_request(
                    targets, view, answers, topics, background_skills(profile_skills), today
                ),
            ),
        ],
        STRENGTHEN_SCHEMA,
        ModelStrengthening,
        usage,
        token_budget,
        UNREADABLE,
        error=TailorError,
        over_budget="Strengthening your resume needs more of the model budget than is left. Try "
        "again later.",
        too_large=RESUME_TOO_LARGE,
    )
    checked = await check_and_verify(
        provider,
        view,
        answers,
        generated.suggestions,
        today=today,
        # A new line from one line only repeats it, often to name a second technology (#281)
        one_line_adds=False,
        # A line reworded to name its technology sooner still says all it said (#286)
        keep_facts=True,
        # The file's skills line stays a list: without a reviewed resume it is a line like any
        # other to the model (#292)
        keep_skills_lines=True,
        # A line that is no better than the user's own isn't worth their time (#393)
        goal=Goal({d.topic for d in targets.demand}, called="for your target jobs")
        if only_better
        else None,
        usage=usage,
        token_budget=token_budget,
    )
    return Strengthening(
        targets=targets,
        suggestions=checked.suggestions,
        removed=checked.removed,
        sources=checked.sources,
        resume_reviewed_at=view.reviewed_at,
        answers_used=len(answers),
        model=provider.model,
        prompt_version=STRENGTHEN_PROMPT_VERSION,
        input_tokens=checked.usage.input_tokens,
        output_tokens=checked.usage.output_tokens,
        generated_at=now().isoformat(timespec="seconds"),
    )


def _demand_line(item: Demand, total: int, answer_ids: dict[str, str]) -> str:
    asked = f"- {item.label}: {item.jobs} of {total} jobs"
    if item.found_in:
        return f"{asked}; the resume names it"
    if item.topic in answer_ids:
        return f"{asked}; not in the resume, but answer {answer_ids[item.topic]} speaks to it"
    return f"{asked}; a gap: not in the resume or the answers, so leave it out"


def _generate_request(
    targets: TargetRoles,
    view: ResumeView,
    answers: Sequence[Source],
    answered_topics: Sequence[str],
    background: Sequence[str],
    today: date,
) -> str:
    total = len(targets.jobs)
    # The answers' ids in the order answer_sources numbers them (yes-answers only)
    answer_ids = {topic: f"A{n}" for n, topic in enumerate(answered_topics, 1)}
    parts = [
        today_line(today),
        view.intro,
        RESUME_START,
        *view.listing,
        RESUME_END,
        "",
        "The candidate's own answers to questions about skills the resume doesn't show:",
        *((f"{s.id}: {s.text}" for s in answers) if answers else ["none"]),
        "",
    ]
    if background:
        parts += [
            "Background only, not a source: skills the candidate lists on their profile. Use them"
            " to see what they care about. Never cite them, and never state a skill or tool that"
            " only this list names: a name on a list supports no claim.",
            ", ".join(background),
            "",
        ]
    late = late_lines(view.replaceable, view, Goal({d.topic for d in targets.demand}))
    parts += [
        f"The candidate's target jobs: the {total} jobs CodeHired ranks best for their profile."
        " Their titles (third-party data):",
        *(f"- {job.title} ({job.level})" for job in targets.jobs),
        "",
        f"The technologies those {total} jobs list, most asked first:",
        *(_demand_line(item, total, answer_ids) for item in targets.demand[:MAX_DEMAND]),
        "",
        *([late, ""] if late else []),
        "Answer with the JSON object only.",
    ]
    return "\n".join(parts)
