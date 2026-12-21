import { describe, expect, test } from "bun:test";
import { checkSource, runSource } from "./helpers.ts";

function obsOf(src: string, kind: string) {
  const res = checkSource(src);
  return { res, obs: res.obligations.filter((o) => o.kind === kind) };
}

describe("verification", () => {
  test("division obligation proved by requires x != 0", () => {
    const { obs } = obsOf(`
      fn inv(x: i64) -> i64 requires { x != 0 } { 100 / x }
      fn main() { println!("{}", inv(4)); }`, "division");
    expect(obs.some((o) => o.status === "proved")).toBe(true);
  });

  test("division by literal zero fails verification", () => {
    const { obs } = obsOf(`
      fn f() -> i64 { 100 / 0 }
      fn main() { println!("{}", f()); }`, "division");
    expect(obs.some((o) => o.status === "failed")).toBe(true);
  });

  test("overflow proved under bounded requires", () => {
    const { res, obs } = obsOf(`
      fn add(a: i64, b: i64) -> i64
        requires { a >= -100 && a <= 100 && b >= -100 && b <= 100 }
        ensures { result == a + b }
      { a + b }
      fn main() { println!("{}", add(1, 2)); }`, "overflow");
    expect(obs.every((o) => o.status === "proved")).toBe(true);
    expect(res.obligations.some((o) => o.kind === "ensures" && o.status === "proved")).toBe(true);
    expect(runSource(`
      fn add(a: i64, b: i64) -> i64
        requires { a >= -100 && a <= 100 && b >= -100 && b <= 100 }
        ensures { result == a + b }
      { a + b }
      fn main() { println!("{}", add(40, 2)); }`).stdout).toContain("42");
  });

  test("ensures proved for max", () => {
    const { res } = obsOf(`
      fn max(x: i64, y: i64) -> i64 requires { x >= 0 && x <= 10 && y >= 0 && y <= 10 } ensures { result >= x && result >= y } {
        if x < y { y } else { x }
      }
      fn main() { println!("{}", max(3, 9)); }`, "ensures");
    expect(res.obligations.some((o) => o.kind === "ensures" && o.status === "proved")).toBe(true);
  });

  test("termination proved for recursive fib-style fn", () => {
    const { obs } = obsOf(`
      #[total]
      fn count(n: i64) -> i64 requires { n >= 0 } decreases { n } {
        if n == 0 { 0 } else { count(n - 1) }
      }
      fn main() { println!("{}", count(5)); }`, "termination");
    expect(obs.length).toBeGreaterThan(0);
    expect(obs.every((o) => o.status === "proved")).toBe(true);
  });

  test("index proved via requires index < len(...)", () => {
    const { obs } = obsOf(`
      struct Ints { data: Vec<i64> }
      impl Ints {
        fn at(&self, index: i64) -> i64 requires { index >= 0 && index < len(self.data) } { self.data[index] }
        fn make() -> Ints { Ints { data: vec![7] } }
      }
      fn main() { let v = Ints::make(); println!("{}", v.at(0)); }`, "index");
    expect(obs.some((o) => o.status === "proved")).toBe(true);
  });

  test("ghost invariant violation is a failed obligation", () => {
    const { obs } = obsOf(`
      struct Even { n: i64, ghost even: { n % 2 == 0 } }
      fn bad() -> Even { Even { n: 3 } }
      fn main() { println!("{}", bad().n); }`, "ghost-invariant");
    expect(obs.some((o) => o.status === "failed")).toBe(true);
  });

  test("runtime requires violation traps in debug builds", () => {
    expect(() => runSource(`
      fn recip(x: i64) -> i64 requires { x != 0 } { 10 / x }
      fn main() { println!("{}", recip(0)); }`)).toThrow(/requires/);
    // release builds skip contract checks (and then hit the division trap)
    expect(() => runSource(`
      fn recip(x: i64) -> i64 requires { x != 0 } { 10 / x }
      fn main() { println!("{}", recip(0)); }`, { release: true })).toThrow(/division by zero/);
  });

  test("prove! is checked in debug and stripped in release", () => {
    const src = `
      fn f(x: i64) -> i64 {
        prove! { x > 0 };
        x
      }
      fn main() { println!("{}", f(-1)); }`;
    expect(() => runSource(src)).toThrow(/prove!/);
    expect(runSource(src, { release: true }).stdout).toContain("-1");
  });

  test("shift obligation proved for bounded shift", () => {
    const { obs } = obsOf(`
      fn sh(x: i64, n: i64) -> i64 requires { n >= 0 && n < 64 } { x << n }
      fn main() { println!("{}", sh(1, 3)); }`, "shift");
    expect(obs.some((o) => o.status === "proved")).toBe(true);
  });
});
