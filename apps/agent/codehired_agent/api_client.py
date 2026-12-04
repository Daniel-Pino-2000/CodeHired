"""The only code that talks HTTP to the CodeHired API.

Every failure becomes an `ApiError` (or `JobNotFoundError`) whose message a model can read, so the
tools never leak an httpx exception or a stack trace.
"""

import re
from urllib.parse import quote

import httpx
from pydantic import BaseModel, ValidationError

from codehired_agent.models import (
    ApiErrorBody,
    EmploymentType,
    JobDetail,
    JobSort,
    JobsPage,
    Level,
    PostedWithin,
    Profile,
    Workplace,
)

DEFAULT_TIMEOUT = httpx.Timeout(10.0, connect=5.0)

# The API's session cookie (apps/api auth). Read tools don't need it; the write tools (#54) do.
SESSION_COOKIE = "codehired_session"

# Job ids are UUIDs today. Anything with a slash or a dot is refused before it reaches a URL, so a
# model can't turn `get_job` into a request for another path (`../me/applications`).
JOB_ID = re.compile(r"^[A-Za-z0-9_-]{1,100}$")


class ApiError(Exception):
    """The API could not answer the request. The message is meant for the model to read."""


class JobNotFoundError(ApiError):
    def __init__(self, job_id: str) -> None:
        super().__init__(f"No job with id {job_id}")
        self.job_id = job_id


class JobFilters(BaseModel):
    """GET /jobs query parameters (apps/api/src/schemas/job.ts `jobFiltersSchema`)."""

    text: str | None = None
    # Technology slugs; the API matches jobs that use any of them
    technology: list[str] | None = None
    level: Level | None = None
    workplace: Workplace | None = None
    employment_type: EmploymentType | None = None
    posted_within: PostedWithin | None = None
    # Two-letter US state code
    state: str | None = None
    min_salary: int | None = None
    has_salary: bool | None = None
    source: str | None = None
    company: str | None = None
    sort: JobSort | None = None
    limit: int | None = None
    offset: int | None = None

    def to_query(self) -> dict[str, str]:
        values = {
            "text": self.text,
            "technology": ",".join(self.technology) if self.technology else None,
            "level": self.level,
            "workplace": self.workplace,
            "employmentType": self.employment_type,
            "postedWithin": self.posted_within,
            "state": self.state,
            "minSalary": self.min_salary,
            "hasSalary": "true" if self.has_salary else None,
            "source": self.source,
            "company": self.company,
            "sort": self.sort,
            "limit": self.limit,
            "offset": self.offset,
        }
        return {key: str(value) for key, value in values.items() if value not in (None, "")}


class ApiClient:
    def __init__(
        self,
        base_url: str,
        *,
        session_token: str | None = None,
        timeout: httpx.Timeout = DEFAULT_TIMEOUT,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self._session_token = session_token or None
        self._timeout = timeout
        self._transport = transport

    async def search_jobs(self, filters: JobFilters) -> JobsPage:
        response = await self._get("/jobs", params=filters.to_query())
        if response.status_code == 400:
            raise ApiError(f"The API rejected the search: {_error_details(response)}")
        return _parse(JobsPage, _ok(response))

    async def get_job(self, job_id: str) -> JobDetail:
        if not JOB_ID.fullmatch(job_id):
            raise JobNotFoundError(job_id)
        response = await self._get(f"/jobs/{quote(job_id, safe='')}")
        if response.status_code == 404:
            raise JobNotFoundError(job_id)
        return _parse(JobDetail, _ok(response))

    @property
    def has_session(self) -> bool:
        return self._session_token is not None

    async def get_profile(self) -> Profile:
        response = await self._get("/me/profile")
        if response.status_code == 401:
            raise ApiError(
                "The user is not signed in to CodeHired, so their profile is unavailable."
            )
        return _parse(Profile, _ok(response))

    async def _get(self, path: str, params: dict[str, str] | None = None) -> httpx.Response:
        cookies = {SESSION_COOKIE: self._session_token} if self._session_token else None
        async with httpx.AsyncClient(
            base_url=self.base_url,
            timeout=self._timeout,
            cookies=cookies,
            transport=self._transport,
            headers={"Accept": "application/json"},
        ) as client:
            try:
                return await client.get(path, params=params)
            except httpx.TimeoutException as exc:
                raise ApiError("The CodeHired API did not answer in time. Try again.") from exc
            except httpx.HTTPError as exc:
                raise ApiError(f"Could not reach the CodeHired API at {self.base_url}.") from exc


def _ok(response: httpx.Response) -> httpx.Response:
    if response.is_success:
        return response
    raise ApiError(f"The CodeHired API failed with status {response.status_code}.")


def _parse[T: BaseModel](model: type[T], response: httpx.Response) -> T:
    try:
        return model.model_validate_json(response.content)
    except ValidationError as exc:
        raise ApiError("The CodeHired API sent an answer the agent could not read.") from exc


def _error_details(response: httpx.Response) -> str:
    """`{ error, details: { field: [messages] } }` as one line: `level: Invalid option`."""
    try:
        body = ApiErrorBody.model_validate_json(response.content)
    except ValidationError:
        return f"status {response.status_code}"
    if body.details:
        return "; ".join(f"{field}: {', '.join(msgs)}" for field, msgs in body.details.items())
    return body.error
