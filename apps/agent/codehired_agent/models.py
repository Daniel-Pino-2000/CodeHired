"""Pydantic models of the CodeHired API responses (mirror packages/shared/api.d.ts).

Only the fields the agent reads are declared; anything else the API adds is ignored, so a new API
field never breaks the agent.
"""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel

from codehired_agent.work_authorization import WorkAuthorization

# Closed sets, as apps/api/src/types.ts defines them
Level = Literal["intern", "junior", "mid", "senior", "staff", "lead"]
Workplace = Literal["remote", "hybrid", "onsite"]
EmploymentType = Literal["full-time", "part-time", "contract", "internship"]
PostedWithin = Literal["24h", "3d", "7d", "30d"]
JobSort = Literal["newest", "salary_desc"]
ApplicationStatus = Literal["saved", "applied", "interviewing", "offer", "rejected", "withdrawn"]


class ApiModel(BaseModel):
    # The API speaks camelCase; Python reads snake_case
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="ignore")


class JobSource(ApiModel):
    id: str
    name: str
    publisher: str | None = None
    url: str


class CompanyRef(ApiModel):
    id: int
    name: str
    slug: str


class Job(ApiModel):
    id: str
    title: str
    company: str
    location: str
    workplace: Workplace
    level: Level
    employment_type: EmploymentType
    salary_min: int | None = None
    salary_max: int | None = None
    # Set when CodeHired read the salary in the description, as a yearly or an hourly range (#360)
    salary_read_as: Literal["year", "hour"] | None = None
    currency: str
    technologies: list[str]
    description: str
    description_is_snippet: bool = False
    # When the job was posted, or when CodeHired first saw it if the source has no date
    created_at: str
    posted_at: str | None = None
    closes_at: str | None = None
    source: JobSource | None = None
    company_profile: CompanyRef | None = None


class JobDetail(Job):
    # Sanitized HTML; null when the source gave plain text only
    description_html: str | None = None
    also_posted_on: list[JobSource] = []
    # The source shares only the first few hundred characters (#359)
    preview_only: bool = False


class PastedPosting(ApiModel):
    """The full posting the user pasted for a preview-only job (#359): theirs alone."""

    text: str = Field(repr=False)


class PastedPostingResponse(ApiModel):
    """GET /me/postings/:jobId. `posting` is null when the user pasted none."""

    posting: PastedPosting | None = None


class Profile(ApiModel):
    """GET /me/profile. `skills` are technology slugs, the same ones jobs are tagged with."""

    skills: list[str] = []
    # Skills the technology dictionary doesn't have, as the user typed them ("Figma") (#181). Never
    # used to match or score jobs
    other_skills: list[str] = []
    # Every level and workplace they'd take; empty means any
    desired_levels: list[Level] = []
    desired_workplaces: list[Workplace] = []
    # Free text, as the user typed it: "Miami, FL" (#171)
    location: str | None = None
    years_of_experience: int | None = None
    # Only what the user chose to say (#358). For the fit check's comparison in code: never sent to
    # a model, and left out of `repr` so no log or error message holds it
    work_authorization: WorkAuthorization | None = Field(default=None, repr=False)


class ResumeText(ApiModel):
    """GET /me/resume/text: the plain text of the resume file the user uploaded (#114)."""

    text: str = ""
    truncated: bool = False
    # When the file was uploaded: a structured resume is saved against this upload (#135)
    uploaded_at: str = ""


class ResumeFile(ApiModel):
    """The uploaded resume file's details, without its text."""

    uploaded_at: str = ""
    # False when no text could be read from it (a scanned PDF)
    has_text: bool = True
    # When the user last confirmed how it reads as a structured resume (#135); null until then
    reviewed_at: str | None = None


class ResumeStatus(ApiModel):
    """GET /me/resume: whether a resume file is uploaded."""

    file: ResumeFile | None = None


class ResumeFact(ApiModel):
    """An answer to one of the agent's gap questions (#135): a fact the user added to their
    resume (GET /me/resume/facts)."""

    topic: str
    question: str
    answer: str


class ResumeFacts(ApiModel):
    facts: list[ResumeFact] = []


# The structured resume (#135): what POST /agent/resume/parse reads from the file and the user
# reviews. One-word keys, so the API (camelCase) and the agent (snake_case) store and send the
# same object. An empty string means "not stated".


class ResumeItem(BaseModel):
    # Unique in the resume (`b12`): tailored lines cite it
    id: str
    text: str
    # In a section: the title line of the items below it (a project's name and tools). It is
    # downloaded without a bullet
    title: bool = False


class ResumeRole(BaseModel):
    id: str
    title: str
    company: str
    location: str
    start: str
    end: str
    bullets: list[ResumeItem]


class ResumeEducation(BaseModel):
    id: str
    school: str
    degree: str
    start: str
    end: str
    details: list[ResumeItem]


class ResumeSection(BaseModel):
    id: str
    heading: str
    items: list[ResumeItem]


class StructuredResume(BaseModel):
    name: str
    headline: str
    summary: list[ResumeItem]
    experience: list[ResumeRole]
    education: list[ResumeEducation]
    skills: list[str]
    sections: list[ResumeSection]
    # The order the file has its parts in (#331): "summary", "experience", "education", "skills"
    # and each section's id. None in a resume saved before that
    order: list[str] | None = None


class ReviewedResume(ApiModel):
    """GET /me/resume/structured: the structured resume the user confirmed for their upload."""

    resume: StructuredResume
    uploaded_at: str
    reviewed_at: str


class Application(ApiModel):
    """An application the signed-in user tracks (GET/POST /me/applications)."""

    id: int
    # The CodeHired job, or null for a job found elsewhere and added by hand
    job_id: str | None = None
    company: str
    title: str
    url: str | None = None
    status: ApplicationStatus
    notes: str = ""
    # Calendar dates, YYYY-MM-DD
    applied_at: str | None = None
    follow_up_at: str | None = None
    # Whether the CodeHired job is still open; null for a manual entry
    open: bool | None = None
    updated_at: str


class ApplicationList(ApiModel):
    data: list[Application]
    total: int


class ApiErrorBody(ApiModel):
    error: str
    # A 400 names the fields it rejected: `{ level: ['Invalid option'] }`
    details: dict[str, list[str]] | None = None


class JobsPage(ApiModel):
    data: list[Job]
    total: int
    limit: int
    offset: int


class RecommendationsPage(ApiModel):
    """GET /me/recommendations (#133): the jobs that use the profile's skills, best fit first.
    `needs_skills` when the profile lists no skills to rank by."""

    data: list[Job]
    total: int
    needs_skills: bool = False
