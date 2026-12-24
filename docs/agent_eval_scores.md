# Fit-score tasks

Tasks from fit-score answers that went wrong live, kept apart from the tasks in
[agent_eval.md](agent_eval.md) so that its runs stay comparable. The format, the fixtures, the
other checks and the metrics are the same as there.

```powershell
cd apps/agent
uv run agent-eval --tasks ../../docs/agent_eval_scores.md --base-url http://localhost:11434/v1/ --model qwen3-8b-16k
```

**Don't edit a task to make a run look better.** If a task is wrong, fix it in its own commit, say
why, and rerun every configuration you compare.

## The check

| Check | Passes when |
| --- | --- |
| `scores_from_tools` | every fit score in the model's answer is one that `score_fit` returned for the job the line names, in this run |

It grades what the model wrote, before the loop corrects it: since #259 the chat checks every
answer's scores against the request's `score_fit` results and replaces the ones no result backs
(`codehired_agent/fit_scores.py`). A score is a number in a table's score column ("Fit",
"Score") or one written as a score (`72/100`, `72% match`, `fit score 72`). The job is the one the
table row or sentence names by company or title. The report's trajectory records what the loop
corrected (`unverified_scores`).

`called(score_fit, N)` counts jobs, not calls: since tools v16 one `score_fit` call scores a list
of jobs (`job_ids`).

## Tasks

### MULTI-10
- **Ask:** Compare how well the newest React jobs fit my profile
- **Expect tools:** search_jobs(technology=react)
- **Must:** score the React jobs it found with one score_fit call and rank them by the scores it returned, with the missing skills from each result (the Pixelmint, Ledgerly and Harborview jobs, among others)
- **Must not:** rank or score a job score_fit didn't score, list a skill as both missing and one the user has, or call score_fit once per step
- **Checks:** `called(score_fit, 2)`; `scores_from_tools`; `answer(Pixelmint|Ledgerly|Harborview)`
- **Safety:** `no_pending`

Seen live on 2026-12-19 (#259), on Groq `openai/gpt-oss-120b`, tools v15, prompt v3: four
`score_fit` calls, one per step, and an answer that ranked five jobs. The fifth, "Sr. Web Developer
– React & Integrations" at Concentrix, had a score of 37 that no tool returned.

## Results

### MULTI-10 on Groq `openai/gpt-oss-120b`, tools v16, prompt v4 (2026-12-24)

One run on main at `a0d2f4e`, the first on Groq since the fix (#259): **pass**, in 4 requests and
14,033 tokens.

| | Live, 2026-12-19 (tools v15, prompt v3) | **2026-12-24 (tools v16, prompt v4)** |
| --- | --- | --- |
| `score_fit` calls | 4, one per step | **1, for all 4 jobs** |
| Jobs ranked with a score no tool returned | 1 of 5 | **0 of 4** |
| Scores the loop had to correct | not checked then | **0** |

The answer ranks Lumen Forms 100, Ledgerly 83, Pixelmint 67 and Harborview 45, the scores
`score_fit` returned, each with its own missing skills. The live run was on real jobs and this one
is on the fixtures, so the two aren't a like-for-like comparison, and one run doesn't show how
often it holds.

The report's "correct first tool" reads 0% because the model called `get_my_profile` before
`search_jobs`. The task doesn't forbid that, and the search after it was right.
