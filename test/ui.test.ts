import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileSource } from "../src/cli.ts";
import { transpile } from "../src/transpiler.ts";
import { fuzzSignals } from "./fuzz_signals.ts";
import { checkSource, findBrowser, runSource } from "./helpers.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const ROOT = join(import.meta.dir, "..");

let nativeCounter = 0;
function runNative(source: string): string {
  const res = compileSource(source);
  if (!res.ok || !res.program || !res.checker) throw new Error("compile failed: " + JSON.stringify(res.diagnostics));
  const file = join(import.meta.dir, `_native_ui_${process.pid}_${nativeCounter++}.mjs`);
  writeFileSync(file, transpile(res.program, res.checker));
  try {
    const r = spawnSync(process.execPath, ["run", file], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`native failed: ${r.stderr}`);
    return r.stdout;
  } finally { try { rmSync(file, { force: true }); } catch { /* ignore */ } }
}

function buildAotRun(source: string, dir: string): string {
  const ht = join(dir, "prog.ht");
  const exe = join(dir, process.platform === "win32" ? "prog.exe" : "prog");
  writeFileSync(ht, source);
  const b = spawnSync(process.execPath, ["run", CLI, "build", ht, "--aot", "-o", exe], { encoding: "utf8", cwd: dir });
  if (b.status !== 0) throw new Error("aot build failed: " + b.stderr + b.stdout);
  const r = spawnSync(exe, [], { encoding: "utf8" });
  if (r.status !== 0) throw new Error("aot run failed: " + r.stderr);
  return r.stdout;
}

describe("UI rendering builtins (HTML in Hattele)", () => {
  const prog = `
    fn main() {
      let mut a: Map<str, str> = Map::new();
      a.insert("class", ui_classes(vec!["box", "", "shadow"]));
      a.insert("title", "a\\"b<c>");
      let box = ui_el("div", a, vec![
        ui_el("br", Map::new(), vec![]),
        ui_el("input", Map::new(), vec![]),
        ui_el("span", Map::new(), vec![ui_text("<hi> & 'bye'")]),
      ]);
      println!("{}", box);
      println!("{}", ui_fragment(vec!["x", ui_el("b", Map::new(), vec![ui_text("y")])]));
      println!("{}", ui_doc("T & <x>", box, "body { color: red; }</style><script>x</script>"));
    }`;
  const expectedBox = `<div class="box shadow" title="a&quot;b&lt;c&gt;"><br><input><span>&lt;hi&gt; &amp; &#39;bye&#39;</span></div>`;

  test("VM renders HTML with escaping, attributes and void elements", () => {
    const out = runSource(prog).stdout;
    expect(out).toContain(expectedBox);
    expect(out).toContain("x<b>y</b>");
    expect(out).toContain("<title>T &amp; &lt;x&gt;</title>");
    expect(out).toContain("<style>body { color: red; }<\\/style><script>x</script></style>");
    expect(out).toContain("<meta name=\"viewport\"");
  });

  test("native backend matches VM byte-for-byte", () => {
    expect(runNative(prog)).toBe(runSource(prog).stdout);
  });

  test("AOT (Rust) backend matches VM byte-for-byte", () => {
    const dir = mkdtempSync(join(tmpdir(), "hattele-ui-aot-"));
    try {
      expect(buildAotRun(prog, dir)).toBe(runSource(prog).stdout);
    } finally { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
  }, 60000);

  test("DOM builtins trap on non-browser backends with guidance", () => {
    expect(() => runSource(`fn main() { dom_mount("#app", "<p>hi</p>"); }`)).toThrow(/web\/browser target/);
    expect(() => runSource(`fn main() { println!("{}", dom_value("#x")); }`)).toThrow(/web\/browser target/);
    expect(() => runSource(`fn main() { let x = web_fetch("GET", "http://localhost/", ""); }`)).toThrow(/web\/browser target/);
  });

  test("invalid tag/attribute names are rejected", () => {
    expect(() => runSource(`fn main() { println!("{}", ui_el("bad tag", Map::new(), vec![])); }`)).toThrow(/invalid tag/);
    expect(() => runSource(`fn main() { let mut a: Map<str, str> = Map::new(); a.insert("bad name", "x"); println!("{}", ui_el("div", a, vec![])); }`)).toThrow(/invalid attribute/);
  });
});

describe("signals in native code", () => {
  test("random programs print what the model of fuzz_signals.ts says", () => {
    const dir = mkdtempSync(join(tmpdir(), "hattele-ui-signals-"));
    try {
      const { text, out } = fuzzSignals(77000, 25);
      expect(buildAotRun(text, dir).replace(/\r\n/g, "\n")).toBe(out);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 300000);
});

describe("math stdlib (integer math across backends)", () => {
  const prog = `
    fn main() {
      println!("{} {} {} {}", gcd(48, 18), lcm(21, 6), is_prime(97), is_prime(91));
      println!("{:?}", prime_factors(360));
      println!("{} {} {}", binom(10, 3), binom(52, 5), mod_pow(2, 10, 1000));
      println!("{} {}", mod_pow(3, 200, 50), gcd(0, 9));
    }`;
  const expected = "6 42 true false\n[2, 2, 2, 3, 3, 5]\n120 2598960 24\n1 9\n";

  test("VM computes exact results", () => {
    expect(runSource(prog).stdout).toBe(expected);
  });

  test("native backend matches VM", () => {
    expect(runNative(prog)).toBe(expected);
  });

  test("AOT backend matches VM", () => {
    const dir = mkdtempSync(join(tmpdir(), "hattele-math-aot-"));
    try {
      expect(buildAotRun(prog, dir)).toBe(expected);
    } finally { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
  }, 60000);
});

describe("--target web builds a browser app from Hattele UI code", () => {
  test("single-file and directory builds", () => {
    const dir = mkdtempSync(join(tmpdir(), "hattele-web-"));
    try {
      const src = join(dir, "app.ht");
      writeFileSync(src, readFileSync(join(ROOT, "examples", "ui_app.ht"), "utf8"));
      const single = join(dir, "app.html");
      const r1 = spawnSync(process.execPath, ["run", CLI, "build", src, "--target", "web", "-o", single], { encoding: "utf8", cwd: dir });
      expect(r1.status, r1.stderr).toBe(0);
      const html = readFileSync(single, "utf8");
      expect(html).toContain('<div id="app"></div>');
      expect(html).toContain('<script type="module">');
      expect(html).toContain("__dom_mount");
      expect(html).not.toContain('src="./app.mjs"');

      const outDir = join(dir, "dist");
      const r2 = spawnSync(process.execPath, ["run", CLI, "build", src, "--target", "web", "-o", outDir], { encoding: "utf8", cwd: dir });
      expect(r2.status, r2.stderr).toBe(0);
      expect(existsSync(join(outDir, "index.html"))).toBe(true);
      expect(existsSync(join(outDir, "app.mjs"))).toBe(true);
      expect(readFileSync(join(outDir, "index.html"), "utf8")).toContain('src="./app.mjs"');
    } finally { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
  });

  test("real browser: app mounts and click/input handlers update the DOM", () => {
    const browser = findBrowser();
    if (!browser) return; // no browser in this environment; build step above still covers output
    const dir = mkdtempSync(join(tmpdir(), "hattele-web-run-"));
    try {
      const src = join(dir, "app.ht");
      writeFileSync(src, readFileSync(join(ROOT, "examples", "ui_app.ht"), "utf8"));
      const htmlPath = join(dir, "app.html");
      const b = spawnSync(process.execPath, ["run", CLI, "build", src, "--target", "web", "-o", htmlPath], { encoding: "utf8", cwd: dir });
      expect(b.status, b.stderr).toBe(0);
      let html = readFileSync(htmlPath, "utf8");
      const inject = '<script type="module">setTimeout(()=>{document.querySelector("#inc").click();document.querySelector("#inc").click();const i=document.querySelector("#name");i.value="Hattele";document.querySelector("#hello").click();},300);</script>';
      const idx = html.lastIndexOf("</body>");
      html = html.slice(0, idx) + inject + html.slice(idx);
      writeFileSync(htmlPath, html);
      const profile = join(dir, "profile");
      const run = spawnSync(browser, [
        "--headless=new", "--disable-gpu", "--no-sandbox", `--user-data-dir=${profile}`,
        "--virtual-time-budget=5000", "--dump-dom", "file:///" + htmlPath.replace(/\\/g, "/"),
      ], { encoding: "utf8", timeout: 60000 });
      const dom = run.stdout;
      expect(dom).toContain("<h1>Hattele UI</h1>");
      expect(dom).toContain('data-count="2"');
      expect(dom).toContain('<span id="count" class="count" data-count="2">2</span>');
      expect(dom).toContain('<strong id="greeting">Hello, Hattele!</strong>');
    } finally { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
  }, 90000);
});
