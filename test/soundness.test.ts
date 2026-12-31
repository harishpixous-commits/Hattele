import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { compileSource } from "../src/cli.ts";
import { codesOf, jsOut, runBoth, runSource } from "./helpers.ts";

const statusOf = (src: string, kind: string) => compileSource(src).obligations.filter((o) => o.kind === kind).map((o) => o.status);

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
    ["another variable of the same name in a loop", "index", main("let w = vec![0]; let x = 1; loop { let x = 5; if x > 2 { break; } } println!(\"{}\", w[x - 5]);")],
    ["`break` inside a loop inside a loop", "index", main("let w = vec![0]; let mut a = 5; loop { let mut a = 0; while a < 3 { a += 1; if a == 2 { break; } } if a > 1 { a = 7; break; } } println!(\"{}\", w[a - 7]);")],
    ["variable changed in a `match` guard", "index", main("let w = vec![0]; let mut n = 0; match Some(1) { Some(x) if { n = 10; x > 3 } => {}, _ => println!(\"{}\", w[n]) }")],
    ["argument read before a later argument changes its variable", "requires", "fn g(a: i64, b: i64) -> i64 requires { a < 5 } { a } fn main() { let mut i = 10; g(i, { i = 0; 1 }); }"],
    ["constant that divides by zero", "division", "const G: i64 = 1 / 0; fn main() { }"],
  ];
  for (const [name, kind, src] of cases) {
    test(name, () => {
      const st = statusOf(src, kind);
      expect(st.length).toBeGreaterThan(0);
      expect(st).not.toContain("proved");
    });
  }

  // Every function breaks its own `ensures` when it runs.
  const broken: [string, string][] = [
    ["str ==", `fn f() -> str ensures { result == "abd" } { "abc" }`],
    ["str <", `fn f() -> str ensures { result < "aa" } { "b" }`],
    ["char ==", "fn f(c: char) -> bool ensures { result } { c == 'a' }"],
    ["NaN takes the else branch", "fn f(x: f64) -> f64 ensures { result >= 0.0 } { if x < 0.0 { 0.0 } else { x } }"],
    ["NaN is not equal to itself", "fn f(x: f64) -> f64 ensures { result == x } { x }"],
    ["min of NaN", "fn f(x: f64) -> f64 ensures { result <= 1.0 } { min(x, 1.0) }"],
    ["float remainder", "fn f(x: f64) -> f64 requires { x >= 0.0 } ensures { result <= 1.5 } { x % 2.5 }"],
    ["float division", "fn f(x: f64) -> f64 requires { x > 0.0 && x < 1.0 } ensures { result == 0.0 } { x / 2.0 }"],
    ["float between two integers", "fn f(x: f64) -> bool ensures { result == false } { x > 2.0 && x < 3.0 }"],
    ["float > is not >= the next integer", "fn f(x: f64) -> f64 requires { x > 2.0 } ensures { result >= 3.0 } { x }"],
    ["float sum in a loop", "fn f() -> f64 ensures { result == 1.0 } { let mut s = 0.0; for i in 0..10 { s += 0.1; } s }"],
    ["float (a + b) - b", "fn f(a: f64, b: f64) -> f64 ensures { result == a } { (a + b) - b }"],
    ["constant 1.0 / 3.0", "const X: f64 = 1.0 / 3.0; fn f() -> f64 ensures { result == 0.0 } { X }"],
    ["constant 300 as u8", "const X: i64 = 300 as u8 as i64; fn f() -> i64 ensures { result == 300 } { X }"],
    ["constant 1.9 as i64", "const X: i64 = 1.9 as i64; fn f() -> bool ensures { result } { X > 1 }"],
    ["parameter named like a constant", "const N: i64 = 5; fn f(N: i64) -> i64 ensures { result == 5 } { N }"],
    ["!x of an integer", "fn f(x: i64) -> i64 ensures { result >= 0 } { !x }"],
    ["division rounds toward zero", "fn f(x: i64) -> i64 requires { x == -7 } ensures { result == -4 } { x / 2 }"],
    ["remainder of a negative number", "fn f(x: i64) -> i64 requires { x <= -1 && x >= -9 } ensures { result >= 0 } { x % 5 }"],
    ["length of an emoji in UTF-16 units", `fn f() -> usize ensures { result == 2 } { "😀".len() }`],
    ["field of a parameter", "struct P { x: i64 } fn f(p: P) -> i64 ensures { result == 0 } { let q = p.x; q }"],
    ["variable changed by a closure", "fn f() -> i64 ensures { result == 0 } { let mut x = 0; let mut g = || { x = 5; }; g(); x }"],
    ["field changed through &mut", "struct P { x: i64 } fn set(p: &mut P) { p.x = 9; } fn f() -> i64 ensures { result == 1 } { let mut p = P { x: 1 }; set(&mut p); p.x }"],
    ["x.old is the value on entry", "struct C { n: i64 } fn f(c: &mut C) -> i64 ensures { c.old.n == c.now.n } { c.n = c.n + 1; c.n }"],
    ["a local variable called result", "fn f() -> i64 ensures { result == 5 } { let result = 5; let y = 6; y + result - result }"],
  ];
  for (const [name, src] of broken) test(`wrong \`ensures\`: ${name}`, () => {
    const r = compileSource(`${src} fn main() { }`);
    expect(r.diagnostics.filter((d) => d.level === "error" && !d.msg.startsWith("verification failed")).map((d) => d.msg)).toEqual([]);
    const st = r.obligations.filter((o) => o.kind === "ensures").map((o) => o.status);
    expect(st.length).toBe(1);
    expect(st).not.toContain("proved");
  });

  test("the verifier follows the order of evaluation", () => {
    expect(statusOf(main("let mut i = 10; let mut v = vec![1]; v[i] = { i = 0; 5 };"), "index")).toEqual(["proved"]); // value first, then the place
    expect(statusOf(main("let w = vec![1]; let mut i = 0; let x = w[i] + { i = 9; 1 };"), "index")).toEqual(["proved"]);
    expect(statusOf(main("let w = vec![1]; let mut i = 0; let x = { i = 9; 1 } + w[i];"), "index")).toEqual(["failed"]);
  });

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
    // the type of `a` comes from the body of another function
    const eq = (body: string) => run(`fn g() { ${body} } fn f() -> bool ensures { result } { let a = g(); a == a } fn main() { f(); }`).map((o) => o.status);
    expect([eq("1"), eq("0.0 / 0.0"), eq("1")]).toEqual([["proved"], ["unknown"], ["proved"]]);
    // which `f` is called depends on the `use` above it
    const using = (m: string) => run(`mod a { fn f(x: i64) -> i64 requires { x >= 0 } { x } }\nmod b { fn f(x: i64) -> i64 requires { x > 0 } { x } }\nuse ${m}::f;\nfn main() { f(0); }`).map((o) => o.status);
    expect([using("a"), using("b"), using("a")]).toEqual([["proved"], ["unknown"], ["proved"]]);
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
    // a pattern gives copies of numbers: assigning through one would silently change nothing
    ["mut-ref-unsupported", "fn main() { let mut v = vec![1, 2]; for x in &mut v { *x += 1; } }"],
    ["mut-ref-unsupported", "fn main() { let mut o = Some(5); match &mut o { Some(x) => { *x = 6; } None => {} } }"],
    ["mut-ref-unsupported", "fn main() { let mut t = (1, 2); let (a, b) = &mut t; *a = b; }"],
    ["assign-immutable", "fn main() { let c = Box::new(7); *c = 9; }"],
    // a loop that goes over a list would see the change, or never end
    ["use-while-borrowed", "fn main() { let mut v = vec![1]; for x in v { v.push(x); } }"],
    ["use-while-borrowed", "struct P { v: Vec<i64> } impl P { fn add(&mut self, x: i64) { self.v.push(x); } fn f(&mut self) { for x in &self.v { self.add(x); } } } fn main() { }"],
    ["use-while-borrowed", "fn main() { let mut m: Map<str, i64> = Map::new(); for (k, n) in &m { m.remove(k); } }"],
    ["use-while-borrowed", "fn main() { let mut v = vec![1]; for x in &v { v = vec![*x]; } }"],
    ["borrow-immutable", "fn f(d: &mut i64) { *d = 0; } fn main() { let x = 1; f(&mut x); }"],
    ["double-mut-borrow", "fn f(a: &mut i64, b: &mut i64) { *a = *b; } fn main() { let mut x = 1; f(&mut x, &mut x); }"],
  ];
  for (const [code, src] of rejected) test(`${code}: ${src.slice(0, 40)}`, () => expect(codesOf(src)).toContain(code));

  test("a loop may change other fields and what it goes over a copy of", () => {
    expect(runBoth(`struct P { v: Vec<i64>, n: i64 } struct Q { k: i64 }
      impl P { fn f(&mut self) { for x in &self.v { self.n += x; } for x in self.v.clone() { self.v.push(x); } } }
      fn main() { let mut p = P { v: vec![1, 2], n: 0 }; p.f(); let mut qs = vec![Q { k: 1 }]; for q in &mut qs { q.k += 1; } println!("{:?} {} {}", p.v, p.n, qs[0].k); }`)).toBe("[1, 2, 1, 2] 3 2");
  });
  test("a place that is borrowed `&mut` cannot be used by a later argument", () => {
    const items = `struct P { x: i64, y: i64, v: Vec<i64> }
      impl P { fn a(&mut self, n: &mut i64) { *n = 1; } fn b(&self, n: &mut i64) { *n = 2; } fn c(&mut self, k: i64) {} fn get(&self) -> i64 { self.x } }
      fn f(a: &mut i64, b: i64) { *a = b; } fn g(a: &mut i64) -> i64 { *a = 1; 2 } fn h(b: i64, a: &mut i64) { *a = b; }
      fn f2(a: &mut i64, b: &mut i64) { *a = 1; } fn f3(a: &mut i64, b: &i64) { *a = *b; } fn f4(a: &i64, b: &mut i64) { *b = *a; }
      fn w(v: &mut Vec<i64>, n: usize) { v.push(n as i64); } fn w2(v: &mut Vec<i64>, n: &Vec<i64>) { v.push(1); }
      fn new() -> P { P { x: 1, y: 2, v: vec![1, 2] } }`;
    const used = "use-while-borrowed", twice = "double-mut-borrow";
    for (const [body, ...codes] of [
      ["let mut n = 1; f(&mut n, 2); h(n, &mut n); h(g(&mut n), &mut n); f(&mut n, { let n = 3; n });"],
      ["let mut n = 1; f(&mut n, n);", used],
      ["let mut n = 1; f(&mut n, n + 1);", used],
      ["let mut n = 1; f(&mut n, g(&mut n));", used],
      ["let mut n = 1; f(&mut n, { n = 3; 0 });", used],
      ["let mut n = 1; f3(&mut n, &n);", used],
      ["let mut n = 1; f2(&mut n, &mut n);", twice],
      ["let mut n = 1; f4(&n, &mut n);", twice],
      ["let mut p = new(); f2(&mut p.x, &mut p.y); f(&mut p.x, p.y); f(&mut p.v[0], p.y);"],
      ["let mut p = new(); f(&mut p.x, p.x);", used],
      ["let mut p = new(); f(&mut p.x, p.get());", used],
      ["let mut p = new(); f(&mut p.v[0], p.v[1]);", used],
      ["let mut p = new(); f2(&mut p.v[0], &mut p.v[1]);", twice],
      ["let mut i = 0; let v = vec![1]; f(&mut i, v[i]);", used],
      ["let mut p = new(); p.a(&mut p.x);", twice],
      ["let mut p = new(); p.b(&mut p.x);", twice],
      ["let mut p = new(); let mut n = 1; p.a(&mut n); p.c(p.x); p.v.push(p.v[0]); p.v.push(p.x);"],
      ["let mut v = vec![1]; w(&mut v, v.len());", used],
      ["let mut v = vec![1]; w(&mut v, len(v));", used],
      ["let mut v = vec![1]; w2(&mut v, &v);", used],
    ]) expect(`${body} ${codesOf(`${items} fn main() { ${body} }`)}`).toBe(`${body} ${codes}`);
  });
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
