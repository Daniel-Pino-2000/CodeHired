"""The fit check's comparison (`judge` and `decide`) against the cases the API's port uses too.

The daily digest (#134) checks every subscriber against each posting's stored requirements in the
API, with a TypeScript copy of these rules (apps/api/src/utils/requirements.ts). Both test suites
read packages/shared/fit-check-vectors.json, so the two copies can't drift apart unnoticed.
"""

import json
from pathlib import Path
from typing import Any

import pytest

from codehired_agent.fitcheck import (
    DEAL_BREAKERS,
    Finding,
    Requirement,
    accepted_instead,
    decide,
    judge,
    label_for,
)
from codehired_agent.tools.fit import Candidate

VECTORS_PATH = (
    Path(__file__).resolve().parents[3] / "packages" / "shared" / "fit-check-vectors.json"
)
VECTORS: list[dict[str, Any]] = json.loads(VECTORS_PATH.read_text(encoding="utf-8"))


@pytest.mark.parametrize("case", VECTORS, ids=[case["name"] for case in VECTORS])
def test_fit_check_vector(case: dict[str, Any]) -> None:
    values = dict(case["candidate"])
    # The vectors spell the profile's fields as the API does
    if "yearsOfExperience" in values:
        values["years_of_experience"] = values.pop("yearsOfExperience")
    if "otherSkills" in values:
        values["other_skills"] = values.pop("otherSkills")
    candidate = Candidate(source="profile", **values)
    requirements = [Requirement.model_validate(r) for r in case["requirements"]]
    judged = [judge(r, candidate) for r in requirements]
    findings = [
        Finding(
            category=r.category,
            requirement=r.requirement,
            quote=r.quote,
            required=r.required,
            candidate=fit,
            deal_breaker=r.required and r.category in DEAL_BREAKERS,
        )
        for r, fit in zip(requirements, judged, strict=True)
    ]
    verdict, reasons = decide(
        case["score"], findings, case["workplaceMismatch"], candidate, case.get("levelMismatch")
    )
    label = label_for(verdict, case["score"], findings)
    result: dict[str, Any] = {
        "candidate": judged,
        "verdict": verdict,
        "label": label,
        "reasons": reasons,
    }
    if job := case.get("job"):
        # The job's technologies that are no gap, since the posting accepts another one (#357)
        result["leftOut"] = accepted_instead(
            job["title"], job["description"], job["technologies"], findings, candidate.skills
        )
    assert result == case["expected"]
