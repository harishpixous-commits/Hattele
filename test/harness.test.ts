import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileSource } from "../src/cli.ts";
import { collectFailures, evaluateCase, normalizeStdout, truncateText, validateArgs, validateCases } from "../src/harness.ts";
import { transpile } from "../src/transpiler.ts";
import { runSource } from "./helpers.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const DEMO = join(import.meta.dir, "..", "examples", "harness_demo.ht");
const DEMO_CASES = join(import.meta.dir, "..", "examples", "harness_cases.json");
function spawnCli(args: string[], cwd?: string) {
  return spawnSync(process.execPath, ["run", CLI, ...args], { encoding: "utf8", cwd: cwd ?? join(import.meta.dir, "..") });
}
function tmpDir(): string {
  const dir = join(tmpdir(), `hattele-harness-${process.pid}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}
let counter = 0;
function runNative(source: string, input = ""): string {
  const res = compileSource(source);
  if (!res.ok || !res.program || !res.checker) throw new Error("compile failed: " + JSON.stringify(res.diagnostics));
  const file = join(import.meta.dir, `_harness_tmp_${process.pid}_${counter++}.mjs`);
  writeFileSync(file, transpile(res.program, res.checker));
  try {
    const r = spawnSync(process.execPath, ["run", file], { encoding: "utf8", input });
    if (r.status !== 0) throw new Error(`native failed: ${r.stderr}`);
    return r.stdout;
  } finally { unlinkSync(file); }
}

describe("harness pure helpers", () => {
  test("normalizeStdout unifies CRLF and trailing newlines", () => {
    expect(normalizeStdout("a\r\nb\n\n")).toBe("a\nb");
    expect(normalizeStdout("")).toBe("");
    expect(normalizeStdout("x")).toBe("x");
  });
  test("validateCases defaults names and rejects bad shapes", () => {
    expect(validateCases([{ input: "1\n" }])[0].name).toBe("case-1");
    expect(validateCases([{ name: "n", expectedExitCode: 2 }])[0].expectedExitCode).toBe(2);
    expect(() => validateCases({})).toThrow(/array/);
    expect(() => validateCases([{ input: 3 }])).toThrow(/input must be a string/);
    expect(() => validateCases([["nope"]])).toThrow(/must be an object/);
  });
  test("evaluateCase grades stdout, exit code, and traps", () => {
    const c = { name: "t", input: "", expectedStdout: "15\n" };
    expect(evaluateCase(c, { stdout: "15\n", stderr: "", exitCode: 0 }).pass).toBe(true);
    const bad = evaluateCase(c, { stdout: "14\n", stderr: "", exitCode: 0 });
    expect(bad.pass).toBe(false);
    expect(bad.failures[0]).toContain("stdout mismatch");
    const trap = evaluateCase(c, { stdout: "", stderr: "", exitCode: null, trap: "boom (in main, line 1)" });
    expect(trap.pass).toBe(false);
    expect(trap.trap).toContain("boom");
    const exit = evaluateCase({ name: "e", expectedExitCode: 3 }, { stdout: "", stderr: "", exitCode: 3 });
    expect(exit.pass).toBe(true);
  });
  test("validateArgs accepts only string arrays", () => {
    expect(validateArgs(["a", "b"])).toEqual(["a", "b"]);
    expect(validateArgs([])).toEqual([]);
    expect(() => validateArgs("a")).toThrow(/array of strings/);
    expect(() => validateArgs(["a", 2])).toThrow(/array of strings/);
  });
  test("truncateText and collectFailures", () => {
    expect(truncateText("ab", 5)).toEqual({ text: "ab", truncated: false });
    expect(truncateText("abcdef", 3).truncated).toBe(true);
    expect(collectFailures({ compile: { pass: true }, verify: { pass: false }, run: { pass: null }, cases: { pass: false } })).toEqual(["verify", "cases"]);
  });
});

describe("int() single-digit parity regression (found by harness parity)", () => {
  test("int(\"5\") is 5 on VM and native, not char-code 53", () => {
    const src = `fn main() { println!("{}", int(input())); }`;
    expect(runSource(src, { input: "5\n" }).stdout).toBe("5\n");
    expect(runNative(src, "5\n")).toBe("5\n");
    expect(runNative(src, "42\n")).toBe("42\n");
  });
});

describe("hattele harness CLI", () => {
  test("demo program passes all cases (JSON report)", () => {
    const r = spawnCli(["harness", DEMO, "--cases", DEMO_CASES, "--json"]);
    expect(r.status).toBe(0);
    const j = JSON.parse(r.stdout);
    expect(j.ok).toBe(true);
    expect(j.verdict).toBe("pass");
    expect(j.failures).toEqual([]);
    expect(j.stages.compile.pass).toBe(true);
    expect(j.stages.cases.passed).toBe(3);
    expect(j.stages.cases.total).toBe(3);
    expect(j.stages.mem.totals).toBeDefined();
    expect(j.limits.timeoutMs).toBe(5000);
    expect(j.limits.sandbox).toContain("deny-net");
  }, 60000);

  test("wrong expected stdout fails the case and the verdict", () => {
    const dir = tmpDir();
    const cases = join(dir, "cases.json");
    writeFileSync(cases, JSON.stringify([{ name: "bad", input: "5\n", expectedStdout: "999\n" }]));
    try {
      const r = spawnCli(["harness", DEMO, "--cases", cases, "--json"], dir);
      expect(r.status).toBe(1);
      const j = JSON.parse(r.stdout);
      expect(j.ok).toBe(false);
      expect(j.failures).toContain("cases");
      expect(j.stages.cases.results[0].pass).toBe(false);
      expect(j.stages.cases.results[0].failures[0]).toContain("stdout mismatch");
      expect(j.stages.cases.results[0].stdout).toContain("15");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60000);

  test("single run with --input reports stdout and mem stats", () => {
    const dir = tmpDir();
    const input = join(dir, "in.txt");
    writeFileSync(input, "7\n");
    try {
      const r = spawnCli(["harness", DEMO, "--input", input, "--json"], dir);
      expect(r.status).toBe(0);
      const j = JSON.parse(r.stdout);
      expect(j.stages.run.pass).toBe(true);
      expect(j.stages.run.stdout).toBe("28\n");
      expect(j.stages.run.mem).toBeDefined();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60000);

  test("compile error: verdict fails at compile, run skipped, still JSON", () => {
    const dir = tmpDir();
    const file = join(dir, "bad.ht");
    writeFileSync(file, `fn main() { println!("{}", nosuchvar); }\n`);
    try {
      const r = spawnCli(["harness", file, "--json"], dir);
      expect(r.status).toBe(1);
      const j = JSON.parse(r.stdout);
      expect(j.ok).toBe(false);
      expect(j.failures).toEqual(["compile"]);
      expect(j.stages.compile.pass).toBe(false);
      expect(j.stages.run.pass).toBeNull();
      expect(j.stages.run.skipped).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60000);

  test("failed obligation: verdict fails at verify, run skipped", () => {
    const dir = tmpDir();
    const file = join(dir, "vf.ht");
    writeFileSync(file, `fn f(x: i64) -> i64 requires { x >= 0 } ensures { result < 0 } { x }\nfn main() { println!("{}", f(3)); }\n`);
    try {
      const r = spawnCli(["harness", file, "--json"], dir);
      expect(r.status).toBe(1);
      const j = JSON.parse(r.stdout);
      expect(j.failures).toContain("verify");
      expect(j.stages.verify.summary.failed).toBe(1);
      expect(j.stages.verify.failed[0].kind).toBe("ensures");
      expect(j.stages.run.pass).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60000);

  test("a trapping case fails but later cases still run", () => {
    const dir = tmpDir();
    const file = join(dir, "trap.ht");
    const cases = join(dir, "cases.json");
    writeFileSync(file, `fn main() { let n = int(input()); if n == 0 { panic!("zero"); } println!("{}", n); }\n`);
    writeFileSync(cases, JSON.stringify([
      { name: "zero", input: "0\n", expectedStdout: "0\n" },
      { name: "three", input: "3\n", expectedStdout: "3\n" },
    ]));
    try {
      const r = spawnCli(["harness", file, "--cases", cases, "--json"], dir);
      expect(r.status).toBe(1);
      const j = JSON.parse(r.stdout);
      expect(j.failures).toContain("cases");
      expect(j.stages.cases.passed).toBe(1);
      expect(j.stages.cases.total).toBe(2);
      expect(j.stages.cases.results[0].trap).toContain("zero");
      expect(j.stages.cases.results[1].pass).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60000);

  test("--native parity and --bench stages pass on the demo", () => {
    const r = spawnCli(["harness", DEMO, "--cases", DEMO_CASES, "--native", "--bench", "--json"]);
    expect(r.status).toBe(0);
    const j = JSON.parse(r.stdout);
    expect(j.stages.parity.pass).toBe(true);
    expect(j.stages.parity.vmStdout).toBe("15\n");
    expect(j.stages.parity.nativeStdout).toBe("15\n");
    expect(typeof j.stages.bench.compileAvgMs).toBe("number");
  }, 120000);

  test("--native parity checks every case with args and exit codes", () => {
    const dir = tmpDir();
    const file = join(dir, "args.ht");
    const cases = join(dir, "cases.json");
    writeFileSync(file, `fn main() {\n  let a = args();\n  let n = int(input());\n  if n == 0 { exit(3); }\n  println!("{} {}", a[0], n * 2);\n}\n`);
    writeFileSync(cases, JSON.stringify([
      { name: "two", input: "2\n", args: ["hello"], expectedStdout: "hello 4\n" },
      { name: "exit3", input: "0\n", expectedExitCode: 3 },
    ]));
    try {
      const r = spawnCli(["harness", file, "--cases", cases, "--native", "--json"], dir);
      expect(r.status).toBe(0);
      const j = JSON.parse(r.stdout);
      expect(j.ok).toBe(true);
      expect(j.stages.parity.pass).toBe(true);
      expect(j.stages.parity.checked).toBe(2);
      expect(j.stages.parity.cases.map((c: any) => c.pass)).toEqual([true, true]);
      expect(j.stages.parity.cases[1].nativeExitCode).toBe(3);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 120000);

  test("human output prints stage verdict", () => {
    const r = spawnCli(["harness", DEMO, "--cases", DEMO_CASES]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("compile  PASS");
    expect(r.stdout).toContain("cases    PASS (3/3)");
    expect(r.stdout).toContain("verdict: PASS");
  }, 60000);

  test("empty cases array falls back to the single-shot run stage", () => {
    const dir = tmpDir();
    const cases = join(dir, "empty.json");
    const input = join(dir, "in.txt");
    writeFileSync(cases, "[]");
    writeFileSync(input, "7\n");
    try {
      const r = spawnCli(["harness", DEMO, "--cases", cases, "--input", input, "--json"], dir);
      expect(r.status).toBe(0);
      const j = JSON.parse(r.stdout);
      expect(j.ok).toBe(true);
      expect(j.stages.cases).toBeUndefined();
      expect(j.stages.run.pass).toBe(true);
      expect(j.stages.run.stdout).toBe("28\n");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60000);

  test("invalid cases file is a usage error (exit 2)", () => {
    const dir = tmpDir();
    const cases = join(dir, "cases.json");
    writeFileSync(cases, `{"not":"array"}`);
    try {
      const r = spawnCli(["harness", DEMO, "--cases", cases, "--json"], dir);
      expect(r.status).toBe(2);
      expect(JSON.parse(r.stdout).ok).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60000);
});

describe("harness over daemon + MCP + schema", () => {
  test("daemon 'harness' method evaluates source with cases", async () => {
    const proc = Bun.spawn([process.execPath, "run", CLI, "serve"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const enc = new TextEncoder();
    const send = async (obj: any) => { proc.stdin.write(enc.encode(JSON.stringify(obj) + "\n")); await proc.stdin.flush(); };
    const reader = proc.stdout.getReader();
    const dec = new TextDecoder();
    let buf = "";
    const next = async () => {
      while (!buf.includes("\n")) {
        const { value, done } = await reader.read();
        if (done) throw new Error("daemon closed");
        buf += dec.decode(value);
      }
      const idx = buf.indexOf("\n");
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      return JSON.parse(line);
    };
    try {
      await send({ id: 1, method: "ping", params: {} });
      const ping = await next();
      expect(ping.result.methods).toContain("harness");
      const source = `fn main() { let n = int(input()); println!("{}", n * 2); }`;
      await send({ id: 2, method: "harness", params: { source, cases: [{ name: "four", input: "4\n", expectedStdout: "8\n" }] } });
      const res = await next();
      expect(res.ok).toBe(true);
      expect(res.result.ok).toBe(true);
      expect(res.result.verdict).toBe("pass");
      expect(res.result.stages.cases.passed).toBe(1);
      await send({ id: 3, method: "harness", params: { source, args: [1, 2] } });
      const bad = await next();
      expect(bad.ok).toBe(false);
      expect(String(bad.error)).toContain("array of strings");
    } finally { proc.kill(); }
  }, 60000);

  test("MCP hattele_harness tool listed and callable", async () => {
    const proc = Bun.spawn([process.execPath, "run", CLI, "mcp"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const enc = new TextEncoder();
    const send = async (obj: any) => { proc.stdin.write(enc.encode(JSON.stringify(obj) + "\n")); await proc.stdin.flush(); };
    const reader = proc.stdout.getReader();
    const dec = new TextDecoder();
    let buf = "";
    const next = async () => {
      while (!buf.includes("\n")) {
        const { value, done } = await reader.read();
        if (done) throw new Error("mcp closed");
        buf += dec.decode(value);
      }
      const idx = buf.indexOf("\n");
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      return JSON.parse(line);
    };
    try {
      await send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
      await next();
      await send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      const list = await next();
      expect(list.result.tools.map((t: any) => t.name)).toContain("hattele_harness");
      await send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "hattele_harness", arguments: { source: `fn main() { println!("harness {}", 6 * 7); }` } } });
      const call = await next();
      const j = JSON.parse(call.result.content[0].text);
      expect(j.ok).toBe(true);
      expect(j.stages.run.stdout).toContain("harness 42");
    } finally { proc.kill(); }
  }, 60000);

  test("schema documents the harness command and case format", () => {
    const r = spawnCli(["schema"]);
    expect(r.status).toBe(0);
    const j = JSON.parse(r.stdout);
    expect(j.commands.some((c: any) => c.name === "harness")).toBe(true);
    expect(j.harness.caseFormat).toContain("expectedStdout");
    expect(j.harness.stages.length).toBeGreaterThanOrEqual(5);
  }, 60000);
});
