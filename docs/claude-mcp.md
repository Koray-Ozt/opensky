# Use Opensky from Claude Code (MCP)

This fork adds an MCP server, so Claude Code can be Opensky's model through
your Claude subscription. No API key is needed.

```
npm ci --ignore-scripts --omit=dev
claude mcp add opensky -s user -- node <path-to-repo>/bin/opensky-mcp.js
```

Tools:

| Tool | What it does |
| --- | --- |
| `screenshot` | Primary display image. Positions use a 0–1000 grid over it. |
| `act` | 1–10 steps: move, click, double_click, right_click, scroll, type, press, open, wait, label, box, line. |
| `cursor` | Pointer position on the 0–1000 grid. |

Safety stays as in the headless CLI: the whole batch is validated first, clicks,
typing and most key presses need your approval in a Windows dialog (No is the
default button, and a second batch is refused while it is open), and moving the
mouse or typing yourself stops the batch.

Known issue: on some Windows machines, security software blocks the PowerShell
screen capture script, so `screenshot` returns an error.
