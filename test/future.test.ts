import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileSource } from "../src/cli.ts";
import { checkSource, runSource } from "./helpers.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
function spawnCli(args: string[], cwd?: string) {
  return spawnSync(process.execPath, ["run", CLI, ...args], { encoding: "utf8", cwd: cwd ?? join(import.meta.dir, "..") });
}
function tmpDir(): string {
  const dir = join(tmpdir(), `hattele-future-${process.pid}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe("effect system", () => {
  test("declared effects satisfied by direct builtin use", () => {
    const res = checkSource(`
      #[effects("fs")]
      fn load() -> str { read_file("x.txt").unwrap() }
      fn main() { println!("{}", load()); }`);
    expect(res.diagnostics.some((d) => d.code === "missing-effect")).toBe(false);
  });
  test("undeclared net effect is an error", () => {
    const res = checkSource(`
      #[effects("fs")]
      fn load() -> str { http_get("http://127.0.0.1:1/").unwrap() }
      fn main() { println!("{}", load()); }`);
    expect(res.ok).toBe(false);
    expect(res.diagnostics.some((d) => d.code === "missing-effect" && d.msg.includes("net"))).toBe(true);
  });
  test("effects propagate transitively through calls", () => {
    const res = checkSource(`
      fn inner() -> str { run_command("echo hi").unwrap() }
      #[effects("exec")]
      fn outer() -> str { inner() }
      fn main() { println!("{}", outer()); }`);
    expect(res.diagnostics.some((d) => d.code === "missing-effect")).toBe(false);
    const bad = checkSource(`
      fn inner() -> str { run_command("echo hi").unwrap() }
      #[effects("fs")]
      fn outer() -> str { inner() }
      fn main() { println!("{}", outer()); }`);
    expect(bad.diagnostics.some((d) => d.code === "missing-effect" && d.msg.includes("exec"))).toBe(true);
  });
  test("#[unconfined] allows any effects", () => {
    const res = checkSource(`
      #[unconfined]
      fn go() -> str { run_command("echo hi").unwrap() }
      fn main() { println!("{}", go()); }`);
    expect(res.diagnostics.some((d) => d.code === "missing-effect")).toBe(false);
  });
});

describe("hattele schema", () => {
  test("emits machine-readable JSON with commands and builtins", () => {
    const r = spawnCli(["schema"]);
    expect(r.status).toBe(0);
    const schema = JSON.parse(r.stdout);
    expect(schema.name).toBe("hattele");
    expect(schema.commands.some((c: any) => c.name === "serve")).toBe(true);
    expect(schema.builtins).toContain("pq_sign");
    expect(schema.effects).toEqual(["fs", "net", "exec"]);
    expect(schema.diagnosticCodes).toContain("missing-effect");
  });
});

describe("hattele fix", () => {
  test("renames unused vars and inserts missing effects, rechecks clean", () => {
    const dir = tmpDir();
    const file = join(dir, "fixme.ht");
    writeFileSync(file, `
#[effects("fs")]
fn load() -> str { http_get("http://127.0.0.1:1/").unwrap() }
fn main() {
    let unused_thing: i64 = 5;
    let used_thing: i64 = 6;
    println!("{} {}", load(), used_thing);
}
`);
    try {
      const r = spawnCli(["fix", file], dir);
      expect(r.status).toBe(0);
      const after = readFileSync(file, "utf8");
      expect(after).toContain("_unused_thing");
      expect(after).toContain('"net"');
      const recheck = checkSource(after);
      expect(recheck.diagnostics.some((d) => d.code === "missing-effect" || d.code === "unused-variable")).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60000);

  test("corrects each file where it is wrong, and never makes a program worse", () => {
    const dir = tmpDir(), file = join(dir, "main.ht"), module = join(dir, "part.ht"), text = (f: string) => readFileSync(f, "utf8").split("\n");
    writeFileSync(file, 'mod part;\nstruct P { a: i64, b: i64 }\nfn main() { let P { a, b } = P { a: 1, b: 2 }; let (x, _) = (3, 4); part::f("x"); println!("{}", a); }');
    writeFileSync(module, '\n#[effects("net")] fn g(url: str) -> str { http_get(url).unwrap_or("") }\n\n#[effects("net")] pub fn f(p: str) { let y = 1; write_file(p, g(p)); }');
    try {
      expect(spawnCli(["fix", file], dir).status).toBe(0);
      expect(text(file)[2]).toBe('fn main() { let P { a, b: _b } = P { a: 1, b: 2 }; let (_x, _) = (3, 4); part::f("x"); println!("{}", a); }');
      expect(text(module)).toEqual(["", '#[effects("net")] fn g(url: str) -> str { http_get(url).unwrap_or("") }', "", '#[effects("net", "fs")] pub fn f(p: str) { let _y = 1; write_file(p, g(p)); }']);
      // the new name is a function here
      const before = "fn _n() -> i64 { 1 }\nfn main() { let n = 2; println!(\"{}\", _n()); }";
      writeFileSync(file, before);
      const r = spawnCli(["fix", file], dir);
      expect(`${r.status} ${readFileSync(file, "utf8")}`).toBe(`1 ${before}`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60000);
});

describe("browser target + bench json", () => {
  test("--target browser emits a library module that asks for nothing from Node", () => {
    const dir = tmpDir();
    const file = join(dir, "lib.ht");
    const out = join(dir, "lib.mjs");
    writeFileSync(file, `
      fn fib(n: i64) -> i64 { if n < 2 { n } else { fib(n - 1) + fib(n - 2) } }
      fn main() { println!("{}", fib(10)); }
    `);
    try {
      const r = spawnCli(["build", file, "--target", "browser", "-o", out], dir);
      expect(r.status).toBe(0);
      const js = readFileSync(out, "utf8");
      expect(js).toContain("export {");
      expect(js).not.toContain("node:");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60000);

  test("bench --json returns machine-readable metrics", () => {
    const r = spawnCli(["bench", "--json"]);
    expect(r.status).toBe(0);
    const j = JSON.parse(r.stdout);
    expect(j.ok).toBe(true);
    expect(typeof j.warmCompileMs.hello).toBe("number");
    expect(j.warmCompileMs.hello).toBeLessThan(50);
    expect(j.runtime.vmOutput).toBe("47999055");
    expect(j.runtime.nativeOutput).toBe("47999055");
  }, 120000);
});

describe("sandbox preset equivalence", () => {
  test("--sandbox via runSource opts blocks exec+write+net", () => {
    expect(runSource(`fn main() { println!("{} {} {}", run_command("echo hi").is_err(), write_file("x.txt", "y").is_err(), http_get("http://127.0.0.1:1/") == Err("capability denied: network access blocked")); }`, { sandbox: true }).stdout).toBe("true true true\n");
    expect(runSource(`fn main() { println!("{}", sha256_hex("abc").len()); }`, { sandbox: true }).stdout).toContain("64");
  });
});
