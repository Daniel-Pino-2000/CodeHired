"""FastAPI app: the health check, the chat endpoint, the confirm endpoint for pending writes and
the fit check.

`POST /agent/chat` builds an MCP server bound to the caller's own session (cookie forwarded to the
CodeHired API), connects to it in process as an MCP client and runs the agent loop over it.
`POST /agent/chat/stream` does the same and streams the answer as server-sent events (#235,
chat_stream.py); the web app falls back to `/agent/chat` where the stream isn't served.
`POST /agent/fit-check` runs a short fixed workflow instead (fitcheck.py) and answers with JSON, as
do `POST /agent/tailor/questions` and `POST /agent/tailor` (tailor.py, #135),
`POST /agent/strengthen/questions` and `POST /agent/strengthen` (strengthen.py, #135), and
`POST /agent/resume/parse` (resume_parse.py, #135).

While `AI_FEATURES=paused`, each of those answers `503 {code: "ai_paused"}` before any model call,
except for the allowlisted users, and `GET /agent/status` tells the web app so (pause.py, #220).

Every model call, and every request the pause refuses, writes one anonymous row to the database for
the admin page (monitoring.py, #232). `POST /agent/feedback/outcomes`, `/regenerated` and `/rating`
record, as anonymous names and numbers, how users treat the suggestions (feedback.py, #234); they
call no model and are never paused.

State that must outlive a request (pending writes, each posting's requirements, the daily counts)
lives in the agent's database (db.py), so the hosted demo can run as a serverless function
(hosted.py).
"""

import asyncio
import logging
import math
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from typing import Annotated, Literal

from fastapi import Cookie, FastAPI, HTTPException, Request, Response
from fastapi.responses import JSONResponse, StreamingResponse
from mcp import Client
from pydantic import BaseModel, Field

from codehired_agent.api_client import (
    SESSION_COOKIE,
    AlreadyTrackedError,
    ApiClient,
    ApiError,
    ApiUnavailableError,
    JobNotFoundError,
    NotSignedInError,
    RetryLimits,
)
from codehired_agent.chat_stream import STREAM_HEADERS, chat_events
from codehired_agent.config import Settings, get_settings
from codehired_agent.db import Database, DatabaseError, database_from_url
from codehired_agent.degrees import NOT_READ, load_education
from codehired_agent.feedback import (
    FeedbackRecorder,
    OutcomesRequest,
    RatingRequest,
    RegeneratedRequest,
)
from codehired_agent.fitcheck import (
    FitCheck,
    FitCheckError,
    JobRequirements,
    RequirementsStore,
    asks_for_degree,
    compare,
    extract_requirements,
    nothing_to_compare,
    preview_check,
)
from codehired_agent.loop import Guards, OnEvent, model_daily_limit_message, run_agent
from codehired_agent.mcp_server import build_server
from codehired_agent.models import Application, Job, ResumeFact, ReviewedResume
from codehired_agent.monitoring import CallRecorder, FeatureTagMiddleware, MonitoredProvider
from codehired_agent.pasted import Posting, PrivateReadings, load_posting
from codehired_agent.pause import AI_PAUSED_CODE, AiPause, AiPaused
from codehired_agent.pending import (
    PendingActionExpired,
    PendingActionNotFound,
    PendingActionStore,
    PendingActionUsed,
)
from codehired_agent.providers import provider_from_settings
from codehired_agent.providers.base import (
    ChatProvider,
    Message,
    ProviderError,
    ProviderRateLimited,
)
from codehired_agent.providers.retry import RetryOnRateLimit
from codehired_agent.ratelimit import RateLimiter
from codehired_agent.resume_parse import ResumeParse, ResumeParseError, parse_resume
from codehired_agent.strengthen import (
    MAX_TARGET_JOBS,
    NO_SKILLS_MESSAGE,
    NO_TARGETS_MESSAGE,
    StrengthenError,
    Strengthening,
    TargetRoles,
    strengthen,
    strengthen_questions,
    target_roles,
)
from codehired_agent.tailor import (
    GapQuestion,
    TailorError,
    Tailoring,
    gap_questions,
    resume_view,
    tailor,
)
from codehired_agent.tools.applications import PendingActionInfo
from codehired_agent.tools.fit import (
    Candidate,
    CandidateError,
    load_candidate,
    read_resume_file,
)
from codehired_agent.tools.technologies import technology_label
from codehired_agent.trajectory import StopReason, Trajectory, TrajectoryLog
from codehired_agent.usage import (
    BUDGET_USED_MESSAGE,
    WRITE_TIMEOUT_SECONDS,
    ChatsUsedUp,
    DailyUsage,
    in_time,
)

logger = logging.getLogger(__name__)

# Earlier turns a client may send back with a request: enough for a follow-up question
MAX_HISTORY = 20

NOT_SET_UP_MESSAGE = "The agent isn't set up on this server yet: it has no language model key."
FIT_CHECK_NOT_SET_UP_MESSAGE = (
    "The fit check isn't set up on this server yet: it has no language model key."
)
SIGN_IN_TO_CHAT_MESSAGE = "Sign in to chat with the agent."
SIGN_IN_TO_CHECK_MESSAGE = "Sign in to check how well this job fits you."
SIGN_IN_TO_TAILOR_MESSAGE = "Sign in to tailor your application."
TAILOR_NOT_SET_UP_MESSAGE = (
    "Tailoring isn't set up on this server yet: it has no language model key."
)
NO_RESUME_MESSAGE = (
    "Upload your resume on your profile first: tailoring works only from what your resume says."
)
SIGN_IN_TO_READ_RESUME_MESSAGE = "Sign in to review your resume."
RESUME_PARSE_NOT_SET_UP_MESSAGE = (
    "Reading your resume isn't set up on this server yet: it has no language model key."
)
NO_RESUME_TEXT_MESSAGE = (
    "Upload your resume on your profile first. If you did, no text could be read from it (is it "
    "a scan?): upload it again as a PDF or DOCX with text."
)
RESUME_PARSES_USED_MESSAGE = (
    "Reading your resume counts as {units} of your {limit} daily agent messages, and you have "
    "fewer left today. They reset at 00:00 UTC."
)
SIGN_IN_TO_STRENGTHEN_MESSAGE = "Sign in to strengthen your resume."
STRENGTHEN_NOT_SET_UP_MESSAGE = (
    "Strengthening your resume isn't set up on this server yet: it has no language model key."
)
STRENGTHENS_USED_MESSAGE = (
    "Strengthening your resume counts as {units} of your {limit} daily agent messages, and you "
    "have fewer left today. They reset at 00:00 UTC."
)
TAILORS_USED_MESSAGE = (
    "Tailoring counts as {units} of your {limit} daily agent messages, and you have fewer left "
    "today. They reset at 00:00 UTC."
)
# The database or the CodeHired API is slow or down
BUSY_MESSAGE = "CodeHired is busy right now. Try again in a minute."
EMAIL_UNVERIFIED_MESSAGE = (
    "Verify your email first: open the link we emailed you, or send a new one from the banner at "
    "the top of the page."
)


# Feedback requests a client may send a minute: a download or a thumb each
FEEDBACK_PER_MINUTE = 60


class EmailUnverified(Exception):
    """The API says the signed-in account must verify its email before using AI features (#182).
    Answered `403 {detail, code: "email_unverified"}`, the code the web app checks."""


class Turn(BaseModel):
    role: Literal["user", "assistant"]
    content: str = Field(max_length=8000)


class ChatRequest(BaseModel):
    message: str = Field(min_length=1, max_length=2000)
    # The conversation so far, oldest first, as text: the server keeps no chat state
    history: list[Turn] = Field(default_factory=lambda: [], max_length=MAX_HISTORY)


class ToolCallInfo(BaseModel):
    """A tool the agent ran, for the chat to show what it looked up."""

    name: str
    arguments: dict[str, object] | str
    ok: bool


class ChatReply(BaseModel):
    answer: str
    stop_reason: StopReason
    # Writes the model asked for; each waits for POST /agent/actions/{id}/confirm
    pending_actions: list[PendingActionInfo]
    tool_calls: list[ToolCallInfo]
    # The trajectory log record of this request
    trajectory_id: str
    steps: int
    # Messages the user may still send today, or None without a cap
    chats_left_today: int | None = None


class FitCheckRequest(BaseModel):
    job_id: str = Field(min_length=1, max_length=100)


class TailorRequest(BaseModel):
    job_id: str = Field(min_length=1, max_length=100)


class GapQuestions(BaseModel):
    """POST /agent/tailor/questions' answer: the fit check's verdict and the questions to ask."""

    job_id: str
    verdict: str
    verdict_label: str
    score: int | None
    questions: list[GapQuestion]
    # True when the fit check came from the cache, with no model call
    fit_cached: bool
    # Only a preview, which names nothing to ask about (#359)
    nothing_to_compare: bool = False


class StrengthenQuestions(BaseModel):
    """POST /agent/strengthen/questions' answer: the target roles and the questions to ask."""

    targets: TargetRoles
    questions: list[GapQuestion]


class AgentStatus(BaseModel):
    """GET /agent/status: whether the AI features are paused for the caller (#220)."""

    ai_paused: bool
    # The notice to show instead of the features, while paused
    message: str | None = None
    back_by: str | None = None


class ConfirmedAction(BaseModel):
    status: Literal["done"] = "done"
    summary: str
    application: Application


def create_app(
    settings: Settings | None = None,
    pending: PendingActionStore | None = None,
    provider: ChatProvider | None = None,
    trajectory_log: TrajectoryLog | None = None,
    requirements_store: RequirementsStore | None = None,
    db: Database | None = None,
) -> FastAPI:
    """`provider` defaults to the model the settings name; tests pass a scripted one. `db`
    defaults to the database the settings name (in memory without one)."""
    settings = settings or get_settings()
    app = FastAPI(title="CodeHired agent")
    db = db or database_from_url(settings.database_url, settings.database_auth_token)
    app.state.pending = pending or PendingActionStore(db)
    store: PendingActionStore = app.state.pending
    configured = provider or provider_from_settings(settings)
    recorder = CallRecorder(db)
    # The provider's per-minute 429 is waited out (providers/retry.py), and each call is recorded
    # (monitoring.py)
    model = (
        MonitoredProvider(RetryOnRateLimit(configured), recorder)
        if configured is not None
        else None
    )
    log = trajectory_log or TrajectoryLog(settings.agent_log_path)
    limiter = RateLimiter(settings.agent_rate_limit_per_minute)
    feedback = FeedbackRecorder(db)
    # Feedback calls no model: its own, looser limit, so it never uses up the model routes' one
    feedback_limiter = RateLimiter(FEEDBACK_PER_MINUTE)
    readings = requirements_store or RequirementsStore(db)
    private_readings = PrivateReadings(db)
    usage = DailyUsage(
        db,
        token_budget=settings.agent_daily_token_budget,
        chats_per_user=settings.agent_chats_per_user_per_day,
        write_timeout=WRITE_TIMEOUT_SECONDS,
    )
    pause = AiPause.from_settings(settings)
    # Tags the requests that call the model with their feature, for the call rows
    app.add_middleware(FeatureTagMiddleware)

    @app.exception_handler(DatabaseError)
    async def database_down(  # pyright: ignore[reportUnusedFunction]
        request: Request, exc: DatabaseError
    ) -> JSONResponse:
        logger.error("agent database error on %s: %s", request.url.path, exc)
        return JSONResponse({"detail": BUSY_MESSAGE}, status_code=503)

    @app.exception_handler(EmailUnverified)
    async def email_unverified(  # pyright: ignore[reportUnusedFunction]
        _request: Request, _exc: EmailUnverified
    ) -> JSONResponse:
        return JSONResponse(
            {"detail": EMAIL_UNVERIFIED_MESSAGE, "code": "email_unverified"}, status_code=403
        )

    @app.exception_handler(AiPaused)
    async def ai_paused(  # pyright: ignore[reportUnusedFunction]
        _request: Request, exc: AiPaused
    ) -> JSONResponse:
        if model is not None:
            await recorder.record_paused(model.model)
        return JSONResponse(
            {
                "detail": exc.pause.message,
                "code": AI_PAUSED_CODE,
                "back_by": exc.pause.back_by or None,
            },
            status_code=503,
        )

    def api_client(session: str | None) -> ApiClient:
        """The CodeHired API as the caller, for one request."""
        return ApiClient(
            settings.codehired_api_url, session_token=session, retry_limits=RetryLimits()
        )

    async def paused_for(session: str | None) -> bool:
        """Whether the AI features are paused for this caller. Asks the API who is signed in only
        while paused with an allowlist; an answer it can't get counts as not allowlisted."""
        if not pause.paused:
            return False
        if not session or not pause.allowlist:
            return True
        try:
            user = await api_client(session).current_user()
        except ApiError as exc:
            logger.warning("AI features paused; couldn't ask who is signed in: %s", exc)
            return True
        return not pause.allows(user.id if user is not None else None)

    async def stop_if_paused(session: str | None) -> None:
        """First thing in every route that may call the model: the 503 that says the AI features
        are paused, for everyone outside the allowlist."""
        if await paused_for(session):
            raise AiPaused(pause)

    async def verified_user_id(client: ApiClient, sign_in_message: str) -> int:
        """The signed-in user's id, asked of the API before a request spends the shared model
        quota: 401 without a session, 403 while the account must verify its email first (#182).
        The API decides who must (grace periods included); this only reads its answer."""
        try:
            user = await client.current_user()
        except ApiError as exc:
            raise api_failed(exc) from exc
        if user is None:
            raise HTTPException(401, sign_in_message)
        if user.verification_required:
            raise EmailUnverified()
        return user.id

    async def tokens_left_or_stop() -> int | None:
        """Today's tokens left, or the 429 that says the day's budget is used up."""
        left = await usage.tokens_left()
        if left is not None and left < settings.agent_min_tokens_to_start:
            raise HTTPException(
                429,
                BUDGET_USED_MESSAGE,
                headers={"Retry-After": str(usage.seconds_until_reset())},
            )
        return left

    async def count_tokens(kind: str, tokens: int) -> None:
        """Counts what a request used, after the model has answered. A count that fails never
        costs the user the answer (#355): `usage` keeps the tokens for its next count."""
        try:
            total = await usage.add_tokens(tokens)
        except DatabaseError as exc:
            logger.warning("agent %s: %d tokens not counted yet: %s", kind, tokens, exc)
            return
        budget = f" of {usage.token_budget}" if usage.token_budget else ""
        logger.info(
            "agent %s: %d tokens; %s so far: %d tokens%s in %d requests",
            kind,
            tokens,
            total.day,
            total.tokens,
            budget,
            total.requests,
        )

    async def store_reading(requirements: JobRequirements, owner: int | None) -> None:
        """Stores a posting's reading for the next check: for everyone, or for `owner` alone when
        they pasted the text (#359). One that can't be stored is read again then; this check goes
        on (#355)."""
        put = (
            readings.put(requirements)
            if owner is None
            else private_readings.put(owner, requirements)
        )
        try:
            await in_time(put, WRITE_TIMEOUT_SECONDS)
        except DatabaseError as exc:
            logger.warning("agent fit check: the reading was not stored: %s", exc)

    def rate_limit(request: Request) -> None:
        # Behind a proxy this is the proxy's address: configure uvicorn's --forwarded-allow-ips
        client_ip = request.client.host if request.client else "unknown"
        wait = limiter.check(client_ip)
        if wait is not None:
            raise HTTPException(
                429,
                "Too many requests. Try again in a minute.",
                headers={"Retry-After": str(math.ceil(wait))},
            )

    @app.get("/health")
    def health() -> dict[str, str]:  # pyright: ignore[reportUnusedFunction]
        return {"status": "ok"}

    @app.get("/agent/health")
    def agent_health() -> dict[str, str | bool]:  # pyright: ignore[reportUnusedFunction]
        """Where the agent is served under the web app's origin (hosted.py): up, and whether a
        model is set up. Calls no model."""
        return {"status": "ok", "model_configured": model is not None}

    @app.get("/agent/status")
    async def agent_status(  # pyright: ignore[reportUnusedFunction]
        session: Annotated[str | None, Cookie(alias=SESSION_COOKIE)] = None,
    ) -> AgentStatus:
        """Whether the AI features are paused for the caller, and the notice to show then. Calls
        no model; while on, not even the API."""
        if not await paused_for(session):
            return AgentStatus(ai_paused=False)
        return AgentStatus(ai_paused=True, message=pause.message, back_by=pause.back_by or None)

    async def feedback_from_user(request: Request, session: str | None) -> bool:
        """Whether a feedback request may be recorded: 401 without a session, 429 past the limit.
        Only signed-in users' feedback counts, but the row never says whose it is. An API that
        can't say who is signed in loses the feedback, never the user's action."""
        if not session:
            raise HTTPException(401, "Sign in to send feedback.")
        client_ip = request.client.host if request.client else "unknown"
        if feedback_limiter.check(client_ip) is not None:
            raise HTTPException(429, "Too many requests. Try again in a minute.")
        try:
            user = await api_client(session).current_user()
        except Exception as exc:  # noqa: BLE001 - feedback never fails the user's action
            logger.warning("Feedback: couldn't ask who is signed in (%s)", type(exc).__name__)
            return False
        if user is None:
            raise HTTPException(401, "Sign in to send feedback.")
        return True

    @app.post("/agent/feedback/outcomes", status_code=204)
    async def feedback_outcomes(  # pyright: ignore[reportUnusedFunction]
        body: OutcomesRequest,
        request: Request,
        session: Annotated[str | None, Cookie(alias=SESSION_COOKIE)] = None,
    ) -> Response:
        """What the user did with each suggestion of a document they downloaded or copied: kept,
        edited (by how much) or rejected. Names and numbers only (feedback.py)."""
        if await feedback_from_user(request, session):
            await feedback.outcomes(body)
        return Response(status_code=204)

    @app.post("/agent/feedback/regenerated", status_code=204)
    async def feedback_regenerated(  # pyright: ignore[reportUnusedFunction]
        body: RegeneratedRequest,
        request: Request,
        session: Annotated[str | None, Cookie(alias=SESSION_COOKIE)] = None,
    ) -> Response:
        """The user asked for a new cover letter instead of this result's."""
        if await feedback_from_user(request, session):
            await feedback.regenerated(body)
        return Response(status_code=204)

    @app.post("/agent/feedback/rating", status_code=204)
    async def feedback_rating(  # pyright: ignore[reportUnusedFunction]
        body: RatingRequest,
        request: Request,
        session: Annotated[str | None, Cookie(alias=SESSION_COOKIE)] = None,
    ) -> Response:
        """A thumb up or down on a result, with one optional reason chip; null takes it back."""
        if await feedback_from_user(request, session):
            await feedback.rating(body)
        return Response(status_code=204)

    async def start_chat(
        body: ChatRequest, request: Request, session: str | None
    ) -> tuple[ApiClient, Guards, int | None]:
        """Everything a chat checks before its first model call, as plain HTTP errors: the pause,
        the setup, the rate limit, who is signed in, the day's budget and the user's messages
        left. Gives the API client, the guards and the messages left today."""
        await stop_if_paused(session)
        if model is None:
            raise HTTPException(503, NOT_SET_UP_MESSAGE)
        rate_limit(request)

        client = api_client(session)
        user_id: int | None = None
        if settings.agent_require_sign_in:
            user_id = await verified_user_id(client, SIGN_IN_TO_CHAT_MESSAGE)
        elif client.has_session:
            # Signed-out chats are allowed here; a signed-in one still needs a verified email
            try:
                user = await client.current_user()
            except ApiError as exc:
                raise api_failed(exc) from exc
            if user is not None and user.verification_required:
                raise EmailUnverified()
            user_id = user.id if user is not None else None

        tokens_left = await tokens_left_or_stop()
        chats_left: int | None = None
        if user_id is not None:
            try:
                chats_left = await usage.take_chat(user_id)
            except ChatsUsedUp as exc:
                raise HTTPException(
                    429, str(exc), headers={"Retry-After": str(usage.seconds_until_reset())}
                ) from exc

        # The loop stops before a model call once this request has used what today has left
        budget = settings.agent_token_budget
        if tokens_left is not None:
            budget = min(budget, tokens_left)
        return client, Guards(max_steps=settings.agent_max_steps, token_budget=budget), chats_left

    async def run_chat(
        body: ChatRequest,
        client: ApiClient,
        guards: Guards,
        chats_left: int | None,
        on_event: OnEvent | None = None,
    ) -> ChatReply:
        assert model is not None
        server = build_server(client, settings.agent_resume_path, pending=store)
        history = [Message(role=t.role, content=t.content) for t in body.history]
        async with Client(server) as tools:
            result = await run_agent(
                model.for_request(), tools, body.message, history, guards, on_event
            )
        log.write(result.trajectory)
        await count_tokens("chat", result.trajectory.input_tokens + result.trajectory.output_tokens)
        return ChatReply(
            answer=result.answer,
            stop_reason=result.stop_reason,
            pending_actions=result.pending_actions,
            tool_calls=_tool_calls(result.trajectory),
            trajectory_id=result.trajectory.id,
            steps=len(result.trajectory.steps),
            chats_left_today=chats_left,
        )

    @app.post("/agent/chat")
    async def chat(  # pyright: ignore[reportUnusedFunction]
        body: ChatRequest,
        request: Request,
        session: Annotated[str | None, Cookie(alias=SESSION_COOKIE)] = None,
    ) -> ChatReply:
        """Run the agent on one message. Signed out (where `AGENT_REQUIRE_SIGN_IN` allows it),
        the job tools still work; the tools that need the user's profile or applications say so
        to the model. The web app's fallback when `/agent/chat/stream` can't be used."""
        client, guards, chats_left = await start_chat(body, request, session)
        return await run_chat(body, client, guards, chats_left)

    @app.post("/agent/chat/stream")
    async def chat_stream(  # pyright: ignore[reportUnusedFunction]
        body: ChatRequest,
        request: Request,
        session: Annotated[str | None, Cookie(alias=SESSION_COOKIE)] = None,
    ) -> StreamingResponse:
        """`/agent/chat`, streamed as server-sent events (#235; the format is in chat_stream.py).
        Every check runs first and refuses with the same HTTP errors as `/agent/chat`, so a paused
        or used-up chat never opens a stream. A client that goes away stops the run: its model
        call is cancelled and recorded as stopped."""
        client, guards, chats_left = await start_chat(body, request, session)

        async def run(on_event: OnEvent) -> ChatReply:
            return await run_chat(body, client, guards, chats_left, on_event)

        async def stopped(tokens: int) -> None:
            await count_tokens("chat (stopped)", tokens)

        return StreamingResponse(
            chat_events(run, chats_left, stopped, request.is_disconnected),
            media_type="text/event-stream",
            headers=STREAM_HEADERS,
        )

    @app.post("/agent/actions/{action_id}/confirm")
    async def confirm_action(  # pyright: ignore[reportUnusedFunction]
        action_id: str,
        session: Annotated[str | None, Cookie(alias=SESSION_COOKIE)] = None,
    ) -> ConfirmedAction:
        """The user confirms a write the agent proposed. The only route to a write: the user's
        client calls it with the user's own session, and no tool can."""
        if not session:
            raise HTTPException(401, "Sign in to confirm this action.")
        client = api_client(session)
        try:
            # The signed-in user's id is asked for only for a save the digest suggested (#134)
            action = await store.take(action_id, client.session_key or "", client.current_user_id)
        except PendingActionNotFound as exc:
            raise HTTPException(404, str(exc)) from exc
        except PendingActionExpired as exc:
            raise HTTPException(410, str(exc)) from exc
        except PendingActionUsed as exc:
            raise HTTPException(409, str(exc)) from exc
        except ApiError as exc:
            # The API didn't say who is signed in: the action stays pending
            raise api_failed(exc) from exc

        try:
            application = await client.create_application(action.application)
        except AlreadyTrackedError as exc:
            raise HTTPException(409, "You already track this job in your applications.") from exc
        except NotSignedInError as exc:
            raise HTTPException(401, str(exc)) from exc
        except JobNotFoundError as exc:
            raise HTTPException(404, "That job is no longer on CodeHired.") from exc
        except ApiError as exc:
            raise HTTPException(502, str(exc)) from exc
        return ConfirmedAction(summary=action.summary, application=application)

    async def signed_in_user_id(client: ApiClient) -> int:
        try:
            user_id = await client.current_user_id()
        except ApiError as exc:
            raise api_failed(exc) from exc
        if user_id is None:
            raise HTTPException(401, SIGN_IN_TO_CHECK_MESSAGE)
        return user_id

    async def run_fit_check(
        request: Request, client: ApiClient, posting: Posting, candidate: Candidate
    ) -> FitCheck:
        """The posting's requirements from the store, or one model call that the limits count to
        read them (#151); then the comparison with this candidate, in code. A preview that names
        nothing to compare is answered without the model (#359)."""
        assert model is not None
        job = posting.job
        # Whose reading it is, when they pasted the text: never looked up in, or added to, the
        # store that everyone shares
        owner = await signed_in_user_id(client) if posting.pasted else None
        requirements = await (
            readings.get(job) if owner is None else private_readings.get(owner, job)
        )
        cached = requirements is not None
        if requirements is None and nothing_to_compare(job, candidate):
            return preview_check(job, candidate, datetime.now(UTC))
        if requirements is None:
            # Only a check that calls the model needs a verified email (#182) and counts against
            # the limits
            await verified_user_id(client, SIGN_IN_TO_CHECK_MESSAGE)
            rate_limit(request)
            tokens_left = await tokens_left_or_stop()
            budget = settings.agent_fit_check_token_budget
            if tokens_left is not None:
                budget = min(budget, tokens_left)
            try:
                requirements = await extract_requirements(model, job, token_budget=budget)
            except ProviderRateLimited as exc:
                raise model_busy(exc) from exc
            except (ProviderError, FitCheckError) as exc:
                raise HTTPException(502, str(exc)) from exc
            await asyncio.gather(
                count_tokens("fit check", requirements.input_tokens + requirements.output_tokens),
                store_reading(requirements, owner),
            )
        # The user's degrees are read only for a posting that asks for one, and only compared here
        education = NOT_READ
        if asks_for_degree(requirements.requirements):
            education = await load_education(client)
        return compare(
            job,
            candidate,
            requirements,
            checked_at=datetime.now(UTC),
            cached=cached,
            education=education,
            pasted=posting.pasted,
        )

    @app.post("/agent/fit-check")
    async def fit_check(  # pyright: ignore[reportUnusedFunction]
        body: FitCheckRequest,
        request: Request,
        session: Annotated[str | None, Cookie(alias=SESSION_COOKIE)] = None,
    ) -> FitCheck:
        """How well one job fits the signed-in user: a verdict, the fit score and the posting's
        requirements, each quoted from the description. Signed-in users only: it reads their
        profile."""
        await stop_if_paused(session)
        if not session:
            raise HTTPException(401, SIGN_IN_TO_CHECK_MESSAGE)
        if model is None:
            raise HTTPException(503, FIT_CHECK_NOT_SET_UP_MESSAGE)
        client = api_client(session)
        try:
            posting = await load_posting(client, body.job_id)
            candidate = await load_candidate(client, settings.agent_resume_path)
        except JobNotFoundError as exc:
            raise HTTPException(404, "That job is no longer on CodeHired.") from exc
        except NotSignedInError as exc:
            raise HTTPException(401, SIGN_IN_TO_CHECK_MESSAGE) from exc
        except CandidateError as exc:
            raise HTTPException(
                422,
                "Add your skills to your profile or upload your resume first: the check compares "
                "them with the job.",
            ) from exc
        except ApiError as exc:
            raise api_failed(exc) from exc

        return await run_fit_check(request, client, posting, candidate)

    async def tailoring_inputs(
        session: str | None, job_id: str
    ) -> tuple[ApiClient, Posting, str, list[ResumeFact]]:
        """The job (with the text the user pasted for it, #359), the resume's text and the saved
        answers, or the HTTP error that says why not."""
        await stop_if_paused(session)
        if not session:
            raise HTTPException(401, SIGN_IN_TO_TAILOR_MESSAGE)
        if model is None:
            raise HTTPException(503, TAILOR_NOT_SET_UP_MESSAGE)
        client = api_client(session)
        try:
            posting = await load_posting(client, job_id)
            resume_text = await client.get_resume_text()
            facts = await client.get_resume_facts()
        except JobNotFoundError as exc:
            raise HTTPException(404, "That job is no longer on CodeHired.") from exc
        except NotSignedInError as exc:
            raise HTTPException(401, SIGN_IN_TO_TAILOR_MESSAGE) from exc
        except ApiError as exc:
            raise api_failed(exc) from exc
        return client, posting, resume_text_or_stop(resume_text), facts

    def resume_text_or_stop(resume_text: str | None) -> str:
        """The uploaded resume's text, or in development without uploads the local resume file
        as the fit check reads it; a 422 without either."""
        if not resume_text and settings.agent_resume_path:
            try:
                resume_text = read_resume_file(settings.agent_resume_path)
            except CandidateError as exc:
                raise HTTPException(422, NO_RESUME_MESSAGE) from exc
        if not resume_text or not resume_text.strip():
            raise HTTPException(422, NO_RESUME_MESSAGE)
        return resume_text

    @asynccontextmanager
    async def agent_messages(user_id: int, units: int, used_up: str) -> AsyncGenerator[None]:
        """Tailoring, strengthening and reading a resume each count as some of the day's agent
        messages, unless they fail (#316). A 429 with `used_up` when too few are left."""
        try:
            async with usage.chats_for(user_id, units):
                yield
        except ChatsUsedUp as exc:
            raise HTTPException(
                429,
                used_up.format(units=units, limit=exc.limit),
                headers={"Retry-After": str(usage.seconds_until_reset())},
            ) from exc

    @app.post("/agent/tailor/questions")
    async def tailor_questions(  # pyright: ignore[reportUnusedFunction]
        body: TailorRequest,
        request: Request,
        session: Annotated[str | None, Cookie(alias=SESSION_COOKIE)] = None,
    ) -> GapQuestions:
        """Step one of tailoring: the fit check (cached when the job page already ran it), and a
        question for each skill the posting asks for that the resume doesn't show."""
        client, posting, resume_text, facts = await tailoring_inputs(session, body.job_id)
        try:
            candidate = await load_candidate(client, settings.agent_resume_path)
        except CandidateError as exc:
            raise HTTPException(422, NO_RESUME_MESSAGE) from exc
        except ApiError as exc:
            raise api_failed(exc) from exc
        check = await run_fit_check(request, client, posting, candidate)
        return GapQuestions(
            job_id=posting.job.id,
            verdict=check.verdict,
            verdict_label=check.verdict_label,
            score=check.score,
            questions=gap_questions(posting.job, resume_text, check, facts),
            fit_cached=check.cached,
            nothing_to_compare=check.nothing_to_compare,
        )

    @app.post("/agent/tailor")
    async def tailor_application(  # pyright: ignore[reportUnusedFunction]
        body: TailorRequest,
        request: Request,
        session: Annotated[str | None, Cookie(alias=SESSION_COOKIE)] = None,
    ) -> Tailoring:
        """A cover letter and suggested resume changes for one job, from the user's resume and
        saved answers only, each part linked to its source lines and checked twice (tailor.py).
        Nothing is stored."""
        client, posting, resume_text, facts = await tailoring_inputs(session, body.job_id)
        user_id = await verified_user_id(client, SIGN_IN_TO_TAILOR_MESSAGE)
        try:
            # The structured resume the user reviewed, when they did; the profile's skills as
            # background the model can't cite
            reviewed = await client.get_reviewed_resume()
            profile = await client.get_profile()
        except NotSignedInError as exc:
            raise HTTPException(401, SIGN_IN_TO_TAILOR_MESSAGE) from exc
        except ApiError as exc:
            raise api_failed(exc) from exc
        skills = [technology_label(slug) or slug for slug in profile.skills]
        rate_limit(request)
        tokens_left = await tokens_left_or_stop()
        budget = settings.agent_tailor_token_budget
        if tokens_left is not None:
            budget = min(budget, tokens_left)
        assert model is not None
        async with agent_messages(user_id, settings.agent_tailor_chat_units, TAILORS_USED_MESSAGE):
            try:
                result = await tailor(
                    model,
                    posting.job,
                    resume_text,
                    facts,
                    reviewed=reviewed,
                    profile_skills=[*skills, *profile.other_skills],
                    token_budget=budget,
                )
            except ProviderRateLimited as exc:
                raise model_busy(exc) from exc
            except (ProviderError, TailorError) as exc:
                raise HTTPException(502, str(exc)) from exc
        await count_tokens("tailoring", result.input_tokens + result.output_tokens)
        await recorder.note_removals(result.removed)
        return result

    async def strengthen_inputs(
        session: str | None,
    ) -> tuple[ApiClient, str, list[ResumeFact], ReviewedResume | None, list[Job]]:
        """The resume's text, the saved answers, the reviewed resume and the target jobs (the
        top recommended ones), or the HTTP error that says why not."""
        await stop_if_paused(session)
        if not session:
            raise HTTPException(401, SIGN_IN_TO_STRENGTHEN_MESSAGE)
        if model is None:
            raise HTTPException(503, STRENGTHEN_NOT_SET_UP_MESSAGE)
        client = api_client(session)
        try:
            resume_text = await client.get_resume_text()
            facts = await client.get_resume_facts()
            reviewed = await client.get_reviewed_resume()
            targets = await client.get_recommendations(MAX_TARGET_JOBS)
        except NotSignedInError as exc:
            raise HTTPException(401, SIGN_IN_TO_STRENGTHEN_MESSAGE) from exc
        except ApiError as exc:
            raise api_failed(exc) from exc
        resume_text = resume_text_or_stop(resume_text)
        if targets.needs_skills:
            raise HTTPException(422, NO_SKILLS_MESSAGE)
        if not targets.data:
            raise HTTPException(422, NO_TARGETS_MESSAGE)
        return client, resume_text, facts, reviewed, targets.data

    @app.post("/agent/strengthen/questions")
    async def strengthen_gap_questions(  # pyright: ignore[reportUnusedFunction]
        session: Annotated[str | None, Cookie(alias=SESSION_COOKIE)] = None,
    ) -> StrengthenQuestions:
        """Step one of strengthening the resume for the target roles: the top recommended jobs,
        what they ask for, and a question for each technology several of them ask for that the
        resume doesn't name. No model call."""
        _, resume_text, facts, reviewed, jobs = await strengthen_inputs(session)
        try:
            view = resume_view(resume_text, reviewed, datetime.now(UTC).date())
        except TailorError as exc:
            raise HTTPException(422, str(exc)) from exc
        targets = target_roles(jobs, view, facts)
        return StrengthenQuestions(targets=targets, questions=strengthen_questions(targets, facts))

    @app.post("/agent/strengthen")
    async def strengthen_resume(  # pyright: ignore[reportUnusedFunction]
        request: Request,
        session: Annotated[str | None, Cookie(alias=SESSION_COOKIE)] = None,
    ) -> Strengthening:
        """Resume changes for the target roles, from the user's resume and saved answers only,
        each linked to its source lines and checked twice, as tailoring's are (strengthen.py).
        Nothing is stored."""
        client, resume_text, facts, reviewed, jobs = await strengthen_inputs(session)
        user_id = await verified_user_id(client, SIGN_IN_TO_STRENGTHEN_MESSAGE)
        try:
            profile = await client.get_profile()
        except NotSignedInError as exc:
            raise HTTPException(401, SIGN_IN_TO_STRENGTHEN_MESSAGE) from exc
        except ApiError as exc:
            raise api_failed(exc) from exc
        skills = [technology_label(slug) or slug for slug in profile.skills]
        rate_limit(request)
        tokens_left = await tokens_left_or_stop()
        budget = settings.agent_tailor_token_budget
        if tokens_left is not None:
            budget = min(budget, tokens_left)
        assert model is not None
        async with agent_messages(
            user_id, settings.agent_tailor_chat_units, STRENGTHENS_USED_MESSAGE
        ):
            try:
                result = await strengthen(
                    model,
                    jobs,
                    resume_text,
                    facts,
                    reviewed=reviewed,
                    profile_skills=[*skills, *profile.other_skills],
                    token_budget=budget,
                )
            except ProviderRateLimited as exc:
                raise model_busy(exc) from exc
            except StrengthenError as exc:
                raise HTTPException(422, str(exc)) from exc
            except (ProviderError, TailorError) as exc:
                raise HTTPException(502, str(exc)) from exc
        await count_tokens("strengthening", result.input_tokens + result.output_tokens)
        await recorder.note_removals(result.removed)
        return result

    @app.post("/agent/resume/parse")
    async def resume_parse(  # pyright: ignore[reportUnusedFunction]
        request: Request,
        session: Annotated[str | None, Cookie(alias=SESSION_COOKIE)] = None,
    ) -> ResumeParse:
        """The uploaded resume read into roles, bullets, education, skills and sections, for the
        user to review and correct (resume_parse.py). Every kept word is the resume's own.
        Nothing is stored: the page saves what the user confirms to the API."""
        await stop_if_paused(session)
        if not session:
            raise HTTPException(401, SIGN_IN_TO_READ_RESUME_MESSAGE)
        if model is None:
            raise HTTPException(503, RESUME_PARSE_NOT_SET_UP_MESSAGE)
        client = api_client(session)
        try:
            resume = await client.get_resume()
        except NotSignedInError as exc:
            raise HTTPException(401, SIGN_IN_TO_READ_RESUME_MESSAGE) from exc
        except ApiError as exc:
            raise api_failed(exc) from exc
        if resume is None or not resume.text.strip():
            raise HTTPException(422, NO_RESUME_TEXT_MESSAGE)
        user_id = await verified_user_id(client, SIGN_IN_TO_READ_RESUME_MESSAGE)
        rate_limit(request)
        tokens_left = await tokens_left_or_stop()
        budget = settings.agent_resume_parse_token_budget
        if tokens_left is not None:
            budget = min(budget, tokens_left)
        assert model is not None
        async with agent_messages(
            user_id, settings.agent_resume_parse_chat_units, RESUME_PARSES_USED_MESSAGE
        ):
            try:
                result = await parse_resume(
                    model,
                    resume.text,
                    uploaded_at=resume.uploaded_at,
                    text_truncated=resume.truncated,
                    token_budget=budget,
                )
            except ProviderRateLimited as exc:
                raise model_busy(exc) from exc
            except (ProviderError, ResumeParseError) as exc:
                raise HTTPException(502, str(exc)) from exc
        await count_tokens("resume parse", result.input_tokens + result.output_tokens)
        return result

    return app


def api_failed(exc: ApiError) -> HTTPException:
    """The 502 for a read of the CodeHired API that failed. `ApiError` messages are for the model:
    a user is told plainly that the API is slow or down (#355)."""
    return HTTPException(502, BUSY_MESSAGE if isinstance(exc, ApiUnavailableError) else str(exc))


def model_busy(exc: ProviderRateLimited) -> HTTPException:
    if exc.daily:
        return HTTPException(429, model_daily_limit_message(exc.retry_after))
    headers = {"Retry-After": str(math.ceil(exc.retry_after))} if exc.retry_after else None
    return HTTPException(
        429, "The AI model is busy right now. Try again in a minute.", headers=headers
    )


def _tool_calls(trajectory: Trajectory) -> list[ToolCallInfo]:
    return [
        ToolCallInfo(name=t.name, arguments=t.arguments, ok=t.ok)
        for step in trajectory.steps
        for t in step.tools
        if not t.skipped
    ]


app = create_app()
