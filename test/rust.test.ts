// Rust is the yardstick: the same random programs are built with rustc, and what they print or that
// they fail has to be the same on the VM (debug and release) and in JS. aot.test.ts holds the native
// backend to the VM. Without rustc there is nothing to compare with, and the tests pass.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileSource, findRustc } from "../src/cli.ts";
import { fuzzExpressions } from "./fuzz_expr.ts";
import { fuzzProgram } from "./fuzz_program.ts";
import { jsOutcome, outcome, plain } from "./helpers.ts";

const rustc = findRustc(), dir = mkdtempSync(join(tmpdir(), "hattele-rust-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function build(name: string, source: string, ...flags: string[]) {
  const file = join(dir, `${name}.rs`), exe = join(dir, `${name}.exe`);
  writeFileSync(file, source);
  const r = spawnSync(rustc!.cmd, [...(rustc!.toolchainArg ? [rustc!.toolchainArg] : []), "--edition", "2021", "--error-format=short", ...["warnings", "arithmetic_overflow", "unconditional_panic"].flatMap((l) => ["-A", l]), ...flags, "-o", exe, file], { encoding: "utf8", maxBuffer: 1e8 });
  return { errors: r.status ? r.stderr || String(r.error) : "", run: (...args: string[]) => { const p = spawnSync(exe, args, { encoding: "utf8", maxBuffer: 1e8 }); return p.stdout.replace(/\r/g, "") + (p.status ? "error" : ""); } };
}
/** The text of a failure is not Rust's, but where it happens is. */
const ending = (text: string) => plain(text).replace(/error: [^\n]*\n$/, "error");
/** `{:?}` shows a tuple as a list here. */
const lists = (text: string) => text.replace(/\(/g, "[").replace(/\)/g, "]");

describe("the same as in Rust", () => {
  test("expressions: precedence, widths, casts, shifts, methods of numbers", async () => {
    if (!rustc) return;
    const fns = fuzzExpressions(1, 160);
    const main = fns.flatMap((f) => f.calls).map((c) => `match std::panic::catch_unwind(|| ${c}) { Ok(v) => println!("{}", v), Err(_) => println!("error") }`).join("\n");
    const values = (checks: string) => {
      const b = build(`e_${checks}`, `${fns.map((f) => f.source).join("\n")}\nfn main() { std::panic::set_hook(Box::new(|_| {}));\n${main}\n}`, "-C", `overflow-checks=${checks}`);
      expect(b.errors).toBe("");
      return b.run().trim().split("\n");
    };
    const number = (x: string) => ending(x).trim().replace(/^-0$/, "0").replace("inf", "Infinity");
    const checked = values("on").map(number), wrapped = values("off").map(number);
    let at = 0;
    for (const f of fns) {
      const src = `${f.source}\nfn main() { match int(args()[0]) { ${f.calls.map((c, j) => `${j} => println!("{}", ${c}),`).join(" ")} _ => {} } }`;
      const res = compileSource(src), release = compileSource(src, { release: true });
      expect(res.diagnostics.filter((d) => d.level === "error").map((d) => `${d.msg} in ${f.source}`)).toEqual([]);
      for (const [j, call] of f.calls.entries()) {
        const say = (x: string) => `${call} = ${x} in ${f.source}`, a = outcome(res, [String(j)]), b = outcome(release, [String(j)], true);
        // a debug build also stops when `<<` shifts a bit out, and `u64` never goes below zero, even in release
        if (!(ending(a) === "error" && f.source.includes("<<"))) expect(say(number(a))).toBe(say(checked[at]));
        if (!b.includes("does not fit")) expect(say(number(b))).toBe(say(wrapped[at]));
        expect(say(number(await jsOutcome(res, [String(j)])))).toBe(say(number(b)));
        at++;
      }
    }
  }, 120000);

  for (const [name, seed, traps] of [["programs", 1, false], ["programs that fail", 2, true]] as const) test(`${name}: control flow, order of evaluation, patterns, shadowing`, async () => {
    if (!rustc) return;
    const functions = 36, skip = new Set<number>();
    let rust = build("p", "");
    // the borrow checker refuses some of the functions: they are left out
    for (let round = 0; round < 12; round++) {
      const src = fuzzProgram(seed, { functions, traps, skip, rust: true }), lines = src.split("\n"), before = skip.size;
      rust = build(`p${seed}_${round}`, src);
      if (!rust.errors) break;
      for (const m of rust.errors.matchAll(/\.rs:(\d+):\d+: error/g)) {
        const f = lines.slice(0, +m[1]).reverse().find((l) => l.startsWith("fn "))?.match(/^fn ([hq])(\d+)\b/);
        if (f) skip.add(f[1] === "h" ? +f[2] : -1 - +f[2]);
      }
      if (skip.size === before) throw new Error(rust.errors);
    }
    expect(rust.errors).toBe("");
    expect(skip.size).toBeLessThan(functions / 2);
    const mine = fuzzProgram(seed, { functions, traps, skip }), res = compileSource(mine), release = compileSource(mine, { release: true });
    expect(res.diagnostics.filter((d) => d.level === "error")).toEqual([]);
    for (let i = 0; i < functions; i++) {
      const args = [String(i)], want = `${i} ${lists(rust.run(...args))}`;
      for (const text of [outcome(res, args), outcome(release, args, true), await jsOutcome(res, args)]) expect(`${i} ${lists(ending(text))}`).toBe(want);
    }
  }, 120000);
});
