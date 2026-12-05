"""Chat model providers behind the `ChatProvider` interface (base.py)."""

from codehired_agent.config import Settings
from codehired_agent.providers.base import ChatProvider
from codehired_agent.providers.openai_compat import OpenAICompatProvider


def provider_from_settings(settings: Settings) -> ChatProvider | None:
    """The model `AGENT_BASE_URL` and `AGENT_MODEL` name, or None when no model is configured."""
    if not settings.agent_base_url or not settings.agent_model:
        return None
    return OpenAICompatProvider(
        settings.agent_base_url, settings.agent_model, settings.agent_api_key
    )
