"""When a role was held, and whether a sentence says so (#318).

A letter said "I have been a Programming Tutor at <college> since November 2024" of a job that had
ended two months before: every word of it is in the resume, so no fact check saw it. Code reads the
end date of a role (`has_ended`) and puts a sentence that says an ended role is current in the
past, with the dates the resume gives (`in_past`), so a true sentence isn't lost over its tense.
"""

import re
from collections.abc import Callable
from datetime import date

_MONTHS = [
    "january",
    "february",
    "march",
    "april",
    "may",
    "june",
    "july",
    "august",
    "september",
    "october",
    "november",
    "december",
]
_MONTH = (
    r"(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?"
    r"|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?"
)
_YEAR = r"(?:19|20)\d\d"
# "Nov 2024", "November, 2024", "11/2024", "2024-11", "Summer 2024", "2024"
DATE = (
    rf"(?:(?:{_MONTH}|spring|summer|autumn|fall|winter),?\s+{_YEAR}|\d{{1,2}}/{_YEAR}"
    rf"|{_YEAR}-(?:0[1-9]|1[0-2])(?!\d)|{_YEAR})"
)
_OPEN_END = r"(?:present|current(?:ly)?|now|today|ongoing|date)"
# "Nov 2024 – Oct 2026", "2021 to present"
RANGE = re.compile(
    rf"\(?\b(?P<start>{DATE})\s*(?:[-–—]+|to|until|till)\s*(?P<end>{DATE}|{_OPEN_END})\b\)?", re.I
)
_MONTH_YEAR = re.compile(rf"\b({_MONTH}),?\s+({_YEAR})\b", re.I)
_NUMERIC = re.compile(rf"\b(\d{{1,2}})/({_YEAR})\b|\b({_YEAR})-(0[1-9]|1[0-2])(?!\d)")
_YEAR_ONLY = re.compile(rf"\b({_YEAR})\b")


def month_and_year(text: str) -> tuple[int | None, int] | None:
    """The date a text gives: (11, 2024) for "Nov 2024", (None, 2024) for "2024" and "Summer
    2024", None for one that gives no year."""
    if match := _MONTH_YEAR.search(text):
        name = match[1].casefold().rstrip(".")
        return next(n for n, m in enumerate(_MONTHS, 1) if m.startswith(name[:3])), int(match[2])
    if match := _NUMERIC.search(text):
        month, year = (match[1], match[2]) if match[1] else (match[4], match[3])
        return (int(month), int(year)) if 1 <= int(month) <= 12 else (None, int(year))
    if match := _YEAR_ONLY.search(text):
        return None, int(match[1])
    return None


def has_ended(end: str, today: date) -> bool:
    """Whether a role with this end date is over. Only when it is sure: not for "Present", no
    date, a date to come, this month, or this year with no month."""
    if re.search(rf"\b{_OPEN_END}\b", end, re.I):
        return False
    found = month_and_year(end)
    if found is None:
        return False
    month, year = found
    if month is None:
        return year < today.year
    return (year, month) < (today.year, today.month)


def spelled_out(text: str) -> str:
    """A date as a letter writes it: "October 2026" for "Oct 2026" and "10/2026"."""
    found = month_and_year(text)
    if found is None or found[0] is None:
        return " ".join(text.split())
    return f"{_MONTHS[found[0] - 1].capitalize()} {found[1]}"


# --- A sentence that says a role is current ----------------------------------------------------

_SOFTLY = r"(?:(?:currently|presently|now|also|still)\s+)*"
_HAVE = r"\bI(?:\s+have|['’]ve)\s+(?:(?:also|currently|since)\s+)*"
_AM = r"\bI(?:\s+am|['’]m)\s+"
# What follows "I have been" or "I am" in a sentence about a job. "I have been awarded" and "I am
# excited to" say nothing of one
_JOB = (
    r"(?=(?:an?|the|with|at|employed|working|serving|teaching|tutoring|building|developing"
    r"|training|leading|helping|supporting|running|managing|writing)\b)"
)
_SINCE = re.compile(rf"\b(?P<since>since)\s+(?P<date>{DATE})", re.I)
# A sentence that gives an end of its own ("I have been a Barista from 2021 to 2024") says the
# role is over, in the wrong tense
_BEEN = re.compile(rf"{_HAVE}been\s+{_SOFTLY}{_JOB}", re.I)
_IS = re.compile(rf"{_AM}{_SOFTLY}{_JOB}", re.I)
_WORK = re.compile(
    rf"\bI\s+{_SOFTLY}(?P<verb>work|serve|teach|tutor|train|help)\s+(?=as\b|at\b|for\b|with\b)",
    re.I,
)
_HELD = re.compile(rf"{_HAVE}(?P<verb>worked|served|held|taught|tutored|trained)\b", re.I)
_MY_CURRENT = re.compile(
    r"\b(my)\s+(?:current|present)\s+(?=role|job|position|work|employer)", re.I
)
_CURRENTLY = re.compile(r"\b(?:currently|presently|at present|to this day)\b,?\s*", re.I)
_PAST = {"teach": "taught"}


def _same_date(first: str, second: str) -> bool:
    a, b = month_and_year(first), month_and_year(second)
    if a is None or b is None or a[1] != b[1]:
        return False
    return a[0] is None or b[0] is None or a[0] == b[0]


_CLAUSE_END = re.compile(
    r"[,;:]|\.\s|\s(?:and|but|who|where|which|while|that|after|before)\s", re.I
)


def _is_about(match: re.Match[str], text: str, start: str, employer: re.Pattern[str]) -> bool:
    """Whether a "I have been", "I am" or "currently" is about the role: its employer follows in
    the same clause, or "since" and the day the role began follow. "I am a graduate who tutored at
    X" and "I am a Frontend Developer" (a profession, not a job) aren't."""
    rest = text[match.end() :]
    clause = _CLAUSE_END.split(rest, maxsplit=1)[0]
    if employer.search(clause):
        return True
    since = _SINCE.search(rest)
    return since is not None and _same_date(since["date"], start)


_TO_PAST: tuple[tuple[re.Pattern[str], Callable[[re.Match[str]], str]], ...] = (
    (_BEEN, lambda _: "I was "),
    (_IS, lambda _: "I was "),
    (_HELD, lambda m: f"I {m['verb']}"),
    (_WORK, lambda m: f"I {_past(m['verb'])} "),
    (_MY_CURRENT, lambda m: f"{m[1]} "),
    (_CURRENTLY, lambda _: ""),
)


def in_past(text: str, start: str, end: str, employer: re.Pattern[str]) -> str | None:
    """A sentence about an ended role, in the past when it says the role is current: "I have been
    a Tutor at X since November 2024" becomes "I was a Tutor at X from November 2024 to October
    2026", with the role's own dates. The same text when it says no such thing, and None when it
    does in a way that can't be put right. `employer` finds the role's employer in a text."""

    for pattern, past in _TO_PAST:
        spans = [m for m in pattern.finditer(text) if _is_about(m, text, start, employer)]
        for match in reversed(spans):
            text = text[: match.start()] + past(match) + text[match.end() :]

    def from_to(match: re.Match[str]) -> str:
        if not _same_date(match["date"], start):
            return match[0]
        word = "From" if match["since"][0].isupper() else "from"
        return f"{word} {spelled_out(match['date'])} to {spelled_out(end)}"

    # "an API used since 2022" is about the API: only a "since" that opens the sentence, or that
    # goes with the "I was" and "I worked" above
    first = _SINCE.search(text)
    if first is not None and (
        _FIRST_PERSON_PAST.search(text[: first.start()]) or first.start() < 2
    ):
        text = _SINCE.sub(from_to, text)
        if _SINCE.search(text):
            return None
    return text[:1].upper() + text[1:]


_FIRST_PERSON_PAST = re.compile(r"\bI\s+(?:was|worked|served|held|taught|tutored|trained)\b")


def _past(verb: str) -> str:
    verb = verb.casefold()
    return _PAST.get(verb) or (f"{verb}d" if verb.endswith("e") else f"{verb}ed")


# --- A present verb about ended work -----------------------------------------------------------

_IRREGULAR = {
    "built": "build",
    "wrote": "write",
    "led": "lead",
    "ran": "run",
    "taught": "teach",
    "made": "make",
    "kept": "keep",
    "drove": "drive",
    "grew": "grow",
    "held": "hold",
    "gave": "give",
    "won": "win",
    "sold": "sell",
    "rewrote": "rewrite",
    "rebuilt": "rebuild",
    "oversaw": "oversee",
    "took": "take",
}
_PRESENT = re.compile(r"\bI\s+((?:(?:also|currently|now|still)\s+)*)([a-z]+)\b")


def _bases(past: str) -> set[str]:
    """What a verb in the past may be in the present: "debugged" is "debug", "used" is "use"."""
    if past in _IRREGULAR:
        return {_IRREGULAR[past]}
    if not past.endswith("ed") or len(past) < 5:
        return set()
    stem = past[:-2]
    found = {stem, past[:-1]}
    if stem.endswith("i"):
        found.add(f"{stem[:-1]}y")
    if len(stem) > 2 and stem[-1] == stem[-2]:
        found.add(stem[:-1])
    return found


def present_as_past(text: str, lines: str) -> str:
    """ "I tutor 12 students" as "I tutored 12 students" when the ended role's own lines say
    "Tutored". A verb the lines have in the present too, or not at all, stays."""
    words = set(re.findall(r"[a-z]+", lines.casefold()))
    past = {base: word for word in sorted(words) for base in _bases(word)}

    def change(match: re.Match[str]) -> str:
        verb = match[2]
        if verb in words or verb not in past:
            return match[0]
        also = "also " if "also" in match[1] else ""
        return f"I {also}{past[verb]}"

    return _PRESENT.sub(change, text)
