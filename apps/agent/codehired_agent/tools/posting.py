"""The parts of a long posting that say something about the work or what it asks for (#329).

Tailoring sends the posting with the whole resume, and on the free plan prompt and answer share
8,000 tokens a minute. A long posting is often half about the company, its benefits, its legal
notices and its hiring scams, which a letter and a resume have no use for.
`work_and_requirements` keeps the rest: whole lines (sentences, in a long paragraph) in the
posting's own words and order, each under its own heading. What it asks for comes first, then the
work, then lines it can't place.

It reads third-party text and only ever picks from it, so a posting that dresses up its lines gets
at most those lines in, inside the same markers and warnings as before (tools/job.py).
"""

import re
from collections.abc import Sequence
from dataclasses import dataclass, replace
from typing import Literal

from codehired_agent.claims import split_sentences
from codehired_agent.providers.room import estimated_tokens
from codehired_agent.tools.technologies import tag_technologies

Part = Literal["asks", "extra", "work", "unknown", "aside"]

# The order lines are kept in; an "aside" never is
_RANK: dict[Part, int] = {"asks": 0, "extra": 1, "work": 2, "unknown": 3}

# What a heading says of the lines under it, tried in this order
_HEADINGS: tuple[tuple[Part, re.Pattern[str]], ...] = (
    (
        "aside",
        re.compile(
            r"\b(?:benefits?|perks|compensation|pay|salary|equal (?:employment )?opportunity"
            r"|eeo|privacy|fraud\w*|scams?|legal|disclaimers?|accommodations?|notices?|in the news"
            r"|how to apply|application process|interview process"
            r"|(?:our|the) (?:values|culture|mission|story)|life at|who we are"
            r"|why (?:join|work|you'll love|us)"
            r"|about (?:us|the company|our company)|what (?:you will have|you'll (?:get|have)"
            r"|you get|we offer|we provide|we can offer)|we offer|additional information"
            r"|next steps|required documents|how you will be evaluated)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "extra",
        re.compile(
            r"\b(?:nice[- ]to[- ]haves?|preferred|bonus|desired|desirable|plus(?:es)?|ideally"
            r"|sets? you apart|stand out|even better|extra credit)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "asks",
        re.compile(
            r"\b(?:requirements?|required|qualifications?|must[- ]haves?|about you|who you are"
            r"|you (?:have|bring|are)|you(?:'ll| will)? (?:need|bring)|skills?|experience"
            r"|education|competencies|expertise|looking for|ideal candidate|tech(?:nology)? stack"
            r"|our stack|your (?:background|profile)|conditions of employment)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "work",
        re.compile(
            r"\b(?:responsibilit(?:y|ies)|duties|you(?:'ll| will)(?: be)? \w+|impact"
            r"|day[- ]to[- ]day"
            r"|(?:the|this|your) (?:role|job|position|opportunity|team|work)"
            r"|(?:job|position|role) (?:summary|description|overview|purpose)|summary|overview"
            r"|what you do|objectives|projects)\b",
            re.IGNORECASE,
        ),
    ),
)

# A line that is an aside wherever it stands: benefits, legal notices, recruiting scams
_ASIDE_LINE = re.compile(
    r"\b(?:equal[- ]opportunity|without regard to|regardless of (?:race|age|gender)"
    r"|protected (?:veteran|class|characteristic)|reasonable accommodations?|sexual orientation"
    r"|401\s?\(?k\)?|dental|(?:health|medical|life) insurance|health ?care benefits|paid time off"
    r"|parental leave|flexible spending|fraudulent|recruitment (?:fraud|scam)|privacy (?:policy"
    r"|notice|portal)|e-verify|link removed|stipend|reimbursement)\b",
    re.IGNORECASE,
)
# A line that asks for something, whatever its heading says
_ASKS = re.compile(
    r"\b(?:\d{1,2}\s?\+?\s*(?:-|–|to)?\s*(?:\d{1,2}\s?\+?)?\s*(?:years?|yrs)\b.{0,60}\bexperience"
    r"|experience (?:with|in|using|building|working)|proficien\w+|knowledge of|familiar\w*"
    r"|(?:bachelor|master)(?:'|’)?s?|degree in|must (?:have|be|know|possess)|(?:is|are) required"
    r"|required to|ability to|(?:strong|solid|deep) understanding|certification)\b",
    re.IGNORECASE,
)

_BULLET = re.compile(r"^[-*•·▪◦–]\s*")
# "U.S." and "St." end no sentence, or none that can stand without the next
_INITIALS = re.compile(r"\b(?:[A-Z]\.[A-Z]|St|e\.g|i\.e)\.$")
MAX_HEADING_CHARS = 80
# A paragraph longer than this is picked from sentence by sentence
_LONG_LINE = 280
# What a company does, after its name or "we"
_DOES = re.compile(
    r"(?:is (?:an?|the)|builds?|makes?|provides?|helps?|develops?|creates?|offers?|operates?|runs?"
    r"|designs?|delivers?|building|making|helping|developing|creating)\b"
)
# The sentence that says so is kept when it is this short and there is room for the rest
_COMPANY_TOKENS = 60
_ROOM_FOR_COMPANY = 400


@dataclass
class _Piece:
    """A line, or a sentence of a long one."""

    line: int
    # Its place in the line
    place: int
    text: str
    heading: int | None
    part: Part
    names_technology: bool


def work_and_requirements(description: str, max_tokens: int, company: str = "") -> str:
    """`description` (plain text, from `untrusted_text`) when it is at most `max_tokens` long, as
    `estimated_tokens` counts; else what it says of the work and asks for that fits, and the
    sentence that says what `company` does, for the letter (#349)."""
    if estimated_tokens(description) <= max_tokens:
        return description
    lines = [line.strip() for line in description.splitlines() if line.strip()]
    pieces = _pieces(lines)
    kept: list[_Piece] = []
    headings: set[int] = set()
    left = max_tokens
    ranked = sorted(
        (p for p in pieces if p.part != "aside"),
        key=lambda p: (_RANK[p.part], not p.names_technology),
    )
    if company and max_tokens >= _ROOM_FOR_COMPANY:
        does = _what_it_does(pieces, company)
        # Without its heading: "About us" says nothing
        ranked = [replace(p, heading=None) for p in does] + [p for p in ranked if p not in does]
    for piece in ranked:
        cost = estimated_tokens(piece.text) + 1
        new_heading = piece.heading is not None and piece.heading not in headings
        if new_heading and piece.heading is not None:
            cost += estimated_tokens(lines[piece.heading]) + 1
        if cost > left:
            continue
        left -= cost
        kept.append(piece)
        if piece.heading is not None:
            headings.add(piece.heading)
    if not kept:
        # Nothing to pick between: one endless sentence, or only asides
        return _first_words(description, max_tokens)
    return _in_order(kept, headings, lines)


def _what_it_does(pieces: Sequence[_Piece], company: str) -> list[_Piece]:
    """The first short sentence like "<company> builds..." or "We help...", as a list."""
    says = re.compile(
        rf"^(?:(?:at|here at) {re.escape(company)}, we|{re.escape(company)}|we)(?:['’]re)? "
        rf"(?:\w+ )?{_DOES.pattern}",
        re.IGNORECASE,
    )
    for piece in pieces:
        if (
            says.match(piece.text)
            and not _ASIDE_LINE.search(piece.text)
            and not _ASKS.search(piece.text)
            and estimated_tokens(piece.text) <= _COMPANY_TOKENS
        ):
            return [piece]
    return []


def _pieces(lines: Sequence[str]) -> list[_Piece]:
    pieces: list[_Piece] = []
    heading: int | None = None
    section: Part = "unknown"
    for number, line in enumerate(lines):
        if _is_heading(line):
            heading, section = number, _section(line)
            continue
        texts = _sentences(line) if len(line) > _LONG_LINE else [line]
        for place, text in enumerate(texts):
            part, names = _part(text, section), bool(tag_technologies(text))
            pieces.append(_Piece(number, place, text, heading, part, names))
    return pieces


def _sentences(line: str) -> list[str]:
    """The line's sentences, not split after "U.S." or "St."."""
    sentences: list[str] = []
    for text in split_sentences(line):
        if sentences and _INITIALS.search(sentences[-1]):
            sentences[-1] += f" {text}"
        else:
            sentences.append(text)
    return sentences


def _is_heading(line: str) -> bool:
    if len(line) > MAX_HEADING_CHARS or _BULLET.match(line):
        return False
    return line.endswith(":") or (line[-1] not in ".!;," and len(line.split()) <= 9)


def _section(heading: str) -> Part:
    plain = heading.replace("’", "'")
    for part, words in _HEADINGS:
        if words.search(plain):
            return part
    return "unknown"


def _part(text: str, section: Part) -> Part:
    asked = section in ("asks", "extra")
    # "Experience with dental imaging" in the requirements is one, not a benefit
    if _ASIDE_LINE.search(text) and not (asked and _ASKS.search(text)):
        return "aside"
    if asked:
        return section
    if _ASKS.search(text):
        # "5+ years of Python experience" under "About us", or in a posting with no headings
        return "asks"
    return section


def _in_order(kept: Sequence[_Piece], headings: set[int], lines: Sequence[str]) -> str:
    texts: dict[int, list[str]] = {number: [lines[number]] for number in headings}
    for piece in sorted(kept, key=lambda p: (p.line, p.place)):
        texts.setdefault(piece.line, []).append(piece.text)
    return "\n".join(" ".join(texts[number]) for number in sorted(texts))


def _first_words(text: str, max_tokens: int) -> str:
    kept: list[str] = []
    left = max_tokens
    for word in text.split():
        left -= estimated_tokens(word)
        if left < 0:
            break
        kept.append(word)
    return " ".join(kept)
