"""The only code that talks HTTP to the CodeHired API.

Every failure becomes an `ApiError` (or `JobNotFoundError`) whose message a model can read, so the
tools never leak an httpx exception or a stack trace.

A GET that times out or can't connect is tried once more (#355): the API's database can pause for
some seconds. A write is never repeated, since it may have worked.
"""

import hashlib
import logging
import re
import time
from collections.abc import Callable
from dataclasses import dataclass
from urllib.parse import quote

import httpx
from pydantic import BaseModel, Field, ValidationError

from codehired_agent.models import (
    ApiErrorBody,
    Application,
    ApplicationList,
    ApplicationStatus,
    EmploymentType,
    JobDetail,
    JobSort,
    JobsPage,
    Level,
    PastedPostingResponse,
    PostedWithin,
    Profile,
    RecommendationsPage,
    ResumeFact,
    ResumeFacts,
    ResumeStatus,
    ResumeText,
    ReviewedResume,
    Workplace,
)

logger = logging.getLogger(__name__)

DEFAULT_TIMEOUT = httpx.Timeout(10.0, connect=5.0)

# A GET that ends in one of these gets a second try: a timeout, a connection refused or dropped
RETRIED = (httpx.TimeoutException, httpx.NetworkError, httpx.RemoteProtocolError)

# The API's session cookie (apps/api auth). Job tools don't need it; profile and applications do.
SESSION_COOKIE = "codehired_session"

# Job ids are UUIDs today. Anything with a slash or a dot is refused before it reaches a URL, so a
# model can't turn `get_job` into a request for another path (`../me/applications`).
JOB_ID = re.compile(r"^[A-Za-z0-9_-]{1,100}$")


class ApiError(Exception):
    """The API could not answer the request. The message is meant for the model to read."""


class ApiUnavailableError(ApiError):
    """The API timed out, couldn't be reached or failed (a 5xx): worth trying again later."""


@dataclass(frozen=True)
class RetryLimits:
    """How much of a request's time second tries may take, for a client that serves one request of
    a function with a time limit: the model still needs its share. The defaults fit the hosted
    agent's 120 s (vercel.json)."""

    # No second try once failed tries have taken this long: one 10 s timeout fits, two don't
    lost_seconds: float = 15.0
    # Nor this long after the client was made
    until_seconds: float = 80.0


class JobNotFoundError(ApiError):
    def __init__(self, job_id: str) -> None:
        super().__init__(
            f"No job with id {job_id}. Job ids are UUIDs from search_jobs results: search for "
            "the job first and use the id it returns."
        )
        self.job_id = job_id


class NotSignedInError(ApiError):
    def __init__(self, what: str) -> None:
        super().__init__(f"The user is not signed in to CodeHired, so {what}.")


class AlreadyTrackedError(ApiError):
    """POST /me/applications answered 409: the user already tracks this job."""

    def __init__(self, application_id: int | None) -> None:
        super().__init__("The user already tracks this job in their applications.")
        self.application_id = application_id


class _ConflictBody(BaseModel):
    id: int | None = None


class NewApplication(BaseModel):
    """POST /me/applications body for a CodeHired job: company, title and link come from the job."""

    job_id: str
    status: ApplicationStatus
    notes: str = ""

    def to_json(self) -> dict[str, str]:
        return {"jobId": self.job_id, "status": self.status, "notes": self.notes}


class JobFilters(BaseModel):
    """GET /jobs query parameters (apps/api/src/schemas/job.ts `jobFiltersSchema`)."""

    text: str | None = None
    # Technology slugs; the API matches jobs that use any of them
    technology: list[str] | None = None
    # Jobs with any of the values (the API takes them comma-separated)
    level: list[Level] | None = None
    workplace: list[Workplace] | None = None
    employment_type: list[EmploymentType] | None = None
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
            "level": ",".join(self.level) if self.level else None,
            "workplace": ",".join(self.workplace) if self.workplace else None,
            "employmentType": ",".join(self.employment_type) if self.employment_type else None,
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


class SignedInUser(BaseModel):
    """The signed-in user, as GET /auth/me says."""

    id: int
    # True while the account must verify its email before alerts and AI features work (#182).
    # The API decides, grace periods included; an API without the field means no.
    verification_required: bool = Field(default=False, alias="verificationRequired")


class _MeBody(BaseModel):
    user: SignedInUser | None = None


class ApiClient:
    def __init__(
        self,
        base_url: str,
        *,
        session_token: str | None = None,
        timeout: httpx.Timeout = DEFAULT_TIMEOUT,
        transport: httpx.AsyncBaseTransport | None = None,
        retry_limits: RetryLimits | None = None,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self._session_token = session_token or None
        self._timeout = timeout
        self._transport = transport
        # None: every GET may have its second try
        self._retry_limits = retry_limits
        self._clock = clock
        self._started = clock()
        self._lost_seconds = 0.0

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

    async def get_pasted_posting(self, job_id: str) -> str | None:
        """The full posting the user pasted for a preview-only job (GET /me/postings/:jobId, #359);
        None without one, or signed out."""
        if not self.has_session or not JOB_ID.fullmatch(job_id):
            return None
        response = await self._get(f"/me/postings/{quote(job_id, safe='')}")
        if response.status_code == 401:
            raise NotSignedInError("the posting they pasted is unavailable")
        posting = _parse(PastedPostingResponse, _ok(response)).posting
        return posting.text if posting else None

    @property
    def has_session(self) -> bool:
        return self._session_token is not None

    @property
    def session_key(self) -> str | None:
        """A stable id for the signed-in session that is not the token itself: pending actions
        (pending.py) are bound to it, so only the same session can confirm them."""
        if self._session_token is None:
            return None
        return hashlib.sha256(self._session_token.encode()).hexdigest()

    async def current_user(self) -> SignedInUser | None:
        """The signed-in user (GET /auth/me), or None when the session is missing or no longer
        valid."""
        if self._session_token is None:
            return None
        return _parse(_MeBody, _ok(await self._get("/auth/me"))).user

    async def current_user_id(self) -> int | None:
        """The signed-in user's id (GET /auth/me), or None when the session is missing or no
        longer valid."""
        user = await self.current_user()
        return user.id if user is not None else None

    async def get_profile(self) -> Profile:
        response = await self._get("/me/profile")
        if response.status_code == 401:
            raise NotSignedInError("their profile is unavailable")
        return _parse(Profile, _ok(response))

    async def get_resume_text(self) -> str | None:
        """The text of the resume file the user uploaded (GET /me/resume/text), None without one."""
        resume = await self.get_resume()
        return resume.text if resume else None

    async def get_resume(self) -> ResumeText | None:
        """The uploaded resume's text, with when it was uploaded; None without one."""
        response = await self._get("/me/resume/text")
        if response.status_code == 401:
            raise NotSignedInError("their resume is unavailable")
        if response.status_code == 404:
            return None
        return _parse(ResumeText, _ok(response))

    async def get_reviewed_resume(self) -> ReviewedResume | None:
        """The structured resume the user reviewed for their current upload (GET
        /me/resume/structured, #135); None until they review one."""
        response = await self._get("/me/resume/structured")
        if response.status_code == 401:
            raise NotSignedInError("their resume is unavailable")
        if response.status_code == 404:
            return None
        return _parse(ReviewedResume, _ok(response))

    async def get_resume_status(self) -> ResumeStatus:
        """Whether a resume file is uploaded and reviewed (GET /me/resume), without its text."""
        response = await self._get("/me/resume")
        if response.status_code == 401:
            raise NotSignedInError("their resume is unavailable")
        return _parse(ResumeStatus, _ok(response))

    async def get_resume_facts(self) -> list[ResumeFact]:
        """The user's answers to the gap questions (GET /me/resume/facts, #135)."""
        response = await self._get("/me/resume/facts")
        if response.status_code == 401:
            raise NotSignedInError("their answers are unavailable")
        return _parse(ResumeFacts, _ok(response)).facts

    async def get_recommendations(self, limit: int) -> RecommendationsPage:
        """The jobs recommended for the signed-in user's profile, best fit first (GET
        /me/recommendations, #133): the first `limit` of them."""
        response = await self._get("/me/recommendations", params={"limit": str(limit)})
        if response.status_code == 401:
            raise NotSignedInError("their recommendations are unavailable")
        return _parse(RecommendationsPage, _ok(response))

    async def list_applications(self) -> ApplicationList:
        response = await self._get("/me/applications")
        if response.status_code == 401:
            raise NotSignedInError("their applications are unavailable")
        return _parse(ApplicationList, _ok(response))

    async def create_application(self, application: NewApplication) -> Application:
        """The one write. Only the confirm endpoint (app.py) calls it, never a tool."""
        response = await self._request("POST", "/me/applications", json=application.to_json())
        if response.status_code == 401:
            raise NotSignedInError("the application could not be saved")
        if response.status_code == 404:
            raise JobNotFoundError(application.job_id)
        if response.status_code == 409:
            try:
                conflict = _ConflictBody.model_validate_json(response.content)
            except ValidationError:
                conflict = _ConflictBody()
            raise AlreadyTrackedError(conflict.id)
        if response.status_code == 400:
            raise ApiError(f"The API rejected the application: {_error_details(response)}")
        return _parse(Application, _ok(response))

    async def _get(self, path: str, params: dict[str, str] | None = None) -> httpx.Response:
        return await self._request("GET", path, params=params)

    async def _request(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, str] | None = None,
        json: dict[str, str] | None = None,
    ) -> httpx.Response:
        cookies = {SESSION_COOKIE: self._session_token} if self._session_token else None
        async with httpx.AsyncClient(
            base_url=self.base_url,
            timeout=self._timeout,
            cookies=cookies,
            transport=self._transport,
            headers={"Accept": "application/json"},
        ) as client:
            may_retry = method == "GET"
            while True:
                started = self._clock()
                try:
                    return await client.request(method, path, params=params, json=json)
                except httpx.HTTPError as exc:
                    seconds = self._clock() - started
                    self._lost_seconds += seconds
                    retry = may_retry and isinstance(exc, RETRIED) and self._time_to_retry()
                    # The path only: the query can hold what the user searched for
                    logger.warning(
                        "CodeHired API: %s %s failed after %.1f s (%s)%s",
                        method,
                        path,
                        seconds,
                        type(exc).__name__,
                        "; trying once more" if retry else "",
                    )
                    if retry:
                        may_retry = False
                        continue
                    if isinstance(exc, httpx.TimeoutException):
                        message = "The CodeHired API did not answer in time. Try again."
                    else:
                        message = f"Could not reach the CodeHired API at {self.base_url}."
                    raise ApiUnavailableError(message) from exc

    def _time_to_retry(self) -> bool:
        limits = self._retry_limits
        return limits is None or (
            self._lost_seconds <= limits.lost_seconds
            and self._clock() - self._started <= limits.until_seconds
        )


def _ok(response: httpx.Response) -> httpx.Response:
    if response.is_success:
        return response
    error = ApiUnavailableError if response.is_server_error else ApiError
    raise error(f"The CodeHired API failed with status {response.status_code}.")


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
