# Agent protocol (`hattele serve`)

Hattele's compiler is designed for the AI edit–check–run loop. The daemon stays
warm across edits: the Bun/JSC JIT is hot, and identical sources are answered
from a content-hash cache with `timingMs: 0`.

## Transport

Newline-delimited JSON on stdio. One request per line; responses are single-line
JSON with the same `id`. Start with:

```sh
hattele serve        # or: bun run src/cli.ts serve
```

## Methods

| Method | Params | Result |
|---|---|---|
| `ping` | `{}` | `{version, pid, methods}` |
| `compile` / `check` / `verify` | `{source}` or `{path}`, optional `{release}` | `{ok, hash, cached, timingMs, diagnostics, compilerErrors, parseError, obligations, summary{proved,failed,unknown,total}, functions[{name,params,locals}], bundleBytes, wallMs}` |
| `run` | `{source}` or `{path}`, optional `{args: string[], input: string, release, lenient}` | `{ok, stdout, stderr, exitCode, cached, wallMs}` or `{ok:false, error, obligations}` when verification fails |
| `format` | `{source}` | `{formatted}` |
| `disasm` | `{source}` | `{disassembly}` |
| `symbols` | `{source}` | `{functions, structs, enums, consts}` |

`source` is the text of a whole program, `path` the first file of one: its modules (`mod name;`) are read
too, except by `format`, which takes one file. Errors at the protocol level: `{id, ok: false, error}`.

## Semantics an agent should rely on

- `cache` is keyed by SHA-256 of the text of all files (+ release flag). Repeat compiles of the
  same text return `cached: true`.
- `ok: false` from `run` with `error: "verification failed"` means a *failed*
  obligation (proved false by interval analysis) — fix the code or the contract;
  pass `lenient: true` only to run anyway.
- Obligation `status` ∈ `proved | failed | unknown`. `unknown` runs fine and is
  checked again at runtime in debug builds (contracts/`prove!` traps).
- Diagnostics carry stable `code` strings (see SPEC §7), `line`, `column`, `severity`. They and
  the obligations have a `file` when the place is in a module.
- Programs read stdin lines via `input()`; provide them in `run.input`.
  Program arguments are `args()` / the `run.args` array.

## MCP server (`hattele mcp`)

The same compiler for any Model Context Protocol client. It speaks both forms of
the protocol: clients that open with `initialize` (2024-11-05 to 2025-11-25) and
clients of 2026-07-28, which send the version with every request.

| Client | Configuration |
|---|---|
| Claude Code, Claude Desktop, Cursor, Gemini CLI, Windsurf | `{"mcpServers": {"hattele": {"command": "hattele", "args": ["mcp"]}}}` |
| VS Code, GitHub Copilot | `{"servers": {"hattele": {"type": "stdio", "command": "hattele", "args": ["mcp"]}}}` |
| Codex (`config.toml`) | `[mcp_servers.hattele]` with `command = "hattele"` and `args = ["mcp"]` |

From a checkout, use `bun` with `["run", "src/cli.ts", "mcp"]` instead; this repo
ships that as `.mcp.json`, `.cursor/mcp.json` and `.vscode/mcp.json`.

Tools: `hattele_check`, `hattele_verify`, `hattele_run`, `hattele_harness`,
`hattele_format`, `hattele_disasm`, `hattele_symbols`, `hattele_repl`. A program is
passed as `source` (or over stdio as `path`, with its modules). Resources: `hattele://schema`,
`hattele://spec`, `hattele://examples`, `hattele://version`. Prompts:
`hattele-verified-fn`, `hattele-webapp`, `hattele-fix-failures`. A run is stopped
after 30 seconds unless `timeoutMs` says otherwise. `--sandbox` denies network,
processes and file writes to every program.

### Over HTTP

`hattele mcp --http [--port 3333] [--host 127.0.0.1]` serves Streamable HTTP at `/mcp`.

- Every program is sandboxed: no network, processes or files, at most 30 seconds
  and 512 MiB allocated. `path` and native parity are not available.
- Requests from web pages of other origins are refused. Allow some with
  `HATTELE_MCP_ORIGINS=https://a.example,https://b.example`.
- `HATTELE_MCP_TOKEN` makes clients send `Authorization: Bearer <token>`. It is
  required for any `--host` other than this machine. There is no TLS here: put a
  proxy that has it in front.

## Minimal client (Python)

```python
import json, subprocess, sys
p = subprocess.Popen(["hattele", "serve"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
def call(i, method, params):
    p.stdin.write(json.dumps({"id": i, "method": method, "params": params}) + "\n"); p.stdin.flush()
    return json.loads(p.stdout.readline())
print(call(1, "run", {"source": 'fn main() { println!("hi {}", 6 * 7); }'}))
```
