"""The fit check's comparison (`judge` and `decide`) against the cases the API's port uses too.

The daily digest (#134) checks every subscriber against each posting's stored requirements in the
API, with a TypeScript copy of these rules (apps/api/src/utils/requirements.ts). Both test suites
read packages/shared/fit-check-vectors.json, so the two copies can't drift apart unnoticed.
"""

import json
from datetime import date
from pathlib import Path
from typing import Any

import pytest

from codehired_agent.degrees import NOT_READ, Education
from codehired_agent.fitcheck import (
    Place,
    Requirement,
    accepted_instead,
    decide,
    findings_for,
    label_for,
)
from codehired_agent.tools.fit import Candidate

VECTORS_PATH = (
    Path(__file__).resolve().parents[3] / "packages" / "shared" / "fit-check-vectors.json"
)
TODAY = date(2026, 12, 29)
VECTORS: list[dict[str, Any]] = json.loads(VECTORS_PATH.read_text(encoding="utf-8"))


@pytest.mark.parametrize("case", VECTORS, ids=[case["name"] for case in VECTORS])
def test_fit_check_vector(case: dict[str, Any]) -> None:
    values = dict(case["candidate"])
    # The vectors spell the profile's fields as the API does
    if "yearsOfExperience" in values:
        values["years_of_experience"] = values.pop("yearsOfExperience")
    if "otherSkills" in values:
        values["other_skills"] = values.pop("otherSkills")
    if "workAuthorization" in values:
        values["work_authorization"] = values.pop("workAuthorization")
    candidate = Candidate(source="profile", **values)
    requirements = [Requirement.model_validate(r) for r in case["requirements"]]
    # The resume's degrees, for the cases with one (#362)
    education = Education.model_validate(case["education"]) if "education" in case else NOT_READ
    # Where the job is by its listing, for the cases that compare it (#358)
    place = Place(**case["place"]) if "place" in case else None
    findings = findings_for(requirements, candidate, education, TODAY, place)
    verdict, reasons = decide(
        case["score"], findings, case["workplaceMismatch"], case.get("levelMismatch")
    )
    label = label_for(verdict, case["score"], findings)
    result: dict[str, Any] = {
        "candidate": [f.candidate for f in findings],
        "verdict": verdict,
        "label": label,
        "reasons": reasons,
    }
    if job := case.get("job"):
        # The job's technologies that are no gap, since the posting accepts another one (#357)
        result["leftOut"] = accepted_instead(
            job["title"], job["description"], job["technologies"], findings, candidate.skills
        )
    if "asked" in case["expected"]:
        # The findings as shown: degrees that are one requirement are one finding (#362)
        result["asked"] = [f.requirement for f in findings]
    if "shown" in case["expected"]:
        # The user's side of each requirement, or what they can add to have one (#358)
        result["shown"] = [f.compared.text if f.compared else f.needs for f in findings]
    assert result == case["expected"]
