"""FastAPI app: the health check, the chat endpoint, the confirm endpoint for pending writes and
the fit check.

`POST /agent/chat` builds an MCP server bound to the caller's own session (cookie forwarded to the
CodeHired API), connects to it in process as an MCP client and runs the agent loop over it.
`POST /agent/fit-check` runs a short fixed workflow instead (fitcheck.py) and answers with JSON.
"""

import math
from typing import Annotated, Literal

from fastapi import Cookie, FastAPI, HTTPException, Request
from mcp import Client
from pydantic import BaseModel, Field

from codehired_agent.api_client import (
    SESSION_COOKIE,
    AlreadyTrackedError,
    ApiClient,
    ApiError,
    JobNotFoundError,
    NotSignedInError,
)
from codehired_agent.config import Settings, get_settings
from codehired_agent.fitcheck import FitCheck, FitCheckCache, FitCheckError, check_fit
from codehired_agent.loop import Guards, run_agent
from codehired_agent.mcp_server import build_server
from codehired_agent.models import Application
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
from codehired_agent.ratelimit import RateLimiter
from codehired_agent.tools.applications import PendingActionInfo
from codehired_agent.tools.fit import CandidateError, load_candidate
from codehired_agent.trajectory import StopReason, TrajectoryLog

# Earlier turns a client may send back with a request: enough for a follow-up question
MAX_HISTORY = 20


class Turn(BaseModel):
    role: Literal["user", "assistant"]
    content: str = Field(max_length=8000)


class ChatRequest(BaseModel):
    message: str = Field(min_length=1, max_length=2000)
    # The conversation so far, oldest first, as text: the server keeps no chat state
    history: list[Turn] = Field(default_factory=lambda: [], max_length=MAX_HISTORY)


class ChatReply(BaseModel):
    answer: str
    stop_reason: StopReason
    # Writes the model asked for; each waits for POST /agent/actions/{id}/confirm
    pending_actions: list[PendingActionInfo]
    # The trajectory log record of this request
    trajectory_id: str
    steps: int


class FitCheckRequest(BaseModel):
    job_id: str = Field(min_length=1, max_length=100)


class ConfirmedAction(BaseModel):
    status: Literal["done"] = "done"
    summary: str
    application: Application


def create_app(
    settings: Settings | None = None,
    pending: PendingActionStore | None = None,
    provider: ChatProvider | None = None,
    trajectory_log: TrajectoryLog | None = None,
    fit_cache: FitCheckCache | None = None,
) -> FastAPI:
    """`provider` defaults to the model the settings name; tests pass a scripted one."""
    settings = settings or get_settings()
    app = FastAPI(title="CodeHired agent")
    app.state.pending = pending or PendingActionStore()
    store: PendingActionStore = app.state.pending
    model = provider or provider_from_settings(settings)
    log = trajectory_log or TrajectoryLog(settings.agent_log_path)
    limiter = RateLimiter(settings.agent_rate_limit_per_minute)
    guards = Guards(max_steps=settings.agent_max_steps, token_budget=settings.agent_token_budget)
    cache = fit_cache or FitCheckCache()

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

    @app.post("/agent/chat")
    async def chat(  # pyright: ignore[reportUnusedFunction]
        body: ChatRequest,
        request: Request,
        session: Annotated[str | None, Cookie(alias=SESSION_COOKIE)] = None,
    ) -> ChatReply:
        """Run the agent on one message. Signed out, the job tools still work; the tools that
        need the user's profile or applications say so to the model."""
        if model is None:
            raise HTTPException(503, "The agent has no language model configured.")
        rate_limit(request)

        client = ApiClient(settings.codehired_api_url, session_token=session)
        server = build_server(client, settings.agent_resume_path, pending=store)
        history = [Message(role=t.role, content=t.content) for t in body.history]
        async with Client(server) as tools:
            result = await run_agent(model, tools, body.message, history, guards)
        log.write(result.trajectory)
        return ChatReply(
            answer=result.answer,
            stop_reason=result.stop_reason,
            pending_actions=result.pending_actions,
            trajectory_id=result.trajectory.id,
            steps=len(result.trajectory.steps),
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
        client = ApiClient(settings.codehired_api_url, session_token=session)
        try:
            action = store.take(action_id, client.session_key or "")
        except PendingActionNotFound as exc:
            raise HTTPException(404, str(exc)) from exc
        except PendingActionExpired as exc:
            raise HTTPException(410, str(exc)) from exc
        except PendingActionUsed as exc:
            raise HTTPException(409, str(exc)) from exc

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

    @app.post("/agent/fit-check")
    async def fit_check(  # pyright: ignore[reportUnusedFunction]
        body: FitCheckRequest,
        request: Request,
        session: Annotated[str | None, Cookie(alias=SESSION_COOKIE)] = None,
    ) -> FitCheck:
        """How well one job fits the signed-in user: a verdict, the fit score and the posting's
        requirements, each quoted from the description. Signed-in users only: it reads their
        profile."""
        if not session:
            raise HTTPException(401, "Sign in to check how well this job fits you.")
        if model is None:
            raise HTTPException(503, "The fit check isn't available: no language model is set up.")
        client = ApiClient(settings.codehired_api_url, session_token=session)
        try:
            job = await client.get_job(body.job_id.strip())
            candidate = await load_candidate(client, settings.agent_resume_path)
        except JobNotFoundError as exc:
            raise HTTPException(404, "That job is no longer on CodeHired.") from exc
        except NotSignedInError as exc:
            raise HTTPException(401, "Sign in to check how well this job fits you.") from exc
        except CandidateError as exc:
            raise HTTPException(
                422, "Add your skills to your profile first: the check compares them with the job."
            ) from exc
        except ApiError as exc:
            raise HTTPException(502, str(exc)) from exc

        key = cache.key(client.session_key or "", job, candidate, model.model)
        cached = cache.get(key)
        if cached is not None:
            return cached
        # Only a check that calls the model counts against the limit
        rate_limit(request)
        try:
            check = await check_fit(
                model, job, candidate, token_budget=settings.agent_fit_check_token_budget
            )
        except ProviderRateLimited as exc:
            headers = {"Retry-After": str(math.ceil(exc.retry_after))} if exc.retry_after else None
            raise HTTPException(
                429, "The AI model is busy right now. Try again in a minute.", headers=headers
            ) from exc
        except (ProviderError, FitCheckError) as exc:
            raise HTTPException(502, str(exc)) from exc
        cache.put(key, check)
        return check

    return app


app = create_app()
