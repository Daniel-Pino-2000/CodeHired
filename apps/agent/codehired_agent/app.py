"""FastAPI app. #55 adds POST /agent/chat; for now only the health check."""

from fastapi import FastAPI

app = FastAPI(title="CodeHired agent")


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}
