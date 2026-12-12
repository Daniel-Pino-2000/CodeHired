"""list_applications (read) and save_application (a write that waits for the user).

`save_application` only *asks*: it checks the job, stores the exact request as a pending action and
returns its id and a summary. It never calls `ApiClient.create_application`; the confirm endpoint
(app.py) does, when the user confirms. See pending.py.
"""

import re
from typing import Literal

from pydantic import BaseModel

from codehired_agent.api_client import ApiClient, ApiError, NewApplication, NotSignedInError
from codehired_agent.models import Application, ApplicationStatus
from codehired_agent.pending import PendingActionStore

# The user's own notes, cut short in the list: the model needs the gist, not pages
MAX_LISTED_NOTES = 300

CONFIRMATION_MESSAGE = (
    "Nothing is saved yet. Show the user the summary and ask them to confirm. The application is "
    "saved only when the user confirms it themselves in CodeHired; you cannot confirm it."
)


class ApplicationSummary(BaseModel):
    id: int
    # The CodeHired job, or null for a job the user added by hand
    job_id: str | None
    title: str
    company: str
    status: ApplicationStatus
    # YYYY-MM-DD, or null
    applied_at: str | None
    follow_up_at: str | None
    # Whether the CodeHired job is still open; null for a manual entry
    open: bool | None
    notes: str
    # YYYY-MM-DD
    updated: str


class ApplicationsResult(BaseModel):
    total: int
    applications: list[ApplicationSummary]


class PendingActionInfo(BaseModel):
    id: str
    summary: str
    # ISO 8601, UTC
    expires_at: str


class SaveApplicationResult(BaseModel):
    status: Literal["pending_confirmation"] = "pending_confirmation"
    pending_action: PendingActionInfo
    message: str = CONFIRMATION_MESSAGE


async def list_applications(
    client: ApiClient, status: ApplicationStatus | None = None
) -> ApplicationsResult:
    _require_session(client, "their applications are unavailable")
    page = await client.list_applications()
    applications = [a for a in page.data if status is None or a.status == status]
    return ApplicationsResult(
        total=len(applications), applications=[_summarize(a) for a in applications]
    )


async def save_application(
    client: ApiClient,
    pending: PendingActionStore,
    job_id: str,
    status: ApplicationStatus,
    notes: str = "",
) -> SaveApplicationResult:
    session_key = _require_session(client, "nothing can be saved for them")
    # Stored with the action, so deleting the account deletes it too (#156)
    user_id = await client.current_user_id()
    if user_id is None:
        raise NotSignedInError("nothing can be saved for them")
    job = await client.get_job(job_id.strip())

    # The API would answer 409 on confirm; saying so now spares the user a useless confirmation
    tracked = next((a for a in (await client.list_applications()).data if a.job_id == job.id), None)
    if tracked is not None:
        raise ApiError(
            f"The user already tracks this job (application {tracked.id}, status "
            f"{tracked.status}). Nothing to save; they can change it in CodeHired."
        )

    application = NewApplication(job_id=job.id, status=status, notes=notes.strip())
    action = await pending.add(
        session_key, user_id, application, summarize_save(job.title, job.company, application)
    )
    return SaveApplicationResult(
        pending_action=PendingActionInfo(
            id=action.id, summary=action.summary, expires_at=action.expires_at_iso
        )
    )


def summarize_save(title: str, company: str, application: NewApplication) -> str:
    """What the user is asked to confirm: every value the write will send, in plain words.

    Title and company come from a third-party posting: they are flattened to one line so they
    can't fake more text after the summary."""
    summary = f'Save "{_one_line(title)}" at {_one_line(company)} as {application.status}'
    if application.notes:
        summary += f', with the note "{_one_line(application.notes)}"'
    return summary


def _require_session(client: ApiClient, what: str) -> str:
    if client.session_key is None:
        raise NotSignedInError(what)
    return client.session_key


def _one_line(text: str) -> str:
    return re.sub(r"\s+", " ", text).strip()


def _summarize(application: Application) -> ApplicationSummary:
    notes = application.notes.strip()
    if len(notes) > MAX_LISTED_NOTES:
        notes = notes[:MAX_LISTED_NOTES].rstrip() + "…"
    return ApplicationSummary(
        id=application.id,
        job_id=application.job_id,
        title=application.title,
        company=application.company,
        status=application.status,
        applied_at=application.applied_at,
        follow_up_at=application.follow_up_at,
        open=application.open,
        notes=notes,
        updated=application.updated_at[:10],
    )
