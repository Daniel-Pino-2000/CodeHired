"""`codehired-mcp` as Claude Desktop runs it: a subprocess speaking MCP over stdio."""

import shutil
import sys
from pathlib import Path

from mcp import Client, StdioServerParameters
from mcp.types import TextContent


async def test_codehired_mcp_serves_the_tools_over_stdio() -> None:
    # The console script uv installs next to the interpreter
    command = shutil.which("codehired-mcp", path=str(Path(sys.executable).parent))
    assert command, "codehired-mcp is not installed: run `uv sync`"
    # Nothing listens on port 9 (discard), so a tool call fails fast without leaving the machine
    params = StdioServerParameters(command=command, env={"CODEHIRED_API_URL": "http://127.0.0.1:9"})

    async with Client(params) as client:
        tools = {tool.name for tool in (await client.list_tools()).tools}
        result = await client.call_tool("get_job", {"job_id": "123"})

    assert tools == {"search_jobs", "get_job", "score_fit", "list_applications", "get_my_profile"}
    assert result.is_error
    content = result.content[0]
    assert isinstance(content, TextContent)
    assert "Could not reach the CodeHired API at http://127.0.0.1:9" in content.text
