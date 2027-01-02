"""Which role or project each part of a letter's sentence is about (#413).

`Entries.elsewhere` finds a fact of one entry told of another, when it knows what a text is about.
A sentence that names two ("In my TripBoard project I built an agent on PostgreSQL, and in my
LeafGuide project I shipped an assistant") was checked against both together, so the one's database
passed as the other's. One that names none ("I also connected it to PostgreSQL") wasn't checked.

`sentence_parts` cuts a sentence where its words show that the next entry's part starts. Where they
don't ("Across TripBoard and LeafGuide I used Kotlin and SQLite"), the part is about them all, and
only a fact neither has is wrong. `goes_on` says whether a sentence with no name tells more of the
work before it, or of other work.
"""

import re
from collections.abc import Sequence
from dataclasses import dataclass

from codehired_agent.claims import (
    NUMBER_WORDS,
    Problem,
    Source,
    content_words,
    numbers,
    plain_characters,
    skills,
)
from codehired_agent.entries import Entries, Entry
from codehired_agent.sentences import has_clause


@dataclass(frozen=True)
class Mention:
    """Where a sentence names an entry, or several in one list ("TripBoard and LeafGuide")."""

    start: int
    end: int
    about: tuple[Entry, ...]


@dataclass(frozen=True)
class Part:
    start: int
    end: int
    # The roles, schools and projects it is about: none when its words don't say
    about: tuple[Entry, ...] = ()
    # What of it is surely about them
    told: str = ""
    # It names one itself. If not, it goes on about the part before, and goes when that one goes
    named: bool = False


_IN = r"(?:in|at|for|on|during|with|from)"
_MY = r"(?:(?:my|the|our)\s+)?"
_PROJECT = r"(?:['’]s)?(?:\s+(?:side\s+)?(?:project|app|role))?"
# Between two names of one list
_LISTED = re.compile(
    rf"{_PROJECT}s?\s*(?:,|&|/|\band\b|\bor\b|\bas well as\b|,\s*and\b)\s*(?:{_IN}\s+)?{_MY}", re.I
)
# What may part two clauses
_BREAK = re.compile(
    r"(?:;|,?\s+(?:and|but|while|whereas|then|plus)(?:\s+(?:then|also|later))?\b,?|,)\s+", re.I
)
_PLACE = re.compile(rf"(?:{_IN}\s+{_MY}|as\s+an?\s+)$", re.I)
_LEAD = re.compile(r"^(?:while|whereas)\s+", re.I)
# One fact said of several entries: no part of the sentence is about one of them alone
_OF_ALL = re.compile(
    r"\b(?:both|same|similar(?:ly)?|likewise|respectively|together|combined|either|neither"
    r"|(?:these|those|all|two|three) (?:\w+ )?(?:projects|roles|jobs|apps))\b"
    # Not "the clause behind each answer"
    r"|\beach\b(?=\s+(?:of|with|in|on|us(?:es?|ed|ing)|has|had|have|runs?|ran)\b|\W*$)",
    re.I,
)
# What ends a sentence and may be about all of it: ", using TypeScript", ", which taught me Go"
_ENDS_WITH = re.compile(r",\s+(?:(?:and|all|thus|thereby)\s+)?(?:which\b|all\b|\w+ing\b).*$", re.I)
# "TripBoard and LeafGuide projects (both use PostgreSQL)": what is said of each of them (#418)
_EACH_DOES = re.compile(
    r"(?:\s+(?:side\s+)?(?:projects|apps|applications|services|tools|systems|scripts))?"
    r"\s+(?:(?P<each>both|each|all)\s+|(?:now|also|still)\s+)*"
    r"(?:use|need|run|include|combine|require|rely|depend)\b",
    re.I,
)
_THAT_WORK = re.compile(r"\b(?:it|its|there|them)\b", re.I)


def _mentions(text: str, entries: Entries) -> list[Mention]:
    """The entries a sentence names, in order; two that stand in one list as one."""
    found: list[Mention] = []
    for entry in entries.named(text):
        found += [Mention(*span, (entry,)) for span in entries.spans(entry, text)]
    found.sort(key=lambda m: (m.start, -m.end))
    merged: list[Mention] = []
    for one in found:
        last = merged[-1] if merged else None
        if last and (one.start < last.end or _LISTED.fullmatch(text[last.end : one.start])):
            about = tuple(dict.fromkeys([*last.about, *one.about]))
            merged[-1] = Mention(last.start, max(last.end, one.end), about)
        else:
            merged.append(one)
    return merged


def _several(mentions: Sequence[Mention], entries: Entries) -> bool:
    """Whether they name more than one employer, school or project."""
    about = [e for m in mentions for e in m.about]
    return any(e not in entries.same_employer(about[0]) for e in about)


def _starts(text: str, mentions: Sequence[Mention]) -> list[tuple[int, int]]:
    """Where a clause of its own ends, and where the next starts."""
    found: list[tuple[int, int]] = []
    for match in _BREAK.finditer(text):
        before, rest = text[: match.start()], text[match.end() :]
        if before.count("(") > before.count(")") or not has_clause(_LEAD.sub("", before)):
            continue
        name = next((m for m in mentions if m.start >= match.end()), None)
        lead = text[match.end() : name.start] if name else ""
        after = text[name.end :] if name else ""
        only_comma = match[0].strip() == ","
        # "in TripBoard", "in my earlier role at Hooli, I", "as a Junior Developer at Hooli, I"
        place = re.fullmatch(rf"(?:{_IN}\s+{_MY}|as\s+an?\s+)", lead, re.I) or (
            re.fullmatch(rf"(?:{_IN}|as)\s+(?:[\w'’-]+\s+){{1,6}}", lead, re.I)
            and re.match(rf"{_PROJECT},?\s+I\b", after, re.I)
        )
        if place:
            # ", in TripBoard," may close what was said; "and in TripBoard" opens the next
            opens = not only_comma or bool(re.match(rf"{_PROJECT},?\s+I\b", after))
        elif name and re.fullmatch(_MY, lead, re.I):
            # "while LeafGuide is an assistant", not "TripBoard, an agent, and LeafGuide, an app"
            opens = not re.match(rf"{_PROJECT}\s*,", after) and has_clause(rest)
            opens = opens and (not only_comma or bool(_LEAD.match(text)))
        else:
            opens = not only_comma and bool(re.match(r"I\b", rest))
        if opens:
            found.append((match.start(), match.end()))
    return found


def _after_names(
    text: str, start: int, end: int, mentions: Sequence[Mention]
) -> list[tuple[int, int]]:
    """Where "I built A in TripBoard and B in LeafGuide" parts: after each name. Nowhere unless
    every name there stands at the end of what is said of it."""
    found: list[tuple[int, int]] = []
    for n, name in enumerate(mentions):
        if not _PLACE.search(text[start : name.start]):
            return []
        after = re.compile(_PROJECT, re.I).match(text, name.end, end)
        stop = after.end() if after else name.end
        if n == len(mentions) - 1:
            return found if re.fullmatch(r"\W*", text[stop:end]) else []
        link = _BREAK.match(text, stop, end)
        # A name that opens its clause has what is said of it after
        opens = not has_clause(_LEAD.sub("", text[start if not found else found[-1][1] : stop]))
        if link is None or (opens and not found):
            return []
        found.append((stop, link.end()))
    return []


def sentence_parts(text: str, entries: Entries) -> list[Part]:
    """The parts of a sentence that names several entries, each with what it is about; one part
    when nothing shows where the one ends and the other starts."""
    mentions = _mentions(text, entries)
    whole = [Part(0, len(text))]
    if not mentions or not _several(mentions, entries) or _OF_ALL.search(text):
        return whole
    cuts = _starts(text, mentions)
    edges = [(0, 0), *cuts, (len(text), len(text))]
    spans: list[tuple[int, int]] = []
    for (_, start), (end, _) in zip(edges, edges[1:], strict=False):
        inside = [m for m in mentions if start <= m.start < end]
        late = _after_names(text, start, end, inside) if _several(inside, entries) else []
        ends = [(start, start), *late, (end, end)]
        spans += [(b, c) for (_, b), (c, _) in zip(ends, ends[1:], strict=False)]
    parts: list[Part] = []
    for n, (start, end) in enumerate(spans):
        inside = [m for m in mentions if start <= m.start < end]
        told = text[start:end]
        if inside and not _several(inside, entries):
            about = tuple(dict.fromkeys(e for m in inside for e in m.about))
            # "Using Python, I built A in TripBoard and B in LeafGuide": Python is both's
            opening = re.match(r"[^,]*,\s+(?=I\b)", told)
            if n == 0 and opening and inside[0].start >= opening.end():
                told = told[opening.end() :]
            if n == len(spans) - 1:
                told = _ENDS_WITH.sub("", told)
            parts.append(Part(start, end, about, told, named=True))
            continue
        if not inside and parts and (_THAT_WORK.search(told) or n < len(spans) - 1):
            # "..., and I moved it to Go, and at Osprey Clinics..."
            about = parts[-1].about
        else:
            about = ()
        parts.append(Part(start, end, about, told if about else ""))
    return parts if len(parts) > 1 else whole


def _whole_numbers(text: str, found: Sequence[Problem]) -> list[Problem]:
    """Without the 2 of "two hundred ten", which the reading of numbers takes for a fact."""
    words = "|".join(NUMBER_WORDS)
    spelled = [
        m[0].casefold()
        for m in re.finditer(rf"\b(?:{words})(?:[\s-]+(?:and\s+)?(?:{words}))+\b", text, re.I)
    ]
    inside = {NUMBER_WORDS[w] for s in spelled for w in re.split(r"[\s-]+", s) if w in NUMBER_WORDS}
    return [p for p in found if p.kind != "number" or p.value not in inside]


def moved(
    text: str,
    about: Sequence[Entry],
    entries: Entries,
    answers: Sequence[Source] = (),
    extra: Sequence[str] = (),
) -> list[Problem]:
    """The facts a text tells of `about` that are another entry's."""
    homes = list(dict.fromkeys(e for one in about for e in entries.same_employer(one)))
    return _whole_numbers(text, entries.elsewhere(text, homes, answers, extra))


def _not_of_each(
    text: str, entries: Entries, answers: Sequence[Source], extra: Sequence[str]
) -> "Wrong | None":
    """What "my TripBoard and LeafGuide projects use PostgreSQL" gives the one that hasn't it. Of
    "use TypeScript and PostgreSQL" each needs only one of them, unless "both" says otherwise."""
    for name in _mentions(text, entries):
        does = _EACH_DOES.match(text, name.end)
        if does is None or not _several([name], entries):
            continue
        end = next((m.start() for m in _BREAK.finditer(text, does.end()) if _opens(text, m)), None)
        told = text[does.end() : end]
        said = len(skills(told)) + len(numbers(told))
        for entry in name.about:
            facts = moved(told, [entry], entries, answers, extra)
            if facts and (does["each"] or len(facts) >= said):
                return Wrong(text[name.start : end].strip(" ,;."), entry, facts)
    return None


def _opens(text: str, link: re.Match[str]) -> bool:
    return ";" in link[0] or re.match(rf"(?:I|my|the|{_IN})\b", text[link.end() :]) is not None


@dataclass(frozen=True)
class Wrong:
    """A part that gives its entry what another did."""

    part: str
    about: Entry
    facts: list[Problem]


def without_moved(
    text: str,
    entries: Entries,
    answers: Sequence[Source] = (),
    extra: Sequence[str] = (),
    of_job: Sequence[str] = (),
) -> tuple[str, list[Wrong]]:
    """A sentence about several entries without the parts that give one of them what another did,
    and those parts. "" when no part is left."""
    if len(plain_characters(text)) != len(text):
        return text, []
    if shared := _not_of_each(text, entries, answers, extra):
        return "", [shared]
    wrong: list[Wrong] = []
    kept: list[Part] = []
    gone = False
    parts = sentence_parts(text, entries)
    for part in parts:
        told = part.told
        for words in of_job:
            told = told.replace(words, "", 1)
        # A school is not where work was done: `_in_its_place` reads those
        work = bool(part.about) and all(e.kind != "education" for e in part.about)
        facts = moved(told, part.about, entries, answers, extra) if work else []
        if facts:
            words = text[part.start : part.end].strip(" ,;")
            wrong.append(Wrong(words, part.about[0], facts))
        gone = bool(facts) or (gone and not part.named)
        if not gone:
            kept.append(part)
    if not wrong:
        return text, []
    if not kept:
        return "", wrong
    # Each part with the words that join it to the one before, but the first
    left = text[kept[0].start : kept[0].end]
    for part in kept[1:]:
        before = parts[parts.index(part) - 1]
        left += text[before.end : part.end]
    left = _LEAD.sub("", left).strip(" ,;")
    left = left[:1].upper() + left[1:]
    return left if left.endswith((".", "!", "?")) else f"{left}.", wrong


# --- A sentence that names no entry ------------------------------------------------------------

# It points at the work before it: "It answers in...", "This agent runs on...", "I moved it to..."
_POINTS_BACK = re.compile(
    r"^(?:(?:and|but|so|also|then|later)\s*,?\s+)?"
    r"(?:(?:it|this|that|there|in (?:that (?:role|job|project)|this project))\b"
    r"|I\s+(?:\w+\s+){1,3}(?:it|them)\b|(?:its|the same)\s)",
    re.I,
)
# About the candidate as a whole, not about one piece of work
_IN_GENERAL = re.compile(
    r"\b(?:my|this|that)\s+(?:[\w.+#-]+\s+){0,3}(?:experience|background|skills?|skillset|toolkit"
    r"|stack|knowledge|work|projects|roles|career|certifications?|training|studies|degree)\b"
    r"|\b(?:these|those|such|other|another|all my|personal|recent|past|previous)\b"
    # What the candidate wants to do
    r"|\b(?:would|will|want|hope|eager|excited|why)\b|['’]d\b",
    re.I,
)
_DID = re.compile(r"^I\s+(?:(?:also|then|later|next|first|\w+ly)\s+)*(?P<verb>[\w-]+)", re.I)
_SAYS_MORE = re.compile(r"^I\s+(?:also|then)\b", re.I)
_NO_DEED = frozenset(
    """
    am have hold know use bring enjoy love want would will can could like hope believe look earned
    graduated studied completed received speak understand work build write
    """.split()  # noqa: SIM905
)
# Words that say nothing of which work it is
_ANY_WORK = frozenset(
    """
    also then later next with built build wrote made used using added created developed worked
    designed implemented set ran the that which who where while when app project
    """.split()  # noqa: SIM905
)


@dataclass(frozen=True)
class GoesOn:
    # Facts it tells of the work before it that are another's
    facts: list[Problem]
    # The one other entry it tells of, when it is that
    other: Entry | None = None


def goes_on(
    text: str,
    before: Sequence[Entry],
    entries: Entries,
    answers: Sequence[Source] = (),
    extra: Sequence[str] = (),
) -> GoesOn:
    """What a sentence that names no entry says after one about `before`: nothing wrong, facts
    another entry has, or other work. When its words don't tell which, nothing."""
    nothing = GoesOn([])
    if not before or any(e.kind == "education" for e in before):
        return nothing
    points_back = _POINTS_BACK.match(text) is not None
    deed = tells_a_deed(text)
    if _IN_GENERAL.search(text) or not (points_back or deed or text.startswith("The ")):
        return nothing
    facts = moved(text, before, entries, answers, extra)
    if not facts:
        return nothing
    if points_back:
        return GoesOn(facts)
    words = _told(text, facts)
    home = words & _words_of(before, entries)
    others = {
        e.name or e.id: e
        for e in entries.all
        if e.kind != "education"
        and e not in [h for b in before for h in entries.same_employer(b)]
        and not set(facts) & set(moved(text, [e], entries, answers, extra))
    }
    theirs = words & _words_of([*others.values()], entries)
    if deed and len(others) == 1 and len(theirs) > len(home):
        return GoesOn([], next(iter(others.values())))
    if home - theirs or (_SAYS_MORE.match(text) and words and not theirs and len(others) == 1):
        return GoesOn(facts)
    return nothing


def tells_a_deed(text: str) -> bool:
    """ "I moved exports to Go", not "I have used Go" or "I know Go", which place no work."""
    did = _DID.match(text)
    return did is not None and did["verb"].casefold() not in _NO_DEED


def _told(text: str, facts: Sequence[Problem]) -> set[str]:
    """The words that say what was done, without the facts looked for."""
    named = {w for p in facts for w in content_words(p.value)}
    return content_words(plain_characters(text)) - _ANY_WORK - named


def _words_of(about: Sequence[Entry], entries: Entries) -> set[str]:
    lines = [
        s.text for one in about for e in entries.same_employer(one) for s in entries.sources(e)
    ]
    return content_words(plain_characters("\n".join(lines)))
