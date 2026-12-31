import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { compileSource } from "../src/cli.ts";
import { transpile } from "../src/transpiler.ts";
import { runSource } from "./helpers.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");

let nativeCounter = 0;
function runNative(source: string): string {
  const res = compileSource(source);
  if (!res.ok || !res.program || !res.checker) throw new Error("compile failed: " + JSON.stringify(res.diagnostics));
  const file = join(import.meta.dir, `_native_adv_${process.pid}_${nativeCounter++}.mjs`);
  writeFileSync(file, transpile(res.program, res.checker));
  try {
    const r = spawnSync(process.execPath, ["run", file], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`native failed: ${r.stderr}`);
    return r.stdout;
  } finally { if (existsSync(file)) unlinkSync(file); }
}

describe("sandbox limits (VM)", () => {
  test("sandbox blocks exec and fs writes but allows reads/compute", () => {
    expect(runSource(`fn main() { println!("{:?} {:?}", run_command("echo hi"), write_file("x.txt", "hi")); }`, { sandbox: true }).stdout)
      .toBe('Err("capability denied: process execution blocked") Err("capability denied: filesystem writes blocked")\n');
    expect(runSource(`fn main() { println!("{}", 6 * 7); }`, { sandbox: true }).stdout).toContain("42");
  });

  test("maxSteps stops infinite loops", () => {
    expect(() => runSource(`fn main() { loop { } }`, { maxSteps: 5000 })).toThrow(/step limit/);
  });

  test("timeoutMs stops long-running loops", () => {
    expect(() => runSource(`fn main() { loop { } }`, { timeoutMs: 120 })).toThrow(/timeout/);
  }, 15000);

  test("maxMemoryBytes stops huge allocations", () => {
    expect(() => runSource(`fn main() { let v = [0; 100000]; println!("{}", v.len()); }`, { maxMemoryBytes: 4096 })).toThrow(/memory limit/);
  });

  test("trap messages do not leak secret values", () => {
    let caught = "";
    try {
      runSource(`
        fn main() {
          let secret s = "TOPSECRET99";
          println!("{}", int(s));
        }`);
    } catch (e: any) { caught = String(e?.message ?? e); }
    expect(caught).toContain("runtime failed");
    expect(caught).not.toContain("TOPSECRET99");
  });
});

describe("join_all futures", () => {
  const program = `
    fn main() {
      let vs = join_all(vec![sleep_async(5), sleep_async(1)]).await;
      println!("{}", vs.len());
    }`;
  test("VM eager futures", () => {
    expect(runSource(program).stdout).toContain("2");
  });
  test("native real promises", () => {
    expect(runNative(program)).toContain("2");
  });
});

describe("library mode transpilation", () => {
  test("exports callable Hattele functions as a JS module", async () => {
    const src = `
      fn fib(n: i64) -> i64 { if n < 2 { n } else { fib(n - 1) + fib(n - 2) } }
      fn greet(name: str) -> str { "hello " + name }
      fn main() { println!("should not run in library mode"); }`;
    const res = compileSource(src);
    expect(res.ok).toBe(true);
    const js = transpile(res.program!, res.checker!, { library: true, sourceName: "lib.ht" });
    expect(js).toContain("export {");
    const file = join(import.meta.dir, `_native_lib_${process.pid}.mjs`);
    writeFileSync(file, js);
    try {
      const mod: any = await import(pathToFileURL(file).href);
      expect(mod.fib(10)).toBe(55);
      expect(mod.greet("agent")).toBe("hello agent");
    } finally { if (existsSync(file)) unlinkSync(file); }
  });
  test("a function whose types depend on the call is not exported, and the build says so", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hattele-lib-")), out = join(dir, "lib.mjs");
    try {
      writeFileSync(join(dir, "lib.ht"), "fn id<T>(x: T) -> T { x }\nfn add(a, b) { a + b }\nfn both(a: i64, s: str) -> str { format!(\"{}{}\", id(add(a, 1)), id(add(s, \"!\"))) }\n");
      const r = spawnSync(process.execPath, ["run", join(import.meta.dir, "..", "src", "cli.ts"), "build", "lib.ht", "--target", "js", "--library", "--out", out], { encoding: "utf8", cwd: dir });
      expect(r.stderr.trim().split("\n")).toEqual([
        "lib.ht:1:1: note: `id` is not exported: it is generic, and a module of JavaScript has no types; write a function for the types that you need",
        "lib.ht:2:1: note: `add` is not exported: write the types of its parameters to export it",
      ]);
      const mod: any = await import(pathToFileURL(out).href);
      expect([Object.keys(mod), mod.both(4, "z")]).toEqual([["both"], "5z!"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60000);
});

describe("WebSocket client (native)", () => {
  test("ws_connect/send/recv against Hattele serve_ws", async () => {
    const port = 19200 + (process.pid % 900);
    const serverSrc = `
      fn main() {
        serve_ws(${port}, |msg| {
          if msg == "ping" { "pong" } else { msg }
        });
      }`;
    const sres = compileSource(serverSrc);
    if (!sres.ok || !sres.program || !sres.checker) throw new Error("server compile failed");
    const sfile = join(import.meta.dir, `_native_ws_srv_${process.pid}.mjs`);
    writeFileSync(sfile, transpile(sres.program, sres.checker));
    const proc = Bun.spawn([process.execPath, "run", sfile], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    try {
      const deadline = Date.now() + 15000;
      let up = false;
      while (Date.now() < deadline) {
        try {
          const ws = new WebSocket(`ws://127.0.0.1:${port}`);
          await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error("x")); });
          ws.close();
          up = true;
          break;
        } catch { await Bun.sleep(120); }
      }
      expect(up).toBe(true);
      const clientSrc = `
        fn main() {
          let conn = ws_connect("ws://127.0.0.1:${port}").await.unwrap();
          ws_send(conn, "ping").unwrap();
          println!("{}", ws_recv_async(conn).await.unwrap());
          ws_close(conn);
        }`;
      expect(runNative(clientSrc)).toContain("pong");
    } finally {
      proc.kill();
      await proc.exited.catch(() => {});
      if (existsSync(sfile)) { try { unlinkSync(sfile); } catch { /* best effort */ } }
    }
  }, 30000);
});

describe("fuzzer", () => {
  test("finds panic crashes deterministically; clean target passes", () => {
    const dir = join(tmpdir(), `hattele-fuzz-${process.pid}`);
    mkdirSync(dir, { recursive: true });
    const crashFile = join(dir, "crashy.ht");
    writeFileSync(crashFile, `
      fn fuzz_case(s: str) -> i64 {
        if s == "CRASH" { panic!("boom") } else { s.len() }
      }
      fn main() {}
    `);
    const okFile = join(dir, "ok.ht");
    writeFileSync(okFile, `
      fn fuzz_case(s: str) -> i64 { s.len() as i64 }
      fn main() {}
    `);
    try {
      const r = spawnSync(process.execPath, ["run", CLI, "fuzz", crashFile, "--runs", "60"], { encoding: "utf8", cwd: dir });
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("crash:");
      const r2 = spawnSync(process.execPath, ["run", CLI, "fuzz", okFile, "--runs", "60"], { encoding: "utf8", cwd: dir });
      expect(r2.status).toBe(0);
      expect(r2.stdout).toContain("0 crash");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 120000);
});
