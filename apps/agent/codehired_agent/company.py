"""The line of a posting that says what the company is or does (#410).

A cover letter says it in a sentence, a long posting keeps it when it is shortened, and a letter
without it is asked for once more. So a wrong line is worse than none: what isn't clearly about the
company's business is not taken for it.

Two things decide, not a list of sentences. The line has to open with the company ("The Acme Group
is...", "Today Acme is...", "At Acme, we build...") and go on with what a business is or does. And
it may not be about working there: pay, perks, hiring, the team, the office.
"""

import re
from functools import lru_cache
from typing import Literal

Subject = Literal["name", "we"]

_LEGAL_FORM = r"(?:inc|llc|ltd|corp|co|gmbh|plc|limited|corporation)\b\.?"

# What a business does for others. Not "we believe", "we value", "we move fast". sentences.py
# knows them as verbs from here (#418)
BUSINESS_VERBS = """
    accelerate automate bring build combine connect create deliver design develop discover empower
    enable equip give handle help make manufacture offer operate partner power produce protect
    provide publish run secure sell serve simplify transform unify
    """.split()  # noqa: SIM905


def _forms(verb: str) -> tuple[str, str]:
    """ "builds?" and "building"."""
    if verb.endswith("fy"):
        return f"{verb[:-1]}(?:y|ies)", f"{verb}ing"
    doubled = {"run": "running", "equip": "equipping"}
    return f"{verb}s?", doubled.get(verb, f"{verb.removesuffix('e')}ing")


_DOES = "|".join(_forms(verb)[0] for verb in BUSINESS_VERBS)
_DOING = "|".join(_forms(verb)[1] for verb in BUSINESS_VERBS)
_BUSINESS = re.compile(
    r"\s+(?:\w+ly\s+|now\s+|also\s+)?(?:"
    rf"(?:(?:is|are)\s+(?:\w+ly\s+|now\s+)?(?:{_DOING})|(?:{_DOES})"
    rf"|(?:(?:is|are)\s+on\s+a\s+mission|mission\s+is)\s+to\s+(?:{_DOES}))\b"
    # "We build for the future", "we operate in 25 countries", "we provide these tools to..."
    r"(?!\s*:|\s+(?:in|for|from|like|as|on|at|across|over|closely|this|that|these|those|it|them)\b)"
    # "Is the leading", "is Europe's leading", not "is a startup."
    r"|(?:is|are)\s+(?:an?|the|one\s+of|(?-i:[A-Z])[\w-]+(?:\s+(?-i:[A-Z])[\w-]+)?['’]s)\s+(?!\S+(?:\s+company)?\W*$))",
    re.I,
)
# About working there, or being hired there
_WORKING_THERE = re.compile(
    r"\b(?:benefits?|referral|compensation|salar(?:y|ies)|competitive\s+pay|bonus(?:es)?|perks?"
    r"|(?:medical|dental|vision|life)\s+insurance|401\s?\(?k\)?|total\s+rewards"
    r"|rewards\s+package|reimburse\w*|paid\s+(?:\w+\s+)?(?:time|leave)|visas?|equal"
    r"|employ(?:er|ment)\w*|our\s+(?:\w+\s+)?(?:employees|people|colleagues)"
    r"|employees\s+(?:to|who|working|distributed|across|in)|subsidiary|applicants?"
    r"|applications?\s+from|candidates?|hir(?:e|es|ing)|recruit\w*|interview\w*|job|roles?|disabilit\w+"
    r"|accommodations?|divers(?:e|ity)|inclusi\w+|cultures?|workplaces?|work\s+environment"
    r"|place\s+(?:to|for|where)|careers?|team|crew|in-person|e-verify"
    r"|(?:fully[- ]|a\s+)remote|remote-first|hybrid\s+(?:work\w*|model|schedule|company))\b",
    re.I,
)


def company_words(company: str) -> re.Pattern[str]:
    """The company's name in a text, without its legal form."""
    return re.compile(rf"(?<![\w-]){re.escape(_plain(company))}(?!\w)", re.I)


def _plain(company: str) -> str:
    return re.sub(rf",?\s+{_LEGAL_FORM}$", "", company.strip(), flags=re.I).strip()


@lru_cache(maxsize=256)
def _subject(company: str) -> re.Pattern[str]:
    plain = _plain(company)
    # "Acme Insurance" or "Acme.ai" calls itself "Acme", with a capital
    first = re.split(r"[\s.]", plain)[0]
    short = rf"|{re.escape(first)}" if len(first) > 2 and first[0].isupper() else ""
    name = rf"(?:(?i:{re.escape(plain)}){short})(?!\w)"
    # "The Acme Group", "Acme, Inc.", "Acme (NYSE: ACM)", "Acme, the search company,"
    more = (
        rf"(?:,?\s+(?i:{_LEGAL_FORM}))?[™®]?(?:\s+[A-Z][\w&-]*){{0,2}}(?:\s*\([^()]*\))?"
        r"(?:,[^,]{2,60},)?"
    )
    # "Today", "At Acme,", "Founded in 2012,"
    opening = (
        rf"(?:(?P<at>(?i:(?:here\s+)?at)\s+{name}{more}?,?\s+)"
        r"|(?i:today|now)\s+|[A-Z][^,]{0,80},\s+)"
    )
    return re.compile(
        rf"^{opening}?(?:(?P<we>(?i:we|our(?=\s+mission\b)))(?!\w)"
        rf"|(?i:the\s+)?(?P<name>{name}){more}(?:['’]s)?)"
    )


def after_company(text: str, company: str) -> tuple[Subject, str] | None:
    """What a line goes on with after the company it opens with, by name or as "we"."""
    text = re.sub(r"^((?:.*?\s)?we)['’]re\b", r"\1 are", text, count=1, flags=re.I)
    found = _subject(company).match(text) if _plain(company) else None
    if found is None:
        return None
    # "At Acme, we build" is the company, a bare "we build" can be a team
    return ("we" if found["we"] and not found["at"] else "name"), text[found.end() :]


def says_what_it_does(text: str, company: str) -> Subject | None:
    """Whether a line says what the company is or does, and how it names it."""
    found = after_company(text, company)
    if found is None or not _BUSINESS.match(found[1]) or _WORKING_THERE.search(text):
        return None
    return found[0]
