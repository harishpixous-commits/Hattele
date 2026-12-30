import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Lexer } from "../src/lexer.ts";
import { parseSource } from "../src/parser.ts";
import { formatProgram } from "../src/formatter.ts";
import { runSource } from "./helpers.ts";

const ROOT = join(import.meta.dir, "..");
const CLI = join(ROOT, "src", "cli.ts");
// process.execPath is the bun binary when run under `bun test`
function runCli(args: string[], input?: string) {
  return spawnSync(process.execPath, ["run", CLI, ...args], { encoding: "utf8", input, cwd: ROOT });
}

function fmt(src: string): string {
  const lx = new Lexer();
  return formatProgram(parseSource(lx.tokenize(src), lx));
}

describe("formatter", () => {
  const sample = `
fn   add(a:i64,b : i64)->i64{  a+b }
struct P{x:i64,y:i64}
fn main(){let p=P{x:1,y:2};println!("{}",add(p.x,p.y));}
`;

  test("formats to canonical style and is idempotent", () => {
    const once = fmt(sample);
    const twice = fmt(once);
    expect(twice).toBe(once);
    expect(once).toContain("fn add(a: i64, b: i64) -> i64");
    expect(once).toContain("struct P {");
  });

  test("formatted output runs identically", () => {
    expect(runSource(sample).stdout).toBe(runSource(fmt(sample)).stdout);
  });

  test("contracts are preserved", () => {
    const f = fmt(`
      #[total]
      fn f(x: i64) -> i64 requires { x >= 0 } ensures { result >= 0 } decreases { x } { x }
    `);
    expect(f).toContain("requires { x >= 0 }");
    expect(f).toContain("ensures { result >= 0 }");
    expect(f).toContain("#[total]");
    expect(fmt(f)).toBe(f);
  });
});

describe("cli", () => {
  test("run hello example", () => {
    const r = runCli(["run", join(ROOT, "examples", "hello.ht")]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("Hello from Hattele!");
  });

  test("check --json reports obligations", () => {
    const r = runCli(["check", join(ROOT, "examples", "fib.ht"), "--json"]);
    expect(r.status).toBe(0);
    const j = JSON.parse(r.stdout);
    expect(j.ok).toBe(true);
    expect(j.summary.proved).toBeGreaterThan(0);
    expect(j.summary.failed).toBe(0);
  });

  test("check fails on violated obligation", () => {
    const tmp = join(ROOT, "test", "_tmp_bad.ht");
    const { writeFileSync } = require("node:fs");
    writeFileSync(tmp, `fn f() -> i64 { 1 / 0 }\nfn main() { println!("{}", f()); }\n`);
    try {
      const r = runCli(["check", tmp]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("verification failed");
    } finally { unlinkSync(tmp); }
  });

  test("fmt --check passes on examples and build produces a bundle", () => {
    const r = runCli(["fmt", join(ROOT, "examples", "fib.ht"), "--check"]);
    expect(r.status).toBe(0);
    const out = join(ROOT, "test", "_tmp_hello.htb");
    const b = runCli(["build", join(ROOT, "examples", "hello.ht"), "-o", out]);
    expect(b.status).toBe(0);
    expect(existsSync(out)).toBe(true);
    const bundle = JSON.parse(readFileSync(out, "utf8"));
    expect(bundle.main).toBeGreaterThanOrEqual(0);
    unlinkSync(out);
  });

  test("a built bundle runs without its source, and says so when it is from another version", () => {
    const src = join(ROOT, "test", "_tmp_bundle.ht"), out = src + "b";
    writeFileSync(src, `const INF: f64 = 1.0 / 0.0;
const ZERO: f64 = -0.0;
fn half(x: i64) -> i64 requires { x >= 0 } ensures { result * 2 <= x } { x / 2 }
fn main() { let v = vec![1, 2]; println!("{} {} {}", 1.0 / INF, 1.0 / ZERO < 0.0, half(9)); println!("{}", v[args().len()]); }
`);
    try {
      expect(runCli(["build", src, "-o", out]).status).toBe(0);
      unlinkSync(src);
      expect(runCli(["run", out, "--", "a"])).toMatchObject({ status: 0, stdout: "0 true 4\n2\n" });
      const trap = runCli(["run", out, "--", "a", "b", "c"]);
      expect([trap.status, trap.stdout, trap.stderr]).toEqual([1, "0 true 4\n", expect.stringContaining("the len is 2 but the index is 3")]);
      expect(runCli(["run", out, "--native"]).status).toBe(2);
      writeFileSync(out, readFileSync(out, "utf8").replace(/"format":\d+/, '"format":1'));
      expect(runCli(["run", out])).toMatchObject({ status: 1, stderr: expect.stringContaining("build it again from its source") });
      writeFileSync(out, "fn main() {}");
      expect(runCli(["run", out])).toMatchObject({ status: 1, stderr: expect.stringContaining("not a Hattele bytecode bundle") });
    } finally { rmSync(src, { force: true }); rmSync(out, { force: true }); }
  });

  test("--version", () => {
    const r = runCli(["--version"]);
    expect(r.stdout).toContain("hattele");
  });
});

describe("agent daemon (serve)", () => {
  test("ping/compile-cache/run over JSON-RPC", async () => {
    const proc = Bun.spawn([process.execPath, "run", CLI, "serve"], {
      stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    const encoder = new TextEncoder();
    const send = async (obj: any) => {
      proc.stdin.write(encoder.encode(JSON.stringify(obj) + "\n"));
      await proc.stdin.flush();
    };
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    const nextResponse = async () => {
      while (!buf.includes("\n")) {
        const { value, done } = await reader.read();
        if (done) throw new Error("daemon closed stdout");
        buf += decoder.decode(value);
      }
      const idx = buf.indexOf("\n");
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      return JSON.parse(line);
    };
    try {
      await send({ id: 1, method: "ping", params: {} });
      const ping = await nextResponse();
      expect(ping.ok).toBe(true);
      expect(ping.result.version).toBeDefined();

      const source = `fn main() { println!("daemon {}", 6 * 7); }`;
      await send({ id: 2, method: "compile", params: { source } });
      const c1 = await nextResponse();
      expect(c1.result.ok).toBe(true);
      expect(c1.result.cached).toBe(false);

      await send({ id: 3, method: "compile", params: { source } });
      const c2 = await nextResponse();
      expect(c2.result.cached).toBe(true);
      expect(c2.result.timingMs).toBe(0);

      await send({ id: 4, method: "run", params: { source } });
      const run = await nextResponse();
      expect(run.result.stdout).toContain("daemon 42");
    } finally {
      proc.kill();
    }
  }, 30000);
});
