import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { compileSource } from "../src/cli.ts";
import { fuzzProgram } from "./fuzz_program.ts";
import { outcome, plain, runSource } from "./helpers.ts";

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
  for (const name of ["native_scalars", "native_maps", "native_arrays", "native_types", "native_names", "native_order", "native_flow"]) {
    test(`${name}: unboxed native code prints what the VM and JS backend print`, () => {
      const file = join(import.meta.dir, "fixtures", `${name}.ht`);
      const expected = runSource(readFileSync(file, "utf8"), { release: true }).stdout.trim();
      const lf = (x: unknown) => String(x ?? "").replace(/\r\n/g, "\n").trim();
      const js = spawnSync(process.execPath, ["run", CLI, "run", "--native", "--release", file], { encoding: "utf8" });
      expect(lf(js.stdout)).toBe(expected);
      if (!HAS_RUSTC) return;
      const dir = join(tmpdir(), `hattele-aot-${name}-${process.pid}`);
      try {
        const { exe, status } = buildAot(dir, file);
        expect(status).toBe(0);
        expect(lf(spawnSync(exe, [], { encoding: "utf8" }).stdout)).toBe(expected);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }, 180000);
  }

  // One executable for each program, run once with every number it takes: a failure ends the program.
  for (const [name, source, count] of [
    ["native_traps", readFileSync(join(import.meta.dir, "fixtures", "native_traps.ht"), "utf8"), 44],
    ["random programs", fuzzProgram(11, { functions: 16 }), 1],
    ["random programs that fail", fuzzProgram(13, { functions: 12, traps: true }), 12],
  ] as const) {
    test(`${name}: native code prints and fails like the VM`, () => {
      if (!HAS_RUSTC) return;
      const dir = join(tmpdir(), `hattele-aot-${name.replace(/ /g, "-")}-${process.pid}`), file = join(dir, "prog.ht");
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, source);
      try {
        const { exe, status, stderr } = buildAot(dir, file);
        expect(status === 0 ? "" : stderr).toBe("");
        const res = compileSource(source);
        for (let i = 0; i < count; i++) {
          const args = count > 1 ? [String(i)] : [], r = spawnSync(exe, args, { encoding: "utf8" });
          const failed = /error: .*\r?\n$/.test(r.stderr);
          const native = plain(`${r.stdout}${r.stderr}`.replace(/\r\n/g, "\n")) + (r.status && !failed ? `exit ${r.status}` : "");
          expect(`${i} ${native}`).toBe(`${i} ${plain(outcome(res, args))}`);
        }
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }, 300000);
  }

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

  test("prelude rlib cache: cold build creates it, warm build reuses it, HATTELE_NO_CACHE still builds", () => {
    if (!HAS_RUSTC) return;
    const dir = join(tmpdir(), `hattele-aot-rlib-${process.pid}`);
    const cache = join(dir, "cache");
    const stale = join(dir, "nocache");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "p.ht");
    writeFileSync(file, `fn main() { println!("{}", 40 + 2); }`);
    const exe = join(dir, exeName);
    const findRlibs = (root: string): string[] => {
      const out: string[] = [];
      const walk = (d: string) => {
        if (!existsSync(d)) return;
        for (const e of readdirSync(d, { withFileTypes: true })) {
          const p = join(d, e.name);
          if (e.isDirectory()) walk(p);
          else if (e.name.endsWith(".rlib")) out.push(p);
        }
      };
      walk(root);
      return out.sort();
    };
    const build = (env: Record<string, string>, out: string) => spawnSync(
      process.execPath, ["run", CLI, "build", file, "--aot", "-o", out],
      { encoding: "utf8", cwd: dir, env: { ...process.env, ...env } },
    );
    try {
      // Build 1 (cold): compiles the prelude once into the cache dir.
      const r1 = build({ HATTELE_AOT_CACHE: cache }, exe);
      expect(r1.status).toBe(0);
      const rlibs1 = findRlibs(cache);
      expect(rlibs1.length).toBeGreaterThan(0);
      const mtimes = rlibs1.map((p) => statSync(p).mtimeMs);
      expect(spawnSync(exe, [], { encoding: "utf8" }).stdout).toBe("42\n");
      // Build 2 (warm): reuses the same rlib without recompiling it.
      const r2 = build({ HATTELE_AOT_CACHE: cache }, exe);
      expect(r2.status).toBe(0);
      expect(findRlibs(cache)).toEqual(rlibs1);
      expect(rlibs1.map((p) => statSync(p).mtimeMs)).toEqual(mtimes);
      expect(spawnSync(exe, [], { encoding: "utf8" }).stdout).toBe("42\n");
      // Old prelude builds are pruned: the current one plus the newest four others stay.
      for (let i = 0; i < 6; i++) mkdirSync(join(cache, `old-${i}`));
      const r2b = build({ HATTELE_AOT_CACHE: cache }, exe);
      expect(r2b.status).toBe(0);
      expect(readdirSync(cache).filter((n) => statSync(join(cache, n)).isDirectory()).length).toBe(5);
      expect(existsSync(rlibs1[0])).toBe(true);
      // HATTELE_NO_CACHE=1: single-file build, no cache writes.
      const out2 = join(dir, "nocache-" + exeName);
      const r3 = build({ HATTELE_AOT_CACHE: stale, HATTELE_NO_CACHE: "1" }, out2);
      expect(r3.status).toBe(0);
      expect(findRlibs(stale)).toEqual([]);
      expect(spawnSync(out2, [], { encoding: "utf8" }).stdout).toBe("42\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 300000);
});
