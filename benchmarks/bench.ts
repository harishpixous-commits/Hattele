#!/usr/bin/env bun
// Hattele benchmarks — measured on this machine, printed as a table.
//   bun run benchmarks/bench.ts
// Categories:
//   1. Cold CLI process: `bun src/cli.ts check` startup + compile.
//   2. Warm in-process compile (parse+check+verify+bytecode) per iteration.
//   3. Agent daemon (serve): first compile vs cached repeat request.
//   4. Scaling: generated programs with 100 / 500 / 1000 functions.
//   5. Runtime: VM loop & fib vs equivalent hand-written JS.

import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { compileSource } from "../src/cli.ts";
import { VM } from "../src/vm.ts";

const ROOT = join(import.meta.dir, "..");
const CLI = join(ROOT, "src", "cli.ts");

function genProgram(nFns: number): string {
  let s = "";
  for (let i = 0; i < nFns; i++) {
    s += `fn f${i}(x: i64) -> i64 requires { x >= 0 && x <= 1000000 } ensures { result >= 0 } {
  let y: i64 = x * 2 + ${i};
  if y > 100 { y - 1 } else { y }
}
`;
  }
  s += `fn main() { println!("{}", f0(21)); }\n`;
  return s;
}

function timeIt(label: string, fn: () => void, iters = 20): number {
  fn(); // JIT warmup
  const t0 = performance.now();
  for (let i = 0; i < iters; i++) fn();
  const ms = (performance.now() - t0) / iters;
  console.log(`  ${label.padEnd(52)} ${ms.toFixed(3)} ms`);
  return ms;
}

console.log("Hattele benchmarks");
console.log("==================");

// 1. cold CLI
{
  const t0 = performance.now();
  const r = spawnSync(process.execPath, ["run", CLI, "check", join(ROOT, "examples", "fib.ht"), "--json"], { encoding: "utf8" });
  const ms = performance.now() - t0;
  if (r.status !== 0) console.log("  cold CLI check FAILED", r.stderr);
  else console.log(`  cold CLI process (bun startup + check fib.ht)      ${ms.toFixed(1)} ms`);
}

// 2. warm compile
{
  console.log(" warm in-process compile (parse+check+verify+bytecode):");
  const hello = `fn main() { println!("hi {}", 1 + 2); }`;
  timeIt("fib-sized program (2 fns)", () => compileSource(`
    #[total]
    fn fib(n: i64) -> i64 requires { n >= 0 } decreases { n } ensures { result >= 0 } {
      if n < 2 { n } else { fib(n - 1) + fib(n - 2) }
    }
    fn main() { println!("{}", fib(10)); }
  `), 100);
  timeIt("hello program (1 fn)", () => compileSource(hello), 100);
}

// 4. scaling
{
  console.log(" scaling (warm compile):");
  for (const n of [100, 500, 1000]) {
    const src = genProgram(n);
    timeIt(`${n} functions (${(src.length / 1024).toFixed(0)} KiB source)`, () => {
      const r = compileSource(src);
      if (!r.ok) throw new Error("compile failed: " + JSON.stringify(r.diagnostics.slice(0, 2)));
    }, 20);
  }
}

// 3. daemon
{
  console.log(" agent daemon (serve):");
  const proc = Bun.spawn([process.execPath, "run", CLI, "serve"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const reader = proc.stdout.getReader();
  let buf = "";
  const roundtrip = async (obj: any) => {
    const t0 = performance.now();
    proc.stdin.write(enc.encode(JSON.stringify(obj) + "\n"));
    await proc.stdin.flush();
    while (!buf.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) throw new Error("daemon closed");
      buf += dec.decode(value);
    }
    const idx = buf.indexOf("\n");
    const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
    return { res: JSON.parse(line), ms: performance.now() - t0 };
  };
  try {
    const src = genProgram(200);
    const a = await roundtrip({ id: 1, method: "compile", params: { source: src } });
    console.log(`  first compile (200 fns)                            ${a.ms.toFixed(2)} ms ok=${a.res.result.ok}`);
    const b = await roundtrip({ id: 2, method: "compile", params: { source: src } });
    console.log(`  repeat compile (cache hit)                         ${b.ms.toFixed(3)} ms cached=${b.res.result.cached}`);
    const edited = src.replace("x * 2 + 0", "x * 3 + 0");
    const c = await roundtrip({ id: 3, method: "compile", params: { source: edited } });
    console.log(`  one-function edit recompile (200 fns)              ${c.ms.toFixed(2)} ms`);
    const run = await roundtrip({ id: 4, method: "run", params: { source: `fn main() { println!("daemon ok"); }` } });
    console.log(`  daemon run roundtrip                               ${run.ms.toFixed(2)} ms out=${JSON.stringify(run.res.result.stdout)}`);
  } finally { proc.kill(); }
}

// 5. runtime
{
  console.log(" runtime (VM bytecode interpreter vs hand-written JS):");
  const prog = compileSource(`
    fn fib(n: i64) -> i64 requires { n >= 0 } { if n < 2 { n } else { fib(n - 1) + fib(n - 2) } }
    fn main() {
      let mut total: i64 = 0;
      let mut i: i64 = 0;
      while i < 1000000 { total += i % 97; i += 1; }
      println!("{} {}", total, fib(22));
    }
  `);
  if (!prog.bundle) { console.log("  runtime program failed to compile"); }
  else {
    const vm = new VM(prog.bundle, {});
    const t0 = performance.now();
    const r = vm.run();
    const vmMs = performance.now() - t0;
    const tj = performance.now();
    let total = 0;
    for (let i = 0; i < 1000000; i++) total += i % 97;
    const fib = (n: number): number => (n < 2 ? n : fib(n - 1) + fib(n - 2));
    const f = fib(22);
    const jsMs = performance.now() - tj;
    console.log(`  VM  (1e6 loop + fib(22))                           ${vmMs.toFixed(1)} ms  -> ${r.stdout.trim()}`);
    console.log(`  JS  equivalent                                     ${jsMs.toFixed(1)} ms  -> ${total} ${f}`);
    // native transpiled backend (subprocess: includes Bun startup)
    const { transpile } = await import("../src/transpiler.ts");
    const { writeFileSync, mkdirSync } = await import("node:fs");
    mkdirSync(join(ROOT, ".hattele-native"), { recursive: true });
    const nf = join(ROOT, ".hattele-native", "bench-runtime.mjs");
    writeFileSync(nf, transpile(prog.program!, prog.checker!));
    const times: number[] = [];
    let nout = "";
    for (let k = 0; k < 3; k++) {
      const tk = performance.now();
      const rr = spawnSync(process.execPath, ["run", nf], { encoding: "utf8" });
      times.push(performance.now() - tk);
      nout = rr.stdout.trim();
      if (rr.status !== 0) { console.log("  native bench failed:", rr.stderr); break; }
    }
    times.sort((a, b) => a - b);
    console.log(`  Native JS backend (1e6 loop + fib(22), subprocess incl. startup) ${times[1]?.toFixed(1)} ms -> ${nout}`);
    console.log(`  (VM is an interpreter; native backend runs JIT-compiled JS)`);
  }
}
console.log("done.");
