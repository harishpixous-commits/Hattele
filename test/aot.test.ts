import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { compileSource } from "../src/cli.ts";
import { answerCalls, builtinAnswers, builtinCalls, builtinProgram, everyBuiltin } from "./builtins.ts";
import { fuzzProgram } from "./fuzz_program.ts";
import { HOST_FILE, hostRun } from "./host.ts";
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

/** Prints every line of test/fixtures/math.txt (function, x, y of a power, answer) with another answer than this program gets. */
const MATH_PROGRAM = `fn main() {
  let mut wrong = 0;
  for line in ${JSON.stringify(readFileSync(join(import.meta.dir, "fixtures", "math.txt"), "utf8").trim().replace(/\r/g, ""))}.lines() {
    let w = line.split(" ");
    let x = float(w[1]);
    let r = match w[0] { "sin" => x.sin(), "cos" => x.cos(), "tan" => x.tan(), "exp" => x.exp(), "ln" => x.ln(), "log2" => x.log2(), "log10" => x.log10(), _ => x.powf(float(w[2])) };
    let want = float(w[len(w) - 1]);
    if r != want || 1.0 / r != 1.0 / want { println!("{} but here {}", line, r); wrong += 1; }
  }
  println!("{} wrong", wrong);
}`;

function buildAot(dir: string, file: string, ...more: string[]): { exe: string; status: number; stderr: string } {
  mkdirSync(dir, { recursive: true });
  const exe = join(dir, exeName);
  const r = spawnSync(process.execPath, ["run", CLI, "build", file, "--aot", "-o", exe, ...more], { encoding: "utf8", cwd: dir });
  // a program that does not go with the runtime library is compiled again together with the runtime, which takes ten times as long
  const stderr = String(r.stderr ?? ""), fast = !/^error/m.test(stderr);
  return { exe, status: r.status || (fast ? 0 : 1), stderr };
}

describe("AOT native backend (rustc)", () => {
  for (const name of ["native_scalars", "native_maps", "native_arrays", "native_types", "native_names", "native_order", "native_flow", "native_values", "native_generics", "native_ui"]) {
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
    ["math functions", MATH_PROGRAM, 1],
    ["random programs", fuzzProgram(11, { functions: 16 }), 1],
    ["random programs that fail", fuzzProgram(13, { functions: 12, traps: true }), 12],
  ] as const) {
    test(`${name}: native code prints and fails like the VM`, () => {
      if (!HAS_RUSTC) return;
      const dir = join(tmpdir(), `hattele-aot-${name.replace(/ /g, "-")}-${process.pid}`), file = join(dir, "prog.ht");
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, source);
      try {
        // --lenient: a failure that the verifier sees coming has to happen here
        const { exe, status, stderr } = buildAot(dir, file, "--lenient");
        expect(status === 0 ? "" : stderr).toBe("");
        const res = compileSource(source);
        for (let i = 0; i < count; i++) {
          const args = count > 1 ? [String(i)] : [], r = spawnSync(exe, args, { encoding: "utf8" });
          const failed = /error: [^]*\n$/.test(r.stderr);
          const native = plain(`${r.stdout}${r.stderr}`.replace(/\r\n/g, "\n")) + (r.status && !failed ? `exit ${r.status}` : "");
          expect(`${i} ${native}`).toBe(`${i} ${plain(outcome(res, args))}`);
        }
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }, 300000);
  }

  test("an error in a module names the file", () => {
    if (!HAS_RUSTC) return;
    const dir = mkdtempSync(join(tmpdir(), "hattele-aot-files-"));
    try {
      writeFileSync(join(dir, "main.ht"), "mod part;\nfn at(v: Vec<i64>, i: i64) -> i64 { v[i] }\nfn main() { let n = at(vec![5, 6], 1); println!(\"{}\", n); if len(args()) > 0 { at(vec![1], n); } part::get(vec![1, 2], n); }");
      writeFileSync(join(dir, "part.ht"), "// a list\n\npub fn get(v: Vec<i64>, i: i64) -> i64 {\n    v[i]\n}");
      const { exe, status, stderr } = buildAot(dir, join(dir, "main.ht"));
      expect(status === 0 ? "" : stderr).toBe("");
      const run = (...args: string[]) => spawnSync(exe, args, { encoding: "utf8" }).stderr.trim();
      expect([run(), run("x")]).toEqual(["error: index out of bounds: the len is 2 but the index is 6 (line 4 of part.ht)", "error: index out of bounds: the len is 1 but the index is 6 (line 2)"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 180000);

  test("files, programs, HTTP, sockets and secrets: native code prints and fails like the VM", async () => {
    if (!HAS_RUSTC) return;
    const dir = join(tmpdir(), `hattele-aot-host-${process.pid}`);
    try {
      const { exe, status, stderr } = buildAot(dir, HOST_FILE);
      expect(status === 0 ? "" : stderr).toBe("");
      expect(await hostRun([exe])).toEqual(await hostRun([process.execPath, CLI, "run", HOST_FILE, "--"]));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 300000);

  test("every built-in: native code gives the answer of the VM", async () => {
    if (!HAS_RUSTC) return;
    // Not in native code yet: regular expressions and gzip. How much room a Map has is up to its allocator.
    const other = /^\.(regex_|gzip|gunzip)|^Map\.capacity/;
    const calls = [...answerCalls(), ...builtinCalls(1).filter((c) => !other.test(`${c.type}.${c.name}`))], source = `${everyBuiltin()}\n${builtinProgram(calls)}`;
    const dir = join(tmpdir(), `hattele-aot-builtins-${process.pid}`), file = join(dir, "prog.ht");
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, source);
    try {
      const { exe, status, stderr } = buildAot(dir, file);
      expect(status === 0 ? "" : stderr).toBe("");
      const res = compileSource(source), vm = await builtinAnswers(calls, (args) => plain(outcome(res, args)));
      const native = await builtinAnswers(calls, (args) => { const r = spawnSync(exe, args, { encoding: "utf8" }); return plain(r.stdout + r.stderr); });
      expect(calls.map((c, i) => `${c.text} is ${native[i]}`).filter((s, i) => s !== `${calls[i].text} is ${vm[i]}`)).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 300000);

  test("what is denied is an error, and a thread that fails does not end the program", () => {
    const source = `fn main() {
      println!("{:?} {:?}", read_file("x"), write_file("x", "y"));
      println!("{:?} {:?}", run_command("echo hi"), http_get("http://127.0.0.1:1/"));
      println!("{:?} {}", tcp_connect("127.0.0.1", 1), file_response("x").status);
      println!("{:?} {:?}", thread_join(spawn(|| { assert!(int("1") > 1, "no luck"); 5 }).unwrap()), thread_join(spawn(|| 5).unwrap()));
    }`;
    const dir = join(tmpdir(), `hattele-aot-denied-${process.pid}`), file = join(dir, "prog.ht");
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, source);
    const env = { ...process.env, HATTELE_DENY_FS: "1", HATTELE_DENY_EXEC: "1", HATTELE_DENY_NET: "1" };
    const want = ["Err(\"capability denied: filesystem access blocked\") Err(\"capability denied: filesystem access blocked\")",
      "Err(\"capability denied: process execution blocked\") Err(\"capability denied: network access blocked\")",
      "Err(\"capability denied: network access blocked\") 403", "Err(\"assertion failed: no luck\") Ok(5)", ""].join("\n");
    try {
      for (const backend of [[], ["--native"]]) {
        const r = spawnSync(process.execPath, ["run", CLI, "run", ...backend, "--deny-fs", "--deny-exec", "--deny-net", file], { encoding: "utf8" });
        expect(r.stdout.replace(/\r\n/g, "\n") + r.stderr).toBe(want);
      }
      if (!HAS_RUSTC) return;
      const { exe, status, stderr } = buildAot(dir, file);
      expect(status === 0 ? "" : stderr).toBe("");
      const native = spawnSync(exe, [], { encoding: "utf8", env });
      expect(native.stdout + native.stderr).toBe(want);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 180000);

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
