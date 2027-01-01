"""Settings read from the environment (and an optional .env file)."""

from typing import Any

from pydantic import ValidationInfo, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    # An empty number or yes/no setting means "not set": GitHub Actions passes a secret that isn't
    # set as an empty string (#168). Text settings keep "" as a value (AGENT_LOG_PATH: no file).
    @field_validator("*", mode="before")
    @classmethod
    def _empty_is_default(cls, value: Any, info: ValidationInfo) -> Any:
        if value == "" and info.field_name is not None:
            # bool is an int too
            default = cls.model_fields[info.field_name].default
            if isinstance(default, int):
                return default
        return value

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
    # POST /agent/chat requests per client IP per minute; a fit check counts only when it reads a
    # posting with the model (#151)
    agent_rate_limit_per_minute: int = 10
    # Tokens one fit check may use (fitcheck.py): one model call is about 4,000 to 6,000, and the
    # retry after an invalid answer is skipped when it would go past this. Room for one answer cut
    # off at its limit (providers/base.py, #316) and the retry
    agent_fit_check_token_budget: int = 24_000
    # Tokens one tailoring may use (tailor.py, #135): the generation call is about 5,000 to 8,000
    # and the verifier about 3,000 to 5,000; a second letter is about 4,500 and 1,500 more in the
    # verifier (#407). A retry or a second letter is skipped when it would go past this
    agent_tailor_token_budget: int = 24_000
    # A tailoring counts as this many chat messages against AGENT_CHATS_PER_USER_PER_DAY
    agent_tailor_chat_units: int = 2
    # Tokens one resume parse may use (resume_parse.py, #135): a two-page resume is about 2,000
    # to 5,000 tokens in and 1,000 to 4,000 out, and a retry is skipped when it would go past this
    agent_resume_parse_token_budget: int = 24_000
    # A resume parse counts as this many chat messages against AGENT_CHATS_PER_USER_PER_DAY
    agent_resume_parse_chat_units: int = 1
    # Where pending writes, stored job requirements and the daily counts live (db.py):
    # CodeHired's Turso database when hosted; empty: in memory
    database_url: str = ""
    database_auth_token: str = ""
    # The hosted demo's limits (usage.py, #127); 0: no limit
    agent_daily_token_budget: int = 0
    agent_chats_per_user_per_day: int = 0
    # A request starts only while the daily budget has this many tokens left: about one chat
    agent_min_tokens_to_start: int = 10_000
    # Postings one run of `digest-read` (the daily digest, #134) may read with the model: about
    # 4,000 to 6,000 tokens each, from the same daily budget as the site
    agent_digest_max_reads: int = 10
    # POST /agent/chat answers 401 without a signed-in session (the hosted demo)
    agent_require_sign_in: bool = False
    # The pause switch (pause.py, #220): `paused` refuses every request that would call the model,
    # except for the user ids in the allowlist (comma-separated); anything else means on. The
    # optional "back by" text ("December 20") is added to the notice.
    ai_features: str = ""
    ai_features_allowlist: str = ""
    ai_features_back_by: str = ""
    # The live site (`digest-read` only, #268): its `GET /agent/status` says whether the AI
    # features are paused there, so the digest also skips its readings when the repository
    # variable `AI_FEATURES` was left unset. Empty: not asked
    site_url: str = ""


def get_settings() -> Settings:
    return Settings()
