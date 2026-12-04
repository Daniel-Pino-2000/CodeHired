"""search_jobs: find jobs with the GET /jobs filters and return a compact list."""

from pydantic import BaseModel

from codehired_agent.api_client import ApiClient, JobFilters
from codehired_agent.models import Job, Level, Workplace

# Enough to judge a job at a glance; the full list is in get_job
TOP_TECHNOLOGIES = 5


class JobSummary(BaseModel):
    id: str
    title: str
    company: str
    location: str
    workplace: Workplace
    level: Level
    # YYYY-MM-DD: when the job was posted, or first seen when the source gave no date
    posted: str
    # "120000-150000 USD", or null when the posting states no salary
    salary: str | None
    technologies: list[str]


class SearchResult(BaseModel):
    # Jobs matching the filters, of which `jobs` is one page
    total: int
    offset: int
    jobs: list[JobSummary]


async def search_jobs(client: ApiClient, filters: JobFilters) -> SearchResult:
    if filters.technology:
        slugs = [slug.strip().lower() for slug in filters.technology]
        filters = filters.model_copy(update={"technology": [slug for slug in slugs if slug]})
    page = await client.search_jobs(filters)
    return SearchResult(
        total=page.total, offset=page.offset, jobs=[summarize(job) for job in page.data]
    )


def summarize(job: Job) -> JobSummary:
    return JobSummary(
        id=job.id,
        title=job.title,
        company=job.company,
        location=job.location,
        workplace=job.workplace,
        level=job.level,
        posted=job.created_at[:10],
        salary=format_salary(job),
        technologies=job.technologies[:TOP_TECHNOLOGIES],
    )


def format_salary(job: Job) -> str | None:
    low, high = job.salary_min, job.salary_max
    if low is None and high is None:
        return None
    if low is not None and high is not None and low != high:
        return f"{low}-{high} {job.currency}"
    if low is not None and high is None:
        return f"from {low} {job.currency}"
    if low is None and high is not None:
        return f"up to {high} {job.currency}"
    return f"{low} {job.currency}"
