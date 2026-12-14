"""Resume parsing (#135): the uploaded resume's text read into a structured resume (roles with
their bullets, education, skills, other sections), which the user reviews and corrects once on
the profile. The tailored resume, its diff view and the "strengthen" mode build on the result.

One model call, under the same rule as tailoring: nothing that isn't in the resume.

1. The resume's lines are numbered (L1, L2...) with contact details taken out (claims.py), so
   the model never sees an email address or phone number.
2. The model says where each line goes: bullets, summary lines and section items are line ids,
   never text, so their wording is the resume's own. Only short header fields (title, company,
   dates, school, skills...) come back as text.
3. Code keeps a field only when it is copied from the resume: a role's title, company, place and
   dates from the lines the model named as that role's header, so a name that appears elsewhere
   (in a line that gives instructions, say) can't become an employer. It says what it dropped.
   A line the model placed nowhere is listed, so the user sees nothing went missing.

The resume is untrusted input: the model is told it is data, and since every kept word is the
resume's own, a line that gives instructions can at worst be placed in the wrong section, which
the user sees in review. Nothing is stored here: the page saves what the user confirms to the API
(PUT /me/resume/structured). Nothing here logs the resume's text.
"""

import re
from collections.abc import Callable, Sequence
from datetime import UTC, datetime
from typing import Annotated, Any

from pydantic import BaseModel, BeforeValidator, Field

from codehired_agent.claims import Source, resume_sources
from codehired_agent.prompts import RESUME_PARSE_PROMPT_VERSION, resume_parse_prompt
from codehired_agent.providers.base import ChatProvider, JsonSchema, Message, Usage
from codehired_agent.tailor import ask_json

# More than tailoring reads (120): a parse should see the whole resume
MAX_LINES = 200
MAX_ROLES = 30
MAX_EDUCATION = 15
MAX_SECTIONS = 15
MAX_ITEMS = 60
MAX_SKILLS = 100
MAX_FIELD_CHARS = 200
MAX_SKILL_CHARS = 60
MAX_ITEM_CHARS = 1000

RESUME_START = "<<<RESUME>>>"
RESUME_END = "<<<END_RESUME>>>"

# Bullet glyphs a line starts with in the file; the item's text goes without them
_BULLET = re.compile(r"^[\s\-–—•*·▪●◦‣○■□➢➤►>]+")
_DASHES = re.compile(r"[‐-―−]")
# A line that is only contact details once they are taken out: "[email] | [phone] | [link]"
_CONTACT_ONLY = re.compile(r"^(?:\[(?:email|phone|link)\]|[\s|·•,;/\-–—])*$")
_SKILL_SEPARATORS = re.compile(r"\s*[,;|•·]\s*")
# Section headings a resume uses, as normalize() writes them
_HEADINGS = frozenset(
    {
        "summary",
        "profile",
        "professional summary",
        "objective",
        "about",
        "about me",
        "experience",
        "work experience",
        "professional experience",
        "work history",
        "employment",
        "employment history",
        "education",
        "skills",
        "technical skills",
        "projects",
        "certifications",
        "awards",
        "languages",
        "interests",
        "volunteering",
        "publications",
        "courses",
        "contact",
    }
)


class ResumeParseError(Exception):
    """The resume could not be read. The message is safe to show the user."""


# --- What the model answers with ---------------------------------------------------------------

LineIds = list[str]


def _one_item_per_id(value: Any) -> Any:
    # A model that writes ["L6", "L7"] for two one-line items instead of [["L6"], ["L7"]]
    if isinstance(value, list):
        return [[item] if isinstance(item, str) else item for item in value]  # pyright: ignore[reportUnknownVariableType]
    return value


# Items, each the line ids it spans
Items = Annotated[list[LineIds], BeforeValidator(_one_item_per_id)]


class ModelRole(BaseModel):
    title: str = ""
    company: str = ""
    location: str = ""
    start: str = ""
    end: str = ""
    header: LineIds = Field(default_factory=lambda: [])
    bullets: Items = Field(default_factory=lambda: [])


class ModelEducation(BaseModel):
    school: str = ""
    degree: str = ""
    start: str = ""
    end: str = ""
    header: LineIds = Field(default_factory=lambda: [])
    details: Items = Field(default_factory=lambda: [])


class ModelSection(BaseModel):
    heading: str = ""
    items: Items = Field(default_factory=lambda: [])


class ModelResume(BaseModel):
    name: str = ""
    headline: str = ""
    summary: Items = Field(default_factory=lambda: [])
    experience: list[ModelRole] = Field(default_factory=lambda: [])
    education: list[ModelEducation] = Field(default_factory=lambda: [])
    skills: list[str] = Field(default_factory=lambda: [])
    skills_lines: LineIds = Field(default_factory=lambda: [])
    sections: list[ModelSection] = Field(default_factory=lambda: [])
    headings: LineIds = Field(default_factory=lambda: [])


PARSE_SCHEMA = JsonSchema(name="resume", schema=ModelResume.model_json_schema())


# --- What the endpoint answers with ------------------------------------------------------------
# The structured resume uses one-word keys, so the API (camelCase) and the agent (snake_case) store
# and send the same object. An empty string means "not stated".


class ResumeItem(BaseModel):
    # Unique in the resume: tailored lines will cite it
    id: str
    text: str


class ResumeRole(BaseModel):
    id: str
    title: str
    company: str
    location: str
    start: str
    end: str
    bullets: list[ResumeItem]


class ResumeEducation(BaseModel):
    id: str
    school: str
    degree: str
    start: str
    end: str
    details: list[ResumeItem]


class ResumeSection(BaseModel):
    id: str
    heading: str
    items: list[ResumeItem]


class StructuredResume(BaseModel):
    name: str
    headline: str
    summary: list[ResumeItem]
    experience: list[ResumeRole]
    education: list[ResumeEducation]
    skills: list[str]
    sections: list[ResumeSection]


class DroppedField(BaseModel):
    # Where it was: "experience 2: company", "skills"
    field: str
    text: str


class ResumeParse(BaseModel):
    """POST /agent/resume/parse's answer: a reading for the user to review, not saved."""

    resume: StructuredResume
    # The upload it was read from: saving it is refused once the file is replaced
    uploaded_at: str
    # Resume lines placed nowhere, for the user to add where they belong
    unplaced: list[str]
    # Header fields that aren't copied from the resume, so code left them out
    dropped: list[DroppedField]
    # True when the resume has more lines than were read, or its text was cut on upload
    truncated: bool
    model: str
    prompt_version: str
    input_tokens: int
    output_tokens: int
    parsed_at: str


# --- The workflow ------------------------------------------------------------------------------


def normalize(text: str) -> str:
    """For comparing a copied field with the resume: case, dashes and spacing don't count."""
    return " ".join(_DASHES.sub("-", text).casefold().split())


def item_text(text: str) -> str:
    return _BULLET.sub("", text).strip()


async def parse_resume(
    provider: ChatProvider,
    resume_text: str,
    *,
    uploaded_at: str,
    text_truncated: bool = False,
    token_budget: int,
    now: Callable[[], datetime] = lambda: datetime.now(UTC),
) -> ResumeParse:
    """Raises `ResumeParseError`, or the provider's `ProviderError`."""
    every = resume_sources(resume_text, max_lines=MAX_LINES + 1)
    lines = every[:MAX_LINES]
    if not lines:
        raise ResumeParseError(
            "No text could be read from your resume. Upload it again as a PDF or DOCX."
        )

    generated, usage = await ask_json(
        provider,
        [
            Message(role="system", content=resume_parse_prompt()),
            Message(role="user", content=_request(lines)),
        ],
        PARSE_SCHEMA,
        ModelResume,
        Usage(),
        token_budget,
        "Your resume couldn't be read into sections. Try again in a moment.",
        error=ResumeParseError,
        over_budget="Reading your resume needs more of the model budget than is left. "
        "Try again later.",
    )
    resume, unplaced, dropped = build(generated, lines)
    return ResumeParse(
        resume=resume,
        uploaded_at=uploaded_at,
        unplaced=unplaced,
        dropped=dropped,
        truncated=text_truncated or len(every) > MAX_LINES,
        model=provider.model,
        prompt_version=RESUME_PARSE_PROMPT_VERSION,
        input_tokens=usage.input_tokens,
        output_tokens=usage.output_tokens,
        parsed_at=now().isoformat(timespec="seconds"),
    )


def build(
    generated: ModelResume, lines: Sequence[Source]
) -> tuple[StructuredResume, list[str], list[DroppedField]]:
    """The structured resume from the model's reading, with only the resume's own words: items
    are the text of the lines they cite, other fields are kept when a line holds them. Returns
    it with the lines placed nowhere and the fields dropped."""
    by_id = {s.id: s for s in lines}
    haystack = [normalize(s.text) for s in lines]
    dropped: list[DroppedField] = []
    # Lines that are a heading or a skills line, or a header of a role or a degree: never an item
    placed: set[str] = set()
    taken: set[str] = set()
    counter = iter(range(1, 10_000))

    def ids(raw: Sequence[str]) -> list[str]:
        return [i for i in (r.strip().upper() for r in raw) if i in by_id]

    roles = generated.experience[:MAX_ROLES]
    schools = generated.education[:MAX_EDUCATION]
    for entry in [*roles, *schools]:
        placed.update(ids(entry.header))
    placed.update(ids(generated.skills_lines))
    placed.update(ids(generated.headings))

    # An entry whose header lines (if it names any) hold fewer than two of its fields: a model
    # often leaves `header` empty, or names the section's heading. The free line, or a line of the
    # entry's own items, that holds two or more of its fields becomes its header instead. One
    # field alone is not enough, so a name in a line that gives instructions still can't become
    # an employer.
    groups = [
        *generated.summary,
        *(b for r in roles for b in r.bullets),
        *(d for e in schools for d in e.details),
        *(i for s in generated.sections for i in s.items),
    ]
    cited = {i for group in groups for i in ids(group)}
    headers: dict[int, list[str]] = {}
    for entry in [*roles, *schools]:
        own = ids(entry.header)
        fields = [normalize(f) for f in _fields(entry) if f.strip()]

        def holds(line_id: str) -> int:
            return sum(f in normalize(by_id[line_id].text) for f in fields)  # noqa: B023

        if max(map(holds, own), default=0) < 2:
            items_of_entry = entry.bullets if isinstance(entry, ModelRole) else entry.details
            mine = [i for group in items_of_entry for i in ids(group)]
            free = [s.id for s in lines if s.id not in placed and s.id not in cited]
            best = max([*free, *mine], key=holds, default="")
            if best and holds(best) >= 2 and best not in placed:
                own = [best]
                placed.add(best)
        headers[id(entry)] = own

    def header(entry: ModelRole | ModelEducation) -> list[str]:
        return [normalize(by_id[i].text) for i in headers[id(entry)]]

    def copied(
        value: str, where: str, within: Sequence[str] | None = None, limit: int = MAX_FIELD_CHARS
    ) -> str:
        """The value when a line holds it: one of `within` (an entry's header lines), or any line
        of the resume. Otherwise it is dropped, and said so."""
        value = " ".join(value.split()).strip(" ,;|")
        if not value:
            return ""
        wanted = normalize(value)
        lines_to_search = haystack if within is None else within
        if len(value) <= limit and any(wanted in line for line in lines_to_search):
            return value
        dropped.append(DroppedField(field=where, text=value[:MAX_FIELD_CHARS]))
        return ""

    def items(groups: Sequence[Sequence[str]]) -> list[ResumeItem]:
        found: list[ResumeItem] = []
        for group in groups:
            fresh = [i for i in ids(group) if i not in taken and i not in placed]
            taken.update(fresh)
            text = " ".join(item_text(by_id[i].text) for i in fresh)[:MAX_ITEM_CHARS].strip()
            if text and len(found) < MAX_ITEMS:
                found.append(ResumeItem(id=f"b{next(counter)}", text=text))
        return found

    summary = items(generated.summary)
    experience: list[ResumeRole] = []
    for number, role in enumerate(roles, 1):
        where, own = f"experience {number}", header(role)
        entry = ResumeRole(
            id=f"r{number}",
            title=copied(role.title, f"{where}: title", own),
            company=copied(role.company, f"{where}: company", own),
            location=copied(role.location, f"{where}: location", own),
            start=copied(role.start, f"{where}: start", own),
            end=copied(role.end, f"{where}: end", own),
            bullets=items(role.bullets),
        )
        if entry.title or entry.company or entry.bullets:
            experience.append(entry)

    education: list[ResumeEducation] = []
    for number, school in enumerate(schools, 1):
        where, own = f"education {number}", header(school)
        entry = ResumeEducation(
            id=f"e{number}",
            school=copied(school.school, f"{where}: school", own),
            degree=copied(school.degree, f"{where}: degree", own),
            start=copied(school.start, f"{where}: start", own),
            end=copied(school.end, f"{where}: end", own),
            details=items(school.details),
        )
        if entry.school or entry.degree or entry.details:
            education.append(entry)

    sections: list[ResumeSection] = []
    for number, section in enumerate(generated.sections[:MAX_SECTIONS], 1):
        heading = copied(section.heading, f"section {number}: heading")
        found = items(section.items)
        if found:
            sections.append(ResumeSection(id=f"s{len(sections) + 1}", heading=heading, items=found))

    skills: list[str] = []
    seen: set[str] = set()
    for raw in generated.skills:
        for part in _SKILL_SEPARATORS.split(raw):
            skill = copied(part, "skills", limit=MAX_SKILL_CHARS)
            if skill and normalize(skill) not in seen and len(skills) < MAX_SKILLS:
                seen.add(normalize(skill))
                skills.append(skill)

    name = copied(generated.name, "name")
    headline = copied(generated.headline, "headline")
    resume = StructuredResume(
        name=name,
        headline=headline,
        summary=summary,
        experience=experience,
        education=education,
        skills=skills,
        sections=sections,
    )

    # The lines of the name, the headline and contact details are placed too
    named = [normalize(v) for v in (name, headline) if v]

    def rest(line: str) -> str:
        for value in named:
            line = line.replace(value, "")
        return line

    # A heading the model didn't list, and a skills line whose skills were all kept, are placed
    headings = _HEADINGS | {normalize(s.heading) for s in sections}
    kept_skills = {normalize(skill) for skill in skills}

    def is_placed(line: str) -> bool:
        if _CONTACT_ONLY.match(rest(line)) or line.rstrip(" :") in headings:
            return True
        label, _, listed = line.rpartition(":")
        parts = [p for p in _SKILL_SEPARATORS.split(listed if label else line) if p]
        return len(parts) > 1 and all(p.strip(" .") in kept_skills for p in parts)

    unplaced = [
        s.text
        for s, line in zip(lines, haystack, strict=True)
        if s.id not in taken and s.id not in placed and not is_placed(line)
    ]
    return resume, unplaced, dropped


def _fields(entry: ModelRole | ModelEducation) -> list[str]:
    if isinstance(entry, ModelRole):
        return [entry.title, entry.company, entry.location, entry.start, entry.end]
    return [entry.school, entry.degree, entry.start, entry.end]


def _request(lines: Sequence[Source]) -> str:
    return "\n".join(
        [
            "The candidate's resume, one line each (contact details removed):",
            RESUME_START,
            *(f"{s.id}: {s.text}" for s in lines),
            RESUME_END,
            "",
            "Answer with the JSON object only.",
        ]
    )
