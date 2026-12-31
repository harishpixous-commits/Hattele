import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkSource, runSource } from "./helpers.ts";

describe("ownership (move checking)", () => {
  test("use after move into a function is an error", () => {
    const res = checkSource(`
      fn consume(v: Vec<i64>) -> i64 { v.len() }
      fn main() {
        let v = vec![1, 2, 3];
        println!("{}", consume(v));
        println!("{}", v.len());
      }`);
    expect(res.ok).toBe(false);
    expect(res.diagnostics.some((d) => d.code === "use-after-move")).toBe(true);
  });

  test("moving in one branch makes later use an error", () => {
    const res = checkSource(`
      fn consume(v: Vec<i64>) -> i64 { v.len() }
      fn main() {
        let v = vec![1];
        if true { println!("{}", consume(v)); }
        println!("{}", v.len());
      }`);
    expect(res.ok).toBe(false);
    expect(res.diagnostics.some((d) => d.code === "use-after-move")).toBe(true);
  });

  test("borrows (& params, receivers, clone) do not move", () => {
    const src = `
      fn peek(v: &Vec<i64>) -> i64 { v.len() }
      fn main() {
        let v = vec![1, 2, 3];
        let n = peek(v);
        let c = v.clone();
        println!("{} {} {}", n, v.len(), c.len());
      }`;
    expect(runSource(src).stdout).toContain("3 3 3");
  });

  test("Copy types (ints) move freely", () => {
    const src = `
      fn inc(x: i64) -> i64 { x + 1 }
      fn main() {
        let x: i64 = 41;
        println!("{} {}", inc(x), x);
      }`;
    expect(runSource(src).stdout).toContain("42 41");
  });

  test("an option or a result of plain values can be used again, one of a list cannot", () => {
    const program = (body: string) => `
      fn show(a: Option<i64>, b: Result<i64, bool>) { println!("{:?} {:?}", a, b); }
      fn total(v: Option<Vec<i64>>) -> i64 { len(v.unwrap_or(vec![])) }
      fn main() { ${body} }`;
    const twice = "fn twice<T>(x: T) -> (T, T) { (x, x) }";
    expect(runSource(twice + program("let a = Some(4); let b: Result<i64, bool> = Err(true); show(a, b); show(a, b); let c = None; let d = c; println!(\"{:?} {:?} {:?}\", c.unwrap_or(1), d, twice(a));")).stdout).toBe("Some(4) Err(true)\nSome(4) Err(true)\n1 None [Some(4), Some(4)]\n");
    for (const list of ["Some(vec![1])", "Some([1])"]) {
      const res = checkSource(program(`let v = ${list}; println!("{}", total(v)); println!("{}", total(v));`));
      expect(res.diagnostics.map((d) => d.code)).toEqual(["use-after-move"]);
    }
    expect(checkSource(twice + program("println!(\"{:?} {:?}\", twice(Some(1)), twice(vec![1]));")).diagnostics.map((d) => d.msg)).toEqual(["use of moved value: x (in `twice` called with `Vec<i64>`)"]);
  });

  test("let-binding moves the source", () => {
    const res = checkSource(`
      fn main() {
        let a = vec![1];
        let b = a;
        println!("{}", a.len());
      }`);
    expect(res.ok).toBe(false);
    expect(res.diagnostics.some((d) => d.code === "use-after-move")).toBe(true);
  });
});

describe("system stdlib", () => {
  test("env_or default, time_ms, random_i64 bound, sleep_ms", () => {
    const src = `
      fn main() {
        println!("{}", env_or("HATTELE_TEST_DEFINITELY_UNSET_XYZ", "fallback"));
        println!("{}", time_ms() >= 0);
        println!("{}", random_i64(1));
        sleep_ms(1);
        println!("ok");
      }`;
    const o = runSource(src).stdout;
    expect(o).toContain("fallback");
    expect(o).toContain("true");
    expect(o).toContain("ok");
  });

  test("env reads process environment", () => {
    process.env.HATTELE_TEST_X = "from-env";
    try {
      const src = `fn main() { println!("{}", env("HATTELE_TEST_X")); }`;
      expect(runSource(src).stdout).toContain("from-env");
    } finally { delete process.env.HATTELE_TEST_X; }
  });
});

describe("diagnostics quality", () => {
  test("unreachable match arm warns", () => {
    const res = checkSource(`
      fn f(x: i64) -> i64 {
        match x {
          _ => 1,
          5 => 2,
        }
      }
      fn main() { println!("{}", f(0)); }`);
    expect(res.diagnostics.some((d) => d.level === "warning" && d.code === "unreachable-arm")).toBe(true);
  });
});

describe("project files (hattele.toml)", () => {
  test("hattele run with no file uses the project entry and deps", () => {
    const dir = mkdtempSync(join(tmpdir(), "hattele-proj-"));
    try {
      writeFileSync(join(dir, "lib.ht"), `fn answer() -> i64 { 42 }\n`);
      writeFileSync(join(dir, "main.ht"), `fn main() { println!("answer={}", answer()); }\n`);
      writeFileSync(join(dir, "hattele.toml"), `name = "proj"\nentry = "main.ht"\ndeps = ["lib.ht"]\n`);
      mkdirSync(join(dir, "sub"), { recursive: true });
      const cli = join(import.meta.dir, "..", "src", "cli.ts");
      const r = spawnSync(process.execPath, ["run", cli, "run"], { encoding: "utf8", cwd: dir });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("answer=42");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30000);
});
