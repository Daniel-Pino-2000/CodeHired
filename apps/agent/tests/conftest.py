from collections.abc import Iterator
from typing import Any

import pytest
import respx

from codehired_agent.api_client import ApiClient

API_URL = "http://api.test"


def job_json(**overrides: Any) -> dict[str, Any]:
    """A job as GET /jobs returns it (camelCase, as packages/shared/api.d.ts)."""
    job: dict[str, Any] = {
        "id": "5f0c6a9e-1b2c-4d3e-8f90-123456789abc",
        "title": "Senior Python Engineer",
        "company": "Acme",
        "location": "Remote, US",
        "workplace": "remote",
        "level": "senior",
        "employmentType": "full-time",
        "salaryMin": 150000,
        "salaryMax": 190000,
        "currency": "USD",
        "technologies": ["python", "django", "postgresql", "aws", "docker", "redis", "kafka"],
        "description": "Build our APIs in Python. You will own the billing service.",
        "descriptionIsSnippet": False,
        "createdAt": "2026-11-30T12:00:00.000Z",
        "postedAt": "2026-11-30T12:00:00.000Z",
        "closesAt": None,
        "source": {
            "id": "greenhouse",
            "name": "Greenhouse",
            "publisher": None,
            "url": "https://boards.greenhouse.io/acme/jobs/1",
            "credit": None,
        },
        "companyProfile": None,
    }
    return {**job, **overrides}


def job_detail_json(**overrides: Any) -> dict[str, Any]:
    """A job as GET /jobs/:id returns it."""
    return job_json(**{"descriptionHtml": None, "alsoPostedOn": [], **overrides})


def page_json(*jobs: dict[str, Any], total: int | None = None) -> dict[str, Any]:
    return {
        "data": list(jobs),
        "total": len(jobs) if total is None else total,
        "limit": 10,
        "offset": 0,
    }


@pytest.fixture
def api() -> Iterator[respx.MockRouter]:
    # assert_all_mocked: any request to a route not declared here fails the test, so no test can
    # reach the network
    with respx.mock(base_url=API_URL, assert_all_called=False, assert_all_mocked=True) as router:
        yield router


def me_json(user_id: int = 1, *, verification_required: bool = False) -> dict[str, Any]:
    """GET /auth/me for a signed-in user; `verification_required` for one who must verify their
    email before using AI features (#182)."""
    return {
        "user": {
            "id": user_id,
            "email": "ana@example.com",
            "name": "Ana",
            "emailVerified": not verification_required,
            "verificationRequired": verification_required,
        }
    }


@pytest.fixture
def client() -> ApiClient:
    return ApiClient(API_URL)


def application_json(**overrides: Any) -> dict[str, Any]:
    """An application as GET/POST /me/applications returns it."""
    application: dict[str, Any] = {
        "id": 7,
        "jobId": "5f0c6a9e-1b2c-4d3e-8f90-123456789abc",
        "company": "Acme",
        "title": "Senior Python Engineer",
        "url": "https://boards.greenhouse.io/acme/jobs/1",
        "source": "Greenhouse",
        "status": "applied",
        "notes": "",
        "appliedAt": "2026-12-01",
        "followUpAt": None,
        "open": True,
        "createdAt": "2026-12-01T10:00:00.000Z",
        "updatedAt": "2026-12-02T10:00:00.000Z",
    }
    return {**application, **overrides}


def applications_json(*applications: dict[str, Any]) -> dict[str, Any]:
    return {"data": list(applications), "total": len(applications)}
