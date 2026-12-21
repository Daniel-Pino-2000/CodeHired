"""The hosted demo (#127): the agent as a Vercel Function in the web app's own project.

`api/agent.py` at the repository root imports `app` from here. Vercel rewrites `/agent/*` (and
`/api/agent/*`) to that function (vercel.json), so the agent shares the web app's origin: the
session cookie reaches it and no CORS is needed. See docs/deploy.md.

What differs from `uvicorn codehired_agent.app:app`:
- The model is Groq's `openai/gpt-oss-120b`, with the key in `GROQ_API_KEY`. Not `AGENT_API_KEY`:
  every function of the project sees the same variables, and the API reads `AGENT_API_KEY` as a
  Gemini key for its job summaries (apps/api/src/config.ts), so one name would send each key to
  the other's endpoint. Without `GROQ_API_KEY`, the endpoints say the agent isn't set up.
- Only signed-in users may chat, within `AGENT_DAILY_TOKEN_BUDGET` (160,000: about 30 to 60
  model calls, inside the free plan's 100 requests a day; docs/deploy.md) and
  `AGENT_CHATS_PER_USER_PER_DAY` (5) (usage.py).
- State lives in CodeHired's Turso database (`DATABASE_URL`, `DATABASE_AUTH_TOKEN`, db.py).
- The CodeHired API is this deployment's own `/api`, unless `CODEHIRED_API_URL` says otherwise.
- Trajectories go to the function's log (one line per request), not to a file: the file system
  is read-only.
- Rate limits count the client's address from `X-Forwarded-For`, which Vercel sets.
- `AI_FEATURES=paused` pauses the AI features for everyone but `AI_FEATURES_ALLOWLIST` (pause.py,
  #220). Vercel reads a changed variable only in a new deployment: redeploy after changing it.
"""

import logging
import os
from collections.abc import Mapping

from fastapi import FastAPI
from starlette.types import ASGIApp, Receive, Scope, Send

from codehired_agent.app import create_app
from codehired_agent.config import Settings

GROQ_BASE_URL = "https://api.groq.com/openai/v1/"
GROQ_MODEL = "openai/gpt-oss-120b"
DAILY_TOKEN_BUDGET = 160_000
CHATS_PER_USER_PER_DAY = 5


def hosted_settings(env: Mapping[str, str] | None = None) -> Settings:
    env = os.environ if env is None else env
    key = env.get("GROQ_API_KEY", "")
    values: dict[str, object] = {
        "codehired_api_url": env.get("CODEHIRED_API_URL") or _own_api_url(env),
        "agent_base_url": GROQ_BASE_URL if key else "",
        "agent_model": GROQ_MODEL if key else "",
        "agent_api_key": key,
        "agent_log_path": "",
        "agent_require_sign_in": True,
        "agent_daily_token_budget": int(env.get("AGENT_DAILY_TOKEN_BUDGET") or DAILY_TOKEN_BUDGET),
        "agent_chats_per_user_per_day": int(
            env.get("AGENT_CHATS_PER_USER_PER_DAY") or CHATS_PER_USER_PER_DAY
        ),
        "database_url": env.get("DATABASE_URL", ""),
        "database_auth_token": env.get("DATABASE_AUTH_TOKEN", ""),
        "ai_features": env.get("AI_FEATURES", ""),
        "ai_features_allowlist": env.get("AI_FEATURES_ALLOWLIST", ""),
        "ai_features_back_by": env.get("AI_FEATURES_BACK_BY", ""),
    }
    # Every other setting (guards, rate limit) keeps its default or its AGENT_* variable
    return Settings(_env_file=None, **values)  # pyright: ignore[reportCallIssue]


def _own_api_url(env: Mapping[str, str]) -> str:
    # Production calls the public address; a preview its own deployment
    # (https://vercel.com/docs/environment-variables/system-environment-variables)
    host = env.get("VERCEL_URL", "")
    if env.get("VERCEL_ENV") == "production":
        host = env.get("VERCEL_PROJECT_PRODUCTION_URL") or host
    return f"https://{host}/api" if host else "http://localhost:3000"


class VercelRequest:
    """ASGI middleware for the function's requests: `/api/agent/...` is served as `/agent/...`
    (the app's own paths), and the client is the first address in `X-Forwarded-For`."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http":
            scope = dict(scope)
            path: str = scope["path"]
            if path == "/api/agent" or path.startswith("/api/agent/"):
                scope["path"] = path.removeprefix("/api")
                scope["raw_path"] = scope["path"].encode()
            for name, value in scope.get("headers", []):
                if name == b"x-forwarded-for":
                    client = value.decode("latin-1").split(",")[0].strip()
                    if client:
                        scope["client"] = (client, 0)
                    break
        await self.app(scope, receive, send)


def create_hosted_app(env: Mapping[str, str] | None = None) -> FastAPI:
    # Vercel keeps what the function logs; INFO carries the token counts (app.py, trajectory.py)
    logging.basicConfig(level=logging.INFO)
    app = create_app(hosted_settings(env))
    # Still a FastAPI app, which Vercel's Python runtime serves as ASGI
    app.add_middleware(VercelRequest)
    return app
