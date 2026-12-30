// Every built-in gives the same answer on the VM and in JavaScript; aot.test.ts compares native code.
import { describe, expect, test } from "bun:test";
import { compileSource } from "../src/cli.ts";
import { common } from "../src/common.ts";
import { FN_SIGS, isTotal } from "../src/signatures.ts";
import { transpile } from "../src/transpiler.ts";
import { ANSWERS, answerCalls, builtinAnswers, builtinCalls, builtinProgram, everyBuiltin } from "./builtins.ts";
import { jsOutcome, outcome, plain, runBoth } from "./helpers.ts";

describe("built-ins", () => {
  test("every one of them gives the same answer on the VM and in JavaScript", async () => {
    const calls = builtinCalls(2), res = compileSource(builtinProgram(calls));
    expect(res.diagnostics.filter((d) => d.level === "error")).toEqual([]);
    const vm = await builtinAnswers(calls, (args) => plain(outcome(res, args)));
    const js = await builtinAnswers(calls, async (args) => plain(await jsOutcome(res, args)));
    expect(calls.map((c, i) => `${c.text} is ${js[i]}`).filter((s, i) => s !== `${calls[i].text} is ${vm[i]}`)).toEqual([]);
    // what the verifier takes for granted: these have an answer for every argument
    expect(calls.filter((c, i) => isTotal(c.type, c.name) && /^error: /m.test(vm[i])).map((c) => c.text)).toEqual([]);
  }, 60000);

  test("difficult arguments give exactly the answers of the table", async () => {
    const calls = answerCalls(), res = compileSource(builtinProgram(calls));
    expect([...res.diagnostics.filter((d) => d.level === "error"), ...res.compilerErrors, res.parseError].filter(Boolean)).toEqual([]);
    const vm = await builtinAnswers(calls, (args) => plain(outcome(res, args)));
    const js = await builtinAnswers(calls, async (args) => plain(await jsOutcome(res, args)));
    const list = (answers: string[]) => calls.map((c, i) => `${c.text} ==> ${answers[i].trimEnd()}`), want = ANSWERS.map((row) => row.join(" ==> "));
    expect(list(vm)).toEqual(want);
    expect(list(js)).toEqual(want);
  });

  test("web functions take web addresses, never a file or an option of curl", () => {
    const file = Bun.pathToFileURL(import.meta.path).href;
    expect(runBoth(`fn main() { for url in vec!["${file}", "ftp://127.0.0.1/x"] { println!("{} {}", http_get(url).is_err(), http_post(url, "", "text/plain").is_err()); } }`)).toBe("true true\ntrue true");
    expect(common.__curlArgs("-V", ["-f"]).slice(-3)).toEqual(["-f", "--", "-V"]);
  });

  test("every built-in function can be compiled, and the JavaScript runtime has it", () => {
    const res = compileSource(everyBuiltin() + "\nfn main() {}");
    expect([...res.diagnostics.filter((d) => d.level === "error"), ...res.compilerErrors]).toEqual([]);
    // Strings are left out: some hold Python. A program takes from the runtime what it names, what that names, and so on.
    const js = transpile(res.program!, res.checker!, { sourceMap: false }).replace(/"(?:[^"\\\n]|\\.)*"/g, '""');
    const has = new Set([...js.matchAll(/(?:function |class |const |let |var |catch \()(__[\w$]+)/g)].map((m) => m[1]));
    expect([...new Set([...js.matchAll(/(?<![\w$.])__[\w$]+/g)].map((m) => m[0]))].filter((name) => !has.has(name))).toEqual([]);
  });

  test("a small program is a small JavaScript file that loads no module", () => {
    const js = (source: string) => { const res = compileSource(source); return transpile(res.program!, res.checker!, { sourceMap: false }); };
    const hello = js('fn main() { println!("hi"); }');
    expect(hello.length).toBeLessThan(6000);
    expect(hello).not.toContain("import");
    expect(js("fn main() { println!(\"{}\", read_file(\"x\").is_ok()); }").match(/import\(.*?\)/g)).toEqual(['import("node:fs")']);
  });
});
