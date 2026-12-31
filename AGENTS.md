# AGENTS.md — working with the Hattele codebase

Hattele is a Rust-like programming language with built-in mathematical
verification, built for AI coding agents (Claude, Codex, Gemini, Copilot,
Cursor, Aider, and any MCP client). This file is agent-agnostic: every
agent that reads `AGENTS.md` (the open agents.md convention) gets the same
instructions. Claude Code: see `CLAUDE.md`. MCP clients: this repo ships
`.mcp.json` / `.cursor/mcp.json` / `.vscode/mcp.json` configs for the
`hattele mcp` server.

## Commands (run from repo root)

```sh
bun run src/cli.ts run examples/fib.ht          # VM backend (reference)
bun run src/cli.ts run --native examples/fib.ht # JIT backend (must agree on output)
bun run src/cli.ts check <files...> [--json] [--strict]
bun run src/cli.ts verify <file.ht> [--json]
bun run src/cli.ts fmt <file.ht>                # canonical formatting (idempotent)
bun test                                        # full suite
bun run benchmarks/bench.ts                     # measured performance table
bun run src/cli.ts test <files...>              # #[test] runner (--native, --json)
bun run src/cli.ts doc <file> -o out.html       # API documentation
bun run src/cli.ts lsp                          # language server (editors)
bun run src/cli.ts add <path>                   # add dep to hattele.toml
bun run src/cli.ts package <file> --platform all # deployment artifacts (Docker/AWS/Windows/systemd/Fly/Render)
bun run src/cli.ts deploy <file> --platform docker # package + docker build
bun run src/cli.ts debug <file>                 # VM debugger: break/step/print
bun run src/cli.ts fuzz <file> [--runs N]       # fuzz fuzz_case(x) for crashes
bun run src/cli.ts run <file> --sandbox --timeout-ms 5000 --max-memory 64MB
bun run src/cli.ts schema                       # machine-readable language schema (JSON)
bun run src/cli.ts fix <file>                   # auto-fix unused vars + missing effects
bun run src/cli.ts build <file> --target browser -o lib.mjs  # browser/frontend library module
bun run src/cli.ts build examples/ui_app.ht --target web -o ui_app.html  # low-level browser UI app written in Hattele (index.html+app.mjs with -o dir)
bun run src/cli.ts dev examples/ui_framework.ht --port 3000  # SSR + hydration + live-reload dev server for reactive UI apps
bun run src/cli.ts build examples/ui_framework.ht --target web --ssr -o dist  # SSR bundle: app.mjs + index.html + server.mjs (run: node dist/server.mjs --port 3000, or bun)
bun run src/cli.ts mem <file> [--json]                # smart memory allocation report (arena/pool/capacity tips)
bun run src/cli.ts run <file> --mem-stats             # VM allocator stats to stderr
bun run src/cli.ts harness <file> --cases cases.json --native --bench --json  # THE Harness: compile+verify+mem+sandboxed cases+parity, one verdict (also daemon method `harness`, MCP tool `hattele_harness`)
bun run src/cli.ts profile <file> [--json]              # VM per-function step profile (hot spots first)
bun run src/cli.ts clean                                # remove .hattele-build/ + .hattele-native/ caches
bun run src/cli.ts completions bash [-o file]           # shell completions (bash|zsh|powershell|fish)
bun run src/cli.ts remove <dep>                         # remove a dep from hattele.toml
bun run src/cli.ts build <file> --aot --triple x86_64-unknown-linux-gnu  # cross-compile AOT (target must be installed)
bun run src/cli.ts build <file> --target wasm -o app.wasm  # WebAssembly (WASI) binary; needs rustup target wasm32-wasip1
bun run src/cli.ts test <files...> --coverage          # VM line coverage (JSON with --json)
bun run src/cli.ts run examples/completeness.ht        # HashSet/URL/CSV/JWT/logging/dates/args demo (VM=native=AOT)
bun run src/cli.ts build examples/fib.ht --exe -o dist/fib.exe
```

Windows/PowerShell note: the global `bun` shim is a `.ps1` and may be blocked
by execution policy — invoke `bun.cmd` instead (e.g. `& bun.cmd test`).
Inside Bun (`bun test`, tests) `process.execPath` is the bun binary; use that
to spawn the CLI, never hardcode `bun`.

Agent programmatic access (prefer these over scraping stderr):

- **MCP**: `hattele mcp` (stdio) or `hattele mcp --http` — tools `hattele_check`,
  `hattele_run`, `hattele_verify`, `hattele_harness`, `hattele_format`,
  `hattele_disasm`, `hattele_symbols`, `hattele_repl`. See `docs/AGENT.md`.
- **Daemon**: `hattele serve` — newline JSON-RPC (`compile` cached by
  content hash, `run`, `format`, ...). See `docs/AGENT.md`.
- **CLI JSON**: `check --json`, `verify --json` emit structured diagnostics
  with stable `code` strings (listed in `docs/SPEC.md` §7).

## Workflow for any Hattele change

0. `hattele harness <file> --json` (or MCP `hattele_harness` / daemon
   `harness`) — the single evaluation loop: fix failures stage by stage
   (compile diagnostics → failed obligations → case diffs/traps → parity).
1. `hattele check <file> --json` — fix errors and **failed** obligations.
   `unknown` obligations are warnings unless `--strict`.
2. `hattele run <file>` **and** `hattele run --native <file>` — outputs must
   match exactly (both backends are parity-tested in `test/native.test.ts`).
3. `hattele fmt <file>` then `hattele fmt <file> --check`.
4. `bun test` — all suites must pass (lexer, parser, VM, verifier, formatter,
   CLI, daemon, MCP, native backend, ownership/stdlib/projects).

## Language essentials (full spec: `docs/SPEC.md`)

- Rust-like syntax: `fn`, `struct`, `enum`, `impl`, `trait`, `match`,
  closures `|x| ...`, `let mut`, ranges `a..b` / `a..=b`, `as` casts, `?`.
- Every expression has one type, or the program does not compile. No implicit conversions
  except between integer types (range-checked) and from integers to floats. Leave types out
  freely; `type-unknown` asks for an annotation. `match` has to cover every value.
- Contracts on functions: `requires { P }`, `ensures { Q }` (`result` =
  return value), `decreases { m }`, attributes `#[total]` (it ends, with all it runs) and
  `#[never_panics]` (nothing it runs may stop the program); loop annotations
  `invariant { P } decreases { m }`; `prove! { P }` inline; `ghost name: { P }`
  proof-only struct fields.
- Every dangerous operator creates a verification obligation: division
  (divisor ≠ 0), overflow, shifts, indexing, and a callee's `requires`. The verifier answers
  proved/failed/unknown via interval + relational analysis. Strengthen
  `requires` bounds (`x >= 0 && x <= 100`, `i < len(v)`) to discharge them.
- Ownership: non-Copy values move on pass/let/assign/struct-literal;
  use-after-move is a compile error. `&` params, receivers, `clone()`,
  and macro arguments borrow. Copy: ints, floats, bool, char, `&T`.
- Integers are exact within ±(2⁵³−1); debug arithmetic traps on overflow,
  release wraps. `i8`/`i16`/`i32`/`u8`/`u16`/`u32` results are held to their width.
  Using an integer where a narrower type is declared is range-checked in every mode
  (`narrowing` obligation), as is `u64`/`usize` going below zero; `as` truncates.
- `&mut` to a scalar works as a call argument (`f(&mut x)`, `&mut v[i]`, `&mut p.n`);
  storing or returning one is a compile error. Float integral division is float division (typed, `DivF`).
- Stdlib highlights: `Vec`/`Map`/`Option`/`Result` methods,
  `len/str/int/float/abs/min/max/sqrt/pow`, `input()`, `args()`,
  `env/env_or/time_ms/sleep_ms/random_i64`, `exit`,
  `read_file/write_file`, `json_parse/json_stringify` (built-in `Json` enum),
  `py_call(module, function, args)/py_run(code, input)/npm_call(module, function, args)`
  -> `Result<Json, str>` (Python and npm libraries; one interpreter start per call),
  `serve(port, handler)` HTTP server + `respond/html_response/json_response/
  file_response/with_header/with_cors/static_response` (`serve` in JS and native
  programs, helpers everywhere; SPA hosting per docs/FRONTEND.md), frontend UI
  builtins `ui_text/ui_attr/ui_el/ui_fragment/ui_classes/ui_doc` (all backends),
  reactive UI framework (all backends: web/JS has live DOM; VM/JS-native/Rust
  AOT/WASM have no page, `render_to_string` gives the HTML,
  `navigate` sets the path, queries fetch synchronously with curl outside
  rendering; browser DOM builtins still trap):
  signals `signal/state/computed/effect/use_effect/batch/untracked`, views
  `el/text/fragment/when/on/each/each_keyed`, forms `field/number_field/
  checkbox/select_field/ev_*`, routing `route/router/link/navigate/route_path/
  router_mode`, CSS `style/scoped`, async `query_fetch/query_json`, SSR
  `mount/hydrate/render_to_string`; plus browser-only `dom_mount/dom_set/
  dom_text/dom_value/dom_attr/dom_on/dom_remove/dom_append/web_fetch` (built with
  `--target web`; `--ssr` adds a page server; `hattele dev` adds live
  reload), math builtins
  `gcd/lcm/is_prime/prime_factors/binom/mod_pow`, synchronous
  SQLite `db_open/db_exec/db_run/db_query/db_query_p/db_close` (VM and JS, not `--aot`). Macros:
  `println! print! eprintln! format! assert! assert_eq! assert_ne!
  panic! vec![...] dbg! prove!{}`. `println!` format: `{}`, `{name}`,
  `{:.2}`, `{:?}`, `{:>8}`/`{:<8}`.

## Layout

| Path | What |
|---|---|
| `src/lexer.ts` | single-pass lexer, interned symbols |
| `src/parser.ts` | recursive-descent + Pratt parser, contracts syntax |
| `src/load.ts` | reads the files of a program and their modules into one tree |
| `src/types.ts` | type engine: infers and checks every type, binds each call to its function |
| `src/signatures.ts`, `src/patterns.ts` | types of all built-ins; exhaustiveness of `match` |
| `src/codes.ts` | the stable diagnostic codes |
| `src/checker.ts` | ownership moves, borrows, effects, taint, integer ranges |
| `src/flow.ts` | verifier: proves obligations with intervals and relations along every path |
| `src/proofs.ts` | the verifier's answers kept between runs |
| `src/lower.ts` | checked AST → the small core language that every backend compiles |
| `src/compiler.ts` | core → bytecode (VM backend) |
| `src/vm.ts` | stack VM, checked arithmetic, runtime contracts |
| `src/transpiler.ts` | core → JS (native/JIT backend, `--exe`, browser) |
| `src/common.ts` | the built-ins that only compute, for the VM and for JS |
| `src/host.ts` | the built-ins that need the machine (files, programs, HTTP, sockets, secrets, databases), for the VM and for JS |
| `src/ui.ts` | the UI framework (signals, views, routes, queries, pages), for the VM and for JS; `src/native/ui.rs` in native code |
| `src/pages.ts` | the page server that `build --ssr` writes into `server.mjs` and `hattele dev` runs; `__serve_pages` in `src/native/ui.rs` answers alike |
| `src/math.ts`, `src/native/math.rs` | `sin` … `powf`: the same steps twice, always the nearest float. Change both; `test/math.test.ts` proves the errors from the text of the first |
| `src/rust-transpiler.ts` | core → Rust (`--aot`, `--target wasm`) |
| `src/native/*.rs` | the runtime of native programs, all built-ins among it |
| `src/formatter.ts` | idempotent AST printer |
| `src/cli.ts` | CLI + `serve` daemon + MCP tools, resources and prompts |
| `src/mcp.ts` | MCP protocol: versions, stdio and HTTP transports |
| `src/lsp.ts` | the server for editors: messages, hover, definitions and completion for all files of a program |
| `examples/*.ht` | runnable examples (keep VM/native parity for all examples; ui_framework runs headless on VM/native/AOT, ui_app needs `--target web`) |
| `test/*.test.ts` | suites incl. native parity + MCP protocol; `rust.test.ts` runs random programs against `rustc` |
| `docs/SPEC.md`, `docs/AGENT.md` | language spec, daemon protocol |
| `llms.txt` | llms.txt index for LLM consumption |
| `skills/hattele/SKILL.md` | Agent Skill (Claude & compatible agents) |

## Rules

- Never claim Hattele proves programs to machine-code bytes. Hattele
  proves decidable obligations and says `unknown` otherwise. Honesty in
  docs/benchmarks is a feature.
- Performance claims must come from `benchmarks/bench.ts` runs on the
  current machine (see `BENCHMARKS.md` for methodology and caveats).
- Keep all backends in parity. What the language means belongs into `src/types.ts` or
  `src/lower.ts`, once; a backend only writes down the core it is given. A new form of
  expression needs a case in `test/fuzz_expr.ts` or `test/fuzz_program.ts`.
- A built-in is one line in `src/signatures.ts`, a function `__<name>` or `__<type>_<name>` in
  `src/common.ts` (in `src/host.ts` when it needs the machine, in `src/ui.ts` for the UI) and one with the same name in `src/native`;
  both get arguments of the types in that line and check nothing again. `test/builtins.ts` then calls it
  on every backend by itself, and `test/fixtures/answers.txt` says what comes out where it is easy to get
  wrong. What touches files, programs or the network goes into `test/fixtures/host.ht`, which the VM, Bun,
  Node and native code have to answer alike. Such a function first asks whether the right is denied
  (`__try("NET", …)`), and never gives a text of the program to a shell or to curl as an option.
- Signals and pages are compared with simple models: `test/fuzz_signals.ts` writes random programs for all
  backends, and `test/page_checks.ts` draws random pages on the small DOM of `test/dom.ts` and in a real browser.
- `dist/*.exe` (~110 MB Bun binaries) must never be committed — see `.gitignore`.
