"""Whose work a line of the resume is (#318): the roles, schools and projects of a resume, each with
its lines, and what a sentence says of them.

A fact check asks whether a line of the resume states a fact. It doesn't ask where: "At <college>, I
rewrote AI-generated code across 500+ tasks" passes when another employer's line has the 500 tasks.
So does a sentence that names no employer, after one about the college. An `Entry` holds what is
needed to tell: what a sentence can call it (the employer, the title, the project's name), its
dates, and the ids of its lines.

`file_entries` finds them in a resume file's plain text, by its layout alone (a line with a range
of dates, a line over bullets, the section's heading). It leaves out what it isn't sure of: a line
in no entry is checked as before.
"""

import re
from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Literal

from codehired_agent.articles import article_before
from codehired_agent.claims import Problem, Source, content_words, plain_characters, problems
from codehired_agent.models import StructuredResume
from codehired_agent.periods import RANGE
from codehired_agent.resume_parse import (
    NO_EMPLOYER,
    SCHOOL,
    Line,
    has_bullet,
    is_heading,
    item_text,
    normalize,
)
from codehired_agent.schools import has_job_at

EntryKind = Literal["role", "education", "project", "item"]


@dataclass(frozen=True)
class Entry:
    # Its header's source id (`r1`, `L31`), or its own line's for an `item`, which has no header
    id: str
    kind: EntryKind
    # Every line it holds, its header lines included
    ids: frozenset[str]
    # The employer, the school or the project, as the resume writes it; "" when it isn't clear
    name: str = ""
    # A role's title
    title: str = ""
    start: str = ""
    end: str = ""
    # The header lines besides `id`: a file often gives the employer on a line of its own
    header: tuple[str, ...] = ()
    # Other names a sentence can call it by: "Remotask" of "Remotask & DataAnnotation"
    aliases: tuple[str, ...] = field(default=())
    # Under a heading that says projects
    is_project: bool = False


# --- Names -------------------------------------------------------------------------------------

JOB_WORD = re.compile(
    r"\b(?:engineer|developer|programmer|architect|analyst|scientist|administrator|manager|lead"
    r"|director|designer|consultant|tutor|teacher|instructor|trainer|assistant|intern|internship"
    r"|specialist|technician|tester|researcher|coordinator|officer|associate|barista|cashier|clerk"
    r"|founder|owner|freelancer|freelance|contractor|volunteer|mentor|writer|editor|supervisor"
    r"|representative|agent|president|head|member|fellow|student|worker|server|driver|nurse|sre"
    r"|annotator|labeler|reviewer|evaluator|auditor|accountant|bookkeeper|receptionist|translator"
    r"|interpreter|strategist|recruiter|advisor|adviser|counselor|operator|mechanic|electrician"
    r"|installer|dispatcher|host|hostess|waiter|waitress|cook|lifeguard|coach|marketer|author"
    r"|journalist|photographer|producer|apprentice|trainee|co-?op|sales\w*)\b",
    re.I,
)
_PLACE = re.compile(
    r"^(?:remote|hybrid|on-?site|full[- ]time|part[- ]time|contract|usa?|uk|[A-Z]{2})$", re.I
)
_COMPANY_FORM = re.compile(r",?\s+(?:inc|llc|ltd|corp|co|gmbh|plc|limited|corporation)\.?$", re.I)
_PARTS = re.compile(r"\s*(?:[|•·\t]|,\s|\s[-–—]\s|\s@\s|\sat\s)\s*")
_DEGREE = re.compile(
    r"\b(?:b\.?s\.?c?|m\.?s\.?c?|b\.?a|m\.?a|mba|ph\.?d|bachelor\S*|master\S*|associate of"
    r"|degree|diploma|bootcamp|minor|major)\b",
    re.I,
)
_PROJECTS = re.compile(r"\bprojects?\b", re.I)
_EDUCATION = re.compile(r"\b(?:education|training|coursework|courses|academic)\b", re.I)
# Sections whose lines belong to no work in particular
_ABOUT_ALL = re.compile(
    r"\b(?:summary|profile|objective|about|overview|skills?|competenc\w+|expertise|technolog\w+"
    r"|tools|languages?|interests?|hobbies|contact|references?|qualifications)\b",
    re.I,
)
# "Tidepool: an open-source library", "RecipeBox - a Node.js app"
_ITEM_NAME = re.compile(r"^([A-Z][\w.+#&’' ]{1,40}?)\s*(?::\s|\s[-–—|]\s|\s\()")


def _aliases(name: str) -> tuple[str, ...]:
    """The other names of an employer: without its "Inc.", and both of "Rail + Sea"."""
    plain = _COMPANY_FORM.sub("", name).strip()
    found = [plain]
    if re.search(r"\s(?:&|and|/|\+)\s|/|\(", plain):
        found += [p.strip(" )") for p in re.split(r"\s+(?:&|and|/|\+)\s+|/|\(", plain)]
    # "Brightline" for "Brightline Logistics": a first word that is a name by itself. Not a
    # school's: "Florida" is a place
    first = plain.split()[0] if len(plain.split()) > 1 else ""
    if (
        len(first) >= 6
        and first[0].isupper()
        and not _GENERIC.match(first)
        and not SCHOOL.search(plain)
    ):
        found.append(first)
    return tuple(dict.fromkeys(a for a in found if len(a) > 2 and a != name))


_GENERIC = re.compile(
    r"^(?:global|national|international|american|united|general|central|western|eastern|northern"
    r"|southern|digital|software|systems?|technolog\w+|community|university|college|school|public"
    r"|private|advanced|applied|modern|creative|research|department|freelance|self\S*|personal"
    r"|google|amazon|microsoft|apple|oracle|docker|github|salesforce|databricks|snowflake)$",
    re.I,
)


def _pattern(names: Sequence[str]) -> re.Pattern[str] | None:
    names = [plain_characters(n) for n in names if n]
    if not names:
        return None
    # A one-word name keeps its capital: "Square" the employer isn't "square"
    parts = [
        re.escape(n) if len(n.split()) == 1 else f"(?i:{re.escape(n)})"
        for n in sorted(names, key=len, reverse=True)
    ]
    return re.compile(rf"(?<![\w-])(?:{'|'.join(parts)})(?!\w|-\w|\.\w)")


def name_pattern(entry: Entry) -> re.Pattern[str] | None:
    """Finds the employer, school or project in a text, None when it has no clear name."""
    return _pattern([entry.name, *entry.aliases])


# --- The entries of a structured resume --------------------------------------------------------


def structured_entries(resume: StructuredResume) -> list[Entry]:
    found: list[Entry] = []
    for role in resume.experience:
        name = " ".join(role.company.split())
        found.append(
            Entry(
                role.id,
                "role",
                frozenset([role.id, *(b.id for b in role.bullets)]),
                name,
                " ".join(role.title.split()),
                role.start,
                role.end,
                aliases=_aliases(name) if name else (),
            )
        )
    for school in resume.education:
        name = " ".join(school.school.split())
        found.append(
            Entry(
                school.id,
                "education",
                frozenset([school.id, *(d.id for d in school.details)]),
                name,
                aliases=_aliases(name) if name else (),
            )
        )
    for section in resume.sections:
        if _ABOUT_ALL.search(section.heading):
            continue
        projects = bool(_PROJECTS.search(section.heading))
        title = ""
        name = ""
        ids: list[str] = []
        for item in section.items:
            if item.title:
                if title:
                    found.append(Entry(title, "project", frozenset(ids), name, is_project=projects))
                title, name, ids = item.id, _project_name(item.text), [item.id]
            elif title:
                ids.append(item.id)
        if title:
            found.append(Entry(title, "project", frozenset(ids), name, is_project=projects))
        else:
            found += _items([(i.id, i.text) for i in section.items], projects)
    return found


def _project_name(text: str) -> str:
    """ "TreasureMap" of "TreasureMap | Kotlin, Ktor"."""
    first = re.split(r"\s*[|•·\t]\s*|:\s|\s[-–—]\s|\s\(|,\s", item_text(text))[0].strip()
    return first if 1 <= len(first.split()) <= 6 else ""


def _items(lines: Sequence[tuple[str, str]], projects: bool) -> list[Entry]:
    """A section's lines with no title among them, each on its own. In a list where some give a
    project's name, one that doesn't may be about the project above it: it is left out."""
    found: list[Entry] = []
    for source_id, text in lines:
        match = _ITEM_NAME.match(item_text(text)) if projects else None
        name = match[1].strip() if match and len(match[1].split()) <= 4 else ""
        ids = frozenset([source_id])
        found.append(Entry(source_id, "item", ids, name, is_project=projects))
    return [e for e in found if e.name] or found


# --- The entries of a file's lines -------------------------------------------------------------


def _heading(text: str) -> bool:
    if has_bullet(text) or RANGE.search(text):
        return False
    return is_heading(text, cited=True)


def _labelled(text: str) -> bool:
    """A line that is a section of its own ("Skills: Go, Redis", "Education: BSc, 2019")."""
    label, colon, _ = text.partition(":")
    return bool(colon) and not has_bullet(text) and is_heading(label, cited=True)


def file_entries(lines: Sequence[Line]) -> list[Entry]:
    """The roles, projects and schools a file's lines show by their layout."""
    found: list[Entry] = []
    section = ""
    # Lines that may give a school by themselves, with no bullets or range of dates to tell it by
    schools: list[Line] = []
    # Lines since the last bullet or heading that may be the next entry's first header lines
    run: list[Line] = []
    header: list[Line] = []
    body: list[Line] = []
    items: list[tuple[str, str]] = []

    def close() -> None:
        nonlocal header, body
        if header:
            entry = _file_entry(header, body, section, found[-1] if found else None)
            if entry is not None:
                found.append(entry)
        header, body = [], []

    def close_section() -> None:
        nonlocal items, run
        close()
        found.extend(_items(items, bool(_PROJECTS.search(section))))
        items, run = [], []

    for n, line in enumerate(lines):
        text = line.text
        if _heading(text):
            close_section()
            section = normalize(text).rstrip(" :")
            continue
        if _labelled(text):
            if _EDUCATION.search(text.partition(":")[0]):
                schools.append(line)
            close()
            run = []
            continue
        dated = RANGE.search(text) is not None
        if has_bullet(text) or (line.goes_on and not dated):
            if header:
                body.append(line)
            elif has_bullet(text) and section and not _ABOUT_ALL.search(section):
                items.append((line.id, text))
            run = []
            continue
        if section and _ABOUT_ALL.search(section) and not dated:
            continue
        if _EDUCATION.search(section):
            schools.append(line)
        opens = _bulleted(lines, n + 1)
        if dated or (opens and section):
            if header and not body and not (dated and _is_dated(header)):
                # The employer's line under the title's, or the other way round
                header.append(line)
            else:
                # A line of dates alone has the title and the employer above it
                above = run[-2:] if dated and not _around_dates(text) else run[-1:]
                close()
                header = [*(a for a in above if section and _heads(a.text, section)), line]
                run = []
        elif header and not body and _short(text):
            header.append(line)
        elif header and not _starts_entry(lines, n):
            body.append(line)
        else:
            if not header and not _starts_entry(lines, n) and _PROJECTS.search(section):
                items.append((line.id, text))
            close()
            run.append(line)
    close_section()
    taken = {i for e in found for i in e.ids}
    found += [e for line in schools if line.id not in taken and (e := _school(line))]
    return found


def _school(line: Line) -> Entry | None:
    """The school a line gives by itself: "Full-Stack Bootcamp, CodeForge Academy, 2025". Not one
    that gives a job there too."""
    text = line.text.partition(":")[2] if _labelled(line.text) else line.text
    parts = [p.strip(" ()|,–—-") for p in _PARTS.split(plain_characters(text))]
    named = [p for p in parts if SCHOOL.search(p) and p[:1].isupper() and len(p.split()) <= 8]
    if not named or JOB_WORD.search(text):
        return None
    # The academy, not its bootcamp
    name = next((p for p in named if not _DEGREE.search(p)), named[0])
    others = tuple(p for p in named if p != name)
    ids = frozenset([line.id])
    return Entry(line.id, "education", ids, name, aliases=(*_aliases(name), *others))


_YEAR = re.compile(r"\b(?:19|20)\d\d\b")


def _heads(text: str, section: str) -> bool:
    """Whether the line above an entry's is part of its header. One with a year ends the entry
    before it ("Remote, 2019 to 2021"), unless it gives this one's degree ("BSc, Aug 2026")."""
    if not _YEAR.search(text):
        return True
    return bool(_EDUCATION.search(section) and _DEGREE.search(text))


def _around_dates(text: str) -> str:
    return RANGE.sub("", text).strip(" |,–—-·•")


def _bulleted(lines: Sequence[Line], n: int) -> bool:
    return n < len(lines) and has_bullet(lines[n].text)


def _is_dated(lines: Sequence[Line]) -> bool:
    return any(RANGE.search(line.text) for line in lines)


def _starts_entry(lines: Sequence[Line], n: int) -> bool:
    """Whether a line is the first of an entry's header: a line with dates or over a bullet comes
    next, or after one more when that one gives the dates alone."""
    if not _short(lines[n].text):
        return False
    for ahead, line in enumerate(lines[n + 1 : n + 3], 1):
        text = line.text
        if has_bullet(text) or _heading(text) or _labelled(text) or not _short(text):
            return False
        dated = RANGE.search(text) is not None
        if ahead == 1 and (dated or _bulleted(lines, n + 2)):
            return True
        if ahead == 2 and dated and not _around_dates(text):
            return True
    return False


def _short(text: str) -> bool:
    return len(text.split()) <= 12 and not text.endswith((".", "!", "?"))


def _file_entry(
    header: list[Line], body: list[Line], section: str, above: Entry | None
) -> Entry | None:
    ids = frozenset(line.id for line in [*header, *body])
    texts = [plain_characters(line.text) for line in header]
    # The line with the dates speaks for the entry; without dates, the first
    main = next((line for line in header if RANGE.search(line.text)), header[0])
    others = tuple(line.id for line in header if line.id != main.id)
    dates = RANGE.search(main.text)
    start, end = (dates["start"], dates["end"]) if dates else ("", "")
    if _PROJECTS.search(section):
        return Entry(
            main.id, "project", ids, _project_name(texts[0]), "", start, end, others, (), True
        )
    parts = [
        part.strip(" |,–—-")
        for text in texts
        for part in _PARTS.split(RANGE.sub(" | ", text))
        if part.strip(" ()|,–—-")
    ]
    parts = [p for p in parts if not re.fullmatch(r"\[(?:link|email|phone)\]", p)]
    education = bool(_EDUCATION.search(section))
    if education or (not section and any(_DEGREE.search(p) for p in parts)):
        name = next((p for p in parts if SCHOOL.search(p) and not JOB_WORD.search(p)), "")
        return Entry(main.id, "education", ids, name, "", start, end, others, _aliases(name))
    if not dates and not re.search(r"experience|work|employment|history|career", section):
        return None
    title = next((p for p in parts if JOB_WORD.search(p)), "")
    # The employer: the first part that is neither the title nor a place ("Homestead, FL")
    name, unsure = "", ()
    for n, part in enumerate(parts):
        before_state = n + 1 < len(parts) and re.fullmatch(r"[A-Z]{2}", parts[n + 1])
        if part != title and not _PLACE.match(part) and not before_state:
            name = re.sub(r"\s*\([^)]*$", "", part)
            break
    if not title:
        # With no word for a job, title and employer can't be told apart: a sentence may call the
        # role by either
        name, unsure = "", tuple(p for p in parts if not _PLACE.match(p) and p[:1].isupper())[:2]
    elif not name and above is not None and above.kind == "role" and not NO_EMPLOYER.search(title):
        # An earlier role at the same employer, which only the first of them names
        name = above.name
    return Entry(
        main.id, "role", ids, name, title, start, end, others, _aliases(name) if name else unsure
    )


# --- What a sentence says of them --------------------------------------------------------------


class Entries:
    """The resume's entries and its sources, for the checks on what the model wrote."""

    def __init__(self, entries: Sequence[Entry], sources: Sequence[Source]) -> None:
        known = {s.id: s for s in sources}
        self.all = [e for e in entries if e.id in known]
        self._sources = known
        self._names = {e.id: name_pattern(e) for e in self.all}
        self._titles = {e.id: p for e in self.all if e.title and (p := _pattern([_bare(e.title)]))}
        self._of = {i: e for e in self.all for i in e.ids}

    def of(self, source_id: str) -> Entry | None:
        return self._of.get(source_id)

    def sources(self, entry: Entry) -> list[Source]:
        return [s for s in self._sources.values() if s.id in entry.ids]

    def name_pattern(self, entry: Entry) -> re.Pattern[str] | None:
        return self._names[entry.id]

    def named(self, text: str) -> list[Entry]:
        """The entries a sentence names, by employer, school or project; of an employer with
        several roles, the one whose title it gives too. Without one of those, by a role's title,
        only in "As a Programming Tutor, I...": "I am a software engineer" is about no one role."""
        text = plain_characters(text)
        by_name = [e for e in self.all if (p := self._names[e.id]) and p.search(text)]
        by_title = self.titled(text)
        both = [e for e in by_name if e in by_title]
        # "Software Engineer" is in "Senior Software Engineer" too: the longest title counts
        longest = max((len(e.title) for e in both), default=0)
        both = [e for e in both if len(e.title) == longest]
        others = [e for e in by_name if not any(_same_name(e, b) for b in both)]
        if both or by_name:
            return [*both, *others] if both else by_name
        return [e for e in by_title if self._as_a(e, text)]

    def spans(self, entry: Entry, text: str) -> list[tuple[int, int]]:
        """Where a text calls an entry by its name, or by its title when that is all it gives."""
        for pattern in (self._names[entry.id], self._titles.get(entry.id)):
            if pattern and (found := [m.span() for m in pattern.finditer(text)]):
                return found
        return []

    def titled(self, text: str) -> list[Entry]:
        """The roles whose title a sentence gives."""
        text = plain_characters(text)
        return [e for e in self.all if (p := self._titles.get(e.id)) and p.search(text)]

    def _as_a(self, entry: Entry, text: str) -> bool:
        match = self._titles[entry.id].search(text) if entry.id in self._titles else None
        return match is not None and _AS_A.search(text[: match.start()]) is not None

    def schools_not_jobs(self, answers: Sequence[Source] = ()) -> list[Entry]:
        """The schools nothing in the resume or the answers says the candidate worked at."""
        texts = [plain_characters(s.text) for s in (*self._sources.values(), *answers)]
        roles = [
            plain_characters(s.text) for e in self.all if e.kind == "role" for s in self.sources(e)
        ]
        found: list[Entry] = []
        for entry in self.all:
            name = self._names[entry.id]
            if entry.kind != "education" or name is None:
                continue
            own = " ".join(s.text for s in self.sources(entry))
            if (
                any(name.search(text) for text in roles)
                or any(has_job_at(text, name, JOB_WORD) for text in texts)
                or has_job_at(f"{entry.name} {own}", name, JOB_WORD)
            ):
                continue
            found.append(entry)
        return found

    def same_employer(self, entry: Entry) -> list[Entry]:
        return [e for e in self.all if e == entry or _same_name(e, entry)]

    def elsewhere(
        self,
        text: str,
        homes: Sequence[Entry],
        also: Sequence[Source] = (),
        extra: Sequence[str] = (),
    ) -> list[Problem]:
        """The facts of a text about `homes` that another entry states and none of `homes` does:
        a project's tool or number written into another project. `also`: the user's answers, and
        `extra`: names it may use freely. A fact no entry states isn't told here."""
        texts = [s.text for home in homes for s in self.sources(home)]
        # Another entry's line that names this one ("Best hack at Initech's hackathon") is about it
        patterns = [p for home in homes if (p := self._names[home.id])]
        texts += [
            s.text
            for s in self._sources.values()
            if any(p.search(plain_characters(s.text)) for p in patterns)
        ]
        missing = problems(text, [*texts, *(s.text for s in also)], extra)
        # A role with no clear employer may be one of these homes' own
        others = [e for e in self.all if e not in homes and (e.name or e.kind == "item")]
        # When a degree was finished can stand on a line its layout doesn't tie to the school
        school = all(home.kind == "education" for home in homes)
        return [
            p
            for p in missing
            if p.kind != "link"
            and not (school and (p.kind == "date" or _YEAR.fullmatch(p.value)))
            and any(
                p not in problems(text, [s.text for s in self.sources(o)], extra) for o in others
            )
        ]

    def main(self, text: str) -> Entry | None:
        """The one entry whose line a sentence retells: the one it shares the most words with, by
        a clear margin; None when it isn't clear."""
        words = content_words(plain_characters(text))
        best: list[tuple[int, Entry]] = []
        for entry in self.all:
            lines = [s for s in self.sources(entry)]
            best.append(
                (
                    max(len(words & content_words(plain_characters(s.text))) for s in lines),
                    entry,
                )
            )
        best.sort(key=lambda pair: -pair[0])
        if not best or best[0][0] < 4 or best[0][0] * 2 < len(words):
            return None
        if len(best) > 1 and best[1][0] > best[0][0] - 2:
            return None
        return best[0][1]


_AS_A = re.compile(r"\bas\s+(?:an?|the)\s+$", re.I)


def _bare(title: str) -> str:
    """A title as a sentence gives it: "AI Trainer" for "AI Trainer (Contract)"."""
    return re.sub(r"\s*\([^)]*\)", "", title).strip()


def _same_name(first: Entry, second: Entry) -> bool:
    return bool(first.name) and first.name.casefold() == second.name.casefold()


_OPENS_WITH_I = re.compile(r"^I\s+(?:also\s+)?(?=[a-z])")
# "The nightly reports took 6 hours" and "When reports took 6 hours, I...": a place fits in front
_OPENS_WITH_WORK = re.compile(r"^(?:The|A|An|My|When|To|After|Because|With|Each|Every)\s+(?=\S)")


def said_plainly(text: str, projects: Sequence[Entry]) -> str:
    """ "At the LeaseLens project, I built..." as "In my LeaseLens project, I built...": a project
    is no place. "at LeaseLens I built" gets the comma too (#405), and "the work I built at
    LeaseLens" is work on it (#429)."""
    places = {e.name.casefold() for e in projects if not e.is_project}
    for entry in projects:
        # An employer or school of the same name is a place
        if entry.name.casefold() in places:
            continue
        if entry.is_project and entry.name and (name := re.escape(entry.name)):
            text = re.sub(
                rf"\b(?:(A)|a)t\s+(?:(?:the|my)\s+)?({name})(?:\s+project)?(?:(?=,)|(\s+)(?=I\b))",
                lambda m: f"{'In' if m[1] else 'in'} my {m[2]} project{', ' if m[3] else ''}",
                text,
            )
            # Not "at LeaseLens Labs" or "at LeaseLens's office"
            text = re.sub(
                rf"(?<=[a-z\d%)] )at (?=(?:(?:the|my) )?{name}(?![\w'’-]|\s+[A-Z]|\.\w))",
                "on ",
                text,
            )
    return text


_OPENING = r"^(?:At|In|On|For|With)\s+(?:(?:my|the)\s+)?"


def without_place(text: str, name: re.Pattern[str]) -> str:
    """ "At Hooli, I taught..." as "I taught...", for a sentence right after another about Hooli."""
    opening = re.match(rf"{_OPENING}{name.pattern}(?:\s+project)?,?\s+(?=I\s)", text)
    return text[opening.end() :] if opening else text


def one_name(
    paragraphs: Sequence[str], entries: "Entries", others: Sequence[str] = ()
) -> list[str]:
    """A letter with one name for each employer, the first it uses: not "Fennimore Rail" and then
    "Fennimore Rail + Logistics" (#407). `others`: names that are someone else's, the company
    applied to."""
    found = [*paragraphs]
    for entry in entries.all:
        name = entries.name_pattern(entry) if entry.kind == "role" else None
        if name is None or any(name.search(other) for other in others):
            continue
        used = name.search(" ".join(found))
        if used is not None:
            first = used[0]
            found = [name.sub(lambda _, first=first: first, text) for text in found]
    return found


def placed(text: str, entry: Entry) -> str | None:
    """The sentence with where the work was done in front: "I rewrote..." becomes "At Remotask, I
    rewrote...", and "The nightly reports took 6 hours" "At Remotask, the nightly...". None when it
    starts another way, or the entry has nothing to be called by."""
    if entry.kind == "education":
        return None
    if match := _OPENS_WITH_I.match(text):
        rest = f"I {text[match.end() :]}"
    elif _OPENS_WITH_WORK.match(text):
        rest = f"{text[0].lower()}{text[1:]}"
    else:
        return None
    if entry.kind == "role":
        if entry.name:
            return f"At {entry.name}, {rest}"
        if entry.title:
            title = _bare(entry.title)
            return f"As {article_before(title)} {title}, {rest}"
        return None
    if entry.name:
        return f"In my {entry.name} project, {rest}" if entry.is_project else None
    return f"In a project, {rest}" if entry.is_project else None


def is_placed(text: str, entry: Entry) -> bool:
    """Whether a sentence opens with the very words `placed` puts in front for the entry."""
    opening = text.find(", ")
    rest = text[opening + 2 :]
    return opening > 0 and placed(f"{rest[:1].upper()}{rest[1:]}", entry) == text
