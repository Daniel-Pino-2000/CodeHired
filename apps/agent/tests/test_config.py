from pathlib import Path

import pytest

from codehired_agent import digest_reader
from codehired_agent.config import Settings

# What a GitHub Actions step exports for repository secrets that aren't set (#168)
EMPTY_AGENT_SECRETS = {
    "AGENT_BASE_URL": "",
    "AGENT_MODEL": "",
    "AGENT_API_KEY": "",
    "AGENT_DAILY_TOKEN_BUDGET": "",
}


def test_empty_number_and_yes_no_settings_keep_their_defaults(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("AGENT_DAILY_TOKEN_BUDGET", "")
    monkeypatch.setenv("AGENT_DIGEST_MAX_READS", "")
    monkeypatch.setenv("AGENT_REQUIRE_SIGN_IN", "")

    settings = Settings(_env_file=None)  # pyright: ignore[reportCallIssue]

    assert settings.agent_daily_token_budget == 0
    assert settings.agent_digest_max_reads == 10
    assert settings.agent_require_sign_in is False


def test_an_empty_text_setting_stays_empty(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("AGENT_LOG_PATH", "")

    assert Settings(_env_file=None).agent_log_path == ""  # pyright: ignore[reportCallIssue]


def test_set_numbers_are_still_read(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("AGENT_DAILY_TOKEN_BUDGET", "160000")

    assert Settings(_env_file=None).agent_daily_token_budget == 160_000  # pyright: ignore[reportCallIssue]


def test_digest_read_skips_cleanly_with_empty_agent_secrets(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    # No .env file from the developer's machine
    monkeypatch.chdir(tmp_path)
    for name, value in EMPTY_AGENT_SECRETS.items():
        monkeypatch.setenv(name, value)
    monkeypatch.setenv("DATABASE_URL", "libsql://db.turso.io")
    monkeypatch.delenv("GITHUB_STEP_SUMMARY", raising=False)

    with pytest.raises(SystemExit) as exit_info:
        digest_reader.main()

    assert exit_info.value.code == 0
    assert "Digest readings skipped: set AGENT_BASE_URL and AGENT_MODEL" in capsys.readouterr().out
