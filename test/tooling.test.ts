import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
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

/** Starts the language server; `ask` waits for an answer, `next` for the next message about a file. */
function editor() {
  const proc = Bun.spawn([process.execPath, "run", CLI, "lsp"], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  const reader = proc.stdout.getReader();
  let buf = Buffer.alloc(0), id = 0;
  const send = async (method: string, params: any, id?: number) => {
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    proc.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
    proc.stdin.write(body);
    await proc.stdin.flush();
  };
  const read = async (): Promise<any> => {
    for (;;) {
      const end = buf.indexOf("\r\n\r\n"), length = end < 0 ? null : buf.subarray(0, end).toString().match(/Content-Length: (\d+)/);
      if (length && buf.length >= end + 4 + +length[1]) {
        const body = buf.subarray(end + 4, end + 4 + +length[1]).toString("utf8");
        buf = buf.subarray(end + 4 + +length[1]);
        return JSON.parse(body);
      }
      const { value, done } = await reader.read();
      if (done) throw new Error("lsp closed stdout");
      buf = Buffer.concat([buf, value]);
    }
  };
  const ask = async (method: string, params: any) => { const mine = ++id; await send(method, params, mine); for (;;) { const msg = await read(); if (msg.id === mine) return msg.result; } };
  /** What the editor shows after `version` of the text: messages by file. */
  const edit = async (uri: string, version: number, text: string) => {
    if (version === 1) await send("textDocument/didOpen", { textDocument: { uri, languageId: "hattele", version, text } });
    else await send("textDocument/didChange", { textDocument: { uri, version }, contentChanges: [{ text }] });
    const mine = ++id, shown = new Map<string, any[]>();
    await send("shutdown", null, mine); // everything before its answer is about the change
    for (;;) { const msg = await read(); if (msg.id === mine) return shown; expect(msg.method).toBe("textDocument/publishDiagnostics"); shown.set(msg.params.uri, msg.params.diagnostics); }
  };
  return { proc, send, ask, edit };
}

describe("LSP server", () => {
  test("a document belongs to a program: messages and definitions in the right file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hattele-lsp-")), { proc, ask, edit, send } = editor();
    const uri = (name: string) => pathToFileURL(join(dir, name)).href, write = (name: string, text: string) => writeFileSync(join(dir, name), text);
    const main = "mod part;\nmod other;\nfn main() { println!(\"{}\", part::twice(2)); }", part = "\npub fn twice(n: i64) -> i64 {\n  let two = other::add(1, 1);\n  n * two\n}";
    write("main.ht", main);
    write("part.ht", "pub fn twice(_n: i64) -> i64 { \"no\" }");
    write("other.ht", "// adds\npub fn add(a: i64, b: i64) -> i64 { a + b }");
    const said = (shown: Map<string, any[]>) => [...shown].map(([of, all]) => [of.slice(of.lastIndexOf("/") + 1), ...all.map((d) => `${d.range.start.line}:${d.range.start.character} ${d.code}`)].join(" ")).sort();
    try {
      await ask("initialize", {});
      // an error in a file that is not open
      expect(said(await edit(uri("main.ht"), 1, main))).toEqual(["main.ht", "part.ht 0:31 return-type"]);
      // the text in the editor counts, and a module knows its neighbours
      expect(said(await edit(uri("part.ht"), 1, part))).toEqual(["part.ht"]);
      expect(said(await edit(uri("part.ht"), 2, part.replace("add(1, 1)", "sub(1, 1)")))).toEqual(["part.ht 2:12 unknown-function"]);
      expect(said(await edit(uri("part.ht"), 3, part))).toEqual(["part.ht"]);
      const at = (needle: string) => { const lines = part.slice(0, part.lastIndexOf(needle)).split("\n"); return { textDocument: { uri: uri("part.ht") }, position: { line: lines.length - 1, character: lines.at(-1)!.length } }; };
      const place = async (needle: string) => { const { uri: of, range } = await ask("textDocument/definition", at(needle)); return `${of.slice(of.lastIndexOf("/") + 1)} ${range.start.line}:${range.start.character}`; };
      expect([await place("add("), await place("two"), await place("n *")]).toEqual(["other.ht 1:4", "part.ht 2:6", "part.ht 1:13"]);
      expect((await ask("textDocument/hover", at("add("))).contents.value).toBe("fn add(a: i64, b: i64) -> i64");
      expect((await ask("textDocument/documentSymbol", at("n *"))).map((x: any) => x.name)).toEqual(["twice"]);
      expect(said(await edit(uri("part.ht"), 4, "pub fn twice("))).toEqual(["part.ht 0:13 parse-error"]);
      await send("exit", null);
      expect(await proc.exited).toBe(0);
    } finally { proc.kill(); rmSync(dir, { recursive: true, force: true }); }
  }, 30000);

  test("initialize/diagnostics/hover/definition/completion/shutdown", async () => {
    const { proc, ask, edit, send } = editor();
    const posOf = (text: string, needle: string, occurrence = 0) => {
      let idx = -1;
      for (let i = 0; i <= occurrence; i++) idx = text.indexOf(needle, idx + 1);
      const before = text.slice(0, idx);
      const lines = before.split("\n");
      return { line: lines.length - 1, character: lines[lines.length - 1].length };
    };
    try {
      const init = await ask("initialize", { processId: null, rootUri: null, capabilities: {} });
      expect(init.capabilities.hoverProvider).toBe(true);
      expect(init.serverInfo.name).toBe("hattele-lsp");

      const text = `fn add(a: i64) -> i64 { a + 1 }\nfn main() { let y = add(2); println!("{}", y); }`;
      const uri = "file:///tmp/lsp-test.ht", at = (text: string, needle: string, of = uri) => ({ textDocument: { uri: of }, position: posOf(text, needle) });
      expect([...await edit(uri, 1, text)]).toEqual([[uri, []]]);
      const wrong = (await edit(uri, 2, text.replace("add(2)", "nope(2)"))).get(uri)!;
      expect(wrong[0].severity).toBe(1);
      expect([...await edit(uri, 3, text)]).toEqual([[uri, []]]);
      expect((await ask("textDocument/hover", at(text, "y)"))).contents.value).toBe("y: i64");

      // in a generic function there is an answer for each set of its types
      const generic = `fn two<T>(x: T) -> Vec<T> { vec![x] }\nfn main() { println!("{:?} {:?}", two(1), two("a")); }`, uri2 = "file:///tmp/lsp-test-2.ht";
      expect([...await edit(uri2, 1, generic)]).toEqual([[uri2, []]]);
      const hover = async (needle: string) => (await ask("textDocument/hover", at(generic, needle, uri2))).contents.value;
      expect([await hover("x]"), await hover("two(1)")]).toEqual(["x: i64\nx: str", "fn two(x: i64) -> Vec<i64>"]);

      const def = await ask("textDocument/definition", at(text, "add(2)"));
      expect(def.uri).toBe(uri);
      expect(def.range.start.line).toBe(0);

      const comp = await ask("textDocument/completion", at(text, "main()"));
      expect(comp.some((i: any) => i.label === "println!")).toBe(true);

      expect(await ask("shutdown", null)).toBeNull();
      await send("exit", null);
      expect(await proc.exited).toBe(0);
    } finally {
      try { proc.kill(); } catch { /* already exited */ }
    }
  }, 30000);
});
