import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { homedir, tmpdir } from "node:os";
import { existsSync } from "node:fs";
import { join } from "node:path";

const SRC = `fn main() {
    let mut hits = 0;
    let v = vec![1, 2, 3];
    serve(0, |req| {
        hits += 1;
        if req.path == "/health" { "ok" }
        else if req.path == "/echo" { req.body }
        else if req.path == "/boom" { format!("{}", v[int(req.query)]) }
        else if req.path == "/hdr" { with_header(json_response("x"), "x-a", "1\\r\\nx-evil: 1") }
        else { format!("{} {} q={}", req.method, req.path, req.query) }
    });
}`;
const HAS_RUSTC = !spawnSync("rustc", ["--version"]).error || existsSync(join(homedir(), ".cargo", "bin", process.platform === "win32" ? "rustc.exe" : "rustc"));
let dir = "", port = 0, server: ChildProcess | null = null;

beforeAll(async () => {
  if (!HAS_RUSTC) return;
  dir = mkdtempSync(join(tmpdir(), "ht-srv-"));
  writeFileSync(join(dir, "s.ht"), SRC);
  const exe = join(dir, process.platform === "win32" ? "s.exe" : "s");
  const b = spawnSync(process.execPath, ["run", join(import.meta.dir, "..", "src", "cli.ts"), "build", join(dir, "s.ht"), "--aot", "--release", "-o", exe], { cwd: dir, encoding: "utf8" });
  if (b.status !== 0) throw new Error(b.stderr);
  server = spawn(exe, [], { stdio: ["ignore", "pipe", "ignore"] });
  port = await new Promise<number>((ok) => server!.stdout!.on("data", (d) => { const m = String(d).match(/port (\d+)/); if (m) ok(Number(m[1])); }));
}, 180000);
afterAll(async () => {
  if (server) { const gone = new Promise((r) => server!.on("exit", r)); server.kill(); await gone; }
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/** Send raw bytes on one connection; resolves when the server closes it or `ms` passes. */
const raw = (text: string, ms = 1500) => new Promise<string>((ok) => {
  let got = "";
  const s = connect(port, "127.0.0.1", () => s.write(text));
  s.on("data", (d) => (got += d)); s.on("close", () => ok(got)); s.on("error", () => ok(got));
  setTimeout(() => s.destroy(), ms);
});
const url = (p: string) => `http://127.0.0.1:${port}${p}`;
const check = (name: string, f: () => Promise<void>) => test(name, async () => { if (HAS_RUSTC) await f(); }, 20000);

check("serves requests, bodies and queries", async () => {
  expect(await (await fetch(url("/a?b=1"))).text()).toBe("GET /a q=b=1");
  const big = "வணக்கம்".repeat(20000);
  expect(await (await fetch(url("/echo"), { method: "POST", body: big })).text()).toBe(big);
});
check("keeps the connection open and answers pipelined requests in order", async () => {
  const got = await raw("GET /1 HTTP/1.1\r\nHost: x\r\n\r\nGET /2 HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
  expect(got.match(/GET \/\d/g)).toEqual(["GET /1", "GET /2"]);
});
check("an idle client does not block others", async () => {
  const idle = connect(port, "127.0.0.1");
  await new Promise((r) => idle.on("connect", r));
  expect(await (await fetch(url("/health"), { signal: AbortSignal.timeout(3000) })).text()).toBe("ok");
  idle.destroy();
});
check("a failing handler gives 500 and the server lives on", async () => {
  const r = await fetch(url("/boom?9"));
  expect(r.status).toBe(500);
  expect(await r.text()).toContain("index out of bounds");
  expect(await (await fetch(url("/boom?1"))).text()).toBe("2");
});
check("chunked bodies are decoded", async () => {
  const got = await raw("POST /echo HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nhello\r\n3;x=y\r\n yo\r\n0\r\n\r\n");
  expect(got.endsWith("hello yo")).toBe(true);
});
check("header values cannot add headers", async () => {
  expect((await fetch(url("/hdr"))).headers.get("x-evil")).toBeNull();
});
check("HEAD has no body", async () => {
  const got = await raw("HEAD /health HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
  expect(got).toContain("content-length: 2");
  expect(got.endsWith("\r\n\r\n")).toBe(true);
});
const bad: [string, string, string][] = [
  ["huge content-length", "POST /echo HTTP/1.1\r\nHost: x\r\nContent-Length: 99999999999999\r\n\r\n", "413"],
  ["both framings", "POST /echo HTTP/1.1\r\nHost: x\r\nContent-Length: 3\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n", "400"],
  ["two lengths", "POST /echo HTTP/1.1\r\nHost: x\r\nContent-Length: 3\r\nContent-Length: 4\r\n\r\nabcd", "400"],
  ["signed length", "POST /echo HTTP/1.1\r\nHost: x\r\nContent-Length: +3\r\n\r\nabc", "400"],
  ["space before colon", "GET / HTTP/1.1\r\nHost : x\r\n\r\n", "400"],
  ["not HTTP", "hello\r\n\r\n", "400"],
  ["endless header", "GET / HTTP/1.1\r\nHost: x\r\nX: " + "a".repeat(70000) + "\r\n\r\n", "431"],
];
for (const [name, req, code] of bad) check(`rejects ${name}`, async () => {
  expect((await raw(req)).split(" ")[1]).toBe(code);
  expect(await (await fetch(url("/health"))).text()).toBe("ok");
});
