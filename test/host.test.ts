// Files, programs, HTTP, sockets, secrets and databases: src/host.ts for the VM and for JavaScript.
// The native side has to print the same: test/aot.test.ts.
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileSource } from "../src/cli.ts";
import { transpile } from "../src/transpiler.ts";
import { runSource } from "./helpers.ts";
import { HOST_FILE, HOST_SOURCE, hostRun } from "./host.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const js = (source: string) => { const res = compileSource(source); return transpile(res.program!, res.checker!, { sourceMap: false }); };

/** What the JavaScript of the program prints in Bun and in Node. */
function printed(source: string): string[] {
  const dir = mkdtempSync(join(tmpdir(), "hattele-host-js-")), file = join(dir, "p.mjs");
  try {
    writeFileSync(file, js(source));
    return [process.execPath, "node"].map((host) => { const r = spawnSync(host, [file], { encoding: "utf8" }); return (r.stdout + r.stderr).replace(/\r\n/g, "\n").replace(/^\(.*warning.*\n/gim, ""); });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

describe("what a program does outside of itself", () => {
  test("the VM, Bun and Node do the same", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hattele-host-js-")), file = join(dir, "p.mjs");
    try {
      writeFileSync(file, js(HOST_SOURCE));
      const vm = await hostRun([process.execPath, CLI, "run", HOST_FILE, "--"]);
      expect(vm.files).toContain('no file: Err("DIR/none.txt: no such file or directory")');
      expect(vm.programs).toBe('echo: Ok("a \\"b  c\\" d")\nexit code: Err("exit code 3")\nwhat it says about errors: Err("wrong")\nwhat it prints comes first: Err("out")\n'.replace(/\\"/g, process.platform === "win32" ? '\\"' : ""));
      expect(vm.web).toContain('no pattern: Ok("GET|?a=[1-2]{x,y}&ä=b c|||")');
      expect(vm.web).toContain('post: Ok("POST||text/plain||@not a file")');
      expect(vm.web).toContain("\n200000 text/x\n");
      expect(vm.sockets).toContain('Err("this Tcp is closed") Err("this Tcp is closed")');
      expect(vm.HATTELE_DENY_FS).toEndWith("error: set_env: a program cannot take back what HATTELE_DENY_FS denies\n");
      expect(vm.write).toContain('Err("x: no such file or directory") Err("capability denied: filesystem writes blocked") Ok([');
      expect(await hostRun([process.execPath, file])).toEqual(vm);
      // Node cannot open sockets that wait.
      const { sockets, ...rest } = vm;
      expect(await hostRun(["node", file])).toMatchObject(rest);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 120000);

  test("SQLite: values, lists and errors are the same everywhere, and no integer is rounded", () => {
    const source = `fn show(r: Result<Vec<Map<str, Json>>, str>) { match r { Ok(rows) => println!("{:?}", rows), Err(e) => println!("error {}", e.len() > 0) } }
      fn main() {
        let db = db_open(":memory:");
        println!("{:?}", db_exec(db, "CREATE TABLE t (id INTEGER PRIMARY KEY, a, b, c, d); CREATE TABLE u (x)"));
        println!("{:?}", db_run(db, "INSERT INTO t (a, b, c, d) VALUES (?, ?, ?, ?)", vec![Str("ä😀"), Num(2.5), Bool(true), Null]));
        println!("{:?}", db_run(db, "INSERT INTO t (a, b, c, d) VALUES (?, ?, ?, ?)", vec![Num(9007199254740991), Num(3), Arr(vec![Num(1), Str("x")]), Num(0.1)]));
        show(db_query(db, "SELECT * FROM t ORDER BY id"));
        show(db_query_p(db, "SELECT id, typeof(a) AS a, typeof(b) AS b, typeof(c) AS c FROM t WHERE id > ?", vec![Num(0)]));
        db_exec(db, "ALTER TABLE t ADD COLUMN e DEFAULT x'0102'").unwrap();
        show(db_query(db, "SELECT * FROM t WHERE id = 2"));
        show(db_query(db, "SELECT 9007199254740993 AS big"));
        println!("{:?}", db_query(db, "SELECT 9007199254740993 AS big"));
        println!("{} {}", db_exec(db, "SELEC").is_err(), db_run(db, "INSERT INTO none VALUES (1)", vec![]).is_err());
        println!("{:?} {}", db, db == db);
        db_close(db);
        db_close(db);
        println!("{:?} {:?}", db_exec(db, "SELECT 1"), db_query(db, "SELECT 1"));
      }`;
    const vm = runSource(source).stdout, lines = vm.split("\n");
    expect(lines[3]).toBe('[{"id": Num(1), "a": Str("ä😀"), "b": Num(2.5), "c": Num(1), "d": Null}, {"id": Num(2), "a": Num(9007199254740991), "b": Num(3), "c": Str("[1,\\"x\\"]"), "d": Num(0.1)}]');
    expect(lines[4]).toBe('[{"id": Num(1), "a": Str("text"), "b": Str("real"), "c": Str("integer")}, {"id": Num(2), "a": Str("integer"), "b": Str("integer"), "c": Str("text")}]');
    expect(lines[5]).toContain('"e": Arr([Num(1), Num(2)])');
    expect(vm).toEndWith('true true\n<Db> true\nErr("this Db is closed") Err("this Db is closed")\n');
    const [bun, node] = printed(source);
    expect(bun).toBe(vm);
    // Node has its own words for a number that is too large.
    const words = /^Err\(.*9007199254740993.*$/m;
    expect(vm).toMatch(words);
    expect(node.replace(words, "")).toBe(vm.replace(words, ""));
  });

  test("gzip and AES: what one made, all can read, and wrong text is an error", () => {
    const source = `fn main() {
      let key = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
      let text = "grüß dich ".repeat(50);
      println!("{:?}", gunzip_b64(gzip_b64(text)) == Ok(text.clone()));
      println!("{:?} {}", gunzip_b64("!"), gunzip_b64("AAAA").is_err());
      let closed = aes_gcm_encrypt(key, text).unwrap();
      println!("{:?} {}", aes_gcm_decrypt(key, closed) == Ok(text.clone()), aes_gcm_encrypt(key, text) == Ok(closed.clone()));
      println!("{:?}", aes_gcm_decrypt(key, "MDEyMzQ1Njc4OWFi8w1KJ17zbLNz7VJca89JhqwHztKazLg9di4L"));
      println!("{} {:?} {:?}", aes_gcm_decrypt(key, base64_encode("x".repeat(40))).is_err(), aes_gcm_decrypt(key, "AAAA"), aes_gcm_decrypt(key, "?"));
      println!("{:?} {:?}", aes_gcm_encrypt("abc", "x"), aes_gcm_encrypt(key + "zz", "x"));
    }`;
    const vm = runSource(source).stdout;
    expect(printed(source)).toEqual([vm, vm]);
    expect(vm.split("\n")).toEqual(["true", 'Err("invalid base64") true', "true false", 'Ok("grüß dich")', 'true Err("ciphertext too short") Err("invalid base64")',
      ...[`Err("aes_gcm key must be 32 bytes (64 hex chars), such as keygen_hex() gives") `.repeat(2).trim(), ""]]);
  });

  test("a handle, a signal and a closure print as what they are, and JSON has no text for them", () => {
    const source = `fn main() {
      let c = channel_new();
      let s = signal(1);
      let a = arena_new();
      chan_send(c, 1);
      println!("{} {:?} {:?} {:?} {:?}", c, s, a, pool_new(), vec![computed(|| 2)]);
      println!("{:?} {:?} {:?}", Some(text("x")), effect(|| { 1 }), sleep_async(0));
      println!("{} {} {}", json_stringify(vec![c]), json_stringify(s), json_stringify(Some(|x: i64| x)));
      println!("{} {} {} {}", a == a, a == arena_new(), c == channel_new(), s == s);
    }`;
    const want = "<Chan> <Signal> <Arena> <Pool> [<Signal>]\nSome(<View>) <Effect> <Future>\n[null] null null\ntrue false false true\n";
    expect(runSource(source).stdout).toBe(want);
    expect(printed(source)).toEqual([want, want]);
  });
});
