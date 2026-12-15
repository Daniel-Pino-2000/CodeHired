"""get_my_profile: what the user saved in CodeHired, so the model reads it instead of asking (#172).

Read only. It returns the profile's fields and whether a resume is uploaded, never the resume's
text. When the profile has no skills it gives the technology slugs score_fit would read from the
resume instead, so a search "for jobs that fit me" uses the same skills the scores do.

Signed out (or over stdio without `CODEHIRED_SESSION_TOKEN`) is an answer, not an error: the
model asks the user to sign in or to say what it needs.
"""

from typing import Literal

from pydantic import BaseModel

from codehired_agent.api_client import ApiClient, NotSignedInError
from codehired_agent.models import Level, Profile, ResumeStatus, Workplace
from codehired_agent.tools.fit import CandidateError, candidate_from

SIGNED_OUT_MESSAGE = (
    "The user is not signed in to CodeHired, so their profile is unavailable. Ask them to sign "
    "in to CodeHired, or to tell you the skills, level and workplace they want."
)


class MyProfileResult(BaseModel):
    signed_in: bool
    # Technology slugs, the ones search_jobs' `technology` takes
    skills: list[str] = []
    # Where the skills came from: the saved profile, the resume's text, or nowhere
    skills_source: Literal["profile", "resume"] | None = None
    # Skills the user says they have that aren't in the technology list, as typed ("Figma"); not
    # used to match jobs or as search_jobs' `technology` (#187)
    other_skills: list[str] = []
    # Empty means any
    desired_levels: list[Level] = []
    desired_workplaces: list[Workplace] = []
    # Free text, as the user typed it: "Austin, TX"
    location: str | None = None
    years_of_experience: int | None = None
    resume_uploaded: bool = False
    # The user confirmed how the uploaded resume reads (#135)
    resume_reviewed: bool = False
    message: str


async def get_my_profile(client: ApiClient, resume_path: str = "") -> MyProfileResult:
    profile: Profile | None = None
    resume = ResumeStatus()
    if client.has_session:
        try:
            profile = await client.get_profile()
            resume = await client.get_resume_status()
        except NotSignedInError:
            # An expired session reads as signed out
            profile, resume = None, ResumeStatus()

    try:
        candidate = await candidate_from(client, profile, resume_path)
    except CandidateError:
        # An unreadable local resume file: no skills, as without one
        candidate = None

    skills = candidate.skills if candidate else []
    source = candidate.source if candidate else None
    if profile is None:
        return MyProfileResult(
            signed_in=False,
            skills=skills,
            skills_source=source,
            message=SIGNED_OUT_MESSAGE
            + (" score_fit can still score jobs against the local resume file." if skills else ""),
        )

    file = resume.file
    return MyProfileResult(
        signed_in=True,
        skills=skills,
        skills_source=source,
        other_skills=profile.other_skills,
        desired_levels=profile.desired_levels,
        desired_workplaces=profile.desired_workplaces,
        location=profile.location,
        years_of_experience=profile.years_of_experience,
        resume_uploaded=file is not None,
        resume_reviewed=file is not None and file.reviewed_at is not None,
        message=_message(profile, skills, source),
    )


def _message(profile: Profile, skills: list[str], source: str | None) -> str:
    parts = ["Use what is saved here instead of asking the user for it."]
    if source == "resume":
        parts.append("The skills were read from their resume; their profile lists none.")
    if profile.other_skills:
        parts.append(
            "other_skills are skills the user says they have that aren't in the technology list: "
            "mention them with their skills, but never search with them or count them as a job "
            "match."
        )
    missing = [
        name
        for name, empty in (
            ("skills", not skills and not profile.other_skills),
            ("location", not profile.location),
        )
        if empty
    ]
    if missing:
        parts.append(f"Not saved: {' and '.join(missing)}. Ask for that only if the task needs it.")
    return " ".join(parts)
