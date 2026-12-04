"""Pydantic models of the CodeHired API responses (mirror packages/shared/api.d.ts).

Only the fields the agent reads are declared; anything else the API adds is ignored, so a new API
field never breaks the agent.
"""

from typing import Literal

from pydantic import BaseModel, ConfigDict
from pydantic.alias_generators import to_camel

# Closed sets, as apps/api/src/types.ts defines them
Level = Literal["intern", "junior", "mid", "senior", "staff", "lead"]
Workplace = Literal["remote", "hybrid", "onsite"]
EmploymentType = Literal["full-time", "part-time", "contract", "internship"]
PostedWithin = Literal["24h", "3d", "7d", "30d"]
JobSort = Literal["newest", "salary_desc"]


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


class Profile(ApiModel):
    """GET /me/profile. `skills` are technology slugs, the same ones jobs are tagged with."""

    skills: list[str] = []
    desired_level: Level | None = None
    desired_workplace: Workplace | None = None


class ApiErrorBody(ApiModel):
    error: str
    # A 400 names the fields it rejected: `{ level: ['Invalid option'] }`
    details: dict[str, list[str]] | None = None


class JobsPage(ApiModel):
    data: list[Job]
    total: int
    limit: int
    offset: int
