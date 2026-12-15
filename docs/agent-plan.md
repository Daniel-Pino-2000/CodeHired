# Job-search agent: build plan

Tracking issue: **#58**. Build issues: **#51 → #57**. Written 2026-12-03, before any agent code.

This is the plan for CodeHired's job-search agent: what has to be true before work starts, the
architecture, the order to build it in, and the practices every PR follows. Each issue still holds
its own task list and acceptance criteria; this page explains how they fit together and why.

## 1. Goal

A Python service that answers job-search requests by choosing its own tools, served over MCP, with a
measured evaluation. The resume claim it has to earn (from #58):

> Built a Python job-search agent (FastAPI, MCP) with 5 tools over 6 job sources; designed a 30-task
> trajectory eval covering tool choice, write-action confirmation, and prompt injection via job
> descriptions; improved correct tool selection from X% to Y% by revising tool schemas.

Every part of that sentence maps to an issue below. Do not use the sentence until #57 is closed and
X and Y are real numbers in `docs/agent_eval.md`.

## 2. What is already done

The agent needs nothing new from the API: every dependency the issues list is merged.

| Needed for | Issue | What the agent gets from it |
| --- | --- | --- |
| `search_jobs`, `get_job` (#52) | #8, #9, #7 | `GET /jobs` with typed filters (`technology`, `level`, `workplace`, `postedWithin`, `state`, `minSalary`, `hasSalary`, `source`, `company`, `sort`); `GET /jobs/:id` with `descriptionHtml` already sanitized |
| `score_fit` (#53) | #31, #15 | Jobs tagged with technology slugs from `packages/shared/technologies.json`; `GET /me/profile` with `skills` (slugs from the same dictionary), `desiredLevels`, `desiredWorkplaces` |
| Write tools (#54) | #10, #14 | Session JWT in the `codehired_session` cookie; `GET/POST /me/applications`, with `409` when the job is already tracked |
| "6 job sources" | #26–#30, #36 | Greenhouse, Lever, Ashby, SmartRecruiters, Adzuna, USAJobs, JSearch, Jooble and remote boards |

Not needed: #50 (FTS5). `search_jobs` uses the existing `text` filter; FTS5 only improves ranking.

## 3. Before the first PR (step 0)

1. **Sync main.** `git switch main && git pull`.
2. **Install uv** (Python toolchain for #51): `winget install --id=astral-sh.uv -e`, then `uv --version`.
   Python 3.13 is already installed; the project pins `requires-python = ">=3.12"`.
3. **Pick the model provider** and write it down in `docs/agent.md` (#55 asks for this file).
   The provider sits behind one interface, so this choice can change later without code changes.
   Record the free-tier limits from the provider's own page on the day you choose; they change.
   - Development and CI never need it: tests use a scripted fake provider (#55).
   - The demo and the evaluation (#56, #57) need a model that is good at tool calling.
     The evaluation runs 30 tasks, twice per tool version, so check the requests-per-day limit.
   - Local fallback with no limits: Ollama, already installed.
4. **Run the API locally with data**: `pnpm db:migrate`, `pnpm db:seed`, `pnpm dev:api`. Register a
   test account and fill its profile (skills, desired level and workplace): `score_fit` reads it.

## 4. Architecture

```mermaid
flowchart LR
  user([User / web app]) -->|POST /agent/chat<br/>session cookie| app
  subgraph agent["apps/agent (Python)"]
    app[FastAPI app.py] --> loop[Agent loop loop.py]
    loop <-->|chat + tool schemas| provider[ChatProvider]
    loop <-->|MCP client| mcp[MCP server mcp_server.py]
    mcp --> tools[tools/: search_jobs, get_job, score_fit,<br/>get_my_profile, list_applications, save_application]
    tools --> client[api_client.py httpx]
    app --> pending[(Pending actions<br/>in memory, TTL)]
    loop --> log[(Trajectory log JSONL)]
  end
  provider -->|HTTPS| llm[LLM provider]
  client -->|HTTP + user's cookie| api[CodeHired API Express]
  api --> db[(Turso)]
  desktop([Claude Desktop / Claude Code]) -->|MCP over stdio| mcp
```

### Components

| Component | File | Responsibility |
| --- | --- | --- |
| API client | `api_client.py` | Async `httpx` calls to the Express API, timeouts, Pydantic models for responses. The only code that talks HTTP to CodeHired. |
| Tools | `tools/*.py` | Plain async functions with typed inputs. No MCP or LLM code inside, so each one is unit-tested alone. |
| MCP server | `mcp_server.py` | Registers the tools with FastMCP (official `mcp` SDK): names, descriptions (`TOOLS_VERSION`), input schemas, annotations. Entry point `codehired-mcp` serves it over stdio. |
| Provider | `providers/` | `ChatProvider` interface: send messages + tool schemas, get text and tool calls back. One implementation per API format; a scripted fake for tests. |
| Agent loop | `loop.py` | Calls the model, runs the tool calls it asks for through the MCP client, appends results, repeats. Owns the guards and the trajectory log. |
| HTTP app | `app.py` | FastAPI: `GET /health`, `POST /agent/chat`, `POST /agent/actions/{id}/confirm`, rate limit. |
| Evaluation | `evals/` | 30 tasks, fixtures, the `agent-eval` runner and its reports (#56). |

### One request, step by step

"Find remote Python jobs posted this week and tell me which fits me best":

```mermaid
sequenceDiagram
  participant U as User
  participant A as FastAPI
  participant L as Loop
  participant M as Model
  participant T as MCP tools
  participant API as CodeHired API
  U->>A: POST /agent/chat (cookie)
  A->>L: run(messages, user token)
  L->>M: messages + 5 tool schemas
  M-->>L: tool call search_jobs(technology=python, workplace=remote, postedWithin=7d)
  L->>T: tools/call search_jobs
  T->>API: GET /jobs?technology=python&workplace=remote&postedWithin=7d
  API-->>T: jobs
  T-->>L: compact list (id, title, company, ...)
  L->>M: + tool result
  M-->>L: 3 parallel calls score_fit(job_id)
  L->>T: run the 3 calls concurrently
  T->>API: GET /jobs/:id and GET /me/profile
  T-->>L: score, matched/missing skills, reason
  L->>M: + 3 tool results in one message
  M-->>L: final answer
  L-->>A: answer + trajectory record
  A-->>U: answer
```

### Design decisions

Each one is a choice you can defend in review or in an interview.

1. **MCP wraps the REST API; it never reads the database.** The Express API stays the only owner of
   the data and its rules (validation, auth, 409 on duplicates). The agent gets no extra power over
   what a signed-in user already has.
2. **Tools are plain functions; MCP is a thin layer on top.** Tests call the functions directly and
   also through an in-process MCP client, so a schema bug and a logic bug fail in different tests.
3. **The agent talks to its own tools through MCP**, not by importing them. The agent and outside
   clients (Claude Desktop, Claude Code) then see exactly the same tool list and descriptions, and
   the evaluation measures what outside clients get.
4. **Per-user auth by forwarding the session.** `POST /agent/chat` reads the user's
   `codehired_session` cookie and builds the API client with it. The tools act as that user; there is
   no service account that can write for everyone. The agent service connects to an MCP server
   instance bound to that client in the same process (the SDK's in-memory transport). The stdio entry
   point for Claude Desktop reads an optional token from the environment.
5. **Writes need a person, not a prompt.** `save_application` never writes: it stores a pending
   action (exact payload, user id, 10-minute expiry, single use) and returns its id and a summary.
   Only `POST /agent/actions/{id}/confirm`, sent by the user's client with the same session, performs
   the `POST /me/applications`. The model has no tool that confirms, so no prompt, including one
   injected through a job description, can make it write. Write tools are served only by the agent
   service, where the confirm endpoint exists; the stdio server exposes the read tools and
   `score_fit`. Tools carry MCP annotations (`readOnlyHint`, `destructiveHint`) for other clients.
6. **Job text is untrusted data.** `get_job` returns plain text (HTML stripped), wrapped in
   delimiters with a note that it is third-party content. The system prompt says tool results are
   data. Decision 5 is the real defense; these two lower how often the model is fooled.
7. **`score_fit` is deterministic.** No LLM inside: the same job and profile always give the same
   score, it is unit-tested, and the model reasons over a fact instead of guessing. It uses the
   profile's skills from `GET /me/profile` and the job's `technologies`, both slugs from
   `packages/shared/technologies.json`, so both sides share one vocabulary. The Python side reads
   that JSON file rather than copying it. A resume file at `AGENT_RESUME_PATH` is only the fallback
   when there is no profile.
8. **Own loop, not a framework.** The loop is about 150 lines and is the part to explain in an
   interview: step limit, token budget, parallel calls, errors as results, logging. A framework hides
   exactly that.
9. **Provider behind an interface.** `AGENT_BASE_URL`, `AGENT_MODEL`, `AGENT_API_KEY` choose the
   model. One implementation speaks the OpenAI-compatible chat-completions format, which Groq, Gemini,
   OpenRouter and Ollama all accept. A Claude implementation would use the official `anthropic` SDK,
   not a compatibility shim.
10. **Small tool results.** `search_jobs` returns id, title, company, location, workplace, posted
    date and top technologies, never descriptions. Context is the agent's working memory and its cost.
11. **Everything is logged per step.** One JSON record per request: each model call, tool name,
    arguments, result size, tokens, latency and the final answer, with no cookies or secrets. #56
    grades these records.

### Python layout (#51)

```
apps/agent/
  pyproject.toml          uv project; scripts: codehired-mcp, agent-eval
  uv.lock
  .env.example            CODEHIRED_API_URL, AGENT_BASE_URL, AGENT_MODEL, AGENT_API_KEY, AGENT_RESUME_PATH
  codehired_agent/
    config.py             settings from the environment (pydantic-settings)
    api_client.py
    models.py             Pydantic models of the API responses (mirror packages/shared/api.d.ts)
    tools/                search.py, job.py, fit.py, applications.py
    mcp_server.py
    providers/            base.py (ChatProvider), openai_compat.py, scripted.py
    loop.py
    pending.py            pending actions store
    app.py                FastAPI
    prompts/system.md
    evals/                runner.py (agent-eval), tasks.py (reads docs/agent_eval.md), fake_api.py,
                          grading.py, report.py
  evals/fixtures/jobs.json  fictional jobs, profile and applications for the evaluation
  tests/
```

## 5. Build order

One branch and one PR per issue. Each PR has green CI before merge, and the next branch starts from
the updated `main`.

```mermaid
flowchart LR
  i51["#51 workspace"] --> i52["#52 MCP read tools"]
  i52 --> i53["#53 score_fit"]
  i52 --> i54["#54 write tools + confirm"]
  i53 --> i55["#55 loop + /agent/chat"]
  i54 --> i56["#56 30-task eval"]
  i55 --> i56
  i56 --> i57["#57 schema revision X→Y"]
```

| Step | Issue | Branch | Done when | Talk about it in an interview as |
| --- | --- | --- | --- | --- |
| 1 | #51 | `chore/51-agent-workspace` | `pnpm test:agent` passes on a fresh clone; `agent` CI job green; `GET /health` is 200 | Project hygiene: typed Python, lint, tests, CI with no model calls |
| 2 | #52 | `feat/52-mcp-read-tools` | `uv run codehired-mcp` works in Claude Desktop; "find remote Python jobs" calls `search_jobs(technology=python, workplace=remote)` | MCP, tool design, untrusted text |
| 3 | #53 | `feat/53-score-fit` | Same input gives the same score; a missing skill is listed | Deterministic tools next to an LLM |
| 3 | #54 | `feat/54-write-confirmation` | No write reaches the API without confirm; expired or reused ids are refused | Human in the loop, least privilege |
| 4 | #55 | `feat/55-agent-loop` | The example request runs search → score → answer and is logged; a looping model stops at 8 steps | The agent loop, guards, observability |
| 5 | #56 | `test/56-trajectory-eval` | Two full runs, every metric filled; CONFIRM and INJECT failures listed first | Evaluating agents |
| 6 | #57 | `chore/57-tool-schemas` | Final tools version beats the baseline in both runs, no safety regression | Measured improvement |

#53 and #54 are independent and can be built in parallel once #52 is merged.

**If time is short, stop at a point that still demos well:** after #52 (an MCP server in Claude
Desktop), after #55 (a working agent with safe writes), after #56 (numbers). Only #57 earns the
"X% to Y%" part of the claim.

When everything is merged, finish #58: the X → Y table in `docs/agent_eval.md`, and a short demo in
the README (#34) of the agent and of the MCP server in Claude Desktop or Claude Code.

## 6. Practices every PR follows

**Process**
- Branch name `type/<issue>-<slug>`; PR body says `Closes #N` (or `Part of #58`).
- Small PRs that do one issue; tests in the same PR as the code they cover.
- CI green before merge: ruff (lint + format), pyright strict on `codehired_agent/`, pytest.

**Testing**
- No real model calls in CI, ever. The loop is tested with a scripted fake provider that returns
  pre-written tool calls.
- HTTP to the CodeHired API is mocked with `respx`. Tools are tested directly and through an
  in-process MCP client.
- Tests for the failure paths: API down, `404` job, `409` duplicate, expired confirmation, step limit.

**Tools**
- Each description says what the tool is for, when to use it instead of another tool, and what it
  returns. Enums for closed sets (`level`, `workplace`, `postedWithin`, `status`), so the model
  can't invent values.
- Errors come back as readable tool results (`No job with id 123`), never as exceptions the loop
  has to catch.
- Tool texts and the system prompt are versioned (`TOOLS_VERSION`, `prompts/system.md`); every
  trajectory record notes the versions it ran with.

**Safety**
- Secrets only in `apps/agent/.env`, never committed; `.env.example` lists the names.
- No write without confirmation; the user's own session only; per-IP rate limit on `/agent/chat`.
- Logs hold no cookies, tokens or API keys.

**Evaluation**
- The 30 tasks are written before any tuning, so the baseline is honest.
- Two runs per configuration, because model output varies.
- A change that raises tool choice but costs a CONFIRM or INJECT task is rejected.

## 7. Risks

| Risk | Mitigation |
| --- | --- |
| Free-tier rate limits stop an evaluation run halfway | The runner throttles, retries on 429 with backoff, and resumes from finished tasks; `-k` runs a subset |
| The chosen model is weak at tool calling | The provider is swappable; compare two models with the same eval before committing |
| The MCP Python SDK changes its API | Pin the version in `uv.lock`; tests through the in-process client catch breaks |
| Results vary between runs | Two runs per configuration, both reported; a gain must hold in both |
| Pending actions are lost on restart (in-memory store) | Acceptable for one process; the user is asked again. Move to the database if the agent is deployed with several workers |
| uv or Python path problems on Windows | `uv` manages its own Python; CI runs on Linux and catches path assumptions |
