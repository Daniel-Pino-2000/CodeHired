"""Settings read from the environment (and an optional .env file)."""

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    codehired_api_url: str = "http://localhost:3000"
    # Only for `codehired-mcp` over stdio: the user's session token, for the tools that read their
    # profile and applications. The agent service uses each request's own session cookie instead.
    codehired_session_token: str = ""
    agent_base_url: str = ""
    agent_model: str = ""
    agent_api_key: str = ""
    agent_resume_path: str = ""
    # Guards on one chat request (loop.py)
    agent_max_steps: int = 8
    agent_token_budget: int = 60_000
    # One JSON line per chat request; empty: no file
    agent_log_path: str = "logs/trajectories.jsonl"
    # POST /agent/chat requests per client IP per minute; fit checks the cache answers are free
    agent_rate_limit_per_minute: int = 10
    # Tokens one fit check may use (fitcheck.py): one model call is about 4,000 to 6,000, and the
    # retry after an invalid answer is skipped when it would go past this
    agent_fit_check_token_budget: int = 16_000


def get_settings() -> Settings:
    return Settings()
