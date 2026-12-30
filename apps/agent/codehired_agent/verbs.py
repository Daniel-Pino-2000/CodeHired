"""The verb a tailored sentence uses for work its line tells with another one (#330).

A resume says a project was "shipped", the letter says "I built and shipped" it, and the verifier
removed the letter's best sentence over "built". `own_verbs` writes the sentence with what the line
says: the joined verb no line backs is dropped ("I shipped..."), or, when none is backed, the line's
own verb takes its place ("I built Django APIs" of "Wrote Django APIs").

It corrects only what is clear, and gives nothing otherwise, so the sentence is removed as before:

* The line must say its verb of the same thing. "Shipped the iOS app and maintained the billing
  API" backs no "shipped the billing API": what the verb is about (its object) has the same head
  word in both, and every other word of it is the line's.
* The line must say it of the candidate, as done: not of a team, not "helped ship", "planned to
  ship" or "never shipped".
* A verb that claims a bigger role (led, managed, owned, designed, architected...) never gets
  another one in its place: a sentence that rests on it goes. Joined to a verb the line does use,
  it is dropped: "designed and built" of "Built" is "built".

A corrected sentence is a proposal: tailor.py runs every check on it again.
"""

import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Literal

from codehired_agent.claims import Source, names_others, plain_characters, shares_credit

# --- The verbs a resume uses -------------------------------------------------------------------

Form = Literal["base", "past", "participle", "gerund"]

# Past, and the participle where it differs
_IRREGULAR: dict[str, tuple[str, str]] = {
    "bring": ("brought", "brought"),
    "build": ("built", "built"),
    "rebuild": ("rebuilt", "rebuilt"),
    "cut": ("cut", "cut"),
    "do": ("did", "done"),
    "draw": ("drew", "drawn"),
    "drive": ("drove", "driven"),
    "find": ("found", "found"),
    "give": ("gave", "given"),
    "grow": ("grew", "grown"),
    "hold": ("held", "held"),
    "keep": ("kept", "kept"),
    "lead": ("led", "led"),
    "make": ("made", "made"),
    "oversee": ("oversaw", "overseen"),
    "put": ("put", "put"),
    "rewrite": ("rewrote", "rewritten"),
    "run": ("ran", "run"),
    "sell": ("sold", "sold"),
    "set": ("set", "set"),
    "split": ("split", "split"),
    "take": ("took", "taken"),
    "teach": ("taught", "taught"),
    "win": ("won", "won"),
    "write": ("wrote", "written"),
}
# Their last consonant doubles: "shipped", "shipping"
_DOUBLED = frozenset(
    """
    cut debug format map plan program put run set ship split stop swap win
    """.split()  # noqa: SIM905
)
_REGULAR = """
    adapt add administer analyze annotate assemble audit author automate benchmark change clean code
    collect combine complete compose configure connect consolidate containerize convert correct
    create customize debug define deliver deploy develop document edit enable engineer enhance
    evaluate expand explore expose extend extract finish fix format generate handle host implement
    import improve increase index install instrument integrate introduce label launch load localize
    maintain map measure merge migrate model modernize modify monitor move operate optimize
    organize package parallelize parse patch plan port prepare present produce profile program
    prototype provide provision publish reduce refactor refine release remove render replace report
    research resolve restructure review revise scale schedule secure serve ship simplify solve stop
    streamline structure study style submit swap teach test track train translate triage tune
    tutor update upgrade use validate visualize
""".split()  # noqa: SIM905
# A bigger role than doing the work. Never swapped for a line's own verb: a sentence that rests on
# one overstates, and the whole of it is in doubt
_STRONG = frozenset(
    """
    architect champion coach coordinate conceive design devise direct drive establish found head
    initiate invent lead manage mentor orchestrate oversee own pioneer spearhead supervise
    """.split()  # noqa: SIM905
)
# A verb with the word that belongs to it: "set up", "rolled out", "worked on"
_PHRASAL = {
    "set": "up",
    "roll": "out",
    "work": "on",
    "spin": "up",
    "scale": "up",
    "clean": "up",
    "carry": "out",
    "take": "over",
    "contribute": "to",
}
_ONLY_PHRASAL = frozenset({"roll", "work", "spin", "carry", "take", "contribute", "set"})
_VOWELS = "aeiou"


def _forms(base: str) -> dict[Form, str]:
    if base == "spin":
        return {"base": base, "past": "spun", "participle": "spun", "gerund": "spinning"}
    stem = base + base[-1] if base in _DOUBLED else base
    drops_e = stem.endswith("e") and not stem.endswith("ee")
    gerund = f"{stem[:-1]}ing" if drops_e else f"{stem}ing"
    if base in _IRREGULAR:
        past, participle = _IRREGULAR[base]
    elif stem.endswith("e"):
        past = participle = f"{stem}d"
    elif stem.endswith("y") and stem[-2] not in _VOWELS:
        past = participle = f"{stem[:-1]}ied"
    else:
        past = participle = f"{stem}ed"
    return {"base": base, "past": past, "participle": participle, "gerund": gerund}


_VERBS: dict[str, dict[Form, str]] = {
    base: _forms(base) for base in dict.fromkeys([*_IRREGULAR, *_REGULAR, *_STRONG, *_ONLY_PHRASAL])
}
# "found" is what "find" was, not "founded"
_BY_WORD: dict[str, tuple[str, frozenset[Form]]] = {}
for _base, _all in _VERBS.items():
    for _word in _all.values():
        _BY_WORD.setdefault(
            _word, (_base, frozenset(form for form, written in _all.items() if written == _word))
        )


def _forms_of(word: str) -> frozenset[Form]:
    return _BY_WORD[word][1] if word in _BY_WORD else frozenset()


def base_verb(word: str) -> str:
    """The verb a word is a form of ("cutting" is "cut"), "" for a word that is none known here."""
    return _BY_WORD.get(word.casefold(), ("",))[0]


# --- Words around them -------------------------------------------------------------------------

_TOKEN = re.compile(r"[A-Za-z0-9]+(?:['’.+#-][A-Za-z0-9]+)*[+#]*|[^\w\s]")
_ADVERBS = frozenset(
    """
    also then later subsequently eventually successfully recently personally fully just
    """.split()  # noqa: SIM905
)
# Said of the verb before: they go with it
_ORDER = frozenset({"also", "then", "later", "subsequently", "eventually"})
_HAVE = frozenset({"have", "had", "i've", "'ve"})
_BE = frozenset({"am", "was", "been", "i'm", "'m"})
_PASSIVE = frozenset({"was", "were", "been", "is", "are", "being"})
_HELPING = frozenset({"help", "helped", "helping"})
_ARTICLES = frozenset({"a", "an", "the", "my", "our", "its", "their", "this", "these", "new"})
# What an object ends at
_BOUNDARY = frozenset(
    """
    for with in on at to from by into onto across via over under through during after before about
    against between within without as than per using used serving that which who whom whose where
    when while because so if until since where's plus toward towards around among inside behind
    """.split()  # noqa: SIM905
)
_RELATIVE = frozenset(
    """
    that which who whom whose where when while because so if until since after before to as
    """.split()  # noqa: SIM905
)
_PRONOUNS = frozenset({"it", "them", "this", "that", "these", "those", "one", "both", "all"})
# The line gives only part of the thing, or a lesser one: a sentence without the word says more
_LIMITS = frozenset(
    """
    part parts piece pieces portion half some first initial early beta alpha prototype prototypes
    demo demos draft mock mockup mockups sample poc mvp internal proof concept experimental basic
    small simple toy test trial pilot partial unfinished unreleased proposed
    """.split()  # noqa: SIM905
)
# The same said after it: "shipped the app as a prototype"
_UNFINISHED = frozenset(
    """
    beta alpha prototype prototypes demo demos draft mock mockup mockups poc mvp internal
    internally concept staging unfinished unreleased proposed
    """.split()  # noqa: SIM905
)
# Not done, or not surely: nothing in such a line is taken as the candidate's finished work
_NOT_DONE = re.compile(
    r"\b(?:not|never|cannot|almost|nearly|partially|partly|mostly|unfinished|unreleased"
    r"|plan(?:s|ned|ning)?\s+(?:to|for)|intend\w*|aim(?:s|ed|ing)?\s+to|hop(?:e|es|ed|ing)\s+to"
    r"|attempt\w*|tried|trying|will|would|going\s+to|to\s+be|proposed|upcoming|in\s+progress"
    r"|currently\s+learning|unsuccessful\w*|cancell?ed|abandoned|instead\s+of|rather\s+than)\b"
    r"|n['’]t\b",
    re.I,
)


@dataclass(frozen=True)
class _Unit:
    """One verb of a group, with its adverbs and its particle: tokens `start` to `end`."""

    base: str
    verb: int
    start: int
    end: int
    forms: frozenset[Form]
    particle: str = ""

    @property
    def lemma(self) -> str:
        return f"{self.base} {self.particle}".strip()


@dataclass(frozen=True)
class _Group:
    """Joined verbs that share an object: "built", "built and shipped"."""

    units: Sequence[_Unit]
    form: Form
    # "I helped build": what the verb is under. "" for work told as done
    under: str = ""
    # The object comes before: "the app was shipped", "an app shipped to..."
    passive: bool = False
    # It opens the sentence or follows "I", so another verb reads as well there
    leads: bool = True

    @property
    def start(self) -> int:
        return self.units[0].start

    @property
    def end(self) -> int:
        return self.units[-1].end


class _Text:
    """A text's tokens and the verb groups in it."""

    def __init__(self, text: str) -> None:
        self.text = plain_characters(text).replace("’", "'")
        found = list(_TOKEN.finditer(self.text))
        self.spans = [m.span() for m in found]
        self.words = [m.group().casefold() for m in found]
        self.groups = self._groups()

    def word(self, n: int) -> str:
        return self.words[n] if 0 <= n < len(self.words) else ""

    def _unit(self, n: int, forms: frozenset[Form]) -> _Unit | None:
        start = n
        while self.word(n) in _ADVERBS:
            n += 1
        base, has = _BY_WORD.get(self.word(n), ("", frozenset[Form]()))
        has &= forms
        if not base or not has:
            return None
        particle = _PHRASAL.get(base, "")
        if particle and self.word(n + 1) == particle:
            return _Unit(base, n, start, n + 2, has, particle)
        if base in _ONLY_PHRASAL:
            return None
        return _Unit(base, n, start, n + 1, has)

    def _group(self, n: int, *forms: Form) -> tuple[list[_Unit], Form] | None:
        """The joined verbs from token `n` on, all in one form of `forms`."""
        first = self._unit(n, frozenset(forms))
        if first is None:
            return None
        # The adverbs before the first verb are not the group's: "I also built" keeps "also"
        units = [_Unit(first.base, first.verb, first.verb, first.end, first.forms, first.particle)]
        shared = first.forms
        while True:
            n = units[-1].end
            joined = 0
            if self.word(n) == ",":
                joined = 1
            if self.word(n + joined) in {"and", "&", "/"}:
                joined += 1
            unit = self._unit(n + joined, shared) if joined else None
            if unit is None:
                break
            units.append(unit)
            shared &= unit.forms
        # "I built, tested X": a list needs its "and". One that ends on a comma is two clauses
        if len(units) > 1 and not any(
            self.word(units[-1].start - 1) == joiner for joiner in ("and", "&", "/")
        ):
            units = units[:1]
            shared = units[0].forms
        return units, next(form for form in forms if form in shared)

    def _opens(self, n: int) -> bool:
        """Whether token `n` starts the text, a sentence, or what follows a label or a dash."""
        return n == 0 or self.word(n - 1) in {":", ".", "-", "–", "—", "|", "•", "*"}

    def _groups(self) -> list[_Group]:
        found: list[_Group] = []
        n = 0
        while n < len(self.words):
            group = self._at(n, found[-1] if found else None)
            if group is None:
                n += 1
                continue
            found.append(group)
            n = max(group.end, n + 1)
        return found

    def _at(self, n: int, last: _Group | None) -> _Group | None:
        word, before = self.word(n), self.word(n - 1)
        # "I built", "I also built", "I have built", "I was building", "I helped (to) build"
        if word in {"i", "i've", "i'm"}:
            # "My manager and I shipped" is not the candidate's alone
            return None if before in {"and", "&"} else self._after_i(n)
        if self._opens(n):
            start = n
            while self.word(start) in _ADVERBS:
                start += 1
            if self.word(start) in _HELPING:
                return self._helped(start)
            if group := self._group(start, "past"):
                return _Group(*group)
            if group := self._group(start, "gerund"):
                return _Group(*group)
            group = self._group(start, "base")
            # "Release tooling" is a thing, "Release the app" and "Build and ship" are work
            if group and (len(group[0]) > 1 or self.word(group[0][-1].end) in _ARTICLES):
                return _Group(*group)
            return None
        if before in _PASSIVE and self.word(n - 2) not in {"i", "and"}:
            group = self._group(n, "participle")
            if group is None or self._by_others(group[0][-1].end):
                return None
            return _Group(*group, passive=True)
        if before in {"for", "by"}:
            # "responsible for building and shipping"
            group = self._group(n, "gerund")
            return _Group(*group, under=before, leads=False) if group else None
        if last is None:
            return None
        if before == "and" and not last.passive and not last.under and last.form == "past":
            # "I built the API and shipped the app": what follows is "I" again, unless another
            # subject came between ("a tool that parsed logs and shipped reports")
            between = self.words[last.end : n]
            if n - 1 > last.end and not _RELATIVE & set(between):
                group = self._group(n, "past")
                return _Group(*group, leads=False) if group else None
        return None

    def _after_i(self, n: int) -> _Group | None:
        word = self.word(n)
        n += 1
        while self.word(n) in _ADVERBS:
            n += 1
        been = word == "i'm"
        have = word == "i've"
        while self.word(n) in _HAVE | _BE | _ADVERBS:
            have = have or self.word(n) in _HAVE
            been = been or self.word(n) in _BE
            n += 1
        if self.word(n) in _HELPING:
            return self._helped(n)
        form: Form = "gerund" if been else "participle" if have else "past"
        group = self._group(n, form) or (None if been or have else self._group(n, "base"))
        return _Group(*group) if group else None

    def _helped(self, n: int) -> _Group | None:
        n += 1
        if self.word(n) == "to":
            n += 1
        group = self._group(n, "base")
        return _Group(*group, under="help") if group else None

    def _by_others(self, n: int) -> bool:
        """Whether the passive before token `n` says who did it: "shipped in 2023 by the vendor"."""
        while n < len(self.words) and self.word(n) not in {".", ";"}:
            after = self.word(n + 1)
            if self.word(n) == "by" and not (after.endswith("ing") or after[:1].isdigit()):
                return True
            n += 1
        return False

    def after_noun(self) -> list[_Group]:
        """The verbs that follow what they are about, in a line of the resume: "TripDeck, a Kotlin
        app shipped to 400 users". Only in a line that tells of no other work: someone else
        released the API of "Used the API released in 2019"."""
        if self.groups:
            return []
        found: list[_Group] = []
        n = 1
        while n < len(self.words):
            group = self._group(n, "participle")
            if group is None or self.word(n) in _ADVERBS:
                n += 1
                continue
            made = _Group(*group, passive=True, leads=False)
            n = made.end
            if self._by_others(n) or self.word(made.start - 1) in _PASSIVE | _RELATIVE:
                continue
            found.append(made)
        return found

    # --- What a group is about ---

    def object_of(self, group: _Group) -> list[list[str]] | None:
        """The things a group's verbs are about, each as its words, the last one its head: "a React
        booking app and its API" is [react, booking, app] and [api]. None when it isn't clear."""
        return self._things_before(group) if group.passive else self._things(group.end)

    def _things(self, n: int) -> list[list[str]] | None:
        things: list[list[str]] = [[]]
        starts = {g.start for g in self.groups}
        after_comma = False
        while n < len(self.words):
            word = self.word(n)
            if word in _BOUNDARY or word in {".", ";", ":", "(", "–", "—", "-"} or n in starts:
                break
            # "a Kotlin app shipped to 400 users" is about the app
            if "participle" in _forms_of(word) and self.word(n + 1) in _BOUNDARY:
                break
            if word in _PRONOUNS:
                return None
            if word == "of":
                # "part of the API" is about the part: what follows only says of what
                break
            if word in {",", "and", "&", "/"}:
                after_comma = True
                things.append([])
            else:
                # ", cutting costs" is what came of it, no other thing
                if after_comma and word.endswith("ing") and self.word(n + 1) not in _BOUNDARY:
                    break
                after_comma = False
                if word not in _ARTICLES and re.search(r"\w", word):
                    things[-1].append(_stem(word))
            n += 1
        things = [t for t in things if t]
        return things or None

    def _things_before(self, group: _Group) -> list[list[str]] | None:
        end = group.start
        while self.word(end - 1) in _PASSIVE | _HAVE | {"has"} | _ADVERBS:
            end -= 1
        apart = self.word(end - 1) in {",", "and"}
        if apart:
            end -= 1
        start = 0
        for n in range(end - 1, -1, -1):
            if self.word(n) in {",", ";", ":", ".", "–", "—", "|", "-", "(", ")"}:
                start = n + 1
                break
        for other in self.groups:
            if other is not group and other.end <= end:
                start = max(start, other.end)
        words = self.words[start:end]
        if _RELATIVE & set(words):
            return None
        head = next((n for n, w in enumerate(words) if w in _BOUNDARY or w == "of"), len(words))
        # "an app for clinics shipped": the clinics may have shipped it
        if head < len(words) and not (apart or self.word(group.start - 1) in _PASSIVE):
            return None
        # "Compared the app shipped in 2019": a word before the article is a verb of its own
        if _ARTICLES & set(words[1:head]) or words[:1] and _is_past(words[0]):
            return None
        thing = [_stem(w) for w in words[:head] if w not in _ARTICLES and re.search(r"\w", w)]
        if not thing or "and" in thing or _PRONOUNS & set(thing):
            return None
        return [thing]

    def region(self, group: _Group) -> set[str]:
        """Every word up to the next verb: where the details of its object may be."""
        after = min((g.start for g in self.groups if g.start >= group.end), default=None)
        words = self.words[group.end : after]
        if group.passive:
            words = self.words[: group.start] + words
        return {_stem(w) for w in words}


_SAME = {"application": "app", "apps": "app", "applications": "app", "db": "database"}


def is_past_verb(word: str) -> bool:
    return _is_past(word.casefold())


def _is_past(word: str) -> bool:
    return word.endswith("ed") or "past" in _forms_of(word) or word in _OTHER_PASTS


_OTHER_PASTS = frozenset(
    {"read", "saw", "chose", "met", "got", "learnt", "bought", "spent", "sent"}
)


def _several(words: Sequence[str]) -> set[str]:
    """The words that are plurals, as their stems."""
    return {_stem(w) for w in words if _stem(w) != w and w.endswith("s") and w[-2:] != "'s"}


def _stem(word: str) -> str:
    word = _SAME.get(word, word).removesuffix("'s")
    word = _SAME.get(word, word)
    if len(word) > 4 and word.endswith("ies"):
        return f"{word[:-3]}y"
    if len(word) > 3 and word.endswith("s") and not word.endswith(("ss", "us", "is")):
        return word[:-1]
    return word


# --- The correction ----------------------------------------------------------------------------


@dataclass(frozen=True)
class Correction:
    """A sentence with its line's own verbs."""

    text: str
    # The verbs that went, as written, and the words a check may quote along with them: the group's
    # other verbs and its object
    dropped: frozenset[str]
    around: frozenset[str]

    def answers(self, unsupported: str) -> bool:
        """Whether what a check found unsupported is no more than the verb that went. "Built" and
        "built the booking app" are; "built for 400 clinics" isn't."""
        quoted = _TOKEN.findall(plain_characters(unsupported).replace("’", "'"))
        words = {w.casefold() for w in quoted if re.search(r"\w", w)}
        return bool(words & self.dropped) and words <= self.dropped | self.around | _GLUE


_GLUE = _ARTICLES | _ADVERBS | {"i", "and", "have"}


def own_verbs(
    text: str, sources: Sequence[Source], projects: Mapping[str, str] | None = None
) -> Correction | None:
    """`text` with the verbs its sources use for the same work, None when they already back its
    verbs or it isn't clear what to write. `sources`: the lines and answers it retells;
    `projects`: by a source's id, the name of the project it is under, which the line has no need
    to say ("Shipped to 400 users" under "TripDeck")."""
    said = _Text(text)
    # The spans are used on `text` itself
    if len(said.text) != len(text) or not said.groups:
        return None
    lines = [_Line(s, (projects or {}).get(s.id, "")) for s in sources]
    dropped: set[str] = set()
    around: set[str] = set()
    out = text
    for group in reversed(said.groups):
        things = said.object_of(group)
        if things is None:
            continue
        backed, own = _backing(said, group, things, lines)
        if not own or all(u.lemma in backed for u in group.units):
            continue
        written = _rewritten(said, group, backed, own, text)
        if written is None:
            continue
        start, end = said.spans[group.start][0], said.spans[group.end - 1][1]
        new, gone, end_token = written
        if end_token is not None:
            end = said.spans[end_token][1]
        if said.text[start].isupper():
            new = new[:1].upper() + new[1:]
        out = out[:start] + new + out[end:]
        dropped |= gone
        around |= {said.word(n) for n in range(group.start, group.end)}
        around |= _object_words(said, group, things)
    if not dropped or out == text:
        return None
    return Correction(out, frozenset(dropped), frozenset(around - dropped))


def _object_words(said: _Text, group: _Group, things: Sequence[Sequence[str]]) -> set[str]:
    wanted = {w for thing in things for w in thing}
    near = said.words[: group.start] if group.passive else said.words[group.end :]
    return {w for w in near if _stem(w) in wanted}


class _Line:
    """A source, as what it says the candidate did."""

    def __init__(self, source: Source, project: str) -> None:
        self.text = _Text(source.text)
        words = {w.casefold() for w in _TOKEN.findall(plain_characters(project))}
        self.project = {_stem(w) for w in words - _ARTICLES if re.search(r"\w", w)}
        self.done = _NOT_DONE.search(self.text.text) is None
        # Work done with others, or that a team did
        self.shared = shares_credit(self.text.text)
        self.groups = [*self.text.groups, *self.text.after_noun()]


def _backing(
    said: _Text,
    group: _Group,
    things: Sequence[Sequence[str]],
    lines: Sequence[_Line],
) -> tuple[set[str], list[_Unit]]:
    """The verbs the lines use of what `group` is about, and those of the first line that does."""
    backed: set[str] = set()
    own: list[_Unit] = []
    for line in (one for one in lines if one.done):
        for told in line.groups:
            # "helped ship" backs "helped ship" and nothing more
            if told.under == "help":
                if group.under != "help":
                    continue
            elif told.under or (line.shared and not names_others(said.text)):
                continue
            if not _same_object(said, things, line, told):
                continue
            backed |= {u.lemma for u in told.units}
            own = own or list(told.units)
    return backed, own


def _same_object(said: _Text, things: Sequence[Sequence[str]], source: _Line, told: _Group) -> bool:
    """Whether a line's verb is about the things a sentence's is about."""
    line, known = source.text, source.project
    theirs = line.object_of(told)
    # The project itself is not what sets two objects apart: "TripDeck, a Kotlin app"
    ours = [t for t in things if not (t[-1] in known and set(t) <= known)]
    if not ours:
        # Only the project: its line has to be about the whole of it ("Shipped to 400 users")
        if theirs is None:
            return not told.passive and _no_object(line, told)
        return any(set(t) <= known for t in theirs)
    if theirs is None:
        return False
    heads = {t[-1] for t in theirs}
    if not {t[-1] for t in ours} <= heads:
        return False
    region = line.region(told) | {w for t in theirs for w in t} | known
    if not {w for t in ours for w in t} <= region:
        return False
    # "Shipped an app" is not "shipped the apps"
    if {t[-1] for t in ours} & (_several(said.words) - _several(line.words)):
        return False
    meant = {w for t in theirs if t[-1] in {o[-1] for o in ours} for w in t}
    # "Shipped a beta of the app" is not "shipped the app"
    whole = {_stem(w) for w in said.words}
    return not ((meant & _LIMITS) | (region & _UNFINISHED)) - whole


def _no_object(line: _Text, told: _Group) -> bool:
    word = line.word(told.end)
    return word in {"", "."} or word in {"to", "on", "in", "for", "with"}


def _rewritten(
    said: _Text, group: _Group, backed: set[str], own: Sequence[_Unit], text: str
) -> tuple[str, set[str], int | None] | None:
    """The words to put in the group's place, the verbs that went, and the last token they stand
    for when it is past the group's; None when no clear wording is left."""
    kept = [u for u in group.units if u.lemma in backed]
    gone = [u for u in group.units if u.lemma not in backed]
    dropped = {said.word(n) for u in gone for n in range(u.verb, u.end)}
    if kept:
        # "built and shipped to 400 users": what follows the last verb may be its alone
        if kept[-1] is not group.units[-1] and said.word(group.end) in _BOUNDARY:
            return None
        parts: list[str] = []
        for n, unit in enumerate(kept):
            start = unit.start
            while n == 0 and said.word(start) in _ORDER:
                start += 1
            parts.append(text[said.spans[start][0] : said.spans[unit.end - 1][1]])
        parts[0] = parts[0][:1].lower() + parts[0][1:]
        joined = " and ".join([", ".join(parts[:-1]), parts[-1]] if len(parts) > 1 else parts)
        return joined, dropped, None
    if any(u.base in _STRONG for u in gone) or group.passive:
        return None
    # After "and", a word such as "automated" may be no verb: "dashboards and automated tests"
    if not group.leads and not {u.base for u in gone} <= _MAKING:
        return None
    # Of "designed and built", the plainer one
    verb = next((u for u in own if u.base not in _STRONG), own[0])
    if said.word(group.end) in _BOUNDARY:
        return None
    new = " ".join([_VERBS[verb.base][group.form], *([verb.particle] if verb.particle else [])])
    again = _said_again(said, group, verb)
    if again is not None:
        # "I built TripDeck and shipped it to 400 users" is "I shipped TripDeck to 400 users"
        last, pronoun = again
        between = text[said.spans[group.end - 1][1] : said.spans[last][1]]
        return f"{new}{between}", dropped, pronoun
    if any(u.lemma == verb.lemma for g in said.groups if g is not group for u in g.units):
        return None
    return new, dropped, None


_MAKING = frozenset(
    """
    build create develop write ship launch deliver implement release make add introduce
    """.split()  # noqa: SIM905
)


def _said_again(said: _Text, group: _Group, verb: _Unit) -> tuple[int, int] | None:
    """Of "built X and shipped it", the last token of X and the "it"."""
    after = next((g for g in said.groups if g.start >= group.end), None)
    if after is None or len(after.units) > 1 or after.units[0].lemma != verb.lemma:
        return None
    if said.word(after.end) not in {"it", "them"} or said.word(after.start - 1) != "and":
        return None
    last = after.start - 2
    if said.word(last) == ",":
        last -= 1
    # Nothing may stand between X and "and": "built X in Go and shipped it"
    between = said.words[group.end : last + 1]
    if last < group.end or set(between) & (_BOUNDARY | {",", ";"}):
        return None
    return last, after.end
