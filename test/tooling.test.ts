import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileSource } from "../src/cli.ts";
import { transpile } from "../src/transpiler.ts";
import { checkSource, runSource } from "./helpers.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const ROOT = join(import.meta.dir, "..");

function spawnCli(args: string[], cwd?: string) {
  return spawnSync(process.execPath, ["run", CLI, ...args], { encoding: "utf8", cwd: cwd ?? ROOT });
}

let nativeCounter = 0;
function runNative(source: string): string {
  const res = compileSource(source);
  if (!res.ok || !res.program || !res.checker) throw new Error("compile failed: " + JSON.stringify(res.diagnostics));
  const file = join(import.meta.dir, `_native_tool_${process.pid}_${nativeCounter++}.mjs`);
  writeFileSync(file, transpile(res.program, res.checker));
  try {
    const r = spawnSync(process.execPath, ["run", file], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`native failed: ${r.stderr}`);
    return r.stdout;
  } finally { if (existsSync(file)) unlinkSync(file); }
}

describe("lints", () => {
  test("unused variable warns", () => {
    const res = checkSource(`fn main() { let unused_thing: i64 = 5; println!("hi"); }`);
    expect(res.diagnostics.some((d) => d.level === "warning" && d.code === "unused-variable" && d.msg.includes("unused_thing"))).toBe(true);
  });
  test("unused parameter warns; used parameter does not", () => {
    const a = checkSource(`fn f(x: i64) -> i64 { 1 }\nfn main() { println!("{}", f(1)); }`);
    expect(a.diagnostics.some((d) => d.code === "unused-variable")).toBe(true);
    const b = checkSource(`fn f(x: i64) -> i64 { x + 1 }\nfn main() { println!("{}", f(1)); }`);
    expect(b.diagnostics.some((d) => d.code === "unused-variable")).toBe(false);
  });
  test("variable used only in a branch is not flagged", () => {
    const res = checkSource(`
      fn main() {
        let v: i64 = 3;
        if v > 0 { println!("{}", v); }
      }`);
    expect(res.diagnostics.some((d) => d.code === "unused-variable")).toBe(false);
  });
});

describe("stdlib pack", () => {
  test("paths, crypto, base64, gzip, regex (VM)", () => {
    const src = `
      fn main() {
        println!("{}|{}|{}", path_join("a/b", "c.txt"), path_name("a/b/c.txt"), path_ext("a/b/c.txt"));
        println!("{}", sha256_hex("abc"));
        println!("{}", base64_decode(base64_encode("hattele")).unwrap());
        println!("{}", gunzip_b64(gzip_b64("compressed!")).unwrap());
        println!("{}|{}|{}", regex_test("^h.llo$", "hello"), regex_find("[0-9]+", "abc123def"), regex_replace("o", "foo boo", "0"));
        set_env("HATTELE_TMP_X", "v1");
        println!("{}", env("HATTELE_TMP_X"));
        println!("{}", now_iso().len() > 0);
      }`;
    const o = runSource(src).stdout;
    expect(o).toContain("a/b/c.txt|c.txt|txt");
    expect(o).toContain("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(o).toContain("hattele");
    expect(o).toContain("compressed!");
    expect(o).toContain("true|123|f00 b00");
    expect(o).toContain("v1");
    delete process.env.HATTELE_TMP_X;
  });

  test("fs ops: mkdir/list_dir/is_dir/remove_file (VM)", () => {
    const base = join(import.meta.dir, `_tmp_std_${process.pid}`);
    mkdirSync(base, { recursive: true });
    try {
      const deep = join(base, "a", "b");
      const src = `
        fn main() {
          println!("{}", mkdir(${JSON.stringify(deep)}).is_ok());
          write_file(${JSON.stringify(join(deep, "f.txt"))}, "data").unwrap();
          println!("{}", path_exists(${JSON.stringify(join(deep, "f.txt"))}));
          println!("{}", is_dir(${JSON.stringify(deep)}));
          println!("{}", list_dir(${JSON.stringify(deep)}).unwrap().len());
          println!("{}", remove_file(${JSON.stringify(join(deep, "f.txt"))}).is_ok());
          println!("{}", path_exists(${JSON.stringify(join(deep, "f.txt"))}));
        }`;
      const lines = runSource(src).stdout.trim().split("\n");
      expect(lines).toEqual(["true", "true", "true", "1", "true", "false"]);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });

  test("run_command captures stdout (VM)", () => {
    const o = runSource(`fn main() { println!("{}", run_command("echo hattele-run").unwrap()); }`).stdout;
    expect(o).toContain("hattele-run");
  });

  test("new stdlib works on the native backend too", () => {
    const src = `
      fn main() {
        println!("{}", sha256_hex("abc"));
        println!("{}", base64_decode(base64_encode("native")).unwrap());
        println!("{}|{}", regex_find("[0-9]+", "x42y"), path_join("a", "b.txt"));
      }`;
    expect(runNative(src)).toBe(runSource(src).stdout);
  });
});

describe("http client (native backend)", () => {
  test("http_get/http_post against a local Hattele server", async () => {
    const port = 19000 + (process.pid % 900);
    const serverSrc = `
      fn main() {
        serve(${port}, |req| {
          if req.path == "/echo" { req.body }
          else { "hello-http" }
        });
      }`;
    const sres = compileSource(serverSrc);
    if (!sres.ok || !sres.program || !sres.checker) throw new Error("server compile failed");
    const sfile = join(import.meta.dir, `_native_http_srv_${process.pid}.mjs`);
    writeFileSync(sfile, transpile(sres.program, sres.checker));
    const proc = Bun.spawn([process.execPath, "run", sfile], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    try {
      const deadline = Date.now() + 15000;
      let up = false;
      while (Date.now() < deadline) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/`);
          if (r.status === 200) { up = true; break; }
        } catch { /* not up */ }
        await Bun.sleep(100);
      }
      expect(up).toBe(true);
      const clientSrc = `
        fn main() {
          println!("GET {}", http_get("http://127.0.0.1:${port}/").unwrap());
          println!("POST {}", http_post("http://127.0.0.1:${port}/echo", "ping-body", "text/plain").unwrap());
        }`;
      const out = runNative(clientSrc);
      expect(out).toContain("GET hello-http");
      expect(out).toContain("POST ping-body");
    } finally {
      proc.kill();
      await proc.exited.catch(() => {});
      if (existsSync(sfile)) { try { unlinkSync(sfile); } catch { /* best effort */ } }
    }
  }, 30000);

  test("http_get/http_post work on the VM backend too (via curl)", async () => {
    const port = 19900 + (process.pid % 800);
    const srvFile = join(import.meta.dir, `_tmp_vm_http_srv_${process.pid}_${port}.mjs`);
    writeFileSync(srvFile, [
      `Bun.serve({ port: ${port}, hostname: "127.0.0.1",`, 
      `  fetch(req) { const u = new URL(req.url);`, 
      `    if (u.pathname === "/echo") return new Response(req.method === "POST" ? "posted-vm" : "hello-post");`, 
      `    return new Response("hello-vm"); } });`,
      `await new Promise(() => {});`,
    ].join("\n"));
    const proc = Bun.spawn([process.execPath, "run", srvFile], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    try {
      const deadline = Date.now() + 15000;
      let up = false;
      while (Date.now() < deadline) {
        try { const r = await fetch(`http://127.0.0.1:${port}/`); if (r.status === 200) { up = true; break; } } catch { /* not up */ }
        await Bun.sleep(100);
      }
      expect(up).toBe(true);
      const src = `
        fn main() {
          println!("GET {}", http_get("http://127.0.0.1:${port}/").unwrap());
          println!("POST {}", http_post("http://127.0.0.1:${port}/echo", "ping-vm", "text/plain").unwrap());
          println!("ERR {}", http_get("http://127.0.0.1:1/").is_err());
        }`;
      const out = runSource(src).stdout;
      expect(out).toContain("GET hello-vm");
      expect(out).toContain("POST posted-vm");
      expect(out).toContain("ERR true");
    } finally {
      proc.kill();
      await proc.exited.catch(() => {});
      if (existsSync(srvFile)) { try { unlinkSync(srvFile); } catch { /* best effort */ } }
    }
  }, 30000);
});

test("`hattele run` prints as the program runs: a prompt is there before `input()` waits", async () => {
  const dir = mkdtempSyncLocal(), file = join(dir, "ask.ht");
  writeFileSync(file, `fn main() { print!("name? "); let name = input(); println!("hello {}", name); eprintln!("done"); exit(4); }\n`);
  try {
    const p = Bun.spawn([process.execPath, "run", CLI, "run", file], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const out = p.stdout.getReader(), text = new TextDecoder();
    expect(text.decode((await out.read()).value)).toBe("name? ");
    p.stdin.write("Ram\n");
    await p.stdin.end();
    let rest = "";
    for (let r = await out.read(); !r.done; r = await out.read()) rest += text.decode(r.value);
    expect([rest, await new Response(p.stderr).text(), await p.exited]).toEqual(["hello Ram\n", "done\n", 4]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30000);

describe("namespaces (mod files)", () => {
  test("mod lib; callable as lib::answer()", () => {
    const dir = mkdtempSyncLocal();
    try {
      writeFileSync(join(dir, "lib.ht"), `fn answer() -> i64 { 42 }\nfn helper() -> i64 { answer() + 1 }\n`);
      writeFileSync(join(dir, "main.ht"), `mod lib;\nfn main() { println!("{} {}", lib::answer(), lib::helper()); }\n`);
      const r = spawnCli(["run", join(dir, "main.ht")], dir);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("42 43");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

function mkdtempSyncLocal(): string {
  const dir = join(tmpdir(), `hattele-ns-${process.pid}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe("hattele test runner", () => {
  test("passes/fails and exit codes (VM)", () => {
    const dir = mkdtempSyncLocal();
    const file = join(dir, "suite.ht");
    writeFileSync(file, [
      `#[test] fn arith_ok() { assert_eq!(2 + 2, 4); }`,
      `#[test] fn arith_bad() { assert_eq!(2 + 2, 5); }`,
      `fn main() {}`,
      ``,
    ].join("\n"));
    try {
      const r = spawnCli(["test", file], dir);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("ok arith_ok");
      expect(r.stdout).toContain("FAILED arith_bad");
      expect(r.stdout).toContain("1 passed, 1 failed");
      const okFile = join(dir, "ok.ht");
      writeFileSync(okFile, `#[test] fn fine() { assert!(1 < 2); }\nfn main() {}\n`);
      const r2 = spawnCli(["test", okFile], dir);
      expect(r2.status).toBe(0);
      expect(r2.stdout).toContain("1 passed, 0 failed");
      const r3 = spawnCli(["test", "--json", okFile], dir);
      expect(JSON.parse(r3.stdout).passed).toBe(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30000);
});

describe("hattele doc + add", () => {
  test("doc generates HTML with signatures and contracts", () => {
    const dir = mkdtempSyncLocal();
    const file = join(dir, "api.ht");
    const out = join(dir, "doc.html");
    writeFileSync(file, `
      struct Point { x: i64, y: i64 }
      #[total]
      fn dist2(p: &Point) -> i64 requires { p.x >= 0 } ensures { result >= 0 } { p.x * p.x + p.y * p.y }
      fn main() {}
    `);
    try {
      const r = spawnCli(["doc", file, "-o", out], dir);
      expect(r.status).toBe(0);
      const html = readFileSync(out, "utf8");
      expect(html).toContain("Point");
      expect(html).toContain("dist2");
      expect(html).toContain("requires");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("hattele add maintains deps without duplicates", () => {
    const dir = mkdtempSyncLocal();
    try {
      expect(spawnCli(["add", "./lib"], dir).status).toBe(0);
      expect(spawnCli(["add", "./lib"], dir).status).toBe(0);
      expect(spawnCli(["add", "./other"], dir).status).toBe(0);
      const toml = readFileSync(join(dir, "hattele.toml"), "utf8");
      expect((toml.match(/\.\/lib/g) ?? []).length).toBe(1);
      expect(toml).toContain("./other");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("LSP server", () => {
  test("initialize/diagnostics/hover/definition/completion/shutdown", async () => {
    const proc = Bun.spawn([process.execPath, "run", CLI, "lsp"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const enc = new TextEncoder();
    const reader = proc.stdout.getReader();
    const dec = new TextDecoder();
    let buf = "";
    const send = async (obj: any) => {
      const body = enc.encode(JSON.stringify(obj));
      proc.stdin.write(enc.encode(`Content-Length: ${body.length}\r\n\r\n`));
      proc.stdin.write(body);
      await proc.stdin.flush();
    };
    const readMsg = async (): Promise<any> => {
      while (true) {
        const headerEnd = buf.indexOf("\r\n\r\n");
        if (headerEnd >= 0) {
          const header = buf.slice(0, headerEnd);
          const m = header.match(/Content-Length:\s*(\d+)/i);
          if (m) {
            const len = parseInt(m[1], 10);
            const start = headerEnd + 4;
            if (buf.length >= start + len) {
              const body = buf.slice(start, start + len);
              buf = buf.slice(start + len);
              return JSON.parse(body);
            }
          }
        }
        const { value, done } = await reader.read();
        if (done) throw new Error("lsp closed stdout");
        buf += dec.decode(value);
      }
    };
    const nextWithId = async (id: number) => {
      for (;;) {
        const msg = await readMsg();
        if (msg.id === id) return msg;
      }
    };
    const posOf = (text: string, needle: string, occurrence = 0) => {
      let idx = -1;
      for (let i = 0; i <= occurrence; i++) idx = text.indexOf(needle, idx + 1);
      const before = text.slice(0, idx);
      const lines = before.split("\n");
      return { line: lines.length - 1, character: lines[lines.length - 1].length };
    };
    try {
      await send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { processId: null, rootUri: null, capabilities: {} } });
      const init = await nextWithId(1);
      expect(init.result.capabilities.hoverProvider).toBe(true);
      expect(init.result.serverInfo.name).toBe("hattele-lsp");

      const text = `fn add(a: i64) -> i64 { a + 1 }\nfn main() { let y = add(2); println!("{}", y); }`;
      const uri = "file:///tmp/lsp-test.ht";
      await send({ jsonrpc: "2.0", method: "textDocument/didOpen", params: { textDocument: { uri, languageId: "hattele", version: 1, text } } });
      // first message should be publishDiagnostics (empty for valid code)
      const notif = await readMsg();
      expect(notif.method).toBe("textDocument/publishDiagnostics");
      expect(notif.params.diagnostics).toEqual([]);

      await send({ jsonrpc: "2.0", method: "textDocument/didChange", params: { textDocument: { uri, version: 2 }, contentChanges: [{ text: text.replace("add(2)", "nope(2)") }] } });
      const notif2 = await readMsg();
      expect(notif2.method).toBe("textDocument/publishDiagnostics");
      expect(notif2.params.diagnostics.length).toBeGreaterThan(0);
      expect(notif2.params.diagnostics[0].severity).toBe(1);

      await send({ jsonrpc: "2.0", method: "textDocument/didChange", params: { textDocument: { uri, version: 3 }, contentChanges: [{ text }] } });
      await readMsg(); // diagnostics for restored text

      const yPos = posOf(text, "y)", 0);
      await send({ jsonrpc: "2.0", id: 2, method: "textDocument/hover", params: { textDocument: { uri }, position: yPos } });
      const hover = await nextWithId(2);
      expect(hover.result.contents.value).toBe("y: i64");

      // in a generic function there is an answer for each set of its types
      const generic = `fn two<T>(x: T) -> Vec<T> { vec![x] }\nfn main() { println!("{:?} {:?}", two(1), two("a")); }`, uri2 = "file:///tmp/lsp-test-2.ht";
      await send({ jsonrpc: "2.0", method: "textDocument/didOpen", params: { textDocument: { uri: uri2, languageId: "hattele", version: 1, text: generic } } });
      expect((await readMsg()).params.diagnostics).toEqual([]);
      const ask = async (id: number, needle: string) => { await send({ jsonrpc: "2.0", id, method: "textDocument/hover", params: { textDocument: { uri: uri2 }, position: posOf(generic, needle) } }); return (await nextWithId(id)).result.contents.value; };
      expect([await ask(21, "x]"), await ask(22, "two(1)")]).toEqual(["x: i64\nx: str", "fn two(x: i64) -> Vec<i64>"]);

      const addPos = posOf(text, "add(2)");
      await send({ jsonrpc: "2.0", id: 3, method: "textDocument/definition", params: { textDocument: { uri }, position: addPos } });
      const def = await nextWithId(3);
      expect(def.result.uri).toBe(uri);
      expect(def.result.range.start.line).toBe(0);

      const mainPos = posOf(text, "main()");
      await send({ jsonrpc: "2.0", id: 4, method: "textDocument/completion", params: { textDocument: { uri }, position: mainPos } });
      const comp = await nextWithId(4);
      expect(comp.result.some((i: any) => i.label === "println!")).toBe(true);

      await send({ jsonrpc: "2.0", id: 5, method: "shutdown", params: null });
      const shut = await nextWithId(5);
      expect(shut.result).toBeNull();
      await send({ jsonrpc: "2.0", method: "exit" });
      expect(await proc.exited).toBe(0);
    } finally {
      try { proc.kill(); } catch { /* already exited */ }
    }
  }, 30000);
});
