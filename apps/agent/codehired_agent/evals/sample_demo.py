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

`--rejudge` sends no model call (#265): it runs the code steps again (the comparison of the saved
requirements with the profile, the verdict and the gap questions) over the saved file, so a fix to
those rules reaches the demo without a new run. The model's findings, the resume and the tailoring
stay as they were saved.

`--retailor` runs only step 4 again (#349), from the saved resume, fit check and answers: two model
calls, for a change to the letter or the resume changes.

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
from typing import Any

from pydantic import BaseModel, ConfigDict
from pydantic.alias_generators import to_camel

from codehired_agent.api_client import ApiClient
from codehired_agent.config import get_settings
from codehired_agent.evals.fit_eval import POSTED_AT
from codehired_agent.evals.fixtures import AGENT_ROOT
from codehired_agent.evals.runner import build_provider, public_endpoint
from codehired_agent.evals.tailor_eval import load_cases
from codehired_agent.fitcheck import FitCheck, JobRequirements, Requirement, check_fit, compare
from codehired_agent.models import (
    JobDetail,
    Level,
    ResumeFact,
    ReviewedResume,
    Workplace,
)
from codehired_agent.providers.base import (
    ChatProvider,
    ChatResponse,
    JsonSchema,
    Message,
    ProviderRateLimited,
    ToolSpec,
)
from codehired_agent.resume_parse import parse_resume
from codehired_agent.tailor import GapQuestion, Tailoring, gap_questions, tailor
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


def sample_candidate(skills: list[str], profile: SampleProfile) -> Candidate:
    return Candidate(
        skills=skills, levels=profile.levels, workplaces=profile.workplaces, source="profile"
    )


def sample_questions(
    job: JobDetail, resume_text: str, fit: FitCheck, sample: SampleInput
) -> tuple[list[ResumeFact], list[GapQuestion]]:
    """The sample answers as saved facts, and the gap questions with those answers filled in."""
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
    return facts, gap_questions(job, resume_text, fit, facts)


def job_from_listing(listing: dict[str, Any]) -> JobDetail:
    """The saved listing as a job. The comparison and the gap questions read only these fields
    (title, workplace, level, salary, technologies), never the description or the source, which
    aren't saved."""
    return JobDetail(
        id=listing["id"],
        title=listing["title"],
        company=listing["company"],
        location=listing["location"],
        workplace=listing["workplace"],
        level=listing["level"],
        employment_type="full-time",
        salary_min=listing["salaryMin"],
        salary_max=listing["salaryMax"],
        currency=listing["currency"],
        technologies=listing["technologies"],
        description="",
        created_at=listing["postedAt"] or "",
        posted_at=listing["postedAt"],
    )


def rejudge(saved: dict[str, Any], sample: SampleInput, checked_at: datetime) -> dict[str, Any]:
    """The saved sample with its fit check and gap questions made again by the current code, from
    the requirements the model read in the saved run: no model call."""
    job = job_from_listing(saved["job"])
    old = saved["fitCheck"]
    requirements = JobRequirements(
        job_id=old["job_id"],
        description_hash="",
        # Missing from a run saved before #234: unknown, so it stays out
        prompt_version=old.get("prompt_version", ""),
        model=old["model"],
        requirements=[
            Requirement(
                category=f["category"],
                requirement=f["requirement"],
                quote=f["quote"],
                required=f["required"],
            )
            for f in old["findings"]
        ],
        not_stated=old["not_stated"],
        unquoted_findings=old["unquoted_findings"],
        input_tokens=old["input_tokens"],
        output_tokens=old["output_tokens"],
        extracted_at=old["checked_at"],
    )
    profile = saved["profile"]
    candidate = sample_candidate(
        profile["skills"],
        SampleProfile(levels=profile["levels"], workplaces=profile["workplaces"]),
    )
    fit = compare(job, candidate, requirements, checked_at=checked_at)
    resume_text = saved["resume"]["text"]
    _, questions = sample_questions(job, resume_text, fit, sample)
    exclude = None if "prompt_version" in old else {"prompt_version"}
    return {
        **saved,
        "fitCheck": fit.model_dump(mode="json", exclude=exclude),
        "questions": [q.model_dump(mode="json") for q in questions],
    }


def rejudge_file(args: argparse.Namespace) -> int:
    sample = SampleInput.model_validate_json(args.input.read_text(encoding="utf-8"))
    saved = json.loads(args.out.read_text(encoding="utf-8"))
    out = rejudge(saved, sample, datetime.now(UTC))
    write_sample(args.out, out)
    changed = [
        f"{new['requirement']}: {old['candidate']} -> {new['candidate']}"
        for old, new in zip(saved["fitCheck"]["findings"], out["fitCheck"]["findings"], strict=True)
        if old["candidate"] != new["candidate"]
    ]
    print(
        f"Saved {args.out} with no model call: verdict {saved['fitCheck']['verdict']} -> "
        f"{out['fitCheck']['verdict']}; {len(changed)} findings changed"
        + "".join(f"\n  {line}" for line in changed),
        file=sys.stderr,
    )
    return 0


def write_sample(path: Path, out: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(out, indent=2, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n"
    )


def with_tailoring(
    saved: dict[str, Any], result: Tailoring, requests: int, now: datetime
) -> dict[str, Any]:
    """The saved results with a new tailoring, and what all of them took together."""
    old = saved["tailoring"]
    return {
        **saved,
        "generatedAt": now.isoformat(timespec="seconds"),
        # The writer and the verifier were two of the saved ones
        "modelRequests": saved["modelRequests"] - 2 + requests,
        "tokens": saved["tokens"]
        - (old["input_tokens"] + old["output_tokens"])
        + (result.input_tokens + result.output_tokens),
        "tailoring": result.model_dump(mode="json"),
    }


async def retailor(args: argparse.Namespace) -> int:
    settings = get_settings()
    sample = SampleInput.model_validate_json(args.input.read_text(encoding="utf-8"))
    saved = json.loads(args.out.read_text(encoding="utf-8"))
    provider = CountingProvider(build_provider(args, settings), args.max_wait)
    if provider.model != saved["model"]:
        raise SystemExit(f"The saved results are of {saved['model']}: run all four steps")
    job = await ApiClient(args.api).get_job(sample.job_id)
    resume_text = saved["resume"]["text"]
    fit = FitCheck.model_validate(saved["fitCheck"])
    facts, _ = sample_questions(job, resume_text, fit, sample)
    result = await tailor(
        provider,
        job,
        resume_text,
        facts,
        reviewed=ReviewedResume.model_validate(saved["resume"]["reviewed"]),
        profile_skills=[technology_label(s) or s for s in saved["profile"]["skills"]],
        token_budget=settings.agent_tailor_token_budget,
    )
    write_sample(args.out, with_tailoring(saved, result, provider.requests, datetime.now(UTC)))
    used = result.input_tokens + result.output_tokens
    print(f"Saved {args.out}: {provider.requests} model requests, {used} tokens", file=sys.stderr)
    return 0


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
    candidate = sample_candidate(skills, sample.profile)

    print("fit check", file=sys.stderr, flush=True)
    fit = await check_fit(
        provider, job, candidate, token_budget=settings.agent_fit_check_token_budget
    )
    facts, questions = sample_questions(job, resume_text, fit, sample)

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
    write_sample(args.out, out)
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
    again = parser.add_mutually_exclusive_group()
    again.add_argument(
        "--retailor",
        action="store_true",
        help="Two model calls: write the letter and the resume changes again, from the saved rest",
    )
    again.add_argument(
        "--rejudge",
        action="store_true",
        help="No model call: make the saved fit check and gap questions again with today's code",
    )
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    args = parse_args(argv)
    if args.rejudge:
        return rejudge_file(args)
    if args.retailor:
        return asyncio.run(retailor(args))
    return asyncio.run(make_sample(args))


if __name__ == "__main__":
    raise SystemExit(main())
