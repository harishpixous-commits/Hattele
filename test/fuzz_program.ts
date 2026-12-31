// Random programs that every backend has to run the same way.
//
// Control flow (`return`, `break`, `continue`, `?`, blocks, `if`, `match`, loops, assignments) stands
// wherever an expression may stand, names are shadowed, variables are shared with closures. Every step
// prints a number, so that the output shows the order of evaluation and not only the final values.
// Generic functions do the same with values of a type `T`, and are called with numbers, truth values,
// options, tuples and floats.
//
// The programs always end: each loop has a counter, a function calls itself only while `n > 0`, and
// numbers stay small. With `traps` they also divide, index and unwrap without looking first.
//
// With `rust` the same program is written for rustc: `String` for `str`, `usize` for an index. What it
// prints there is what it has to print here. The borrow checker of Rust refuses some of the functions
// (a closure that shares a variable); `skip` leaves those out.

export interface FuzzOptions { functions?: number; size?: number; traps?: boolean; rust?: boolean; skip?: Set<number> }

export const fuzzProgram = (seed: number, opts: FuzzOptions = {}): string => new Gen(seed, opts).program();

const PRELUDE = `enum E { A, B(i64), C { x: i64, y: bool }, D(i64, bool) }
struct P { a: i64, b: bool, v: Vec<i64> }
impl P {
    fn sum(&self) -> i64 { self.a + self.v[0] }
    fn add(&mut self, k: i64) -> i64 { self.a = (self.a + k) % 1000; self.a }
}
fn t(k: i64, v: i64) -> i64 { print!("{}:{} ", k, v); v % 1000 }
fn b(k: i64, v: bool) -> bool { print!("{}:{} ", k, v); v }
fn o(k: i64, v: i64) -> Option<i64> { print!("o{} ", k); if v % 3 == 0 { None } else { Some(v % 1000) } }
fn r(k: i64, v: i64) -> Result<i64, str> { print!("r{} ", k); if v % 4 == 1 { Err(format!("e{}", v % 1000)) } else { Ok(v % 1000) } }
fn e(k: i64, v: i64) -> E {
    print!("e{} ", k);
    match v.rem_euclid(5) { 0 => E::A, 1 | 2 => E::B(v % 1000), 3 => E::C { x: v % 1000, y: v > 0 }, _ => E::D(v % 1000, v % 2 == 0) }
}
fn s(k: i64, v: i64) -> str { print!("s{} ", k); format!("<{}>", v % 1000) }
fn ix(v: i64) -> i64 { v.rem_euclid(3) }
fn lo(v: i64) -> i64 { v.rem_euclid(3) }
fn m(a: i64, b: i64, c: i64) -> i64 { (a + b * 3 - c) % 1000 }
fn set(p: &mut i64, k: i64) -> i64 { *p = k % 1000; *p + 1 }
struct Two<T> { l: T, r: T }
impl<T: Copy> Two<T> { fn one(&self, c: bool) -> T { if c { self.l } else { self.r } } }
fn two<T: Copy>(l: T, r: T) -> Two<T> { Two { l: l, r: r } }
`;

const inRust = (text: string) => `#![allow(warnings)]\nuse std::fmt::Debug;\n${text}`.replace(/\bstr\b/g, "String").replace("fn ix(v: i64) -> i64 { v.rem_euclid(3) }", `fn ix(v: i64) -> usize { v.rem_euclid(3) as usize }
fn len(s: String) -> usize { s.chars().count() }
fn min(a: i64, b: i64) -> i64 { a.min(b) }
fn max(a: i64, b: i64) -> i64 { a.max(b) }`);

type Kind = "int" | "bool" | "any";
type Ret = "i64" | "Option<i64>" | "Result<i64, str>" | "closure" | "T";
interface Scope { ints: string[]; bools: string[]; /** variables of the type `T` */ anys: string[]; muts: string[]; fns: string[] }
const LISTS = ["ints", "bools", "anys", "muts"] as const;
interface Ctx {
  ret: Ret;
  /** writes what the innermost loop's `break` carries; null = there is no loop to leave */
  loop: null | "unit" | ((c: Ctx, d: number) => string);
  /** how many loops are around this place */
  loops: number;
}

const NAMES = ["a", "b2", "c", "d", "x", "y"];

class Gen {
  private state: number;
  private tag = 0;
  private uid = 0;
  private budget = 0;
  private self = "";
  /** > 0 inside the head of an `if`, `while` or `match`, where a struct literal may not stand */
  private head = 0;
  /** so many generic functions can be called: one calls only those before it */
  private known = 0;
  private scope: Scope = { ints: [], bools: [], anys: [], muts: [], fns: [] };

  constructor(seed: number, private opts: FuzzOptions) { this.state = seed >>> 0; }

  // ---- choices ----
  private rnd(n: number): number {
    let z = (this.state = (this.state + 0x6d2b79f5) >>> 0);
    z = Math.imul(z ^ (z >>> 15), z | 1);
    z ^= z + Math.imul(z ^ (z >>> 7), z | 61);
    return Math.floor((((z ^ (z >>> 14)) >>> 0) / 4294967296) * n);
  }
  private chance(percent: number): boolean { return this.rnd(100) < percent; }
  private pick<T>(list: T[]): T { return list[this.rnd(list.length)]; }
  private step(): number { return ++this.tag; }

  // ---- names ----
  private scoped<T>(make: () => T): T {
    const old = this.scope;
    this.scope = { ints: [...old.ints], bools: [...old.bools], anys: [...old.anys], muts: [...old.muts], fns: [...old.fns] };
    try { return make(); } finally { this.scope = old; }
  }
  /** `name` now means a new variable; whatever it meant before is hidden. */
  private bind(name: string, kind: Kind, mut = false): string {
    const sc = this.scope;
    for (const k of LISTS) sc[k] = sc[k].filter((n) => n !== name);
    sc[`${kind}s`].push(name);
    if (mut) sc.muts.push(name);
    return name;
  }
  private target(kind: Kind): string | null {
    const all = this.scope.muts.filter((n) => this.scope[`${kind}s`].includes(n));
    return all.length ? this.pick(all) : null;
  }
  private inHead<T>(make: () => T): T { this.head++; try { return make(); } finally { this.head--; } }

  // ---- numbers ----
  private leaf(): string {
    switch (this.rnd(8)) {
      case 0: case 1: return String(this.rnd(10));
      case 2: return `t(${this.step()}, ${this.pick(this.scope.ints)})`;
      case 3: return "w.a";
      case 4: return `v[ix(${this.pick(this.scope.ints)})]`;
      default: return this.pick(this.scope.ints);
    }
  }

  private int(c: Ctx, d: number): string {
    if (d <= 0 || --this.budget < 0) return this.leaf();
    const sub = () => this.int(c, d - 1), flag = () => this.bool(c, d - 1), k = this.step();
    if (this.opts.traps && this.chance(8)) {
      switch (this.rnd(5)) {
        case 0: return `(${sub()} / ${sub()})`;
        case 1: return `(${sub()} % ${sub()})`;
        case 2: return this.opts.rust ? `v[(${sub()}) as usize]` : `v[${sub()}]`;
        case 3: return `o(${k}, ${sub()}).unwrap()`;
        default: return `r(${k}, ${sub()}).expect("r${k}")`;
      }
    }
    switch (this.rnd(33)) {
      case 0: case 1: return `t(${k}, ${sub()})`;
      case 30: case 31: return this.ask(c, d, sub) ?? sub();
      case 32: { const x = this.ask(c, d, () => this.pick(["1.5", "0.25", "-2.75"])); return x ? `((${x} * 4.0) as i64)` : sub(); }
      case 2: case 3: return `((${sub()} ${this.pick(["+", "-", "*"])} ${sub()}) % 1000)`;
      case 4: return `(${sub()} ${this.pick(["/", "%"])} ${1 + this.rnd(9)})`;
      case 5: case 6: return `(${this.ifElse(c, d, (c2, d2) => this.int(c2, d2))})`;
      case 7: case 8: case 9: return `(${this.match(c, d, (c2, d2) => this.int(c2, d2))})`;
      case 10: case 11: return this.block(c, d, () => this.int(c, d - 1));
      case 12: return c.loops < 2 ? this.loop(c, d, (c2, d2) => this.int(c2, d2)) : sub();
      case 13: return `m(${sub()}, ${sub()}, ${sub()})`;
      case 14: case 15: return `{ ${this.assign(c, d)}; ${this.leaf()} }`;
      case 16: return `(${sub()}, ${flag()}).0`;
      case 17: return this.scope.fns.length ? `${this.pick(this.scope.fns)}(${sub()})` : `max(${sub()}, ${sub()})`;
      case 18: return this.head ? `vec![${sub()}, ${sub()}, ${sub()}][ix(${sub()})]` : `P { b: ${flag()}, v: vec![${sub()}, ${sub()}], a: ${sub()} }.${this.pick(["a", "sum()", "v[1]"])}`;
      case 19: case 20:
        if (c.ret === "Option<i64>") return `o(${k}, ${sub()})?`;
        if (c.ret === "Result<i64, str>") return `r(${k}, ${sub()})?`;
        return `o(${k}, ${sub()}).unwrap_or(${sub()})`;
      case 21: case 22: { const out = this.leave(c, d); return this.chance(50) ? `(if ${this.inHead(flag)} { ${out} } else { ${sub()} })` : `{ if ${this.inHead(flag)} { ${out}; } ${sub()} }`; }
      case 23: { const x = this.target("int"); return x ? `set(&mut ${x}, ${this.scoped(() => { this.hide(x); return this.int(c, d - 1); })})` : sub(); }
      case 24: return `w.add(${this.scoped(() => this.plain())})`;
      case 25: { const x = this.pick(NAMES); return `o(${k}, ${sub()}).map(|${x}| ${this.scoped(() => { this.bind(x, "int"); return this.int({ ret: "closure", loop: null, loops: 9 }, d - 1); })}).unwrap_or(${sub()})`; }
      case 26: return `min(${sub()}, ${sub()})`;
      case 27: return this.opts.rust ? `i64::abs(${sub()})` : `(${sub()}).abs()`;
      case 28: return this.again(c, d);
      default: return `(len(s(${k}, ${sub()})) as i64)`;
    }
  }
  /** A generic function, called with two values that `make` writes. */
  private ask(c: Ctx, d: number, make: () => string): string | null {
    if (!this.known) return null;
    return `q${this.rnd(this.known)}(${this.rnd(3)}, ${make()}, ${make()}, ${this.bool(c, d - 1)})`;
  }
  /** A value of the type `T` of the generic function. */
  private any(c: Ctx, d: number): string {
    if (d <= 0 || --this.budget < 0) return this.pick(this.scope.anys);
    const sub = () => this.any(c, d - 1), flag = () => this.bool(c, d - 1), num = () => this.int(c, d - 1), k = this.step();
    switch (this.rnd(18)) {
      case 0: case 1: return `(${this.ifElse(c, d, (c2, d2) => this.any(c2, d2))})`;
      case 2: case 3: return `(${this.match(c, d, (c2, d2) => this.any(c2, d2))})`;
      case 4: return this.block(c, d, () => this.any(c, d - 1));
      case 5: return c.loops < 2 ? this.loop(c, d, (c2, d2) => this.any(c2, d2)) : sub();
      case 6: return `(${num()}, ${sub()}, ${flag()}).1`;
      case 7: return this.opts.rust ? `vec![${sub()}, ${sub()}][(ix(${num()}) % 2) as usize]` : `vec![${sub()}, ${sub()}][ix(${num()}) % 2]`;
      case 8: return `Some(${sub()}).unwrap_or(${sub()})`;
      case 9: return `o(${k}, ${num()}).map(|_| ${this.pick(this.scope.anys)}).unwrap_or(${sub()})`;
      case 10: { const x = this.target("any"); return x ? `{ ${x} = ${sub()}; ${x} }` : sub(); }
      case 11: return this.head ? sub() : `Two { r: ${sub()}, l: ${sub()} }.${this.pick(["l", "r", `one(${flag()})`])}`;
      case 12: return `two(${sub()}, ${sub()}).one(${flag()})`;
      case 13: return this.ask(c, d, sub) ?? sub();
      case 14: { const x = this.ask(c, d, () => this.pick([() => `Some(${sub()})`, () => "None"])()); return x ? `${x}.unwrap_or(${sub()})` : sub(); }
      case 15: { const x = this.ask(c, d, () => `(${sub()}, ${num()})`); return x ? `${x}.0` : sub(); }
      case 16: return c.loops || c.ret === "closure" ? sub() : `(if n > 0 { ${this.self}(n - 1, ${sub()}, ${sub()}, ${flag()}) } else { ${sub()} })`;
      default: return `{ if ${this.inHead(flag)} { ${this.leave(c, d)}; } ${sub()} }`;
    }
  }
  /** A number that neither changes nor leaves anything. */
  private plain(): string { return this.chance(50) ? String(this.rnd(10)) : this.pick(this.scope.ints); }
  /** `name` is lent out: nothing in this scope may use it. */
  private hide(name: string) {
    const sc = this.scope;
    for (const k of LISTS) sc[k] = sc[k].filter((n) => n !== name);
    sc.fns = [];
    if (!sc.ints.length) sc.ints.push("n");
  }
  /** The function calls itself. */
  private again(c: Ctx, d: number): string {
    if (c.loops || c.ret === "closure" || c.ret === "T") return this.leaf();
    const call = `${this.self}(n - 1, ${this.int(c, d - 1)}, ${this.int(c, d - 1)}, ${this.bool(c, d - 1)})`;
    return `(if n > 0 { ${call}${c.ret === "i64" ? "" : this.chance(50) ? "?" : ".unwrap_or(4)"} } else { ${this.int(c, d - 1)} })`;
  }

  // ---- truth values ----
  private bool(c: Ctx, d: number): string {
    if (d <= 0 || --this.budget < 0) return this.scope.bools.length && this.chance(60) ? this.pick(this.scope.bools) : `${this.pick(this.scope.ints)} ${this.pick(["<", ">", "==", "!="])} ${this.rnd(6)}`;
    const sub = () => this.bool(c, d - 1), num = () => this.int(c, d - 1), k = this.step();
    switch (this.rnd(17)) {
      case 0: case 1: case 2: return `(${num()} ${this.pick(["<", "<=", ">", ">=", "==", "!="])} ${num()})`;
      case 15: return this.ask(c, d, sub) ?? sub();
      case 16: return this.scope.anys.length ? `(${this.any(c, d - 1)} ${this.pick(["==", "!="])} ${this.any(c, d - 1)})` : sub();
      case 3: case 4: return `(${sub()} && ${sub()})`;
      case 5: case 6: return `(${sub()} || ${sub()})`;
      case 7: return `!(${sub()})`;
      case 8: return `b(${k}, ${sub()})`;
      case 9: return this.block(c, d, () => this.bool(c, d - 1));
      case 10: return `(${this.ifElse(c, d, (c2, d2) => this.bool(c2, d2))})`;
      case 11: return `(${this.match(c, d, (c2, d2) => this.bool(c2, d2))})`;
      case 12: { const x = this.target("bool"); return x ? `{ ${x} = ${sub()}; ${x} }` : sub(); }
      case 13: return `o(${k}, ${num()}).is_some()`;
      default: return `{ if ${this.inHead(sub)} { ${this.leave(c, d)}; } ${sub()} }`;
    }
  }

  // ---- blocks, choices, loops ----
  /** `return`, `break` or `continue`, whichever may stand here. */
  private leave(c: Ctx, d: number): string {
    if (c.loop && this.chance(70)) {
      if (this.chance(50)) return "continue";
      return c.loop === "unit" ? "break" : `break ${c.loop(c, d - 1)}`;
    }
    return `return ${this.answer(c, d - 1)}`;
  }
  /** A value of the function's own result type. */
  private answer(c: Ctx, d: number): string {
    const num = () => this.int(c, d - 1), k = this.step();
    if (c.ret === "T") return this.any(c, d - 1);
    if (!c.loops && c.ret !== "closure" && this.chance(25)) return `if n > 0 { ${this.self}(n - 1, ${num()}, ${num()}, ${this.bool(c, d - 1)}) } else { ${this.answer(c, d - 1)} }`;
    switch (c.ret) {
      case "Option<i64>": return this.pick([() => `Some(${num()})`, () => `o(${k}, ${num()})`, () => "None"])();
      case "Result<i64, str>": return this.pick([() => `Ok(${num()})`, () => `r(${k}, ${num()})`, () => `Err(s(${k}, ${num()}))`])();
      default: return num();
    }
  }
  private block(c: Ctx, d: number, tail: () => string): string {
    return this.scoped(() => `{ ${this.stmts(c, d - 1, 2)} ${tail()} }`);
  }
  private ifElse(c: Ctx, d: number, value: (c: Ctx, d: number) => string): string {
    const arm = () => this.chance(12) ? this.leave(c, d) : this.chance(30) ? this.stmts(c, d - 1, 1) + " " + value(c, d - 1) : value(c, d - 1);
    const head = this.inHead(() => this.bool(c, d - 1));
    const more = this.chance(20) ? ` else if ${this.inHead(() => this.bool(c, d - 1))} { ${this.scoped(() => value(c, d - 1))} }` : "";
    return `if ${head} { ${this.scoped(arm)} }${more} else { ${this.scoped(() => value(c, d - 1))} }`;
  }
  private match(c: Ctx, d: number, value: (c: Ctx, d: number) => string): string {
    const k = this.step(), arms: string[] = [];
    const arm = (pat: string, binds: [string, Kind][] = [], sure = false) => this.scoped(() => {
      for (const [n, kind] of binds) this.bind(n, kind);
      const guard = !sure && this.chance(35) ? ` if ${this.bool(c, d - 1)}` : "";
      const body = this.chance(15) ? this.leave(c, d) : this.chance(25) ? `{ ${this.stmts(c, d - 1, 2)} ${value(c, d - 1)} }` : value(c, d - 1);
      arms.push(`${pat}${guard} => ${body}`);
    });
    const x = this.pick(NAMES), y = this.pick(NAMES.filter((n) => n !== x));
    const some = (make: (() => void)[], n: number) => { for (let i = 0; i < n; i++) this.pick(make)(); };
    const rest = () => arm(this.pick(["_", "other"]), [], true);
    let on: string;
    switch (this.rnd(5)) {
      case 0:
        on = `${this.inHead(() => this.int(c, d - 1))} % 12`;
        some([() => arm(String(this.rnd(6))), () => arm(`${this.rnd(4)} | ${4 + this.rnd(4)}`), () => arm(`${this.rnd(5)}..=${5 + this.rnd(5)}`), () => arm(`${x} if ${x} > ${this.rnd(8)}`, [[x, "int"]], true)], 1 + this.rnd(3));
        if (this.chance(50)) arm("_", [], true); else arm(x, [[x, "int"]], true);
        break;
      case 1:
        on = `e(${k}, ${this.inHead(() => this.int(c, d - 1))})`;
        some([() => arm("E::A"), () => arm(`E::B(${x})`, [[x, "int"]]), () => arm(`E::B(${x}) | E::C { x: ${x}, .. }`, [[x, "int"]]), () => arm("E::B(1) | E::A"),
          () => arm("E::C { x, y }", [["x", "int"], ["y", "bool"]]), () => arm(`E::C { y: ${y}, x: ${x} }`, [[x, "int"], [y, "bool"]]), () => arm(`E::D(${x}, true)`, [[x, "int"]]),
          () => arm(`E::D(${x}, ${y})`, [[x, "int"], [y, "bool"]]), () => arm("E::D(_, false) | E::A")], 1 + this.rnd(4));
        rest();
        break;
      case 2:
        { const make = () => `o(${this.step()}, ${this.inHead(() => this.int(c, d - 1))})`; on = (this.chance(30) && this.inHead(() => this.ask(c, d, make))) || make(); }
        some([() => arm(`Some(${x})`, [[x, "int"]]), () => arm(`Some(${this.rnd(5)})`), () => arm("None"), () => arm(`Some(1) | Some(2)`), () => arm(`Some(3..=9) | None`)], this.rnd(3));
        arm(`Some(${x})`, [[x, "int"]], true); arm("None", [], true);
        break;
      case 3:
        on = `r(${k}, ${this.inHead(() => this.int(c, d - 1))})`;
        some([() => arm(`Ok(${x})`, [[x, "int"]]), () => arm(`Ok(${this.rnd(5)})`), () => arm(`Err(_)`)], this.rnd(3));
        arm(`Ok(${x})`, [[x, "int"]], true); arm("Err(_)", [], true);
        break;
      default:
        { const make = () => `(${this.inHead(() => this.int(c, d - 1))} % 4, ${this.inHead(() => this.bool(c, d - 1))})`; on = (this.chance(30) && this.inHead(() => this.ask(c, d, make))) || make(); }
        some([() => arm(`(${this.rnd(3)}, true)`), () => arm(`(${x}, false)`, [[x, "int"]]), () => arm(`(${x}, ${y})`, [[x, "int"], [y, "bool"]]), () => arm(`(1, _) | (2, true)`)], 1 + this.rnd(3));
        if (this.chance(50)) arm("_", [], true); else arm(`(${x}, ${y})`, [[x, "int"], [y, "bool"]], true);
    }
    return `match ${on} { ${arms.join(", ")} }`;
  }
  /** A `loop` that gives a value. The counter ends it even if every other way out is skipped. */
  private loop(c: Ctx, d: number, value: (c: Ctx, d: number) => string): string {
    const g = `g${++this.uid}`, inner: Ctx = { ...c, loop: value, loops: c.loops + 1 };
    return this.scoped(() => `{ let mut ${g} = 0; loop { ${g} += 1; if ${g} > 9 { break ${value(inner, 0)}; } if ${g} > ${this.rnd(4)} { break ${value(inner, d - 1)}; } ${this.stmts(inner, d - 1, 3)} } }`);
  }

  // ---- statements ----
  private assign(c: Ctx, d: number): string {
    const q = this.chance(40) && this.target("any");
    if (q) return `${q} = ${this.any(c, d - 1)}`;
    const num = () => this.int(c, d - 1), x = this.target("int"), op = this.pick(["+=", "-="]);
    switch (this.rnd(x ? 11 : 6)) {
      case 0: return `v[ix(${num()})] = ${num()}`;
      case 1: return `v[ix(${num()})] ${op} ${num()}`;
      case 2: return `w.a = ${num()}`;
      case 3: return `w.a ${op} ${num()}`;
      case 4: return `z += ${this.opts.rust ? "&" : ""}s(${this.step()}, ${num()})`;
      case 5: return `w.v[ix(${num()}) % 2] ${op} ${num()}`;
      case 6: return `${x} *= ${num()}; ${x} %= 1000`;
      case 7: case 8: return `${x} ${op} ${num()}`;
      default: return `${x} = ${num()}`;
    }
  }
  private stmts(c: Ctx, d: number, most: number): string {
    const out: string[] = [];
    for (let i = this.rnd(most + 1); i > 0; i--) out.push(this.stmt(c, d));
    return out.join(" ");
  }
  private body(c: Ctx, d: number, most = 3): string { return this.scoped(() => `{ ${this.stmts(c, d - 1, most)} }`); }

  private stmt(c: Ctx, d: number): string {
    if (d <= 0 || --this.budget < 0) return `t(${this.step()}, ${this.pick(this.scope.ints)});`;
    const num = () => this.int(c, d - 1), flag = () => this.bool(c, d - 1), k = this.step();
    const inner: Ctx = { ...c, loop: "unit", loops: c.loops + 1 };
    if (this.scope.anys.length && this.chance(20)) {
      if (this.chance(40)) return `print!("[{:?}] ", ${this.any(c, d - 1)});`;
      const v = this.any(c, d - 1), mut = this.chance(60);
      return `let ${mut ? "mut " : ""}${this.bind(this.pick(NAMES), "any", mut)} = ${v};`;
    }
    const pick = this.rnd(24);
    if (pick >= 14 && pick <= 18 && c.loops >= 2) return `${this.assign(c, d)};`;
    switch (pick) {
      case 0: case 1: { const v = num(), mut = this.chance(60); return `let ${mut ? "mut " : ""}${this.bind(this.pick(NAMES), "int", mut)} = ${v};`; }
      case 2: { const v = flag(), mut = this.chance(60); return `let ${mut ? "mut " : ""}${this.bind(this.pick(NAMES), "bool", mut)} = ${v};`; }
      case 3: { const v = `(${num()}, ${flag()})`, x = this.pick(NAMES), y = this.pick(NAMES.filter((n) => n !== x)); return `let (${this.bind(x, "int")}, ${this.bind(y, "bool")}) = ${v};`; }
      case 4: { if (this.head) return `${num()};`; const v = `P { v: vec![${num()}], b: ${flag()}, a: ${num()} }`, x = this.pick(NAMES), y = this.pick(NAMES.filter((n) => n !== x)); return `let P { a: ${this.bind(x, "int")}, b: ${this.bind(y, "bool")}, .. } = ${v};`; }
      case 5: case 6: case 7: return `${this.assign(c, d)};`;
      case 8: return `print!("[{} {}] ", ${num()}, ${flag()});`;
      case 9: return `if ${this.inHead(flag)} { ${this.leave(c, d)}; }`;
      case 10: return `if ${this.inHead(flag)} ${this.body(c, d)}${this.chance(50) ? ` else ${this.body(c, d)}` : ""}`;
      case 11: case 12: return `${this.match(c, d, (c2, d2) => this.scoped(() => `{ ${this.stmts(c2, d2, 2)} }`))}`;
      case 13: {
        const f = `f${++this.uid}`, x = this.pick(NAMES), body = this.scoped(() => { this.scope.fns = []; this.bind(x, "int", false); const cc: Ctx = { ret: "closure", loop: null, loops: 9 }; return `{ ${this.stmts(cc, d - 1, 3)} ${this.int(cc, d - 1)} }`; });
        this.scope.fns.push(f);
        return `let mut ${f} = |${x}: i64| ${body};`;
      }
      case 14: { const g = `g${++this.uid}`; const cond = this.inHead(() => this.bool({ ...c, loop: null }, d - 1)); return `let mut ${g} = 0; while { ${g} += 1; ${g} < ${2 + this.rnd(4)} } && ${cond} ${this.body(inner, d)}`; }
      case 15: case 16: { const x = this.pick(NAMES), from = this.inHead(num); return `for ${x} in lo(${from})..${this.pick(["", "="])}${this.rnd(5)} ${this.scoped(() => { this.bind(x, "int"); return this.body(inner, d); })}`; }
      case 17: { const x = this.pick(NAMES); return `for ${x} in ${this.pick(["v.clone()", `vec![${this.inHead(num)}, ${this.inHead(num)}]`, "w.v.clone()"])} ${this.scoped(() => { this.bind(x, "int"); return this.body(inner, d); })}`; }
      case 18: { const g = `g${++this.uid}`; return `let mut ${g} = 0; loop { ${g} += 1; if ${g} > ${1 + this.rnd(4)} { break; } ${this.scoped(() => this.stmts(inner, d - 1, 3))} }`; }
      case 19: return `assert!(${flag()} || true, "never {}", ${num()});`;
      case 20: return `v.push(${num()}); v.pop();`;
      case 21: { const v = this.match(c, d, (c2, d2) => this.int(c2, d2)); return `let ${this.bind(this.pick(NAMES), "int")} = ${v};`; }
      case 22: return this.body(c, d);
      default: return `t(${k}, ${num()});`;
    }
  }

  // ---- the program ----
  private fn(i: number): string {
    const ret = this.pick<Ret>(["i64", "i64", "Option<i64>", "Result<i64, str>"]), c: Ctx = { ret, loop: null, loops: 0 };
    this.self = `h${i}`;
    this.budget = this.opts.size ?? 45;
    this.scope = { ints: ["n", "a", "c"], bools: ["p"], anys: [], muts: ["a", "c", "p"], fns: [] };
    const lines: string[] = [];
    for (let k = 2 + this.rnd(4); k > 0; k--) lines.push(this.stmt(c, 4));
    const tail = this.answer(c, 4);
    return `fn ${this.self}(n: i64, mut a: i64, mut c: i64, mut p: bool) -> ${this.opts.rust ? ret.replace("str", "String") : ret} {
    let mut v = vec![a % 1000, 2, 3]; let mut w = P { a: c, b: p, v: vec![4, 5] }; let mut z = ${this.opts.rust ? "String::new()" : '""'};
    ${lines.join("\n    ")}
    print!("| {:?} {:?} {} {} {} ", v, w.v, w.a, w.b, z);
    ${tail}
}`;
  }

  private generic(i: number): string {
    const c: Ctx = { ret: "T", loop: null, loops: 0 }, lines: string[] = [];
    this.self = `q${i}`;
    this.known = i;
    this.budget = (this.opts.size ?? 45) >> 1;
    this.scope = { ints: ["n"], bools: ["p"], anys: ["q", "u"], muts: ["q", "u", "p"], fns: [] };
    for (let k = 1 + this.rnd(3); k > 0; k--) lines.push(this.stmt(c, 3));
    const tail = this.any(c, 4);
    this.known = i + 1;
    const head = `fn ${this.self}<T: Copy + PartialEq + Debug>(n: i64, mut q: T, mut u: T, mut p: bool) -> T {`;
    return this.opts.skip?.has(-1 - i) ? `${head} if p { q } else { u } }` : `${head}
    let mut v = vec![n, 2, 3]; let mut w = P { a: n, b: p, v: vec![4, 5] }; let mut z = ${this.opts.rust ? "String::new()" : '""'};
    ${lines.join("\n    ")}
    print!("| {:?} {:?} {:?} {} {} ", q, u, v, w.a, z);
    ${tail}
}`;
  }

  program(): string {
    const n = this.opts.functions ?? 12, { rust, skip } = this.opts, helpers = Array.from({ length: Math.ceil(n / 3) }, (_, i) => this.generic(i)), fns = Array.from({ length: n }, (_, i) => this.fn(i));
    const runs = fns.map((_, i) => `        ${i} => { ${[`${this.rnd(3)}, ${this.rnd(20)}, ${this.rnd(9)}, true`, `2, -${1 + this.rnd(9)}, ${this.rnd(30)}, false`, `1, 0, 1, true`].map((a) => `println!("{:?}", h${i}(${a}));`).join(" ")} }`);
    const kept = (_: string, i: number) => !skip?.has(i);
    return `${rust ? inRust(PRELUDE) : PRELUDE}${helpers.join("\n")}
${fns.filter(kept).join("\n")}
fn run(k: i64) {
    match k {
${runs.filter(kept).join("\n")}
        _ => println!("no such function")
    }
}
fn main() {
    ${rust ? "let given: Vec<String> = std::env::args().skip(1).collect();" : "let given = args();"}
    if ${rust ? "given.len() > 0 { run(given[0].parse().unwrap())" : "len(given) > 0 { run(int(given[0]))"}; } else { for k in 0..${n} { run(k); } }
}
`;
  }
}
