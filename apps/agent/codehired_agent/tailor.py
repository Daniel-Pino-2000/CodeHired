"""Tailor my application (#135), first version: gap questions, a cover letter and suggested resume
changes for one job, under a hard rule: nothing the user's resume or answers don't say.

A fixed workflow, not the chat loop, each step with typed input and output:

1. Gap questions (`gap_questions`), by code, from the fit check (#132): the job's technologies the
   resume never names, and the required skills the fit check found the candidate lacks. The user's
   answers are stored by the API as facts (GET /me/resume/facts); a skipped question stays a gap.
2. Generate (`tailor`): one model call reads the resume, the answers (A1, A2...) and the posting,
   and writes the cover letter's paragraphs and up to ten resume changes, each citing the resume
   lines and answers it comes from: a new wording of a line (`replace`), a new line placed after a
   line or under a role (`add`, for what an answer or another line states), or the skills list as
   it should read (`skills`: reordered, trimmed, or with a skill a line or an answer shows). The
   resume is the structured one the user reviewed (#178): roles, education and sections (r1, e1,
   s1) with the lines under them (b12), so a change names the bullet it replaces or follows.
   Without a reviewed one, it is the file's lines (L1, L2...), and there is no skills list to
   change. Contact details are taken out either way. The profile's skills come along as background
   the model can't cite: a skill's name alone supports no claim.
3. Code checks (claims.py), per cover-letter sentence and per suggestion: every number, month,
   skill, name and link must be in a cited source (or, once linked again, in another one). A skill
   the skills list gains must be stated by a line or an answer. Then what code can read of the
   meaning: no stronger role, skill or credit than a cited source gives ("led" from "helped").
4. Verify: a second model call sees each remaining item with its sources only (never the posting,
   so the posting can't talk to it) and says whether the sources support it. An item it doesn't
   confirm is removed. If its answer can't be read, nothing is returned: the check fails closed.
   A letter sentence that leans on the one before ("It cut load time by 40%", "My work there")
   comes with that sentence, as context and never as a source, and with its sources; it is removed
   when that sentence is, since it would then say something else.
   A sentence that only says the candidate applies for the job ("I am applying for the Backend
   Engineer role at Parcelpoint.", `claims.names_only_the_job`) claims nothing, so it is kept
   without the verifier: an 8B one removed it now and then (#205).

Everything removed comes back in `removed`, with the reason, so the user sees it. The templates
around the text (greeting, closing) are code's. Nothing is stored: the web app builds the full
rewritten resume from the reviewed resume and these changes, the user edits it, and downloads it.

Privacy: the resume is personal data. Contact details never reach the model, and nothing here
logs any of its text or the answers.
"""

import hashlib
import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Literal

from pydantic import BaseModel, Field, ValidationError

from codehired_agent.claims import (
    SOURCE_IDS,
    Problem,
    Source,
    answer_sources,
    leans_on_previous,
    lost_facts,
    names_only_the_job,
    overstatements,
    plain_hyphens,
    relink,
    resume_sources,
    source_text,
    speaks_for_candidate,
    split_sentences,
    without_bullet,
)
from codehired_agent.claims import skills as named_skills
from codehired_agent.fitcheck import FitCheck
from codehired_agent.models import (
    JobDetail,
    ResumeFact,
    ResumeItem,
    ResumeRole,
    ReviewedResume,
)
from codehired_agent.prompts import TAILOR_PROMPT_VERSION, tailor_prompt, tailor_verify_prompt
from codehired_agent.providers.base import ChatProvider, JsonSchema, Message, Usage
from codehired_agent.tools.job import format_job
from codehired_agent.tools.technologies import (
    tag_technologies,
    technology_as_written,
    technology_label,
    technology_spans,
    without_technologies,
)

MAX_QUESTIONS = 8
MAX_PARAGRAPHS = 5
# Changes to lines (replaced or added), and one to the skills list
MAX_SUGGESTIONS = 10
MAX_SKILLS = 60
# About one page with the greeting and the closing
MAX_LETTER_WORDS = 400
MAX_ITEM_CHARS = 600
# The structured resume's lines and headers the model reads; the file's lines stop at 120
MAX_STRUCTURED_SOURCES = 160
# Profile skills shown as background
MAX_BACKGROUND_SKILLS = 60

GREETING = "Dear Hiring Manager,"
CLOSING = "Sincerely,"

# A suggestion that says what to change instead of giving the new line ("Rephrased to mention
# Spring Boot", "Added Kafka to skills list"): the model was asked for the line itself
# "Moved the order service to AWS" and "Rewrote the billing jobs in Go" are lines; "Moved the
# Spark line up" is a note (#281)
_EDIT_NOTE = re.compile(
    r"^(?:rephrased|reworded|reordered|renamed)\b"
    r"|^(?:rewrote|merged|moved) the (?:[\w.+#-]+ ){0,3}(?:lines?|bullets?|points?|sections?"
    r"|skills?|headings?|summary)\b"
    r"|\bskills? (?:list|section)\b"
    r"|\bto (?:explicitly |better )?(?:emphasi[sz]e|mention|highlight)\b",
    re.I,
)

# A change that names no line of the resume to replace and no place for a new line: a new title
# for a role, say, or a heading. It may be true, but it has no place in the resume
NOT_A_LINE_CHANGE = (
    "It names none of your resume's lines to change and no place for a new line (it may change a "
    "role or a heading), so it can't be placed in your resume."
)
EDIT_NOTE = "It describes a change instead of giving the new line."
# A line that opens with a technology as a label ("Python: built services that..."), where the
# line it replaces has no such label (#281): no one writes a resume line that way
TECHNOLOGY_LABEL = (
    'It starts with a label ("{label}:") instead of reading as a line of your resume, so it is '
    "left out. Your own line stays."
)
# A new line whose facts all come from one line of the resume (#281): it says that line again,
# often only to name another technology
REPEATS_A_LINE = (
    "It says again what one line of your resume already says, so it would only repeat that line."
)
# A new wording that drops a number, a name or a technology of the line it replaces (#286)
LOSES_FACTS = (
    "It leaves out {facts}, which your line has, so it would say less than your line does. Your "
    "own line stays."
)
# A skills line of the file reworded as a sentence, or without its label (#292)
BREAKS_SKILLS_LINE = (
    'It turns your "{label}:" list into something else, where a reader looks for a list. Your own '
    "line stays."
)
# "Python: ", "AWS (EC2, S3, RDS): ", "Java, Spring, SQL: ": a short label before a colon
_LABEL = re.compile(r"^([^:\n]{1,40}):\s")
_BULLET = re.compile(r"^[\s\-•*·]+")
# A skills list change without a reviewed resume: the file's lines have no list to change
SKILLS_NEED_REVIEW = (
    "It changes your skills list, which CodeHired knows only once you review how it reads your "
    "resume."
)
# "Skills: Python, AWS" or "Technical skills: ..."
_SKILLS_LINE = re.compile(r"^\s*(?:technical\s+|key\s+)?skills?\s*:\s*", re.I)
_SKILL_SPLIT = re.compile(r"\s*[,;|•·]\s*")
# The label of a line that lists skills, by its first or last word: "Technical skills", "Tools",
# "Programming languages", "Frameworks & libraries", "Tech stack" ("Led the tools team" is none)
_LIST_LABEL = re.compile(r"^([^:\n]{1,40}?)\s*:\s*(.*)$")
_LIST_WORD = (
    r"(?:skills?|skillset|technolog(?:y|ies)|tools?|tooling|languages?|frameworks?|libraries"
    r"|databases?|platforms?|stack|competenc(?:y|ies)|proficienc(?:y|ies))"
)
_NAMES_A_LIST = re.compile(rf"^{_LIST_WORD}\b|\b{_LIST_WORD}$", re.I)
# Words a skill's name doesn't have and a sentence about skills does ("Used Jest for testing",
# "also skilled in React")
_SENTENCE_WORDS = re.compile(
    r"\b(?:a|an|the|my|in|with|for|to|on|by|from|that|which|using|including|also|is|are|was|have"
    r"|has|used|built|wrote|rewrote|ran|led|made|worked|developed|created|designed|skilled"
    r"|experienced|proficient|familiar)\b",
    re.I,
)
_MAX_SKILL_WORDS = 5

# A letter sentence that leans on the one before ("It cut...", "My work there..."), now removed
LEANS_ON_REMOVED = (
    "It leans on the sentence before it, which was removed, so it would no longer say what it "
    "meant."
)

RESUME_START = "<<<RESUME>>>"
RESUME_END = "<<<END_RESUME>>>"


class TailorError(Exception):
    """Tailoring could not be done. The message is safe to show the user."""


# --- 1. Gap questions --------------------------------------------------------------------------


class GapQuestion(BaseModel):
    # A technology slug, or `req-<hash>` for a requirement that is not a technology
    topic: str
    # What is asked about: "Kubernetes", "experience with payment systems"
    label: str
    question: str
    # The posting's own words, when the fit check quoted them
    quote: str | None = None
    # False when the posting lists it as a plus
    required: bool
    # The user's saved answer, if any
    answer: str | None = None


def requirement_topic(requirement: str) -> str:
    normalized = " ".join(requirement.casefold().split())
    return "req-" + hashlib.sha256(normalized.encode()).hexdigest()[:12]


def gap_questions(
    job: JobDetail, resume_text: str, fit: FitCheck | None, facts: Sequence[ResumeFact] = ()
) -> list[GapQuestion]:
    """One question per technology of the job the resume doesn't name, and per required skill
    without a technology. Required ones first; saved answers filled in."""
    have = set(tag_technologies(resume_text))
    findings = fit.findings if fit else []
    tagged = [(f, set(tag_technologies(f"{f.requirement} {f.quote}"))) for f in findings]

    questions: list[GapQuestion] = []
    for slug in job.technologies:
        if slug in have:
            continue
        label = technology_label(slug) or slug
        mentions = [f for f, slugs in tagged if slug in slugs]
        required = not mentions or any(
            f.required and f.category != "nice_to_have_skill" for f in mentions
        )
        asks = "asks for" if required else "lists as a plus"
        questions.append(
            GapQuestion(
                topic=slug,
                label=label,
                question=f"The posting {asks} {label}, and your resume doesn't mention it. "
                "Have you used it? If so, where and how?",
                quote=mentions[0].quote if mentions else None,
                required=required,
            )
        )

    # A required skill that names no technology ("experience with payment systems"): the fit check
    # compares skills in code since #151 and leaves these `unknown`, or met when the profile lists
    # it among the other skills ("Figma", #187). The resume still doesn't show it, so ask either way
    for finding, slugs in tagged:
        if finding.category != "required_skill" or slugs:
            continue
        topic = requirement_topic(finding.requirement)
        if any(q.topic == topic for q in questions):
            continue
        listed = finding.candidate == "meets"
        questions.append(
            GapQuestion(
                topic=topic,
                label=finding.requirement,
                question=(
                    f"The posting asks for {finding.requirement}, and your profile lists it. "
                    "Where have you used it?"
                    if listed
                    else f"The posting asks for {finding.requirement}. Have you done this? If "
                    "so, where?"
                ),
                quote=finding.quote,
                required=finding.required,
            )
        )

    answers = {f.topic: f.answer for f in facts}
    questions.sort(key=lambda q: not q.required)
    return [
        q.model_copy(update={"answer": answers.get(q.topic)}) for q in questions[:MAX_QUESTIONS]
    ]


def fact_label(fact: ResumeFact) -> str:
    """What a fact answers: the technology's name, or the question asked."""
    if fact.topic.startswith("req-"):
        return fact.question
    return technology_label(fact.topic) or fact.topic


# --- The resume as the model reads it ----------------------------------------------------------

# The ids the structured resume's parser and review page give (#178): r1, e1, s1 for a role, an
# education entry and a section, b12 for a line under one or in the summary. Anything else (a
# crafted save) is left out, so an id can never pass for an answer (A1) or a file line (L3).
_STRUCTURED_ID = re.compile(r"^[bers]\d{1,4}$")


@dataclass
class ResumeView:
    """The resume's sources in order, and the lines the model reads them in."""

    sources: list[Source] = field(default_factory=lambda: [])
    listing: list[str] = field(default_factory=lambda: [])
    # A line under a role, an education entry or a section: that header's id. Citing the line
    # cites its header too, so "At Acme I..." is checked against the role it was under; citing the
    # header cites its lines, since "r1" stands for the work in that role (`_cited`)
    parents: dict[str, str] = field(default_factory=lambda: {})
    # The ids a suggestion can take the place of, in resume order: the structured resume's lines
    # (never a header or the skills), or every line of the file
    replaceable: list[str] = field(default_factory=lambda: [])
    # The roles, education entries and sections a new line can go under (last)
    headers: list[str] = field(default_factory=lambda: [])
    # The reviewed skills list; None for the file's lines, which have none to change
    skills: list[str] | None = None
    # When the user reviewed the structured resume it came from; None for the file's lines
    reviewed_at: str | None = None
    # A role's employer, by the role's id: a new line from an answer that names it goes there
    companies: dict[str, str] = field(default_factory=lambda: {})
    intro: str = "The candidate's resume, one line each (contact details removed):"


def line_view(resume_text: str) -> ResumeView:
    lines = resume_sources(resume_text)
    return ResumeView(
        sources=lines,
        listing=[f"{s.id}: {s.text}" for s in lines],
        replaceable=[s.id for s in lines],
    )


def _between(*parts: str) -> str:
    return " ".join(" ".join(p.split()) for p in parts if p.strip())


def _role_header(role: ResumeRole) -> str:
    who = " at ".join(p for p in (role.title.strip(), role.company.strip()) if p)
    dates = " - ".join(p for p in (role.start.strip(), role.end.strip()) if p)
    return ", ".join(p for p in (who, role.location.strip(), dates) if p)


def structured_view(reviewed: ReviewedResume) -> ResumeView:
    """The reviewed resume by section: each header (`r1: Backend Engineer at Initech, 2020 -
    2024`) with its lines under it (`b3: Built Python APIs`)."""
    resume = reviewed.resume
    view = ResumeView(
        reviewed_at=reviewed.reviewed_at,
        intro="The candidate's resume by section, contact details removed. r1, e1 and s1 are a "
        "role, an education entry and a section; b3 is a line, listed under the role, entry or "
        "section it belongs to:",
    )
    used: set[str] = set()

    def add(source_id: str, text: str, parent: str | None = None, line: bool = False) -> bool:
        text = source_text(text)
        if not text or source_id in used or len(view.sources) >= MAX_STRUCTURED_SOURCES:
            return False
        used.add(source_id)
        view.sources.append(Source(source_id, "resume", text))
        view.listing.append(f"{'  ' if parent else ''}{source_id}: {text}")
        if parent:
            view.parents[source_id] = parent
        if line:
            view.replaceable.append(source_id)
        return True

    def lines(items: Sequence[ResumeItem], parent: str | None) -> None:
        for item in items:
            if _STRUCTURED_ID.match(item.id):
                add(item.id, item.text, parent, line=True)

    def header(source_id: str, text: str) -> str | None:
        if _STRUCTURED_ID.match(source_id) and add(source_id, text):
            view.headers.append(source_id)
            return source_id
        return None

    if resume.headline.strip():
        add("h1", f"Headline: {resume.headline}")
    if resume.summary:
        view.listing.append("Summary:")
        lines(resume.summary, None)
    if resume.experience:
        view.listing.append("Experience:")
        for role in resume.experience:
            role_id = header(role.id, _role_header(role))
            if role_id and _between(role.company):
                view.companies[role_id] = _between(role.company)
            lines(role.bullets, role_id)
    if resume.education:
        view.listing.append("Education:")
        for entry in resume.education:
            dates = " - ".join(p for p in (entry.start.strip(), entry.end.strip()) if p)
            text = ", ".join(p for p in (entry.degree.strip(), entry.school.strip(), dates) if p)
            lines(entry.details, header(entry.id, text))
    for section in resume.sections:
        lines(section.items, header(section.id, f"{_between(section.heading) or 'Other'}:"))
    view.skills = [name for name in (_between(skill) for skill in resume.skills) if name]
    if view.skills:
        add("k1", "Skills: " + ", ".join(view.skills))
    return view


# --- What the model answers with ---------------------------------------------------------------


class ModelParagraph(BaseModel):
    text: str
    sources: list[str] = Field(default_factory=lambda: [])


class ModelSuggestion(BaseModel):
    # "replace", "add" or "skills"; read leniently (`_kind`), so a model's other word is no failure
    kind: str = "replace"
    sources: list[str] = Field(default_factory=lambda: [])
    # For "add": the line it goes after, or the role, entry or section it goes last under
    after: str = ""
    text: str
    why: str = ""


class ModelTailoring(BaseModel):
    cover_letter: list[ModelParagraph]
    suggestions: list[ModelSuggestion] = Field(default_factory=lambda: [])


class ModelItemCheck(BaseModel):
    id: str
    supported: bool
    unsupported: str = ""


class ModelVerification(BaseModel):
    items: list[ModelItemCheck]


TAILOR_SCHEMA = JsonSchema(name="tailoring", schema=ModelTailoring.model_json_schema())
VERIFY_SCHEMA = JsonSchema(name="verification", schema=ModelVerification.model_json_schema())


# --- What the endpoint answers with ------------------------------------------------------------


class SourceLine(BaseModel):
    id: str
    kind: Literal["resume", "answer"]
    text: str


class LetterParagraph(BaseModel):
    text: str
    # The ids of the lines and answers its sentences come from
    sources: list[str]


class Suggestion(BaseModel):
    id: str
    # `replace`: a new wording of the line `replaces`. `add`: a new line, after the line `after`
    # names or last under the role, entry or section it names. `skills`: the skills list (`k1`) as
    # `skills` gives it. Only `replace` in eval runs stored before the others existed
    kind: Literal["replace", "add", "skills"] = "replace"
    # The resume lines it changes or comes from (and the headers and answers it uses)
    sources: list[str]
    # The line it takes the place of: the first resume line it cites (a bullet such as `b12`, or
    # `L3` without a structured resume), or `k1` for the skills list. The other lines it cites back
    # it up and stay. Empty for `add`, and in eval runs stored before it existed
    replaces: str = ""
    # For `add`: a line (`b12`, `L3`) or a header (`r1`, `e1`, `s1`)
    after: str = ""
    # The line as it reads; for `skills`, "Skills: " and the list
    text: str
    # For `skills`: the whole list in its new order
    skills: list[str] = Field(default_factory=lambda: [])
    why: str


class Removed(BaseModel):
    part: Literal["cover_letter", "suggestion"]
    text: str
    reason: str
    # Which check removed it: code (numbers, dates, skills, names, links) or the verifier model
    by: Literal["code", "verifier"]


class Tailoring(BaseModel):
    """POST /agent/tailor's answer."""

    job_id: str
    greeting: str
    cover_letter: list[LetterParagraph]
    closing: str
    suggestions: list[Suggestion]
    # What the checks took out, and why
    removed: list[Removed]
    # The lines and answers the output cites, so the page can show where each part came from
    sources: list[SourceLine]
    # When the user reviewed the structured resume it was written from (GET /me/resume/structured
    # gives the same `reviewedAt`), or None when it was written from the file's lines
    resume_reviewed_at: str | None = None
    answers_used: int
    model: str
    prompt_version: str
    input_tokens: int
    output_tokens: int
    generated_at: str


# --- Resume changes ----------------------------------------------------------------------------


@dataclass
class _Sentence:
    """A cover-letter sentence that passed the code checks, before the verifier reads it."""

    paragraph: int
    text: str
    linked: list[Source]
    # When it leans on the sentence before it: that sentence's place in the list
    before: int | None = None
    # It only says the candidate applies for the job (#205): kept without the verifier
    names_job: bool = False


@dataclass
class _Item:
    """What the verifier reads: a sentence or a change, its sources, and for a sentence that
    leans on the one before, that sentence (context, never a source)."""

    id: str
    text: str
    sources: list[Source]
    before: str = ""


@dataclass
class _Change:
    """A resume change that passed the code checks, before the verifier reads it."""

    kind: Literal["replace", "add", "skills"]
    text: str
    why: str
    linked: list[Source]
    replaces: str = ""
    after: str = ""
    # For `skills`: the new list, the reviewed one, and the names the new one adds
    skills: list[str] = field(default_factory=lambda: [])
    original: list[str] = field(default_factory=lambda: [])
    added: list[str] = field(default_factory=lambda: [])

    @property
    def claim(self) -> str:
        """What the verifier reads: the line, or the skills the list gains ("" for none)."""
        if self.kind != "skills":
            return self.text
        return _skills_text(self.added) if self.added else ""

    def without_added(self) -> "_Change | None":
        """The skills list without the names it adds, or None when that changes nothing."""
        kept = [name for name in self.skills if name not in self.added]
        if not kept or _same_names(kept, self.original):
            return None
        return _Change(
            "skills",
            _skills_text(kept),
            self.why,
            [s for s in self.linked if s.id == "k1"],
            replaces=self.replaces,
            skills=kept,
            original=self.original,
        )

    def suggestion(self, suggestion_id: str) -> Suggestion:
        return Suggestion(
            id=suggestion_id,
            kind=self.kind,
            sources=[s.id for s in self.linked],
            replaces=self.replaces,
            after=self.after,
            text=self.text,
            skills=self.skills,
            why=self.why,
        )


def _kind(
    suggestion: ModelSuggestion, text: str, lines: Sequence[str], direct: Sequence[Source]
) -> Literal["replace", "add", "skills"]:
    """What a change is. The model's word first; then, for a change that cites no line, what it
    looks like: "Skills: ..." or the skills list alone is the list, and a place to go or an
    answer under a role is a new line."""
    kind = suggestion.kind.strip().casefold()
    if kind.startswith("skill"):
        return "skills"
    if not lines and (_SKILLS_LINE.match(text) or any(s.id == "k1" for s in direct)):
        return "skills"
    if kind in {"add", "new", "insert", "new line", "add_line", "new_line"}:
        return "add"
    if not lines and (suggestion.after.strip() or any(s.kind == "answer" for s in direct)):
        return "add"
    return "replace"


def _place(
    after: str,
    lines: Sequence[str],
    direct: Sequence[Source],
    view: ResumeView,
    by_id: dict[str, Source],
) -> str:
    """Where a new line goes: the line or header `after` names; else after the last line it
    cites, else last under the first header it cites, else under the one role whose employer the
    answers it cites name. "" when it names no place."""
    named = by_id.get(after.strip().casefold())
    if named is not None and (named.id in view.replaceable or named.id in view.headers):
        return named.id
    if lines:
        return lines[-1]
    header = next((s.id for s in direct if s.id in view.headers), "")
    if header:
        return header
    # An answer that names one employer of the resume ("a Redis cache at Hooli"): under that role
    answers = " ".join(s.text for s in direct if s.kind == "answer").casefold()
    roles = [
        role
        for role, company in view.companies.items()
        if re.search(rf"(?<!\w){re.escape(company.casefold())}(?!\w)", answers)
    ]
    return roles[0] if len(roles) == 1 else ""


def is_skills_line(text: str) -> bool:
    """A line that lists skills ("Skills: Python, AWS", "Technical skills: ...")."""
    return bool(_SKILLS_LINE.match(_BULLET.sub("", text)))


def _labelled_list(text: str) -> tuple[str, list[str]] | None:
    """The label and the items of a line that starts like a list of skills ("Tools: Docker, Git"),
    whatever its items read like; None for any other line."""
    match = _LIST_LABEL.match(_BULLET.sub("", " ".join(text.split())))
    if match is None or not _NAMES_A_LIST.search(match.group(1)):
        return None
    items = (
        re.sub(r"^and\s+", "", i.strip(" ."), flags=re.I) for i in _SKILL_SPLIT.split(match[2])
    )
    return match.group(1), [item for item in items if item]


def _names_a_skill(item: str) -> bool:
    return len(item.split()) <= _MAX_SKILL_WORDS and not _SENTENCE_WORDS.search(item)


def broken_skills_label(original: str, text: str) -> str:
    """The label of the skills line `original` when `text`, its new wording, is no longer that
    list (#292): a sentence ("Used Jest for testing; also skilled in React"), or the names without
    the label. "" when the list stays one (reordered, or with a skill more), and when `original`
    is no skills line ("Tools: rewrote the deploy scripts in Go")."""
    listed = _labelled_list(plain_hyphens(original))
    if listed is None:
        return ""
    label, items = listed
    # Most items name a skill: one that says more ("testing with Jest") doesn't make it a sentence
    if not items or sum(map(_names_a_skill, items)) * 2 < len(items):
        return ""
    new = _labelled_list(plain_hyphens(text))
    known = {item.casefold() for item in items}
    if new is None or new[0].casefold() != label.casefold() or not new[1]:
        return label
    return "" if all(i.casefold() in known or _names_a_skill(i) for i in new[1]) else label


def leading_technology(text: str) -> str:
    """The technology a line opens with, as written ("Python" in "Python: built services",
    "Spark" in "Spark jobs built..."), or "" when it opens with anything else ("Built Python
    services...")."""
    text = _BULLET.sub("", text)
    return next((text[start:end] for start, end in technology_spans(text) if start == 0), "")


def leading_label(text: str) -> str:
    """The label a line opens with when it names a technology ("Python" in "Python: built
    services", "Java, Spring, SQL" in "Java, Spring, SQL: skills"), else ""."""
    text = _BULLET.sub("", text)
    label = _LABEL.match(text)
    if label is None or len(label.group(1).split()) > 4 or not leading_technology(text):
        return ""
    return label.group(1).strip()


def _skill_names(text: str) -> list[str]:
    seen: set[str] = set()
    found: list[str] = []
    for raw in _SKILL_SPLIT.split(_SKILLS_LINE.sub("", text)):
        name = " ".join(raw.strip(" .").split())
        if name and len(name) <= 60 and name.casefold() not in seen and len(found) < MAX_SKILLS:
            seen.add(name.casefold())
            found.append(name)
    return found


def _skills_text(names: Sequence[str]) -> str:
    return "Skills: " + ", ".join(names)


def _same_names(first: Sequence[str], second: Sequence[str]) -> bool:
    return [n.casefold() for n in first] == [n.casefold() for n in second]


def _only_technologies(name: str) -> set[str]:
    """The technologies a name is, when it is nothing else ("Postgres"); empty otherwise ("AWS
    Lambda" is AWS and more)."""
    if re.search(r"\w", without_technologies(name)):
        return set()
    return set(named_skills(name))


def _states(text: str, name: str) -> bool:
    """True when `text` names the skill: the same words as whole words, as the name check reads
    them ("Node" isn't in "Node.js"), or, for a name that is only technologies, the same ones
    ("Postgres" for PostgreSQL). "AWS Lambda" needs "AWS Lambda": AWS isn't Lambda."""
    text, name = plain_hyphens(text), plain_hyphens(name)
    wanted = _only_technologies(name)
    if wanted and wanted <= set(named_skills(text)):
        return True
    return _has_words(text, name)


def _has_words(text: str, name: str) -> bool:
    """True when `text` has `name` as whole words: "Node" isn't in "Node.js"."""
    words = rf"(?<![\w.+#-]){re.escape(plain_hyphens(name).casefold())}(?![\w+#]|[.-]\w)"
    return re.search(words, plain_hyphens(text).casefold()) is not None


def _listed(name: str, original: Sequence[str]) -> str | None:
    """The list's own name for a skill the model wrote another way: the same name, the same
    technology ("Postgres" for PostgreSQL), or its start ("Node" for Node.js). A Unicode hyphen
    is a hyphen on both sides (#302)."""
    name = plain_hyphens(name)
    folded = name.casefold()
    wanted = _only_technologies(name)
    for skill in original:
        plain = plain_hyphens(skill)
        other = plain.casefold()
        if other == folded or (wanted and wanted == _only_technologies(plain)):
            return skill
        if other.startswith(folded) and not other[len(folded)].isalnum():
            return skill
    return None


def _skills_change(
    text: str,
    why: str,
    original: Sequence[str],
    cited: Sequence[Source],
    every: Sequence[Source],
    removed: list[Removed],
) -> _Change | None:
    """The skills list a change gives: the reviewed list's names as the user wrote them, and each
    name it adds only when a line or an answer states it (the cited ones first). A name nothing
    states is removed by itself; the rest of the list stays. None when the list doesn't change."""
    linked = [s for s in every if s.id == "k1"]
    names: list[str] = []
    added: list[str] = []
    for name in _skill_names(text):
        # The user's own spelling of a skill the list has: never renamed
        listed = _listed(name, original)
        if listed is not None:
            if listed not in names:
                names.append(listed)
            continue
        support = next((s for s in [*cited, *every] if _states(s.text, name)), None)
        if support is None:
            removed.append(
                Removed(
                    part="suggestion",
                    text=_skills_text([name]),
                    reason=f"Not in your resume or answers: the skill {name!r}.",
                    by="code",
                )
            )
            continue
        name = plain_hyphens(name)
        if name in names:
            continue
        names.append(name)
        added.append(name)
        if support not in linked:
            linked.append(support)
    if not names or _same_names(names, original):
        return None
    return _Change(
        "skills",
        _skills_text(names),
        why,
        linked,
        replaces="k1",
        skills=names,
        original=list(original),
        added=added,
    )


# --- 2 to 4: generate, check, verify -----------------------------------------------------------


async def tailor(
    provider: ChatProvider,
    job: JobDetail,
    resume_text: str,
    facts: Sequence[ResumeFact] = (),
    *,
    reviewed: ReviewedResume | None = None,
    profile_skills: Sequence[str] = (),
    token_budget: int,
    now: Callable[[], datetime] = lambda: datetime.now(UTC),
) -> Tailoring:
    """Tailors from the structured resume when the user reviewed one (`reviewed`), else from the
    file's lines. `profile_skills` (names, as the profile shows them) are background only: never
    a source. Raises `TailorError`, or the provider's `ProviderError`."""
    view = resume_view(resume_text, reviewed)
    answers = answer_sources((fact_label(f), f.answer) for f in facts)

    usage = Usage()
    generated, usage = await ask_json(
        provider,
        [
            Message(role="system", content=tailor_prompt(structured=reviewed is not None)),
            Message(
                role="user",
                content=_generate_request(job, view, answers, background_skills(profile_skills)),
            ),
        ],
        TAILOR_SCHEMA,
        ModelTailoring,
        usage,
        token_budget,
    )
    # The role and the company only, never the description: naming them is not a claim about the
    # candidate, and the posting's text never reaches the verifier
    role = " ".join(f"{job.title} at {job.company}".split())[:200]
    checked = await check_and_verify(
        provider,
        view,
        answers,
        generated.suggestions,
        generated.cover_letter,
        letter_extra=[job.company, job.title, job.location],
        job=[job.title, job.company],
        verify_intro=[
            f'The candidate is applying for this role: "{role}". Naming the role or the company,'
            " or saying the candidate wants it, is not a claim about the candidate.",
        ],
        usage=usage,
        token_budget=token_budget,
    )
    return Tailoring(
        job_id=job.id,
        greeting=GREETING,
        cover_letter=checked.letter,
        closing=CLOSING,
        suggestions=checked.suggestions,
        removed=checked.removed,
        sources=checked.sources,
        resume_reviewed_at=view.reviewed_at,
        answers_used=len(answers),
        model=provider.model,
        prompt_version=TAILOR_PROMPT_VERSION,
        input_tokens=checked.usage.input_tokens,
        output_tokens=checked.usage.output_tokens,
        generated_at=now().isoformat(timespec="seconds"),
    )


def resume_view(resume_text: str, reviewed: ReviewedResume | None) -> ResumeView:
    """The structured resume the user reviewed, else the file's lines. Raises `TailorError` when
    there is nothing to work from."""
    view = structured_view(reviewed) if reviewed is not None else line_view(resume_text)
    if not view.sources:
        raise TailorError("Your resume has no text to work from. Upload it again as a PDF or DOCX.")
    return view


@dataclass
class Checked:
    """What passed the code checks and the verifier, what they removed, and the sources cited."""

    letter: list[LetterParagraph]
    suggestions: list[Suggestion]
    removed: list[Removed]
    sources: list[SourceLine]
    usage: Usage


async def check_and_verify(
    provider: ChatProvider,
    view: ResumeView,
    answers: Sequence[Source],
    suggestions: Sequence[ModelSuggestion],
    letter: Sequence[ModelParagraph] = (),
    *,
    letter_extra: Sequence[str] = (),
    job: Sequence[str] = (),
    verify_intro: Sequence[str] = (),
    one_line_adds: bool = True,
    keep_facts: bool = False,
    keep_skills_lines: bool = False,
    usage: Usage,
    token_budget: int,
) -> Checked:
    """Steps 3 and 4 for what the model wrote: the code checks on every letter sentence and
    resume change, then one verifier call on what passed. Tailoring for a job and strengthening
    for target roles (strengthen.py) both run it. `letter_extra`: words a letter may name that are
    no claim (the company); `job`: the job's title and company, so a sentence that only says the
    candidate applies for it is kept without the verifier (#205); `verify_intro`: what the
    verifier is told first; `one_line_adds`: False removes a new line whose facts all come from
    one line of the resume (strengthening, #281: it only repeats that line); `keep_facts`: True
    removes a new wording that drops a number, a name or a technology of the line it replaces
    (strengthening, #286: with no job in mind, nothing the line says is beside the point);
    `keep_skills_lines`: True removes a new wording of a skills line ("Skills: Python, AWS") that
    is no longer that list (strengthening, #292)."""
    every = [*view.sources, *answers]
    by_id = {s.id.casefold(): s for s in every}
    order = {source_id: n for n, source_id in enumerate(view.replaceable)}

    removed: list[Removed] = []
    # The letter's sentences and the suggestions that pass the code checks
    sentences: list[_Sentence] = []
    # The sentence before, as written, when it passed: its place in `sentences`
    previous: int | None = None
    written = 0
    for index, paragraph in enumerate(_paragraphs(letter)):
        _, cited = _cited(paragraph.sources, by_id, view.parents)
        # Source ids belong in `sources`, not in the letter's text
        text = SOURCE_IDS.sub("", paragraph.text[: MAX_ITEM_CHARS * 4])
        for sentence in split_sentences(text):
            written += 1
            leans = written > 1 and leans_on_previous(sentence)
            if leans and previous is None:
                removed.append(
                    Removed(part="cover_letter", text=sentence, reason=LEANS_ON_REMOVED, by="code")
                )
                continue
            linked, problems = relink(sentence, cited, every, letter_extra)
            if not problems:
                problems = overstatements(
                    sentence, linked, letter_extra, speaks_for_candidate(sentence)
                )
            if problems:
                removed.append(
                    Removed(
                        part="cover_letter",
                        text=sentence,
                        reason=_reason(problems, sentence, every),
                        by="code",
                    )
                )
                previous = None
                continue
            sentences.append(
                _Sentence(
                    index,
                    sentence,
                    linked,
                    previous if leans else None,
                    names_job=bool(job) and names_only_the_job(sentence, job, letter_extra),
                )
            )
            previous = len(sentences) - 1

    changes: list[_Change] = []
    skills_seen = False
    for suggestion in suggestions:
        # Without the bullet a model copies from the line (#295): the page puts a change behind the
        # line's own
        text = without_bullet(" ".join(SOURCE_IDS.sub("", suggestion.text).split()))
        text = text[:MAX_ITEM_CHARS]
        if not text:
            continue
        direct, cited = _cited(suggestion.sources, by_id, view.parents)
        why = " ".join(suggestion.why.split())[:300]
        # The line it replaces is one it names: a role's lines back it up, never become its target
        lines = sorted((s.id for s in direct if s.id in order), key=order.__getitem__)
        kind = _kind(suggestion, text, lines, direct)

        if kind == "skills":
            if skills_seen:
                continue
            skills_seen = True
            if view.skills is None:
                removed.append(
                    Removed(part="suggestion", text=text, reason=SKILLS_NEED_REVIEW, by="code")
                )
                continue
            if _EDIT_NOTE.search(_SKILLS_LINE.sub("", text)):
                removed.append(Removed(part="suggestion", text=text, reason=EDIT_NOTE, by="code"))
                continue
            change = _skills_change(text, why, view.skills, cited, every, removed)
            if change is not None:
                changes.append(change)
            continue

        if sum(c.kind != "skills" for c in changes) >= MAX_SUGGESTIONS:
            continue
        after = ""
        if kind == "add":
            after = _place(suggestion.after, lines, direct, view, by_id)
            if not after:
                removed.append(
                    Removed(part="suggestion", text=text, reason=NOT_A_LINE_CHANGE, by="code")
                )
                continue
        elif not lines:
            removed.append(
                Removed(part="suggestion", text=text, reason=NOT_A_LINE_CHANGE, by="code")
            )
            continue
        # The same words as a line it cites (or, for a new line, as any line) change nothing
        same = every if kind == "add" else cited
        if any(text.casefold() == without_bullet(s.text).casefold() for s in same):
            continue
        if _EDIT_NOTE.search(text):
            removed.append(
                Removed(
                    part="suggestion",
                    text=text,
                    reason=EDIT_NOTE,
                    by="code",
                )
            )
            continue
        if keep_skills_lines and kind == "replace":
            label = broken_skills_label(by_id[lines[0].casefold()].text, text)
            if label:
                removed.append(
                    Removed(
                        part="suggestion",
                        text=text,
                        reason=BREAKS_SKILLS_LINE.format(label=label),
                        by="code",
                    )
                )
                continue
        # "Python: built services..." (#281), unless the line it replaces opens with that label
        label = leading_label(text)
        replaced = "" if kind == "add" else leading_label(by_id[lines[0].casefold()].text)
        if label and label.casefold() != replaced.casefold():
            removed.append(
                Removed(
                    part="suggestion",
                    text=text,
                    reason=TECHNOLOGY_LABEL.format(label=label),
                    by="code",
                )
            )
            continue
        linked, problems = relink(text, cited, every)
        if not problems:
            problems = overstatements(text, linked)
        if problems:
            removed.append(
                Removed(
                    part="suggestion",
                    text=text,
                    reason=_reason(problems, text, every),
                    by="code",
                )
            )
        elif kind == "add" and not one_line_adds and _repeats_a_line(direct, linked, cited, view):
            removed.append(Removed(part="suggestion", text=text, reason=REPEATS_A_LINE, by="code"))
        elif kind == "add":
            changes.append(_Change("add", text, why, linked, after=after))
        elif keep_facts and (lost := lost_facts(line := by_id[lines[0].casefold()].text, text)):
            removed.append(
                Removed(
                    part="suggestion",
                    text=text,
                    reason=LOSES_FACTS.format(facts=_facts(lost, line, text)),
                    by="code",
                )
            )
        else:
            changes.append(_Change("replace", text, why, linked, replaces=lines[0]))

    # A sentence that only names the job claims nothing to check: an 8B verifier still removed
    # "I am applying for the X role at Y" now and then (#205), and the sentence leaning on it too
    items = [_letter_item(n, sentences) for n, s in enumerate(sentences) if not s.names_job]
    # A skills list that only drops or reorders names claims nothing new: no check to make
    items += [_Item(f"S{i}", c.claim, c.linked) for i, c in enumerate(changes, 1) if c.claim]
    verdicts: dict[str, ModelItemCheck] = {}
    if items:
        verification, usage = await ask_json(
            provider,
            [
                Message(role="system", content=tailor_verify_prompt()),
                Message(role="user", content=_verify_request(verify_intro, items, view.parents)),
            ],
            VERIFY_SCHEMA,
            ModelVerification,
            usage,
            token_budget,
            failure="The check of the tailored text could not be completed, so nothing is shown. "
            "Try again in a moment.",
        )
        verdicts = {v.id.strip(): v for v in verification.items}

    def confirmed(item_id: str, part: Literal["cover_letter", "suggestion"], text: str) -> bool:
        verdict = verdicts.get(item_id)
        if verdict is not None and verdict.supported:
            return True
        reason = "The check could not confirm it from your resume."
        if verdict is not None and verdict.unsupported.strip():
            reason = (
                f'Not supported by your resume: "{" ".join(verdict.unsupported.split())[:200]}".'
            )
        removed.append(Removed(part=part, text=text, reason=reason, by="verifier"))
        return False

    paragraphs: dict[int, tuple[list[str], list[str]]] = {}
    words = 0
    kept: set[int] = set()
    for number, sentence in enumerate(sentences):
        if sentence.before is not None and sentence.before not in kept:
            removed.append(
                Removed(part="cover_letter", text=sentence.text, reason=LEANS_ON_REMOVED, by="code")
            )
            continue
        if not sentence.names_job and not confirmed(
            f"C{number + 1}", "cover_letter", sentence.text
        ):
            continue
        words += len(sentence.text.split())
        if words > MAX_LETTER_WORDS:
            removed.append(
                Removed(
                    part="cover_letter",
                    text=sentence.text,
                    reason="Left out to keep the letter to one page.",
                    by="code",
                )
            )
            continue
        kept.add(number)
        texts, ids = paragraphs.setdefault(sentence.paragraph, ([], []))
        texts.append(sentence.text)
        ids.extend(s.id for s in sentence.linked if s.id not in ids)

    kept_suggestions: list[Suggestion] = []
    for number, change in enumerate(changes, 1):
        if change.claim and not confirmed(f"S{number}", "suggestion", change.claim):
            if change.kind != "skills":
                continue
            # The skills it adds go; the order and the names it dropped can stay
            change = change.without_added()
            if change is None:
                continue
        kept_suggestions.append(change.suggestion(f"S{len(kept_suggestions) + 1}"))

    kept_letter = [
        LetterParagraph(text=" ".join(texts), sources=ids)
        for _, (texts, ids) in sorted(paragraphs.items())
    ]
    # With the line or header a new line goes after, so the page can check it is still there
    cited_ids = {i for p in kept_letter for i in p.sources} | {
        i for s in kept_suggestions for i in [*s.sources, s.after] if i
    }
    return Checked(
        letter=kept_letter,
        suggestions=kept_suggestions,
        removed=removed,
        sources=[SourceLine(id=s.id, kind=s.kind, text=s.text) for s in every if s.id in cited_ids],
        usage=usage,
    )


def _paragraphs(letter: Sequence[ModelParagraph]) -> list[ModelParagraph]:
    """The letter in at most `MAX_PARAGRAPHS` paragraphs. A model that gives each sentence its own
    paragraph (#282) loses nothing: those past the last one join it, whole, while they fit in one
    paragraph's characters. The letter's word cap still applies."""
    if len(letter) <= MAX_PARAGRAPHS:
        return list(letter)
    texts: list[str] = []
    sources: list[str] = []
    for paragraph in letter[MAX_PARAGRAPHS - 1 :]:
        text = " ".join(paragraph.text.split())
        if texts and len(" ".join([*texts, text])) > MAX_ITEM_CHARS * 4:
            break
        texts.append(text)
        sources += [s for s in paragraph.sources if s not in sources]
    return [
        *letter[: MAX_PARAGRAPHS - 1],
        ModelParagraph(text=" ".join(texts), sources=sources),
    ]


def _cited(
    ids: Sequence[str], by_id: dict[str, Source], parents: dict[str, str] | None = None
) -> tuple[list[Source], list[Source]]:
    """The sources the ids name, and those with what each stands for: a line brings the role,
    entry or section it is under, and a header the lines under it. A model that cites "r1" for
    "I built Go services there" means the role's work, so the checks read that work, not only
    the role's title and dates."""
    parents = parents or {}
    direct: list[Source] = []
    found: list[Source] = []
    for raw in ids:
        source = by_id.get(raw.strip().casefold())
        if source is None or source in direct:
            continue
        direct.append(source)
        related = [parents.get(source.id, "")]
        related += [line for line, header in parents.items() if header == source.id]
        for one in [source, *(by_id.get(i.casefold()) for i in related if i)]:
            if one is not None and one not in found:
                found.append(one)
    return direct, found


def _repeats_a_line(
    direct: Sequence[Source], linked: Sequence[Source], cited: Sequence[Source], view: ResumeView
) -> bool:
    """A new line whose facts come from no answer and at most one line of the resume (a role,
    entry or section header aside): all it can say is what that line says. Read from the sources
    it names and those the checks had to add (an answer it forgot to name counts)."""
    used = [*direct, *(s for s in linked if s not in cited)]
    if any(s.kind == "answer" for s in used):
        return False
    return len({s.id for s in used if s.id not in view.headers}) <= 1


def background_skills(skills: Sequence[str]) -> list[str]:
    seen: set[str] = set()
    kept: list[str] = []
    for skill in skills:
        name = source_text(skill)[:60]
        if name and name.casefold() not in seen and len(kept) < MAX_BACKGROUND_SKILLS:
            seen.add(name.casefold())
            kept.append(name)
    return kept


def _letter_item(number: int, sentences: Sequence[_Sentence]) -> _Item:
    """The verifier's item for a letter sentence. One that leans on the sentence before comes
    with it, and with its sources: "It cut load time by 30%" is checked as what "it" is."""
    sentence = sentences[number]
    if sentence.before is None:
        return _Item(f"C{number + 1}", sentence.text, sentence.linked)
    before = sentences[sentence.before]
    sources = [*sentence.linked, *(s for s in before.linked if s not in sentence.linked)]
    return _Item(f"C{number + 1}", sentence.text, sources, before.text)


def _source_line(source: Source, sources: Sequence[Source], parents: dict[str, str]) -> str:
    """A source as the verifier reads it. A line under a role names that role ("b2 (under r1)")
    when the role is among the item's sources: with two roles there, the verifier can tell
    where each line's work was done."""
    parent = parents.get(source.id)
    if parent and any(s.id == parent for s in sources):
        return f"- {source.id} (under {parent}): {source.text}"
    return f"- {source.id}: {source.text}"


def _facts(problems: Sequence[Problem], text: str, other: str) -> str:
    """The facts `text` states and `other` doesn't, for the reason the user reads."""
    skills = {p.value: _missing_skill(p.value, text, other) for p in problems if p.kind == "skill"}
    # "the skill 'Spring Boot'" says that "Boot" is missing too
    said = {word.casefold() for name in skills.values() for word in re.findall(r"\w+", name)}
    shown = [p for p in problems if p.kind != "name" or p.value.casefold() not in said]
    return ", ".join(skills[p.value] if p.kind == "skill" else p.describe() for p in shown[:4])


def _missing_skill(slug: str, text: str, other: str) -> str:
    """How a reason names a technology `text` names and `other` doesn't. By its label, unless
    `other` has that very word: the dictionary reads "Spring Boot" as Spring but not "Spring"
    alone, so the words `text` uses are what is missing (#294)."""
    label = technology_label(slug) or slug
    if not _has_words(other, label):
        return f"the skill {label!r}"
    written = technology_as_written(slug, text)
    if written and not _has_words(other, written):
        return f"the skill {written!r}"
    # "Go services" names Go, "in Go for" doesn't, as far as the dictionary can tell
    return f"a clear mention of the skill {label!r}"


def _reason(problems: Sequence[Problem], text: str, sources: Sequence[Source]) -> str:
    facts = _facts(problems, text, "\n".join(s.text for s in sources))
    if all(p.kind in ("overstated", "credit") for p in problems):
        return f"Says more than your resume or answers: {facts}."
    return f"Not in your resume or answers: {facts}."


async def ask_json[T: BaseModel](
    provider: ChatProvider,
    messages: list[Message],
    schema: JsonSchema,
    model: type[T],
    usage: Usage,
    token_budget: int,
    failure: str = "The model's answer could not be read. Try again in a moment.",
    *,
    error: type[Exception] = TailorError,
    over_budget: str = "Tailoring needs more of the model budget than is left. Try again later.",
) -> tuple[T, Usage]:
    """One structured call, retried once on an answer that isn't valid when the budget allows.
    Raises `error` with `failure` or `over_budget`. Resume parsing (resume_parse.py) uses it too."""
    if usage.total >= token_budget:
        raise error(over_budget)
    spent_before = usage.total
    for attempt in range(2):
        response = await provider.complete(messages, [], response_schema=schema)
        usage = Usage(
            usage.input_tokens + response.usage.input_tokens,
            usage.output_tokens + response.usage.output_tokens,
        )
        try:
            return _parse(model, response.text), usage
        except ValueError as exc:
            this_call = usage.total - spent_before
            if attempt == 1 or usage.total + this_call > token_budget:
                raise error(failure) from exc
            messages = [
                *messages,
                # No empty assistant turn: a refused answer (#279) can come back with no text
                *(
                    [Message(role="assistant", content=response.text[:4000])]
                    if response.text
                    else []
                ),
                Message(
                    role="user",
                    content=f"That answer is not valid ({exc}). Answer again with the JSON object "
                    "only, in the shape the instructions give.",
                ),
            ]
    raise error(failure)  # pragma: no cover: the loop returns or raises


def _parse[T: BaseModel](model: type[T], text: str) -> T:
    start, end = text.find("{"), text.rfind("}")
    if start == -1 or end < start:
        raise ValueError("The answer holds no JSON object.")
    try:
        return model.model_validate_json(text[start : end + 1])
    except ValidationError as exc:
        raise ValueError(
            "; ".join(
                f"{'.'.join(str(p) for p in e['loc']) or 'answer'}: {e['msg']}"
                for e in exc.errors()[:5]
            )
        ) from exc


def _generate_request(
    job: JobDetail, view: ResumeView, answers: Sequence[Source], background: Sequence[str]
) -> str:
    parts = [
        view.intro,
        RESUME_START,
        *view.listing,
        RESUME_END,
        "",
        "The candidate's own answers to questions about skills the resume doesn't show:",
        *((f"{s.id}: {s.text}" for s in answers) if answers else ["none"]),
        "",
    ]
    if background:
        parts += [
            "Background only, not a source: skills the candidate lists on their profile. Use them"
            " to see what they care about. Never cite them, and never state a skill or tool that"
            " only this list names: a name on a list supports no claim.",
            ", ".join(background),
            "",
        ]
    parts += [
        "The posting:",
        format_job(job),
        "",
        "Answer with the JSON object only.",
    ]
    return "\n".join(parts)


def _verify_request(
    intro: Sequence[str], items: Sequence[_Item], parents: dict[str, str] | None = None
) -> str:
    parts = [*intro, *([""] if intro else []), "Check each item against its own sources."]
    for item in items:
        parts += ["", f"Item {item.id}: {item.text}"]
        if item.before:
            parts.append(f"Sentence before it (context only, not a source): {item.before}")
        parts.append("Sources:")
        # A sentence that only names the role or thanks the reader cites nothing, and needs nothing
        parts += [_source_line(s, item.sources, parents or {}) for s in item.sources] or [
            "- none (fine for a sentence with no claim about the candidate)"
        ]
    parts += ["", "Answer with the JSON object only, one entry for each item."]
    return "\n".join(parts)
