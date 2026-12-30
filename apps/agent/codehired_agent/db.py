"""Where the agent keeps state that must outlive one request: pending writes, each posting's
requirements as the fit check read them (#151) and the hosted demo's daily budget (#127).

Hosted on Vercel, every request may land on a different instance of the function, so that state
lives in CodeHired's own database (Turso), reached over its HTTP API: `DATABASE_URL` and
`DATABASE_AUTH_TOKEN`, the same variables the API uses. The API's migrations create the tables
(`apps/api/src/db/migrations/016_agent.sql`, `019_job_requirements.sql`,
`020_agent_user_data.sql`, `026_agent_model_calls.sql`, `028_agent_feedback.sql` and
`031_pasted_postings_and_job_tagging.sql`). Anywhere else (development, tests, evaluations) one
process is all there is, and an in-memory SQLite database with the same tables (`SCHEMA`) does.

Both run the same SQL, so the code above them is tested once, against SQLite.
"""

import sqlite3
from collections.abc import Sequence
from dataclasses import dataclass
from threading import Lock
from typing import Any, Protocol

import httpx

# The tables of apps/api/src/db/migrations/016_agent.sql, 019_job_requirements.sql,
# 020_agent_user_data.sql, 026_agent_model_calls.sql and 028_agent_feedback.sql, and
# `pasted_postings` of 031_pasted_postings_and_job_tagging.sql, whose `reading` the agent writes
# (tests/test_db.py checks they match)
SCHEMA = """
CREATE TABLE IF NOT EXISTS agent_daily_usage (
  day      TEXT PRIMARY KEY,
  tokens   INTEGER NOT NULL DEFAULT 0,
  requests INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS agent_user_chats (
  day     TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  chats   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, user_id)
);
CREATE TABLE IF NOT EXISTS agent_pending_actions (
  id          TEXT PRIMARY KEY,
  session_key TEXT NOT NULL,
  user_id     INTEGER REFERENCES users (id) ON DELETE CASCADE,
  application TEXT NOT NULL,
  summary     TEXT NOT NULL,
  expires_at  REAL NOT NULL,
  used_at     REAL
);
CREATE TABLE IF NOT EXISTS agent_fit_checks (
  key       TEXT PRIMARY KEY,
  result    TEXT NOT NULL,
  stored_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_job_requirements (
  job_id           TEXT NOT NULL,
  description_hash TEXT NOT NULL,
  prompt_version   TEXT NOT NULL,
  model            TEXT NOT NULL,
  findings         TEXT NOT NULL,
  extracted_at     REAL NOT NULL,
  PRIMARY KEY (job_id, description_hash, prompt_version)
);
CREATE INDEX IF NOT EXISTS agent_job_requirements_extracted_at
  ON agent_job_requirements (extracted_at);
CREATE TABLE IF NOT EXISTS agent_model_calls (
  id               INTEGER PRIMARY KEY,
  at               REAL NOT NULL,
  feature          TEXT NOT NULL CHECK (length(feature) <= 32),
  step             TEXT NOT NULL CHECK (length(step) <= 32),
  prompt_version   TEXT NOT NULL CHECK (length(prompt_version) <= 16),
  model            TEXT NOT NULL CHECK (length(model) <= 100),
  input_tokens     INTEGER NOT NULL DEFAULT 0,
  output_tokens    INTEGER NOT NULL DEFAULT 0,
  latency_ms       INTEGER NOT NULL DEFAULT 0,
  outcome          TEXT NOT NULL
    CHECK (outcome IN ('ok', 'rate-limited', 'daily-limit', 'error', 'paused')),
  retries          INTEGER NOT NULL DEFAULT 0,
  claims_removed   INTEGER,
  verifier_removed INTEGER
);
CREATE INDEX IF NOT EXISTS agent_model_calls_at ON agent_model_calls (at);
CREATE TABLE IF NOT EXISTS agent_feedback (
  id             INTEGER PRIMARY KEY,
  at             REAL NOT NULL,
  feature        TEXT NOT NULL CHECK (feature IN ('tailor', 'strengthen', 'fit-check')),
  result_key     TEXT NOT NULL CHECK (length(result_key) BETWEEN 12 AND 24),
  prompt_version TEXT NOT NULL CHECK (length(prompt_version) <= 16),
  model          TEXT NOT NULL CHECK (length(model) <= 100),
  part           TEXT NOT NULL
    CHECK (part IN ('replace', 'add', 'skills', 'paragraph', 'letter', 'result')),
  outcome        TEXT NOT NULL
    CHECK (outcome IN ('kept', 'edited', 'rejected', 'regenerated', 'up', 'down')),
  edit_distance  INTEGER CHECK (edit_distance IS NULL OR edit_distance BETWEEN 0 AND 10000),
  reason         TEXT CHECK (reason IS NULL OR reason IN ('invented', 'generic', 'tone'))
);
CREATE INDEX IF NOT EXISTS agent_feedback_at ON agent_feedback (at);
CREATE INDEX IF NOT EXISTS agent_feedback_result ON agent_feedback (result_key);
CREATE TABLE IF NOT EXISTS pasted_postings (
  user_id    INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  job_id     TEXT NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
  text       TEXT NOT NULL,
  reading    TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  PRIMARY KEY (user_id, job_id)
);
"""

Value = str | int | float | None
Row = tuple[Value, ...]


class DatabaseError(Exception):
    """The database could not run a statement. The message names no secret."""


@dataclass(frozen=True)
class Result:
    rows: list[Row]
    rows_affected: int


class Database(Protocol):
    async def execute(self, sql: str, args: Sequence[Value] = ()) -> Result: ...


class SqliteDatabase:
    """SQLite in this process: `:memory:` by default, with the agent's tables."""

    def __init__(self, path: str = ":memory:") -> None:
        self._connection = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self._lock = Lock()
        self._connection.executescript(SCHEMA)

    async def execute(self, sql: str, args: Sequence[Value] = ()) -> Result:
        # Statements take microseconds: running them inline is simpler than a thread per call
        with self._lock:
            try:
                cursor = self._connection.execute(sql, tuple(args))
                rows: list[Row] = [tuple(row) for row in cursor.fetchall()]
            except sqlite3.Error as exc:
                raise DatabaseError(f"The agent's database failed: {exc}") from exc
            return Result(rows, cursor.rowcount)


class TursoDatabase:
    """A Turso (libSQL) database over its HTTP API: one `/v2/pipeline` request per statement
    (https://docs.turso.tech/sdk/http/reference). No driver to install, and no connection to keep
    open between a serverless function's requests."""

    def __init__(
        self,
        url: str,
        auth_token: str,
        *,
        timeout: float = 10.0,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        # `libsql://name.turso.io` is the same host over HTTPS
        if url.startswith("libsql://"):
            url = "https://" + url.removeprefix("libsql://")
        self._endpoint = url.rstrip("/") + "/v2/pipeline"
        self._headers = {"Authorization": f"Bearer {auth_token}"} if auth_token else {}
        self._timeout = timeout
        self._transport = transport

    async def execute(self, sql: str, args: Sequence[Value] = ()) -> Result:
        body = {
            "requests": [
                {"type": "execute", "stmt": {"sql": sql, "args": [_encode(a) for a in args]}},
                {"type": "close"},
            ]
        }
        async with httpx.AsyncClient(timeout=self._timeout, transport=self._transport) as client:
            try:
                response = await client.post(self._endpoint, json=body, headers=self._headers)
            except httpx.HTTPError as exc:
                raise DatabaseError("Could not reach the agent's database.") from exc
        if not response.is_success:
            raise DatabaseError(f"The agent's database answered {response.status_code}.")
        try:
            first = response.json()["results"][0]
            if first["type"] != "ok":
                raise DatabaseError(f"The agent's database failed: {first['error']['message']}")
            result = first["response"]["result"]
            rows: list[Row] = [tuple(_decode(v) for v in row) for row in result["rows"]]
            return Result(rows, int(result.get("affected_row_count") or 0))
        except (KeyError, IndexError, TypeError, ValueError) as exc:
            raise DatabaseError("The agent's database sent an answer it could not read.") from exc


def _encode(value: Value) -> dict[str, Any]:
    # Hrana's value encoding: integers as strings (they may pass 2^53), floats as numbers
    if value is None:
        return {"type": "null"}
    if isinstance(value, bool):
        return {"type": "integer", "value": str(int(value))}
    if isinstance(value, int):
        return {"type": "integer", "value": str(value)}
    if isinstance(value, float):
        return {"type": "float", "value": value}
    return {"type": "text", "value": value}


def _decode(value: dict[str, Any]) -> Value:
    kind = value["type"]
    if kind == "null":
        return None
    if kind == "integer":
        return int(value["value"])
    if kind == "float":
        return float(value["value"])
    if kind == "text":
        return str(value["value"])
    raise ValueError(f"unexpected value type {kind}")


def database_from_url(url: str, auth_token: str = "") -> Database:
    """Turso for a remote `libsql://` or `https://` URL; in-memory SQLite for anything else (no
    URL, or the API's local `file:` database, which only the API process opens)."""
    if url.startswith(("libsql://", "https://", "http://")):
        return TursoDatabase(url, auth_token)
    return SqliteDatabase()
