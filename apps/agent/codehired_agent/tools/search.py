"""search_jobs: find jobs with the GET /jobs filters and return a compact list."""

import re

from pydantic import BaseModel

from codehired_agent.api_client import ApiClient, JobFilters
from codehired_agent.models import Job, Level, Workplace

# Enough to judge a job at a glance; the full list is in get_job
TOP_TECHNOLOGIES = 5

# Two-letter code -> name, as packages/shared/us-states.json has them (a test keeps them the same;
# the Vercel function ships without packages/)
US_STATES: dict[str, str] = {
    "AL": "Alabama",
    "AK": "Alaska",
    "AZ": "Arizona",
    "AR": "Arkansas",
    "CA": "California",
    "CO": "Colorado",
    "CT": "Connecticut",
    "DE": "Delaware",
    "DC": "District of Columbia",
    "FL": "Florida",
    "GA": "Georgia",
    "HI": "Hawaii",
    "ID": "Idaho",
    "IL": "Illinois",
    "IN": "Indiana",
    "IA": "Iowa",
    "KS": "Kansas",
    "KY": "Kentucky",
    "LA": "Louisiana",
    "ME": "Maine",
    "MD": "Maryland",
    "MA": "Massachusetts",
    "MI": "Michigan",
    "MN": "Minnesota",
    "MS": "Mississippi",
    "MO": "Missouri",
    "MT": "Montana",
    "NE": "Nebraska",
    "NV": "Nevada",
    "NH": "New Hampshire",
    "NJ": "New Jersey",
    "NM": "New Mexico",
    "NY": "New York",
    "NC": "North Carolina",
    "ND": "North Dakota",
    "OH": "Ohio",
    "OK": "Oklahoma",
    "OR": "Oregon",
    "PA": "Pennsylvania",
    "RI": "Rhode Island",
    "SC": "South Carolina",
    "SD": "South Dakota",
    "TN": "Tennessee",
    "TX": "Texas",
    "UT": "Utah",
    "VT": "Vermont",
    "VA": "Virginia",
    "WA": "Washington",
    "WV": "West Virginia",
    "WI": "Wisconsin",
    "WY": "Wyoming",
}
_CODE_BY_NAME = {name.lower(): code for code, name in US_STATES.items()} | {
    # The usual names of DC; "Washington" alone is the state
    "washington dc": "DC",
    "washington district of columbia": "DC",
}
STATE_FORMAT = "a two-letter US state code such as 'FL' or 'NY', or a state's full name"


def state_code(value: object) -> object:
    """The `state` argument as a two-letter code: "fl" and "Florida" are both "FL", so the model
    needn't spend a call on a validation error (#173). Case, dots, commas, dashes and spaces don't
    matter: "new-york" and "Washington, D.C." work too. Anything else is refused with the format."""
    if not isinstance(value, str):
        return value
    cleaned = " ".join(re.sub(r"[-_,]", " ", value.replace(".", "")).split())
    code = cleaned.upper() if cleaned.upper() in US_STATES else _CODE_BY_NAME.get(cleaned.lower())
    if code is None:
        raise ValueError(f"Unknown US state {value!r}: use {STATE_FORMAT}.")
    return code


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
    if job.salary_read_as == "hour" and low is not None and high is not None:
        # Kept as a year of 2,080 hours; the posting gives the rate
        rates = f"{low / 2080:.2f}-{high / 2080:.2f}".replace(".00", "")
        return f"{rates} {job.currency} an hour ({low}-{high} a year, full-time)"
    if low is None and high is None:
        return None
    if low is not None and high is not None and low != high:
        return f"{low}-{high} {job.currency}"
    if low is not None and high is None:
        return f"from {low} {job.currency}"
    if low is None and high is not None:
        return f"up to {high} {job.currency}"
    return f"{low} {job.currency}"
