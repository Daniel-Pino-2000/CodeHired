"""Whether the kept changes are better than the lines they replace (#393), counted by code with the
rules of rewrites.py. They run after the model answers since #393, so on a new run this shows a
check that stopped working (target 0); on an older run (`--regrade`) it counts what users got.

Code can't say all of it: `docs/agent_eval.md` also keeps what a person found."""

from collections.abc import Mapping, Sequence

from codehired_agent.rewrites import Goal, worse
from codehired_agent.tailor import Suggestion


def worse_changes(
    changes: Sequence[Suggestion],
    sources: Mapping[str, str],
    answers: Mapping[str, str],
    goal: Goal,
) -> list[str]:
    """The kept changes that are no better than the user's own lines, each with why. `sources`: the
    text of each id the result cites. `answers`: those that are the user's answers."""
    found: list[str] = []
    for change in changes:
        told = [answers[i] for i in change.sources if i in answers]
        reason = ""
        if change.kind == "replace" and change.replaces in sources:
            reason = worse(
                sources[change.replaces],
                change.text,
                goal,
                sources=[sources[i] for i in change.sources if i in sources],
                answers=told,
            )
        elif change.kind == "skills":
            listed = {name.casefold() for name in change.skills}
            had = sources.get(change.replaces, "").partition(":")[2]
            gone = [n for s in had.split(",") if (n := s.strip()) and n.casefold() not in listed]
            reason = f"It drops {', '.join(gone)}." if gone else ""
        elif change.kind == "add" and not told:
            reason = "It says again what the resume says."
        if reason:
            found.append(f"{change.text} ({reason})")
    return found
