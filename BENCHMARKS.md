# Hattele benchmarks (measured)

Measured 2026-12-21 on Windows 11, Bun 1.4.4, this machine, via
`bun run benchmarks/bench.ts`. Re-run to reproduce; numbers vary by machine.

| Measurement | Time |
|---|---|
| Cold CLI process (`hattele check examples/fib.ht --json`, incl. Bun startup) | 80.9 ms |
| Warm compile, hello (1 fn) | 0.030 ms |
| Warm compile, fib with contracts (2 fns) | 0.668 ms |
| Warm compile, generated 100 fns (14 KiB) | 6.0 ms |
| Warm compile, generated 500 fns (73 KiB) | 29.3 ms |
| Warm compile, generated 1000 fns (145 KiB) | 58.5 ms |
| Daemon first compile, 200 fns | 192.6 ms (incl. spawn pipe setup) |
| Daemon repeat compile (byte-identical source, cache hit) | 2.3 ms round-trip, 0.0 ms server-side |
| Daemon one-function edit, 200 fns (full warm recompile) | 19.3 ms |
| Daemon run round-trip | 2.8 ms |
| VM runtime: 10⁶-iteration loop + fib(22) | 282 ms |
| Native JS backend, same program (subprocess incl. Bun startup) | 112 ms total (~30 ms compute, ~9× faster than VM) |
| Same algorithm hand-written in JS | 10.1 ms |

Absolute times vary ±2× with machine load (earlier same-day runs measured
~half these values); ratios between backends/approaches are stable. Warm
agent-loop compiles remain sub-millisecond for typical programs either way.

## Reading these numbers honestly

- Hattele's pipeline stage is edit → checked bytecode (parse + type-check +
  interval verification + bytecode) — sub-millisecond warm for agent-sized
  files, and still fast at 1000 functions. End-to-end native-binary builds
  (proof checking + ahead-of-time code generation) are a different, heavier
  pipeline stage; Hattele trades machine-code proof guarantees for feedback
  speed, and says so: obligations are proved/failed/unknown, with runtime
  contract checks in debug builds.
- Runtime: Hattele has two backends. The bytecode VM is an interpreter
  (~28× slower than hand-written JITted JS on tight numeric loops). The
  native backend (`--native`, `--target js`, and `--exe` builds) transpiles
  to JS for Bun's JIT: ~30 ms compute for the loop+fib benchmark above
  (~9× faster than the VM, within ~3× of hand-written JS; the rest of the
  112 ms subprocess time is Bun process startup). Ahead-of-time native
  code (µs startup, KiB binaries) remains faster still — the native
  backend closes most of the gap to JITted languages, not to AOT code.
- Cold CLI time is dominated by runtime (Bun) startup; the daemon eliminates it.

## Design position

Hattele optimizes the agent edit→check→run loop: verified bytecode in
milliseconds, JIT-speed execution when you need it, zero-install setup on
Windows/macOS/Linux. Compile-time verification is interval/relational —
decidable obligations are proved, the rest are reported `unknown` (or
enforced at runtime in debug) rather than blocking on heavyweight proof
search.
