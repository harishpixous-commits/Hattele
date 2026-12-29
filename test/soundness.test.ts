import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { compileSource } from "../src/cli.ts";
import { transpile } from "../src/transpiler.ts";
import { runSource } from "./helpers.ts";

const statusOf = (src: string, kind: string) => compileSource(src).obligations.filter((o) => o.kind === kind).map((o) => o.status);
const codesOf = (src: string) => compileSource(src).diagnostics.filter((d) => d.level === "error").map((d) => d.code);

/** What the JS backend (release semantics) prints. */
function jsOut(src: string): string {
  const res = compileSource(src);
  const dir = mkdtempSync(join(tmpdir(), "ht-sound-"));
  try {
    const file = join(dir, "p.mjs");
    writeFileSync(file, transpile(res.program!, res.checker!));
    const r = spawnSync(process.execPath, ["run", file], { encoding: "utf8" });
    return r.stdout.replace(/\r\n/g, "\n").trim();
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** VM and JS backend must print the same thing. */
function runBoth(src: string): string {
  const vm = runSource(src).stdout.trim();
  expect(jsOut(src)).toBe(vm);
  return vm;
}

describe("verifier never proves what can fail", () => {
  const main = (body: string) => `fn main() { ${body} }`;
  const cases: [string, string, string][] = [
    ["variable changed by a loop", "division", main("let mut d = 5; for i in 0..5 { d = d - 1; } println!(\"{}\", 10 / d);")],
    ["variable changed by a closure", "division", main("let mut d = 5; let mut z = || { d = 0; }; z(); println!(\"{}\", 10 / d);")],
    ["variable changed in one branch", "division", "fn f(c: bool) -> i64 { let mut d = 5; if c { d = 0; } 10 / d } fn main() { f(true); }"],
    ["variable changed through &mut", "division", "fn z(d: &mut i64) { *d = 0; } fn main() { let mut d = 5; z(&mut d); println!(\"{}\", 10 / d); }"],
    ["else branch of ==", "division", "fn f(x: i64) -> i64 { if x == 1 { 0 } else { 10 / x } } fn main() { f(0); }"],
    ["length fact after pop", "index", "fn f(mut v: Vec<i64>) -> i64 requires { len(v) > 2 } { v.pop(); v[2] } fn main() { f(vec![1, 2, 3]); }"],
    ["index bumped after its check", "index", "fn f(v: Vec<i64>) { let mut i = 0; while i < len(v) { i += 1; v[i]; } } fn main() { f(vec![1]); }"],
    ["cast that wraps", "division", "fn f(x: i64) -> i64 requires { x == 256 } { 10 / (x as u8) } fn main() { f(256); }"],
  ];
  for (const [name, kind, src] of cases) {
    test(name, () => {
      const st = statusOf(src, kind);
      expect(st.length).toBeGreaterThan(0);
      expect(st).not.toContain("proved");
    });
  }

  test("ensures sees returns inside loops and reassigned parameters", () => {
    expect(statusOf("fn f(n: i64) -> i64 ensures { result > 0 } { let mut i = 0; while i < 3 { if i == n { return 0; } i += 1; } 1 } fn main() { f(1); }", "ensures")).toEqual(["failed"]);
    expect(statusOf("fn f(mut b: i64) -> i64 ensures { result == b } { b = 7; b } fn main() { f(1); }", "ensures")).toEqual(["unknown"]);
    expect(statusOf("fn f(mut b: i64) -> i64 ensures { result == b } { let mut s = |k: i64| { b = k; }; s(7); b } fn main() { f(1); }", "ensures")).toEqual(["unknown"]);
  });

  test("termination needs a lower bound", () => {
    const f = (req: string) => `#[total] fn f(n: i64) -> i64 ${req} decreases { n } { if n == 0 { 0 } else { f(n - 1) } } fn main() { f(3); }`;
    expect(statusOf(f(""), "termination")).toEqual(["unknown"]);
    expect(statusOf(f("requires { n >= 0 }"), "termination")).toEqual(["proved"]);
  });

  test("callers owe the callee's requires", () => {
    const f = "fn f(x: i64) -> i64 requires { x > 0 } { x } ";
    expect(statusOf(f + "fn main() { f(1); }", "requires")).toEqual(["proved"]);
    expect(statusOf(f + "fn main() { f(0); }", "requires")).toEqual(["unknown"]);
  });

  test("cached proofs are dropped when a contract, owner or position changes", () => {
    const verifyCache = new Map();
    const run = (src: string) => compileSource(src, { verifyCache }).obligations;
    const main = " fn main() { println!(\"{}\", f(0)); }";
    expect(run("fn f(x: i64) -> i64 { x }" + main).length).toBe(0);
    expect(run("fn f(x: i64) -> i64 requires { x > 0 } { x }" + main).map((o) => o.status)).toEqual(["unknown"]);
    expect(run("fn f(x: i64) -> i64 requires { x >= 0 } { x }" + main).map((o) => o.status)).toEqual(["proved"]);
    const fns = "fn d(a: i64, b: i64) -> i64 {\n  a / b\n}\nfn main() { println!(\"{}\", d(1, 1)); }";
    const line = (src: string) => run(src).find((o) => o.kind === "division")!.line;
    expect([line(fns), line("\n\n" + fns), line(fns.replace("{\n  a / b", "{\n\n  a / b"))]).toEqual([2, 4, 3]);
  });

  test("deeply nested loops do not blow up verification time", () => {
    let body = "s += v[0];";
    for (let i = 0; i < 12; i++) body = `let mut i${i} = 0; while i${i} < 3 { ${body} i${i} += 1; }`;
    const src = `fn f(v: Vec<i64>) -> i64 requires { len(v) > 0 } { let mut s = 0; ${body} s } fn main() { f(vec![1]); }`;
    const t0 = performance.now();
    expect(statusOf(src, "index")).toEqual(["proved"]);
    expect(performance.now() - t0).toBeLessThan(5000);
  });

  test("ordinary loops are still proved", () => {
    const src = "fn f(v: Vec<i64>) { let mut i = 0; while i < len(v) { v[i]; i += 1; } for j in 0..len(v) { v[j]; } let n = len(v); let mut k = 0; while k < n { v[k]; k += 1; } } fn main() { f(vec![1]); }";
    expect(statusOf(src, "index")).toEqual(["proved", "proved", "proved"]);
  });
});

describe("declared types are enforced", () => {
  const bad = [
    'fn main() { let x: i64 = "a"; println!("{}", x); }',
    'fn f(x: i64) { println!("{}", x); } fn main() { f("a"); }',
    'struct P { x: i64 } fn main() { let p = P { x: "a" }; println!("{}", p.x); }',
    'fn main() { let mut x: i64 = 1; x = "a"; println!("{}", x); }',
    'fn main() { let v: Vec<i64> = vec!["a"]; println!("{}", len(v)); }',
    'fn main() { let mut v = vec![1]; v.push("a"); println!("{}", len(v)); }',
    'enum E { A(i64) } fn main() { let e = E::A("a"); match e { E::A(n) => println!("{}", n), } }',
  ];
  for (const src of bad) test(src.slice(0, 60), () => expect(codesOf(src)).toContain("type-mismatch"));
  test("generics, Option and integer-to-float stay accepted", () => {
    expect(codesOf('fn id<T>(x: T) -> T { x } fn main() { let f: f64 = 1; let o: Option<i64> = None; println!("{} {} {} {}", id("a"), id(2), f, o.is_none()); }')).toEqual([]);
  });
  test("literals must fit", () => expect(codesOf('fn main() { let x: u8 = 300; println!("{}", x); }')).toContain("literal-range"));
});

describe("&mut to scalars", () => {
  test("writes reach the caller on every kind of place", () => {
    expect(runBoth(`
      struct P { n: i64 }
      fn bump(d: &mut i64, by: i64) -> i64 { *d += by; *d }
      fn twice(d: &mut i64) { bump(d, 1); bump(&mut *d, 1); }
      fn swap2(a: &mut i64, b: &mut i64) { let t = *a; *a = *b; *b = t; }
      fn say(s: &mut str) { *s = *s + "!"; }
      fn drain(n: &mut i64) -> i64 { while *n > 0 { *n -= 1; } *n }
      fn main() {
        let mut d = 5; twice(&mut d);
        let mut e = 1; swap2(&mut d, &mut e);
        let mut s = "hi"; say(&mut s);
        let mut v = vec![1, 2]; bump(&mut v[1], 40);
        let mut p = P { n: 1 }; bump(&mut p.n, 1);
        println!("{} {} {} {} {} {}", d, e, s, v[1], p.n, drain(&mut e));
      }`)).toBe("1 7 hi! 42 2 0");
  });
  const rejected: [string, string][] = [
    ["mut-ref-unsupported", "fn main() { let mut x = 1; let r = &mut x; *r = 2; }"],
    ["mut-ref-unsupported", "fn f(v: &mut Vec<i64>) { *v = vec![]; } fn main() { let mut v = vec![1]; f(&mut v); }"],
    ["assign-shared-ref", "fn f(d: &i64) { *d = 0; } fn main() { let x = 1; f(&x); }"],
    ["borrow-immutable", "fn f(d: &mut i64) { *d = 0; } fn main() { let x = 1; f(&mut x); }"],
    ["double-mut-borrow", "fn f(a: &mut i64, b: &mut i64) { *a = *b; } fn main() { let mut x = 1; f(&mut x, &mut x); }"],
  ];
  for (const [code, src] of rejected) test(`${code}: ${src.slice(0, 40)}`, () => expect(codesOf(src)).toContain(code));
});

describe("integer widths", () => {
  const add = 'fn add(a: i32, b: i32) -> i32 { a + b } fn main() { println!("{}", add(2147483647, 1)); }';
  test("debug traps, release wraps", () => {
    expect(() => runSource(add)).toThrow(/does not fit in i32/);
    expect(runSource(add, { release: true }).stdout.trim()).toBe("-2147483648");
  });
  test("wrapping, saturating and exact 32-bit products agree across backends", () => {
    expect(runBoth(`fn w(a: i32, b: i32) -> i32 { a.wrapping_add(b) } fn s(a: i32, b: i32) -> i32 { a.saturating_add(b) }
      fn m(a: u32, b: u32) -> u32 { a.wrapping_mul(b) } fn u(a: u8) -> u8 { a + 5 }
      fn main() { println!("{} {} {} {}", w(2147483647, 1), s(2147483647, 1), m(4294967295, 4294967295), u(250)); }`)).toBe("-2147483648 2147483647 1 255");
  });
});

describe("shift overflow is checked, proved or wrapped like + - *", () => {
  const main = (body: string) => `fn main() { ${body} }`;
  test("a shift that leaves the declared type fails verification", () => {
    expect(statusOf(`fn f() -> i64 { 1 << 63 } fn main() { }`, "overflow")).toEqual(["failed"]);
    expect(statusOf(`fn f() -> u8 { 100 << 2 } fn main() { }`, "narrowing")).toEqual(["failed"]);
    expect(statusOf(`fn f() -> u8 { let a: u8 = 100; a << 2 } fn main() { }`, "overflow")).toEqual(["failed"]);
    expect(statusOf(`fn g(x: i64, n: i64) -> i64 requires { x >= 0 && x < 1000 && n >= 0 && n <= 10 } { x << n } fn main() { }`, "overflow")).toEqual(["proved"]);
  });
  test("shift overflow traps in debug and wraps in release, matching the JS backend", () => {
    const src = main('println!("{}", 1 << 63);');
    expect(() => runSource(src)).toThrow(/overflow/);
    expect(runSource(src, { release: true }).stdout.trim()).toBe("0");
    expect(jsOut(src)).toBe("0");
  });
  test("narrow shifts and shift-assignments keep their width in release", () => {
    const src = main('let a: u8 = 200; println!("{}", a << 1);');
    expect(() => runSource(src)).toThrow(/does not fit in u8/);
    expect(runSource(src, { release: true }).stdout.trim()).toBe("144");
    expect(jsOut(src)).toBe("144");
    const src2 = main('let mut a: u8 = 200; a <<= 1; let mut b: i8 = -128; b >>= 1; let c: i8 = -128; println!("{} {} {}", a, b, c << 1);');
    expect(runSource(src2, { release: true }).stdout.trim()).toBe("144 -64 0");
    expect(jsOut(src2)).toBe("144 -64 0");
  });
});

test("fmt --check ignores CRLF line endings", () => {
  const dir = mkdtempSync(join(tmpdir(), "ht-crlf-"));
  try {
    const file = join(dir, "a.ht");
    writeFileSync(file, 'fn main() {\n    println!("hi");\n}\n'.replace(/\n/g, "\r\n"));
    expect(spawnSync(process.execPath, ["run", join(import.meta.dir, "..", "src", "cli.ts"), "fmt", "--check", file], { encoding: "utf8" }).status).toBe(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
