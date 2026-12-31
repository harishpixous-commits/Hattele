import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync, existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { compileSource } from "../src/cli.ts";
import { transpile } from "../src/transpiler.ts";
import { analyzeMemory } from "../src/smartmem.ts";
import { runSource } from "./helpers.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
function spawnCli(args: string[], cwd?: string) {
  return spawnSync(process.execPath, ["run", CLI, ...args], { encoding: "utf8", cwd: cwd ?? join(import.meta.dir, "..") });
}
function tmpDir(): string {
  const dir = join(tmpdir(), `hattele-smartmem-${process.pid}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}
let counter = 0;
function runNative(source: string): string {
  const res = compileSource(source);
  if (!res.ok || !res.program || !res.checker) throw new Error("compile failed: " + JSON.stringify(res.diagnostics));
  const js = transpile(res.program, res.checker);
  const file = join(import.meta.dir, `_smartmem_tmp_${process.pid}_${counter++}.mjs`);
  writeFileSync(file, js);
  try {
    const r = spawnSync(process.execPath, ["run", file], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`native run failed (${r.status}): ${r.stderr}`);
    return r.stdout;
  } finally { unlinkSync(file); }
}

const DEMO = `
fn main() {
    let mut v: Vec<i64> = Vec::with_capacity(4);
    println!("cap={} len={}", v.capacity(), len(v));
    v.push(1); v.push(2); v.push(3);
    v.reserve(16);
    println!("reserved cap={}", v.capacity());
    v.shrink_to_fit();
    println!("shrunk cap={} len={}", v.capacity(), len(v));
    let m: Map<str, i64> = Map::with_capacity(8);
    println!("map cap={}", m.capacity());
    let a = arena_new();
    let mut xs: Vec<i64> = arena_vec(a);
    xs.push(10);
    let s = arena_string(a, "arena");
    let n: i64 = arena_alloc(a, 42);
    println!("arena used={} count={} s={} n={}", arena_used(a), arena_count(a), s, n);
    arena_reset(a);
    println!("arena after reset used={} count={}", arena_used(a), arena_count(a));
    let p = pool_new();
    let mut buf: Vec<i64> = pool_get(p);
    buf.push(7); buf.push(8);
    pool_put(p, buf);
    let mut buf2: Vec<i64> = pool_get(p);
    println!("reused len={} pool size={}", len(buf2), pool_size(p));
}
`;

describe("smart memory allocation (VM + native parity)", () => {
  test("capacity hints, arena, and pool agree across backends", () => {
    const vmOut = runSource(DEMO).stdout;
    const nativeOut = runNative(DEMO);
    expect(nativeOut).toBe(vmOut);
    expect(vmOut).toContain("cap=4 len=0");
    expect(vmOut).toContain("reserved cap=16");
    expect(vmOut).toContain("shrunk cap=3 len=3");
    expect(vmOut).toContain("map cap=8");
    expect(vmOut).toContain("arena used=90 count=3 s=arena n=42");
    expect(vmOut).toContain("arena after reset used=0 count=0");
    expect(vmOut).toContain("reused len=0 pool size=0");
  });

  test("vec_with_capacity / map_with_capacity free-function forms", () => {
    const src = `
      fn main() {
        let mut v: Vec<i64> = vec_with_capacity(10);
        v.push(5);
        println!("{} {}", v.capacity(), v[0]);
        let m: Map<str, i64> = map_with_capacity(3);
        println!("{}", m.capacity());
      }`;
    expect(runSource(src).stdout).toBe("10 5\n3\n");
    expect(runNative(src)).toBe("10 5\n3\n");
  });

  test("clear retains capacity; shrink_to_fit returns excess to the allocator", () => {
    const src = `
      fn main() {
        let mut v: Vec<i64> = Vec::with_capacity(10);
        v.push(1); v.push(2);
        v.clear();
        println!("len={} cap={}", len(v), v.capacity());
        v.push(9);
        v.shrink_to_fit();
        println!("len={} cap={} first={}", len(v), v.capacity(), v[0]);
      }`;
    expect(runSource(src).stdout).toBe(runNative(src));
    expect(runSource(src).stdout).toContain("len=0 cap=10");
  });

  test("pool_put consumes the buffer (use-after-put is a compile error)", () => {
    const res = compileSource(`
      fn main() {
        let p = pool_new();
        let mut buf: Vec<i64> = pool_get(p);
        buf.push(1);
        pool_put(p, buf);
        println!("{}", len(buf));
      }`);
    expect(res.ok).toBe(false);
    expect(res.diagnostics.some((d) => d.code === "use-after-move")).toBe(true);
  });

  test("arena bulk-free credits live bytes against --max-memory", () => {
    const withReset = `
      fn main() {
        let a = arena_new();
        let mut i: i64 = 0;
        while i < 200 {
          let mut chunk: Vec<i64> = arena_vec(a);
          let mut j: i64 = 0;
          while j < 50 { chunk.push(j); j += 1; }
          arena_reset(a);
          i += 1;
        }
        println!("done used={}", arena_used(a));
      }`;
    const ok = runSource(withReset, { maxMemoryBytes: 65536 });
    expect(ok.stdout).toContain("done used=0");
    expect(ok.vm.memStats().arenaFreedBytes).toBeGreaterThan(0);
    expect(ok.vm.memStats().peakLiveBytes).toBeLessThan(65536);
    // Without the reset the same loop must trip the memory limit.
    const noReset = withReset.replace("arena_reset(a);", "let _sink: i64 = arena_count(a);");
    expect(() => runSource(noReset, { maxMemoryBytes: 65536 })).toThrow(/memory limit/);
  });

  test("memStats tracks allocation totals and pool reuse", () => {
    const r = runSource(DEMO);
    const s = (r.vm as any).memStats();
    expect(s.totalAllocBytes).toBeGreaterThan(0);
    expect(s.peakLiveBytes).toBeGreaterThan(0);
    expect(s.poolReuse).toBe(1);
    expect(s.poolPut).toBe(1);
    expect(s.arenaFreedBytes).toBe(90);
  });
});

describe("hattele mem (static smart-allocation report)", () => {
  test("flags loop allocations, clones, and push-heavy code without hints", () => {
    const dir = tmpDir();
    const file = join(dir, "hot.ht");
    writeFileSync(file, `
fn work() -> Vec<i64> {
    let mut out: Vec<i64> = Vec::new();
    let mut i: i64 = 0;
    while i < 100 {
        let tmp = vec![i, i + 1, i + 2];
        out.push(tmp[0]);
        out.push(tmp[1]);
        out.push(tmp[2]);
        i += 1;
    }
    out
}
fn main() {
    let xs = work();
    let ys = xs.clone();
    println!("{} {}", len(xs), len(ys));
}
`);
    try {
      const r = spawnCli(["mem", file, "--json"], dir);
      expect(r.status).toBe(0);
      const j = JSON.parse(r.stdout);
      expect(j.ok).toBe(true);
      expect(j.totals.loopAllocations).toBeGreaterThan(0);
      expect(j.totals.clones).toBe(1);
      const work = j.functions.find((f: any) => f.name === "work");
      expect(work).toBeTruthy();
      expect(work.pushes).toBe(3);
      expect(work.recommendations.some((s: string) => s.includes("inside loop"))).toBe(true);
      expect(work.recommendations.some((s: string) => s.includes("with_capacity"))).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60000);

  test("methods and generic functions are looked at, each once, and text that grows in a loop is found", () => {
    const res = compileSource(`struct P { s: str }
      impl P { fn grow(&mut self) { for i in 0..9 { self.s += "x"; let t = self.s + "y"; } } }
      fn join<T>(v: Vec<T>) -> str { let mut out = ""; for x in v { out = out + format!("{}", x); } out }
      fn main() { let mut p = P { s: "" }; p.grow(); println!("{} {} {}", p.s, join(vec![1]), join(vec!["a"])); }`);
    const { functions } = analyzeMemory(res.program);
    expect(functions.map((f) => `${f.name} ${f.allocations} ${f.stringConcats} ${f.loopStringConcats}`)).toEqual(["P::grow 0 2 2", "join 0 1 1", "main 2 0 0"]);
  });

  test("clean program using hints reports no hot spots", () => {
    const dir = tmpDir();
    const src = join(import.meta.dir, "..", "examples", "smart_memory.ht");
    const r = spawnCli(["mem", src, "--json"]);
    expect(r.status).toBe(0);
    const j = JSON.parse(r.stdout);
    expect(j.totals.capacityHints).toBeGreaterThan(0);
    expect(j.totals.arenaUses).toBeGreaterThan(0);
    expect(j.totals.poolUses).toBeGreaterThan(0);
    expect(j.totals.loopAllocations).toBe(0);
    rmSync(dir, { recursive: true, force: true });
  }, 60000);
});

describe("run --mem-stats", () => {
  test("prints allocator stats to stderr on the VM backend", () => {
    const dir = tmpDir();
    const file = join(dir, "stats.ht");
    writeFileSync(file, `
fn main() {
    let a = arena_new();
    let mut xs: Vec<i64> = arena_vec(a);
    xs.push(1);
    arena_reset(a);
    let p = pool_new();
    let mut b: Vec<i64> = pool_get(p);
    b.push(2);
    pool_put(p, b);
    let _b2: Vec<i64> = pool_get(p);
    println!("ok");
}
`);
    try {
      const r = spawnCli(["run", file, "--mem-stats"], dir);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("ok");
      expect(r.stderr).toContain("mem-stats:");
      expect(r.stderr).toContain("arena_freed=");
      expect(r.stderr).toContain("pool_reuse=1");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60000);
});

describe("smart memory in AOT (Rust) backend", () => {
  test("example builds and runs with identical output", () => {
    // locate rustc the way the CLI does: PATH, then rustup toolchains under the home dir
    const exeName = process.platform === "win32" ? "rustc.exe" : "rustc";
    const candidates: string[] = [
      join(homedir(), ".cargo", "bin", exeName),
    ];
    try {
      const tcDir = join(homedir(), ".rustup", "toolchains");
      for (const tc of readdirSync(tcDir)) candidates.push(join(tcDir, tc, "bin", exeName));
    } catch { /* no rustup dir */ }
    const haveRustc = candidates.some((c) => existsSync(c)) || spawnSync("rustc", ["--version"], { encoding: "utf8" }).status === 0;
    if (!haveRustc) return;
    const dir = tmpDir();
    const out = join(dir, process.platform === "win32" ? "smartmem.exe" : "smartmem");
    try {
      const src = join(import.meta.dir, "..", "examples", "smart_memory.ht");
      const build = spawnCli(["build", src, "--aot", "-o", out], dir);
      expect(build.status).toBe(0);
      expect(existsSync(out)).toBe(true);
      const run = spawnSync(out, [], { encoding: "utf8" });
      expect(run.status).toBe(0);
      expect(run.stdout).toContain("cap=4 len=0");
      expect(run.stdout).toContain("reserved cap=16");
      expect(run.stdout).toContain("arena used=106 count=3 s=arena n=42");
      expect(run.stdout).toContain("reused len=0 pool size=0");
      expect(run.stdout).toContain("map cap=8");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 900000);
});
