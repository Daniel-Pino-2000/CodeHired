"""A school told as an employer (#318).

"I am a Junior Software Developer at CodeForge Academy, where I have worked since 2025", of a
resume that lists the academy under Education: the title, the school and the year are all in it, so
no fact check saw it, and a small verifier agreed. Only wording that says so plainly counts: "I
built a recipe app at CodeForge Academy" and "I worked on compilers at State University" are true
of a student.
"""

import re

from codehired_agent.periods import DATE, RANGE

# A word for a job, for a sentence's title and for a line's
_STUDIES = r"(?:student|graduate|member|fellow|volunteer|alum\w*|apprentice|trainee)"
_SOFTLY = r"(?:(?:currently|presently|now|also|still|previously|first)\s+)*"
_LEVEL = r"(?:\s+(?:I{1,3}|IV|V|\d))?(?:\s*\([^)]*\))?"
_THERE = r"\s+(?:at|for)\s+(?:the\s+)?"
_VERB = (
    r"(?:work(?:ed)?|serve[ds]?|(?:am|was|been)\s+(?:working|employed|serving)|intern(?:ed)?"
    r"|(?:am|was|been)\s+interning)"
)
_WHERE = rf",?\s+where\s+I(?:\s+have|['’]ve)?\s+{_SOFTLY}{_VERB}\b"
# "where I worked on a compiler", "where I worked with two classmates": what a student does too
_ON_SOMETHING = r"(?!\s+(?:on|with|through|toward\w*|to|hard|closely|in\s+teams?)\b)"


def says_job_at(text: str, school: re.Pattern[str], job_word: re.Pattern[str]) -> bool:
    """Whether a sentence says the candidate has or had a job at the school."""
    name = school.pattern
    if re.search(rf"{name}{_WHERE}{_ON_SOMETHING}", text):
        return True
    if re.search(
        rf"\bI(?:\s+have|['’]ve)?\s+{_SOFTLY}{_VERB}(?:\s+as\s+(?!part\b)[^,;:.]*?)?{_THERE}{name}",
        text,
    ):
        return True
    if re.search(rf"\b[Mm]y\s+(?:\w+\s+)?(?:job|role|position|employment){_THERE}{name}", text):
        return True
    return any(_is_job(m["title"], job_word) for m in _titles_at(text, name))


def _titles_at(text: str, name: str) -> list[re.Match[str]]:
    return list(
        re.finditer(
            rf"(?P<opening>\bI(?:\s+am|['’]m|\s+was|(?:\s+have|['’]ve)\s+been)|\b[Aa]s)"
            rf"\s+{_SOFTLY}(?:an?|the)\s+(?P<title>[^,;:.]*?)(?P<place>{_THERE}{name})",
            text,
        )
    )


def _is_job(title: str, job_word: re.Pattern[str]) -> bool:
    """Whether a title ends with a word for a job. "software engineer trained" doesn't."""
    title = re.sub(rf"{_LEVEL}$", "", title.strip())
    last = title.split()[-1] if title.split() else ""
    return bool(job_word.fullmatch(last)) and not re.fullmatch(_STUDIES, last, re.I)


def without_job_at(
    text: str, school: re.Pattern[str], job_word: re.Pattern[str], lines: str
) -> str | None:
    """The sentence without the school, when it gives a title the resume's `lines` have: "I am a
    Junior Software Developer at CodeForge Academy, where I have worked since 2025" is true as "I
    am a Junior Software Developer". None when code can't put it right."""
    for match in _titles_at(text, school.pattern):
        title = " ".join(match["title"].split())
        # "I was a Developer there", "I worked as a Developer there": no job is left to tell
        if not re.fullmatch(r"I(?:\s+am|['’]m)|As", match["opening"]):
            return None
        if not _is_job(title, job_word) or title.casefold() not in lines.casefold():
            return None
        rest = text[match.end() :]
        rest = re.sub(rf"^{_WHERE}[^,;:.]*", "", rest)
        rest = re.sub(
            rf"^,?\s+(?:since\s+{DATE}|(?:from\s+)?{RANGE.pattern})", "", rest, flags=re.I
        )
        put = text[: match.start("place")] + rest
        return None if says_job_at(put, school, job_word) else put
    return None


def has_job_at(line: str, school: re.Pattern[str], job_word: re.Pattern[str]) -> bool:
    """Whether a line of the resume names the school and a job: "Teaching Assistant, State
    University". The candidate may have worked there, so nothing is said to be wrong."""
    return school.search(line) is not None and any(
        not re.fullmatch(_STUDIES, m[0], re.I) for m in job_word.finditer(line)
    )


def titled_line(text: str, school: re.Pattern[str], job_word: re.Pattern[str]) -> bool:
    """Whether a resume line gives a job at the school: "Software Developer, CodeForge Academy"."""
    match = re.search(
        rf"^(?P<title>[^,;:.|]*?)(?:\s+at\s+|\s*[,|]\s*|\s+[-–—]\s+){school.pattern}"
        rf"(?!\s+(?:{_STUDIES}|bootcamp|project|coursework|hackathon)\b)",
        text,
    )
    return match is not None and _is_job(match["title"], job_word)
