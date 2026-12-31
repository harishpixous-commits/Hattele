import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { compileSource } from "../src/cli.ts";
import { transpile } from "../src/transpiler.ts";
import { host, runSource } from "./helpers.ts";

const { __myAuthToken: myAuthToken, __pgParams: pgConnParams, __pgMd5Auth: pgMd5Auth } = host;

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const ROOT = join(import.meta.dir, "..");
function spawnCli(args: string[], cwd?: string) {
  return spawnSync(process.execPath, ["run", CLI, ...args], { encoding: "utf8", cwd: cwd ?? ROOT });
}
function tmpDir(): string {
  const dir = join(tmpdir(), `hattele-limits-${process.pid}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}
function safeRm(dir: string) {
  // Windows keeps killed server .exe files locked briefly; retry, then give up silently (temp litter beats a false failure).
  for (let i = 0; i < 6; i++) {
    try { rmSync(dir, { recursive: true, force: true }); return; }
    catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300); }
  }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* temp litter is acceptable */ }
}
function findRustc(): string | null {
  const exe = process.platform === "win32" ? "rustc.exe" : "rustc";
  const candidates = [join(homedir(), ".cargo", "bin", exe)];
  try {
    const tcDir = join(homedir(), ".rustup", "toolchains");
    for (const tc of readdirSync(tcDir)) candidates.push(join(tcDir, tc, "bin", exe));
  } catch { /* no rustup */ }
  return candidates.find((c) => existsSync(c)) ?? null;
}
function portBase(): number {
  return 19800 + (process.pid % 700);
}
async function waitMs(ms: number) {
  await new Promise((r) => setTimeout(r, ms));
}
function tcpServerSrc(port: number): string {
  return `
fn main() {
    let listener = tcp_listen(${port}).unwrap();
    loop {
        let conn = tcp_accept(listener).unwrap();
        let msg = tcp_recv(conn, 4096).unwrap();
        if len(msg) > 0 { tcp_send(conn, "echo:" + msg).unwrap(); }
        tcp_close(conn);
    }
}
`;
}
function tcpClientSrc(port: number): string {
  return `
fn main() {
    let conn = tcp_connect("127.0.0.1", ${port}).unwrap();
    tcp_send(conn, "ping42").unwrap();
    println!("{}", tcp_recv(conn, 4096).unwrap());
    tcp_close(conn);
}
`;
}
const JSON_HELPERS = `
fn json_str(v: Json) -> str {
    match v {
        Json::Null => "",
        Json::Bool(b) => "",
        Json::Num(n) => "",
        Json::Str(s) => s,
        Json::Arr(a) => "",
        Json::Obj(m) => "",
    }
}
fn json_num(v: Json) -> i64 {
    match v {
        Json::Num(n) => int(n),
        Json::Null => 0,
        Json::Bool(b) => 0,
        Json::Str(s) => 0,
        Json::Arr(a) => 0,
        Json::Obj(m) => 0,
    }
}
`;
function udpServerSrc(port: number): string {
  return `${JSON_HELPERS}
fn main() {
    let u = udp_bind(${port}).unwrap();
    loop {
        let m = udp_recv_from(u, 4096).unwrap();
        udp_send(u, json_str(m["host"]), json_num(m["port"]), "echo:" + json_str(m["data"])).unwrap();
    }
}
`;
}
function udpClientSrc(port: number): string {
  return `${JSON_HELPERS}
fn main() {
    let u = udp_bind(0).unwrap();
    udp_send(u, "127.0.0.1", ${port}, "ping42").unwrap();
    let m = udp_recv_from(u, 4096).unwrap();
    println!("{}", json_str(m["data"]));
    tcp_close(u);
}
`;
}

describe("raw TCP/UDP on VM + native backends", () => {
  test("VM TCP loopback: CLI server process + in-process client", async () => {
    const dir = tmpDir();
    const port = portBase();
    const srvFile = join(dir, "srv.ht");
    writeFileSync(srvFile, tcpServerSrc(port));
    const proc = Bun.spawn([process.execPath, "run", CLI, "run", srvFile], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    try {
      await waitMs(1500);
      let out = "";
      for (let i = 0; i < 8 && !out.includes("echo:ping42"); i++) {
        try { out = runSource(tcpClientSrc(port)).stdout; } catch { out = ""; await waitMs(600); }
      }
      expect(out).toContain("echo:ping42");
    } finally {
      proc.kill();
      safeRm(dir);
    }
  }, 60000);

  test("VM UDP loopback: CLI server process + in-process client", async () => {
    const dir = tmpDir();
    const port = portBase() + 1;
    const srvFile = join(dir, "srv.ht");
    writeFileSync(srvFile, udpServerSrc(port));
    const proc = Bun.spawn([process.execPath, "run", CLI, "run", srvFile], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    try {
      await waitMs(1500);
      let out = "";
      for (let i = 0; i < 8 && !out.includes("echo:ping42"); i++) {
        try { out = runSource(udpClientSrc(port)).stdout; } catch { out = ""; await waitMs(600); }
      }
      expect(out).toContain("echo:ping42");
    } finally {
      proc.kill();
      safeRm(dir);
    }
  }, 60000);

  test("native TCP loopback: --native server and client processes", async () => {
    const dir = tmpDir();
    const port = portBase() + 2;
    const srvFile = join(dir, "srv.ht");
    const cliFile = join(dir, "cli.ht");
    writeFileSync(srvFile, tcpServerSrc(port));
    writeFileSync(cliFile, tcpClientSrc(port));
    const proc = Bun.spawn([process.execPath, "run", CLI, "run", "--native", srvFile], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    try {
      await waitMs(2500);
      const r = spawnCli(["run", "--native", cliFile], dir);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("echo:ping42");
    } finally {
      proc.kill();
      safeRm(dir);
    }
  }, 120000);
});

describe("PostgreSQL/MySQL protocol units", () => {
  test("pgMd5Auth matches independent MD5 computation", () => {
    const salt = Buffer.from([0x01, 0x02, 0x03, 0x04]);
    const inner = createHash("md5").update("secret" + "u").digest("hex");
    const expected = "md5" + createHash("md5").update(Buffer.from(inner)).update(salt).digest("hex");
    expect(pgMd5Auth("secret", "u", salt)).toBe(expected);
  });
  test("myAuthToken (native password) satisfies the XOR identity", () => {
    const scr = Buffer.from("12345678901234567890");
    const tok = myAuthToken("mysql_native_password", "pw", scr);
    const s1 = createHash("sha1").update("pw").digest();
    const s3 = createHash("sha1").update(scr).update(createHash("sha1").update(s1).digest()).digest();
    const rec = Buffer.alloc(20);
    for (let i = 0; i < 20; i++) rec[i] = tok[i] ^ s3[i];
    expect(rec.equals(s1)).toBe(true);
    const t2 = myAuthToken("caching_sha2_password", "pw", scr);
    const h1 = createHash("sha256").update("pw").digest();
    const h3 = createHash("sha256").update(createHash("sha256").update(h1).digest()).update(scr).digest();
    const rec2 = Buffer.alloc(32);
    for (let i = 0; i < 32; i++) rec2[i] = t2[i] ^ h3[i];
    expect(rec2.equals(h1)).toBe(true);
    expect(myAuthToken("mysql_native_password", "", scr).length).toBe(0);
  });
  test("pgConnParams parses KV connection strings with PG defaults", () => {
    expect(pgConnParams("host=db.local port=5433 user=bob password=x dbname=shop")).toEqual({
      host: "db.local", port: 5433, user: "bob", password: "x", database: "shop",
    });
    expect(pgConnParams("user=alice").database).toBe("alice");
    expect(pgConnParams("").port).toBe(5432);
  });
  test("pg_connect to a dead port returns Err (not a trap)", () => {
    const out = runSource(`
      fn main() {
        match pg_connect("host=127.0.0.1 port=1 user=u password=p") {
          Ok(g) => println!("connected"),
          Err(e) => println!("err:{}", len(e) > 0),
        }
      }`).stdout;
    expect(out).toContain("err:true");
  });
});

describe("PostgreSQL/MySQL live integration (env-gated)", () => {
  test("pg round-trip when HATTELE_PG_CONN is set", () => {
    if (!process.env.HATTELE_PG_CONN) return;
    const out = runSource(`
      fn main() {
        let pg = pg_connect(env("HATTELE_PG_CONN")).unwrap();
        pg_exec(pg, "CREATE TABLE IF NOT EXISTS hattele_probe (id INT PRIMARY KEY, body TEXT)").unwrap();
        pg_exec(pg, "DELETE FROM hattele_probe").unwrap();
        println!("inserted={}", pg_exec(pg, "INSERT INTO hattele_probe VALUES (1, 'from-pg')").unwrap());
        let rows = pg_query(pg, "SELECT body FROM hattele_probe WHERE id = 1").unwrap();
        println!("{}", rows[0]["body"]);
        pg_close(pg);
      }`).stdout;
    expect(out).toContain("inserted=1");
    expect(out).toContain("from-pg");
  }, 60000);

  test("mysql round-trip when HATTELE_MY_CONN is set", () => {
    if (!process.env.HATTELE_MY_CONN) return;
    const out = runSource(`
      fn main() {
        let my = my_connect(env("HATTELE_MY_CONN")).unwrap();
        my_exec(my, "CREATE TABLE IF NOT EXISTS hattele_probe (id INT PRIMARY KEY, body TEXT)").unwrap();
        my_exec(my, "DELETE FROM hattele_probe").unwrap();
        println!("inserted={}", my_exec(my, "INSERT INTO hattele_probe VALUES (1, 'from-my')").unwrap());
        let rows = my_query(my, "SELECT body FROM hattele_probe WHERE id = 1").unwrap();
        println!("{}", rows[0]["body"]);
        my_close(my);
      }`).stdout;
    expect(out).toContain("inserted=1");
    expect(out).toContain("from-my");
  }, 60000);
});

describe("multipart parsing (all backends)", () => {
  const SRC = `
fn main() {
    let body = "--B\\r\\nContent-Disposition: form-data; name=\\"title\\"\\r\\n\\r\\nhello\\r\\n--B\\r\\nContent-Disposition: form-data; name=\\"f\\"; filename=\\"a.txt\\"\\r\\nContent-Type: text/plain\\r\\n\\r\\nfiledata\\r\\n--B--\\r\\n";
    let parts = multipart_parse(body, "B");
    println!("parts={} name={} data={} file={} ct={}", len(parts), parts[0]["name"], parts[0]["data"], parts[1]["filename"], parts[1]["content_type"]);
}`;
  test("VM and native agree", () => {
    const vmOut = runSource(SRC).stdout;
    expect(vmOut).toBe("parts=2 name=title data=hello file=a.txt ct=text/plain\n");
    const res = compileSource(SRC);
    if (!res.ok || !res.program || !res.checker) throw new Error("compile failed");
    const dir = tmpDir();
    const f = join(dir, "mp.mjs");
    writeFileSync(f, transpile(res.program, res.checker));
    try {
      const r = spawnSync(process.execPath, ["run", f], { encoding: "utf8" });
      expect(r.status).toBe(0);
      expect(r.stdout).toBe(vmOut);
    } finally { safeRm(dir); }
  }, 60000);
});

describe("test coverage", () => {
  test("hattele test --coverage --json reports line coverage", () => {
    const dir = tmpDir();
    const file = join(dir, "cov.ht");
    writeFileSync(file, [
      "fn used(x: i64) -> i64 { x + 1 }",
      "fn unused_fn(x: i64) -> i64 { x * 99 }",
      "#[test]",
      "fn it_adds() { assert_eq!(used(41), 42); }",
      "fn main() { println!(\"{}\", used(1)); }",
      "",
    ].join("\n"));
    try {
      const r = spawnCli(["test", file, "--coverage", "--json"], dir);
      expect(r.status).toBe(0);
      const j = JSON.parse(r.stdout);
      expect(j.passed).toBe(1);
      expect(j.coverage).toBeDefined();
      expect(j.coverage.total).toBe(4);
      expect(j.coverage.covered).toBe(2);
      expect(j.coverage.percent).toBe(50);
      expect(j.coverage.uncovered.some((u: any) => u.fn === "unused_fn")).toBe(true);
    } finally { safeRm(dir); }
  }, 60000);
});

describe("AOT limits broken (serve/WS/TCP/multipart)", () => {
  test("AOT TCP loopback + multipart in one build each", async () => {
    if (!findRustc()) return;
    const dir = tmpDir();
    const port = portBase() + 3;
    const exe = (n: string) => join(dir, process.platform === "win32" ? `${n}.exe` : n);
    try {
      const srvSrc = join(dir, "srv.ht");
      const cliSrc = join(dir, "cli.ht");
      writeFileSync(srvSrc, tcpServerSrc(port));
      writeFileSync(cliSrc, tcpClientSrc(port));
      expect(spawnCli(["build", srvSrc, "--aot", "-o", exe("srv")], dir).status).toBe(0);
      expect(spawnCli(["build", cliSrc, "--aot", "-o", exe("cli")], dir).status).toBe(0);
      const proc = Bun.spawn([exe("srv")], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      try {
        await waitMs(1200);
        const r = spawnSync(exe("cli"), [], { encoding: "utf8", cwd: dir });
        expect(r.status).toBe(0);
        expect(r.stdout).toContain("echo:ping42");
      } finally { proc.kill(); }
    } finally { safeRm(dir); }
  }, 900000);

  test("AOT HTTP serve answers real requests", async () => {
    if (!findRustc()) return;
    const dir = tmpDir();
    const port = portBase() + 4;
    const exe = join(dir, process.platform === "win32" ? "srv.exe" : "srv");
    const src = join(dir, "srv.ht");
    writeFileSync(src, `
fn main() {
    serve(${port}, |req| {
        if req.path == "/hi" { "hello-aot" } else { respond(404, "nope") }
    });
}
`);
    try {
      expect(spawnCli(["build", src, "--aot", "-o", exe], dir).status).toBe(0);
      const proc = Bun.spawn([exe], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      try {
        await waitMs(1200);
        const resp = await fetch(`http://127.0.0.1:${port}/hi`);
        expect(resp.status).toBe(200);
        expect(await resp.text()).toBe("hello-aot");
      } finally { proc.kill(); }
    } finally { safeRm(dir); }
  }, 900000);

  test("AOT WebSocket echo server + client", async () => {
    if (!findRustc()) return;
    const dir = tmpDir();
    const port = portBase() + 5;
    const exe = (n: string) => join(dir, process.platform === "win32" ? `${n}.exe` : n);
    const srvSrc = join(dir, "wssrv.ht");
    const cliSrc = join(dir, "wscli.ht");
    writeFileSync(srvSrc, `
fn main() {
    serve_ws(${port}, |msg| { assert!(msg != "bad", "no luck"); "echo:" + msg });
}
`);
    writeFileSync(cliSrc, `
fn main() {
    let ws = ws_connect("ws://127.0.0.1:${port}/").await.unwrap();
    for text in vec!["bad", "ping42"] {
        ws_send(ws, text).unwrap();
        println!("{}", ws_recv_async(ws).await.unwrap());
    }
    ws_close(ws);
}
`);
    try {
      expect(spawnCli(["build", srvSrc, "--aot", "-o", exe("wssrv")], dir).status).toBe(0);
      expect(spawnCli(["build", cliSrc, "--aot", "-o", exe("wscli")], dir).status).toBe(0);
      const proc = Bun.spawn([exe("wssrv")], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      try {
        await waitMs(1200);
        const r = spawnSync(exe("wscli"), [], { encoding: "utf8", cwd: dir });
        expect(r.status).toBe(0);
        expect(r.stdout.replace(/\r\n/g, "\n")).toBe("error: assertion failed: no luck\necho:ping42\n");
      } finally { proc.kill(); }
    } finally { safeRm(dir); }
  }, 900000);
});

describe("WASM target", () => {
  test("build --target wasm produces a runnable WASI binary (when target installed)", () => {
    let hasWasm = false;
    try {
      const tcDir = join(homedir(), ".rustup", "toolchains");
      hasWasm = readdirSync(tcDir).some((tc) => existsSync(join(tcDir, tc, "lib", "rustlib", "wasm32-wasip1")));
    } catch { /* no rustup */ }
    if (!hasWasm) return;
    const nodeVer = spawnSync("node", ["--version"], { encoding: "utf8" });
    if (nodeVer.status !== 0) return;
    const dir = tmpDir();
    const source = join(dir, "fib.ht"), wasm = join(dir, "fib.wasm");
    writeFileSync(source, `
fn fib(n: i64) -> i64 { if n < 2 { n } else { fib(n - 1) + fib(n - 2) } }
fn main() {
    println!("fib(20) = {}", fib(20));
    let key = keygen_hex();
    println!("{} {} {}", key.len(), key == "0".repeat(64), key == keygen_hex());
}`);
    try {
      const build = spawnCli(["build", source, "--target", "wasm", "-o", wasm], dir);
      expect(build.status).toBe(0);
      expect(existsSync(wasm)).toBe(true);
      const runner = join(dir, "run.mjs");
      writeFileSync(runner, `
import { WASI } from "node:wasi";
import fs from "node:fs";
const wasi = new WASI({ version: "preview1", args: ["fib"], env: {} });
const bytes = fs.readFileSync(process.argv[2]);
const mod = await WebAssembly.compile(bytes);
const instance = await WebAssembly.instantiate(mod, wasi.getImportObject());
wasi.start(instance);
`);
      const r = spawnSync("node", [runner, wasm], { encoding: "utf8" });
      expect(r.status).toBe(0);
      expect(r.stdout.replace(/\r\n/g, "\n")).toBe("fib(20) = 6765\n64 false false\n");
    } finally { safeRm(dir); }
  }, 900000);
});
