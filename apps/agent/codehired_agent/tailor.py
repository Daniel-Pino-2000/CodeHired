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
   A sentence whose only fault is a verb its line doesn't use ("built and shipped" of "Shipped")
   isn't lost (#330): code writes it with the line's own verb (verbs.py), and the verifier reads
   that wording in the same call. It is used when the verifier confirms it, and finds nothing but
   the verb wrong with the model's.

Everything removed comes back in `removed`, with the reason, so the user sees it. The templates
around the text (greeting, closing) are code's. Nothing is stored: the web app builds the full
rewritten resume from the reviewed resume and these changes, the user edits it, and downloads it.

Privacy: the resume is personal data. Contact details never reach the model, and nothing here
logs any of its text or the answers.
"""

import asyncio
import hashlib
import logging
import re
import time
from collections.abc import Callable, Coroutine, Sequence
from dataclasses import dataclass, field, replace
from datetime import UTC, date, datetime
from typing import Any, Literal

from pydantic import BaseModel, Field

from codehired_agent.articles import right_articles
from codehired_agent.claims import (
    MAX_LINE_CHARS,
    MAX_SKILL_CHARS,
    SOURCE_IDS,
    ModelText,
    Problem,
    Source,
    answer_sources,
    content_words,
    join_lines,
    leans_on_previous,
    lost_facts,
    names_only_the_job,
    overstatements,
    plain_characters,
    relink,
    resume_sources,
    right_measure,
    source_text,
    speaks_for_candidate,
    split_sentences,
    split_skills,
    without_added_tools,
    without_bullet,
    without_tail,
    without_tool_twice,
)
from codehired_agent.claims import problems as fact_problems
from codehired_agent.claims import skills as named_skills
from codehired_agent.degrees import asked_by
from codehired_agent.entries import (
    JOB_WORD,
    Entries,
    Entry,
    file_entries,
    is_placed,
    name_pattern,
    one_name,
    placed,
    said_plainly,
    structured_entries,
    without_place,
)
from codehired_agent.fitcheck import FitCheck
from codehired_agent.letter_rewrite import (
    ALL_SECONDS,
    BEFORE_VERIFIER_SECONDS,
    LEAST_SECONDS,
    REWRITE_TOKENS,
    WORTH_ASKING,
    Metered,
    Rewrite,
    points,
)
from codehired_agent.letters import (
    BORROWED,
    FLAW_REASONS,
    MISCOUNTED,
    NOT_IN_POSTING,
    THANKS,
    Posting,
    Unit,
    borrowed,
    calls_to_action,
    check_job,
    closes,
    closing,
    flaw,
    in_project,
    job_words,
    known_description,
    letter_units,
    mentions_job,
    opening,
    read_posting,
    tells_again,
    unknown_words,
    without_empty_words,
    without_miscount,
    without_tags,
)
from codehired_agent.models import (
    JobDetail,
    ResumeFact,
    ResumeItem,
    ResumeRole,
    ReviewedResume,
)
from codehired_agent.moved import goes_on, moved, tells_a_deed, without_moved
from codehired_agent.periods import has_ended, in_past, present_as_past
from codehired_agent.prompts import (
    TAILOR_PROMPT_VERSION,
    letter_rewrite_prompt,
    tailor_prompt,
    tailor_verify_prompt,
)
from codehired_agent.providers.base import ChatProvider, JsonSchema, Message, ProviderError, Usage
from codehired_agent.providers.retry import longest_wait
from codehired_agent.providers.room import estimated_tokens, prompt_tokens
from codehired_agent.results import WRONG_CAUSE, without_credit, wrong_cause, wrong_credit
from codehired_agent.resume_parse import Line, is_heading, wrapped_groups
from codehired_agent.rewrites import (
    SAYS_TWICE,
    UNFINISHED,
    Goal,
    could_gain,
    left_out,
    unfinished,
    worse,
)
from codehired_agent.schools import says_job_at, titled_line, without_job_at
from codehired_agent.sentences import (
    NO_ONE_SAYS,
    NOT_A_SENTENCE,
    SHORTHAND,
    broken,
    claims_an_audience,
    starts_with_work,
    whole_sentence,
)
from codehired_agent.structured import ask_json
from codehired_agent.tools.job import format_job, untrusted_text
from codehired_agent.tools.posting import work_and_requirements
from codehired_agent.tools.technologies import (
    tag_technologies,
    technology_as_written,
    technology_label,
    technology_spans,
    without_technologies,
)
from codehired_agent.verbs import Correction, own_verbs

logger = logging.getLogger(__name__)

MAX_QUESTIONS = 8
MAX_PARAGRAPHS = 5
# Changes to lines (replaced or added), and one to the skills list
MAX_SUGGESTIONS = 10
MAX_SKILLS = 60
# The close comes on top of it: a letter of one page, 350 words or so at most (#349)
MAX_LETTER_WORDS = 330
# The lines of the resume code tells itself when the checks leave a letter with no work at all
MOST_LINES = 3
MAX_ITEM_CHARS = 600
# The structured resume's lines and headers the model reads; the file's lines stop at 120
MAX_STRUCTURED_SOURCES = 160
# The most of a posting the model reads, about 8,000 characters, and the least a prompt with little
# room keeps of it: its requirements, or most of them
MAX_POSTING_TOKENS = 1_800
LEAST_POSTING_TOKENS = 400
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
# A line that ends "... were written" or "... was built"
_PASSIVE = re.compile(r"\b(?:is|are|was|were|been)\s+(?:\w+ly\s+)?\w+(?:ed|en|n|t)[.;]?$", re.I)
PASSIVE = "It hides that you did the work: your line says it better."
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
REPEATS_LINES = "It says again what your resume's own lines already say."
# A skills list in another order that puts nothing the job asks for sooner (#393)
SAME_SKILLS = "It only reorders your skills, no better {goal}. Your own order stays."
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
# A final full stop that is part of a word says nothing of how the line ends (#348): "etc.",
# "Initech Inc.", "the U.S.", "a Ph.D."
_ABBREVIATION = re.compile(
    r"\b(?:etc|et al|inc|ltd|co|corp|bros|jr|sr|ph\.d|[bm]\.(?:sc|eng)|[a-z](?:\.[a-z])+)\.$", re.I
)
_CLOSING_QUOTES = "\"'\u201d\u2019"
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

# "Acme is hiring a backend developer", after the opening named the job (#349)
ONLY_THE_JOB = "It says nothing of the job but its name."
# The same work told twice in a short letter (#349)
SAID_BEFORE = "The letter already says it."
# What the job needs, with no work of the candidate's left to answer it (#349)
TOO_LONG = "Left out to keep the letter to one page."
NOTHING_ANSWERS = "The sentence about your work that it introduced was removed."
# A letter sentence that leans on the one before ("It cut...", "My work there..."), now removed
LEANS_ON_REMOVED = (
    "It leans on the sentence before it, which was removed, so it would no longer say what it "
    "meant."
)

# A letter sentence that says an ended role is current, in words code can't put in the past (#318)
SAYS_CURRENT = (
    "It says you still have a role that your resume says ended ({end}), so it would be wrong."
)
# A role or project given what another one's lines say (#318)
ELSEWHERE = "Your resume says this of other work, not of {name}: {facts}."
# A sentence or change that gives the candidate a job at a school they studied at (#318)
NOT_AN_EMPLOYER = "It says you worked at {name}, which your resume gives as a school."
# How a role that is over is marked in what the models read
ENDED = " [ended]"

RESUME_START = "<<<RESUME>>>"
RESUME_END = "<<<END_RESUME>>>"


class TailorError(Exception):
    """Tailoring could not be done. The message is safe to show the user."""


UNREADABLE = "The model's answer could not be read. Try again in a moment."
RESUME_TOO_LARGE = (
    "Your resume is too long for the AI to work on in one go. Shorten it and try again."
)
OVER_BUDGET = "Tailoring needs more of the model budget than is left. Try again later."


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
        if asked_by(finding.category, finding.requirement, finding.quote):
            # A degree is compared with the reviewed resume (#362): nothing to ask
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
    # The roles, schools and projects, each with its lines (#318)
    entries: list[Entry] = field(default_factory=lambda: [])
    # The headers of the roles that are over
    ended: set[str] = field(default_factory=lambda: set[str]())
    # A bullet the file wraps over several lines is one source, with its first line's id: that
    # id's lines
    spans: dict[str, list[str]] = field(default_factory=lambda: {})
    intro: str = "The candidate's resume, one line each (contact details removed):"

    def last_line(self, source_id: str) -> str:
        """Where a line goes to be last under a role or project of the file's lines, or under a
        project of a section: after the last line there. Any other id is itself."""
        if source_id in self.headers and not source_id.startswith("L"):
            return source_id
        entry = next((e for e in self.entries if e.id == source_id and e.kind != "item"), None)
        if entry is None:
            return source_id
        return [s.id for s in self.sources if s.id in entry.ids][-1]


def _ended_roles(entries: Sequence[Entry], today: date) -> set[str]:
    return {e.id for e in entries if e.kind == "role" and has_ended(e.end, today)}


def line_view(resume_text: str, today: date) -> ResumeView:
    """The file's lines, a wrapped bullet as one, with the roles and projects their layout shows
    (`file_entries`)."""
    groups = wrapped_groups(resume_sources(resume_text))
    lines = [
        Line(
            group[0].id,
            "resume",
            join_lines(line.text for line in group)[:MAX_LINE_CHARS],
            group[0].goes_on,
        )
        for group in groups
    ]
    entries = file_entries(lines)
    view = ResumeView(
        sources=[Source(line.id, line.kind, line.text) for line in lines],
        entries=entries,
        ended=_ended_roles(entries, today),
        spans={g[0].id: [line.id for line in g] for g in groups if len(g) > 1},
    )
    for entry in entries:
        if entry.kind == "item":
            continue
        view.headers.append(entry.id)
        view.parents |= {i: entry.id for i in entry.ids if i != entry.id}
        if entry.kind == "role" and entry.name:
            view.companies[entry.id] = entry.name
    headers = {i for e in entries if e.kind != "item" for i in (e.id, *e.header)}
    for source in view.sources:
        indent = "  " if source.id in view.parents and source.id not in headers else ""
        mark = ENDED if source.id in view.ended else ""
        view.listing.append(f"{indent}{source.id}: {source.text}{mark}")
        # A role's or a project's own line is no line to reword
        if source.id not in headers:
            view.replaceable.append(source.id)
    return view


def plain_view(view: ResumeView) -> ResumeView:
    """The view as the checks read it: in the characters the model's text has by then
    (`ModelText`), so a line the user wrote with a non-breaking hyphen still backs its new wording.
    The skills list keeps the user's spelling, since a new order of it is shown as written."""
    return replace(
        view,
        sources=plain_sources(view.sources),
        companies={i: plain_characters(name) for i, name in view.companies.items()},
        entries=[
            replace(
                e,
                name=plain_characters(e.name),
                title=plain_characters(e.title),
                start=plain_characters(e.start),
                end=plain_characters(e.end),
                aliases=tuple(plain_characters(a) for a in e.aliases),
            )
            for e in view.entries
        ],
    )


def plain_sources(sources: Sequence[Source]) -> list[Source]:
    return [replace(s, text=" ".join(plain_characters(s.text).split())) for s in sources]


def _between(*parts: str) -> str:
    return " ".join(" ".join(p.split()) for p in parts if p.strip())


def _role_header(role: ResumeRole) -> str:
    who = " at ".join(p for p in (role.title.strip(), role.company.strip()) if p)
    dates = " - ".join(p for p in (role.start.strip(), role.end.strip()) if p)
    return ", ".join(p for p in (who, role.location.strip(), dates) if p)


def structured_view(reviewed: ReviewedResume, today: date) -> ResumeView:
    """The reviewed resume by section: each header (`r1: Backend Engineer at Initech, 2020 -
    2024`) with its lines under it (`b3: Built Python APIs`), and a project's lines under its
    title line."""
    resume = reviewed.resume
    entries = structured_entries(resume)
    view = ResumeView(
        reviewed_at=reviewed.reviewed_at,
        entries=entries,
        ended=_ended_roles(entries, today),
        intro="The candidate's resume by section, contact details removed. r1, e1 and s1 are a "
        "role, an education entry and a section; b3 is a line, listed under the role, entry, "
        "section or project it belongs to:",
    )
    used: set[str] = set()

    def add(source_id: str, text: str, parent: str | None = None, line: bool = False) -> bool:
        text = source_text(text)
        if not text or source_id in used or len(view.sources) >= MAX_STRUCTURED_SOURCES:
            return False
        used.add(source_id)
        view.sources.append(Source(source_id, "resume", text))
        indent = "  " * (2 if parent in view.parents else 1 if parent else 0)
        mark = ENDED if source_id in view.ended else ""
        view.listing.append(f"{indent}{source_id}: {text}{mark}")
        if parent:
            view.parents[source_id] = parent
        if line:
            view.replaceable.append(source_id)
        return True

    def lines(items: Sequence[ResumeItem], parent: str | None) -> None:
        title: str | None = None
        for item in items:
            if not _STRUCTURED_ID.match(item.id):
                continue
            if item.title and parent:
                # A project's title line, with the lines below it under it: never reworded
                title = item.id if add(item.id, item.text, parent) else None
                continue
            add(item.id, item.text, title or parent, line=True)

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
    text: ModelText
    sources: list[str] = Field(default_factory=lambda: [])


class ModelSuggestion(BaseModel):
    # "replace", "add" or "skills"; read leniently (`_kind`), so a model's other word is no failure
    kind: str = "replace"
    sources: list[str] = Field(default_factory=lambda: [])
    # For "add": the line it goes after, or the role, entry or section it goes last under
    after: str = ""
    text: ModelText
    why: ModelText = ""


class ModelTailoring(BaseModel):
    cover_letter: list[ModelParagraph]
    suggestions: list[ModelSuggestion] = Field(default_factory=lambda: [])


class ModelLetter(BaseModel):
    cover_letter: list[ModelParagraph]


class ModelItemCheck(BaseModel):
    id: str
    supported: bool
    unsupported: ModelText = ""


class ModelVerification(BaseModel):
    items: list[ModelItemCheck]


# With low effort a full page's letter and changes took 1,047 to 1,793 tokens, and once more than
# 3,072 (#318, #329): with less room than `needs`, the posting is shortened
TAILOR_SCHEMA = JsonSchema(
    name="tailoring",
    schema=ModelTailoring.model_json_schema(),
    brief_when_tight=True,
    needs=3_000,
    shorter_answer="Give at most 4 changes and a letter of at most 200 words.",
)
# The second letter alone (#407)
LETTER_SCHEMA = JsonSchema(
    name="letter_rewrite",
    schema=ModelLetter.model_json_schema(),
    needs=3_000,
    shorter_answer="Give a letter of at most 200 words.",
)
# With less room than `needs`, the verifier doesn't read the corrected wordings (#330)
VERIFY_SCHEMA = JsonSchema(
    name="verification", schema=ModelVerification.model_json_schema(), needs=2_500
)
# Corrected wordings the verifier reads along with the sentences they are of, at most
MAX_CORRECTED = 8


# --- What the endpoint answers with ------------------------------------------------------------


class SourceLine(BaseModel):
    id: str
    kind: Literal["resume", "answer"]
    text: str
    # A bullet the file wraps over several lines: all their ids, the source's own first (#318)
    lines: list[str] = Field(default_factory=lambda: [])


class LetterParagraph(BaseModel):
    text: str
    # The ids of the lines and answers its sentences come from
    sources: list[str]
    # The posting's own lines behind what it says of the job (#349)
    posting: list[str] = Field(default_factory=lambda: [])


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
    # It said nothing untrue: the user's own line is better, so it stays (#393)
    own_line_better: bool = False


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
    # The model wrote the letter a second time, after the checks cut the first too much (#407)
    letter_written_again: bool = False
    input_tokens: int
    output_tokens: int
    generated_at: str


# --- Resume changes ----------------------------------------------------------------------------


@dataclass
class _Own:
    """The same sentence or change with the verbs of the line it retells (#330). It passed the code
    checks too, and is used when the verifier finds those verbs, and nothing else, unsupported."""

    correction: Correction
    linked: list[Source]
    # Its id in the verifier's request, "" when it isn't in it
    id: str = ""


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
    # The role, school or project it is about (#318)
    about: Entry | None = None
    # It tells of other work than the sentence before, and code can't name it there: it starts a
    # paragraph
    apart: bool = False
    own: _Own | None = None
    # What it says of the job, checked by code against the posting and never sent to the verifier
    # (#349), with the posting's lines
    job: bool = False
    posting: tuple[str, ...] = ()
    # The half of a sentence: how it joins the half before, and that half's place in the list
    unit: Unit | None = None
    follows: int | None = None
    # Its own place in that list, once the letter is put together
    number: int = -1

    def joins(self, before: "_Sentence") -> bool:
        """It is the other half of the sentence before, which is still there."""
        return self.follows is not None and self.follows == before.number

    @property
    def claims_nothing(self) -> bool:
        """It says nothing of the candidate, so no verifier needs to read it."""
        return self.names_job or self.job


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
    own: _Own | None = None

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


def _meant_line(text: str, direct: Sequence[Source], view: ResumeView) -> list[str]:
    """The line a new wording is of, when it cites only the role or project above it (#318): the
    one there that shares at least half of its words. None when no line, or more than one, does."""
    headers = {s.id for s in direct} | {view.parents.get(s.id, "") for s in direct}
    ids = {i for e in view.entries if e.kind != "item" and e.id in headers for i in e.ids}
    words = content_words(plain_characters(text))
    shared = sorted(
        (
            (len(words & content_words(plain_characters(s.text))), s.id)
            for s in view.sources
            if s.id in ids and s.id in view.replaceable
        ),
        reverse=True,
    )
    if not shared or shared[0][0] < 3 or shared[0][0] * 2 < len(words):
        return []
    if len(shared) > 1 and shared[1][0] == shared[0][0]:
        return []
    return [shared[0][1]]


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
    titles = {e.id for e in view.entries if e.kind == "project"}
    named = by_id.get(after.strip().casefold())
    if named is not None:
        # The employer's line of a file's role stands for that role
        header = view.parents.get(named.id, "")
        if named.id in view.replaceable:
            return named.id
        if named.id in view.headers or named.id in titles:
            return view.last_line(named.id)
        if header.startswith("L"):
            return view.last_line(header)
    if lines:
        return lines[-1]
    header = next((s.id for s in direct if s.id in view.headers or s.id in titles), "")
    if header:
        return view.last_line(header)
    # An answer that names one employer of the resume ("a Redis cache at Hooli"): under that role
    answers = " ".join(s.text for s in direct if s.kind == "answer").casefold()
    roles = [
        role
        for role, company in view.companies.items()
        if re.search(rf"(?<!\w){re.escape(company.casefold())}(?!\w)", answers)
    ]
    return view.last_line(roles[0]) if len(roles) == 1 else ""


def _has_full_stop(text: str) -> bool | None:
    """Whether a resume line ends with a full stop. None when it can't say: it ends in "etc.", in
    another mark ("!", "?", a heading's ":"), or was cut at the longest line the checks read."""
    end = text.rstrip().rstrip(_CLOSING_QUOTES)
    # One less: a cut that falls after a space loses it
    if not end or len(text) >= MAX_LINE_CHARS - 1 or _ABBREVIATION.search(end):
        return None
    if end.endswith((*"!?:;,\u2026", "...")):
        return None
    return end.endswith(".")


def _wants_full_stop(source_id: str, view: ResumeView, *, new: bool) -> bool | None:
    """Whether the new wording of a line, or a new line after it, ends with a full stop (#348). A
    new wording ends as its line does. A new line, or the wording of a line that can't say, ends as
    most bullets under the same role or project do, and on a tie as the line it goes after. None
    when nothing says."""
    texts = {s.id: s.text for s in view.sources}
    own = _has_full_stop(texts[source_id])
    if not new and (own is not None or _labelled_list(texts[source_id])):
        return own
    parent = source_id if source_id in view.parents.values() else view.parents.get(source_id)
    if parent is None:
        # In the summary, or in a part of the file with no role or project
        beside = [source_id] if source_id in view.replaceable else []
    else:
        beside = [i for i in view.replaceable if view.parents.get(i) == parent]
    ends = {
        i: _has_full_stop(texts[i])
        for i in beside
        if _labelled_list(texts[i]) is None and not is_heading(texts[i], cited=True)
    }
    with_stop = sum(end is True for end in ends.values())
    without = sum(end is False for end in ends.values())
    if with_stop != without:
        return with_stop > without
    # A header: the new line goes last under it
    return ends.get(source_id if source_id in beside else beside[-1]) if beside else None


def _ended_like(text: str, full_stop: bool | None) -> str:
    """The line with or without a final full stop, as the resume has it (`_wants_full_stop`)."""
    if full_stop is None or _ABBREVIATION.search(text):
        return text
    if not full_stop:
        return text if text.endswith("..") else text.removesuffix(".")
    # One cut at its longest has no room, and its end is not the sentence's
    if len(text) >= MAX_ITEM_CHARS or text.rstrip(_CLOSING_QUOTES).endswith((*".!?:;,\u2026",)):
        return text
    return f"{text}."


def _same_line(text: str) -> str:
    """A line as it is compared with another: its case and its final full stop are no change."""
    return text.casefold().rstrip(".")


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
    listed = _labelled_list(plain_characters(original))
    if listed is None:
        return ""
    label, items = listed
    # Most items name a skill: one that says more ("testing with Jest") doesn't make it a sentence
    if not items or sum(map(_names_a_skill, items)) * 2 < len(items):
        return ""
    new = _labelled_list(plain_characters(text))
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
    for raw in split_skills(_SKILLS_LINE.sub("", text)):
        name = " ".join(raw.strip(" .").split())
        if (
            name
            and len(name) <= MAX_SKILL_CHARS
            and name.casefold() not in seen
            and len(found) < MAX_SKILLS
        ):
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
    text, name = plain_characters(text), plain_characters(name)
    wanted = _only_technologies(name)
    if wanted and wanted <= set(named_skills(text)):
        return True
    return _has_words(text, name)


def _has_words(text: str, name: str) -> bool:
    """True when `text` has `name` as whole words: "Node" isn't in "Node.js"."""
    words = rf"(?<![\w.+#-]){re.escape(plain_characters(name).casefold())}(?![\w+#]|[.-]\w)"
    return re.search(words, plain_characters(text).casefold()) is not None


def _listed(name: str, original: Sequence[str]) -> str | None:
    """The list's own name for a skill the model wrote another way: the same name, the same
    technology ("Postgres" for PostgreSQL), or its start ("Node" for Node.js). A Unicode hyphen
    is a hyphen on both sides (#302)."""
    name = plain_characters(name)
    folded = name.casefold()
    wanted = _only_technologies(name)
    for skill in original:
        plain = plain_characters(skill)
        other = plain.casefold()
        if other == folded or (wanted and wanted == _only_technologies(plain)):
            return skill
        if other.startswith(folded) and not other[len(folded)].isalnum():
            return skill
    return None


def _phrase(name: str) -> list[str]:
    """The words of a skill's name, as they are compared: "LLM Evals" is llm and eval."""
    words = re.findall(r"[a-z0-9.+#]+", plain_characters(name).casefold().replace("&", " and "))
    return [w if len(w) < 4 or w.endswith("ss") else w.removesuffix("s") for w in words]


def _covered(name: str, listed: Sequence[str]) -> str | None:
    """The skill of a list that says `name` already, among other things (#405): "tool calling &
    MCP" says MCP, and "LLM evals (blind grading, held-out sets)" says evals. A technology is said
    only by its own name: React isn't said by React Native, nor SQL by PostgreSQL."""
    wanted, words = _only_technologies(name), _phrase(name)
    if not words:
        return None
    for skill in listed:
        if wanted and wanted <= set(named_skills(skill)):
            return skill
        said = _phrase(skill)
        runs = (said[n : n + len(words)] for n in range(len(said) - len(words) + 1))
        if not wanted and not named_skills(name) and words in runs:
            return skill
    # "Model Context Protocol (MCP)", "RAG and evals": each part is there
    outer, _, short = name.partition("(")
    if re.fullmatch(r"[A-Z][A-Za-z]{1,6}\)", short.strip()) and outer.strip():
        return _covered(short.strip(" )"), listed)
    parts = [p for p in re.split(r"\s+(?:and|&)\s+|\s*[,/]\s*", name) if p.strip()]
    if len(parts) > 1 and all(found := [_covered(p, listed) for p in parts]):
        return found[0]
    return None


def _skills_change(
    text: str,
    why: str,
    original: Sequence[str],
    cited: Sequence[Source],
    every: Sequence[Source],
    removed: list[Removed],
    goal: Goal | None = None,
) -> _Change | None:
    """The skills list a change gives: the reviewed list's names as the user wrote them, and each
    name it adds only when a line or an answer states it (the cited ones first). A name nothing
    states is removed by itself; the rest of the list stays. With a `goal`, it drops no skill and
    has to put one the job asks for sooner (#393). None when the list doesn't change."""
    linked = [s for s in every if s.id == "k1"]
    names: list[str] = []
    added: list[str] = []
    for name in _skill_names(text):
        # The user's own spelling of a skill the list has: never renamed
        listed = _listed(name, original) or _covered(name, original)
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
        name = plain_characters(name)
        if _covered(name, names):
            continue
        names.append(name)
        added.append(name)
        if support not in linked:
            linked.append(support)
    if goal is not None and names:
        names += [name for name in original if name not in names]
    if not names or _same_names(names, original):
        return None
    if goal is not None and not added and not _asked_sooner(names, original, goal):
        removed.append(
            Removed(
                part="suggestion",
                text=_skills_text(names),
                reason=SAME_SKILLS.format(goal=goal.called),
                by="code",
                own_line_better=True,
            )
        )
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


def _asked_sooner(names: Sequence[str], original: Sequence[str], goal: Goal) -> bool:
    """Whether a new order of the skills puts those the job asks for sooner than the old one."""

    def places(order: Sequence[str]) -> int:
        return sum(n for n, name in enumerate(order) if set(named_skills(name)) & goal.technologies)

    return places(names) < places(original)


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
    complete: bool = True,
    only_better: bool = True,
    clock: Callable[[], float] = time.monotonic,
) -> Tailoring:
    """Tailors from the structured resume when the user reviewed one (`reviewed`), else from the
    file's lines. `profile_skills` (names, as the profile shows them) are background only: never
    a source. `complete`: False leaves a letter as the checks left it, for the evaluation of the
    checks. `only_better`: False keeps a true change that is no better than the line it replaces
    (#393), also for that evaluation. Raises `TailorError`, or the provider's `ProviderError`."""
    started = clock()
    today = now().date()
    view = resume_view(resume_text, reviewed, today)
    answers = answer_sources((fact_label(f), f.answer) for f in facts)

    description = untrusted_text(job.description_html or job.description)
    whole = min(estimated_tokens(description), MAX_POSTING_TOKENS)

    def ask(posting_tokens: int) -> list[Message]:
        posting = format_job(job, work_and_requirements(description, posting_tokens, job.company))
        background = background_skills(profile_skills)
        return [
            Message(role="system", content=tailor_prompt(structured=reviewed is not None)),
            Message(
                role="user",
                content=_generate_request(job, posting, view, answers, background, today),
            ),
        ]

    usage = Usage()
    generated, usage = await ask_json(
        provider,
        ask(whole),
        TAILOR_SCHEMA,
        ModelTailoring,
        usage,
        token_budget,
        UNREADABLE,
        error=TailorError,
        over_budget=OVER_BUDGET,
        too_large=RESUME_TOO_LARGE,
        # The resume's lines all stay: the checks compare every claim with them
        shorter=lambda tokens: ask(max(whole - tokens, LEAST_POSTING_TOKENS)),
    )
    # The role and the company only, never the description: naming them is not a claim about the
    # candidate, and the posting's text never reaches the verifier
    role = " ".join(f"{job.title} at {job.company}".split())[:200]
    read = read_posting(job.title, job.company, job.location, description, job.technologies)
    checked = await check_and_verify(
        provider,
        view,
        answers,
        generated.suggestions,
        generated.cover_letter,
        letter_extra=[job.company, job.title, job.location],
        posting=read,
        goal=Goal(read.technologies) if only_better else None,
        one_line_adds=not only_better,
        keep_facts=only_better,
        keep_skills_lines=only_better,
        closest=closest_entries(job, view),
        work_lines=work_lines(job, view),
        complete=complete,
        rewrite=Rewrite(
            system=letter_rewrite_prompt(structured=reviewed is not None),
            resume=letter_lines(job, view),
            answers=[f"{a.id}: {a.text}" for a in answers],
            today=today_line(today),
            posting=read,
            lines=[s.text for s in (*view.sources, *answers)],
            shown=named_skills("\n".join(s.text for s in (*view.sources, *answers))),
            work=len(work_lines(job, view)),
            closest=[
                (e.name, name)
                for e in letter_work(job, view)[:2]
                if e.name and (name := name_pattern(e))
            ],
            clock=clock,
            started=started,
        )
        if complete
        else None,
        today=today,
        verify_intro=[
            f'The candidate is applying for this role: "{role}". Naming the role or the company,'
            " or saying the candidate wants it, is not a claim about the candidate. What a sentence"
            " says of the company or of what the role needs was checked apart: judge only what it"
            " says the candidate did, and never take the job's needs for the candidate's work.",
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
        letter_written_again=checked.written_again,
        input_tokens=checked.usage.input_tokens,
        output_tokens=checked.usage.output_tokens,
        generated_at=now().isoformat(timespec="seconds"),
    )


def resume_view(resume_text: str, reviewed: ReviewedResume | None, today: date) -> ResumeView:
    """The structured resume the user reviewed, else the file's lines. Raises `TailorError` when
    there is nothing to work from."""
    view = (
        structured_view(reviewed, today) if reviewed is not None else line_view(resume_text, today)
    )
    if not view.sources:
        raise TailorError("Your resume has no text to work from. Upload it again as a PDF or DOCX.")
    return view


@dataclass
class _CodeCheck:
    """What the code checks say of a sentence or a change."""

    # As the checks leave it, with what no line says cut off its end
    text: str
    linked: list[Source]
    # Why it has to go, "" when it may stay
    reason: str = ""
    # Every fact holds, and only a word that claims more than its sources stands in the way
    overstated: bool = False
    # A change that says what the resume already does: nothing to suggest, nothing to report
    unchanged: bool = False
    # A true change, but no better than the user's own line (#393)
    own_line_better: bool = False


@dataclass
class Checked:
    """What passed the code checks and the verifier, what they removed, and the sources cited."""

    letter: list[LetterParagraph]
    suggestions: list[Suggestion]
    removed: list[Removed]
    sources: list[SourceLine]
    usage: Usage
    # The letter is the model's second one (#407)
    written_again: bool = False


@dataclass(frozen=True)
class _Draft:
    """A letter of the model's after the code checks, before the verifier."""

    # Its sentences' ids in the verifier's request: C1, C2..., or D1, D2... of a second letter
    mark: str
    written: Sequence[ModelParagraph]
    sentences: list[_Sentence]
    removed: list[Removed]

    def item(self, number: int) -> str:
        return f"{self.mark}{number + 1}"


@dataclass(frozen=True)
class _Letter:
    """A draft put together: as the page shows it, and as the checks left it."""

    paragraphs: list[LetterParagraph]
    left: list[str]
    removed: list[Removed]
    # The sentences code wrote in it
    filled: int


# What the checks take out without a loss
_SAYS_NOTHING_LOST = (SAID_BEFORE, SHORTHAND, ONLY_THE_JOB, NOTHING_ANSWERS, TOO_LONG)


def _to_verify(
    drafts: Sequence[_Draft], changes: Sequence[_Change]
) -> tuple[list[_Item], list[_Item]]:
    """What the verifier reads: the sentences and the changes that claim something, and apart,
    their wordings with the verbs of the lines (#330).

    A sentence that only names the job claims nothing to check: an 8B verifier still removed "I am
    applying for the X role at Y" now and then (#205), and the sentence leaning on it too. A skills
    list that only drops or reorders names claims nothing new either."""
    items: list[_Item] = []
    owned: list[_Item] = []
    for draft in drafts:
        for number, sentence in enumerate(draft.sentences):
            if sentence.claims_nothing:
                continue
            items.append(_letter_item(draft.item(number), number, draft.sentences))
            if (own := sentence.own) is not None and len(owned) < MAX_CORRECTED:
                own.id = f"V{draft.item(number)}"
                put = replace(sentence, text=own.correction.text, linked=own.linked)
                owned.append(_letter_item(own.id, number, [*draft.sentences[:number], put]))
    for number, change in enumerate(changes, 1):
        if change.claim:
            items.append(_Item(f"S{number}", change.claim, change.linked))
        if (own := change.own) is not None and len(owned) < MAX_CORRECTED:
            own.id = f"VS{number}"
            owned.append(_Item(own.id, own.correction.text, own.linked))
    return items, owned


async def check_and_verify(
    provider: ChatProvider,
    view: ResumeView,
    answers: Sequence[Source],
    suggestions: Sequence[ModelSuggestion],
    letter: Sequence[ModelParagraph] = (),
    *,
    letter_extra: Sequence[str] = (),
    posting: Posting | None = None,
    verify_intro: Sequence[str] = (),
    today: date,
    one_line_adds: bool = True,
    keep_facts: bool = False,
    keep_skills_lines: bool = False,
    closest: Sequence[str] = (),
    work_lines: Sequence[str] = (),
    complete: bool = False,
    rewrite: Rewrite | None = None,
    goal: Goal | None = None,
    usage: Usage,
    token_budget: int,
) -> Checked:
    """Steps 3 and 4 for what the model wrote: the code checks on every letter sentence and
    resume change, then one verifier call on what passed. Tailoring for a job and strengthening
    for target roles (strengthen.py) both run it. `letter_extra`: words a letter may name that are
    no claim (the company); `posting`: the job, so a sentence that only says the candidate applies
    for it is kept without the verifier (#205), and what a letter says of the job is checked against
    the posting's lines, by code alone (#349); `verify_intro`: what the
    verifier is told first, after `today`'s date; `one_line_adds`: False removes a new line whose
    facts all come from one line of the resume (#281: it only repeats that line);
    `keep_facts`: True removes a new wording that drops a number, a name or a technology of the
    line it replaces (#286);
    `keep_skills_lines`: True removes a new wording of a skills line ("Skills: Python, AWS") that
    is no longer that list (#292); `goal`: what the changes are for: one that is no better for it
    than the user's own line is removed, whatever the verifier would say of it (#393); `closest`:
    the ids of the roles and projects closest to the job, closest first, for a letter that lost the
    paragraph it led with (#330);
    `complete`: a letter the checks left without an opening, a body or a close gets code's own, its
    body from `work_lines`, the bullets closest to the job (#349); `rewrite`: how the model is asked
    once more for a letter the checks cut too much (#407)."""
    meter = Metered(provider)

    def spent() -> Usage:
        return Usage(
            usage.input_tokens + meter.used.input_tokens,
            usage.output_tokens + meter.used.output_tokens,
        )

    # The page shows each line as the user wrote it
    as_written = {s.id: s.text for s in [*view.sources, *answers]}
    view, answers = plain_view(view), plain_sources(answers)
    every = [*view.sources, *answers]
    by_id = {s.id.casefold(): s for s in every}
    order = {source_id: n for n, source_id in enumerate(view.replaceable)}
    entries = Entries(view.entries, view.sources)
    schools = entries.schools_not_jobs(answers)
    # "Build a App", a project, keeps its name
    names = [*(e.name for e in entries.all), *letter_extra]
    shown = named_skills("\n".join(s.text for s in every))

    def of_job(sentence: str) -> list[str]:
        """The parts of a close that name the company's work, not the candidate's."""
        return job_words(sentence, posting, shown) if posting else []

    def backing(own_lines: Sequence[str]) -> list[str]:
        """The lines that can say who uses a piece of work: its own, when that is known."""
        return [*(own_lines or [s.text for s in view.sources]), *(a.text for a in answers)]

    def not_better(text: str, line: str, home: Entry | None, cited: Sequence[Source]) -> str:
        """Why the user's own `line` is better than `text`, "" when it isn't (#393)."""
        if goal is None:
            return ""
        told = [a.text for a in answers if a in cited]
        if reason := worse(line, text, goal, sources=[s.text for s in cited], answers=told):
            return reason
        # What another line of the same job says would be said twice. A line of the summary tells of
        # the whole resume
        if home is not None:
            above = [s.text for s in view.sources if s.id in (home.id, *home.header)]
            if taken := fact_problems(text, [line, *above, *(a.text for a in answers)]):
                return SAYS_TWICE.format(facts=_facts(taken, text, line))
        return ""

    def own_wording(
        text: str, linked: Sequence[Source], about: Sequence[Entry]
    ) -> Correction | None:
        """The text with the verbs its lines use for the same work. Only lines of the work it is
        about count, when that is known, and answers."""
        homes = [e for one in about for e in entries.same_employer(one)]
        lines = [s for s in linked if not homes or (e := entries.of(s.id)) is None or e in homes]
        under = {s.id: entries.of(s.id) for s in lines}
        projects = {i: e.name for i, e in under.items() if e and e.kind in ("project", "item")}
        return own_verbs(text, lines, projects)

    every_text = [s.text for s in every]

    def left_broken(before: str, after: str) -> str:
        """Why a text has to go once code changed it, "" when what is left is whole (#405)."""
        words = broken(before, after, every_text)
        return NOT_A_SENTENCE.format(words=words) if words else ""

    def own_line(source_id: str) -> _Sentence | None:
        """A line of the resume as a sentence of the letter, in the line's own words. It passes the
        same code checks as the model's."""
        source, entry = by_id[source_id.casefold()], entries.of(source_id)
        text = _line_as_sentence(source.text, entry) if entry else None
        if entry is None or text is None or flaw(text):
            return None
        check = check_sentence(text, [source], [entry])
        if check.reason:
            return None
        return _Sentence(-1, check.text, check.linked, about=entry)

    def check_sentence(
        sentence: str, cited: Sequence[Source], about: Sequence[Entry]
    ) -> _CodeCheck:
        as_given = sentence
        sentence = without_tail(right_measure(sentence, every), every)
        own_lines = _lines_of(about, entries)
        sentence = without_added_tools(sentence, own_lines, answers)
        sentence, claimed = claims_an_audience(sentence, backing(own_lines))
        if claimed:
            return _CodeCheck(sentence, [], NO_ONE_SAYS.format(words=claimed))
        if posting:
            sentence, wrong = without_miscount(sentence, [s.text for s in every], posting)
            if wrong:
                return _CodeCheck(sentence, [], MISCOUNTED.format(words=wrong))
        if reason := left_broken(as_given, sentence):
            return _CodeCheck(as_given, [], reason)
        extra = [*letter_extra, *of_job(sentence)]
        linked, problems = relink(sentence, cited, every, extra)
        linked = _with_headers(linked, by_id, view.parents)
        if problems:
            return _CodeCheck(sentence, linked, _reason(problems, sentence, every))
        problems = overstatements(sentence, linked, extra, speaks_for_candidate(sentence))
        if problems:
            reason = _reason(problems, sentence, every)
            stronger = all(p.kind == "overstated" for p in problems)
            return _CodeCheck(sentence, linked, reason, overstated=stronger)
        return _CodeCheck(sentence, linked)

    def check_change(
        text: str,
        kind: Literal["replace", "add"],
        direct: Sequence[Source],
        cited: Sequence[Source],
        lines: Sequence[str],
        after: str,
    ) -> _CodeCheck:
        """A new wording of `lines[0]`, or a new line that goes after `after`."""
        line = "" if kind == "add" else by_id[lines[0].casefold()].text
        # The same words as a line it cites (or, for a new line, as any line) change nothing
        theirs = [without_bullet(s.text) for s in (every if kind == "add" else cited)]
        # Nor does "an LLM" for the "a LLM" of a line (#428)
        same = {_same_line(t) for line in theirs for t in (line, right_articles(line))}
        if _same_line(text) in same:
            return _CodeCheck(text, [], unchanged=True)
        if _EDIT_NOTE.search(text):
            return _CodeCheck(text, [], EDIT_NOTE)
        # "Cypress tests were written" of "Wrote Cypress tests" (#349)
        if _DONE.match(without_bullet(line).strip()) and _PASSIVE.search(text):
            return _CodeCheck(text, [], PASSIVE)
        if keep_skills_lines and line and (label := broken_skills_label(line, text)):
            return _CodeCheck(text, [], BREAKS_SKILLS_LINE.format(label=label))
        # "Python: built services..." (#281), unless the line it replaces opens with that label
        label = leading_label(text)
        if label and label.casefold() != leading_label(line).casefold():
            return _CodeCheck(text, [], TECHNOLOGY_LABEL.format(label=label))
        # A line of one role or project never takes what only another one's lines say (#318)
        home = entries.of(after or lines[0])
        borrowed = entries.elsewhere(text, entries.same_employer(home), answers) if home else []
        if home and borrowed:
            facts = _facts(borrowed, text, "")
            return _CodeCheck(text, [], ELSEWHERE.format(name=_called(home), facts=facts))
        school = next((e for e in schools if _job_line_at(text, e, entries)), None)
        if school is not None:
            return _CodeCheck(text, [], NOT_AN_EMPLOYER.format(name=school.name))
        if cause := wrong_cause(text, every_text):
            return _CodeCheck(text, [], WRONG_CAUSE.format(words=cause))
        as_given = text
        text = without_tail(right_measure(text, every), every)
        own_lines = _lines_of([home] if home else [], entries)
        text = without_added_tools(text, own_lines, answers)
        if goal is not None:
            text = without_empty_words(text, [s.text for s in every])
            text = without_tool_twice(text) if kind == "add" else text
            text, claimed = claims_an_audience(text, backing(own_lines))
            if claimed:
                return _CodeCheck(text, [], NO_ONE_SAYS.format(words=claimed))
        if posting:
            text, wrong = without_miscount(text, [s.text for s in every], posting)
            if wrong:
                return _CodeCheck(text, [], MISCOUNTED.format(words=wrong))
        if reason := left_broken(as_given, text):
            return _CodeCheck(as_given, [], reason)
        # A list of skills added as a line of its own is no sentence
        if line or _labelled_list(text) is None:
            text = _ended_like(text, _wants_full_stop(after or lines[0], view, new=not line))
        text = right_articles(text, names)
        if _same_line(text) in same:
            return _CodeCheck(text, [], unchanged=True)
        linked, problems = relink(text, cited, every)
        linked = _with_headers(linked, by_id, view.parents)
        if problems:
            return _CodeCheck(text, linked, _reason(problems, text, every))
        if problems := overstatements(text, linked):
            stronger = all(p.kind == "overstated" for p in problems)
            reason = _reason(problems, text, every)
            return _CodeCheck(text, linked, reason, overstated=stronger)
        if kind == "add" and not one_line_adds and _repeats_a_line(direct, linked, cited, view):
            return _CodeCheck(text, linked, REPEATS_A_LINE, own_line_better=True)
        if keep_facts and line and (lost := lost_facts(line, text)):
            reason = LOSES_FACTS.format(facts=_facts(lost, line, text))
            return _CodeCheck(text, linked, reason, own_line_better=True)
        if line:
            reason = not_better(text, line, home, cited)
            return _CodeCheck(text, linked, reason, own_line_better=bool(reason))
        if goal is not None:
            if words := unfinished(text, [s.text for s in cited]):
                return _CodeCheck(text, linked, UNFINISHED.format(words=words))
            # A new line under a job or a project says something new only when an answer does
            tells = any(s.kind == "answer" for s in [*direct, *linked])
            if home is not None and not tells or tells_again(text, [s.text for s in view.sources]):
                return _CodeCheck(text, linked, REPEATS_LINES, own_line_better=True)
        return _CodeCheck(text, linked)

    def check_letter(paragraphs: Sequence[ModelParagraph], mark: str) -> _Draft:
        """A letter's sentences that pass the code checks, and the others with the reason."""
        removed: list[Removed] = []
        sentences: list[_Sentence] = []
        # The sentence before, as written, when it passed: its place in `sentences`
        previous: int | None = None
        written = 0
        # The role or project the letter is speaking of, as a reader would take it (#318)
        speaking_of: list[Entry] = []
        for index, paragraph in enumerate(_paragraphs(paragraphs)):
            _, cited = _cited(paragraph.sources, by_id, view.parents)
            # Source ids belong in `sources`, not in the letter's text
            text = SOURCE_IDS.sub("", paragraph.text[: MAX_ITEM_CHARS * 4])
            for unit in _units(text, posting, entries, [s.text for s in every], removed):
                sentence = right_articles(unit.text, names)
                written += 1
                # The half of a sentence follows the other half, when that one is still there
                follows = previous if unit.join else None
                if unit.kind == "job" and posting is not None:
                    told = check_job(sentence, posting, shown)
                    reason = told.reason or ("" if told.specific else ONLY_THE_JOB)
                    if reason := reason or left_broken(told.sizeless or sentence, told.text):
                        removed.append(
                            Removed(part="cover_letter", text=sentence, reason=reason, by="code")
                        )
                        previous = None
                        continue
                    sentences.append(
                        _Sentence(
                            index,
                            told.text,
                            [],
                            job=True,
                            posting=told.lines,
                            unit=unit,
                            follows=follows,
                        )
                    )
                    previous = len(sentences) - 1
                    continue
                leans = written > 1 and leans_on_previous(sentence)
                if leans and previous is None:
                    removed.append(
                        Removed(
                            part="cover_letter", text=sentence, reason=LEANS_ON_REMOVED, by="code"
                        )
                    )
                    continue
                names_job = unit.kind == "apply"
                wrong, apart = "", False
                spoke_of = speaking_of
                before = sentences[previous].text if leans and previous is not None else ""
                # Only the wrong credit goes. What is left is checked as if the model had written it
                while not names_job and (cause := wrong_credit(sentence, every_text, before)):
                    left, cut = without_credit(sentence, cause)
                    whole = whole_sentence(left, every_text, letter_extra)
                    left = whole.text
                    if whole.reason or whole.cut or left_broken(sentence, left):
                        left, cut = "", sentence
                    reason = WRONG_CAUSE.format(words=cause.words)
                    removed.append(Removed(part="cover_letter", text=cut, reason=reason, by="code"))
                    sentence = left
                if not sentence:
                    previous = None
                    continue
                if not names_job:
                    # Only the part that gives one role or project another's work goes (#413)
                    left, moves = without_moved(
                        sentence, entries, answers, letter_extra, of_job(sentence)
                    )
                    if moves:
                        whole = whole_sentence(left, every_text, letter_extra)
                        stands = left and not whole.reason and not whole.cut
                        if not stands or left_broken(sentence, whole.text):
                            moves, left = [replace(moves[0], part=sentence)], ""
                        else:
                            left = whole.text
                        for one in moves:
                            reason = _moved_reason(one.about, one.facts, one.part)
                            removed.append(
                                Removed(
                                    part="cover_letter", text=one.part, reason=reason, by="code"
                                )
                            )
                        sentence = left
                if not sentence:
                    previous = None
                    continue
                as_given = sentence
                # "It serves 30 schools" after a sentence about the company is about the company
                goes_on_about = leans or sentence.startswith("The ")
                if goes_on_about and previous is not None and sentences[previous].job:
                    speaking_of = []
                if not names_job:
                    if posting is not None:
                        sentence = without_tags(in_project(sentence))
                        sentence = without_empty_words(sentence, [s.text for s in every])
                        sentence, unknown = known_description(sentence, posting)
                        sentence = right_articles(sentence, names)
                        wrong = NOT_IN_POSTING.format(words=unknown) if unknown else ""
                    wrong = wrong or _not_for_a_letter(sentence, cited, posting, every)
                if not names_job and not wrong:
                    sentence, speaking_of, wrong, apart = _in_its_place(
                        sentence,
                        entries,
                        view,
                        speaking_of,
                        answers,
                        letter_extra,
                        leans=leans,
                        of_job=of_job(sentence),
                    )
                    wrong = wrong or left_broken(as_given, sentence)
                if wrong:
                    removed.append(
                        Removed(part="cover_letter", text=sentence, reason=wrong, by="code")
                    )
                    previous = None
                    continue
                check = check_sentence(sentence, cited, speaking_of)
                own = None
                if not names_job and (check.overstated or not check.reason):
                    own = own_wording(check.text, check.linked, speaking_of)
                if own is not None:
                    # The corrected sentence is checked as if the model had written it
                    put, about, wrong, moved = _in_its_place(
                        own.text,
                        entries,
                        view,
                        spoke_of,
                        answers,
                        letter_extra,
                        leans=leans,
                        of_job=of_job(own.text),
                    )
                    again = check_sentence(put, cited, about)
                    whole = not left_broken(check.text, own.text)
                    if (
                        not whole
                        or wrong
                        or again.reason
                        or again.text != own.text
                        or moved != apart
                    ):
                        own = None
                    elif check.overstated:
                        check, own = again, None
                    else:
                        own = _Own(own, again.linked)
                sentence, linked = check.text, check.linked
                if check.reason:
                    removed.append(
                        Removed(part="cover_letter", text=sentence, reason=check.reason, by="code")
                    )
                    previous = None
                    continue
                sentences.append(
                    _Sentence(
                        index,
                        sentence,
                        linked,
                        previous if leans else None,
                        names_job=names_job,
                        about=None if names_job else _subject(sentence, linked, entries),
                        apart=apart,
                        own=own,
                        unit=unit,
                        follows=follows,
                    )
                )
                previous = len(sentences) - 1
        return _Draft(mark, paragraphs, sentences, removed)

    removed: list[Removed] = []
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
        if kind == "replace" and not lines:
            lines = _meant_line(text, direct, view)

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
            change = _skills_change(text, why, view.skills, cited, every, removed, goal)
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
        check = check_change(text, kind, direct, cited, lines, after)
        own = None
        if not check.unchanged and (check.overstated or not check.reason):
            home = entries.of(after or lines[0])
            own = own_wording(check.text, check.linked, [home] if home else [])
        if own is not None:
            again = check_change(own.text, kind, direct, cited, lines, after)
            whole = not left_broken(check.text, own.text)
            if not whole or again.unchanged or again.reason or again.text != own.text:
                own = None
            elif check.overstated:
                check, own = again, None
            else:
                own = _Own(own, again.linked)
        if check.unchanged:
            continue
        if check.reason:
            removed.append(
                Removed(
                    part="suggestion",
                    text=check.text,
                    reason=check.reason,
                    by="code",
                    own_line_better=check.own_line_better,
                )
            )
            continue
        replaces = "" if kind == "add" else lines[0]
        changes.append(
            _Change(kind, check.text, why, check.linked, replaces=replaces, after=after, own=own)
        )

    verdicts: dict[str, ModelItemCheck] = {}

    async def verify(
        items: Sequence[_Item], owned: Sequence[_Item], least: Sequence[_Item] = ()
    ) -> bool:
        """The verifier's verdict on each item. `owned`: the corrected wordings, in the same call
        (#330): one of their own would be one more of the day's requests, and often another
        minute's wait. They are left out first when the request leaves the answer too little room,
        then everything but `least`."""
        if not items:
            return True

        def ask(asked: Sequence[_Item]) -> list[Message]:
            request = _verify_request([today_line(today), *verify_intro], asked, view)
            return [
                Message(role="system", content=tailor_verify_prompt()),
                Message(role="user", content=request),
            ]

        whole = ask([*items, *owned])
        fewer = [*([items] if owned else []), *([least] if least else [])]

        def shorter(missing: int) -> list[Message]:
            tokens = prompt_tokens(whole, VERIFY_SCHEMA)
            for asked in fewer[:-1]:
                if tokens - prompt_tokens(ask(asked), VERIFY_SCHEMA) >= missing:
                    return ask(asked)
            return ask(fewer[-1])

        verification, _ = await ask_json(
            meter,
            whole,
            VERIFY_SCHEMA,
            ModelVerification,
            spent(),
            token_budget,
            "The check of the tailored text could not be completed, so nothing is shown. "
            "Try again in a moment.",
            error=TailorError,
            over_budget=OVER_BUDGET,
            too_large=RESUME_TOO_LARGE,
            shorter=shorter if fewer else None,
        )
        verdicts.update({v.id.strip(): v for v in verification.items})
        return True

    def confirmed(
        item_id: str,
        part: Literal["cover_letter", "suggestion"],
        text: str,
        removed: list[Removed],
    ) -> bool:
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

    def verb_only(item_id: str, own: _Own | None) -> bool:
        """Whether the verifier found nothing but the verb unsupported, and confirmed the wording
        with the line's own."""
        verdict, again = verdicts.get(item_id), verdicts.get(own.id) if own else None
        if own is None or verdict is None or verdict.supported or again is None:
            return False
        return again.supported and own.correction.answers(verdict.unsupported)

    def put_together(draft: _Draft, trust: bool = False) -> _Letter:
        """The letter of a draft, with what the verifier confirmed of it. `trust`: with all of it,
        to see before the verifier's call whether the letter is worth one."""
        removed = [*draft.removed]
        words = 0
        kept: set[int] = set()
        letter_sentences: list[_Sentence] = []
        for number, sentence in enumerate(draft.sentences):
            if sentence.before is not None and sentence.before not in kept:
                removed.append(
                    Removed(
                        part="cover_letter", text=sentence.text, reason=LEANS_ON_REMOVED, by="code"
                    )
                )
                continue
            if not trust and sentence.own and verb_only(draft.item(number), sentence.own):
                sentence = replace(
                    sentence, text=sentence.own.correction.text, linked=sentence.own.linked
                )
            elif not (trust or sentence.claims_nothing) and not confirmed(
                draft.item(number), "cover_letter", sentence.text, removed
            ):
                continue
            told = [s.text for s in letter_sentences if _is_work(s)]
            if posting is not None and _is_work(sentence) and says_again(sentence.text, told):
                removed.append(
                    Removed(part="cover_letter", text=sentence.text, reason=SAID_BEFORE, by="code")
                )
                continue
            words += len(sentence.text.split())
            if words > MAX_LETTER_WORDS and not closes(sentence.text):
                removed.append(
                    Removed(
                        part="cover_letter",
                        text=sentence.text,
                        reason=TOO_LONG,
                        by="code",
                    )
                )
                continue
            kept.add(number)
            letter_sentences.append(replace(sentence, number=number))

        if posting is not None:
            letter_sentences, unanswered = _answered(letter_sentences)
            removed += [
                Removed(part="cover_letter", text=s.text, reason=NOTHING_ANSWERS, by="code")
                for s in unanswered
            ]
        groups = _regrouped(letter_sentences, in_paragraphs=len(draft.written) <= MAX_PARAGRAPHS)
        groups = _closest_first(groups, entries, closest)
        left = [_letter_paragraph(paragraph, entries) for paragraph in groups]
        filled = 0
        # Also when nothing the model wrote was left, but not when it wrote no letter
        if complete and posting is not None and draft.written:
            groups, filled = _whole_letter(groups, posting, entries, [*map(own_line, work_lines)])
        paragraphs = [_letter_paragraph(p, entries) for p in groups]
        for paragraph, text in zip(
            paragraphs, one_name([p.text for p in paragraphs], entries, letter_extra), strict=True
        ):
            paragraph.text = text
        return _Letter(paragraphs, [p.text for p in left], removed, filled)

    asked_again = False

    async def written_again(first: _Letter, until: float) -> _Draft | None:
        """The model's second letter, when the first is worth one call more and there is the time
        and the tokens for it. Asked for once: when it fails, the first letter stays (#407)."""
        nonlocal asked_again
        if rewrite is None or asked_again or spent().total + REWRITE_TOKENS > token_budget:
            return None
        matters = [r for r in first.removed if r.reason not in _SAYS_NOTHING_LOST]
        faults = rewrite.faults(first.left, first.filled, len(matters))
        if points(faults) < WORTH_ASKING:
            return None
        if rewrite.seconds_left(until) < LEAST_SECONDS:
            return None
        asked_again = True
        asked = rewrite.messages(first.left, [(r.text, r.reason) for r in matters], faults)
        answer = await in_time(
            ask_json(
                meter,
                asked,
                LETTER_SCHEMA,
                ModelLetter,
                spent(),
                token_budget,
                UNREADABLE,
                error=TailorError,
                over_budget=OVER_BUDGET,
                too_large=RESUME_TOO_LARGE,
            ),
            until,
        )
        second = answer[0].cover_letter if answer else []
        return check_letter(second, "D") if any(p.text.strip() for p in second) else None

    async def in_time[T](call: Coroutine[Any, Any, T], until: float) -> T | None:
        """What the call gives, or None when it fails or isn't there in time."""
        seconds = rewrite.seconds_left(until) if rewrite else 0.0
        if seconds < LEAST_SECONDS:
            call.close()
            return None
        # A wait that leaves the call no time isn't worth starting
        token = longest_wait.set(seconds - LEAST_SECONDS / 2)
        try:
            async with asyncio.timeout(seconds):
                return await call
        except (TailorError, ProviderError, TimeoutError) as exc:
            logger.info("The letter was not written again (%s)", type(exc).__name__)
            return None
        finally:
            longest_wait.reset(token)

    def points_of(one: _Letter) -> int:
        assert rewrite is not None
        return points(rewrite.faults([p.text for p in one.paragraphs], one.filled))

    drafts = [check_letter(letter, "C")]
    # A letter that code cut too much is written again before the verifier's call, which then reads
    # both: a request and a wait less than asking it twice (#407)
    again = await written_again(put_together(drafts[0], trust=True), BEFORE_VERIFIER_SECONDS)
    drafts += [again] if again else []
    # With no room for both letters, the verifier reads the first
    least = _to_verify(drafts[:1], changes)[0] if again else []
    await verify(*_to_verify(drafts, changes), least)
    letters = [put_together(d) for d in drafts]
    if (
        again is None
        and (again := await written_again(letters[0], ALL_SECONDS))
        # What the verifier took out took a call more
        and await in_time(verify(*_to_verify([again], [])), ALL_SECONDS)
    ):
        letters.append(put_together(again))
    # The better of the two, whole. The first when neither is
    chosen = min(letters, key=points_of) if len(letters) > 1 else letters[0]
    removed = [*chosen.removed, *removed]

    kept_suggestions: list[Suggestion] = []
    for number, change in enumerate(changes, 1):
        if change.own and verb_only(f"S{number}", change.own):
            change = replace(change, text=change.own.correction.text, linked=change.own.linked)
        elif change.claim and not confirmed(f"S{number}", "suggestion", change.claim, removed):
            if change.kind != "skills":
                continue
            # The skills it adds go; the order and the names it dropped can stay
            change = change.without_added()
            if change is None:
                continue
        kept_suggestions.append(change.suggestion(f"S{len(kept_suggestions) + 1}"))

    kept_letter = chosen.paragraphs
    # With the line or header a new line goes after, so the page can check it is still there
    cited_ids = {i for p in kept_letter for i in p.sources} | {
        i for s in kept_suggestions for i in [*s.sources, s.after] if i
    }
    return Checked(
        letter=kept_letter,
        suggestions=kept_suggestions,
        removed=removed,
        sources=[
            SourceLine(id=s.id, kind=s.kind, text=as_written[s.id], lines=view.spans.get(s.id, []))
            for s in every
            if s.id in cited_ids
        ],
        usage=spent(),
        written_again=chosen is not letters[0],
    )


def says_again(sentence: str, told: Sequence[str]) -> bool:
    """Whether the letter already told this work, also in other words: "I reduced costs by 45%"
    after "I built the API and cut costs by 45%" (#393)."""
    return tells_again(sentence, told) or any(not left_out(sentence, t) for t in told)


def _units(
    text: str,
    posting: Posting | None,
    entries: Entries,
    sources: Sequence[str],
    removed: list[Removed],
) -> list[Unit]:
    """A paragraph's sentences, and the halves of those that speak of the job and of the candidate
    (#349). One that is no full sentence loses its notes, or goes (#393)."""
    found: list[Unit] = []
    names = [posting.title, posting.company, posting.location] if posting else []
    for sentence in split_sentences(text):
        whole = whole_sentence(sentence, sources, names)
        if whole.reason or whole.cut:
            removed.append(
                Removed(
                    part="cover_letter",
                    text=sentence if whole.reason else whole.cut,
                    reason=whole.reason or SHORTHAND,
                    by="code",
                )
            )
        if whole.reason:
            continue
        if posting is None:
            found += [Unit(part, "own") for part in split_sentences(whole.text)]
            continue
        # A part with no subject may be a sentence of its own by now (#405)
        for part in split_sentences(whole.text):
            units = letter_units(part, posting, names_work=bool(entries.named(part)))
            if len(units) == 1 and units[0].kind == "own" and broken(part, units[0].text):
                units = [Unit(part, "own")]
            found += units
    return found


def _not_for_a_letter(
    sentence: str, cited: Sequence[Source], posting: Posting | None, every: Sequence[Source]
) -> str:
    """Why a sentence about the candidate has no place in a letter (#349), "" when it has: a claim
    of fit, a feeling, a stock phrase, or something about the job the posting doesn't say."""
    if posting is None:
        return ""
    if found := flaw(sentence, [s.text for s in cited]):
        return FLAW_REASONS[found[0]].format(words=found[1])
    if not mentions_job(sentence, posting):
        taken = borrowed(sentence, posting, [s.text for s in every])
        return BORROWED.format(words=taken) if taken else ""
    unknown = unknown_words(sentence, posting, [s.text for s in every])
    # One word neither has is a rewording ("showed" for "presented")
    return NOT_IN_POSTING.format(words=" ".join(unknown[:6])) if len(unknown) > 1 else ""


def _in_its_place(
    sentence: str,
    entries: Entries,
    view: ResumeView,
    speaking_of: list[Entry],
    answers: Sequence[Source],
    extra: Sequence[str],
    *,
    leans: bool,
    of_job: Sequence[str] = (),
) -> tuple[str, list[Entry], str, bool]:
    """A letter sentence as it may stand after the ones before it (#318): the sentence, put right
    where code can, the roles or projects it speaks of, why it must go ("" when it may stay), and
    whether it needs a paragraph of its own.

    An ended role goes in the past, with its own dates. A role or project keeps only what its own
    lines say. And a sentence about one, right after another's, says which one it is about, or
    starts a paragraph when code can't say it. A school isn't where the candidate worked, nor
    where they did what another entry's lines tell. `of_job`: the parts about the company's work,
    which give no role or project anything (#409)."""
    before, apart = speaking_of, False
    for school in entries.schools_not_jobs(answers):
        name = entries.name_pattern(school)
        if name is None or not says_job_at(sentence, name, JOB_WORD):
            continue
        lines = "\n".join(s.text for s in view.sources)
        put = without_job_at(sentence, name, JOB_WORD, lines)
        if put is None:
            return sentence, before, NOT_AN_EMPLOYER.format(name=school.name), False
        sentence = put
    sentence = _not_at_school(sentence, entries, answers, extra)
    if not entries.named(sentence):
        sentence = _AT_A_CITY.sub(r"\1 in \2", sentence)
    about = entries.named(sentence)
    # The company applied to can share a project's name
    sentence = said_plainly(sentence, [e for e in about if e.name not in extra])
    named = bool(about)
    main = None if named or leans else entries.main(sentence)
    if not named and main is None:
        # "I also connected it to PostgreSQL" gives the work before it what another has (#413)
        told = goes_on(sentence, speaking_of, entries, answers, extra)
        if told.facts:
            return sentence, before, _moved_reason(speaking_of[0], told.facts, sentence), False
        if told.other is not None and not leans:
            about = [told.other]
            put = placed(sentence, told.other)
            apart = put is None
            sentence = put or sentence
    if main is not None:
        about, said = [main], sentence
        same = any(e in entries.same_employer(main) for e in speaking_of)
        if not same and main.kind != "education":
            # The first work of a letter too: after "the X role at Acme", "I moved..." reads as
            # work done at Acme (#349)
            put = placed(sentence, main)
            apart = put is None and bool(speaking_of)
            sentence = put or sentence
        else:
            put = None
        # The line it retells is one entry's, and so has to be the rest of it
        facts: list[Problem] = []
        if (same or put) and main.kind != "education" and tells_a_deed(said):
            facts = moved(said, [main], entries, answers, extra)
        if facts:
            return sentence, before, _moved_reason(main, facts, said), False
    # With one role at the employer still held, "at Initech since 2019" may be true
    roles = [e for e in about or entries.titled(sentence) if e.kind == "role"]
    if roles and all(e.id in view.ended for e in roles):
        past = _past_tense(sentence, roles, entries)
        if past is None:
            return sentence, before, SAYS_CURRENT.format(end=roles[0].end), False
        sentence = past
    # "I hold a BSc from State University and have used Kafka" places no work at the school
    if named and not all(
        e.kind == "education" and not _placed_at(sentence, e, entries) for e in about
    ):
        homes = [e for one in about for e in entries.same_employer(one)]
        # Left out, not allowed: "Fernway's AI-powered features and the AI-powered agent I built"
        # still says it of the agent
        told = sentence
        for part in of_job:
            told = told.replace(part, "", 1)
        borrowed = entries.elsewhere(told, homes, answers, extra)
        if borrowed:
            return sentence, before, _moved_reason(about[0], borrowed, sentence), False
    return sentence, about or speaking_of, "", apart


def _moved_reason(about: Entry, facts: Sequence[Problem], text: str) -> str:
    return ELSEWHERE.format(name=_called(about), facts=_facts(facts, text, ""))


def _lines_of(about: Sequence[Entry], entries: Entries) -> list[str]:
    """The lines of the roles, projects or schools a text is about."""
    return [s.text for one in about for e in entries.same_employer(one) for s in entries.sources(e)]


def _job_line_at(text: str, school: Entry, entries: Entries) -> bool:
    name = entries.name_pattern(school)
    return name is not None and (
        says_job_at(text, name, JOB_WORD) or titled_line(text, name, JOB_WORD)
    )


def _placed_at(sentence: str, entry: Entry, entries: Entries) -> bool:
    """Whether a sentence says something was done at a school."""
    name = entries.name_pattern(entry)
    return name is not None and bool(
        re.search(rf"\b(?:[Aa]t|[Ii]n|[Dd]uring)\s+(?:(?:the|my)\s+)?{name.pattern}", sentence)
    )


def _not_at_school(
    sentence: str, entries: Entries, answers: Sequence[Source], extra: Sequence[str]
) -> str:
    """ "At CodeForge Academy, I built RecipeBox" as "I built RecipeBox", when the resume lists
    RecipeBox as a project of its own and says nothing of the academy there."""
    named = entries.named(sentence)
    for school in (e for e in named if e.kind == "education"):
        name = entries.name_pattern(school)
        put = without_place(sentence, name) if name else sentence
        if name is None or put == sentence:
            continue
        others = [e for e in named if e.kind != "education"]
        if others:
            told = [
                *(s.text for e in others for s in entries.sources(e) if name.search(s.text)),
                *(
                    s.text
                    for e in others
                    for s in entries.sources(school)
                    if (other := entries.name_pattern(e)) and other.search(s.text)
                ),
            ]
            return sentence if told else put
        if entries.elsewhere(sentence, entries.same_employer(school), answers, extra):
            return put
    return sentence


def _past_tense(sentence: str, roles: Sequence[Entry], entries: Entries) -> str | None:
    """A sentence about roles that are over, in the past; None when code can't put it there."""
    for role in roles:
        past = in_past(sentence, role.start, role.end, entries.name_pattern(role) or _NOTHING)
        if past != sentence:
            return past
    work = " ".join(
        s.text for r in roles for s in entries.sources(r) if s.id not in (r.id, *r.header)
    )
    return present_as_past(sentence, work)


def out_of_place(
    letter: Sequence[str],
    view: ResumeView,
    answers: Sequence[Source],
    job: Sequence[str],
    location: str = "",
    posting: Posting | None = None,
) -> list[str]:
    """The sentences of a finished letter that say an ended role is current, or give one role or
    project what another did (#318): the evaluation's recount. `job`: its title and company."""
    view, answers = plain_view(view), plain_sources(answers)
    entries = Entries(view.entries, view.sources)
    speaking_of: list[Entry] = []
    found: list[str] = []
    extra = [*job, location]
    shown = named_skills("\n".join(s.text for s in (*view.sources, *answers)))
    # The sentence before is about the company: "It serves 30 schools" goes on about it
    after_job = False
    for paragraph in letter:
        for n, sentence in enumerate(split_sentences(paragraph)):
            about_job, after_job = after_job, False
            if names_only_the_job(sentence, job, extra):
                continue
            leans = leans_on_previous(sentence)
            if about_job and (leans or sentence.startswith("The ")):
                speaking_of = []
            after_job = (
                posting is not None
                and mentions_job(sentence, posting)
                and not speaks_for_candidate(sentence)
            )
            of_job = job_words(sentence, posting, shown) if posting else []
            left, moves = without_moved(sentence, entries, answers, extra, of_job)
            if moves:
                found.append(sentence)
                speaking_of = entries.named(left) or speaking_of
                continue
            put, speaking_of, wrong, apart = _in_its_place(
                sentence,
                entries,
                view,
                speaking_of,
                answers,
                extra,
                leans=leans,
                of_job=of_job,
            )
            if apart and is_placed(sentence, speaking_of[0]):
                # "In a project, I built...": code's own words for one with no name (#336), which
                # `named` can't find. What it tells must still be that project's
                apart = bool(entries.elsewhere(sentence, speaking_of, answers, extra))
            if wrong or put != sentence or (apart and n > 0):
                found.append(sentence)
    return found


_NOTHING = re.compile(r"(?!)")
# "I am a Junior Software Engineer at Tampa, FL": a city read off the headline as an employer
_AT_A_CITY = re.compile(
    r"\b(I am an? [^,;:.]+?) at ([A-Z][\w.'’-]+(?: [A-Z][\w.'’-]+){0,2}, [A-Z]{2})\b"
)


def _called(entry: Entry) -> str:
    """How a reason names a role or project."""
    if entry.kind == "role" and entry.name:
        return f"your work at {entry.name}"
    return entry.name or entry.title or "this one"


def _paragraphs(letter: Sequence[ModelParagraph]) -> list[ModelParagraph]:
    """The letter's paragraphs, while what comes past `MAX_PARAGRAPHS` fits in one paragraph's
    characters. A model that gives each sentence its own paragraph (#282) loses nothing:
    `_regrouped` puts them together. The letter's word cap still applies."""
    kept = list(letter[:MAX_PARAGRAPHS])
    room = MAX_ITEM_CHARS * 4
    for paragraph in letter[MAX_PARAGRAPHS:]:
        room -= len(" ".join(paragraph.text.split())) + 1
        if room < 0:
            break
        kept.append(paragraph)
    return kept


def _subject(sentence: str, linked: Sequence[Source], entries: Entries) -> Entry | None:
    """What a letter sentence is about: the entry it names, or the one its lines are under."""
    named = entries.named(sentence)
    if named:
        return named[0]
    return next((e for s in linked if (e := entries.of(s.id)) is not None), None)


def _regrouped(sentences: Sequence[_Sentence], *, in_paragraphs: bool) -> list[list[_Sentence]]:
    """The kept sentences by paragraph: the model's own, or when it gave most sentences one of
    their own, one for the opening, for each role or project, and for the close (#318)."""
    groups: list[list[_Sentence]] = []
    if in_paragraphs:
        for sentence in sentences:
            here = groups and groups[-1][0].paragraph == sentence.paragraph
            if here and (not sentence.apart or sentence.joins(groups[-1][-1])):
                groups[-1].append(sentence)
            else:
                groups.append([sentence])
        return groups

    def part(sentence: _Sentence, last: str) -> str:
        about = sentence.about
        if about is not None and about.kind != "education":
            return f"work {about.name or about.id}"
        if last in ("", "opening"):
            return "opening"
        if about is None and not sentence.linked:
            return "close"
        # An answer, or a line under no role, goes on with what is being told
        return "after" if about is not None else last

    last = ""
    for n, sentence in enumerate(sentences):
        # What the job needs belongs with the work that answers it
        speaks = next((s for s in sentences[n:] if not s.job), sentence)
        now = part(speaks, last)
        if groups and (now == last or sentence.before is not None):
            groups[-1].append(sentence)
        else:
            groups.append([sentence])
            last = now
    while len(groups) > MAX_PARAGRAPHS:
        # The two shortest neighbours, never the opening or the close
        sizes = [sum(len(s.text) for s in g) for g in groups]
        n = min(range(1, len(groups) - 2), key=lambda i: sizes[i] + sizes[i + 1])
        groups[n : n + 2] = [[*groups[n], *groups[n + 1]]]
    return groups


# "Before that, I..." says when by what it follows
_AFTER_ANOTHER = re.compile(
    r"^(?:before|after|then|later|previously|earlier|next|since|prior|subsequently|following"
    r"|meanwhile|afterwards?|in addition|additionally|besides|another|finally|lastly)\b",
    re.I,
)


def _is_work(sentence: _Sentence) -> bool:
    """It tells what the candidate did, at a job, in a project or in an answer."""
    if sentence.claims_nothing or closes(sentence.text):
        return False
    return sentence.about.kind != "education" if sentence.about else bool(sentence.linked)


_DEGREE = re.compile(r"\b(?:degree|bachelor|master|bsc?|msc?|graduat\w*|studi\w*|student)", re.I)


def _answered(sentences: Sequence[_Sentence]) -> tuple[list[_Sentence], list[_Sentence]]:
    """The sentences without those about the job that nothing about the candidate follows any more
    (#349), and those. What the job needs says something only next to the work that shows it."""
    kept: list[_Sentence] = []
    gone: list[_Sentence] = []
    for n, sentence in enumerate(sentences):
        after = next((s for s in sentences[n + 1 :] if not s.job), None)
        joined = n > 0 and sentence.joins(sentences[n - 1])
        # ", which builds payment software", said of the company in the opening
        answered = after is not None and not closes(after.text)
        if after is not None and after.about is not None and after.about.kind == "education":
            # A degree answers only a posting that asks for one
            answered = _DEGREE.search(sentence.text) is not None
        alone = sentence.job and not joined and not answered
        half_gone = (
            sentence.unit is not None
            and sentence.unit.leads_in
            and (after is None or after.follows != sentence.number)
        )
        (gone if alone or half_gone else kept).append(sentence)
    return kept, gone


# A resume line that opens with what was done, as a letter can say it after "I"
_DONE = re.compile(
    r"^(?:[A-Z][a-z]+ed|Built|Rebuilt|Wrote|Rewrote|Cut|Ran|Led|Made|Set|Taught|Won|Took|Grew|Kept"
    r"|Found|Gave|Held|Drew|Brought|Split|Put)\b"
)
_MAX_OWN_LINE_WORDS = 40


def _line_as_sentence(line: str, entry: Entry) -> str | None:
    """ "Built Django APIs" under a job at Hooli as "At Hooli, I built Django APIs."; None for a
    line that doesn't open with what was done."""
    line = without_bullet(line).strip()
    if not _DONE.match(line) or re.search(r"\[(?:link|email|phone)\]", line):
        return None
    if not starts_with_work(line):
        return None
    # "...; token login, 18 tests, CI" is no part of a sentence (#393)
    whole = whole_sentence(f"I {split_sentences(line)[0]}")
    if whole.reason:
        return None
    first = whole.text.removeprefix("I ").rstrip(".; ")
    if len(first.split()) > _MAX_OWN_LINE_WORDS:
        return None
    return placed(f"I {first[0].lower()}{first[1:]}.", entry)


def _whole_letter(
    groups: list[list[_Sentence]],
    posting: Posting,
    entries: Entries,
    lines: Sequence[_Sentence | None],
) -> tuple[list[list[_Sentence]], int]:
    """The last resort for a letter without an opening, a body or a close (#349, #407): code's own,
    from the job's name and the resume's own lines, so there is nothing to verify. And how many
    sentences that took."""
    ending = groups[-1] if groups else []
    close = [s for s in ending if closes(s.text)]
    body = [g for g in [*groups[:-1], [s for s in ending if not closes(s.text)]] if g]
    filled = 0
    if not any(s.names_job for g in body for s in g):
        body = [[_Sentence(-1, opening(posting), [], names_job=True)], *body]
        filled += 1
    if not any(_is_work(s) for g in body for s in g):
        work = [s for s in lines if s is not None][:MOST_LINES]
        body[1:1] = [work] if work else []
        filled += len(work)
    # The strongest work comes straight after the opening, not in a paragraph of its own
    if len(body) > 1 and all(s.names_job for s in body[0]) and any(_is_work(s) for s in body[1]):
        body[:2] = [[*body[0], *body[1]]]
    # What the job needs stands with the work that answers it, not in a paragraph of its own
    for n in range(len(body) - 2, 0, -1):
        if all(s.job for s in body[n]):
            body[n : n + 2] = [[*body[n], *body[n + 1]]]

    if not any(calls_to_action(s.text) for s in close):
        about = next((s.about for g in body for s in g if _is_work(s) and s.about), None)
        name = about.name if about else ""
        where = f"on {name}" if about and about.is_project else f"at {name}"
        close.insert(0, _Sentence(-1, closing(posting, where if name else ""), []))
        filled += 1
        if not any(s.text.lower().startswith("thank") for s in close):
            close.append(_Sentence(-1, THANKS, []))
    while len(body) >= MAX_PARAGRAPHS:
        body[-2:] = [[*body[-2], *body[-1]]]
    return [*body, close], filled


def _closest_first(
    groups: list[list[_Sentence]], entries: Entries, closest: Sequence[str]
) -> list[list[_Sentence]]:
    """The letter's paragraphs, with the work closest to the job first again when the checks
    removed the whole paragraph it led with (#330): what is left of a letter to an AI company
    opened with a job in a shop. As they were when nothing before the first of them is gone, or
    when a paragraph doesn't say on its own whose work it tells."""

    def rank(group: Sequence[_Sentence]) -> int:
        homes = [e.id for s in group if s.about for e in entries.same_employer(s.about)]
        return min((closest.index(i) for i in homes if i in closest), default=len(closest))

    def is_work(group: Sequence[_Sentence]) -> bool:
        return any(s.about and s.about.kind != "education" for s in group)

    # The first paragraph the model wrote is the opening, with the candidate's role or degree
    work = [n for n, g in enumerate(groups) if g[0].paragraph > 0 and is_work(g)]
    if len(work) < 2:
        return groups
    first = groups[work[0]]
    kept = {s.paragraph for g in groups for s in g}
    if all(n in kept for n in range(first[0].paragraph)):
        return groups
    best = min(work, key=lambda n: rank(groups[n]))
    if rank(groups[best]) >= rank(first):
        return groups
    for n in work:
        # What the job needs may come first (#349): it moves with the work it introduces
        told = next(s for s in groups[n] if not s.job)
        named = entries.named(told.text)
        if told.before is not None or _AFTER_ANOTHER.match(told.text):
            return groups
        if told.about is None or not any(e in entries.same_employer(told.about) for e in named):
            return groups
    if any(g[0].before is not None for g in groups):
        return groups
    lead = groups[best]
    # "In my TripDeck project, I also built..." follows nothing now
    lead = [replace(lead[0], text=re.sub(r"\bI also\b", "I", lead[0].text, count=1)), *lead[1:]]
    rest = [g for n, g in enumerate(groups) if n != best]
    return [*rest[: work[0]], lead, *rest[work[0] :]]


def _letter_paragraph(sentences: Sequence[_Sentence], entries: Entries) -> LetterParagraph:
    """A paragraph as the letter shows it. A place is said once: "At Hooli, I..." right after
    another sentence about Hooli is "I..."."""
    texts: list[str] = []
    sources: list[str] = []
    posting: list[str] = []
    before: Entry | None = None
    last: _Sentence | None = None
    for sentence in sentences:
        about, text = sentence.about, sentence.text
        if about is not None and before is not None and about.id == before.id:
            name = entries.name_pattern(about)
            text = without_place(text, name) if name else text
        if last is not None and sentence.unit is not None and sentence.joins(last):
            texts[-1] = sentence.unit.joined_to(texts[-1], text)
        else:
            texts.append(text)
        # "I am applying for..." shows nothing of the lines the model cited beside it
        if not sentence.claims_nothing:
            sources += [s.id for s in sentence.linked if s.id not in sources]
        posting += [line for line in sentence.posting if line not in posting]
        before, last = about, sentence
    # After a semicolon stands a clause by now (sentences.py): in a letter, a sentence (#407)
    text = _SEMICOLON.sub(lambda m: f". {m['next'].upper()}", " ".join(texts))
    return LetterParagraph(text=text, sources=sources, posting=posting)


_SEMICOLON = re.compile(r";\s+(?P<next>\w)(?![^()]*\))")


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
        related = _above(source.id, parents)
        # A header of the file's lines brings none: `relink` finds the line a fact is on
        if not source.id.startswith("L"):
            related += [line for line in parents if source.id in _above(line, parents)]
        for one in [source, *(by_id.get(i.casefold()) for i in related if i)]:
            if one is not None and one not in found:
                found.append(one)
    return direct, found


def _above(source_id: str, parents: dict[str, str]) -> list[str]:
    """What a line is under: its role, or its project and that project's section."""
    found: list[str] = []
    while (source_id := parents.get(source_id, "")) and source_id not in found:
        found.append(source_id)
    return found


def _with_headers(
    linked: Sequence[Source], by_id: dict[str, Source], parents: dict[str, str]
) -> list[Source]:
    """The sources with the role or project each line is under, also of a line the model didn't
    cite: the verifier reads where its work was done, and whether that role is over (#318)."""
    found = list(linked)
    for source in linked:
        for header in _above(source.id, parents)[:1]:
            one = by_id.get(header.casefold())
            if one is not None and one not in found:
                found.append(one)
    return found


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


def _letter_item(item_id: str, number: int, sentences: Sequence[_Sentence]) -> _Item:
    """The verifier's item for a letter sentence. One that leans on the sentence before comes
    with it, and with its sources: "It cut load time by 30%" is checked as what "it" is."""
    sentence = sentences[number]
    if sentence.before is None:
        return _Item(item_id, sentence.text, sentence.linked)
    before = sentences[sentence.before]
    sources = [*sentence.linked, *(s for s in before.linked if s not in sentence.linked)]
    return _Item(item_id, sentence.text, sources, before.text)


def _source_line(source: Source, sources: Sequence[Source], view: ResumeView) -> str:
    """A source as the verifier reads it. A line under a role names that role ("b2 (under r1)")
    when the role is among the item's sources: with two roles there, the verifier can tell
    where each line's work was done. A role that is over says so."""
    parent = view.parents.get(source.id)
    mark = ENDED if source.id in view.ended else ""
    if parent and any(s.id == parent for s in sources):
        return f"- {source.id} (under {parent}): {source.text}{mark}"
    return f"- {source.id}: {source.text}{mark}"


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
    # "Go services" names Go, "services that Go far" doesn't
    return f"a clear mention of the skill {label!r}"


def _reason(problems: Sequence[Problem], text: str, sources: Sequence[Source]) -> str:
    facts = _facts(problems, text, "\n".join(s.text for s in sources))
    if all(p.kind in ("overstated", "credit") for p in problems):
        return f"Says more than your resume or answers: {facts}."
    return f"Not in your resume or answers: {facts}."


def _generate_request(
    job: JobDetail,
    posting: str,
    view: ResumeView,
    answers: Sequence[Source],
    background: Sequence[str],
    today: date,
) -> str:
    parts = [
        today_line(today),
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
    parts += ["The posting:", posting, ""]
    closest = closest_entries(job, view)
    if closest:
        parts += [
            "The candidate's work closest to this posting, by the words they share, closest first: "
            + ", ".join(closest)
            + ".",
            "",
        ]
    late = late_lines(matching_lines(job, view), view, Goal(frozenset(job.technologies)))
    parts += [late, ""] if late else []
    parts += ["Answer with the JSON object only."]
    return "\n".join(parts)


def letter_work(job: JobDetail, view: ResumeView) -> list[Entry]:
    """The jobs and projects a letter should tell of: those of the lines closest to the posting."""
    entries = Entries(view.entries, view.sources)
    found = dict.fromkeys(e.id for i in work_lines(job, view) if (e := entries.of(i)))
    return [e for i in [*found][:MAX_LETTER_WORK] for e in view.entries if e.id == i]


def letter_lines(job: JobDetail, view: ResumeView) -> list[str]:
    """The resume's lines a second letter is written from (#407): those closest to the posting, of
    up to three jobs and projects, with what each is under and the candidate's education. Fewer
    lines than the first letter had: the model picks less, and mixes up less."""
    wanted = {i for e in view.entries if e.kind == "education" for i in e.ids}
    closest = work_lines(job, view)
    for entry in letter_work(job, view):
        lines = [line for line in closest if line in entry.ids][:MAX_LETTER_LINES]
        wanted |= {entry.id, *entry.header, *lines, *_above(lines[0], view.parents)}
    return [
        "The candidate's lines to write from, those closest to the job (each under its job, project"
        " or school):",
        RESUME_START,
        *(row for row in view.listing if row.strip().partition(":")[0] in wanted),
        RESUME_END,
    ]


def late_lines(ids: Sequence[str], view: ResumeView, goal: Goal) -> str:
    """What the model is told of the lines another order of words could make better, so it leaves
    the others alone (#393); "" when there are none."""
    texts = {s.id: s.text for s in view.sources}
    late = [i for i in ids if i in texts and could_gain(texts[i], goal)]
    if not late:
        return ""
    return (
        f"The only lines where another order of words may help, since what they show comes late in "
        f"them: {', '.join(late)}. Reword one only when the result is clearly better, with all it "
        "says kept."
    )


def today_line(today: date) -> str:
    return (
        f"Today is {today.day} {today:%B %Y}. A role marked{ENDED} is over: the candidate no "
        "longer has it."
    )


# Words every posting has
_POSTING_WORDS = frozenset(
    """
    ability about and are build building built code company developer development engineer
    engineering experience help including join knowledge like looking new our plus product products
    role skills software strong systems team teams the tools using we well what who will with work
    working years you your
    """.split()  # noqa: SIM905
)
MAX_CLOSEST = 4
MAX_MATCHING = 6
# What a second letter is written from: so many jobs and projects, and lines of each
MAX_LETTER_WORK = 3
MAX_LETTER_LINES = 3


def closest_entries(job: JobDetail, view: ResumeView) -> list[str]:
    """The ids of the roles and projects that share the most with the posting: a technology it
    lists counts for three words. Said to the model, which otherwise starts from the latest role
    and may leave out the projects a new graduate's letter needs (#318)."""
    return _most_shared(
        job,
        [
            (entry.id, " ".join(s.text for s in view.sources if s.id in entry.ids))
            for entry in view.entries
            if entry.is_project or entry.kind == "role"
        ],
    )[:MAX_CLOSEST]


def matching_lines(job: JobDetail, view: ResumeView) -> list[str]:
    """The ids of the bullets that show most of what the posting asks for, in the resume's order.
    Said to the model, which gave a matching resume no change at all (#318)."""
    order = [s.id for s in view.sources]
    return sorted(best_lines(job, view), key=order.index)


def best_lines(job: JobDetail, view: ResumeView) -> list[str]:
    """`matching_lines`, the closest to the posting first."""
    return work_lines(job, view, least=3)[:MAX_MATCHING]


def work_lines(job: JobDetail, view: ResumeView, *, least: int = 0) -> list[str]:
    """The ids of the bullets under a job or a project, the closest to the posting first and then
    in the resume's order. A letter that lost its body is given one from these (#349), also when
    nothing in the resume is close to the job."""
    work = {i for e in view.entries if e.is_project or e.kind == "role" for i in e.ids}
    lines = [(s.id, s.text) for s in view.sources if s.id in work and s.id in view.replaceable]
    return _most_shared(job, lines, least)


def _most_shared(job: JobDetail, texts: Sequence[tuple[str, str]], least: int = 3) -> list[str]:
    """The ids of the texts that share something with the posting, those that share most first."""
    wanted = content_words(f"{job.title} {job.description}") - _POSTING_WORDS
    technologies = set(job.technologies)
    scored = [
        (3 * len(technologies & set(named_skills(text))) + len(wanted & content_words(text)), i)
        for i, text in texts
    ]
    scored.sort(key=lambda pair: -pair[0])
    return [source_id for score, source_id in scored if score >= least]


def _verify_request(intro: Sequence[str], items: Sequence[_Item], view: ResumeView) -> str:
    parts = [*intro, "", "Check each item against its own sources."]
    for item in items:
        parts += ["", f"Item {item.id}: {item.text}"]
        if item.before:
            parts.append(f"Sentence before it (context only, not a source): {item.before}")
        parts.append("Sources:")
        # A sentence that only names the role or thanks the reader cites nothing, and needs nothing
        parts += [_source_line(s, item.sources, view) for s in item.sources] or [
            "- none (fine for a sentence with no claim about the candidate)"
        ]
    parts += ["", "Answer with the JSON object only, one entry for each item."]
    return "\n".join(parts)
