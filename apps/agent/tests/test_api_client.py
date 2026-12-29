import httpx
import pytest
import respx

from codehired_agent.api_client import (
    ApiClient,
    ApiError,
    ApiUnavailableError,
    JobFilters,
    JobNotFoundError,
    NewApplication,
    RetryLimits,
)
from tests.conftest import API_URL, job_detail_json, job_json, page_json


async def test_search_sends_the_api_query_names(api: respx.MockRouter, client: ApiClient) -> None:
    route = api.get("/jobs").respond(json=page_json(job_json()))

    page = await client.search_jobs(
        JobFilters(
            technology=["python", "django"],
            workplace=["remote", "hybrid"],
            posted_within="7d",
            min_salary=120000,
            has_salary=True,
            employment_type=["contract"],
            limit=5,
        )
    )

    params = route.calls.last.request.url.params
    assert dict(params) == {
        "technology": "python,django",
        "workplace": "remote,hybrid",
        "postedWithin": "7d",
        "minSalary": "120000",
        "hasSalary": "true",
        "employmentType": "contract",
        "limit": "5",
    }
    assert page.total == 1
    assert page.data[0].employment_type == "full-time"


async def test_search_leaves_out_unset_and_false_filters(
    api: respx.MockRouter, client: ApiClient
) -> None:
    route = api.get("/jobs").respond(json=page_json())

    await client.search_jobs(JobFilters(has_salary=False, text=""))

    assert dict(route.calls.last.request.url.params) == {}


async def test_search_reports_the_fields_the_api_rejected(
    api: respx.MockRouter, client: ApiClient
) -> None:
    api.get("/jobs").respond(
        400,
        json={"error": "Invalid query parameters", "details": {"state": ["Unknown US state code"]}},
    )

    with pytest.raises(ApiError, match="state: Unknown US state code"):
        await client.search_jobs(JobFilters(state="ZZ"))


async def test_get_job_reads_the_detail(api: respx.MockRouter, client: ApiClient) -> None:
    api.get("/jobs/abc-123").respond(
        json=job_detail_json(id="abc-123", descriptionHtml="<p>Hi</p>")
    )

    job = await client.get_job("abc-123")

    assert job.id == "abc-123"
    assert job.description_html == "<p>Hi</p>"


async def test_get_job_404_is_job_not_found(api: respx.MockRouter, client: ApiClient) -> None:
    api.get("/jobs/123").respond(404, json={"error": "Job not found"})

    with pytest.raises(JobNotFoundError, match="No job with id 123"):
        await client.get_job("123")


@pytest.mark.parametrize("job_id", ["../me/applications", "a/b", "a.b", "", "x" * 101])
async def test_get_job_refuses_ids_that_are_not_ids(
    api: respx.MockRouter, client: ApiClient, job_id: str
) -> None:
    with pytest.raises(JobNotFoundError):
        await client.get_job(job_id)

    assert not api.calls


async def test_server_error_is_an_api_error(api: respx.MockRouter, client: ApiClient) -> None:
    api.get("/jobs").respond(500, json={"error": "Internal server error"})

    with pytest.raises(ApiError, match="status 500"):
        await client.search_jobs(JobFilters())


async def test_unreadable_answer_is_an_api_error(api: respx.MockRouter, client: ApiClient) -> None:
    api.get("/jobs").respond(200, text="<html>proxy error</html>")

    with pytest.raises(ApiError, match="could not read"):
        await client.search_jobs(JobFilters())


async def test_api_down_is_an_api_error(api: respx.MockRouter, client: ApiClient) -> None:
    api.get("/jobs").mock(side_effect=httpx.ConnectError("refused"))

    with pytest.raises(ApiError, match=f"Could not reach the CodeHired API at {API_URL}"):
        await client.search_jobs(JobFilters())


async def test_timeout_is_an_api_error(api: respx.MockRouter, client: ApiClient) -> None:
    api.get("/jobs").mock(side_effect=httpx.ReadTimeout("slow"))

    with pytest.raises(ApiError, match="did not answer in time"):
        await client.search_jobs(JobFilters())


async def test_session_token_goes_in_the_session_cookie(api: respx.MockRouter) -> None:
    route = api.get("/jobs").respond(json=page_json())

    await ApiClient(API_URL, session_token="tok").search_jobs(JobFilters())

    assert route.calls.last.request.headers["cookie"] == "codehired_session=tok"


async def test_no_cookie_without_a_token(api: respx.MockRouter, client: ApiClient) -> None:
    route = api.get("/jobs").respond(json=page_json())

    await client.search_jobs(JobFilters())

    assert "cookie" not in route.calls.last.request.headers


# A second try for reads (#355)


@pytest.mark.parametrize(
    "failure",
    [
        httpx.ReadTimeout("slow"),
        httpx.ConnectTimeout("slow"),
        httpx.ConnectError("refused"),
        httpx.RemoteProtocolError("dropped"),
    ],
)
async def test_a_read_is_tried_once_more_and_logged_without_its_query(
    api: respx.MockRouter,
    client: ApiClient,
    caplog: pytest.LogCaptureFixture,
    failure: Exception,
) -> None:
    route = api.get("/jobs").mock(side_effect=[failure, httpx.Response(200, json=page_json())])

    page = await client.search_jobs(JobFilters(text="my secret search"))

    assert page.data == []
    assert route.call_count == 2
    (record,) = [r for r in caplog.records if r.levelname == "WARNING"]
    assert "GET /jobs failed" in record.getMessage()
    assert type(failure).__name__ in record.getMessage()
    assert "secret" not in record.getMessage()


async def test_a_read_is_tried_twice_at_most(
    api: respx.MockRouter, client: ApiClient, caplog: pytest.LogCaptureFixture
) -> None:
    route = api.get("/jobs").mock(side_effect=httpx.ReadTimeout("slow"))

    with pytest.raises(ApiUnavailableError, match="did not answer in time"):
        await client.search_jobs(JobFilters())

    assert route.call_count == 2
    assert [r.levelname for r in caplog.records if r.name.endswith("api_client")] == ["WARNING"] * 2


async def test_a_write_is_never_tried_again(api: respx.MockRouter, client: ApiClient) -> None:
    route = api.post("/me/applications").mock(side_effect=httpx.ReadTimeout("slow"))

    with pytest.raises(ApiError, match="did not answer in time"):
        await client.create_application(NewApplication(job_id="abc", status="saved"))

    assert route.call_count == 1


class SlowApi:
    """A clock, and an API that takes 10 s of it to time out, as many times as told."""

    def __init__(self) -> None:
        self.now = 1_000.0
        self.timeouts = 0

    def __call__(self) -> float:
        return self.now

    def answer(self, _request: httpx.Request) -> httpx.Response:
        if self.timeouts:
            self.timeouts -= 1
            self.now += 10
            raise httpx.ReadTimeout("slow")
        return httpx.Response(200, json=page_json())


async def test_a_requests_second_tries_stop_after_one_timeout(api: respx.MockRouter) -> None:
    slow = SlowApi()
    api.get("/jobs").mock(side_effect=slow.answer)
    client = ApiClient(API_URL, retry_limits=RetryLimits(), clock=slow)

    slow.timeouts = 1
    await client.search_jobs(JobFilters())
    slow.timeouts = 1
    with pytest.raises(ApiUnavailableError):
        await client.search_jobs(JobFilters())

    # A client with no limits, such as the MCP server's, outlives many requests
    unlimited = ApiClient(API_URL, clock=slow)
    for _ in range(5):
        slow.timeouts = 1
        await unlimited.search_jobs(JobFilters())


async def test_late_in_a_request_a_read_has_no_second_try(api: respx.MockRouter) -> None:
    slow = SlowApi()
    api.get("/jobs").mock(side_effect=slow.answer)
    client = ApiClient(API_URL, retry_limits=RetryLimits(), clock=slow)

    slow.now += 75
    slow.timeouts = 1
    with pytest.raises(ApiUnavailableError):
        await client.search_jobs(JobFilters())
