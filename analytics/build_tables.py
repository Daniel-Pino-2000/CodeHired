"""Build the Power BI star schema from the export: CSVs in powerbi/data/ (gitignored) (#288).

    fact_jobs          one row per canonical US job (no title, company or description)
    job_technologies   bridge: job_key x technology_key
    dim_technology     technology_key, slug, label
    dim_date           every day from the first posting to the export
    dim_level          level, order, entry-level flag
    dim_workplace      remote / hybrid / onsite
    dim_state          two-letter code and name; "Remote (no state)" for remote jobs with none
    dim_source         source, kind (ATS, remote board, aggregator, government) and label
    source_quality     per source: rows listed and duplicates hidden (from source_rows.parquet)

Usage, from `analytics/`: `uv run python build_tables.py` after `export.py`.
"""

from __future__ import annotations

import argparse
from collections.abc import Sequence
from pathlib import Path

import pandas as pd

from clean import (
    ENTRY_LEVELS,
    LEVELS,
    WORKPLACES,
    clean,
    explode_technologies,
    load_technology_labels,
)

HERE = Path(__file__).resolve().parent
DATA_DIR = HERE / "data"
OUT_DIR = HERE / "powerbi" / "data"

NO_STATE = "--"
NO_STATE_NAME = "Remote (no state)"

US_STATES = {
    "AL": "Alabama",
    "AK": "Alaska",
    "AZ": "Arizona",
    "AR": "Arkansas",
    "CA": "California",
    "CO": "Colorado",
    "CT": "Connecticut",
    "DE": "Delaware",
    "DC": "District of Columbia",
    "FL": "Florida",
    "GA": "Georgia",
    "HI": "Hawaii",
    "ID": "Idaho",
    "IL": "Illinois",
    "IN": "Indiana",
    "IA": "Iowa",
    "KS": "Kansas",
    "KY": "Kentucky",
    "LA": "Louisiana",
    "ME": "Maine",
    "MD": "Maryland",
    "MA": "Massachusetts",
    "MI": "Michigan",
    "MN": "Minnesota",
    "MS": "Mississippi",
    "MO": "Missouri",
    "MT": "Montana",
    "NE": "Nebraska",
    "NV": "Nevada",
    "NH": "New Hampshire",
    "NJ": "New Jersey",
    "NM": "New Mexico",
    "NY": "New York",
    "NC": "North Carolina",
    "ND": "North Dakota",
    "OH": "Ohio",
    "OK": "Oklahoma",
    "OR": "Oregon",
    "PA": "Pennsylvania",
    "RI": "Rhode Island",
    "SC": "South Carolina",
    "SD": "South Dakota",
    "TN": "Tennessee",
    "TX": "Texas",
    "UT": "Utah",
    "VT": "Vermont",
    "VA": "Virginia",
    "WA": "Washington",
    "WV": "West Virginia",
    "WI": "Wisconsin",
    "WY": "Wyoming",
    "PR": "Puerto Rico",
}

# What kind of source each one is: the write-up compares ATS boards with aggregators
SOURCE_KINDS = {
    "greenhouse": ("Greenhouse", "Company ATS"),
    "lever": ("Lever", "Company ATS"),
    "ashby": ("Ashby", "Company ATS"),
    "smartrecruiters": ("SmartRecruiters", "Company ATS"),
    "workable": ("Workable", "Company ATS"),
    "remoteok": ("Remote OK", "Remote board"),
    "himalayas": ("Himalayas", "Remote board"),
    "jobicy": ("Jobicy", "Remote board"),
    "adzuna": ("Adzuna", "Aggregator"),
    "jsearch": ("JSearch", "Aggregator"),
    "jooble": ("Jooble", "Aggregator"),
    "usajobs": ("USAJOBS", "Government"),
}


def date_key(values: pd.Series) -> pd.Series:
    """yyyymmdd as an integer, the usual date key; missing stays missing."""
    return pd.to_numeric(values.dt.strftime("%Y%m%d"), errors="coerce").astype("Int64")


def dim_date(start: pd.Timestamp, end: pd.Timestamp) -> pd.DataFrame:
    days = pd.date_range(start.normalize(), end.normalize(), freq="D")
    iso = days.isocalendar()
    return pd.DataFrame(
        {
            "date_key": days.strftime("%Y%m%d").astype(int),
            "date": days.strftime("%Y-%m-%d"),
            "year": days.year,
            "month": days.month,
            "month_key": days.year * 100 + days.month,
            "month_name": days.strftime("%b %Y"),
            "iso_week": iso["week"].to_numpy(),
            "week_start": (days - pd.to_timedelta(days.day_of_week, unit="D")).strftime("%Y-%m-%d"),
            "day_of_week": days.strftime("%a"),
        }
    )


def build(jobs_raw: pd.DataFrame, source_rows: pd.DataFrame) -> dict[str, pd.DataFrame]:
    jobs, _ = clean(jobs_raw)
    jobs = jobs.sort_values("id").reset_index(drop=True)
    jobs["job_key"] = range(1, len(jobs) + 1)

    levels = pd.DataFrame({"level": LEVELS})
    levels["level_key"] = range(1, len(levels) + 1)
    levels["level_order"] = levels["level_key"]
    levels["is_entry_level"] = levels["level"].isin(ENTRY_LEVELS)

    workplaces = pd.DataFrame({"workplace": WORKPLACES})
    workplaces["workplace_key"] = range(1, len(workplaces) + 1)

    state_codes = sorted(set(jobs["state"].dropna()))
    states = pd.DataFrame({"state": [NO_STATE, *state_codes]})
    states["state_key"] = range(1, len(states) + 1)
    states["state_name"] = states["state"].map(US_STATES)
    states.loc[states["state"] == NO_STATE, "state_name"] = NO_STATE_NAME
    states["state_name"] = states["state_name"].fillna(states["state"])

    source_names = sorted(set(jobs["source"]) | set(source_rows["source"]))
    sources = pd.DataFrame({"source": source_names})
    sources["source_key"] = range(1, len(sources) + 1)
    sources["source_label"] = sources["source"].map(
        lambda s: SOURCE_KINDS.get(str(s), (str(s), ""))[0]
    )
    sources["source_kind"] = sources["source"].map(
        lambda s: SOURCE_KINDS.get(str(s), ("", "Other"))[1]
    )

    keyed = (
        jobs.assign(level=jobs["level"].astype(str), workplace=jobs["workplace"].astype(str))
        .merge(levels[["level", "level_key"]], on="level", how="left")
        .merge(workplaces, on="workplace", how="left")
        .merge(sources[["source", "source_key"]], on="source", how="left")
        .assign(state_code=jobs["state"].fillna(NO_STATE))
        .merge(
            states[["state", "state_key"]].rename(columns={"state": "state_code"}),
            on="state_code",
            how="left",
        )
    )
    fact = pd.DataFrame(
        {
            "job_key": keyed["job_key"],
            "date_key": date_key(keyed["posted_date"]),
            "closed_date_key": date_key(keyed["closed_at"].dt.normalize()),
            "level_key": keyed["level_key"],
            "workplace_key": keyed["workplace_key"],
            "state_key": keyed["state_key"],
            "source_key": keyed["source_key"],
            "salary_min": keyed["salary_min"],
            "salary_max": keyed["salary_max"],
            "salary_mid": keyed["salary_mid"],
            "salary_flag": keyed["salary_flag"],
            "has_salary": keyed["salary_mid"].notna().astype(int),
            "has_location": keyed["has_location"].astype(int),
            "has_posted_at": keyed["has_posted_at"].astype(int),
            "is_open": keyed["is_open"].astype(int),
            "days_open": keyed["days_open"].round(1),
        }
    )

    labels = load_technology_labels()
    techs = explode_technologies(jobs, labels)
    technologies = (
        techs[["technology", "label"]].drop_duplicates("technology").sort_values("technology")
    ).reset_index(drop=True)
    technologies["technology_key"] = range(1, len(technologies) + 1)
    bridge = techs.merge(jobs[["id", "job_key"]], on="id").merge(
        technologies[["technology", "technology_key"]], on="technology"
    )[["job_key", "technology_key"]]

    all_dates = pd.concat([jobs["posted_date"], jobs["closed_at"]]).dropna()
    dates = dim_date(all_dates.min(), all_dates.max())

    quality = source_rows.merge(sources[["source", "source_key"]], on="source")[
        ["source_key", "listed", "duplicates", "outside_us_filter"]
    ]

    return {
        "fact_jobs": fact,
        "job_technologies": bridge,
        "dim_technology": technologies.rename(columns={"technology": "slug"})[
            ["technology_key", "slug", "label"]
        ],
        "dim_date": dates,
        "dim_level": levels[["level_key", "level", "level_order", "is_entry_level"]],
        "dim_workplace": workplaces[["workplace_key", "workplace"]],
        "dim_state": states[["state_key", "state", "state_name"]],
        "dim_source": sources[["source_key", "source", "source_label", "source_kind"]],
        "source_quality": quality,
    }


def write(tables: dict[str, pd.DataFrame], out_dir: Path) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    for name, table in tables.items():
        table.to_csv(out_dir / f"{name}.csv", index=False, encoding="utf-8")


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    parser.add_argument("--data", default=str(DATA_DIR), help="the export folder (default: data/)")
    parser.add_argument("--out", default=str(OUT_DIR), help="output (default: powerbi/data/)")
    args = parser.parse_args(argv)

    data = Path(args.data)
    tables = build(
        pd.read_parquet(data / "jobs.parquet"), pd.read_parquet(data / "source_rows.parquet")
    )
    write(tables, Path(args.out))
    sizes = ", ".join(f"{name} {len(t):,}" for name, t in tables.items())
    print(f"Wrote {len(tables)} tables to {args.out}: {sizes}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
