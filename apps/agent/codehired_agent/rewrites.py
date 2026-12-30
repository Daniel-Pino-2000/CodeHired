"""Whether a new wording of a resume line is better than the line (#393).

The checks of claims.py ask whether a line is true. A true line can still be worse: "Built the
booking API in Go" of "Built the booking API in Go with token login, 18 tests and CI". The model
gives such lines often, whatever its prompt says, so code decides, after the model answers. The
user's own line stays unless the new one

* is a complete phrase (`unfinished`),
* keeps everything the line says, not only its numbers and names (`left_out`),
* reads as well as the line does: no technologies piled up, no small words gone (`reads_worse`),
* takes nothing from another line, which would then be said twice (tailor.py checks this),
* and gains something for the job, or for the target jobs (`gains`).

The last is a short list on purpose. Other words for the same thing are no gain: when in doubt, the
line stays, and no suggestion is a good result.
"""

import re
from collections.abc import Sequence, Set
from dataclasses import dataclass

from codehired_agent.claims import (
    content_words,
    numbers,
    open_brackets,
    plain_characters,
    skills,
    without_bullet,
)
from codehired_agent.letters import stems
from codehired_agent.tools.technologies import tag_technologies, technology_spans
from codehired_agent.verbs import base_verb, is_past_verb

# --- Reasons, as the user reads them -----------------------------------------------------------

UNFINISHED = 'It isn\'t a complete line ("{words}"). Your own line stays.'
LEAVES_OUT = (
    'It leaves out "{words}", which your line has, so it would say less than your line does. Your '
    "own line stays."
)
PILED_UP = 'It piles up names ("{words}") where your line reads well. Your own line stays.'
DROPS_SMALL_WORDS = (
    'It drops small words ("{words}") that your line has, and reads worse for it. Your own line '
    "stays."
)
SAYS_TWICE = (
    "It takes {facts} from another line of your resume, which would then say it twice. Your own "
    "line stays."
)
NOT_BETTER = "It says what your line says in other words, no better {goal}. Your own line stays."


@dataclass(frozen=True)
class Goal:
    """What the changes are for: one job, or the target jobs."""

    # The technologies asked for
    technologies: Set[str]
    # "for this job"
    called: str = "for this job"


# --- Words -------------------------------------------------------------------------------------

_TOKEN = re.compile(r"[A-Za-z0-9]+(?:['’.+#-][A-Za-z0-9]+)*[+#]*%?|[^\w\s]")
_ARTICLES = frozenset({"a", "an", "the"})
_GLUE = frozenset(
    """
    a an the and or of for in on at to with from by as into onto across through between within
    around over under via per that which who whom whose where when while is are was were be been
    being has have had it its their this these those i my our we so then also plus than up out off
    s
    """.split()  # noqa: SIM905
)
# No line ends on one of these: "Raised coverage from 20% to", "Built the API with"
_NOT_LAST = frozenset(
    """
    a an the and or but nor of for in at to with from by as into onto across between within via per
    that which who whose while where when because than its their our my your is are was were
    including using used such
    """.split()  # noqa: SIM905
)
# Words a line loses nothing without: they say that there was work, not what it was
_FILLER = frozenset(
    """
    responsible responsibilities duties duty included including tasked charge involved various
    several successfully role order use uses used using utilized utilizing utilize leveraged
    leveraging leverage currently
    """.split()  # noqa: SIM905
)
# Words that say the same in a resume line, each group by its first
_SAME_WORDS = (
    ("cut", "reduce", "lower", "decrease", "shrink", "slash"),
    ("raise", "increase", "grow", "boost", "lift", "improve"),
    ("day", "daily"),
    ("week", "weekly"),
    ("month", "monthly"),
    ("year", "yearly", "annual", "annually"),
    ("every", "each", "all"),
    ("no", "zero", "without"),
    ("handle", "process"),
    ("show", "display"),
    ("replace", "swap"),
    ("move", "migrate", "migration", "port"),
    ("write", "author"),
    ("fix", "resolve", "repair"),
    ("find", "identify", "detect", "discover"),
    ("deploy", "deployment"),
    ("javascript", "js"),
    ("typescript", "ts"),
    ("postgresql", "postgres"),
    ("kubernetes", "k8s"),
)


def _key(word: str) -> str:
    """How a word is compared: "cutting", "cut" and "reduced" are one, "users" and "user" too."""
    word = word.casefold().replace("’", "'").removesuffix("'s")
    if not re.search(r"[a-z]", word):
        return word.rstrip("%")
    key = _bare_key(word)
    return _SAME.get(key, key)


def _bare_key(word: str) -> str:
    word = base_verb(word) or word
    # A word with a digit or a sign ("p95", "C++") has no stem worth taking, and "process" is one
    if re.search(r"[\d+#]", word) or word.endswith("ss"):
        return word
    return "".join(stems(word)) or word


_SAME = {_bare_key(word): _bare_key(group[0]) for group in _SAME_WORDS for word in group}


@dataclass(frozen=True)
class _Word:
    text: str
    start: int
    end: int

    @property
    def plain(self) -> str:
        return self.text.casefold()

    @property
    def is_word(self) -> bool:
        return re.search(r"\w", self.text) is not None


def _tokens(text: str) -> list[_Word]:
    return [_Word(m[0], *m.span()) for m in _TOKEN.finditer(text)]


def _parts(word: str) -> list[str]:
    """ "real-time" as real and time: a new wording may write it either way."""
    return [p for p in re.split(r"[-/]", word) if p]


# "3 million a day" and "3 million each day" are "3 million daily"
_RATE = re.compile(r"\b(?:a|an|each|every|per) (?=(?:hour|day|week|month|year|quarter)\b)", re.I)


def _clean(text: str) -> str:
    return without_bullet(plain_characters(" ".join(text.split()))).strip()


# --- A complete phrase -------------------------------------------------------------------------

_RANGE_AND_NOUN = re.compile(r"\d[\d.,]*%\s+(?P<noun>[a-z][a-z-]*)")


def unfinished(text: str, sources: Sequence[str] = ()) -> str:
    """The words that show a text to be no complete phrase, "" when it is one: it ends on "with" or
    a comma, a bracket never closes, or a word follows a percentage that no source says there
    ("from 52% to 91% data"). For a resume line and for a sentence of the letter."""
    text = _clean(text)
    words = _tokens(text)
    if not any(w.is_word for w in words):
        return text
    if open_brackets(text):
        return text[-40:]
    last = next(w for w in reversed(words) if w.is_word)
    tail = text[last.end :].strip()
    if last.plain in _NOT_LAST or re.match(r"[,;:&/+–—-]", tail):
        return f"... {text[max(last.start - 25, 0) :].split(' ', 1)[-1]}"
    known = {
        k for s in sources for w in _tokens(_clean(s)) for p in _parts(w.text) if (k := _key(p))
    }
    for match in _RANGE_AND_NOUN.finditer(text):
        noun = match["noun"]
        if noun in _GLUE or noun.endswith(("ly", "ing", "ed", "er")) or noun in {"more", "less"}:
            continue
        if sources and not {_key(p) for p in _parts(noun)} & known:
            return match[0]
    return ""


# --- Everything the line says ------------------------------------------------------------------


def left_out(line: str, text: str) -> str:
    """The first words of `line` that `text` no longer says, as the line has them, "" when it says
    them all. Every word that means something counts: "every write waits for the user's
    confirmation" holds no number and no name, and is the strongest part of its line. The line's
    first verb may be another one: the other checks read what a verb claims."""
    line, text = _RATE.sub("", _clean(line)), _clean(text)
    said = {_key(p) for w in _tokens(text) if w.is_word for p in _parts(w.text)}
    said |= {_key(w.text) for w in _tokens(text) if w.is_word}
    named = set(skills(text))
    words = _tokens(line)
    first = next((n for n, w in enumerate(words) if w.is_word), 0)
    verbs = _opens_with_verb(line) and _opens_with_verb(text)
    counts = numbers(text)

    def missing(n: int) -> bool:
        word = words[n]
        if not word.is_word or word.plain in _GLUE or word.plain in _FILLER:
            return False
        if n == first and verbs:
            return False
        # "two" of 2, "2M" of 2 million
        if _key(word.text) in said or ((given := numbers(word.text)) and given <= counts):
            return False
        lost = [p for p in _parts(word.text) if p.casefold() not in _GLUE and _key(p) not in said]
        # "Postgres" for PostgreSQL is the same technology
        slugs = set(tag_technologies(word.text))
        return bool(lost) and not (slugs and slugs <= named)

    gone = [n for n in range(len(words)) if missing(n)]
    if not gone:
        return ""
    # From the first word gone to the last, while what stands between is gone or says nothing
    end = gone[0]
    for n in gone[1:]:
        between = words[end + 1 : n]
        if any(w.plain not in _GLUE and w.is_word for w in between) or len(between) > 3:
            break
        end = n
    return line[words[gone[0]].start : words[end].end]


def _opens_with_verb(text: str) -> bool:
    words = [w for w in _tokens(text) if w.is_word][:2]
    return any(is_past_verb(w.text) or base_verb(w.text) for w in words[:1]) or (
        len(words) > 1 and words[0].plain.endswith("ly") and is_past_verb(words[1].text)
    )


# --- It reads as well --------------------------------------------------------------------------


def piled_up(text: str, sources: Sequence[str]) -> str:
    """Two technologies side by side, with nothing between them, that no source has so: "Python
    FastAPI" of "with Python, FastAPI and MySQL", "AWS Terraform modules"."""
    text = _clean(text)
    known = [" ".join(_clean(s).casefold().split()) for s in sources]
    spans = sorted(technology_spans(text))
    for (start, end), (after, last) in zip(spans, spans[1:], strict=False):
        between = text[end:after]
        if not between or between.strip():
            continue
        pair = text[start:last]
        if set(tag_technologies(text[start:end])) == set(tag_technologies(text[after:last])):
            continue
        if not any(pair.casefold() in k for k in known):
            return pair
    return ""


def small_words_gone(line: str, text: str) -> str:
    """The first article of `line`, with its next word, that `text` has the word without: "Fixed
    race condition" of "Fixed a race condition". "" when none is gone."""
    line, text = _RATE.sub("", _clean(line)), _clean(text)
    before = [w for w in _tokens(line) if w.is_word]
    after = [w for w in _tokens(text) if w.is_word]
    had = sum(w.plain in _ARTICLES for w in before)
    # "the app's API" for "the API of the app": a possessive stands for an article
    has = sum(w.plain in _ARTICLES or w.plain.endswith(("'s", "’s")) for w in after)
    if has >= had:
        return ""
    for word, following in zip(before, before[1:], strict=False):
        if word.plain not in _ARTICLES:
            continue
        for n, one in enumerate(after):
            if _key(one.text) != _key(following.text):
                continue
            if not any(w.plain in _ARTICLES for w in after[max(n - 3, 0) : n]):
                return f"{word.text} {following.text}"
    return ""


def reads_worse(line: str, text: str, sources: Sequence[str]) -> str:
    """Why `text` reads worse than `line`, "" when it doesn't."""
    if pair := piled_up(text, [line, *sources]):
        return PILED_UP.format(words=pair)
    if gone := small_words_gone(line, text):
        return DROPS_SMALL_WORDS.format(words=gone)
    # A line that opens with what was done stays one
    if _opens_with_verb(_clean(line)) and not _opens_with_verb(_clean(text)):
        return UNFINISHED.format(words=" ".join(_clean(text).split()[:4]))
    return ""


# --- What it gains -----------------------------------------------------------------------------

# How far into a line a reader has to go for what the job asks for, and where the new line has it
_LATE, _EARLY = 8, 4
# "Responsible for maintaining the API" as "Maintained the API"
_DUTY = re.compile(
    r"^(?:(?:was|were|been)\s+)?(?:responsible for|tasked with|in charge of|(?:my\s+)?(?:duties|"
    r"responsibilities|role|work)\s+(?:included|involved|was)|charged with)\s+(?P<verb>\w+ing)\b",
    re.I,
)
_CHANGED_KEYS = frozenset(
    _key(w) for w in ("cut", "raise", "halve", "double", "triple", "save", "eliminate", "shorten")
)


def _first_at(text: str, wanted: Set[str]) -> int | None:
    """How many words come before the first technology of `wanted`."""
    for start, end in sorted(technology_spans(text)):
        if set(tag_technologies(text[start:end])) & wanted:
            return len(text[:start].split())
    # "Go" of "in Go for search", which the dictionary leaves out
    return None


def _result_at(text: str) -> int | None:
    """How many words come before the first result: a percentage, or a change from one number to
    another."""
    match = re.search(r"\d+(?:\.\d+)?\s?%|\bfrom\s+(?:[\w.,$]+\s+){1,3}to\s+[\d$]|\bby\s+\d", text)
    return len(text[: match.start()].split()) if match else None


def gains(line: str, text: str, goal: Goal, answers: Sequence[str] = ()) -> bool:
    """Whether `text` says something for the job that `line` doesn't, or says it where a reader
    sees it:

    * a technology the job asks for, or a fact, from one of the user's answers;
    * a technology the job asks for near its start, where the line has it near its end;
    * its result first, where the line has it last;
    * what was done, where the line says who was responsible for it."""
    line, text = _clean(line), _clean(text)
    new = set(skills(text)) - set(skills(line))
    if new & goal.technologies:
        return True
    told = content_words(text) - content_words(line)
    if any(
        len(told & content_words(a)) >= 2 or (numbers(text) - numbers(line)) & numbers(a)
        for a in answers
    ):
        return True
    duty = _DUTY.match(line)
    if duty and (verb := base_verb(duty["verb"])) and _opens_with_verb(text):
        return base_verb(text.split()[0]) == verb
    had, has = _first_at(line, goal.technologies), _first_at(text, goal.technologies)
    if had is not None and has is not None and had >= _LATE and has <= _EARLY:
        return True
    had, has = _result_at(line), _result_at(text)
    opens = _key(text.split()[0]) if text else ""
    if had is not None and has is not None and had >= _LATE and has <= _EARLY:
        return opens in _CHANGED_KEYS
    return False


def could_gain(line: str, goal: Goal) -> bool:
    """Whether another order of its own words could make a line better (`gains`): what the job asks
    for, or the result, comes late in it, or it says who was responsible."""
    line = _clean(line)
    places = (_first_at(line, goal.technologies), _result_at(line))
    return _DUTY.match(line) is not None or any(at is not None and at >= _LATE for at in places)


def worse(
    line: str, text: str, goal: Goal, *, sources: Sequence[str] = (), answers: Sequence[str] = ()
) -> str:
    """Why the user's own `line` is better than its new wording `text`, "" when the new one is
    better. `sources`: the lines and answers it cites."""
    if words := unfinished(text, [line, *sources]):
        return UNFINISHED.format(words=words)
    if words := left_out(line, text):
        return LEAVES_OUT.format(words=words)
    if reason := reads_worse(line, text, answers):
        return reason
    if not gains(line, text, goal, answers):
        return NOT_BETTER.format(goal=goal.called)
    return ""
