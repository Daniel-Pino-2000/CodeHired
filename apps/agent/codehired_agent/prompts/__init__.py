"""Prompts, versioned like the tool texts: bump the version on any change to system.md, so every
trajectory record says which prompt it ran with."""

from importlib.resources import files

SYSTEM_PROMPT_VERSION = "1"


def system_prompt() -> str:
    return files(__package__).joinpath("system.md").read_text(encoding="utf-8").strip()
