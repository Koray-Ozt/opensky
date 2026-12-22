#!/usr/bin/env node
// MCP server for Claude Code and other agents: claude mcp add opensky -- node bin/opensky-mcp.js
const { serve } = require("../app/headless/mcp");

serve().then(() => process.exit(0));
