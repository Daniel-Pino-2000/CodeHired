"""Settings read from the environment (and an optional .env file)."""

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    codehired_api_url: str = "http://localhost:3000"
    agent_base_url: str = ""
    agent_model: str = ""
    agent_api_key: str = ""
    agent_resume_path: str = ""


def get_settings() -> Settings:
    return Settings()
