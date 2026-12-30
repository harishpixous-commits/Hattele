// `return`, `break`, `continue`, `?`, blocks, `match` and assignments work wherever an expression may
// stand, in Rust's order, on the VM (debug and release) and in JS. aot.test.ts runs the same programs natively.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { compileSource } from "../src/cli.ts";
import { fuzzProgram } from "./fuzz_program.ts";
import { jsOutcome, outcome, plain } from "./helpers.ts";

const fixture = (name: string) => readFileSync(join(import.meta.dir, "fixtures", `${name}.ht`), "utf8").replace(/\r\n/g, "\n");
const errorsOf = (src: string) => { const r = compileSource(src); return [r.parseError?.msg, ...r.diagnostics.filter((d) => d.level === "error").map((d) => d.code ?? d.msg)].filter(Boolean); };

/** A program for the VM and JS, and for the VM with `--release`. The last one is kept: many tests run it more than once. */
let last: { src: string; res: ReturnType<typeof compileSource>; release: ReturnType<typeof compileSource> } | undefined;
function compiled(src: string) {
  if (last?.src === src) return last;
  const res = compileSource(src), release = compileSource(src, { release: true });
  if (!res.bundle || !release.bundle) throw new Error(`does not compile: ${JSON.stringify(res.parseError ?? res.diagnostics.filter((d) => d.level === "error"))}`);
  return last = { src, res, release };
}

/** What a program prints; it has to be the same on the VM, on the VM with `--release` and in JS. */
async function everywhere(src: string, args: string[] = []): Promise<string> {
  const { res, release } = compiled(src), out = plain(outcome(res, args));
  expect(plain(outcome(release, args, true))).toBe(out);
  expect(plain(await jsOutcome(res, args))).toBe(out);
  return out;
}
const run = async (body: string, items = "") => (await everywhere(`${items}\nfn main() { ${body} }`)).trim();

test("the fixture prints exactly this", async () => {
  expect(await everywhere(fixture("native_flow"))).toBe(`2 1 4 3 | [4, 2, 0] 6
5 6 7 | 7 5 [6]
1 2 3 4 | 135
[5, 8, 9] [3, 0, 0]
1 3? 4? 5 | true 5
11 22 33 never 4
133 55 66 never 60
95 -120
Some(421) None None None
Ok(11) Err("10 is big") Err("14 is big")
a,ñ,😀,0x 1y 8 9 9 [30, 31, 40, 41, 60, 61, 0, 4]
big 20/1, one or pair/1, line 5/1, low pair/1, one or pair/0, dot/0, three high 2/1, big 11/1, 5x4/1, 
42 3 -8 0 100 12
4 two 1 25 30 2 2 7 7
42 20 2
-1 3 3
9 10 own abs
6 3
42 5 [4, 5, 16]
[1, 3, 7] 17 9
0.3333333333333333 707 5 7
3 3 3 3 3 | -3 0 -3 0 0 | 300 255 127 300 300 | -1 0 -1 0 0 | 9007199254740991 255 127 4294967295 9007199254740991 | 0 2147483647 0
9007199254740991 255 44 -56
97 a 1 128512
-9007199254740990 9007199254740988 9007199254740989
9007199254740991 -9007199254740991 -9007199254740991
0 9007199254740991 4 255
3 2 2
`);
});

// The numbers are the arguments of the fixture native_traps.ht.
export const FAILURES = [
  "called `Option::unwrap()` on a `None` value", "called `Result::unwrap()` on an `Err` value: \"too \\\"small\\\"\"", "no value", "no result: \"too \\\"small\\\"\"",
  "division by zero", "remainder by zero", "index out of bounds: the len is 3 but the index is 3", "index out of bounds: the len is 3 but the index is -1",
  "no entry found for key b", "index out of bounds: the len is 1 but the index is 5", "index out of bounds: the len is 1 but the index is 5", "index out of bounds: the len is 3 but the index is 9",
  "cannot parse int from a string value", "cannot parse float from a string value",
  "assertion failed: z > 0", "assertion failed: z is 0", "assertion failed: left == right (left: 0, right: 1)", "assertion failed: with 5 (left: 0, right: 1)", "assertion failed: left != right (left: 0, right: 0)",
  "assertion failed: small(p.n) || p.n == 5", "assertion failed: p . n + 1 < 2",
  "boom 0", "explicit panic", "not yet implemented", "entered unreachable code", "not implemented",
  "shift amount out of range [0, 64)", "shift amount out of range [0, 64)", "insert index out of bounds", "insert index out of bounds",
  "repeat count must be non-negative", "repeat count must be non-negative", "55555 is not a char", "remainder by zero", "division by zero",
  "overflow: 300 does not fit in u8", "called `Option::unwrap()` on a `None` value", "cannot parse int from a string value",
  "mod_pow: negative exponent is not supported", "mod_pow: modulus must be positive", "random_i64() expects a positive integer bound",
  "vec_with_capacity() expects a non-negative capacity", "reserve() expects a non-negative capacity",
];

test("every way to fail has one text", async () => {
  const src = fixture("native_traps");
  for (const [i, text] of FAILURES.entries()) expect(`${i} ${await everywhere(src, [String(i)])}`).toBe(`${i} error: ${text}\n`);
  expect(await everywhere(src, ["43"])).toBe("bye\nexit 3");
}, 60000);

test("endless recursion ends with an error", async () => {
  const deep = "fn deep(n: i64) -> i64 { if n == 0 { 0 } else { 1 + deep(n - 1) } }\nfn nest(n: i64) -> i64 { if n == 0 { 0 } else { 1 + vec![n].iter().map(|x| nest(x - 1)).sum() } }";
  expect(await run('println!("{}", deep(5000));', deep)).toBe("5000");
  expect(await run('println!("{}", deep(9000000));', deep)).toBe("error: stack overflow (call depth exceeded)");
  expect(await run('println!("{}", nest(9000000));', deep)).toBe("error: stack overflow (call depth exceeded)");
}, 60000);

describe("random programs", () => {
  test("print the same on every backend", async () => {
    for (let seed = 1; seed <= 40; seed++) await everywhere(fuzzProgram(seed, { functions: 8 }));
  }, 120000);

  test("fail with the same error, and never where the verifier saw a proof", async () => {
    let failed = 0;
    for (let seed = 1; seed <= 16; seed++) {
      const src = fuzzProgram(seed, { functions: 6, traps: true }), { res } = compiled(src);
      for (let i = 0; i < 6; i++) {
        await everywhere(src, [String(i)]);
        const [, text, line] = outcome(res, [String(i)]).match(/error: (.*) \(.*line (\d+)\)\n$/) ?? [];
        if (!line) continue;
        failed++;
        const kind = /^index/.test(text) ? "index" : /^division/.test(text) ? "division" : /^remainder/.test(text) ? "remainder" : null;
        const claims = res.obligations.filter((o) => o.kind === kind && o.line === +line);
        if (claims.length) expect(claims.map((o) => o.status)).not.toEqual(claims.map(() => "proved"));
      }
    }
    expect(failed).toBeGreaterThan(10);
  }, 120000);
});

describe("rules of control flow", () => {
  test("`break` and `continue` need a loop around them, and a `while` condition is not inside its loop", () => {
    expect(errorsOf("fn main() { let mut n = 0; while { if n > 2 { break; } n < 9 } { n += 1; } }")).toEqual(["break-outside"]);
    expect(errorsOf("fn main() { loop { let f = |x: i64| { break; }; } }")).toEqual(["break-outside"]);
    expect(errorsOf("fn main() { let mut n = 0; while { while n < 3 { n += 1; continue; } n < 9 } { n += 4; } }")).toEqual([]);
  });

  test("a move counts only on the paths that come back", async () => {
    const pick = "fn pick(v: Vec<i64>, c: bool) -> Vec<i64> { if c { return v; } let mut w = v; w.push(9); w }";
    expect(await run('println!("{:?} {:?}", pick(vec![1], true), pick(vec![1], false));', pick)).toBe("[1] [1, 9]");
    expect(errorsOf("fn eat(v: Vec<i64>) -> i64 { len(v) }\nfn main() { let mut v = vec![1]; eat(v); v = vec![5]; println!(\"{:?}\", v); }")).toEqual([]);
    expect(errorsOf("fn eat(v: Vec<i64>) -> i64 { len(v) }\nfn main() { let v = vec![1]; if len(v) > 0 { eat(v); } println!(\"{:?}\", v); }")).toEqual(["use-after-move"]);
  });

  test("a function that always leaves needs no last value", async () => {
    const items = `
      fn id(x: i64) -> i64 { x }
      fn b() -> i64 { { return 1; 0 }; }
      fn c() -> i64 { let c = { return 2; 0 } + 1; }
      fn d() -> i64 { let c = [return 3, 2]; }
      fn e() -> i64 { let c = (1, id(return 4)); }
      fn g(k: i64) -> i64 { match k { 0 => { return 5; } 1 => { panic!("six") } _ => loop { return 7; } }; }
      fn h(k: i64) -> i64 { println!("{}", if k > 0 { return 8; } else { return 9; }); }
      fn i(k: i64) -> i64 { let (c, d) = ({ let y = match Some(k) { a => return 10 }; 0 } / 1, 0); if c > d { c } else { c + c } }
      fn j(k: i64) -> i64 { while { return k; true } { }; }
      fn l(k: i64) -> i64 { for x in { return k + 1; 0..3 } { println!("{}", x); }; }`;
    expect(await run('println!("{} {} {} {} {} {} {} {} {} {} {}", b(), c(), d(), e(), g(0), g(2), h(1), h(0), i(1), j(11), l(11));', items)).toBe("1 2 3 4 5 7 8 9 10 11 12");
  });
  test("a variable from a pattern has its real type", () => {
    expect(errorsOf("fn b(x: bool) -> bool { x }\nfn main() { let (n, ok) = match 1 { 1 => (2, true), _ => (3, false) }; println!(\"{} {} {}\", n, b(ok), b(ok)); }")).toEqual([]);
  });

  test("an arm after one that takes everything is never reached", async () => {
    expect(await run('for n in 0..3 { let r = match (n, n > 1) { (0, _) => "zero", (a, b) => "any", (1, false) => "one", _ => "rest" }; print!("{} ", r); }')).toBe("zero any any");
  });
});

describe("operators", () => {
  test("`as` binds tighter than every binary operator, `-` and `!` tighter than `as`", async () => {
    expect(await run('let n: usize = 5; let i = 3; println!("{} {} {} {} {}", 1 + n as i64 * 2, i < n as i64, n as i64 < i, 10 / 260 as u8, -1 as u8);')).toBe("11 true false 2 255");
    expect(await run('let n: usize = 5; println!("{} {} {}", (n as i64 - 6) as u8 as i64 + 1, 7 % 4 as i64 - 1, -3.abs());')).toBe("256 2 -3");
  });
  test("`!` flips the bits of an integer of any width", async () => {
    expect(await run('let a: u8 = 10; let b: i8 = -128; let c: u32 = 0; let d = 5; println!("{} {} {} {} {} {} {}", !a, !b, !c, !d, ~a, N, !(d == 5));', "const N: u16 = !255;")).toBe("245 127 4294967295 -6 245 65280 false");
    expect(await run('println!("{} {:?}", low(0b1111, 0b0101), vec![0, 1].iter().map(|x| !x).collect());', "fn low(x: i64, m: i64) -> i64 { x & !m }")).toBe("10 [-1, -2]");
  });
  test("a float rounds half away from zero, and its zero has a sign", async () => {
    expect(await run('println!("{} {} {} {}", (-1.5).round(), (2.5).round(), (-2.4).round(), (0.49999999999999994).round());')).toBe("-2 3 -2 0");
    expect(await run('println!("{} {} {} {}", (0.0).signum(), (-0.0).signum(), (-7.5).signum(), (0).signum());')).toBe("1 -1 -1 0");
  });
  test("one function for values of several types", async () => {
    const items = "fn mean<T>(v: Vec<T>) -> f64 { let mut s = 0.0; for x in v { s += x as f64; } s / v.len() as f64 }\nfn text<T>(x: T) -> str { x as str }\nfn cut<T>(x: T) -> u8 { x as u8 }";
    expect(await run('let k: u8 = 7; println!("{} {} {} {} {} {}", mean(vec![1, 2, 4]), mean(vec![0.5, 1.5]), text(2.5), text("s"), cut(300), cut(k));', items)).toBe("2.3333333333333335 1 2.5 s 44 7");
  });
});

describe("constants", () => {
  test("a constant is a fixed value, computed when the program is checked", async () => {
    expect(await run('println!("{} {} {:?}", A, B, C);', "const A: f64 = B as f64 / 4.0;\nconst B: i64 = 3 * 5;\nconst C: (i64, bool) = (B, true);")).toBe("3.75 15 [15, true]");
    expect(errorsOf("const A: i64 = A + 1;\nfn main() { }")).toEqual(["const-expr"]);
    expect(errorsOf("fn f() -> i64 { 1 }\nconst A: i64 = f();\nfn main() { }")).toEqual(["const-expr"]);
  });
  test("a constant that cannot be computed is an error even if nothing uses it", () => {
    for (const bad of ["1 / 0", "1 % (2 - 2)", "9007199254740991 + 1"]) {
      const { obligations } = compileSource(`const A: i64 = ${bad};\nfn main() { }`);
      expect(obligations.map((o) => o.status)).toContain("failed");
    }
  });
});
