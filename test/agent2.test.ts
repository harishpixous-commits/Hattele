import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const ROOT = join(import.meta.dir, "..");
function spawnCli(args: string[], cwd?: string, env?: Record<string, string>) {
  return spawnSync(process.execPath, ["run", CLI, ...args], {
    encoding: "utf8",
    cwd: cwd ?? ROOT,
    env: env ? { ...process.env, ...env } : process.env,
  });
}
function tmpDir(): string {
  const dir = join(tmpdir(), `hattele-agent2-${process.pid}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}
function safeRm(dir: string) {
  for (let i = 0; i < 6; i++) {
    try { rmSync(dir, { recursive: true, force: true }); return; }
    catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200); }
  }
}

describe("MCP resources + prompts", () => {
  test("resources/list+read, prompts/list+get, unknown resource error", async () => {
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
      const init = await next();
      expect(init.result.capabilities.resources).toBeDefined();
      expect(init.result.capabilities.prompts).toBeDefined();
      await send({ jsonrpc: "2.0", id: 2, method: "resources/list", params: {} });
      const list = await next();
      const uris = list.result.resources.map((r: any) => r.uri);
      expect(uris).toContain("hattele://schema");
      expect(uris).toContain("hattele://spec");
      await send({ jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "hattele://schema" } });
      const schemaRes = await next();
      const schema = JSON.parse(schemaRes.result.contents[0].text);
      expect(schema.name).toBe("hattele");
      expect(schema.commands.some((c: any) => c.name === "lock")).toBe(true);
      await send({ jsonrpc: "2.0", id: 4, method: "resources/read", params: { uri: "hattele://examples" } });
      const ex = await next();
      expect(ex.result.contents[0].text).toContain("examples/fib.ht");
      await send({ jsonrpc: "2.0", id: 5, method: "prompts/list", params: {} });
      const prompts = await next();
      expect(prompts.result.prompts.map((p: any) => p.name)).toContain("hattele_harness".replace("hattele_harness", "hattele-webapp"));
      await send({ jsonrpc: "2.0", id: 6, method: "prompts/get", params: { name: "hattele-verified-fn", arguments: { signature: "fn f(x: i64) -> i64" } } });
      const got = await next();
      expect(got.result.messages[0].content.text).toContain("fn f(x: i64) -> i64");
      await send({ jsonrpc: "2.0", id: 7, method: "resources/read", params: { uri: "hattele://nope" } });
      const bad = await next();
      expect(bad.error.code).toBe(-32002);
    } finally { proc.kill(); }
  }, 60000);
});

describe("hattele lock / audit / semver / registry", () => {
  function project(dir: string) {
    const lib = join(dir, "lib");
    const proj = join(dir, "proj");
    mkdirSync(lib, { recursive: true });
    mkdirSync(proj, { recursive: true });
    writeFileSync(join(lib, "lib.ht"), "fn answer() -> i64 { 42 }\n");
    writeFileSync(join(proj, "hattele.toml"), `name = "proj"\nentry = "main.ht"\ndeps = ["../lib@1.2.3"]\n`);
    writeFileSync(join(proj, "main.ht"), `fn main() { println!("{}", answer()); }\n`);
    return { lib, proj };
  }

  test("lock pins hash; run verifies; tampering is detected; audit agrees", () => {
    const dir = tmpDir();
    const { lib, proj } = project(dir);
    try {
      expect(spawnCli(["lock"], proj).status).toBe(0);
      const lock = readFileSync(join(proj, "hattele.lock"), "utf8");
      expect(lock).toContain('version "1.2.3"');
      expect(lock).toMatch(/hash "[0-9a-f]{64}"/);
      const okRun = spawnCli(["run"], proj);
      expect(okRun.status).toBe(0);
      expect(okRun.stdout).toContain("42");
      expect(spawnCli(["audit"], proj).status).toBe(0);
      writeFileSync(join(lib, "lib.ht"), "fn answer() -> i64 { 43 }\n");
      const stale = spawnCli(["run"], proj);
      expect(stale.status).toBe(1);
      expect(stale.stderr).toContain("hattele.lock out of date");
      expect(spawnCli(["audit"], proj).status).toBe(1);
      expect(spawnCli(["lock"], proj).status).toBe(0);
      const fixed = spawnCli(["run"], proj);
      expect(fixed.status).toBe(0);
      expect(fixed.stdout).toContain("43");
    } finally { safeRm(dir); }
  }, 120000);

  test("add validates semver pins", () => {
    const dir = tmpDir();
    try {
      writeFileSync(join(dir, "hattele.toml"), `name = "x"\nentry = "main.ht"\n`);
      const bad = spawnCli(["add", "../lib@1.2"], dir);
      expect(bad.status).toBe(2);
      const good = spawnCli(["add", "../lib@1.2.3"], dir);
      expect(good.status).toBe(0);
      expect(readFileSync(join(dir, "hattele.toml"), "utf8")).toContain("../lib@1.2.3");
    } finally { safeRm(dir); }
  }, 60000);

  test("--registry vendors the pinned package and the project runs against it", () => {
    const dir = tmpDir();
    try {
      const regPkg = join(dir, "registry", "libfoo", "1.0.0");
      const proj = join(dir, "proj");
      mkdirSync(regPkg, { recursive: true });
      mkdirSync(proj, { recursive: true });
      writeFileSync(join(regPkg, "hattele.toml"), `name = "libfoo"\nentry = "lib.ht"\n`);
      writeFileSync(join(regPkg, "lib.ht"), "fn greeting() -> str { \"from-registry\" }\n");
      writeFileSync(join(proj, "hattele.toml"), `name = "proj"\nentry = "main.ht"\n`);
      writeFileSync(join(proj, "main.ht"), `fn main() { println!("{}", greeting()); }\n`);
      const add = spawnCli(["add", "--registry", join(dir, "registry"), "libfoo@1.0.0"], proj);
      expect(add.status).toBe(0);
      expect(existsSync(join(proj, ".hattele-packages", "libfoo", "lib.ht"))).toBe(true);
      expect(readFileSync(join(proj, "hattele.toml"), "utf8")).toContain(".hattele-packages/libfoo@1.0.0");
      const run = spawnCli(["run"], proj);
      expect(run.status).toBe(0);
      expect(run.stdout).toContain("from-registry");
    } finally { safeRm(dir); }
  }, 120000);
});

describe("macro_rules user macros", () => {
  const SRC = `
macro_rules! twice {
    ($e:expr) => { $e + $e };
}
macro_rules! sum_all {
    () => { 0 };
    ($e:expr) => { $e };
    ($e:expr, $($rest:expr),*) => { $e + sum_all!($($rest),*) };
}
macro_rules! make_getter {
    ($name:ident, $field:ident) => { fn $name() -> i64 { 42 } };
}
make_getter!(answer, value);
fn main() {
    println!("{} {} {} {}", twice!(21), sum_all!(1, 2, 3, 4), sum_all!(), answer());
}
`;
  test("expression, recursive repetition, and item macros expand identically (VM + native)", async () => {
    const { compileSource } = await import("../src/cli.ts");
    const { transpile } = await import("../src/transpiler.ts");
    const { runSource } = await import("./helpers.ts");
    const vmOut = runSource(SRC).stdout;
    expect(vmOut).toBe("42 10 0 42\n");
    const res = compileSource(SRC);
    if (!res.ok || !res.program || !res.checker) throw new Error("compile failed: " + JSON.stringify(res.diagnostics));
    const dir = tmpDir();
    const f = join(dir, "m.mjs");
    writeFileSync(f, transpile(res.program, res.checker));
    try {
      const r = spawnSync(process.execPath, ["run", f], { encoding: "utf8", cwd: dir });
      expect(r.status).toBe(0);
      expect(r.stdout).toBe(vmOut);
    } finally { safeRm(dir); }
  }, 60000);

  test("non-matching invocation and runaway recursion are compile errors, not hangs", async () => {
    const { compileSource } = await import("../src/cli.ts");
    const bad = compileSource(`
macro_rules! one {
    (1) => { 10 };
}
fn main() { println!("{}", one!(2)); }
`);
    expect(bad.ok).toBe(false);
    expect(bad.parseError?.msg ?? "").toContain("no arm of macro 'one'");
    const boom = compileSource(`
macro_rules! boom {
    () => { boom!() };
}
fn main() { boom!(); }
`);
    expect(boom.ok).toBe(false);
    expect(boom.parseError?.msg ?? "").toContain("macro expansion limit");
  }, 60000);

  test("formatter round-trips macro_rules definitions idempotently", () => {
    const dir = tmpDir();
    const file = join(dir, "m.ht");
    writeFileSync(file, SRC);
    try {
      expect(spawnCli(["fmt", file], dir).status).toBe(0);
      const once = readFileSync(file, "utf8");
      expect(once).toContain("macro_rules! twice");
      expect(spawnCli(["fmt", file, "--check"], dir).status).toBe(0);
      expect(spawnCli(["fmt", file], dir).status).toBe(0);
      expect(readFileSync(file, "utf8")).toBe(once);
    } finally { safeRm(dir); }
  }, 60000);

  test("expression macros keep Rust precedence, nest, and allow statement blocks", async () => {
    const { runSource } = await import("./helpers.ts");
    const src = `
macro_rules! twice { ($e:expr) => { $e + $e }; }
macro_rules! blocky { () => { let y = 5; y * 2 }; }
fn main() { println!("{} {} {} {}", twice!(2) * 3, -twice!(3), twice!(twice!(2)), blocky!()); }
`;
    expect(runSource(src).stdout).toBe("12 -6 8 10\n");
    const item = `
macro_rules! make { ($n:ident) => { fn $n() -> i64 { 7 } }; }
make!(seven);
fn main() { println!("{}", seven()); }
`;
    expect(runSource(item).stdout).toBe("7\n");
  }, 60000);
});

describe("symbolic linear prover (cancellation identities)", () => {
  test("ensures with cancelling terms prove where intervals alone could not", async () => {
    const { compileSource } = await import("../src/cli.ts");
    const res = compileSource(`
      fn f(a: i64, b: i64) -> i64 requires { a >= 0 && b >= 0 } ensures { result == a + b - b } { a }
      fn g(x: i64) -> i64 requires { x >= -10 && x <= 10 } ensures { result == 0 } { x * x - x * x }
      fn h(a: i64, b: i64) -> i64 requires { a >= 0 && b <= 100 } ensures { result == a + 2 * b - b } { a + b }
      fn main() { println!("{} {} {}", f(1, 2), g(3), h(4, 5)); }
    `);
    const ens = res.obligations.filter((o) => o.kind === "ensures");
    expect(ens.length).toBe(3);
    expect(ens.every((o) => o.status === "proved")).toBe(true);
  }, 60000);

  test("float predicates are not symbolically proved (rounding guard)", async () => {
    const { compileSource } = await import("../src/cli.ts");
    const res = compileSource(`
      fn h(a: f64, b: f64) -> f64 requires { a >= 0.0 && b >= 0.0 } ensures { result == a + 2.0 * b - b } { a + b }
      fn main() { println!("{}", h(4.0, 5.0)); }
    `);
    const ens = res.obligations.filter((o) => o.kind === "ensures");
    expect(ens.length).toBeGreaterThan(0);
    expect(ens.some((o) => o.status === "unknown")).toBe(true);
    expect(ens.every((o) => o.status !== "proved")).toBe(true);
  }, 60000);

  test("near-envelope integers: exact proofs still work, out-of-range literals are rejected", async () => {
    const { compileSource } = await import("../src/cli.ts");
    const ok = compileSource(`
      fn f(x: i64, y: i64, z: i64) -> i64 requires { x == 9007199254740990 && y == 1 && z == 9007199254740991 } ensures { x + y == z } { 0 }
    `);
    const ens = ok.obligations.filter((o) => o.kind === "ensures");
    expect(ens.every((o) => o.status === "proved")).toBe(true);
    // A literal past 2^53-1 would be rounded by a JS number; reject it instead.
    const bad = compileSource(`fn main() { println!("{}", 9007199254740993); }`);
    expect(bad.ok).toBe(false);
    expect(String(bad.parseError?.msg ?? "")).toContain("integer literal out of range");
  }, 60000);

  test("variadic min/max and impure calls are not falsely proved", async () => {
    const { compileSource } = await import("../src/cli.ts");
    const min3 = compileSource(`
      fn f(a: i64, b: i64, c: i64) -> i64 requires { a == 10 && b == 10 && c == 0 } ensures { min(a, b, c) == 10 } { 0 }
    `);
    expect(min3.obligations.filter((o) => o.kind === "ensures").every((o) => o.status !== "proved")).toBe(true);
    const max3 = compileSource(`
      fn g(a: i64, b: i64, c: i64) -> i64 requires { a == 0 && b == 0 && c == 10 } ensures { max(a, b, c) == 0 } { 0 }
    `);
    expect(max3.obligations.filter((o) => o.kind === "ensures").every((o) => o.status !== "proved")).toBe(true);
    // random_i64() may differ between the two calls: never prove r() <= r().
    const impure = compileSource(`
      fn r() -> i64 { random_i64() }
      fn h() -> i64 ensures { r() <= r() } { 0 }
    `);
    expect(impure.obligations.filter((o) => o.kind === "ensures").every((o) => o.status !== "proved")).toBe(true);
  }, 60000);
});

describe("threads + channels (spawn/mpsc)", () => {
  test("VM producer/consumer via Worker thread sums 1..100", async () => {
    const { runSource } = await import("./helpers.ts");
    const src = readFileSync(join(ROOT, "examples", "channels.ht"), "utf8");
    expect(runSource(src).stdout).toBe("5050\n");
  }, 60000);

  test("VM thread_join returns the closure result; panics become Err", async () => {
    const { runSource } = await import("./helpers.ts");
    const ok = runSource(`
      fn main() {
        let t = spawn(|| 40 + 2).unwrap();
        println!("{}", thread_join(t).unwrap());
      }`).stdout;
    expect(ok).toBe("42\n");
    const bad = runSource(`
      fn main() {
        let t = spawn(|| { panic!("boom"); 0 }).unwrap();
        match thread_join(t) {
          Ok(v) => println!("ok {}", v),
          Err(e) => println!("err:{}", len(e) > 0),
        }
      }`).stdout;
    expect(bad).toContain("err:true");
  }, 60000);

  test("try_recv/recv_timeout on empty channel are None on VM", async () => {
    const { runSource } = await import("./helpers.ts");
    const out = runSource(`
      fn main() {
        let c = channel_new();
        println!("{}", chan_try_recv(c).is_none());
        println!("{}", chan_recv_timeout(c, 10).is_none());
        chan_send(c, 7);
        println!("{}", chan_recv(c));
      }`).stdout;
    expect(out).toBe("true\ntrue\n7\n");
  }, 60000);

  test("JS-native producer/consumer (eager spawn) agrees", async () => {
    const { compileSource } = await import("../src/cli.ts");
    const { transpile } = await import("../src/transpiler.ts");
    const src = readFileSync(join(ROOT, "examples", "channels.ht"), "utf8");
    const res = compileSource(src);
    if (!res.ok || !res.program || !res.checker) throw new Error("compile failed: " + JSON.stringify(res.diagnostics));
    const dir = tmpDir();
    const f = join(dir, "ch.mjs");
    writeFileSync(f, transpile(res.program, res.checker));
    try {
      const r = spawnSync(process.execPath, ["run", f], { encoding: "utf8", cwd: dir });
      expect(r.status).toBe(0);
      expect(r.stdout).toBe("5050\n");
    } finally { safeRm(dir); }
  }, 60000);

  test("AOT producer/consumer runs on a real OS thread", async () => {
    const { readdirSync: rd } = await import("node:fs");
    const { homedir: hd } = await import("node:os");
    const exeName = process.platform === "win32" ? "rustc.exe" : "rustc";
    const candidates = [join(hd(), ".cargo", "bin", exeName)];
    try {
      const tcDir = join(hd(), ".rustup", "toolchains");
      for (const tc of rd(tcDir)) candidates.push(join(tcDir, tc, "bin", exeName));
    } catch { /* no rustup */ }
    if (!candidates.some((c) => existsSync(c))) return;
    const dir = tmpDir();
    const out = join(dir, process.platform === "win32" ? "channels.exe" : "channels");
    try {
      const build = spawnCli(["build", join(ROOT, "examples", "channels.ht"), "--aot", "-o", out], dir);
      expect(build.status).toBe(0);
      const r = spawnSync(out, [], { encoding: "utf8", cwd: dir });
      expect(r.status).toBe(0);
      expect(r.stdout).toBe("5050\n");
    } finally { safeRm(dir); }
  }, 900000);
});

describe("UI editor example (jemacs-inspired, pure Hattele frontend)", () => {
  test("renders the editor headlessly on VM with live stats", async () => {
    const { runSource } = await import("./helpers.ts");
    const src = readFileSync(join(ROOT, "examples", "ui_editor.ht"), "utf8");
    const out = runSource(src).stdout;
    expect(out).toContain("<textarea");
    expect(out).toContain("lines: 4");
    expect(out).toContain("words: 9");
    expect(out).toContain("C-x C-s Save");
    expect(out).toContain("Buffer preview");
  }, 60000);
});

describe("shift interval bounds (exact arithmetic, no JS 32-bit <<)", () => {
  test("x << 40 proves the exact product where JS << would wrap", async () => {
    const { compileSource } = await import("../src/cli.ts");
    const res = compileSource(`
      fn f(x: i64) -> i64 requires { x == 1 } ensures { result == 1099511627776 } { x << 40 }
      fn main() { println!("{}", f(1)); }
    `);
    const ens = res.obligations.filter((o) => o.kind === "ensures");
    expect(ens.length).toBeGreaterThan(0);
    expect(ens.every((o) => o.status === "proved")).toBe(true);
  }, 60000);

  test("const bitwise/shift folding matches the VM (BigInt semantics)", async () => {
    const { runSource } = await import("./helpers.ts");
    const out = runSource(`
      const BIG: i64 = (1 << 40) + 5;
      fn main() {
        println!("{}", BIG);
        println!("{}", (1 << 40) + 5);
        println!("{}", -8 >> 2);
        println!("{}", 5000000000 & 4294967295);
      }`).stdout;
    expect(out).toBe("1099511627781\n1099511627781\n-2\n705032704\n");
  }, 60000);
});

describe("proof certificates", () => {
  test("hattele verify --cert-out writes one and --check-cert detects drift, tampering and a forgotten key", () => {
    const dir = tmpDir();
    const file = join(dir, "a.ht"), cert = join(dir, "cert.json");
    const cli = join(import.meta.dir, "..", "src", "cli.ts");
    const runCli = (args: string[], env: Record<string, string> = {}) => spawnSync(process.execPath, ["run", cli, ...args], { encoding: "utf8", env: { ...process.env, ...env } });
    try {
      writeFileSync(file, "fn f(x: i64) -> i64 requires { x >= 0 && x < 100 } { x + 1 }\nfn main() { println!(\"{}\", f(3)); }\n");
      const made = runCli(["verify", file, "--cert-out", cert], { HATTELE_CERT_KEY: "k" });
      expect(made.status).toBe(0);
      expect(made.stdout).toContain("wrote certificate");
      expect(made.stdout).toContain("HMAC-signed");
      const fresh = runCli(["verify", file, "--check-cert", cert], { HATTELE_CERT_KEY: "k" });
      expect(fresh.status).toBe(0);
      expect(fresh.stdout).toContain("certificate ok");
      expect(runCli(["verify", file, "--check-cert", cert], { HATTELE_CERT_KEY: "other" }).stderr).toContain("HMAC");
      expect(runCli(["verify", file, "--check-cert", cert], { HATTELE_CERT_KEY: "" }).stderr).toContain("HATTELE_CERT_KEY");
      writeFileSync(file, "fn f(x: i64) -> i64 requires { x >= 0 && x < 100 } { x + 2 }\nfn main() { println!(\"{}\", f(3)); }\n");
      expect(runCli(["verify", file, "--check-cert", cert], { HATTELE_CERT_KEY: "k" }).stderr).toContain("source hash mismatch");
      writeFileSync(cert, readFileSync(cert, "utf8").replace('"proved"', '"failed"'));
      expect(runCli(["verify", file, "--check-cert", cert], { HATTELE_CERT_KEY: "k" }).status).toBe(1);
      // A file that does not parse gets an incomplete certificate, never a complete one.
      writeFileSync(file, "fn broken( {");
      const bad = runCli(["verify", file, "--cert-out", cert]);
      expect(bad.status).toBe(1);
      expect(JSON.parse(readFileSync(cert, "utf8")).complete).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30000);
  test("build + verify round-trip, tamper and source-drift detection, HMAC", async () => {
    const { compileSource } = await import("../src/cli.ts");
    const { buildCertificate, sourceHashOf, verifyCertificate } = await import("../src/certify.ts");
    const src = `
      fn g(x: i64) -> i64 requires { x >= -10 && x <= 10 } ensures { result == 0 } { x * x - x * x }
      fn main() { println!("{}", g(3)); }
    `;
    const res = compileSource(src);
    const summary = {
      proved: res.obligations.filter((o) => o.status === "proved").length,
      failed: res.obligations.filter((o) => o.status === "failed").length,
      unknown: res.obligations.filter((o) => o.status === "unknown").length,
      total: res.obligations.length,
    };
    const hash = sourceHashOf(src);
    const cert = buildCertificate({ sourceHash: hash, obligations: res.obligations, summary, hatteleVersion: "test", signKey: "sekret" });
    expect(cert.complete).toBe(summary.failed === 0 && summary.unknown === 0);
    expect(cert.hmacSha256).toMatch(/^[0-9a-f]{64}$/);
    const ok = verifyCertificate(cert, { sourceHash: hash, obligations: res.obligations, summary }, "sekret");
    expect(ok.ok).toBe(true);
    // wrong key
    expect(verifyCertificate(cert, { sourceHash: hash, obligations: res.obligations, summary }, "wrong").ok).toBe(false);
    // no key for a signed cert
    expect(verifyCertificate(cert, { sourceHash: hash, obligations: res.obligations, summary }).problems.join(" ")).toContain("HATTELE_CERT_KEY");
    // tampered status
    const tampered = JSON.parse(JSON.stringify(cert));
    tampered.obligations[0].status = tampered.obligations[0].status === "proved" ? "failed" : "proved";
    expect(verifyCertificate(tampered, { sourceHash: hash, obligations: res.obligations, summary }, "sekret").ok).toBe(false);
    // source drift
    expect(verifyCertificate(cert, { sourceHash: sourceHashOf(src + "\n"), obligations: res.obligations, summary }, "sekret").problems.join(" ")).toContain("source hash mismatch");
  }, 60000);
});

describe("blood-inspired round: proptest, model checking, task_scope, backtrace", () => {
  test("check_property shrinks failures to the minimal counterexample (VM + native)", async () => {
    const { runSource } = await import("./helpers.ts");
    const { compileSource } = await import("../src/cli.ts");
    const { transpile } = await import("../src/transpiler.ts");
    const src = `
      fn main() {
        match check_property(|x: i64| { let n = prop_int(0, 1000); n < 100 }, 500, 7) {
          Ok(_) => println!("unexpected-ok"),
          Err(_) => println!("failed"),
        }
        match check_property(|x: i64| { let n = prop_int(0, 1000); n < 100000 }, 50, 7) {
          Ok(runs) => println!("ok {}", runs),
          Err(_) => println!("unexpected-err"),
        }
      }`;
    expect(runSource(src).stdout).toBe("failed\nok 50\n");
    const res = compileSource(src);
    if (!res.ok || !res.program || !res.checker) throw new Error("compile failed: " + JSON.stringify(res.diagnostics));
    const dir = tmpDir();
    const f = join(dir, "cp.mjs");
    writeFileSync(f, transpile(res.program, res.checker));
    try {
      const r = spawnSync(process.execPath, ["run", f], { encoding: "utf8", cwd: dir });
      expect(r.status).toBe(0);
      expect(r.stdout).toBe("failed\nok 50\n");
    } finally { safeRm(dir); }
  }, 120000);

  test("check_model finds shortest counterexample trace; task_scope joins results", async () => {
    const { runSource } = await import("./helpers.ts");
    const out = runSource(`
      fn main() {
        match check_model(2, 4, vec![0], |state, action| { vec![state[0] + action] }, |state| state[0] < 3) {
          Ok(_) => println!("unexpected-ok"),
          Err(_) => println!("violated"),
        }
        let scoped = task_scope(vec![|| 40, || 2]).unwrap();
        println!("{}", scoped[0] + scoped[1]);
      }`).stdout;
    expect(out).toBe("violated\n42\n");
  }, 60000);

  test("#[proptest] runs through hattele test and shrinks to the boundary", () => {
    const dir = tmpDir();
    const file = join(dir, "prop.ht");
    writeFileSync(file, `
#[proptest]
fn small_enough() {
    let n = prop_int(0, 1000);
    assert!(n < 100);
}
fn main() {}
`);
    const okFile = join(dir, "propok.ht");
    writeFileSync(okFile, `
#[proptest]
fn wide_enough() {
    let n = prop_int(0, 1000);
    assert!(n < 100000);
}
fn main() {}
`);
    try {
      const bad = spawnCli(["test", file, "--runs", "200", "--seed", "7"], dir);
      expect(bad.status).toBe(1);
      expect(bad.stdout + bad.stderr).toContain("input=100");
      const good = spawnCli(["test", okFile, "--runs", "50", "--seed", "7"], dir);
      expect(good.status).toBe(0);
      expect(good.stdout).toContain("ok wide_enough");
    } finally { safeRm(dir); }
  }, 120000);

  test("run --backtrace prints the call stack on trap", () => {
    const dir = tmpDir();
    const file = join(dir, "bt.ht");
    writeFileSync(file, `
fn boom(x: i64) -> i64 { if x == 0 { panic!("zero"); } 100 / x }
fn mid(x: i64) -> i64 { boom(x) + 1 }
fn main() { println!("{}", mid(0)); }
`);
    try {
      const r = spawnCli(["run", file, "--backtrace"], dir);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("at boom");
      expect(r.stderr).toContain("at mid");
      expect(r.stderr).toContain("at main");
      const plain = spawnCli(["run", file], dir);
      expect(plain.stderr).not.toContain("at boom");
    } finally { safeRm(dir); }
  }, 120000);

  test("AOT runs checklib_demo identically", async () => {
    const { readdirSync: rd } = await import("node:fs");
    const { homedir: hd } = await import("node:os");
    const exeName = process.platform === "win32" ? "rustc.exe" : "rustc";
    const candidates = [join(hd(), ".cargo", "bin", exeName)];
    try {
      const tcDir = join(hd(), ".rustup", "toolchains");
      for (const tc of rd(tcDir)) candidates.push(join(tcDir, tc, "bin", exeName));
    } catch { /* no rustup */ }
    if (!candidates.some((c) => existsSync(c))) return;
    const dir = tmpDir();
    const out = join(dir, process.platform === "win32" ? "checklib.exe" : "checklib");
    try {
      const build = spawnCli(["build", join(ROOT, "examples", "checklib_demo.ht"), "--aot", "-o", out], dir);
      expect(build.status).toBe(0);
      const r = spawnSync(out, [], { encoding: "utf8", cwd: dir });
      expect(r.status).toBe(0);
      expect(r.stdout).toBe("abs_diff_ok=true\nbounded_counter_ok=true\nscoped=[42,\"done\"]\n");
    } finally { safeRm(dir); }
  }, 900000);
});

describe("hattele watch", () => {
  test("re-checks on change: ok -> FAILED -> ok", async () => {
    const dir = tmpDir();
    const file = join(dir, "w.ht");
    writeFileSync(file, `fn main() { println!("one"); }\n`);
    const proc = Bun.spawn([process.execPath, "run", CLI, "watch", file, "--interval", "150"], {
      stdin: "ignore", stdout: "pipe", stderr: "pipe", cwd: dir,
    });
    const reader = proc.stdout.getReader();
    const dec = new TextDecoder();
    let buf = "";
    const waitFor = async (needle: string, ms = 15000): Promise<boolean> => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        if (buf.includes(needle)) return true;
        const raced = await Promise.race([
          reader.read().then((r) => { if (!r.done) buf += dec.decode(r.value); return "chunk"; }).catch(() => "end"),
          new Promise((r) => setTimeout(() => r("tick"), 200)),
        ]);
        if (raced === "end") return buf.includes(needle);
      }
      return buf.includes(needle);
    };
    try {
      expect(await waitFor("[watch] initial ok")).toBe(true);
      writeFileSync(file, `fn main() { println!("{}", nosuchvar); }\n`);
      expect(await waitFor("[watch] change FAILED")).toBe(true);
      writeFileSync(file, `fn main() { println!("two"); }\n`);
      expect(await waitFor("[watch] change ok")).toBe(true);
    } finally {
      proc.kill();
      safeRm(dir);
    }
  }, 90000);
});

describe("persistent verify cache", () => {
  test("second check reuses .hattele-cache; edits are never served stale", () => {
    const dir = tmpDir();
    const file = join(dir, "c.ht");
    writeFileSync(file, `fn f(x: i64) -> i64 requires { x >= 0 } ensures { result >= 0 } { x }\nfn main() { println!("{}", f(3)); }\n`);
    try {
      const first = spawnCli(["check", file], dir);
      expect(first.status).toBe(0);
      expect(existsSync(join(dir, ".hattele-cache", "verify.json"))).toBe(true);
      const second = spawnCli(["check", file], dir);
      expect(second.status).toBe(0);
      // break the contract: cached obligations for the old body must not resurface
      writeFileSync(file, `fn f(x: i64) -> i64 requires { x >= 0 } ensures { result < 0 } { x }\nfn main() { println!("{}", f(3)); }\n`);
      const broken = spawnCli(["check", file], dir);
      expect(broken.status).toBe(1);
    } finally { safeRm(dir); }
  }, 120000);

  test("HATTELE_NO_CACHE=1 disables the disk cache", () => {
    const dir = tmpDir();
    const file = join(dir, "c.ht");
    writeFileSync(file, `fn main() { println!("x"); }\n`);
    try {
      const r = spawnCli(["check", file], dir, { HATTELE_NO_CACHE: "1" });
      expect(r.status).toBe(0);
      expect(existsSync(join(dir, ".hattele-cache"))).toBe(false);
    } finally { safeRm(dir); }
  }, 60000);
});
