"""`digest-read`: the agent's step of the daily digest (#134), between the API's
`pnpm digest --prepare` and `pnpm digest --send` (apps/api/src/digest/job.ts).

The API shortlists, for each subscriber, the new jobs that use their skills, best fit first, in
today's pending rows of `digests`. This step reads the shortlisted postings nobody has read yet with
the fit check's own extraction (fitcheck.py, the same prompt, schema and quote check), and stores
each reading in `agent_job_requirements`, where every user's fit check and digest reuse it. So a
posting costs one model call however many digests list it, and no model call is made per user: the
API compares each profile with the stored requirements in code.

Postings are read in the order that serves everyone first: each digest's best job, then each
one's second best, and so on. The run stops cleanly when one of these runs out, and what it didn't
read waits for tomorrow (the digest lists those jobs as not checked yet):

* `AGENT_DIGEST_MAX_READS` postings a run;
* the hosted demo's daily token budget (#127, `AGENT_DAILY_TOKEN_BUDGET`), counted in the same
  table as the live site's chats and fit checks: a reading starts only while the day has one
  reading plus `AGENT_MIN_TOKENS_TO_START` left, so the site keeps a chat's worth after it;
* the model provider's rate limit.

Needs the agent's model settings (`AGENT_BASE_URL`, `AGENT_MODEL`, `AGENT_API_KEY`), CodeHired's
database (`DATABASE_URL`, `DATABASE_AUTH_TOKEN`) and API (`CODEHIRED_API_URL`); without the model or
a hosted database it does nothing and says so. While the AI features are paused
(`AI_FEATURES=paused`, pause.py, #220) it does nothing either: the workflow passes the repository
variable `AI_FEATURES`.

Each reading writes its model call row under `digest-read` (monitoring.py, #232), and every run,
paused or not, prunes those rows (after 90 days, or past 100,000 rows) and the feedback rows
(feedback.py, #234: after 365 days, or past 100,000 rows).
"""

import asyncio
import json
import os
import sys
from collections.abc import Callable
from dataclasses import dataclass
from typing import cast

from codehired_agent.api_client import ApiClient, ApiError, JobNotFoundError
from codehired_agent.config import Settings, get_settings
from codehired_agent.db import Database, TursoDatabase, database_from_url
from codehired_agent.feedback import FeedbackRecorder
from codehired_agent.fitcheck import FitCheckError, RequirementsStore, extract_requirements
from codehired_agent.monitoring import DIGEST_READ, CallRecorder, MonitoredProvider, monitored
from codehired_agent.pause import AiPause
from codehired_agent.providers import provider_from_settings
from codehired_agent.providers.base import ChatProvider, ProviderError, ProviderRateLimited
from codehired_agent.providers.retry import RetryOnRateLimit
from codehired_agent.usage import DailyUsage


@dataclass
class ReadSummary:
    # Distinct jobs in today's pending digests
    shortlisted: int = 0
    # Already read (by a user's fit check or an earlier run): nothing to do
    already_read: int = 0
    read: int = 0
    # Gone from CodeHired since the shortlist was made
    gone: int = 0
    # The model's answer could not be used, or the API didn't answer: tried again tomorrow
    failed: int = 0
    # Not reached because the run stopped
    left: int = 0
    tokens: int = 0
    # Why the run stopped early, or None
    stopped: str | None = None

    def line(self) -> str:
        text = (
            f"Shortlisted postings: {self.shortlisted}, already read: {self.already_read}, "
            f"read now: {self.read} ({self.tokens} tokens), gone: {self.gone}, "
            f"failed: {self.failed}, left for tomorrow: {self.left}"
        )
        return f"{text}. Stopped: {self.stopped}" if self.stopped else text


async def shortlisted_job_ids(db: Database, day: str) -> list[str]:
    """The jobs of the day's pending digests, each digest's best first, then each one's second
    best and so on, every job once."""
    found = await db.execute(
        "SELECT job_ids FROM digests WHERE status = 'pending' AND day = ? ORDER BY id", (day,)
    )
    lists: list[list[str]] = []
    for row in found.rows:
        try:
            ids = json.loads(str(row[0]))
        except ValueError:
            continue
        if isinstance(ids, list):
            lists.append([str(i) for i in cast(list[object], ids)])
    ordered: dict[str, None] = {}
    for position in range(max((len(ids) for ids in lists), default=0)):
        for ids in lists:
            if position < len(ids):
                ordered.setdefault(ids[position])
    return list(ordered)


async def read_shortlisted(
    *,
    db: Database,
    client: ApiClient,
    provider: ChatProvider,
    store: RequirementsStore,
    usage: DailyUsage,
    max_reads: int,
    min_tokens_to_start: int,
    token_budget: int,
    log: Callable[[str], None] = lambda _: None,
) -> ReadSummary:
    # The model calls below are recorded as the digest's (monitoring.py)
    with monitored(*DIGEST_READ):
        return await _read_shortlisted(
            db, client, provider, store, usage, max_reads, min_tokens_to_start, token_budget, log
        )


async def _read_shortlisted(
    db: Database,
    client: ApiClient,
    provider: ChatProvider,
    store: RequirementsStore,
    usage: DailyUsage,
    max_reads: int,
    min_tokens_to_start: int,
    token_budget: int,
    log: Callable[[str], None],
) -> ReadSummary:
    ids = await shortlisted_job_ids(db, usage.today())
    summary = ReadSummary(shortlisted=len(ids))

    for index, job_id in enumerate(ids):
        try:
            job = await client.get_job(job_id)
        except JobNotFoundError:
            summary.gone += 1
            continue
        except ApiError as exc:
            summary.failed += 1
            log(f"job {job_id}: {exc}")
            continue
        if await store.get(job) is not None:
            summary.already_read += 1
            continue

        stop: str | None = None
        tokens_left = await usage.tokens_left()
        if summary.read >= max_reads:
            stop = f"this run's {max_reads} readings are done"
        elif tokens_left is not None and tokens_left < min_tokens_to_start:
            stop = "today's model budget is used up"
        if stop:
            summary.stopped = stop
            summary.left = len(ids) - index
            break

        budget = token_budget if tokens_left is None else min(token_budget, tokens_left)
        try:
            requirements = await extract_requirements(provider, job, token_budget=budget)
        except ProviderRateLimited:
            summary.stopped = "the model's rate limit"
            summary.left = len(ids) - index
            break
        except (ProviderError, FitCheckError) as exc:
            summary.failed += 1
            log(f"job {job_id}: {exc}")
            continue
        tokens = requirements.input_tokens + requirements.output_tokens
        await usage.add_tokens(tokens)
        await store.put(requirements)
        summary.read += 1
        summary.tokens += tokens
        log(f"job {job_id}: read, {len(requirements.requirements)} requirements, {tokens} tokens")

    return summary


async def run(settings: Settings) -> ReadSummary | None:
    """The run's summary, or None when it was skipped."""
    db = database_from_url(settings.database_url, settings.database_auth_token)
    recorder = CallRecorder(db)
    if isinstance(db, TursoDatabase):
        # The model call and feedback rows are pruned every day, whether or not this run reads
        # anything
        await recorder.prune()
        await FeedbackRecorder(db).prune()
    if AiPause.from_settings(settings).paused:
        print("Digest readings skipped: the AI features are paused (AI_FEATURES=paused)")
        return None
    provider = provider_from_settings(settings)
    if provider is None or not isinstance(db, TursoDatabase):
        missing = [
            name
            for name, unset in (
                ("AGENT_BASE_URL and AGENT_MODEL", provider is None),
                ("a hosted DATABASE_URL", not isinstance(db, TursoDatabase)),
            )
            if unset
        ]
        print(f"Digest readings skipped: set {' and '.join(missing)} to read postings")
        return None

    summary = await read_shortlisted(
        db=db,
        client=ApiClient(settings.codehired_api_url),
        provider=MonitoredProvider(RetryOnRateLimit(provider), recorder),
        store=RequirementsStore(db),
        usage=DailyUsage(db, token_budget=settings.agent_daily_token_budget),
        max_reads=settings.agent_digest_max_reads,
        # A reading starts only while the day keeps a chat's worth for the live site after it
        min_tokens_to_start=settings.agent_fit_check_token_budget
        + settings.agent_min_tokens_to_start,
        token_budget=settings.agent_fit_check_token_budget,
        log=print,
    )
    print(summary.line())
    return summary


def main() -> None:
    summary = asyncio.run(run(get_settings()))
    step_summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary is not None and step_summary:
        with open(step_summary, "a", encoding="utf-8") as file:
            file.write(f"## Digest readings\n\n{summary.line()}\n")
    sys.exit(0)


if __name__ == "__main__":
    main()
