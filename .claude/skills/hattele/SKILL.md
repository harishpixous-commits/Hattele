---
name: hattele
description: Write, verify, run, and debug Hattele programs. Use whenever the user asks to write code in Hattele (.ht files), add requires/ensures contracts, prove overflow/division/index safety, fix Hattele compile errors, or use the hattele CLI/MCP tools. Hattele is a Rust-like language with built-in mathematical verification designed for AI agents.
---

# Hattele

Rust-like systems language with contracts and machine-checked proof
obligations (overflow, division, indexing, ensures, termination), an
ownership move-checker, two backends (bytecode VM + JIT transpiler), and
agent-native tooling (CLI JSON, persistent daemon, MCP server).

## Workflow

1. Write `.ht` source.
2. Check: `hattele check file.ht --json` (or MCP `hattele_check`).
   Fix errors and **failed** obligations. Strengthen `requires` bounds
   (`x >= 0 && x <= 100`, `i < len(v)`) to discharge `unknown` obligations.
3. Verify if needed: `hattele verify file.ht` (MCP `hattele_verify`).
4. Run both backends and confirm identical output:
   `hattele run file.ht` and `hattele run --native file.ht`
   (MCP `hattele_run` runs the VM).
5. Format: `hattele fmt file.ht` (idempotent).

On Windows PowerShell, if `bun` is blocked by execution policy use `bun.cmd`.
Run the CLI as `bun run src/cli.ts <cmd>` from the repo root, or use the
built `hattele` binary / MCP tools.

## Syntax essentials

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
    fn at(&self, index: i64) -> i64
        requires { index >= 0 && index < len(self.data) }
    {
        self.data[index]   // in bounds by contract
    }
}

fn main() {
    let mut v = vec![1, 2, 3];
    v.push(4);
    for x in v.iter().map(|n| n * 2).collect::<Vec<i64>>() {
        println!("{}", x);
    }
}
```

- Items: `fn`, `struct` (named/tuple/unit fields, `ghost` proof fields),
  `enum` (tuple/struct/unit variants), `impl`, `trait` (default methods),
  `const NAME: Type = expr;`, `type Alias = ...;`, `mod name;`, `use ...;`.
- Types: `i8..i64 u8..u64 usize f32 f64 bool char str Vec<T> Option<T>
  Result<T,E> Map<K,V> [T; N] (A, B) &T &mut T`, generics erased.
- Expressions: blocks as values, `if/match/while/loop/for`, closures
  `|a| expr`, ranges `a..b`/`a..=b`, `as` casts, `?`, method calls,
  turbofish `collect::<Vec<i64>>()`.
- Macros: `println! print! eprintln! format! assert! assert_eq! assert_ne!
  panic! vec![...] dbg! prove! { }`. Format strings: `{}`, `{:?}`,
  `{:.2}`, `{:>8}`, `{:<8}`.
- Ownership: non-Copy values move on pass/let/assign/construction;
  use-after-move errors. Receivers, `&` params, `clone()`, macro args borrow.
- Integers exact within ±(2⁵³−1); debug traps overflow, release wraps; `i8`..`u32`
  results are held to their width. `&mut` to a scalar: call arguments only.
- Stdlib: `len str int float abs min max sqrt pow input() args()
  env env_or time_ms sleep_ms random_i64 exit`, plus rich `Vec`/`Map`/
  string/numeric/Option/Result methods (see docs/SPEC.md).

## Contracts and verification

Every dangerous operator is an obligation: `/`/`%` (divisor ≠ 0),
`+`/`-`/`*` (fits type), shifts (0 ≤ n < 64), indexing (in bounds).
`ensures` is checked at every return; ghost invariants at construction;
`#[total]` + `decreases` proves termination. Status is
proved/failed/unknown — Hattele proves decidable obligations fast and
checks contracts at runtime in debug builds; it does not claim
byte-level machine-code proofs.

## References

- Full spec: `docs/SPEC.md` · Agent protocol: `docs/AGENT.md`
- Shared agent instructions: `AGENTS.md` · LLM index: `llms.txt`
- Examples: `examples/*.ht` (keep VM/native output identical)
