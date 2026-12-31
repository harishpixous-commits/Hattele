import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileSource } from "../src/cli.ts";
import { DIAGNOSTIC_CODES } from "../src/codes.ts";
import { runSource } from "./helpers.ts";

const P = "struct P { x: i64, name: str }\nenum E { A(i64), B { w: f64 }, C }\ntrait Show { fn show(&self) -> str; fn twice(&self) -> str { self.show() + self.show() } }\nimpl Show for P { fn show(&self) -> str { self.name } }\nfn id(x: i64) -> i64 { x }\nfn opt(b: bool) -> Option<i64> { if b { Some(1) } else { None } }\nfn res(b: bool) -> Result<i64, str> { if b { Ok(1) } else { Err(\"no\") } }\n";

/** Programs that make no sense: every one must be refused, for the reason given by its code. */
const WRONG: Record<string, [string, string][]> = {
  "operators need operands of matching types": [
    ["operand-type", `let x = 1 == "a";`],
    ["operand-type", `let x = 1 < "a";`],
    ["operand-type", `let x = "a" - 1;`],
    ["operand-type", `let x = "a" * 2;`],
    ["operand-type", `let x = true + 1;`],
    ["operand-type", `let x = "a" + 1;`],
    ["operand-type", `let x = 1 + "a";`],
    ["operand-type", `let x = -"a";`],
    ["operand-type", `let x = !"a";`],
    ["operand-type", `let x = !2.5;`],
    ["operand-type", `let x = 'a' + 1;`],
    ["operand-type", `let x = vec![1] + vec![2];`],
    ["operand-type", `let x = Some(5) + 1;`],
    ["operand-type", `let x = res(true) + 1;`],
    ["operand-type", `let x = json_parse("1").unwrap() + 1;`],
    ["operand-type", `let p = P { x: 1, name: "" }; let x = p + p;`],
    ["operand-type", `let p = P { x: 1, name: "" }; let x = p < p;`],
    ["operand-type", `let p = P { x: 1, name: "" }; if p.x && true { }`],
    ["operand-type", `let x = 1.5 & 1;`],
    ["operand-type", `let x = 5 << 2.5;`],
    ["operand-type", `let x = () == 1;`],
    ["operand-type", `let x = Some(1) == 1;`],
    ["operand-type", `let x = vec![1] == vec!["a"];`],
    ["operand-type", `let x = (1, 2) == (1, 2, 3);`],
    ["operand-type", `let f = |a| a + 1; let x = f == f;`],
    ["operand-type", `let mut x = 5; x += "a";`],
    ["type-mismatch", `let mut x = 5; x += 1.5;`],
    ["operand-type", `let mut s = "a"; s += 1;`],
    ["operand-type", `let mut s = "a"; s -= "a";`],
  ],
  "a value goes where its type is expected": [
    ["type-mismatch", `let x: i64 = "a";`],
    ["type-mismatch", `let x: i64 = 1.5;`],
    ["type-mismatch", `let x: str = 5;`],
    ["type-mismatch", `let x: bool = 1;`],
    ["type-mismatch", `let x: char = "a";`],
    ["type-mismatch", `let x: i64 = Some(1);`],
    ["type-mismatch", `let x: Option<i64> = 1;`],
    ["type-mismatch", `let x: Vec<i64> = vec!["a"];`],
    ["type-mismatch", `let x: (i64, str) = (1, 2);`],
    ["type-mismatch", `let x: P = 5;`],
    ["type-mismatch", `let x: Map<str, i64> = Map::new(); let y: i64 = x;`],
    ["type-mismatch", `let mut x = 5; x = "a";`],
    ["type-mismatch", `let mut p = P { x: 1, name: "a" }; p.x = "b";`],
    ["type-mismatch", `let mut v = vec![1]; v[0] = "b";`],
    ["type-mismatch", `let mut v = vec![1]; v.push("b");`],
    ["type-mismatch", `let mut v = Vec::new(); v.push(1); v.push("b");`],
    ["type-mismatch", `let v = vec![1, "b"];`],
    ["type-mismatch", `let mut m = Map::new(); m.insert("a", 1); m.insert("b", "c");`],
    ["type-mismatch", `let mut m = Map::new(); m.insert("a", 1); m.insert(2, 1);`],
    ["type-mismatch", `let mut m: Map<str, i64> = Map::new(); m.insert("a", "b");`],
    ["type-mismatch", `let p = P { x: "a", name: "b" };`],
    ["type-mismatch", `let e = E::A("a");`],
    ["type-mismatch", `let e = E::B { w: "a" };`],
    ["type-mismatch", `id("a");`],
    ["type-mismatch", `let c = |a: i64| a + 1; c("a");`],
    ["type-mismatch", `let v = vec![1, 2]; let w = v.iter().map(|x: str| x.len());`],
    ["type-mismatch", `sleep_ms("a");`],
    ["type-mismatch", `let x = opt(true).unwrap_or("a");`],
    ["type-mismatch", `let v: Vec<str> = vec![1, 2].iter().map(|x| x * 2).collect();`],
    ["type-mismatch", `let c: Chan<i64> = channel_new(); chan_send(c, "a");`],
  ],
  "functions are called with what they take": [
    ["arity", `id();`],
    ["arity", `id(1, 2);`],
    ["arity", `let c = |a, b| a + b; c(1);`],
    ["arity", `len();`],
    ["arity", `read_file("a", "b");`],
    ["arity", `let v = vec![1]; v.len(2);`],
    ["arity", `let mut v = vec![1]; v.push();`],
    ["arity", `let e = E::A;`],
    ["arity", `let e = E::A(1, 2);`],
    ["arity", `let v = vec![1, 2].iter().map(|a, b| a);`],
    ["not-callable", `let x = 5; x(1);`],
    ["not-callable", `let p = P { x: 1, name: "" }; (p.x)(1);`],
    ["unknown-function", `idd(1);`],
    ["unknown-function", `let p = P::make();`],
    ["unknown-function", `foo::bar(1);`],
    ["unknown-name", `let x = y + 1;`],
    ["unknown-name", `let x = self.x;`],
    ["unknown-macro", `printn!("a");`],
    ["builtin-value", `let f = len;`],
  ],
  "methods, fields and elements exist": [
    ["unknown-method", `let mut v = vec![1]; v.psuh(2);`],
    ["unknown-method", `let x = 5; x.foo();`],
    ["unknown-method", `let x = "abc".lenn();`],
    ["unknown-method", `let x = "abc".push("d");`],
    ["unknown-method", `let v = vec!["a"].iter().sum();`],
    ["unknown-method", `let p = P { x: 1, name: "" }; p.hide();`],
    ["unknown-method", `opt(true).push(1);`],
    ["unknown-field", `let p = P { x: 1, name: "" }; let y = p.z;`],
    ["unknown-field", `let x = 5; let y = x.foo;`],
    ["unknown-field", `let t = (1, 2); let y = t.5;`],
    ["unknown-field", `let j = json_parse("{}").unwrap(); let y = j.a;`],
    ["unknown-field", `let p = P { x: 1, name: "", z: 2 };`],
    ["missing-field", `let p = P { x: 1 };`],
    ["duplicate-definition", `let p = P { x: 1, x: 2, name: "" };`],
    ["unknown-variant", `let e = E::D;`],
    ["index-type", `let v = vec![1]; let y = v["a"];`],
    ["index-type", `let v = vec![1]; let y = v[1.5];`],
    ["index-type", `let x = 5; let y = x[0];`],
    ["index-type", `let t = (1, 2); let y = t[0];`],
    ["type-mismatch", `let m: Map<str, i64> = Map::new(); let y = m[1];`],
  ],
  "conditions are bool and branches agree": [
    ["cond-type", `if 1 { }`],
    ["cond-type", `if "a" { }`],
    ["cond-type", `if opt(true) { }`],
    ["cond-type", `while 1 { }`],
    ["cond-type", `match 1 { x if x => { }, _ => { } }`],
    ["assert-type", `assert!("a");`],
    ["branch-type", `let x = if true { 1 } else { "a" };`],
    ["branch-type", `let x: i64 = if true { 1 } else { "a" };`],
    ["branch-type", `let x = match 1 { 1 => 1, _ => "a" };`],
    ["if-without-else", `let x: i64 = if true { 5 };`],
    ["if-without-else", `let x = if true { 5 };`],
    ["type-mismatch", `let x: i64 = loop { break "a"; };`],
    ["break-value", `for i in 0..3 { break 5; }`],
    ["not-iterable", `for i in 5 { }`],
    ["not-iterable", `for i in opt(true) { }`],
  ],
  "matches cover every value": [
    ["non-exhaustive", `match 3 { 1 => { }, 2 => { } }`],
    ["non-exhaustive", `match "b" { "a" => { } }`],
    ["non-exhaustive", `match opt(true) { Some(y) => { } }`],
    ["non-exhaustive", `match opt(true) { Some(y) if y > 0 => { }, None => { } }`],
    ["non-exhaustive", `match opt(true) { Some(1) => { }, None => { } }`],
    ["non-exhaustive", `match (true, opt(true)) { (true, _) => { }, (false, None) => { } }`],
    ["non-exhaustive", `match E::C { E::A(_) => { }, E::C => { } }`],
    ["non-exhaustive", `let x: u8 = 5; match x { 0..=100 => { }, 102..=255 => { } }`],
    ["non-exhaustive", `match 'c' { 'a'..='z' => { } }`],
    ["non-exhaustive", `match vec![Some(1)].pop() { Some(Some(x)) => { }, None => { } }`],
    ["pattern-type", `match 5 { "a" => { }, _ => { } }`],
    ["pattern-type", `match opt(true) { Ok(x) => { }, _ => { } }`],
    ["pattern-type", `match (1, 2) { (a, b, c) => { } }`],
    ["pattern-type", `match E::C { None => { }, _ => { } }`],
    ["arity", `match E::A(1) { E::A(x, y) => { }, _ => { } }`],
    ["arity", `match E::A(1) { E::A => { }, _ => { } }`],
    ["unknown-field", `match E::C { E::B { q } => { }, _ => { } }`],
    ["unknown-variant", `match E::C { E::D => { }, _ => { } }`],
    ["duplicate-definition", `match (1, 2) { (a, a) => { } }`],
    ["refutable-pattern", `let Some(x) = opt(true);`],
    ["literal-range", `let x: u8 = 5; match x { 300 => { }, _ => { } }`],
    ["literal-range", `let x = 300u8;`],
    ["literal-range", `let x = -1u8;`],
    ["type-mismatch", `let x: str = 5u8;`],
  ],
  "options and results are handled": [
    ["type-mismatch", `id(opt(true));`],
    ["type-mismatch", `let x: i64 = res(true);`],
    ["try-type", `let x = 5?;`],
    ["try-type", `let x = res(true)?;`],
    ["operand-type", `let x = read_file("a") + "b";`],
    ["cond-type", `if res(true) { }`],
  ],
  "conversions are written out and possible": [
    ["invalid-cast", `let x = "5" as i64;`],
    ["invalid-cast", `let x = 5 as bool;`],
    ["invalid-cast", `let x = 2.5 as char;`],
    ["invalid-cast", `let x = vec![1] as i64;`],
    ["invalid-cast", `let x = P { x: 1, name: "" } as i64;`],
    ["type-mismatch", `let x = int(vec![1]);`],
    ["type-mismatch", `let x = float(true);`],
    ["type-unknown", `let x = "5".parse().unwrap();`],
    ["deref", `let x = 5; let y = *x;`],
  ],
  "format strings take the values they are given": [
    ["format", `println!("{} {}", 1);`],
    ["format", `println!("{}", 1, 2);`],
    ["format", `println!("a", 1);`],
    ["format", `println!("{");`],
    ["format", `let s = format!();`],
    ["format", `println!(5, 6);`],
    ["format", `println!("{}", |x: i64| x);`],
    ["format", `panic!("{} {}", 1);`],
    ["format", `assert!(true, "{}");`],
  ],
  "types are known": [
    ["unknown-type", `let x: Foo = 5;`],
    ["unknown-type", `let x: Vec<Foo> = vec![];`],
    ["unknown-type", `let x: Option<Strin> = None;`],
    ["type-arguments", `let x: Vec<i64, i64> = vec![];`],
    ["uninitialised", `let x: i64; println!("{}", x);`],
    ["type-unknown", `let f = |x| x.len(); println!("{}", 1);`],
  ],
};

/** The same for whole programs: signatures, traits, generics. */
const WRONG_ITEMS: [string, string][] = [
  ["return-type", `fn f() -> i64 { "a" }`],
  ["return-type", `fn f() -> i64 { 5; }`],
  ["return-type", `fn f() -> i64 { return "a"; }`],
  ["return-type", `fn f() -> i64 { return; }`],
  ["return-type", `fn f() -> i64 { if true { return 1; } }`],
  ["return-type", `fn f() -> P { 5 }`],
  ["return-type", `fn f() -> i64 { P { x: 1, name: "" } }`],
  ["unknown-type", `fn f(x: Foo) -> i64 { 1 }`],
  ["unknown-type", `fn f() -> Foo { 1 }`],
  ["unknown-type", `struct A { x: Foo }`],
  ["unknown-type", `enum F { A(Foo) }`],
  ["unknown-type", `impl Foo { fn a(&self) -> i64 { 1 } }`],
  ["type-mismatch", `const X: i64 = "a";`],
  ["duplicate-definition", `fn f() -> i64 { 1 }\nfn f() -> i64 { 2 }`],
  ["duplicate-definition", `struct A { x: i64 }\nstruct A { y: i64 }`],
  ["duplicate-definition", `struct A { x: i64, x: str }`],
  ["duplicate-definition", `enum F { A, A }`],
  ["duplicate-definition", `const X: i64 = 1;\nconst X: i64 = 2;`],
  ["duplicate-definition", `fn f(a: i64, a: i64) -> i64 { a }`],
  ["duplicate-definition", `impl P { fn q(&self) -> i64 { 1 } fn q(&self) -> i64 { 2 } }`],
  ["duplicate-definition", `impl Show for P { fn show(&self) -> str { "" } }`],
  ["unknown-trait", `struct A { x: i64 }\nimpl Shw for A { fn show(&self) -> str { "" } }`],
  ["missing-trait-method", `struct A { x: i64 }\nimpl Show for A { }`],
  ["trait-signature", `struct A { x: i64 }\nimpl Show for A { fn show(&self) -> i64 { 1 } }`],
  ["trait-signature", `struct A { x: i64 }\nimpl Show for A { fn show(&self, n: i64) -> str { "" } }`],
  ["trait-signature", `struct A { x: i64 }\nimpl Show for A { fn show() -> str { "" } }`],
  ["trait-signature", `struct A { x: i64 }\nimpl Show for A { fn show(&self) -> str { "" } fn extra(&self) -> i64 { 1 } }`],
  ["type-mismatch", `fn f(s: Show) -> str { s.show() }\nfn g() -> str { f(5) }`],
  ["type-mismatch", `struct B<T> { v: T }\nfn f(b: B<i64>) -> i64 { b.v }\nfn g() -> i64 { f(B { v: "a" }) }`],
  ["type-mismatch", `struct B<T> { a: T, b: T }\nfn g() -> i64 { let b = B { a: 1, b: "x" }; 1 }`],
  ["type-mismatch", `fn same<T>(a: T, b: T) -> T { a }\nfn g() -> i64 { same(1, "a") }`],
  ["return-type", `fn first<T>(v: Vec<T>) -> T { v[0] }\nfn g() -> i64 { first(vec!["a"]) }`],
  ["operand-type", `fn add(a, b) { a + b }\nfn g() -> i64 { add(1, "a") }`],
  ["unknown-method", `fn size<T>(v: T) -> i64 { v.width() }\nfn g() -> i64 { size(5) }`],
  ["try-type", `fn f() -> i64 { let x = res(true)?; x }`],
  ["try-type", `fn f() -> Option<i64> { let x = res(true)?; Some(x) }`],
  ["type-mismatch", `fn apply(f, x: i64) -> i64 { f(x) + 1 }\nfn g() -> i64 { apply(|s: str| s.len(), 1) }`],
  ["contract-type", `fn f(x: i64) -> i64 requires { x + 1 } { x }`],
  ["operand-type", `fn f(x: i64) -> str ensures { result > 0 } { "a" }`],
  ["await-non-future", `async fn f() -> i64 { let x = 5.await; x }`],
  // code that never runs has types as well
  ["return-type", `fn f() -> i64 { return 1; "a" }`],
  ["type-mismatch", `fn f() -> i64 { let b: bool = { return 1; 5 }; 2 }`],
  ["cond-type", `fn f() -> i64 { let c = { return 1; 0 }; if c { 1 } else { 2 } }`],
  ["pattern-type", `fn f() -> i64 { match { return 1; 5 } { "a" => 1, _ => 2 } }`],
  ["return-type", `fn f(b: bool) -> i64 { let c = b && { return 1; true }; }`],
  ["return-type", `fn f(b: bool) -> i64 { if b { return 1; } }`],
  ["return-type", `fn f(b: bool) -> i64 { let g = || { return 1; 2 }; }`],
  ["return-type", `fn f(b: bool) -> i64 { while b { return 1; } }`],
  // two things of one name: nothing is picked silently
  ["duplicate-definition", `trait Tell { fn show(&self) -> str { "tell" } }\nimpl Tell for P { }`],
  ["duplicate-definition", `trait Name { fn len2(&self) -> i64 { 1 } }\nimpl P { fn len2(&self) -> i64 { 2 } }\nimpl Name for P { }`],
  ["unknown-function", `mod a { fn f() -> i64 { 1 } }\nmod b { fn f() -> i64 { 2 } }\nfn g() -> i64 { f() }`],
  ["unknown-function", `mod a { fn f() -> i64 { 1 } }\nfn g() -> i64 { c::f() }`],
  // a function that needs code for one more type each time it runs
  ["too-many-types", `fn nest<T>(x: T, n: i64) -> i64 { if n == 0 { 0 } else { nest(Some(x), n - 1) } }\nfn g() -> i64 { nest(1, 3) }`],
  ["too-many-types", `fn grow(x, n: i64) { if n == 0 { 1 } else { grow(vec![x], n - 1) } }\nfn g() -> i64 { grow(1, 3) }`],
  ["too-many-types", `fn two<T>(x: T, n: i64) -> i64 { if n == 0 { 0 } else if n > 5 { two(Some(x), n - 1) } else { two(vec![x], n - 1) } }\nfn g() -> i64 { two(1, 9) }`],
  ["too-many-types", `fn ping<T>(x: T, n: i64) -> i64 { if n == 0 { 0 } else { pong(vec![x], n) } }\nfn pong<T>(x: T, n: i64) -> i64 { ping(x, n - 1) }\nfn g() -> i64 { ping(1, 3) }`],
  // only a struct says at run time which type it is, and there is no code for a type that is not known
  ["type-mismatch", `impl Show for i64 { fn show(&self) -> str { "" } }\nfn g() -> str { let s: Show = 5; s.show() }`],
  ["unsupported", `trait Put { fn put<T>(&self, x: T) -> str; }\nstruct S { x: i64 }\nimpl Put for S { fn put<T>(&self, x: T) -> str { format!("{}", x) } }\nfn g(p: Put) -> str { p.put(1) }`],
];

const errorsOf = (src: string) => {
  const r = compileSource(src);
  return [...(r.parseError ? [{ code: "syntax", msg: r.parseError.msg }] : []), ...r.compilerErrors, ...r.diagnostics.filter((d) => d.level === "error")] as { code?: string; msg: string }[];
};
const codesOf = (src: string) => errorsOf(src).map((e) => e.code ?? "compiler");

describe("programs that make no sense do not compile", () => {
  for (const [title, list] of Object.entries(WRONG)) {
    test(title, () => {
      for (const [code, body] of list) expect({ body, codes: codesOf(`${P}fn main() { ${body} }`) }).toEqual({ body, codes: [code] });
    });
  }
  test("wrong declarations", () => {
    for (const [code, items] of WRONG_ITEMS) expect({ items, codes: codesOf(`${P}${items}\nfn main() { }`) }).toEqual({ items, codes: [code] });
  });
});

describe("programs that make sense run", () => {
  const out = (name: string) => runSource(readFileSync(join(import.meta.dir, "fixtures", `${name}.ht`), "utf8")).stdout.trim().split("\n");

  test("types nobody wrote down are worked out", () => {
    expect(out("native_types")).toEqual([
      "3 3.5 ab", 'Some(7) Some("x") None', "one 1", "18 hey!!", "ppp;dotdotdot;", 'Ok(2) Err("no")', 'Some("got 1") None', "big mid small", "3628800 5",
      "2 Some(2.5) 1", "a=3 b=1 c=1 ", "many 2", "none", "few 0", '["fig", "pear", "apple"] Some(5)', "[1, 9, 25] 35", "2.5 over", "42 3.5", "1 in true",
      "3 300", "[[0, 0, 0], [0, 0, 5]]", "10", "é true", "42",
    ]);
  });
  test("a generic function has its own code for each set of types", () => {
    expect(out("native_generics")).toEqual([
      "2 97 1 7", "44 255 233", "false -2 250", "3 3.5 -3 -1.5", "false 2", "Some(12) Some(1.5) Some(true) None", "3 ab 4 8 xyxy", "18 a!! true", "9 c 1.5", "2 0 1", "6 0.75",
      "<1> <a> <[Some(1.5)]>", "5 y 2.5", "2 1", "3 3.5", "3 4 6", "odd 1 even z", '3 [1, 2, 3] 2 ["a", "b"]', "4 3 9", "hello int 3, bool!, hello me., hello shape",
      "W(1), hello W(1); W(a), hello W(a); unit 3, own; 1&2.5, hello 1&2.5; k&true, hello k&true; W(c), hello W(c); ", 'Wrapper { v: 7 } Pair { 0: 1, 1: "z" } true false',
    ]);
  });
  test("messages about a generic function are said once, with the types that they are about", () => {
    const said = (src: string) => { const r = compileSource(src); return [...r.diagnostics.map((d) => `${d.line} ${d.msg}`), ...r.obligations.map((o) => `${o.line} ${o.status} ${o.kind}: ${o.msg}`)]; };
    expect(said(`fn dup<T>(x: T) -> Vec<T> { let a = x; let b = x; vec![a, b] }\nfn main() { let v = dup(1); let w = dup("a"); println!("{} {}", len(v), len(w)); }`)).toEqual(["1 use of moved value: x (in `dup` called with `str`)"]);
    // the same for all of them
    expect(said(`fn dup<T>(x: T) -> i64 { let unused = 1; let a = x; let b = x; 1 }\nfn main() { println!("{}", dup("a") + dup(vec![1])); }`)).toEqual(["1 use of moved value: x", "1 unused variable unused", "1 unused variable a", "1 unused variable b", "2 unknown overflow: `+` result may overflow i64"]);
    expect(said(`fn add(a, b) { a + b }\nfn at<T>(v: Vec<T>, i: i64) -> T { v[i] }\nfn main() { println!("{} {} {} {}", add(1, 2), add(1.5, 2.5), at(vec![1], 0), at(vec!["a"], 0)); }`))
      .toEqual(["1 unknown overflow: `+` result may overflow i64 (in `add` called with `i64`, `i64`)", "2 unknown index: index may be out of bounds"]);
    // a call that breaks the contract with one type only
    expect(said(`fn f<T>(x: T) -> i64 requires { x as i64 > 0 } { 10 / (x as i64) }\nfn g<T>(x: T, y: T) -> T { 7 / 2; x / y }\nfn main() { println!("{} {} {} {}", f(5), f(2.5), g(1, 0), g(1.5, 0.0)); }`).filter((s) => !s.includes("proved")))
      .toEqual(["2 unknown division: divisor may be zero (in `g` called with `i64`, `i64`)"]);
  });
  test("a name means the innermost thing it is bound to", () => {
    expect(out("native_names")).toEqual(["-500 2", "15", "1 6", "0 1 2 ", "7 5 3", "P3P3P3 Q4Q4Q4", "P5Q6", "2", "3 5050", "inner", "3", "1 2 3 10 20 6 301", "5 [3, 4]", "1 2 3 2 3", "ab cd"]);
  });
  test("one order for numbers, text, tuples and options", () => {
    expect(out("native_order")).toEqual([
      "Some(3) Some(1) Some(9)", "None None None None", '1q 9a 9z 10b', '[None, Some(1), Some(3)] b', "[9, 5, 5, 2, 2] 9",
      '["Z", "a", "ab", "\uFFFD", "😀"] a b', "Some(-1) None", "[false, true, true] 12",
    ]);
  });
});

test("a syntax error names the file, the line and the column", () => {
  const dir = mkdtempSync(join(tmpdir(), "hattele-syntax-"));
  try {
    writeFileSync(join(dir, "a.ht"), "mod b;\nfn main() { }\n");
    writeFileSync(join(dir, "b.ht"), "fn f() {\n    let x = (1;\n}\n");
    const run = (...args: string[]) => spawnSync(process.execPath, ["run", join(import.meta.dir, "..", "src", "cli.ts"), ...args, "a.ht"], { encoding: "utf8", cwd: dir });
    const r = run("run");
    expect([r.status, r.stderr.trim()]).toEqual([1, "b.ht:2:15: error: expected ')' but found ';'"]);
    expect(JSON.parse(run("check", "--json").stdout).parseError).toEqual({ msg: "expected ')' but found ';'", line: 2, col: 15, file: "b.ht" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30000);

test("every diagnostic code is listed and documented", () => {
  const root = join(import.meta.dir, ".."), read = (f: string) => readFileSync(join(root, f), "utf8");
  const spec = read("docs/SPEC.md");
  const used = new Set<string>();
  for (const f of ["types", "patterns", "checker", "lower", "flow", "lsp"]) for (const m of read(`src/${f}.ts`).matchAll(/"([a-z]+(?:-[a-z]+)+|arity|format|deref|uninitialised|unsupported)"(?=\)|, (?:cx\.)?b\)|, source)/g)) used.add(m[1]);
  expect([...used].filter((c) => !DIAGNOSTIC_CODES.includes(c))).toEqual([]);
  expect(DIAGNOSTIC_CODES.filter((c) => !new RegExp(`[ \`]${c}[ \`]`).test(spec))).toEqual([]);
  expect(used.size).toBeGreaterThan(45);
});
