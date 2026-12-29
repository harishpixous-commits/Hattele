import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const MODERN = "2026-07-28", P = "io.modelcontextprotocol/";
const meta = (version = MODERN) => ({ [P + "protocolVersion"]: version, [P + "clientCapabilities"]: {}, [P + "clientInfo"]: { name: "test", version: "1" } });
const spawnMcp = (args: string[], env: Record<string, string> = {}) =>
  Bun.spawn([process.execPath, "run", CLI, "mcp", ...args], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
const jsonOf = (reply: any) => JSON.parse(reply.result.content[0].text);

function lines(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader(), dec = new TextDecoder();
  let buf = "";
  return async () => {
    while (!buf.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) throw new Error("the server closed its output");
      buf += dec.decode(value, { stream: true });
    }
    const at = buf.indexOf("\n"), line = buf.slice(0, at);
    buf = buf.slice(at + 1);
    return line;
  };
}

describe("MCP over stdio", () => {
  let proc: ReturnType<typeof spawnMcp>, next: () => Promise<string>;
  let id = 0;
  const raw = (text: string) => { (proc.stdin as any).write(text + "\n"); (proc.stdin as any).flush(); };
  const ask = async (method: string, params?: any) => { raw(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params })); const r = JSON.parse(await next()); expect(r.id).toBe(id); return r; };
  beforeAll(() => { proc = spawnMcp([]); next = lines(proc.stdout as any); });
  afterAll(() => proc.kill());

  test("a legacy client: initialize, tools, resources, prompts", async () => {
    const init = await ask("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    expect(init.result.serverInfo.name).toBe("hattele");
    expect(init.result.protocolVersion).toBe("2024-11-05");
    expect((await ask("initialize", { protocolVersion: "1999-01-01", capabilities: {} })).result.protocolVersion).toBe("2025-11-25");
    raw(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })); // no answer: the next line belongs to the next request
    expect((await ask("ping")).result).toEqual({});
    const tools = (await ask("tools/list", {})).result.tools;
    for (const n of ["hattele_check", "hattele_run", "hattele_verify", "hattele_harness", "hattele_repl"]) expect(tools.map((t: any) => t.name)).toContain(n);
    for (const t of tools) { expect(t.inputSchema.type).toBe("object"); expect(typeof t.annotations.readOnlyHint).toBe("boolean"); }

    const source = `fn main() { println!("mcp {}", 6 * 7); }`;
    expect(jsonOf(await ask("tools/call", { name: "hattele_check", arguments: { source } })).ok).toBe(true);
    expect(jsonOf(await ask("tools/call", { name: "hattele_run", arguments: { source } })).stdout).toContain("mcp 42");
    expect((await ask("resources/read", { uri: "hattele://version" })).result.contents[0].text).toMatch(/^\d+\.\d+\.\d+/);
    expect((await ask("prompts/get", { name: "hattele-verified-fn", arguments: { signature: "fn f() -> i64" } })).result.messages[0].content.text).toContain("fn f() -> i64");
  }, 30000);

  test("a 2026-07-28 client needs no handshake", async () => {
    const found = await ask("server/discover", { _meta: meta() });
    expect(found.result.supportedVersions).toEqual([MODERN]);
    const list = await ask("tools/list", { _meta: meta() });
    expect(list.result.resultType).toBe("complete");
    expect(list.result.ttlMs).toBeGreaterThan(0);
    expect(list.result._meta[P + "serverInfo"].name).toBe("hattele");
    const run = await ask("tools/call", { name: "hattele_run", arguments: { source: `fn main() { println!("{}", 5); }` }, _meta: meta() });
    expect(jsonOf(run).stdout).toBe("5\n");
    const old = await ask("tools/list", { _meta: meta("1900-01-01") });
    expect(old.error.code).toBe(-32022);
    expect(old.error.data.supported).toEqual([MODERN]);
    expect((await ask("tools/list", { _meta: { [P + "protocolVersion"]: MODERN } })).error.code).toBe(-32602);
  }, 30000);

  test("errors carry the codes clients expect", async () => {
    expect((await ask("no/such/method", {})).error.code).toBe(-32601);
    expect((await ask("tools/call", { name: "no_such_tool", arguments: {} })).error.code).toBe(-32602);
    expect((await ask("tools/call", { name: "hattele_run", arguments: [] })).error.code).toBe(-32602);
    expect((await ask("resources/read", { uri: "hattele://nothing" })).error.code).toBe(-32002);
    raw("{not json"); expect(JSON.parse(await next()).error.code).toBe(-32700);
    raw("[]"); expect(JSON.parse(await next()).error.code).toBe(-32600);
    raw(JSON.stringify([{ jsonrpc: "2.0", id: "a", method: "ping" }, { jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", id: "b", method: "ping" }]));
    expect(JSON.parse(await next()).map((r: any) => r.id)).toEqual(["a", "b"]);
    // a tool that fails answers with a result the model can read
    const bad = await ask("tools/call", { name: "hattele_run", arguments: { source: "fn main() { let x: i64 = \"a\"; }" } });
    expect(bad.result.isError).toBe(true);
    const missing = await ask("tools/call", { name: "hattele_run", arguments: {} });
    expect(missing.result.isError).toBe(true);
  }, 30000);

  test("a program that never ends is stopped", async () => {
    const r = await ask("tools/call", { name: "hattele_run", arguments: { source: "fn main() { loop { } }", timeoutMs: 300 } });
    expect(r.result.isError).toBe(true);
    expect(r.result.content[0].text).toMatch(/time/i);
    expect((await ask("ping")).result).toEqual({});
  }, 30000);
});

describe("MCP over HTTP", () => {
  let proc: ReturnType<typeof spawnMcp>, url = "", origin = "";
  const post = (body: any, headers: Record<string, string> = {}) =>
    fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
  const call = async (name: string, args: any) => (await (await post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).json()) as any;
  beforeAll(async () => {
    proc = spawnMcp(["--http", "--port", "0"], { HATTELE_MCP_TOKEN: "" });
    url = /(http:\S+)/.exec(await lines(proc.stderr as any)())![1];
    origin = new URL(url).origin;
  }, 30000);
  afterAll(() => proc.kill());

  test("answers both eras", async () => {
    const init = await (await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } })).json() as any;
    expect(init.result.protocolVersion).toBe("2025-06-18");
    const note = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(note.status).toBe(202);
    const headers = { "mcp-protocol-version": MODERN, "mcp-method": "tools/list" };
    const body = { jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: meta() } };
    expect(((await (await post(body, headers)).json()) as any).result.tools.length).toBeGreaterThan(5);
    const wrong = await post(body, { ...headers, "mcp-method": "tools/call" });
    expect(wrong.status).toBe(400);
    expect(((await wrong.json()) as any).error.code).toBe(-32020);
  }, 30000);

  test("refuses what a web page or a broken client could send", async () => {
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    expect((await post(ping, { origin: "https://example.com" })).status).toBe(403);
    expect((await post(ping, { host: "example.com" })).status).toBe(403);
    expect((await post(ping, { origin })).status).toBe(200);
    expect((await fetch(url)).status).toBe(405);
    expect((await fetch(origin + "/other", { method: "POST" })).status).toBe(404);
    expect((await post(ping, { "content-type": "text/plain" })).status).toBe(415);
    const bad = await post("{");
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as any).error.code).toBe(-32700);
  }, 30000);

  test("programs sent over HTTP are sandboxed", async () => {
    const run = async (body: string) => (await call("hattele_run", { source: `fn main() { ${body} }` })).result.content[0].text as string;
    expect(await run(`println!("{}", 1 + 1);`)).toContain("2");
    for (const body of [`println!("{:?}", run_command("echo hi"));`, `println!("{:?}", read_file("package.json"));`, `println!("{:?}", write_file("x.txt", "x"));`, `println!("{:?}", http_get("${origin}/mcp"));`]) {
      expect(await run(body)).toMatch(/denied|disabled|not allowed/i);
    }
    expect((await call("hattele_check", { path: CLI })).result.content[0].text).toContain("not available over HTTP");
  }, 30000);

  test("a token guards the server, and is required beyond this machine", async () => {
    const open = spawnMcp(["--http", "--port", "0", "--host", "0.0.0.0"], { HATTELE_MCP_TOKEN: "" });
    expect(await open.exited).toBe(1);
    expect(await new Response(open.stderr as any).text()).toBe("hattele mcp: listening beyond this machine needs a token: set HATTELE_MCP_TOKEN\n");
    const locked = spawnMcp(["--http", "--port", "0"], { HATTELE_MCP_TOKEN: "s3cret" });
    try {
      const u = /(http:\S+)/.exec(await lines(locked.stderr as any)())![1];
      const ask = (headers: Record<string, string>) => fetch(u, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: `{"jsonrpc":"2.0","id":1,"method":"ping"}` });
      expect((await ask({})).status).toBe(401);
      expect((await ask({ authorization: "Bearer wrong" })).status).toBe(401);
      expect((await ask({ authorization: "Bearer s3cret" })).status).toBe(200);
    } finally { locked.kill(); }
  }, 30000);
});
