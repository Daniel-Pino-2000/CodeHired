"""score_fit: how well a job fits the candidate, by fixed rules. No LLM is involved, so the same job
and the same candidate always give the same answer.

Scoring rules
-------------
The candidate's skills are technology slugs, from their CodeHired profile when they are signed in
and have saved skills. Otherwise they are extracted, with the same dictionary that tags jobs, from
the resume they uploaded to CodeHired (its text, read through the API), or without one from a local
resume file (`AGENT_RESUME_PATH`, for running the MCP server on your own machine).

Three parts, each worth 0 to 1, combined with these weights:

* skills (70): the share of the job's technologies the candidate has. A technology named in the
  job title is a core requirement and counts double; the rest count once.
* level (20): one of the wanted levels 1, one step from the nearest 0.5, further 0. Steps follow
  intern, junior, mid, senior, staff, lead. Two or more steps from every wanted level also caps
  the whole score at `LEVEL_MISMATCH_CAP`, however well the skills match.
* workplace (10): one of the wanted workplaces 1, hybrid against remote or onsite 0.5, remote
  against onsite 0; the best of the wanted ones counts.

A job with no technology tags has no score (null), and the reason says why: its level and workplace
alone would give a "100/100" that says nothing about the skills (#319). A wish the candidate doesn't
have (no desired level, or no desired workplace) is left out and the other parts are re-weighted.

The API ranks every job with a TypeScript port of this rule (apps/api/src/utils/fit.ts). Both are
tested against packages/shared/fit-vectors.json: change the rule in both and add a case there.
"""

import asyncio
import math
from collections.abc import Sequence
from typing import Literal

from pydantic import BaseModel, Field

from codehired_agent.api_client import ApiClient, ApiError
from codehired_agent.models import Job, Level, Profile, Workplace
from codehired_agent.tools.technologies import tag_technologies
from codehired_agent.work_authorization import WorkAuthorization

WEIGHT_SKILLS = 70
WEIGHT_LEVEL = 20
WEIGHT_WORKPLACE = 10
CORE_TECHNOLOGY_WEIGHT = 2
LEVEL_MISMATCH_CAP = 50

LEVEL_ORDER: tuple[Level, ...] = ("intern", "junior", "mid", "senior", "staff", "lead")

# A resume is a page or two; this stops a wrong path from feeding the tagger a huge file
MAX_RESUME_BYTES = 200_000

Match = Literal["match", "close", "mismatch", "unknown"]


class FitResult(BaseModel):
    job_id: str
    # 0-100, or null when the job lists no technologies to compare
    score: int | None
    matched_skills: list[str]
    missing_skills: list[str]
    level_match: Match
    workplace_match: Match
    # Where the candidate's skills came from: their saved profile or their resume's text
    skills_source: Literal["profile", "resume"]
    reason: str


class NotScored(BaseModel):
    job_id: str
    error: str


class FitResults(BaseModel):
    """score_fit's answer for several jobs at once (#259), in the order they were asked for."""

    results: list[FitResult]
    # Ids that could not be scored (no such job), each with why
    not_scored: list[NotScored] = []


class CandidateError(ApiError):
    """There is no candidate to score against. The message tells the model what to ask for."""


class Candidate(BaseModel):
    skills: list[str]
    # Every level and workplace they'd take; empty when not known or any will do
    levels: list[Level] = []
    workplaces: list[Workplace] = []
    source: Literal["profile", "resume"]
    # From the profile, free text ("Miami, FL"); the fit check reads its US state (#171)
    location: str | None = None
    years_of_experience: int | None = None
    # From the profile, as typed ("Figma"): not in the technology dictionary, so never scored. The
    # fit check counts a requirement naming one as met (#187)
    other_skills: list[str] = []
    # From the profile, only when the user said (#358): the fit check compares it in code, and it is
    # in no tool's answer, prompt or log
    work_authorization: WorkAuthorization | None = Field(default=None, repr=False)


async def score_fit(client: ApiClient, job_id: str, resume_path: str = "") -> FitResult:
    job = await client.get_job(job_id.strip())
    candidate = await load_candidate(client, resume_path)
    return score(job, candidate)


async def score_fits(
    client: ApiClient, job_ids: Sequence[str], resume_path: str = ""
) -> FitResults:
    """Several jobs against the same candidate, read once; the jobs are fetched concurrently. A job
    the API doesn't have goes to `not_scored`; when no job could be scored the call fails."""
    ids = list(dict.fromkeys(i.strip() for i in job_ids if i.strip()))
    candidate = await load_candidate(client, resume_path)
    jobs = await asyncio.gather(*(client.get_job(i) for i in ids), return_exceptions=True)
    results: list[FitResult] = []
    not_scored: list[NotScored] = []
    for job_id, found in zip(ids, jobs, strict=True):
        if isinstance(found, ApiError):
            not_scored.append(NotScored(job_id=job_id, error=str(found)))
        elif isinstance(found, BaseException):
            raise found
        else:
            results.append(score(found, candidate))
    if not results:
        raise ApiError(" ".join(n.error for n in not_scored) or "No job id was given.")
    return FitResults(results=results, not_scored=not_scored)


async def load_candidate(client: ApiClient, resume_path: str) -> Candidate:
    profile = await client.get_profile() if client.has_session else None
    candidate = await candidate_from(client, profile, resume_path)
    if candidate is None:
        raise CandidateError(
            "No resume to score against: the user has no skills saved in their CodeHired profile, "
            "no resume uploaded to it, and no resume file is configured (AGENT_RESUME_PATH). Ask "
            "them to add skills to their profile or upload their resume there."
        )
    return candidate


async def candidate_from(
    client: ApiClient, profile: Profile | None, resume_path: str
) -> Candidate | None:
    """The candidate from a profile already read (None when signed out): its skills, or else the
    resume's. None when there are no skills to be had."""
    if profile is not None and profile.skills:
        return Candidate(
            skills=profile.skills,
            levels=profile.desired_levels,
            workplaces=profile.desired_workplaces,
            source="profile",
            location=profile.location,
            years_of_experience=profile.years_of_experience,
            other_skills=profile.other_skills,
            work_authorization=profile.work_authorization,
        )
    resume_text = await client.get_resume_text() if profile is not None else None
    if not resume_text and resume_path:
        resume_text = read_resume_file(resume_path)
    if resume_text:
        skills = tag_technologies(resume_text)
        return Candidate(
            skills=skills,
            levels=profile.desired_levels if profile else [],
            workplaces=profile.desired_workplaces if profile else [],
            source="resume",
            location=profile.location if profile else None,
            years_of_experience=profile.years_of_experience if profile else None,
            other_skills=profile.other_skills if profile else [],
            work_authorization=profile.work_authorization if profile else None,
        )
    return None


def read_resume_file(path: str) -> str:
    """A local resume file's text (`AGENT_RESUME_PATH`), for development without uploads."""
    try:
        with open(path, "rb") as file:
            raw = file.read(MAX_RESUME_BYTES)
    except OSError as exc:
        raise CandidateError("The resume file could not be read.") from exc
    return raw.decode("utf-8", errors="replace")


def score(job: Job, candidate: Candidate) -> FitResult:
    have = set(candidate.skills)
    matched = [t for t in job.technologies if t in have]
    missing = [t for t in job.technologies if t not in have]

    parts: list[tuple[int, float]] = []
    reasons: list[str] = []

    if job.technologies:
        core = set(tag_technologies(job.title))
        weight = {t: CORE_TECHNOLOGY_WEIGHT if t in core else 1 for t in job.technologies}
        share = sum(weight[t] for t in matched) / sum(weight.values())
        parts.append((WEIGHT_SKILLS, share))
        reasons.append(f"{len(matched)} of {len(job.technologies)} technologies match")
    else:
        reasons.append("the job lists no technologies")

    level_match, level_value, steps = _level(job.level, candidate.levels)
    if level_value is not None:
        parts.append((WEIGHT_LEVEL, level_value))
        if level_match != "match":
            reasons.append(f"the job is {job.level}, they want {either(candidate.levels)}")

    workplace_match, workplace_value = _workplace(job.workplace, candidate.workplaces)
    if workplace_value is not None:
        parts.append((WEIGHT_WORKPLACE, workplace_value))
        if workplace_match != "match":
            reasons.append(f"the job is {job.workplace}, they want {either(candidate.workplaces)}")

    value: int | None = None
    if job.technologies:
        # Halves round up, as in the API's port (Python's round() would round them to even)
        value = math.floor(100 * sum(w * v for w, v in parts) / sum(w for w, _ in parts) + 0.5)
        if steps is not None and steps >= 2:
            value = min(value, LEVEL_MISMATCH_CAP)
            reasons.append("the level gap caps the score")

    return FitResult(
        job_id=job.id,
        score=value,
        matched_skills=matched,
        missing_skills=missing,
        level_match=level_match,
        workplace_match=workplace_match,
        skills_source=candidate.source,
        reason=("Score unavailable: " if value is None else f"{value}/100: ")
        + "; ".join(reasons)
        + ".",
    )


def either(values: Sequence[str]) -> str:
    """'junior', 'intern or junior', 'remote, hybrid or onsite'."""
    if len(values) < 2:
        return "".join(values)
    return f"{', '.join(values[:-1])} or {values[-1]}"


def _level(job: Level, wanted: list[Level]) -> tuple[Match, float | None, int | None]:
    if not wanted:
        return "unknown", None, None
    steps = min(abs(LEVEL_ORDER.index(job) - LEVEL_ORDER.index(level)) for level in wanted)
    if steps == 0:
        return "match", 1.0, 0
    if steps == 1:
        return "close", 0.5, 1
    return "mismatch", 0.0, steps


def _workplace(job: Workplace, wanted: list[Workplace]) -> tuple[Match, float | None]:
    if not wanted:
        return "unknown", None
    if job in wanted:
        return "match", 1.0
    if job == "hybrid" or "hybrid" in wanted:
        return "close", 0.5
    return "mismatch", 0.0
