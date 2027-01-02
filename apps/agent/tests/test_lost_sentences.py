"""True sentences a letter lost: one on the company whose verb the full-sentence check didn't know
(#418), and one with a name that has a number in it (#419). Fictional companies."""

import pytest

from codehired_agent.company import BUSINESS_VERBS
from codehired_agent.letters import check_job, read_posting
from codehired_agent.sentences import has_clause, whole_sentence


def _does(verb: str) -> str:
    """ "unify" as "unifies"."""
    if verb.endswith("y") and verb[-2] not in "aeiou":
        return f"{verb[:-1]}ies"
    return f"{verb}es" if verb.endswith(("s", "sh", "ch")) else f"{verb}s"


@pytest.mark.parametrize("verb", [*BUSINESS_VERBS, "process"])
def test_every_verb_of_what_a_company_does_makes_a_sentence(verb: str) -> None:
    rest = "with regional banks." if verb == "partner" else "billing data for regional banks."
    for company in ("Ledgerline", "Ledgerline Systems"):
        said = f"{company} {_does(verb)} {rest}"
        whole = whole_sentence(said, names=[company, "Backend Engineer", ""])
        assert (whole.text, whole.cut, whole.reason) == (said, "", "")


@pytest.mark.parametrize(
    "said",
    [
        "Ledgerline processes transactions for banks.",
        "Ledgerline transforms the way banks pay.",
        "Ledgerline now partners with banks.",
        "At Ledgerline, we partner with banks.",
        "Its tools empower teachers to plan lessons.",
        "My pipeline processes claims for clinics.",
        "My TripBoard and LeafGuide projects use TypeScript and PostgreSQL.",
        "My TripBoard and LeafGuide projects both use TypeScript.",
        "My TripBoard, LeafGuide and Atlas projects run on Render.",
        "The TripBoard and LeafGuide apps need Redis.",
    ],
)
def test_a_verb_that_can_be_a_noun_is_read_by_what_follows(said: str) -> None:
    assert whole_sentence(said).text == said
    assert not whole_sentence(said).reason


@pytest.mark.parametrize(
    "said",
    [
        "Skilled partners for banks.",
        "Trusted partners with a local office.",
        "Local partners with an office.",
        "Local partners across Ohio.",
        "Key partners Ledgerline and Tillbrook.",
        "Kafka processes and dashboards.",
        "Kafka processes for banks.",
        "Kafka processes, dashboards and alerts.",
        "Kafka processes.",
        "Batch processes running nightly.",
        "Batch processes automated with Python.",
        "Business processes such as billing.",
        "My processes for billing.",
        "Spark transforms in Python.",
        "The sales process automation.",
        "The dashboard teams use in SQL.",
        "The dashboard teams use most.",
        "The TripBoard and LeafGuide apps teams use.",
        "Customer and clinic projects use cases.",
        "My billing and claims projects use cases.",
    ],
)
def test_a_noun_makes_no_sentence(said: str) -> None:
    assert not has_clause(said)
    assert whole_sentence(said).reason


@pytest.mark.parametrize(
    "said",
    [
        "Ledgerline processes for banks.",
        "Ledgerline processes and dashboards.",
        "Ledgerline partners for banks.",
        "Ledgerline partners and customers.",
    ],
)
def test_the_companys_name_doesnt_make_a_noun_a_verb(said: str) -> None:
    assert whole_sentence(said, names=["Ledgerline"]).reason


# --- Two verbs (#421) ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "does",
    [
        "builds and sells software for schools",
        "designs and manufactures sensors for farms",
        "designs, builds and sells tills",
        "designs, builds, and sells tills",
        "develops and sells software for schools",
        "owns and operates clinics in Ohio",
        "processes and protects payments",
        "designs and now makes sensors",
        "makes and sells connected devices",
        "builds and sells billing software for clinics",
        "designs and sells clothing for kids",
    ],
)
def test_two_verbs_make_a_sentence(does: str) -> None:
    for company in ("Fernway", "Fernway Labs"):
        said = f"{company} {does}."
        whole = whole_sentence(said, names=[company, "Backend Engineer", ""])
        assert (whole.text, whole.cut, whole.reason) == (said, "", "")


@pytest.mark.parametrize(
    "said",
    [
        "Nightly builds and runs.",
        "Nightly builds and runs for banks.",
        "Nightly builds and runs across Ohio.",
        "Nightly builds and runs covering 40 services.",
        "Nightly builds and runs running on AWS.",
        "18 builds and runs tests.",
        "Docker builds and runs automated with Go.",
        "Docker builds, runs and deploys.",
        "Docker builds and tests for clinics.",
        "Web designs, builds and dashboards for schools.",
        "Dashboards, designs and builds.",
        "Kafka processes and transforms for banks.",
        "Business processes and needs such as billing.",
        "Customer needs and uses cases.",
        "Product designs and builds that schools use.",
        "The tools Fernway designs and sells to schools.",
        "A platform that builds and sells software.",
    ],
)
def test_two_nouns_make_no_sentence(said: str) -> None:
    assert not has_clause(said)
    assert whole_sentence(said).reason


# --- A name with a number ----------------------------------------------------------------------


@pytest.mark.parametrize(
    "what",
    [
        "builds lesson software for K-12 schools",
        "designs 4G/5G private wireless networks",
        "makes planning tools for 5G networks",
        "makes 3D printers for schools",
        "builds K-12-focused lesson software",
    ],
)
def test_a_name_with_a_number_stays(what: str) -> None:
    said = f"Fernway {what}."
    check = check_job(said, read_posting("Backend Engineer", "Fernway", "", said), [])

    assert (check.text, check.specific) == (said, True)


@pytest.mark.parametrize(
    ("said", "posting"),
    [
        # The line doesn't have the name, or has another
        ("for K-12 schools", "for schools"),
        ("for K-12 schools", "for schools.\nExperience with K-12 is a must"),
        ("for K-12 schools", "for K-8 schools"),
        ("for 5G networks", "for 4G networks"),
        # Next to a name, a figure is still a figure
        ("for K-12 schools in 2012", None),
        ("for 7 of the 9 largest K-12 districts", None),
        # No names
        ("for a 5M-member network", None),
        ("for 5G+ networks", None),
        ("for the TOP-10 banks", None),
        ("with 24/7 support", None),
        ("for a 40-school district", None),
        ("for Windows 11 users", None),
        ("for Fortune 500 companies", None),
        ("for children 3-12", None),
    ],
)
def test_any_other_number_is_refused(said: str, posting: str | None) -> None:
    said = f"Fernway builds software {said}."
    line = f"Fernway builds software {posting}." if posting else said

    assert not check_job(said, read_posting("Backend Engineer", "Fernway", "", line), []).specific
