"""What a result is credited to (#405).

A resume says "Designed a 30-task eval: revised tool schemas raised first-tool choice from 60% to
88%". A letter said "I added a 30-task eval that raised first-tool choice from 60% to 88%". Every
number, name and skill is the line's, so no other check of code objects, and the verifier passed it.
But the schemas raised the score, and the eval only measured it.

`wrong_cause` reads what a sentence says brought a result about (`causes`), and what the line that
gives the result says. It objects when

* the sentence credits an eval, a test or a benchmark, which measure, and the line doesn't;
* the line names a cause, and the sentence credits other work of the resume with none of its words.

A cause in words the resume has nowhere is a rewording or an invention: the verifier's to tell.

`without_credit` takes such a credit out of a letter's sentence and leaves what the candidate did
before and after it (#409).
"""

import re
from collections.abc import Sequence
from dataclasses import dataclass

from codehired_agent.claims import numbers, plain_characters
from codehired_agent.letters import stems
from codehired_agent.sentences import has_clause

WRONG_CAUSE = 'Your resume doesn\'t say that this brought the result: "{words}".'

# What brings a result about, as "raised", "raising", "raises" or "raise"
_CHANGES = (
    ("rais", "e|ed|es|ing"),
    ("lift", "|ed|s|ing"),
    ("increas", "e|ed|es|ing"),
    ("improv", "e|ed|es|ing"),
    ("boost", "|ed|s|ing"),
    ("push", "|ed|es|ing"),
    ("reduc", "e|ed|es|ing"),
    ("lower", "|ed|s|ing"),
    ("decreas", "e|ed|es|ing"),
    ("slash", "|ed|es|ing"),
    ("halv", "e|ed|es|ing"),
    ("doubl", "e|ed|es|ing"),
    ("tripl", "e|ed|es|ing"),
    ("sav", "e|ed|es|ing"),
    ("shorten", "|ed|s|ing"),
    ("cut", "|s|ting"),
    ("br", "ing|ought|ings|inging"),
    ("t", "ake|ook|akes|aking"),
    ("mov", "e|ed|es|ing"),
    ("driv", "e|es|ing"),
    ("drop", "|ped|s|ping"),
    ("shr", "ink|ank|inks|inking"),
)
_CHANGE = "(?:" + "|".join(rf"{stem}(?:{ends})" for stem, ends in _CHANGES) + ")"
# "from 60% to 88%", "by 40%", "to 50 minutes": the result, in the same part of the sentence
_RESULT = re.compile(
    r"\bfrom\s+(?:about\s+|around\s+|roughly\s+)?\S*\d[^;:]*?\bto\s+\S*\d\S*|\bby\s+(?:about\s+|over\s+)?\S*\d\S*"
    r"|\bto\s+\S*\d\S*|\bin half\b|\d+(?:\.\d+)?\s?%",
    re.I,
)
_VERB = re.compile(rf"\b(?P<verb>{_CHANGE})\b", re.I)
# What went up or down by itself: "accuracy rose by 12 points after re-labeling 900 photos"
_MOVED = re.compile(
    r"\b(?:rose|fell|grew|went|climbed|dropped|improved|increased|decreased)\b", re.I
)
_BY = re.compile(r"\b(?:by|through|thanks to|after|once)\s+(?P<how>[a-z][^;:]*)$")
# "with better validation", not "with no downtime" or "with a team of 3"
_WITH = re.compile(
    r"^\s*with\s+(?!(?:no|zero|little|minimal|fewer|less|my|two|three|four|five|\d+|(?:an?|the)\s+"
    r"(?:[\w-]+\s+)?(?:team|colleague|partner|classmate|budget))\b)(?P<how>[a-z][^;:]*)$",
    re.I,
)
_PART = re.compile(r"\s*[;:]\s+|\s+[–—-]\s+|(?<=[.!?])\s+")
_MEASURES = re.compile(
    r"\b(?:evals?|evaluations?|benchmarks?|tests?|test suites?|testing|harness(?:es)?|scorecards?"
    r"|surveys?|measurements?|metrics?|(?:question|task|test|eval|evaluation|held[- ]out|golden"
    r"|validation|labell?ed) sets?|\d+-(?:question|task|case|example|sample|prompt|photo)s?)\b",
    re.I,
)
# Where one piece of work ends and the next starts
_AND = re.compile(
    r"\s*,\s*(?:and\s+)?|\s+(?:and|with|in|on|for|of|to|from|by|at|over|across)\s+", re.I
)
_SUBJECT = re.compile(r"\b(?:I|we)\b(?:\s+(?:also|then|later|have|had))?", re.I)
_POINTS_BACK = re.compile(r"^(?:and\s+|which\s+)?(?:it|this|that|they|these|those|which)\b", re.I)
_LITTLE = frozenset(
    stems("a an the i my we our its their that which it this at in on of for to and")
)


@dataclass(frozen=True)
class Cause:
    """What a text says brought a result about."""

    words: str
    counts: frozenset[str]
    # Where the text credits the result to it: at the "raised" of "an eval that raised...", or the
    # "by" of "raised it by adding an eval"
    start: int = 0


def _plain(text: str) -> str:
    return plain_characters(" ".join(text.split()))


def _work(text: str) -> str:
    """The text after its "At Hooli, I"."""
    ends = [m.end() for m in _SUBJECT.finditer(text)]
    return text[ends[-1] if ends else 0 :].strip(" ,")


_PERCENTS = re.compile(
    r"(?:(?P<low>\d[\d.,]*)\s?%?\s*(?:to|[–-])\s*)?(?P<high>\d[\d.,]*)\s?(?:%|percent\b)", re.I
)


def amounts(text: str) -> set[str]:
    """The numbers of a text, a percentage as one: the 50% of "halved latency" and the 50 of "to 50
    minutes" are two results."""
    text = plain_characters(text)
    found = {
        f"{n}%"
        for match in _PERCENTS.finditer(text)
        for group in match.groups()
        if group
        for n in numbers(group.strip(".,"))
    }
    if re.search(r"\bhalv(?:e|ed|es|ing)\b|\bin half\b", text, re.I):
        found.add("50%")
    return found | numbers(_PERCENTS.sub(" ", text))


def causes(text: str, before: str = "", *, line: bool = False) -> list[Cause]:
    """The causes a text gives for its results. `before`: the sentence that "it" points back to.
    `line`: a line of the resume, whose "Cut errors by 18% with better validation" gives one too."""
    found: list[Cause] = []
    text = _plain(text)
    parts = [p for p in _PART.split(text) if p.strip()]
    at = 0
    for n, part in enumerate(parts):
        at = text.index(part, at)
        verbs = list(_VERB.finditer(part))
        for verb in verbs:
            after = next((v.start() for v in verbs if v.start() > verb.start()), None)
            told = part[verb.end() : after]
            result = _RESULT.search(told)
            if result is None or not (counts := amounts(result[0])):
                continue
            head = part[: verb.start()]
            words = _cause(head, verb["verb"])
            start = at if _BY_FIRST.match(head.rstrip()) else at + verb.start()
            if words and _MOVED.fullmatch(verb["verb"]) and result.start() <= 1:
                # "Accuracy improved from 60% to 88%": what changed, not what changed it
                words = None
            if words is not None and _POINTS_BACK.match(words):
                words = parts[n - 1] if n else before
                words = _work(words)
            if not words:
                # "I raised it from 60% to 88% by revising the schemas"
                rest = part[verb.end() + result.end() :]
                by = _BY.search(rest) or (_WITH.search(rest) if line else None)
                words = by["how"] if by else None
                start = at + verb.end() + result.end() + (by.start() if by else 0)
            if words and _said(words):
                found.append(Cause(words.strip(" ,."), frozenset(counts), start))
        for moved in _MOVED.finditer(part):
            told = part[moved.end() :]
            result = _RESULT.search(told)
            by = _BY.search(told[result.end() :]) if result else None
            if result and by and _said(by["how"]):
                start = at + moved.end() + result.end() + by.start()
                found.append(Cause(by["how"].strip(" ,."), frozenset(amounts(result[0])), start))
        at += len(part)
    return found


# "By adding an eval, I raised..."
_BY_FIRST = re.compile(
    r"^(?:by|through|thanks to|after)\s+(?P<how>[^;:]+?),\s+(?:I|we)(?:\s+(?:also|then|have))?$",
    re.I,
)


def _cause(head: str, verb: str) -> str | None:
    """What stands before a verb as what did it; None when the candidate did."""
    head = head.rstrip()
    if by := _BY_FIRST.match(head):
        return by["how"]
    if _POINTS_BACK.fullmatch(head):
        # "That raised...", of the sentence before
        return head
    if re.search(r"\b(?:that|which|to|and)$", head, re.I) or head.endswith(","):
        linked = re.search(r"[\s,]*\b(?P<how>that|which|to|and)$", head, re.I)
        how = linked["how"].casefold() if linked else ","
        rest = head[: linked.start()] if linked else head.rstrip(" ,")
        if how == "and" and not verb.casefold().endswith("ing"):
            # "I built the eval and raised..." is two things the candidate did
            return None
        return _work(rest)
    if re.search(r"\b(?:by|thereby|thus|while|also|then|I|we|have|had|helped)$", head, re.I):
        # "I raised": the candidate. ", thereby raising": the work before
        return (
            _work(head.rpartition(" ")[0]) if re.search(r"(?:thereby|thus)$", head, re.I) else None
        )
    if verb.casefold().endswith("ing"):
        return None
    # "Revised tool schemas raised...", "..., and the eval raised..."
    subject = re.split(
        r",\s+(?:and\s+|but\s+|so\s+)?|\s+(?:and|but|while|where|when)\s+(?=the\b)", head
    )
    said = subject[-1].strip()
    return None if _SUBJECT.search(said) and not re.search(r"\bthat\b", said) else said or None


def _said(text: str) -> set[str]:
    return {s for s in stems(text) if s not in _LITTLE}


def _only_measures(words: str) -> bool:
    """Whether all that a cause names is something that measures: "a 30-task eval", "designed a
    64-question eval set with blind grading". Not "revised the schemas and added an eval"."""
    if not _MEASURES.search(words):
        return False
    pieces = re.split(r"\s*,\s*(?:and\s+)?|\s+and\s+", words)
    return all(_MEASURES.search(p) or len(p.split()) < 2 for p in pieces)


def wrong_cause(text: str, lines: Sequence[str], before: str = "") -> str:
    """The words `text` credits with a result that its line credits to something else, "" when
    there are none. `lines`: every line and answer of the candidate's."""
    cause = wrong_credit(text, lines, before)
    return cause.words if cause else ""


def wrong_credit(text: str, lines: Sequence[str], before: str = "") -> Cause | None:
    """The first cause a text gives that is not the line's, see `wrong_cause`."""
    for cause in causes(text, before):
        giving = [line for line in lines if cause.counts <= amounts(line)]
        if not giving:
            continue
        given = [c for line in giving for c in causes(line, line=True) if cause.counts & c.counts]
        if _only_measures(cause.words):
            if not any(_MEASURES.search(c.words) for c in given):
                return cause
            continue
        said = _said(cause.words)
        if not given or any(said & _said(c.words) for c in given):
            continue
        theirs = {s for c in given for s in _said(c.words)}
        elsewhere = {s for line in lines for s in stems(line)} - theirs
        if len(said & elsewhere) * 2 >= len(said):
            return cause
    return None


# What ties a result to the work before it: ", which", " that", ", thereby", "; it"
_LINK = re.compile(
    # ", a change that"
    r"(?:,\s+an?\s+\w+(?=\s+(?:that|which)$))?"
    r"(?:[\s,;:–—-]+(?:and|but|so|while|that|which|to|thereby|thus|it|this|they|these|those))*"
    r"[\s,;:–—-]*$",
    re.I,
)
# ", raising it from 58% to 81%, and I added...": what comes next is work of its own
_NEXT_WORK = re.compile(r"(?:,\s+and|;(?:\s+and)?)\s+(?=I\b)")


def without_credit(text: str, cause: Cause) -> tuple[str, str]:
    """A sentence without the result it credits to `cause`, and the words that went: "I added a
    30-task eval that raised..." is "I added a 30-task eval." What the candidate did stays, also
    after the credit. "" when nothing whole is left."""
    text = _plain(text)
    head = text[: cause.start].rstrip()
    kept = _LINK.sub("", head)
    if kept == head and head.endswith(cause.words):
        # "..., and the eval raised": the cause is no work the sentence tells
        kept = _LINK.sub("", head.removesuffix(cause.words))
    kept = kept if has_clause(kept) else ""
    after = _NEXT_WORK.search(text, cause.start)
    cut = text[len(kept) : after.start() if after else None].strip(" ,;")
    if after is None:
        return f"{kept}." if kept else "", cut
    return (kept + text[after.start() :] if kept else text[after.end() :]), cut
