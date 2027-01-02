"""How big a company is, left out of what a letter says it does (#414).

No number of the posting's stays in a letter: a reader could take it for the candidate's. In "Acme
builds booking software for thousands of schools" only the size has to go, and "Acme builds booking
software for schools" still says what Acme does. `without_size` cuts it, and letters.py checks what
is left against the posting's line, which has to give that size too.

Two things can be left out:

* The size alone, when what it counts says something: "connects 300 clinics", "for thousands of
  members across Europe".
* The part around it, when what it counts says nothing without the size: "payroll software in more
  than 40 countries", "an app used by 2 million people".

A number that is no size (a year, money, a share, a length of time, a name such as "Fortune 500"),
and a size that can't be cut cleanly, leave the sentence as it was, and so it is refused.
"""

import re

from codehired_agent.claims import NUMBER_WORDS, numbers
from codehired_agent.company import after_company, says_what_it_does

# A number that is part of a name, which nobody takes for a figure: "K-12", "4G/5G" (#419). Not
# "5M", "24/7", "the top-10" or "5G+"
NAME_WITH_NUMBER = re.compile(
    r"(?<![\w.,$€£+-])(?:(?!(?:TOP|SUB|PRE|MID|POST|NON|OVER|UNDER)-)[A-Z]{1,5}-\d{1,4}"
    r"|[2-6]G|[234]D)(?![\w+%]|[.,]\d|-\d)"
)
_SCALE = r"(?:hundred|thousand|million|billion|trillion|dozen)"
_WORD = "|".join(w for w in NUMBER_WORDS if not re.match(_SCALE, w))
_SIZE = re.compile(
    r"(?<![\w$€£#.,/+–-])"
    r"(?:(?:(?:well |just )?(?:more than|over)|nearly|almost|about|around|roughly|approximately"
    r"|some|at least|up to|as many as|upwards of|close to|an estimated)\s+)?"
    r"(?:(?:(?:many|several)\s+)?"
    rf"(?:(?:tens|{_SCALE}s)\s+of\s+)+"
    rf"|(?:(?:a|one|half\s+an?|several|a\s+few|a\s+couple(?:\s+of)?)\s+{_SCALE}(?:\s+{_SCALE})?"
    # No year: "in 2012", "the 2026 season"
    r"|(?!(?:19|20)\d\d\b(?!,))\d+(?:[.,]\d+)*(?:\s?[kKmMbB]\b)?\+?"
    rf"(?:\s+{_SCALE})*\+?"
    rf"|(?:{_WORD})(?:[ -](?:{_WORD}))?(?:\s+{_SCALE})*)\s+)"
    r"(?=[A-Za-z])",
    re.I,
)
# What stands before a number that is no size, or that the rest can't do without: "Fortune 500",
# "the top 10", "only 3", "no more than 5", "a 5 million member network"
_NO_SIZE_AFTER = re.compile(
    r"(?:\b(?:fortune|top|first|last|past|next|every|each|only|just|no|not|than|under|below|within"
    r"|since|until|by\s+age|level|phase|version|v|number|between|a|an|worth|spread"
    # "one of 3", "most of the 300", "a team of 40"
    r"|(?:one|two|any|each|most|some|part|half|all|\d+)\s+of(?:\s+(?:the|its))?"
    r"|(?:team|company|group|start-?up|firm|staff|business|organi[sz]ation|workforce)\s+of)"
    # "3 to 12"
    r"|\d\+?\s*(?:to|and|or))\s*$",
    re.I,
)
_NAME_BEFORE = re.compile(r"(?<![\w'’-])[A-Z][\w'’-]*\s*$")
# The words up to what is counted hold none of these
_FUNCTION_WORDS = frozenset(
    """
    of to or and in on at by for from with as than that which who is are was were a an the its
    their our your more most less times x out per plus
    """.split()  # noqa: SIM905
)
_NOT_COUNTED = re.compile(
    r"^(?:\w*(?:seconds?|minutes?|hours?|days?|weeks?|months?|years?|decades?|centur(?:y|ies))"
    r"|(?:kilo)?met(?:er|re)s?|miles?|feet|foot|inch(?:es)?|acres?|hectares?|square|cubic|pounds?"
    r"|tons?|tonnes?|gallons?|lit(?:er|re)s?|barrels?|(?:mega|giga|kilo|tera)?watts?|[kmgt]w|mwh"
    r"|(?:kilo|mega|giga|tera|peta|exa)?bytes?|[mgtp]b|dollars?|euros?|cents?|usd|eur|gbp"
    r"|percent(?:age)?|points?|degrees?|stars?|old|largest|biggest|greatest|best|oldest|fastest"
    r"|highest|strongest|leading|top)$",
    re.I,
)
_PLURALS = frozenset("people children men women alumni aircraft".split())  # noqa: SIM905
_PLURAL = re.compile(r"[a-z'’&-]*[a-rt-z]s|[a-z-]*(?:sses|ses)", re.I)
_NO_PLURAL = re.compile(r"(?:.*(?:us|is)|various|always|sales|sports|[\w-]+['’]s)", re.I)
# What says nothing of a company once its size is gone: "for people", "serves customers"
_ANYONE = frozenset(
    """
    people users customers clients consumers individuals employees requests products
    services solutions things features projects tools
    """.split()  # noqa: SIM905
)
# "An app for teams" says something, "helps companies" alone doesn't
_ANY_FIRM = frozenset("companies businesses organizations organisations brands teams".split())  # noqa: SIM905
_ANYWHERE = frozenset(
    """
    countries states cities towns markets locations regions territories continents languages sites
    offices counties provinces nations places
    """.split()  # noqa: SIM905
)
_BUY = frozenset({"cities", "towns", "counties", "states"})
_ANY_KIND = frozenset(
    """
    active daily monthly weekly paying happy registered different other new global loyal satisfied
    unique everyday total individual separate us u.s american
    """.split()  # noqa: SIM905
)
# What is part of a size though it stands after it
_RATE = re.compile(
    r"^\s+(?:a|per|each|every)\s+(?:single\s+)?(?:second|minute|hour|day|week|month|quarter|year)\b",
    re.I,
)
_COUNTING = re.compile(r"^,?\s*(?:\(and (?:counting|growing)\)|and (?:counting|growing)\b)", re.I)
_EVERYWHERE = re.compile(
    r"^\s+(?:worldwide|globally|(?:around|across|throughout) the (?:world|globe))\b", re.I
)
_GOES_ON = re.compile(r"^\s+(?!(?:and|or|as well as|while|so|but)\b)[A-Za-z]", re.I)
_WHERE = re.compile(r"^\s+(?:across|in|throughout|along|where|that)\s", re.I)
# The part of a sentence that goes with what is counted, up to it
_PART = re.compile(
    r"(?:,?\s+(?:(?:that|which)\s+)?(?:(?:is|are)\s+)?(?:now\s+)?(?:used|trusted|chosen|enjoyed"
    r"|relied\s+on)\s+by"
    r"|,?\s+(?:that|which)\s+(?:serves?|reach(?:es)?|helps?|supports?)"
    r"|,?\s+(?:serving|reaching|helping|supporting|spanning)"
    r"|,?\s+(?:(?:that|which)\s+(?:is|are)\s+)?(?:available|live|sold|offered|deployed|present"
    r"|active|operating|open)\s+(?:in|to|across)"
    r"|,?\s+(?:for|to|in|across|throughout|with|by|from))\s+(?:(?:all|its|the)\s+)?$",
    re.I,
)
# "brings care to 2 million people": bringing needs someone to bring it to
_TO_SOMEONE = re.compile(r"\b(?:connect|link|match|bring|giv|introduc|expos)\w*\b", re.I)
# A sentence can't end with these once its last part is gone: "sells directly", "software sold"
_NO_END = re.compile(
    r"\b(?:\w+(?:ly|ed)|sold|built|made|is|are|and|or|that|which|with|of|to|for|in"
    r"|(?:integrat|operat|collaborat|rang)(?:es?|ing)"
    r"|(?:work|partner|deliver|ship|sell|expand)(?:s|ing)?)\W*$",
    re.I,
)
# What else a company does for others. company.py keeps a shorter list, for lines of a posting
_SERVES = re.compile(
    r"^\s+(?:\w+ly\s+|now\s+|also\s+)?(?:supports|process(?:es)?|hosts|manages|tracks|reaches|moves"
    r"|is\s+(?:used|trusted)\s+by)\s+\w",
    re.I,
)
# About the role, or a size that says how few: "only for 40 schools" is not "only for schools"
_NEVER_WITH = re.compile(
    r"\b(?:you|your|role|position|job|internship|interns?|candidates?"
    r"|only|just|exclusively|solely)\b",
    re.I,
)


def figures(text: str) -> set[str]:
    """The numbers of a text that are no part of a name: 500 of "500 K-12 schools"."""
    return numbers(NAME_WITH_NUMBER.sub(" ", text))


def _counted(after: str) -> re.Match[str] | None:
    """The words a size counts, up to the plural: "independent clinics" of "independent clinics in
    Ohio"."""
    at = 0
    for _ in range(5):
        word = re.compile(r"\s*([A-Za-z][\w'’&.-]*\w|[A-Za-z])").match(after, at)
        if word is None:
            return None
        said = word[1]
        # "small and midsize employers"
        joins = at > 0 and said.casefold() in {"and", "or"}
        if (said.casefold() in _FUNCTION_WORDS and not joins) or _NOT_COUNTED.match(said):
            return None
        at = word.end()
        if said.casefold() in _PLURALS or (
            _PLURAL.fullmatch(said) and not _NO_PLURAL.fullmatch(said)
        ):
            return re.compile(r".*", re.S).match(after, 0, at)
        if after[at : at + 1] not in ("", " "):
            return None
    return None


def _cut(text: str, size: re.Match[str]) -> str | None:
    """The text without one size; None when it can't be left out."""
    before, after = text[: size.start()], text[size.end() :]
    if not before.strip() or _NO_SIZE_AFTER.search(before) or _NAME_BEFORE.search(before):
        return None
    counted = _counted(after)
    if counted is None:
        return None
    what, after = counted[0], after[counted.end() :]
    after = _COUNTING.sub("", _RATE.sub("", after))
    *kinds, head = what.casefold().split()
    bare = all(kind in _ANY_KIND for kind in kinds)
    shorter = f"{before}{what}{after}"
    # Software "for 300 cities" is for cities, and "in 300 cities" says only how many
    buyers = head in _BUY and re.search(r"\b(?:for|by)\s+$", before)
    if bare and head in _ANYWHERE and not buyers:
        if re.match(r",?\s+(?:who|whose|which)\b", after):
            return None
        if _WHERE.match(after):
            return shorter
        return _without_part(before, _COUNTING.sub("", _EVERYWHERE.sub("", after)))
    if _GOES_ON.match(after) or re.match(r"\s+(?:and|or)\b", after):
        return shorter
    # "a community of 2 million users" is a community of users
    if re.search(r"\w\s+of\s+$", before):
        return shorter
    # "a health system with 12 ministries" is no "health system with ministries"
    if not (bare and head in _ANYONE) and not re.search(r"\bwith\s+$", before):
        return shorter
    if without := _without_part(before, after):
        return without
    part = _PART.search(before)
    return shorter if part and len(before[: part.start()].split()) > 1 else None


def _without_part(before: str, after: str) -> str | None:
    part = _PART.search(before)
    if part is None or re.match(r"\s+(?:and|or)\b", after):
        return None
    kept = before[: part.start()]
    return None if _NO_END.search(kept) or _TO_SOMEONE.search(kept) else f"{kept}{after}"


def without_size(text: str, company: str) -> tuple[str, set[str]]:
    """A statement of what the company does without how many it does it for, and the numbers that
    went. The text as it was, and none, when it is no such statement, when a number in it is no
    size, or when what is left would be no sentence."""
    found = after_company(text, company)
    if found is None or found[0] != "name" or _NEVER_WITH.search(found[1]):
        return text, set()
    rest = found[1]
    said = figures(rest)
    if not said:
        return text, set()
    opening = text[: len(text) - len(rest)]
    # "500 K-12 schools" is read as "500 Namex schools" (#422)
    names = NAME_WITH_NUMBER.findall(rest)
    for n in range(1, len(names) + 1):
        rest = NAME_WITH_NUMBER.sub(f"Name{'x' * n}", rest, count=1)
    # The last one first: where one is cut, those before it stay where they are
    for size in reversed(list(_SIZE.finditer(rest))):
        shorter = _cut(rest, size)
        if shorter is None:
            return text, set()
        rest = shorter
    left = rest
    for n in range(len(names), 0, -1):
        left = left.replace(f"Name{'x' * n}", names[n - 1])
    left = f"{opening}{left}"
    does = says_what_it_does(left, company) == "name" or _SERVES.match(rest)
    words = [w.strip(".,;:").casefold() for w in rest.split()]
    # "Acme serves customers" says nothing of Acme
    empty = len(words) < 2 or (len(words) == 2 and words[1] in _ANYONE | _ANY_FIRM | _ANYWHERE)
    if numbers(rest) or not does or empty:
        return text, set()
    return left, said
