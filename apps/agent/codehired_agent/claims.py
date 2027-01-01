"""The code half of the no-invention rule (#135): what a tailored line may say, checked without a
model.

A tailored line (a cover-letter sentence, a suggested resume line) cites its sources: lines of the
user's resume (`L3`) and their answers to the gap questions (`A1`). Code then checks the facts a
model is most likely to invent, against the text of those sources:

* numbers (`40%`, `3 years`, `2019`, `two`) and month names: every one must be in a source;
* skills: every technology the line names (the job tagger's dictionary), also inside a word made
  from one ("Dockerized"), must be in a source;
* names: a capitalised word in mid-sentence (an employer, a school, a title, a certification)
  must be in a source, or be the job's company, title or location (a cover letter names them);
* links and email addresses: never, since sources have theirs taken out.

Before anything is checked, a line that fails is linked again: a resume line that holds every
missing fact is added to its sources (the model cited the wrong line, the fact is still the
user's). Only what no source holds is unsupported.

Then, on a line whose facts all hold, the meaning code can read (`overstatements`): a word that
claims a stronger role, skill or credit than any cited source ("led" from "helped", "architected"
from "used", "expert" from "familiar with"), and a team's result written as the candidate's own
(the line drops the "helped" or "member of the team" of the source it rewrites).

The model's verifier (tailor.py) then judges the rest of the meaning: "made the API highly
available" from "added a cache".
"""

import re
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from typing import Annotated, Literal

from pydantic import AfterValidator

from codehired_agent.tools.technologies import tag_technologies, without_technologies

SourceKind = Literal["resume", "answer"]

# Contact details are taken out of the resume before any model reads it: no step needs them
_EMAIL = re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+")
_URL = re.compile(
    r"\b(?:https?://|www\.)\S+|\b[\w-]+(?:\.[\w-]+)*\.(?:com|io|dev|org|net|me|co|app)/\S*", re.I
)
# Phone numbers (#343), in step with hasPhone in apps/web/src/utils/tailorExport.ts. Two shapes are
# a phone whatever stands next to them ("555-123-4567.", "555-123-4567Email", "phone555-123-4567"
# from a PDF's icons), so only more digits end them: ten digits as 3-3-4, and a "+" with a country
# code other than 1. Every repeat is bounded, so a long line is read in linear time
_PHONE_GAP = r"\)?(?:[ .]| ?[-‐‑‒–—−] ?)?\(?"
_EXTENSION = r"(?:[\s,;]{0,3}\(?(?:ext(?:ension|n)?[\s.:]{0,3}|x\s?)\d{1,6}(?!\w)\)?)?"
_US_PHONE = re.compile(
    rf"(?<!\d)(?<!\d\.)(?:(?<![\w.])\+?\(?\d{{1,3}}{_PHONE_GAP})?"
    rf"\(?\d{{3}}(?:\)?/|{_PHONE_GAP})\d{{3}}{_PHONE_GAP}\d{{4}}(?!\d){_EXTENSION}",
    re.I,
)
_PLUS_PHONE = re.compile(
    rf"(?<!\+)\+(?!\(?1)\(?\d(?:{_PHONE_GAP}\d){{6,14}}(?!\d){_EXTENSION}", re.I
)
# Any other 7+ digits in groups. A full stop may end it, not one before a digit ("1234567.8")
_PHONE = re.compile(
    r"(?<![\w.])(?P<number>\+?\(?\d{1,4}\)?(?:[ .-]?\(?\d{2,4}\)?){2,4})"
    rf"{_EXTENSION}(?!\w|\.\d)",
    re.I,
)
_HANDLE = re.compile(r"(?<![\w@])(?:linkedin|github)\.com\S*", re.I)

# Two years are eight digits, as many phone numbers are ("2013 2017", "2013-2017"), so they stay
# only when nothing says phone (#340). In step with hasPhone in apps/web/src/utils/tailorExport.ts
# A year range or a full date ("2024-03-15"): no phone number is grouped 4-2-2
_YEAR_RANGE = re.compile(
    r"\(?(?:19|20)\d\d-(?:(?:19|20)\d\d|(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))\)?"
)
_TWO_YEARS = re.compile(r"((?:19[4-9]|20[0-3])\d) ((?:19[4-9]|20[0-3])\d)")
_PHONE_WORD = (
    r"(?:t[eé]l(?:[eé](?:ph|f)on\w*)?|(?:tele)?phones?|ph|fax|(?<!t-)mobile?|mob|m[oó]vil|"
    r"cel(?:l|ular|lular|lphone)?|handy|whatsapp|viber|telegram|call|contact)"
)
# The letters of a business card, not the last one of "D.C." or "LL.M."
_PHONE_LETTER = r"(?<!\.)[tpmchwo]"
_PHONE_NUMBER = rf"{_PHONE_WORD}\W*(?:no|nr|num|number)"
_PHONE_PLACE = r"(?:office|home|work|direct|main)"
# "Tel: ", "Phone no. ", "M ", "Office: "
_PHONE_LABEL = re.compile(
    rf"\b(?:{_PHONE_WORD}|{_PHONE_NUMBER}|{_PHONE_LETTER}|{_PHONE_PLACE}\s*:)[\W_]*$", re.I
)
# Before "2013-2017" only a label that is clearly one: "Boost Mobile 2013-2017" is a job's dates
_COLON_LABEL = re.compile(
    rf"\b(?:(?:{_PHONE_WORD}|{_PHONE_LETTER}|{_PHONE_PLACE})\s*:"
    rf"|(?:{_PHONE_NUMBER}|t[eé]l|ph|mob|cel)\s*[:.]?)\s*$",
    re.I,
)
# "(mobile)", " mobile |", "ext. 12". Not "2013 2017 Mobile Developer"
_LABEL_AFTER = re.compile(
    rf"\s*\(\s*(?:{_PHONE_WORD}|{_PHONE_LETTER})\W*\)|\W*{_PHONE_WORD}\s*(?:$|[|,;·•)])"
    r"|\W*(?:ext|extension|x)\W*\d",
    re.I,
)
# More of the same number, or a bracket around it: "852 / 2013 2017", "(2013 2017)"
_NUMBER_BEFORE = re.compile(r"(?:[\d+][\s.:/)\-–—]*|[(\[]\s*)$")
# Not the next sentence: "2013 2017. 3 projects"
_NUMBER_AFTER = re.compile(r"(?!\.+\s)[\s./\-–—]*[\d+]|\s*[)\]]")
# Decimals or versions with a space between them: "20.04 22.04"
_DECIMALS = re.compile(r"\d{1,2}\.\d\d(?: \d{1,2}\.\d\d)+")

# Words that end a resume's text early or hide another instruction: the markers the prompts use
_MARKERS = re.compile(r"<<<\s*/?\s*[A-Z_]+\s*>>>")

# An answer that says no is not a fact the user has
_NO_ANSWERS = frozenset(
    {"no", "nope", "never", "none", "n/a", "na", "not really", "no.", "i haven't", "i have not"}
)

MAX_LINE_CHARS = 500

# Characters that read the same as a plain one, or as nothing: gpt-oss-120b writes "Objective‑C" and
# "event‑driven" with U+2011. A check that split on it read a word the resume has as two unknown
# names (#280), and a keyword search of the finished resume misses the word (#347). En and em dashes
# are punctuation, and stay
_LOOKALIKES = str.maketrans(
    {
        # The hyphen, the non-breaking hyphen and the minus sign
        **dict.fromkeys("\u2010\u2011\u2212", "-"),
        # Non-breaking, narrow, thin and the other fixed-width spaces
        **dict.fromkeys(
            "\u00a0\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u202f\u205f\u3000",
            " ",
        ),
        # Shown as nothing: the soft hyphen, zero-width spaces and joiners, direction marks
        **dict.fromkeys("\u00ad\u200b\u200c\u200d\u200e\u200f\u2060\ufeff", None),
    }
)


def plain_characters(text: str) -> str:
    """The text with each lookalike as the plain character it reads as. What the model writes for
    the user goes through it as the answer is read (`ModelText`), and the checks compare text this
    way: the line and its sources both."""
    return text.translate(_LOOKALIKES)


def _model_text(text: str) -> str:
    # "61 % to 88 %", which gpt-oss-120b writes at times, as English and most resumes have it
    return re.sub(r"(?<=\d) +%", "%", plain_characters(text))


# Text of a model's answer that the user will read, copy or download
ModelText = Annotated[str, AfterValidator(_model_text)]


@dataclass(frozen=True)
class Source:
    id: str
    kind: SourceKind
    text: str


def redact(text: str) -> str:
    """The line without email addresses, links and phone numbers."""
    text = _EMAIL.sub("[email]", text)
    text = _HANDLE.sub("[link]", text)
    text = _URL.sub("[link]", text)
    text = _PLUS_PHONE.sub("[phone]", text)
    text = _US_PHONE.sub("[phone]", text)
    # A phone number needs 7+ digits; two years have 8 (_is_years)
    text = _PHONE.sub(_phone, text)
    if re.search(r"\[(?:email|link|phone)\]", text):
        # A line of contact details: two groups of four digits there are a number, not two years
        text = _PHONE.sub(lambda m: "[phone]" if _TWO_YEARS.fullmatch(m["number"]) else m[0], text)
    return text


def _phone(match: re.Match[str]) -> str:
    number = match["number"]
    if _digits(number) < 7 or _DECIMALS.fullmatch(number) or _is_years(match):
        return match[0]
    return "[phone]"


def _digits(text: str) -> int:
    return sum(ch.isdigit() for ch in text)


def _is_years(match: re.Match[str]) -> bool:
    before = match.string[max(match.start() - 60, 0) : match.start()]
    after = match.string[match.end("number") :][:60]
    if _YEAR_RANGE.fullmatch(match["number"]):
        return not _COLON_LABEL.search(before)
    # With only a space between them (two columns of a PDF): two plausible years, in order, with
    # nothing next to them that a phone number has
    years = _TWO_YEARS.fullmatch(match["number"])
    return (
        years is not None
        and years[1] < years[2]
        and not _PHONE_LABEL.search(before)
        and not _NUMBER_BEFORE.search(before)
        and not _LABEL_AFTER.match(after)
        and not _NUMBER_AFTER.match(after)
    )


def resume_sources(resume_text: str, max_lines: int = 120) -> list[Source]:
    """The resume's non-empty lines, redacted and numbered L1, L2..."""
    lines = [_clean(line)[:MAX_LINE_CHARS] for line in resume_text.splitlines()]
    kept = [line for line in lines if line]
    return [Source(f"L{i}", "resume", line) for i, line in enumerate(kept[:max_lines], 1)]


def _clean(text: str) -> str:
    return redact(" ".join(_MARKERS.sub(" ", text).split()))


# The bullet a line starts with: a hyphen, dash or asterisk before a space, or a bullet glyph.
# "-5% latency" and "*args" start with no bullet
_LINE_BULLET = re.compile(r"^\s*(?:[-–—*](?:\s+|$)|[•·▪●◦‣○■□➢➤►]\s*)+")


def without_bullet(text: str) -> str:
    """A line as it reads after its bullet ("- Built APIs", "•Built APIs")."""
    return _LINE_BULLET.sub("", text)


# A word the file splits at its hyphen, over two lines (#394): "co-" and "developed". Not a dash,
# which has a space or another dash before it, nor a year, which starts a range ("2019-" and
# "present"), nor a hyphen that waits for a later word's end ("front-" and "and back-end")
_SPLIT_WORD = re.compile(r"(?:[^\W\d_]|(?<!\d)\d{1,3})[-\u2010\u2011]$")
_REST_OF_WORD = re.compile(
    r"(?!(?:and|or|nor|to|but|through|versus|vs|und|oder|bis|y|o|e|et|ou)(?![\w-]))[^\W\d_]", re.I
)


def join_lines(texts: Iterable[str]) -> str:
    """Lines of the resume as one: with a space, but none inside a word split at its hyphen. The
    hyphen stays, since nothing says whether it is the word's own ("co-developed") or the file's
    ("devel-oped"). apps/web/src/utils/tailorExport.ts joins them the same way."""
    joined = ""
    for text in texts:
        whole = _SPLIT_WORD.search(joined) and _REST_OF_WORD.match(text)
        joined += text if whole or not joined else f" {text}"
    return joined


# The longest skill in a skills list, a bracketed list in it counted: "LLM evals (blind grading,
# held-out sets, release gates)". The API and the review page have the same limit
MAX_SKILL_CHARS = 120
_SKILL_SEPARATORS = ",;|•·"
_BRACKETS = {")": "(", "]": "[", "}": "{"}


def _paired_brackets(text: str) -> set[int]:
    """Where the brackets that open and close in the text are."""
    paired: set[int] = set()
    opened: list[tuple[str, int]] = []
    for n, char in enumerate(text):
        if char in _BRACKETS.values():
            opened.append((char, n))
        elif char in _BRACKETS and any(c == _BRACKETS[char] for c, _ in opened):
            while opened:
                kind, start = opened.pop()
                if kind == _BRACKETS[char]:
                    paired |= {start, n}
                    break
    return paired


def open_brackets(text: str) -> bool:
    """Whether a bracket in the text opens without closing, or closes without opening."""
    paired = _paired_brackets(text)
    return any(
        n not in paired and (c in _BRACKETS or c in _BRACKETS.values()) for n, c in enumerate(text)
    )


def split_skills(text: str) -> list[str]:
    """The skills in a list, split at the separators outside brackets: "LLM APIs (Groq, Ollama),
    RAG" is two (#317). None comes with half a pair of brackets: one that never closes separates."""
    paired = _paired_brackets(text)
    parts = [""]
    depth = 0
    for n, char in enumerate(text):
        bracket = char in _BRACKETS or char in _BRACKETS.values()
        if n in paired:
            depth += -1 if char in _BRACKETS else 1
        elif depth == 0 and (bracket or char in _SKILL_SEPARATORS):
            parts.append("")
            continue
        elif bracket:
            char = " "
        parts[-1] += char
    return [part.strip() for part in parts if part.strip()]


def skill_pieces(skill: str) -> list[str]:
    """A skill with a bracketed list as the skill and each member: "LLM APIs", "Groq", "Ollama"."""
    return [p.strip() for p in re.split(r"[()\[\]{},;|•·]", skill) if p.strip()]


def source_text(text: str) -> str:
    """Text a model may read as a source: one line, redacted, without prompt markers, cut to
    `MAX_LINE_CHARS`. For the structured resume's lines and headers (tailor.py)."""
    return _clean(text)[:MAX_LINE_CHARS]


# An answer that opens by saying no ("No, never used it", "Never at work, only in a course"): not
# a fact, whatever follows. Reading a "no, but..." as no only loses a source, never adds a claim
_NO_START = re.compile(
    r"^(?:no|nope|never|none|not (?:really|yet|at all)|i (?:have not|haven'?t|have never|never|"
    r"did not|didn'?t|do not|don'?t))\b"
)


def is_yes_answer(answer: str) -> bool:
    text = " ".join(answer.split()).casefold().rstrip(".!").replace("\u2019", "'")
    return bool(text) and text not in _NO_ANSWERS and not _NO_START.match(text)


def answer_sources(answers: Iterable[tuple[str, str]]) -> list[Source]:
    """Answers as sources A1, A2...: `(topic label, answer)`. The label says what was asked
    ("Kubernetes"), so "Two years on EKS" supports a line that names Kubernetes. Answers that
    say no are left out."""
    kept = [(label, answer) for label, answer in answers if is_yes_answer(answer)]
    return [
        Source(f"A{i}", "answer", f"{label}: {_clean(answer)}"[:MAX_LINE_CHARS])
        for i, (label, answer) in enumerate(kept, 1)
    ]


# --- Facts in a line ---------------------------------------------------------------------------

# "2M", "10x" and "64-bit" state 2, 10 and 64
_NUMBER = re.compile(r"(?<![\w.])\d+(?:[.,]\d+)*")
NUMBER_WORDS = {
    "two": "2",
    "three": "3",
    "four": "4",
    "five": "5",
    "six": "6",
    "seven": "7",
    "eight": "8",
    "nine": "9",
    "ten": "10",
    "eleven": "11",
    "twelve": "12",
    "fifteen": "15",
    "twenty": "20",
    "thirty": "30",
    "forty": "40",
    "fifty": "50",
    "hundred": "100",
    "dozen": "12",
    "dozens": "12",
    "hundreds": "100",
    "thousand": "1000",
    "thousands": "1000",
    "million": "1000000",
    "millions": "1000000",
    "billion": "1000000000",
}
_SCALES = {"k": "1000", "m": "1000000", "b": "1000000000"}
_SCALED = re.compile(r"(?<![\w.])\d+(?:\.\d+)?\s?([kKmMbB])\b")
_NUMBER_WORD = re.compile(r"\b(" + "|".join(NUMBER_WORDS) + r")\b", re.I)
_MONTHS = (
    "January",
    "February",
    "March",
    "April",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Sept",
    "Oct",
    "Nov",
    "Dec",
)
# "May" is a month only next to a year
_MONTH = re.compile(r"\b(" + "|".join(_MONTHS) + r")\b\.?|\bMay(?=\s+(?:19|20)\d\d)")
_WORD = re.compile(r"[A-Za-z][A-Za-z0-9&'’.+#-]*")
# A link, an email address, a domain, or one of the placeholders `redact` leaves
_LINK = re.compile(
    r"https?://\S+|www\.\S+|\[(?:link|email|phone)\]|[\w.+-]+@[\w-]+\.\w+"
    r"|\b[\w-]+\.(?:com|io|dev|org|net|ai|co)\b",
    re.I,
)

# Capitalised words that name nobody: pronouns, letter phrases, headings, sentence glue
_COMMON = frozenset(
    w.casefold()
    for w in """
    I I'm I've I'd I'll Dear Hiring Manager Team Sincerely Regards Best Thank Thanks Hello
    Hi Mr Ms Mrs Dr Engineer Engineering Developer Software Senior Junior Mid Lead Staff
    Principal Intern Internship Role Position Company Resume CV Cover Letter Summary
    Experience Education Skills Projects Certifications Professional Technical Work Remote
    Hybrid Onsite On-site Bachelor Bachelor's Master Master's BS BA MS MSc BSc PhD Degree
    University College The A An And Or But With For In On At By As To Of My Your Our Their
    This That These Those Led Built Designed Developed Implemented Managed Created Improved
    Reduced Increased Migrated Maintained Wrote Delivered Owned Shipped Launched Mentored
    Automated Collaborated Worked English Spanish US USA UK EU API APIs REST UI UX QA CI CD
    CI/CD SaaS B2B B2C
    """.split()  # noqa: SIM905
)


# A plain figure only: "1.2M+" for "1.2 million" stays allowed (#199)
_PLUS = re.compile(r"(?<![\w.])(\d+(?:[.,]\d+)*)\s?\+(?!\+)")


# "three thousand", "3 thousand": 3,000 (#407)
_THOUSANDS = re.compile(
    r"(?<![\w.,])(\d{1,3}|"
    + "|".join(w for w in NUMBER_WORDS if len(NUMBER_WORDS[w]) < 3)
    + r") thousand\b",
    re.I,
)


def _in_digits(match: re.Match[str]) -> str:
    count = match[1].casefold()
    return NUMBER_WORDS.get(count, count) + "000"


def numbers(text: str) -> set[str]:
    """Every number the text states, normalized: `1,200` and `1200` are one number, `two` is 2."""
    text = _THOUSANDS.sub(_in_digits, text)
    found = {n.replace(",", "") for n in _NUMBER.findall(text)}
    found |= {NUMBER_WORDS[w.casefold()] for w in _NUMBER_WORD.findall(text)}
    # "2M users" says "million" as much as "2 million users" does
    found |= {_SCALES[m.casefold()] for m in _SCALED.findall(text)}
    # "300+ merchants" says more than "300 merchants": the plus is a number of its own
    found |= {m.replace(",", "") + "+" for m in _PLUS.findall(text)}
    return {n.rstrip("0").rstrip(".") if "." in n else n for n in found}


# "1.2M+" is a number, not the word "M+"
_SCALED_PLUS = re.compile(r"(?<![\w.])\d+(?:\.\d+)?\s?[kKmMbB]\b\+?")

# A word made from a technology's name: "Dockerized", "containerising", "Kubernetes-native"
_DERIVED = re.compile(
    r"(?<=[A-Za-z0-9.+#]{3})(?:i[sz](?:ed|ing|ation|es|e))$"
    r"|-(?:based|powered|native|driven|backed|enabled|ready|first|centric|heavy)$",
    re.I,
)


def derived_skills(word: str) -> list[str]:
    """The technologies a word is made from ("Dockerized" is Docker), when the dictionary's own
    match misses it."""
    stem = _DERIVED.sub("", word.strip(".,;:'’"))
    return tag_technologies(stem) if stem != word.strip(".,;:'’") else []


# "Built services in Go for search": the dictionary tags "Go" only before some words ("Go
# services") or at the end of a clause, so that a posting's "go for it" is no skill. In a line of
# the user's, a capital "Go" after one of these words is the language too (#297); "Go to market",
# "Go live" and "Go-getter" never are. Postings are tagged by the dictionary alone
_GO_IN_A_LINE = re.compile(
    r"\bGo(?=-(?:based|powered)\b)|"
    r"(?:\b(?:in|with|using|from|via)\s+|[,/&]\s*"
    r"|\b(?:[Mm]ov|[Mm]igrat|[Pp]ort|[Ss]witch|[Cc]onvert|[Tt]ranslat)\w*\b[^.;\n]{0,60}?\bto\s+)"
    r"Go(?![\w+#-]|\.\w)"
    r"(?!\s+(?:to[ -]market|[Tt]o[ -]Market|[Ll]ive|[Ff]orward|[Gg]reen|[Ff]ar)\b)"
)


def skills(text: str) -> list[str]:
    """Every technology the text names, also inside words made from one ("Dockerized")."""
    found = tag_technologies(text)
    if "go" not in found and _GO_IN_A_LINE.search(text):
        found.append("go")
    for word in _WORD.findall(text):
        found += [s for s in derived_skills(word) if s not in found]
    return found


def months(text: str) -> set[str]:
    return {m.group(0).rstrip(".")[:3].casefold() for m in _MONTH.finditer(text)}


# A source id a model writes into its text: "(L5)", "[L3, A1]"
# A source id written in the text: "(L3)", "[A1, L4]", "(b12, r1)" from a structured resume
_ID = r"(?:[LA]\d{1,3}|[brehsk]\d{1,4})"
SOURCE_IDS = re.compile(rf"\s*[(\[]\s*{_ID}(?:\s*[,;/]\s*{_ID})*\s*[)\]]")
_POSSESSIVE = re.compile(r"['’]s$")


_DEGREES = (
    (re.compile(r"\bbachelor of science\b|\bB\.?\s?Sc?\b", re.I), "Bachelor of Science B.S BS BSc"),
    (re.compile(r"\bbachelor of arts\b|\bB\.?A\b", re.I), "Bachelor of Arts B.A BA"),
    (re.compile(r"\bmaster of science\b|\bM\.?\s?Sc?\b", re.I), "Master of Science M.S MS MSc"),
)


def _with_degrees(text: str) -> str:
    """The text, and the other ways to write the degrees it names."""
    return "\n".join([text, *(names for degree, names in _DEGREES if degree.search(text))])


def name_key(word: str) -> str:
    """How a name is compared: without its trailing punctuation or a possessive ("Acme's")."""
    return _POSSESSIVE.sub("", word.strip(".,'’-")).casefold()


def names(text: str) -> list[str]:
    """Capitalised words in mid-sentence that may name an employer, school, title or
    certification. The first word of each sentence, and of each part after a colon or a
    semicolon, is left out: it is capitalised anyway."""
    found: list[str] = []
    text = _SCALED_PLUS.sub("0", SOURCE_IDS.sub("", text))
    for sentence in split_sentences(text):
        for part in re.split(r"[:;]\s+", sentence):
            for word in _WORD.findall(part)[1:]:
                clean = _POSSESSIVE.sub("", word.strip(".'’-"))
                if not clean or not clean[0].isupper() or clean.casefold() in _COMMON:
                    continue
                # A technology's name is a skill, checked as one ("Docker", "Dockerized")
                if tag_technologies(clean) or derived_skills(clean) or _MONTH.fullmatch(clean):
                    found += _named_beside(clean)
                    continue
                found.append(clean)
    return found


def _new_skills(text: str, sources: str) -> list[str]:
    """The skills of a text that the sources don't name. "React-Native" is React Native, which
    the reading of a hyphenated word takes for React (#405)."""
    have = set(skills(sources)) | set(skills(_unhyphenated(sources)))
    said = skills(text)
    new = [s for s in said if s not in have]
    if new:
        spaced = skills(_unhyphenated(text))
        if set(spaced) - set(said) <= have:
            new = [s for s in new if s in spaced]
    return new


def _unhyphenated(text: str) -> str:
    return re.sub(r"(?<=\w)-(?=\w)", " ", text)


def _named_beside(word: str) -> list[str]:
    """What a word names beside its technology, as with a space (#405): the Streams of
    "Kafka-Streams", and nothing of "React-Native" or "Kafka-based"."""
    parts = [p for p in word.split("-") if p]
    if len(parts) < 2:
        return []
    known = set(tag_technologies(word))
    return [
        part
        for i, part in enumerate(parts)
        if part[0].isupper()
        and len(part) > 1
        and part.casefold() not in _COMMON
        and not tag_technologies(part)
        and not derived_skills(part)
        and set(tag_technologies("-".join(parts[:i] + parts[i + 1 :]))) == known
    ]


_SENTENCE_END = re.compile(r"(?<=[.!?])[\"”’)]?\s+(?=[A-Z\"“(])")


# "(held-out set: 35% to 85%)": a result with what it was measured on
_MEASURED_ON = re.compile(r"\(((?:\d+[ -])?[A-Za-z][\w -]{2,40}):\s*([^()]*\d[^()]*)\)")
_PERCENT = re.compile(r"\d+(?:\.\d+)?(?=\s?%)")
# What a set to measure on is called, after the word that says which: "held-out set", "held-out
# data", "held-out test questions"
_SET = (
    r"(?:(?:test|validation|evaluation|eval|benchmark)[ -])?(?:sets?|data(?:sets?)?|splits?"
    r"|samples?|questions?|examples?|cases?|tasks?|prompts?|photos?|images?|tests?|evals?|evaluations?"
    r"|benchmarks?|portions?|groups?|parts?|subsets?|answers?|queries|documents?|records?|items?)"
)
# More of the same phrase: "and blind grading", not "and I", "and wrote" or "and the runs fell"
_AND_MORE = re.compile(
    r"\s+and\s+(?!(?:I|we|the|an?|it|they|then|now|also|cut|(?:re|co)?-?(?:wrote|ran|built|made|led|set)|put|kept"
    r"|took|gave|sent|found|taught|won|held|drew|grew|brought|began|did|got|saw|spun|split)\b"
    r"|\w[\w-]*ed\b)\w",
    re.I,
)
_EMPTY_BRACKETS = re.compile(r"\s*\(\s*\)")
_ENDS_IN_SET = re.compile(rf"[ -]{_SET}$", re.I)


def right_measure(text: str, sources: Sequence[Source]) -> str:
    """The text without a result tied to what it wasn't measured on (#318). A line says "rose from
    45% to 85% (held-out set: 35% to 85%)"; a model wrote "from 45% to 85% on the held-out set",
    which the verifier passed. The numbers are the line's, so only the wrong tie goes, with the
    whole of its noun: "on held-out data" and "on a held-out test set" too (#405)."""
    plain = plain_characters(text)
    said = set(_PERCENT.findall(plain))
    for source in sources:
        line = plain_characters(source.text)
        for match in _MEASURED_ON.finditer(line):
            inside = set(_PERCENT.findall(match[2]))
            outside = set(_PERCENT.findall(line.replace(match[0], ""))) - inside
            if not inside or inside <= said or not outside & said:
                continue
            which = _ENDS_IN_SET.sub("", match[1].strip())
            named = rf"{r'[\s-]'.join(map(re.escape, re.split(r'[\s-]+', which)))}(?:[ -]{_SET})?"
            tie = re.compile(
                r"(?:^|,?\s+|(?<=\())(?:(?:when |as |if )?(?:measured|tested|scored|evaluated"
                r"|checked) )?"
                r"(?P<how>on|for|in|with|over|across|against|using|during|at|within)\s+"
                rf"(?:(?:an?|the|its|our|my|all)\s+)?(?:(?:sets?|samples?|batch|group)\s+of\s+)?"
                rf"(?:\d[\w-]*\s+|separate\s+)?{named}(?![\w-])",
                re.I,
            )
            # "raised held-out accuracy from 45% to 85%"
            quality = re.compile(
                rf"(?<=\s){r'[\s-]'.join(map(re.escape, re.split(r'[\s-]+', which)))}\s+"
                r"(?=(?:\w+\s+)?(?:accuracy|scores?|results?|quality|answers|recall|precision"
                r"|coverage|rates?|share|latency|times?)\b)",
                re.I,
            )
            while len(plain) == len(text) and (tied := tie.search(plain) or quality.search(plain)):
                rest = text[tied.end() :]
                if tied.start() == 0:
                    # "On held-out data, I raised..."
                    rest = rest.lstrip(" ,")
                    rest = rest[:1].upper() + rest[1:]
                elif "how" in tied.re.groupindex and _AND_MORE.match(rest):
                    # "using held-out data and blind grading": the other half keeps its "using"
                    rest = f" {tied['how']} {rest.split(None, 1)[1]}"
                text = _EMPTY_BRACKETS.sub("", text[: tied.start()] + rest)
                plain = plain_characters(text)
    return text


# ", demonstrating strong PostgreSQL skills" says what the work shows; ", ensuring data consistency"
# and ", supporting hospital workflows" say what it was good for, and so does "to improve response
# times" (#349), and ", reducing manual effort" (#393)
_TAIL = re.compile(
    r"(?:,\s+(?:(?:and|thereby|thus)\s+)?(?:(?P<shows>demonstrat|showcas|highlight|reflect"
    r"|underscor|illustrat)|ensur|support|enabl|facilitat|allow|automat|streamlin|enhanc|optimiz"
    r"|reduc|cutt|lower|decreas|eliminat|minimiz|improv|increas|rais|boost|sav|speed|simplify"
    r"|foster|promot|maximiz|strengthen|accelerat|empower|guarantee|elevat|achiev"
    r"|lead(?=ing to\b)|result(?=ing in\b))ing"
    r"|,?\s+(?:in order\s+)?to\s+(?:improve|enhance|ensure|support|enable|facilitate|streamline"
    r"|optimize|boost|increase|reduce|speed up|manage))\s+"
    r"(?P<rest>[^,;:]*?)(?P<end>[.!?]?)$",
    re.I,
)


def without_tail(text: str, sources: Sequence[Source]) -> str:
    """The text without a last clause that says what the work shows, or an effect no source has
    most words of (#318). The rest of the sentence is the line's, and a verifier either passed the
    clause or removed the whole sentence over it."""
    match = _TAIL.search(text)
    if match is None:
        return text
    words = content_words(plain_characters(match["rest"]))
    for source in sources:
        line = plain_characters(source.text)
        if match["shows"]:
            told = re.search(rf"\b{match['shows']}", line, re.I) is not None
        else:
            # "ensuring 99.9% uptime" of "Kept uptime at 99.9%"
            told = len(words & content_words(line)) * 2 > len(words)
        if told:
            return text
    return text[: match.start()] + match["end"]


_USING = re.compile(r",?(?:\s+(?:by|and|all))?\s+using\s+(?P<tools>[^;:]+?)(?P<end>[.!?]?)$", re.I)


def without_added_tools(text: str, lines: Sequence[str], answers: Sequence[Source] = ()) -> str:
    """The text without a closing "using Python" that the work's own `lines` don't say (#318): the
    skills list names Python, and not what it was used for. Only when the rest retells one of the
    lines, and every tool named there is new to them."""
    match = _USING.search(text)
    if match is None:
        return text
    tools = set(tag_technologies(match["tools"]))
    named = without_technologies(match["tools"])
    known = {t for line in [*lines, *(a.text for a in answers)] for t in skills(line)}
    if not tools or tools & known or re.sub(r"\band\b|[\s,&]", "", named):
        return text
    rest = text[: match.start()]
    words = content_words(plain_characters(rest))
    if not any(len(words & content_words(plain_characters(line))) >= 3 for line in lines):
        return text
    return rest + match["end"]


def without_tool_twice(text: str) -> str:
    """The text without a last ", using Redis as..." when it already said Redis (#393): "Added Redis
    caching to the API, using Redis as the Celery broker" makes one of two facts."""
    head, comma, tail = text.rpartition(", using ")
    tools = set(tag_technologies(tail))
    if not comma or not tools & set(tag_technologies(head)):
        return text
    return head + ("." if text.rstrip().endswith(".") else "")


def split_sentences(text: str) -> list[str]:
    text = " ".join(text.split())
    return [s for s in _SENTENCE_END.split(text) if s.strip()]


@dataclass(frozen=True)
class Problem:
    # The facts code checks, then (`overstatements`) what a line claims beyond its sources
    kind: Literal["number", "date", "skill", "name", "link", "overstated", "credit"]
    value: str

    def describe(self) -> str:
        if self.kind == "overstated":
            return f"{self.value!r}"
        if self.kind == "credit":
            return f"work you shared, written as yours alone (your resume says {self.value!r})"
        what = {
            "number": "the number",
            "date": "the month",
            "skill": "the skill",
            "name": "the name",
            "link": "a link or email address",
        }[self.kind]
        return what if self.kind == "link" else f"{what} {self.value!r}"


def problems(text: str, sources: Sequence[str], extra: Sequence[str] = ()) -> list[Problem]:
    """The facts in `text` that no text in `sources` states. `extra` is text whose names and
    numbers may be repeated but that is not a source of skills: the job's company and title."""
    text = plain_characters(text)
    extra = [plain_characters(e) for e in extra]
    joined = plain_characters("\n".join(sources))
    allowed = "\n".join([joined, *extra])
    # Naming the job ("the Mobile Engineer (iOS and Android) role") claims none of its skills
    for quoted in sorted((e for e in extra if len(e) > 3), key=len, reverse=True):
        text = re.sub(re.escape(quoted), " ", text, flags=re.I)
    found: list[Problem] = []
    # A domain the sources name is a project or a library (Socket.io); a placeholder never is
    for link in _LINK.findall(text):
        if link.startswith("[") or link.casefold() not in allowed.casefold():
            found.append(Problem("link", ""))
            break
    have_numbers = numbers(allowed)
    found += [Problem("number", n) for n in sorted(numbers(text) - have_numbers)]
    found += [Problem("date", m) for m in sorted(months(text) - months(allowed))]
    found += [Problem("skill", s) for s in _new_skills(text, joined)]
    # "a B.S. in Computer Science" for the Bachelor of Science of a line, and the other way round
    allowed = _with_degrees(allowed)
    seen: set[str] = set()
    given = _Names(allowed)
    for name in names(text):
        key = name_key(name)
        if key not in seen and not given.have(name):
            seen.add(key)
            found.append(Problem("name", name))
    return found


class _Names:
    """The words of a text, to look a name up in. A hyphen is a space there, and the other way
    round (#405): "API-key" for "API key", "Blue Green" for "Blue-Green", "E-commerce" for
    "Ecommerce". What stands on either side of it still has to be there: "Acme-Globex" names Globex.
    """

    def __init__(self, text: str) -> None:
        self._words = {name_key(w) for w in _WORD.findall(text)}
        self._words |= {name_key(p) for w in self._words for p in w.split("-")}
        self._run = " ".join(name_key(w) for w in _NAME_PART.findall(plain_characters(text)))
        self._joined = {w.replace("-", "") for w in self._words}

    def have(self, name: str) -> bool:
        if self._has(name):
            return True
        parts = [p for p in name.split("-") if p]
        if len(parts) < 2:
            return False
        # The same words side by side, or as one
        run = " ".join(name_key(p) for p in parts)
        if f" {run} " in f" {self._run} " or name_key(name).replace("-", "") in self._joined:
            return True
        # As with a space: its capitalised words are the names, the others say something, which is
        # the verifier's to read ("API-key", "Acme-certified")
        named = [p for p in parts if p[0].isupper() and p.casefold() not in _COMMON]
        return all(self._has(p) or bool(tag_technologies(p)) for p in named)

    def _has(self, name: str) -> bool:
        key = name_key(name)
        # "Node" for the Node.js a line names, "SLAs" for an SLA
        return bool({key, key.rstrip("s"), f"{key}.js"} & self._words)


_NAME_PART = re.compile(r"[A-Za-z0-9&'’.+#]+")


def lost_facts(original: str, text: str) -> list[Problem]:
    """The facts of `original` that its new wording `text` no longer states (#286): "used by 300
    merchants" gone from a line that was only meant to name React sooner. The same reading as
    `problems`, the other way round. Links aside: a source's are taken out, and no line may have
    one."""
    lost = [p for p in problems(original, [text]) if p.kind != "link"]
    # A line in title case ("Built Internal Tools For Sales") has capitals that name nothing: only
    # names such as EC2 and GitHub count there
    words = [w for w in _WORD.findall(original)[1:] if len(w) > 3]
    if sum(_is_title(w) for w in words) * 2 > len(words):
        lost = [p for p in lost if p.kind != "name" or not _is_title(p.value)]
    return lost


def _is_title(word: str) -> bool:
    return word[0].isupper() and word[1:].isalpha() and word[1:].islower()


def relink(
    text: str, cited: Sequence[Source], every: Sequence[Source], extra: Sequence[str] = ()
) -> tuple[list[Source], list[Problem]]:
    """The sources that support `text`, and what none of them supports. Starts from the cited
    ones; when they miss a fact, adds the first other source that states it."""
    linked = list(cited)
    missing = problems(text, [s.text for s in linked], extra)
    if not missing:
        return linked, []
    for problem in missing:
        if problem.kind == "link":
            continue
        for source in every:
            if source in linked:
                continue
            if not problems_of_kind(problem, source.text):
                linked.append(source)
                break
    return linked, problems(text, [s.text for s in linked], extra)


# --- Meaning: a line that claims more than its sources ----------------------------------------

# Words that claim more than doing the work. A line may use one only when a source it cites uses
# one of the same kind: "headed" for "led" and "led a team" for "managed a team" are rewordings,
# "led" from "helped" and "architected" from "used" are not
_CLAIM_KINDS: dict[str, str] = {
    # "led to" and "leading to" say what caused something, not who led
    "lead": r"(?:led|leads?|(?<!a )(?<!the )leading)(?! to\b)|leaders?|leadership|headed"
    r"|heading up|spearhead(?:ed|ing|s)?|directed|directing|dr(?:ove|ive|ives|iving|iven)"
    r"|championed|oversaw|oversee(?:s|ing|n)?|supervis(?:ed|ing|es|e|or|ors)"
    # Managing people or a project, not a database ("managed PostgreSQL") or a domain ("inventory
    # management")
    r"|(?<!hiring )managers?|manag(?:ed|e|es|ing)(?= (?:a |an |the |my |our |\d+ |two |three "
    r"|four |five |six |seven |eight |nine |ten )?(?:[\w-]+ ){0,2}(?:teams?|engineers|developers"
    r"|people|staff|reports|interns|contractors|projects?|programs?|roadmaps?|budgets?|hiring"
    r"|vendors|stakeholders|releases?|launch(?:es)?)\b)",
    "own": r"own(?:ed|er|ers|ership|ing|s)",
    "alone": r"alone|sole(?:ly)?|single-?handed(?:ly)?|by myself|on my own|independently",
    "design": r"architect(?:ed|ing|s|ure|ures|ural)?|design(?:ed|ing|s)?|devised|conceived",
    "expert": r"experts?|expertise|extensive(?:ly)?|deep(?:ly)?(?! learning| links?| dives?)"
    r"|in-depth|mastery|mastered|seasoned|proficient|proficiency|specialist|highly skilled",
    "mentor": r"mentor(?:ed|ing|s)?|coach(?:ed|es|ing)?",
    "found": r"found(?:ed|er|ers|ing)|co-?founded|pioneer(?:ed|ing|s)?|invent(?:ed|ing|or|ors)?"
    r"|from scratch",
}
# Not inside a compound: "event-driven" and "test-driven" drive nothing
_CLAIM_WORDS = {
    kind: re.compile(rf"(?<!-)\b(?:{pattern})\b", re.I) for kind, pattern in _CLAIM_KINDS.items()
}
# What also backs a kind: someone who led the work may say they owned it
_ALSO_BACKS = {"own": ("lead",)}

# A source that gives the candidate part of the credit: they helped, or a team did it
_SHARED = re.compile(
    r"\b(?:helped|assisted|contribut(?:ed|ing)|participat(?:ed|ing)|member of"
    r"|co-?(?:led|wrote|written|authored|founded|designed|built|created|developed))\b"
    r"|\bpart of (?:the |a |an |our |my )?(?:[\w-]+ ){0,2}team\b"
    r"|\b(?:with|alongside) (?:the|my|our|a) (?:[\w-]+ )?team\b"
    r"|^\s*(?:the |our |a )?team\b",
    re.I,
)
# A line that still shares it: names the team, "we", or the people it worked with
_KEEPS_SHARED = re.compile(
    r"\b(?:teams?|we|our|together|jointly|alongside|collaborat\w*)\b"
    r"|\bwith (?:[\w-]+ ){0,2}(?:engineers|colleagues|developers|designers|peers|others)\b",
    re.I,
)
_FIRST_PERSON = re.compile(r"\b(?:I|I'm|I've|I'd|[Mm]y|[Mm]e|[Mm]yself)\b")
_STOP_WORDS = frozenset(
    """
    the and for with from that this into onto over our their its was were are has have had
    using used use via per out new all any
    """.split()  # noqa: SIM905
)


def content_words(text: str) -> set[str]:
    """The words of a text that say what it is about."""
    words = re.findall(r"[a-z0-9]+(?:[.+#][a-z0-9]+)*", text.casefold())
    return {w for w in words if (len(w) > 2 or w.isdigit()) and w not in _STOP_WORDS}


def overstatements(
    text: str,
    sources: Sequence[Source],
    extra: Sequence[str] = (),
    first_person: bool = True,
) -> list[Problem]:
    """What `text` claims beyond its sources, in words code can read: a stronger role, skill or
    credit than any source gives. `extra` is the job's company, title and location (a letter may
    name "the Engineering Manager role"). `first_person`: the line speaks for the candidate (a
    resume line always does; a letter sentence when it says "I" or "my")."""
    text = plain_characters(text)
    sources = [Source(s.id, s.kind, plain_characters(s.text)) for s in sources]
    extra = [plain_characters(e) for e in extra]
    for quoted in sorted((e for e in extra if len(e) > 3), key=len, reverse=True):
        text = re.sub(re.escape(quoted), " ", text, flags=re.I)
    texts = [s.text for s in sources]
    found: list[Problem] = []
    for kind, words in _CLAIM_WORDS.items():
        match = words.search(text)
        if match is None:
            continue
        backing = [kind, *_ALSO_BACKS.get(kind, ())]
        if not any(_CLAIM_WORDS[k].search(t) for k in backing for t in texts):
            found.append(Problem("overstated", match.group(0)))
    shared = _credit(text, sources) if first_person else None
    if shared is not None:
        found.append(Problem("credit", shared))
    return found


def _credit(text: str, sources: Sequence[Source]) -> str | None:
    """The words of the line's main source that share the credit ("helped", "member of"), when
    the line drops them; None otherwise. The main source is the one it shares the most words
    with; when several tie, each must share the credit."""
    if _KEEPS_SHARED.search(text) or _SHARED.search(text):
        return None
    words = content_words(text)
    overlap = [(len(words & content_words(s.text)), s) for s in sources]
    best = max((n for n, _ in overlap), default=0)
    if best < 2:
        return None
    main = [s for n, s in overlap if n == best]
    shared = [_shared(s.text, words) for s in main]
    if all(shared):
        return shared[0].group(0).strip() if shared[0] else None
    return None


# "Helped move it" shares the work of its own part of the line, "part of the search team" all of it
_SHARES_ITS_PART = re.compile(r"^(?:helped|assisted|contribut|participat|co-?)", re.I)


def _shared(line: str, words: set[str]) -> re.Match[str] | None:
    """The words of a line that share the credit for what `words` tell of it: not "co-developed its
    photo tool" for "I built the page", of "Built the page; co-developed its photo tool" (#405)."""
    parts = [p for p in re.split(r"[;.]\s+", line) if p.strip()]
    told = max(parts, key=lambda p: len(words & content_words(p)), default=line)
    for match in _SHARED.finditer(line):
        if match[0] in told or not _SHARES_ITS_PART.match(match[0].strip()):
            return match
    return None


def shares_credit(text: str) -> bool:
    """Whether a source gives the candidate part of the credit: they helped, or a team did it."""
    return _SHARED.search(text) is not None


def names_others(text: str) -> bool:
    """Whether a line shares the credit: it names the team, or the people it worked with."""
    return _KEEPS_SHARED.search(text) is not None


def speaks_for_candidate(sentence: str) -> bool:
    return _FIRST_PERSON.search(sentence) is not None


# A sentence that only makes sense with the one before it: "It cut load time by 40%", "This led
# to...", "My work there...". Its meaning comes from that sentence, so the verifier reads both,
# and it goes when that one is removed
_LEANS = re.compile(
    r"^(?:(?:and|but|so|also|then|later)\s*,?\s+)?(?:it|its|it's|this|that|these|those|they|their"
    r"|them|there|here|such|both|the same|doing so|as a result|in turn|in that role|in this role"
    r"|which|while there|from there)\b"
    r"|\b(?:there|its|the same)\b"
    # "I moved them to Celery workers"
    r"|^(?:[\w'’-]+\s+){1,4}(?:them|it)\b"
    # "this role" and "this position" are the job applied for, not the sentence before
    r"|\b(?:that|this|these|those) (?:work|team|project|effort|system|service|change|migration"
    r"|experience|tool|feature)s?\b",
    re.I,
)


def leans_on_previous(sentence: str) -> bool:
    return _LEANS.search(sentence) is not None


# --- A sentence that only names the job applied for (#205) ------------------------------------

# Every word such a sentence may hold besides the job's own names: "I am applying for the X role
# at Y", "I am excited to apply for...", "I would like to express my interest in...". None states
# anything about the candidate. Any other word ("where", "experience", "fit") is left to the
# verifier, and so is a sentence that names the job without applying ("I am the X at Y")
_APPLYING_WORDS = frozenset(
    """
    i i'm am writing would like love to apply applying application submit express my interest
    interested in for the a an this your role position opening job vacancy at with of on and
    excited eager pleased happy glad delighted thrilled keen
    """.split()  # noqa: SIM905
)
_APPLYING = re.compile(r"\b(?:apply|applying|application|interest|interested)\b", re.I)


def names_only_the_job(sentence: str, job: Sequence[str], extra: Sequence[str] = ()) -> bool:
    """True when `sentence` only says the candidate applies for the job: it names the job's title
    or company (`job`), and every other word is one that applies for it ("I am applying for the
    Backend Engineer role at Parcelpoint."). `extra`: more of the job's names, such as its
    location. Such a sentence claims nothing a source could support, so no check needs to read
    it. One that adds a word of its own ("..., where my 10 years of Kafka...") does not count."""
    text = plain_characters(" ".join(sentence.split()))
    job = [plain_characters(n) for n in job]
    extra = [plain_characters(e) for e in extra]
    if not _APPLYING.search(text):
        return False
    named = False
    for name in sorted({n.strip() for n in [*job, *extra] if len(n.strip()) > 3}, key=len)[::-1]:
        text, count = re.subn(re.escape(name), " ", text, flags=re.I)
        named = named or (count > 0 and name in {n.strip() for n in job})
    # A shorter title, right before "role": "the Backend Engineer role" for "Backend Engineer,
    # Payments". Anywhere else its words are the candidate's ("I am a Senior Engineer applying")
    job_words = {w for n in job for w in re.findall(r"[\w+#.]+", n) if len(w) > 1}
    if job_words:
        word = "|".join(re.escape(w) for w in sorted(job_words, key=len, reverse=True))
        # "Engineer - Python - Cloud", of a title that goes on "- graduate level" (#318)
        short = (
            rf"\b(?:{word})(?:[\s,|/()-]+(?:{word}))*\s+(?=(?:role|position|opening|job|vacancy)\b)"
        )
        text, count = re.subn(short, " ", text, flags=re.I)
        named = named or count > 0
    if not named or re.search(r"\d", text):
        return False
    # Punctuation and quotes around a name say nothing; a symbol inside a word stays part of it
    words = re.findall(r"[\w'+#&/@-]+", text.replace("’", "'"))
    return all(word.casefold() in _APPLYING_WORDS for word in words)


def problems_of_kind(problem: Problem, text: str) -> bool:
    """True when `text` does not state `problem`'s fact."""
    text = plain_characters(text)
    if problem.kind == "number":
        return problem.value not in numbers(text)
    if problem.kind == "date":
        return problem.value not in months(text)
    if problem.kind == "skill":
        return problem.value not in skills(text)
    if problem.kind == "name":
        return not _Names(text).have(problem.value)
    return True
