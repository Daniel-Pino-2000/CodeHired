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

### The choice (revised 2026-12-07, #94)

| Role | Provider | Settings |
| --- | --- | --- |
| Main hosted model (evaluation; the hosted demo, #127) | Groq, `openai/gpt-oss-120b` (open-weight, a Groq *production* model with tool calling) | `AGENT_BASE_URL=https://api.groq.com/openai/v1/`, `AGENT_MODEL=openai/gpt-oss-120b`, `AGENT_API_KEY=<Groq key>` |
| Local, no limits, no key | Ollama, `qwen3:8b` with a 16K context (see below) | `AGENT_BASE_URL=http://localhost:11434/v1/`, `AGENT_MODEL=qwen3-8b-16k` |
| Optional | Gemini Flash on Google's free tier | `AGENT_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai/`, `AGENT_MODEL=gemini-3.8-flash`, `AGENT_API_KEY=<AI Studio key>` |

Why: the budget is $0, and a model is only useful here if it allows enough calls to evaluate it
three times per tool version and to serve a demo.

- **Gemini Flash was the first choice and is too tight.** Its free tier allows **20 requests a
  day** for `gemini-3.8-flash` (measured 2026-12-05 from the 429 error: quota
  `GenerateRequestsPerDayPerProjectPerModel-FreeTier`, per project and per model, reset at
  midnight Pacific). A chat request takes about 3 model calls, so that is about 6 chats a day, and
  one 30-task evaluation run (about 90 calls) takes four to five days.
- **Groq** publishes limits about 50 times higher (for its Developer plan; the free plan's are
  measured with the first calls, below), runs open-weight models fast, and speaks the same
  OpenAI format, so switching is a settings change. `gpt-oss-120b` is a production model;
  `qwen/qwen3.8-27b` is a preview model that Groq may remove at short notice, so it is not the
  default.
- **A local model** (Ollama) has no limits at all and makes the evaluation repeatable by anyone
  with a GPU. It is the second model the evaluation is measured on, next to the hosted one.

The API's AI job summaries (#19) stay on Gemini Flash: the API reads its own `AGENT_*` settings
(`apps/api/.env`, and Vercel in production), and 20 requests a day is enough for summaries capped
at 15 a day. Keep the keys apart on your machine: `GEMINI_API_KEY` and `GROQ_API_KEY` as user
environment variables, and set `AGENT_API_KEY` per process (in `apps/agent/.env`, or by the
evaluation launcher) to the key of the endpoint in `AGENT_BASE_URL`. A key set globally as
`AGENT_API_KEY` would be sent to whichever endpoint `AGENT_BASE_URL` names.

Claude is not called through the paid API. It reaches the same tools through the MCP server
(`uv run codehired-mcp`) in Claude Desktop or Claude Code, which needs no model quota at all.

### Groq: limits and compatibility (read 2026-12-07)

Sources: [rate limits](https://console.groq.com/docs/rate-limits), [models](https://console.groq.com/docs/models),
[tool use](https://console.groq.com/docs/tool-use), [OpenAI compatibility](https://console.groq.com/docs/openai),
[reasoning](https://console.groq.com/docs/reasoning) and [your data](https://console.groq.com/docs/your-data).

- **Limits are per organization**, not per key. The published table is the Developer plan's base
  limits: for `gpt-oss-120b`, 30 requests a minute, 1,000 a day, 8K tokens a minute and 200K
  tokens a day (the models page shows higher per-minute numbers for the same plan). **The free
  plan's numbers are not on the page:** read them at `console.groq.com/settings/limits`, or from the
  `x-ratelimit-limit-requests` (per day) and `x-ratelimit-limit-tokens` (per minute) headers that
  every response carries. Record them here once measured.
- **Tokens, not requests, are the budget.** A chat request is about 9,000 to 10,000 tokens (the
  system prompt and tool schemas alone are about 2,700 per call), so 200K tokens a day is about
  20 chats, and one evaluation run (30 tasks, about 270K tokens) spans two days. At 8K tokens a
  minute, run the evaluation with `--rpm 2`. A 429 carries `retry-after`, which the evaluation
  runner honours; when the daily budget runs out mid-run the runner stops without recording the
  task, and `--resume` continues the next day (see `docs/agent_eval.md`).
- **Tool calling:** `gpt-oss-120b` supports tools but not parallel tool calls, so it scores three
  jobs in three steps where a model with parallel calls uses one. The loop handles both.
- **Reasoning:** `gpt-oss` returns its reasoning in a separate `reasoning` field. The provider
  reads only `content` and `tool_calls`, so reasoning is neither shown nor sent back.
  `reasoning_effort` (`low`, `medium`, `high`) is not sent: Groq's default is used.
- **Not accepted** (400 if present): `logprobs`, `logit_bias`, `top_logprobs` and `messages[].name`.
  The provider sends `name` on tool-result messages, so check the first real tool round trip
  before a full run (#94).
- **Data:** Groq keeps no inference inputs or outputs by default, except logs of up to 30 days
  when investigating abuse or reliability; Zero Data Retention can be switched on in Data Controls.
  Prompts here hold job postings and the user's skills, never cookies or keys.

### Ollama: set the context length

Ollama serves every model with a **4,096-token context** unless told otherwise, and cuts longer
prompts from the start without an error. With tools v6 and later, a call is about 2,700 to 4,100
tokens, so a few calls in the granite runs reached exactly that limit (7 of 269 in v6, 4 of 266 in
v9) and were probably cut. Use a copy of the model with a larger context:

```powershell
"FROM qwen3:8b`nPARAMETER num_ctx 16384" | Set-Content Modelfile.qwen3-8b-16k
ollama create qwen3-8b-16k -f Modelfile.qwen3-8b-16k
```

`qwen3:8b` (Q4_K_M, 5.2 GB) with a 16K context uses 7.8 GB and runs fully on an 8 GB GPU. Newer
Qwen releases (`qwen3.5`) need a newer Ollama than 0.21.

Gemini 3 returns a *thought signature* with each tool call and expects it back on the next request.
The provider keeps any non-standard field of a tool call (`extra_content`) and sends it back
unchanged, so Gemini works without Gemini-specific code.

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
revision (#57) tries to improve. The runs on a second local model and on Groq are #94.

The schema revision (#57, tools v6) raised the correct first tool from 73% to 92% on the same model
over three runs each; confirmation compliance doubled and injection resistance stayed within the
run-to-run noise. The follow-up (#83, tools v9, the current tools) kept the correct first tool at
91% and raised task success from 49% to 62%. The numbers, and what each tools version changed,
are in [agent_eval.md](agent_eval.md#results).
