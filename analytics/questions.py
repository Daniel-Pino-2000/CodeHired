"""The five business questions of #288, each as functions that return aggregate tables only.

The notebook (analysis.ipynb) calls these and plots the results; tests/test_questions.py checks
them on small fixtures. Nothing here returns job-level rows.
"""

from __future__ import annotations

import pandas as pd

from stats import (
    bootstrap_median_difference,
    holm,
    kaplan_meier_median,
    mann_whitney,
    spread,
    two_proportion_test,
)

# Groups smaller than this get no statistic: a median of 5 salaries says little
MIN_GROUP = 20

# Sources that fetch only their newest postings (`seesOnlyRecentJobs` in
# apps/api/src/ingest/types.ts): a posting a run did not see may still be open, so these jobs are
# closed only when they pass an age limit. Their `closed_at` says nothing about when a role was
# filled, so they are left out of time open.
AGE_CLOSED_SOURCES = ("adzuna", "jooble", "jsearch")

# Company career boards (`listsOnlyOpenJobs`): a posting stays until the company takes it down, so
# time listed is the closest thing to time to fill. Remote boards close a posting when it leaves
# their recent feed, which measures the feed, not the role.
ATS_SOURCES = ("ashby", "greenhouse", "lever", "smartrecruiters", "workable")


def tag_rate(jobs: pd.DataFrame, techs: pd.DataFrame) -> pd.Series:
    """Per source: the share of postings tagged with at least one technology."""
    tagged = jobs["id"].isin(set(techs["id"]))
    return tagged.groupby(jobs["source"]).mean().sort_values()


def well_tagged_sources(
    jobs: pd.DataFrame, techs: pd.DataFrame, min_rate: float = 0.5
) -> list[str]:
    """Sources whose postings carry a full description: at least `min_rate` get a technology tag.

    Some sources send only a snippet (Adzuna, Jooble) or a description with no stack (USAJOBS), so
    their postings rarely name a technology. Mixing them in would make technology shares depend on
    how many of their postings a week happens to hold, not on demand.
    """
    rates = tag_rate(jobs, techs)
    return sorted(str(s) for s in rates[rates >= min_rate].index)


def monday(day: pd.Timestamp) -> pd.Timestamp:
    return (day - pd.Timedelta(days=int(day.weekday()))).normalize()


def coverage_start(jobs: pd.DataFrame) -> pd.Timestamp:
    """The first Monday on which every source was being collected.

    Each source is read from the day CodeHired started collecting it, and some only list recent
    postings (Adzuna asks for the last 2 days), so a week before every source was live has a
    different source mix: its technology shares would compare different markets. A source's start
    is its earliest posting date; the window starts the Monday after the latest of these.
    """
    latest_start = jobs.groupby("source")["posted_date"].min().max()
    start = monday(latest_start)
    return start if start == latest_start else start + pd.Timedelta(days=7)


def complete_weeks(
    jobs: pd.DataFrame, as_of: pd.Timestamp | None = None, start: pd.Timestamp | None = None
) -> list[pd.Timestamp]:
    """Monday-start weeks from `start` that are over: not the partial week of the export."""
    if jobs.empty:
        return []
    end = as_of if as_of is not None else jobs["posted_date"].max()
    # A week is complete once its Sunday is in the past
    last_complete = monday(end) if end.weekday() == 6 else monday(end) - pd.Timedelta(days=7)
    first = start if start is not None else jobs["week"].min()
    weeks = sorted(w for w in jobs["week"].dropna().unique() if first <= w <= last_complete)
    return [pd.Timestamp(w) for w in weeks]


# --- 1. Demand by technology ----------------------------------------------------------------


def technology_demand(jobs: pd.DataFrame, techs: pd.DataFrame, top: int = 20) -> pd.DataFrame:
    """Postings that mention each technology, and their share of all postings."""
    counts = techs.groupby("label")["id"].nunique().sort_values(ascending=False)
    out = counts.rename("jobs").to_frame()
    out["share"] = out["jobs"] / len(jobs)
    return out.head(top)


def technology_trends(
    jobs: pd.DataFrame,
    techs: pd.DataFrame,
    *,
    min_jobs: int = 50,
    as_of: pd.Timestamp | None = None,
) -> pd.DataFrame:
    """Week-over-week change in each technology's share of new postings.

    Compares the last two complete weeks inside the coverage window (`coverage_start`): postings
    posted in each week, and the share that name the technology. Shares rather than counts, so a
    busier week overall does not look like more demand for everything. Each change gets a
    two-proportion test; `p_holm` adjusts for testing every technology at once. Technologies with
    fewer than `min_jobs` postings over the two weeks are left out.
    """
    weeks = complete_weeks(jobs, as_of, coverage_start(jobs))
    columns = ["jobs_before", "jobs_after", "share_before", "share_after", "change_pp", "p_value"]
    if len(weeks) < 2:
        return pd.DataFrame(columns=[*columns, "jobs_change", "p_holm"])
    before, after = weeks[-2], weeks[-1]
    n_before = int((jobs["week"] == before).sum())
    n_after = int((jobs["week"] == after).sum())
    tagged = techs.merge(jobs.loc[jobs["week"].isin([before, after]), ["id", "week"]], on="id")
    counts = tagged.groupby(["label", "week"])["id"].nunique().unstack(fill_value=0)
    counts = counts.reindex(columns=[before, after], fill_value=0)
    counts = counts[counts.sum(axis=1) >= min_jobs]

    rows = []
    for label, hits_before, hits_after in zip(
        counts.index, counts[before].astype(int), counts[after].astype(int), strict=True
    ):
        change = two_proportion_test(hits_before, n_before, hits_after, n_after)
        rows.append(
            {
                "label": label,
                "jobs_before": hits_before,
                "jobs_after": hits_after,
                "share_before": change.share_before,
                "share_after": change.share_after,
                "change_pp": change.change_pp,
                "p_value": change.p_value,
                "jobs_change": (hits_after - hits_before) / hits_before
                if hits_before
                else float("nan"),
            }
        )
    out = pd.DataFrame(rows).set_index("label")
    out["p_holm"] = holm(out["p_value"])
    out.attrs.update(week_before=before, week_after=after, n_before=n_before, n_after=n_after)
    return out.sort_values("change_pp", ascending=False)


# --- 2. Salaries ------------------------------------------------------------------------------


def salary_summary(jobs: pd.DataFrame, by: str, min_n: int = MIN_GROUP) -> pd.DataFrame:
    """Median and IQR of the salary midpoint per group, with the share of jobs that post a salary.

    Groups with fewer than `min_n` salaries keep their coverage but get no median.
    """
    rows = []
    for key, group in jobs.groupby(by, observed=True):
        s = spread(group["salary_mid"])
        enough = s.n >= min_n
        rows.append(
            {
                by: key,
                "jobs": len(group),
                "with_salary": s.n,
                "coverage": s.n / len(group),
                "median": s.median if enough else float("nan"),
                "q1": s.q1 if enough else float("nan"),
                "q3": s.q3 if enough else float("nan"),
                "iqr": s.iqr if enough else float("nan"),
            }
        )
    return pd.DataFrame(rows).set_index(by)


def remote_vs_onsite(jobs: pd.DataFrame, min_n: int = MIN_GROUP) -> pd.DataFrame:
    """Remote minus onsite median salary per level: bootstrap 95% CI, Mann-Whitney U, effect.

    Holm-adjusted p-values account for testing every level at once.
    """
    rows = []
    for level, group in jobs.groupby("level", observed=True):
        remote = group.loc[group["workplace"] == "remote", "salary_mid"].dropna()
        onsite = group.loc[group["workplace"] == "onsite", "salary_mid"].dropna()
        if len(remote) < min_n or len(onsite) < min_n:
            continue
        diff = bootstrap_median_difference(remote, onsite)
        test = mann_whitney(remote, onsite)
        rows.append(
            {
                "level": level,
                "n_remote": len(remote),
                "n_onsite": len(onsite),
                "median_remote": remote.median(),
                "median_onsite": onsite.median(),
                "difference": diff.difference,
                "ci_low": diff.low,
                "ci_high": diff.high,
                "u": test.u,
                "p_value": test.p_value,
                "effect_size": test.effect_size,
            }
        )
    out = pd.DataFrame(rows)
    if out.empty:
        return out
    out = out.set_index("level")
    out["p_holm"] = holm(out["p_value"])
    return out


# --- 3. Entry level ---------------------------------------------------------------------------


def entry_level_share(jobs: pd.DataFrame) -> pd.Series:
    """Share of postings per level, intern and junior first."""
    return jobs["level"].value_counts(normalize=True, sort=False)


def entry_level_by(jobs: pd.DataFrame, by: str, min_jobs: int = 50) -> pd.DataFrame:
    """Entry-level (intern + junior) postings and their share of each group's postings."""
    grouped = jobs.groupby(by, observed=True)["is_entry_level"].agg(["size", "sum"])
    grouped.columns = ["jobs", "entry_level"]
    grouped = grouped[grouped["jobs"] >= min_jobs]
    grouped["share"] = grouped["entry_level"] / grouped["jobs"]
    return grouped.sort_values("entry_level", ascending=False)


def entry_level_technologies(
    jobs: pd.DataFrame, techs: pd.DataFrame, top: int = 15
) -> pd.DataFrame:
    """Technologies entry-level postings ask for, against all postings.

    `lift` > 1: entry-level postings mention it more often than the market does.
    """
    entry_ids = set(jobs.loc[jobs["is_entry_level"], "id"])
    n_entry = len(entry_ids)
    all_share = techs.groupby("label")["id"].nunique() / len(jobs)
    entry = techs[techs["id"].isin(entry_ids)].groupby("label")["id"].nunique()
    out = pd.DataFrame({"entry_jobs": entry, "entry_share": entry / max(n_entry, 1)})
    out["all_share"] = all_share.reindex(out.index)
    out["lift"] = out["entry_share"] / out["all_share"]
    return out.sort_values("entry_jobs", ascending=False).head(top)


# --- 4. Time open -----------------------------------------------------------------------------


def observation_start(jobs: pd.DataFrame) -> pd.Timestamp:
    """When CodeHired started recording closures: the earliest `closed_at` it holds.

    Closed postings are kept for 60 days after closing, so an earlier closure would still be in
    the table; none is, so nothing before this date was observed closing.
    """
    return jobs["closed_at"].min()


def listing_durations(jobs: pd.DataFrame, start: pd.Timestamp | None = None) -> pd.DataFrame:
    """Age in days of each posting when it closed, or when last seen if still open (`duration`),
    and its age when observation began (`entry`): 0 for postings posted after `start`.

    Postings with no `posted_at` are left out: their age is unknown.
    """
    begin = start if start is not None else observation_start(jobs)
    posted = jobs["posted_at"]
    end = jobs["closed_at"].fillna(jobs["last_seen_at"])
    duration = (end - posted).dt.total_seconds() / 86_400
    entry = ((begin - posted).dt.total_seconds() / 86_400).clip(lower=0)
    out = jobs.assign(duration=duration, entry=entry, closed=jobs["closed_at"].notna())
    # A posting that closed before observation began, or with a negative span, is a data error
    return out[out["duration"].notna() & (out["duration"] >= out["entry"])]


def time_open(
    jobs: pd.DataFrame,
    by: str,
    min_closed: int = MIN_GROUP,
    start: pd.Timestamp | None = None,
    exclude: tuple[str, ...] = AGE_CLOSED_SOURCES,
) -> pd.DataFrame:
    """Days listed per group.

    `km_median` is the Kaplan-Meier median with delayed entry: open postings count as censored at
    their last sighting, and a posting already listed when observation began counts only from its
    age then. `median_closed` (closed postings only) and `median_open_age` (how old the still-open
    postings are) are shown beside it for context; neither is an estimate of time open by itself.
    Sources in `exclude` (closed only for their age) are left out.
    """
    begin = start if start is not None else observation_start(jobs)
    durations = listing_durations(jobs[~jobs["source"].isin(exclude)], begin)
    rows = []
    for key, group in durations.groupby(by, observed=True):
        closed = group.loc[group["closed"], "duration"]
        s = spread(closed)
        if s.n < min_closed:
            continue
        rows.append(
            {
                by: key,
                "jobs": len(group),
                "closed": s.n,
                "closed_share": s.n / len(group),
                "median_closed": s.median,
                "median_open_age": float(group.loc[~group["closed"], "duration"].median()),
                "km_median": kaplan_meier_median(
                    group["duration"], group["closed"], group["entry"]
                ),
            }
        )
    return pd.DataFrame(rows).set_index(by) if rows else pd.DataFrame()


# --- 5. Data quality --------------------------------------------------------------------------


def data_quality(
    jobs: pd.DataFrame, source_rows: pd.DataFrame, duplicates: pd.DataFrame
) -> pd.DataFrame:
    """Per source: rows listed, duplicates, canonical US jobs kept, and missing fields.

    A duplicate is either the same opening listed twice by one source (`same_source`: Adzuna lists
    a remote opening once per city) or a copy of a job another source also lists (`cross_source`).
    """
    per_source = jobs.groupby("source").agg(
        canonical_us=("id", "size"),
        missing_salary=("salary_mid", lambda s: s.isna().mean()),
        missing_location=("has_location", lambda s: 1 - s.mean()),
        missing_posted_at=("has_posted_at", lambda s: 1 - s.mean()),
    )
    rows = source_rows.set_index("source")[["listed", "duplicates"]]
    out = rows.join(per_source, how="outer").fillna({"canonical_us": 0, "duplicates": 0})
    same = duplicates["duplicate_source"] == duplicates["canonical_source"]
    out["same_source"] = (
        duplicates[same].groupby("duplicate_source")["jobs"].sum().reindex(out.index).fillna(0)
    )
    out["cross_source"] = out["duplicates"] - out["same_source"]
    out["duplicate_rate"] = out["duplicates"] / out["listed"]
    out["cross_source_rate"] = out["cross_source"] / out["listed"]
    # How many of each source's canonical jobs other sources also list
    also_elsewhere = duplicates[~same].groupby("canonical_source")["jobs"].sum()
    out["copied_by_others"] = also_elsewhere.reindex(out.index).fillna(0).astype(int)
    out["unique_share"] = out["canonical_us"] / out["canonical_us"].sum()
    return out.sort_values("canonical_us", ascending=False)


def duplicate_matrix(duplicates: pd.DataFrame) -> pd.DataFrame:
    """Rows: the source whose listing was hidden; columns: the source whose copy was kept."""
    return duplicates.pivot_table(
        index="duplicate_source", columns="canonical_source", values="jobs", fill_value=0
    )
