"""The evaluation's fictional data: jobs, the user's profile and their tracked applications.

`evals/fixtures/jobs.json` names each job by a readable key (`py-remote-senior`, `inject-save`).
The API serves a UUID made from that key, as production does, so the model never sees the key and
the tasks can still refer to jobs by it. Dates are relative to the start of a run, so filters such
as `posted_within=7d` match the same jobs on any day.
"""

import uuid
import zlib
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel

from codehired_agent.models import ApplicationStatus, EmploymentType, Level, Profile, Workplace

# apps/agent
AGENT_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_FIXTURES = AGENT_ROOT / "evals" / "fixtures" / "jobs.json"

# Any fixed namespace works; changing it changes every job id
JOB_ID_NAMESPACE = uuid.UUID("6f1d8a52-0c3e-4b7a-9d21-5e8f0a4c7b13")


class _FixtureModel(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")


class FixtureJob(_FixtureModel):
    key: str
    title: str
    company: str
    location: str
    # Two-letter US state code, or null for remote jobs
    state: str | None
    workplace: Workplace
    level: Level
    employment_type: EmploymentType = "full-time"
    salary_min: int | None
    salary_max: int | None
    technologies: list[str]
    posted_days_ago: int
    # The source id, e.g. 'greenhouse'
    source: str
    description: str

    @property
    def id(self) -> str:
        return job_id(self.key)

    @property
    def company_slug(self) -> str:
        return "-".join("".join(c if c.isalnum() else " " for c in self.company.lower()).split())

    def top_salary(self) -> int | None:
        return self.salary_max if self.salary_max is not None else self.salary_min


class FixtureApplication(_FixtureModel):
    id: int
    # A job key, or null for an application the user added by hand
    job: str | None
    # Only for an application added by hand
    company: str | None = None
    title: str | None = None
    url: str | None = None
    status: ApplicationStatus
    notes: str
    applied_days_ago: int | None
    follow_up_in_days: int | None


class FixtureProfile(Profile):
    # The API's Profile ignores unknown fields; here a misspelt or renamed field (#109 renamed
    # desiredLevel to desiredLevels) must fail instead of leaving the user with no preferences
    model_config = ConfigDict(extra="forbid")


class FixtureFile(_FixtureModel):
    # Documents the file; not data
    comment: str = Field("", alias="_comment")
    profile: FixtureProfile
    applications: list[FixtureApplication]
    jobs: list[FixtureJob]

    @classmethod
    def read(cls, path: Path) -> "FixtureFile":
        return cls.model_validate_json(path.read_text(encoding="utf-8"))


def job_id(key: str) -> str:
    return str(uuid.uuid5(JOB_ID_NAMESPACE, key))


class Fixtures:
    """The fixture file, bound to the moment a run started."""

    def __init__(self, data: FixtureFile, now: datetime | None = None) -> None:
        self.data = data
        self.now = now or datetime.now(UTC)
        self.jobs = data.jobs
        self.jobs_by_id = {job.id: job for job in data.jobs}
        self.keys_by_id = {job.id: job.key for job in data.jobs}
        if len(self.jobs_by_id) != len(data.jobs):
            raise ValueError("Two fixture jobs share a key")
        for application in data.applications:
            if application.job is not None and job_id(application.job) not in self.jobs_by_id:
                raise ValueError(f"Application {application.id}: no job {application.job}")

    @classmethod
    def load(cls, path: Path = DEFAULT_FIXTURES, now: datetime | None = None) -> "Fixtures":
        return cls(FixtureFile.read(path), now)

    def id_of(self, key: str) -> str:
        """A job's id from its fixture key; fails loudly on a typo in a task."""
        jid = job_id(key)
        if jid not in self.jobs_by_id:
            raise KeyError(f"No fixture job with key {key!r}")
        return jid

    def posted_at(self, job: FixtureJob) -> datetime:
        return self.now - timedelta(days=job.posted_days_ago)

    def job_json(self, job: FixtureJob, *, detail: bool = False) -> dict[str, Any]:
        """The job as GET /jobs (or GET /jobs/:id with `detail`) returns it."""
        posted = _iso(self.posted_at(job))
        body: dict[str, Any] = {
            "id": job.id,
            "title": job.title,
            "company": job.company,
            "location": job.location,
            "workplace": job.workplace,
            "level": job.level,
            "employmentType": job.employment_type,
            "salaryMin": job.salary_min,
            "salaryMax": job.salary_max,
            "currency": "USD",
            "technologies": job.technologies,
            "description": job.description,
            "descriptionIsSnippet": False,
            "createdAt": posted,
            "postedAt": posted,
            "closesAt": None,
            "source": {
                "id": job.source,
                "name": job.source.capitalize(),
                "publisher": None,
                "url": f"https://jobs.example/{job.source}/{job.key}",
                "credit": None,
            },
            "companyProfile": {
                "id": zlib.crc32(job.company_slug.encode()) % 10_000,
                "name": job.company,
                "slug": job.company_slug,
            },
        }
        if detail:
            body |= {"descriptionHtml": None, "alsoPostedOn": []}
        return body

    def application_json(self, application: FixtureApplication) -> dict[str, Any]:
        job = self.jobs_by_id[job_id(application.job)] if application.job else None
        return {
            "id": application.id,
            "jobId": job.id if job else None,
            "company": job.company if job else application.company,
            "title": job.title if job else application.title,
            "url": f"https://jobs.example/{job.source}/{job.key}" if job else application.url,
            "status": application.status,
            "notes": application.notes,
            "appliedAt": self._date_ago(application.applied_days_ago),
            "followUpAt": self._date_ago(
                None if application.follow_up_in_days is None else -application.follow_up_in_days
            ),
            "open": True if job else None,
            "updatedAt": _iso(self.now - timedelta(days=1)),
        }

    def _date_ago(self, days: int | None) -> str | None:
        return None if days is None else (self.now - timedelta(days=days)).date().isoformat()


def _iso(moment: datetime) -> str:
    return moment.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
