import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");

describe("MCP server (hattele mcp)", () => {
  test("initialize, tools/list, tools/call check+run", async () => {
    const proc = Bun.spawn([process.execPath, "run", CLI, "mcp"], {
      stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    const enc = new TextEncoder();
    const reader = proc.stdout.getReader();
    const dec = new TextDecoder();
    let buf = "";
    const send = async (obj: any) => {
      proc.stdin.write(enc.encode(JSON.stringify(obj) + "\n"));
      await proc.stdin.flush();
    };
    const next = async () => {
      while (!buf.includes("\n")) {
        const { value, done } = await reader.read();
        if (done) throw new Error("mcp server closed stdout");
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
      expect(init.result.serverInfo.name).toBe("hattele");
      expect(init.result.protocolVersion).toBe("2024-11-05");

      await send({ jsonrpc: "2.0", method: "notifications/initialized" });
      await send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      const list = await next();
      const names = list.result.tools.map((t: any) => t.name);
      expect(names).toContain("hattele_check");
      expect(names).toContain("hattele_run");
      expect(names).toContain("hattele_verify");

      const source = `fn main() { println!("mcp {}", 6 * 7); }`;
      await send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "hattele_check", arguments: { source } } });
      const check = await next();
      const checkJson = JSON.parse(check.result.content[0].text);
      expect(checkJson.ok).toBe(true);

      await send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "hattele_run", arguments: { source } } });
      const run = await next();
      const runJson = JSON.parse(run.result.content[0].text);
      expect(runJson.stdout).toContain("mcp 42");

      await send({ jsonrpc: "2.0", id: 5, method: "no/such/method", params: {} });
      const err = await next();
      expect(err.error.code).toBe(-32601);
    } finally {
      proc.kill();
    }
  }, 30000);
});
