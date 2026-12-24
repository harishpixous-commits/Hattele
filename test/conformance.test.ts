import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { runSource } from "./helpers.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");

function findRustc(): string | null {
  const exe = process.platform === "win32" ? "rustc.exe" : "rustc";
  const candidates = [join(homedir(), ".cargo", "bin", exe)];
  try {
    const tcDir = join(homedir(), ".rustup", "toolchains");
    for (const tc of readdirSync(tcDir)) candidates.push(join(tcDir, tc, "bin", exe));
  } catch { /* no rustup */ }
  return candidates.find((c) => existsSync(c)) ?? null;
}

// One program that touches the language core and stdlib. Every backend must
// print the same bytes.
const CONFORMANCE_APP = `
struct Pt { x: i64, y: i64 }
impl Pt {
    fn new(x: i64, y: i64) -> Pt { Pt { x: x, y: y } }
    fn sum(&self) -> i64 { self.x + self.y }
}
enum Shape { Circle(i64), Rect(i64, i64), Empty }
fn area(s: Shape) -> i64 {
    match s {
        Shape::Circle(r) => 3 * r * r,
        Shape::Rect(w, h) => w * h,
        Shape::Empty => 0,
    }
}
trait Named { fn label(&self) -> str; }
impl Named for Pt { fn label(&self) -> str { "pt" } }
fn fib(n: i64) -> i64 { if n < 2 { n } else { fib(n - 1) + fib(n - 2) } }
fn parse_num(s: str) -> Result<i64, str> {
    if s == "0" { Err("zero") } else { Ok(len(s)) }
}
fn main() {
    let p = Pt::new(2, 3);
    println!("pt={} sum={} label={}", p.x, p.sum(), p.label());
    println!("areas={} {} {}", area(Shape::Circle(2)), area(Shape::Rect(3, 4)), area(Shape::Empty));
    println!("fib={}", fib(15));
    let v = vec![5, 3, 9, 1, 7];
    let mut w = v.iter().filter(|x| x % 2 == 1).map(|x| x * 2).collect::<Vec<i64>>();
    w.sort();
    println!("vec={} sum={} max={}", w.iter().map(|x| str(x)).collect::<Vec<str>>().join(","), w.iter().fold(0, |a, b| a + b), w.iter().max().unwrap());
    let mut m: Map<str, i64> = Map::new();
    m.insert("a", 1);
    m.insert("b", 2);
    println!("map={} {} {}", m.get("a").unwrap(), m.get("b").unwrap(), len(m));
    let mut set: HashSet<i64> = HashSet::new();
    set.insert(1);
    set.insert(2);
    set.insert(2);
    println!("set={} {} {}", len(set), set.contains(2), set.contains(9));
    let s = "héllo wörld";
    println!("str={} {} {}", len(s.chars()), s.to_uppercase(), s.replace("wörld", "hattele"));
    println!("json={}", json_stringify(json_parse("{\\"a\\":[1,2,3]}").unwrap()));
    println!("csv={}", csv_build(vec![vec!["a", "b,c"], vec!["1", "2"]]));
    println!("url={} {}", url_encode("a b&c"), url_decode("a%20b%26c"));
    println!("b64={} {}", base64url_encode("hattele"), base64url_decode("aGF0dGVsZQ"));
    println!("math={} {} {} {} {}", gcd(48, 18), lcm(4, 6), binom(10, 3), mod_pow(2, 10, 1000), is_prime(97));
    println!("money={} {}", money_format(123456), date_format_ms(1700000000000));
    match parse_num("0") { Ok(n) => println!("zero-ok={}", n), Err(e) => println!("zero-err={}", e) }
    match parse_num("4") { Ok(n) => println!("four-ok={}", n), Err(e) => println!("four-err={}", e) }
    let mut total = 0;
    let mut add = |n: i64| { total += n; };
    for i in 0..=4 { add(i); }
    println!("closure={}", total);
    println!("sha={}", sha256_hex("abc"));
}
`;

describe("backend conformance (one program, all backends agree)", () => {
  test("VM, JS-native and Rust AOT print identical output", () => {
    const vm = runSource(CONFORMANCE_APP);
    expect(vm.exitCode, vm.stderr).toBe(0);
    expect(vm.stdout.length).toBeGreaterThan(200);
    const dir = mkdtempSync(join(tmpdir(), "hattele-conformance-"));
    try {
      const file = join(dir, "app.ht");
      writeFileSync(file, CONFORMANCE_APP);
      const native = spawnSync(process.execPath, ["run", CLI, "run", "--native", file], { encoding: "utf8", cwd: dir });
      expect(native.status, native.stderr + native.stdout).toBe(0);
      expect(native.stdout).toBe(vm.stdout);
      if (findRustc()) {
        const exe = join(dir, process.platform === "win32" ? "app.exe" : "app");
        const b = spawnSync(process.execPath, ["run", CLI, "build", file, "--aot", "-o", exe], { encoding: "utf8", cwd: dir });
        expect(b.status, b.stderr + b.stdout).toBe(0);
        const run = spawnSync(exe, [], { encoding: "utf8", cwd: dir });
        expect(run.status, run.stderr + run.stdout).toBe(0);
        expect(run.stdout).toBe(vm.stdout);
      }
    } finally { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
  }, 300000);
});
