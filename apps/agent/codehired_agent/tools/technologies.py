"""Technology tagging: a port of apps/api/src/ingest/technologies.ts (#31).

Both read the same dictionary, packages/shared/technologies.json, so a skill found in a resume and
a technology on a job are the same slugs and can be compared directly.
"""

import json
import re
from collections.abc import Iterable
from functools import lru_cache
from pathlib import Path
from typing import Any

# In an installed wheel the dictionary ships inside the package (pyproject.toml, force-include); in
# the repository it is read where the API reads it
_PACKAGED = Path(__file__).resolve().parents[1] / "data" / "technologies.json"
_REPOSITORY = Path(__file__).resolve().parents[4] / "packages" / "shared" / "technologies.json"
DICTIONARY_PATH = _PACKAGED if _PACKAGED.exists() else _REPOSITORY

# Word boundaries that also treat ".", "+" and "#" as part of a name: "Node.js", "C++", "C#".
# A name that starts with a dot can also follow "C#" or "VB" directly: "C#.NET" is C#, then .NET, so
# both are found and neither overlaps the other (#380).
TERM_START = r"(?:(?<![\w.+#])|(?<=(?<![\w.+#@])(?:C#|VB))(?=\.))"
TERM_END = r"(?![\w+#])"


@lru_cache(maxsize=1)
def _patterns() -> tuple[tuple[str, re.Pattern[str]], ...]:
    dictionary: dict[str, dict[str, Any]] = json.loads(DICTIONARY_PATH.read_text(encoding="utf-8"))
    patterns: list[tuple[str, re.Pattern[str]]] = []
    for slug, entry in dictionary.items():
        flags = re.ASCII | (0 if entry.get("caseSensitive") else re.IGNORECASE)
        source = f"{TERM_START}(?:{'|'.join(entry['match'])}){TERM_END}"
        patterns.append((slug, re.compile(source, flags)))
    return tuple(patterns)


def known_slugs() -> frozenset[str]:
    return frozenset(slug for slug, _ in _patterns())


def tag_technologies(text: str) -> list[str]:
    """Every technology the text mentions, the earliest mention first."""
    found: list[tuple[int, str]] = []
    for slug, pattern in _patterns():
        match = pattern.search(text)
        if match:
            found.append((match.start(), slug))
    return [slug for _, slug in sorted(found)]


def technology_spans(text: str) -> list[tuple[int, int]]:
    """Where every mention of a technology starts and ends (every mention, not only the first)."""
    return [m.span() for _, pattern in _patterns() for m in pattern.finditer(text)]


def technology_mentions(text: str, also: Iterable[str] = frozenset()) -> list[tuple[int, int, str]]:
    """Every mention of a technology, in order: where it starts and ends, and its slug. Of two that
    overlap the longer one counts ("React Native", not React in it). `also`: frameworks to find by
    any name (`framework_names`)."""
    found = [(*m.span(), slug) for slug, pattern in _patterns() for m in pattern.finditer(text)]
    names = _framework_names()
    found += [(*m.span(), slug) for slug in also for m in names[slug].finditer(text)]
    kept: list[tuple[int, int, str]] = []
    for start, end, slug in sorted(found, key=lambda m: (m[0], -m[1])):
        if not kept or start >= kept[-1][1]:
            kept.append((start, end, slug))
    return kept


@lru_cache(maxsize=1)
def built_on() -> dict[str, frozenset[str]]:
    """What each framework or library is built on ("spring": Java and Kotlin): knowing that is not
    knowing the framework (#357)."""
    dictionary: dict[str, dict[str, Any]] = json.loads(DICTIONARY_PATH.read_text(encoding="utf-8"))
    return {
        slug: frozenset(entry["builtOn"])
        for slug, entry in dictionary.items()
        if entry.get("builtOn")
    }


@lru_cache(maxsize=1)
def _framework_names() -> dict[str, re.Pattern[str]]:
    dictionary: dict[str, dict[str, Any]] = json.loads(DICTIONARY_PATH.read_text(encoding="utf-8"))
    patterns: dict[str, re.Pattern[str]] = {}
    for slug in built_on():
        names: list[str] = [*dictionary[slug]["match"]]
        label = str(dictionary[slug]["label"])
        if slug not in tag_technologies(label):
            # "Spring" and "Express", which the dictionary leaves alone
            names.append(re.escape(label))
        # "Spring 2027" is a season
        source = rf"{TERM_START}(?:{'|'.join(names)}){TERM_END}(?!\s+20\d\d)"
        patterns[slug] = re.compile(source, re.ASCII | re.IGNORECASE)
    return patterns


def framework_names(text: str) -> set[str]:
    """The frameworks `text` names in any case or by their label alone: "Java Spring",
    "Ruby on rails". Only for a line known to be about skills: elsewhere "spring" is a season and
    "express" a verb, so jobs are not tagged by these."""
    return {slug for slug, pattern in _framework_names().items() if pattern.search(text)}


def technology_as_written(slug: str, text: str) -> str:
    """The words the text first names a technology with ("Spring Boot" for `spring`), or ""."""
    match = next((p.search(text) for s, p in _patterns() if s == slug), None)
    return match.group(0) if match else ""


def without_technologies(text: str) -> str:
    """The text with every technology name it mentions taken out: "AWS Lambda" leaves "Lambda",
    "Postgres" leaves nothing."""
    for _, pattern in _patterns():
        text = pattern.sub(" ", text)
    return " ".join(text.split())


@lru_cache(maxsize=1)
def _labels() -> dict[str, str]:
    dictionary: dict[str, dict[str, Any]] = json.loads(DICTIONARY_PATH.read_text(encoding="utf-8"))
    return {slug: str(entry.get("label") or slug) for slug, entry in dictionary.items()}


def technology_label(slug: str) -> str | None:
    """The name people write ("Kubernetes" for `kubernetes`), or None for an unknown slug."""
    return _labels().get(slug)
