"""Work authorization in the fit check (#358): what a posting says about citizenship, permanent
residence and visa sponsorship, against what the user chose to say in their profile, in code.

The user's answer is optional and sensitive. It is compared here and goes nowhere else: never to a
model, a log or the database's shared rows. It is never guessed from anything either: without an
answer the requirement stays `unknown`.

* **Who a posting accepts.** "US citizens only" takes a citizen; "US citizen or Green Card" and "US
  persons" a permanent resident too; "authorized to work in the US" anyone who needs no
  sponsorship. "No sponsorship" is a gap only for someone who needs it.
* **Clear wording only.** A preference, an exception ("or able to obtain an export license"),
  another country, an equal opportunity statement or words these rules don't know stay `unknown`.
* **A security clearance** is never judged, nor is citizenship asked for together with one.

The API has a port (apps/api/src/utils/work-authorization.ts) for the daily digest. Both are tested
against packages/shared/work-authorization-vectors.json: change the rules in both and add a case
there.
"""

import re
from collections.abc import Callable
from dataclasses import dataclass
from typing import Literal

WorkAuthorization = Literal[
    "us_citizen", "permanent_resident", "other_authorization", "needs_sponsorship"
]
Fit = Literal["meets", "gap", "unknown"]
# How each answer compares, in the order above
Reading = tuple[Fit, Fit, Fit, Fit]

STATUSES: tuple[WorkAuthorization, ...] = (
    "us_citizen",
    "permanent_resident",
    "other_authorization",
    "needs_sponsorship",
)
# As the fit check shows them: "Your profile: US citizen"
LABELS: dict[WorkAuthorization, str] = {
    "us_citizen": "US citizen",
    "permanent_resident": "permanent resident (Green Card)",
    "other_authorization": "authorized to work, no sponsorship needed",
    "needs_sponsorship": "you need visa sponsorship",
}

_CITIZENS: Reading = ("meets", "gap", "gap", "gap")
_RESIDENTS: Reading = ("meets", "meets", "gap", "gap")
# US persons include refugees and people granted asylum
_PERSONS: Reading = ("meets", "meets", "unknown", "gap")
# Someone on a visa is authorized today, and needs a sponsor to stay so
_AUTHORIZED: Reading = ("meets", "meets", "meets", "unknown")
_NO_SPONSOR: Reading = ("meets", "meets", "meets", "gap")
_SPONSORS: Reading = ("meets", "meets", "meets", "meets")
_UNCLEAR_SPONSOR: Reading = ("meets", "meets", "meets", "unknown")


def _any_case(pattern: str) -> re.Pattern[str]:
    return re.compile(pattern, re.IGNORECASE)


_COUNTRY = _any_case(
    r"\bU\.\s?S\b\.?(?:A\b\.?)?|\bUSA\b|\b(?:the\s+)?United\s+States(?:\s+of\s+America)?\b"
)
_H1B = _any_case(r"\bH-?\s?1-?\s?B\b")
_SENTENCE = re.compile(r"(?<=[.;!?])\s+|\n+")

_CITIZEN = _any_case(
    r"\b(?:US|American)[\s-]+citizen(?:s|ship)?\b|\bcitizen(?:s|ship)?\s+(?:of|in)\s+(?:the\s+)?US\b"
)
_RESIDENT = _any_case(r"\bgreen[\s-]?card|\bpermanent\s+residen(?:t|ts|ce|cy)\b")
# Staffing agencies' short forms, in capitals: "USC/GC only"
_USC = re.compile(r"\bUSC\b")
_GC = re.compile(r"\bGC\b(?![\s-]*EAD)|\bLPRs?\b")
_PERSON = _any_case(r"\bUS\s+persons?\b")
_TO_WORK = (
    r"\b(?:authori[sz]ed|authori[sz]ation|eligible|eligibility|right)\s+to"
    r"\s+(?:legally\s+|lawfully\s+)?work\b"
)
_AUTHORIZED_WORDS = _any_case(
    rf"{_TO_WORK}\s+(?:[\w-]+\s+){{0,5}}?(?:in|within)\s+(?:the\s+)?US\b(?!\s+time)"
    # With no country: every posting CodeHired lists is open to people in the US
    rf"|{_TO_WORK}(?!\s+(?:[\w-]+\s+){{0,5}}(?:in|within|from|on|as)\b|\s+(?:states?|checks?)\b)"
    r"|\bUS\s+work\s+authori[sz]ation\b|\bwork\s+authori[sz]ation\s+(?:in|for)\s+(?:the\s+)?US\b"
)

# "US citizens and those authorized to work in the US": what makes it a list of who may apply
_AND_OTHERS = _any_case(
    r"\bor\b|/|\b(?:those|all|any|anyone|everyone|others?|people|individuals|persons)\b"
)

_SPONSOR = _any_case(r"\bsponsor(?:s|ed|ing|ships?)?\b|\bH1B\b")
_NOT = (
    r"\b(?:no|not|cannot|can't|won't|unable|without|never|don't|doesn't|isn't|aren't|nor|neither)\b"
)
_NO_SPONSORSHIP = _any_case(
    rf"{_NOT}[^;]{{0,80}}?\b(?:sponsor|H1B\b)"
    r"|\b(?:sponsor(?:s|ed|ing|ships?)?|H1B)\b[^,;]{0,60}?\b(?:not|cannot|can't|won't|isn't|unavailable)\b"
    r"|\bsponsorship\s*[:-]\s*(?:no|none)\b"
)
_OFFERS_SPONSORSHIP = _any_case(
    r"\bsponsorship\s+(?:is\s+)?(?:available|offered|provided)\b"
    r"|\b(?:we|will|can|do)\s+(?:offer|provide|sponsor)\b"
)
_VISA = _any_case(r"\bvisas?\b|\bimmigration\b|\bemployment\b|\bwork\b|\bH1B\b")
_CLEARANCE = _any_case(r"\bclearances?\b|\bpolygraph\b|\bpublic\s+trust\b|\bTS/SCI\b")

# Sentences that name a status and ask for none, or ask for another country's
_SKIPPED = _any_case(
    r"\bnot\s+(?:be\s+)?(?:an?\s+)?(?:required|necessary|needed|mandatory)\b|\bregardless\b"
    r"|\bdiscriminat|\bwithout\s+regard\b|\bequal\s+(?:employment\s+)?opportunity\b"
    r"|\bnon-?\s?(?:US|citizens?)\b"
    r"|\bcanad(?:a|ian)|\bmexic(?:o|an)|\bUK\b|\bunited\s+kingdom\b|\bbritish\b|\beurope(?:an)?\b"
    r"|\bEU\b|\bireland\b|\bgermany\b|\bfrance\b|\bspain\b|\bpoland\b|\bindia(?:n)?\b"
    r"|\baustralia(?:n)?\b|\bsingapore\b|\bbrazil(?:ian)?\b|\bisrael(?:i)?\b|\bjapan\b"
    r"|\bcountr(?:y|ies)\b"
)
# A way in for someone the rest of the sentence leaves out: no gap
_SOFT = _any_case(
    r"\bprefer|\bideally\b|\ba\s+plus\b|\blicen[sc]es?\b|\basyl|\brefugees?\b|\bprotected\b"
    r"|\bequivalent\b|\bexcept|\bexempt|\bwaivers?\b|\bother\s+(?:valid\s+)?(?:work|visas?|status)\b"
    r"|\blived\b|\bresid(?:e|ed|ing)\b"
)
_OTHER_PERMITS = re.compile(r"\bEADs?\b|\bOPT\b|\bCPT\b|\bTN\s+[Vv]isa")
# More than the status itself: "sole US citizenship", "US citizen who lived here for five years"
_MORE_THAN_STATUS = _any_case(r"\bdual\b|\bsole(?:ly)?\b|\bborn\b|\blived\b|\bresid(?:e|ed|ing)\b")

# Worst first
_FITS: tuple[Fit, ...] = ("gap", "unknown", "meets")


def _each(join: Callable[[Fit, Fit], Fit], one: Reading | None, other: Reading) -> Reading:
    if one is None:
        return other
    pairs = zip(one, other, strict=True)
    fits: list[Fit] = [join(a, b) for a, b in pairs]
    return (fits[0], fits[1], fits[2], fits[3])


def _worst(one: Fit, other: Fit) -> Fit:
    return one if _FITS.index(one) < _FITS.index(other) else other


def _agreed(one: Fit, other: Fit) -> Fit:
    return one if one == other else "unknown"


def _unsure(reading: Reading, fit: Fit) -> Reading:
    """`reading` with "unknown" for every `fit`."""
    return _each(lambda one, _: "unknown" if one == fit else one, reading, reading)


@dataclass
class _Said:
    """What a text says: the statuses it takes, whoever may work here, and sponsorship."""

    # "US citizens or green card holders"
    named: Reading | None = None
    # "Authorized to work in the US"
    work: Reading | None = None
    sponsor: Reading | None = None

    @property
    def together(self) -> Reading | None:
        found: Reading | None = None
        for reading in (self.named, self.work, self.sponsor):
            if reading is not None:
                found = _each(_worst, found, reading)
        return found


def _read(text: str) -> _Said:
    text = _H1B.sub("H1B", _COUNTRY.sub("US", text.replace("’", "'")))
    said = _Said()
    for sentence in _SENTENCE.split(text):
        if _SKIPPED.search(sentence):
            continue
        soft = bool(_SOFT.search(sentence) or _OTHER_PERMITS.search(sentence))
        more = bool(_MORE_THAN_STATUS.search(sentence))

        def as_worded(reading: Reading, soft: bool = soft, more: bool = more) -> Reading:
            reading = _unsure(reading, "gap") if soft else reading
            return _unsure(reading, "meets") if more else reading

        status = _status(sentence)
        if authorized := _AUTHORIZED_WORDS.search(sentence):
            reading = _AUTHORIZED
            if status and not _AND_OTHERS.search(_between(sentence, authorized.start())):
                # "Must be a US citizen and authorized to work in the US" isn't open to all of them
                reading = _each(_agreed, status, _AUTHORIZED)
            said.work = _each(_worst, said.work, as_worded(reading))
        elif status:
            # "Must be a US citizen. Green card holders welcome": the two don't agree
            said.named = _each(_agreed, said.named, as_worded(status))
        if sponsor := _sponsorship(sentence):
            said.sponsor = _each(_worst, said.sponsor, as_worded(sponsor))
    return said


def _status(sentence: str) -> Reading | None:
    if _RESIDENT.search(sentence) or _GC.search(sentence):
        return _RESIDENTS
    if _PERSON.search(sentence):
        return _PERSONS
    return _CITIZENS if _CITIZEN.search(sentence) or _USC.search(sentence) else None


def _between(sentence: str, end: int) -> str:
    """The words from the last status named before `end`, up to it; none when it comes later."""
    before = sentence[:end]
    ends = [
        match.end()
        for pattern in (_RESIDENT, _GC, _PERSON, _CITIZEN, _USC)
        for match in pattern.finditer(before)
    ]
    return before[max(ends) :] if ends else ""


def _sponsorship(sentence: str) -> Reading | None:
    if not _SPONSOR.search(sentence):
        return None
    if _CLEARANCE.search(sentence) and not _VISA.search(sentence):
        # "Unable to sponsor a clearance"
        return None
    refuses = bool(_NO_SPONSORSHIP.search(sentence))
    offers = bool(_OFFERS_SPONSORSHIP.search(sentence))
    if refuses == offers:
        return _UNCLEAR_SPONSOR
    return _NO_SPONSOR if refuses else _SPONSORS


def read_work_authorization(requirement: str, quote: str) -> dict[WorkAuthorization, Fit] | None:
    """How each answer compares with a work authorization requirement; None when the wording has
    nothing these rules can compare, so the user's answer wouldn't help. The posting's own words
    decide, and the model's summary of them only where they are silent or cut short."""
    quoted, summary = _read(quote), _read(requirement)
    reading = quoted.together
    summed_up = summary.together
    if reading is None:
        reading = summed_up
    elif summed_up is not None:
        if summary.named is not None:
            # "US citizen or Green Card", quoting only "US citizens": no gap
            reading = _each(_unless_accepted, reading, summary.named)
        if quoted.named is None and quoted.work is None:
            # "US citizens only", quoting only "no sponsorship": the rest isn't quoted
            reading = _each(_unless_refused, reading, summed_up)
    if reading is None:
        return None
    if _CLEARANCE.search(requirement):
        reading = _unsure(reading, "meets")
    if set(reading) == {"unknown"}:
        return None
    return dict(zip(STATUSES, reading, strict=True))


def _unless_accepted(quoted: Fit, summed_up: Fit) -> Fit:
    return "unknown" if quoted == "gap" and summed_up == "meets" else quoted


def _unless_refused(quoted: Fit, summed_up: Fit) -> Fit:
    return "unknown" if quoted == "meets" and summed_up == "gap" else quoted


def judge_work_authorization(
    requirement: str, quote: str, answer: WorkAuthorization | None
) -> tuple[Fit, bool]:
    """The user's answer against one requirement, and whether an answer would help."""
    reading = read_work_authorization(requirement, quote)
    if reading is None:
        return "unknown", False
    return (reading[answer] if answer else "unknown"), True
