import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { runSource } from "./helpers.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const exeName = process.platform === "win32" ? "prog.exe" : "prog";

function hasRustc(): boolean {
  const direct = spawnSync("rustc", ["--version"], { encoding: "utf8" });
  if (!direct.error && direct.status === 0) return true;
  const home = join(homedir(), ".cargo", "bin", process.platform === "win32" ? "rustc.exe" : "rustc");
  return existsSync(home);
}

const HAS_RUSTC = hasRustc();

function buildAot(dir: string, file: string): { exe: string; status: number; stderr: string } {
  mkdirSync(dir, { recursive: true });
  const exe = join(dir, exeName);
  const r = spawnSync(process.execPath, ["run", CLI, "build", file, "--aot", "-o", exe], { encoding: "utf8", cwd: dir });
  return { exe, status: r.status ?? 1, stderr: String(r.stderr ?? "") };
}

describe("AOT native backend (rustc)", () => {
  test("combined features program: output parity + file write + native size", () => {
    if (!HAS_RUSTC) return; // rustc not available on this machine — CLI --aot would error clearly
    const dir = join(tmpdir(), `hattele-aot-${process.pid}`);
    mkdirSync(dir, { recursive: true });
    const src = `
      struct Point { x: i64, y: i64 }
      impl Point {
        fn new(x: i64, y: i64) -> Point { Point { x: x, y: y } }
        fn sum(&self) -> i64 { self.x + self.y }
      }
      fn fib(n: i64) -> i64 { if n < 2 { n } else { fib(n - 1) + fib(n - 2) } }
      fn main() {
        let mut total: i64 = 0;
        let mut add = |n: i64| { total += n; };
        add(5);
        let p = Point::new(20, 22);
        let words = vec!["the", "rain", "fell"];
        let lens = words.iter().map(|w| w.len()).collect::<Vec<i64>>();
        println!("fib={} sum={} total={} lens={:?}", fib(15), p.sum(), total, lens);
        println!("{}", sha256_hex("abc"));
        write_file("aot-out.txt", "aot-ok").unwrap();
        println!("{}", read_file("aot-out.txt").unwrap());
      }`;
    const file = join(dir, "prog.ht");
    require("node:fs").writeFileSync(file, src);
    try {
      const expected = runSource(src).stdout;
      const { exe, status, stderr } = buildAot(dir, file);
      expect(status).toBe(0);
      expect(existsSync(exe)).toBe(true);
      const sizeKb = readFileSync(exe).length / 1024;
      expect(sizeKb).toBeLessThan(20000); // native binary, not a 110 MB runtime bundle
      const run = spawnSync(exe, [], { encoding: "utf8", cwd: dir });
      expect(run.status).toBe(0);
      expect(run.stdout).toBe(expected);
      expect(readFileSync(join(dir, "aot-out.txt"), "utf8")).toBe("aot-ok");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      // runSource() above executes write_file("aot-out.txt") in the test process cwd
      try { unlinkSync(join(import.meta.dir, "..", "aot-out.txt")); } catch { /* best effort */ }
    }
  }, 300000);

  test("word_frequency example matches VM output when AOT-compiled", () => {
    if (!HAS_RUSTC) return;
    const dir = join(tmpdir(), `hattele-aot-wf-${process.pid}`);
    mkdirSync(dir, { recursive: true });
    try {
      const srcPath = join(import.meta.dir, "..", "examples", "word_frequency.ht");
      const expected = runSource(readFileSync(srcPath, "utf8")).stdout;
      const { exe, status } = buildAot(dir, srcPath);
      expect(status).toBe(0);
      const run = spawnSync(exe, [], { encoding: "utf8", cwd: dir });
      expect(run.stdout).toBe(expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      // runSource() above executes write_file("aot-out.txt") in the test process cwd
      try { unlinkSync(join(import.meta.dir, "..", "aot-out.txt")); } catch { /* best effort */ }
    }
  }, 300000);
});
