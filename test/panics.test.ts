// `#[never_panics]`, `#[effects(..)]` and the verifier speak about everything that a function can run.
import { describe, expect, test } from "bun:test";
import { compileSource } from "../src/cli.ts";
import { FN_SIGS, METHOD_SIGS, TOTAL } from "../src/signatures.ts";
import { fuzzExpressions } from "./fuzz_expr.ts";
import { fuzzProgram } from "./fuzz_program.ts";
import { codesOf, outcome, runBoth, runSource } from "./helpers.ts";

const items = `
trait Shape { fn area(&self) -> i64; fn name(&self) -> str { "shape" } }
struct Sq { n: i64 } impl Shape for Sq { fn area(&self) -> i64 { let v = vec![self.n]; v[3] } }
trait Calm { fn id(&self) -> i64; } struct C1 { n: i64 } impl Calm for C1 { fn id(&self) -> i64 { self.n } } struct C2 { n: i64 } impl Calm for C2 { fn id(&self) -> i64 { 7 } }
const LIMIT: i64 = 10; const NAMES: Vec<str> = ["a", "b"];
fn small(x: i64) -> i64 requires { x < 100 } { x + 1 } fn boom(x: i64) -> i64 { panic!("no") } fn same(x: i64) -> i64 { x }
fn even(n: i64) -> bool { if n <= 0 { true } else { odd(n - 1) } } fn odd(n: i64) -> bool { if n <= 0 { false } else { even(n - 1) } }
fn pick<F>(f: F) -> i64 { f(1) } async fn later(x: i64) -> i64 { x }`;

/** Why the function may panic, or "" when it provably does not. */
function why(fn: string): string {
  const r = compileSource(`${items}\n#[never_panics]\n${fn}\nfn main() { }`), o = r.obligations.filter((o) => o.kind === "never-panics");
  const errors = r.parseError ? [r.parseError.msg] : r.diagnostics.filter((d) => d.level === "error").map((d) => d.msg);
  if (errors.length || o.length !== 1) return `does not compile: ${errors}`;
  return o[0].status === "proved" ? "" : o[0].msg;
}

/** Why the function may never end, or "" when it provably ends. */
function endless(items: string, fn: string, attrs = "#[total]"): string {
  const r = compileSource(`${items}\n${attrs}\n${fn}\nfn main() { }`);
  expect(r.parseError ?? r.diagnostics.filter((d) => d.level === "error")).toEqual([]);
  return r.obligations.find((o) => o.kind === "termination" && o.status !== "proved")?.msg ?? "";
}

describe("`#[total]` speaks about everything a function runs", () => {
  const items = `
    struct P { x: i64 } impl P { fn down(&self, n: i64) -> i64 decreases { n } { if n <= 0 { self.x } else { self.down(n - 1) } } fn round(&self, n: i64) -> i64 { self.round(n) } }
    fn even(n: i64) -> bool requires { n >= 0 } decreases { 2 * n } { if n == 0 { true } else { odd(n - 1) } }
    fn odd(n: i64) -> bool requires { n >= 0 } decreases { 2 * n + 1 } { if n == 0 { false } else { even(n - 1) } }
    fn ping(n: i64) -> i64 { pong(n) } fn pong(n: i64) -> i64 { ping(n - 1) }
    fn spin() -> i64 { let mut i = 0; loop { i += 1; if i > 5 { break; } } i } fn up(n: i64) -> i64 { let mut i = 0; while i < n decreases { n - i } { i += 1; } i }
    trait Shape { fn area(&self) -> i64; } struct Sq { n: i64 } impl Shape for Sq { fn area(&self) -> i64 { spin() } }
    fn pick(f, x: i64) -> i64 { f(x) } fn tree(n: i64) -> i64 { [1, 2].map(|x| tree(n - x)).sum() }`;
  for (const fn of [
    "fn t(p: &P) -> i64 { p.down(5) + p.down(2) }", "fn t(n: i64) -> bool requires { n >= 0 } { even(n) || odd(n) }", "fn t(v: Vec<i64>) -> i64 { v.map(up).sum() }",
    "fn t(n: i64) -> i64 { let mut s = 0; for i in 0..n { s += i % 3; } s }", "fn t(n: i64) -> i64 { if n > 3 { t(n - 2) } else { 0 } }",
  ]) test(fn, () => expect(endless(items, fn)).toBe(""));
  for (const [fn, why] of [
    ["fn t(p: &P) -> i64 { p.round(1) }", "it runs `round`, and there recursive call"], ["fn t(n: i64) -> i64 { up(ping(n)) }", "here from `ping` to `pong`) (line 5)"],
    ["fn t() -> i64 { let f = |x| x + spin(); f(1) }", "it runs `spin`, and there loop"], ["fn t(s: Shape) -> i64 { s.area() }", "it runs `spin`"],
    ["fn t(f) -> i64 { f(1) }", "the call of `f` runs a function that is not known here"], ["fn t(v: Vec<i64>, f) -> Vec<i64> { v.map(f) }", "`map` runs a function that is not known here"],
    ["fn t() -> str { input() }", "`input` waits"], ["fn t(n: i64) -> i64 { tree(n) }", "it runs `tree`"], ["fn t(v: Vec<i64>) -> i64 { if len(v) > 9 { v.map(|x| t(vec![x])).sum() } else { 0 } }", "recursive call"],
    ["fn t(x: f64) -> f64 { if x > 0.0 { t(x / 2.0) } else { x } }", "recursive call"],
  ]) test(fn, () => expect(endless(items, fn)).toContain(why));
  test("`#![total]` asks it of every function", () => {
    expect(endless("#![total]\nfn f() -> i64 { let mut i = 0; while i < 5 { i += 1; } i }", "fn t() { }", "")).toContain("loop termination not established");
  });
});

describe("`#[never_panics]` is proved", () => {
  for (const fn of [
    "fn t(x: i64) -> i64 requires { x < 100 } { x + 1 }",
    "fn t(x: i64) -> i64 { small(LIMIT) }",
    "fn t(v: Vec<i64>) -> Vec<bool> { v.map(|x| x > 1) }",
    "fn t(v: Vec<i64>) -> Vec<bool> { v.map(even) }",
    "fn t(x: i64) -> bool { let f = |y| y > x; f(3) }",
    "fn t(s: Shape) -> str { s.name() }",
    "fn t(s: Calm) -> i64 { s.id() }",
    "fn t(x: i64) -> bool { even(x) }",
    "fn t(x: Option<i64>) -> i64 { x.unwrap_or(1) }",
    "fn t(x: Option<i64>) -> Option<i64> { Some(x?) }",
    "fn t(x: i64) -> i64 { -x.abs() }",
    "fn t(x: i32) -> i32 requires { x > 0 } { -x }",
    "fn t(x: i32, y: i32) -> i32 requires { y > 0 } { x / y }",
    "fn t(x: i64, y: i64) -> i64 requires { y != 0 } { x / y }",
    "fn t(x: i64) -> i64 { x.rem_euclid(7) }",
    "fn t(x: u8) -> char { x as char }",
    "fn t(m: Map<str, i64>) -> Option<i64> { m.get(\"a\") }",
    "fn t(v: Vec<i64>) -> i64 { if len(v) > 0 { v[0] } else { 0 } }",
    "fn t(x: i64) -> i64 requires { x > 5 } { assert!(x > 3); x }",
    "fn t(x: i64) -> i64 { if x > 3 { assert!(x > 3); } x }",
    "fn t(x: i64) -> i64 { return x; panic!(\"never\") }",
    "fn t(s: bool) -> i64 { int(s) }",
    "fn t(s: str) -> i64 { s.parse::<i64>().unwrap_or(0) }",
    "fn t(n: u8) -> Vec<i64> { [0; n] }",
    "fn t(n: i64) -> i64 { let mut k = 0; for i in 0..n { if i > 5 { k = i; } } k }",
    "fn t(n: i64) -> i64 { exit(1) }",
    "fn t(n: i64) -> i64 { later(n).await }",
  ]) test(fn, () => expect(why(fn)).toBe(""));
});

describe("`#[never_panics]` is not claimed", () => {
  for (const [fn, reason] of [
    ["fn t(x: i64) -> i64 { x + 1 }", "`+` result may overflow i64"],
    ["fn t(x: i64) -> i64 { small(x) }", "precondition of `small`"],
    ["fn t(v: Vec<i64>) -> Vec<i64> { v.map(|x| x + 1) }", "`+` result may overflow i64"],
    ["fn t(v: Vec<i64>) -> Vec<i64> { v.map(boom) }", "it runs `boom`, and there `panic!`"],
    ["fn t(x: i64) -> i64 { let f = boom; f(3) }", "it runs `boom`, and there `panic!`"],
    ["fn t<F>(f: F) -> i64 { f(3) }", "`f` runs a function that is not known here"],
    ["fn t<F>(f: F, v: Vec<i64>) -> Vec<i64> { v.map(f) }", "`map` runs a function that is not known here"],
    ["fn t(x: i64) -> i64 { pick(same) }", "it runs `pick`"],
    ["fn t(s: Shape) -> i64 { s.area() }", "it runs `area`, and there index"],
    ["fn t(x: Option<i64>) -> i64 { x.unwrap() }", "`unwrap`"],
    ["fn t(x: Result<i64, str>) -> i64 { x.expect(\"a\") }", "`expect`"],
    ["fn t(x: i32) -> i32 { -x }", "`-` may overflow"],
    ["fn t(x: i32) -> i32 { x.abs() }", "`abs` may overflow"],
    ["fn t(x: i32, y: i32) -> i32 requires { y != 0 } { x / y }", "`/` may overflow"],
    ["fn t(x: i64) -> i64 { x.pow(9) }", "`pow`"],
    ["fn t(x: i64, y: i64) -> i64 { x.rem_euclid(y) }", "divisor may be zero"],
    ["fn t(x: i64) -> char { x as char }", "not every number is a `char`"],
    ["fn t(m: Map<str, i64>) -> i64 { m[\"a\"] }", "may not have this key"],
    ["fn t(v: Vec<i64>) -> Vec<i64> { v[0..2] }", "range may be out of bounds"],
    ["fn t(v: Vec<i64>) -> i64 { v[0] }", "index may be out of bounds"],
    ["fn t(x: i64) -> str { NAMES[x] }", "index may be out of bounds"],
    ["fn t(x: i64) -> i64 { assert!(x > 3); x }", "`assert!` is not shown to hold"],
    ["fn t(x: i64) -> i64 { prove! { x > 3 }; x }", "`prove!` is not shown to hold"],
    ["fn t(x: i64) -> i64 { if x > 3 { return x; } unreachable!() }", "`unreachable!` may be reached"],
    ["fn t(s: str) -> i64 { int(s) }", "`int`"],
    ["fn t(n: i64) -> Vec<i64> { [0; n] }", "length may be negative"],
    ["fn t(n: i64) -> i64 { let mut k = 0; for i in 0..n { k = boom(i); } k }", "it runs `boom`"],
    ["fn t(p: str) -> str { read_file(p).unwrap_or(\"\") }", "`read_file`"],
    ["fn t<T>(a: T, b: T) -> T { a + b }", "`+` on a type that is not known here"],
    ["fn t(a: Vec<i64>) -> i64 { a.iter().sum() }", "`sum`"],
    ["fn t(a: i64) -> str { format!(\"{}\", 10 / a) }", "divisor may be zero"],
    ["fn t(x: i64) -> i64 ensures { result > 0 } { x }", "postcondition"],
  ]) test(fn, () => expect(why(fn)).toContain(reason));
});

test("no random function stops for which this was proved", () => {
  let proved = 0, stopped = 0;
  const runs = (src: string, args: string[]) => {
    const res = compileSource("#![never_panics]\n" + src), calm = new Set(res.obligations.filter((o) => o.kind === "never-panics" && o.status === "proved").map((o) => o.fn));
    proved += calm.size;
    if (res.bundle) for (const arg of args) {
      const [, where] = outcome(res, [arg]).match(/^error: [^]* \(in ([^,]*), line \d+\)$/m) ?? [];
      if (where) stopped++;
      if (calm.has(where)) throw new Error(`\`${where}\` stops with argument ${arg}:\n${src}`);
    }
  };
  for (let seed = 1; seed <= 25; seed++) {
    for (const traps of [false, true]) runs(fuzzProgram(seed, { functions: 6, traps }), ["0", "1", "2", "3", "4", "5"]);
    for (const { source, calls } of fuzzExpressions(seed, 12))
      runs(`${source}\nfn main() { match int(args()[0]) { ${calls.map((c, i) => `${i} => println!("{}", ${c}),`).join(" ")} _ => {} } }`, calls.map((_, i) => `${i}`));
  }
  expect(proved).toBeGreaterThan(300);
  expect(stopped).toBeGreaterThan(50);
}, 60000);

test("what the list of total built-ins says holds for every kind of value", async () => {
  const ints = ["0", "-1", "7", "9007199254740991", "-9007199254740991"], floats = ["0.0", "-2.5", "1e300", "(0.0 / 0.0)", "(1.0 / 0.0)"], strs = ['""', '"a b"', '"-7"', '"ä😀"'], fn = (n: number) => `|${"abc".slice(0, n).split("").join(", ")}| `;
  const values: Record<string, string[]> = {
    I: ints, N: [...ints, ...floats], J: ints, L: ["vec![1]", ...strs], Z: [...ints, ...strs, "vec![1.5]"], A: [...ints, '"x"'], P: [...strs, "'x'"], str: strs, "?I": [""], "Vec<str>": ["vec![]", 'vec!["--a", "b"]'],
    Vec: ["{ let v: Vec<i64> = vec![]; v }", "vec![3, -1, 3, 9007199254740991]"], char: ["'x'", "'😀'"], bool: ["true"], int: ints, float: floats,
    Option: ["Some(4)", "{ let n: Option<i64> = None; n }"], Result: ['"5".parse::<i64>()', '"x".parse::<i64>()'], Map: ["{ let mut m = Map::new(); m.insert(3, 1); m }"], HashSet: ["{ let mut s = HashSet::new(); s.insert(3); s }"],
    T: ["3"], S: [], K: ["3"], V: ["1"], Q: ["3"], O: ["3"], "Vec<U>": ["vec!['x']"], "HashSet<T>": ["HashSet::new()"],
    "fn(T) -> U": [fn(1) + "a"], "fn(T) -> bool": [fn(1) + "a > 2"], "fn(A, T) -> A": [fn(2) + "a"], "fn(T, T) -> T": [fn(2) + "b"], "fn(T, T) -> Y": [fn(2) + "a.cmp(b)"], "fn(T) -> X": [fn(1) + "a"],
    "fn() -> T": ["|| 1"], "fn(E) -> T": [fn(1) + "1"], "fn(T) -> Option<U>": [fn(1) + "Some(a)"], "fn(T) -> Result<U, E>": [fn(1) + '"5".parse::<i64>()'],
  };
  // these depend on more than a type, or end the program
  const special: Record<string, [string, string[]]> = { min: ["(S)", []], max: ["(S)", []], collect: ["()", []], parse: ["()", ["::<i64>", "::<f64>", "::<u8>"]] }, skip = new Set(["exit", "input", "read_line"]);
  const split = (s: string) => { const out: string[] = []; let depth = 0, cur = ""; for (const c of s) { if (c === "," && !depth) { out.push(cur.trim()); cur = ""; } else { if ("(<".includes(c)) depth++; if (")>".includes(c) && !cur.endsWith("-")) depth--; cur += c; } } return cur.trim() ? [...out, cur.trim()] : out; };
  const inside = (s: string) => { let depth = 0, i = 0; do { if (s[i] === "(") depth++; else if (s[i] === ")") depth--; i++; } while (depth); return s.slice(1, i - 1); };
  const body: string[] = [];
  let calls = 0;
  for (const [type, names] of Object.entries(TOTAL)) for (const name of names) {
    if (skip.has(name)) continue;
    const given = type ? METHOD_SIGS.get(type)?.get(name) : FN_SIGS.get(name), [sig, turbos] = given ? [given, []] : special[name] ?? [];
    if (!sig) throw new Error(`no signature for ${type}.${name}`);
    const params = split(inside(sig)).filter((p) => p !== "?I" && !p.endsWith("*"));
    for (const self of type ? values[type] : [""]) for (let k = 0; k < 5; k++) {
      const args = params.map((p, i) => { const vs = p === "S" ? values[type] : values[p]; if (!vs) throw new Error(`no value for ${p} of ${type}.${name}`); return vs[(k + i) % vs.length]; });
      const turbo = turbos?.length ? turbos[k % turbos.length] : "";
      const of = type === "int" ? "x" : type ? "y" : "";
      body.push(`{ ${type ? `let mut ${of} = ${self}; ` : ""}${name === "now_iso" || name === "time_ms" ? "" : "let z = "}${type ? `${of}.` : ""}${name}${turbo}(${args.join(", ")}); }`);
      calls++;
    }
  }
  expect(calls).toBeGreaterThan(1500);
  const src = `${Array.from({ length: Math.ceil(body.length / 100) }, (_, i) => `fn part${i}() {\n${body.slice(i * 100, i * 100 + 100).join("\n")}\n}`).join("\n")}\nfn main() { ${Array.from({ length: Math.ceil(body.length / 100) }, (_, i) => `part${i}();`).join(" ")} println!("end"); }`;
  const errors = compileSource(src).diagnostics.filter((d) => d.level === "error").map((d) => `${d.msg} in ${src.split("\n")[d.line - 1]}`);
  expect(errors.slice(0, 5)).toEqual([]);
  expect(runBoth(src).split("\n").pop()).toBe("end");
}, 60000);

describe("no body is left out", () => {
  const wrong = "let v = vec![1]; let w = v; len(v); 10 / 0";
  for (const [name, src] of [
    ["the default method of a trait", `trait T { fn n(&self) -> i64; fn f(&self) -> i64 { ${wrong} } } struct A { n: i64 } impl T for A { fn n(&self) -> i64 { self.n } } fn main() { }`],
    ["a module inside a module", `mod a { mod b { fn f() -> i64 { ${wrong} } } } fn main() { }`],
    ["a method in a module", `mod a { struct A { n: i64 } impl A { fn f(&self) -> i64 { ${wrong} } } } fn main() { }`],
  ]) test(name, () => {
    expect(codesOf(src)).toContain("use-after-move");
    expect(compileSource(src.replace("let w = v; ", "")).obligations.map((o) => `${o.kind} ${o.status}`)).toContain("division failed");
  });
  test("numbers there have their types", () => {
    const src = (body: string) => `trait H { fn v(&self) -> f64; fn w(&self) -> u8; fn half(&self) -> f64 { self.v() / 2.0 } fn more(&self) -> u8 { self.w() + 100 } }
      struct A { n: f64 } impl H for A { fn v(&self) -> f64 { self.n } fn w(&self) -> u8 { 200 } }
      mod a { mod b { fn half(x: f64) -> f64 { x / 2.0 } } } fn main() { ${body} }`;
    expect(runBoth(src('println!("{} {}", A { n: 5.0 }.half(), a::b::half(7.0));'))).toBe("2.5 3.5");
    expect(() => runSource(src('println!("{}", A { n: 5.0 }.more());'))).toThrow(/300 does not fit in u8/);
  });
});

test("effects of trait methods and of functions used as values count", () => {
  const src = (sig: string, body: string) => `trait Store { fn save(&self, s: str) -> bool; } struct Disk { n: i64 } impl Store for Disk { fn save(&self, s: str) -> bool { write_file("x.txt", s).is_ok() } }
    struct Mem { n: i64 } impl Store for Mem { fn save(&self, s: str) -> bool { len(s) > 0 } } fn put(s: str) -> bool { write_file("y.txt", s).is_ok() } #[effects("net")] fn t(${sig}) { ${body} } fn main() { }`;
  for (const [sig, body, codes] of [
    ["s: Store", 's.save("a");', ["missing-effect"]], ["s: Mem", 's.save("a");', []], ["v: Vec<str>", "v.map(put);", ["missing-effect"]],
    ["", 'let f = put; f("z");', ["missing-effect"]], ["", 'let f = |x| put(x); f("z");', ["missing-effect"]], ["v: Vec<str>", "v.map(|x| len(x));", []],
  ] as const) expect(`${body} ${codesOf(src(sig, body))}`).toBe(`${body} ${codes}`);
});

test("an unsigned variable never goes below zero", () => {
  const src = (body: string) => `fn f(a: i64) -> usize { ${body} } fn main() { println!("{}", f(-2)); }`;
  for (const [body, bad] of [["let mut x: usize = 1; x *= a; x", -2], ["let mut x: usize = 1; x += a; x", -1], ["let mut x: usize = 8; x /= a; x", -4], ["let mut v: Vec<usize> = vec![1]; v[0] += a; v[0]", -1], ["let mut x: usize = 1; x -= 3; x", -2]] as const)
    for (const release of [false, true]) expect(() => runSource(src(body), { release })).toThrow(`overflow: ${bad} does not fit in usize`);
  expect(runBoth(src("let mut x: usize = 8; x += 2; x *= 3; x /= 4; x %= 5; x"))).toBe("2");
});
