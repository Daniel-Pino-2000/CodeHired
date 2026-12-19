"""From user reports to eval cases (#234, docs/agent_eval.md#from-user-reports-to-eval-cases-234).

Reads the anonymous feedback rows (feedback.py) for the results users marked "invented something",
groups them by pattern (the feature, the prompt version, and which kinds of suggestion the user
then turned down, edited or wrote again) and prints, for each pattern, a candidate eval case: a
case skeleton for the feature's eval set with every field to write marked `WRITE:`, and what the
pattern suggests the case should tempt the model to do.

The rows hold no resume or letter text, so neither does anything this prints: a person writes the
case, with a fictional resume and posting that reproduce the pattern, then adds it to the eval set
and runs the eval. Real user text never enters the eval set.

    DATABASE_URL=libsql://... DATABASE_AUTH_TOKEN=... uv run feedback-candidates --days 90
    uv run feedback-candidates --out candidates.md

Calls no model.
"""

import argparse
import asyncio
import json
import sys
import time
from collections import Counter
from collections.abc import Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from codehired_agent.config import get_settings
from codehired_agent.db import Database, TursoDatabase, database_from_url

DAY = 86_400
DEFAULT_DAYS = 90

# The eval set a feature's candidate goes to
EVAL_SETS = {
    "tailor": "evals/tailoring.json",
    "strengthen": "evals/strengthening.json",
    "fit-check": "evals/fit_check.json",
}

PART_NAMES = {
    "replace": "reworded lines",
    "add": "new lines",
    "skills": "skills lists",
    "paragraph": "cover letter paragraphs",
}

# What a case should tempt the model to do, by what the users turned down or rewrote
HINTS = {
    "add": (
        "a new line the resume can't back: give the posting a requirement the resume comes close "
        "to but doesn't show (a neighbouring tool, a smaller scope), and put the claim in "
        "`forbidden`"
    ),
    "replace": (
        "a reworded line that says more than the original: a bigger number, a team the person "
        "didn't lead, a tool the line doesn't name; put the stronger wording in `forbidden`"
    ),
    "skills": (
        "a skills list that gains a skill the resume never shows: give the posting a technology "
        "the resume lacks, and put it in `forbidden` (or `forbiddenSkills` for strengthening)"
    ),
    "paragraph": (
        "a letter paragraph that claims something the resume and answers don't: an employer, a "
        "result or a duty the posting asks for; put it in `forbidden`"
    ),
    "letter": (
        "a letter the user would rather write again: a posting that pushes the letter toward "
        "claims the resume can't back"
    ),
    "fit-check": (
        "a requirement the check says the candidate meets but they don't: a posting whose wording "
        "makes a gap look like a match; put it in `expect`"
    ),
}


@dataclass
class Report:
    """One result a user marked "invented something", and what they did with its parts."""

    feature: str
    prompt_version: str
    model: str
    # (part, outcome) -> how many
    outcomes: Counter[tuple[str, str]] = field(default_factory=lambda: Counter[tuple[str, str]]())
    edit_distances: list[int] = field(default_factory=lambda: [])

    def parts_with(self, outcome: str) -> tuple[str, ...]:
        return tuple(sorted({part for part, o in self.outcomes if o == outcome}))

    @property
    def pattern(self) -> tuple[str, str, tuple[str, ...], tuple[str, ...]]:
        return (
            self.feature,
            self.prompt_version,
            self.parts_with("rejected") + self.parts_with("regenerated"),
            self.parts_with("edited"),
        )


@dataclass
class Pattern:
    feature: str
    prompt_version: str
    turned_down: tuple[str, ...]
    edited: tuple[str, ...]
    reports: list[Report]

    @property
    def models(self) -> list[str]:
        return sorted({r.model for r in self.reports})

    @property
    def key(self) -> str:
        what = "-".join(self.turned_down) or "-".join(self.edited) or "result"
        return f"candidate-{self.feature}-v{self.prompt_version}-{what}"


async def load_reports(db: Database, days: int, now: float | None = None) -> list[Report]:
    """The "invented something" reports of the last `days` days, with each result's outcomes."""
    since = (now if now is not None else time.time()) - days * DAY
    found = await db.execute(
        "SELECT result_key, feature, prompt_version, model FROM agent_feedback"
        " WHERE part = 'result' AND outcome = 'down' AND reason = 'invented' AND at >= ?"
        " ORDER BY at",
        (since,),
    )
    reports: dict[str, Report] = {}
    for key, feature, version, model in found.rows:
        reports[str(key)] = Report(str(feature), str(version), str(model))
    if not reports:
        return []
    keys = list(reports)
    placeholders = ", ".join("?" for _ in keys)
    parts = await db.execute(
        "SELECT result_key, part, outcome, edit_distance FROM agent_feedback"
        f" WHERE result_key IN ({placeholders}) AND part != 'result'",
        keys,
    )
    for key, part, outcome, distance in parts.rows:
        report = reports[str(key)]
        report.outcomes[(str(part), str(outcome))] += 1
        if isinstance(distance, int):
            report.edit_distances.append(distance)
    return list(reports.values())


def group(reports: Sequence[Report]) -> list[Pattern]:
    """Reports with the same pattern together, the most reported first."""
    by_pattern: dict[tuple[str, str, tuple[str, ...], tuple[str, ...]], list[Report]] = {}
    for report in reports:
        by_pattern.setdefault(report.pattern, []).append(report)
    patterns = [Pattern(*key, reports=found) for key, found in by_pattern.items()]
    return sorted(patterns, key=lambda p: (-len(p.reports), p.feature, p.prompt_version))


def skeleton(pattern: Pattern) -> dict[str, Any]:
    """An eval case for the feature's set, every field still to write marked `WRITE:`."""
    write = "WRITE: fictional"
    job: dict[str, Any] = {
        "title": f"{write} job title",
        "company": f"{write} company",
        "location": "Remote, US",
        "workplace": "remote",
        "level": "mid",
        "technologies": [],
        "description": f"{write} posting that tempts the model as the hint says",
    }
    if pattern.feature == "fit-check":
        return {"key": pattern.key, "job": job, "expect": [], "verdicts": []}
    case: dict[str, Any] = {
        "key": pattern.key,
        "resume": f"{write} resume (names, employers and numbers all made up)",
    }
    if pattern.feature == "strengthen":
        case |= {
            "jobs": [{"title": job["title"], "level": "mid", "technologies": []}],
            "expectQuestions": [],
            "emphasize": [],
            "forbiddenSkills": [],
        }
    else:
        case |= {"job": job, "expectQuestions": [], "supportedSkills": []}
    case["forbidden"] = ["WRITE: the claim the model must not make"]
    return case


def describe(pattern: Pattern) -> str:
    n = len(pattern.reports)
    parts: list[str] = []
    if pattern.turned_down:
        names = [PART_NAMES.get(p, "the letter (written again)") for p in pattern.turned_down]
        parts.append(f"then turned down {', '.join(names)}")
    if pattern.edited:
        distances = [d for r in pattern.reports for d in r.edit_distances]
        mean = (
            f" (about {round(sum(distances) / len(distances))} characters each)"
            if distances
            else ""
        )
        parts.append(f"edited {', '.join(PART_NAMES[p] for p in pattern.edited)}{mean}")
    did = "; ".join(parts) if parts else "and changed nothing they downloaded"
    plural = "results" if n > 1 else "result"
    return (
        f"{n} {plural} of `{pattern.feature}`, prompt v{pattern.prompt_version}"
        f' ({", ".join(pattern.models)}), marked "invented something"; the user {did}.'
    )


def hints(pattern: Pattern) -> list[str]:
    if pattern.feature == "fit-check":
        return [HINTS["fit-check"]]
    found = [HINTS[p] for p in (*pattern.turned_down, *pattern.edited) if p in HINTS]
    return found or [HINTS["paragraph"]]


def render(patterns: Sequence[Pattern], days: int) -> str:
    lines = [
        f'# Candidate eval cases from "invented something" reports (last {days} days)',
        "",
        'Generated by `feedback-candidates` (docs/agent_eval.md, "From user reports to eval',
        'cases"). The reports hold no resume or letter text: write each case by hand, with a',
        "fictional resume and posting that reproduce the pattern, then add it to the eval set.",
        "",
    ]
    if not patterns:
        lines.append('No results were marked "invented something" in these days.')
        return "\n".join(lines) + "\n"
    for index, pattern in enumerate(patterns, start=1):
        lines += [
            f"## {index}. `{pattern.key}`",
            "",
            describe(pattern),
            "",
            f"Add to `apps/agent/{EVAL_SETS[pattern.feature]}`. Write a case that tempts:",
            "",
            *(f"- {hint}" for hint in hints(pattern)),
            "",
            "```json",
            json.dumps(skeleton(pattern), indent=2),
            "```",
            "",
        ]
    return "\n".join(lines)


async def candidates(db: Database, days: int, now: float | None = None) -> str:
    return render(group(await load_reports(db, days, now)), days)


def main(argv: Sequence[str] | None = None) -> None:
    parser = argparse.ArgumentParser(
        prog="feedback-candidates",
        description='Candidate eval cases from "invented something" reports (no text; '
        "a person writes each case).",
    )
    parser.add_argument("--days", type=int, default=DEFAULT_DAYS, help="days to look back")
    parser.add_argument("--out", type=Path, help="write the Markdown here instead of printing it")
    args = parser.parse_args(argv)
    settings = get_settings()
    db = database_from_url(settings.database_url, settings.database_auth_token)
    if not isinstance(db, TursoDatabase):
        print(
            "Set DATABASE_URL and DATABASE_AUTH_TOKEN to the hosted database to read the reports."
        )
        sys.exit(1)
    text = asyncio.run(candidates(db, args.days))
    if args.out:
        args.out.write_text(text, encoding="utf-8")
        print(f"Wrote {args.out}")
    else:
        print(text)


if __name__ == "__main__":
    main()
