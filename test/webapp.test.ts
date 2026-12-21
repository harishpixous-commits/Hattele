import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compileSource } from "../src/cli.ts";
import { transpile } from "../src/transpiler.ts";
import { runSource } from "./helpers.ts";

describe("response helpers (VM)", () => {
  test("respond/html_response/json_response/file_response carry status+type", () => {
    const staticPath = join(import.meta.dir, `_tmp_page_${process.pid}.html`);
    writeFileSync(staticPath, "<p>static</p>");
    try {
      const src = `
        fn main() {
          let a = respond(201, "made");
          println!("{} {} {}", a.status, a.body, a.contentType);
          let b = html_response("<b>x</b>");
          println!("{} {}", b.status, b.contentType);
          let c = json_response(Json::Str("hi"));
          println!("{} {} {}", c.status, c.body, c.contentType);
          let d = file_response(${JSON.stringify(staticPath)});
          println!("{} {} {}", d.status, d.body, d.contentType);
          let e = file_response(${JSON.stringify(staticPath + ".missing")});
          println!("missing={}", e.status);
        }`;
      const o = runSource(src).stdout;
      expect(o).toContain("201 made text/plain; charset=utf-8");
      expect(o).toContain("200 text/html; charset=utf-8");
      expect(o).toContain('200 "hi" application/json');
      expect(o).toContain("200 <p>static</p> text/html; charset=utf-8");
      expect(o).toContain("missing=404");
    } finally { if (existsSync(staticPath)) unlinkSync(staticPath); }
  });

  test("db_open on VM traps with native-backend guidance", () => {
    expect(() => runSource(`fn main() { let db = db_open(":memory:"); println!("{:?}", db); }`)).toThrow(/native backend/);
  });

  test("examples/webapp.ht type-checks", () => {
    const src = readFileSync(join(import.meta.dir, "..", "examples", "webapp.ht"), "utf8");
    const res = compileSource(src);
    expect(res.ok).toBe(true);
  });
});

describe("web app + synchronous SQLite (native backend)", () => {
  test("HTML page, JSON API and DB round-trip over real HTTP", async () => {
    const port = 18800 + (process.pid % 900);
    const dbPath = join(import.meta.dir, `_tmp_webapp_${process.pid}.db`);
    const source = `
      fn main() {
        let db = db_open(${JSON.stringify(dbPath)});
        db_exec(db, "PRAGMA journal_mode=WAL").unwrap();
        db_exec(db, "CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, body TEXT)").unwrap();
        serve(${port}, |req| {
          if req.path == "/" {
            html_response("<h1>Hattele Notes</h1>")
          } else if req.path == "/api/notes" {
            match db_query(db, "SELECT body FROM notes ORDER BY id") {
              Ok(rows) => json_response(Json::Arr(rows.iter().map(|r| r["body"]).collect::<Vec<Json>>())),
              Err(e) => respond(500, e),
            }
          } else if req.path == "/notes" {
            match db_run(db, "INSERT INTO notes(body) VALUES (?)", vec![Json::Str(req.body)]) {
              Ok(_) => respond(201, "created"),
              Err(e) => respond(500, e),
            }
          } else {
            respond(404, "not found")
          }
        });
      }`;
    const res = compileSource(source);
    if (!res.ok || !res.program || !res.checker) throw new Error("compile failed: " + JSON.stringify(res.diagnostics));
    const file = join(import.meta.dir, `_native_webapp_${process.pid}.mjs`);
    writeFileSync(file, transpile(res.program, res.checker));
    const proc = Bun.spawn([process.execPath, "run", file], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const cleanup = async () => {
      proc.kill();
      await proc.exited.catch(() => {});
      await Bun.sleep(150);
      for (const suffix of ["", "-wal", "-shm", "-journal"]) {
        const p = dbPath + suffix;
        for (let attempt = 0; attempt < 10 && existsSync(p); attempt++) {
          try { unlinkSync(p); } catch { await Bun.sleep(100); }
        }
      }
      if (existsSync(file)) { try { unlinkSync(file); } catch { /* best effort */ } }
    };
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

      const home = await fetch(`http://127.0.0.1:${port}/`);
      expect(home.headers.get("content-type")).toContain("text/html");
      expect(await home.text()).toContain("<h1>Hattele Notes</h1>");

      const post = await fetch(`http://127.0.0.1:${port}/notes`, { method: "POST", body: "first-note" });
      expect(post.status).toBe(201);
      const post2 = await fetch(`http://127.0.0.1:${port}/notes`, { method: "POST", body: "second" });
      expect(post2.status).toBe(201);

      const api = await fetch(`http://127.0.0.1:${port}/api/notes`);
      expect(api.headers.get("content-type")).toContain("application/json");
      const rows = JSON.parse(await api.text());
      expect(rows).toEqual(["first-note", "second"]);

      const missing = await fetch(`http://127.0.0.1:${port}/nope`);
      expect(missing.status).toBe(404);
    } finally {
      await cleanup();
    }
  }, 30000);
});
