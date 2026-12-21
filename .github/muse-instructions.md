# Copilot instructions — Hattele

Hattele is a Rust-like verified language for AI agents. Full instructions:
`AGENTS.md`; spec: `docs/SPEC.md`; LLM index: `llms.txt`.

Essentials:
- Run: `bun run src/cli.ts run <file.ht>` and `--native` (outputs must match).
- Check: `bun run src/cli.ts check <file.ht> --json` — fix errors and failed
  obligations before running. Verify: `hattele verify`.
- Contracts: Hattele syntax is
  `requires { P }` / `ensures { Q }` with `result` for the return value,
  `#[total]`, `decreases { m }`, `prove! { P }`, ghost fields.
- Ownership: non-Copy values move on pass/let/assign; use-after-move errors.
- Tests: `bun test`. Format: `hattele fmt <file>` (idempotent).
- MCP server available: `hattele mcp` (see `.vscode/mcp.json`).
- On Windows PowerShell use `bun.cmd` if the `bun.ps1` shim is blocked.
