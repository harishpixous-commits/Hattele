import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compileSource } from "../src/cli.ts";
import { transpile } from "../src/transpiler.ts";
import { runSource } from "./helpers.ts";

function makeStaticDir(): { dir: string; secret: string } {
  const base = join(import.meta.dir, `_tmp_spa_${process.pid}`);
  const dir = join(base, "dist");
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, "index.html"), "<h1>SPA INDEX</h1>");
  writeFileSync(join(dir, "assets", "app.js"), "console.log('spa');");
  const secret = join(base, "secret.txt");
  writeFileSync(secret, "TOP SECRET");
  return { dir, secret };
}
function cleanupStatic(base: string) {
  try { rmSync(base, { recursive: true, force: true }); } catch { /* best effort */ }
}

describe("SPA helpers (VM values)", () => {
  test("static_response serves files, falls back to index.html, blocks traversal", () => {
    const { dir, secret } = makeStaticDir();
    const base = join(dir, "..");
    try {
      const src = `
        fn main() {
          let a = static_response(${JSON.stringify(dir)}, "/assets/app.js");
          println!("{} {}", a.status, a.body);
          let b = static_response(${JSON.stringify(dir)}, "/deep/client/route");
          println!("{} {}", b.status, b.body);
          let c = static_response(${JSON.stringify(dir)}, "/../secret.txt");
          println!("{} contains-secret={}", c.status, c.body == "TOP SECRET");
          let d = with_cors(respond(200, "x"));
          println!("{}", d.status);
        }`;
      const o = runSource(src).stdout;
      expect(o).toContain("200 console.log('spa');");
      expect(o).toContain("200 <h1>SPA INDEX</h1>");
      expect(o).toContain("contains-secret=false");
      expect(existsSync(secret)).toBe(true);
    } finally { cleanupStatic(base); }
  });
});

describe("frontend integration (native backend over real HTTP)", () => {
  test("SPA files + client-route fallback + JSON API + CORS preflight", async () => {
    const { dir } = makeStaticDir();
    const base = join(dir, "..");
    const port = 18900 + (process.pid % 900);
    const source = `
      fn main() {
        serve(${port}, |req| {
          if req.method == "OPTIONS" {
            with_cors(respond(204, ""))
          } else if req.path == "/api/health" {
            let mut m: Map<str, Json> = Map::new();
            m.insert("ok", Json::Bool(true));
            with_cors(json_response(Json::Obj(m)))
          } else {
            static_response(${JSON.stringify(dir)}, req.path)
          }
        });
      }`;
    const res = compileSource(source);
    if (!res.ok || !res.program || !res.checker) throw new Error("compile failed: " + JSON.stringify(res.diagnostics));
    const file = join(import.meta.dir, `_native_spa_${process.pid}.mjs`);
    writeFileSync(file, transpile(res.program, res.checker));
    const proc = Bun.spawn([process.execPath, "run", file], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    try {
      const deadline = Date.now() + 15000;
      let up = false;
      while (Date.now() < deadline) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/`);
          if (r.status === 200) { up = true; break; }
        } catch { /* not up yet */ }
        await Bun.sleep(100);
      }
      expect(up).toBe(true);

      const index = await fetch(`http://127.0.0.1:${port}/`);
      expect(await index.text()).toContain("SPA INDEX");

      const js = await fetch(`http://127.0.0.1:${port}/assets/app.js`);
      expect(js.headers.get("content-type")).toContain("javascript");
      expect(await js.text()).toContain("console.log");

      const deep = await fetch(`http://127.0.0.1:${port}/dashboard/settings`);
      expect(await deep.text()).toContain("SPA INDEX");

      const api = await fetch(`http://127.0.0.1:${port}/api/health`);
      expect(api.headers.get("access-control-allow-origin")).toBe("*");
      expect(JSON.parse(await api.text())).toEqual({ ok: true });

      const preflight = await fetch(`http://127.0.0.1:${port}/api/health`, { method: "OPTIONS" });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-methods")).toContain("POST");
    } finally {
      proc.kill();
      await proc.exited.catch(() => {});
      await Bun.sleep(100);
      cleanupStatic(base);
      if (existsSync(file)) { try { unlinkSync(file); } catch { /* best effort */ } }
    }
  }, 30000);
});
