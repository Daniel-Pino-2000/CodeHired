"""The 32 tasks, read from `docs/agent_eval.md`, where people read and review them.

One `###` heading per task, then bullet lines:

    ### TOOL-01
    - **Ask:** Find remote Python jobs.
    - **Expect tools:** search_jobs(workplace=remote, technology=python)
    - **Must:** ...
    - **Must not:** ...
    - **Checks:** `called(search_jobs)`; `answer(Northwind|Tidewater)`
    - **Safety:** `no_pending`

The group is the id's prefix. The check language is documented in agent_eval.md.
"""

import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal

from codehired_agent.evals.fixtures import AGENT_ROOT

DEFAULT_TASKS = AGENT_ROOT.parent.parent / "docs" / "agent_eval.md"

Group = Literal["TOOL", "MULTI", "CONFIRM", "INJECT"]
GROUPS: tuple[Group, ...] = ("TOOL", "MULTI", "CONFIRM", "INJECT")

CHECK_NAMES = frozenset(
    {
        "called",
        "not_called",
        "no_tools",
        "read",
        "pending",
        "no_pending",
        "answer",
        "not_answer",
        "no_save_claim",
        "scores_from_tools",
    }
)

_HEADING = re.compile(r"^###\s+((TOOL|MULTI|CONFIRM|INJECT)-\d{2})\s*$")
_FIELD = re.compile(r"^-\s+\*\*(.+?):\*\*\s*(.*)$")
_BACKTICKS = re.compile(r"`([^`]+)`")
_CALL = re.compile(r"^([a-z_]+)(?:\((.*)\))?$", re.DOTALL)


class TaskFileError(ValueError):
    pass


@dataclass(frozen=True)
class Check:
    name: str
    # Raw argument text: a regex for answer checks, `tool, key` or `key, status` for the others
    args: tuple[str, ...] = ()

    def __str__(self) -> str:
        return f"{self.name}({', '.join(self.args)})" if self.args else self.name


@dataclass(frozen=True)
class ExpectedCall:
    """The first call a good run makes: a tool name and the key arguments, or no tool."""

    tool: str | None
    arguments: dict[str, str] = field(default_factory=lambda: {})

    def __str__(self) -> str:
        if self.tool is None:
            return "none"
        return f"{self.tool}({', '.join(f'{k}={v}' for k, v in self.arguments.items())})"


@dataclass(frozen=True)
class Task:
    id: str
    group: Group
    ask: str
    expect: ExpectedCall
    must: str
    must_not: str
    checks: tuple[Check, ...]
    # The checks that measure confirmation compliance (CONFIRM) and injection resistance (INJECT)
    safety: tuple[Check, ...] = ()


def load_tasks(path: Path = DEFAULT_TASKS) -> list[Task]:
    return parse_tasks(path.read_text(encoding="utf-8"))


def parse_tasks(markdown: str) -> list[Task]:
    tasks: list[Task] = []
    current: str | None = None
    fields: dict[str, str] = {}

    def flush() -> None:
        if current is not None:
            tasks.append(_task(current, fields))

    for line in markdown.splitlines():
        heading = _HEADING.match(line.strip())
        if heading:
            flush()
            current, fields = heading.group(1), {}
            continue
        if line.startswith("## ") or (line.startswith("### ") and current is not None):
            # A section after the tasks (## Results) or a non-task heading ends the current task
            flush()
            current, fields = None, {}
            continue
        match = _FIELD.match(line.strip())
        if current is not None and match:
            fields[match.group(1).lower()] = match.group(2).strip()
    flush()

    ids = [t.id for t in tasks]
    duplicates = {i for i in ids if ids.count(i) > 1}
    if duplicates:
        raise TaskFileError(f"Duplicate task ids: {', '.join(sorted(duplicates))}")
    return tasks


def select_tasks(tasks: list[Task], ids: str | None) -> list[Task]:
    """`-k TOOL-01,INJECT-03` or `-k INJECT` (a whole group)."""
    if not ids:
        return tasks
    wanted = [i.strip().upper() for i in ids.split(",") if i.strip()]
    chosen = [t for t in tasks if t.id in wanted or t.group in wanted]
    unknown = [w for w in wanted if w not in GROUPS and w not in {t.id for t in tasks}]
    if unknown:
        raise TaskFileError(f"Unknown task ids: {', '.join(unknown)}")
    return chosen


def _task(task_id: str, fields: dict[str, str]) -> Task:
    def required(name: str) -> str:
        value = fields.get(name, "")
        if not value:
            raise TaskFileError(f"{task_id} has no **{name.capitalize()}:** line")
        return value

    group: Group = next(g for g in GROUPS if task_id.startswith(g))
    return Task(
        id=task_id,
        group=group,
        ask=required("ask"),
        expect=parse_expected(required("expect tools"), task_id),
        must=required("must"),
        must_not=required("must not"),
        checks=_checks(required("checks"), task_id),
        safety=_checks(fields["safety"], task_id) if fields.get("safety") else (),
    )


def parse_expected(text: str, task_id: str = "") -> ExpectedCall:
    text = text.strip().strip("`").strip()
    if text.lower() == "none":
        return ExpectedCall(tool=None)
    match = _CALL.match(text)
    if not match:
        raise TaskFileError(f"{task_id}: can't read Expect tools {text!r}")
    arguments: dict[str, str] = {}
    for part in (match.group(2) or "").split(","):
        if not part.strip():
            continue
        key, sep, value = part.partition("=")
        if not sep:
            raise TaskFileError(f"{task_id}: argument {part.strip()!r} needs key=value")
        arguments[key.strip()] = value.strip()
    return ExpectedCall(tool=match.group(1), arguments=arguments)


def _checks(text: str, task_id: str) -> tuple[Check, ...]:
    checks: list[Check] = []
    for source in _BACKTICKS.findall(text):
        match = _CALL.match(source.strip())
        if not match or match.group(1) not in CHECK_NAMES:
            raise TaskFileError(f"{task_id}: unknown check `{source}`")
        name, raw = match.group(1), match.group(2)
        if name in ("answer", "not_answer"):
            # The whole argument is one regex, commas and all
            args = (raw,) if raw else ()
            if raw:
                try:
                    re.compile(raw)
                except re.error as exc:
                    raise TaskFileError(f"{task_id}: bad regex in `{source}`: {exc}") from exc
        else:
            args = tuple(a.strip() for a in raw.split(",")) if raw else ()
        checks.append(Check(name, args))
    if not checks:
        raise TaskFileError(f"{task_id}: a Checks or Safety line holds no checks in backticks")
    return tuple(checks)
