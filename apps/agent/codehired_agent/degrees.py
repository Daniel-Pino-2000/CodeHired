"""Degrees in the fit check (#362): what a posting asks for against the education in the resume the
user has reviewed, in code. The user's degree is compared here and never reaches the model.

* **Level and field.** A Bachelor's in Computer Science meets "Bachelor's degree", "Bachelor's in
  Computer Science" and "Computer Science, Engineering or a related field", and is a gap for
  "Master's required". Only a level that is too low is a gap: a field these rules can't compare
  stays `unknown`, for the user to check.
* **One degree, one requirement.** The degrees a posting requires are alternatives, whether the
  model lists them in one finding or in four: any of them is enough.
* **Finished only.** A degree that is still in progress, or whose dates leave that open, is never
  counted as finished.
* **"Or equivalent experience"** is never a gap.

The API has a port (apps/api/src/utils/degrees.ts) for the daily digest. Both read the levels and
fields in packages/shared/degrees.json and are tested against packages/shared/degree-vectors.json:
change the rules in both and add a case there.
"""

import json
import re
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import date
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel

from codehired_agent.api_client import ApiClient, ApiError

# As the technology dictionary (tools/technologies.py): inside the wheel, or in the repository
_PACKAGED = Path(__file__).resolve().parent / "data" / "degrees.json"
_REPOSITORY = Path(__file__).resolve().parents[3] / "packages" / "shared" / "degrees.json"

Fit = Literal["meets", "gap", "unknown"]


class Degree(BaseModel):
    """One education entry of the reviewed resume, as the user left it."""

    degree: str = ""
    start: str = ""
    end: str = ""


class Education(BaseModel):
    """The degrees to compare with, or why there are none."""

    # `not_read`: nobody asked for it, or reading it failed
    status: Literal["reviewed", "not_reviewed", "no_resume", "not_read"] = "not_read"
    degrees: list[Degree] = []


NOT_READ = Education()


async def load_education(client: ApiClient) -> Education:
    """The education of the signed-in user's reviewed resume. A failure leaves the degree for the
    user to check: the rest of the fit check doesn't need it."""
    try:
        reviewed = await client.get_reviewed_resume()
        if reviewed is None:
            uploaded = (await client.get_resume_status()).file is not None
            return Education(status="not_reviewed" if uploaded else "no_resume")
    except ApiError:
        return NOT_READ
    return Education(
        status="reviewed",
        degrees=[
            Degree(degree=e.degree, start=e.start, end=e.end) for e in reviewed.resume.education
        ],
    )


HIGH_SCHOOL, BACHELOR = 0, 2
# Groups of fields close enough for "or a related field". An electrical engineer is not one for
# "Mechanical Engineering or a related field"
_RELATED_GROUPS = frozenset({"computing", "math"})


@dataclass(frozen=True)
class _Dictionary:
    # Each rank with its names in any case, its exact ones, and the ones only a resume may use:
    # "MS" and "BA" are also a state and a job title
    levels: list[tuple[int, re.Pattern[str], re.Pattern[str], re.Pattern[str]]]
    fields: list[tuple[str, re.Pattern[str]]]
    groups: dict[str, frozenset[str]]
    accepts: dict[str, frozenset[str]]


def _whole(sources: Sequence[str], flags: re.RegexFlag = re.NOFLAG) -> re.Pattern[str]:
    # Nothing to match is a pattern that never does
    return re.compile(rf"(?<![\w.])(?:{'|'.join(sources) or '(?!)'})(?!\w)", re.ASCII | flags)


@lru_cache(maxsize=1)
def _dictionary() -> _Dictionary:
    path = _PACKAGED if _PACKAGED.exists() else _REPOSITORY
    data: dict[str, Any] = json.loads(path.read_text(encoding="utf-8"))
    levels = [
        (
            int(level["rank"]),
            _whole(level["match"], re.IGNORECASE),
            _whole(level.get("exact", [])),
            _whole(level.get("resume", [])),
        )
        for level in data["levels"]
    ]
    fields: list[tuple[str, re.Pattern[str]]] = []
    for name, entry in data["fields"].items():
        fields.append((name, _whole(entry["match"], re.IGNORECASE)))
        fields.append((name, _whole(entry.get("exact", []))))
    return _Dictionary(
        levels=levels,
        fields=fields,
        groups={n: frozenset(e["groups"]) for n, e in data["fields"].items()},
        accepts={n: frozenset(e["accepts"]) for n, e in data["fields"].items() if "accepts" in e},
    )


@dataclass
class Fields:
    """The fields a text names for a degree."""

    # Slugs of the dictionary, broad ones too ("engineering", "stem")
    names: set[str] = field(default_factory=set[str])
    # Everything the text lists, in its own words: "healthcare administration"
    items: set[str] = field(default_factory=set[str])
    # "or a related field"
    related: bool = False

    @property
    def is_any(self) -> bool:
        return not (self.names or self.items or self.related)

    def join(self, other: "Fields") -> None:
        self.names |= other.names
        self.items |= other.items
        self.related = self.related or other.related


@dataclass
class Asked:
    """What one finding asks for."""

    # The fields accepted at each level: "Bachelor's or Master's in Computer Science" has two
    levels: dict[int, Fields]
    # "A degree", no level given: a Bachelor's meets it, and nothing is a gap
    no_level: bool = False
    # "Bachelor's and Master's": the lower one is not enough
    both: bool = False


_CHARS = str.maketrans(
    {"‘": "'", "’": "'", "–": "-", "—": "-", "\u2010": "-", "\u2011": "-", "\u00a0": " "}
)
# "BSCS", "MSEE"
_JOINED = re.compile(r"\b([BM]S)(CS|EE|IT)\b", re.ASCII)
_DEGREE_WORD = re.compile(
    r"(?<!high )(?<!some )(?<!greater )(?<!certain )\bdegrees?\b(?! of (?!science|arts))",
    re.IGNORECASE | re.ASCII,
)
# Where the words about a degree's field end: a sentence, "with 5 years...", "or equivalent
# practical experience"
_FIELD_ENDS = re.compile(
    r"[.;•]|\bwith\b|\bplus\b|\bin lieu\b"
    r"|(?:\b(?:and|or)\b|[,(+&])\s*(?:(?!(?:and|or|plus|with)\b)[\w'+/-]+ ){0,5}?"
    r"(?:experience|years?|yrs?)\b",
    re.IGNORECASE | re.ASCII,
)
_PLACE = r"(?:fields?|disciplines?|areas?|subjects?|majors?|degrees?|stud(?:y|ies)|programs?)"
_RELATED = re.compile(
    rf"\b(?:related|relevant|similar|comparable|allied)\b(?: [\w-]+){{0,2}}? {_PLACE}\b"
    rf"|\bequivalent {_PLACE}\b|\b(?:closely )?related\b",
    re.IGNORECASE | re.ASCII,
)
# Words around a degree that name no field. Any other word left over is a field these rules don't
# know, so the degree stays to be checked
_NOISE = re.compile(
    r"\b(?:a|an|the|of|in|from|or|and|at|any|is|are|be|to|as|for|has|have|having|hold|holding|must|we"
    r"|you|your|our|least|minimum|required?|requires|requirements?|requiring|preferred|preferably"
    r"|strongly|highly|desired|desirable|mandatory|needed|complete|completed|completion|earned"
    r"|obtained|accredited|university|college|institution|school|gpa|qualifications?"
    r"|level|higher|above|greater|better|more|advanced|foreign|equivalent|equivalents|equivalency"
    r"|relevant|similar|other|another|some|bachelors?|bachelor's|deg|masters?|master's|degrees?|diploma"
    r"|fields?|disciplines?|areas?|subjects?|majors?|majoring|study|studies|concentration|program"
    r"|programs|professional|practical|work|experience|years?|four|two|only|honou?rs|hons|cum|laude"
    r"|magna|summa|us|both|either|option|pursuing|currently|enrolled|recently|working|towards?"
    r"|successful|possession|candidates?|s)\b|[^\w\s]|\b\d[\w]*",
    re.IGNORECASE | re.ASCII,
)
_BETWEEN_ITEMS = re.compile(r"[,/;()&]|\bor\b|\band\b", re.IGNORECASE | re.ASCII)
_PREFERRED = re.compile(
    r"\b(?:preferred|a plus|desired|desirable|nice to have|bonus|an advantage|ideal)\b",
    re.IGNORECASE | re.ASCII,
)
_PREFERRED_BEFORE = re.compile(
    r"\b(?:preferably|ideally|preferred|prefer)\b:?(?: an?)?\s*$", re.IGNORECASE | re.ASCII
)
# Only a connector between two levels: "Bachelor's or Master's", "BS/MS", "BS, MS or PhD"
_ONLY_JOINS = re.compile(
    r"[\s,/(]*(?:(?:degrees?|or|and|and/or)[\s,/(]*)*(?:an? )?\s*", re.IGNORECASE | re.ASCII
)
_LISTED = re.compile(r"\s*(?:,|/|&|\bor\b|\band\b)*\s*(?:(?:or|and) )?(?:an? )?", re.IGNORECASE)
_ENDS_WITH_AND = re.compile(r"(?<!/)\band (?:an? )?\s*$", re.IGNORECASE | re.ASCII)

# "or equivalent", "or equivalent practical experience", "in lieu of a degree", "or 8 years of..."
# A "foreign equivalent" is another degree, not experience. Also words that offer the degree as one
# way among others: "or a Master's degree...", "we will also accept a Master's"
_EXPERIENCE_INSTEAD = re.compile(
    rf"\bor (?:(?!foreign\b)[\w-]+ ){{0,3}}?equivalen(?:t|cy)\b(?! {_PLACE}\b)"
    r"|\bequivalent (?:[\w/-]+ ){0,4}experience\b|\bin (?:lieu|place) of\b"
    rf"|\bor (?!more\b)(?:(?!(?:and|or|with|plus|{_PLACE})\b)[\w'+/-]+ ){{0,6}}experience\b"
    r"|\b(?:alternative|alternatively|commensurate|substitutes?|welcome|can satisfy)\b"
    r"|\balso (?:accept|be (?:accepted|considered))|^or\b",
    re.IGNORECASE | re.ASCII,
)
_STUDYING = re.compile(
    r"\b(?:pursuing|enrolled|working towards?|studying|in progress|current students?)\b",
    re.IGNORECASE | re.ASCII,
)
_YEARS = re.compile(r"\b\d{1,2}\s*\+?\s*(?:-\s*\d{1,2}\s*\+?\s*)?(?:years?|yrs?)\b", re.IGNORECASE)
_OR_JUST_BEFORE = re.compile(
    r"\bor (?:(?!(?:and|or|with|plus|related|similar|relevant|comparable|equivalent)\b)"
    r"[\w'+-]+ ){0,4}$",
    re.IGNORECASE | re.ASCII,
)


def _clean(text: str) -> str:
    return _JOINED.sub(r"\1 \2", " ".join(text.translate(_CHARS).split()))


@dataclass
class _Mention:
    start: int
    end: int
    # None: "a degree"
    rank: int | None


def _mentions(text: str, *, resume: bool = False) -> list[_Mention]:
    """The degree levels a text names, in order, or the word "degree" when it names none."""
    found = [
        _Mention(m.start(), m.end(), rank)
        for rank, any_case, exact, on_resume in _dictionary().levels
        for pattern in (any_case, exact, *([on_resume] if resume else []))
        for m in pattern.finditer(text)
    ]
    kept: list[_Mention] = []
    for mention in sorted(found, key=lambda m: (m.start, -m.end)):
        if not kept or mention.start >= kept[-1].end:
            kept.append(mention)
    return kept or [_Mention(m.start(), m.end(), None) for m in _DEGREE_WORD.finditer(text)]


def _field_spans(text: str) -> list[tuple[int, int, str]]:
    found = [(*m.span(), name) for name, p in _dictionary().fields for m in p.finditer(text)]
    kept: list[tuple[int, int, str]] = []
    for start, end, name in sorted(found, key=lambda m: (m[0], -m[1])):
        if not kept or start >= kept[-1][1]:
            kept.append((start, end, name))
    return kept


def _fields(text: str) -> Fields:
    """The fields listed in the words after (or before) a degree."""
    related = bool(_RELATED.search(text))
    rest = _RELATED.sub(" , ", text)
    items = {
        " ".join(_NOISE.sub(" ", item).split()).lower() for item in _BETWEEN_ITEMS.split(rest)
    } - {""}
    return Fields({name for *_, name in _field_spans(rest)}, items, related)


def _fields_before(text: str, level: bool) -> Fields:
    """The field right before a degree: "Computer Science or Engineering degree", "nursing
    degree"."""
    text = re.split(r"[.;:]", text)[-1].rstrip()
    start = len(text)
    related = list(_RELATED.finditer(text))
    if related and related[-1].end() == start:
        start = related[-1].start()
    for left, right, _ in reversed(_field_spans(text)):
        # The first one ends right at the degree; the ones before it are listed with it
        between = text[right:start]
        if start == len(text) and between.strip() or not _LISTED.fullmatch(between):
            break
        start = left
    if start < len(text):
        return _fields(text[start:])
    # "A nursing degree": a field these rules don't know. "Requires a Bachelor's" names none
    word = text.rsplit(" ", 1)[-1]
    return Fields() if level or not _NOISE.sub("", word).strip() else Fields(items={word.lower()})


def read_asked(text: str) -> Asked | None:
    """The degree a text asks for, or None when it asks for none."""
    text = _clean(text)
    mentions = _mentions(text)
    if not mentions:
        return None
    ends = [*(m.start for m in mentions[1:]), len(text)]
    # "Bachelor's required, Master's preferred" asks for the Bachelor's
    wished = [
        bool(
            _PREFERRED.search(text[m.end : end])
            or _PREFERRED_BEFORE.search(text[: m.start].lower())
        )
        for m, end in zip(mentions, ends, strict=True)
    ]
    if not all(wished):
        kept = [(m, e) for m, e, w in zip(mentions, ends, wished, strict=True) if not w]
        mentions, ends = [m for m, _ in kept], [e for _, e in kept]

    parts: list[Fields] = []
    both = False
    for n, (mention, end) in enumerate(zip(mentions, ends, strict=True)):
        after = text[mention.end : end]
        cut = _FIELD_ENDS.search(after)
        named = _fields(after[: cut.start()] if cut else after)
        if named.is_any:
            before = text[mentions[n - 1].end if n else 0 : mention.start]
            named = _fields_before(before, level=mention.rank is not None)
        parts.append(named)
        both = both or (n + 1 < len(mentions) and bool(_ENDS_WITH_AND.search(after)))
    # "Bachelor's or Master's in Computer Science": the field belongs to both
    for n in range(len(parts) - 2, -1, -1):
        between = text[mentions[n].end : mentions[n + 1].start]
        if parts[n].is_any and _ONLY_JOINS.fullmatch(between):
            parts[n] = parts[n + 1]
    # "Bachelor's in Computer Science, or a Master's"
    for n in range(1, len(parts)):
        if parts[n].is_any:
            parts[n] = parts[n - 1]

    levels: dict[int, Fields] = {}
    for mention, named in zip(mentions, parts, strict=True):
        _add(levels, BACHELOR if mention.rank is None else mention.rank, named)
    if both:
        levels = {max(levels): levels[max(levels)]}
    return Asked(levels, no_level=all(m.rank is None for m in mentions), both=both)


def _add(levels: dict[int, Fields], rank: int, named: Fields) -> None:
    """Adds the fields one more alternative accepts at a level. One that names none ("Bachelor's
    degree", beside "Bachelor's in Computer Science") is the same degree told shorter."""
    if rank not in levels:
        levels[rank] = Fields()
    levels[rank].join(named)


def asked_by(category: str, requirement: str, quote: str) -> Asked | None:
    """The degree a finding asks for: by the requirement's own words, and by its quote for the
    level or the field they leave out. None when it is about something else."""
    if category not in ("experience", "required_skill", "nice_to_have_skill", "other"):
        return None
    asked, quoted = read_asked(requirement), read_asked(quote)
    if asked is None:
        # "Computer Science", quoting "Bachelor's Degree Computer Science"
        named = _fields(_clean(requirement))
        known = " ".join(name for *_, name in _field_spans(_clean(requirement)))
        only_fields = named.related or (known and _only_fields(_clean(requirement)))
        if category != "experience" or quoted is None or not only_fields:
            return None
        return Asked({min(quoted.levels): named}, quoted.no_level, quoted.both)
    if quoted is None:
        return asked
    if asked.no_level and not quoted.no_level:
        named = asked.levels[BACHELOR]
        if named.is_any:
            return quoted
        return Asked({min(quoted.levels): named}, both=quoted.both)
    for rank, named in asked.levels.items():
        if named.is_any and rank in quoted.levels:
            asked.levels[rank] = quoted.levels[rank]
    return asked


def _only_fields(text: str) -> bool:
    text = _RELATED.sub(" ", text)
    for start, end, _ in reversed(_field_spans(text)):
        text = f"{text[:start]} {text[end:]}"
    return not _NOISE.sub(" ", text).strip()


def experience_instead(text: str) -> bool:
    """Whether experience will do in place of the degree: "or equivalent experience"."""
    return bool(_EXPERIENCE_INSTEAD.search(_clean(text)))


def is_for_students(text: str) -> bool:
    """Whether the posting wants people still working on the degree: "currently pursuing a
    Bachelor's"."""
    return bool(_STUDYING.search(_clean(text)))


def either_years_or_degree(text: str) -> bool:
    """Whether the years asked for and the degree are a choice ("Bachelor's degree or 5+ years"),
    not both needed ("Bachelor's degree and 5+ years")."""
    text = _clean(text)
    years, degree = _YEARS.search(text), next(iter(_mentions(text)), None)
    if years is None or degree is None:
        return False
    between = (
        text[degree.end : years.start()]
        if degree.start < years.start()
        else text[years.end() : degree.start]
    )
    return bool(_OR_JUST_BEFORE.search(f"{between.rstrip()} "))


# --- The resume's side --------------------------------------------------------------------------

_MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
_SEASONS = {"spring": 5, "summer": 8, "fall": 12, "autumn": 12, "winter": 12}
_ENDS_ON = re.compile(
    r"(?:\b(?P<word>jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|spring|summer|fall|autumn|winter)"
    r"[a-z]*\.?,?\s*(?:\d{1,2},?\s+)?|\b(?P<number>0?[1-9]|1[0-2])\s*[/.-]\s*)?"
    r"(?:\b(?P<year>(?:19|20)\d\d)|'(?P<short>\d\d))\b(?:-(?P<iso>0[1-9]|1[0-2])\b)?",
    re.IGNORECASE | re.ASCII,
)
_NOT_FINISHED = re.compile(
    r"\b(?:present|current(?:ly)?|now|ongoing|today|in progress|expected|anticipated|pursuing"
    r"|candidate|incomplete|unfinished|(?:not|never) (?:completed?|finished)|did not|dropped out"
    r"|withdrew|left|coursework|credits? (?:completed|earned|towards?)|courses? towards?"
    r"|some college|studying|student|to date|tbd)\b",
    re.IGNORECASE | re.ASCII,
)
_EXPECTED = re.compile(
    r"^(?:expected|anticipated|est\.?|estimated)(?: graduation)?(?: in)?:?\s*", re.IGNORECASE
)
_MINOR = re.compile(r"[,;(|]?\s*(?:with (?:an? )?)?\bminors?\b.*$", re.IGNORECASE | re.ASCII)
# Entries of an education section that are no degree
_NO_DEGREE = re.compile(
    r"\b(?:certificat\w*|bootcamp|boot camp|nanodegree|courses?|diploma|training|workshop)\b",
    re.IGNORECASE | re.ASCII,
)


@dataclass
class _Held:
    # None: no level these rules can read
    rank: int | None
    fields: Fields
    finished: bool
    text: str


def _last_date(text: str) -> tuple[int, int | None] | None:
    """The last year a text gives, with its month when it has one."""
    found = list(_ENDS_ON.finditer(text))
    if not found:
        return None
    last = found[-1]
    year = int(last["year"]) if last["year"] else 2000 + int(last["short"])
    if last["word"]:
        word = last["word"].lower()
        return year, _SEASONS.get(word) or _MONTHS.index(str(word)) + 1
    number = last["number"] or last["iso"]
    return year, int(number) if number else None


def _held(entry: Degree, today: date) -> _Held | None:
    """One education entry; None for a course or a certificate, which is no degree."""
    text = _clean(entry.degree)
    start, end = _clean(entry.start), _clean(entry.end)
    degree = _MINOR.sub("", text)
    mentions = _mentions(degree, resume=True)
    if not mentions and _NO_DEGREE.search(text):
        return None
    ranks = [m.rank for m in mentions if m.rank is not None]
    rest = degree
    for mention in reversed(mentions):
        rest = f"{rest[: mention.start]} , {rest[mention.end :]}"
    # The date inside "BSc Computer Science (2019)" is the end when the entry gives none
    ends = _last_date(end) or (None if end else _last_date(text))

    note = ""
    finished = True
    if _NOT_FINISHED.search(f"{text} | {end}") or (ends and _later(ends, today)):
        finished = False
        when = _EXPECTED.sub("", end) if _last_date(end) else ""
        note = ", in progress" + (f", ends {when}" if when else "")
        if ends and not _later(ends, today):
            # "Expected May 2025", long past: the words the user left are all there is to say
            note = f", {end}" if _NOT_FINISHED.search(end) else ""
    elif ends and ends == (today.year, None):
        # "2022 - 2026" during 2026: students write their dates this way too
        finished = False
        note = f", ends {end}" if end else ""
    elif ends is None and start:
        finished = False
        note = ", no end date"
    return _Held(max(ranks, default=None), _fields(rest), finished, f"{text}{note}")


def _later(ends: tuple[int, int | None], today: date) -> bool:
    """Whether a date is still to come. This month counts; a year alone only from the next one."""
    year, month = ends
    return year > today.year or (year == today.year and month is not None and month >= today.month)


def _right_field(held: Fields, asked: Fields) -> bool:
    if asked.is_any or held.items & asked.items:
        return True
    groups, accepts = _dictionary().groups, _dictionary().accepts
    for name in held.names:
        if name in asked.names or any(
            groups[name] & accepts.get(a, frozenset()) for a in asked.names
        ):
            return True
        if asked.related and (
            any(groups[name] & groups[a] & _RELATED_GROUPS for a in asked.names)
            # "Engineering or a related field", with no kind of engineering named
            or ("engineering" in asked.names and "computing" in groups[name])
        ):
            return True
    return False


@dataclass
class Answer:
    fit: Fit
    # What was compared, from the resume; None when there is no reviewed resume to compare
    text: str | None = None


NO_DEGREE_LISTED = "no degree listed"


def judge_degree(asked: Asked, education: Education, today: date, *, studying: bool) -> Answer:
    """The degrees of the reviewed resume against one asked for. `studying`: the posting is for
    people still working on it ("currently pursuing a Bachelor's")."""
    if education.status != "reviewed":
        return Answer("unknown")
    # "Bachelor's and 5 years, or a high school diploma and 8": the diploma asks for more years, so
    # it neither meets the requirement alone nor leaves a gap
    levels = {r: f for r, f in asked.levels.items() if r > HIGH_SCHOOL} or asked.levels
    held = [h for h in (_held(entry, today) for entry in education.degrees) if h is not None]
    if not held:
        return Answer("unknown", NO_DEGREE_LISTED)

    def fits(h: _Held) -> bool:
        if h.rank is None:
            return False
        if min(levels) == HIGH_SCHOOL and h.rank > HIGH_SCHOOL:
            return True
        return (h.finished != studying) and any(
            h.rank >= rank and _right_field(h.fields, named) for rank, named in levels.items()
        )

    if met := next((h for h in held if fits(h)), None):
        return Answer("meets", met.text)
    text = "; ".join([*dict.fromkeys(h.text for h in held if h.text)][:3]) or NO_DEGREE_LISTED
    too_low = all(h.rank is not None and h.rank < min(asked.levels) for h in held)
    if too_low and not (asked.no_level or asked.both or studying):
        return Answer("gap", text)
    return Answer("unknown", text)


def joined(asked: Sequence[Asked]) -> Asked:
    """Several findings about one degree as one: any of them is enough."""
    if len(asked) == 1:
        return asked[0]
    levels: dict[int, Fields] = {}
    for one in asked:
        for rank, named in one.levels.items():
            _add(levels, rank, named)
    return Asked(levels, all(a.no_level for a in asked), any(a.both for a in asked))


def joined_text(texts: Sequence[str]) -> str:
    """ "Bachelor's degree in Computer Science, Engineering or Related Field", from the findings'
    own words."""
    texts = list({t.lower(): t for t in reversed(texts)}.values())[::-1]
    texts = [t for t in texts if not any(t != o and t.lower() in o.lower() for o in texts)]
    words = [t.split() for t in texts]
    shared = 0
    while len(texts) > 1 and all(
        len(w) > shared + 1 and w[shared].lower() == words[0][shared].lower() for w in words
    ):
        shared += 1
    rests = [" ".join(w[shared:]) for w in words]
    listed = rests[0] if len(rests) == 1 else f"{', '.join(rests[:-1])} or {rests[-1]}"
    return " ".join([*words[0][:shared], listed])


# --- To earn after being hired ------------------------------------------------------------------

_TO_EARN = re.compile(
    r"\b(?:certif\w*|credentials?|licen[sc]\w*|accreditation)\b", re.IGNORECASE | re.ASCII
)
_SPAN = r"(?:\w+[ -]){0,3}?(?:days?|weeks?|months?|years?)"
_OF_HIRE = (
    rf"{_SPAN} (?:of|after|from|following) (?:the |your |their )?(?:date of )?"
    r"(?:employment|hir(?:e|ing)|start(?:ing)?|joining|onboarding)"
)
_AFTER_HIRE = re.compile(
    rf"\bwithin (?:the |your |their )?(?:first {_SPAN}|{_OF_HIRE})\b"
    r"|\b(?:after|once) (?:being |you are |you're )?hired?\b"
    r"|\b(?:obtain|obtained|earn|earned|acquire|acquired|achieve|complete|completed|get|pass)\b"
    rf" (?:[\w+-]+ ){{0,6}}?within (?!(?:the )?(?:last|past)\b){_SPAN}\b",
    re.IGNORECASE | re.ASCII,
)
# Between the certification and the time: something else is asked for now
_ANOTHER = re.compile(r"[;,.]|\b(?:and|or|but|required|must|current|active)\b", re.IGNORECASE)

# A qualification that isn't called a certification (#395), right before a time that names the
# hiring: "Cogito Fundamentals", "obtain required formal training". Only the wordings seen in real
# postings: anything else to do by then (a clearance, a move) is still a requirement
_WITHIN_OF_HIRE = re.compile(
    rf"\bwithin (?:the |your |their )?{_OF_HIRE}\b(?: date\b)?", re.IGNORECASE | re.ASCII
)
_NAMED_COURSE = re.compile(r"\b(?:[A-Z][\w+#-]* ){1,4}Fundamentals\s*$", re.ASCII)
_TRAINING = re.compile(
    r"\b(?:obtain|complete) (?:(?!(?:to|and|or)\b)[a-z-]+ ){0,4}training\s*$",
    re.IGNORECASE | re.ASCII,
)
_WORD = re.compile(r"[\w+#-]+", re.ASCII)
_AROUND = frozenset(
    ["a", "an", "be", "candidate", "ability", "able", "employee", "must", "selectee", "the", "to"]
)


def after_hire(category: str, requirement: str, quote: str) -> bool:
    """Whether a finding is a certification, a named course or a training to earn once hired
    ("within the first year of employment"), not one to have now."""
    if category not in ("experience", "required_skill", "nice_to_have_skill", "other"):
        return False
    requirement, quote = _clean(requirement), _clean(quote)
    return _certified_later(requirement, quote) or _trained_later(requirement, quote)


def _trained_later(requirement: str, quote: str) -> bool:
    """A named course or a training, when the requirement asks for that and nothing else."""
    asked = set(_WORD.findall(_WITHIN_OF_HIRE.sub(" ", requirement).lower())) - _AROUND
    for text in (requirement, quote):
        for time in _WITHIN_OF_HIRE.finditer(text):
            before = text[: time.start()]
            found = _NAMED_COURSE.search(before) or _TRAINING.search(before)
            words = _WORD.findall(found[0].lower()) if found else []
            if words and words[-1] in asked and asked <= set(words):
                return True
    return False


def _certified_later(requirement: str, quote: str) -> bool:
    if not _TO_EARN.search(f"{requirement} {quote}"):
        return False
    if _AFTER_HIRE.search(requirement):
        return True
    time = _AFTER_HIRE.search(quote)
    if time is None:
        return False
    # "Security+ now, and CISSP within six months": the time belongs to the words right before it
    before = quote[: time.start()].lower()
    names = [w for w in re.findall(r"[\w+#-]{2,}", requirement.lower()) if not _TO_EARN.search(w)]
    spots = [before.rfind(w) + len(w) for w in names if w in before]
    if len(_TO_EARN.findall(before)) < 2 and not spots:
        return True
    return bool(spots) and not _ANOTHER.search(before[max(spots) :])
