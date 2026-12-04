"""FastAPI app: the health check and the confirm endpoint for pending writes. #55 adds
POST /agent/chat, which builds each user's MCP server with `app.state.pending`."""

from typing import Annotated, Literal

from fastapi import Cookie, FastAPI, HTTPException
from pydantic import BaseModel

from codehired_agent.api_client import (
    SESSION_COOKIE,
    AlreadyTrackedError,
    ApiClient,
    ApiError,
    JobNotFoundError,
    NotSignedInError,
)
from codehired_agent.config import Settings, get_settings
from codehired_agent.models import Application
from codehired_agent.pending import (
    PendingActionExpired,
    PendingActionNotFound,
    PendingActionStore,
    PendingActionUsed,
)


class ConfirmedAction(BaseModel):
    status: Literal["done"] = "done"
    summary: str
    application: Application


def create_app(
    settings: Settings | None = None, pending: PendingActionStore | None = None
) -> FastAPI:
    settings = settings or get_settings()
    app = FastAPI(title="CodeHired agent")
    app.state.pending = pending or PendingActionStore()
    store: PendingActionStore = app.state.pending

    @app.get("/health")
    def health() -> dict[str, str]:  # pyright: ignore[reportUnusedFunction]
        return {"status": "ok"}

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

    return app


app = create_app()
