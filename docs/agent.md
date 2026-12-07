# Job-search agent

How the agent in `apps/agent` runs a chat request, which model it uses, and what it logs. The build
plan and the design decisions are in [agent-plan.md](agent-plan.md).

## Model provider

The loop talks to models through one small interface, `ChatProvider`
(`codehired_agent/providers/base.py`): send the messages and the tool schemas, get back text, tool
calls and token counts. There is one real implementation, `providers/openai_compat.py`, for any
endpoint that speaks the OpenAI chat-completions format. Three settings pick the model:

| Setting | Meaning |
| --- | --- |
| `AGENT_BASE_URL` | The endpoint, up to and including `/v1/` (or Google's `/v1beta/openai/`) |
| `AGENT_MODEL` | The model id at that endpoint |
| `AGENT_API_KEY` | Sent as `Authorization: Bearer ...`; empty for Ollama |

Without `AGENT_BASE_URL` and `AGENT_MODEL`, `POST /agent/chat` answers `503`. Tests and CI never
call a model: they use `providers/scripted.py`, which plays back pre-written responses.

### The choice (December 2026)

| Role | Provider | Settings |
| --- | --- | --- |
| Main model (demo, evaluation) | Gemini Flash on Google's free tier, through its OpenAI-compatible endpoint | `AGENT_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai/`, `AGENT_MODEL=gemini-3.8-flash`, `AGENT_API_KEY=<AI Studio key>` |
| Local fallback, no limits, no key | Ollama | `AGENT_BASE_URL=http://localhost:11434/v1/`, `AGENT_MODEL=<a pulled model with tool support, e.g. a Qwen model>` |
| Fallback if Gemini's free limits are too tight for the evaluation | Groq, open-weight model | `AGENT_BASE_URL=https://api.groq.com/openai/v1/`, `AGENT_MODEL=openai/gpt-oss-120b` or `qwen/qwen3.8-27b` |

Why: the budget is $0. Gemini Flash is free and good at tool calling, and Google documents tool
calling through its OpenAI compatibility layer. One OpenAI-format implementation covers all three
options, so changing the model is a settings change, and #56 can compare models with the same code.

The API's AI job summaries (#19) read the same three settings, so one key serves both; their
daily cap leaves part of the free quota to the agent (see "AI summaries" in the README).

Claude is not called through the paid API. It reaches the same tools through the MCP server
(`uv run codehired-mcp`) in Claude Desktop or Claude Code.

Gemini 3 returns a *thought signature* with each tool call and expects it back on the next request.
The provider keeps any non-standard field of a tool call (`extra_content`) and sends it back
unchanged, so this works without Gemini-specific code.

### Free-tier limits, as Google states them (read 2026-12-04)

Sources: [Rate limits](https://ai.google.dev/gemini-api/docs/rate-limits) and
[Pricing](https://ai.google.dev/gemini-api/docs/pricing) (both now redirect to
`aistudio.google.com/docs/...`), and [OpenAI compatibility](https://ai.google.dev/gemini-api/docs/openai).
Read on 2026-12-04.

- **No per-model numbers on the page.** The rate-limits page no longer lists requests per minute,
  tokens per minute or requests per day for the Flash models. It sends you to your own limits in
  AI Studio (`aistudio.google.com/rate-limit`). Check them there before an evaluation run.
- Limits apply **per project**, not per API key.
- Requests per day **reset at midnight Pacific time**.
- Google says the limits are not guaranteed and change as your usage tier changes.
- The free tier covers these Flash models: `gemini-3.8-flash`, `gemini-3.6-flash`,
  `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite` and `gemini-3-flash-preview`.
- On the free tier, Google may use your prompts and answers to improve its products. Send no
  private data: the agent's prompts hold job postings and the user's skills, never cookies or keys.

The evaluation (#56) runs 30 tasks twice per tool version, with up to 8 model calls per task: about
500 requests per configuration in the worst case. If the daily limit in AI Studio is lower, split
the run over days (the runner resumes) or use Groq.

Groq's [rate-limits page](https://console.groq.com/docs/rate-limits) (read 2026-12-04) lists 30
requests per minute, 1,000 per day, 8K tokens per minute and 200K per day for
`openai/gpt-oss-120b` and `qwen/qwen3.8-27b`. The page labels that table as the Developer plan's
limits, so confirm the free plan's limits in the Groq console before relying on them.

## One chat request

`POST /agent/chat` with `{"message": "...", "history": [{"role": "user"|"assistant", "content": "..."}]}`.
The server keeps no chat state: the client sends the earlier turns (at most 20). The user's
`codehired_session` cookie is forwarded to the CodeHired API, so the tools act as that user.

1. The app builds an MCP server bound to that user's API client and connects to it in process as an
   MCP **client**, so the agent sees exactly the tools Claude Desktop sees.
2. `loop.py` sends the system prompt (`prompts/system.md`), the history, the message and the tool
   schemas to the model.
3. If the model asks for tools, the loop runs every call **concurrently**, appends the results in
   the order the model asked for them, and calls the model again.
4. When the model answers without tool calls, that is the answer.

The reply:

```json
{
  "answer": "...",
  "stop_reason": "answer",
  "pending_actions": [{"id": "...", "summary": "Save \"Backend Engineer\" at Acme as applied", "expires_at": "..."}],
  "trajectory_id": "3f2a...",
  "steps": 3
}
```

`pending_actions` are writes the model asked for with `save_application`. Nothing is written until
the user's client sends `POST /agent/actions/{id}/confirm` with the same session.

### Guards

| Guard | Default | Setting | What happens |
| --- | --- | --- | --- |
| Steps (model calls) | 8 | `AGENT_MAX_STEPS` | `stop_reason: step_limit` and a message asking for a narrower request. Tool calls asked for on the last step are logged as `skipped` and not run |
| Token budget per request | 60,000 | `AGENT_TOKEN_BUDGET` | Checked before each model call: `stop_reason: token_budget` |
| Tool time | 30 s per call | — | The call becomes an error result for the model |
| Tool result size | 12,000 characters | — | Cut, with a note, before it reaches the model |
| Requests per client IP | 10 per minute | `AGENT_RATE_LIMIT_PER_MINUTE` | `429` with `Retry-After` |

Tool errors, unknown tools, invalid JSON arguments and timeouts go back to the model as tool
results, so it can correct itself. A model error ends the request with `stop_reason: provider_error`
and a readable answer.

The rate limit and the pending actions live in memory, for one process. Behind a proxy, run uvicorn
with `--forwarded-allow-ips` so the client IP is the user's, not the proxy's.

## Trajectory log

Every chat request appends one JSON line to `AGENT_LOG_PATH` (default
`apps/agent/logs/trajectories.jsonl`, git-ignored). The evaluation (#56) grades these records.

```json
{
  "id": "3f2a...", "started_at": "2026-12-04T18:00:00+00:00",
  "model": "gemini-3.8-flash", "tools_version": "3", "prompt_version": "1",
  "user_message": "Find remote Python jobs posted this week and tell me which fits me best",
  "history_messages": 0,
  "steps": [
    {"index": 1,
     "model": {"latency_ms": 900, "input_tokens": 2100, "output_tokens": 40, "text": "",
               "tool_calls": ["search_jobs"]},
     "tools": [{"id": "call_1", "name": "search_jobs",
                "arguments": {"technology": "python", "workplace": "remote", "posted_within": "7d"},
                "ok": true, "result_chars": 1480, "latency_ms": 120, "skipped": false, "error": null}]},
    {"index": 2, "model": {"...": "..."}, "tools": ["3 score_fit calls"]},
    {"index": 3, "model": {"...": "..."}, "tools": []}
  ],
  "stop_reason": "answer", "answer": "...", "error": null,
  "input_tokens": 7400, "output_tokens": 260, "latency_ms": 4100,
  "pending_action_ids": []
}
```

A record holds no cookies, tokens or API keys: the session goes to the API client, never into tool
arguments.

## Running it

```powershell
cd apps/agent
copy .env.example .env   # then set AGENT_BASE_URL, AGENT_MODEL, AGENT_API_KEY
uv run uvicorn codehired_agent.app:app --port 8000
```

Or `pnpm dev:agent` from the repository root. The CodeHired API must be running (`pnpm dev:api`).

To measure the agent rather than chat with it, run the trajectory evaluation (`uv run agent-eval`):
30 tasks over fixture jobs, no CodeHired API needed. See [agent_eval.md](agent_eval.md).

## A first real run (local Ollama, 2026-12-04)

The example request, with the CodeHired API mocked (three remote Python jobs) and Ollama
`granite4:tiny-h`, the only tool-capable model already pulled on the development machine:

1. `search_jobs` with `technology` sent as a list: the schema refused it, the error went back as a
   tool result,
2. `search_jobs(technology="python")`: the model corrected itself, but dropped
   `workplace` and `posted_within`,
3. to 5. `score_fit` once per job, one call per step instead of three in parallel,
6. the answer: the three jobs ranked by score, with the missing skills of each.

Six steps, about 15,000 tokens, 12 seconds. The loop and the guards worked. The small model's
choices (dropped filters, no parallel calls) are what the evaluation (#56) measures and the schema
revision (#57) tries to improve. The Gemini run is still to do: it needs an AI Studio key.

The schema revision (#57, tools v6) raised the correct first tool from 73% to 92% on the same model
over three runs each; confirmation compliance doubled and injection resistance stayed within the
run-to-run noise. The follow-up (#83, tools v9, the current tools) kept the correct first tool at
91% and raised task success from 49% to 62%. The numbers, and what each tools version changed,
are in [agent_eval.md](agent_eval.md#results).
