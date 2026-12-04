from fastapi.testclient import TestClient

from codehired_agent.app import app
from codehired_agent.config import Settings


def test_health_returns_200() -> None:
    response = TestClient(app).get("/health")
    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


def test_settings_default_api_url() -> None:
    assert Settings(_env_file=None).codehired_api_url == "http://localhost:3000"  # pyright: ignore[reportCallIssue]
