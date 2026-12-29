@AGENTS.md

## Claude-specific notes

- Skills: `.claude/skills/hattele/SKILL.md` (canonical copy in `skills/hattele/SKILL.md`).
- MCP: this repo ships `.mcp.json`, which registers the `hattele` MCP server
  (`bun run src/cli.ts mcp`) with tools `hattele_check`, `hattele_run`,
  `hattele_verify`, `hattele_harness`, `hattele_format`, `hattele_disasm`,
  `hattele_symbols`, `hattele_repl`.
  Prefer these tools for check/verify/run loops; identical sources are cached.
- Hattele is for **all** AI agents, not only Claude — `AGENTS.md` above is the
  shared instruction source for Codex, Gemini, Copilot, Cursor, and Aider too.
