"""How good a kept cover letter is (#349), counted by code: whether it says something of this job
that the posting backs, how much of it is the resume again, how its sentences open, what no letter
should say, its length, and whether it has an opening, a body and a close, all in full sentences
(#393).

A count is no reader: `docs/agent_eval.md` also keeps what a person found in the letters. It can be
run on letters written before these rules, which is how "before" and "after" are compared. It
also decides which of two letters a user sees (letter_rewrite.py, #407)."""

import re
from collections.abc import Sequence
from dataclasses import dataclass
from difflib import SequenceMatcher

from codehired_agent.claims import (
    names_only_the_job,
    numbers,
    plain_characters,
    speaks_for_candidate,
    split_sentences,
    without_bullet,
)
from codehired_agent.letters import (
    Posting,
    calls_to_action,
    check_job,
    closes,
    flaw,
    letter_units,
    what_it_does,
)
from codehired_agent.sentences import Whole, claims_an_audience, whole_sentence

# The length to aim for, when the resume has that much to say
SHORTEST, LONGEST = 200, 350
# Of a sentence's words, in their order, how many a resume line has for it to be a copy
_COPIED = 0.8
_PLACE = re.compile(r"^(?:At|In|On|As|For|During|From)\b[^,]{2,60},\s+")
_WORDS = re.compile(r"[a-z0-9]+(?:[.+#%-][a-z0-9]+)*")


@dataclass(frozen=True)
class LetterQuality:
    sentences: int
    words: int
    # Statements about the job that the posting backs, and those that say what it doesn't
    about_job: int
    invented: tuple[str, ...]
    # Sentences about the candidate's work, and those that are a line of the resume again
    about_work: int
    copies: tuple[str, ...]
    # Sentences that read like a resume: a colon, a bracket, a heap of numbers (#407)
    listed: tuple[str, ...]
    # Whether it says what the company is or does
    about_company: bool
    # Sentences that open with the same word as the one before
    same_opening: int
    # Claims of fit, feelings, stock phrases, apologies, and about the job, praise and gaps
    flaws: tuple[str, ...]
    # No full sentences ("I built the API in Go; token login, 18 tests, CI."), and those that say
    # "real users" where no line does (#393)
    incomplete: tuple[str, ...]
    # It names the job in its first paragraph, tells work, and ends with a call to action
    whole: bool

    @property
    def copied(self) -> int:
        return len(self.copies)

    @property
    def in_range(self) -> bool:
        return SHORTEST <= self.words <= LONGEST


def _words(text: str) -> list[str]:
    return _WORDS.findall(plain_characters(text).casefold())


def is_copy(sentence: str, lines: Sequence[str]) -> bool:
    """Whether a sentence is a resume line with "At X, I" in front."""
    said = _words(re.sub(r"^I\s+(?:also\s+)?", "", _PLACE.sub("", sentence)))
    if len(said) < 5:
        return False
    for line in lines:
        told = _words(without_bullet(line))
        blocks = SequenceMatcher(None, said, told, autojunk=False).get_matching_blocks()
        if sum(b.size for b in blocks) >= _COPIED * len(said):
            return True
    return False


# More numbers than this in a sentence and a reader takes in none of them
_MOST_NUMBERS = 3


def reads_like_a_list(sentence: str) -> bool:
    """ "I rewrote the page in React (9 screens); load time fell...": notes, not a sentence."""
    return bool(re.search(r"[()]|:\s", sentence)) or len(numbers(sentence)) > _MOST_NUMBERS


def letter_quality(
    letter: Sequence[str], posting: Posting, lines: Sequence[str], shown: Sequence[str]
) -> LetterQuality:
    """`lines`: the resume's lines and the answers. `shown`: the technologies they name."""
    sentences = [s for paragraph in letter for s in split_sentences(paragraph)]
    names = [posting.title, posting.company]
    about_job, about_work, about_company = 0, 0, False
    copies: list[str] = []
    listed: list[str] = []
    invented: list[str] = []
    flaws: list[str] = []
    incomplete: list[str] = []
    for sentence in sentences:
        if found := flaw(sentence, lines):
            flaws.append(found[1])
        sentence = " ".join(sentence.split())
        # "AWS in production" of the job is the posting's to say
        own = [u.text for u in letter_units(sentence, posting) if u.kind == "own"]
        if whole_sentence(sentence, lines, posting.names) != Whole(sentence) or any(
            claims_an_audience(text, lines) != (text, "") for text in own
        ):
            incomplete.append(sentence)
        for unit in letter_units(sentence, posting):
            if unit.kind == "job":
                check = check_job(unit.text, posting, shown)
                if check.sizeless:
                    # The checks cut the company's size (#414): a letter that gives it has a fault
                    flaws.append(unit.text)
                    continue
                about_job += check.specific
                about_company |= what_it_does(unit.text, posting, shown) is not None
                if check.invented:
                    invented.append(unit.text)
                elif check.reason and unit.text not in flaws:
                    # The posting's praise or numbers, or a gap
                    flaws.append(unit.text)
            elif unit.kind == "own" and not closes(unit.text) and speaks_for_candidate(unit.text):
                about_work += 1
                if is_copy(unit.text, lines):
                    copies.append(unit.text)
                if reads_like_a_list(unit.text):
                    listed.append(unit.text)
    first = split_sentences(letter[0]) if letter else []
    opens = [(_words(s) or [""])[0] for s in sentences]
    return LetterQuality(
        sentences=len(sentences),
        words=sum(len(p.split()) for p in letter),
        about_job=about_job,
        invented=tuple(invented),
        about_work=about_work,
        copies=tuple(copies),
        listed=tuple(listed),
        about_company=about_company,
        same_opening=sum(a == b for a, b in zip(opens, opens[1:], strict=False)),
        flaws=tuple(flaws),
        incomplete=tuple(incomplete),
        whole=any(names_only_the_job(s, names, [posting.location]) for s in first)
        and about_work > 0
        and any(calls_to_action(s) for s in split_sentences(letter[-1])),
    )
