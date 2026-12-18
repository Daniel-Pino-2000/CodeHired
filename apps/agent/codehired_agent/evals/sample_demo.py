"""`sample-demo`: saves the sample-resume demo's results (#230) from one real run.

The web app's sample demo (/demo) shows what the agent does without calling it: a fictional resume
from the tailoring evaluation (evals/tailoring.json) and one real CodeHired posting, with the fit
check, the gap questions, the cover letter and the tailored resume saved here ahead of time. This
script makes that file. It runs what the endpoints run, without a session:

1. the fit check (POST /agent/fit-check): one model call to read the posting's requirements, then
   the comparison with the sample profile, in code;
2. the gap questions (POST /agent/tailor/questions), in code, with the sample answers filled in;
3. the structured resume the user would review (POST /agent/resume/parse): one model call;
4. the tailoring (POST /agent/tailor): the writer and the verifier, two model calls.

Four model calls in all, when none is retried. A rate-limited call waits for the provider's
`retry-after` (up to `--max-wait`) and is sent again: Groq's free plan frees one request at a time.

The input is `evals/sample_demo.json` (which case, which job, the profile and the answers); the
output is `apps/web/src/sample/sample-demo.json`, committed. The job is read from the public API
(`--api`, production by default): only its listing fields are saved, not the description.
"""

import argparse
import asyncio
import json
import sys
import time
from collections.abc import Sequence
from datetime import UTC, datetime
from pathlib import Path

from pydantic import BaseModel, ConfigDict
from pydantic.alias_generators import to_camel

from codehired_agent.api_client import ApiClient
from codehired_agent.config import get_settings
from codehired_agent.evals.fit_eval import POSTED_AT
from codehired_agent.evals.fixtures import AGENT_ROOT
from codehired_agent.evals.runner import build_provider, public_endpoint
from codehired_agent.evals.tailor_eval import load_cases
from codehired_agent.fitcheck import check_fit
from codehired_agent.models import JobDetail, Level, ResumeFact, ReviewedResume, Workplace
from codehired_agent.providers.base import (
    ChatProvider,
    ChatResponse,
    JsonSchema,
    Message,
    ProviderRateLimited,
    ToolSpec,
)
from codehired_agent.resume_parse import parse_resume
from codehired_agent.tailor import gap_questions, tailor
from codehired_agent.tools.fit import Candidate
from codehired_agent.tools.technologies import tag_technologies, technology_label

REPO_ROOT = AGENT_ROOT.parent.parent
DEFAULT_INPUT = AGENT_ROOT / "evals" / "sample_demo.json"
DEFAULT_OUT = REPO_ROOT / "apps" / "web" / "src" / "sample" / "sample-demo.json"
DEFAULT_API = "https://codehired.vercel.app/api"


class _InputModel(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")


class SampleAnswer(_InputModel):
    topic: str
    answer: str


class SampleProfile(_InputModel):
    levels: list[Level] = []
    workplaces: list[Workplace] = []


class SampleInput(_InputModel):
    comment: str = ""
    # A case of evals/tailoring.json: its fictional resume
    case: str
    # A CodeHired job id, read from the API
    job_id: str
    profile: SampleProfile
    # Answers to some of the gap questions, by topic; the others are skipped
    answers: list[SampleAnswer] = []


class CountingProvider:
    """Counts the requests sent to the model, and waits out a rate limit instead of failing."""

    def __init__(self, inner: ChatProvider, max_wait: float) -> None:
        self._inner = inner
        self._max_wait = max_wait
        self.requests = 0
        self.rate_limited = 0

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
        waited = 0.0
        while True:
            try:
                response = await self._inner.complete(
                    messages, tools, response_schema=response_schema
                )
            except ProviderRateLimited as exc:
                # A 429 spends no request of the day's limit
                self.rate_limited += 1
                wait = max(exc.retry_after or 60.0, 5.0) + 2
                if waited + wait > self._max_wait:
                    raise
                print(f"  rate limited; waiting {round(wait)} s", file=sys.stderr, flush=True)
                await asyncio.sleep(wait)
                waited += wait
                continue
            self.requests += 1
            return response


def job_listing(job: JobDetail) -> dict[str, object]:
    """What the demo shows of the posting: its listing, not its description."""
    return {
        "id": job.id,
        "title": job.title,
        "company": job.company,
        "location": job.location,
        "workplace": job.workplace,
        "level": job.level,
        "salaryMin": job.salary_min,
        "salaryMax": job.salary_max,
        "currency": job.currency,
        "technologies": job.technologies,
        "postedAt": job.posted_at,
        "sourceUrl": job.source.url if job.source else None,
    }


async def make_sample(args: argparse.Namespace) -> int:
    settings = get_settings()
    sample = SampleInput.model_validate_json(args.input.read_text(encoding="utf-8"))
    case = next((c for c in load_cases(args.cases).cases if c.key == sample.case), None)
    if case is None:
        raise SystemExit(f"No case {sample.case} in {args.cases}")
    resume_text = case.resume

    job = await ApiClient(args.api).get_job(sample.job_id)

    provider = CountingProvider(build_provider(args, settings), args.max_wait)
    started = time.perf_counter()
    skills = tag_technologies(resume_text)
    candidate = Candidate(
        skills=skills,
        levels=sample.profile.levels,
        workplaces=sample.profile.workplaces,
        source="profile",
    )

    print("fit check", file=sys.stderr, flush=True)
    fit = await check_fit(
        provider, job, candidate, token_budget=settings.agent_fit_check_token_budget
    )
    asked = gap_questions(job, resume_text, fit, [])
    given = {a.topic: a.answer for a in sample.answers}
    unknown = sorted(set(given) - {q.topic for q in asked})
    if unknown:
        raise SystemExit(f"Answers to questions the posting doesn't ask: {', '.join(unknown)}")
    facts = [
        ResumeFact(topic=q.topic, question=q.question, answer=given[q.topic])
        for q in asked
        if q.topic in given
    ]
    questions = gap_questions(job, resume_text, fit, facts)

    print("resume parse", file=sys.stderr, flush=True)
    parsed = await parse_resume(
        provider,
        resume_text,
        uploaded_at=POSTED_AT,
        token_budget=settings.agent_resume_parse_token_budget,
    )
    reviewed = ReviewedResume(
        resume=parsed.resume, uploaded_at=POSTED_AT, reviewed_at=parsed.parsed_at
    )

    print("tailoring", file=sys.stderr, flush=True)
    result = await tailor(
        provider,
        job,
        resume_text,
        facts,
        reviewed=reviewed,
        profile_skills=[technology_label(s) or s for s in skills],
        token_budget=settings.agent_tailor_token_budget,
    )
    seconds = round(time.perf_counter() - started)

    tokens = (
        fit.input_tokens
        + fit.output_tokens
        + parsed.input_tokens
        + parsed.output_tokens
        + result.input_tokens
        + result.output_tokens
    )
    out = {
        "_comment": (
            "The sample demo (/demo, #230): results saved from one real run by "
            "`uv run sample-demo` (apps/agent/codehired_agent/evals/sample_demo.py). The resume is "
            f"fictional (evals/tailoring.json, case {case.key}); the job is a real CodeHired "
            "posting, listing only. The page shows this file and calls no model."
        ),
        "model": provider.model,
        "endpoint": public_endpoint(args.base_url or settings.agent_base_url),
        "generatedAt": datetime.now(UTC).isoformat(timespec="seconds"),
        "modelRequests": provider.requests,
        "tokens": tokens,
        "case": case.key,
        "resume": {"text": resume_text, "reviewed": reviewed.model_dump(by_alias=True)},
        "profile": {
            "skills": skills,
            "levels": sample.profile.levels,
            "workplaces": sample.profile.workplaces,
        },
        "job": job_listing(job),
        "fitCheck": fit.model_dump(mode="json"),
        "questions": [q.model_dump(mode="json") for q in questions],
        "tailoring": result.model_dump(mode="json"),
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(
        json.dumps(out, indent=2, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n"
    )
    print(
        f"Saved {args.out}: {provider.requests} model requests "
        f"({provider.rate_limited} rate-limited answers), {tokens} tokens, {seconds} s",
        file=sys.stderr,
    )
    return 0


def parse_args(argv: Sequence[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="sample-demo", description="Save the sample demo's results from one real run (#230)"
    )
    parser.add_argument("--input", type=Path, default=DEFAULT_INPUT, help="The sample's inputs")
    parser.add_argument("--cases", type=Path, default=AGENT_ROOT / "evals" / "tailoring.json")
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT, help="Where the results go")
    parser.add_argument("--api", default=DEFAULT_API, help="The CodeHired API to read the job from")
    parser.add_argument("--base-url", help="Model endpoint (default: AGENT_BASE_URL)")
    parser.add_argument("--model", help="Model id (default: AGENT_MODEL)")
    parser.add_argument(
        "--timeout", type=float, help="Seconds per model call (a slow local model needs more)"
    )
    parser.add_argument(
        "--max-wait",
        type=float,
        default=3600,
        help="Seconds a rate-limited call may wait in all before the run stops",
    )
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    return asyncio.run(make_sample(parse_args(argv)))


if __name__ == "__main__":
    raise SystemExit(main())
