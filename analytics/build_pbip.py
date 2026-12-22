"""Generate the Power BI Project (.pbip) for the job-market report as text (#288).

The semantic model is written as TMDL (tables that read the CSVs from `build_tables.py`,
relationships, DAX measures) and the report as PBIR JSON (five pages of visuals and slicers), so
both diff as text in git. Power BI Desktop opens `powerbi/CodeHiredJobs.pbip`; saving from Desktop
rewrites these files in its own layout, which is fine: the generator is the starting point.

Usage, from `analytics/`:

    uv run python build_pbip.py --data-folder "C:\\path\\to\\CodeHired\\analytics\\powerbi\\data"

The folder is the `DataFolder` parameter (Transform data > Edit parameters in Desktop).
"""

from __future__ import annotations

import argparse
import json
import shutil
from collections.abc import Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
OUT_DIR = HERE / "powerbi"
NAME = "CodeHiredJobs"

SCHEMA = "https://developer.microsoft.com/json-schemas/fabric/item/report/definition"

# --- Semantic model -------------------------------------------------------------------------------

# M type and TMDL dataType for each kind of column
KINDS = {
    "int": ("Int64.Type", "int64"),
    "num": ("type number", "double"),
    "text": ("type text", "string"),
    "bool": ("type logical", "boolean"),
    "date": ("type date", "dateTime"),
}


@dataclass
class Column:
    name: str
    kind: str
    hidden: bool = False
    format: str | None = None
    sort_by: str | None = None
    summarize: str = "none"
    key: bool = False


@dataclass
class Measure:
    name: str
    expression: str
    format: str
    description: str


@dataclass
class Table:
    name: str
    columns: list[Column]
    measures: list[Measure] = field(default_factory=list)
    description: str = ""
    date_table: bool = False


def key(name: str) -> Column:
    return Column(name, "int", hidden=True)


TABLES = [
    Table(
        "fact_jobs",
        [
            key("job_key"),
            key("date_key"),
            key("closed_date_key"),
            key("level_key"),
            key("workplace_key"),
            key("state_key"),
            key("source_key"),
            Column("salary_min", "num", format="$#,0", summarize="none"),
            Column("salary_max", "num", format="$#,0", summarize="none"),
            Column("salary_mid", "num", format="$#,0", summarize="none"),
            Column("salary_flag", "text"),
            Column("has_salary", "int", hidden=True),
            Column("has_location", "int", hidden=True),
            Column("has_posted_at", "int", hidden=True),
            Column("is_open", "int", hidden=True),
            Column("days_open", "num", format="0.0", summarize="none"),
        ],
        [
            Measure("Jobs", "COUNTROWS ( fact_jobs )", "#,0", "Canonical US postings in context."),
            Measure(
                "Jobs With Salary",
                "CALCULATE ( [Jobs], fact_jobs[has_salary] = 1 )",
                "#,0",
                "Postings with a plausible yearly salary.",
            ),
            Measure(
                "Salary Coverage",
                "DIVIDE ( [Jobs With Salary], [Jobs] )",
                "0%",
                "Share of postings with a salary: state it beside every salary visual.",
            ),
            Measure(
                "Median Salary",
                "MEDIAN ( fact_jobs[salary_mid] )",
                "$#,0",
                "Median salary midpoint; postings without a salary are ignored.",
            ),
            Measure(
                "Salary Q1",
                "PERCENTILE.INC ( fact_jobs[salary_mid], 0.25 )",
                "$#,0",
                "25th percentile of the salary midpoint.",
            ),
            Measure(
                "Salary Q3",
                "PERCENTILE.INC ( fact_jobs[salary_mid], 0.75 )",
                "$#,0",
                "75th percentile of the salary midpoint.",
            ),
            Measure(
                "% Remote",
                "DIVIDE ( CALCULATE ( [Jobs], "
                'KEEPFILTERS ( dim_workplace[workplace] = "remote" ) ), [Jobs] )',
                "0.0%",
                "Share of postings that are fully remote.",
            ),
            Measure(
                "Entry-Level Jobs",
                "CALCULATE ( [Jobs], KEEPFILTERS ( dim_level[is_entry_level] = TRUE () ) )",
                "#,0",
                "Intern and junior postings.",
            ),
            Measure(
                "% Entry-Level",
                "DIVIDE ( [Entry-Level Jobs], [Jobs] )",
                "0.0%",
                "Share of postings that are intern or junior.",
            ),
            Measure(
                "Jobs Previous Week",
                "\n".join(
                    [
                        "VAR thisWeek = MAX ( dim_date[week_start] )",
                        "RETURN",
                        "    CALCULATE ( [Jobs], REMOVEFILTERS ( dim_date ), "
                        "dim_date[week_start] = thisWeek - 7 )",
                    ]
                ),
                "#,0",
                "Postings in the week before the latest week in context.",
            ),
            Measure(
                "Week-over-Week Change",
                "\n".join(
                    [
                        "VAR thisWeek = MAX ( dim_date[week_start] )",
                        "VAR current = CALCULATE ( [Jobs], REMOVEFILTERS ( dim_date ), "
                        "dim_date[week_start] = thisWeek )",
                        "RETURN DIVIDE ( current - [Jobs Previous Week], [Jobs Previous Week] )",
                    ]
                ),
                "+0%;-0%;0%",
                "Change in postings from the previous week to the latest week in context.",
            ),
            Measure(
                "Median Days Open",
                "MEDIAN ( fact_jobs[days_open] )",
                "0.0",
                "Median days from posted to closed, closed postings only (biased short: the "
                "notebook's Kaplan-Meier median counts open postings too).",
            ),
            Measure(
                "Open Jobs",
                "CALCULATE ( [Jobs], fact_jobs[is_open] = 1 )",
                "#,0",
                "Postings still listed at export time.",
            ),
            Measure(
                "Missing Salary %",
                "1 - [Salary Coverage]",
                "0%",
                "Share of postings with no usable salary.",
            ),
            Measure(
                "Missing Location %",
                "DIVIDE ( CALCULATE ( [Jobs], fact_jobs[has_location] = 0 ), [Jobs] )",
                "0%",
                "Share of non-remote postings with no state.",
            ),
            Measure(
                "Missing Posted Date %",
                "DIVIDE ( CALCULATE ( [Jobs], fact_jobs[has_posted_at] = 0 ), [Jobs] )",
                "0%",
                "Share of postings whose source gave no posting date.",
            ),
            Measure(
                "Technology Share",
                "DIVIDE ( [Jobs], CALCULATE ( [Jobs], REMOVEFILTERS ( dim_technology ) ) )",
                "0.0%",
                "Share of postings in context that name the technology.",
            ),
        ],
        "One row per canonical US posting.",
    ),
    Table(
        "job_technologies",
        [key("job_key"), key("technology_key")],
        description="Bridge: one row per posting and technology it names.",
    ),
    Table(
        "dim_technology",
        [key("technology_key"), Column("slug", "text", hidden=True), Column("label", "text")],
    ),
    Table(
        "dim_date",
        [
            Column("date_key", "int", hidden=True),
            Column("date", "date", format="yyyy-mm-dd", key=True),
            Column("year", "int", format="0"),
            Column("month", "int", hidden=True),
            Column("month_key", "int", hidden=True),
            Column("month_name", "text", sort_by="month_key"),
            Column("iso_week", "int", format="0"),
            Column("week_start", "date", format="yyyy-mm-dd"),
            Column("day_of_week", "text"),
        ],
        date_table=True,
    ),
    Table(
        "dim_level",
        [
            key("level_key"),
            Column("level", "text", sort_by="level_order"),
            Column("level_order", "int", hidden=True),
            Column("is_entry_level", "bool"),
        ],
    ),
    Table("dim_workplace", [key("workplace_key"), Column("workplace", "text")]),
    Table(
        "dim_state",
        [key("state_key"), Column("state", "text"), Column("state_name", "text")],
    ),
    Table(
        "dim_source",
        [
            key("source_key"),
            Column("source", "text", hidden=True),
            Column("source_label", "text"),
            Column("source_kind", "text"),
        ],
    ),
    Table(
        "source_quality",
        [
            key("source_key"),
            Column("listed", "int", hidden=True),
            Column("duplicates", "int", hidden=True),
            Column("outside_us_filter", "int", hidden=True),
        ],
        [
            Measure(
                "Listings",
                "SUM ( source_quality[listed] )",
                "#,0",
                "Rows listed, duplicates included.",
            ),
            Measure(
                "Duplicates",
                "SUM ( source_quality[duplicates] )",
                "#,0",
                "Listings hidden as copies of a posting kept from another source.",
            ),
            Measure(
                "Duplicate Rate",
                "DIVIDE ( [Duplicates], [Listings] )",
                "0.0%",
                "Share of a source's listings that duplicate another source.",
            ),
        ],
        "Per source: rows listed and duplicates (aggregates from the export).",
    ),
]

# (from, to, both directions, active)
RELATIONSHIPS = [
    ("fact_jobs.date_key", "dim_date.date_key", False, True),
    ("fact_jobs.closed_date_key", "dim_date.date_key", False, False),
    ("fact_jobs.level_key", "dim_level.level_key", False, True),
    ("fact_jobs.workplace_key", "dim_workplace.workplace_key", False, True),
    ("fact_jobs.state_key", "dim_state.state_key", False, True),
    ("fact_jobs.source_key", "dim_source.source_key", False, True),
    # Both directions so a technology slicer filters postings through the bridge
    ("job_technologies.job_key", "fact_jobs.job_key", True, True),
    ("job_technologies.technology_key", "dim_technology.technology_key", False, True),
    ("source_quality.source_key", "dim_source.source_key", False, True),
]


def quote(name: str) -> str:
    """A TMDL object name, quoted when it has spaces or symbols."""
    return name if name.replace("_", "").isalnum() else f"'{name}'"


def partition(table: Table) -> list[str]:
    types = ", ".join(f'{{"{c.name}", {KINDS[c.kind][0]}}}' for c in table.columns)
    m = [
        "let",
        f'    Source = Csv.Document(File.Contents(DataFolder & "{table.name}.csv"), '
        '[Delimiter = ",", Encoding = 65001, QuoteStyle = QuoteStyle.Csv]),',
        "    Promoted = Table.PromoteHeaders(Source, [PromoteAllScalars = true]),",
        f'    Typed = Table.TransformColumnTypes(Promoted, {{{types}}}, "en-US")',
        "in",
        "    Typed",
    ]
    return [f"\tpartition {table.name} = m", "\t\tmode: import", "\t\tsource ="] + [
        f"\t\t\t\t{line}" for line in m
    ]


def table_tmdl(table: Table) -> str:
    lines = []
    if table.description:
        lines.append(f"/// {table.description}")
    lines.append(f"table {table.name}")
    if table.date_table:
        lines.append("\tdataCategory: Time")
    lines.append("")
    for measure in table.measures:
        lines.append(f"\t/// {measure.description}")
        body = measure.expression.splitlines()
        if len(body) == 1:
            lines.append(f"\tmeasure {quote(measure.name)} = {body[0]}")
        else:
            lines.append(f"\tmeasure {quote(measure.name)} =")
            lines += [f"\t\t\t{line}" for line in body]
        lines.append(f"\t\tformatString: {measure.format}")
        lines.append("")
    for column in table.columns:
        lines.append(f"\tcolumn {quote(column.name)}")
        lines.append(f"\t\tdataType: {KINDS[column.kind][1]}")
        if column.key:
            lines.append("\t\tisKey")
        if column.hidden:
            lines.append("\t\tisHidden")
        if column.format:
            lines.append(f"\t\tformatString: {column.format}")
        lines.append(f"\t\tsummarizeBy: {column.summarize}")
        lines.append(f"\t\tsourceColumn: {column.name}")
        if column.sort_by:
            lines.append(f"\t\tsortByColumn: {column.sort_by}")
        lines.append("")
    lines += partition(table)
    return "\n".join(lines) + "\n"


def relationships_tmdl() -> str:
    lines = []
    for source, target, both, active in RELATIONSHIPS:
        name = f"{source.replace('.', '_')}__{target.split('.')[0]}"
        lines.append(f"relationship {name}")
        if both:
            lines.append("\tcrossFilteringBehavior: bothDirections")
        if not active:
            lines.append("\tisActive: false")
        lines.append(f"\tfromColumn: {source}")
        lines.append(f"\ttoColumn: {target}")
        lines.append("")
    return "\n".join(lines)


def model_files(data_folder: str) -> dict[str, str]:
    folder = data_folder.rstrip("\\/") + "\\"
    model = [
        "model Model",
        "\tculture: en-US",
        "\tdefaultPowerBIDataSourceVersion: powerBI_V3",
        "\tsourceQueryCulture: en-US",
        "\tdataAccessOptions",
        "\t\tlegacyRedirects",
        "\t\treturnErrorValuesAsNull",
        "",
        *[f"ref table {t.name}" for t in TABLES],
        "",
    ]
    files = {
        "definition.pbism": json.dumps(
            {
                "$schema": "https://developer.microsoft.com/json-schemas/fabric/item/semanticModel/definitionProperties/1.0.0/schema.json",
                "version": "4.2",
                "settings": {},
            },
            indent=2,
        )
        + "\n",
        "definition/database.tmdl": "database\n\tcompatibilityLevel: 1600\n",
        "definition/model.tmdl": "\n".join(model),
        "definition/expressions.tmdl": (
            "/// The folder that holds the CSVs from build_tables.py\n"
            f'expression DataFolder = "{folder}" meta [IsParameterQuery = true, Type = "Text", '
            "IsParameterQueryRequired = true]\n"
        ),
        "definition/relationships.tmdl": relationships_tmdl(),
    }
    for table in TABLES:
        files[f"definition/tables/{table.name}.tmdl"] = table_tmdl(table)
    return files


# --- Report ---------------------------------------------------------------------------------------

MEASURE_TABLE = {m.name: t.name for t in TABLES for m in t.measures}
COLUMN_TABLE = {(t.name, c.name) for t in TABLES for c in t.columns}


def field_ref(ref: str) -> dict[str, Any]:
    """'[Jobs]' is a measure; 'dim_level.level' is a column."""
    if ref.startswith("["):
        name = ref[1:-1]
        entity = MEASURE_TABLE[name]
        return {"Measure": {"Expression": {"SourceRef": {"Entity": entity}}, "Property": name}}
    entity, name = ref.split(".", 1)
    assert (entity, name) in COLUMN_TABLE, ref
    return {"Column": {"Expression": {"SourceRef": {"Entity": entity}}, "Property": name}}


def query_ref(ref: str) -> str:
    return f"{MEASURE_TABLE[ref[1:-1]]}.{ref[1:-1]}" if ref.startswith("[") else ref


def projection(ref: str) -> dict[str, Any]:
    native = ref[1:-1] if ref.startswith("[") else ref.split(".", 1)[1]
    return {"field": field_ref(ref), "queryRef": query_ref(ref), "nativeQueryRef": native}


@dataclass
class Visual:
    name: str
    visual_type: str
    roles: dict[str, list[str]]
    x: int
    y: int
    width: int
    height: int
    title: str | None = None
    sort_by: str | None = None
    sync_group: str | None = None


def text_literal(value: str) -> dict[str, Any]:
    return {"expr": {"Literal": {"Value": "'" + value.replace("'", "''") + "'"}}}


def visual_json(visual: Visual, z: int) -> dict[str, Any]:
    body: dict[str, Any] = {
        "visualType": visual.visual_type,
        "query": {
            "queryState": {
                role: {"projections": [projection(ref) for ref in refs]}
                for role, refs in visual.roles.items()
            }
        },
        "drillFilterOtherVisuals": True,
    }
    if visual.sort_by:
        body["query"]["sortDefinition"] = {
            "sort": [{"field": field_ref(visual.sort_by), "direction": "Descending"}],
            "isDefaultSort": False,
        }
    if visual.title:
        body["visualContainerObjects"] = {
            "title": [
                {
                    "properties": {
                        "show": {"expr": {"Literal": {"Value": "true"}}},
                        "text": text_literal(visual.title),
                    }
                }
            ]
        }
    if visual.sync_group:
        body["syncGroup"] = {
            "groupName": visual.sync_group,
            "fieldChanges": True,
            "filterChanges": True,
        }
    return {
        "$schema": f"{SCHEMA}/visualContainer/2.0.0/schema.json",
        "name": visual.name,
        "position": {
            "x": visual.x,
            "y": visual.y,
            "z": z,
            "width": visual.width,
            "height": visual.height,
            "tabOrder": z,
        },
        "visual": body,
    }


SLICERS = [
    ("level", "dim_level.level"),
    ("workplace", "dim_workplace.workplace"),
    ("state", "dim_state.state_name"),
    ("source", "dim_source.source_label"),
    ("date", "dim_date.date"),
]


def slicer_row() -> list[Visual]:
    """The same five slicers along the top of every page, synced across pages."""
    width = 240
    return [
        Visual(
            f"slicer_{name}",
            "slicer",
            {"Values": [ref]},
            16 + i * (width + 12),
            56,
            width,
            72,
            sync_group=name,
        )
        for i, (name, ref) in enumerate(SLICERS)
    ]


def card(name: str, measure: str, x: int, y: int = 144, width: int = 300) -> Visual:
    return Visual(name, "card", {"Values": [measure]}, x, y, width, 110)


def bar(
    name: str, category: str, measure: str, title: str, x: int, y: int, w: int, h: int
) -> Visual:
    return Visual(
        name,
        "clusteredBarChart",
        {"Category": [category], "Y": [measure]},
        x,
        y,
        w,
        h,
        title=title,
        sort_by=measure,
    )


PAGES: list[tuple[str, str, list[Visual]]] = [
    (
        "overview",
        "Overview",
        [
            card("card_jobs", "[Jobs]", 16),
            card("card_median_salary", "[Median Salary]", 328),
            card("card_remote", "[% Remote]", 640),
            card("card_entry", "[% Entry-Level]", 952),
            Visual(
                "line_jobs_by_week",
                "lineChart",
                {"Category": ["dim_date.week_start"], "Y": ["[Jobs]"]},
                16,
                270,
                820,
                430,
                title="Postings by week posted",
            ),
            card("card_days_open", "[Median Days Open]", 852, 270, 412),
            card("card_coverage", "[Salary Coverage]", 852, 396, 412),
            bar(
                "bar_jobs_by_kind",
                "dim_source.source_kind",
                "[Jobs]",
                "Postings by kind of source",
                852,
                522,
                412,
                178,
            ),
        ],
    ),
    (
        "technologies",
        "Technologies",
        [
            bar(
                "bar_tech_jobs",
                "dim_technology.label",
                "[Jobs]",
                "Postings that name each technology",
                16,
                144,
                560,
                556,
            ),
            Visual(
                "table_tech",
                "tableEx",
                {
                    "Values": [
                        "dim_technology.label",
                        "[Jobs]",
                        "[Technology Share]",
                        "[Week-over-Week Change]",
                    ]
                },
                592,
                144,
                672,
                556,
                title="Share of postings and change from the previous week",
                sort_by="[Jobs]",
            ),
        ],
    ),
    (
        "salaries",
        "Salaries",
        [
            card("card_salary_median", "[Median Salary]", 16),
            card("card_salary_coverage", "[Salary Coverage]", 328),
            card("card_salary_q1", "[Salary Q1]", 640),
            card("card_salary_q3", "[Salary Q3]", 952),
            Visual(
                "bar_salary_level",
                "clusteredBarChart",
                {"Category": ["dim_level.level"], "Y": ["[Median Salary]"]},
                16,
                270,
                400,
                430,
                title="Median salary by level",
            ),
            Visual(
                "bar_salary_workplace",
                "clusteredBarChart",
                {"Category": ["dim_workplace.workplace"], "Y": ["[Median Salary]"]},
                432,
                270,
                380,
                200,
                title="Median salary by workplace",
            ),
            Visual(
                "table_salary_state",
                "tableEx",
                {
                    "Values": [
                        "dim_state.state_name",
                        "[Jobs]",
                        "[Salary Coverage]",
                        "[Median Salary]",
                    ]
                },
                828,
                270,
                436,
                430,
                title="By state (coverage beside every median)",
                sort_by="[Jobs]",
            ),
            Visual(
                "bar_coverage_source",
                "clusteredBarChart",
                {"Category": ["dim_source.source_label"], "Y": ["[Salary Coverage]"]},
                432,
                486,
                380,
                214,
                title="Share with a salary, by source",
                sort_by="[Salary Coverage]",
            ),
        ],
    ),
    (
        "entry_level",
        "Entry Level",
        [
            card("card_entry_share", "[% Entry-Level]", 16),
            card("card_entry_jobs", "[Entry-Level Jobs]", 328),
            bar(
                "bar_entry_state",
                "dim_state.state_name",
                "[Entry-Level Jobs]",
                "Entry-level postings by state",
                16,
                270,
                400,
                430,
            ),
            Visual(
                "bar_entry_workplace",
                "clusteredBarChart",
                {"Category": ["dim_workplace.workplace"], "Y": ["[% Entry-Level]"]},
                432,
                270,
                380,
                200,
                title="Entry-level share by workplace",
            ),
            bar(
                "bar_entry_tech",
                "dim_technology.label",
                "[Entry-Level Jobs]",
                "Technologies entry-level postings name",
                828,
                144,
                436,
                556,
            ),
            Visual(
                "bar_level_mix",
                "clusteredColumnChart",
                {"Category": ["dim_level.level"], "Y": ["[Jobs]"]},
                432,
                486,
                380,
                214,
                title="Postings by level",
            ),
        ],
    ),
    (
        "data_quality",
        "Data Quality",
        [
            Visual(
                "table_quality",
                "tableEx",
                {
                    "Values": [
                        "dim_source.source_label",
                        "dim_source.source_kind",
                        "[Listings]",
                        "[Duplicates]",
                        "[Duplicate Rate]",
                        "[Jobs]",
                        "[Missing Salary %]",
                        "[Missing Location %]",
                        "[Missing Posted Date %]",
                        "[Median Days Open]",
                    ]
                },
                16,
                144,
                1248,
                300,
                title="Per source",
                sort_by="[Jobs]",
            ),
            bar(
                "bar_unique_source",
                "dim_source.source_label",
                "[Jobs]",
                "Unique postings each source adds",
                16,
                460,
                610,
                240,
            ),
            bar(
                "bar_duplicate_rate",
                "dim_source.source_label",
                "[Duplicate Rate]",
                "Share of listings that duplicate another source",
                642,
                460,
                622,
                240,
            ),
        ],
    ),
]


def report_files() -> dict[str, str]:
    def dump(value: dict[str, Any]) -> str:
        return json.dumps(value, indent=2) + "\n"

    files = {
        "definition.pbir": dump(
            {
                "$schema": "https://developer.microsoft.com/json-schemas/fabric/item/report/definitionProperties/2.0.0/schema.json",
                "version": "4.0",
                "datasetReference": {"byPath": {"path": f"../{NAME}.SemanticModel"}},
            }
        ),
        "definition/version.json": dump(
            {"$schema": f"{SCHEMA}/versionMetadata/1.0.0/schema.json", "version": "2.0.0"}
        ),
        "definition/report.json": dump(
            {"$schema": f"{SCHEMA}/report/3.0.0/schema.json", "themeCollection": {}}
        ),
        "definition/pages/pages.json": dump(
            {
                "$schema": f"{SCHEMA}/pagesMetadata/1.0.0/schema.json",
                "pageOrder": [name for name, _, _ in PAGES],
                "activePageName": PAGES[0][0],
            }
        ),
    }
    for name, display, visuals in PAGES:
        files[f"definition/pages/{name}/page.json"] = dump(
            {
                "$schema": f"{SCHEMA}/page/2.0.0/schema.json",
                "name": name,
                "displayName": display,
                "displayOption": "FitToPage",
                "height": 720,
                "width": 1280,
            }
        )
        files[f"definition/pages/{name}/visuals/page_title/visual.json"] = dump(
            textbox_json("page_title", f"CodeHired job market: {display}")
        )
        for z, visual in enumerate([*slicer_row(), *visuals], start=1):
            files[f"definition/pages/{name}/visuals/{visual.name}/visual.json"] = dump(
                visual_json(visual, z * 1000)
            )
    return files


def textbox_json(name: str, text: str) -> dict[str, Any]:
    return {
        "$schema": f"{SCHEMA}/visualContainer/2.0.0/schema.json",
        "name": name,
        "position": {"x": 16, "y": 8, "z": 0, "width": 1248, "height": 40, "tabOrder": 0},
        "visual": {
            "visualType": "textbox",
            "objects": {
                "general": [
                    {
                        "properties": {
                            "paragraphs": [
                                {
                                    "textRuns": [
                                        {
                                            "value": text,
                                            "textStyle": {"fontSize": "18pt", "fontWeight": "bold"},
                                        }
                                    ]
                                }
                            ]
                        }
                    }
                ]
            },
        },
    }


def pbip_file() -> str:
    return (
        json.dumps(
            {
                "$schema": "https://developer.microsoft.com/json-schemas/fabric/pbip/pbipProperties/1.0.0/schema.json",
                "version": "1.0",
                "artifacts": [{"report": {"path": f"{NAME}.Report"}}],
                "settings": {"enableAutoRecovery": True},
            },
            indent=2,
        )
        + "\n"
    )


def write(out_dir: Path, data_folder: str) -> list[Path]:
    model_dir = out_dir / f"{NAME}.SemanticModel"
    report_dir = out_dir / f"{NAME}.Report"
    for folder in (model_dir / "definition", report_dir / "definition"):
        if folder.exists():
            shutil.rmtree(folder)
    written = []
    for root, files in ((model_dir, model_files(data_folder)), (report_dir, report_files())):
        for relative, content in files.items():
            path = root / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content, encoding="utf-8", newline="\n")
            written.append(path)
    pbip = out_dir / f"{NAME}.pbip"
    pbip.write_text(pbip_file(), encoding="utf-8", newline="\n")
    written.append(pbip)
    return written


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    parser.add_argument(
        "--data-folder",
        default=str(OUT_DIR / "data"),
        help="absolute path of the CSV folder, stored as the DataFolder parameter",
    )
    parser.add_argument("--out", default=str(OUT_DIR))
    args = parser.parse_args(argv)
    written = write(Path(args.out), args.data_folder)
    print(f"Wrote {len(written)} files to {args.out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
