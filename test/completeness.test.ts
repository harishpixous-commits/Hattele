import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { compileSource } from "../src/cli.ts";
import { transpile } from "../src/transpiler.ts";
import { runSource } from "./helpers.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const ROOT = join(import.meta.dir, "..");
function spawnCli(args: string[], cwd?: string) {
  return spawnSync(process.execPath, ["run", CLI, ...args], { encoding: "utf8", cwd: cwd ?? ROOT });
}
function tmpDir(): string {
  const dir = join(tmpdir(), `hattele-completeness-${process.pid}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}
let counter = 0;
function runNativeFull(source: string, input = "", args: string[] = []): { stdout: string; stderr: string } {
  const res = compileSource(source);
  if (!res.ok || !res.program || !res.checker) throw new Error("compile failed: " + JSON.stringify(res.diagnostics));
  const file = join(import.meta.dir, `_completeness_tmp_${process.pid}_${counter++}.mjs`);
  writeFileSync(file, transpile(res.program, res.checker));
  try {
    const r = spawnSync(process.execPath, ["run", file, ...args], { encoding: "utf8", input, cwd: ROOT });
    if (r.status !== 0) throw new Error(`native failed: ${r.stderr}`);
    return { stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  } finally { unlinkSync(file); }
}
function findRustc(): string | null {
  const exe = process.platform === "win32" ? "rustc.exe" : "rustc";
  const candidates = [join(homedir(), ".cargo", "bin", exe)];
  try {
    const tcDir = join(homedir(), ".rustup", "toolchains");
    for (const tc of readdirSync(tcDir)) candidates.push(join(tcDir, tc, "bin", exe));
  } catch { /* no rustup */ }
  return candidates.find((c) => existsSync(c)) ?? null;
}

describe("completeness stdlib parity (VM == native)", () => {
  test("examples/completeness.ht produces identical stdout on both backends", () => {
    const src = readFileSync(join(ROOT, "examples", "completeness.ht"), "utf8");
    const evidence = join(ROOT, "completeness_evidence.txt");
    try {
      const vm = runSource(src);
      const nat = runNativeFull(src);
      expect(nat.stdout).toBe(vm.stdout);
      expect(vm.stdout).toContain("union=3 inter=1 diff=1");
      expect(vm.stdout).toContain("a%20b%26c%3Dd");
      expect(vm.stdout).toContain("1,234.50");
      expect(vm.stdout).toContain("2024-02-29T12:30:45Z");
      expect(vm.stdout).toContain("jwt ok=true wrong=false");
      expect(vm.stdout).toContain("after append len=3");
      // structured logging: info visible on stderr, debug hidden by default
      expect(vm.stderr).toContain('"level":"info"');
      expect(vm.stderr).not.toContain("hidden unless");
      expect(nat.stderr).toContain('"level":"info"');
    } finally {
      if (existsSync(evidence)) unlinkSync(evidence);
    }
  }, 120000);

  test("jwt_sign matches an independently computed HS256 token", () => {
    const header = Buffer.from('{"alg":"HS256","typ":"JWT"}').toString("base64url");
    const body = Buffer.from('{"sub":"42"}').toString("base64url");
    const data = `${header}.${body}`;
    const expected = `${data}.${createHmac("sha256", "s3cr3t").update(data).digest("base64url")}`;
    const src = `fn main() { println!("{}", jwt_sign("s3cr3t", "{\\"sub\\":\\"42\\"}")); }`;
    expect(runSource(src).stdout.trim()).toBe(expected);
    expect(runNativeFull(src).stdout.trim()).toBe(expected);
  });

  test("date/money edge cases agree across backends", () => {
    const src = `
      fn main() {
        println!("{}", date_parse_ms("1970-01-01").unwrap());
        println!("{}", date_format_ms(-1));
        println!("{}", date_format_ms(date_parse_ms("1999-12-31T23:59:59+01:00").unwrap()));
        println!("{}", money_format(100000000));
        println!("{}", money_parse("12.345").is_err());
        println!("{}", money_parse("-0.05").unwrap());
        println!("{}", csv_parse("\\"unterminated").is_err());
        println!("{}", len(csv_parse("").unwrap()));
      }`;
    const vm = runSource(src).stdout;
    expect(vm).toBe("0\n1969-12-31T23:59:59.999Z\n1999-12-31T22:59:59Z\n1,000,000.00\ntrue\n-5\ntrue\n0\n");
    expect(runNativeFull(src).stdout).toBe(vm);
  });

  test("CLI arg helpers: flags, =values, positionals", () => {
    const src = `
      fn main() {
        let a = args();
        println!("{}", has_flag(a, "--verbose"));
        println!("{}", flag_value(a, "--name", "anon"));
        println!("{}", flag_value(a, "--tag", "none"));
        println!("{}", len(positionals(a)));
        println!("{}", positionals(a)[0]);
      }`;
    const argv = ["--name", "bob", "pos1", "--verbose", "x", "--tag=zz"];
    const vm = runSource(src, { args: argv }).stdout;
    expect(vm).toBe("true\nbob\nzz\n1\npos1\n");
    expect(runNativeFull(src, "", argv).stdout).toBe(vm);
  });

  test("HATTELE_LOG_LEVEL=debug unhides debug logs (env set from program)", () => {
    const src = `
      fn main() {
        set_env("HATTELE_LOG_LEVEL", "debug");
        log_debug("dbg-visible");
        println!("done");
      }`;
    const vm = runSource(src);
    delete process.env.HATTELE_LOG_LEVEL; // the VM runs in this process
    expect(vm.stderr).toContain("dbg-visible");
    expect(vm.stderr).toContain('"level":"debug"');
    expect(runNativeFull(src).stderr).toContain("dbg-visible");
  });

  test("effects: read_bytes/write_bytes/append_file are fs effects", () => {
    const ok = compileSource(`
      #[effects("fs")]
      fn go() -> i64 { read_bytes("x.bin").unwrap().len() }
      fn main() { println!("{}", go()); }`);
    expect(ok.diagnostics.some((d) => d.code === "missing-effect")).toBe(false);
    const bad = compileSource(`
      #[effects("net")]
      fn go() { append_file("x.txt", "hi").unwrap(); }
      fn main() { go(); }`);
    expect(bad.diagnostics.some((d) => d.code === "missing-effect" && d.msg.includes("fs"))).toBe(true);
  });
});

describe("completeness toolchain commands", () => {
  test("clean removes only build caches", () => {
    const dir = tmpDir();
    try {
      mkdirSync(join(dir, ".hattele-build"), { recursive: true });
      writeFileSync(join(dir, ".hattele-build", "x.rs"), "x");
      mkdirSync(join(dir, ".hattele-native"), { recursive: true });
      writeFileSync(join(dir, "keep.txt"), "keep");
      const r = spawnCli(["clean"], dir);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("removed .hattele-build/");
      expect(existsSync(join(dir, ".hattele-build"))).toBe(false);
      expect(existsSync(join(dir, ".hattele-native"))).toBe(false);
      expect(existsSync(join(dir, "keep.txt"))).toBe(true);
      const again = spawnCli(["clean"], dir);
      expect(again.stdout).toContain("nothing to clean");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60000);

  test("completions for bash/zsh/powershell/fish + -o file + bad shell", () => {
    const bash = spawnCli(["completions", "bash"]);
    expect(bash.status).toBe(0);
    expect(bash.stdout).toContain("_hattele");
    expect(bash.stdout).toContain("harness");
    const fish = spawnCli(["completions", "fish"]);
    expect(fish.stdout).toContain("complete -c hattele");
    const ps = spawnCli(["completions", "powershell"]);
    expect(ps.stdout).toContain("Register-ArgumentCompleter");
    const bad = spawnCli(["completions", "tcsh"]);
    expect(bad.status).toBe(2);
    const dir = tmpDir();
    try {
      const out = join(dir, "hattele.bash");
      const r = spawnCli(["completions", "bash", "-o", out], dir);
      expect(r.status).toBe(0);
      expect(readFileSync(out, "utf8")).toContain("_hattele");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 120000);

  test("profile --json reports per-function steps (fib hottest)", () => {
    const r = spawnCli(["profile", join(ROOT, "examples", "fib.ht"), "--json"]);
    expect(r.status).toBe(0);
    const j = JSON.parse(r.stdout);
    expect(j.ok).toBe(true);
    expect(j.totalSteps).toBeGreaterThan(0);
    expect(Array.isArray(j.profile)).toBe(true);
    expect(j.profile.length).toBeGreaterThan(0);
    expect(j.profile[0].steps).toBeGreaterThanOrEqual(j.profile[j.profile.length - 1].steps);
    expect(j.profile.some((p: any) => p.fn === "fib")).toBe(true);
    const human = spawnCli(["profile", join(ROOT, "examples", "fib.ht")]);
    expect(human.status).toBe(0);
    expect(human.stderr).toContain("profile: total_steps=");
    expect(human.stdout).toContain("6765");
  }, 120000);

  test("remove deletes a dep from hattele.toml; missing dep fails", () => {
    const dir = tmpDir();
    try {
      writeFileSync(join(dir, "hattele.toml"), `# Hattele project\nname = "x"\nentry = "main.ht"\ndeps = ["../a", "../b"]\n`);
      const r = spawnCli(["remove", "../a"], dir);
      expect(r.status).toBe(0);
      const toml = readFileSync(join(dir, "hattele.toml"), "utf8");
      expect(toml).toContain('"../b"');
      expect(toml).not.toContain('"../a"');
      const missing = spawnCli(["remove", "../nope"], dir);
      expect(missing.status).toBe(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60000);

  test("project deps may be package directories (entry resolved from their hattele.toml)", () => {
    const dir = tmpDir();
    try {
      const lib = join(dir, "libpkg");
      const proj = join(dir, "proj");
      mkdirSync(lib, { recursive: true });
      mkdirSync(proj, { recursive: true });
      writeFileSync(join(lib, "hattele.toml"), `name = "libpkg"\nentry = "lib.ht"\n`);
      writeFileSync(join(lib, "lib.ht"), `fn answer() -> i64 { 42 }\n`);
      writeFileSync(join(proj, "hattele.toml"), `name = "proj"\nentry = "main.ht"\ndeps = ["../libpkg"]\n`);
      writeFileSync(join(proj, "main.ht"), `fn main() { println!("{}", answer()); }\n`);
      const r = spawnCli(["run"], proj);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("42");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60000);
});

describe("completeness AOT (Rust) backend", () => {
  test("completeness example builds --aot and matches VM output", () => {
    if (!findRustc()) return;
    const dir = tmpDir();
    const out = join(dir, process.platform === "win32" ? "completeness.exe" : "completeness");
    try {
      const build = spawnCli(["build", join(ROOT, "examples", "completeness.ht"), "--aot", "-o", out], dir);
      expect(build.status).toBe(0);
      const run = spawnSync(out, [], { encoding: "utf8", cwd: dir });
      expect(run.status).toBe(0);
      expect(run.stdout).toContain("union=3 inter=1 diff=1");
      expect(run.stdout).toContain("jwt ok=true wrong=false");
      expect(run.stdout).toContain("2024-02-29T12:30:45Z");
      expect(run.stdout).toContain("after append len=3");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 900000);

  test("--triple cross-compiles to x86_64-pc-windows-gnu when that toolchain is installed", () => {
    if (process.platform !== "win32" || !findRustc()) return;
    let gnu = false;
    try {
      const tcDir = join(homedir(), ".rustup", "toolchains");
      gnu = readdirSync(tcDir).some((t) => t.includes("windows-gnu"));
    } catch { /* no rustup */ }
    if (!gnu) return;
    const dir = tmpDir();
    const out = join(dir, "fib-triple.exe");
    try {
      const build = spawnCli(["build", join(ROOT, "examples", "fib.ht"), "--aot", "--triple", "x86_64-pc-windows-gnu", "-o", out], dir);
      expect(build.status).toBe(0);
      const run = spawnSync(out, [], { encoding: "utf8", cwd: dir });
      expect(run.status).toBe(0);
      expect(run.stdout).toContain("6765");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 900000);
});
