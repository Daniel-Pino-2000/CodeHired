# Power BI report

`CodeHiredJobs.pbip` is a Power BI Project: the semantic model is TMDL
(`CodeHiredJobs.SemanticModel/definition/`) and the report is PBIR JSON
(`CodeHiredJobs.Report/definition/`). Both diff as text. `build_pbip.py` generates them; once the
report is saved from Power BI Desktop, Desktop's files are the source.

The model reads the CSVs that `build_tables.py` writes to `powerbi/data/` (gitignored). The folder
is the `DataFolder` parameter (Home > Transform data > Edit parameters).

## Star schema

```mermaid
erDiagram
  fact_jobs }o--|| dim_date : "date_key (posted)"
  fact_jobs }o--|| dim_level : level_key
  fact_jobs }o--|| dim_workplace : workplace_key
  fact_jobs }o--|| dim_state : state_key
  fact_jobs }o--|| dim_source : source_key
  job_technologies }o--|| fact_jobs : "job_key (both directions)"
  job_technologies }o--|| dim_technology : technology_key
  source_quality }o--|| dim_source : source_key
```

| Table | Grain | Columns |
|---|---|---|
| `fact_jobs` | one canonical US posting | keys; `salary_min`, `salary_max`, `salary_mid`, `salary_flag`; flags `has_salary`, `has_location`, `has_posted_at`, `is_open`; `days_open` |
| `job_technologies` | posting x technology (bridge) | `job_key`, `technology_key` |
| `dim_technology` | technology | `slug`, `label` |
| `dim_date` | day, from the oldest posting to the export | `date`, `year`, `month_name` (sorted by `month_key`), `iso_week`, `week_start`, `day_of_week` |
| `dim_level` | level | `level` (sorted by `level_order`), `is_entry_level` |
| `dim_workplace` | remote, hybrid, onsite | `workplace` |
| `dim_state` | US state, plus "Remote (no state)" | `state`, `state_name` |
| `dim_source` | source | `source_label`, `source_kind` (Company ATS, Remote board, Aggregator, Government) |
| `source_quality` | source | `listed`, `duplicates`, `outside_us_filter` |

The bridge filters `fact_jobs` in both directions, so a technology slicer filters postings. Closing
dates have an inactive relationship to `dim_date` (`closed_date_key`), for `USERELATIONSHIP`.

## Measures

| Measure | DAX |
|---|---|
| Jobs | `COUNTROWS ( fact_jobs )` |
| Jobs With Salary | `CALCULATE ( [Jobs], fact_jobs[has_salary] = 1 )` |
| Salary Coverage | `DIVIDE ( [Jobs With Salary], [Jobs] )` |
| Median Salary | `MEDIAN ( fact_jobs[salary_mid] )` |
| Salary Q1 / Q3 | `PERCENTILE.INC ( fact_jobs[salary_mid], 0.25 )` / `0.75` |
| % Remote | `DIVIDE ( CALCULATE ( [Jobs], KEEPFILTERS ( dim_workplace[workplace] = "remote" ) ), [Jobs] )` |
| Entry-Level Jobs | `CALCULATE ( [Jobs], KEEPFILTERS ( dim_level[is_entry_level] = TRUE () ) )` |
| % Entry-Level | `DIVIDE ( [Entry-Level Jobs], [Jobs] )` |
| Jobs Previous Week | jobs in the week before the latest `week_start` in context |
| Week-over-Week Change | `DIVIDE ( thisWeek - [Jobs Previous Week], [Jobs Previous Week] )` over `dim_date[week_start]` |
| Median Days Open | `MEDIAN ( fact_jobs[days_open] )` (closed postings only; the notebook's Kaplan-Meier median is the fairer number) |
| Open Jobs, Missing Salary %, Missing Location %, Missing Posted Date % | data-quality shares |
| Technology Share | `DIVIDE ( [Jobs], CALCULATE ( [Jobs], REMOVEFILTERS ( dim_technology ) ) )` |
| Listings, Duplicates, Duplicate Rate | from `source_quality` |

Every measure has a description in the model.

## Pages

A title and the same five slicers (level, workplace, state, source, date), synced across pages, top
every page.

| Page | Visuals |
|---|---|
| **Overview** | Cards: Jobs, Median Salary, % Remote, % Entry-Level, Median Days Open, Salary Coverage. Line: postings by week posted. Bar: postings by kind of source. |
| **Technologies** | Bar: postings that name each technology. Table: technology, Jobs, Technology Share, Week-over-Week Change. |
| **Salaries** | Cards: Median Salary, Salary Coverage, Q1, Q3. Bars: median salary by level and by workplace; salary coverage by source. Table by state: Jobs, Salary Coverage, Median Salary (coverage beside every median). |
| **Entry Level** | Cards: % Entry-Level, Entry-Level Jobs. Bars: entry-level postings by state and by technology, entry-level share by workplace. Column: postings by level. |
| **Data Quality** | Table per source: kind, listings, duplicates, duplicate rate, jobs, missing salary, location and posting date, median days open. Bars: unique postings and duplicate rate by source. |

## Open, refresh and publish the screenshots

Power BI Desktop is Windows-only and free (Microsoft Store, or
`winget install Microsoft.PowerBI`).

1. From `analytics/`, build the data: `uv run python export.py`, then
   `uv run python build_tables.py`.
2. The committed `DataFolder` is
   `C:\Users\Daniel\PROGRAMMING\CodeHired\analytics\powerbi\data\`. In another folder, run
   `uv run python build_pbip.py --data-folder "<absolute path to analytics\powerbi\data>"`, or
   change the parameter in Desktop.
3. Open `powerbi/CodeHiredJobs.pbip` in Desktop. If it asks, turn on File > Options and settings >
   Options > Preview features > **Power BI Project (.pbip) save option**, **Store semantic model
   using TMDL format** and **Store reports using enhanced metadata format (PBIR)**, then reopen.
4. **Refresh** (Home > Refresh). Check each page; drag visuals if anything overlaps.
5. **Save** (Ctrl+S). Desktop rewrites the project files in its own layout; commit them. The data
   cache (`.pbi/cache.abf`) and `localSettings.json` are gitignored, so no postings are committed.
6. **Screenshots:** one per page, saved as `docs/analytics/powerbi-overview.png`,
   `powerbi-technologies.png`, `powerbi-salaries.png`, `powerbi-entry-level.png` and
   `powerbi-data-quality.png`.
7. **PDF:** File > Export > Export to PDF, saved as `docs/analytics/codehired-jobs-report.pdf`.
