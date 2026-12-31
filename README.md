# Hattele

**A Rust-like systems language with built-in mathematical verification and an
agent-first, ultra-fast compiler.**

Hattele's core discipline: every dangerous operator creates a *proof obligation*,
functions carry contracts, loops carry invariants and measures — and obligations are
discharged with fast interval/relational analysis. The result is a compiler built
for the AI-agent edit-check loop: warm recompiles of typical programs take
**fractions of a millisecond**, and a persistent agent daemon answers
identical-source checks from cache.

> Honest performance note: Hattele's measured numbers (this repo, Windows + Bun)
> are for edit → checked bytecode: ~0.03 ms (hello) to ~0.7 ms (contract-rich
> program) warm on a loaded machine (about half that unloaded), ~58 ms for a
> generated 1000-function program, cache hits in the daemon — two to three
> orders of magnitude under a 100 ms edit→check budget for agent-sized files.
> At runtime Hattele has two backends: a bytecode VM (debug/reference) and a
> native JIT backend (`--native`, `--exe`) that transpiles to JS — ~10–25×
> faster than the VM and within ~3× of hand-written JS on loops, though still
> not ahead-of-time native code (µs startup, KiB binaries).
> See `BENCHMARKS.md`.

## Quick start

Requires [Bun](https://bun.sh) ≥ 1.1 (or use the prebuilt `dist/hattele.exe`).

```sh
bun run src/cli.ts run examples/hello.ht
bun run src/cli.ts run examples/fib.ht
bun run src/cli.ts verify examples/vec_contracts.ht
bun run src/cli.ts check examples/*.ht --json
bun run src/cli.ts build examples/fib.ht --exe -o dist/fib.exe
bun run src/cli.ts build examples/ui_app.ht --target web -o ui_app.html   # UI written in Hattele
bun run src/cli.ts dev examples/ui_framework.ht                   # reactive UI: SSR + hydration + live reload
bun run src/cli.ts build examples/ui_framework.ht --target web --ssr -o dist  # production SSR bundle (server.mjs for Node or Bun)
bun run src/cli.ts build examples/ui_framework.ht --target web --ssr --aot -o dist  # SSR bundle with a native server
bun test
bun run benchmarks/bench.ts
```

Or scaffold a project: `hattele new myapp` → `hattele run myapp/main.ht`.

## Language tour

```hattele
#[total]
fn fib(n: i64) -> i64
    requires { n >= 0 }
    decreases { n }
    ensures { result >= 0 }
{
    if n < 2 { n } else { fib(n - 1) + fib(n - 2) }
}

struct Ints { data: Vec<i64> }

impl Ints {
    #[total]
    fn at(&self, index: i64) -> i64
        requires { index >= 0 && index < len(self.data) }
        ensures { result >= 0 }
    {
        self.data[index]          // in bounds — proved from the contract above
    }
}
```

Hattele is Rust-shaped: `let mut`, structs/enums (tuple, struct and unit variants),
`impl` blocks, traits with default methods, `match` with guards and range patterns,
closures, `for`/`while`/`loop`, ranges, `as` casts, `?`, generics (each set of types has its own code),
`Option`/`Result`/`Map`, ownership move-checking (use-after-move is a compile error),
macros (`println!`, `vec!`, `assert!`, `assert_eq!`, `prove! {}`), module files via
`mod name;`, project files (`hattele.toml` with `entry`/`deps`), and a system stdlib
(`env`, `time_ms`, `sleep_ms`, `random_i64`, `input`, `args`). Every
expression has a type known before the program runs: most annotations can be left
out, and code whose types do not fit is refused with the reason and the place. Full reference:
[`docs/SPEC.md`](docs/SPEC.md).

**Full-stack reactive UI in Hattele itself:** signals (`signal`/`state`,
`computed`, `effect`/`use_effect`, `batch`, `untracked`); components as plain
functions returning `View` (`el`, `text`, `fragment`, `when`, `on`, `each`,
`each_keyed` with keyed DOM reuse); two-way forms (`field`, `number_field`,
`checkbox`, `select_field`); typed routing (`route`, `router`, `link`,
`navigate`, `route_path`); scoped CSS (`style`, `scoped`); async data
(`query_fetch`, `query_json` with loading/ok/error and `.reload()`); SSR +
hydration (`render_to_string`, `mount`, `hydrate`); and a live-reload dev server
(`hattele dev app.ht`), and `build --target web --ssr --aot` serves SSR from a
native binary. The framework runs on every backend: web/JS has live DOM
reactivity; VM, JS-native, Rust AOT and WASM give the HTML with
`render_to_string` (browser DOM builtins need
the web target). Low-level HTML rendering builtins (`ui_el`, `ui_text`,
`ui_attr`, `ui_fragment`, `ui_classes`, `ui_doc`) and DOM builtins (`dom_mount`,
`dom_set`, `dom_text`, `dom_value`, `dom_attr`, `dom_on`, `dom_remove`,
`dom_append`, `web_fetch`) remain available too. Build with
`hattele build --target web` (self-contained `.html` or `index.html` + `app.mjs`)
or `--ssr` (`app.mjs` + `index.html` + `server.mjs` for Node or Bun). See
`examples/ui_framework.ht`, `examples/ui_app.ht`, and `docs/FRONTEND.md`.
Integer math builtins (`gcd`, `lcm`, `is_prime`, `prime_factors`, `binom`,
`mod_pow`) are exact on all backends.

**Python and npm libraries:** `py_call("math", "sqrt", vec![16])`,
`py_run("import numpy as np\nresult = np.mean(input)", data)` and
`npm_call("lodash", "chunk", args)` return `Result<Json, str>` on the VM, JS and native
backends. Each call starts an interpreter, so send work in batches.

**Backend-ready:** file I/O (`read_file`/`write_file`), JSON (`Json` type,
`json_parse`/`json_stringify`), an HTTP server (`serve(port, handler)` with
`respond`/`html_response`/`json_response`/`file_response` helpers), and a
**synchronous embedded SQLite database** (`db_open`/`db_exec`/`db_query`/
`db_run` with bound parameters, WAL mode), **PostgreSQL/MySQL wire drivers**
(`pg_connect`/`pg_query`/`pg_exec`, `my_connect`/`my_query`/`my_exec`, plus
bound-parameter `pg_query_p`/`pg_exec_p` via the PostgreSQL extended query
protocol and `my_query_p`/`my_exec_p` with strict escaping; MySQL
`caching_sha2_password` RSA full auth),
raw TCP/UDP sockets, WebSocket serving, multipart form parsing, HS256 JWT +
cookies, structured logging, CSV/URL/money/date helpers, and a WASM (WASI)
build target (`build --target wasm`) — see `examples/backend.ht` and the
full-stack `examples/webapp.ht` (HTML page + JSON API + database), plus React/
Angular/Vue SPAs served from the same binary with CORS (`examples/spa_backend.ht`,
`docs/FRONTEND.md`). Hattele can serve as a backend/web-app language alongside
Python/Rust/Java, with contracts checked at compile time and fast agent-loop rebuilds — or compile to a small native binary with `hattele build --aot` (Rust AOT backend, ~5 MB, ms startup; the Rust prelude is compiled once into a cached rlib, so warm `--aot` rebuilds take about 1 s instead of ~11 s).

## Verification model

Every function may carry contracts; every dangerous operation creates an obligation:

| Construct | Obligation |
|---|---|
| `a / b`, `a % b` | `b ≠ 0` |
| `a + b`, `a - b`, `a * b`, `-a` | result fits the integer type |
| `a << n`, `a >> n` | `0 ≤ n < 64` |
| `v[i]` | `0 ≤ i < len(v)` (incl. relational `i < len(v)` from `requires`) |
| `requires { P }` | assumed at entry; every caller owes a `requires` obligation at the call |
| `ensures { Q }` | checked at every return point (branch-sensitive, `result` substituted) |
| `ghost` struct fields | invariant re-checked at every construction |
| `#[total]` + `decreases { m }` | loops and recursion make `m` smaller, also in everything the function runs |
| `#[never_panics]` | nothing the function runs may stop the program; the message names what may |
| loop `invariant {}` / `decreases {}` | checked at loop entry (and at runtime in debug) |
| `prove! { P }` | inline assertion, discharged statically when possible, checked at runtime in debug |

Obligations are reported as **proved / failed / unknown** (`hattele verify`).
Failed obligations fail the build. Unknown obligations are warnings unless `--strict`.
In debug builds contracts and `prove!` are also enforced at runtime; `--release`
strips them (and switches overflow from trap to wrap).

This is deliberately *not* a dependent type theory: Hattele proves the obligations
that interval + relational reasoning can decide, fast, and says so when it cannot.
It does not prove compiler correctness down to machine code.

## Built for AI coding agents

`hattele serve` is a persistent daemon speaking newline-delimited JSON-RPC on stdio:
`compile`, `run`, `check`, `verify`, `format`, `disasm`, `symbols`. Identical sources
are answered from a content-hash cache; diagnostics and obligations are structured JSON
with stable codes. See [`docs/AGENT.md`](docs/AGENT.md).

## Architecture

```
.HT source
  └─ lexer.ts      single pass, interned symbols, spans
  └─ parser.ts     recursive descent + Pratt expressions, Rust-like grammar
  ├─ types.ts      type engine: one type for every expression, or an error
  └─ checker.ts    moves, borrows, effects, taint; runs the verifier
  └─ flow.ts       verifier: flow-sensitive interval/relational analysis of obligations
  └─ lower.ts      checked AST → small core language; what every backend below compiles
  └─ common.ts     built-ins that only compute, once for the VM and for JS
  └─ host.ts       built-ins that need the machine: files, programs, HTTP, sockets, SQLite …; also once
  └─ ui.ts         signals, views, routes, queries, and pages in a browser; also once
  └─ math.ts       sin, exp, ln, powers …: the float nearest to the exact value
  └─ compiler.ts   core → flat bytecode (constant folding, tail calls, closures)
  └─ vm.ts         stack VM: frames as arrays, cells for mutable captures,
                   native-method dispatch, checked arithmetic, runtime contracts
  └─ transpiler.ts core → optimized JS (native backend: --native / --target js / --exe)
  └─ pages.ts      the page server of `build --ssr` (Node, Bun) and of `hattele dev`
  └─ rust-transpiler.ts core → Rust, built by rustc (--aot / --target wasm)
  └─ native/*.rs   the runtime of those programs
  └─ formatter.ts  idempotent AST printer
  └─ cli.ts        run/check/verify/build/fmt/repl/disasm/serve/new/bench
```

`hattele build --exe` transpiles to JS and bundles it into a standalone Bun-compiled
binary (JIT speed, process startup included). `hattele build` (default) writes a
portable `.htb` bytecode bundle; `hattele run app.htb` runs it. `hattele run --native` executes the transpiled JS
directly; `hattele build --target js` emits the `.mjs`, with only the part of the runtime that the
program uses (a hello world is 4.5 KB).

## Layout

| Path | Contents |
|---|---|
| `src/` | lexer, parser, checker+verifier, compiler, VM, formatter, CLI/daemon |
| `examples/` | hello, fib, features, shapes (traits), vec_contracts, even_ghost, primes, word_frequency, closures, bench_loop, input, backend, webapp, spa_backend, ui_framework (reactive signals/routing/forms/SSR demo), ui_app (low-level UI in Hattele), math |
| `test/` | full suite (lexer, parser, execution, verification, formatter, CLI, daemon, MCP, LSP, native backend, ownership/stdlib/projects, backend HTTP/DB/SPA, reactive UI framework + real browser/SSR/dev-server checks, security crypto/PQ/taint/sandbox, async/WebSocket, AOT Rust) |
| `benchmarks/bench.ts` | measured numbers (see BENCHMARKS.md) |
| `docs/SPEC.md` | full language specification |
| `docs/AGENT.md` | agent daemon protocol |

## Status

Research-grade v1.0: single-file programs and simple `mod` files; integers are exact within ±(2⁵³−1) (overflow traps in debug, and `i8`…`u32` are held to their width);
strings are UTF-8-ish JS strings with codepoint indexing for `chars()`/indexing;
async functions/blocks/`.await` work (eager futures on the VM, real Promises on
the native backend); no unsafe pointers or general FFI. AOT (Rust) has a subset of
runtime natives (SQLite, gzip, regex and AES say so there — use
`--native`). Semantics are documented in `docs/SPEC.md`.

Licensed under the Apache License 2.0.
