// `&mut` to scalars (ints, floats, bool, char, str).
//
// Every backend stores scalars by value, so a mutable reference to one needs a
// cell. This pass rewrites the checked AST so the backends never see it:
//   fn f(d: &mut i64) { *d = 0; }   ->  d is a one-element array, `*d` is `d[0]`
//   f(&mut x)                       ->  { let c = [x]; let r = f(c); x = c[0]; r }
// The copy back is exact because a `&mut` borrow is exclusive for the call.
// Uses that this cannot express are compile errors (checkMutRefs), never
// silently dropped writes.
import { family, patternNames, typeStr } from "./checker.ts";

type Resolve = (t: string) => string;
type Report = (msg: string, sp: any, code: string) => void;

const stripRef = (t: string) => t.replace(/^(&mut\s+|&)+/, "").trim();
const isScalarTy = (t: string) => { const f = family(stripRef(t)); return f !== "unknown" && f !== "other" && f !== "unit"; };
const isMutScalarParam = (p: any, resolve: Resolve): boolean =>
  !!p && !p.selfKind && p.ty?.k === "tref" && !!p.ty.mut && isScalarTy(resolve(typeStr(p.ty.inner)));
const paramsOf = (e: any): any[] => {
  const ps: any[] = e._sig?.params ?? [];
  return e.k === "method" ? ps.filter((p) => !p.selfKind) : ps;
};
const unparen = (e: any): any => (e?.k === "ref" && e.mut && e.expr?.k === "unary" && e.expr.op === "*" ? e.expr.expr : e);
function placeKey(e: any): string | null {
  if (e?.k === "name") return e.name;
  if (e?.k === "field") { const b = placeKey(e.obj); return b && `${b}.${e.name}`; }
  if (e?.k === "unary" && e.op === "*") return placeKey(e.expr);
  return null;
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
      const seen = new Set<string>();
      if (e.k === "method") walk(e.obj); else if (e.f?.k !== "name" && e.f?.k !== "path") walk(e.f);
      (e.args ?? []).forEach((a: any, i: number) => {
        const wants = isMutScalarParam(ps[i], resolve);
        const isMutRef = a?.k === "ref" && a.mut;
        if (isMutRef) {
          const key = placeKey(a.expr);
          if (key && seen.has(key)) report(`cannot borrow \`${key}\` as mutable more than once in the same call`, a.sp, "double-mut-borrow");
          if (key) seen.add(key);
        }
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

const lowered = new WeakSet<any>();
let uid = 0;

/** Rewrite the program in place. Idempotent; call before generating code. */
export function lowerMutRefs(program: any, checker: any): void {
  if (!program || lowered.has(program)) return;
  lowered.add(program);
  const resolve: Resolve = (t) => checker.resolveAlias(t);
  const visit = (items: any[]) => {
    for (const item of items ?? []) {
      if (item.k === "fn") lowerFn(item, resolve);
      else if (item.k === "impl" || item.k === "trait") visit(item.items);
      else if (item.k === "mod" && item.inline) visit(item.inline);
    }
  };
  visit(program.items);
}

function lowerFn(node: any, resolve: Resolve) {
  if (lowered.has(node)) return;
  lowered.add(node);
  const boxed = new Set<string>((node.params ?? []).filter((p: any) => isMutScalarParam(p, resolve)).map((p: any) => p.name));
  if (node.body) node.body = rewrite(node.body, boxed, resolve);
  const c = node.contracts;
  if (c && boxed.size) {
    if (c.requires) c.requires = c.requires.map((x: any) => rewrite(x, boxed, resolve));
    if (c.ensures) c.ensures = c.ensures.map((x: any) => rewrite(x, boxed, resolve));
    if (c.invariant) c.invariant = rewrite(c.invariant, boxed, resolve);
    if (c.decreases) c.decreases = rewrite(c.decreases, boxed, resolve);
  }
}

const name = (n: string, sp: any, ty = "unknown") => ({ k: "name", name: n, sp, _ty: ty });
const cellRead = (n: string, sp: any, ty: string) => ({ k: "index", obj: name(n, sp, `[${stripRef(ty)}]`), idx: { k: "lit", v: 0, litKind: "int", sp, _ty: "i64" }, sp, _ty: stripRef(ty) });
const letStmt = (n: string, init: any, sp: any) => ({ k: "let", pat: { k: "pname", name: n, mut: false, sp }, ty: null, init, secret: false, sp, _ty: init?._ty ?? "unknown" });

function without(boxed: Set<string>, names: string[]): Set<string> {
  if (!names.some((n) => boxed.has(n))) return boxed;
  const s = new Set(boxed);
  for (const n of names) s.delete(n);
  return s;
}

/** `e` as a value of integer type `ty`; traps when it does not fit, in every build mode. */
const checkedFit = (e: any, ty: string) => ({ k: "cast", expr: e, ty: { k: "tname", name: ty, args: [] }, sp: e.sp, _ty: ty, _checked: true });
/** The integer type a checked conversion ends in: `u8` for `u8`, `Vec<u8>` and `Option<[u8]>`. */
export const fitTarget = (ty: string): string => (/([iu](?:8|16|32|64|size))\W*$/.exec(ty)?.[1] ?? ty);
const unsigned64 = (ty: unknown): string | null => {
  const t = typeof ty === "string" ? stripRef(ty) : "";
  return t === "u64" || t === "usize" ? t : null;
};

function rewrite(e: any, boxed: Set<string>, resolve: Resolve): any {
  if (!e || typeof e !== "object" || Array.isArray(e)) return rewriteExpr(e, boxed, resolve);
  if (e._fnValue) return functionValue(e, resolve);
  const fit = e._fit;
  delete e._fit;
  let out = rewriteExpr(e, boxed, resolve);
  // Subtraction and negation are the operators that take u64/usize below zero.
  const u = (out.k === "binary" && out.op === "-") || (out.k === "unary" && out.op === "-") ? unsigned64(out._ty) : null;
  if (u) out = checkedFit(out, u);
  // Built-ins whose result can leave the type they are given: `x.pow(9)`, `v.iter().sum()`.
  const callee = out._sig ? "" : out.k === "method" ? out.name : out.k === "call" && out.f?.k === "name" ? out.f.name : "";
  const m = /^(pow|abs|sum|product|fold|reduce|clamp|unwrap_or|unwrap_or_else)$/.test(callee) ? narrowInt(out._ty) ?? unsigned64(out._ty) : null;
  if (m) out = checkedFit(out, m);
  return fit && !(out._checked && out._ty === fit) ? checkedFit(out, fit) : out;
}

const guarded = (p: any, resolve: Resolve): string | null => {
  const ty = p.ty && p.ty.k === "tname" ? resolve(typeStr(p.ty)) : null;
  return ty && p.name !== "_" ? narrowInt(ty) ?? unsigned64(ty) : null;
};
/** Callers of a closure do not see its parameter types, so the closure checks them itself. */
function guardParams(e: any, resolve: Resolve) {
  const lets = (e.params ?? []).flatMap((p: any) => { const ty = guarded(p, resolve); return ty ? [letStmt(p.name, checkedFit(name(p.name, p.sp ?? e.sp), ty), p.sp ?? e.sp)] : []; });
  if (lets.length) { e.body = { k: "block", stmts: lets, tail: e.body, sp: e.sp, _ty: e.body?._ty }; e.block = true; }
}
/** A function used as a value: wrap it when its parameters need the same check. */
function functionValue(e: any, resolve: Resolve): any {
  const sig = e._fnValue;
  delete e._fnValue;
  if (!sig || !sig.params.some((p: any) => guarded(p, resolve))) return e;
  const params = sig.params.map((p: any, i: number) => ({ name: `__a${i}`, ty: guarded(p, resolve) ? p.ty : null, sp: e.sp }));
  const c: any = { k: "closure", params, body: { k: "call", f: e, args: params.map((p: any) => name(p.name, e.sp)), sp: e.sp, _sig: sig, _ty: sig.ret ? resolve(typeStr(sig.ret)) : "unknown" }, block: false, sp: e.sp, _ty: "closure" };
  guardParams(c, resolve);
  return c;
}

/** `place -= v` on u64/usize becomes `place = place - v`, with the parts of the place evaluated once. */
function unsignedSubAssign(e: any, boxed: Set<string>, resolve: Resolve): any {
  const sp = e.sp, id = ++uid, before: any[] = [];
  const pin = (x: any, tag: string): any => {
    if (x.k === "lit" || x.k === "name") return x;
    const n = `__sub_${tag}${id}`;
    before.push(letStmt(n, x, sp));
    return name(n, sp, x._ty);
  };
  let t = e.target;
  if (t.k === "field") t = { ...t, obj: pin(t.obj, "o") };
  else if (t.k === "index") t = { ...t, obj: pin(t.obj, "o"), idx: pin(t.idx, "i") };
  const set = { ...e, op: "=", target: t, value: { k: "binary", op: "-", l: { ...t }, r: e.value, sp, _ty: t._ty } };
  if (!before.length) return rewriteExpr(set, boxed, resolve);
  return rewriteExpr({ k: "block", stmts: [...before, { k: "exprstmt", expr: set, sp }], tail: null, sp, _ty: "()" }, boxed, resolve);
}

function rewriteExpr(e: any, boxed: Set<string>, resolve: Resolve): any {
  if (!e || typeof e !== "object") return e;
  if (Array.isArray(e)) return e.map((x) => rewrite(x, boxed, resolve));
  const go = (x: any) => rewrite(x, boxed, resolve);
  switch (e.k) {
    case "name": return boxed.has(e.name) ? cellRead(e.name, e.sp, e._ty ?? "unknown") : e;
    case "unary":
      if (e.op === "*" && e.expr?.k === "name" && boxed.has(e.expr.name)) return cellRead(e.expr.name, e.sp, e.expr._ty ?? "unknown");
      break;
    case "block": {
      let scope = boxed;
      e.stmts = (e.stmts ?? []).map((st: any) => {
        const out = rewrite(st, scope, resolve);
        if (st?.k === "let") scope = without(scope, patternNames(st.pat));
        return out;
      });
      e.tail = rewrite(e.tail, scope, resolve);
      return e;
    }
    case "closure": guardParams(e, resolve); e.body = rewrite(e.body, without(boxed, (e.params ?? []).map((p: any) => p.name)), resolve); return e;
    case "match":
      e.scrut = go(e.scrut);
      for (const arm of e.arms ?? []) {
        const scope = without(boxed, (arm.pats ?? []).flatMap(patternNames));
        arm.guard = rewrite(arm.guard, scope, resolve);
        arm.body = rewrite(arm.body, scope, resolve);
      }
      return e;
    case "for": {
      e.iter = go(e.iter);
      const scope = without(boxed, patternNames(e.pat));
      for (const key of ["invariant", "decreases", "body"]) e[key] = rewrite(e[key], scope, resolve);
      return e;
    }
    case "call": case "method": return rewriteCall(e, boxed, resolve);
    case "assign": if (e.op === "-=" && unsigned64(e.target?._ty)) return unsignedSubAssign(e, boxed, resolve); break;
  }
  for (const key of Object.keys(e)) {
    if (key === "sp" || key === "pat" || key.charCodeAt(0) === 95) continue;
    if (e[key] && typeof e[key] === "object") e[key] = go(e[key]);
  }
  return e;
}

function rewriteCall(e: any, boxed: Set<string>, resolve: Resolve): any {
  const go = (x: any) => rewrite(x, boxed, resolve);
  if (e.k === "method") e.obj = go(e.obj);
  else if (e.f?.k !== "name" && e.f?.k !== "path") e.f = go(e.f);
  const ps = paramsOf(e);
  const before: any[] = [], after: any[] = [];
  e.args = (e.args ?? []).map((a: any, i: number) => {
    if (!isMutScalarParam(ps[i], resolve)) return go(a);
    const direct = unparen(a);
    if (direct?.k === "name" && boxed.has(direct.name)) return name(direct.name, a.sp); // reborrow: pass the cell on
    if (!(a?.k === "ref" && a.mut)) return go(a);
    if (a.expr?.k === "name" && boxed.has(a.expr.name)) return name(a.expr.name, a.sp);
    const sp = a.sp, id = ++uid;
    // Evaluate the parts of the place once, then read and write the same place.
    const pin = (x: any, tag: string): any => {
      if (x.k === "lit" || (x.k === "name" && tag === "o" && !boxed.has(x.name))) return go(x);
      const n = `__ref_${tag}${id}`;
      const value = go(x);
      before.push(letStmt(n, value, sp));
      return name(n, sp, value?._ty);
    };
    let place: any = a.expr;
    if (place.k === "field") place = { ...place, obj: pin(place.obj, "o") };
    else if (place.k === "index") place = { ...place, obj: pin(place.obj, "o"), idx: pin(place.idx, "i") };
    else place = go(place);
    const ty = stripRef(resolve(typeStr(ps[i].ty)));
    const cell = `__ref_c${id}`;
    before.push(letStmt(cell, { k: "array", elems: [{ ...place }], sp, _ty: `[${ty}]` }, sp));
    after.push({ k: "exprstmt", expr: { k: "assign", op: "=", target: { ...place }, value: cellRead(cell, sp, ty), sp, _ty: "()" }, sp });
    return name(cell, sp, `[${ty}]`);
  });
  if (!before.length) return narrowMethod(e);
  const res = `__ref_r${++uid}`;
  return { k: "block", stmts: [...before, letStmt(res, e, e.sp), ...after], tail: name(res, e.sp, e._ty), sp: e.sp, _ty: e._ty };
}

/** Integer types narrower than the i64 envelope: arithmetic on them must be range-checked. */
const NARROW = new Set(["i8", "i16", "i32", "u8", "u16", "u32"]);
export const narrowInt = (ty: unknown): string | null => {
  const t = typeof ty === "string" ? stripRef(ty) : "";
  return NARROW.has(t) ? t : null;
};
const NARROW_BOUNDS: Record<string, [number, number]> = {
  i8: [-128, 127], i16: [-32768, 32767], i32: [-2147483648, 2147483647], u8: [0, 255], u16: [0, 65535], u32: [0, 4294967295],
};

/** `wrapping_*` / `saturating_*` on i8..u32 work at the receiver's width, not at i64's. */
function narrowMethod(e: any): any {
  const ty = e.k === "method" && !e._sig && e.args.length === 1 ? narrowInt(e.obj?._ty) : null;
  if (!ty) return e;
  const op = ({ wrapping_add: "+", wrapping_sub: "-", wrapping_mul: "*" } as Record<string, string>)[e.name];
  if (op) return { k: "binary", op, l: e.obj, r: e.args[0], sp: e.sp, _ty: ty, _wrap: true };
  if (!/^saturating_(add|sub|mul)$/.test(e.name)) return e;
  const lit = (v: number) => ({ k: "lit", v, litKind: "int", sp: e.sp, _ty: ty });
  const [lo, hi] = NARROW_BOUNDS[ty];
  return { k: "method", name: "clamp", obj: e, args: [lit(lo), lit(hi)], sp: e.sp, _ty: ty };
}
