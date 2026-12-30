"""The full posting a user pasted for a job whose source shares only a short preview (#359).

Their fit check, tailoring and letter then read that text in place of the preview. It is third-party
text like any description: it goes through the same `untrusted_text`, inside the same markers, and
the model reads no more of it. It is also private to the user who pasted it, so:

* what the model reads in it is kept in the user's own row (`PrivateReadings`), never in the store
  every user shares (fitcheck.py's `RequirementsStore`);
* it is in no log and no error message: `Posting` leaves it out of its `repr`;
* the chat, the MCP tools and the digest never load it: only `load_posting` does.
"""

import html
from dataclasses import dataclass, field

from pydantic import ValidationError

from codehired_agent.api_client import ApiClient
from codehired_agent.db import Database
from codehired_agent.fitcheck import JobRequirements, description_hash
from codehired_agent.models import JobDetail
from codehired_agent.prompts import FIT_CHECK_PROMPT_VERSION
from codehired_agent.tools.technologies import tag_technologies

# As the API tags a stored job (apps/api/src/ingest/technologies.ts)
MAX_TECHNOLOGIES = 15


@dataclass(frozen=True)
class Posting:
    """A job as one user's request reads it."""

    job: JobDetail = field(repr=False)
    # The description is the text this user pasted: nothing made from it may reach anyone else
    pasted: bool = False


async def load_posting(client: ApiClient, job_id: str) -> Posting:
    """The job, with the text the signed-in user pasted when there is only a preview of it."""
    job = await client.get_job(job_id.strip())
    if not job.preview_only:
        return Posting(job)
    text = await client.get_pasted_posting(job.id)
    return Posting(with_pasted_text(job, text), pasted=True) if text else Posting(job)


def with_pasted_text(job: JobDetail, text: str) -> JobDetail:
    """The job with `text` as its whole description, and the technologies it names as its tags."""
    tags = [*job.technologies, *tag_technologies(f"{job.title}\n{text}")]
    return job.model_copy(
        update={
            "description": text,
            # Plain text: escaped, so "List<String>" and "< 3 years" aren't read as tags
            "description_html": html.escape(text, quote=False),
            "description_is_snippet": False,
            "preview_only": False,
            "technologies": list(dict.fromkeys(tags))[:MAX_TECHNOLOGIES],
        }
    )


class PrivateReadings:
    """The requirements the model read in a pasted posting, in the row that holds the text
    (`pasted_postings.reading`, migration 031). They live and die with it: the API clears them when
    the text is replaced and deletes them with the text, the job or the account. A text removed
    while the model was reading leaves no row to write to. Locally the agent's in-memory database
    has no such row, so each check reads the text again."""

    def __init__(self, db: Database) -> None:
        self._db = db

    async def get(self, user_id: int, job: JobDetail) -> JobRequirements | None:
        found = await self._db.execute(
            "SELECT reading FROM pasted_postings"
            " WHERE user_id = ? AND job_id = ? AND reading IS NOT NULL",
            (user_id, job.id),
        )
        if not found.rows:
            return None
        try:
            reading = JobRequirements.model_validate_json(str(found.rows[0][0]))
        except ValidationError:
            return None
        # Read from this very text, with this prompt
        current = (description_hash(job), FIT_CHECK_PROMPT_VERSION)
        return reading if (reading.description_hash, reading.prompt_version) == current else None

    async def put(self, user_id: int, requirements: JobRequirements) -> None:
        await self._db.execute(
            "UPDATE pasted_postings SET reading = ? WHERE user_id = ? AND job_id = ?",
            (requirements.model_dump_json(), user_id, requirements.job_id),
        )
