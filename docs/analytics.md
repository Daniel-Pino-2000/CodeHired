# The US tech job market, from CodeHired's postings

A job-market analysis of the 21,653 US tech postings CodeHired listed on 2026-12-22, collected from
12 sources. It answers five business questions with statistics, then turns the answers into
recommendations for job seekers and for CodeHired itself.

- **Notebook:** [`analytics/analysis.ipynb`](../analytics/analysis.ipynb), with every chart, table
  and test behind the numbers below. It shows aggregates only.
- **Dashboard:** a Power BI report on a star schema, [`analytics/powerbi/`](../analytics/powerbi/README.md).
- **Code:** [`analytics/`](../analytics/README.md): export, cleaning and statistics, with tests in CI.

## Summary

| Question | Answer |
|---|---|
| Which technologies are in demand? | **Python**, named in **50%** of postings with a full description; then AWS (27%), Kubernetes (23%), Go (22%). **LLMs** are already in **20%**. No share moved beyond noise week over week. |
| What does a tech job pay? | Median **$158k** mid, **$185k** senior, **$238k** staff (42% of postings state pay). |
| Does remote pay less? | Only against the four highest-paying states. Overall, remote pays **$14k less** at senior level, but outside CA, NY, WA and MA it pays **$23k more**, at every level. |
| How many roles are entry level? | **3.4%** (737 intern and junior postings). They ask for languages (JavaScript 2.4x, C++ 2.1x the market rate) more than cloud. |
| How long do postings stay up? | A median of **52 days** on company career boards; under 10 days on remote boards, which drop postings from their feed. |
| How clean is the data? | Only **0.9%** of listings duplicate another source; **8.5%** are one source repeating an opening. Salary is the main gap: none from SmartRecruiters or Workable. |

## Data and method

**The data.** CodeHired collects US tech postings every 6 hours from company career boards
(Greenhouse, Lever, Ashby, SmartRecruiters, Workable), remote job boards (Remote OK, Himalayas,
Jobicy), aggregators (Adzuna, JSearch, Jooble) and USAJOBS ([sources and terms](data-sources.md)).
The same opening found on two sources is merged into one canonical job.

**The export** ([`export.py`](../analytics/export.py)) reads the production database with a
read-only token, and refuses any token whose claims are not read-only. It keeps canonical jobs in
the US (`duplicate_of IS NULL`, `country = 'US'`, plus remote jobs open to the US that name no
country), drops test rows and descriptions, and reads no user table. Duplicates are exported only as
counts per pair of sources. Raw postings stay out of the repository: only the aggregates in the
notebook and this page are published, as some sources (Himalayas) forbid passing their jobs on.

**Cleaning** ([`clean.py`](../analytics/clean.py), unit-tested):

- The salary midpoint is the mean of the range, or the one bound a posting states. 8 ranges under
  $15k or over $1M a year were excluded.
- Technologies come from the tags ingestion already computes from the title and description, with
  labels from the shared dictionary ([`technologies.json`](../packages/shared/technologies.json)).
- Dates are parsed to UTC.

**Statistics** ([`stats.py`](../analytics/stats.py), unit-tested):

- Salaries are skewed, so every summary is a median with its interquartile range, never a mean.
- Differences in median salary get a 5,000-resample bootstrap 95% confidence interval. The remote
  vs. onsite comparison adds a Mann-Whitney U test with its effect size (rank-biserial correlation).
- Week-over-week changes in a technology's share use a two-proportion test.
- Holm-adjusted p-values correct for every level or technology tested at once.
- Time open is a Kaplan-Meier median that counts open postings as censored. Postings already listed
  when closures started being recorded count from their age that day (delayed entry), so old
  evergreen postings do not inflate it.

**Three checks shaped the analysis:**

1. **History.** The database is a snapshot, not a history. Ingestion deletes a posting 60 days after
   it closes, but nothing closed before 2026-12-07, so nothing has been pruned yet. 75% of the
   postings were posted in the last 30 days. Some company boards keep evergreen postings open for
   years (the oldest `posted_at` is from 2014).
2. **When every source was live.** The aggregators began on 2026-12-05, and Adzuna lists only the
   last two days' postings, so weekly comparisons use only complete weeks from 2026-12-07: two
   weeks.
3. **Uneven descriptions.** Adzuna and Jooble send a snippet and USAJOBS rarely names a stack, so
   only 18% to 28% of their postings get a technology tag, against 80% to 98% elsewhere. Technology
   questions use the 9 sources where at least half of postings are tagged (9,129 postings).
   Mixing the others in made every technology look like it fell week over week, because their share
   of postings grew.

## Findings

### 1. Python leads technology demand, and LLMs are already mainstream

![Technologies named in the most postings](analytics/technology-demand.png)

Half the postings with a full description name **Python** (50%), far ahead of AWS (27%), Kubernetes
(23%) and Go (22%). **LLMs** appear in one posting in five (20%), more often than TypeScript (17%) or
Java (16%).

Between the weeks of Dec 7 and Dec 14, no technology's share changed beyond noise. Python rose 4.9
points (p = 0.014), but that does not survive the correction for testing 31 technologies, and two
weeks are too few to call a trend.

### 2. Pay rises steeply with level, and staff is the top band

![Salary by level](analytics/salary-by-level.png)

| Level | Median | IQR | Postings with pay |
|---|---|---|---|
| Intern | $71k | $55k to $107k | 53 |
| Junior | $103k | $84k to $130k | 131 |
| Mid | $158k | $126k to $204k | 3,476 |
| Senior | $185k | $140k to $216k | 2,646 |
| Staff | $238k | $198k to $286k | 1,729 |
| Lead | $208k | $160k to $270k | 1,035 |

By state, California has the highest median ($235k), then New York ($220k), Washington ($193k) and
Massachusetts ($185k). Florida ($121k) and Indiana ($117k) are among the lowest with at least 50
salaries.

### 3. "Remote pays less" is a location effect

![Remote minus onsite median salary](analytics/remote-vs-onsite.png)

Within the same level, remote postings pay less than onsite ones at mid (-$12k), senior (-$14k, 95% CI
-$18k to -$10k) and staff (-$23k). All three are Holm-significant, but the effects are small
(rank-biserial -0.12 to -0.21). At junior and lead levels the interval includes zero.

Onsite postings cluster in the highest-paying states (a quarter are in California), while a remote
posting carries no metro premium. Set aside the non-remote postings in CA, NY, WA and MA, and remote
pays **more** at every level:

| Level | Remote | Onsite (outside CA, NY, WA, MA) | Difference | Effect |
|---|---|---|---|---|
| Junior | 54 | 42 | +$17k | 0.30 |
| Mid | 695 | 1,187 | +$8k | 0.16 |
| Senior | 728 | 680 | +$23k | 0.23 |
| Staff | 526 | 254 | +$41k | 0.38 |
| Lead | 255 | 233 | +$39k | 0.26 |

So the comparison that matters to a candidate is remote against their own local market, not
against the national onsite median.

### 4. Entry-level roles are 3.4% of the market, and they ask for languages

737 postings (1.6% intern, 1.8% junior) are entry level. They are slightly more common onsite (3.7%)
than remote (2.4%). Among the ten states with the most of them, the share runs from 2.4% in
Washington to 5.3% in Illinois.

Compared with all postings, entry-level postings name programming languages more often:

- JavaScript 2.4x, C++ 2.1x, Java 2.0x, Spark 2.1x.
- Python appears in 73% of them.

They name cloud and infrastructure less often: AWS 0.56x, Go 0.64x, LLMs 0.74x.

### 5. Company boards keep a posting up for about seven weeks

![Median days listed, by source](analytics/time-open-by-source.png)

On company career boards, where a posting stays until the company takes it down, half the postings
come down within **52 days** (Kaplan-Meier): Ashby 78, Lever 59, Greenhouse 58, SmartRecruiters 32.
Mid, senior and staff roles are close (52 to 58 days); lead roles come down sooner (38).

Remote boards turn over within days (Himalayas 4, Remote OK 6, Jobicy 8). But a posting there
"closes" when it drops out of the board's recent feed, which says nothing about the role. The
aggregators close postings only for their age, so they are left out.

### 6. Sources barely overlap, and Adzuna brings the volume

![Unique postings by source](analytics/unique-postings-by-source.png)

- **Duplicates.** Of 23,888 listings, 9.4% are duplicates, but only **0.9%** are a posting another
  source also has. The rest (8.5%) are Adzuna listing one opening once per city.
- **Unique postings.** Adzuna supplies 47% of unique postings, Greenhouse 21%, Himalayas 8%.
- **Salary coverage.** It depends mostly on the source:

![Share of postings with a salary, by source](analytics/salary-coverage-by-source.png)

USAJOBS publishes pay on every posting and Ashby on 76%; SmartRecruiters and Workable on none, and
Adzuna on 22%. By state, coverage follows pay-transparency laws: California 58% and Colorado 57%,
against Texas 15%, New Jersey 11% and New Hampshire 2%.

### 7. Little else is missing

Every posting has a posting date. Location is missing for 10% of Adzuna postings and under 7% for
every other source.

## Limitations

- **ATS-heavy sources.** Company boards are the companies in
  [`companies.json`](../apps/api/src/ingest/companies.json), mostly venture-backed tech firms, which
  pull salaries up. Aggregators balance this, but their snippets carry few technology tags.
- **Salary coverage.** 42% of postings state a usable yearly salary. Coverage is uneven by state
  (pay-transparency laws) and source, so medians describe postings that publish pay. Hourly and
  monthly pay is not stored.
- **US tech only.** Ingestion keeps US tech roles (engineers, data, ML, QA, security, infrastructure
  and tech analysts), so none of this describes other roles.
- **A short window.** All 12 sources have been collected together for 2 complete weeks
  (Dec 7 to Dec 20, 2026), and closures have been recorded for 14 days. Trends need more weeks, and
  time-open medians will shift as more closures come in.
- **Remote boards and aggregators** do not tell us when a role was filled, so time open comes from
  company boards only.

## Recommendations

**For job seekers:**

1. **Lead with Python, then a cloud.** Python is in half of all postings. AWS, Kubernetes and Go
   follow, and LLM experience is already asked for in one posting in five.
2. **Judge a remote offer against your local market.** Remote pays more than onsite everywhere
   except the Bay Area, New York, Seattle and Boston.
3. **Starting out? Sharpen a language.** Entry-level postings are rare (3.4%), and they ask for
   JavaScript, C++ and Java far more than for cloud tools. Illinois, Ohio and New York have a higher
   share of them than Washington or Virginia.
4. **Move fast on remote boards.** Postings leave their feeds within about a week. Company-board
   postings stay up for about seven weeks.
5. **Use transparent states as a benchmark.** In Texas, New Jersey or Florida, few postings state
   pay; use the ranges of comparable California, Colorado or New York postings.

**For CodeHired:**

1. **Fetch full descriptions for Adzuna and Jooble.** Their postings are 54% of the catalog, but
   fewer than 3 in 10 get a technology tag, so skill filters and matching miss most of them.
2. **Collapse Adzuna's per-city copies at ingestion.** They are 90% of all duplicates (2,022
   listings).
3. **Keep every source.** Cross-source overlap is under 1%, so each source adds jobs no other source
   has.
4. **Read salaries from descriptions** where a source has no pay field (SmartRecruiters, Workable,
   most of JSearch). That would raise the 42% coverage behind every salary figure here.
5. **Keep a history for analysis.** Record when a posting was first seen, and keep a weekly snapshot
   of counts rather than relying on the 60-day retention of closed postings. Trends and time to fill
   need more than two weeks.

## Reproduce

```
cd analytics
uv run python export.py        # needs a read-only token in analytics/.env (see analytics/README.md)
uv run jupyter nbconvert --to notebook --execute --inplace analysis.ipynb
uv run python build_tables.py  # CSVs for the Power BI report
```
