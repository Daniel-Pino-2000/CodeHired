"""How users treat the agent's suggestions, recorded anonymously (#234).

The tailoring editor (#135) already shows which suggestions a user keeps, edits or turns down.
When they download or copy what they made, the web app sends that here as names and numbers only:
for each suggestion its kind (`replace`, `add`, `skills`) and outcome (`kept`, `edited`,
`rejected`), and for an edit its edit distance, which the browser computes, so the text never
leaves it. Each paragraph of the cover letter is recorded the same way, and a letter the user asked
to write again (`regenerated`). A result can also get a thumb up or down, with one optional reason
chip, on tailoring, strengthening and the fit check.

The rows go to `agent_feedback` (`apps/api/src/db/migrations/028_agent_feedback.sql`) with the
result's prompt version and model, and feed the admin page (`/admin/ai`) and the eval loop
(`codehired_agent/evals/feedback_candidates.py`).

What a row never holds: resume or letter text, or a user id. The requests are refused if they carry
any field besides the ones below (`extra="forbid"`), every text field is a name from a fixed list or
a short pattern, and `at` is rounded down to the hour. tests/test_feedback.py checks that.

Recording is best effort, like monitoring.py: a database that fails or is slow loses the rows and
is logged, and the route still answers 204. The web app doesn't wait for the answer either.
"""

import asyncio
import logging
import time
from collections.abc import Callable
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field

from codehired_agent.db import Database, Value

logger = logging.getLogger(__name__)

Feature = Literal["tailor", "strengthen", "fit-check"]
SuggestionPart = Literal["replace", "add", "skills", "paragraph"]
Outcome = Literal["kept", "edited", "rejected"]
Reason = Literal["invented", "generic", "tone"]

# The parts a snapshot of one document replaces: a later download of the resume replaces the
# result's earlier suggestion rows, a later copy of the letter its paragraph rows
SCOPES: dict[str, tuple[str, ...]] = {
    "resume": ("replace", "add", "skills"),
    "letter": ("paragraph",),
}

# How long rows are kept, and at most how many (pruned by digest-read, in the Ingest workflow):
# longer than the call rows, so the eval loop can look back over a year of reports
KEEP_DAYS = 365
MAX_ROWS = 100_000
WRITE_TIMEOUT_SECONDS = 3.0
# One result's suggestions and paragraphs: far more than any tailoring has
MAX_OUTCOMES = 80
MAX_EDIT_DISTANCE = 10_000

# A random key the browser makes for one result; names, versions and models are short names
ResultKey = Annotated[str, Field(pattern=r"^[A-Za-z0-9]{12,24}$")]
PromptVersion = Annotated[str, Field(pattern=r"^[A-Za-z0-9.-]{1,16}$")]
ModelName = Annotated[str, Field(pattern=r"^[A-Za-z0-9._:/-]{1,100}$")]


class _Strict(BaseModel):
    # A field the app doesn't know is refused, so no text can ride along
    model_config = ConfigDict(extra="forbid")


class ResultRef(_Strict):
    feature: Feature
    result_key: ResultKey
    prompt_version: PromptVersion
    model: ModelName


class PartOutcome(_Strict):
    part: SuggestionPart
    outcome: Outcome
    # Characters inserted, deleted or changed, for an edit only
    edit_distance: Annotated[int, Field(ge=0, le=MAX_EDIT_DISTANCE)] | None = None


class OutcomesRequest(ResultRef):
    """POST /agent/feedback/outcomes: what the user did with each suggestion of one document, when
    they downloaded or copied it. Replaces the document's earlier snapshot of the same result."""

    scope: Literal["resume", "letter"]
    outcomes: Annotated[list[PartOutcome], Field(max_length=MAX_OUTCOMES)]


class RegeneratedRequest(ResultRef):
    """POST /agent/feedback/regenerated: the user asked for a new letter instead of this one."""


class RatingRequest(ResultRef):
    """POST /agent/feedback/rating: a thumb up or down on the whole result, with one optional
    reason for a thumb down; `rating: null` takes it back. Replaces the result's earlier thumb."""

    rating: Literal["up", "down"] | None
    reason: Reason | None = None


def hour(at: float) -> float:
    """`at` rounded down to the hour: enough for a chart by day, too coarse to match a visit."""
    return float(int(at // 3600) * 3600)


class FeedbackRecorder:
    """Writes the feedback rows. Never raises: rows that can't be written are logged and lost."""

    def __init__(
        self,
        db: Database,
        clock: Callable[[], float] = time.time,
        timeout: float = WRITE_TIMEOUT_SECONDS,
    ) -> None:
        self._db = db
        self._clock = clock
        self._timeout = timeout

    async def outcomes(self, request: OutcomesRequest) -> None:
        parts = SCOPES[request.scope]
        outcomes = [o for o in request.outcomes if o.part in parts]
        statements: list[tuple[str, tuple[Value, ...]]] = [
            (
                "DELETE FROM agent_feedback WHERE result_key = ? AND part IN"
                f" ({', '.join('?' for _ in parts)})",
                (request.result_key, *parts),
            )
        ]
        rows = [
            self._row(
                request,
                o.part,
                o.outcome,
                edit_distance=o.edit_distance if o.outcome == "edited" else None,
            )
            for o in outcomes
        ]
        statements += self._insert(rows)
        await self._run(statements)

    async def regenerated(self, request: RegeneratedRequest) -> None:
        await self._run(
            [
                (
                    "DELETE FROM agent_feedback WHERE result_key = ? AND part = 'letter'",
                    (request.result_key,),
                ),
                *self._insert([self._row(request, "letter", "regenerated")]),
            ]
        )

    async def rating(self, request: RatingRequest) -> None:
        statements: list[tuple[str, tuple[Value, ...]]] = [
            (
                "DELETE FROM agent_feedback WHERE result_key = ? AND part = 'result'",
                (request.result_key,),
            )
        ]
        if request.rating is not None:
            reason = request.reason if request.rating == "down" else None
            statements += self._insert(
                [self._row(request, "result", request.rating, reason=reason)]
            )
        await self._run(statements)

    async def prune(self, keep_days: int = KEEP_DAYS, max_rows: int = MAX_ROWS) -> None:
        """Rows older than `keep_days`, and the oldest past `max_rows`, go."""
        oldest = self._clock() - keep_days * 86_400
        await self._run(
            [
                ("DELETE FROM agent_feedback WHERE at < ?", (oldest,)),
                (
                    "DELETE FROM agent_feedback WHERE id <= (SELECT id FROM agent_feedback"
                    " ORDER BY id DESC LIMIT 1 OFFSET ?)",
                    (max_rows,),
                ),
            ]
        )

    def _row(
        self,
        ref: ResultRef,
        part: str,
        outcome: str,
        *,
        edit_distance: int | None = None,
        reason: str | None = None,
    ) -> tuple[Value, ...]:
        return (
            hour(self._clock()),
            ref.feature,
            ref.result_key,
            ref.prompt_version,
            ref.model,
            part,
            outcome,
            edit_distance,
            reason,
        )

    @staticmethod
    def _insert(rows: list[tuple[Value, ...]]) -> list[tuple[str, tuple[Value, ...]]]:
        """One statement for all the rows: on Turso each statement is a request."""
        if not rows:
            return []
        values = ", ".join("(?, ?, ?, ?, ?, ?, ?, ?, ?)" for _ in rows)
        return [
            (
                "INSERT INTO agent_feedback (at, feature, result_key, prompt_version, model, part,"
                f" outcome, edit_distance, reason) VALUES {values}",
                tuple(value for row in rows for value in row),
            )
        ]

    async def _run(self, statements: list[tuple[str, tuple[Value, ...]]]) -> None:
        async def run_all() -> None:
            for sql, args in statements:
                await self._db.execute(sql, args)

        try:
            await asyncio.wait_for(run_all(), self._timeout)
        except Exception as exc:  # noqa: BLE001 - feedback never fails the user's action
            # The exception's type only: its message could quote the statement's values
            logger.warning("Feedback: couldn't write the rows (%s)", type(exc).__name__)
