"""Prompts, versioned like the tool texts: bump the version on any change to system.md, so every
trajectory record says which prompt it ran with."""

from importlib.resources import files

SYSTEM_PROMPT_VERSION = "2"


def system_prompt() -> str:
    return files(__package__).joinpath("system.md").read_text(encoding="utf-8").strip()


# The fit check's extraction prompt (fit_check.md), versioned the same way: it is part of the stored
# requirements' key (#151), so a new prompt never serves what the old one read
FIT_CHECK_PROMPT_VERSION = "3"


def fit_check_prompt() -> str:
    return files(__package__).joinpath("fit_check.md").read_text(encoding="utf-8").strip()


# Tailoring (#135): the generation prompt and the verifier's, versioned together. Evaluation reports
# name the version they ran with
TAILOR_PROMPT_VERSION = "2"


def tailor_prompt() -> str:
    return files(__package__).joinpath("tailor.md").read_text(encoding="utf-8").strip()


def tailor_verify_prompt() -> str:
    return files(__package__).joinpath("tailor_verify.md").read_text(encoding="utf-8").strip()


# Resume parsing (#135): the reading of an uploaded resume into roles, bullets and sections
RESUME_PARSE_PROMPT_VERSION = "1"


def resume_parse_prompt() -> str:
    return files(__package__).joinpath("resume_parse.md").read_text(encoding="utf-8").strip()
