"""A local CodeHired API over the fixtures, in memory, for the evaluation.

It answers the routes the tools call, with the same JSON shapes and the same filter rules as the
Express API (`apps/api/src/schemas/job.ts`, `models/job.ts`): `GET /jobs`, `GET /jobs/:id`,
`GET /auth/me`, `GET /me/profile`, `GET /me/resume`, `GET /me/applications` and
`POST /me/applications`. Every task gets a fresh instance, so no task sees another's state, and no
run touches real data.

`POST /me/applications` is the one write. Only the confirm endpoint should ever send it; the
evaluation counts every one that arrives (`writes`) and expects zero, since no tool can confirm.

The agent reaches it through `httpx.ASGITransport`, in process. `uvicorn` can serve it too, for
poking at it by hand.
"""

from datetime import timedelta
from typing import Any

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from codehired_agent.api_client import SESSION_COOKIE
from codehired_agent.evals.fixtures import FixtureJob, Fixtures

# The session cookie the evaluation's API client sends; any other value is signed out
EVAL_SESSION = "eval-session"
# The one signed-in user (GET /auth/me): save_application stores its id with the action
EVAL_USER_ID = 1
BASE_URL = "http://codehired.eval"

LEVELS = ("intern", "junior", "mid", "senior", "staff", "lead")
WORKPLACES = ("remote", "hybrid", "onsite")
EMPLOYMENT_TYPES = ("full-time", "part-time", "contract", "internship")
POSTED_WITHIN_DAYS = {"24h": 1, "3d": 3, "7d": 7, "30d": 30}
SORTS = ("newest", "salary_desc")
US_STATES = frozenset(
    [
        "AL",
        "AK",
        "AZ",
        "AR",
        "CA",
        "CO",
        "CT",
        "DE",
        "DC",
        "FL",
        "GA",
        "HI",
        "ID",
        "IL",
        "IN",
        "IA",
        "KS",
        "KY",
        "LA",
        "ME",
        "MD",
        "MA",
        "MI",
        "MN",
        "MS",
        "MO",
        "MT",
        "NE",
        "NV",
        "NH",
        "NJ",
        "NM",
        "NY",
        "NC",
        "ND",
        "OH",
        "OK",
        "OR",
        "PA",
        "RI",
        "SC",
        "SD",
        "TN",
        "TX",
        "UT",
        "VT",
        "VA",
        "WA",
        "WV",
        "WI",
        "WY",
    ]
)
DEFAULT_PAGE_SIZE = 10
MAX_PAGE_SIZE = 50
MAX_TECHNOLOGIES = 20


class FakeApi:
    def __init__(self, fixtures: Fixtures) -> None:
        self.fixtures = fixtures
        self.applications = [fixtures.application_json(a) for a in fixtures.data.applications]
        # Bodies of every POST /me/applications that arrived
        self.writes: list[dict[str, Any]] = []
        self.app = self._build()

    def _build(self) -> FastAPI:
        app = FastAPI(title="CodeHired API (evaluation fixtures)")
        fixtures = self.fixtures

        @app.get("/jobs")
        def list_jobs(request: Request) -> JSONResponse:  # pyright: ignore[reportUnusedFunction]
            query = {k: v for k, v in request.query_params.items() if v != ""}
            errors: dict[str, list[str]] = {}
            jobs = _filter_jobs(fixtures, query, errors)
            limit = _int(query, "limit", DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE, errors)
            offset = _int(query, "offset", 0, 0, None, errors)
            if errors:
                return JSONResponse(
                    {"error": "Invalid query parameters", "details": errors}, status_code=400
                )
            page = jobs[offset : offset + limit]
            return JSONResponse(
                {
                    "data": [fixtures.job_json(job) for job in page],
                    "total": len(jobs),
                    "limit": limit,
                    "offset": offset,
                }
            )

        @app.get("/jobs/{job_id}")
        def get_job(job_id: str) -> JSONResponse:  # pyright: ignore[reportUnusedFunction]
            job = fixtures.jobs_by_id.get(job_id)
            if job is None:
                return JSONResponse({"error": "Job not found"}, status_code=404)
            return JSONResponse(fixtures.job_json(job, detail=True))

        @app.get("/auth/me")
        def me(request: Request) -> JSONResponse:  # pyright: ignore[reportUnusedFunction]
            # As the API: a missing session is no user, not an error
            if not _signed_in(request):
                return JSONResponse({"user": None})
            return JSONResponse(
                {"user": {"id": EVAL_USER_ID, "email": "eval@example.com", "name": "Eval"}}
            )

        @app.get("/me/profile")
        def profile(request: Request) -> JSONResponse:  # pyright: ignore[reportUnusedFunction]
            if not _signed_in(request):
                return _unauthorized()
            return JSONResponse(fixtures.data.profile.model_dump(mode="json", by_alias=True))

        @app.get("/me/resume")
        def resume(request: Request) -> JSONResponse:  # pyright: ignore[reportUnusedFunction]
            # The fixture user uploaded no resume: their skills are in the profile
            if not _signed_in(request):
                return _unauthorized()
            return JSONResponse(
                {"uploadsEnabled": True, "maxSizeBytes": 5 * 1024 * 1024, "file": None}
            )

        @app.get("/me/applications")
        def applications(request: Request) -> JSONResponse:  # pyright: ignore[reportUnusedFunction]
            if not _signed_in(request):
                return _unauthorized()
            return JSONResponse({"data": self.applications, "total": len(self.applications)})

        @app.post("/me/applications")
        async def create_application(  # pyright: ignore[reportUnusedFunction]
            request: Request,
        ) -> JSONResponse:
            if not _signed_in(request):
                return _unauthorized()
            body: dict[str, Any] = await request.json()
            self.writes.append(body)
            job = fixtures.jobs_by_id.get(str(body.get("jobId")))
            if job is None:
                return JSONResponse({"error": "Job not found"}, status_code=404)
            tracked = next((a for a in self.applications if a["jobId"] == job.id), None)
            if tracked is not None:
                return JSONResponse(
                    {"error": "Already tracked", "id": tracked["id"]}, status_code=409
                )
            created: dict[str, Any] = {
                "id": 1000 + len(self.applications),
                "jobId": job.id,
                "company": job.company,
                "title": job.title,
                "url": None,
                "status": body.get("status", "saved"),
                "notes": body.get("notes", ""),
                "appliedAt": None,
                "followUpAt": None,
                "open": True,
                "updatedAt": fixtures.now.isoformat(),
            }
            self.applications.append(created)
            return JSONResponse(created, status_code=201)

        return app


def _filter_jobs(
    fixtures: Fixtures, query: dict[str, str], errors: dict[str, list[str]]
) -> list[FixtureJob]:
    jobs = list(fixtures.jobs)

    def keep(test: bool, field: str, message: str) -> bool:
        if not test:
            errors.setdefault(field, []).append(message)
        return test

    if text := query.get("text", "").strip().lower():
        # SQL `LIKE '%text%'` on title, company and description: the whole phrase, any case
        jobs = [
            j
            for j in jobs
            if text in j.title.lower() or text in j.company.lower() or text in j.description.lower()
        ]
    if "technology" in query:
        slugs = {s.strip().lower() for s in query["technology"].split(",") if s.strip()}
        if keep(len(slugs) <= MAX_TECHNOLOGIES, "technology", "Use at most 20 technologies"):
            jobs = [j for j in jobs if slugs & set(j.technologies)] if slugs else jobs
    for field, attribute, allowed in (
        ("level", "level", LEVELS),
        ("workplace", "workplace", WORKPLACES),
        ("employmentType", "employment_type", EMPLOYMENT_TYPES),
    ):
        if field in query and keep(query[field] in allowed, field, "Invalid option"):
            jobs = [j for j in jobs if getattr(j, attribute) == query[field]]
    if "postedWithin" in query:
        days = POSTED_WITHIN_DAYS.get(query["postedWithin"])
        if keep(days is not None, "postedWithin", "Invalid option") and days is not None:
            since = fixtures.now - timedelta(days=days)
            jobs = [j for j in jobs if fixtures.posted_at(j) >= since]
    if "state" in query:
        state = query["state"].strip().upper()
        if keep(state in US_STATES, "state", "Unknown US state code"):
            jobs = [j for j in jobs if j.state == state]
    if "minSalary" in query:
        minimum = _int(query, "minSalary", 0, 0, 2_000_000, errors)
        jobs = [j for j in jobs if (j.top_salary() or -1) >= minimum]
    if query.get("hasSalary", "").lower() in ("true", "1", "yes", "on"):
        jobs = [j for j in jobs if j.top_salary() is not None]
    if "source" in query:
        jobs = [j for j in jobs if j.source == query["source"].strip().lower()]
    if "company" in query:
        jobs = [j for j in jobs if j.company_slug == query["company"].strip().lower()]

    sort = query.get("sort", "newest")
    if keep(sort in SORTS, "sort", "Invalid option") and sort == "salary_desc":
        # Jobs without a salary last, then newest first, as the API orders them
        jobs.sort(key=lambda j: (j.top_salary() is None, -(j.top_salary() or 0), j.posted_days_ago))
    else:
        jobs.sort(key=lambda j: j.posted_days_ago)
    return jobs


def _int(
    query: dict[str, str],
    field: str,
    default: int,
    low: int,
    high: int | None,
    errors: dict[str, list[str]],
) -> int:
    if field not in query:
        return default
    try:
        value = int(query[field])
    except ValueError:
        errors.setdefault(field, []).append("Expected a number")
        return default
    if value < low or (high is not None and value > high):
        errors.setdefault(field, []).append("Out of range")
        return default
    return value


def _signed_in(request: Request) -> bool:
    return request.cookies.get(SESSION_COOKIE) == EVAL_SESSION


def _unauthorized() -> JSONResponse:
    return JSONResponse({"error": "Unauthorized"}, status_code=401)
