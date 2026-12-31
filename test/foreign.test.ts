import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { checkSource, runSource } from "./helpers.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const win = process.platform === "win32";
const works = (cmd: string) => spawnSync(cmd, ["--version"]).status === 0;
const HAS_RUSTC = works("rustc") || existsSync(join(homedir(), ".cargo", "bin", win ? "rustc.exe" : "rustc"));
const HAS_LANGS = (works("python") || works("python3")) && (works("node") || works("bun"));

const dir = join(tmpdir(), `hattele-foreign-${process.pid}`);
const lib = join(dir, "node_modules", "tinylib");
mkdirSync(lib, { recursive: true });
writeFileSync(join(lib, "package.json"), `{"name":"tinylib","version":"1.0.0","main":"i.js"}`);
writeFileSync(join(lib, "i.js"), `module.exports = { add: (a, b) => a + b, later: async (x) => ({ got: x }), deep: { up: (s) => s.toUpperCase() }, boom() { console.log("noise"); throw new Error("bad thing"); } };`);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const lf = (x: unknown) => String(x ?? "").replace(/\r\n/g, "\n").trim();
function run(cmd: string, args: string[], env: Record<string, string> = {}): string {
  return lf(spawnSync(cmd, args, { cwd: dir, encoding: "utf8", env: { ...process.env, ...env } }).stdout);
}

function everywhere(name: string): { vm: string; js: string; aot: string | null; exe: string } {
  const file = join(import.meta.dir, "fixtures", `${name}.ht`);
  const exe = join(dir, name + (win ? ".exe" : ""));
  const vm = run(process.execPath, ["run", CLI, "run", file]);
  const js = run(process.execPath, ["run", CLI, "run", "--native", file]);
  if (!HAS_RUSTC) return { vm, js, aot: null, exe };
  const b = spawnSync(process.execPath, ["run", CLI, "build", file, "--aot", "-o", exe], { cwd: dir, encoding: "utf8" });
  expect(b.status).toBe(0);
  return { vm, js, aot: run(exe, []), exe };
}

describe("Python and npm libraries", () => {
  test("py_call, py_run and npm_call give the same results on every backend", () => {
    if (!HAS_LANGS) return;
    const { vm, js, aot, exe } = everywhere("foreign_calls");
    expect(vm).toBe(`Ok(Num(6)) Ok(Arr([Num(0), Num(2), Num(4)])) 2
Ok(Num(8))
true
Ok(Arr([Num(1)])) Err("SystemExit: 3")
true
Ok(Num(4))
Ok(Num(3))
Ok(Obj({"n": Num(2), "up": Arr([Str("அ"), Str("B\\"C")]), "pi": Num(3.142)}))
Err("AttributeError: module 'math' has no attribute 'nope'")
Err("ModuleNotFoundError: No module named 'no_such_module'")
Err("ZeroDivisionError: division by zero")
Ok(Num(5)) Ok(Obj({"got": Str("x")}))
Ok(Str("ABC")) Err("bad thing")
Ok(Str("b.txt"))
true
3628801`);
    expect(js).toBe(vm);
    if (aot === null) return;
    expect(aot).toBe(vm);
    expect(run(exe, [], { HATTELE_DENY_EXEC: "1" })).not.toContain("Ok(");
    expect(run(exe, [], { HATTELE_PYTHON: "no-such-python" })).toContain(`Err("py_call: could not run no-such-python")`);
  }, 180000);

  test("the sandbox blocks them and tainted code is rejected", () => {
    const denied = 'Err("capability denied: process execution blocked")\n';
    expect(runSource(`fn main() { println!("{:?}", py_run("result = 1", 0)); }`, { sandbox: true }).stdout).toBe(denied);
    expect(runSource(`fn main() { println!("{:?}", npm_call("node:path", "sep", vec![0])); }`, { denyExec: true }).stdout).toBe(denied);
    const codes = (src: string) => checkSource(src).diagnostics.map((d: any) => d.code);
    expect(codes(`fn main() { let c = input(); py_run(c, 0); }`)).toContain("tainted-sink");
    expect(codes(`fn main() { let c = input(); py_run("result = input", c); }`)).not.toContain("tainted-sink");
    expect(codes(`fn main() { py_call("math"); }`)).toContain("arity");
  });
});

test("json_stringify writes structs, maps, sets, options and enums the same way on every backend", () => {
  const { vm, js, aot } = everywhere("json_values");
  expect(vm).toBe(`{"x":5,"name":"a\\tb\\"é"}
[1,null]
[1,"a",true]
"A" {"B":2} {"C":[2,"z"]}
[{"2":{"x":1,"name":"q"},"1":{"x":2,"name":"r"}}]
[1]
[1e-7,1.5e+300,0.1,1e+21,-2]
{"a":[1,null,true],"b":{"c":"x"}}`);
  expect(js).toBe(vm);
  if (aot !== null) expect(aot).toBe(vm);
}, 180000);
