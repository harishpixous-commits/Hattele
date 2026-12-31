// A program of several files: every message says the right file, also when two files have the same line and column in it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileFiles } from "../src/cli.ts";
import { transpile } from "../src/transpiler.ts";
import { deserializeBundle, serializeBundle, VM } from "../src/vm.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
let dir = "";
const FILES: Record<string, string> = {
  "main.ht": `mod shapes;
fn at(v: Vec<i64>, i: i64) -> i64 { v[i] }
fn main() {
  let n = shapes::area(3);
  println!("{}", n);
  println!("{}", shapes::pick(vec![1, 2], n));
}
#[test] fn picks() { assert_eq!(at(vec![1, 2], 1), 2); }`,
  // the module of a module, in a folder of its own
  "shapes.ht": `mod lists;
pub fn area(r: i64) -> i64 {
  let unused = 1;
  r * r
}
pub fn pick(v: Vec<i64>, i: i64) -> i64 { lists::at(v, i) }`,
  "lists/mod.ht": `pub fn first(v: Vec<i64>) -> i64 { at(v, 0) }

#[never_panics]
pub fn at(v: Vec<i64>, i: i64) -> i64 { v[i] }`,
  // the same place is wrong in both
  "wrong.ht": `mod wrong_too;
fn main() { let _a: i64 = "x"; wrong_too::f(); }`,
  "wrong_too.ht": `
pub fn f() { let _a: i64 = "x"; }`,
  "zero.ht": `mod by;
fn main() { by::zero(1); }`,
  "by.ht": `// divides

pub fn zero(n: i64) -> i64 { n / 0 }`,
  "torn.ht": `mod half;
fn main() { }`,
  "half.ht": `
pub fn f( {`,
  "gone.ht": `fn main() { }
mod nowhere;`,
};
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "hattele-files-"));
  mkdirSync(join(dir, "lists"));
  for (const [name, text] of Object.entries(FILES)) writeFileSync(join(dir, name), text);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const cli = (args: string[], input?: string) => { const r = spawnSync(process.execPath, ["run", CLI, ...args], { encoding: "utf8", cwd: dir, input }); return { ...r, said: `${r.stdout}${r.stderr}`.trim().split(/\r?\n/) }; };

describe("a program of several files", () => {
  test("errors, warnings and proofs", () => {
    expect(cli(["check", "main.ht"]).stderr.trim()).toBe("shapes.ht:3:7: warning[unused-variable]: unused variable unused");
    const mismatch = "error[type-mismatch]: mismatched types: this binding expects `i64`, found `str`; use `parse`, `int(x)` or `float(x)`";
    expect(cli(["check", "wrong.ht"]).said).toEqual([`wrong.ht:2:27: ${mismatch}`, `wrong_too.ht:2:28: ${mismatch}`]);
    expect(cli(["run", "zero.ht"]).said).toEqual(["by.ht:3:30: error: verification failed [division] in `zero`: divisor is provably zero"]);
    expect(cli(["check", "gone.ht"]).said).toEqual(["gone.ht:2:5: error: cannot find module `nowhere` (looked for nowhere.ht)"]);
    expect(cli(["run", "torn.ht"]).said).toEqual(["half.ht:2:11: error: expected a parameter name but found '{'"]);
    expect(JSON.parse(cli(["check", "torn.ht", "--json"]).stdout).parseError).toEqual({ msg: "expected a parameter name but found '{'", line: 2, col: 11, file: "half.ht" });
    expect(cli(["verify", "main.ht"]).stdout).toContain("  ? [never-panics] line 4 of lists/mod.ht: may panic: index may be out of bounds (line 4 of lists/mod.ht)\n");
    const json = JSON.parse(cli(["check", "main.ht", "--json"]).stdout);
    expect(json.diagnostics.map((d: any) => [d.file, d.line, d.column])).toEqual([["shapes.ht", 3, 7]]);
    expect(json.obligations.map((o: any) => [o.file, o.fn, o.line])).toEqual([[undefined, "at", 2], ["shapes.ht", "area", 4], ["lists/mod.ht", "at", 4], ["lists/mod.ht", "at", 4]]);
  });

  test("an answer that was kept is about the file where the function is now", () => {
    const kept = new Map(), at = (file: string) => compileFiles([join(dir, file)], { verifyCache: kept }).obligations.filter((o) => o.kind === "division").map((o) => [o.file?.split("/").at(-1), o.line]);
    writeFileSync(join(dir, "alone.ht"), "pub fn zero(n: i64) -> i64 { n / 0 }\nfn main() { zero(1); }");
    expect([at("alone.ht"), at("alone.ht")]).toEqual([[[undefined, 1]], [[undefined, 1]]]);
    writeFileSync(join(dir, "both.ht"), "mod by;\npub fn zero(n: i64) -> i64 { n / 0 }\nfn main() { zero(1); by::zero(1); }");
    expect(at("both.ht")).toEqual([[undefined, 2], ["by.ht", 3]]);
    expect(at("both.ht")).toEqual([[undefined, 2], ["by.ht", 3]]);
  });

  test("errors at run time", () => {
    const failure = "error: index out of bounds: the len is 2 but the index is 9 (in lists::at, line 4 of lists/mod.ht)";
    expect(cli(["run", "main.ht"]).said.slice(-2)).toEqual([expect.any(String), failure]);
    // also from a file with bytecode
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      const { bundle } = compileFiles(["main.ht"]);
      expect(() => new VM(deserializeBundle(serializeBundle(bundle!)), {}).run()).toThrow(failure.slice("error: ".length));
    } finally { process.chdir(cwd); }
  });

  test("the debugger and the coverage report", () => {
    // what the program prints comes at the end
    const out = cli(["debug", "main.ht"], "break shapes.ht:4\ncontinue\nbreak mod.ht:4\ncontinue\nquit\n").stdout;
    expect(out.split(/(?<=> )/).map((l) => l.trim())).toEqual(["(hattele) main:4>", "(hattele) main:4>", "(hattele) shapes::area:4 of shapes.ht>", "(hattele) shapes::area:4 of shapes.ht>", "(hattele) lists::at:4 of lists/mod.ht>", "9"]);
    const { coverage } = JSON.parse(cli(["test", "main.ht", "--coverage", "--json"]).stdout);
    expect(coverage.uncovered).toContainEqual({ fn: "lists::first", line: 1, file: "lists/mod.ht" });
  });

  test("a source map has all files", () => {
    const { program, checker } = compileFiles([join(dir, "main.ht")]), js = transpile(program, checker, { sourceName: "main.ht" });
    const map = JSON.parse(Buffer.from(js.match(/base64,(.*)/)![1], "base64").toString()), lines = js.split("\n"), digits = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const at = [0, 0, 0, 0], found: Record<string, string> = {};
    map.mappings.split(";").forEach((text: string, i: number) => {
      let value = 0, shift = 0, k = 0;
      for (const c of text) {
        const d = digits.indexOf(c);
        value |= (d & 31) << shift; shift += 5;
        if (!(d & 32)) { at[k++] += value & 1 ? -(value >> 1) : value >> 1; value = shift = 0; }
      }
      if (text) found[lines[i].trim()] = `${map.sources[at[1]]}:${at[2] + 1}`;
    });
    expect(map.sources).toEqual(["main.ht", "shapes.ht", "lists/mod.ht"].filter((name) => map.sources.includes(name)));
    expect(Object.entries(found).filter(([js]) => /unused|println|__out/.test(js)).map(([, place]) => place)).toContain("shapes.ht:3");
  });

  test("the daemon reads the modules of a file", async () => {
    const ask = (...requests: any[]) => cli(["serve"], requests.map((r, id) => JSON.stringify({ id, ...r })).join("\n") + "\n").stdout.trim().split("\n").map((l) => JSON.parse(l));
    const [run, again, wrong, none] = ask(...["main.ht", "main.ht", "wrong.ht"].map((path) => ({ method: "run", params: { path } })), { method: "check", params: {} });
    expect([run.result.stdout, run.result.error, run.result.cached, again.result.cached]).toEqual(["9\n", "index out of bounds: the len is 2 but the index is 9 (in lists::at, line 4 of lists/mod.ht)", false, true]);
    expect(wrong.result.diagnostics.map((d: any) => [d.file, d.line, d.code])).toEqual([[undefined, 2, "type-mismatch"], ["wrong_too.ht", 2, "type-mismatch"]]);
    expect(none.error).toBe("expected `source` or `path`");
  });
});
