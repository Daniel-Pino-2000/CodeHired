# Analytics: the job market in CodeHired's postings

A pandas and statistics analysis of CodeHired's US tech postings (#288), with a Power BI report on
a star schema. **Findings: [docs/analytics.md](../docs/analytics.md).**

| File | What it does |
|---|---|
| `export.py` | Reads the database **read-only** and writes the canonical US postings to `data/jobs.parquet`, plus duplicate counts per source. No descriptions, no user tables. |
| `clean.py` | Salary midpoint and plausibility, technology tags with labels, UTC dates, derived flags. |
| `stats.py` | Medians and IQR, bootstrap intervals, Mann-Whitney U with effect size, Holm correction, two-proportion test, Kaplan-Meier with delayed entry. |
| `questions.py` | The five business questions, each as functions that return aggregate tables. |
| `analysis.ipynb` | The analysis: one section per question, each with a chart, a number and a takeaway. |
| `charts.py` | One chart style for the notebook (colorblind-safe palette, values on the bars). |
| `build_tables.py` | The Power BI star schema as CSVs in `powerbi/data/`. |
| `build_pbip.py` | The Power BI project (`powerbi/CodeHiredJobs.pbip`) as text: TMDL model and PBIR report. See [powerbi/README.md](powerbi/README.md). |

`data/`, `powerbi/data/` and `.env` are gitignored. Job-level rows never enter the repository: some
sources forbid passing their jobs on (Himalayas, [docs/data-sources.md](../docs/data-sources.md)),
so only aggregates are published.

## Run it

Python 3.12 and [uv](https://docs.astral.sh/uv/). From this folder:

1. **A read-only token.** In the Turso dashboard, open the database, then **Create Token**: set
   **Read Only** and an expiry. (CLI: `turso db tokens create <database> --read-only`.) Put it in
   `analytics/.env`:

   ```
   ANALYTICS_DATABASE_URL=libsql://<database>-<org>.turso.io
   ANALYTICS_DATABASE_AUTH_TOKEN=<read-only token>
   ```

   `export.py` refuses a token whose claims are not read-only, so the app's own token
   (`DATABASE_AUTH_TOKEN`) cannot be used by mistake. A local file works too:
   `uv run python export.py --db ../apps/api/codehired.db`.

2. **Export, analyze, build the tables:**

   ```
   uv run python export.py
   uv run jupyter nbconvert --to notebook --execute --inplace analysis.ipynb
   uv run python build_tables.py
   ```

   Or open the notebook with `uv run jupyter lab`. It reads `data/`, or the folder in
   `ANALYTICS_DATA_DIR`.

## Checks

```
uv run ruff check . && uv run ruff format --check .
uv run pyright
uv run pytest
```

The tests need no network or database. They build a fictional jobs database
(`tests/synthetic.py`), export it, and test the cleaning rules, the statistics, every question, the
star schema, and the whole notebook top to bottom. CI runs them in the `Analytics` job.
