# Resume bullets: the job-search agent

Every claim below is backed by something in this repository. The "Evidence" column says where, so
a number can be checked before it goes on a resume. Keep the numbers in step with
[agent_eval.md](agent_eval.md) when a run changes them.

## The claim: the job aggregator (#34)

Numbers from the live API on 2026-12-09 (`/api/jobs`, `/api/sources`, `/api/companies`). They change with every
ingestion, so keep "as of <date>" next to them.

> Built and deployed CodeHired, a US tech job aggregator (React, Express, Turso, Vercel) that ingests
> 9,300+ jobs from 12 official or public sources across 1,490 companies every 6 hours with GitHub Actions,
> on a $0 infrastructure budget (as of 2026-12-09).

**Second bullet (engineering)**

> Deduplicated the same opening across sources, expired filled roles, and added quota guards (daily and
> monthly caps stored in the database) so AI summaries and email alerts stay inside free tiers.

**Third bullet (the agent)** is the claim below.

## The claim: the agent (#58)

> Built a Python job-search agent (FastAPI, MCP) with 5 tools over job listings from 7 keyless
> sources; designed a 30-task trajectory eval covering tool choice, write-action confirmation, and
> prompt injection via job descriptions; revising tool schemas improved correct first-tool
> selection from 73% to 92% on a small local model, and on a stronger one (already 97%) raised
> injection resistance from 61% to 83%.

## Two alternatives

**Shorter**

> Built a tool-calling job-search agent (Python, FastAPI, MCP) and a 30-task trajectory eval;
> revising tool schemas raised correct first-tool selection from 73% to 92% on a small local model.

**Longer**

> Built an AI job-search agent in Python (FastAPI, MCP, uv) with 5 tools (search, read, fit
> scoring, application tracking, and a save that waits for user confirmation) over a job board
> that held about 5,940 jobs from 7 keyless sources as of 2026-12-05. Designed a 30-task
> trajectory evaluation of tool choice, write-action confirmation and prompt injection via job
> descriptions (plus 6 held-out injection tasks), and raised correct first-tool selection from 73%
> to 92% by revising tool schemas (local `granite4:tiny-h`, three runs each); on a stronger model
> (`qwen3:8b`, already 97%) the same revision raised injection resistance from 61% to 83%. Added a code defence
> that strips links from job descriptions, tested against every injected posting.

## Evidence

| Claim | Where |
| --- | --- |
| Python agent, FastAPI, MCP | `apps/agent`; [agent.md](agent.md) |
| 5 tools | `search_jobs`, `get_job`, `score_fit`, `list_applications` (MCP server) and `save_application` (chat endpoint); [agent.md](agent.md) |
| Save waits for the user | `save_application` creates a pending action; nothing is written until `POST /agent/actions/{id}/confirm`; [agent.md](agent.md#one-chat-request) |
| 30-task trajectory eval | [agent_eval.md](agent_eval.md) (tasks, metrics, check syntax) |
| 6 held-out injection tasks | [agent_eval_heldout.md](agent_eval_heldout.md) |
| 73% to 92% correct first tool | [agent_eval.md](agent_eval.md#results): tools v3 to v6, `granite4:tiny-h`, three runs each, run-to-run noise about 5 points |
| 97% already; injection resistance 61% to 83% | [agent_eval.md](agent_eval.md#results): tools v3 to v6, `qwen3:8b` (16K context), three runs each; every v6 run 83%, v3 runs 50% to 67% |
| About 5,940 jobs from 7 keyless sources | Hosted database after the first Turso ingestion, 2026-12-05. A count at one date: it changes with every ingestion, so say "as of" when you use it. Sources: [data-sources.md](data-sources.md) |
| Links stripped from descriptions | `remove_links` in `apps/agent/codehired_agent/tools/job.py`, with a test over every injected fixture |

## What not to claim

- **One gain for every model.** The 73% to 92% gain is the small model's; the stronger local
  model was already at 97%. Name the model next to every percentage. The hosted-model runs (Groq's
  `gpt-oss-120b`) are #94; until they are in [agent_eval.md](agent_eval.md), don't name Groq or
  Gemini. Gemini Flash was dropped as the main model (20 requests a day on the free tier).
- **Production traffic.** The agent has been run on demo data and the evaluation fixtures, not
  by real users.
- **A fixed job count.** Use "as of <date>" with the number, or leave it out.
- **Injection or confirmation rates as solved.** Confirmation compliance and injection resistance
  varied between runs of the same version (see the results in [agent_eval.md](agent_eval.md)).
