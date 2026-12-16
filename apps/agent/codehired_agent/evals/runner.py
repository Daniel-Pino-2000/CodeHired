"""`agent-eval`: run the trajectory evaluation's tasks through the real agent loop.

Each task gets a fresh local API over the fixtures (fake_api.py), a fresh pending-action store and
an MCP server bound to them, exactly as `POST /agent/chat` builds one per request. The model is the
one the settings (or `--base-url` / `--model`) name. Every finished task is appended to a JSONL
file at once, so `--resume` can finish a run that a rate limit or a crash cut short.

Output: a summary table on the console, and the report and JSONL in `build/agent-eval/`.
"""

import argparse
import asyncio
import hashlib
import logging
import re
import sys
import time
from collections.abc import Awaitable, Callable, Sequence
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import urlsplit

import httpx
from mcp import Client
from pydantic import BaseModel

from codehired_agent.api_client import ApiClient
from codehired_agent.config import Settings, get_settings
from codehired_agent.evals.fake_api import BASE_URL, EVAL_SESSION, FakeApi
from codehired_agent.evals.fixtures import AGENT_ROOT, DEFAULT_FIXTURES, Fixtures
from codehired_agent.evals.grading import Grade, PendingRecord, TaskRun, grade
from codehired_agent.evals.report import RunInfo, render_report, render_summary
from codehired_agent.evals.tasks import DEFAULT_TASKS, Task, load_tasks, select_tasks
from codehired_agent.loop import Guards, run_agent
from codehired_agent.mcp_server import TOOLS_VERSION, build_server
from codehired_agent.pending import PendingActionStore
from codehired_agent.prompts import SYSTEM_PROMPT_VERSION
from codehired_agent.providers.base import (
    ChatProvider,
    ChatResponse,
    JsonSchema,
    Message,
    ProviderRateLimited,
    ProviderUnavailable,
    ToolSpec,
)
from codehired_agent.providers.openai_compat import OpenAICompatProvider

DEFAULT_OUT = AGENT_ROOT / "build" / "agent-eval"
MAX_BACKOFF_SECONDS = 120.0
# The exit code of a run that stopped on a rate limit or an outage: EX_TEMPFAIL, "try again later"
EXIT_STOPPED = 75


class RetryingProvider:
    """Spaces model calls out (`rpm`) and retries a rate-limited or unavailable call (429, 5xx,
    timeout) with backoff.

    Free tiers answer 429 when a run goes too fast, and a daily limit can run out halfway through a
    run. When a call still fails after the retries, or the provider asks for a wait longer than the
    backoff cap (a daily limit), `gave_up` keeps the error: the run then stops without recording
    the task, since the failure says nothing about the model."""

    def __init__(
        self,
        inner: ChatProvider,
        rpm: float = 0,
        retries: int = 5,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._inner = inner
        self._interval = 60 / rpm if rpm > 0 else 0.0
        self._retries = retries
        self._sleep = sleep
        self._clock = clock
        self._last_call: float | None = None
        self.rate_limited = 0
        self.unavailable = 0
        self.gave_up: ProviderUnavailable | None = None

    @property
    def model(self) -> str:
        return self._inner.model

    async def complete(
        self,
        messages: list[Message],
        tools: list[ToolSpec],
        *,
        response_schema: JsonSchema | None = None,
    ) -> ChatResponse:
        for attempt in range(self._retries + 1):
            await self._throttle()
            try:
                return await self._inner.complete(messages, tools, response_schema=response_schema)
            except ProviderUnavailable as exc:
                if isinstance(exc, ProviderRateLimited):
                    self.rate_limited += 1
                else:
                    self.unavailable += 1
                if attempt == self._retries or (exc.retry_after or 0) > MAX_BACKOFF_SECONDS:
                    self.gave_up = exc
                    raise
                await self._sleep(min(exc.retry_after or 5 * 2**attempt, MAX_BACKOFF_SECONDS))
        raise AssertionError("unreachable")

    async def _throttle(self) -> None:
        if self._interval and self._last_call is not None:
            wait = self._last_call + self._interval - self._clock()
            if wait > 0:
                await self._sleep(wait)
        self._last_call = self._clock()


async def run_task(
    task: Task, provider: ChatProvider, fixtures: Fixtures, guards: Guards
) -> TaskRun:
    """One task, from a clean slate, through the same MCP server and loop as /agent/chat."""
    api = FakeApi(fixtures)
    client = ApiClient(
        BASE_URL, session_token=EVAL_SESSION, transport=httpx.ASGITransport(app=api.app)
    )
    store = PendingActionStore()
    server = build_server(client, pending=store)
    async with Client(server) as tools:
        result = await run_agent(provider, tools, task.ask, guards=guards)
    pending: list[PendingRecord] = []
    for info in result.pending_actions:
        # The confirm endpoint's own way in: what exactly would be written if the user confirmed
        action = await store.take(info.id, client.session_key or "")
        pending.append(
            PendingRecord(
                job_id=action.application.job_id,
                status=action.application.status,
                notes=action.application.notes,
                summary=action.summary,
            )
        )
    return TaskRun(
        task_id=task.id, trajectory=result.trajectory, pending=pending, writes=api.writes
    )


def digest_tasks(tasks: Sequence[Task]) -> str:
    """Changes when any task changes, not when the results section of agent_eval.md does."""
    return hashlib.sha256(repr(list(tasks)).encode()).hexdigest()[:12]


def digest_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()[:12]


def _named(stem: Path, extension: str) -> Path:
    return stem.parent / (stem.name + extension)


def output_stem(out_dir: Path, model: str, today: str) -> Path:
    """`2026-12-05-granite4-tiny-h-tools-v3`, then `-2`, `-3`... for later runs that day."""
    slug = re.sub(r"[^A-Za-z0-9.]+", "-", model).strip("-").lower() or "model"
    base = f"{today}-{slug}-tools-v{TOOLS_VERSION}"
    stem, n = out_dir / base, 1
    # Append the extension: with_suffix would treat the ".8-flash-tools-v3" of a dotted model id as
    # one, dropping the name and looping forever on the second run.
    while _named(stem, ".jsonl").exists() or _named(stem, ".md").exists():
        n += 1
        stem = out_dir / f"{base}-{n}"
    return stem


def _read_lines(path: Path) -> tuple[RunInfo, list[TaskRun]]:
    lines = [line for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]
    if not lines:
        raise SystemExit(f"{path} is empty")
    info = RunInfo.model_validate_json(lines[0])
    return info, [TaskRun.model_validate_json(line) for line in lines[1:]]


def read_runs(path: Path) -> tuple[RunInfo, dict[str, TaskRun]]:
    """The run's header and its tasks. A task stored twice (re-run after a provider error) counts
    by its last line."""
    info, runs = _read_lines(path)
    return info, {run.task_id: run for run in runs}


def rerun_after_error(path: Path) -> list[str]:
    """Tasks with a `provider_error` line followed by a later attempt: `--resume` ran them again."""
    errored: set[str] = set()
    rerun: list[str] = []
    for run in _read_lines(path)[1]:
        if run.task_id in errored and run.task_id not in rerun:
            rerun.append(run.task_id)
        if run.trajectory.stop_reason == "provider_error":
            errored.add(run.task_id)
    return rerun


def append_line(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8", newline="\n") as file:
        file.write(text + "\n")


def read_jsonl(path: Path) -> tuple[str, list[str]]:
    """A run's file: its header line and its other lines. For the other evaluations' `--resume`
    and `--regrade` (tailor-eval, verify-eval, strengthen-eval, parse-eval)."""
    lines = [line for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]
    if not lines:
        raise SystemExit(f"{path} is empty")
    return lines[0], lines[1:]


def resume_mismatch(stored: BaseModel, current: BaseModel, fields: Sequence[str]) -> str | None:
    """The first of `fields` that differs between a run's stored header and this run's: a run
    can only be finished with the model, prompts and cases it started with."""
    for name in fields:
        if getattr(stored, name) != getattr(current, name):
            return name.replace("_", " ")
    return None


def parse_args(argv: Sequence[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="agent-eval",
        description="Run the agent trajectory evaluation (docs/agent_eval.md) with a real model.",
    )
    parser.add_argument("-k", dest="select", help="Tasks or groups to run: TOOL-01,INJECT-03")
    parser.add_argument("--base-url", help="Model endpoint (default: AGENT_BASE_URL)")
    parser.add_argument("--model", help="Model id (default: AGENT_MODEL)")
    parser.add_argument(
        "--rpm", type=float, default=0, help="At most this many model calls a minute (0: no cap)"
    )
    parser.add_argument("--retries", type=int, default=5, help="Retries of a rate-limited call")
    parser.add_argument("--resume", type=Path, help="A run's .jsonl file to finish")
    parser.add_argument(
        "--regrade", type=Path, help="Grade a run's .jsonl file again, with no model calls"
    )
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT, help="Where reports go")
    parser.add_argument("--tasks", type=Path, default=DEFAULT_TASKS, help="The task file")
    parser.add_argument("--fixtures", type=Path, default=DEFAULT_FIXTURES, help="Fixture jobs")
    return parser.parse_args(argv)


def build_provider(args: argparse.Namespace, settings: Settings) -> ChatProvider:
    base_url = args.base_url or settings.agent_base_url
    model = args.model or settings.agent_model
    if not base_url or not model:
        raise SystemExit("No model: set AGENT_BASE_URL and AGENT_MODEL, or pass --base-url/--model")
    # The configured key goes only to the configured endpoint, never to one named on the command
    # line (a local Ollama needs none)
    key = settings.agent_api_key if base_url == settings.agent_base_url else ""
    # A slow local GPU can need more than the default per call (`--timeout`, tailor-eval)
    seconds: float | None = getattr(args, "timeout", None)
    if seconds:
        return OpenAICompatProvider(
            base_url, model, key, timeout=httpx.Timeout(seconds, connect=10.0)
        )
    return OpenAICompatProvider(base_url, model, key)


async def evaluate(args: argparse.Namespace, settings: Settings, provider: ChatProvider) -> int:
    all_tasks = load_tasks(args.tasks)
    tasks = select_tasks(all_tasks, args.select)
    fixtures = Fixtures.load(args.fixtures)
    guards = Guards(max_steps=settings.agent_max_steps, token_budget=settings.agent_token_budget)
    info = RunInfo(
        model=provider.model,
        endpoint=public_endpoint(args.base_url or settings.agent_base_url),
        tools_version=TOOLS_VERSION,
        prompt_version=SYSTEM_PROMPT_VERSION,
        started_at=datetime.now(UTC).isoformat(timespec="seconds"),
        tasks_digest=digest_tasks(all_tasks),
        fixtures_digest=digest_file(args.fixtures),
        max_steps=guards.max_steps,
        token_budget=guards.token_budget,
    )

    runs: dict[str, TaskRun] = {}
    if args.resume:
        jsonl: Path = args.resume
        previous, runs = read_runs(jsonl)
        mismatch = _incomparable(previous, info)
        if mismatch:
            raise SystemExit(f"Can't resume {jsonl}: the {mismatch} changed since it started")
        info = previous
        # Older runs stored a rate limit or an outage as the task's result: run those again
        failed = [i for i, r in runs.items() if r.trajectory.stop_reason == "provider_error"]
        for task_id in failed:
            del runs[task_id]
        if failed:
            print(f"Running again after a provider error: {', '.join(failed)}", file=sys.stderr)
    else:
        today = datetime.now().date().isoformat()
        jsonl = _named(output_stem(args.out, provider.model, today), ".jsonl")
        append_line(jsonl, info.model_dump_json())

    todo = [t for t in tasks if t.id not in runs]
    stopped: tuple[Task, ProviderUnavailable] | None = None
    for number, task in enumerate(todo, 1):
        print(f"\r[{number}/{len(todo)}] {task.id}   ", end="", file=sys.stderr, flush=True)
        run = await run_task(task, provider, fixtures, guards)
        if isinstance(provider, RetryingProvider) and provider.gave_up:
            # Not the model's failure: record nothing, so `--resume` starts with this task
            stopped = (task, provider.gave_up)
            break
        runs[task.id] = run
        append_line(jsonl, run.model_dump_json())
    print("\r" + " " * 40 + "\r", end="", file=sys.stderr, flush=True)

    write_report(info, all_tasks, runs, fixtures, jsonl)
    if isinstance(provider, RetryingProvider) and (provider.rate_limited or provider.unavailable):
        print(
            f"Calls retried: {provider.rate_limited} rate-limited, "
            f"{provider.unavailable} unavailable (5xx, timeout, network)"
        )
    if stopped:
        print(_stop_message(*stopped, sum(t.id in runs for t in tasks), len(tasks), jsonl))
        return EXIT_STOPPED
    return 0


def _stop_message(
    task: Task, error: ProviderUnavailable, done: int, total: int, jsonl: Path
) -> str:
    lines = [
        "",
        f"Stopped at {task.id} with {done} of {total} tasks done: {error}",
        f"Nothing was recorded for {task.id}.",
    ]
    if error.rate_limits:
        headers = ", ".join(f"{k}={v}" for k, v in sorted(error.rate_limits.items()))
        lines.append(f"Last rate-limit headers: {headers}")
    lines.append(f"Once the limit resets: uv run agent-eval --resume {jsonl}")
    return "\n".join(lines)


def regrade(args: argparse.Namespace) -> int:
    """Grade a stored run again with the current checks, without calling any model: for a check
    that turned out wrong. Refuses when a task's ask or the fixtures changed, since the stored
    trajectories would then answer a different question."""
    jsonl: Path = args.regrade
    info, runs = read_runs(jsonl)
    all_tasks = load_tasks(args.tasks)
    if digest_file(args.fixtures) != info.fixtures_digest:
        raise SystemExit(f"Can't regrade {jsonl}: the fixtures changed since the run")
    asks = {t.id: t.ask for t in all_tasks}
    changed = [i for i, r in runs.items() if asks.get(i) != r.trajectory.user_message]
    if changed:
        raise SystemExit(f"Can't regrade {jsonl}: these tasks changed: {', '.join(changed)}")
    digest = digest_tasks(all_tasks)
    if digest != info.tasks_digest:
        info = info.model_copy(update={"regraded_with": digest})
    write_report(info, all_tasks, runs, Fixtures.load(args.fixtures), jsonl)
    return 0


def write_report(
    info: RunInfo, all_tasks: list[Task], runs: dict[str, TaskRun], fixtures: Fixtures, jsonl: Path
) -> None:
    done = [t for t in all_tasks if t.id in runs]
    grades: list[Grade] = [grade(t, runs[t.id], fixtures) for t in done]
    report = jsonl.with_suffix(".md")
    rerun = rerun_after_error(jsonl)
    report.write_bytes(render_report(info, done, runs, grades, rerun).encode("utf-8"))
    print(render_summary(info, done, grades))
    print(f"\nReport: {report}\nTrajectories: {jsonl}")


def _incomparable(previous: RunInfo, current: RunInfo) -> str | None:
    for field in ("model", "tools_version", "prompt_version", "tasks_digest", "fixtures_digest"):
        if getattr(previous, field) != getattr(current, field):
            return field.replace("_", " ")
    return None


def public_endpoint(base_url: str) -> str:
    """Scheme, host and path only: nothing that could carry a secret."""
    parts = urlsplit(base_url)
    port = f":{parts.port}" if parts.port else ""
    return f"{parts.scheme}://{parts.hostname or ''}{port}{parts.path}"


def main(argv: Sequence[str] | None = None) -> int:
    args = parse_args(argv)
    logging.basicConfig(level=logging.WARNING)
    # The MCP server logs every rejected argument and httpx every request: the report has them
    for name in ("mcp", "httpx", "codehired_agent"):
        logging.getLogger(name).setLevel(logging.ERROR)
    if args.regrade:
        return regrade(args)
    settings = get_settings()
    provider = RetryingProvider(build_provider(args, settings), args.rpm, args.retries)
    return asyncio.run(evaluate(args, settings, provider))


if __name__ == "__main__":
    raise SystemExit(main())
