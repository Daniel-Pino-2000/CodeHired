""" "a" or "an", by how the next word sounds (#428): "an LLM", "a URL", "an hour", "a user".

Only where the rule is sure. Words people read both ways ("SQL", "FAQ") have no answer here, and
what a text has before them stays as written.
"""

import re
from collections.abc import Sequence

_WORD = r"[A-Za-z0-9][\w+#]*"
# Letters whose name opens with a vowel sound: "an LLM", "an HTTP API", "an S3 bucket"
_VOWEL_NAMES = "AEFHILMNORSX"
# Spelled out although they hold a vowel, and read as a word although all in capitals
_SPELLED = re.compile(r"SLA|SRE|SSO|SEO|MFA|NPU|FPGA|RFID|RPA|LRU|FDA|NDA|NGO|HOA|MLOPS")
_READ = re.compile(r"REST|RAG|SAAS|SOAP|LAN|RAM|ROM|NASA|LAMP|MERN|MEAN|NATO")
_BOTH_WAYS = re.compile(r"(?:my)?sql\w*|faq|nginx|x[a-z]\w+", re.I)
_SILENT_H = re.compile(r"(?:hour|honest|honou?r|heir)", re.I)
_UNSURE_H = re.compile(r"(?:histor|herb|homage|habitual|hotel)", re.I)
# "a user", "a one-time job", "a European team"; "an update", "an ugly bug"
_OPENS_LIKE_YOU = re.compile(
    r"(?:one$|once$|eur|euph|ewe|uni(?![nmd])|unidirectional|us(?:e|ab|ag|ua)|util|utopi|ubiquit)",
    re.I,
)
_OPENS_LIKE_UP = re.compile(r"(?:un(?!i|a[nr])|up|ult|umb|urg|urb|ugl|ush|utt)", re.I)
# A consonant a word can open with, and not one to spell out: "sdk", "ssh"
_SAID = re.compile(
    r"(?:[bcdgjkpqtvwyz]|h[aeiouy]|f[aeiouylr]|l[aeiouyl]|m[aeiouyn]|n[aeiouy]|r[aeiouyh]"
    r"|s[aeiouychklmnpqtvw])",
    re.I,
)


def article_for(word: str) -> str:
    """ "a" or "an" before a word, "" when that isn't sure."""
    first = re.match(_WORD, word)
    if first is None:
        return ""
    said, rest = first[0], word[first.end() :]
    if said[0].isdigit():
        # "an 8-week course", "an 11,000-line module", "an 18% cut"; "1,100" can be "eleven hundred"
        digits = re.match(r"\d+", said)
        number = digits[0] if digits else ""
        if number[0] == "8" or number in ("11", "18"):
            return "an"
        return "" if re.match(r"1[18]\d\d$", number) or re.match(r"1,[18]\d\d", word) else "a"
    if _BOTH_WAYS.fullmatch(said):
        return ""
    # "S3" is spelled as "S" is
    letters = re.sub(r"[\d+#]+$", "", said)
    capitals = letters.upper()
    if len(letters) == 1:
        # "an R package", "an x-axis"
        spelled = letters.isupper() or rest[:1] in ("-", "/")
    else:
        # "an npm package", not "a Sr. Engineer role"
        one_case = letters.isupper() or (letters.islower() and rest[:1] != ".")
        spelled = _SPELLED.fullmatch(capitals) is not None or (
            one_case and not re.search(r"[AEIOUY]", capitals)
        )
    if _READ.fullmatch(capitals):
        return "a"
    if spelled:
        return "an" if capitals[0] in _VOWEL_NAMES else "a"
    if letters[:2].isupper():
        if capitals[0] == "U":
            # "a UI", "a UIKit view"; a longer one may be a word
            return "a" if len(letters) <= 3 or capitals[:2] == "UI" else ""
        if capitals[0] in "AEIO":
            return "an"
        return "" if capitals[0] in _VOWEL_NAMES else "a"
    if letters[0] in "hH":
        if _SILENT_H.match(letters):
            return "an"
        return "" if _UNSURE_H.match(letters) else "a"
    if _SAID.match(letters):
        return "a"
    if letters[0] not in "aeiouAEIOU":
        return ""
    if _OPENS_LIKE_YOU.match(letters):
        return "a"
    if letters[0] in "uU":
        return "an" if _OPENS_LIKE_UP.match(letters) else ""
    return "" if letters[:2].casefold() in ("eu", "ew") else "an"


def article_before(text: str) -> str:
    """The article for the words in `text`; by its first letter when the sound isn't sure."""
    return article_for(text) or ("an" if text[:1].casefold() in tuple("aeio") else "a")


# Not "option a or b", "from a to z"
_ARTICLE = re.compile(
    rf"(?<![\w.'’&/+-])(?:^An?|(?<=[.!?:]\s)An?|an?)(?=\s+(?P<next>{_WORD}[^\s]*))"
)
_NO_NOUN = re.compile(
    r"(?:an?|and|n?or|but|is|are|am|was|were|in|on|at|of|as|if|its?|to|into|onto|by|for|from|i|us"
    r"|out|off|over|under|up|until|then|than|that|the|with)[.,;:!?)]*",
    re.I,
)
_QUOTED = re.compile(r"\"[^\"]*\"|“[^”]*”|‘[^’]*’|`[^`]*`")


def right_articles(text: str, names: Sequence[str] = ()) -> str:
    """The text with "a LLM" as "an LLM" and "an user" as "a user". Quotes and `names` ("Build a
    App") stay as they are."""
    kept = [m.span() for m in _QUOTED.finditer(text)]
    for name in names:
        if re.search(r"\ban?\b", name, re.I):
            kept += [m.span() for m in re.finditer(re.escape(name), text, re.I)]

    def put(match: re.Match[str]) -> str:
        if any(start <= match.start() < end for start, end in kept):
            return match[0]
        if _NO_NOUN.fullmatch(match["next"]):
            return match[0]
        right = article_for(match["next"])
        if not right:
            return match[0]
        return right.capitalize() if match[0][0].isupper() else right

    return _ARTICLE.sub(put, text)
