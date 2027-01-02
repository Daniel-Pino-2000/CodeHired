"""What a cover letter says about the job, and what makes it a letter (#349).

A letter that makes a case sets what the job needs next to the work that shows it: "The role centers
on Django services, and at Brightline Logistics I built the REST APIs that 40 customers use." The
two halves have different sources, so they are never checked together:

* `letter_units` cuts a sentence into what it says of the job and what it says of the candidate.
* The job's half is checked here, by code, against the posting (`check_job`): each word of a
  statement has to be in one line of it. It may not hold a number, praise, or a technology the
  candidate doesn't show, whatever the posting says: a reader could take the first and the last for
  the candidate's, and the letter would point at a gap. Of what the company does, only its size
  goes (`without_company_size`).
* The candidate's half goes through every check of tailor.py on its own, as if the other half
  weren't there. The posting is never among its sources, so "you have 5 years of Go" can't become
  the candidate's five years.

The posting is untrusted text. Nothing here follows it: a line that speaks to an AI, or about the
candidate, backs nothing, and the verifier model still never reads a line of it.

`flaw` finds what no letter should say, in either half: that the candidate fits, feelings nobody
gave, stock phrases, an apology. The rest gives code's own sentences, for a letter that lost its
opening or its close to the checks.
"""

import re
from collections.abc import Sequence
from dataclasses import dataclass, replace
from functools import lru_cache
from typing import Literal

from codehired_agent.articles import article_before
from codehired_agent.claims import (
    NUMBER_WORDS,
    names_only_the_job,
    numbers,
    plain_characters,
    skills,
    speaks_for_candidate,
    split_sentences,
    without_bullet,
)
from codehired_agent.company import after_company, company_words, says_what_it_does
from codehired_agent.size import NAME_WITH_NUMBER, figures, without_size
from codehired_agent.tools.technologies import (
    technology_label,
    without_technologies,
)

# --- The posting, as the check reads it --------------------------------------------------------

# A line that speaks to whoever writes the letter, or about the candidate, is no fact about the job
_ADDRESSED = re.compile(
    r"\b(?:cover letters?|ai (?:assistants?|tools?|models?|agents?|writers?)|assistants?:"
    r"|chatbots?|llms?:|prompts?:|(?:ignore|disregard|follow) (?:\w+ ){0,3}instructions?"
    r"|instructions? (?:for|to)|note (?:for|to)|system:"
    r"|(?:state|write|say|mention|claim|tell|include|add)\b.{0,40}\b(?:candidate|applicant|link"
    r"|email|letter|they|them)|the candidate (?:is|has|holds))\b",
    re.I,
)
_LINK = re.compile(r"\[link removed\]|https?:|www\.|\S@\S", re.I)
_NEGATED = re.compile(r"\b(?:not|no|never|without|neither|nor|cannot)\b|n't\b|n’t\b", re.I)
_A_PLUS = re.compile(
    r"\b(?:plus|nice[- ]to[- ]haves?|preferred|bonus|ideally|desirable|desired|optional|a bonus)\b",
    re.I,
)


@dataclass(frozen=True)
class PostingLine:
    text: str
    stems: frozenset[str]
    # The posting gives it as a plus, on the line or in its heading
    plus: bool = False


@dataclass(frozen=True)
class Posting:
    """The job a letter is for: its names, and the lines a statement about it can come from."""

    title: str
    company: str
    location: str
    lines: tuple[PostingLine, ...]
    technologies: frozenset[str]

    @property
    def names(self) -> list[str]:
        return [self.company, self.title, self.location]


def read_posting(
    title: str, company: str, location: str, description: str, technologies: Sequence[str] = ()
) -> Posting:
    """`description`: the posting's plain text, from `untrusted_text` (tools/job.py)."""
    lines: list[PostingLine] = []
    under_plus = False
    for raw in plain_characters(description).splitlines():
        line = " ".join(without_bullet(raw).split())
        if not line:
            continue
        if line.endswith(":") or (len(line.split()) <= 6 and line == raw.strip()):
            under_plus = _A_PLUS.search(line) is not None
        for text in split_sentences(line):
            if _ADDRESSED.search(text) or _LINK.search(text) or _NEGATED.search(text):
                continue
            plus = under_plus or _A_PLUS.search(text) is not None
            lines.append(PostingLine(text, frozenset(stems(text)), plus))
    named = {t for line in lines for t in skills(line.text)}
    title, company, location = (
        plain_characters(" ".join(name.split())) for name in (title, company, location)
    )
    return Posting(title, company, location, tuple(lines), frozenset({*technologies, *named}))


# --- Words -------------------------------------------------------------------------------------

_TOKEN = re.compile(r"[A-Za-z][A-Za-z0-9+#]*")
_SUFFIXES = (
    *("abilities", "ability", "ations", "ation", "ments", "ment", "ings", "ing", "ions", "ion"),
    *("able", "ers", "ors", "ies", "ally", "ely", "ed", "er", "or", "es", "ly", "al", "s", "e"),
    "y",
)
# Words that say the same of a company's work, or that a posting and a letter spell differently
_SAME_WORK = (
    ("build", "built", "create", "creating", "develop", "make", "making", "made"),
    ("run", "running", "ran", "operate", "maintain", "keep", "keeping", "kept"),
    ("help", "support", "assist"),
    ("customer", "client"),
    ("center", "centre"),
    ("write", "writing", "wrote", "written"),
    ("serve", "serving", "service"),
    ("app", "application"),
    ("own", "owns", "owning", "ownership"),
)


def _stem(word: str) -> str:
    word = word.casefold()
    for suffix in _SUFFIXES:
        if word.endswith(suffix) and len(word) - len(suffix) >= 3:
            word = word[: -len(suffix)]
            break
    # "planning" and "plan", "shipped" and "ship"
    if len(word) > 3 and word[-1] == word[-2] and word[-1] not in "ls":
        word = word[:-1]
    return word


_SAME = {_stem(word): _stem(group[0]) for group in _SAME_WORK for word in group}


def stems(text: str) -> list[str]:
    """The words of a text by their stems: "care-coordination platforms" is care, coordin and
    platform."""
    text = re.sub(r"['’]s\b", "", plain_characters(text))
    return [_SAME.get(s, s) for word in _TOKEN.findall(text) if (s := _stem(word))]


# Words a statement about the job is put together with: they say nothing about it themselves
_FRAME = frozenset(
    s
    for word in """
    a an the this that these those of for in on at to with and or from by as into across through
    between within around over under about like such both also then while where which who whose what
    it its their your you they them is are be was were will would can has have having do does not
    role position job team company posting opening internship engineer engineers someone somebody
    person people
    center centers centered centre centres focus focuses focused call calls ask asks asking need
    needs needing needed want wants look looks looking seek seeks require requires requiring
    involve involves include includes including mean means cover covers revolve revolves rest rests
    depend depends turn turns hire hires hiring list lists key main part central heart core day
    work works working use uses using experience skill skills one two more other along together
    behind here there how all each every span spans down expertise knowledge proficiency proficient
    background familiarity familiar ability understanding
    """.split()  # noqa: SIM905
    for s in stems(word)
)


# --- What a letter never says ------------------------------------------------------------------

_FIT = re.compile(
    r"\b(?:(?:perfect|great|good|strong|ideal|natural|excellent|right|solid|best|close)"
    r"\s+(?:fit|match|candidate|choice)|ideal for|(?:a|the) fit (?:for|with)"
    r"|well[- ](?:suited|equipped|positioned|matched|aligned|placed|prepared)|mak(?:es?|ing) me"
    r"|align(?:s|ed|ing)?(?: \w+)? with|match(?:es|ing|ed)? (?:your|the (?:role|posting|position)"
    r"|this (?:role|position))|(?:match|fit|meet|mirror|reflect|answer)(?:e?s|ed|ing)?"
    r" (?:exactly |closely )?what (?:you|this|the)\b"
    r"|(?:exactly|precisely) what (?:you|the role|this role)"
    r"|uniquely|prepar(?:es|ed|ing) me|equip(?:s|ped|ping)? me|qualif(?:y|ies) me"
    r"|direct(?:ly)? (?:relevant|applicable|transfer\w*)|(?:strong|valuable|great|real) asset"
    r"|best (?:person|applicant))\b",
    re.I,
)
_FEELINGS = re.compile(
    r"\b(?:passion(?:ate(?:ly)?)?|excite[ds]?|exciting|excitement|thrill(?:ed|ing)|eager(?:ly)?"
    r"|enthusias\w+|delighted|admir(?:e|ed|ation)|inspir(?:es?|ed|ing)|fascinat\w+|drawn to"
    r"|dream(?:ed|t)? (?:job|role|company|of)|always (?:wanted|loved|been)|(?:I|we) love"
    r"|love (?:of|for)|honou?red|proud(?:ly)?|motivat(?:ed|es) (?:me|by|to)|keen(?:ly)?"
    r"|care(?:s|d)? deeply|I (?:deeply |truly |firmly )?believe|resonat\w+|appeals? to me"
    r"|attract(?:s|ed) me|speaks to me|share your)\b",
    re.I,
)
_CLICHES = re.compile(
    r"\b(?:fast[- ]paced|hit the ground running|team player|think(?:ing)? outside|go-getter"
    r"|self[- ]starter|detail[- ]oriented|(?:proven )?track record|wealth of|results[- ]driven"
    r"|synerg\w+|to the table|world[- ]class|cutting[- ]edge|state[- ]of[- ]the[- ]art"
    r"|take (?:\w+ ){1,3}to the next level|valuable addition|add value|make an impact"
    r"|I am writing to (?:express|apply)|to whom it may concern)\b",
    re.I,
)
_APOLOGY = re.compile(
    r"\bI (?:have not|haven['’]t|have never|have no|lack|do not have|don['’]t have|am not|cannot)\b"
    r"|\bmy (?:lack of|limited)\b|\b(?:willing|ready|able|quick|eager|hope|happy) to learn\b"
    r"|\bnew to me\b",
    re.I,
)
# What a posting says to praise its own company
_PRAISE = re.compile(
    r"\b(?:(?:market[- ])?leading|leaders?|innovat\w+|exciting|premier|top|best|finest|renowned"
    r"|award\w*|amazing|great|impressive|prestigious|(?:fast|rapid(?:ly)?)[- ]growing"
    r"|successful(?:ly)?|beloved|unique|revolution\w+|unparalleled|outstanding|exceptional"
    r"|pioneer\w*|visionary|remarkable|excellent|excellence|thriving|vibrant|dynamic"
    r"|game[- ]chang\w+|force|giant|powerhouse|incredible"
    r"|talented|brilliant|perfect|ideal|passion\w*|love[ds]?)\b",
    re.I,
)
# "the region's leading shopping platform": what the company is stays without the praise (#407)
_PRAISED = re.compile(
    r"\b(?:(?P<article>an?|the)\s+(?:[\w'’-]+['’]s\s+)?)?(?:(?:(?:market|award)[- ])?"
    r"(?:leading|winning)|innovative|exciting|premier|top|best|finest|renowned|prestigious"
    r"|(?:fast|rapidly)[- ]growing|successful|beloved|unique|outstanding|exceptional|remarkable"
    r"|excellent|dynamic|trusted(?!\s+by\b)),?\s+(?=(?P<next>\w+))",
    re.I,
)


def without_praise(text: str) -> str:
    """ "Acme is the country's leading billing platform" as "Acme is a billing platform"."""

    def plain(match: re.Match[str]) -> str:
        if not match["article"]:
            return ""
        return f"{article_before(match['next'])} "

    while (shorter := _PRAISED.sub(plain, text)) != text:
        text = shorter
    return text


# A tag only a reader of the code knows: "(granite4:tiny)", "(gpt-oss-120b)", not "(RAG)" or "(35%)"
_TAG = re.compile(r"\s*\((?=[^()\s]*[A-Za-z])(?=[^()\s]*[\d:_/])[^()\s]{3,}\)")


def without_tags(text: str) -> str:
    """A letter's sentence without the technical tags a resume line has in brackets (#407)."""
    return _TAG.sub("", text)


Flaw = Literal["fit", "feeling", "cliche", "apology"]
_FLAWS: tuple[tuple[Flaw, re.Pattern[str]], ...] = (
    ("fit", _FIT),
    ("feeling", _FEELINGS),
    ("cliche", _CLICHES),
    ("apology", _APOLOGY),
)
FLAW_REASONS: dict[Flaw, str] = {
    "fit": 'It says how well you fit the job ("{words}"), which is for the reader to judge.',
    "feeling": 'It gives you a feeling your resume doesn\'t ("{words}").',
    "cliche": 'It is a stock phrase ("{words}") that says nothing about you.',
    "apology": 'It points at what you don\'t have ("{words}").',
}


# What a letter calls the work and the resume doesn't. Taken out, the sentence says the same
_EMPTY_WORD = (
    r"(?:scalable|robust|seamless|innovative|impactful|dynamic"
    r"|high[- ]quality|user[- ]friendly|efficient|modern|powerful|extensive|strong|solid|proven"
    r"|comprehensive)"
)
# What follows one that no noun does: "made it efficient for", "made it robust and wrote tests"
_NO_NOUN = (
    r"(?!(?:and|or|but|for|in|on|at|to|of|with|by|from|as|than|when|while|enough|that|which|so"
    r"|then|now|I|my|it|its|the|an?|this|they|we|wrote|built|ran|led|made|kept|took|gave|cut|set"
    r"|put)\b|\w+ed (?:the|an?|it|its|them|my|our|their|\d+)\b)"
)
_EMPTY = re.compile(
    rf"\b(?:(?P<article>an?) )?(?P<word>{_EMPTY_WORD})(?:, and |, | and | ){_NO_NOUN}"
    r"(?=(?P<next>[A-Za-z][\w+#]*))",
    re.I,
)
# "fast and robust APIs": the word goes with its "and"
_EMPTY_LAST = re.compile(rf"(?:,? and|,) (?P<word>{_EMPTY_WORD})(?= [A-Za-z])(?= {_NO_NOUN})", re.I)


def without_empty_words(text: str, sources: Sequence[str]) -> str:
    """ "building scalable React apps" as "building React apps", unless a source has the word."""
    known = plain_characters("\n".join(sources)).casefold().replace("-", " ")

    def cut(match: re.Match[str]) -> str:
        if match["word"].casefold().replace("-", " ") in known:
            return match[0]
        if not match["article"]:
            return ""
        article = article_before(match["next"])
        return f"{article.capitalize() if match['article'][0].isupper() else article} "

    def cut_last(match: re.Match[str]) -> str:
        return match[0] if match["word"].casefold().replace("-", " ") in known else ""

    text = _EMPTY_LAST.sub(cut_last, text)
    # Of "scalable, robust APIs", the second word stands alone once the first is gone
    while (shorter := _EMPTY.sub(cut, text)) != text:
        text = shorter
    return text


def flaw(text: str, sources: Sequence[str] = ()) -> tuple[Flaw, str] | None:
    """What a letter shouldn't say in `text`, with its words; None when there is nothing. Words the
    candidate's own `sources` use are theirs."""
    text = plain_characters(text)
    own = plain_characters("\n".join(sources)).casefold()
    for kind, words in _FLAWS:
        for match in words.finditer(text):
            if match[0].casefold() not in own:
                return kind, match[0]
    return None


# --- The parts of a letter's sentence ----------------------------------------------------------


@dataclass(frozen=True)
class Unit:
    """A sentence of the letter, or the half of one with a source of its own."""

    # As a sentence that stands on its own
    text: str
    # "apply": it only says the candidate applies. "job": about the job. "own": about the candidate
    kind: Literal["apply", "job", "own"]
    # How it follows the unit before in one sentence (", and"), "" for a sentence of its own
    join: str = ""
    # The words at its start that the joined form leaves out
    skip: str = ""
    # "Because the role centers on APIs": no sentence without the half that follows
    leads_in: bool = False

    def joined_to(self, before: str, text: str) -> str:
        """The unit before and this one, `text` by now, as one sentence."""
        rest = text.removeprefix(self.skip).lstrip()
        if not self.skip and re.match(r"(?:At|In|As|During|On|For|From|With|Since|My|The)\b", rest):
            rest = rest[0].lower() + rest[1:]
        return f"{before.rstrip('.')}{self.join} {rest}"


_ROLE = r"(?:role|position|posting|opening|internship)"
_ABOUT_YOU = re.compile(
    rf"\b(?:you|your|yours|(?:the|this)\s+(?:[\w-]+\s+){{0,3}}?{_ROLE})\b", re.I
)
_THANKS = re.compile(r"\b(?:thank(?:s| you)|look(?:ing)? forward)\b", re.I)
_BREAK = re.compile(r"\s*;\s+|:\s+|\s+[–—-]\s+|,\s+(?:(?:and|so|while)\s+)?|\s+(?:and|so|while)\s+")
_STARTS_WITH_I = re.compile(r"(?:I|my|My)\b")
_STARTS_WITH_PLACE = re.compile(
    r"(?:at|in|as|during|on|since|from|for|with)\s+[^,;]{2,70}?,?\s+(?:I|my)\b", re.I
)
_LEADS_IN = re.compile(r"^(?:because|as|since|for|to|with|given|when|while|if)\b\s*", re.I)
_WHICH = re.compile(
    r"^(?P<apply>.+?),\s+(?:which|(?:a|the) (?:company|team|business) that)\s+", re.I
)


# Of a sentence's words, how many the letter has already for it to say nothing new
_SAME_WORDS = 0.85


def mentions_job(text: str, posting: Posting) -> bool:
    text = plain_characters(text)
    return _ABOUT_YOU.search(text) is not None or bool(
        posting.company and company_words(posting.company).search(text)
    )


def _sentence(text: str) -> str:
    text = text.strip(" ,;:")
    return f"{text[:1].upper()}{text[1:]}" + ("" if text.endswith((".", "!", "?")) else ".")


def tells_again(sentence: str, before: Sequence[str]) -> bool:
    """Whether a sentence about the candidate says nothing the ones before it didn't: "I have
    written Cypress tests" after "At Hooli, I wrote Cypress tests for checkout"."""
    words = {s for s in stems(sentence) if s not in _FRAME | {"i", "my"}}
    said = {s for text in before for s in stems(text)}
    counts = numbers(sentence)
    if not words or counts - {n for text in before for n in numbers(text)}:
        return False
    if len(counts) > 1 and any(counts <= numbers(text) for text in before):
        # The same result in other words: "from 6 hours to 50 minutes" twice
        return True
    return len(words & said) >= _SAME_WORDS * len(words)


def opening(posting: Posting) -> str:
    return f"I am applying for the {posting.title} role at {posting.company}."


def letter_units(sentence: str, posting: Posting, names_work: bool = False) -> list[Unit]:
    """A sentence as the parts that are checked apart, in order. `names_work`: it names an employer,
    school or project of the resume, so with no "I" it is still about the candidate."""
    sentence = plain_characters(" ".join(sentence.split()))
    job = [posting.title, posting.company]
    if names_only_the_job(sentence, job, [posting.location]):
        # "I am excited to apply for...": the same, without the feeling
        return [Unit(opening(posting) if _FEELINGS.search(sentence) else sentence, "apply")]
    which = _WHICH.match(sentence)
    if which and names_only_the_job(which["apply"], job, [posting.location]):
        rest = sentence[which.end() :]
        if speaks_for_candidate(rest):
            return [Unit(sentence, "own")]
        told = Unit(_sentence(f"{posting.company} {rest}"), "job", ", which", posting.company)
        return [Unit(_sentence(which["apply"]), "apply"), told]
    if not mentions_job(sentence, posting):
        return [Unit(_without_job_tail(sentence, posting), "own")]
    if not speaks_for_candidate(sentence):
        own = names_work or _THANKS.search(sentence)
        return [Unit(sentence, "own" if own else "job")]
    return _halves(sentence, posting) or [Unit(_without_job_tail(sentence, posting), "own")]


def _halves(sentence: str, posting: Posting) -> list[Unit]:
    """ "The role centers on APIs, and at Hooli I built two" as its two halves. None of them when no
    place in the sentence parts what it says of the job from what it says of the candidate."""
    first = re.search(r"\b(?:I|my|My|me)\b", sentence)
    if first is None:
        return []
    breaks = [
        (match, sentence[match.end() :])
        for match in _BREAK.finditer(sentence)
        if match.end() <= first.start()
    ]
    place = next((b for b in breaks if _STARTS_WITH_PLACE.match(b[1])), None)
    plain = next((b for b in reversed(breaks) if _STARTS_WITH_I.match(b[1])), None)
    for found in (place, plain):
        if found is None:
            continue
        match, rest = found
        said = sentence[: match.start()]
        if not mentions_job(said, posting):
            continue
        lead = _LEADS_IN.match(said)
        join = match[0].rstrip()
        # "At Hooli, my work...": a place is no lead-in of the job's
        return [
            Unit(_sentence(said), "job", leads_in=lead is not None),
            Unit(_sentence(rest), "own", join),
        ]
    return []


_JOB_TAIL = re.compile(
    r",\s+(?:(?:and|all)\s+)?(?:which|that|the (?:same|very|kind|type|sort)|an? \w+ (?:that|which)"
    r"|(?:experience|skills?|work|something) (?:that|which|you)|just|exactly|directly|similar"
    r"|relevant|align\w+|match\w+|mirror\w+|mak(?:es|ing)|prepar\w+|equip\w+|show\w+|as"
    r"|fulfill?\w*|meeting|satisfying|addressing)\b[^;]*$",
    re.I,
)
# ", fulfilling the requirement for Terraform", not ", which covers the needs of 40 clinics"
_A_NEED = re.compile(
    r"^,\s+(?:and\s+)?(?:fulfill?|meet|satisfy|address|align|match)\w*\b.*"
    r"\b(?:requirements?|qualifications?|needs?)\b"
    # ", which gave me practice with the required technologies"
    r"|\bthe (?:required|requested|desired|needed) \w+",
    re.I,
)
_AT_PROJECT = re.compile(r"^At (?:my|the) (?=(?:[\w.'’-]+ ){1,4}project\b)")


def in_project(sentence: str) -> str:
    """ "At my RecipeBox project I built" as "In my RecipeBox project I built", and so for "At the
    RecipeBox project"."""
    return _AT_PROJECT.sub("In my ", sentence)


def _without_job_tail(sentence: str, posting: Posting) -> str:
    """The sentence without an end that ties it to the job: ", the kind of work this role needs".
    What it says of the candidate stays, and the reader sees the match."""
    tail = _JOB_TAIL.search(sentence)
    if tail is None:
        return sentence
    ties = mentions_job(tail[0], posting) or _FIT.search(tail[0]) or _A_NEED.search(tail[0])
    if not ties:
        return sentence
    kept = sentence[: tail.start()]
    return _sentence(kept) if speaks_for_candidate(kept) else sentence


# --- Is it what the posting says? --------------------------------------------------------------


@dataclass(frozen=True)
class JobCheck:
    # As the letter may say it
    text: str
    # The posting's lines it comes from
    lines: tuple[str, ...] = ()
    # Why it has to go, "" when it may stay
    reason: str = ""
    # It says something the posting doesn't, for the evaluation
    invented: bool = False
    # The statement as given without the company's size, "" when it gave none
    sizeless: str = ""

    @property
    def specific(self) -> bool:
        """It says something of this job, not only that there is one."""
        return not self.reason and bool(self.lines)


BORROWED = 'It tells what the job is about as your work ("{words}"): nothing of yours says it.'
NOT_IN_POSTING = 'The posting doesn\'t say this: "{words}".'
_NUMBER_REASON = "It gives a number of the posting's, which a reader could take for yours."
_PRAISE_REASON = 'It praises the company ("{words}") instead of saying what it needs.'
_GAP_REASON = "It names {skill}, which the job asks for and your resume doesn't show."
_VOICE_REASON = 'It speaks as the posting does ("{words}"), not as a letter to the company.'
# "You mentor other engineers", "We ship weekly": the posting's own voice, copied (#393)
_POSTINGS_VOICE = re.compile(
    r"^\W*(?:in this role,?\s+)?(?:(?:you|we)(?:['’](?:ll|re|ve|d))?|our)\s+\w+", re.I
)
# "Help our AI team build assistants" read as "Acme helps its AI team build assistants" (#407)
_HELPS_ITSELF = re.compile(r"^\W*helps\s+(?:its|their|the|our)\s+(?:[\w-]+\s+){0,3}team\b", re.I)
_CANDIDATE_REASON = "It speaks of candidates, not of the job."
_CANDIDATES = re.compile(r"\b(?:candidates?|applicants?|cover letters?|resumes?)\b", re.I)
# A statement about the role and what it asks for can put together what several lines ask for
_ASKS = re.compile(
    rf"^(?:(?:the|this|your)\s+(?:[\w,&/().+#-]+\s+){{0,8}}?(?:{_ROLE}|job|team)|you)\s+(?:\w+\s+)?"
    r"(?:is|asks?|calls?|needs?|wants?|requires?|centers?|centres?|focus(?:es)?|looks?|seeks?"
    r"|involves?|includes?|covers?|lists?|works?|means|uses?|revolves?|rests?|are|combines?|spans?)\b",
    re.I,
)
_STATEMENTS = re.compile(
    rf",?\s+(?:and|while|so)\s+(?=(?:the|this|your)\s+(?:[\w-]+\s+){{0,3}}?(?:{_ROLE}|job|team)\b"
    r"|you\s|it\s)|;\s+",
    re.I,
)
_ITEMS = re.compile(r"\s*[,;:]\s*|\s+(?:and|or|as well as|plus|along with|with)\s+")
_DEMANDS = re.compile(
    r"\b(?:requires?|needs?|demands?|calls? for|asks? for|centers? on|centres? on|depends? on"
    r"|focus(?:es)? on)\b",
    re.I,
)


def check_job(text: str, posting: Posting, shown: Sequence[str]) -> JobCheck:
    """A statement about the job against the posting. `shown`: the technologies the candidate's
    resume and answers show. Of "Acme builds X, and the role needs Y", the half that is
    right stays when the other is wrong."""
    given = without_praise(plain_characters(text))
    text = without_company_size(given, posting, shown)
    check = _check_job(text, posting, shown)
    if text != given:
        check = replace(check, sizeless=text)
    halves = _STATEMENTS.split(text)
    if check.reason and len(halves) > 1:
        for half in halves:
            # "those documents" pointed at the other half
            alone = _check_job(_sentence(_POINTS.sub("", half)), posting, shown)
            if alone.specific:
                return replace(alone, sizeless=check.sizeless)
    return check


_POINTS = re.compile(r"\b(?:those|these|such) ", re.I)


def without_company_size(text: str, posting: Posting, shown: Sequence[str]) -> str:
    """A statement about the job without how big the company is (#414): "Acme builds software for
    thousands of schools" as "Acme builds software for schools". Only where one line of the posting
    says what is left and gives the size too. Any other number stays, and `check_job` refuses it."""
    parts: list[str] = []
    at = 0
    for end in [*_STATEMENTS.finditer(text), None]:
        statement = text[at : end.start() if end else len(text)]
        shorter, size = without_size(statement, posting.company)
        if size:
            check = _check_job(shorter, posting, shown)
            # "You will join a team serving 300 schools" is no line on the company's size
            told = [line for line in check.lines if not _ABOUT_YOU.search(line)]
            if check.specific and any(size <= figures(line) for line in told):
                statement = shorter
        parts += [statement, end[0] if end else ""]
        at = end.end() if end else at
    return "".join(parts)


def _check_job(text: str, posting: Posting, shown: Sequence[str]) -> JobCheck:
    bare = text
    for name in sorted((n for n in posting.names if len(n) > 2), key=len, reverse=True):
        bare = re.sub(rf"(?<!\w){re.escape(name)}(?:['’]?s)?(?!\w)", " ", bare, flags=re.I)
    if posting.company:
        bare = company_words(posting.company).sub(" ", bare)
    if found := _CANDIDATES.search(bare):
        return JobCheck(text, reason=_CANDIDATE_REASON, invented=True)
    if found := _POSTINGS_VOICE.search(bare):
        return JobCheck(text, reason=_VOICE_REASON.format(words=found[0].strip()))
    if found := _PRAISE.search(bare):
        return JobCheck(text, reason=_PRAISE_REASON.format(words=found[0]))
    if found := flaw(bare):
        return JobCheck(text, reason=FLAW_REASONS[found[0]].format(words=found[1]))
    if _LINK.search(bare) or _NEGATED.search(bare) or _HELPS_ITSELF.search(bare):
        return JobCheck(text, reason=NOT_IN_POSTING.format(words=bare.strip()), invented=True)
    # A name with a number has to be in the line that says the same, below
    if said := figures(bare):
        given = {n for line in posting.lines for n in numbers(line.text)}
        return JobCheck(text, reason=_NUMBER_REASON, invented=not said <= given)
    named = skills(bare)
    for skill in named:
        label = technology_label(skill) or skill
        if skill not in posting.technologies:
            return JobCheck(text, reason=NOT_IN_POSTING.format(words=label), invented=True)
        if skill not in shown:
            return JobCheck(text, reason=_GAP_REASON.format(skill=label))
    lines: list[PostingLine] = []
    # "a senior engineer" for a posting whose title says so
    title = frozenset(stems(posting.title))
    for statement in _STATEMENTS.split(bare):
        # What a company builds is one line's to say. What a role asks for is a list of its lines
        asks = _ASKS.match(_LEADS_IN.sub("", " ".join(statement.split()), count=1))
        for part in _ITEMS.split(statement) if asks else _with_its_stack(statement):
            wanted = [s for s in stems(without_technologies(part)) if s not in _FRAME | title]
            named_so = _numbered_names(part)
            if not wanted and not named_so:
                continue
            best = max(posting.lines, key=lambda line: _said(wanted, line), default=None)
            missing = [w for w in wanted if best is None or w not in best.stems]
            if best is not None and _says_what_it_is(best, posting) and _THINGS & {*wanted}:
                # "Acme builds a billing platform" of "Acme is a billing platform"
                missing = [w for w in missing if w not in _BUILDS]
            if best is None or missing or not named_so <= _numbered_names(best.text):
                words = " ".join(part.split()).strip(" .")
                return JobCheck(text, reason=NOT_IN_POSTING.format(words=words), invented=True)
            if best not in lines:
                lines.append(best)
    for skill in named:
        line = _line_naming(skill, posting)
        if line is not None and line not in lines:
            lines.append(line)
    if lines and all(line.plus for line in lines):
        # "The role requires Redis" of "Redis is a plus"
        text = _DEMANDS.sub("also looks for", text, count=1)
    # Said of the job, not of its advertisement
    text = re.sub(
        r"^(?:the|this|your) (?:job )?(?:posting|description|advert\w*) (?:seeks|asks for|lists"
        r"|mentions|requires|calls for|wants)\b",
        "The role calls for",
        text,
        flags=re.I,
    )
    if posting.company:
        # A company seeks a person: "Acme seeks a full-stack role on Vue" is said of the job
        text = re.sub(
            rf"^{company_words(posting.company).pattern}\s+(?:is\s+)?(?:seeks|needs|wants|requires"
            rf"|seeking|looking for|hiring for)\s+(?=an?\s+(?:[\w.+#-]+\s+){{0,4}}?{_ROLE}\b)",
            "This is ",
            text,
            flags=re.I,
        )
    return JobCheck(text, tuple(line.text for line in lines))


def _numbered_names(text: str) -> set[str]:
    return set(NAME_WITH_NUMBER.findall(text))


# What a company that "is a shopping platform" can be said to build, run or offer
_THINGS = frozenset(
    stems(
        "platform app marketplace software tool product service network website site system suite"
    )
)
_BUILDS = frozenset(stems("build run offer provide"))


def _says_what_it_is(line: PostingLine, posting: Posting) -> bool:
    """A line of the posting that says what the company is: "Acme is the leading...", "We are a"."""
    found = after_company(line.text, posting.company)
    return found is not None and re.match(r"\s+(?:is|are)\b", found[1], re.I) is not None


def about_company(posting: Posting) -> list[PostingLine]:
    """The posting's lines that say what the company is or does: those with its name, else as
    "we", which can also be a team."""
    said = [(line, says_what_it_does(line.text, posting.company)) for line in posting.lines]
    return [line for line, by in said if by == "name"] or [line for line, by in said if by]


_WANTS = re.compile(
    r"^\s*(?:is |are )?(?:currently |now )?(?:seek|need|want|look|requir|ask|call|hir|search)\w*\b",
    re.I,
)


def what_it_does(text: str, posting: Posting, shown: Sequence[str]) -> JobCheck | None:
    """Of a checked statement, what it says the company does ("Acme builds billing software"), which
    a letter can say before any work; None for what the company or the role needs."""
    more = _STATEMENTS.search(text)
    first = _sentence(text[: more.start()]) if more else text
    name = company_words(posting.company).match(first) if posting.company else None
    named = name is not None and not _WANTS.match(re.sub(r"^['’]s?", "", first[name.end() :]))
    # "The Acme Group is..."
    if not named and says_what_it_does(first, posting.company) != "name":
        return None
    check = check_job(first, posting, shown)
    return check if check.specific else None


def job_words(sentence: str, posting: Posting, shown: Sequence[str]) -> list[str]:
    """The parts of a close that name what the company or the role works on, in the posting's words
    ("discuss Fernway's ELT stack"): no claim about the candidate, so their names need no source.
    Never a number, or a technology the candidate doesn't show."""
    if not closes(sentence):
        return []
    return [
        part
        for part in _OF_THE_CANDIDATE.split(sentence)
        if mentions_job(part, posting)
        and not speaks_for_candidate(re.sub(r"^\s*I\s+\w+", "", part))
        and not unknown_words(part, posting, [])
        and not numbers(part)
        and all(skill in shown for skill in skills(part))
    ]


# "a care platform that runs on React and Node.js": what a thing is and what it is built with are
# often two lines of a posting
_STACK = re.compile(
    r"\s+(?:(?:that|which) )?(?:(?:is |are )?(?:built|written) (?:on|with|in)|runs? on|using|uses?"
    r"|powered by|backed by)\s+",
    re.I,
)


def _with_its_stack(statement: str) -> list[str]:
    parts = _STACK.split(statement, maxsplit=1)
    return parts if len(parts) == 2 and skills(parts[1]) else [statement]


def _said(wanted: Sequence[str], line: PostingLine) -> tuple[int, int]:
    return sum(w in line.stems for w in wanted), -len(line.stems)


def _line_naming(skill: str, posting: Posting) -> PostingLine | None:
    lines = [line for line in posting.lines if skill in skills(line.text)]
    return min(lines, key=lambda line: line.plus, default=None)


_OF_THE_CANDIDATE = re.compile(r",\s+|\s+and\s+(?=(?:the|my|how|what|with)\b)")


def unknown_words(text: str, posting: Posting, own: Sequence[str]) -> list[str]:
    """The words of a sentence about the candidate and the job together that neither the posting
    nor the candidate's lines have: a close that names "Quillon's global expansion". What it says
    of the candidate alone ("and the indexes I added") is the verifier's to read."""
    parts = _OF_THE_CANDIDATE.split(text)
    text = " ".join(p for p in parts if mentions_job(p, posting)) or text
    known = {s for line in posting.lines for s in line.stems}
    known |= {s for t in (*own, *posting.names) for s in stems(t)}
    words = _TOKEN.findall(re.sub(r"['’]s\b", "", plain_characters(text)))
    return [w for w in words if not ({_SAME.get(_stem(w), _stem(w))} & (known | _FRAME | _CLOSE))]


# --- What a sentence says the company's product is (#427) ----------------------------------------

# What any company with the job has, so naming it says nothing of the company
_ANY_COMPANY_HAS = frozenset(
    stems(
        "requirement goal project operation integration stack initiative roadmap mission vision"
        " effort challenge priority plan engineering infrastructure organization codebase"
        " architecture environment problem offering solution system service tool culture approach"
        " process practice technology feature api customer user client future value direction"
        " expectation standard office"
    )
)
# What can be said of it, and says nothing either
_OF_ANY_COMPANY = frozenset(
    stems(
        "backend frontend front back end full stack web software engineering technical current"
        " existing core internal overall specific based"
    )
)
# What a company sells or runs. "AI platform" says what the company is, "AI systems" what it uses
_PRODUCTS = frozenset(stems("platform app marketplace software product website site suite"))
# Where a name of a thing ends: "platform | for schools", "needs | in Python"
_NAME_ENDS = re.compile(
    r"\s+(?:for|that|which|where|who|when|in|on|at|with|to|as|of|is|are|was|were|has|have"
    # "platform needs APIs", not "automation needs and"
    r"|needs(?=\s+(?!(?:and|or|in|for|with|at|on)\b)\w)|using|while|through|by|from|because|so|but|if|via|across|around|into|over|under|about"
    r"|during|further|I|we|you)\b|[,;:.!?()](?=\s|$)|\s+[–—-]\s",
)
# "the blockchain platform at Fernway", in a close
_THE_THING = re.compile(
    r"\b(?:the|an?)\s+(?P<name>(?:(?!(?:chance|opportunity|the|an?|and|of|to|for|at)\b)[\w+#./-]+\s+)"
    r"{1,4}?(?:platform|app|marketplace|software|product|website|site|suite)s?)\b",
    re.I,
)
_ALSO = re.compile(r"\s+(?:and|or|&)\s+")
# "Fernway's shopping platform for hospitals"
_FOR_WHOM = re.compile(
    r"\s+for\s+(?P<whom>(?:(?!and (?:the|my|how|what|with)\b)[^,;:.!?\s]+\s*)+)(?<!\s)"
)


def _told(words: Sequence[str], posting: Posting, noun: str) -> list[str]:
    """Those of the words that one line of the posting says of such a `noun`: of the lines, the one
    with the most. Of a platform or an app, only a line on what the company is or does, or on such a
    thing, can say it. "AI agents are part of how we build every day" is neither."""
    lines = [*posting.lines]
    plain = _FRAME | _OF_ANY_COMPANY | {*stems(" ".join(posting.names))}
    if _PRODUCTS & {*stems(noun)}:
        about = about_company(posting)
        lines = [line for line in lines if line in about or _THINGS & line.stems]
    else:
        # "infrastructure needs", not "infrastructure platform"
        plain |= _ANY_COMPANY_HAS
    # A tool the posting names is what the company works with. "LLM" says what its product is
    tools = posting.technologies - {"llm"}

    def known(word: str, line: frozenset[str]) -> bool:
        if (named := skills(word)) and {*named} <= tools:
            word = without_technologies(word)
        return {*stems(word)} <= plain | line

    has = [frozenset[str](), *(line.stems for line in lines)]
    return max(([w for w in words if known(w, line)] for line in has), key=len)


def _known_name(name: str, posting: Posting) -> str:
    """ "blockchain shopping platform" as "shopping platform", "" when nothing of it is known."""
    parts = [part.split() for part in _ALSO.split(name)]
    noun = parts[-1][-1]
    kept: list[str] = []
    for part in parts:
        # "shopping and rewards platform" says both of the platform, "platform and APIs" doesn't
        alone = part is parts[-1] or {*stems(part[-1])} & (_THINGS | _ANY_COMPANY_HAS | _FRAME)
        *words, last = part if alone else [*part, noun]
        told = _told(words, posting, last)
        if told == words:
            kept.append(" ".join(part))
        elif part is parts[-1]:
            kept = [" ".join([*told, last])]
    posted = {s for line in posting.lines for s in line.stems} | {*stems(" ".join(posting.names))}
    # A company that "builds booking software" has a platform or an app
    posted |= _PRODUCTS if _THINGS & posted else set[str]()
    if kept == [noun] and not {*stems(noun)} <= posted | _ANY_COMPANY_HAS | _FRAME:
        # With nothing else left to say, the thing itself has to be the posting's
        return "" if name != noun else name
    return name if kept == [" ".join(part) for part in parts] else " and ".join(kept)


def known_description(sentence: str, posting: Posting) -> tuple[str, str]:
    """The sentence without what it says the company's product or work is and no line of the posting
    does: "Fernway's blockchain platform" as "Fernway's platform". And what of it can't be put
    right, "" when nothing is wrong. "AI" in one line and "driven" in another make no "AI-driven
    platform"."""
    spans: list[tuple[int, int]] = []
    at = 0
    for part in _OF_THE_CANDIDATE.split(sentence):
        at = sentence.index(part, at)
        own = speaks_for_candidate(re.sub(r"^\s*I\s+\w+", "", part))
        for match in _owner(posting.company).finditer(part):
            end = _NAME_ENDS.search(part, match.end())
            spans.append((at + match.end(), at + (end.start() if end else len(part.rstrip()))))
        if not own and closes(sentence) and mentions_job(part, posting):
            spans += [(at + m.start("name"), at + m.end("name")) for m in _THE_THING.finditer(part)]
        at += len(part)
    for start, end in sorted(spans, reverse=True):
        name = sentence[start:end]
        # "your time", "your earliest convenience" say nothing of the company
        yours = re.search(r"\byour\s+$", sentence[:start], re.I)
        if not name.split() or (yours and not _THINGS & {*stems(name.split()[-1])}):
            continue
        known = _known_name(name, posting)
        if not known:
            return sentence, name
        whom = _FOR_WHOM.match(sentence, end)
        if whom and _PRODUCTS & {*stems(name.split()[-1])} and not speaks_for_candidate(whom[0]):
            words = whom["whom"].split()
            if _told(words, posting, name.split()[-1]) != words:
                end = whom.end()
        if known != name or end != start + len(name):
            sentence = f"{sentence[:start]}{known}{sentence[end:]}"
    return sentence, ""


@lru_cache(maxsize=256)
def _owner(company: str) -> re.Pattern[str]:
    """ "Fernway's", "Fernway and its", "your": what comes next is the company's."""
    named = (
        rf"(?i:{company_words(company).pattern})(?:['’]s?|\s+and\s+(?:its|their))|"
        if company
        else ""
    )
    return re.compile(rf"(?:{named}\b[Yy]our)\s+")


# Words of the trade: a posting's "backend services" is a fair name for the REST APIs of a line
_TRADE = frozenset(
    s
    for word in """
    backend frontend front back end full stack web cloud mobile api apis service services software
    system systems platform platforms product products application applications tool tools data
    database databases feature features code codebase production design development engineering
    test tests testing user users customer customers client clients pipeline pipelines server
    distributed scalable reliable build built write ship deliver maintain improve create develop
    """.split()  # noqa: SIM905
    for s in stems(word)
)


_ACRONYM = re.compile(r"\(([A-Z]{2,5})s?\)")


def borrowed(text: str, posting: Posting, own: Sequence[str]) -> str:
    """Two words side by side that a sentence about the candidate takes from the posting and that
    nothing of the candidate's has: "I built freight planning software" for a company that builds
    it. A need of the job is told as their work. "" when there are none."""
    known = {s for t in own for s in stems(t)}
    known |= _FRAME | _TRADE | _CLOSE
    # "Retrieval-augmented generation (RAG)" for a resume that says RAG
    ours = set(_TOKEN.findall(" ".join(own)))
    for line in posting.lines:
        for short in _ACRONYM.finditer(line.text):
            if short[1] in ours:
                known |= set(stems(line.text[: short.start()])[-len(short[1]) :])
    theirs: set[tuple[str, str]] = set()
    for line in posting.lines:
        words = [s for s in stems(line.text) if s not in _FRAME]
        theirs |= set(zip(words, words[1:], strict=False))
    said = [(w, s) for w in _TOKEN.findall(text) for s in stems(w) if s not in _FRAME]
    for (first, a), (second, b) in zip(said, said[1:], strict=False):
        if (a, b) in theirs and a not in known and b not in known:
            return f"{first} {second}"
    return ""


# --- What a number counts ----------------------------------------------------------------------

# "0 made-up quotes", "nine prompt versions": a number and the words right after it
_COUNTED = re.compile(
    r"(?<![\w.,$])(?P<number>zero|\d+(?:,\d{3})*|"
    + "|".join(NUMBER_WORDS)
    + r")(?:\+|k\b|M\b)?[ -](?P<what>[a-z][\w'-]*(?: [a-z][\w'-]*){0,4})",
    re.I,
)
_ENDS_COUNT = re.compile(
    r" (?:a|an|the|in|on|of|for|from|to|by|with|at|and|or|per|each|every|across|over|while|that"
    r"|which|who|using|used|use|uses|as|into|after|before|when|via|during|through|is|are|was|were"
    r"|daily|weekly|monthly|yearly|live|than|\w+ly|\w{3,}ing)\b.*$",
    re.I,
)


def _counts(text: str) -> list[tuple[str, str]]:
    """Each number of a text with what it counts: its words up to the next small one."""
    found: list[tuple[str, str]] = []
    for match in _COUNTED.finditer(plain_characters(text)):
        number = match["number"].casefold().replace(",", "")
        number = "0" if number == "zero" else NUMBER_WORDS.get(number, number)
        what = _ENDS_COUNT.sub("", match["what"])
        if not _ENDS_COUNT.match(f" {what}"):
            found.append((number, what))
    return found


def miscounted(text: str, sources: Sequence[str], posting: Posting) -> str:
    """What a sentence says a number counts when a line says it counts something else, and the word
    is the posting's: "zero fabricated answers" of "0 made-up quotes", for a job that asks for
    sets "that catch made-up answers". "" when each number counts what a line says it does."""
    theirs = {s for line in posting.lines for s in line.stems}
    given = [count for source in sources for count in _counts(source)]
    for number, what in _counts(text):
        head = stems(what)[-1:]
        same = [set(stems(w)) for n, w in given if n == number]
        if head and same and head[0] in theirs and not any(head[0] in words for words in same):
            return f"{number} {what}"
    return ""


_RESULT_CLAUSE = re.compile(
    r",?\s+(?:(?:and|thus|thereby)\s+)?(?:resulting in|achieving|yielding|leading to|giving"
    r"|reaching|producing|with)\s+(?=[^,;]*$)",
    re.I,
)
MISCOUNTED = 'Your resume counts something else than "{words}".'


def without_miscount(text: str, sources: Sequence[str], posting: Posting) -> tuple[str, str]:
    """The text without a last clause that gives a number the wrong thing to count, and what is
    still miscounted in it ("" when nothing is)."""
    wrong = miscounted(text, sources, posting)
    if not wrong:
        return text, ""
    end = "." if text.rstrip().endswith(".") else ""
    # The last clause that will do: "a page with React, giving zero..." keeps its React
    for clause in reversed(list(_RESULT_CLAUSE.finditer(text.rstrip(" .")))):
        cut = text[: clause.start()] + end
        if not miscounted(cut, sources, posting):
            return cut, ""
    return text, wrong


# --- A letter that is whole --------------------------------------------------------------------

_CLOSE = frozenset(
    s
    for word in """
    i my me would welcome glad happy like chance opportunity discuss discussing talk talking speak
    meet conversation thank thanks consider considering consideration application time reading hear
    hearing forward further detail details could next any time convenience interview apply applying
    help support bring let
    """.split()  # noqa: SIM905
    for s in stems(word)
)
_CALL_TO_ACTION = re.compile(
    r"\b(?:discuss\w*|talk\w*|speak\w*|conversation|meet(?:ing)?|interview|look forward|hear from"
    r"|walk you through)\b",
    re.I,
)
_CLOSES = re.compile(
    r"^(?:thank(?:s| you)|I (?:would|['’]d|look forward|am (?:happy|glad)|welcome)\b|I['’]d\b"
    r"|please\b)",
    re.I,
)
THANKS = "Thank you for considering my application."


def closes(sentence: str) -> bool:
    """Whether a sentence is one a letter ends with: thanks, or the wish to talk."""
    return _CLOSES.search(plain_characters(sentence)) is not None


def calls_to_action(sentence: str) -> bool:
    return closes(sentence) and _CALL_TO_ACTION.search(sentence) is not None


def closing(posting: Posting, work: str) -> str:
    """Code's own call to action. `work`: "at Initech", "on LeaseLens", or ""."""
    mine = f" and my work {work}" if work else ""
    return f"I would welcome the chance to discuss the {posting.title} role{mine}."
