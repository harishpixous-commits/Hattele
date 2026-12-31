import { describe, expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { createServer as createHttpServer } from "node:http";
import { connect, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileSource } from "../src/cli.ts";
import { transpile } from "../src/transpiler.ts";
import { findBrowser, runSource } from "./helpers.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const ROOT = join(import.meta.dir, "..");
const EXAMPLE = join(ROOT, "examples", "ui_framework.ht");
const DATA = join(ROOT, "examples", "ui_data.json");

function findRustc(): string | null {
  const exe = process.platform === "win32" ? "rustc.exe" : "rustc";
  const candidates = [join(homedir(), ".cargo", "bin", exe)];
  try {
    const tcDir = join(homedir(), ".rustup", "toolchains");
    for (const tc of readdirSync(tcDir)) candidates.push(join(tcDir, tc, "bin", exe));
  } catch { /* no rustup */ }
  return candidates.find((c) => existsSync(c)) ?? null;
}

const FRAMEWORK_SSR_APP = `
fn id_attrs(id: str) -> Map<str, str> {
    let mut m: Map<str, str> = Map::new();
    m.insert("id", id);
    m
}
fn cls(c: str) -> Map<str, str> {
    let mut m: Map<str, str> = Map::new();
    m.insert("class", c);
    m
}
fn app() -> View {
    let count = state(0);
    let doubled = computed(|| count.get() * 2);
    let name = state("a");
    let ok = state(true);
    let qty = state(2);
    let tasks = state(vec![1, 2]);
    let facts = query_json("/ui_data.json");
    let v = el("main", cls("app"), vec![
        el("span", id_attrs("count"), vec![text(str(count.get()))]),
        el("span", id_attrs("doubled"), vec![text(str(doubled.get()))]),
        when(ok.get(), || el("p", Map::new(), vec![text("yes")])),
        el("ul", Map::new(), vec![each(tasks.get(), |t| el("li", Map::new(), vec![text(str(t))]))]),
        el("div", Map::new(), vec![each_keyed(tasks.get(), |t| str(t), |t| el("b", Map::new(), vec![text(str(t))]))]),
        field(name, id_attrs("nm")),
        number_field(qty, Map::new()),
        checkbox(ok, id_attrs("ok")),
        select_field(name, vec!["a", "b"], Map::new()),
        scoped("profile", ":self { color: red; } h2 { color: rgb(190, 24, 93); }", vec![el("h2", Map::new(), vec![text("Hi")])]),
        style("body { margin: 0; }"),
        link("/about", Map::new(), vec![text("About")]),
        el("i", id_attrs("facts"), vec![text(facts.state())]),
        router(vec![
            route("/", |p| text("home")),
            route("/users/:id", |p| text("user " + p.get("id").unwrap_or("?"))),
            route("*", |p| text("404")),
        ]),
    ]);
    count.update(|n| n + 1);
    println!("count_after={} doubled={}", count.get(), doubled.get());
    v
}
fn main() {
    navigate("/users/7?tab=settings");
    println!("path={}", route_path());
    println!("{}", render_to_string(|| app()));
    println!("---");
    hydrate("#app", || el("p", Map::new(), vec![text("hi")]));
    println!("{}", render_to_string(|| el("p", Map::new(), vec![text("hi")])));
}
`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const s = createNetServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      const port = typeof a === "object" && a ? a.port : 0;
      s.close(() => resolve(port));
    });
  });
}

async function waitForHttp(url: string, timeoutMs = 15000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch { /* not up yet */ }
    await sleep(100);
  }
  throw new Error("server did not start: " + url);
}

async function startProcess(args: string[], cwd: string, program = process.execPath): Promise<{ child: ChildProcess; logs: () => string }> {
  const child = spawn(program, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout?.on("data", (d) => { out += String(d); });
  child.stderr?.on("data", (d) => { out += String(d); });
  return { child, logs: () => out };
}

async function stopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  try { child.kill(); } catch { /* ignore */ }
  await sleep(250);
  if (child.exitCode === null && child.pid && process.platform === "win32") {
    try { spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { encoding: "utf8" }); } catch { /* ignore */ }
  }
}

/** Sends one request as it stands, and gives the head and the body of the answer. */
const ask = (port: number, line: string) => new Promise<{ status: number; head: string; body: string }>((done, failed) => {
  const socket = connect(port, "127.0.0.1"), parts: Buffer[] = [];
  socket.write(`${line} HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n`);
  socket.on("data", (d) => parts.push(d as Buffer)).on("error", failed).on("close", () => {
    const all = Buffer.concat(parts).toString("latin1"), at = all.indexOf("\r\n\r\n");
    done({ status: Number(all.split(" ")[1]), head: all.slice(0, at).toLowerCase(), body: all.slice(at + 4) });
  });
});
/** Puts files next to a server of pages, and asks it for them. `lost` is the status of a path that the app does not know. */
function filesFor(dir: string) {
  mkdirSync(join(dir, "sub"));
  const files = { "data.txt": "plain", "sub/x.png": "\x89PNG\xff\0", "\u0bae.csv": "a,b", "no-kind": "?", "x.constructor": "c", "secret.ht": "NOT FOR YOU", ".env": "NOT FOR YOU", "sub/.env": "NOT FOR YOU", "../outside.txt": "NOT FOR YOU" };
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text, "latin1");
}
async function askForFiles(port: number, lost: number, code: string) {
  const file = async (line: string, type: string, body: string, more = "") => {
    const r = await ask(port, line);
    expect({ line, status: r.status, body: r.body }).toEqual({ line, status: 200, body: line.startsWith("HEAD") ? "" : body });
    for (const h of [`content-type: ${type}`, `content-length: ${body.length}`, more]) expect(r.head).toContain(h);
  };
  await file("GET /data.txt", "text/plain; charset=utf-8", "plain");
  await file("GET /data.txt?x=/../y", "text/plain; charset=utf-8", "plain");
  await file("HEAD /data.txt", "text/plain; charset=utf-8", "plain");
  await file("GET /sub/%78.png", "image/png", "\x89PNG\xff\0");
  await file("GET /sub%5cx.png", "image/png", "\x89PNG\xff\0");
  await file("GET //data.txt", "text/plain; charset=utf-8", "plain");
  await file("GET /%E0%AE%AE.csv", "text/csv; charset=utf-8", "a,b");
  await file("GET http://some.where/data.txt", "text/plain; charset=utf-8", "plain");
  await file("GET /no-kind", "application/octet-stream", "?");
  await file("GET /x.constructor", "application/octet-stream", "c");
  await file("GET /app.mjs", "text/javascript; charset=utf-8", code, "cache-control: no-store");
  await file("HEAD /app.mjs", "text/javascript; charset=utf-8", code, "cache-control: no-store");
  expect((await ask(port, "GET /favicon.ico")).status).toBe(204);
  // No file, or none that is for a page to see: that is a path of the app.
  for (const path of ["/none.txt", "/data.txt/", "/sub", "/sub/", "/secret.ht", "/SECRET.HT", "/secret.ht.", "/secret.ht%20", "/secret.ht::$DATA", "/.env", "/sub/.env", "/sub/../.env",
    "/../outside.txt", "/%2e%2e/outside.txt", "/..%5coutside.txt", "/sub/../data.txt", "/server.mjs", "/SERVER.MJS", "/server.mjs.", "/index.html", "/a%00b", "/%ff", "/%"]) {
    const r = await ask(port, `GET ${path}`);
    expect({ path, status: r.status }).toEqual({ path, status: lost });
    expect(r.head).toContain("content-type: text/html; charset=utf-8");
    expect(r.body).toStartWith("<!doctype html>");
    expect(r.body).not.toContain("NOT FOR YOU");
  }
}

async function runHeadless(url: string, timeoutMs = 30000): Promise<string> {
  const browser = findBrowser();
  if (!browser) throw new Error("no browser found");
  const profile = mkdtempSync(join(tmpdir(), "hattele-fw-browser-"));
  try {
    const child = spawn(browser, [
      "--headless=new", "--disable-gpu", "--no-sandbox",
      "--user-data-dir=" + profile,
      "--virtual-time-budget=8000", "--dump-dom", url,
    ], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout?.on("data", (d) => { out += String(d); });
    const exit = new Promise<number | null>((resolve) => {
      child.on("exit", (code) => resolve(code));
      child.on("error", () => resolve(-1));
    });
    const timer = new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), timeoutMs));
    const winner = await Promise.race([exit, timer]);
    if (winner === "timeout") {
      try { child.kill(); } catch { /* ignore */ }
      if (child.pid && process.platform === "win32") {
        try { spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { encoding: "utf8" }); } catch { /* ignore */ }
      }
      throw new Error("headless browser timed out");
    }
    return out;
  } finally {
    try { rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

const DRIVER = `<script type="module">
setTimeout(async function () {
  const out = {};
  const $ = (s) => document.querySelector(s);
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  try {
    out.ssrHydrated = !!$('#inc');
    const inc = $('#inc');
    inc.click(); inc.click();
    await sleep(60);
    out.count2 = $('#count').textContent;
    out.doubled2 = $('#doubled').textContent;
    out.bodyCount = document.body.getAttribute('data-count');
    out.keyedBefore = Array.from(document.querySelectorAll('#task-list li')).map(x => x.getAttribute('data-id')).join(',');
    const first = document.querySelector('#task-list li[data-id="1"]');
    first.__marker = 'kept';
    $('#reverse-tasks').click();
    await sleep(60);
    out.keyedAfter = Array.from(document.querySelectorAll('#task-list li')).map(x => x.getAttribute('data-id')).join(',');
    out.keyedReused = document.querySelector('#task-list li[data-id="1"]').__marker === 'kept';
    $('#add-task').click();
    await sleep(60);
    out.afterAdd = document.querySelectorAll('#task-list li').length;
    $('#remove-task').click();
    await sleep(60);
    out.afterRemove = Array.from(document.querySelectorAll('#task-list li')).map(x => x.getAttribute('data-id')).join(',');
    const inp = $('#todo-input');
    inp.value = 'Write tests';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    $('#urgent').click();
    $('#priority').value = 'high';
    $('#priority').dispatchEvent(new Event('change', { bubbles: true }));
    const amount = $('#amount');
    amount.value = '3';
    amount.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(60);
    out.liveModel = $('#priority-model').textContent;
    $('#save').click();
    await sleep(100);
    out.saved = Array.from(document.querySelectorAll('#saved-list li')).map(x => x.textContent).join('|');
    out.draftCleared = $('#todo-input').value;
    await sleep(350);
    out.facts = Array.from(document.querySelectorAll('#facts-list li')).map(x => x.textContent).join('|');
    const profileH2 = document.querySelector('.ht-profile h2');
    out.scopedColor = profileH2 ? getComputedStyle(profileH2).color : 'none';
    out.scopedCssRewritten = Array.from(document.querySelectorAll('style[data-ht-style]')).some(s => s.textContent.includes('.ht-profile h2'));
    const aboutLink = Array.from(document.querySelectorAll('a')).find(a => a.getAttribute('href') === '/about');
    out.aboutHref = aboutLink ? aboutLink.getAttribute('href') : 'missing';
    if (aboutLink) aboutLink.click();
    await sleep(80);
    out.aboutText = document.querySelector('.app').textContent.includes('About this framework');
    out.aboutPath = location.pathname;
    const navUser = Array.from(document.querySelectorAll('a')).find(a => a.getAttribute('href') && a.getAttribute('href').indexOf('/users/7') === 0);
    if (navUser) navUser.click();
    await sleep(80);
    out.userId = $('#user-id') ? $('#user-id').textContent : 'missing';
    out.userTab = $('#user-tab') ? $('#user-tab').textContent : 'missing';
    out.userPath = location.pathname + location.search;
  } catch (e) { out.error = String(e && e.stack || e); }
  const pre = document.createElement('pre');
  pre.id = 'test-result';
  pre.textContent = JSON.stringify(out);
  document.body.appendChild(pre);
}, 700);
</script>`;

describe("reactive UI framework (signals, keyed lists, routing, forms, scoped CSS, async, SSR)", () => {
  test("checker types the framework builtins and the full example compiles", () => {
    const res = compileSource(readFileSync(EXAMPLE, "utf8"));
    expect(res.ok, JSON.stringify(res.diagnostics)).toBe(true);
    expect(res.diagnostics.filter((d) => d.level === "error")).toHaveLength(0);

    const good = compileSource(`
      fn main() {
        let count = signal(0);
        let doubled = computed(|| count.get() * 2);
        count.update(|n| n + 1);
        let name = state("a");
        let ok = state(true);
        let qty = state(1);
        batch(|| { name.set("b"); ok.set(false); qty.update(|n| n + 1); });
        let plain = untracked(|| doubled.peek());
        let view = el("div", Map::new(), vec![
          text(str(plain)),
          when(ok.get(), || text("yes")),
          each(vec![1, 2], |n| text(str(n))),
          each_keyed(vec![1, 2], |n| str(n), |n| text(str(n))),
          field(name, Map::new()),
          checkbox(ok, Map::new()),
          number_field(qty, Map::new()),
          select_field(name, vec!["a", "b"], Map::new()),
          style("p { color: red; }"),
          scoped("box", ":self { color: red; }", vec![text("hi")]),
          router(vec![route("/", |p| text("home"))]),
          link("/", Map::new(), vec![text("home")]),
          on(el("button", Map::new(), vec![text("go")]), "click", |e| { ev_prevent(e); navigate("/"); }),
        ]);
        let facts = query_json("/data.json");
        let raw = query_fetch("GET", "/raw", "");
        use_effect(|| { let _a = facts.state(); let _b = raw.state(); });
        println!("{} {}", route_path(), render_to_string(|| view));
      }
    `);
    expect(good.diagnostics.filter((d) => d.level === "error"), JSON.stringify(good.diagnostics)).toHaveLength(0);
  });

  test("VM renders the framework headlessly: views, forms, scoped CSS, routing, queries", () => {
    const r = runSource(FRAMEWORK_SSR_APP);
    expect(r.exitCode).toBe(0);
    const lines = r.stdout.trimEnd().split("\n");
    expect(lines[0]).toBe("path=/users/7?tab=settings");
    expect(lines[1]).toBe("count_after=1 doubled=2");
    const html = lines[2]!;
    expect(html).toContain('<span id="count">0</span>');
    expect(html).toContain('<span id="doubled">0</span>');
    expect(html).toContain("<p>yes</p>");
    expect(html).toContain("<ul><li>1</li><li>2</li></ul>");
    expect(html).toContain("<div><b>1</b><b>2</b></div>");
    expect(html).toContain('<input id="nm" type="text" value="a">');
    expect(html).toContain('<input type="number" value="2">');
    expect(html).toContain('<input id="ok" type="checkbox" checked="">');
    expect(html).toContain('<select><option value="a" selected="">a</option><option value="b">b</option></select>');
    expect(html).toContain('<style data-ht-style="15255ke">.ht-profile{ color: red; } .ht-profile h2{ color: rgb(190, 24, 93); }</style>');
    expect(html).toContain('<div class="ht-profile" data-ht-scope="profile"><h2>Hi</h2></div>');
    expect(html).toContain('<a href="/about">About</a>');
    expect(html).toContain('<i id="facts">loading</i>');
    expect(html).toContain("user 7</main>");
    expect(lines[3]).toBe("---");
    expect(lines[4]).toBe("<p>hi</p>");
  });

  test("VM signals, computed, effects, batch, untracked, stop and mount/hydrate work", () => {
    const r = runSource(`
      fn main() {
        let s = state(1);
        let log = state(0);
        let d = computed(|| s.get() * 10);
        let e = effect(|| { log.set(d.get()); });
        println!("{}", log.get());
        s.set(2);
        println!("{} {}", d.get(), log.get());
        e.stop();
        s.set(3);
        println!("{}", log.get());
        batch(|| { s.set(4); println!("b {}", log.get()); });
        println!("a {}", log.get());
        println!("u {}", untracked(|| d.get()));
        println!("{}", render_to_string(|| el("p", Map::new(), vec![text("hi")])));
      }
    `);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("10\n20 20\n20\nb 20\na 20\nu 40\n<p>hi</p>\n");
  });

  test("VM and JS-native runs of the UI example complete without traps", () => {
    const vm = spawnSync(process.execPath, ["run", CLI, "run", EXAMPLE], { encoding: "utf8", cwd: ROOT });
    expect(vm.status, vm.stderr + vm.stdout).toBe(0);
    const native = spawnSync(process.execPath, ["run", CLI, "run", "--native", EXAMPLE], { encoding: "utf8", cwd: ROOT });
    expect(native.status, native.stderr + native.stdout).toBe(0);
  });

  test("Rust AOT renders the same framework HTML as the VM", () => {
    if (!findRustc()) return;
    const dir = mkdtempSync(join(tmpdir(), "hattele-fw-aot-"));
    try {
      const src = join(dir, "app.ht");
      writeFileSync(src, FRAMEWORK_SSR_APP);
      const vm = spawnSync(process.execPath, ["run", CLI, "run", src], { encoding: "utf8", cwd: dir });
      expect(vm.status, vm.stderr + vm.stdout).toBe(0);
      const exe = join(dir, process.platform === "win32" ? "app.exe" : "app");
      const b = spawnSync(process.execPath, ["run", CLI, "build", src, "--aot", "-o", exe], { encoding: "utf8", cwd: dir });
      expect(b.status, b.stderr + b.stdout).toBe(0);
      const run = spawnSync(exe, [], { encoding: "utf8", cwd: dir });
      expect(run.status, run.stderr + run.stdout).toBe(0);
      expect(run.stdout).toBe(vm.stdout);
      expect(run.stdout).toContain('<div class="ht-profile" data-ht-scope="profile"><h2>Hi</h2></div>');
      expect(run.stdout).toContain("user 7</main>");
    } finally { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
  }, 300000);

  test("AOT SSR server serves rendered routes, app.mjs and static files without Bun", async () => {
    if (!findRustc()) return;
    const dir = mkdtempSync(join(tmpdir(), "hattele-fw-aot-ssr-"));
    const outDir = join(dir, "dist");
    let srv: ChildProcess | undefined;
    try {
      const src = join(dir, "ui_framework.ht");
      copyFileSync(EXAMPLE, src);
      const b = spawnSync(process.execPath, ["run", CLI, "build", src, "--target", "web", "--ssr", "--aot", "-o", outDir], { encoding: "utf8", cwd: dir });
      expect(b.status, b.stderr + b.stdout).toBe(0);
      const exe = join(outDir, process.platform === "win32" ? "server.exe" : "server");
      expect(existsSync(exe)).toBe(true);
      expect(existsSync(join(outDir, "app.mjs"))).toBe(true);
      expect(existsSync(join(outDir, "index.html"))).toBe(true);
      copyFileSync(DATA, join(outDir, "ui_data.json"));

      const port = await freePort();
      const child = spawn(exe, ["--port", String(port)], { cwd: outDir, stdio: ["ignore", "pipe", "pipe"] });
      srv = child;
      let logs = "";
      child.stdout?.on("data", (d) => { logs += String(d); });
      child.stderr?.on("data", (d) => { logs += String(d); });
      const base = `http://127.0.0.1:${port}`;
      await waitForHttp(base + "/");

      const home = await (await fetch(base + "/")).text();
      expect(home).toContain('<div id="app"><div class="app">');
      expect(home).toContain('<span id="count" class="count">0</span>');
      expect(home).toContain("Loading facts...");
      expect(home).toContain('src="/app.mjs"');

      const user = await (await fetch(base + "/users/42?tab=posts")).text();
      expect(user).toContain('id="user-id">42</strong>');
      expect(user).toContain('id="user-tab">posts</strong>');

      const dataRes = await fetch(base + "/ui_data.json");
      expect(dataRes.status).toBe(200);
      expect(await dataRes.text()).toContain("Hattele UI renders");

      const appJs = await fetch(base + "/app.mjs");
      expect(appJs.status).toBe(200);
      expect(await appJs.text()).toContain("__hydrate");
      expect((await fetch(base + "/favicon.ico")).status).toBe(204);
      expect(logs).toContain("hattele ssr server listening");
      filesFor(outDir);
      await askForFiles(port, 200, readFileSync(join(outDir, "app.mjs"), "latin1")); // this app has a route for the rest
      expect((await ask(port, `GET /${process.platform === "win32" ? "SERVER.EXE" : "server"}`)).body).toStartWith("<!doctype html>");
    } finally {
      if (srv) await stopProcess(srv);
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }, 300000);

  test("web build emits the reactive runtime the app uses into a single-file app", () => {
    const dir = mkdtempSync(join(tmpdir(), "hattele-fw-build-"));
    try {
      const out = join(dir, "ui_framework.html");
      const r = spawnSync(process.execPath, ["run", CLI, "build", EXAMPLE, "--target", "web", "-o", out], { encoding: "utf8", cwd: dir });
      expect(r.status, r.stderr + r.stdout).toBe(0);
      const html = readFileSync(out, "utf8");
      expect(html).toContain('<div id="app"></div>');
      for (const sym of ["__state", "__each_keyed", "__router", "__scoped", "__query_json", "__hydrate", "data-ht-style"]) {
        expect(html).toContain(sym);
      }
    } finally { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
  });

  test("SSR build serves rendered routes and hydrates/behaves in a real browser", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hattele-fw-ssr-"));
    const outDir = join(dir, "dist");
    let srv: ChildProcess | undefined;
    let proxy: ReturnType<typeof createHttpServer> | undefined;
    try {
      copyFileSync(EXAMPLE, join(dir, "ui_framework.ht"));
      const b = spawnSync(process.execPath, ["run", CLI, "build", join(dir, "ui_framework.ht"), "--target", "web", "--ssr", "-o", outDir], { encoding: "utf8", cwd: dir });
      expect(b.status, b.stderr + b.stdout).toBe(0);
      expect(existsSync(join(outDir, "app.mjs"))).toBe(true);
      expect(existsSync(join(outDir, "index.html"))).toBe(true);
      expect(existsSync(join(outDir, "server.mjs"))).toBe(true);
      copyFileSync(DATA, join(outDir, "ui_data.json"));

      const port = await freePort();
      const started = await startProcess([join(outDir, "server.mjs"), "--port", String(port)], outDir);
      srv = started.child;
      const base = `http://127.0.0.1:${port}`;
      await waitForHttp(base + "/");

      const home = await (await fetch(base + "/")).text();
      expect(home).toContain('<div id="app"><div class="app">');
      expect(home).toContain('<span id="count" class="count">0</span>');
      expect(home).toContain("Loading facts...");
      expect(home.match(/class="task"/g)?.length ?? 0).toBe(3);
      expect(home).toContain('src="/app.mjs"');

      const user = await (await fetch(base + "/users/42?tab=posts")).text();
      expect(user).toContain('id="user-id">42</strong>');
      expect(user).toContain('id="user-tab">posts</strong>');

      const dataRes = await fetch(base + "/ui_data.json");
      expect(dataRes.status).toBe(200);
      expect(await dataRes.text()).toContain("Hattele UI renders");

      const appJs = await fetch(base + "/app.mjs");
      expect(appJs.status).toBe(200);
      expect(await appJs.text()).toContain("__hydrate");

      if (findBrowser()) {
        const proxyServer = createHttpServer(async (req, res) => {
          try {
            const upstream = await fetch(base + (req.url ?? "/"));
            const ct = upstream.headers.get("content-type") ?? "";
            let body = await upstream.text();
            if (ct.includes("text/html")) {
              const idx = body.lastIndexOf("</body>");
              if (idx >= 0) body = body.slice(0, idx) + DRIVER + body.slice(idx);
            }
            res.writeHead(upstream.status, { "content-type": ct || "text/plain; charset=utf-8" });
            res.end(body);
          } catch (e: any) {
            res.writeHead(502, { "content-type": "text/plain" });
            res.end(String(e?.message ?? e));
          }
        });
        proxy = proxyServer;
        const pport = await new Promise<number>((resolve, reject) => {
          proxyServer.once("error", reject);
          proxyServer.listen(0, "127.0.0.1", () => {
            const a = proxyServer.address();
            resolve(typeof a === "object" && a ? a.port : 0);
          });
        });

        const dom = await runHeadless(`http://127.0.0.1:${pport}/`);
        const m = dom.match(/<pre id="test-result">([\s\S]*?)<\/pre>/);
        expect(m, "driver result missing; dom length " + dom.length).not.toBeNull();
        const result = JSON.parse(m![1]!);
        expect(result.error).toBeUndefined();
        expect(result.ssrHydrated).toBe(true);
        expect(result.count2).toBe("2");
        expect(result.doubled2).toBe("4");
        expect(result.bodyCount).toBe("2");
        expect(result.keyedBefore).toBe("1,2,3");
        expect(result.keyedAfter).toBe("3,2,1");
        expect(result.keyedReused).toBe(true);
        expect(result.afterAdd).toBe(4);
        expect(result.afterRemove).toBe("2,1,4");
        expect(result.liveModel).toBe("high");
        expect(result.saved).toBe("Write tests x3 [high] URGENT");
        expect(result.draftCleared).toBe("");
        expect(result.facts).toContain("Hattele UI renders on the server");
        expect(result.facts.split("|").length).toBe(3);
        expect(result.scopedColor).toBe("rgb(190, 24, 93)");
        expect(result.scopedCssRewritten).toBe(true);
        expect(result.aboutHref).toBe("/about");
        expect(result.aboutText).toBe(true);
        expect(result.aboutPath).toBe("/about");
        expect(result.userId).toBe("7");
        expect(result.userTab).toBe("settings");
        expect(result.userPath).toBe("/users/7?tab=settings");
      }
    } finally {
      if (proxy) await new Promise<void>((resolve) => proxy!.close(() => resolve()));
      if (srv) await stopProcess(srv);
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }, 90000);

  test("server.mjs runs on Bun and on Node: pages, files, errors and paths that nobody knows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hattele-fw-node-")), out = join(dir, "dist"), running: ChildProcess[] = [];
    try {
      writeFileSync(join(dir, "app.ht"), `
        fn item(i: int) -> str { let list = vec!["a", "b"]; list[i] }
        fn app() -> View {
            router(vec![
                route("/", |p| text("home")),
                route("/item/:n", |p| text(item(int(p.get("n").unwrap_or("0"))))),
                route("/moved", |p| { navigate("/item/1"); text("at " + route_path()) }),
                route("/\u0ba4\u0bae\u0bbf\u0bb4\u0bcd/:name", |p| text(p.get("name").unwrap_or("?"))),
            ])
        }
        fn main() { println!("starts"); hydrate("#app", app); }`);
      // The second build finds the folder there, by a way with "..".
      for (let i = 0; i < 2; i++) {
        const b = spawnSync(process.execPath, ["run", CLI, "build", join(dir, "app.ht"), "--target", "web", "--ssr", "-o", join("..", "dist")], { encoding: "utf8", cwd: mkdirSync(join(dir, "sub"), { recursive: true }) ?? join(dir, "sub") });
        expect(b.status, b.stderr + b.stdout).toBe(0);
      }
      filesFor(out);
      const code = readFileSync(join(out, "app.mjs"), "latin1");
      for (const program of [process.execPath, "node"]) {
        const port = await freePort();
        const { child, logs } = await startProcess([join(out, "server.mjs"), "--port", String(port)], out, program);
        running.push(child);
        await waitForHttp(`http://127.0.0.1:${port}/`);
        await askForFiles(port, 404, code);
        const page = async (path: string) => { const r = await ask(port, `GET ${path}`); return [r.status, /<div id="app">(.*?)<\/div>\n/.exec(r.body)?.[1]]; };
        expect(await page("/")).toEqual([200, "home"]);
        expect(await page("/item/1?x=2")).toEqual([200, "b"]);
        expect(await page("/item/9")).toEqual([500, ""]); // the browser draws the page itself then
        expect(await page("/moved")).toEqual([200, "at /item/1"]);
        expect(await page("/")).toEqual([200, "home"]);
        expect(await page("/none?a=<b>")).toEqual([404, '<div class="ht-not-found">404: /none?a=&lt;b&gt;</div>']);
        expect(await page("/%E0%AE%A4%E0%AE%AE%E0%AE%BF%E0%AE%B4%E0%AF%8D/%E0%AE%85")).toEqual([200, "\xe0\xae\x85"]);
        expect(logs()).toContain("starts\nhattele ssr server listening on http://127.0.0.1:" + port);
        expect(logs()).toContain("error in the page:");
        // The port is taken, and one that is none.
        for (const p of [String(port), "70000", "abc"]) {
          const r = spawnSync(program, [join(out, "server.mjs"), "--port", p], { encoding: "utf8", timeout: 20000 });
          expect({ p, status: r.status, said: r.stderr.startsWith(`hattele ssr server: cannot bind 127.0.0.1:${p}: `) }).toEqual({ p, status: 1, said: true });
        }
      }
    } finally {
      for (const child of running) await stopProcess(child);
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }, 90000);

  test("hattele dev serves SSR routes, static data and reload events on file change", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hattele-fw-dev-"));
    let srv: ChildProcess | undefined;
    try {
      const src = join(dir, "ui_framework.ht");
      copyFileSync(EXAMPLE, src);
      copyFileSync(DATA, join(dir, "ui_data.json"));
      const port = await freePort();
      const started = await startProcess(["run", CLI, "dev", src, "--port", String(port)], dir);
      srv = started.child;
      const base = `http://127.0.0.1:${port}`;
      await waitForHttp(base + "/");

      const home = await (await fetch(base + "/")).text();
      expect(home).toContain('<span id="count" class="count">0</span>');
      expect(home).toContain("Loading facts...");
      expect(home).toContain("/__hattele/reload");
      expect(home).toContain("/__hattele/app.mjs");

      const user = await (await fetch(base + "/users/42?tab=posts")).text();
      expect(user).toContain('id="user-id">42</strong>');
      expect(user).toContain('id="user-tab">posts</strong>');

      expect((await fetch(base + "/ui_data.json")).status).toBe(200);
      expect((await fetch(base + "/__hattele/app.mjs")).status).toBe(200);

      const ctrl = new AbortController();
      const sse = await fetch(base + "/__hattele/reload", { signal: ctrl.signal });
      expect(sse.status).toBe(200);
      expect(sse.headers.get("content-type") ?? "").toContain("text/event-stream");
      let told = "";
      const reading = (async () => { const decoder = new TextDecoder(); for await (const part of sse.body as any) told += decoder.decode(part, { stream: true }); })().catch(() => { /* closed below */ });
      const news = async (text: string) => { const end = Date.now() + 12000; while (!told.includes(text) && Date.now() < end) await sleep(20); expect(told).toContain(text); };
      await news("connected");
      const good = readFileSync(src, "utf8"), shows = async () => (await (await fetch(base + "/")).text()).match(/<h2>.*?<\/h2>/)?.[0];
      const title = await shows();
      expect(title).toBe("<h2>Signals + computed</h2>");

      writeFileSync(src, good + "\n// trigger live reload\n");
      await news('event: reload\ndata: "2"');
      // What does not compile is told, and the page stays. Then an editor puts a new file in place of the old one, with a module.
      writeFileSync(src, good.replace("fn main()", "fn main("));
      await news("event: compile-error");
      expect(await shows()).toBe(title!);
      writeFileSync(join(dir, "parts.ht"), 'fn name() -> str { "One" }\n');
      writeFileSync(src + ".new", good.replace('text("Signals + computed")', "text(parts::name())") + "\nmod parts;\n");
      renameSync(src + ".new", src);
      await news('event: reload\ndata: "3"');
      expect(await shows()).toBe("<h2>One</h2>");
      writeFileSync(join(dir, "parts.ht"), 'fn name() -> str { "Two" }\n');
      await news('event: reload\ndata: "4"');
      expect(await shows()).toBe("<h2>Two</h2>");
      ctrl.abort();
      await reading;
      expect(started.logs()).toContain("hattele dev: http://127.0.0.1:" + port);
    } finally {
      if (srv) await stopProcess(srv);
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }, 60000);
});
