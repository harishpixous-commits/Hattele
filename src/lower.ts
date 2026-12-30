// Turns the checked program into the small core language that every backend generates code from.
//
// What a construct means is decided here once, so the backends cannot disagree about it:
//   names    a `name` that is left is a variable; constants become their value, functions used
//            as values `fnref`, enum values `variant`, struct values `struct`
//   order    operands, arguments and fields run from left to right; an assignment computes its
//            value first and then the place; what follows `return`, `break`, `continue` or a
//            `panic!` is dropped
//   macros   `assert!`, `panic!`, `dbg!` and friends become `if`, `panic(..)` and output
//   built-in functions and methods have one name (`firstName`) and all their arguments; `abs(x)` is
//            `x.abs()`; `_on` says whose method it is, with `|` between the types when only the value tells
//   `&mut`   to a scalar. Scalars are stored by value, so such a reference needs a cell:
//              fn f(d: &mut i64) { *d = 0; }   ->  d is a one-element array, `*d` is `d[0]`
//              f(&mut x)                       ->  { let c = [x]; let r = f(c); x = c[0]; r }
//            The copy back is exact because a `&mut` borrow is exclusive for the call. Uses that
//            this cannot express are compile errors (checkMutRefs), never silently dropped writes.
import { INT_RANGES, baseType, builtinOf, family, typeStr } from "./checker.ts";
import { common } from "./common.ts";
import { firstName, tableOf } from "./signatures.ts";
import { castForm } from "./types.ts";

type Resolve = (t: string) => string;
type Report = (msg: string, sp: any, code: string) => void;

const stripRef = (t: string) => t.replace(/^(&mut\s+|&)+/, "").trim();
const isScalarTy = (t: string) => { const f = family(stripRef(t)); return f !== "unknown" && f !== "other" && f !== "unit"; };
const isMutScalarParam = (p: any, resolve: Resolve): boolean =>
  !!p && !p.selfKind && p.ty?.k === "tref" && !!p.ty.mut && isScalarTy(resolve(typeStr(p.ty.inner)));
const paramsOf = (e: any): any[] => {
  const ps: any[] = (e._sig ?? e._dyn)?.params ?? [];
  return e.k === "method" ? ps.filter((p) => !p.selfKind) : ps;
};
/** The variable or field that a place is in: `p.x` for `p.x[i].y`. */
function placeOf(e: any): { key: string; whole: boolean; text: string } | null {
  switch (e?.k) {
    case "name": return e._vn === undefined ? null : { key: e._vn, whole: true, text: e.name };
    case "field": { const p = placeOf(e.obj); return p?.whole ? { key: `${p.key}.${e.name}`, whole: true, text: `${p.text}.${e.name}` } : p; }
    case "index": { const p = placeOf(e.obj); return p && { ...p, whole: false }; }
    case "unary": return e.op === "*" ? placeOf(e.expr) : null;
    default: return null;
  }
}
const overlap = (a: string, b: string) => a === b || a.startsWith(b + ".") || b.startsWith(a + ".");
/** The first use of `key` or a part of it in `e`. */
function useOf(e: any, key: string): any {
  const p = placeOf(e);
  if (p && overlap(p.key, key)) return e;
  let hit: any = null;
  // `p.y` is no use of `p.x`, but the `i` of `p.y[i]` may be one
  const parts = (x: any): void => { if (x.k === "index") { hit ??= useOf(x.idx, key); parts(x.obj); } else if (x.k === "field" || x.k === "unary") parts(x.obj ?? x.expr); };
  if (p) parts(e); else children(e, (x) => { hit ??= useOf(x, key); });
  return hit;
}
const isPlace = (e: any): boolean => e?.k === "name" || ((e?.k === "field" || e?.k === "index")) || (e?.k === "unary" && e.op === "*");

function children(e: any, f: (x: any) => void) {
  for (const key in e) {
    if (key === "sp" || key.charCodeAt(0) === 95) continue;
    const v = e[key];
    if (Array.isArray(v)) v.forEach((x) => { if (x && typeof x === "object") f(x); });
    else if (v && typeof v === "object") f(v);
  }
}

/** Reject `&mut` uses the lowering cannot represent. Runs after inference. */
export function checkMutRefs(node: any, resolve: Resolve, takesMutScalar: (name: string) => boolean, report: Report): void {
  const no = (why: string, sp: any) => report(why, sp, "mut-ref-unsupported");
  if (node.ret?.k === "tref" && node.ret.mut && isScalarTy(resolve(typeStr(node.ret.inner)))) no("returning `&mut` to a scalar is not supported; return the value instead", node.sp);
  if (node.async && (node.params ?? []).some((p: any) => isMutScalarParam(p, resolve))) no("`async fn` cannot take `&mut` to a scalar; return the new value instead", node.sp);
  const walk = (e: any): void => {
    if (!e || typeof e !== "object") return;
    if (e.k === "call" || e.k === "method") {
      const ps = paramsOf(e);
      if (e.k === "method") walk(e.obj); else if (e.f?.k !== "name" && e.f?.k !== "path") walk(e.f);
      // `f(&mut x, ..)`: until the call returns, nothing else in it may use `x`
      const all: any[] = e.k === "method" ? [e.obj, ...e.args] : e.args ?? [];
      const lent = all.map((a) => (a?.k === "ref" && a.mut ? placeOf(a.expr) : null));
      all.forEach((a, i) => {
        const own = lent[i], held = a?.k === "ref" ? placeOf(a.expr) : !i && e.k === "method" ? placeOf(a) : null;
        for (let j = i + 1; j < all.length; j++) {
          const other = lent[j], used = own && useOf(all[j], own.key);
          if (held && other && overlap(held.key, other.key)) report(`cannot borrow \`${other.text}\` as mutable: an earlier argument of the same call borrows it`, all[j].sp, "double-mut-borrow");
          else if (used) report(`cannot use \`${own.text}\` here: an earlier argument of the call borrows it as mutable`, used.sp ?? all[j].sp, "use-while-borrowed");
        }
      });
      (e.args ?? []).forEach((a: any, i: number) => {
        const wants = isMutScalarParam(ps[i], resolve);
        const isMutRef = a?.k === "ref" && a.mut;
        if (wants) {
          const inner = isMutRef ? a.expr : a;
          const bare = a?.k === "name" && String(a._ty ?? "").startsWith("&mut");
          if (!(isMutRef && isPlace(inner)) && !bare) { no(`parameter \`${ps[i].name}\` needs a mutable place: pass \`&mut variable\``, a?.sp ?? e.sp); walk(a); return; }
          if (inner.k === "field") walk(inner.obj);
          if (inner.k === "index") { walk(inner.obj); walk(inner.idx); }
          return;
        }
        if (isMutRef && isScalarTy(String(a.expr?._ty ?? "unknown"))) { no("`&mut` to a scalar can only be passed to a function whose parameter is declared as `&mut` of that scalar type", a.sp); return; }
        walk(a);
      });
      return;
    }
    if (e.k === "ref" && e.mut && isScalarTy(String(e.expr?._ty ?? "unknown"))) no("storing `&mut` to a scalar is not supported; pass it directly in a call, or assign to the variable itself", e.sp);
    if (e.k === "assign" && e.target?.k === "unary" && e.target.op === "*") {
      const ty = String(e.target.expr?._ty ?? "unknown");
      if (ty.startsWith("&") && !ty.startsWith("&mut")) report(`cannot assign through \`${ty}\`, which is a shared reference`, e.target.sp ?? e.sp, "assign-shared-ref");
      else if (ty === "unknown" || (ty.startsWith("&mut") && !isScalarTy(ty))) no("replacing a whole value through `&mut` is only supported for scalar types; change its fields or elements instead", e.target.sp ?? e.sp);
    }
    if (e.k === "closure") for (const p of e.params ?? []) if (p.ty && isMutScalarParam(p, resolve)) no("closures cannot take `&mut` to a scalar; capture the variable instead", e.sp);
    if ((e.k === "name" || e.k === "path") && e._ty === "closure" && takesMutScalar(e.k === "name" ? e.name : e.parts.join("::"))) no("a function that takes `&mut` to a scalar cannot be used as a value", e.sp);
    children(e, walk);
  };
  walk(node.body);
}

// ---- what running a lowered expression can do ----

interface Info {
  /** It never gives a value: it returns, jumps or panics first. */
  never: boolean;
  /** 1: may `break` out of the expression, 2: may `continue` a loop around it. */
  jumps: number;
  /** It may change something, or something it calls may. */
  acts: boolean;
  /** It may stop the program. */
  traps: boolean;
  /** Variables it assigns itself. */
  sets: Set<string> | null;
}
const NOTHING: Info = { never: false, jumps: 0, acts: false, traps: false, sets: null };
/** Built-in functions that only compute. */
const pureCall = (name: string) => `__${name}` in common && !/^(arena|pool)_/.test(name);
/** Built-in methods that change their receiver; signals, queries and effects do more than their names say. */
const CHANGES = new Set(["push", "pop", "insert", "remove", "clear", "reverse", "reserve", "shrink_to_fit", "retain", "sort", "sort_by", "sort_by_key", "dedup"]);
const pureMethod = (e: any): boolean => !!e._on && !/Signal|Query|Effect/.test(e._on) && !CHANGES.has(e.name)
  && e.args.every((a: any) => (a.k === "closure" ? !info(a.body).acts : a._ty !== "closure"));
/** Built-in methods that make a Vec nobody else has. */
const MAKES = new Set(["iter", "clone", "map", "filter", "enumerate", "zip", "repeat", "chars", "split", "split_whitespace", "lines", "bytes", "keys", "values", "to_vec"]);

export const info = (e: any): Info => (!e ? NOTHING : (e._i ??= infoOf(e)));
function all(list: any[]): Info {
  let never = false, jumps = 0, acts = false, traps = false, sets: Set<string> | null = null;
  for (const e of list) {
    const i = info(e);
    if (i === NOTHING) continue;
    never ||= i.never; acts ||= i.acts; traps ||= i.traps; jumps |= i.jumps;
    if (i.sets) sets = sets ? new Set([...sets, ...i.sets]) : i.sets;
  }
  return never || jumps || acts || traps || sets ? { never, jumps, acts, traps, sets } : NOTHING;
}
function infoOf(e: any): Info {
  switch (e.k) {
    case "lit": case "name": case "fnref": case "closure": return NOTHING;
    case "return": case "break": case "continue": {
      const v = info(e.value);
      return { ...v, never: true, acts: true, jumps: v.jumps | (e.k === "break" ? 1 : e.k === "continue" ? 2 : 0) };
    }
    case "while": case "loop": case "for": {
      const own = info(e.body), head = all([e.iter, e.cond]);
      return { never: e.k === "loop" && !(own.jumps & 1), jumps: head.jumps, acts: true, traps: true, sets: all([e.iter, e.cond, e.body]).sets };
    }
    case "if": {
      const i = all([e.cond, e.then, e.els]);
      return { ...i, never: info(e.cond).never || (!!e.els && info(e.then).never && info(e.els).never) };
    }
    case "match": {
      const i = all([e.scrut, ...e.arms.flatMap((a: any) => [a.guard, a.body])]);
      return { ...i, never: info(e.scrut).never || (e.arms.length > 0 && e.arms.every((a: any) => info(a.body).never)) };
    }
    case "block": return all([...e.stmts, e.tail]);
    case "let": return info(e.init);
    case "exprstmt": return info(e.expr);
    case "assign": {
      const i = all([e.value, e.target]), sets = new Set(i.sets ?? []);
      if (e.target.k === "name") sets.add(e.target.name);
      return { ...i, acts: true, traps: i.traps || e.target.k === "index", sets };
    }
    case "call": {
      const i = all(e._sig || e._builtin ? e.args : [e.f, ...e.args]), own = e._builtin ? e.f.name : null;
      return { ...i, never: i.never || own === "panic" || own === "exit", acts: i.acts || !own || !pureCall(own), traps: true };
    }
    case "method": { const i = all([e.obj, ...e.args]); return { ...i, acts: i.acts || !!e._sig || !!e._dyn || !pureMethod(e), traps: true }; }
    case "macro": { const i = all(e.args); return { ...i, acts: i.acts || e.name !== "format" }; }
    case "binary": {
      const i = all([e.l, e.r]);
      if (e.op === "&&" || e.op === "||") return { ...i, never: info(e.l).never };
      return ["/", "%", "<<", ">>"].includes(e.op) || (["+", "-", "*"].includes(e.op) && mayOverflow(e)) ? { ...i, traps: true } : i;
    }
    case "asyncblock": return { ...NOTHING, acts: true, traps: true };
    case "try": case "await": case "debug": return { ...all([e.expr]), acts: true, traps: true };
    case "index": return { ...all([e.obj, e.idx]), traps: true };
    case "arrayrepeat": return { ...all([e.elem, e.count]), traps: true };
    case "cast": { const i = info(e.expr); return e._checked ? { ...i, traps: true } : i; }
    case "unary": { const i = info(e.expr); return e.op === "-" && mayOverflow(e) ? { ...i, traps: true } : i; }
    case "field": return info(e.obj);
    case "range": return all([e.lo, e.hi]);
    case "tuple": case "array": return all(e.elems);
    case "struct": case "variant": return all([...(e.args ?? []), ...(e.fields ?? []).map((f: any) => f.value)]);
    default: throw new Error(`internal: lowering does not know \`${e.k}\``);
  }
}
const mayOverflow = (e: any) => !["f64", "f32", "float", "str"].includes(e._ty);
const inert = (e: any) => { const i = info(e); return !i.acts && !i.traps && !i.never; };
/** Does `e` mention one of these variables? */
export function mentions(e: any, names: Set<string>): boolean {
  if (e.k === "name") return names.has(e.name);
  let hit = false;
  children(e, (x) => { hit ||= mentions(x, names); });
  return hit;
}

// ---- building blocks ----

let uid = 0;
const unit = (sp: any) => ({ k: "lit", v: null, litKind: "unit", sp, _ty: "()" });
const text = (v: string, sp: any) => ({ k: "lit", v, litKind: "str", sp, _ty: "str" });
const name = (n: string, sp: any, ty = "unknown") => ({ k: "name", name: n, sp, _vn: n, _ty: ty });
const stmt = (expr: any) => ({ k: "exprstmt", expr, sp: expr.sp });
const block = (stmts: any[], tail: any, from: any) => ({ k: "block", stmts, tail, sp: from.sp, _ty: from._ty });
const letStmt = (n: string, init: any, sp: any) => ({ k: "let", pat: { k: "pname", name: n, mut: false, sp }, init, sp, _ty: init?._ty ?? "unknown" });
const call = (fn: string, args: any[], sp: any, ty: string) => ({ k: "call", f: { k: "name", name: fn, sp }, args, sp, _builtin: true, _ty: ty });
/** A method of integers. */
const intMethod = (obj: any, fn: string, args: any[], ty: string) => ({ k: "method", obj, name: fn, args, sp: obj.sp, _on: "int", _ty: ty });
const not = (e: any) => ({ k: "unary", op: "!", expr: e, sp: e.sp, _ty: "bool" });
/** Keep the value of `x` in a variable: later code cannot change it any more. */
function keep(x: any, before: any[]): any {
  if (x.k === "lit" || x.k === "fnref") return x;
  const n = `__v${++uid}`;
  before.push(letStmt(n, x, x.sp));
  return name(n, x.sp, x._ty);
}
/** `e` with other parts. */
const change = (e: any, parts: any) => ({ ...e, ...parts, _i: undefined });
/** A copy that can be lowered on its own; what the type engine noted stays. */
function copy(e: any): any {
  if (!e || typeof e !== "object") return e;
  if (Array.isArray(e)) return e.map(copy);
  const o: any = {};
  for (const key in e) o[key] = key === "sp" || key.charCodeAt(0) === 95 ? e[key] : copy(e[key]);
  return o;
}
/** `{x}` in a format string is a value; in quoted source text it is just a brace. */
const quoted = (s: string) => s.replace(/[{}]/g, (c) => c + c);

/** `e` as a value of integer type `ty`; traps when it does not fit, in every build mode. */
const checkedFit = (e: any, ty: string) => ({ k: "cast", expr: e, ty: { k: "tname", name: ty, args: [] }, sp: e.sp, _ty: ty, _checked: true });
/** The integer type a checked conversion ends in: `u8` for `u8`, `Vec<u8>` and `Option<[u8]>`. */
export const fitTarget = (ty: string): string => (/([iu](?:8|16|32|64|size))\W*$/.exec(ty)?.[1] ?? ty);
const unsigned64 = (ty: unknown): string | null => {
  const t = typeof ty === "string" ? stripRef(ty) : "";
  return t === "u64" || t === "usize" ? t : null;
};
/** Integer types narrower than the i64 envelope: arithmetic on them must be range-checked. */
export const narrowInt = (ty: unknown): string | null => {
  const t = typeof ty === "string" ? stripRef(ty) : "";
  return /^[iu](8|16|32)$/.test(t) ? t : null;
};
/** Built-ins whose result can leave the integer type they are given. */
const GROWS = /^(pow|abs|sum|product|fold|reduce|clamp|unwrap_or|unwrap_or_else)$/;

/** The key of a named field in an enum value of the VM and of JavaScript, where `a` holds the values without names. */
export const fieldKey = (name: string): string => (name === "a" ? "a$" : name);

/** The variables a lowered pattern makes. */
export function bindings(p: any, found: (name: string, mut: boolean) => void): void {
  if (p.k === "pname") found(p.name, !!p.mut);
  for (const x of p.elems ?? p.args ?? []) bindings(x, found);
  for (const f of p.fields ?? []) bindings(f.pat, found);
}

/** The variables of a function that a closure shares with it and that somebody assigns: they need a cell. */
export function sharedVars(fn: any): Set<string> {
  const assigned = new Set<string>(), captured = new Set<string>();
  const walk = (e: any, inside: boolean) => {
    if (e.k === "assign" && e.target.k === "name") assigned.add(e.target.name);
    else if (e.k === "name" && inside) captured.add(e.name);
    children(e, (x) => walk(x, inside || e.k === "closure"));
  };
  if (fn.body) walk(fn.body, false);
  return new Set([...captured].filter((n) => assigned.has(n)));
}
/** Does the function end with a call to itself? A backend can start it over instead. */
export function tailCalls(fn: any): boolean {
  const ends = (e: any): boolean => {
    switch (e?.k) {
      case "call": case "method": return e._sig?.node === fn;
      case "block": return ends(e.tail);
      case "if": return ends(e.then) || ends(e.els);
      case "match": return e.arms.some((a: any) => ends(a.body));
      default: return false;
    }
  };
  const returns = (e: any): boolean => {
    if (e.k === "closure") return false;
    let hit = e.k === "return" && ends(e.value);
    children(e, (x) => { hit ||= returns(x); });
    return hit;
  };
  return !fn.async && !!fn.body && (ends(fn.body) || returns(fn.body));
}

/** `name`, or `name2`, `name3`... when it is taken. */
export function unique(name: string, taken: Set<string>): string {
  if (!taken.has(name)) return name;
  let n = 2;
  while (taken.has(`${name}${n}`)) n++;
  return `${name}${n}`;
}

/** What `value.name(..)` runs when only the value tells the type: `Type::name` and its function. */
export function methodTable(items: any[], checker: any): Map<string, any> {
  const table = new Map<string, any>(), traits = new Map<string, any>(), impls: any[] = [];
  for (const x of items) {
    if (x.k === "trait") traits.set(x.name, x);
    else if (x.k === "impl") impls.push(x);
  }
  const add = (impl: any, fns: any[]) => {
    const type = baseType(checker.resolveAlias(typeStr(impl.forType)));
    for (const f of fns) if (f.k === "fn" && f.body && !table.has(`${type}::${f.name}`)) table.set(`${type}::${f.name}`, f);
  };
  for (const i of impls) add(i, i.items);
  // what a type does not define itself comes from the trait
  for (const i of impls) if (i.traitName) add(i, traits.get(baseType(i.traitName).split("::").pop()!)?.items ?? []);
  return table;
}

const lowered = new WeakSet<any>();

/** Rewrite the program in place. Idempotent; call before generating code. */
export function lower(program: any, checker: any): void {
  if (!program || lowered.has(program)) return;
  lowered.add(program);
  const visit = (items: any[]) => {
    for (const item of items ?? []) {
      if (item.k === "fn") new Lowering(checker).fn(item);
      else if (item.k === "impl" || item.k === "trait") visit(item.items);
    }
  };
  visit(program.items);
}

class Lowering {
  /** Parameters `&mut` to a scalar: they hold a cell. */
  private cells = new Set<string>();
  /** Variables that a closure assigns: any call may change them. */
  private shared = new Set<string>();
  constructor(private checker: any) {}
  private resolve = (t: string): string => this.checker.resolveAlias(t);

  fn(node: any) {
    if (lowered.has(node)) return;
    lowered.add(node);
    this.cells = new Set((node.params ?? []).filter((p: any) => isMutScalarParam(p, this.resolve)).map((p: any) => p.name));
    // The contracts themselves stay as they were written, for documentation.
    const c = node.contracts;
    if (c) { node._requires = (c.requires ?? []).map((x: any) => this.go(copy(x))); node._ensures = (c.ensures ?? []).map((x: any) => this.go(copy(x))); }
    this.findShared(node.body, false);
    if (node.body) node.body = this.go(node.body);
  }
  private findShared(e: any, inside: boolean) {
    if (!e) return;
    if (inside && e.k === "assign" && e.target.k === "name") this.shared.add(e.target.name);
    children(e, (x) => this.findShared(x, inside || e.k === "closure" || e.k === "asyncblock"));
  }

  private go(e: any): any {
    if (!e) return e;
    const fit = e._fit;
    let out = this.expr(e);
    // Subtraction and negation are the operators that take u64/usize below zero.
    const u = (out.k === "binary" || out.k === "unary") && out.op === "-" ? unsigned64(out._ty) : null;
    if (u) out = checkedFit(out, u);
    const builtin = out._sig ? "" : out.k === "method" ? out.name : out._builtin ? out.f.name : "";
    const grown = GROWS.test(builtin) ? narrowInt(out._ty) ?? unsigned64(out._ty) : null;
    if (grown) out = checkedFit(out, grown);
    return fit && !info(out).never && !(out._checked && out._ty === fit) ? checkedFit(out, fit) : out;
  }

  private expr(e: any): any {
    switch (e.k) {
      case "lit": return e;
      case "name": case "path": return this.name(e);
      // references to anything but a scalar are the value itself
      case "ref": return this.go(e.expr);
      case "unary":
        if (e.op === "*") return this.go(e.expr);
        if (e._not === "bits") return this.one({ ...e, op: "~" }, "expr");
        if (e._not && e._not !== "bool") return this.one({ k: "binary", op: "-", l: { k: "lit", v: +e._not, litKind: "int", sp: e.sp, _ty: e._ty }, r: e.expr, sp: e.sp, _ty: e._ty }, "r");
        return this.one(e, "expr");
      case "cast": return this.cast(e);
      case "try": case "await": return this.one(e, "expr");
      case "field":
        if (e._whole) return this.go(e.obj);
        return this.one(e, "obj");
      case "binary": {
        const l = this.go(e.l), r = this.go(e.r);
        if (e.op === "&&" || e.op === "||") return info(l).never ? l : { ...e, l, r };
        return this.ordered(e, [l, r], ([l, r]) => {
          if (e._op !== "bool") return { ...e, l, r };
          if (e.op === "^") return { ...e, op: "!=", l, r };
          // `&` and `|` on bools always evaluate both sides
          const before: any[] = [], [a, b] = inert(r) ? [l, r] : this.kept([l, r], 2, before), out = { ...e, op: e.op + e.op, l: a, r: b };
          return before.length ? block(before, out, e) : out;
        });
      }
      case "index": return this.ordered(e, [this.go(e.obj), this.go(e.idx)], ([obj, idx]) => ({ ...e, obj, idx }));
      case "tuple": case "array": return this.ordered(e, e.elems.map((x: any) => this.go(x)), (elems) => ({ ...e, elems }));
      case "arrayrepeat": return this.ordered(e, [this.go(e.elem), this.go(e.count)], ([elem, count]) => ({ ...e, elem, count }));
      case "range": {
        const zero = { k: "lit", v: 0, litKind: "int", sp: e.sp, _ty: "i64" };
        return this.ordered(e, [e.lo ? this.go(e.lo) : zero, ...(e.hi ? [this.go(e.hi)] : [])], ([lo, hi]) => ({ ...e, lo, hi: hi ?? null }));
      }
      case "structlit": return this.fields(e, e.fields);
      case "call": case "method": return this.call(e);
      case "macro": return this.macro(e);
      case "prove": return { k: "debug", expr: this.fail(not(this.go(e.expr)), text(`\`prove!\` is false${e._text ? `: ${e._text}` : ""}`, e.sp), e.sp), sp: e.sp, _ty: "()" };
      case "assign": return this.assign(e);
      case "block": return this.block(e);
      case "if": {
        const cond = this.go(e.cond);
        return info(cond).never ? cond : { ...e, cond, then: this.go(e.then), els: this.go(e.els) };
      }
      case "while": {
        const cond = this.go(e.cond);
        return info(cond).never ? cond : { ...e, cond, body: this.go(e.body) };
      }
      case "loop": return { ...e, body: this.go(e.body) };
      case "for": {
        if (e.iter.k !== "range") {
          const iter = this.go(e.iter);
          return info(iter).never ? iter : { ...e, pat: this.pattern(e.pat), iter, body: this.go(e.body) };
        }
        const lo = this.go(e.iter.lo), hi = this.go(e.iter.hi);
        if (info(lo).never) return lo;
        if (info(hi).never) return block(lo ? [stmt(lo)] : [], hi, hi);
        return { ...e, pat: this.pattern(e.pat), iter: { ...e.iter, lo, hi }, body: this.go(e.body) };
      }
      case "match": {
        const scrut = this.go(e.scrut);
        if (info(scrut).never) return scrut;
        return { ...e, scrut, arms: e.arms.map((a: any) => ({ ...a, pats: a.pats.map((p: any) => this.pattern(p)), guard: this.go(a.guard), body: this.go(a.body) })) };
      }
      case "closure": return this.closure({ ...e, body: this.go(e.body) });
      case "asyncblock": return { k: "asyncblock", fn: { k: "closure", params: [], body: this.go(e.body), sp: e.sp, _ty: "closure" }, sp: e.sp, _ty: e._ty };
      case "return": case "break": {
        const value = this.go(e.value);
        return info(value).never ? value : { ...e, value };
      }
      case "continue": return e;
      default: throw new Error(`internal: lowering does not know \`${e.k}\``);
    }
  }

  /**
   * A cast says what it converts `from`: "int", "float", "bool", "char", or "other" for the text of
   * anything. "same" is for a value that the new type has as well. An integer that the type does
   * not have wraps around, a float ends at the nearest one and NaN at 0, as in Rust.
   */
  private cast(e: any, type: string = e._to ?? this.resolve(typeStr(e.ty)), from: string = e._from ?? "same"): any {
    return this.one({ k: "cast", expr: e.expr, ty: { k: "tname", name: type, args: [] }, from, sp: e.sp, _ty: type }, "expr");
  }
  private one(e: any, key: string): any {
    const x = this.go(e[key]);
    return info(x).never ? x : { ...e, [key]: x };
  }

  /** The first `n` of `list` kept in variables, except names that nothing after them changes. */
  private kept(list: any[], n: number, before: any[]): any[] {
    return list.map((x, i) => {
      if (i >= n) return x;
      const changes = (y: any) => { const { sets, acts } = info(y); return !!sets?.has(x.name) || (acts && this.shared.has(x.name)); };
      return x.k === "name" && !list.slice(i + 1).some(changes) ? x : keep(x, before);
    });
  }
  /**
   * `list` runs from left to right, then `put` makes the expression that uses the values.
   * The first `n` are kept in variables. So are all of them when one jumps to a loop around
   * them, and those that mention a variable which a later one assigns: no backend has to
   * leave half-finished work behind or to copy what it already read.
   */
  private ordered(from: any, list: any[], put: (values: any[]) => any, n = 0): any {
    const end = list.findIndex((x) => info(x).never);
    if (end >= 0) return end ? block(list.slice(0, end).filter((x) => !inert(x)).map(stmt), list[end], list[end]) : list[end];
    list.forEach((x, j) => {
      const { jumps, sets } = info(x);
      if (jumps) n = Math.max(n, j + 1);
      else if (sets && list.slice(0, j).some((y) => mentions(y, sets))) n = Math.max(n, j);
    });
    if (!n) return put(list);
    const before: any[] = [], values = this.kept(list, n, before);
    return before.length ? block(before, put(values), from) : put(values);
  }

  private block(e: any): any {
    const stmts: any[] = [];
    for (const st of e.tail?.k === "let" ? [...e.stmts, e.tail] : e.stmts) {
      const out = this.statement(st);
      stmts.push(out);
      if (info(out).never) return { ...e, stmts, tail: null };
    }
    if (e.tail?.k === "let") return { ...e, stmts, tail: null };
    return { ...e, stmts, tail: this.go(e.tail) };
  }
  private statement(st: any): any {
    if (st.k !== "let") return { k: "exprstmt", expr: this.go(st.k === "exprstmt" ? st.expr : st), sp: st.sp };
    const init = this.go(st.init);
    return info(init).never ? stmt(init) : { ...st, pat: this.pattern(st.pat), init };
  }

  // ---- names ----

  private name(e: any): any {
    if (e._const) {
      const v = this.go(copy(e._const.value));
      v._ty ??= e._ty;
      return v;
    }
    if (e._variant) return { k: "variant", name: e._variant, args: [], sp: e.sp, _ty: e._ty };
    if (e._struct) return { k: "struct", name: e._struct, fields: [], sp: e.sp, _ty: e._ty };
    if (e._fn) return this.functionValue(e);
    return this.cells.has(e._vn) ? this.cellRead(e._vn, e.sp, e._ty ?? "unknown") : e;
  }
  private cellRead(n: string, sp: any, ty: string): any {
    return { k: "index", obj: name(n, sp, `[${stripRef(ty)}]`), idx: { k: "lit", v: 0, litKind: "int", sp, _ty: "i64" }, sp, _ty: stripRef(ty) };
  }

  /** The integer type a parameter has to be checked against when the caller does not know it. */
  private guarded(p: any): string | null {
    const ty = p.ty?.k === "tname" ? this.resolve(typeStr(p.ty)) : null;
    return ty && p.name !== "_" ? narrowInt(ty) ?? unsigned64(ty) : null;
  }
  /** Callers of a closure do not see its parameter types, so the closure checks them itself. */
  private closure(e: any): any {
    const lets = e.params.flatMap((p: any) => { const ty = this.guarded(p), sp = p.sp ?? e.sp; return ty ? [letStmt(p.name, checkedFit(name(p.name, sp, ty), ty), sp)] : []; });
    return lets.length ? { ...e, body: block(lets, e.body, { sp: e.sp, _ty: e.body._ty }) } : e;
  }
  /** A function used as a value: wrap it when a call through the value has to do more than a jump. */
  private functionValue(e: any): any {
    const node = e._fn, sp = e.sp, ref = { k: "fnref", node, sp, _ty: "closure" };
    if (!node.async && !(node.params ?? []).some((p: any) => this.guarded(p))) return ref;
    const params = node.params.map((p: any) => ({ name: `__v${++uid}`, ty: this.guarded(p) ? p.ty : null, sp }));
    const body = { k: "call", f: ref, args: params.map((p: any) => name(p.name, sp)), sp, _sig: this.checker.sigFor(node), _ty: node.ret ? this.resolve(typeStr(node.ret)) : "unknown" };
    return this.closure({ k: "closure", params, body, sp, _ty: "closure" });
  }

  private pattern(p: any): any {
    const fields = (list: any[]) => list.map((f) => ({ name: f.name, pat: this.pattern(f.pat) })).filter((f) => f.pat.k !== "pwild");
    switch (p.k) {
      case "pref": return this.pattern(p.inner);
      case "pname": return p.name === "_" ? { k: "pwild", sp: p.sp } : p;
      case "pname_or_variant":
        if (p._variant) return { k: "pvariant", name: p._variant, args: [], sp: p.sp };
        return p._struct ? { k: "pwild", sp: p.sp } : { k: "pname", name: p.name, mut: false, sp: p.sp, _vt: p._vt };
      case "ptuple": return { ...p, elems: p.elems.map((x: any) => this.pattern(x)) };
      case "pvariant":
        if (p._struct) return { k: "pstruct", variant: null, fields: fields(p.args.map((pat: any, i: number) => ({ name: String(i), pat }))), sp: p.sp };
        return { k: "pvariant", name: p._variant, args: p.args.map((x: any) => this.pattern(x)), sp: p.sp };
      case "pstruct": return { k: "pstruct", variant: p._variant ?? null, fields: fields(p.fields), sp: p.sp };
      default: return p;
    }
  }

  // ---- struct and enum values ----

  /** `Point { y: f(), x: g() }`: `f` runs first, but the value lists its fields as declared. */
  private fields(e: any, given: any[]): any {
    const order: string[] = e._fields, values = given.map((f) => this.go(f.value)), does = all(values);
    const sorted = given.every((f, i) => f.name === order[i]);
    const put = (vs: any[]) => {
      const fields = order.map((n) => { const i = given.findIndex((f) => f.name === n); return { name: n, value: i < 0 ? unit(e.sp) : vs[i] }; });
      return e._variant ? { k: "variant", name: e._variant, args: [], fields, sp: e.sp, _ty: e._ty } : { k: "struct", name: e._struct, fields, sp: e.sp, _ty: e._ty };
    };
    return this.ordered(e, values, put, !sorted && (does.acts || does.traps) ? values.length : 0);
  }

  // ---- calls ----

  private call(e: any): any {
    const f = e.f, sp = e.sp, args: any[] = e.args ?? [];
    if (e.k === "call") {
      if (e._variant) return this.ordered(e, args.map((a) => this.go(a)), (args) => ({ k: "variant", name: e._variant, args, sp, _ty: e._ty }));
      if (e._struct) return this.ordered(e, args.map((a) => this.go(a)), (vs) => ({ k: "struct", name: e._struct, fields: vs.map((value, i) => ({ name: String(i), value })), sp, _ty: e._ty }));
      if (!e._sig && f.k === "path") return this.builtinPath(e, f.parts[f.parts.length - 2], f.parts[f.parts.length - 1]);
      if ((f.name === "int" || f.name === "float") && builtinOf(e) && ["int", "float", "bool"].includes(family(args[0]?._ty ?? "")))
        { const type = f.name === "int" ? "i64" : "f64"; return this.cast({ expr: args[0], sp }, type, castForm(stripRef(args[0]._ty), type)); }
      if (builtinOf(e)) return this.ordered(e, args.map((a) => this.go(a)), (args) => builtinCall(e, args));
    }
    // What runs before the arguments: the receiver, or the closure that is called.
    const first = e.k === "method" ? e.obj : e._sig ? null : f, ps = paramsOf(e);
    const isCell = args.map((a, i) => isMutScalarParam(ps[i], this.resolve));
    const put = (vs: any[]) => builtinMethod(e.k === "method" ? { ...e, obj: vs[0], args: vs.slice(1) } : first ? { ...e, f: vs[0], args: vs.slice(1) } : { ...e, args: vs });
    if (!isCell.includes(true)) return this.ordered(e, [...(first ? [first] : []), ...args].map((a) => this.go(a)), put);

    // `f(&mut x)`: the parts of each place are computed once, then read before and written after the call.
    const skip = first ? 1 : 0, last = isCell.lastIndexOf(true) + skip;
    const places = args.map((a, i) => (isCell[i] ? this.place(a.k === "ref" ? a.expr : a) : null));
    const list = [...(first ? [this.go(first)] : []), ...args.map((a, i) => places[i] ?? this.go(a))];
    if (list.slice(0, last + 1).some((x) => info(x).never)) return this.ordered(e, list, put);
    const early = list.slice(0, last + 1).every(inert) ? 0 : last;
    const before: any[] = [], after: any[] = [];
    const values = list.map((x, i) => {
      const at = places[i - skip];
      if (!at) return i < early ? this.kept(list.slice(i), 1, before)[0] : x;
      // a cell that this function was given itself is passed on
      if (at.k === "index" && at.obj.k === "name" && this.cells.has(at.obj.name)) return at.obj;
      const base = () => (at.obj.k === "name" ? at.obj : keep(at.obj, before));
      const place = at.k === "field" ? change(at, { obj: base() }) : at.k === "index" ? change(at, { obj: base(), idx: keep(at.idx, before) }) : at;
      const ty = stripRef(this.resolve(typeStr(ps[i - skip].ty))), cell = `__v${++uid}`;
      before.push(letStmt(cell, { k: "array", elems: [place], sp, _ty: `[${ty}]` }, sp));
      after.push(stmt({ k: "assign", op: "=", target: place, value: this.cellRead(cell, sp, ty), sp, _ty: "()" }));
      return name(cell, sp, `[${ty}]`);
    });
    const made = this.ordered(e, values, put);
    if (!before.length) return made;
    if (info(made).never) return block(before, made, e);
    const res = `__v${++uid}`;
    return block([...before, letStmt(res, made, sp), ...after], name(res, sp, e._ty), e);
  }

  /** `Vec::new()`, `Box::new(x)`, `str::len(s)`: built-in functions that are written as a path. */
  private builtinPath(e: any, owner: string, fn: string): any {
    const sp = e.sp, ty = e._ty;
    if (fn !== "new" && fn !== "with_capacity") return this.call({ k: "method", obj: e.args[0], name: fn, args: e.args.slice(1), sp, _ty: ty, _on: e._on, _to: e._to });
    const args = e.args.map((a: any) => this.go(a));
    if (fn === "new" && args.length) return args[0]; // every value is on the heap already
    if (owner === "Vec" && fn === "new") return { k: "array", elems: [], sp, _ty: ty };
    if (owner === "String" || owner === "str") return this.ordered(e, args, () => text("", sp), args.length && !inert(args[0]) ? 1 : 0);
    return this.ordered(e, args, (args) => call(fn === "with_capacity" ? `${owner.toLowerCase()}_with_capacity` : owner === "HashSet" ? "set_new" : "map_new", args, sp, ty));
  }

  // ---- assignment ----

  /** The place an assignment writes to; its parts are not put in order yet. */
  private place(t: any): any {
    while (t.k === "ref" || (t.k === "unary" && t.op === "*")) t = t.expr;
    if (t.k === "field") return { ...t, obj: this.go(t.obj) };
    if (t.k === "index") return { ...t, obj: this.go(t.obj), idx: this.go(t.idx) };
    return this.go(t);
  }
  private assign(e: any): any {
    const t = this.place(e.target), value = this.go(e.value), sp = e.sp, plain = e.op === "=";
    const parts = t.k === "field" ? [t.obj] : t.k === "index" ? [t.obj, t.idx] : [];
    // `u64`/`usize` must not go below zero: `x -= v` is `x = x - v` with a check, and so is `x += v` with a signed `v`
    const signed = value.k === "lit" ? value.v < 0 : INT_RANGES[stripRef(String(value._ty))]?.lo !== 0;
    const checked = e.op === "-=" || (/^[+*/]=$/.test(e.op) && signed) ? unsigned64(t._ty) : null;
    const v = info(value), p = all(parts);
    // The value comes first. It is kept when it would matter that a backend starts with the place.
    const first = parts.length ? v.acts || p.acts || (v.traps && (p.traps || (t.k === "index" && !plain))) : !plain && (!!v.sets?.has(t.name) || (v.acts && this.shared.has(t.name)));
    return this.ordered(e, [value, ...parts], ([value, obj, idx]) => {
      const at = t.k === "field" ? change(t, { obj }) : t.k === "index" ? change(t, { obj, idx }) : t;
      if (!checked) return { ...e, target: at, value };
      return { ...e, op: "=", target: at, value: checkedFit({ k: "binary", op: e.op[0], l: at, r: value, sp, _ty: t._ty }, checked) };
    }, checked && parts.length ? 3 : first ? 1 : 0);
  }

  // ---- macros ----

  private macro(e: any): any {
    const sp = e.sp, args: any[] = e.args.map((a: any) => this.go(a));
    switch (e.name) {
      case "vec": return this.ordered(e, args, (elems) => ({ k: "array", elems, sp, _ty: e._ty }));
      case "panic": return this.panic(this.message("", args) ?? text("explicit panic", sp), sp);
      case "todo": case "unreachable": case "unimplemented": {
        const what = { todo: "not yet implemented", unreachable: "entered unreachable code", unimplemented: "not implemented" }[e.name as "todo"];
        return this.panic(this.message(`${what}: `, args) ?? text(what, sp), sp);
      }
      case "assert": case "debug_assert": {
        const what = this.message("assertion failed: ", args.slice(1)) ?? text(`assertion failed${e._text ? `: ${e._text}` : ""}`, sp);
        return this.debugOnly(e, info(args[0]).never ? args[0] : this.fail(not(args[0]), what, sp));
      }
      case "assert_eq": case "assert_ne": case "debug_assert_eq": case "debug_assert_ne": {
        const op = e.name.endsWith("eq") ? "==" : "!=", given = this.message("", args.slice(2));
        return this.debugOnly(e, this.ordered(e, args.slice(0, 2), ([l, r]) => {
          const both = "(left: {:?}, right: {:?})";
          const what = given
            ? { k: "macro", name: "format", args: [text(`assertion failed: {} ${both}`, sp), given, l, r], sp, _ty: "str" }
            : { k: "macro", name: "format", args: [text(`assertion failed: left ${op} right ${both}`, sp), l, r], sp, _ty: "str" };
          return this.fail(not({ k: "binary", op, l, r, sp, _ty: "bool" }), what, sp);
        }, args.slice(0, 2).every(inert) ? 0 : 2));
      }
      case "dbg": return this.ordered(e, args, ([v]) => block([stmt({ k: "macro", name: "eprintln", args: [text(`[line ${sp?.line ?? 0}] ${quoted(e._text ?? "value")} = {:?}`, sp), v], sp, _ty: "()" })], v, e), 1);
      default:
        if (args.length && !(args[0].k === "lit" && args[0].litKind === "str")) args.unshift(text("{}", sp));
        return this.ordered(e, args, (args) => ({ ...e, args }));
    }
  }
  private debugOnly(e: any, body: any): any { return e.name.startsWith("debug_") ? { k: "debug", expr: body, sp: e.sp, _ty: "()" } : body; }
  private panic(message: any, sp: any): any { return info(message).never ? message : call("panic", [message], sp, "never"); }
  /** `if cond { panic!(message) }`: the message is only built when it is needed. */
  private fail(cond: any, message: any, sp: any): any {
    return { k: "if", cond, then: block([], this.panic(message, sp), { sp, _ty: "never" }), els: null, sp, _ty: "()" };
  }
  /** The text of `panic!(format, values..)` with something in front of it; null when nothing is given. */
  private message(before: string, args: any[]): any {
    const [f, ...values] = args;
    if (!f) return null;
    const sp = f.sp, lit = f.k === "lit" && f.litKind === "str";
    if (lit && !/[{}]/.test(f.v)) return text(before + f.v, sp);
    if (!lit && !before && f._ty === "str") return f;
    const list = [text(quoted(before) + (lit ? f.v : "{}"), sp), ...(lit ? values : [f])];
    return this.ordered({ sp, _ty: "str" }, list, (args) => ({ k: "macro", name: "format", args, sp, _ty: "str" }));
  }
}

/** Built-in functions that are a method of their first argument. */
const AS_METHOD: Record<string, string> = { len: "len", str: "to_string", abs: "abs", sqrt: "sqrt", min: "min", max: "max", pow: "pow", gcd: "gcd", lcm: "lcm" };
function builtinCall(e: any, args: any[]): any {
  const sp = e.sp, method = AS_METHOD[e.f.name], name = firstName("", e.f.name);
  if (method) {
    const on = e._on ?? tableOf(args[0]._ty ?? "");
    const run = (obj: any, rest: any[]) => builtinMethod({ k: "method", obj, name: method, args: rest, sp, _ty: e._ty, _on: on === "any" ? undefined : on });
    return method === "min" || method === "max" ? args.slice(1).reduce((a, b) => run(a, [b]), args[0]) : run(args[0], args.slice(1));
  }
  if (!args.length && name === "exit") args = [{ k: "lit", v: 0, litKind: "int", sp, _ty: "i64" }];
  if (!args.length && name === "panic") args = [text("explicit panic", sp)];
  if (args.length === 2 && name === "db_run") args = [...args, { k: "array", elems: [], sp, _ty: "Vec<str>" }];
  return call(name, args, sp, e._ty);
}

/**
 * A built-in method under its first name. `wrapping_*` and `saturating_*` work at the width of the
 * receiver's type: the backends only know i64's. What would only copy something that cannot change,
 * or that nobody else has, is left out.
 */
function builtinMethod(e: any): any {
  if (!builtinOf(e)) return e;
  const on: string[] = e._on?.split("|") ?? [], names = new Set(on.map((t) => firstName(t, e.name)));
  const name = names.size === 1 ? [...names][0] : e.name;
  const only = (types: string[]) => on.length > 0 && on.every((t) => types.includes(t));
  if (name === "sum" && family(e._ty) !== "int") return change(e, { name: family(e._ty) === "float" ? "sum_float" : "sum_any" });
  if ((name === "clone" && only(["int", "float", "bool", "str", "char"])) || (name === "to_string" && only(["str"]))) return change(e.obj, { _ty: e._ty });
  if (name === "iter" && only(["Vec"]) && (e.obj.k === "array" || e.obj.k === "range" || (e.obj.k === "method" && !e.obj._sig && MAKES.has(e.obj.name)))) return change(e.obj, { _ty: e._ty });
  const out = change(e, { name, args: e._to ? [text(e._to, e.sp)] : e.args });
  // `v.iter().map(f)`: `map` does not change `v`, and `f` does not either
  if (only(["Vec"]) && e.obj.k === "method" && e.obj.name === "iter" && !e.obj._sig && pureMethod(out)) out.obj = e.obj.obj;
  const ty = /^(wrapping|saturating)_/.test(name) ? narrowInt(e.obj._ty) ?? unsigned64(e.obj._ty) : null;
  if (!ty) return out;
  const op = ({ wrapping_add: "+", wrapping_sub: "-", wrapping_mul: "*" } as Record<string, string>)[name], wide = change(out, { _ty: "i64" });
  if (op && narrowInt(ty)) return { k: "binary", op, l: e.obj, r: e.args[0], sp: e.sp, _ty: ty, _wrap: true };
  if (name.startsWith("wrapping")) return { k: "cast", expr: wide, ty: { k: "tname", name: ty, args: [] }, from: "int", sp: e.sp, _ty: ty };
  const lit = (v: number) => ({ k: "lit", v, litKind: "int", sp: e.sp, _ty: "i64" });
  return intMethod(wide, "clamp", [lit(INT_RANGES[ty].lo), lit(INT_RANGES[ty].hi)], ty);
}
