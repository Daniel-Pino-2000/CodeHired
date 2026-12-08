"""score_fit against the cases the API's TypeScript port is tested with too.

packages/shared/fit-vectors.json holds a profile, a job and the expected result per case. The API
ranks "Recommended for you" with its own copy of the rule (apps/api/src/utils/fit.ts); both test
suites read this file, so the two copies can't drift apart unnoticed.
"""

import json
from pathlib import Path
from typing import Any

import pytest

from codehired_agent.models import Job
from codehired_agent.tools.fit import Candidate, score
from tests.conftest import job_json

VECTORS_PATH = Path(__file__).resolve().parents[3] / "packages" / "shared" / "fit-vectors.json"
VECTORS: list[dict[str, Any]] = json.loads(VECTORS_PATH.read_text(encoding="utf-8"))


@pytest.mark.parametrize("case", VECTORS, ids=[case["name"] for case in VECTORS])
def test_fit_vector(case: dict[str, Any]) -> None:
    job = Job.model_validate(job_json(**case["job"]))
    result = score(job, Candidate(source="profile", **case["candidate"]))
    expected = case["expected"]
    assert {
        "score": result.score,
        "matchedSkills": result.matched_skills,
        "missingSkills": result.missing_skills,
        "levelMatch": result.level_match,
        "workplaceMatch": result.workplace_match,
        "reason": result.reason,
    } == expected
