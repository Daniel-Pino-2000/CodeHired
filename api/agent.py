# Vercel Function: the agent (apps/agent), served under the web app's origin for the hosted demo
# (#127). Vercel's Python runtime serves the ASGI `app` (https://vercel.com/docs/functions/runtimes/python);
# it installs `codehired-agent` from `api/pyproject.toml` and `api/uv.lock`. `vercel.json` rewrites
# `/agent/*` and `/api/agent/*` here. See docs/deploy.md and apps/agent/codehired_agent/hosted.py.
from codehired_agent.hosted import create_hosted_app

app = create_hosted_app()
