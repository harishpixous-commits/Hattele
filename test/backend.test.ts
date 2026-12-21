import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compileSource } from "../src/cli.ts";
import { transpile } from "../src/transpiler.ts";
import { runSource } from "./helpers.ts";

describe("backend stdlib (files + JSON)", () => {
  test("read_file/write_file round-trip (VM)", () => {
    const path = join(import.meta.dir, `_tmp_backend_${process.pid}.txt`);
    try {
      const src = `
        fn main() {
          let w = write_file(${JSON.stringify(path)}, "payload-123");
          match w {
            Ok(_) => println!("wrote"),
            Err(e) => println!("err {}", e),
          }
          match read_file(${JSON.stringify(path)}) {
            Ok(c) => println!("read {}", c),
            Err(e) => println!("err {}", e),
          }
        }`;
      expect(runSource(src).stdout).toContain("wrote");
      expect(runSource(src).stdout).toContain("read payload-123");
      expect(readFileSync(path, "utf8")).toBe("payload-123");
    } finally { if (existsSync(path)) unlinkSync(path); }
  });

  test("json_parse / json_stringify round-trip (VM)", () => {
    const src = `
      fn describe(v: Json) -> str {
        match v {
          Json::Null => "null",
          Json::Bool(b) => if b { "true" } else { "false" },
          Json::Num(n) => str(n as i64),
          Json::Str(s) => s,
          Json::Arr(a) => "arr:" + str(a.len()),
          Json::Obj(m) => "obj:" + str(m.len()),
        }
      }
      fn main() {
        let v = json_parse("{\\"name\\":\\"hattele\\",\\"n\\":42,\\"ok\\":true,\\"tags\\":[\\"a\\",\\"b\\"]}").unwrap();
        println!("{}", json_stringify(v));
        println!("{}", describe(v));
        println!("{:?}", json_parse("not json"));
      }`;
    const o = runSource(src).stdout;
    expect(o).toContain('"name":"hattele"');
    expect(o).toContain("obj:4");
    expect(o).toContain("Err(");
  });

  test("serve() on VM gives a clear native-backend error", () => {
    expect(() => runSource(`fn main() { serve(3000, |req| "x"); }`)).toThrow(/native backend/);
  });
});

describe("backend HTTP server (native backend)", () => {
  test("serve() answers real HTTP requests", async () => {
    const port = 18700 + (process.pid % 900);
    const source = `
      fn main() {
        serve(${port}, |req| {
          if req.path == "/health" { "ok" }
          else if req.path == "/echo" { req.body }
          else { "hattele backend" }
        });
      }`;
    const res = compileSource(source);
    if (!res.ok || !res.program || !res.checker) throw new Error("compile failed: " + JSON.stringify(res.diagnostics));
    const js = transpile(res.program, res.checker);
    const file = join(import.meta.dir, `_native_serve_${process.pid}.mjs`);
    writeFileSync(file, js);
    const proc = Bun.spawn([process.execPath, "run", file], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    try {
      const deadline = Date.now() + 15000;
      let health = "";
      while (Date.now() < deadline) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/health`);
          health = await r.text();
          if (health === "ok") break;
        } catch { /* not up yet */ }
        await Bun.sleep(100);
      }
      expect(health).toBe("ok");
      const echoRes = await fetch(`http://127.0.0.1:${port}/echo`, { method: "POST", body: "hello-backend" });
      expect(await echoRes.text()).toBe("hello-backend");
      const rootRes = await fetch(`http://127.0.0.1:${port}/anything`);
      expect(await rootRes.text()).toBe("hattele backend");
    } finally {
      proc.kill();
      if (existsSync(file)) unlinkSync(file);
    }
  }, 30000);
});
