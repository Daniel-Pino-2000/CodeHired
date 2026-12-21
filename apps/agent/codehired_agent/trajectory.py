"""The trajectory log: one JSON record per chat request, with every model call and tool call.

The evaluation (#56) grades these records: which tools the model chose, with which arguments, in
which order, at what cost. A record holds no cookies, tokens or API keys: tools get the session
from the API client, never from their arguments.
"""

import logging
from pathlib import Path
from threading import Lock
from typing import Any, Literal

from pydantic import BaseModel, Field

from codehired_agent.fit_scores import UnverifiedScore

StopReason = Literal["answer", "step_limit", "token_budget", "provider_error"]

logger = logging.getLogger(__name__)


class ModelCallRecord(BaseModel):
    latency_ms: int
    input_tokens: int
    output_tokens: int
    # What the model said alongside or instead of tool calls
    text: str
    # Names of the tools it asked for, in order
    tool_calls: list[str]


class ToolCallRecord(BaseModel):
    id: str
    name: str
    # Parsed arguments, or the raw text when the model sent invalid JSON
    arguments: dict[str, Any] | str
    ok: bool
    result_chars: int
    latency_ms: int
    # Not run: the model asked for it on the last allowed step
    skipped: bool = False
    error: str | None = None
    # score_fit only: the score it returned per job id, which the answer's scores are checked
    # against (#259)
    scores: dict[str, int | None] | None = None


class StepRecord(BaseModel):
    index: int
    model: ModelCallRecord
    tools: list[ToolCallRecord] = Field(default_factory=lambda: [])


class Trajectory(BaseModel):
    id: str
    started_at: str
    model: str
    tools_version: str
    prompt_version: str
    user_message: str
    # Earlier turns the client sent with the request
    history_messages: int
    steps: list[StepRecord] = Field(default_factory=lambda: [])
    stop_reason: StopReason = "answer"
    answer: str = ""
    error: str | None = None
    input_tokens: int = 0
    output_tokens: int = 0
    latency_ms: int = 0
    pending_action_ids: list[str] = Field(default_factory=lambda: [])
    # Scores the model's answer gave that no score_fit result backs, corrected in `answer` (#259)
    unverified_scores: list[UnverifiedScore] = Field(default_factory=lambda: [])

    @property
    def tool_names(self) -> list[str]:
        return [t.name for s in self.steps for t in s.tools if not t.skipped]


class TrajectoryLog:
    """Appends records as JSON lines. An empty path logs nothing to a file."""

    def __init__(self, path: str | Path = "") -> None:
        self._path = Path(path) if path else None
        self._lock = Lock()

    def write(self, record: Trajectory) -> None:
        logger.info(
            "agent request %s: %s after %d steps, tools %s, %d tokens, %d ms",
            record.id,
            record.stop_reason,
            len(record.steps),
            record.tool_names,
            record.input_tokens + record.output_tokens,
            record.latency_ms,
        )
        if self._path is None:
            return
        line = record.model_dump_json() + "\n"
        try:
            with self._lock:
                self._path.parent.mkdir(parents=True, exist_ok=True)
                with self._path.open("a", encoding="utf-8", newline="\n") as file:
                    file.write(line)
        except OSError:
            # A full disk must not fail the user's request
            logger.exception("could not write the trajectory log")
