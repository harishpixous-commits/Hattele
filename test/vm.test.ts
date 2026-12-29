import { describe, expect, test } from "bun:test";
import { checkSource, runSource } from "./helpers.ts";

const out = (src: string) => runSource(src).stdout;

describe("execution", () => {
  test("arithmetic precedence and int division", () => {
    expect(out(`fn main() { println!("{} {} {} {} {}", 2 + 3 * 4, (2 + 3) * 4, 17 / 5, 17 % 5, -7 / 2); }`)).toContain("14 20 3 2 -3");
  });

  test("if as expression, else-if chains", () => {
    const src = `
      fn grade(s: i64) -> str {
        if s >= 90 { "A" } else if s >= 50 { "B" } else { "C" }
      }
      fn main() { println!("{} {} {}", grade(95), grade(60), grade(10)); }`;
    expect(out(src)).toContain("A B C");
  });

  test("while, loop/break/continue, for over range and vec", () => {
    const src = `
      fn main() {
        let mut i: i64 = 0;
        let mut s: i64 = 0;
        while i < 10 { i += 1; if i % 2 == 0 { continue; } s += i; }
        loop { if s > 100 { break; } s += 60; }
        let mut t: i64 = 0;
        for x in vec![10, 20, 30] { t += x; }
        for j in 0..3 { t += j; }
        println!("{} {} {}", s, t, i);
      }`;
    expect(out(src)).toContain("145 63 10");
  });

  test("struct methods, &mut self, field assignment", () => {
    const src = `
      struct Counter { n: i64 }
      impl Counter {
        fn new() -> Counter { Counter { n: 0 } }
        fn inc(&mut self) { self.n += 1; }
        fn get(&self) -> i64 { self.n }
      }
      fn main() {
        let mut c = Counter::new();
        c.inc(); c.inc(); c.inc();
        println!("{}", c.get());
      }`;
    expect(out(src)).toContain("3");
  });

  test("enum match and Option/Result with ?", () => {
    const src = `
      fn half(x: i64) -> Result<i64, str> {
        if x % 2 == 0 { Ok(x / 2) } else { Err("odd") }
      }
      fn quarter(x: i64) -> Result<i64, str> { Ok(half(half(x)?)?) }
      fn main() {
        println!("{:?} {:?}", half(10), half(7));
        match quarter(8) { Ok(v) => println!("ok {}", v), Err(e) => println!("err {}", e) }
        match quarter(6) { Ok(v) => println!("ok {}", v), Err(e) => println!("err {}", e) }
      }`;
    expect(out(src)).toBe('Ok(5) Err("odd")\nok 2\nerr odd\n');
  });

  test("vec methods: push/pop/map/filter/fold/join", () => {
    const src = `
      fn main() {
        let mut v: Vec<i64> = vec![];
        v.push(1); v.push(2); v.push(3);
        let sq = v.iter().map(|x| x * x).collect::<Vec<i64>>();
        println!("{:?} sum={} join={}", sq, sq.iter().sum(), vec!["a", "b"].iter().join("-"));
        println!("fold={}", v.iter().fold(0, |acc, x| acc + x));
        println!("pop={:?} len={}", v.pop(), v.len());
      }`;
    const o = out(src);
    expect(o).toContain("[1, 4, 9] sum=14 join=a-b");
    expect(o).toContain("fold=6");
    expect(o).toContain("pop=Some(3) len=2");
  });

  test("string methods", () => {
    const src = `
      fn main() {
        let s = "  Hello, World  ";
        println!("{}|{}|{}|{}", s.trim(), s.trim().to_lowercase(), "abc".repeat(3), "one two".split_whitespace().len());
        println!("{}{}", 'x'.to_string(), "got");
      }`;
    const o = out(src);
    expect(o).toContain("Hello, World|hello, world|abcabcabc|2");
  });

  test("closures capture by value and by cell", () => {
    const src = `
      fn main() {
        let k: i64 = 10;
        let f = |x: i64| x + k;
        let mut total: i64 = 0;
        let mut add = |n: i64| { total += n; };
        add(1); add(f(2));
        println!("{}", total);
      }`;
    expect(out(src)).toContain("13");
  });

  test("recursion and deep tail recursion", () => {
    const src = `
      fn fact(n: i64) -> i64 { if n <= 1 { 1 } else { n * fact(n - 1) } }
      fn count(n: i64, acc: i64) -> i64 { if n == 0 { acc } else { count(n - 1, acc + 1) } }
      fn main() { println!("{} {}", fact(10), count(100000, 0)); }`;
    expect(out(src)).toContain("3628800 100000");
  });

  test("tuples, destructuring, indexing assignment", () => {
    const src = `
      fn main() {
        let (a, b) = (1, 2);
        let mut v = vec![10, 20, 30];
        v[1] = 99;
        println!("{} {} {} {:?}", a, b, v[1], [5, 6, 7]);
      }`;
    expect(out(src)).toContain("1 2 99 [5, 6, 7]");
  });

  test("floats, casts, formatting precision", () => {
    const src = `
      fn main() {
        println!("{:.2} {} {}", 3.14159, 9.99 as i64, 'A' as i64);
        println!("{}", 1.5 + 2.25);
      }`;
    const o = out(src);
    expect(o).toContain("3.14 9 65");
    expect(o).toContain("3.75");
  });

  test("range materialization and contains via loop", () => {
    const src = `
      fn main() {
        let r = 2..=5;
        println!("{:?} len={}", r, r.len());
        let mut found: bool = false;
        for x in r.iter() { if x == 4 { found = true; } }
        println!("{}", found);
      }`;
    expect(out(src)).toContain("[2, 3, 4, 5] len=4");
  });

  test("bitwise ops and shifts", () => {
    const src = `
      fn main() { println!("{} {} {} {} {}", 12 & 10, 12 | 10, 12 ^ 10, 1 << 10, 256 >> 4); }`;
    expect(out(src)).toContain("8 14 6 1024 16");
  });

  test("wrapping arithmetic does not trap on overflow", () => {
    const src = `
      fn main() {
        let big: i64 = 9007199254740991;
        println!("{}", big.wrapping_add(1));
      }`;
    expect(out(src)).toContain("-9007199254740992");
  });

  test("division by zero traps", () => {
    expect(() => runSource(`fn main() { println!("{}", 1 / 0); }`)).toThrow(/division by zero/);
  });

  test("index out of bounds traps", () => {
    expect(() => runSource(`fn main() { let v = vec![1]; println!("{}", v[5]); }`)).toThrow(/out of bounds/);
  });

  test("checked overflow traps in debug, wraps in release", () => {
    const src = `
      fn main() {
        let big: i64 = 9007199254740991;
        println!("{}", big + 1);
      }`;
    expect(() => runSource(src)).toThrow(/overflow/);
    expect(runSource(src, { release: true }).stdout).toContain("-9007199254740992");
  });

  test("input() reads lines", () => {
    const src = `
      fn main() {
        let a = input();
        let b = input();
        println!("{}+{}", a, b);
      }`;
    expect(runSource(src, { input: "foo\nbar\n" }).stdout).toContain("foo+bar");
  });

  test("short-circuit && || evaluate lazily", () => {
    const src = `
      fn boom() -> bool { panic!("should not run"); }
      fn main() { println!("{} {}", false && boom(), true || boom()); }`;
    expect(out(src)).toContain("false true");
  });

  test("unknown variable is a compile error", () => {
    const res = checkSource(`fn main() { println!("{}", nope); }`);
    expect(res.ok).toBe(false);
    expect(res.diagnostics.some((d) => d.msg.includes("nope"))).toBe(true);
  });

  test("non-exhaustive match is a compile error", () => {
    const res = checkSource(`
      enum E { A, B }
      fn f(e: E) -> i64 { match e { E::A => 1 } }
      fn main() { println!("{}", f(E::A)); }`);
    expect(res.ok).toBe(false);
    expect(res.diagnostics.some((d) => d.code === "non-exhaustive")).toBe(true);
  });

  test("immutable assignment is a compile error", () => {
    const res = checkSource(`fn main() { let x: i64 = 1; x = 2; }`);
    expect(res.ok).toBe(false);
  });

  test("missing struct field is a compile error", () => {
    const res = checkSource(`
      struct P { x: i64, y: i64 }
      fn main() { let p = P { x: 1 }; println!("{}", p.x); }`);
    expect(res.ok).toBe(false);
  });
});
