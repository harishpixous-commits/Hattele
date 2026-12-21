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

Errors at the protocol level: `{id, ok: false, error}`.

## Semantics an agent should rely on

- `cache` is keyed by SHA-256 of source (+ release flag). Repeat compiles of the
  same text return `cached: true`.
- `ok: false` from `run` with `error: "verification failed"` means a *failed*
  obligation (proved false by interval analysis) — fix the code or the contract;
  pass `lenient: true` only to run anyway.
- Obligation `status` ∈ `proved | failed | unknown`. `unknown` runs fine and is
  checked again at runtime in debug builds (contracts/`prove!` traps).
- Diagnostics carry stable `code` strings (see SPEC §7), `line`, `column`, `severity`.
- Programs read stdin lines via `input()`; provide them in `run.input`.
  Program arguments are `args()` / the `run.args` array.

## Minimal client (Python)

```python
import json, subprocess, sys
p = subprocess.Popen(["hattele", "serve"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
def call(i, method, params):
    p.stdin.write(json.dumps({"id": i, "method": method, "params": params}) + "\n"); p.stdin.flush()
    return json.loads(p.stdout.readline())
print(call(1, "run", {"source": 'fn main() { println!("hi {}", 6 * 7); }'}))
```
