import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { checkSource, runSource } from "./helpers.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const FIXTURE = join(import.meta.dir, "fixtures", "int_narrowing.ht");
const win = process.platform === "win32";
const HAS_RUSTC = spawnSync("rustc", ["--version"]).status === 0 || existsSync(join(homedir(), ".cargo", "bin", win ? "rustc.exe" : "rustc"));
const codes = (src: string) => checkSource(src).diagnostics.filter((d: any) => d.level === "error").map((d: any) => d.code);
const kinds = (src: string, kind: string) => checkSource(src).obligations.filter((o: any) => o.kind === kind).map((o: any) => o.status);

// Program argument -> the value that must not fit, or null when the program ends normally.
const CASES: (string | null)[] = [
  null, "300 does not fit in u8", "-2 does not fit in u64", "256 does not fit in u8", "400 does not fit in u8", "500 does not fit in u8",
  "-1 does not fit in usize", "-1 does not fit in usize", "-1 does not fit in usize", "900 does not fit in u8", "1000 does not fit in u8",
  "-11 does not fit in usize", "-12 does not fit in usize", "40000 does not fit in u8", "1400 does not fit in u8", "1500 does not fit in u8",
  "-1 does not fit in usize", null,
  // closures and functions used as values check their own parameters
  "1800 does not fit in u8", "1900 does not fit in u8", "2000 does not fit in u8", "2100 does not fit in u8", null,
];

describe("a declared integer type always holds", () => {
  for (const release of [false, true]) test(`VM ${release ? "release" : "debug"}`, () => {
    const src = readFileSync(FIXTURE, "utf8");
    CASES.forEach((want, i) => {
      const run = () => runSource(src, { release, args: [String(i)] }).stdout;
      if (want === null) expect(run()).toContain("end ");
      else expect(run).toThrow("overflow: " + want);
    });
  });

  test("native executable", () => {
    if (!HAS_RUSTC) return;
    const dir = join(tmpdir(), `hattele-narrow-${process.pid}`), exe = join(dir, win ? "n.exe" : "n");
    mkdirSync(dir, { recursive: true });
    try {
      expect(spawnSync(process.execPath, ["run", CLI, "build", FIXTURE, "--aot", "-o", exe]).status).toBe(0);
      CASES.forEach((want, i) => {
        const r = spawnSync(exe, [String(i)], { encoding: "utf8" });
        if (want === null) { expect(r.status).toBe(0); expect(r.stdout).toContain("end "); }
        else { expect(r.status).not.toBe(0); expect(r.stderr).toContain("overflow: " + want); }
      });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 180000);

  test("JS backend", () => {
    for (const i of [0, 1, 8, 10, 16, 18, 19, 20, 22]) {
      const r = spawnSync(process.execPath, ["run", CLI, "run", "--native", FIXTURE, "--", String(i)], { encoding: "utf8" });
      if (CASES[i] === null) expect(r.stdout).toContain("end "); else expect(r.stdout + r.stderr).toContain("overflow: " + CASES[i]);
    }
  }, 60000);

  test("the verifier states and discharges the obligation", () => {
    expect(kinds(`fn f(a: i64) -> u8 requires { a >= 0 && a < 200 } { a } fn main() { f(3); }`, "narrowing")).toEqual(["proved"]);
    expect(kinds(`fn f(a: i64) -> u8 { a } fn main() { f(3); }`, "narrowing")).toEqual(["unknown"]);
    expect(kinds(`fn f(a: i64) -> u8 requires { a > 255 } { a } fn main() { }`, "narrowing")).toEqual(["failed"]);
    expect(kinds(`fn f(a: u8) -> i64 { a } fn main() { f(3); }`, "narrowing")).toEqual([]);
  });

  test("shared containers and &mut need the right type; mixed arithmetic takes the wider one", () => {
    expect(codes(`fn f(v: &Vec<u8>) -> usize { len(v) } fn main() { let v = vec![1]; f(&v); }`)).toContain("type-mismatch");
    expect(codes(`fn f(p: &mut i64) { *p = 0 - 5; } fn main() { let mut c: u8 = 1; f(&mut c); println!("{}", c); }`)).toContain("type-mismatch");
    expect(codes(`fn main() { let v: Vec<u8> = vec![300]; println!("{:?}", v); }`)).toContain("literal-range");
    expect(runSource(`fn main() { let a: u8 = 200; let b: i64 = 0 - 7; println!("{} {} {}", min(a, b), a.max(b), 100 / min(a, b)); println!("{}", a + b); }`).stdout.trim()).toBe("-7 200 -14\n193");
  });
});
