"""Tailor my application (#135), first version: gap questions, a cover letter and suggested resume
changes for one job, under a hard rule: nothing the user's resume or answers don't say.

A fixed workflow, not the chat loop, each step with typed input and output:

1. Gap questions (`gap_questions`), by code, from the fit check (#132): the job's technologies the
   resume never names, and the required skills the fit check found the candidate lacks. The user's
   answers are stored by the API as facts (GET /me/resume/facts); a skipped question stays a gap.
2. Generate (`tailor`): one model call reads the resume's lines (L1, L2..., contact details taken
   out), the answers (A1, A2...) and the posting, and writes the cover letter's paragraphs and up
   to six suggested resume lines, each citing the lines it comes from.
3. Code checks (claims.py), per cover-letter sentence and per suggestion: every number, month,
   skill, name and link must be in a cited source (or, once linked again, in another one).
4. Verify: a second model call sees each remaining item with its sources only (never the posting,
   so the posting can't talk to it) and says whether the sources support it. An item it doesn't
   confirm is removed. If its answer can't be read, nothing is returned: the check fails closed.

Everything removed comes back in `removed`, with the reason, so the user sees it. The templates
around the text (greeting, closing) are code's. Nothing is stored: the user keeps what they want.

Privacy: the resume is personal data. Contact details never reach the model, and nothing here
logs any of its text or the answers.
"""

import hashlib
import re
from collections.abc import Callable, Sequence
from datetime import UTC, datetime
from typing import Literal

from pydantic import BaseModel, Field, ValidationError

from codehired_agent.claims import (
    SOURCE_IDS,
    Problem,
    Source,
    answer_sources,
    relink,
    resume_sources,
    split_sentences,
)
from codehired_agent.fitcheck import FitCheck
from codehired_agent.models import JobDetail, ResumeFact
from codehired_agent.prompts import TAILOR_PROMPT_VERSION, tailor_prompt, tailor_verify_prompt
from codehired_agent.providers.base import ChatProvider, JsonSchema, Message, Usage
from codehired_agent.tools.job import format_job
from codehired_agent.tools.technologies import tag_technologies, technology_label

MAX_QUESTIONS = 8
MAX_PARAGRAPHS = 5
MAX_SUGGESTIONS = 6
# About one page with the greeting and the closing
MAX_LETTER_WORDS = 400
MAX_ITEM_CHARS = 600

GREETING = "Dear Hiring Manager,"
CLOSING = "Sincerely,"

# A suggestion that says what to change instead of giving the new line ("Rephrased to mention
# Spring Boot", "Added Kafka to skills list"): the model was asked for the line itself
_EDIT_NOTE = re.compile(
    r"^(?:rephrased|reworded|reordered|renamed|rewrote the|merged the|moved the)\b"
    r"|\bskills? (?:list|section)\b"
    r"|\bto (?:explicitly |better )?(?:emphasi[sz]e|mention|highlight)\b",
    re.I,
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


# --- What the model answers with ---------------------------------------------------------------


class ModelParagraph(BaseModel):
    text: str
    sources: list[str] = Field(default_factory=lambda: [])


class ModelSuggestion(BaseModel):
    sources: list[str] = Field(default_factory=lambda: [])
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
    # The resume lines it changes (and answers it uses)
    sources: list[str]
    text: str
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
    answers_used: int
    model: str
    prompt_version: str
    input_tokens: int
    output_tokens: int
    generated_at: str


# --- 2 to 4: generate, check, verify -----------------------------------------------------------


async def tailor(
    provider: ChatProvider,
    job: JobDetail,
    resume_text: str,
    facts: Sequence[ResumeFact] = (),
    *,
    token_budget: int,
    now: Callable[[], datetime] = lambda: datetime.now(UTC),
) -> Tailoring:
    """Raises `TailorError`, or the provider's `ProviderError`."""
    lines = resume_sources(resume_text)
    if not lines:
        raise TailorError("Your resume has no text to work from. Upload it again as a PDF or DOCX.")
    answers = answer_sources((fact_label(f), f.answer) for f in facts)
    every = [*lines, *answers]
    by_id = {s.id: s for s in every}

    usage = Usage()
    generated, usage = await ask_json(
        provider,
        [
            Message(role="system", content=tailor_prompt()),
            Message(role="user", content=_generate_request(job, lines, answers)),
        ],
        TAILOR_SCHEMA,
        ModelTailoring,
        usage,
        token_budget,
    )

    removed: list[Removed] = []
    letter_extra = [job.company, job.title, job.location]
    # (paragraph index, sentence, sources) and (suggestion, sources), after the code checks
    sentences: list[tuple[int, str, list[Source]]] = []
    for index, paragraph in enumerate(generated.cover_letter[:MAX_PARAGRAPHS]):
        cited = _cited(paragraph.sources, by_id)
        # Source ids belong in `sources`, not in the letter's text
        text = SOURCE_IDS.sub("", paragraph.text[: MAX_ITEM_CHARS * 4])
        for sentence in split_sentences(text):
            linked, problems = relink(sentence, cited, every, letter_extra)
            if problems:
                removed.append(
                    Removed(part="cover_letter", text=sentence, reason=_reason(problems), by="code")
                )
            else:
                sentences.append((index, sentence, linked))

    suggestions: list[tuple[ModelSuggestion, list[Source]]] = []
    for suggestion in generated.suggestions[:MAX_SUGGESTIONS]:
        text = " ".join(SOURCE_IDS.sub("", suggestion.text).split())[:MAX_ITEM_CHARS]
        cited = _cited(suggestion.sources, by_id)
        if not text:
            continue
        if not cited:
            removed.append(
                Removed(
                    part="suggestion",
                    text=text,
                    reason="It cites no line of your resume.",
                    by="code",
                )
            )
            continue
        if any(text.casefold() == s.text.casefold().lstrip("-•* ") for s in cited):
            continue
        if _EDIT_NOTE.search(text):
            removed.append(
                Removed(
                    part="suggestion",
                    text=text,
                    reason="It describes a change instead of giving the new line.",
                    by="code",
                )
            )
            continue
        linked, problems = relink(text, cited, every)
        if problems:
            removed.append(
                Removed(part="suggestion", text=text, reason=_reason(problems), by="code")
            )
        else:
            suggestions.append((suggestion.model_copy(update={"text": text}), linked))

    items = [(f"C{i}", s, src) for i, (_, s, src) in enumerate(sentences, 1)]
    items += [(f"S{i}", s.text, src) for i, (s, src) in enumerate(suggestions, 1)]
    verdicts: dict[str, ModelItemCheck] = {}
    if items:
        verification, usage = await ask_json(
            provider,
            [
                Message(role="system", content=tailor_verify_prompt()),
                Message(role="user", content=_verify_request(job, items)),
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
    for number, (index, sentence, linked) in enumerate(sentences, 1):
        if not confirmed(f"C{number}", "cover_letter", sentence):
            continue
        words += len(sentence.split())
        if words > MAX_LETTER_WORDS:
            removed.append(
                Removed(
                    part="cover_letter",
                    text=sentence,
                    reason="Left out to keep the letter to one page.",
                    by="code",
                )
            )
            continue
        texts, ids = paragraphs.setdefault(index, ([], []))
        texts.append(sentence)
        ids.extend(s.id for s in linked if s.id not in ids)

    kept_suggestions: list[Suggestion] = []
    for number, (suggestion, linked) in enumerate(suggestions, 1):
        if confirmed(f"S{number}", "suggestion", suggestion.text):
            kept_suggestions.append(
                Suggestion(
                    id=f"S{len(kept_suggestions) + 1}",
                    sources=[s.id for s in linked],
                    text=suggestion.text,
                    why=" ".join(suggestion.why.split())[:300],
                )
            )

    letter = [
        LetterParagraph(text=" ".join(texts), sources=ids)
        for _, (texts, ids) in sorted(paragraphs.items())
    ]
    cited_ids = {i for p in letter for i in p.sources} | {
        i for s in kept_suggestions for i in s.sources
    }
    return Tailoring(
        job_id=job.id,
        greeting=GREETING,
        cover_letter=letter,
        closing=CLOSING,
        suggestions=kept_suggestions,
        removed=removed,
        sources=[SourceLine(id=s.id, kind=s.kind, text=s.text) for s in every if s.id in cited_ids],
        answers_used=len(answers),
        model=provider.model,
        prompt_version=TAILOR_PROMPT_VERSION,
        input_tokens=usage.input_tokens,
        output_tokens=usage.output_tokens,
        generated_at=now().isoformat(timespec="seconds"),
    )


def _cited(ids: Sequence[str], by_id: dict[str, Source]) -> list[Source]:
    found: list[Source] = []
    for raw in ids:
        source = by_id.get(raw.strip().upper())
        if source is not None and source not in found:
            found.append(source)
    return found


def _reason(problems: Sequence[Problem]) -> str:
    parts: list[str] = []
    for problem in problems[:4]:
        if problem.kind == "skill":
            parts.append(f"the skill {technology_label(problem.value) or problem.value!r}")
        else:
            parts.append(problem.describe())
    return "Not in your resume or answers: " + ", ".join(parts) + "."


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
                Message(role="assistant", content=response.text[:4000]),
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


def _generate_request(job: JobDetail, lines: Sequence[Source], answers: Sequence[Source]) -> str:
    parts = [
        "The candidate's resume, one line each (contact details removed):",
        RESUME_START,
        *(f"{s.id}: {s.text}" for s in lines),
        RESUME_END,
        "",
        "The candidate's own answers to questions about skills the resume doesn't show:",
        *((f"{s.id}: {s.text}" for s in answers) if answers else ["none"]),
        "",
        "The posting:",
        format_job(job),
        "",
        "Answer with the JSON object only.",
    ]
    return "\n".join(parts)


def _verify_request(job: JobDetail, items: Sequence[tuple[str, str, Sequence[Source]]]) -> str:
    # The role and the company only, never the description: naming them is not a claim about the
    # candidate, and the posting's text never reaches this step
    role = " ".join(f"{job.title} at {job.company}".split())[:200]
    parts = [
        f'The candidate is applying for this role: "{role}". Naming the role or the company, or'
        " saying the candidate wants it, is not a claim about the candidate.",
        "",
        "Check each item against its own sources.",
    ]
    for item_id, text, sources in items:
        parts += ["", f"Item {item_id}: {text}", "Sources:"]
        parts += [f"- {s.id}: {s.text}" for s in sources] or ["- none"]
    parts += ["", "Answer with the JSON object only, one entry for each item."]
    return "\n".join(parts)
