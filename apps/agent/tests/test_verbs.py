"""The verb of a cited line in place of one it doesn't use (#330). Every resume line is made up."""

import itertools

import pytest

from codehired_agent.claims import Source
from codehired_agent.verbs import (
    _BY_WORD,  # pyright: ignore[reportPrivateUsage]
    _REGULAR,  # pyright: ignore[reportPrivateUsage]
    _STRONG,  # pyright: ignore[reportPrivateUsage]
    _VERBS,  # pyright: ignore[reportPrivateUsage]
    own_verbs,
)


def corrected(text: str, *lines: str, project: str = "") -> str | None:
    sources = [Source(f"b{n}", "resume", line) for n, line in enumerate(lines)]
    found = own_verbs(text, sources, {s.id: project for s in sources} if project else None)
    return found.text if found else None


@pytest.mark.parametrize(
    ("text", "line", "expected"),
    [
        # One of two joined verbs goes
        (
            "I built and shipped a booking app.",
            "Shipped a booking app",
            "I shipped a booking app.",
        ),
        ("I shipped and built a booking app.", "Shipped a booking app", "I shipped a booking app."),
        ("Built & shipped a booking app", "Shipped a booking app", "Shipped a booking app"),
        ("Built/shipped a booking app", "Shipped a booking app", "Shipped a booking app"),
        # Or of several
        (
            "I built, tested, and shipped a booking app.",
            "Tested and shipped a booking app",
            "I tested and shipped a booking app.",
        ),
        (
            "I built, tested, documented and shipped a booking app.",
            "Built, tested and shipped a booking app",
            "I built, tested and shipped a booking app.",
        ),
        # The line's own verb takes the place of the only one
        (
            "I built Django APIs for billing.",
            "Wrote Django APIs for billing",
            "I wrote Django APIs for billing.",
        ),
        ("I built CI pipelines.", "Set up CI pipelines in Jenkins", "I set up CI pipelines."),
        (
            "I built the search index.",
            "Worked on the search index",
            "I worked on the search index.",
        ),
        ("I wrote the search index.", "Rebuilt the search index", "I rebuilt the search index."),
        # Adverbs stay with their verb
        ("I also built and shipped an app.", "Shipped an app", "I also shipped an app."),
        ("I built and then shipped an app.", "Shipped an app", "I shipped an app."),
        ("I built and successfully shipped an app.", "Built an app", "I built an app."),
        # Every tense
        ("I've built and shipped an app.", "Shipped an app", "I've shipped an app."),
        ("I have built an app.", "Wrote an app", "I have written an app."),
        ("I had written an app.", "Took over an app", "I had taken over an app."),
        ("I am building and shipping an app.", "Ship an app", "I am shipping an app."),
        ("I build and ship an app.", "Shipped an app", "I ship an app."),
        ("Building and shipping an app", "Shipped an app", "Shipping an app"),
        (
            "I was responsible for building and shipping an app.",
            "Shipped an app",
            "I was responsible for shipping an app.",
        ),
        # The passive, in the sentence and in the line
        (
            "The app was built and shipped in 2024.",
            "Shipped the app",
            "The app was shipped in 2024.",
        ),
        ("I built and shipped the app.", "The app was shipped in 2024", "I shipped the app."),
        (
            "I built and shipped a Kotlin app.",
            "TripDeck, a Kotlin app shipped to 400 users",
            "I shipped a Kotlin app.",
        ),
        # Help stays help
        ("I helped build and ship the app.", "Helped ship the app", "I helped ship the app."),
        ("I helped build the app.", "Helped to test the app", "I helped test the app."),
        # A bigger role joined to what the line says goes, and the line's word stays
        ("I designed and built the API.", "Built the API", "I built the API."),
        ("Led and shipped the API", "Shipped the API", "Shipped the API"),
        # The clause that is wrong, and only that one
        (
            "I wrote the docs and built the API.",
            "Wrote the docs and shipped the API",
            "I wrote the docs and shipped the API.",
        ),
        # The team is still named
        (
            "I built and shipped the API with a team of four.",
            "Shipped the API with a team of four",
            "I shipped the API with a team of four.",
        ),
        # Typographic characters stay as written
        (
            "I’ve built and shipped a full\u2011stack app.",
            "Shipped a full-stack app",
            "I’ve shipped a full\u2011stack app.",
        ),
    ],
)
def test_the_sentence_says_what_the_line_does(text: str, line: str, expected: str) -> None:
    assert corrected(text, line) == expected


@pytest.mark.parametrize(
    ("text", "line", "expected"),
    [
        (
            "In my TripDeck project, I built and shipped a Kotlin app that plans trips.",
            "Shipped a Kotlin app that plans trips to Google Play",
            "In my TripDeck project, I shipped a Kotlin app that plans trips.",
        ),
        (
            "I built and shipped TripDeck, a Kotlin app for trip planning.",
            "Shipped a Kotlin app for trip planning",
            "I shipped TripDeck, a Kotlin app for trip planning.",
        ),
        # The line has no need to name its project
        (
            "I built and shipped TripDeck to 400 users.",
            "Shipped to 400 users on Google Play",
            "I shipped TripDeck to 400 users.",
        ),
        (
            "I built TripDeck and shipped it to 400 users.",
            "Shipped to 400 users on Google Play",
            "I shipped TripDeck to 400 users.",
        ),
        # But one about a part of it isn't about the project
        ("I built and shipped TripDeck.", "Shipped push notifications", None),
        ("I built and shipped TripDeck.", "Shipped the TripDeck widget", None),
        ("I built and shipped TripDeck.", "Shipped docs to the wiki", None),
    ],
)
def test_a_project_is_known_by_its_name(text: str, line: str, expected: str | None) -> None:
    assert corrected(text, line, project="TripDeck") == expected


@pytest.mark.parametrize(
    ("text", "line"),
    [
        # A bigger role never gets a smaller word in its place
        ("I led the billing API.", "Shipped the billing API"),
        ("I managed the billing API.", "Maintained the billing API"),
        ("I owned the billing API.", "Built the billing API"),
        ("I designed the billing API.", "Built the billing API"),
        ("Architected the billing API", "Implemented the billing API"),
        ("I designed and built the billing API.", "Wrote the billing API"),
        ("I led and shipped the billing API.", "Helped ship the billing API"),
        ("I led the billing API.", "Contributed to the billing API"),
        # Shared work, and work of others
        ("I built and shipped the billing API.", "Helped ship the billing API"),
        ("I built and shipped the billing API.", "Shipped the billing API with a team of four"),
        ("I built and shipped the billing API.", "Platform team shipped the billing API"),
        ("I built and shipped the billing API.", "Part of the team that shipped the billing API"),
        ("I built and shipped the billing API.", "Read the billing API another team shipped"),
        ("I built and shipped the billing API.", "The billing API, shipped by the vendor"),
        ("I built and shipped the billing API.", "Co-built the billing API"),
        ("I built and shipped the billing API.", "Compared the billing API shipped in 2019"),
        ("I built and shipped the billing API.", "Read the billing API released in 2019"),
        ("I built and shipped the billing API.", "The billing API was shipped by the vendor"),
        ("I built and shipped the billing API.", "The billing API was shipped in 2019 by Osprey"),
        ("I built and shipped the billing API.", "My manager and I shipped the billing API"),
        ("I built and shipped the billing API.", "We shipped the billing API"),
        # Not done
        ("I built and shipped the billing API.", "Planned to ship the billing API"),
        ("I built and shipped the billing API.", "Never shipped the billing API"),
        ("I built and shipped the billing API.", "Shipped the billing API? It wasn't released"),
        ("I built and shipped the billing API.", "Attempted to ship the billing API"),
        ("I built and shipped the billing API.", "Will ship the billing API"),
        # Another thing, or less of it
        ("I built and shipped the billing API.", "Shipped docs for the billing API"),
        ("I built and shipped the billing API.", "Shipped the billing API docs"),
        ("I built and shipped the billing API.", "Shipped part of the billing API"),
        ("I built and shipped the billing API.", "Shipped a beta of the billing API"),
        ("I built and shipped the billing API.", "Shipped a prototype billing API"),
        ("I built and shipped the billing API.", "Shipped the billing API as a prototype"),
        ("I built and shipped the billing API.", "Shipped the billing API to a staging server"),
        ("I built and shipped the billing API.", "Shipped a tool that parses billing API logs"),
        ("I built and shipped the billing API.", "Shipped the search API"),
        ("I built and shipped the billing APIs.", "Shipped a billing API"),
        ("I built and shipped the billing API and the app.", "Shipped the billing API"),
        ("I built a fraud model.", "Trained fraud analysts on a model"),
        # What is left would not read as a sentence
        ("I built and deployed to AWS a Kotlin app.", "Built a Kotlin app"),
        ("I built and shipped it to 400 users.", "Shipped the app to 400 users"),
        ("I shipped the app and built its API.", "Shipped the app and its API"),
        ("A Kotlin app was developed.", "Wrote a Kotlin app"),
        # Nothing to correct
        ("I built and shipped the app.", "Built and shipped the app"),
        ("I shipped the app.", "Shipped the app to 400 users"),
        ("I am a fan of the app.", "Shipped the app"),
        ("", "Shipped the app"),
        ("I built the app.", ""),
    ],
)
def test_what_is_not_clear_is_left_alone(text: str, line: str) -> None:
    assert corrected(text, line) is None


def test_the_verb_is_the_one_said_of_the_same_thing() -> None:
    line = "Shipped the iOS app and maintained the billing API"
    assert corrected("I built and shipped the billing API.", line) == (
        "I maintained the billing API."
    )
    # "Released" is what someone else did to it
    assert corrected("I built and released the API.", "Used the API released in 2019") == (
        "I used the API."
    )
    # Of two verbs of the line, the plainer one
    assert corrected("I developed the API.", "Designed and built the API") == "I built the API."
    # Two lines may each back a verb
    lines = ("Built the billing API", "Shipped the billing API to 40 clinics")
    assert corrected("I built and shipped the billing API.", *lines) is None
    assert corrected("I wrote, built and shipped the billing API.", *lines) == (
        "I built and shipped the billing API."
    )


EVERYDAY = [
    *("build", "write", "ship", "launch", "deploy", "develop", "implement", "test", "release"),
    *("migrate", "refactor", "maintain", "debug", "rewrite", "cut", "run", "document"),
    *("automate", "deliver", "create", "set up", "roll out", "optimize", "work on"),
]


def written(verb: str, form: str) -> str:
    base, _, particle = verb.partition(" ")
    return f"{_VERBS[base][form]} {particle}".strip()  # type: ignore[index]


@pytest.mark.parametrize(
    ("frame", "form"),
    [
        ("I {} the clinic portal.", "past"),
        ("At Fernhill Data, I also {} the clinic portal in 2024.", "past"),
        ("I have {} the clinic portal.", "participle"),
        ("I am {} the clinic portal.", "gerund"),
        ("The clinic portal was {}.", "participle"),
    ],
)
def test_every_pair_of_verbs_in_every_tense(frame: str, form: str) -> None:
    """Joined, in either order: the line's verb stays. Alone: it takes the other one's place."""
    for own, other in itertools.permutations(EVERYDAY, 2):
        line = f"{written(own, 'past').capitalize()} the clinic portal in 2024"
        ours, theirs = written(own, form), written(other, form)
        expected = frame.format(ours)
        assert corrected(frame.format(f"{theirs} and {ours}"), line) == expected
        assert corrected(frame.format(f"{ours} and {theirs}"), line) == expected
        # In the passive there is no line's verb to put with certainty
        alone = None if frame.startswith("The") else expected
        assert corrected(frame.format(theirs), line) == alone


def test_a_stronger_role_is_only_ever_dropped() -> None:
    for strong, own in itertools.product(sorted(_STRONG), ["build", "ship", "write"]):
        line = f"{written(own, 'past').capitalize()} the clinic portal"
        role = written(strong, "past")
        assert corrected(f"I {role} the clinic portal.", line) is None
        assert corrected(f"I {role} and {written(own, 'past')} the clinic portal.", line) == (
            f"I {written(own, 'past')} the clinic portal."
        )
        # Not even with a second verb the line doesn't have either
        assert corrected(f"I {role} and tested the clinic portal.", line) is None
        helped = f"Helped {own} the clinic portal"
        assert corrected(f"I {role} and {written(own, 'past')} the clinic portal.", helped) is None


def test_a_check_answers_only_to_the_verb() -> None:
    found = own_verbs(
        "I built and shipped a booking app for 40 clinics.",
        [Source("b1", "resume", "Shipped a booking app for clinics")],
    )
    assert found is not None
    for quote in (
        "built",
        "Built",
        '"built"',
        "I built",
        "built and shipped",
        "built a booking app",
    ):
        assert found.answers(quote), quote
    # Anything else it quotes may be another claim no line makes
    for quote in ("", "shipped", "40 clinics", "built for 40 clinics", "built at scale", "a"):
        assert not found.answers(quote), quote


def test_no_word_is_two_verbs() -> None:
    assert len(_REGULAR) == len(set(_REGULAR))
    for base, forms in _VERBS.items():
        for word in forms.values():
            assert _BY_WORD[word][0] == base or word == "found", word
