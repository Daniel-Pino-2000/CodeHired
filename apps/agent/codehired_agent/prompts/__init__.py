"""Prompts, versioned like the tool texts: bump the version on any change to system.md, so every
trajectory record says which prompt it ran with."""

from importlib.resources import files

SYSTEM_PROMPT_VERSION = "4"


def system_prompt() -> str:
    return files(__package__).joinpath("system.md").read_text(encoding="utf-8").strip()


# The fit check's extraction prompt (fit_check.md), versioned the same way: it is part of the stored
# requirements' key (#151), so a new prompt never serves what the old one read
FIT_CHECK_PROMPT_VERSION = "3"


def fit_check_prompt() -> str:
    return files(__package__).joinpath("fit_check.md").read_text(encoding="utf-8").strip()


# Tailoring (#135): the generation prompt, the verifier's and the letter rewrite's (#407), versioned
# together. Evaluation reports
# name the version they ran with
TAILOR_PROMPT_VERSION = "11"

# The ids the prompt's rules and example use: the structured resume's (#135) or the file's lines
_TAILOR_IDS = {
    True: {
        "$RESUME_IDS": "its lines, such as b12, and the role, education entry or section each is"
        " under, such as r1",
        "$ONE_ID": "b12",
        "$SUGGESTION_SOURCES": " Cite lines (b12), never a role, heading or the skills alone.",
        "$LETTER_IDS": '"b3", "b4", "r1"',
        "$SUGGESTION_IDS": '"b7"',
        "$ADD_AFTER": "the line it goes after (b7), or the role, education entry or section it goes"
        " last under (r1)",
        "$ADD_EXAMPLE": "r1",
        "$SKILLS_KIND": '\n- "skills": the skills list (k1) as it should read for this posting, at'
        " most one: the posting's skills first, every other one after them, and a new skill only"
        ' when a line or an answer shows it (cite them). `text`: "Skills: " and the whole list.',
    },
    False: {
        "$RESUME_IDS": "its lines, L1, L2...",
        "$ONE_ID": "L3",
        "$SUGGESTION_SOURCES": "",
        "$LETTER_IDS": '"L2", "L5"',
        "$SUGGESTION_IDS": '"L7"',
        "$ADD_AFTER": "the line it goes after (L7)",
        "$ADD_EXAMPLE": "L7",
        "$SKILLS_KIND": "\n- Never the skills list: change and add other lines only.",
    },
}


def tailor_prompt(structured: bool = False) -> str:
    """The tailoring instructions, for a structured resume (ids b12, r1) or the file's lines."""
    text = files(__package__).joinpath("tailor.md").read_text(encoding="utf-8").strip()
    for marker, value in _TAILOR_IDS[structured].items():
        text = text.replace(marker, value)
    return text


def letter_rewrite_prompt(structured: bool = False) -> str:
    """The instructions for writing a letter again that the checks cut (#407), with the same ids."""
    text = files(__package__).joinpath("letter_rewrite.md").read_text(encoding="utf-8").strip()
    for marker, value in _TAILOR_IDS[structured].items():
        text = text.replace(marker, value)
    return text


# Strengthen my resume for my target roles (#135): the generation prompt, versioned on its own. Its
# changes go through the same code checks and the same verifier (TAILOR_PROMPT_VERSION)
STRENGTHEN_PROMPT_VERSION = "7"

_STRENGTHEN_SKILLS = {
    True: '\n- "skills": the skills list (k1) as it should read for these jobs, at most one: what'
    " most of them ask for first, every other skill after it, and a new skill only when a line or"
    ' an answer shows it (cite them). `text`: "Skills: " and the whole list.',
    False: "\n- Never the skills list: change and add other lines only.",
}


def strengthen_prompt(structured: bool = False) -> str:
    """The instructions for strengthening a resume for target roles, with the same ids as
    tailoring's."""
    text = files(__package__).joinpath("strengthen.md").read_text(encoding="utf-8").strip()
    text = text.replace("$SKILLS_KIND", _STRENGTHEN_SKILLS[structured])
    for marker, value in _TAILOR_IDS[structured].items():
        text = text.replace(marker, value)
    return text


def tailor_verify_prompt() -> str:
    return files(__package__).joinpath("tailor_verify.md").read_text(encoding="utf-8").strip()


# Resume parsing (#135): the reading of an uploaded resume into roles, bullets and sections
RESUME_PARSE_PROMPT_VERSION = "1"


def resume_parse_prompt() -> str:
    return files(__package__).joinpath("resume_parse.md").read_text(encoding="utf-8").strip()
