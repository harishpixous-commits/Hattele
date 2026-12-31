// Hattele type engine: every expression gets one type, or the program is rejected.
//
// Unification with deferred constraints, in the style of Rust's checker, with four
// rules of Hattele's own:
//   - any integer type can go where another integer type is expected (the verifier
//     states a `narrowing` obligation and the value is range-checked),
//   - an integer can go where a float is expected,
//   - an omitted parameter or return type is inferred, per call for parameters,
//   - a generic function has its own copy of the code for each set of types it is used with.
// References are transparent: `&T` has the type `T`.
//
// What the engine cannot decide is an error that asks for an annotation, never silently
// accepted.
import { type Checker, collectCheckableFns, typeStr } from "./checker.ts";
import { methodFn } from "./common.ts";
import { FN_SIGS, METHOD_SIGS, FIELD_SIGS, OPAQUE_TYPES, tableOf } from "./signatures.ts";
import { placeOf } from "./parser.ts";
import { checkMatch, irrefutable } from "./patterns.ts";

export interface Interval { lo: number; hi: number }
/** Integers are exact up to 2^53 - 1 on every backend; that is the range of `i64`. */
export const I64_MIN = -(2 ** 53) + 1;
export const I64_MAX = 2 ** 53 - 1;
export const INT_RANGES: Record<string, Interval> = {
  i8: { lo: -128, hi: 127 }, i16: { lo: -32768, hi: 32767 }, i32: { lo: -(2 ** 31), hi: 2 ** 31 - 1 },
  i64: { lo: I64_MIN, hi: I64_MAX }, u8: { lo: 0, hi: 255 }, u16: { lo: 0, hi: 65535 },
  u32: { lo: 0, hi: 2 ** 32 - 1 }, u64: { lo: 0, hi: I64_MAX }, usize: { lo: 0, hi: I64_MAX }, isize: { lo: I64_MIN, hi: I64_MAX },
};

export interface TVar { v: true; ref: Ty | null; lit: boolean; cls: number }
export interface TCon { v: false; n: string; a: Ty[] }
export type Ty = TVar | TCon;

export const con = (n: string, a: Ty[] = []): TCon => ({ v: false, n, a });
export const fresh = (cls = 0, lit = false): TVar => ({ v: true, ref: null, lit, cls });
const I64 = con("i64"), F64 = con("f64"), BOOL = con("bool"), CHAR = con("char"), STR = con("str"), USIZE = con("usize");
const UNIT = con("("), NEVER = con("!"), ANY = con("?");
const vec = (t: Ty) => con("Vec", [t]);

/** Classes a type variable can be restricted to. */
const C = { NUM: 1, INT: 2, ORD: 4, EQ: 8, KEY: 16, LEN: 32, TEXT: 64, CMP: 128, TOINT: 256, TOFLOAT: 512, SHOW: 1024 } as const;
const CLASS_LETTER: Record<string, number> = { N: C.NUM, M: C.NUM, I: C.INT, J: C.INT, O: C.ORD, X: C.ORD, Q: C.EQ, K: C.KEY, L: C.LEN, P: C.TEXT, Y: C.CMP, W: C.TOINT, F: C.TOFLOAT, Z: C.SHOW };
const CLASS_NAME: [number, string][] = [
  [C.NUM, "a number"], [C.INT, "an integer"], [C.ORD, "a type with an order"], [C.EQ, "a type that can be compared"], [C.KEY, "a type that can be a key"],
  [C.LEN, "a value with a length"], [C.TEXT, "`str` or `char`"], [C.CMP, "an integer or `bool`"],
  [C.TOINT, "a number, `str`, `char` or `bool`"], [C.TOFLOAT, "a number or `str`"], [C.SHOW, "a printable value"],
];

const isInt = (n: string) => n in INT_RANGES;
const isFloat = (n: string) => n === "f64" || n === "f32";
const isNum = (n: string) => isInt(n) || isFloat(n);
/** What a cast has to do: nothing (`same`), convert an `int`, `float`, `bool` or `char` to a number, or make text (`other`). */
export function castForm(from: string, to: string): string {
  const F = INT_RANGES[from], T = INT_RANGES[to];
  if (F && T ? T.lo <= F.lo && F.hi <= T.hi : from === to || (isFloat(from) && isFloat(to))) return "same";
  return to === "str" ? "other" : F ? "int" : isFloat(from) ? "float" : from === "bool" || from === "char" ? from : "other";
}
/** `!` turns a `bool` around and flips the bits of an integer: `-1 - x`, or `max - x` where there is no sign. */
const notForm = (t: string): string => (!isInt(t) ? "bool" : INT_RANGES[t].lo < 0 ? "bits" : String(INT_RANGES[t].hi));

export function prune(t: Ty): Ty {
  while (t.v && t.ref) {
    if (t.ref.v && t.ref.ref) t.ref = t.ref.ref;
    t = t.ref;
  }
  return t;
}

export function show(t0: Ty): string {
  const t = prune(t0);
  if (t.v) return t.lit ? "integer" : "_";
  switch (t.n) {
    case "(": return `(${t.a.map(show).join(", ")}${t.a.length === 1 ? "," : ""})`;
    case "fn": { const r = show(t.a[t.a.length - 1]); return `fn(${t.a.slice(0, -1).map(show).join(", ")})${r === "()" ? "" : ` -> ${r}`}`; }
    case "!": return "never";
    case "?": return "_";
    case "Range": return "range";
    case "Reply": return "Response`, `Json` or `str";
    case "Chan": case "Thread": if (prune(t.a[0]).v) return t.n; break;
  }
  return t.n + (t.a.length ? `<${t.a.map(show).join(", ")}>` : "");
}
/** No unresolved variable inside. An unresolved literal counts as `i64`. */
function ground(t0: Ty): boolean {
  const t = prune(t0);
  return t.v ? t.lit : t.a.every(ground);
}
/** The type of code that never gives a value, such as `return x`. */
function isNever(t0: Ty): boolean {
  const t = prune(t0);
  return !t.v && t.n === "!";
}
/** Every part of it is a real type. */
function complete(t0: Ty): boolean {
  const t = prune(t0);
  return t.v ? t.lit : t.n !== "?" && t.a.every(complete);
}
/** The type as it is in the end: a literal that nothing else decided is an `i64`. */
function decided(t0: Ty): Ty {
  const t = settled(t0);
  return !t ? t0 : t.a.length ? { ...t, a: t.a.map(decided) } : t;
}
/** The type that the engine has found for an expression, if it is known in full. */
export function foundType(e: any): string | null {
  const p = e._t && settled(e._t);
  return p && complete(p) ? (p.n === "fn" ? "closure" : show(decided(p))) : null;
}
/** A type as it stands in the text of a program. No value has the type `!`: `()` will do, as in Rust. */
function written(t0: Ty): any {
  const t = settled(t0), name = (n: string, args: any[] = []) => ({ k: "tname", name: n, args });
  if (!t || t.n === "?") return name("unknown");
  if (t.n === "!") return { k: "ttuple", elems: [] };
  if (t.n === "(") return { k: "ttuple", elems: t.a.map(written) };
  if (t.n.startsWith("dyn ")) return { k: "tdyn", inner: name(t.n.slice(4)) };
  return t.n === "fn" ? name("closure") : t.n === "Range" ? name("range") : name(t.n, t.a.map(written));
}
/** A copy of code that nobody has looked at yet. */
function copyCode(x: any): any {
  if (!x || typeof x !== "object") return x;
  if (Array.isArray(x)) return x.map(copyCode);
  const out: any = {};
  for (const k in x) out[k] = k === "sp" ? x[k] : copyCode(x[k]);
  return out;
}
function occurs(v: TVar, t0: Ty): boolean {
  const t = prune(t0);
  return t.v ? t === v : t.a.some((x) => occurs(v, x));
}
/** A copy that no later unification can change. */
function freeze(t0: Ty): Ty {
  const t = prune(t0);
  if (t.v) return t.lit ? I64 : ANY;
  return t.a.length ? con(t.n, t.a.map(freeze)) : t;
}

// ---------------------------------------------------------------- signature tables

/** Which arguments of a built-in are closures, by the name of its function in common.ts, host.ts or ui.ts; the value of a method is the first. */
export function closureArgs(fn: string): number[] | undefined {
  if (!closures) {
    closures = new Map();
    for (const [type, table] of [["", FN_SIGS], ...METHOD_SIGS] as [string, Map<string, string>][]) for (const [name, sig] of table) {
      if (sig.includes("fn(")) closures.set(type ? methodFn(type, name)! : "__" + name, parseSig(sig).ps.flatMap((p, i) => (!p.v && p.n === "fn" ? [type ? i + 1 : i] : [])));
    }
  }
  return closures.get(fn);
}
let closures: Map<string, number[]> | undefined;

export interface Sig { ps: Ty[]; optional: number; rest: Ty | null; ret: Ty; letters: Record<string, TVar> }
const sigCache = new Map<string, Sig>();

/** `(str, ?I, A*) Vec<T>`: capitals of one letter are type variables, some with a class. */
export function parseSig(text: string): Sig {
  const hit = sigCache.get(text);
  if (hit) return hit;
  const toks = text.match(/[A-Za-z_][A-Za-z_0-9]*|->|[<>(),?*!~]/g) ?? [];
  let i = 0;
  const letters: Record<string, TVar> = {};
  const list = (close: string): Ty[] => {
    const out: Ty[] = [];
    while (toks[i] !== close) { out.push(type()); if (toks[i] === ",") i++; }
    i++;
    return out;
  };
  const type = (): Ty => {
    const t = toks[i++];
    if (t === "(") return con("(", list(")"));
    if (t === "!") return NEVER;
    if (t === "fn") {
      i++;
      const ps = list(")");
      if (toks[i] !== "->") return con("fn", [...ps, UNIT]);
      i++;
      return con("fn", [...ps, type()]);
    }
    if (t.length === 1) return (letters[t] ??= fresh(CLASS_LETTER[t] ?? 0));
    if (toks[i] === "<") { i++; return con(t, list(">")); }
    return con(t);
  };
  const ps: Ty[] = [];
  let optional = 0, rest: Ty | null = null;
  i++;
  while (toks[i] !== ")") {
    if (toks[i] === "?") { i++; optional++; }
    const p = type();
    if (toks[i] === "*") { i++; rest = p; } else ps.push(p);
    if (toks[i] === ",") i++;
  }
  i++;
  const ret = type();
  if (toks[i++] === "~") type();
  const sig = { ps, optional, rest, ret, letters };
  sigCache.set(text, sig);
  return sig;
}
function copyTy(t0: Ty, map: Map<TVar, Ty>): Ty {
  const t = prune(t0);
  if (t.v) {
    let m = map.get(t);
    if (!m) map.set(t, (m = fresh(t.cls, t.lit)));
    return m;
  }
  return t.a.length ? con(t.n, t.a.map((x) => copyTy(x, map))) : t;
}

// ---------------------------------------------------------------- program tables

interface Decl { node: any; generics: string[] }
interface FnDecl {
  /** the module it is in, or "" */
  ns: string;
  node: any; owner: string; ownerTy: any | null; implGenerics: string[]; trait: string | null;
  /** Its types can differ from call to call. Its declaration stays as it was written: every set of types gets a copy. */
  open: boolean;
  used?: boolean; endless?: boolean;
  insts: Map<string, Inst>;
}
/** The code of a function for one set of types. */
interface Inst {
  decl: FnDecl; node: any; gens: Map<string, Ty>; self: Ty | null; params: Ty[]; ret: Ty; busy: boolean; done: boolean; label: string;
  /** The code that has asked for this one first. */
  by: Inst | null;
  /** Another one that has turned out to have the same types: that one is used. */
  same?: Inst;
}
/** What a call or a function value runs, and the code in which it stands; null for that of a constant. */
interface Use { by: Inst | null; decl: FnDecl; inst: Inst | null; dyn: boolean }
interface Env { name: string; /** the verifier's name: no two variables of a function share it */ id: string; ty: Ty; /** false: certainly not a reference */ ref: boolean | null; up: Env | null }
interface Pending { run: (final: boolean) => boolean }
/** One function body being checked. Closures inside it share it. */
interface Body {
  pend: Pending[]; late: (() => void)[]; note: string; quiet: boolean; live: Inst[]; /** how many copies with open types it has asked for */ loose: number;
  /** The code that is being checked has left already: what comes next in it never runs. */
  gone: boolean;
}
interface Cx { /** the module of the function */ ns: string; /** the code that is checked */ inst: Inst | null; b: Body; gens: Map<string, Ty>; self: Ty | null; owner: string; ret: Ty; declared: boolean; rets: { at: any; ty: Ty; early?: boolean }[]; loops: { ty: Ty | null; broke: boolean; k: string }[]; contract: boolean; /** how many variables have this name so far */ names: Map<string, number> }

const BUILTIN_VARIANTS: Record<string, string> = { Some: "Option", None: "Option", Ok: "Result", Err: "Result" };
const KNOWN_TRAITS = new Set(["Clone", "Copy", "Debug", "Display", "PartialEq", "Eq", "PartialOrd", "Ord", "Hash", "Default", "Send", "Sync", "Sized", "Fn", "FnMut", "FnOnce", "Iterator", "IntoIterator", "ToString", "Add", "Sub", "Mul", "Div", "Rem", "Neg", "Not", "AddAssign", "SubAssign", "MulAssign", "DivAssign", "From", "Into", "Drop", "Error"]);
const TRAIT_CLASS: Record<string, number> = { PartialEq: C.EQ, Eq: C.EQ, PartialOrd: C.ORD, Ord: C.ORD, Hash: C.KEY };
const PRIMITIVE: Record<string, Ty> = { bool: BOOL, char: CHAR, str: STR, String: STR, string: STR, int: I64, float: F64, f64: F64, f32: con("f32") };
for (const n of Object.keys(INT_RANGES)) PRIMITIVE[n] ??= con(n);
const BUILTIN_ARGS: Record<string, number> = { Vec: 1, Option: 1, Result: 2, Map: 2, HashSet: 1, Future: 1, Signal: 1, Query: 1, Chan: 1, Thread: 1 };
const TRANSPARENT = new Set(["Box", "Rc", "Arc"]);
/** A function that calls itself with a new type each time has no end of copies: so many in all, so many that ask for one another, so many with open types in one body. */
const MAX_COPIES = 1000, MAX_CHAIN = 30, MAX_LOOSE = 3000;

export class TypeEngine {
  structs = new Map<string, Decl>();
  enums = new Map<string, Decl & { variants: Map<string, any> }>();
  aliases = new Map<string, Decl>();
  traits = new Map<string, Decl & { fns: Map<string, FnDecl>; supers: string[] }>();
  fns = new Map<string, FnDecl>();
  /** Functions of modules by their bare name. */
  private inModules = new Map<string, FnDecl[]>();
  methods = new Map<string, Map<string, FnDecl>>();
  impls = new Map<string, Set<string>>();
  consts = new Map<string, { node: any; ty: Ty | null }>();
  variantOwner = new Map<string, string[]>();
  /** Patterns that name a variant, not a new variable. */
  variants = new Set<any>();
  private uses = new Map<any, Use>();
  /** Code whose types were not known when a call has asked for it. */
  private loose: Inst[] = [];
  /** The methods that are called on values of `dyn Trait`, with the types of their calls. */
  private dynCalls = new Map<FnDecl, { params: Ty[]; ret: Ty }>();
  /** Where the values of generic structs are made. */
  private made = new Map<string, { at: any; type: Ty }[]>();
  /** `Type::method` for the methods that only a value can tell. */
  readonly dynMethods = new Map<string, any>();
  /** Calls through a local variable, and its name. */
  private localCalls = new Map<any, string>();
  /** Branches whose type was already compared with the expected one. */
  private joined = new Set<any>();
  /** The first alternative of `A(x) | B(x)` while the others are checked: they name the same variables. */
  private sameAs: Env | null = null;
  private all: FnDecl[] = [];
  private queue: Inst[] = [];
  private reported = new Set<string>();
  private errors = 0;
  private why = "";

  constructor(private checker: Checker) {
    for (const d of checker.diags) if (d.level === "error") this.reported.add(placeKey(d));
  }

  // ------------------------------------------------------------ reporting

  private error(msg: string, sp: any, code: string, b?: Body) {
    this.errors++;
    const key = placeKey(placeOf(sp));
    if (this.reported.has(key)) return;
    this.reported.add(key);
    this.checker.error(b?.note ? `${msg} (${b.note})` : msg, sp, code);
  }
  private warn(msg: string, sp: any, code: string) {
    const key = `${placeKey(placeOf(sp))}:${code}`;
    if (this.reported.has(key)) return;
    this.reported.add(key);
    this.checker.warn(msg, sp, code);
  }
  private near(name: string, among: Iterable<string>): string {
    let best = "", score = Math.max(1, Math.floor(name.length / 3)) + 1;
    for (const c of among) {
      if (Math.abs(c.length - name.length) >= score) continue;
      const d = c.toLowerCase() === name.toLowerCase() ? 0 : editDistance(name, c);
      if (d < score) { score = d; best = c; }
    }
    return best ? `; did you mean \`${best}\`?` : "";
  }

  // ------------------------------------------------------------ unification

  /** Does `t` belong to every class in `cls`? Restricts variables inside. */
  need(t0: Ty, cls: number): boolean {
    const t = prune(t0);
    if (!cls) return true;
    if (t.v) { t.cls |= cls; return !(t.lit && cls & (C.LEN | C.TEXT)); }
    if (t.n === "?" || t.n === "!") return true;
    const n = t.n;
    const fail = (bit: number) => { this.why = `\`${show(t)}\` is not ${CLASS_NAME.find(([b]) => b === bit)?.[1]}`; return false; };
    if (cls & C.NUM && !isNum(n)) return fail(C.NUM);
    if (cls & C.INT && !isInt(n)) return fail(C.INT);
    if (cls & C.TEXT && n !== "str" && n !== "char") return fail(C.TEXT);
    if (cls & C.CMP && !isInt(n) && n !== "bool") return fail(C.CMP);
    if (cls & C.LEN && !["str", "Vec", "Map", "HashSet", "Range"].includes(n)) return fail(C.LEN);
    if (cls & C.TOINT && !isNum(n) && !["str", "char", "bool"].includes(n)) return fail(C.TOINT);
    if (cls & C.TOFLOAT && !isNum(n) && n !== "str") return fail(C.TOFLOAT);
    if (cls & C.SHOW && n === "fn") return fail(C.SHOW);
    if (cls & C.EQ && n === "fn") return fail(C.EQ);
    if (cls & C.KEY && (n === "fn" || isFloat(n) || n === "Map" || n === "HashSet")) return fail(C.KEY);
    if (cls & C.ORD) {
      if (n === "fn" || n === "Map" || n === "HashSet" || n === "Json" || n.startsWith("dyn ") || OPAQUE_TYPES.has(n)) return fail(C.ORD);
      if (this.structs.has(n) || (this.enums.has(n) && !BUILTIN_ARGS[n])) { this.why = `\`${n}\` has no order: compare a field, or use \`sort_by_key\``; return false; }
    }
    const deep = cls & (C.ORD | C.EQ | C.KEY);
    return !deep || t.a.every((x) => this.need(x, deep));
  }

  private bind(v: TVar, t: Ty): boolean {
    if (t.v) {
      if (v === t) return true;
      if (v.lit && !t.lit) return this.bind(t, v);
      t.cls |= v.cls;
      v.ref = t;
      return true;
    }
    if (t.n === "!") return true;
    if (v.lit && !isInt(t.n) && t.n !== "?") return false;
    if (occurs(v, t)) { this.why = "the type would contain itself"; return false; }
    if (v.cls && !this.need(t, v.cls)) return false;
    v.ref = t;
    return true;
  }
  unify(a0: Ty, b0: Ty): boolean {
    const a = prune(a0), b = prune(b0);
    if (a === b) return true;
    if (a.v) return this.bind(a, b);
    if (b.v) return this.bind(b, a);
    if (a.n === "?" || b.n === "?" || a.n === "!" || b.n === "!") return true;
    if (a.n !== b.n) return (isInt(a.n) && isInt(b.n)) || (isFloat(a.n) && isFloat(b.n));
    if (a.a.length !== b.a.length) return false;
    for (let i = 0; i < a.a.length; i++) if (!this.unify(a.a[i], b.a[i])) return false;
    return true;
  }
  /** Can a value of type `got` be used where `want` is expected? */
  fits(got0: Ty, want0: Ty): boolean {
    const got = prune(got0), want = prune(want0);
    if (got === want || (!got.v && got.n === "!")) return true;
    if (!want.v && isFloat(want.n) && (got.v ? got.lit : isInt(got.n))) return true;
    return this.within(got, want);
  }
  private within(got0: Ty, want0: Ty): boolean {
    const got = prune(got0), want = prune(want0);
    if (got === want) return true;
    if (got.v || want.v) return this.unify(got, want);
    if (got.n === "?" || want.n === "?" || got.n === "!") return true;
    if (want.n.startsWith("dyn ") && got.n !== want.n) {
      if (!this.implements(got, want.n.slice(4))) { this.why = `\`${show(got)}\` does not implement \`${want.n.slice(4)}\``; return false; }
      if (this.structs.has(got.n) || got.n.startsWith("dyn ")) return true;
      this.why = `only a struct can stand for \`${want.n.slice(4)}\` so far: put the value in one`;
      return false;
    }
    // What a request handler answers with, now or later: `Json` is sent as JSON, `str` as plain text.
    if (want.n === "Reply") return got.n === "Future" ? this.within(got.a[0], want) : ["Response", "Json", "str", "Reply"].includes(got.n);
    if (got.n !== want.n) return this.unify(got, want);
    if (got.a.length !== want.a.length) { if (got.n === "fn") this.why = `it takes ${plural(got.a.length - 1, "argument")}, not ${want.a.length - 1}`; return false; }
    if (got.n === "fn") {
      const last = got.a.length - 1;
      for (let i = 0; i < last; i++) if (!this.within(want.a[i], got.a[i])) return false;
      const r = prune(want.a[last]);
      return (!r.v && r.n === "(" && !r.a.length) || this.fits(got.a[last], r);
    }
    for (let i = 0; i < got.a.length; i++) if (!this.within(got.a[i], want.a[i])) return false;
    return true;
  }
  implements(t0: Ty, trait: string): boolean {
    const t = prune(t0);
    if (t.v) return true;
    if (t.n === "?" || t.n === "!") return true;
    if (TRAIT_CLASS[trait] && !this.traits.has(trait)) { const w = this.why, ok = this.need(t, TRAIT_CLASS[trait]); if (ok) this.why = w; return ok; }
    if (KNOWN_TRAITS.has(trait) && !this.traits.has(trait)) return true;
    if (t.n === "dyn " + trait) return true;
    if (this.impls.get(t.n)?.has(trait)) return true;
    return t.n.startsWith("dyn ") && this.supers(t.n.slice(4)).has(trait);
  }
  private supers(trait: string, seen = new Set<string>()): Set<string> {
    for (const s of this.traits.get(trait)?.supers ?? []) if (!seen.has(s)) { seen.add(s); this.supers(s, seen); }
    return seen;
  }

  // ------------------------------------------------------------ declared types

  /** The type an annotation names. A missing part (`Vec`, `Chan`) becomes a variable. */
  type(ty: any, gens: Map<string, Ty>, self: Ty | null, sp?: any): Ty {
    if (!ty) return fresh();
    switch (ty.k) {
      case "tref": return this.type(ty.inner, gens, self, sp);
      case "tarray": case "tslice": return vec(this.type(ty.inner, gens, self, sp));
      case "ttuple": return ty.elems.length ? con("(", ty.elems.map((t: any) => this.type(t, gens, self, sp))) : UNIT;
      case "tfn": return con("fn", [...ty.params.map((t: any) => this.type(t, gens, self, sp)), ty.ret ? this.type(ty.ret, gens, self, sp) : UNIT]);
      case "tdyn": case "timpl": {
        const inner = ty.inner;
        if (inner?.k === "tfn") return this.type(inner, gens, self, sp);
        const name = last(inner?.name ?? "");
        if (!this.traits.has(name)) { if (!KNOWN_TRAITS.has(name)) this.error(`cannot find trait \`${name}\` in this scope${this.near(name, this.traits.keys())}`, ty.sp ?? sp, "unknown-trait"); return ANY; }
        return con("dyn " + name);
      }
      case "tname": break;
      default: return ANY;
    }
    const full: string = ty.name, name = last(full);
    if (full === name && gens.has(name)) return gens.get(name)!;
    if (name === "Self" && self) return self;
    if (full.includes("::") && /^(Self|[A-Z])::/.test(full)) return gens.get(full) ?? ANY;
    const args = (): Ty[] => (ty.args ?? []).map((t: any) => this.type(t, gens, self, sp));
    const alias = this.aliases.get(name);
    if (alias) {
      const as = args();
      return this.type(alias.node.aliased, new Map(alias.generics.map((g, i) => [g, as[i] ?? fresh()])), self, sp);
    }
    const user = this.structs.get(name) ?? this.enums.get(name);
    const want = user ? user.generics.length : BUILTIN_ARGS[name];
    if (user || want !== undefined) {
      const as = args();
      if (as.length > want!) this.error(`type \`${name}\` takes ${plural(want!, "type argument")} but ${as.length} supplied`, ty.sp ?? sp, "type-arguments");
      return con(name, Array.from({ length: want! }, (_, i) => as[i] ?? fresh()));
    }
    if (PRIMITIVE[name]) return PRIMITIVE[name];
    if (this.traits.has(name)) return con("dyn " + name);
    if (OPAQUE_TYPES.has(name)) return con(name);
    if (TRANSPARENT.has(name)) return args()[0] ?? fresh();
    if (name === "closure" || name === "fn") return fresh();
    // `written` says so, a program cannot
    if (name === "unknown" && !ty.sp) return ANY;
    this.error(name === "Self" ? "`Self` has a meaning only in an `impl` or a trait" : `cannot find type \`${name}\` in this scope${this.near(name, this.typeNames())}`, ty.sp ?? sp, "unknown-type");
    return ANY;
  }
  private typeNames(): string[] {
    return [...this.structs.keys(), ...this.enums.keys(), ...this.aliases.keys(), ...this.traits.keys(), ...Object.keys(PRIMITIVE), ...Object.keys(BUILTIN_ARGS), ...OPAQUE_TYPES];
  }
  private hasHole(ty: any): boolean {
    if (!ty) return true;
    switch (ty.k) {
      case "tref": case "tarray": case "tslice": return this.hasHole(ty.inner);
      case "ttuple": return ty.elems.some((t: any) => this.hasHole(t));
      case "tfn": return ty.params.some((t: any) => this.hasHole(t)) || (!!ty.ret && this.hasHole(ty.ret));
      case "tname": {
        const name = last(ty.name), args = ty.args ?? [];
        if (name === "closure" || name === "fn") return true;
        const alias = this.aliases.get(name);
        if (alias) return args.length < alias.generics.length || args.some((t: any) => this.hasHole(t)) || this.hasHole(alias.node.aliased);
        const want = (this.structs.get(name) ?? this.enums.get(name))?.generics.length ?? BUILTIN_ARGS[name] ?? (TRANSPARENT.has(name) ? 1 : 0);
        return args.length < want || args.some((t: any) => this.hasHole(t));
      }
      default: return false;
    }
  }

  // ------------------------------------------------------------ collecting declarations

  private collect(items: any[]) {
    const dup = (map: Map<string, any>, item: any, what: string): boolean => {
      if (!map.has(item.name)) return false;
      this.error(`${what} \`${item.name}\` is defined more than once`, item.sp, "duplicate-definition");
      return true;
    };
    for (const it of items ?? []) {
      const ns = it._ns ?? "";
      const unique = (names: { name: string; sp?: any }[], what: string) => {
        const seen = new Set<string>();
        for (const x of names) { if (seen.has(x.name)) this.error(`${what} \`${x.name}\` is declared more than once in \`${it.name}\``, x.sp ?? it.sp, "duplicate-definition"); seen.add(x.name); }
      };
      if (it.k === "struct") {
        if (!dup(this.structs, it, "struct") && !dup(this.enums, it, "type")) this.structs.set(it.name, { node: it, generics: it.generics ?? [] });
        unique(it.fields ?? [], "field");
      } else if (it.k === "enum") {
        if (!dup(this.enums, it, "enum") && !dup(this.structs, it, "type")) this.enums.set(it.name, { node: it, generics: it.generics ?? [], variants: new Map(it.variants.map((v: any) => [v.name, v])) });
        unique(it.variants, "variant");
      } else if (it.k === "typealias") { if (!dup(this.aliases, it, "type")) this.aliases.set(it.name, { node: it, generics: it.generics ?? [] }); }
      else if (it.k === "trait") {
        if (dup(this.traits, it, "trait")) continue;
        const fns = new Map<string, FnDecl>();
        this.traits.set(it.name, { node: it, generics: it.generics ?? [], fns, supers: (it.supers ?? []).map((s: any) => last(s.name ?? "")) });
        for (const sub of it.items) if (sub.k === "fn") fns.set(sub.name, this.decl(sub, "", null, it.generics ?? [], it.name, ns));
      }
    }
    if (!this.enums.has("Json") && !this.structs.has("Json")) {
      const t = (name: string, args: any[] = []) => ({ k: "tname", name, args });
      const json = t("Json");
      const v = (name: string, fields: any[] | null) => ({ name, fields, structFields: null });
      const node = { k: "enum", name: "Json", generics: [], attrs: [], variants: [v("Null", null), v("Bool", [t("bool")]), v("Num", [t("f64")]), v("Str", [t("str")]), v("Arr", [t("Vec", [json])]), v("Obj", [t("Map", [t("str"), json])])] };
      this.enums.set("Json", { node, generics: [], variants: new Map(node.variants.map((x: any) => [x.name, x])) });
    }
    for (const [name, e] of this.enums) for (const v of e.variants.keys()) this.variantOwner.set(v, [...(this.variantOwner.get(v) ?? []), name]);
    for (const it of items ?? []) {
      const ns = it._ns ?? "";
      if (it.k === "fn") {
        const d = this.decl(it, "", null, [], null, ns), key = ns ? `${ns}::${it.name}` : it.name;
        if (this.fns.has(key)) { this.error(`function \`${key}\` is defined more than once`, it.sp, "duplicate-definition"); continue; }
        this.fns.set(key, d);
        if (ns) this.inModules.set(it.name, [...(this.inModules.get(it.name) ?? []), d]);
        this.all.push(d);
      } else if (it.k === "const") { if (!dup(this.consts, it, "constant")) this.consts.set(it.name, { node: it, ty: null }); }
      else if (it.k === "trait") for (const sub of it.items) if (sub.k === "const") this.consts.set(`${it.name}::${sub.name}`, { node: sub, ty: null });
    }
    for (const it of items ?? []) if (it.k === "impl") this.collectImpl(it, it._ns ?? "");
    this.oneMethodEach();
  }
  /** A type has one method for each name, also counting the ones that its traits give it. */
  private oneMethodEach() {
    for (const [type, traits] of this.impls) {
      const own = this.methods.get(type), given = new Map<string, string>();
      for (const t of new Set([...traits].flatMap((t) => [t, ...this.supers(t)]))) for (const [name, d] of this.traits.get(t)?.fns ?? []) {
        const mine = own?.get(name), other = mine ? (mine.trait ? `trait \`${mine.trait}\`` : "its own `impl`") : given.has(name) ? `trait \`${given.get(name)}\`` : "";
        if (mine ? mine.trait !== t : other) this.error(`\`${type}\` has a method \`${name}\` from ${other} and one from trait \`${t}\`: a type can have only one method of a name so far; rename one of them`, (mine ?? d).node.sp, "duplicate-definition");
        else if (!mine && d.node.body) given.set(name, t);
      }
    }
  }
  private decl(node: any, owner: string, ownerTy: any, implGenerics: string[], trait: string | null, ns: string): FnDecl {
    return { ns, node, owner, ownerTy, implGenerics, trait, open: false, insts: new Map() };
  }
  /**
   * The function that a bare name means: one of the same module, one outside of modules, one that a `use` names.
   * Last, when it is no built-in function, one that a single other module has.
   */
  private fnNamed(name: string, cx: Cx): FnDecl | undefined {
    const near = (cx.ns ? this.fns.get(`${cx.ns}::${name}`) : undefined) ?? this.fns.get(name), others = this.inModules.get(name) ?? [];
    if (near || !others.length) return near;
    const uses = new Set((this.checker.program.imports ?? []).filter((u: any) => u.path.length > 1 && u.path[u.path.length - 1] === name).map((u: any) => u.path[u.path.length - 2]));
    const meant = others.filter((d) => uses.has(d.ns));
    return meant.length === 1 ? meant[0] : others.length === 1 && !FN_SIGS.has(name) ? others[0] : undefined;
  }
  private collectImpl(it: any, ns: string) {
    const ft = it.forType, base = this.headName(ft);
    if (!base) { this.type(ft, new Map((it.generics ?? []).map((g: string) => [g, ANY])), null, it.sp); return; }
    const generics = (it.generics?.length ? it.generics : (this.structs.get(base) ?? this.enums.get(base))?.generics ?? []) as string[];
    if (!this.methods.has(base)) this.methods.set(base, new Map());
    const table = this.methods.get(base)!;
    const trait = it.traitName ? last(it.traitName) : null;
    if (trait) {
      if (!this.impls.has(base)) this.impls.set(base, new Set());
      if (this.impls.get(base)!.has(trait)) { this.error(`\`${trait}\` is implemented more than once for \`${base}\``, it.sp, "duplicate-definition"); return; }
      this.impls.get(base)!.add(trait);
    }
    for (const sub of it.items) {
      if (sub.k === "fn") {
        const d = this.decl(sub, base, ft, generics, trait, ns);
        if (table.has(sub.name)) { this.error(`method \`${sub.name}\` is defined more than once for \`${base}\``, sub.sp, "duplicate-definition"); continue; }
        table.set(sub.name, d);
        this.all.push(d);
      } else if (sub.k === "const") this.consts.set(`${base}::${sub.name}`, { node: sub, ty: null });
    }
    const def = trait && this.traits.get(trait);
    if (!def) return;
    for (const sub of it.items) if (sub.k === "fn" && !def.fns.has(sub.name)) this.error(`\`${sub.name}\` is not a method of trait \`${trait}\`${this.near(sub.name, def.fns.keys())}`, sub.sp, "trait-signature");
  }
  private headName(ty: any): string {
    if (ty?.k === "tref") return this.headName(ty.inner);
    if (ty?.k === "tslice" || ty?.k === "tarray") return "Vec";
    if (ty?.k !== "tname") return "";
    const n = last(ty.name), alias = this.aliases.get(n);
    if (alias) return this.headName(alias.node.aliased);
    const p = PRIMITIVE[n];
    return p && !p.v ? p.n : this.structs.has(n) || this.enums.has(n) || n in BUILTIN_ARGS || OPAQUE_TYPES.has(n) ? n : "";
  }

  // ------------------------------------------------------------ running

  run() {
    this.collect(this.checker.program.items);
    for (const d of [...this.structs.values(), ...this.enums.values()]) this.checkDecl(d);
    for (const [, a] of this.aliases) this.type(a.node.aliased, new Map(a.generics.map((g) => [g, ANY])), null, a.node.sp);
    for (const d of this.all) d.open = this.isOpen(d);
    for (const [name, t] of this.traits) for (const d of t.fns.values()) { d.open = true; this.signatureTypes(d, new Map([...t.generics, ...(d.node.generics ?? [])].map((g) => [g, ANY])), con("dyn " + name)); }
    for (const d of this.all) if (d.trait) this.checkImplSig(d);
    for (const { node } of this.all) if (node.attrs?.includes("test") && (node.params?.length || node.generics?.length)) this.error(`a test runs without arguments, so \`${node.name}\` cannot have parameters`, node.sp, "arity");
    for (const [name, c] of this.consts) this.constType(name, c);
    this.constValues();
    for (const [name, d] of this.structs) this.checkGhosts(name, d);
    for (const d of this.all) if (!d.open) this.closed(d);
    this.drain();
    // Bodies nothing calls: check what does not depend on the missing types.
    for (const d of this.all) if (d.open && !d.insts.size && !d.used && d.node.body) this.solo(d);
    for (const [name, t] of this.traits) for (const d of t.fns.values()) if (d.node.body && !d.insts.size) this.solo(d, con("dyn " + name));
    this.drain();
    const chosen = this.chosenByValue();
    this.bindUses();
    for (const [key, i] of chosen) this.dynMethods.set(key, meant(i).node);
    this.nameCode([...chosen.values()]);
  }
  /** Tie every call and function value to the code that it runs, for the verifier and the backends. */
  private bindUses() {
    for (const i of this.loose) {
      const key = this.keyOf(i.gens, i.self, i.params), hit = i.decl.insts.get(key), other = hit && show(freeze(hit.ret)) !== show(freeze(i.ret)) ? `${key} ${show(freeze(i.ret))}` : "";
      const same = other ? i.decl.insts.get(other) : hit;
      if (same) i.same = same; else i.decl.insts.set(other || key, i);
    }
    for (const [at, u] of this.uses) {
      const sig = this.sigOf(u);
      if (at.k !== "call" && at.k !== "method") at._fn = sig.node;
      else if (!u.dyn) at._sig = sig;
      else {
        if (at.k === "call") { Object.assign(at, { k: "method", obj: at.args[0], name: sig.name, args: at.args.slice(1) }); delete at.f; } // `Trait::name(x)`
        at._dyn = sig;
      }
    }
    for (const [e, name] of this.localCalls) if (this.fns.has(name) || this.inModules.has(name) || FN_SIGS.has(name)) e.f = { k: "block", stmts: [], tail: e.f, sp: e.f.sp };
  }
  private sigOf({ decl, inst }: Use) {
    const i = inst && meant(inst);
    if (i) this.spell(i);
    return this.checker.sigFor(i ? i.node : decl.node, i ? ownerOf(i) : decl.owner);
  }
  /**
   * Notes on the program which functions it has: each with one set of types, written into its code. Those that
   * nothing calls are `dead`: they are checked, but nobody has to compile them.
   */
  private nameCode(chosen: Inst[]) {
    const calls = new Map<Inst | null, Inst[]>(), live = new Set<Inst>();
    for (const { by, inst } of this.uses.values()) if (inst) { const from = by && meant(by), all = calls.get(from); if (all) all.push(meant(inst)); else calls.set(from, [meant(inst)]); }
    const next = [...chosen.map(meant), ...(calls.get(null) ?? []), ...this.all.flatMap((d) => (d.open ? [] : [...d.insts.values()]))];
    for (let i; (i = next.pop()); ) if (!live.has(i)) { live.add(i); next.push(...(calls.get(i) ?? [])); }
    const decls = new Map([...this.all, ...[...this.traits.values()].flatMap((t) => [...t.fns.values()])].map((d) => [d.node, d])), { program } = this.checker;
    program.code = collectCheckableFns(program).flatMap(({ node, owner }) => {
      const d = decls.get(node), all = d ? copiesOf(d) : [], used = all.filter((i) => live.has(i));
      for (const i of all) if (i.self) i.node._self = typeStr(written(i.self));
      if (!d?.open) return [{ node, owner, dead: false }];
      return (used.length ? used : all).map((i, _, copies) => {
        this.spell(i);
        if (copies.length > 1) i.node._label = calledWith(i.node.name, i.params.map(freeze));
        return { node: i.node, owner: ownerOf(i), dead: !used.length };
      });
    });
    program.dynMethods = this.dynMethods;
  }
  /** Writes the types of a copy into its code: nothing after the type engine has to know that it was generic. */
  private spell(i: Inst) {
    const { node, gens, self } = i;
    if (!i.decl.open || node._types) return;
    const type = (ty: any): any => {
      if (ty.k === "tname" && ty.name === "Self" && self) return written(self);
      if (ty.k === "tname" && gens.has(ty.name)) return written(gens.get(ty.name)!);
      return walk(ty);
    };
    const walk = (x: any): any => {
      for (const k in x) {
        const y = x[k];
        if (k === "sp" || k.charCodeAt(0) === 95 || !y || typeof y !== "object") continue;
        x[k] = Array.isArray(y) ? y.map((z) => (z && typeof z === "object" ? (isType(z) ? type(z) : walk(z)) : z)) : isType(y) ? type(y) : walk(y);
      }
      return x;
    };
    walk(node);
    node.generics = [];
    node.bounds = [];
    node.params.forEach((p: any, k: number) => { if (!p.selfKind) p.ty ??= written(i.params[k]); });
    node.ret ??= written(isNever(i.ret) ? ANY : i.ret);
    node._types = `${this.keyOf(gens, self, i.params)} -> ${show(i.ret)}`;
  }
  /** The code for the methods that are called on values of `dyn Trait`: that of every struct which has the trait, by `Type::method`. */
  private chosenByValue(): Map<string, Inst> {
    const out = new Map<string, Inst>();
    for (let known = -1; known !== out.size; ) {
      known = out.size;
      for (const [f, call] of [...this.dynCalls]) for (const [base, traits] of this.impls) {
        const name = f.node.name, d = this.methods.get(base)?.get(name) ?? this.traitDefault(base, name);
        if (!d || !this.structs.has(base) || ![...traits].some((t) => t === f.trait || this.supers(t).has(f.trait!))) continue;
        for (const self of this.typesOf(base)) {
          const key = `${show(self)}::${name}`, i = out.has(key) ? null : this.forValue(d, self, call);
          if (i) out.set(key, i);
        }
      }
      this.drain();
    }
    return out;
  }
  /** The types that values of a struct have; those of a generic one carry them from now on. */
  private typesOf(struct: string): Ty[] {
    if (!this.structs.get(struct)!.generics.length) return [con(struct)];
    const all = new Map<string, Ty>();
    for (const { at, type } of [...(this.made.get(struct) ?? [])]) { const t = freeze(type); all.set((at._tag = show(t)), t); }
    return [...all.values()];
  }
  private noteMade(at: any, type: TCon, cx: Cx) {
    if (!type.a.length || cx.b.quiet) return;
    const all = this.made.get(type.n);
    if (all) all.push({ at, type }); else this.made.set(type.n, [{ at, type }]);
  }
  private forValue(d: FnDecl, self: Ty, call: { params: Ty[] }): Inst | null {
    if (!d.open) return this.closed(d);
    const gens = this.instGens([...d.implGenerics, ...(d.node.generics ?? [])]), own = d.ownerTy ? this.type(d.ownerTy, gens, null, d.node.sp) : self;
    this.unify(own, self);
    const { params, ret } = this.signatureTypes(d, gens, own), b = this.newBody("");
    params.forEach((p, i) => { if (i) this.unify(p, call.params[i]); });
    const use: Use = { by: null, decl: d, inst: null, dyn: true };
    this.instance(use, gens, own, params, ret, this.context(b, gens, own, d.owner, ret, true), d.node.name);
    this.finish(b);
    return use.inst;
  }
  private drain() {
    for (let i; (i = this.queue.pop()); ) if (!i.done && !i.busy && !i.decl.endless) this.body(i);
  }

  private checkDecl(d: Decl) {
    const gens = new Map<string, Ty>(d.generics.map((g) => [g, ANY])), it = d.node;
    for (const f of it.fields ?? []) if (f.ty) this.type(f.ty, gens, null, f.sp);
    for (const t of it.tupleFields ?? []) this.type(t, gens, null, it.sp);
    for (const v of it.variants ?? []) {
      for (const t of v.fields ?? []) this.type(t, gens, null, v.sp);
      for (const f of v.structFields ?? []) this.type(f.ty, gens, null, f.sp);
    }
  }
  private checkGhosts(name: string, d: Decl) {
    const ghosts = (d.node.fields ?? []).filter((f: any) => f.ghost);
    if (!ghosts.length) return;
    const gens = new Map<string, Ty>(d.generics.map((g) => [g, ANY]));
    let env: Env | null = null;
    for (const f of d.node.fields) if (f.ty) env = { name: f.name, id: f.name, ty: this.type(f.ty, gens, null, f.sp), ref: null, up: env };
    const cx = this.context(this.newBody(""), gens, con(name, d.generics.map(() => ANY)), name, UNIT, true);
    cx.contract = true;
    for (const g of ghosts) this.want(g.ghost, env, cx, BOOL, `ghost invariant \`${g.name}\``, "ghost-type");
    this.finish(cx.b);
  }
  private constType(name: string, c: { node: any; ty: Ty | null }): Ty {
    if (c.ty) return c.ty;
    const owner = name.includes("::") ? name.slice(0, name.lastIndexOf("::")) : "";
    const self = this.structs.has(owner) || this.enums.has(owner) ? con(owner, (this.structs.get(owner) ?? this.enums.get(owner))!.generics.map(() => ANY)) : null;
    c.ty = c.node.ty ? this.type(c.node.ty, new Map(), self, c.node.sp) : fresh();
    if (c.node.value) {
      const cx = this.context(this.newBody(""), new Map(), self, owner, UNIT, true);
      this.want(c.node.value, null, cx, c.ty, `constant \`${c.node.name}\``);
      this.finish(cx.b);
    }
    return c.ty;
  }

  /** Every use of a constant stands for its value, so that has to be the same everywhere, and finite. */
  private constValues() {
    const seen = new Map<any, "busy" | "done">();
    const visit = (c: any) => {
      seen.set(c, "busy");
      const walk = (e: any): void => {
        if (!e || typeof e !== "object") return;
        if (Array.isArray(e)) { for (const x of e) walk(x); return; }
        if (e._const) {
          if (seen.get(e._const) === "busy") this.error(`constant \`${c.name}\` is defined by itself`, e.sp, "const-expr");
          else if (!seen.has(e._const)) visit(e._const);
          return;
        }
        if (e.k === "closure") return;
        const makes = e._variant || e._struct || (e.f?.k === "path" && !e.args.length && CONSTRUCTORS[e.f.parts.slice(-2).join("::")]);
        const bad = (e.k === "call" && !makes) || e.k === "method" || e.k === "asyncblock" || e.k === "loop" || e.k === "while" || e.k === "for" || e.k === "assign" || e.k === "return" || e.k === "try" || e.k === "await" || (e.k === "macro" && e.name !== "vec");
        if (bad) { this.error(`constant \`${c.name}\` has to be a fixed value, and this is computed while the program runs; write a function: \`fn ${c.name.toLowerCase()}() { .. }\``, e.sp, "const-expr"); return; }
        for (const k in e) if (k !== "sp" && k.charCodeAt(0) !== 95) walk(e[k]);
      };
      walk(c.value);
      seen.set(c, "done");
    };
    for (const c of this.consts.values()) if (!seen.has(c.node)) visit(c.node);
  }

  /** Do the types of this function depend on the call? */
  private isOpen(d: FnDecl): boolean {
    const n = d.node;
    if (n.generics?.length || d.implGenerics.length) return true;
    return (n.params ?? []).some((p: any) => !p.selfKind && this.hasHole(p.ty));
  }
  private signatureTypes(d: FnDecl, gens: Map<string, Ty>, self: Ty | null): { params: Ty[]; ret: Ty; inferred: boolean } {
    const params = d.node.params.map((p: any) => (p.selfKind ? self ?? ANY : this.type(p.ty, gens, self, p.sp)));
    const inferred = !d.node.ret || this.hasHole(d.node.ret);
    return { params, ret: d.node.ret ? this.type(d.node.ret, gens, self, d.node.sp) : fresh(), inferred };
  }

  private checkImplSig(d: FnDecl) {
    const t = this.traits.get(d.trait!)?.fns.get(d.node.name);
    if (!t) return;
    const gens = new Map<string, Ty>(d.implGenerics.map((g) => [g, con("'" + g)]));
    const self = this.type(d.ownerTy, gens, null, d.node.sp);
    const mine = d.node.params.filter((p: any) => !p.selfKind), theirs = t.node.params.filter((p: any) => !p.selfKind);
    const trait = d.trait!, name = d.node.name, bad = (msg: string, sp: any) => this.error(`method \`${name}\` does not match trait \`${trait}\`: ${msg}`, sp ?? d.node.sp, "trait-signature");
    const selfOf = (n: any) => n.params.find((p: any) => p.selfKind)?.selfKind ?? null;
    if (!selfOf(d.node) !== !selfOf(t.node)) return bad(selfOf(t.node) ? "the trait declares a `self` parameter" : "the trait declares no `self` parameter", d.node.sp);
    if (selfOf(d.node) === "mutref" && selfOf(t.node) === "ref") bad("it takes `&mut self`, the trait `&self`", d.node.sp);
    if (mine.length !== theirs.length) return bad(`it takes ${plural(mine.length, "argument")}, the trait ${theirs.length}`, d.node.sp);
    const tg = new Map<string, Ty>([...(this.traits.get(trait)!.generics), ...(t.node.generics ?? [])].map((g) => [g, fresh()]));
    const mg = new Map<string, Ty>([...gens, ...(d.node.generics ?? []).map((g: string) => [g, fresh()] as [string, Ty])]);
    mine.forEach((p: any, i: number) => {
      if (!p.ty || !theirs[i].ty) return;
      const a = this.type(p.ty, mg, self, p.sp), b = this.type(theirs[i].ty, tg, self, p.sp);
      if (!this.sameType(a, b)) bad(`parameter \`${p.name}\` is \`${show(a)}\`, in the trait \`${show(b)}\``, p.sp);
    });
    if (d.node.ret || t.node.ret) {
      const a = d.node.ret ? this.type(d.node.ret, mg, self, d.node.sp) : null, b = t.node.ret ? this.type(t.node.ret, tg, self, d.node.sp) : null;
      if (a && b && !this.sameType(a, b)) bad(`it returns \`${show(a)}\`, the trait \`${show(b)}\``, d.node.sp);
      else if (a && !b && show(a) !== "()") bad(`it returns \`${show(a)}\`, the trait nothing`, d.node.sp);
    }
  }
  /** Like `unify`, but integer types must be the same one. */
  private sameType(a0: Ty, b0: Ty): boolean {
    const a = prune(a0), b = prune(b0);
    if (!a.v && !b.v && isNum(a.n) && isNum(b.n)) return a.n === b.n;
    if (!a.v && !b.v && a.n === b.n && a.a.length === b.a.length) return a.a.every((x, i) => this.sameType(x, b.a[i]));
    return this.unify(a, b);
  }

  private newBody(note: string, quiet = false): Body { return { pend: [], late: [], note, quiet, live: [], loose: 0, gone: false }; }
  private context(b: Body, gens: Map<string, Ty>, self: Ty | null, owner: string, ret: Ty, declared: boolean, inst: Inst | null = null): Cx {
    return { ns: "", inst, b, gens, self, owner, ret, declared, rets: [], loops: [], contract: false, names: new Map([["result", 1]]) };
  }

  /** The one signature of a function whose types never depend on the call. */
  private closed(d: FnDecl): Inst {
    let i = d.insts.get("");
    if (i) { if (!i.done && !i.busy) this.body(i); return i; }
    i = this.closedInst(d);
    this.body(i);
    return i;
  }
  private closedInst(d: FnDecl): Inst {
    let i = d.insts.get("");
    if (i) return i;
    const gens = new Map<string, Ty>(), self = d.ownerTy ? this.type(d.ownerTy, gens, null, d.node.sp) : null;
    const s = this.signatureTypes(d, gens, self);
    i = { decl: d, node: d.node, gens, self, params: s.params, ret: s.ret, busy: false, done: false, label: "", by: null };
    d.insts.set("", i);
    return i;
  }
  private solo(d: FnDecl, self0?: Ty) {
    const gens = new Map<string, Ty>([...d.implGenerics, ...(d.node.generics ?? [])].map((g) => [g, fresh()]));
    const self = self0 ?? (d.ownerTy ? this.type(d.ownerTy, gens, null, d.node.sp) : null);
    const s = this.signatureTypes(d, gens, self);
    const i: Inst = { decl: d, node: copyOf(d), gens, self, params: s.params, ret: s.ret, busy: false, done: false, label: "", by: null };
    d.insts.set("solo", i);
    this.body(i, this.newBody("", true));
  }

  /** Check a function body with the types of one instance. */
  private body(i: Inst, shared?: Body) {
    const d = i.decl, n = i.node;
    if (!n.body || i.busy) { i.done = true; return; }
    i.busy = true;
    const b = shared ?? this.newBody(i.label);
    const inferred = !n.ret || this.hasHole(n.ret);
    const cx = this.context(b, i.gens, i.self, d.owner, i.ret, !inferred, i);
    cx.ns = d.ns;
    let env: Env | null = null;
    const seen = new Set<string>();
    n.params.forEach((p: any, k: number) => {
      if (p.name !== "_" && seen.has(p.name)) this.error(`parameter \`${p.name}\` is declared more than once`, p.sp, "duplicate-definition");
      seen.add(p.name);
      cx.names.set(p.name, 1);
      if (!p.ty && !p.selfKind) this.noteType(p, i.params[k], b);
      env = { name: p.name, id: p.name, ty: i.params[k], ref: p.selfKind ? null : !p.ty ? null : p.ty.k === "tref" || !ground(i.params[k]) || p.ty.k !== "tname" ? null : false, up: env };
    });
    this.aside(cx, () => {
      this.contracts(n, env, cx, i.ret);
      if (n.ret && !inferred) { this.want(n.body, env, cx, i.ret, `\`${n.name}\` returns`, "return-type"); return; }
      const r = this.joinReturns(this.infer(n.body, env, cx, undefined), cx);
      if (!this.unify(i.ret, r)) this.mismatch(n.body, i.ret, r, `\`${n.name}\` returns`, cx, "return-type");
    });
    if (!n.ret) this.noteType(n, i.ret, b);
    if (!shared || b.quiet) this.finish(b);
    i.busy = false;
    i.done = true;
  }
  private contracts(n: any, env: Env | null, cx: Cx, ret: Ty) {
    const c = n.contracts;
    if (!c) return;
    const inner: Cx = { ...cx, contract: true, loops: [] };
    for (const e of c.requires ?? []) this.want(e, env, inner, BOOL, "a `requires` clause", "contract-type");
    const post: Env = { name: "result", id: "result", ty: ret, ref: null, up: env };
    for (const e of c.ensures ?? []) this.want(e, post, inner, BOOL, "an `ensures` clause", "contract-type");
    if (c.invariant) this.want(c.invariant, env, inner, BOOL, "an `invariant` clause", "contract-type");
    if (c.decreases) this.class(c.decreases, env, inner, C.INT, "a `decreases` measure");
  }

  // ------------------------------------------------------------ deferred constraints

  private later(cx: Cx, run: (final: boolean) => boolean) { if (!run(false)) cx.b.pend.push({ run }); }
  private solve(b: Body) {
    for (let again = b.pend.length > 0; again; ) {
      again = false;
      const list = b.pend;
      b.pend = [];
      for (const p of list) if (p.run(false)) again = true; else b.pend.push(p);
      if (!b.pend.length) return;
    }
  }
  private finish(b: Body) {
    this.solve(b);
    // Defaults, oldest first: each one can settle the constraints after it.
    for (let guard = 0; b.pend.length && guard < 10000; guard++) {
      const p = b.pend.shift()!;
      p.run(true);
      this.solve(b);
    }
    for (const f of b.late) f();
    b.late = [];
  }

  // ------------------------------------------------------------ expressions

  private mismatch(e: any, want: Ty, got: Ty, what: string, cx: Cx, code = "type-mismatch") {
    const why = this.why ? `: ${this.why}` : "";
    this.why = "";
    const w = show(want), g = show(got);
    this.error(`mismatched types: ${what}${what.endsWith(" returns") ? "" : " expects"} \`${w}\`, found \`${g}\`${why && !why.includes(g) ? why : why.replace(/^: /, "; ")}${this.hint(want, got)}`, blame(e).sp ?? e.sp, why.startsWith(": it takes ") ? "arity" : code, cx.b);
  }
  private hint(want0: Ty, got0: Ty): string {
    const want = prune(want0), got = prune(got0);
    if (want.v || got.v) return "";
    if (want.n === "str" && (isNum(got.n) || got.n === "bool" || got.n === "char")) return "; convert it with `str(x)` or `format!`";
    if (isInt(want.n) && isFloat(got.n)) return "; use `as` to truncate it";
    if (isNum(want.n) && got.n === "str") return "; use `parse`, `int(x)` or `float(x)`";
    if ((got.n === "Option" || got.n === "Result") && !["Option", "Result"].includes(want.n)) return `; it may hold no value: use \`match\`, \`?\`, \`unwrap_or\` or \`unwrap\``;
    if (want.n === "Option" && got.n !== "Result") return "; wrap it in `Some(...)`";
    if (want.n === "Result" && got.n !== "Option") return "; wrap it in `Ok(...)` or `Err(...)`";
    if (got.n === "(" && !got.a.length) return "; the block ends without a value (a `;` after the last expression drops it)";
    return "";
  }
  /** Infer `e` and require that it can be used as `want`. */
  private want(e: any, env: Env | null, cx: Cx, want: Ty, what: string, code?: string): Ty {
    const got = this.infer(e, env, cx, want);
    this.why = "";
    if (e && !this.joined.delete(e) && !this.fits(got, want)) this.mismatch(e, want, got, what, cx, code);
    return want;
  }
  private class(e: any, env: Env | null, cx: Cx, cls: number, what: string, code = "type-mismatch"): Ty {
    const t = this.infer(e, env, cx);
    this.why = "";
    if (!this.need(t, cls)) this.error(`${what} must be ${CLASS_NAME.find(([b]) => b === cls)![1]}, found \`${show(t)}\``, e.sp, code, cx.b);
    return t;
  }
  /** Nothing in the program says what type `e` has. */
  private miss(e: any, cx: Cx): Ty {
    if (!cx.b.quiet) this.error(`type annotation needed: nothing here says what type ${e.k === "name" ? `\`${e.name}\`` : "this value"} has`, e.sp, "type-unknown", cx.b);
    return ANY;
  }

  infer(e: any, env: Env | null, cx: Cx, exp?: Ty): Ty {
    if (!e) return UNIT;
    const t = this.node(e, env, cx, exp);
    if (isNever(t)) cx.b.gone = true;
    if (!cx.b.quiet) e._t = t;
    if (cx.b.pend.length) this.solve(cx.b);
    return t;
  }
  /** Check code that may be left out or that runs later: `gone` says if its end is never reached, what follows is reached anyway. */
  private aside<T>(cx: Cx, check: () => T): { t: T; gone: boolean } {
    const b = cx.b, was = b.gone;
    b.gone = false;
    const t = check(), gone = b.gone;
    b.gone = was;
    return { t, gone };
  }

  private node(e: any, env: Env | null, cx: Cx, exp?: Ty): Ty {
    switch (e.k) {
      case "lit": return this.literal(e, cx, exp);
      case "name": return this.name(e, env, cx, exp);
      case "path": return this.path(e, cx, exp);
      case "unary": return this.unary(e, env, cx, exp);
      case "ref": return this.infer(e.expr, env, cx, exp);
      case "cast": return this.cast(e, env, cx);
      case "binary": return this.binary(e, env, cx);
      case "assign": return this.assign(e, env, cx);
      case "call": return this.call(e, env, cx, exp);
      case "method": return this.method(e, env, cx, exp);
      case "field": return this.field(e, this.infer(e.obj, env, cx), cx);
      case "index": return this.index(e, env, cx);
      case "tuple": {
        const slots = headArgs(exp, "(");
        return con("(", e.elems.map((x: any, i: number) => (slots?.length === e.elems.length ? this.want(x, env, cx, slots![i], "this element") : this.infer(x, env, cx))));
      }
      case "array": return vec(this.elements(e.elems, env, cx, headArgs(exp, "Vec")?.[0]));
      case "arrayrepeat": {
        const slot = headArgs(exp, "Vec")?.[0];
        const t = slot ? this.want(e.elem, env, cx, slot, "this element") : this.infer(e.elem, env, cx);
        this.class(e.count, env, cx, C.INT, "the length");
        return vec(t);
      }
      case "range": {
        const lo = e.lo ? this.class(e.lo, env, cx, C.INT, "a range bound") : null, hi = e.hi ? this.class(e.hi, env, cx, C.INT, "a range bound") : null;
        return con("Range", [lo && hi ? this.joinInt(lo, hi, e.lo, e.hi) : lo ?? hi ?? I64]);
      }
      case "structlit": return this.structLit(e, env, cx, exp);
      case "block": return this.block(e, env, cx, exp);
      case "if": return this.ifExpr(e, env, cx, exp);
      case "match": return this.matchExpr(e, env, cx, exp);
      case "while": case "loop": case "for": return this.loop(e, env, cx);
      case "closure": return this.closure(e, env, cx, exp);
      case "macro": return this.macro(e, env, cx, exp);
      case "prove": this.want(e.expr, env, { ...cx, contract: true }, BOOL, "`prove!`", "prove-type"); return UNIT;
      case "await": {
        const t = this.infer(e.expr, env, cx), out = fresh();
        this.later(cx, (final) => {
          const f = prune(t);
          if (f.v && !final) return false;
          this.why = "";
          if (!this.unify(f, con("Future", [out]))) this.error(`\`await\` needs a \`Future\`, found \`${show(f)}\``, e.sp, "await-non-future", cx.b);
          return true;
        });
        return out;
      }
      case "asyncblock": {
        const inner: Cx = { ...cx, ret: fresh(), declared: false, rets: [], loops: [] };
        return con("Future", [this.joinReturns(this.aside(cx, () => this.block(e.body, env, inner, headArgs(exp, "Future")?.[0])).t, inner)]);
      }
      case "try": return this.tryExpr(e, env, cx);
      case "return": this.returns(e, env, cx); return NEVER;
      case "break": {
        const l = cx.loops[cx.loops.length - 1];
        if (l) l.broke = true;
        this.insideLoop(e, cx);
        if (e.value) {
          const t = this.infer(e.value, env, cx, l?.ty ?? undefined);
          if (l?.k === "loop") l.ty = l.ty ? this.join(l.ty, t, e.value, cx, "this `break`") : t;
          else if (l && l.k !== "condition") this.error(`\`break\` with a value is only possible in \`loop\`, not in \`${l.k}\``, e.sp, "break-value", cx.b);
        } else if (l?.k === "loop") l.ty = l.ty ? this.join(l.ty, UNIT, e, cx, "this `break`") : UNIT;
        return NEVER;
      }
      case "continue": this.insideLoop(e, cx); return NEVER;
      case "let": this.statement(e, env, cx); return UNIT;
      default: return this.miss(e, cx);
    }
  }

  /** `break` and `continue` belong to a loop of the same function or closure. */
  private insideLoop(e: any, cx: Cx) {
    const l = cx.loops[cx.loops.length - 1];
    if (!l) this.error(`\`${e.k}\` outside of a loop`, e.sp, `${e.k}-outside`, cx.b);
    else if (l.k === "condition") this.error(`\`${e.k}\` in the condition of a \`while\` loop: use \`loop { .. }\` and put the condition in the body`, e.sp, `${e.k}-outside`, cx.b);
  }
  private literal(e: any, cx: Cx, exp?: Ty): Ty {
    switch (e.litKind) {
      case "int": {
        if (e.suffix) { const t = PRIMITIVE[e.suffix]; this.literalRange(e, t, cx); return t; }
        const x = exp && prune(exp);
        if (x && !x.v && isInt(x.n)) { this.literalRange(e, x, cx); return x; }
        const t = fresh(0, true);
        cx.b.late.push(() => { if (prune(t).v) this.unify(t, I64); this.literalRange(e, t, cx); });
        return t;
      }
      case "float": return e.suffix ? PRIMITIVE[e.suffix] : exp && !prune(exp).v && isFloat((prune(exp) as TCon).n) ? exp : F64;
      case "str": return STR;
      case "char": return CHAR;
      case "bool": return BOOL;
      default: return UNIT;
    }
  }
  private literalRange(e: any, t0: Ty, cx: Cx) {
    const t = prune(t0), r = t.v ? null : INT_RANGES[t.n];
    if (r && (e.v < r.lo || e.v > r.hi) && !e._neg) this.error(`literal ${e.v} does not fit in ${(t as TCon).n} (${r.lo}..=${r.hi})`, e.sp, "literal-range", cx.b);
  }

  private lookup(env: Env | null, name: string): Env | null {
    for (let x = env; x; x = x.up) if (x.name === name) return x;
    return null;
  }
  /*
   * What a name means is decided here once. The backends read it off the node:
   *   _vn       the variable (see `declare`)      _const    declaration of a constant
   *   _variant  name of an enum variant           _enum     name of its enum
   *   _struct   name of a struct                  _fields   all fields of a literal, as declared
   *   _tag      what a value of a generic struct is called when it can be a `dyn Trait`: its whole type
   *   _fn       declaration of the function used as a value
   *   _to _from the type that a cast converts to and how (`castForm`)
   *   _not      what `!` and `~` do (`notForm`)
   *   _op       on `/`, `%`, `&`, `|` and `^`: "int", "float" or "bool"
   *   _on       the type whose built-in method runs, as signatures.ts names it
   *   _vt       on the pattern or parameter that makes a variable: its type; on a function: the type it returns
   * and on a function: _self the type of `self`; on the code of a generic one: _decl its declaration, _types the types
   * it is for, and, when there are several, _label the same in words
   */
  /** A new variable. `at` (a pattern or parameter) and every use of it carry the same `_vn`. */
  private declare(at: any, name: string, ty: Ty, ref: boolean | null, up: Env | null, cx: Cx): Env {
    const k = cx.names.get(name) ?? 0, id = (this.sameAs && this.lookup(this.sameAs, name)?.id) ?? (k ? `${name}'${k}` : name);
    if (!this.sameAs) cx.names.set(name, k + 1);
    at._vn = id;
    this.noteType(at, ty, cx.b);
    return { name, id, ty, ref, up };
  }
  /** Once everything about this body is known, `_vt` of `at` says the type of the variable it makes. */
  private noteType(at: any, ty: Ty, b: Body) {
    b.late.push(() => { at._vt = complete(ty) ? show(decided(ty)) : "unknown"; });
  }
  private name(e: any, env: Env | null, cx: Cx, exp?: Ty): Ty {
    const v = this.lookup(env, e.name);
    if (v) { e._vn = v.id; return v.ty; }
    const c = this.consts.get(e.name);
    if (c) { e._const = c.node; return this.constType(e.name, c); }
    if (BUILTIN_VARIANTS[e.name] || this.variantOwner.has(e.name)) return this.variantValue(e, e.name, null, cx, exp);
    const s = this.structs.get(e.name);
    if (s) return this.structValue(e, e.name, s, cx);
    const f = this.fnNamed(e.name, cx);
    if (f) return this.fnValue(f, e, cx, exp);
    if (FN_SIGS.has(e.name)) { this.error(`\`${e.name}\` is a built-in function and cannot be used as a value; write a closure: \`|x| ${e.name}(x)\``, e.sp, "builtin-value", cx.b); return ANY; }
    if (e.name === "self") this.error("`self` is only available in methods with a `self` parameter", e.sp, "unknown-name", cx.b);
    else this.error(`cannot find value \`${e.name}\` in this scope${this.near(e.name, this.visible(env))}`, e.sp, "unknown-name", cx.b);
    return ANY;
  }
  private *visible(env: Env | null): Iterable<string> {
    for (let x = env; x; x = x.up) yield x.name;
    yield* this.fns.keys(); yield* this.consts.keys(); yield* this.variantOwner.keys(); yield* FN_SIGS.keys();
  }
  private instGens(names: string[]): Map<string, Ty> { return new Map(names.map((g) => [g, fresh()])); }

  /** `None`, `Shape::Dot`, or a variant with fields used as a value. */
  private variantValue(e: any, name: string, owner: string | null, cx: Cx, exp?: Ty): Ty {
    const v = this.variantInst(name, owner, e, cx, exp);
    if (!v) return ANY;
    e._variant = name; e._enum = v.owner;
    if (v.structFields) { this.error(`variant \`${name}\` has named fields: write \`${v.owner}::${name} { ${v.structFields.map((f) => f.name + ": ..").join(", ")} }\``, e.sp, "arity", cx.b); return v.ty; }
    if (v.fields.length) { this.error(`variant \`${name}\` holds ${plural(v.fields.length, "value")}: write \`${name}(${v.fields.map(() => "..").join(", ")})\``, e.sp, "arity", cx.b); return v.ty; }
    return v.ty;
  }
  /** The enum type and field types of a variant, with fresh type arguments. */
  private variantInst(name: string, owner: string | null, e: any, cx: Cx, hint?: Ty): { ty: Ty; owner: string; fields: Ty[]; structFields: { name: string; ty: Ty }[] | null } | null {
    if (!owner || owner === "Option" || owner === "Result") {
      const b = BUILTIN_VARIANTS[name];
      if (b && (!owner || owner === b)) {
        const h = headArgs(hint, b);
        if (b === "Option") { const t = h?.[0] ?? fresh(); return { ty: con("Option", [t]), owner: b, fields: name === "Some" ? [t] : [], structFields: null }; }
        const t = h?.[0] ?? fresh(), x = h?.[1] ?? fresh();
        return { ty: con("Result", [t, x]), owner: b, fields: [name === "Ok" ? t : x], structFields: null };
      }
      if (owner) { this.error(`no variant \`${name}\` on type \`${owner}\``, e.sp, "unknown-variant", cx.b); return null; }
    }
    let en = owner;
    if (!en) {
      const all = this.variantOwner.get(name) ?? [], h = hint && prune(hint);
      en = h && !h.v && all.includes(h.n) ? h.n : all.length > 1 ? all.filter((x) => x !== "Json").length === 1 ? all.find((x) => x !== "Json")! : null : all[0] ?? null;
      if (!en) { if (all.length) this.error(`\`${name}\` is a variant of ${all.map((x) => `\`${x}\``).join(" and ")}: write \`${all[0]}::${name}\``, e.sp, "ambiguous-variant", cx.b); return null; }
    }
    const d = this.enums.get(en), v = d?.variants.get(name);
    if (!d) return null;
    if (!v) { this.error(`no variant \`${name}\` on type \`${en}\`${this.near(name, d.variants.keys())}`, e.sp, "unknown-variant", cx.b); return null; }
    const h = headArgs(hint, en);
    const args = d.generics.map((_, i) => h?.[i] ?? fresh()), gens = new Map(d.generics.map((g, i) => [g, args[i]]));
    return {
      ty: con(en, args), owner: en, fields: (v.fields ?? []).map((t: any) => this.type(t, gens, null, v.sp)),
      structFields: v.structFields ? v.structFields.map((f: any) => ({ name: f.name, ty: this.type(f.ty, gens, null, f.sp) })) : null,
    };
  }
  private structValue(e: any, name: string, d: Decl, cx: Cx): Ty {
    const t = con(name, d.generics.map(() => fresh())) as TCon;
    e._struct = name;
    this.noteMade(e, t, cx);
    if (d.node.tupleFields) this.error(`struct \`${name}\` holds ${plural(d.node.tupleFields.length, "value")}: write \`${name}(${d.node.tupleFields.map(() => "..").join(", ")})\``, e.sp, "arity", cx.b);
    else if (d.node.fields?.length) this.error(`\`${name}\` is a struct: write \`${name} { ${d.node.fields.filter((f: any) => !f.ghost).map((f: any) => f.name + ": ..").join(", ")} }\``, e.sp, "missing-field", cx.b);
    return t;
  }
  private path(e: any, cx: Cx, exp?: Ty): Ty {
    const parts: string[] = e.parts, name = parts[parts.length - 1], owner = this.ownerName(parts[parts.length - 2], cx);
    const key = this.consts.has(`${owner}::${name}`) ? `${owner}::${name}` : this.isModule(owner) ? name : "", c = this.consts.get(key);
    if (c) { e._const = c.node; return this.constType(key, c); }
    if (this.enums.get(owner)?.variants.has(name) || owner === "Option" || owner === "Result") return this.variantValue(e, name, owner, cx, exp);
    const m = this.methods.get(owner)?.get(name);
    if (m) return this.fnValue(m, e, cx, exp);
    const f = this.fns.get(`${owner}::${name}`);
    if (f) return this.fnValue(f, e, cx, exp);
    const known = this.enums.get(owner);
    if (known) this.error(`no variant or function \`${name}\` on type \`${owner}\`${this.near(name, [...known.variants.keys(), ...(this.methods.get(owner)?.keys() ?? [])])}`, e.sp, "unknown-variant", cx.b);
    else this.error(`cannot find \`${parts.join("::")}\``, e.sp, "unknown-name", cx.b);
    return ANY;
  }
  private isModule(name: string): boolean { for (const k of this.fns.keys()) if (k.startsWith(name + "::")) return true; return false; }
  private ownerName(n: string, cx: Cx): string {
    if (n === "Self") { const s = cx.self && prune(cx.self); return s && !s.v ? s.n : cx.owner; }
    const g = cx.gens.get(n);
    if (g) { const t = prune(g); return t.v ? "?" : t.n; }
    const a = this.aliases.get(n);
    if (a) return this.headName(a.node) || this.headName(a.node.aliased) || n;
    const p = PRIMITIVE[n];
    return p && !p.v ? p.n : n;
  }

  private unary(e: any, env: Env | null, cx: Cx, exp?: Ty): Ty {
    if (e.op === "-" && e.expr.k === "lit" && e.expr.litKind === "int") {
      // `-128` is one literal: `128` alone would not fit in i8
      e.expr._neg = true;
      const t = this.infer(e.expr, env, cx, exp);
      const check = () => { const p = prune(t), r = p.v ? null : INT_RANGES[p.n]; if (r && -e.expr.v < r.lo) this.error(`literal -${e.expr.v} does not fit in ${(p as TCon).n} (${r.lo}..=${r.hi})`, e.sp, "literal-range", cx.b); };
      if (prune(t).v) cx.b.late.push(check); else check();
      return t;
    }
    const t = this.infer(e.expr, env, cx, e.op === "*" ? undefined : exp);
    this.why = "";
    if (e.op === "*") {
      if (this.notRef(e.expr, env, t)) this.error(`type \`${show(t)}\` cannot be dereferenced: remove the \`*\``, e.sp, "deref", cx.b);
      return t;
    }
    const bits = () => cx.b.late.push(() => { const p = settled(t); if (p && (isInt(p.n) || p.n === "bool")) e._not = notForm(p.n); });
    if (e.op === "!") {
      bits();
      this.later(cx, (final) => {
        const p = prune(t);
        if (p.v && !p.lit) { if (!final) return false; this.unify(p, BOOL); return true; }
        if (!p.v && p.n !== "bool" && !isInt(p.n) && p.n !== "?" && p.n !== "!") this.error(`cannot apply \`!\` to \`${show(p)}\``, e.sp, "operand-type", cx.b);
        return true;
      });
      return t;
    }
    if (e.op === "~") bits();
    if (!this.need(t, e.op === "~" ? C.INT : C.NUM)) this.error(`cannot apply \`${e.op}\` to \`${show(t)}\``, e.sp, "operand-type", cx.b);
    return t;
  }
  private notRef(e: any, env: Env | null, t: Ty): boolean {
    if (e.k === "name") return this.lookup(env, e.name)?.ref === false;
    const p = prune(t);
    if (e.k === "lit") return e.litKind !== "str";
    return (e.k === "binary" || e.k === "structlit" || e.k === "array" || e.k === "tuple") && !(p.v);
  }

  private cast(e: any, env: Env | null, cx: Cx): Ty {
    const t = this.infer(e.expr, env, cx), to = prune(this.type(e.ty, cx.gens, cx.self, e.sp));
    this.later(cx, (final) => {
      const p = settled(t);
      if (!p && !final) return false;
      if (!to.v) { e._to = to.n; e._from = castForm(p?.n ?? to.n, to.n); }
      if (!p) { this.unify(t, to); return true; }
      if (to.v || to.n === "?" || p.n === "?" || p.n === "!" || p.n === to.n) return true;
      const ok = isInt(to.n) ? isNum(p.n) || p.n === "bool" || p.n === "char"
        : isFloat(to.n) ? isNum(p.n)
        : to.n === "char" ? isInt(p.n)
        : to.n === "str" ? this.need(p, C.SHOW)
        : false;
      this.why = "";
      if (!ok) this.error(`cannot cast \`${show(p)}\` as \`${show(to)}\`${isNum(to.n) && p.n === "str" ? "; use `parse`, `int(x)` or `float(x)`" : to.n === "bool" ? "; compare it instead, for example `x != 0`" : ""}`, e.sp, "invalid-cast", cx.b);
      return true;
    });
    return to;
  }

  // ------------------------------------------------------------ operators

  /** The type both integers fit in; a literal takes the other side's type when it fits there. */
  private joinInt(a0: Ty, b0: Ty, l?: any, r?: any): Ty {
    const a = prune(a0), b = prune(b0);
    if (a.v && b.v) { this.unify(a, b); return prune(a); }
    if (a.v || b.v) {
      const [v, c, node] = a.v ? [a, b as TCon, l] : [b as TVar, a as TCon, r];
      const R = INT_RANGES[c.n], x = litValue(node);
      if (R && x !== null && (x < R.lo || x > R.hi)) { this.unify(v, I64); return I64; }
      this.unify(v, c);
      return c;
    }
    const L = INT_RANGES[a.n], R = INT_RANGES[b.n];
    if (!L || !R) return a;
    return L.lo <= R.lo && L.hi >= R.hi ? a : R.lo <= L.lo && R.hi >= L.hi ? b : I64;
  }
  private known(t: Ty): boolean { return !t.v || t.lit; }
  private numeric(t: Ty): boolean { return t.v ? t.lit : isNum(t.n); }

  private arith(op: string, a0: Ty, b0: Ty, e: any, cx: Cx, l = e.l, r = e.r): Ty | null {
    const a = prune(a0), b = prune(b0);
    if (!this.known(a) || !this.known(b)) return null;
    if (isNever(a) || isNever(b)) return NEVER;
    for (const [x, o] of [[a, b], [b, a]]) if (!x.v && x.n === "?") return this.numeric(o) ? ANY : o;
    const isF = (t: Ty) => !t.v && isFloat(t.n);
    const bits = op === "&" || op === "|" || op === "^" || op === "<<" || op === ">>";
    if (this.numeric(a) && this.numeric(b)) {
      if (bits && (isF(a) || isF(b))) { this.error(`\`${op}\` works on integers, found \`${show(isF(a) ? a : b)}\``, e.sp, "operand-type", cx.b); return I64; }
      if (isF(a) || isF(b)) return isF(a) && isF(b) ? ((a as TCon).n === "f32" && (b as TCon).n === "f32" ? a : F64) : isF(a) ? a : b;
      return op === "<<" || op === ">>" ? a : this.joinInt(a, b, l, r);
    }
    if (!a.v && !b.v) {
      if (op === "+" && a.n === "str" && b.n === "str") return STR;
      if ((op === "&" || op === "|" || op === "^") && a.n === "bool" && b.n === "bool") return BOOL;
    }
    const text = (t: Ty) => !t.v && (t.n === "str" || t.n === "char");
    const help = op === "+" && (text(a) || text(b)) ? "; use `format!(\"{}{}\", a, b)`" + (text(a) && !text(b) ? " or convert it with `str(x)`" : "")
      : !a.v && !b.v && (a.n === "Option" || a.n === "Result" || b.n === "Option" || b.n === "Result") ? "; it may hold no value: use `match`, `?`, `unwrap_or` or `unwrap`"
      : !a.v && a.n === "Json" ? "; take the value out with `match` first, for example `Json::Num(n) => n`" : "";
    this.error(`cannot apply \`${op}\` to \`${show(a)}\` and \`${show(b)}\`${help}`, e.sp, "operand-type", cx.b);
    return ANY;
  }
  private binary(e: any, env: Env | null, cx: Cx): Ty {
    const op: string = e.op;
    if (op === "&&" || op === "||") {
      for (const [x, side] of [[e.l, "left"], [e.r, "right"]] as const) {
        const t = side === "left" ? this.infer(x, env, cx) : this.aside(cx, () => this.infer(x, env, cx)).t;
        if (!this.unify(t, BOOL)) this.error(`expected bool for \`${op}\` operands, found ${show(t)} on the ${side}`, x.sp ?? e.sp, "operand-type", cx.b);
      }
      return BOOL;
    }
    const cmp = op === "==" || op === "!=" || op === "<" || op === "<=" || op === ">" || op === ">=";
    const a = this.infer(e.l, env, cx), b = this.infer(e.r, env, cx);
    if (cmp) { this.compare(op, a, b, e, cx); return BOOL; }
    const now = this.arith(op, a, b, e, cx), out = now ?? fresh();
    this.noteOp(e, op, out, cx);
    if (now) return now;
    this.later(cx, (final) => {
      if (final) this.guess(op, a, b);
      const t = this.arith(op, a, b, e, cx);
      if (!t) { if (final) this.unify(out, ANY); return final; }
      this.why = "";
      if (!this.unify(out, t)) this.mismatch(e, out, t, "this expression", cx);
      return true;
    });
    return out;
  }
  /** `/` and `%` are other code for floats than for integers, `&`, `|` and `^` for bools. */
  private noteOp(e: any, op: string, t: Ty, cx: Cx) {
    if (!/^[\/%&|^]$/.test(op)) return;
    cx.b.late.push(() => {
      const p = settled(t);
      if (p && p.n !== "?" && p.n !== "!") e._op = p.n === "bool" ? "bool" : isFloat(p.n) ? "float" : "int";
    });
  }
  /** Nothing else decides an operand: both sides have the same type. */
  private guess(op: string, a0: Ty, b0: Ty) {
    const a = prune(a0), b = prune(b0);
    if (this.known(a) && this.known(b)) return;
    if (op === "<<" || op === ">>") { if (!this.known(a)) this.unify(a, I64); if (!this.known(b)) this.unify(b, I64); return; }
    if (this.known(a) || this.known(b)) this.unify(a, b);
  }
  private compare(op: string, a: Ty, b: Ty, e: any, cx: Cx, what = "compare") {
    this.later(cx, (final) => {
      const x = prune(a), y = prune(b);
      if ([x, y].some((t) => !t.v && (t.n === "!" || t.n === "?"))) return true; // one side leaves or is an error already
      if (!final && !(this.known(x) && this.known(y))) {
        // Two sides of one structure can be matched at once; a bare variable waits, since it may be a float.
        return false;
      }
      this.why = "";
      const both = this.numeric(x) && this.numeric(y);
      if (both) { if (!(x.v ? false : isFloat(x.n)) && !(y.v ? false : isFloat(y.n))) this.joinInt(x, y, e.l, e.r); }
      else if (!this.within(x, y) && !this.within(y, x)) {
        const opt = [x, y].some((t) => !t.v && (t.n === "Option" || t.n === "Result"));
        this.error(`cannot ${what} \`${show(x)}\` with \`${show(y)}\`${opt ? "; it may hold no value: use `match`, `unwrap_or` or `unwrap`" : ""}`, e.sp, "operand-type", cx.b);
        return true;
      }
      this.why = "";
      const scalar = both || x.v || y.v || x.n === "str" || x.n === "char";
      if (op !== "==" && op !== "!=" && !scalar) this.error(`cannot apply \`${op}\` to \`${show(x)}\`: it works on numbers, \`str\` and \`char\``, e.sp, "operand-type", cx.b);
      else if (!this.need(x, op === "==" || op === "!=" ? C.EQ : C.ORD)) this.error(`cannot apply \`${op}\` to \`${show(x)}\`: ${this.why}`, e.sp, "operand-type", cx.b);
      this.why = "";
      return true;
    });
  }
  private assign(e: any, env: Env | null, cx: Cx): Ty {
    const target = this.infer(e.target, env, cx);
    const k = e.target.k;
    if (!["name", "field", "index", "unary"].includes(k)) return UNIT;
    if (e.op === "=") { this.want(e.value, env, cx, target, "this assignment"); return UNIT; }
    const op = e.op.slice(0, -1), v = this.infer(e.value, env, cx);
    this.noteOp(e, op, target, cx);
    this.later(cx, (final) => {
      if (final) this.guess(op, target, v);
      const t = this.arith(op, target, v, e, cx, e.target, e.value);
      if (!t) return final;
      this.why = "";
      if (!this.fits(t, target)) this.mismatch(e.value, target, t, `\`${e.op}\` on \`${show(target)}\``, cx);
      return true;
    });
    return UNIT;
  }

  // ------------------------------------------------------------ places

  private field(e: any, obj: Ty, cx: Cx): Ty {
    const name: string = e.name;
    if (cx.contract && (name === "old" || name === "new" || name === "now")) {
      const t = prune(obj), own = !t.v && this.structs.get(t.n)?.node.fields?.some((f: any) => f.name === name);
      if (!own) { e._whole = true; return obj; }
    }
    const out = fresh();
    const now = settled(obj);
    if (now) return this.fieldOf(now, name, e, cx);
    this.later(cx, (final) => {
      const t = settled(obj);
      if (!t) { if (!final) return false; this.miss(e.obj, cx); this.unify(out, ANY); return true; }
      this.why = "";
      const f = this.fieldOf(t, name, e, cx);
      if (!this.unify(out, f)) this.mismatch(e, out, f, `field \`${name}\``, cx);
      return true;
    });
    return out;
  }
  private fieldOf(t: TCon, name: string, e: any, cx: Cx): Ty {
    if (t.n === "?" || t.n === "!") return t;
    const bad = (msg: string) => { this.error(msg, e.sp, "unknown-field", cx.b); return ANY; };
    if (t.n === "(") return /^\d+$/.test(name) && t.a[+name] ? t.a[+name] : bad(`no field \`${name}\` on type \`${show(t)}\``);
    const d = this.structs.get(t.n);
    if (d) {
      const gens = new Map(d.generics.map((g, i) => [g, t.a[i]]));
      if (d.node.tupleFields) return /^\d+$/.test(name) && d.node.tupleFields[+name] ? this.type(d.node.tupleFields[+name], gens, t, e.sp) : bad(`no field \`${name}\` on type \`${show(t)}\``);
      const f = (d.node.fields ?? []).find((x: any) => x.name === name);
      if (f?.ghost) return BOOL;
      if (f) return this.type(f.ty, gens, t, f.sp);
      if (this.methods.get(t.n)?.has(name)) return bad(`\`${name}\` is a method of \`${t.n}\`: call it with \`${name}(...)\``);
      return bad(`no field \`${name}\` on type \`${show(t)}\`${this.near(name, (d.node.fields ?? []).map((x: any) => x.name))}`);
    }
    const s = FIELD_SIGS.get(t.n)?.get(name);
    if (s) return parseSig(`() ${s}`).ret;
    const known = FIELD_SIGS.get(t.n);
    const isMethod = METHOD_SIGS.get(t.n)?.has(name);
    return bad(`no field \`${name}\` on type \`${show(t)}\`${isMethod ? `; it is a method: call it with \`${name}(...)\`` : known ? this.near(name, known.keys()) : t.n === "Json" ? "; use `match` on its variants" : this.enums.has(t.n) ? "; use `match` to reach the fields of a variant" : ""}`);
  }
  private index(e: any, env: Env | null, cx: Cx): Ty {
    const obj = this.infer(e.obj, env, cx), idx = this.infer(e.idx, env, cx), out = fresh();
    const now = settled(obj);
    if (now) return this.indexOf(now, idx, e, cx);
    this.later(cx, (final) => {
      const t = settled(obj);
      if (!t) { if (!final) return false; this.miss(e.obj, cx); this.unify(out, ANY); return true; }
      this.why = "";
      const r = this.indexOf(t, idx, e, cx);
      if (!this.unify(out, r)) this.mismatch(e, out, r, "this element", cx);
      return true;
    });
    return out;
  }
  private indexOf(t: TCon, idx: Ty, e: any, cx: Cx): Ty {
    if (t.n === "?" || t.n === "!") return t;
    this.why = "";
    if (t.n === "Map") { if (!this.fits(idx, t.a[0])) this.mismatch(e.idx, t.a[0], idx, "this key", cx); return t.a[1]; }
    const i = prune(idx);
    if (t.n === "Vec" || t.n === "Range" || t.n === "str") {
      if (!i.v && i.n === "Range") return t.n === "str" ? STR : vec(t.a[0]);
      if (!this.need(i, C.INT)) this.error(`an index must be an integer, found \`${show(i)}\``, e.idx.sp ?? e.sp, "index-type", cx.b);
      return t.n === "str" ? CHAR : t.a[0];
    }
    if (t.n === "(") this.error(`use \`.0\`, \`.1\`, .. to read a tuple, not \`[ ]\``, e.sp, "index-type", cx.b);
    else this.error(`cannot index into a value of type \`${show(t)}\`${t.n === "Json" ? "; use `match` on its variants" : t.n === "HashSet" ? "; a `HashSet` has no positions: use `contains` or `to_vec()`" : ""}`, e.sp, "index-type", cx.b);
    return ANY;
  }

  // ------------------------------------------------------------ building values

  private elements(list: any[], env: Env | null, cx: Cx, slot?: Ty): Ty {
    const s = slot && prune(slot);
    if (s && !s.v) { for (const x of list) this.want(x, env, cx, s, "this element"); return s; }
    let t: Ty | null = null;
    for (const x of list) {
      const got = this.infer(x, env, cx);
      t = t ? this.join(t, got, x, cx, "this element") : got;
    }
    const r = t ?? fresh();
    if (slot) this.unify(slot, r);
    return r;
  }
  /** The common type of two values that end up in the same place. */
  private join(a0: Ty, b0: Ty, at: any, cx: Cx, what: string, code = "type-mismatch"): Ty {
    const a = prune(a0), b = prune(b0);
    if (isNever(a)) return b;
    if (isNever(b)) return a;
    if (this.numeric(a) && this.numeric(b)) {
      if (!a.v && isFloat(a.n)) return a;
      if (!b.v && isFloat(b.n)) return b;
      return this.joinInt(a, b);
    }
    this.why = "";
    if (this.unify(a, b)) return !a.v && a.n === "?" ? b : a;
    this.mismatch(at, a, b, what, cx, code);
    return a;
  }
  private structLit(e: any, env: Env | null, cx: Cx, exp?: Ty): Ty {
    const name: string = e.path[e.path.length - 1], owner = e.path.length > 1 ? this.ownerName(e.path[e.path.length - 2], cx) : null;
    let ty: Ty, fields: Map<string, Ty>, label: string;
    if (owner && this.enums.has(owner)) {
      const v = this.variantInst(name, owner, e, cx, exp);
      if (!v) { for (const f of e.fields) this.infer(f.value, env, cx); return ANY; }
      if (!v.structFields) this.error(`variant \`${owner}::${name}\` has no named fields`, e.sp, "unknown-field", cx.b);
      e._variant = name; e._enum = owner;
      ty = v.ty; label = `${owner}::${name}`; fields = new Map((v.structFields ?? []).map((f) => [f.name, f.ty]));
    } else {
      const sname = name === "Self" ? this.ownerName("Self", cx) : this.aliases.has(name) ? this.ownerName(name, cx) : name;
      const d = this.structs.get(sname);
      if (!d) { this.error(`unknown struct \`${name}\`${this.near(name, this.structs.keys())}`, e.sp, "unknown-struct", cx.b); for (const f of e.fields) this.infer(f.value, env, cx); return ANY; }
      const h = headArgs(exp, sname), args = d.generics.map((_, i) => h?.[i] ?? fresh()), gens = new Map(d.generics.map((g, i) => [g, args[i]]));
      e._struct = sname;
      ty = con(sname, args); label = sname;
      this.noteMade(e, ty as TCon, cx);
      fields = new Map(d.node.tupleFields ? d.node.tupleFields.map((t: any, i: number) => [String(i), this.type(t, gens, ty, d.node.sp)]) : (d.node.fields ?? []).filter((f: any) => !f.ghost).map((f: any) => [f.name, this.type(f.ty, gens, ty, f.sp)]));
    }
    e._fields = [...fields.keys()];
    const seen = new Set<string>();
    for (const f of e.fields) {
      const want = fields.get(f.name);
      if (seen.has(f.name)) this.error(`field \`${f.name}\` is given more than once`, f.sp, "duplicate-definition", cx.b);
      seen.add(f.name);
      if (!want) { this.error(`unknown field \`${f.name}\` for \`${label}\`${this.near(f.name, fields.keys())}`, f.sp, "unknown-field", cx.b); this.infer(f.value, env, cx); }
      else this.want(f.value, env, cx, want, `field \`${f.name}\` of \`${label}\``);
    }
    const missing = [...fields.keys()].filter((f) => !seen.has(f));
    if (missing.length && [...seen].every((f) => fields.has(f))) this.error(`missing field ${missing.map((f) => `\`${f}\``).join(", ")} in \`${label}\` literal`, e.sp, "missing-field", cx.b);
    return ty;
  }

  // ------------------------------------------------------------ control flow

  /** The type of the last expression; without one `()`, or `!` if the end is never reached. */
  private block(e: any, env: Env | null, cx: Cx, exp?: Ty, discard = false): Ty {
    let value: Ty | null = null;
    const { gone } = this.aside(cx, () => {
      for (const st of e.stmts) {
        env = this.statement(st, env, cx);
        if (cx.b.pend.length) this.solve(cx.b);
      }
      if (!e.tail) return;
      if (e.tail.k === "let") this.statement(e.tail, env, cx);
      else if (discard) this.discard(e.tail, env, cx);
      else {
        value = this.infer(e.tail, env, cx, exp);
        if (this.joined.delete(e.tail)) this.joined.add(e);
      }
    });
    cx.b.gone ||= gone;
    return value ?? (gone ? NEVER : UNIT);
  }
  private statement(st: any, env: Env | null, cx: Cx): Env | null {
    if (st.k === "let") {
      const annot = st.ty ? this.type(st.ty, cx.gens, cx.self, st.sp) : null;
      let t: Ty;
      if (!st.init) { this.error("this `let` has no value: write `let name = value;`", st.sp, "uninitialised", cx.b); t = annot ?? fresh(); }
      else t = annot ? this.want(st.init, env, cx, annot, "this binding") : this.infer(st.init, env, cx);
      const ref = st.ty ? (st.ty.k === "tref" ? true : null) : isRefExpr(st.init);
      const before = this.errors, next = this.pattern(st.pat, t, env, cx, new Set(), st.pat.k === "pname" || st.pat.k === "pname_or_variant" ? ref : null);
      if (st.els) { if (!isNever(this.aside(cx, () => this.block(st.els, env, cx)).t)) this.error("the `else` block of `let ... else` must leave the function or loop", st.els.sp ?? st.sp, "let-else", cx.b); }
      else if (this.errors === before) this.covers(st.pat, t, st.sp, cx, ": use `match` or `if let`");
      return next;
    }
    if (st.k === "exprstmt") this.discard(st.expr, env, cx); else this.infer(st, env, cx);
    return env;
  }
  /** A pattern without another arm has to match every value. */
  private covers(p: any, t: Ty, sp: any, cx: Cx, hint: string) {
    if (isSimple(p)) return;
    cx.b.late.push(() => {
      const w = irrefutable(this, p, t);
      if (w) this.error(`this pattern does not cover \`${w}\`${hint}`, p.sp ?? sp, "refutable-pattern", cx.b);
    });
  }
  /** A value nobody reads: branches may have different types. */
  private discard(e: any, env: Env | null, cx: Cx): Ty {
    const t = e.k === "block" ? this.block(e, env, cx, undefined, true) : e.k === "if" ? this.ifExpr(e, env, cx, undefined, true) : e.k === "match" ? this.matchExpr(e, env, cx, undefined, true) : null;
    return t ?? this.infer(e, env, cx);
  }
  private condition(e: any, env: Env | null, cx: Cx, what: string) {
    const t = this.infer(e, env, cx);
    if (!this.unify(t, BOOL)) this.error(`${what} must be bool, found \`${show(t)}\`${this.condHint(t)}`, e.sp, "cond-type", cx.b);
  }
  private condHint(t0: Ty): string {
    const t = prune(t0);
    if (t.v) return t.lit ? "; compare it, for example `x != 0`" : "";
    return isNum(t.n) ? "; compare it, for example `x != 0`" : t.n === "Option" ? "; use `is_some()` or `match`" : t.n === "Result" ? "; use `is_ok()` or `match`" : t.n === "str" || t.n === "Vec" ? "; use `!x.is_empty()`" : "";
  }
  private ifExpr(e: any, env: Env | null, cx: Cx, exp?: Ty, discard = false): Ty {
    let inner = env;
    if (e.pat) {
      const t = this.infer(e.cond, env, cx);
      inner = this.pattern(e.pat, t, env, cx, new Set(), null);
    } else this.condition(e.cond, env, cx, "the `if` condition");
    if (discard) return this.unread([[e.then, inner], ...(e.els ? [[e.els, env] as [any, Env | null]] : [])], cx, !!e.els);
    if (!e.els) {
      const { t } = this.aside(cx, () => this.block(e.then, inner, cx));
      this.why = "";
      if (!isNever(t) && !this.unify(t, UNIT)) this.error(`this \`if\` gives \`${show(t)}\` but has no \`else\`: without one there is no value when the condition is false`, e.sp, "if-without-else", cx.b);
      return UNIT;
    }
    return this.branches([[e.then, inner], [e.els, env]], e, cx, exp, "this branch");
  }
  /** Branches whose values nobody reads. `all`: one of them runs. */
  private unread(list: [any, Env | null][], cx: Cx, all: boolean): Ty {
    let gone = all;
    for (const [body, env] of list) gone = this.aside(cx, () => this.discard(body, env, cx)).gone && gone;
    cx.b.gone ||= gone;
    return gone ? NEVER : UNIT;
  }
  /** Branches of one `if` or `match`: each fits the expected type, or all agree. */
  private branches(list: [any, Env | null][], e: any, cx: Cx, exp: Ty | undefined, what: string): Ty {
    const x = exp && prune(exp), fixed = x && !x.v && x.n !== "?" ? x : undefined;
    let out: Ty = NEVER, all = list.length > 0;
    for (const [body, env] of list) {
      const { t, gone } = this.aside(cx, () => this.infer(body, env, cx, fixed));
      all &&= gone;
      if (fixed) {
        this.why = "";
        if (!this.joined.delete(body) && !this.fits(t, fixed)) this.mismatch(body, fixed, t, what, cx, "branch-type");
        if (!isNever(t)) out = fixed;
      } else out = this.join(out, t, body, cx, what, "branch-type");
    }
    cx.b.gone ||= all;
    if (fixed) this.joined.add(e);
    return out;
  }
  private matchExpr(e: any, env: Env | null, cx: Cx, exp?: Ty, discard = false): Ty {
    const scrut = this.infer(e.scrut, env, cx);
    const list: [any, Env | null][] = [];
    let sound = true;
    for (const arm of e.arms) {
      const before = this.errors;
      let inner = env;
      let first: Set<string> | null = null, firstEnv: Env | null = null;
      for (const pat of arm.pats) {
        const names = new Set<string>();
        this.sameAs = firstEnv;
        const next = this.pattern(pat, scrut, env, cx, names, null);
        this.sameAs = null;
        if (!first) { first = names; firstEnv = next; inner = next; continue; }
        const same = names.size === first.size && [...names].every((n) => first!.has(n));
        if (!same) this.error("every alternative of `|` must bind the same names", pat.sp, "pattern-type", cx.b);
        else for (const n of names) if (!this.unify(this.lookup(next, n)!.ty, this.lookup(firstEnv, n)!.ty)) this.error(`\`${n}\` has a different type in this alternative`, pat.sp, "pattern-type", cx.b);
      }
      if (this.errors > before) sound = false;
      if (arm.guard) this.aside(cx, () => this.condition(arm.guard, inner, cx, "a match guard"));
      list.push([arm.body, inner]);
    }
    if (sound && (!cx.b.quiet || ground(scrut))) cx.b.late.push(() => checkMatch(this, e, scrut, (msg, sp, code) => this.error(msg, sp, code, cx.b), (msg, sp, code) => this.warn(msg, sp, code)));
    if (discard) return this.unread(list, cx, list.length > 0);
    return this.branches(list, e, cx, exp, "this arm");
  }
  private loop(e: any, env: Env | null, cx: Cx): Ty {
    let inner = env;
    if (e.k === "while") {
      cx.loops.push({ ty: null, broke: false, k: "condition" });
      if (e.pat) inner = this.pattern(e.pat, this.infer(e.cond, env, cx), env, cx, new Set(), null);
      else this.condition(e.cond, env, cx, "the loop condition");
      cx.loops.pop();
    }
    if (e.k === "for") {
      const it = this.infer(e.iter, env, cx), elem = this.iterates(it, e.iter, cx), before = this.errors;
      inner = this.pattern(e.pat, elem, env, cx, new Set(), null);
      if (this.errors === before) this.covers(e.pat, elem, e.sp, cx, "");
    }
    if (e.invariant) this.want(e.invariant, inner, { ...cx, contract: true }, BOOL, "an `invariant` clause", "contract-type");
    if (e.decreases) this.class(e.decreases, inner, { ...cx, contract: true }, C.INT, "a `decreases` measure");
    const l = { ty: null as Ty | null, broke: false, k: e.k };
    cx.loops.push(l);
    this.aside(cx, () => this.block(e.body, inner, cx, undefined, true));
    cx.loops.pop();
    if (e.k !== "loop") return UNIT;
    return l.broke ? l.ty ?? UNIT : NEVER;
  }
  private iterates(it: Ty, e: any, cx: Cx): Ty {
    const out = fresh();
    this.later(cx, (final) => {
      const t = settled(it);
      if (!t) { if (!final) return false; this.miss(e, cx); this.unify(out, ANY); return true; }
      const n = t.n;
      const el: Ty | null = n === "Vec" || n === "Range" || n === "HashSet" ? t.a[0] : n === "str" ? CHAR : n === "Map" ? con("(", [t.a[0], t.a[1]]) : n === "?" || n === "!" ? t : null;
      this.why = "";
      if (!el) this.error(`cannot loop over \`${show(t)}\`${isInt(n) ? "; use a range: `0..n`" : n === "Option" ? "; use `if x.is_some()` or `match`" : n === "Json" ? "; take the `Vec` out with `match` first: `Json::Arr(items) => ..`" : ""}`, e.sp, "not-iterable", cx.b);
      if (!this.unify(out, el ?? ANY)) this.mismatch(e, out, el!, "the loop variable", cx);
      return true;
    });
    return out;
  }
  private returns(e: any, env: Env | null, cx: Cx) {
    if (cx.declared) {
      if (e.value) this.want(e.value, env, cx, cx.ret, "this `return`", "return-type");
      else { this.why = ""; if (!this.unify(cx.ret, UNIT)) this.error(`\`return\` needs a value of type \`${show(cx.ret)}\``, e.sp, "return-type", cx.b); }
      return;
    }
    cx.rets.push({ at: e.value ?? e, ty: e.value ? this.infer(e.value, env, cx) : UNIT });
  }
  /** The type of a body without a declared return type: its last value and every `return` and `?` agree. */
  private joinReturns(t: Ty, cx: Cx): Ty {
    for (const r of cx.rets) {
      if (!r.early) { t = this.join(t, r.ty, r.at, cx, "this `return`"); continue; }
      const p = prune(t);
      this.why = "";
      if (isNever(p)) t = r.ty;
      else if (!this.unify(p, r.ty)) this.error(`\`?\` returns \`${show(r.ty)}\` early, but this function ${show(p) === "()" ? `ends without a value: end it with \`${show(r.ty).startsWith("Option") ? "Some(..)" : "Ok(..)"}\` or handle the failure with \`match\`` : `gives \`${show(p)}\``}`, r.at.sp, "try-type", cx.b);
    }
    return t;
  }
  private tryExpr(e: any, env: Env | null, cx: Cx): Ty {
    const t = this.infer(e.expr, env, cx), out = fresh();
    this.later(cx, (final) => {
      const p = settled(t);
      if (!p) { if (!final) return false; this.miss(e.expr, cx); this.unify(out, ANY); return true; }
      if (p.n === "?" || p.n === "!") { this.unify(out, ANY); return true; }
      if (p.n !== "Option" && p.n !== "Result") { this.error(`\`?\` needs an \`Option\` or a \`Result\`, found \`${show(p)}\``, e.sp, "try-type", cx.b); this.unify(out, ANY); return true; }
      this.unify(out, p.a[0]);
      this.why = "";
      const back = p.n === "Option" ? con("Option", [fresh()]) : con("Result", [fresh(), p.a[1]]);
      if (!cx.declared) { cx.rets.push({ at: e, ty: back, early: true }); return true; }
      if (!this.within(back, cx.ret)) this.error(`\`?\` returns \`${show(back)}\` early, but the function returns \`${show(cx.ret)}\`${p.n === "Result" && prune(cx.ret).v === false && (prune(cx.ret) as TCon).n !== "Result" ? "; declare `-> Result<.., ..>` or handle the error with `match`" : ""}`, e.sp, "try-type", cx.b);
      return true;
    });
    return out;
  }

  // ------------------------------------------------------------ patterns

  /** Bind the names of `p` in a new scope, checking it against the type it is matched with. */
  private pattern(p: any, t0: Ty, env: Env | null, cx: Cx, names: Set<string>, ref: boolean | null): Env | null {
    const put = (name: string, ty: Ty): Env | null => {
      if (name === "_") return env;
      if (names.has(name)) this.error(`\`${name}\` is bound more than once in this pattern`, p.sp, "duplicate-definition", cx.b);
      names.add(name);
      return this.declare(p, name, ty, ref, env, cx);
    };
    const bad = (msg: string, code = "pattern-type") => this.error(msg, p.sp, code, cx.b);
    const against = (ty: Ty, what: string) => { this.why = ""; if (!this.unify(t0, ty)) bad(`this pattern matches \`${what}\`, but the value is \`${show(t0)}\``); };
    switch (p.k) {
      case "pwild": return env;
      case "pname": return put(p.name, t0);
      case "pref": return this.pattern(p.inner, t0, env, cx, names, null);
      case "plit": {
        const kind = p.litKind === "num" ? (p.f || !Number.isInteger(p.v) ? "float" : "int") : p.litKind;
        if (kind === "int") this.intPattern(t0, [p.v], p, cx);
        else against(kind === "float" ? F64 : kind === "str" ? STR : kind === "char" ? CHAR : BOOL, kind === "float" ? "f64" : kind);
        return env;
      }
      case "prange": {
        if (p.litKind === "char") against(CHAR, "char");
        else if (p.litKind === "num") this.intPattern(t0, [p.lo, p.hi], p, cx);
        else bad("a range pattern needs integers or characters");
        if (p.lo > p.hi || (p.lo === p.hi && !p.incl)) bad("this range pattern is empty");
        return env;
      }
      case "ptuple": {
        const t = prune(t0);
        if (!t.v && t.n === "(" && t.a.length !== p.elems.length) { bad(`this pattern has ${plural(p.elems.length, "element")}, the tuple ${t.a.length}`); return this.wildcard(p.elems, env, cx, names); }
        const parts = !t.v && t.n === "(" ? t.a : p.elems.map(() => isNever(t) ? NEVER : fresh());
        if (t.v || t.n !== "(") against(p.elems.length ? con("(", parts) : UNIT, "a tuple");
        p.elems.forEach((x: any, i: number) => { env = this.pattern(x, parts[i], env, cx, names, null); });
        return env;
      }
      case "pname_or_variant": {
        const name: string = p.name, h = prune(t0);
        const isVariant = /^[A-Z]/.test(name) && (BUILTIN_VARIANTS[name] || this.variantOwner.has(name));
        if (!isVariant) {
          if (/^[A-Z]/.test(name) && this.structs.has(name) && !this.structs.get(name)!.node.fields?.length && !this.structs.get(name)!.node.tupleFields) { p._struct = name; against(con(name), name); return env; }
          if (/^[A-Z]/.test(name) && this.consts.has(name)) { bad(`\`${name}\` is a constant; in a pattern this name would match everything. Compare it in a guard: \`x if x == ${name}\``, "constant-pattern"); return env; }
          if (/^[A-Z]/.test(name) && !h.v && this.enums.has(h.n)) { bad(`no variant \`${name}\` on type \`${h.n}\`${this.near(name, this.enums.get(h.n)!.variants.keys())}`, "unknown-variant"); return env; }
          return put(name, t0);
        }
        return this.variantPattern(p, name, null, [], t0, env, cx, names);
      }
      case "pvariant": {
        const name: string = p.path[p.path.length - 1], owner = p.path.length > 1 ? this.ownerName(p.path[p.path.length - 2], cx) : null;
        const sname = name === "Self" ? this.ownerName(name, cx) : name, s = !owner ? this.structs.get(sname) : null;
        if (s?.node.tupleFields) {
          const args = s.generics.map(() => fresh()), ty = con(sname, args), gens = new Map(s.generics.map((g, i) => [g, args[i]]));
          p._struct = sname;
          against(ty, sname);
          const fs = s.node.tupleFields.map((t: any) => this.type(t, gens, ty, p.sp));
          if (fs.length !== p.args.length) { bad(`\`${sname}\` holds ${plural(fs.length, "value")}, this pattern has ${p.args.length}`, "arity"); return this.wildcard(p.args, env, cx, names); }
          p.args.forEach((x: any, i: number) => { env = this.pattern(x, fs[i], env, cx, names, null); });
          return env;
        }
        return this.variantPattern(p, name, owner, p.args ?? [], t0, env, cx, names);
      }
      case "pstruct": {
        const name: string = p.path[p.path.length - 1], owner = p.path.length > 1 ? this.ownerName(p.path[p.path.length - 2], cx) : null;
        let fields: { name: string; ty: Ty }[], label = name;
        if (owner && this.enums.has(owner)) {
          const v = this.variantInst(name, owner, p, cx, t0);
          if (!v) return this.wildcard(p.fields.map((f: any) => f.pat), env, cx, names);
          p._variant = name; p._enum = owner;
          against(v.ty, show(v.ty));
          if (!v.structFields) { bad(`variant \`${owner}::${name}\` has no named fields`, "unknown-field"); return this.wildcard(p.fields.map((f: any) => f.pat), env, cx, names); }
          fields = v.structFields; label = `${owner}::${name}`;
        } else {
          const sname = name === "Self" ? this.ownerName(name, cx) : name, d = this.structs.get(sname);
          if (!d) { bad(`unknown struct \`${name}\`${this.near(name, this.structs.keys())}`, "unknown-struct"); return this.wildcard(p.fields.map((f: any) => f.pat), env, cx, names); }
          const args = d.generics.map(() => fresh()), ty = con(sname, args), gens = new Map(d.generics.map((g, i) => [g, args[i]]));
          p._struct = sname;
          against(ty, sname);
          fields = d.node.tupleFields ? d.node.tupleFields.map((t: any, i: number) => ({ name: String(i), ty: this.type(t, gens, ty, p.sp) })) : (d.node.fields ?? []).filter((f: any) => !f.ghost).map((f: any) => ({ name: f.name, ty: this.type(f.ty, gens, ty, f.sp) }));
        }
        const seen = new Set<string>();
        for (const f of p.fields) {
          const d = fields.find((x) => x.name === f.name);
          if (seen.has(f.name)) bad(`field \`${f.name}\` is matched more than once`, "duplicate-definition");
          seen.add(f.name);
          if (!d) this.error(`\`${label}\` has no field \`${f.name}\`${this.near(f.name, fields.map((x) => x.name))}`, f.pat.sp ?? p.sp, "unknown-field", cx.b);
          env = this.pattern(f.pat, d?.ty ?? ANY, env, cx, names, null);
        }
        const missing = fields.filter((f) => !seen.has(f.name));
        if (missing.length && !p.rest && p.fields.every((f: any) => fields.some((x) => x.name === f.name))) bad(`this pattern does not mention field ${missing.map((f) => `\`${f.name}\``).join(", ")}; add \`..\` to ignore the rest`, "missing-field");
        return env;
      }
      default: return env;
    }
  }
  private wildcard(ps: any[], env: Env | null, cx: Cx, names: Set<string>): Env | null {
    for (const x of ps) env = this.pattern(x, ANY, env, cx, names, null);
    return env;
  }
  private intPattern(t0: Ty, values: number[], p: any, cx: Cx) {
    const t = prune(t0);
    if (!t.v && isFloat(t.n)) return;
    const lit = fresh(0, true);
    if (!this.unify(t0, lit)) { this.error(`this pattern matches an integer, but the value is \`${show(t0)}\``, p.sp, "pattern-type", cx.b); return; }
    cx.b.late.push(() => {
      const q = prune(t0), r = q.v ? null : INT_RANGES[q.n];
      for (const v of values) if (r && (v < r.lo || v > r.hi)) { this.error(`${v} does not fit in ${(q as TCon).n}, so this pattern never matches`, p.sp, "literal-range", cx.b); return; }
    });
  }
  private variantPattern(p: any, name: string, owner: string | null, args: any[], t0: Ty, env: Env | null, cx: Cx, names: Set<string>): Env | null {
    const t = prune(t0);
    const mine = !t.v && this.enums.has(t.n) ? t.n : null;
    if (!owner && !BUILTIN_VARIANTS[name] && !this.variantOwner.has(name)) {
      this.error(`no variant \`${name}\`${mine ? ` on type \`${mine}\`${this.near(name, this.enums.get(mine)!.variants.keys())}` : ""}`, p.sp, "unknown-variant", cx.b);
      return this.wildcard(args, env, cx, names);
    }
    const v = this.variantInst(name, owner, p, cx, t0);
    if (!v) return this.wildcard(args, env, cx, names);
    this.why = "";
    if (!this.unify(t0, v.ty)) { this.error(`this pattern matches \`${v.owner}::${name}\`, but the value is \`${show(t0)}\``, p.sp, "pattern-type", cx.b); return this.wildcard(args, env, cx, names); }
    this.variants.add(p);
    p._variant = name; p._enum = v.owner;
    if (v.structFields) { this.error(`variant \`${name}\` has named fields: write \`${v.owner}::${name} { ${v.structFields.map((f) => f.name).join(", ")} }\``, p.sp, "arity", cx.b); return this.wildcard(args, env, cx, names); }
    if (v.fields.length !== args.length) { this.error(`variant \`${name}\` holds ${plural(v.fields.length, "value")}, this pattern has ${args.length}`, p.sp, "arity", cx.b); return this.wildcard(args, env, cx, names); }
    args.forEach((x: any, i: number) => { env = this.pattern(x, v.fields[i], env, cx, names, null); });
    return env;
  }

  // ------------------------------------------------------------ calls

  private closure(e: any, env: Env | null, cx: Cx, exp?: Ty): Ty {
    const h = headArgs(exp, "fn"), hint = h && h.length === e.params.length + 1 ? h : null;
    const seen = new Set<string>();
    const params = e.params.map((p: any, i: number) => {
      const t = p.ty ? this.type(p.ty, cx.gens, cx.self, p.sp) : hint ? hint[i] : fresh();
      if (p.name !== "_" && seen.has(p.name)) this.error(`parameter \`${p.name}\` is declared more than once`, p.sp, "duplicate-definition", cx.b);
      seen.add(p.name);
      return t;
    });
    let inner = env;
    e.params.forEach((p: any, i: number) => { if (p.name !== "_") inner = this.declare(p, p.name, params[i], null, inner, cx); });
    const want = hint ? prune(hint[params.length]) : null;
    const unit = !!want && !want.v && want.n === "(" && !want.a.length;
    const sub: Cx = { ...cx, ret: fresh(), declared: false, rets: [], loops: [] };
    let t = this.aside(cx, () => unit ? this.discard(e.body, inner, sub) : this.infer(e.body, inner, sub, want && !want.v ? want : undefined)).t;
    if (!unit) this.joined.delete(e.body);
    else if (!prune(t).v && !isNever(t)) t = UNIT;
    // `?` inside may add an early return once its operand is known
    t = this.joinReturns(t, sub);
    sub.declared = true;
    this.unify(sub.ret, t);
    return con("fn", [...params, t]);
  }

  /** Types of the arguments: closures last, so that their parameters are known. */
  private args(list: any[], ps: Ty[], env: Env | null, cx: Cx, what: (i: number) => string) {
    for (const pass of [false, true]) list.forEach((a, i) => {
      if ((a.k === "closure") !== pass) return;
      if (ps[i]) this.want(a, env, cx, ps[i], what(i)); else this.infer(a, env, cx);
    });
  }
  private bySig(text: string, e: any, args: any[], env: Env | null, cx: Cx, name: string, bound: Record<string, Ty> = {}): Ty {
    const s = parseSig(text), map = new Map<TVar, Ty>();
    for (const l in s.letters) if (bound[l]) map.set(s.letters[l], bound[l]);
    const ps = s.ps.map((p) => copyTy(p, map)), rest = s.rest && copyTy(s.rest, map);
    const min = ps.length - s.optional;
    if (args.length < min || (args.length > ps.length && !rest)) {
      this.error(`function \`${name}\` takes ${s.optional ? `${min} to ${ps.length} arguments` : plural(ps.length, "argument")} but ${args.length} supplied`, e.sp, "arity", cx.b);
      for (const a of args) this.infer(a, env, cx);
      return copyTy(s.ret, map);
    }
    if (rest) while (ps.length < args.length) ps.push(copyTy(s.rest!, new Map(map)));
    this.args(args, ps, env, cx, () => `\`${name}\``);
    return copyTy(s.ret, map);
  }

  private call(e: any, env: Env | null, cx: Cx, exp?: Ty): Ty {
    const f = e.f;
    if (f.k === "name") {
      const v = this.lookup(env, f.name);
      if (v) { f._vn = v.id; this.localCalls.set(e, f.name); return this.callValue(e, v.ty, env, cx, f.name); }
      if (BUILTIN_VARIANTS[f.name]) return this.construct(e, f.name, null, env, cx, exp);
      const d = this.fnNamed(f.name, cx);
      if (d) return this.callFn(d, e, null, e.args, env, cx, f.name);
      const s = this.structs.get(f.name === "Self" ? this.ownerName("Self", cx) : f.name);
      if (s) return this.tupleStruct(e, s, env, cx, exp);
      if (this.variantOwner.has(f.name) && /^[A-Z]/.test(f.name)) return this.construct(e, f.name, null, env, cx, exp);
      const b = this.builtin(f.name, e, env, cx, exp);
      if (b) return b;
      const mods = (this.inModules.get(f.name) ?? []).map((x) => `\`${x.ns}::${f.name}\``);
      this.error(mods.length ? `\`${f.name}\` can be ${mods.join(" or ")}: write which one` : `cannot find function \`${f.name}\`${this.near(f.name, this.visible(env))}`, f.sp, "unknown-function", cx.b);
      for (const a of e.args) this.infer(a, env, cx);
      return ANY;
    }
    if (f.k === "path") return this.callPath(e, f, env, cx, exp);
    return this.callValue(e, this.infer(f, env, cx), env, cx, null);
  }
  private callValue(e: any, ft: Ty, env: Env | null, cx: Cx, name: string | null): Ty {
    const t = prune(ft), label = name ? `\`${name}\`` : "this function";
    if (t.v) {
      if (t.lit) { this.error(`${label} is an integer, not a function`, e.sp, "not-callable", cx.b); return ANY; }
      const as = e.args.map((a: any) => this.infer(a, env, cx)), out = fresh();
      if (!this.unify(t, con("fn", [...as, out]))) { this.error(`${label} cannot be called here: its type would contain itself`, e.sp, "not-callable", cx.b); return ANY; }
      return out;
    }
    if (t.n === "?" || t.n === "!") { for (const a of e.args) this.infer(a, env, cx); return t; }
    if (t.n !== "fn") {
      this.error(`${label} is not a function, its type is \`${show(t)}\``, e.sp, "not-callable", cx.b);
      for (const a of e.args) this.infer(a, env, cx);
      return ANY;
    }
    const n = t.a.length - 1;
    if (e.args.length !== n) this.error(`${label} takes ${plural(n, "argument")} but ${e.args.length} supplied`, e.sp, "arity", cx.b);
    this.args(e.args, t.a.slice(0, n), env, cx, () => label);
    return t.a[n];
  }
  private construct(e: any, name: string, owner: string | null, env: Env | null, cx: Cx, exp?: Ty): Ty {
    const v = this.variantInst(name, owner, e, cx, exp);
    if (!v) { for (const a of e.args) this.infer(a, env, cx); return ANY; }
    e._variant = name; e._enum = v.owner;
    if (v.structFields) this.error(`variant \`${name}\` has named fields: write \`${v.owner}::${name} { ${v.structFields.map((f) => f.name + ": ..").join(", ")} }\``, e.sp, "arity", cx.b);
    else if (v.fields.length !== e.args.length) this.error(`variant \`${name}\` holds ${plural(v.fields.length, "value")} but ${e.args.length} supplied`, e.sp, "arity", cx.b);
    this.args(e.args, v.fields, env, cx, () => `\`${name}\``);
    return v.ty;
  }
  private tupleStruct(e: any, d: Decl, env: Env | null, cx: Cx, exp?: Ty): Ty {
    const name = d.node.name, h = headArgs(exp, name), args = d.generics.map((_, i) => h?.[i] ?? fresh()), ty = con(name, args), gens = new Map(d.generics.map((g, i) => [g, args[i]]));
    if (!d.node.tupleFields) { this.structValue(e, name, d, cx); for (const a of e.args) this.infer(a, env, cx); return ty; }
    e._struct = name;
    this.noteMade(e, ty as TCon, cx);
    const fs = d.node.tupleFields.map((t: any) => this.type(t, gens, ty, e.sp));
    if (fs.length !== e.args.length) this.error(`struct \`${name}\` holds ${plural(fs.length, "value")} but ${e.args.length} supplied`, e.sp, "arity", cx.b);
    this.args(e.args, fs, env, cx, () => `\`${name}\``);
    return ty;
  }
  private callPath(e: any, f: any, env: Env | null, cx: Cx, exp?: Ty): Ty {
    const parts: string[] = f.parts, name = parts[parts.length - 1], raw = parts[parts.length - 2], owner = this.ownerName(raw, cx), full = parts.join("::");
    const rest = () => { for (const a of e.args) this.infer(a, env, cx); return ANY; };
    if (this.enums.get(owner)?.variants.has(name) || ((owner === "Option" || owner === "Result") && BUILTIN_VARIANTS[name])) return this.construct(e, name, owner, env, cx, exp);
    const m = this.methods.get(owner)?.get(name) ?? this.traitDefault(owner, name);
    if (m) {
      const generic = cx.gens.get(raw), self = raw === "Self" ? cx.self : generic ?? null;
      return this.callFn(m, e, self ? { self } : null, e.args, env, cx, full);
    }
    const s = CONSTRUCTORS[`${owner}::${name}`];
    if (s && !this.structs.has(owner)) {
      const h = headArgs(exp, owner);
      const letters: Record<string, Ty> = !h ? {} : owner === "Map" ? { K: h[0], V: h[1] } : { T: h[0], Q: h[0] };
      return this.bySig(s, e, e.args, env, cx, full, letters);
    }
    const fn = this.fns.get(`${raw}::${name}`) ?? (raw === "self" ? this.fnNamed(name, cx) : raw === "super" || raw === "crate" ? this.fns.get(name) : undefined);
    if (fn) return this.callFn(fn, e, null, e.args, env, cx, full);
    const trait = this.traits.get(raw)?.fns.get(name);
    if (trait) return this.traitCall(e, raw, trait, env, cx, full);
    if (owner === "?") return rest();
    if (TRANSPARENT.has(owner) && name === "new" && e.args.length === 1) return this.infer(e.args[0], env, cx, exp);
    // `i64::abs(x)`: a built-in method written as a function
    if (e.args.length && METHOD_SIGS.get(tableOf(owner))?.has(name)) return this.method({ ...e, k: "method", obj: e.args[0], args: e.args.slice(1), name, call: e }, env, cx, exp);
    const among = [...(this.methods.get(owner)?.keys() ?? []), ...(this.enums.get(owner)?.variants.keys() ?? [])];
    this.error(this.structs.has(owner) || this.enums.has(owner) ? `no function \`${name}\` on type \`${owner}\`${this.near(name, among)}` : `cannot find function \`${full}\``, f.sp, "unknown-function", cx.b);
    return rest();
  }
  private traitDefault(owner: string, name: string): FnDecl | undefined {
    for (const t of this.impls.get(owner) ?? []) for (const s of [t, ...this.supers(t)]) { const d = this.traits.get(s)?.fns.get(name); if (d?.node.body) return d; }
    return undefined;
  }
  private traitCall(e: any, trait: string, d: FnDecl, env: Env | null, cx: Cx, full: string): Ty {
    if (!d.node.params[0]?.selfKind || !e.args.length) { this.error(`cannot tell which type's \`${full}\` is meant: name the type`, e.sp, "unknown-function", cx.b); for (const a of e.args) this.infer(a, env, cx); return ANY; }
    return this.method({ k: "method", obj: e.args[0], name: d.node.name, args: e.args.slice(1), sp: e.sp, call: e }, env, cx);
  }

  /** Call a declared function; `recv` is the value before the dot. */
  private callFn(d: FnDecl, e: any, recv: { self: Ty; value?: boolean } | null, args: any[], env: Env | null, cx: Cx, name: string): Ty {
    d.used = true;
    const use = this.use(e.call ?? e, d, cx);
    const ps = d.node.params as any[], hasSelf = !!ps[0]?.selfKind, skip = hasSelf && recv?.value ? 1 : 0;
    const wantN = ps.length - skip;
    const kind = recv?.value ? "method" : "function";
    if (hasSelf === false && recv?.value) { this.error(`\`${name}\` has no \`self\` parameter: call it as \`${d.owner}::${name}(...)\``, e.sp, "arity", cx.b); for (const a of args) this.infer(a, env, cx); return ANY; }
    let gens: Map<string, Ty>, self: Ty | null, params: Ty[], ret: Ty, inst: Inst | null = null;
    if (!d.open) {
      inst = use.inst = this.closedInst(d);
      ({ params, self, gens, ret } = inst);
    } else {
      const traitDefault = !d.ownerTy && !!d.trait;
      gens = new Map([...d.implGenerics, ...(d.node.generics ?? [])].map((g: string) => [g, fresh()]));
      self = traitDefault ? recv?.self ?? null : d.ownerTy ? this.type(d.ownerTy, gens, null, d.node.sp) : null;
      if (recv && self && !traitDefault) this.unify(self, recv.self);
      e.turbo?.forEach((t: any, i: number) => { const g = d.node.generics?.[i]; if (g) this.unify(gens.get(g)!, this.type(t, cx.gens, cx.self, e.sp)); });
      ({ params, ret } = this.signatureTypes(d, gens, self));
    }
    if (args.length !== wantN) {
      this.error(`${kind} \`${name}\` takes ${plural(wantN, "argument")} but ${args.length} supplied`, e.sp, "arity", cx.b);
      for (const a of args) this.infer(a, env, cx);
      return d.node.async ? con("Future", [ret]) : ret;
    }
    this.args(args, params.slice(skip), env, cx, (i) => `parameter \`${ps[i + skip].name}\` of \`${name}\``);
    if (d.open) {
      this.bounds(d, gens, e, cx, name);
      inst = this.instance(use, gens, self, params, ret, cx, name);
      if (inst) ret = inst.ret;
    } else if (!d.node.ret && inst && !inst.done && !inst.busy) this.body(inst);
    return d.node.async ? con("Future", [ret]) : ret;
  }
  /** `at` runs a function; the code for its types comes later. */
  private use(at: any, decl: FnDecl, cx: Cx, dyn = false): Use {
    const u: Use = { by: cx.inst, decl, inst: null, dyn };
    this.uses.set(at, u);
    return u;
  }
  private bounds(d: FnDecl, gens: Map<string, Ty>, e: any, cx: Cx, name: string) {
    const list = [...(d.node.bounds ?? [])];
    for (const b of list) {
      const t = gens.get(b.name);
      if (!t) continue;
      for (const tr of b.traits) {
        if (tr.k === "tfn") { this.why = ""; if (!this.fits(t, this.type(tr, gens, cx.self, e.sp))) this.error(`\`${b.name}\` in \`${name}\` must be \`${show(this.type(tr, gens, cx.self, e.sp))}\`, found \`${show(t)}\``, e.sp, "trait-bound", cx.b); continue; }
        const trait = last(tr.name ?? "");
        cx.b.late.push(() => {
          this.why = "";
          if (!this.implements(t, trait)) this.error(`\`${show(t)}\` does not implement \`${trait}\`, which \`${name}\` requires of \`${b.name}\``, e.sp, "trait-bound", cx.b);
        });
      }
    }
  }
  /** The types that decide which code of an open function is meant. */
  private keyOf(gens: Map<string, Ty>, self: Ty | null, params: Ty[]): string { return [...gens.values(), ...(self ? [self] : []), ...params].map((t) => show(freeze(t))).join("|"); }
  /** The code of an open function for the types of this call; null when they are known only later. */
  private instance(use: Use, gens: Map<string, Ty>, self: Ty | null, params: Ty[], ret: Ty, cx: Cx, name: string): Inst | null {
    const d = use.decl;
    if (!d.node.body || d.endless) return null;
    const inferred = !d.node.ret || this.hasHole(d.node.ret);
    const make = (): Inst => ({ decl: d, node: copyOf(d), gens, self, params, ret, busy: false, done: false, label: calledWith(name, params), by: cx.inst });
    if ([...gens.values(), ...(self ? [self] : []), ...params].every(ground)) {
      const key = this.keyOf(gens, self, params);
      const hit = d.insts.get(key);
      if (hit) { use.inst = hit; if (inferred && !hit.done && !hit.busy) this.body(hit); return hit; }
      let chain = 0;
      for (let i = cx.inst; i; i = i.by) if (i.decl === d) chain++;
      if (d.insts.size >= MAX_COPIES || chain > MAX_CHAIN) return this.tooMany(name, d);
      const fz = new Map([...gens].map(([k, t]) => [k, freeze(t)]));
      const fs = self && freeze(self), s = this.signatureTypes(d, fz, d.ownerTy ? this.type(d.ownerTy, fz, null, d.node.sp) : fs);
      const i: Inst = { ...make(), gens: fz, self: fs, params: s.params.map((p, k) => (ground(p) ? p : freeze(params[k]))), ret: s.ret };
      d.insts.set(key, i);
      use.inst = i;
      if (inferred) this.body(i); else this.queue.push(i);
      return i;
    }
    // Recursion inside an unfinished call shares its types.
    const open = cx.b.live.find((x) => x.decl === d);
    if (open) { params.forEach((p, k) => this.unify(p, open.params[k])); return (use.inst = open); }
    if (!inferred && !params.some((p) => hasOpenFn(p)) && !d.node.params.some((p: any) => !p.selfKind && !p.ty)) {
      cx.b.late.push(() => { this.instanceLate(use, gens, self, params, ret, cx, name); });
      return null;
    }
    if (++cx.b.loose > MAX_LOOSE) return this.tooMany(name, d);
    const i = (use.inst = make());
    this.loose.push(i);
    cx.b.live.push(i);
    const note = cx.b.note;
    cx.b.note = i.label;
    this.body(i, cx.b);
    cx.b.note = note;
    cx.b.live.pop();
    return i;
  }
  private instanceLate(use: Use, gens: Map<string, Ty>, self: Ty | null, params: Ty[], ret: Ty, cx: Cx, name: string) {
    const fz = new Map([...gens].map(([k, t]) => [k, freeze(t)]));
    this.instance(use, fz, self && freeze(self), params.map(freeze), freeze(ret), cx, name);
  }
  private tooMany(name: string, d: FnDecl): null {
    d.endless = true;
    this.error(`\`${name}\` is used with too many different types: does it call itself with a new type each time?`, d.node.sp, "too-many-types");
    return null;
  }
  private fnValue(d: FnDecl, e: any, cx: Cx, exp?: Ty): Ty {
    d.used = true;
    const use = this.use(e, d, cx);
    const gens = this.instGens([...d.implGenerics, ...(d.node.generics ?? [])]);
    const self = d.ownerTy ? this.type(d.ownerTy, gens, null, d.node.sp) : null;
    if (!d.open) {
      const i = (use.inst = this.closedInst(d));
      if (!d.node.ret && !i.done && !i.busy) this.body(i);
      return con("fn", [...i.params, d.node.async ? con("Future", [i.ret]) : i.ret]);
    }
    const s = this.signatureTypes(d, gens, self);
    const h = headArgs(exp, "fn");
    if (h && h.length === s.params.length + 1) s.params.forEach((p, i) => this.unify(p, h[i]));
    const i = this.instance(use, gens, self, s.params, s.ret, cx, d.node.name), ret = i ? i.ret : s.ret;
    return con("fn", [...s.params, d.node.async ? con("Future", [ret]) : ret]);
  }

  // ------------------------------------------------------------ methods

  private method(e: any, env: Env | null, cx: Cx, exp?: Ty): Ty {
    const recv = this.infer(e.obj, env, cx), t = prune(recv);
    if (!t.v || t.lit) return this.methodOn(e, t, env, cx, exp);
    // The type of the value is not known yet: look the method up when it is.
    const out = fresh();
    this.later(cx, (final) => {
      const p = prune(recv);
      if (p.v && !p.lit) {
        if (!final) return false;
        const only = this.onlyOwner(e.name);
        if (only) { this.unify(p, only); if (prune(p).v) return true; }
        else {
          if (!this.anyMethod(e.name)) this.error(`no type has a method named \`${e.name}\``, e.sp, "unknown-method", cx.b);
          for (const a of e.args) this.infer(a, env, cx);
          this.miss(e.obj, cx);
          this.unify(out, ANY);
          return true;
        }
      }
      const r = this.methodOn(e, prune(recv), env, cx, exp);
      this.why = "";
      if (!this.unify(out, r)) this.mismatch(e, out, r, `\`${e.name}\``, cx);
      return true;
    });
    return out;
  }
  private anyMethod(name: string): boolean {
    for (const t of this.methods.values()) if (t.has(name)) return true;
    for (const t of this.traits.values()) if (t.fns.has(name)) return true;
    for (const t of METHOD_SIGS.values()) if (t.has(name)) return true;
    return false;
  }
  /** A method that exactly one type in the program has decides an otherwise unknown receiver. */
  private onlyOwner(name: string): Ty | null {
    let hit: string | null = null;
    for (const [n, t] of this.methods) if (t.has(name)) { if (hit) return null; hit = n; }
    if (!hit) return null;
    for (const t of METHOD_SIGS.values()) if (t.has(name)) return null;
    for (const t of this.traits.values()) if (t.fns.has(name)) return null;
    const d = this.structs.get(hit) ?? this.enums.get(hit);
    return d ? con(hit, d.generics.map(() => fresh())) : null;
  }
  private methodOn(e: any, t: Ty, env: Env | null, cx: Cx, exp?: Ty): Ty {
    const name: string = e.name, args: any[] = e.args ?? [];
    if (!t.v && (t.n === "?" || t.n === "!")) { for (const a of args) this.infer(a, env, cx); return t; }
    const head = t.v ? "i64" : t.n;
    let d = this.methods.get(head)?.get(name) ?? this.traitDefault(head, name);
    if (!d && t.v) for (const n of Object.keys(INT_RANGES)) if ((d = this.methods.get(n)?.get(name))) break;
    if (!d && head.startsWith("dyn ")) for (const s of [head.slice(4), ...this.supers(head.slice(4))]) if ((d = this.traits.get(s)?.fns.get(name))) return this.dynCall(d, e, t, args, env, cx);
    if (d) return this.callFn(d, e, { self: t, value: true }, args, env, cx, name);
    const special = this.specialMethod(e, t, head, name, args, env, cx, exp);
    // `1.min(2.5)` compares floats
    if (special) { if (name !== "parse") this.noteOn(e, name === "min" || name === "max" ? special : t, cx); return special; }
    const table = head === "Range" ? "Vec" : isInt(head) ? "int" : isFloat(head) ? "float" : head;
    const sig = METHOD_SIGS.get(table)?.get(name);
    if (sig) {
      this.noteOn(e, t, cx);
      const a = t.v ? [] : t.a;
      const bound: Record<string, Ty> = table === "Map" ? { K: a[0], V: a[1] } : table === "Result" ? { T: a[0], E: a[1] } : table === "int" || table === "float" ? { S: t } : { T: a[0] };
      // Class letters of the receiver's element: `sort()` needs an order, `contains` equality.
      for (const l of ["O", "Q", "N"]) if (table !== "int" && table !== "float" && a[0]) bound[l] = a[0];
      const s = parseSig(sig);
      this.why = "";
      for (const l in s.letters) if (bound[l] && !this.need(bound[l], s.letters[l].cls)) { this.error(`\`${name}\` cannot be used on \`${show(t)}\`: ${this.why}`, e.sp, "unknown-method", cx.b); this.why = ""; }
      return this.bySig(sig, e, args, env, cx, name, bound);
    }
    for (const a of args) this.infer(a, env, cx);
    const st = this.structs.get(head);
    const field = st?.node.fields?.find((f: any) => f.name === name);
    if (field) this.error(`\`${name}\` is a field of \`${head}\`, not a method: ${args.length || prune(this.fieldOf(t as TCon, name, e, cx)).v === false && (prune(this.fieldOf(t as TCon, name, e, cx)) as TCon).n === "fn" ? `call it with \`(value.${name})(...)\`` : `write \`value.${name}\``}`, e.sp, "unknown-method", cx.b);
    else this.error(`no method named \`${name}\` found for type \`${show(t.v ? I64 : t)}\`${METHOD_HINT[`${table}.${name}`] ?? this.near(name, [...(this.methods.get(head)?.keys() ?? []), ...(METHOD_SIGS.get(table)?.keys() ?? [])])}`, e.sp, "unknown-method", cx.b);
    return ANY;
  }
  /** Which type's built-in method `e` runs. */
  private noteOn(e: any, t: Ty, cx: Cx) {
    const at = e.call ?? e;
    cx.b.late.push(() => { const p = settled(t); if (p && p.n !== "?" && p.n !== "!") at._on = tableOf(p.n); });
  }
  /** The value tells which method runs, so all calls have the same types. */
  private dynCall(d: FnDecl, e: any, self: Ty, args: any[], env: Env | null, cx: Cx): Ty {
    this.use(e.call ?? e, d, cx, true);
    if (d.node.generics?.length) this.error(`\`${e.name}\` has type parameters, so it cannot be called on \`${show(self)}\`: only the value knows which code runs, and there is one for each type`, e.sp, "unsupported", cx.b);
    let s = this.dynCalls.get(d);
    if (!s) this.dynCalls.set(d, (s = this.signatureTypes(d, this.instGens([...this.traits.get(d.trait!)!.generics, ...(d.node.generics ?? [])]), self)));
    const ps = d.node.params.filter((p: any) => !p.selfKind);
    if (args.length !== ps.length) this.error(`method \`${e.name}\` takes ${plural(ps.length, "argument")} but ${args.length} supplied`, e.sp, "arity", cx.b);
    this.args(args, s.params.slice(d.node.params.length - ps.length), env, cx, (i) => `parameter \`${ps[i]?.name}\` of \`${e.name}\``);
    const ret = d.node.ret ? s.ret : UNIT;
    return d.node.async ? con("Future", [ret]) : ret;
  }
  private specialMethod(e: any, t: Ty, head: string, name: string, args: any[], env: Env | null, cx: Cx, exp?: Ty): Ty | null {
    const seq = head === "Vec" || head === "Range", elem = !t.v && t.a.length ? t.a[0] : null;
    const none = () => { if (args.length) { this.error(`method \`${name}\` takes 0 arguments but ${args.length} supplied`, e.sp, "arity", cx.b); for (const a of args) this.infer(a, env, cx); } };
    const turbo = e.turbo?.[0] ? this.type(e.turbo[0], cx.gens, cx.self, e.sp) : null;
    if (name === "collect" && seq) {
      none();
      const x = turbo ?? (exp && !prune(exp).v ? exp : null), want = x && prune(x);
      if (want && !want.v && want.n !== "?") {
        this.why = "";
        if (want.n === "Vec" && this.within(elem!, want.a[0])) return want;
        this.error(`\`collect\` cannot build \`${show(want)}\` from \`${show(elem!)}\` elements${want.n === "str" ? "; use `join(\"\")`" : ""}`, e.sp, "type-mismatch", cx.b);
        return want;
      }
      return vec(elem!);
    }
    if (name === "flatten" && head === "Option") {
      none();
      this.why = "";
      if (!this.unify(elem!, con("Option", [fresh()]))) this.error(`\`flatten\` needs an \`Option\` inside the \`Option\`, found \`${show(t)}\``, e.sp, "type-mismatch", cx.b);
      return elem!;
    }
    if (name === "parse" && head === "str") {
      none();
      const h = headArgs(exp, "Result")?.[0], r = turbo ?? (h && !prune(h).v ? h : fresh());
      const check = (final: boolean): boolean => {
        const p = prune(r);
        if (p.v && !p.lit) { if (!final) return false; this.error("cannot tell what to parse to: write `parse::<i64>()`", e.sp, "type-unknown", cx.b); this.unify(r, ANY); return true; }
        if (!p.v && !isNum(p.n) && p.n !== "bool" && p.n !== "char" && p.n !== "str" && p.n !== "?") this.error(`cannot parse a \`str\` into \`${show(p)}\``, e.sp, "type-mismatch", cx.b);
        return true;
      };
      this.later(cx, check);
      const at = e.call ?? e;
      at._on = "str";
      cx.b.late.push(() => { const p = settled(r); if (p) at._to = p.n; });
      return con("Result", [r, STR]);
    }
    if (name === "sum" && seq) {
      none();
      this.why = "";
      if (!this.need(elem!, C.NUM)) this.error(`\`sum\` adds numbers, found \`${show(elem!)}\` elements`, e.sp, "unknown-method", cx.b);
      if (turbo && !this.fits(elem!, turbo)) this.mismatch(e, turbo, elem!, "`sum`", cx);
      return turbo ?? elem!;
    }
    if ((name === "min" || name === "max") && (t.v || isNum(head) || head === "str" || head === "char") && args.length === 1) {
      const a = this.infer(args[0], env, cx), out = fresh();
      this.later(cx, (final) => {
        const p = prune(a);
        if (p.v && !p.lit) { if (!final) return false; this.unify(p, t); }
        this.why = "";
        this.unify(out, this.join(t, a, args[0], cx, `\`${name}\``));
        return true;
      });
      return out;
    }
    return null;
  }

  // ------------------------------------------------------------ built-in functions

  private builtin(name: string, e: any, env: Env | null, cx: Cx, exp?: Ty): Ty | null {
    const args: any[] = e.args;
    const count = (lo: number, hi = lo): boolean => {
      if (args.length >= lo && args.length <= hi) return true;
      this.error(`function \`${name}\` takes ${hi === Infinity ? `at least ${plural(lo, "argument")}` : plural(lo, "argument")} but ${args.length} supplied`, e.sp, "arity", cx.b);
      for (const a of args) this.infer(a, env, cx);
      return false;
    };
    switch (name) {
      case "min": case "max": {
        if (args.length === 1) {
          this.error(`function \`${name}\` takes at least 2 arguments; the ${name === "min" ? "smallest" : "largest"} element of a \`Vec\` is \`v.${name}()\``, e.sp, "arity", cx.b);
          this.infer(args[0], env, cx);
          return ANY;
        }
        if (!count(2, Infinity)) return ANY;
        const ts = args.map((a) => this.infer(a, env, cx)), out = fresh();
        this.later(cx, (final) => {
          if (!final && ts.some((t) => !this.known(prune(t)))) return false;
          let t = ts[0];
          for (let i = 1; i < ts.length; i++) t = this.join(t, ts[i], args[i], cx, `\`${name}\``);
          this.why = "";
          if (!this.need(t, C.ORD)) this.error(`\`${name}\` cannot be used on \`${show(t)}\`: ${this.why}`, e.sp, "type-mismatch", cx.b);
          this.unify(out, t);
          return true;
        });
        this.noteOn(e, out, cx);
        return out;
      }
      case "pow": {
        if (!count(2)) return F64;
        const a = this.class(args[0], env, cx, C.NUM, "`pow`"), b = this.class(args[1], env, cx, C.NUM, "`pow`"), p = prune(a), q = prune(b);
        this.noteOn(e, a, cx);
        return !q.v && isFloat(q.n) && !(!p.v && isFloat(p.n)) ? F64 : a;
      }
    }
    const sig = FN_SIGS.get(name);
    return sig ? this.bySig(sig, e, args, env, cx, name) : null;
  }

  // ------------------------------------------------------------ macros

  private macro(e: any, env: Env | null, cx: Cx, exp?: Ty): Ty {
    const name: string = e.name, args: any[] = e.args;
    const text = (from: number) => {
      const f = args[from];
      if (!f) return;
      const t = this.infer(f, env, cx);
      this.why = "";
      for (const a of args.slice(from + 1)) { const at = this.infer(a, env, cx); if (!this.need(at, C.SHOW)) this.error(`cannot print \`${show(at)}\``, a.sp, "format", cx.b); }
      if (f.k !== "lit" || f.litKind !== "str") {
        if (args.length > from + 1) this.error("the first argument must be a format string literal, for example `\"{} {}\"`", f.sp, "format", cx.b);
        else if (!this.need(t, C.SHOW)) this.error(`cannot print \`${show(t)}\``, f.sp, "format", cx.b);
        return;
      }
      if (e._fmt) return;
      const holes = countHoles(f.v), given = args.length - from - 1;
      if (typeof holes === "string") this.error(holes, f.sp, "format", cx.b);
      else if (holes !== given) this.error(`the format string has ${plural(holes, "placeholder")} but ${plural(given, "value")} ${given === 1 ? "is" : "are"} given`, f.sp, "format", cx.b);
    };
    switch (name) {
      case "println": case "print": case "eprintln": case "eprint": text(0); return UNIT;
      case "format": if (!args.length) this.error("`format!` needs a format string", e.sp, "format", cx.b); text(0); return STR;
      case "panic": case "todo": case "unreachable": case "unimplemented": text(0); return NEVER;
      case "assert": case "debug_assert":
        if (!args.length) this.error("`assert!` needs a condition", e.sp, "arity", cx.b);
        else { const t = this.infer(args[0], env, cx); if (!this.unify(t, BOOL)) this.error(`\`assert!\` condition must be bool, found \`${show(t)}\`${this.condHint(t)}`, args[0].sp, "assert-type", cx.b); }
        this.aside(cx, () => text(1));
        return UNIT;
      case "assert_eq": case "assert_ne": case "debug_assert_eq": case "debug_assert_ne": {
        if (args.length < 2) { this.error(`\`${name}!\` compares two values, ${args.length} given`, e.sp, "arity", cx.b); for (const a of args) this.infer(a, env, cx); return UNIT; }
        const a = this.infer(args[0], env, cx), b = this.infer(args[1], env, cx);
        this.compare("==", a, b, { ...e, l: args[0], r: args[1] }, cx);
        this.aside(cx, () => text(2));
        return UNIT;
      }
      case "vec": return vec(this.elements(args, env, cx, headArgs(exp, "Vec")?.[0]));
      case "dbg": {
        if (args.length !== 1) this.error("`dbg!` takes one value", e.sp, "arity", cx.b);
        let t: Ty = UNIT;
        for (const a of args) t = this.infer(a, env, cx);
        return t;
      }
    }
    for (const a of args) this.infer(a, env, cx);
    this.error(`cannot find macro \`${name}!\` in this scope${this.near(name, MACROS)}`, e.sp, "unknown-macro", cx.b);
    return ANY;
  }
}

const MACROS = ["println", "print", "eprintln", "eprint", "format", "panic", "todo", "unreachable", "assert", "assert_eq", "assert_ne", "vec", "dbg", "prove"];
const CONSTRUCTORS: Record<string, string> = {
  "Vec::new": "() Vec<T>", "Vec::with_capacity": "(I) Vec<T>", "Map::new": "() Map<K, V>", "Map::with_capacity": "(I) Map<K, V>",
  "HashSet::new": "() HashSet<K>", "String::new": "() str", "String::with_capacity": "(I) str", "str::new": "() str", "str::with_capacity": "(I) str",
};
const METHOD_HINT: Record<string, string> = {
  "Vec.append": "; use `push` in a loop", "Vec.size": "; did you mean `len`?", "Vec.length": "; did you mean `len`?", "Vec.add": "; did you mean `push`?", "Vec.has": "; did you mean `contains`?",
  "str.length": "; did you mean `len`?", "str.size": "; did you mean `len`?", "str.upper": "; did you mean `to_uppercase`?", "str.lower": "; did you mean `to_lowercase`?", "str.strip": "; did you mean `trim`?", "str.push": "; strings are immutable: use `s = s + \"...\"`", "str.push_str": "; strings are immutable: use `s = s + \"...\"`",
  "Map.set": "; did you mean `insert`?", "Map.has": "; did you mean `contains_key`?", "Map.put": "; did you mean `insert`?", "HashSet.add": "; did you mean `insert`?", "HashSet.has": "; did you mean `contains`?",
};

const copyOf = (d: FnDecl) => Object.assign(copyCode(d.node), { _decl: d.node });
const last = (n: string) => (n.includes("::") ? n.slice(n.lastIndexOf("::") + 2) : n);
const calledWith = (name: string, params: Ty[]): string => `in \`${name}\` called with ${params.map((p) => `\`${show(p)}\``).join(", ") || "no arguments"}`;
/** The code that is used for these types. */
const meant = (i: Inst): Inst => i.same ?? i;
/** The type whose method it is; the methods that a trait gives belong to the type that uses them. */
function ownerOf({ decl, self }: Inst): string {
  const t = decl.ownerTy || !decl.trait || !self ? null : prune(self);
  return t ? (t.v ? "" : t.n.replace("dyn ", "")) : decl.owner;
}
const isType = (x: any): boolean => /^t(name|ref|array|slice|tuple|fn|dyn|impl)$/.test(x.k);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const isSimple = (p: any): boolean => p.k === "pname" || p.k === "pwild" || (p.k === "pname_or_variant" && !/^[A-Z]/.test(p.name)) || (p.k === "pref" && isSimple(p.inner)) || (p.k === "ptuple" && p.elems.every(isSimple));
/** The arguments of `t` when its head is `name`. */
function headArgs(t: Ty | undefined, name: string): Ty[] | null {
  const p = t && prune(t);
  return p && !p.v && p.n === name ? p.a : null;
}
/** The code of a function that nobody called when it was looked at does not count once there are calls. */
const copiesOf = (d: FnDecl): Inst[] => [...d.insts].flatMap(([key, i]) => (key === "solo" && d.insts.size > 1 ? [] : [i])).slice(0, d.endless ? 1 : undefined);
const placeKey = (at: { line: number; col: number; file?: string }) => `${at.file ?? ""}:${at.line}:${at.col}`;
/** The type once it is known; a literal that nothing else decided is an `i64`. */
function settled(t0: Ty): TCon | null {
  const t = prune(t0);
  return t.v ? (t.lit ? I64 : null) : t;
}
function hasOpenFn(t0: Ty): boolean {
  const t = prune(t0);
  return !t.v && ((t.n === "fn" && !ground(t)) || t.a.some(hasOpenFn));
}
function litValue(e: any): number | null {
  if (e?.k === "lit" && e.litKind === "int") return e.v;
  return e?.k === "unary" && e.op === "-" && e.expr?.k === "lit" && e.expr.litKind === "int" ? -e.expr.v : null;
}
/** Is the value of `e` a reference? `false` only when it certainly is not. */
function isRefExpr(e: any): boolean | null {
  if (!e) return null;
  if (e.k === "ref") return true;
  if (e.k === "lit") return e.litKind === "str";
  return e.k === "binary" || e.k === "structlit" || e.k === "array" || e.k === "arrayrepeat" || e.k === "tuple" || (e.k === "macro" && e.name === "vec") ? false : null;
}
/** The expression to point at: the value a block ends with. */
function blame(e: any): any {
  while (e?.k === "block" && e.tail) e = e.tail;
  return e ?? {};
}
/** The number of `{}` in a format string, or what is wrong with it. */
export function countHoles(s: string): number | string {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "{") {
      if (s[i + 1] === "{") { i++; continue; }
      const end = s.indexOf("}", i);
      if (end < 0) return "`{` without `}` in the format string; write `{{` for a brace";
      if (/:.*\d{5}/.test(s.slice(i, end))) return "a width or precision in the format string is above 9999";
      n++;
      i = end;
    } else if (s[i] === "}" && s[i + 1] === "}") i++;
  }
  return n;
}
function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}
