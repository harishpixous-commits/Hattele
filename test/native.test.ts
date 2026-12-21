import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compileSource } from "../src/cli.ts";
import { transpile } from "../src/transpiler.ts";
import { runSource } from "./helpers.ts";

let counter = 0;
function runNative(source: string, input?: string): string {
  const res = compileSource(source);
  if (!res.ok || !res.program || !res.checker) {
    throw new Error("compile failed: " + JSON.stringify(res.diagnostics) + JSON.stringify(res.parseError ?? ""));
  }
  const js = transpile(res.program, res.checker);
  const file = join(import.meta.dir, `_native_tmp_${process.pid}_${counter++}.mjs`);
  writeFileSync(file, js);
  try {
    const r = spawnSync(process.execPath, ["run", file], { encoding: "utf8", input });
    if (r.status !== 0) throw new Error(`native run failed (${r.status}): ${r.stderr}\n--- js ---\n${js.slice(0, 2000)}`);
    return r.stdout;
  } finally { unlinkSync(file); }
}

describe("native backend", () => {
  test("arithmetic and loops", () => {
    expect(runNative(`fn main() { let mut s = 0; for i in 0..=100 { s += i; } println!("{}", s); }`)).toContain("5050");
  });

  test("recursion (non-tail) and tail recursion depth", () => {
    expect(runNative(`
      fn fib(n: i64) -> i64 { if n < 2 { n } else { fib(n - 1) + fib(n - 2) } }
      fn count(n: i64, acc: i64) -> i64 { if n == 0 { acc } else { count(n - 1, acc + 1) } }
      fn main() { println!("{} {}", fib(20), count(200000, 0)); }`)).toContain("6765 200000");
  });

  test("structs, methods, enums, statement match", () => {
    const src = `
      struct P { x: i64, y: i64 }
      impl P {
        fn new(x: i64, y: i64) -> P { P { x: x, y: y } }
        fn sum(&self) -> i64 { self.x + self.y }
      }
      enum E { A(i64), B }
      fn main() {
        let p = P::new(3, 4);
        println!("{}", p.sum());
        let e = E::A(9);
        match e {
          E::A(n) => println!("a={}", n),
          E::B => println!("b"),
        }
      }`;
    expect(runNative(src)).toBe(runSource(src).stdout);
  });

  test("closures with mutable capture + vec/string methods", () => {
    const src = `
      fn main() {
        let mut total: i64 = 0;
        let mut add = |n: i64| { total += n; };
        add(5); add(37);
        let v = vec![1, 2, 3].iter().map(|x| x * x).collect::<Vec<i64>>();
        println!("{} {:?} {}", total, v, "hi there".split_whitespace().len());
      }`;
    expect(runNative(src)).toBe(runSource(src).stdout);
  });

  test("Map and assert_eq!", () => {
    const src = `
      fn main() {
        let mut m: Map<str, i64> = Map::new();
        m.insert("k", 42);
        assert_eq!(m["k"], 42);
        println!("{}", m.get("k").unwrap());
      }`;
    expect(runNative(src)).toContain("42");
  });

  test("? operator on Result", () => {
    const src = `
      fn half(x: i64) -> Result<i64, str> {
        if x % 2 == 0 { Ok(x / 2) } else { Err("odd") }
      }
      fn use_it(x: i64) -> Result<i64, str> {
        let y = half(x)?;
        Ok(y * 10)
      }
      fn main() { println!("{:?} {:?}", use_it(8), use_it(7)); }`;
    expect(runNative(src)).toBe(runSource(src).stdout);
  });

  test("input() via stdin", () => {
    const src = `fn main() { println!("{}!", input()); }`;
    expect(runNative(src, "hello\n")).toContain("hello!");
  });

  test("all examples produce identical output on VM and native", () => {
    const names = ["hello", "fib", "features", "shapes", "vec_contracts", "even_ghost", "primes", "word_frequency", "closures"];
    for (const name of names) {
      const path = join(import.meta.dir, "..", "examples", `${name}.ht`);
      const source = readFileSync(path, "utf8");
      const vmOut = runSource(source).stdout;
      const nativeOut = runNative(source);
      expect(nativeOut).toBe(vmOut);
    }
  }, 60000);
});
