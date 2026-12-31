// Flow-sensitive verification engine.
//
// Walks a function body in execution order, carrying a state of
//   - env:  interval per variable (missing/W = unknown),
//   - lens: interval per collection length, keyed by access path ("v", "self.data"),
//   - rels: relational facts (`i < len(v)`) tagged with the paths they mention.
//
// Soundness rules (everything here over-approximates the reachable states):
//   - a mutation drops every fact that mentions the mutated path;
//   - branches are joined, loops run to a widened fixpoint;
//   - variables mutated through a closure or an escaping `&mut` are never tracked;
//   - a variable that shadows another one has its own name (`varId`), so a jump out of
//     its scope cannot carry its value over to the outer one;
//   - operands run from left to right, an assignment runs its value before the place it writes to:
//     what a later part changes is not what an earlier one read;
//   - a float may be NaN, so `!(x < y)` says nothing about `x >= y`;
//   - when in doubt the answer is `unknown`, never `proved`.
import {
  INT_RANGES, baseType, builtinOf, collectNames, exprDeterministic, exprLenKey, exprSig, family, fixedLen,
  isInt, isOrdered, plainFamily, substituteResult, varId, type Checker, type Interval, type Obligation, type RelAssumption,
} from "./checker.ts";
import { isTotal } from "./signatures.ts";

type Env = Map<string, Interval>;
interface Fact { rel: RelAssumption; names: string[]; lens: string[] }
interface State { env: Env; lens: Env; rels: Fact[]; mutated: Set<string>; dead: boolean }
interface LoopCtx { breaks: State[]; continues: State[] }
interface ReturnPoint { expr: any; st: State }
type Add = (kind: string, msg: string, sp: any, status: Obligation["status"]) => void;
/** What can stop the program although every obligation is proved, and the functions that may run. */
export interface Stops { may: (why: string, sp: any) => void; calls: (node: any) => void }

const wide = (): Interval => ({ lo: -Infinity, hi: Infinity });
const NO_EXCL: Map<string, Set<number>> = new Map();
const CMP = new Set(["<", "<=", ">", ">=", "==", "!="]);
const NEG: Record<string, string> = { "<": ">=", "<=": ">", ">": "<=", ">=": "<", "==": "!=", "!=": "==" };
const FLIP: Record<string, string> = { "<": ">", "<=": ">=", ">": "<", ">=": "<=", "==": "==", "!=": "!=" };
const ASSIGN_OPS: Record<string, string> = { "+=": "+", "-=": "-", "*=": "*", "/=": "/", "%=": "%", "<<=": "<<", ">>=": ">>" };

// Native methods that never change their receiver. Anything not listed is
// treated as a mutation.
const PURE_METHODS = new Set([
  "len", "is_empty", "get", "first", "last", "iter", "into_iter", "cloned", "copied", "clone", "collect", "contains",
  "contains_key", "keys", "values", "map", "filter", "fold", "reduce", "sum", "count", "find", "any", "all", "min", "max",
  "enumerate", "zip", "join", "chars", "split", "split_whitespace", "lines", "trim", "trim_start", "trim_end",
  "to_lowercase", "to_uppercase", "starts_with", "ends_with", "replace", "repeat", "to_string", "as_str", "parse", "bytes",
  "unwrap", "expect", "unwrap_or", "unwrap_or_else", "is_some", "is_none", "is_ok", "is_err", "ok", "err", "and_then",
  "abs", "sqrt", "floor", "ceil", "round", "pow", "to_vec", "as_slice", "capacity", "union", "intersection", "difference",
  "cmp", "partial_cmp", "peek", "to_owned", "position", "skip", "take", "rev", "flatten",
]);

/** Built-in methods that run the function they are given as their last argument. */
const TAKES_FN = new Set(["map", "filter", "retain", "fold", "reduce", "find", "any", "all", "min_by", "max_by", "sort_by", "sort_by_key", "unwrap_or_else", "and_then"]);
/** Built-in functions that run until something outside of the program happens. */
const WAITS = new Set(["input", "read_line", "run_command", "py_call", "py_run", "npm_call", "serve", "serve_ws", "ws_recv_async", "tcp_accept", "tcp_recv", "udp_recv", "udp_recv_from", "chan_recv", "thread_join", "join_all"]);
/** Built-in methods that divide, and what they compute. */
const DIVIDES: Record<string, string> = { div_euclid: "/", wrapping_div: "/", saturating_div: "/", rem_euclid: "%", wrapping_rem: "%" };

function isScalar(e: any): boolean {
  const f = plainFamily(e);
  return f === "int" || f === "float" || f === "bool" || f === "char" || f === "str";
}

/** Access path of a place, cut at the first index: `self.data[i].x` -> `self.data` (inner = true). */
function placeOf(e: any): { root: string; path: string; inner: boolean } | null {
  if (!e) return null;
  if (e.k === "name") return { root: varId(e), path: varId(e), inner: false };
  if (e.k === "unary" && e.op === "*") return placeOf(e.expr);
  if (e.k === "ref") return placeOf(e.expr);
  if (e.k === "field") {
    const b = placeOf(e.obj);
    if (!b) return null;
    return b.inner ? b : { root: b.root, path: `${b.path}.${e.name}`, inner: false };
  }
  if (e.k === "index") {
    const b = placeOf(e.obj);
    return b && { ...b, inner: true };
  }
  return null;
}

/** The variables a pattern declares. */
function boundIds(p: any): string[] {
  if (!p) return [];
  if (p.k === "pname" || p.k === "pname_or_variant") return p.name === "_" ? [] : [varId(p)];
  return p.k === "pref" ? boundIds(p.inner) : [...(p.elems ?? []), ...(p.args ?? []), ...(p.fields ?? []).map((f: any) => f.pat)].flatMap(boundIds);
}
const nameNode = (id: string, ty: unknown) => ({ k: "name", name: id, _vn: id, _ty: ty });

function eachChild(e: any, f: (x: any) => void) {
  for (const key in e) {
    if (key === "sp" || key.charCodeAt(0) === 95) continue;
    const v = e[key];
    if (v && typeof v === "object") f(v);
  }
}
function visit(e: any, f: (x: any) => boolean | void) {
  if (!e || typeof e !== "object") return;
  if (Array.isArray(e)) { for (const x of e) visit(x, f); return; }
  if (e.k && f(e) === false) return;
  eachChild(e, (x) => visit(x, f));
}

/** Arguments a call may write through without an explicit `&mut` at the call site. */
function mutatedArgs(e: any): any[] {
  const out: any[] = [];
  const sig = e._sig ?? e._dyn;
  (e.args ?? []).forEach((a: any, i: number) => {
    if (!a || !placeOf(a) || a.k === "ref") return;
    const p = (e.k === "method" ? sig?.params?.filter((p: any) => !p.selfKind) : sig?.params)?.[i];
    if (sig) { if (p?.selfKind === "mutref" || (p?.ty?.k === "tref" && p.ty.mut)) out.push(a); return; }
    // Unknown callee (closure variable): it may hold a mutable borrow.
    if (builtinOf(e) === null && !e._variant && !e._struct && !isScalar(a)) out.push(a);
  });
  return out;
}
function mutatesReceiver(e: any): boolean {
  const sig = e._sig ?? e._dyn;
  if (sig) return sig.params.some((p: any) => p.selfKind === "mutref");
  if (isScalar(e.obj)) return false;
  return !PURE_METHODS.has(e.name);
}
/** The places this node itself writes. */
function written(x: any): any[] {
  if (x.k === "assign") return [x.target];
  if (x.k === "ref" && x.mut) return [x.expr];
  if (x.k === "method" && mutatesReceiver(x)) return [x.obj];
  return x.k === "call" ? mutatedArgs(x) : [];
}
/** Every place that something in `e` writes. */
export function allWritten(e: any): any[] {
  const out: any[] = [];
  visit(e, (x) => { out.push(...written(x)); });
  return out;
}

/** Expressions whose value cannot be read off the state after evaluating them. */
const _impure = new WeakMap<any, boolean>();
function hasEffects(e: any): boolean {
  if (!e || typeof e !== "object") return false;
  const hit = _impure.get(e);
  if (hit !== undefined) return hit;
  let bad = false;
  switch (e.k) {
    case "lit": case "name": return false;
    case "assign": case "while": case "loop": case "for": case "match": case "closure": case "asyncblock": case "return": case "break": case "continue": bad = true; break;
    case "block": bad = !!e.stmts?.length; break;
    case "ref": bad = !!e.mut; break;
    case "call": case "method": {
      if (e._variant || e._struct) break;
      // a function of the program may have a built-in's name, and do anything
      const own = builtinOf(e);
      bad = own === null || (e.k === "method" && !PURE_METHODS.has(own));
    }
  }
  for (const key in e) {
    if (bad) break;
    if (key !== "sp" && key.charCodeAt(0) !== 95) bad = hasEffects(e[key]);
  }
  _impure.set(e, bad);
  return bad;
}

/** `v.len()` and `len(v)` are the same fact: rewrite the former to the latter. */
const _canon = new WeakMap<any, any>();
function canon(e: any): any {
  if (!e || typeof e !== "object") return e;
  if (Array.isArray(e)) return e.map(canon);
  if (e.k === "lit" || e.k === "name") return e;
  let c = _canon.get(e);
  if (!c) { c = canonOf(e); _canon.set(e, c); _canon.set(c, c); }
  return c;
}
function canonOf(e: any): any {
  if (e.k === "method" && builtinOf(e) === "len") {
    return { k: "call", f: { k: "name", name: "len", sp: e.sp }, args: [canon(e.obj)], sp: e.sp, _ty: e._ty };
  }
  const o: any = {};
  for (const key of Object.keys(e)) o[key] = key === "sp" || key.charCodeAt(0) === 95 ? e[key] : canon(e[key]);
  return o;
}

/** Paths a relational fact depends on, split into values and lengths. */
const _deps = new WeakMap<any, { names: string[]; lens: string[] }>();
const NO_DEPS = { names: [], lens: [] };
function factDeps(e: any): { names: string[]; lens: string[] } {
  if (e.k === "lit") return NO_DEPS;
  if (e.k === "name") return { names: [varId(e)], lens: [] };
  const hit = _deps.get(e);
  if (hit) return hit;
  const names = new Set<string>(), lens = new Set<string>();
  const walk = (x: any) => {
    if (!x || typeof x !== "object") return;
    if (Array.isArray(x)) { x.forEach(walk); return; }
    if (x.k === "call" && builtinOf(x) === "len") {
      const key = exprLenKey(x.args[0]);
      if (key) { lens.add(key); return; }
    }
    if (x.k === "name") { names.add(varId(x)); return; }
    eachChild(x, walk);
  };
  walk(e);
  const out = { names: [...names], lens: [...lens] };
  _deps.set(e, out);
  return out;
}
const pathsOverlap = (a: string, b: string) => a === b || a.startsWith(b + ".") || b.startsWith(a + ".");
const rootOf = (path: string) => path.split(".")[0];

function substNames(e: any, map: Map<string, any>): any {
  if (!e || typeof e !== "object") return e;
  if (Array.isArray(e)) return e.map((x) => substNames(x, map));
  if (e.k === "name") return map.get(e.name) ?? e;
  const o: any = {};
  for (const key of Object.keys(e)) o[key] = key === "sp" || key.charCodeAt(0) === 95 ? e[key] : substNames(e[key], map);
  return o;
}

/** `again` asks for proofs that the function ends. It says whether a function that is called here can lead back to `node`. */
export function verifyFlow(checker: Checker, node: any, opts: { add: Add; stops?: Stops; again?: (f: any) => boolean }): void {
  const { add, stops, again } = opts;
  const params: any[] = node.params ?? [];
  const idOf = (p: any): string => (p.selfKind ? "self" : varId(p));
  const paramIds = new Set<string>(params.map(idOf));
  const byValue = new Set<string>(params.filter((p) => !p.selfKind && p.ty?.k !== "tref").map(idOf));
  const returns: ReturnPoint[] = [];
  let emit = true;
  let inClosure = 0;
  const loops: LoopCtx[] = [];

  // ---- names we refuse to track ----
  // Mutated inside a closure (runs at an unknown time) or borrowed `&mut`
  // outside a direct call argument (written through an alias).
  const unstable = new Set<string>();
  const mutatedAnywhere = new Set<string>();
  {
    const callArgRefs = new Set<any>();
    const scan = (body: any, closure: boolean) => visit(body, (x) => {
      if ((x.k === "call" || x.k === "method") && !closure) for (const a of x.args ?? []) if (a?.k === "ref" && a.mut) callArgRefs.add(a);
      for (const t of written(x)) {
        const p = placeOf(t);
        if (!p) continue;
        mutatedAnywhere.add(p.root);
        if (closure || (x.k === "ref" && !callArgRefs.has(x))) unstable.add(p.root);
      }
      if ((x.k === "closure" || x.k === "asyncblock") && !closure) { scan(x.body, true); return false; }
      return true;
    });
    scan(node.body, false);
    // `let r = &v` while `v` keeps changing: facts about `r` would go stale.
    for (let again = true; again;) {
      again = false;
      visit(node.body, (x) => {
        if (x.k !== "let" || !x.init) return;
        const src = x.init.k === "ref" || String(x.init._ty ?? "").startsWith("&") ? placeOf(x.init) : null;
        if (!src || !mutatedAnywhere.has(src.root)) return;
        for (const n of boundIds(x.pat)) if (!unstable.has(n)) { unstable.add(n); again = true; }
      });
    }
  }

  // ---- what can stop the program although no obligation speaks of it ----
  const may = (why: string, sp: any, s: State) => { if (stops && emit && !s.dead) stops.may(why, sp); };
  const endless = (why: string, sp: any, s: State) => { if (again && !s.dead) report("termination", why, sp, "unknown"); };
  /** Variables that always hold a function named or written here: what that does is looked at where it stands. */
  const ownClosures = new Set<string>();
  if (stops || again) visit(node.body, (x) => { if (x.k === "let" && (x.init?.k === "closure" || x.init?._fn)) for (const id of boundIds(x.pat)) if (!mutatedAnywhere.has(id)) ownClosures.add(id); });
  const ownFn = (e: any): boolean => e.k === "closure" || !!e._fn || (e.k === "name" && ownClosures.has(varId(e)));
  const constants = new Set<any>();
  /** Built-ins, functions of the program and closures that a call may run. */
  const callStops = (e: any, s: State) => {
    if (!(stops || again) || !emit || s.dead || e._variant || e._struct) return;
    if (e._sig || e._dyn) {
      for (const f of e._sig ? [e._sig.node] : checker.implementations(e.name)) { stops?.calls(f); if (again?.(f)) recursionObligation(e, f, s); }
      return;
    }
    const args: any[] = e.args ?? [], path = e.k === "call" && e.f?.k === "path" ? e.f.parts : null, own = path ? path[path.length - 1] : builtinOf(e);
    const unknown = (what: string) => { const why = `${what} runs a function that is not known here`; may(why, e.sp, s); endless(why, e.sp, s); };
    if (own === null) { if (!ownFn(e.f)) unknown(`the call of \`${e.f?.name ?? "a value"}\``); return; }
    if (own === "new" && path) return;
    if (TAKES_FN.has(own) && !ownFn(args[args.length - 1])) unknown(`\`${own}\``);
    if (WAITS.has(own)) endless(`\`${own}\` waits for something outside of the program`, e.sp, s);
    const x = e.k === "method" ? e.obj : args[0], ty = String(x?._ty ?? "unknown");
    if (own === "abs" && isInt(x)) { const r = INT_RANGES[baseType(ty.replace(/^(&mut\s+|&)+/, ""))], v = evalIv(x, s); if (!r || -v.lo > r.hi) may("`abs` may overflow", e.sp, s); return; }
    if ((own === "int" || own === "float") && e.k === "call" && ["int", "float", "bool"].includes(plainFamily(x))) return;
    if (DIVIDES[own] && isInt(x)) return; // has its obligation
    if (!isTotal(e.k === "method" || path ? ty : "", own)) may(`\`${own}\` may stop the program`, e.sp, s);
  };

  /** `earlier` was computed before `later`: does `later` change a variable it read? */
  function stale(earlier: any, later: any[]): boolean {
    const ws = later.flatMap(allWritten).map((t) => placeOf(t)?.root);
    return ws.length > 0 && collectNames(earlier).some((n) => ws.includes(n));
  }

  // ---- state helpers ----
  const clone = (s: State): State => {
    const env: Env = new Map(s.env), lens: Env = new Map(s.lens); // intervals are never changed in place
    return { env, lens, rels: [...s.rels], mutated: new Set(s.mutated), dead: s.dead };
  };
  const assignState = (dst: State, src: State) => {
    dst.env = src.env; dst.lens = src.lens; dst.rels = src.rels; dst.mutated = src.mutated; dst.dead = src.dead;
  };
  const hull = (a: Interval, b: Interval): Interval => ({ lo: Math.min(a.lo, b.lo), hi: Math.max(a.hi, b.hi) });
  const joinMaps = (a: Env, b: Env): Env => {
    const out: Env = new Map();
    for (const [k, v] of a) { const w = b.get(k); if (w) out.set(k, hull(v, w)); }
    return out;
  };
  const join = (states: State[]): State | null => {
    const live = states.filter((s) => !s.dead);
    if (!live.length) return null;
    let out = clone(live[0]);
    for (const s of live.slice(1)) {
      const env = joinMaps(out.env, s.env);
      for (const k of [...out.env.keys(), ...s.env.keys()]) if (!env.has(k)) env.set(k, wide());
      const have = new Set(s.rels);
      const sigs = new Set(s.rels.map((r) => `${r.rel.lk}|${r.rel.op}|${r.rel.rk}`));
      out = {
        env, lens: joinMaps(out.lens, s.lens),
        rels: out.rels.filter((r) => have.has(r) || sigs.has(`${r.rel.lk}|${r.rel.op}|${r.rel.rk}`)),
        mutated: new Set([...out.mutated, ...s.mutated]), dead: false,
      };
    }
    return out;
  };
  const setVar = (s: State, name: string, iv: Interval) => {
    const ok = !unstable.has(name) && !Number.isNaN(iv.lo) && !Number.isNaN(iv.hi) && iv.lo <= iv.hi;
    s.env.set(name, ok ? { ...iv } : wide());
  };
  /** Forget everything about `path`; `inner` = only an element changed, so lengths survive. */
  const kill = (s: State, path: string, inner = false) => {
    const root = rootOf(path);
    if (path === root && !inner) s.env.set(root, wide());
    if (paramIds.has(root)) s.mutated.add(root);
    if (!inner) for (const k of [...s.lens.keys()]) if (pathsOverlap(k, path)) s.lens.delete(k);
    s.rels = s.rels.filter((r) => !r.names.includes(root) && (inner || !r.lens.some((l) => pathsOverlap(l, path))));
  };
  const killPlace = (s: State, e: any) => {
    const p = placeOf(e);
    if (p) kill(s, p.path, p.inner);
  };
  const evalIv = (e: any, s: State): Interval => {
    if (hasEffects(e)) return wide();
    const iv = checker.evalInterval(e, s.env, s.lens, NO_EXCL);
    return Number.isNaN(iv.lo) || Number.isNaN(iv.hi) ? wide() : iv;
  };
  const evalB = (e: any, s: State): boolean | null =>
    hasEffects(e) ? null : checker.evalBoolInterval(canon(e), s.env, s.lens, NO_EXCL, s.rels.map((r) => r.rel));
  const addFact = (s: State, l: any, op: string, r: any) => {
    const cl = canon(l), cr = canon(r);
    if (!exprDeterministic(cl) || !exprDeterministic(cr) || hasEffects(l) || hasEffects(r)) return;
    const dl = factDeps(cl), dr = factDeps(cr);
    const names = [...dl.names, ...dr.names], lens = [...dl.lens, ...dr.lens];
    if (names.some((n) => unstable.has(n)) || lens.some((k) => unstable.has(rootOf(k)))) return;
    const push = (lk: string, o: string, rk: string) => s.rels.push({ rel: { lk, op: o, rk }, names, lens });
    push(exprSig(cl), op, exprSig(cr));
    // `i <= len(v) - 1` also means `i < len(v)`.
    for (const [a, b, o] of [[cl, cr, op], [cr, cl, FLIP[op]]] as const) {
      if (b.k !== "binary" || b.op !== "-" || !isInt(a) || !isInt(b.l)) continue;
      const c = checker.constEval(b.r);
      if (c !== null && ((o === "<=" && c >= 1) || (o === "<" && c >= 0))) push(exprSig(a), "<", exprSig(b.l));
    }
  };
  const lenKeyOf = (e: any): string | null => {
    const c = canon(e);
    return builtinOf(c) === "len" ? exprLenKey(c.args[0]) : null;
  };

  /** Narrow `s` by assuming `cond` is `pol`. Conditions with effects teach us nothing. */
  const refine = (s: State, cond: any, pol: boolean) => {
    if (!cond || hasEffects(cond)) return;
    if (cond.k === "unary" && cond.op === "!") { refine(s, cond.expr, !pol); return; }
    if (cond.k === "binary" && (cond.op === "&&" || cond.op === "||")) {
      if ((cond.op === "&&") === pol) { refine(s, cond.l, pol); refine(s, cond.r, pol); }
      return;
    }
    if (cond.k !== "binary" || !CMP.has(cond.op)) return;
    const eq = cond.op === "==" || cond.op === "!=";
    if (!pol && !eq && !(isOrdered(cond.l) && isOrdered(cond.r))) return; // one side may be NaN
    const op = pol ? cond.op : NEG[cond.op];
    const ints = isInt(cond.l) && isInt(cond.r);
    const a = evalIv(cond.l, s), b = evalIv(cond.r, s);
    const narrow = (e: any, o: string, other: Interval) => {
      const key = lenKeyOf(e);
      const target = e.k === "name" ? varId(e) : key;
      if (!target || unstable.has(rootOf(target))) return;
      const map = key ? s.lens : s.env;
      const iv = { ...(map.get(target) ?? (key ? { lo: 0, hi: Infinity } : wide())) };
      const d = ints ? 1 : 0;
      if (o === "<") iv.hi = Math.min(iv.hi, other.hi - d);
      else if (o === "<=") iv.hi = Math.min(iv.hi, other.hi);
      else if (o === ">") iv.lo = Math.max(iv.lo, other.lo + d);
      else if (o === ">=") iv.lo = Math.max(iv.lo, other.lo);
      else if (o === "==") { iv.lo = Math.max(iv.lo, other.lo); iv.hi = Math.min(iv.hi, other.hi); }
      else if (o === "!=" && ints && other.lo === other.hi) {
        if (iv.lo === other.lo) iv.lo += 1;
        if (iv.hi === other.lo) iv.hi -= 1;
      }
      if (iv.lo <= iv.hi) map.set(target, iv); // empty = unreachable: keep the wider bound
    };
    const numeric = (e: any) => { const f = plainFamily(e); return f === "int" || f === "float" || f === "unknown"; };
    if (numeric(cond.l) && numeric(cond.r)) { narrow(cond.l, op, b); narrow(cond.r, FLIP[op], a); }
    addFact(s, cond.l, op, cond.r);
  };

  /** Known length of a freshly built collection. */
  const freshLen = (e: any, s: State): Interval | null => {
    if (!e) return null;
    const n = fixedLen(e);
    if (n !== null) return { lo: n, hi: n };
    if (e.k === "arrayrepeat") { const n = evalIv(e.count, s); return { lo: Math.max(0, n.lo), hi: Math.max(0, n.hi) }; }
    if (e.k === "call" && e.f?.k === "path" && ["new", "with_capacity"].includes(e.f.parts[e.f.parts.length - 1]) && e.f.parts[0] === "Vec") return { lo: 0, hi: 0 };
    if (e.k === "name" && s.lens.has(varId(e))) return { ...s.lens.get(varId(e))! };
    return null;
  };

  // ---- obligations ----
  const status = (t: boolean | null): Obligation["status"] => (t === true ? "proved" : t === false ? "failed" : "unknown");
  const report: Add = (kind, msg, sp, st) => { if (emit) add(kind, msg, sp, st); };

  const operator = (op: string, l: any, r: any, ty: string, sp: any, s: State) => {
    if (!emit) return;
    if (["+", "-", "*", "/", "%"].includes(op) && !["int", "float", "str"].includes(family(ty))) may(`\`${op}\` on a type that is not known here`, sp, s);
    if (op === "/" || op === "%") {
      if (family(ty) === "float") return; // x / 0.0 is infinite or NaN
      const d = evalIv(r, s);
      let st: Obligation["status"] = d.lo > 0 || d.hi < 0 ? "proved" : d.lo === 0 && d.hi === 0 ? "failed" : "unknown";
      if (st === "unknown" && evalB({ k: "binary", op: "!=", l: r, r: { k: "lit", v: 0, litKind: "int" } }, s) === true) st = "proved";
      report(op === "/" ? "division" : "remainder", `divisor ${st === "proved" ? "is provably non-zero" : st === "failed" ? "is provably zero" : "may be zero"}`, sp, st);
      const least = INT_RANGES[baseType(ty)]?.lo;
      if (op === "/" && least !== undefined && least < 0 && !(evalIv(l, s).lo > least || d.lo > -1 || d.hi < -1) && -least > INT_RANGES[baseType(ty)].hi) may("`/` may overflow", sp, s);
    } else if (op === "<<" || op === ">>") {
      const n = evalIv(r, s);
      const st: Obligation["status"] = n.lo >= 0 && n.hi < 64 ? "proved" : n.hi < 0 || n.lo >= 64 ? "failed" : "unknown";
      report("shift", `shift amount ${st === "proved" ? "is in [0,64)" : "may be out of [0,64)"}`, sp, st);
      // `<<` multiplies by 2^n: its result must fit the declared type like `*` does.
      if (op === "<<") {
        const b = baseType(ty);
        const range = INT_RANGES[b] ?? (b === "int" ? INT_RANGES.i64 : null);
        if (range) {
          const v = evalIv({ k: "binary", op, l, r, _ty: ty }, s);
          const os: Obligation["status"] = v.lo >= range.lo && v.hi <= range.hi ? "proved" : v.lo > range.hi || v.hi < range.lo ? "failed" : "unknown";
          report("overflow", `\`<<\` result ${os === "proved" ? "fits in " : os === "failed" ? "overflows " : "may overflow "}${b}`, sp, os);
        }
      }
    } else if (op === "+" || op === "-" || op === "*") {
      const b = baseType(ty);
      const range = INT_RANGES[b] ?? (b === "int" ? INT_RANGES.i64 : null);
      if (!range) return;
      const v = evalIv({ k: "binary", op, l, r, _ty: ty }, s);
      const st: Obligation["status"] = v.lo >= range.lo && v.hi <= range.hi ? "proved" : v.lo > range.hi || v.hi < range.lo ? "failed" : "unknown";
      report("overflow", `\`${op}\` result ${st === "proved" ? "fits in " : st === "failed" ? "overflows " : "may overflow "}${b}`, sp, st);
    }
  };

  const indexObligation = (e: any, s: State) => {
    if (!emit) return;
    if (baseType(String(e.obj?._ty ?? "").replace(/^(&mut\s+|&)+/, "")) === "Map") { may("the map may not have this key", e.sp, s); return; }
    const idx = evalIv(e.idx, s);
    if (e.idx?.k === "range") { may("the range may be out of bounds", e.sp, s); return; }
    const key = exprLenKey(e.obj);
    const len = (key !== null ? s.lens.get(key) : freshLen(e.obj, s)) ?? { lo: 0, hi: Infinity };
    let st: Obligation["status"] = idx.lo >= 0 && idx.hi < len.lo ? "proved" : idx.hi < 0 || idx.lo >= len.hi ? "failed" : "unknown";
    if (st === "unknown" && idx.lo >= 0 && !hasEffects(e.idx) && key !== null) {
      const bound = canon({ k: "call", f: { k: "name", name: "len" }, args: [e.obj] });
      if (evalB({ k: "binary", op: "<", l: e.idx, r: bound }, s) === true) st = "proved";
      else {
        // one transitive step: i < n, n == len(v)
        const ik = exprSig(canon(e.idx)), lk = exprSig(bound);
        for (const f of s.rels) {
          const mid = f.rel.lk === ik && f.rel.op === "<" ? f.rel.rk : f.rel.rk === ik && f.rel.op === ">" ? f.rel.lk : null;
          if (mid && s.rels.some((g) => (g.rel.lk === mid && g.rel.rk === lk && (g.rel.op === "==" || g.rel.op === "<=" || g.rel.op === "<")) ||
            (g.rel.rk === mid && g.rel.lk === lk && (g.rel.op === "==" || g.rel.op === ">=" || g.rel.op === ">")))) { st = "proved"; break; }
        }
      }
    }
    report("index", `index ${st === "proved" ? "is provably in bounds" : st === "failed" ? "is provably out of bounds" : "may be out of bounds"}`, e.sp, st);
  };

  /** The caller owes the callee's `requires`. */
  const callObligations = (e: any, s: State) => {
    const callee = e._sig?.node;
    if (!emit || !callee?.contracts) return;
    const map = new Map<string, any>();
    const ps: any[] = e._sig.params ?? [];
    const args: any[] = e.k === "method" ? [e.obj, ...(e.args ?? [])] : e.args ?? [];
    ps.forEach((p, i) => { if (args[i]) map.set(p.selfKind ? "self" : p.name, args[i]); });
    for (const req of callee.contracts.requires ?? []) {
      const names = collectNames(req).filter((n) => ps.some((p) => (p.selfKind ? "self" : p.name) === n));
      const ok = names.every((n) => map.has(n) && !hasEffects(map.get(n)) && !stale(map.get(n), args.slice(args.indexOf(map.get(n)) + 1)));
      const t = ok ? evalB(substNames(req, map), s) : null;
      // A definite violation still traps at run time in debug builds, so it is
      // reported here rather than rejected outright.
      report("requires", `precondition of \`${callee.name}\` ${t === true ? "provably holds at this call" : t === false ? "is violated by this call" : "is not shown to hold at this call"}`, e.sp, t === true ? "proved" : "unknown");
    }
  };

  /** A call that can lead back to this function: the measure of the called one has to be smaller than the measure here was. */
  const recursionObligation = (e: any, f: any, s: State) => {
    const mine = measureOf(node), next = measureOf(f), ps: any[] = f.params ?? [], args: any[] = e.k === "method" ? [e.obj, ...e.args] : e.args ?? [];
    let ok = false;
    if (mine && next && !inClosure && !hasEffects(mine) && !hasEffects(next)) {
      const map = new Map<string, any>();
      ps.forEach((p, i) => { if (args[i]) map.set(p.selfKind ? "self" : p.name, args[i]); });
      ok = collectNames(mine).every((n) => !s.mutated.has(n) && !unstable.has(n)) && collectNames(next).every((n) => map.has(n) && !hasEffects(map.get(n)))
        && evalB({ k: "binary", op: "<", l: substNames(next, map), r: mine, _ty: "bool" }, s) === true && nonNegative(mine, s);
    }
    report("termination", ok ? "recursive call provably decreases the measure" : `recursive call termination not established (needs a \`decreases\` measure that stays >= 0 and gets smaller at every call${f === node ? "" : `, here from \`${node.name}\` to \`${f.name}\``})`, e.sp, ok ? "proved" : "unknown");
  };
  /** What gets smaller: `decreases`, or else the first argument if it is an integer. */
  const measureOf = (f: any): any => {
    const p = (f.params ?? []).find((q: any) => !q.selfKind && q.name !== "_");
    return f.contracts?.decreases ?? (p?.ty?.k === "tname" && family(p.ty.name) === "int" ? { k: "name", name: p.name, _ty: p.ty.name } : null);
  };
  const nonNegative = (e: any, s: State): boolean => {
    if (evalIv(e, s).lo >= 0) return true;
    const c = canon(e);
    if (c.k === "binary" && c.op === "-") return evalB({ k: "binary", op: ">=", l: c.l, r: c.r }, s) === true;
    return false;
  };

  // ---- expressions ----
  const bindUnknown = (s: State, names: string[]) => { for (const n of names) kill(s, n); };
  /** Facts about `names` are of no use after `f`. */
  const withScope = (s: State, names: string[], f: () => void) => {
    f();
    for (const n of names) { kill(s, n); s.env.delete(n); }
  };

  const walkAll = (xs: any[] | undefined, s: State) => { for (const x of xs ?? []) walk(x, s); };

  const walk = (e: any, s: State): void => {
    if (!e || typeof e !== "object") return;
    walkExpr(e, s);
    if (e._fit && emit && !s.dead && e._ty !== "unknown") {
      const range = INT_RANGES[e._fit];
      if (!range) { if (!/unknown/.test(e._ty)) report("narrowing", `elements of ${e._ty} may not fit in ${e._fit}`, e.sp, "unknown"); return; }
      const v = evalIv({ ...e, _fit: undefined }, s);
      const st: Obligation["status"] = v.lo >= range.lo && v.hi <= range.hi ? "proved" : v.lo > range.hi || v.hi < range.lo ? "failed" : "unknown";
      report("narrowing", `${e._ty} value ${st === "proved" ? "fits in" : st === "failed" ? "does not fit in" : "may not fit in"} ${e._fit}`, e.sp, st);
    }
  };
  const walkExpr = (e: any, s: State): void => {
    switch (e.k) {
      case "lit": return;
      case "name": case "path":
        if (!(stops || again) || !emit || s.dead) return;
        if (e._fn) { stops?.calls(e._fn); if (again?.(e._fn)) endless(`\`${e._fn.name}\` is used as a value here, and what runs it can lead back to it`, e.sp, s); }
        // the value of a constant is worked out where it is used
        if (e._const && !constants.has(e._const)) { constants.add(e._const); walk(e._const.value, clone(s)); constants.delete(e._const); }
        return;
      case "unary": {
        walk(e.expr, s);
        const r = e.op === "-" && e.expr?.k !== "lit" ? INT_RANGES[baseType(String(e._ty ?? ""))] : null;
        if (r && -evalIv(e.expr, s).lo > r.hi) may("`-` may overflow", e.sp, s);
        return;
      }
      case "cast": {
        walk(e.expr, s);
        const v = evalIv(e.expr, s);
        if (e._to === "char" && e._from === "int" && !((v.lo >= 0 && v.hi < 0xd800) || (v.lo > 0xdfff && v.hi <= 0x10ffff))) may("not every number is a `char`", e.sp, s);
        return;
      }
      case "arrayrepeat": walk(e.elem, s); walk(e.count, s); if (!(evalIv(e.count, s).lo >= 0)) may("the length may be negative", e.sp, s); return;
      case "range": {
        walk(e.lo, s); walk(e.hi, s);
        const lo = e.lo ? evalIv(e.lo, s).lo : 0, hi = e.hi ? evalIv(e.hi, s).hi : Infinity;
        if (!(hi - lo < 1e7)) may("the range may be too large for a `Vec`", e.sp, s);
        return;
      }
      case "prove": walk(e.expr, s); if (evalB(e.expr, s) !== true) may("`prove!` is not shown to hold", e.sp, s); return;
      case "binary": {
        walk(e.l, s);
        if (e.op === "&&" || e.op === "||") {
          const r = clone(s);
          refine(r, e.l, e.op === "&&");
          walk(e.r, r);
          assignState(s, join([s, r]) ?? s);
          return;
        }
        walk(e.r, s);
        operator(e.op, e.l, e.r, e._ty ?? "unknown", e.sp, s);
        return;
      }
      case "index": walk(e.obj, s); if (e.idx?.k === "range") { walk(e.idx.lo, s); walk(e.idx.hi, s); } else walk(e.idx, s); indexObligation(e, s); return;
      case "assign": walkAssign(e, s); return;
      case "call": case "method": walkCall(e, s); return;
      case "ref": walk(e.expr, s); if (e.mut) killPlace(s, e.expr); return;
      case "try": {
        walk(e.expr, s);
        if (emit && !inClosure && !s.dead) returns.push({ expr: null, st: clone(s) });
        return;
      }
      case "block": walkBlock(e, s); return;
      case "if": {
        walk(e.cond, s);
        const t = clone(s), f = clone(s);
        refine(t, e.cond, true); refine(f, e.cond, false);
        walk(e.then, t);
        if (e.els) walk(e.els, f);
        merge(s, [t, f]);
        return;
      }
      case "match": {
        walk(e.scrut, s);
        const outs: State[] = [];
        // a guard may run and say no: the arms after it see what it changed
        for (const arm of e.arms ?? []) for (const t of allWritten(arm.guard)) killPlace(s, t);
        for (const arm of e.arms ?? []) {
          const a = clone(s);
          const names = (arm.pats ?? []).flatMap(boundIds);
          withScope(a, names, () => {
            bindUnknown(a, names);
            const lit = arm.pats?.length === 1 && arm.pats[0].k === "plit" && typeof arm.pats[0].v === "number" ? arm.pats[0].v : null;
            if (lit !== null && e.scrut?.k === "name" && isInt(e.scrut) && !unstable.has(varId(e.scrut))) setVar(a, varId(e.scrut), { lo: lit, hi: lit });
            if (arm.guard) { walk(arm.guard, a); refine(a, arm.guard, true); }
            walk(arm.body, a);
          });
          outs.push(a);
        }
        if (outs.length) merge(s, outs);
        return;
      }
      case "while": case "loop": case "for": walkLoop(e, s); return;
      case "closure": case "asyncblock": {
        const c = clone(s);
        // The body runs later: anything that ever changes is unknown by then.
        for (const n of mutatedAnywhere) kill(c, n);
        bindUnknown(c, (e.params ?? []).map(varId).filter(Boolean));
        const saved = loops.splice(0);
        inClosure++;
        walk(e.body, c);
        inClosure--;
        loops.push(...saved);
        return;
      }
      case "structlit": {
        for (const f of e.fields ?? []) walk(f.value, s);
        const sdef = checker.structs.get(e.path?.[e.path.length - 1]);
        if (sdef?.ghost.length && emit) {
          const fenv: Env = new Map();
          e.fields.forEach((f: any, i: number) => fenv.set(f.name, stale(f.value, e.fields.slice(i + 1).map((g: any) => g.value)) ? wide() : evalIv(f.value, s)));
          for (const g of sdef.ghost) {
            const t = checker.evalBoolInterval(g.expr, fenv, new Map(), NO_EXCL);
            report("ghost-invariant", `invariant \`${g.name}\` of \`${e.path[e.path.length - 1]}\` ${t === true ? "holds" : t === false ? "is violated" : "cannot be shown to hold"}`, e.sp, status(t));
          }
        }
        return;
      }
      case "macro": {
        const checked = e.name === "assert" ? 1 : e.name === "assert_eq" || e.name === "assert_ne" ? 2 : 0;
        walkAll(checked ? e.args.slice(0, checked) : e.args, s);
        if (/^(panic|todo|unreachable|unimplemented)$/.test(e.name)) { may(`\`${e.name}!\` may be reached`, e.sp, s); s.dead = true; }
        if (e.name.startsWith("debug_assert")) may(`\`${e.name}!\` may fail`, e.sp, s);
        if (!checked) return;
        // the message is only built when the check fails
        const [l, r] = e.args, cond = checked === 1 ? l : { k: "binary", op: e.name === "assert_eq" ? "==" : "!=", l, r, _ty: "bool" }, failed = clone(s);
        if (evalB(cond, s) !== true) may(`\`${e.name}!\` is not shown to hold`, e.sp, s);
        refine(failed, cond, false);
        walkAll(e.args.slice(checked), failed);
        refine(s, cond, true);
        return;
      }
      case "return": {
        walk(e.value, s);
        if (emit && !inClosure && !s.dead) returns.push({ expr: e.value ?? null, st: clone(s) });
        s.dead = true;
        return;
      }
      case "break": walk(e.value, s); if (!s.dead) loops[loops.length - 1]?.breaks.push(clone(s)); s.dead = true; return;
      case "continue": if (!s.dead) loops[loops.length - 1]?.continues.push(clone(s)); s.dead = true; return;
      default: eachChild(e, (x) => { if (Array.isArray(x)) walkAll(x, s); else if (x.k) walk(x, s); });
    }
  };

  const merge = (s: State, outs: State[]) => {
    const j = join(outs);
    if (j) assignState(s, j);
    else { assignState(s, outs[0]); s.dead = true; }
  };

  const walkAssign = (e: any, s: State) => {
    const t = e.target, parts = t.k === "field" ? [t.obj] : t.k === "index" ? [t.obj, t.idx] : [];
    walk(e.value, s);
    walkAll(parts, s);
    if (t.k === "index") indexObligation(t, s);
    const op = ASSIGN_OPS[e.op], done = stale(e.value, parts) ? { k: "changed", _ty: e.value._ty } : e.value;
    if (op) operator(op, t, done, t._ty ?? "unknown", e.sp, s);
    const place = placeOf(t);
    if (!place) return;
    const direct = t.k === "name" || (t.k === "unary" && t.op === "*" && t.expr?.k === "name");
    if (!direct) { kill(s, place.path, place.inner); return; }
    const value = op ? { k: "binary", op, l: t, r: e.value, _ty: t._ty } : e.value;
    const iv = evalIv(value, s);
    const len = op ? null : freshLen(e.value, s);
    kill(s, place.root);
    setVar(s, place.root, iv);
    if (len && !unstable.has(place.root)) s.lens.set(place.root, len);
    // `x = e` where e does not mention x: remember the equality.
    if (!op && !hasEffects(e.value) && !collectNames(e.value).includes(place.root)) addFact(s, nameNode(place.root, t._ty), "==", e.value);
  };

  const walkCall = (e: any, s: State) => {
    if (e.k === "method") walk(e.obj, s);
    else if (e.f && e.f.k !== "name" && e.f.k !== "path") walk(e.f, s);
    for (const a of e.args ?? []) {
      if (a?.k === "ref" && a.mut) walk(a.expr, s); else walk(a, s);
    }
    callObligations(e, s);
    callStops(e, s);
    const divides = e.k === "method" && isInt(e.obj) ? DIVIDES[builtinOf(e) ?? ""] : undefined;
    if (divides) operator(divides, e.obj, e.args[0], "i64", e.sp, s);
    for (const a of e.args ?? []) if (a?.k === "ref" && a.mut) killPlace(s, a.expr);
    if (e.k === "call") for (const a of mutatedArgs(e)) killPlace(s, a);
    if (e.k === "method") {
      for (const a of mutatedArgs(e)) killPlace(s, a);
      if (mutatesReceiver(e)) {
        const p = placeOf(e.obj);
        const key = p && !p.inner ? p.path : null;
        const len = key && !e._sig && !stale(e.obj, e.args ?? []) && baseType(String(e.obj._ty ?? "").replace(/^&mut\s+|^&/, "")) === "Vec" ? s.lens.get(key) : undefined;
        killPlace(s, e.obj);
        if (key && len && !unstable.has(rootOf(key))) {
          if (e.name === "push") s.lens.set(key, { lo: len.lo + 1, hi: len.hi + 1 });
          else if (e.name === "pop") s.lens.set(key, { lo: Math.max(0, len.lo - 1), hi: Math.max(0, len.hi - 1) });
        }
        if (key && e.name === "clear" && !e._sig && !unstable.has(rootOf(key))) s.lens.set(key, { lo: 0, hi: 0 });
      }
    }
    if (e.k === "call" && ["panic", "exit"].includes(builtinOf(e)!)) s.dead = true;
  };

  const walkBlock = (b: any, s: State, onTail?: (tail: any, s: State) => void) => {
    const declared = (b.stmts ?? []).filter((st: any) => st?.k === "let").flatMap((st: any) => boundIds(st.pat));
    withScope(s, declared, () => {
      for (const st of b.stmts ?? []) {
        if (!st) continue;
        if (st.k === "exprstmt") { walk(st.expr, s); continue; }
        if (st.k !== "let") { walk(st, s); continue; }
        walk(st.init, s);
        const iv = st.init ? evalIv(st.init, s) : wide();
        const len = freshLen(st.init, s);
        const names = boundIds(st.pat), id = names[0];
        bindUnknown(s, names);
        if ((st.pat.k === "pname" || st.pat.k === "pname_or_variant") && id) {
          setVar(s, id, iv);
          if (len && !unstable.has(id)) s.lens.set(id, len);
          if (st.init && !hasEffects(st.init) && !collectNames(st.init).includes(id)) addFact(s, nameNode(id, st._ty), "==", st.init);
        }
      }
      if (b.tail) { if (onTail) onTail(b.tail, s); else walk(b.tail, s); }
      else if (onTail && !s.dead) returns.push({ expr: null, st: clone(s) });
    });
  };

  // ---- loops ----
  const walkLoop = (e: any, s: State) => {
    if (e.k === "for") { if (e.iter?.k === "range") { walk(e.iter.lo, s); walk(e.iter.hi, s); } else walk(e.iter, s); }
    const patNames = e.k === "for" ? boundIds(e.pat) : [];
    withScope(s, patNames, () => loopBody(e, s, patNames));
  };

  const loopBody = (e: any, s: State, patNames: string[]) => {
    const changed = allWritten([e.cond, e.body]);
    // Range bounds are evaluated once, before the first iteration.
    let patIv = wide();
    let bound: { op: string; hi: any } | null = null;
    if (e.k === "for" && e.iter?.k === "range") {
      const lo = !e.iter.lo ? { lo: 0, hi: 0 } : stale(e.iter.lo, [e.iter.hi]) ? wide() : evalIv(e.iter.lo, s);
      const hi = e.iter.hi ? evalIv(e.iter.hi, s) : wide();
      patIv = { lo: lo.lo, hi: e.iter.incl ? hi.hi : hi.hi - 1 };
      if (e.iter.hi) bound = { op: e.iter.incl ? "<=" : "<", hi: e.iter.hi };
    }

    // Loop head: lengths/relations over changed paths are dropped, intervals are widened to a fixpoint.
    const head = clone(s);
    const tracked = new Set<string>();
    for (const c of changed) {
      const p = placeOf(c);
      if (!p) continue;
      const iv = head.env.get(p.root);
      kill(head, p.path, p.inner);
      if (iv && p.path === p.root && !p.inner && !unstable.has(p.root)) { head.env.set(p.root, iv); tracked.add(p.root); }
    }

    const step = (from: State): { end: State | null; ctx: LoopCtx; entry: State } => {
      const it = clone(from);
      if (e.k === "while") { walk(e.cond, it); refine(it, e.cond, true); }
      if (e.k === "for") {
        // `v` may change in the body, so only a bound that the body leaves alone is a fact.
        const stable = bound && !changed.some((c) => { const p = placeOf(c); return p && collectNames(bound!.hi).includes(p.root); });
        bindUnknown(it, patNames);
        if (e.pat.k === "pname" || e.pat.k === "pname_or_variant") {
          if (patNames.length) setVar(it, patNames[0], patIv);
          if (bound && stable && patNames.length) addFact(it, nameNode(patNames[0], "i64"), bound.op, bound.hi);
        }
      }
      const entry = clone(it);
      const ctx: LoopCtx = { breaks: [], continues: [] };
      loops.push(ctx);
      walk(e.body, it);
      loops.pop();
      return { end: join([it, ...ctx.continues]), ctx, entry };
    };

    const quiet = <T>(f: () => T): T => { const was = emit; emit = false; try { return f(); } finally { emit = was; } };
    // An enclosing loop re-runs this one on every round. From the third level down skip the
    // search and assume nothing about changed variables, or the cost is exponential in depth.
    const deep = !emit && loops.length >= 2;
    if (deep) for (const n of tracked) head.env.set(n, wide());
    let last: ReturnType<typeof step> | null = null; // result of a pass that started from the final head
    quiet(() => {
      for (let round = 0; ; round++) {
        last = step(head);
        if (deep) break;
        const { end } = last;
        let grew = false;
        for (const n of tracked) {
          const cur = head.env.get(n)!, next = end ? end.env.get(n) ?? wide() : cur;
          const iv = { lo: next.lo < cur.lo ? -Infinity : cur.lo, hi: next.hi > cur.hi ? Infinity : cur.hi };
          if (round >= 3 && (iv.lo !== cur.lo || iv.hi !== cur.hi)) { head.env.set(n, wide()); grew = true; continue; }
          if (iv.lo !== cur.lo || iv.hi !== cur.hi) { head.env.set(n, iv); grew = true; }
        }
        if (!grew) break;
        if (round > 6) { for (const n of tracked) head.env.set(n, wide()); last = step(head); break; }
      }
      for (const st of [last!.end, ...last!.ctx.breaks]) if (st) for (const n of st.mutated) head.mutated.add(n);
    });

    // Invariant: true on entry, and preserved by an arbitrary iteration that starts with it.
    if (e.invariant) {
      const init = evalB(e.invariant, s);
      report("loop-invariant", init === true ? "invariant provably holds initially" : init === false ? "invariant is false initially" : "invariant cannot be shown to hold initially", e.invariant.sp ?? e.sp, status(init));
      const assumed = clone(head);
      refine(assumed, e.invariant, true);
      const end = quiet(() => step(assumed).end);
      const kept = end ? evalB(e.invariant, end) : true;
      report("loop-invariant", kept === true ? "invariant preserved by one body step (induction step)" : kept === false ? "invariant may be broken by the loop body" : "invariant cannot be shown to be preserved by the loop body", e.invariant.sp ?? e.sp, status(kept));
      if (init === true && kept === true) refine(head, e.invariant, true);
    }

    // Nothing is reported while quiet, so the last pass can stand in for the final one.
    const { ctx, entry } = !emit && !e.invariant ? last! : step(head);
    for (const st of [entry, ...ctx.breaks]) for (const n of head.mutated) st.mutated.add(n);

    if (e.k === "for") {
      const open = e.iter?.k === "range" && !e.iter.hi;
      report("termination", open ? "`for` over an open range may not terminate" : "bounded `for` loop terminates", e.sp, open ? "unknown" : "proved");
    } else if (again) {
      const ok = e.decreases ? loopDecreases(e, entry) : false;
      report("termination", ok ? "loop provably decreases its variant" : "loop termination not established (needs a `decreases` measure that stays >= 0 and gets smaller on every iteration)", e.sp, ok ? "proved" : "unknown");
    }
    if (e.decreases) walk(e.decreases, clone(entry));

    const exits = [...ctx.breaks];
    if (e.k !== "loop") {
      const done = clone(head);
      if (e.k === "while") { quiet(() => walk(e.cond, done)); refine(done, e.cond, false); }
      exits.push(done);
    }
    const out = join(exits);
    if (out) assignState(s, out); else { assignState(s, head); s.dead = true; }
  };

  /** The measure is linear, bounded below by 0, and every pass moves it down by a fixed amount. */
  const loopDecreases = (e: any, entry: State): boolean => {
    if (hasEffects(e.decreases) || !nonNegative(e.decreases, entry)) return false;
    const form = checker.linForm(canon(e.decreases));
    if (!form) return false;
    const names = new Set(collectNames(e.decreases));
    let skips = false;
    visit(e.body, (x) => { if (x.k === "continue") skips = true; });
    if (skips) return false;
    // Only top-level statements are guaranteed to run on every pass.
    const top = new Set<any>();
    let delta = 0;
    for (const st of e.body.stmts ?? []) {
      const a = st?.k === "exprstmt" ? st.expr : st;
      if (a?.k !== "assign" || a.target.k !== "name" || !names.has(varId(a.target))) continue;
      let op = ASSIGN_OPS[a.op], by = a.value;
      if (a.op === "=" && a.value.k === "binary" && a.value.l.k === "name" && varId(a.value.l) === varId(a.target)) { op = a.value.op; by = a.value.r; }
      const c = op === "+" || op === "-" ? checker.constEval(by) : null;
      const coef = form.terms.get("v:" + varId(a.target));
      if (c === null || !Number.isInteger(c) || coef === undefined) return false;
      delta += coef * (op === "+" ? c : -c);
      top.add(a);
    }
    let other = false;
    visit(e.body, (x) => { if (!top.has(x)) for (const t of written(x)) if (names.has(placeOf(t)?.root ?? "")) other = true; });
    return !other && delta < 0;
  };

  // ---- function ----
  const start: State = { env: new Map(), lens: new Map(), rels: [], mutated: new Set(), dead: false };
  for (const id of paramIds) { start.env.set(id, wide()); start.env.set(`old:${id}`, wide()); }
  for (const n of unstable) if (paramIds.has(n)) start.mutated.add(n);
  /**
   * A contract about the arguments as they were passed in: `old:x` is the first value of a parameter
   * that `changed` since. Through a reference the caller sees the change, so there `x` is its value now.
   */
  const asPassed = (e: any, changed: Set<string>, view = ""): any => {
    if (!e || typeof e !== "object") return e;
    if (Array.isArray(e)) return e.map((x) => asPassed(x, changed, view));
    if (e._whole) return asPassed(e.obj, changed, e.name);
    if (e.k === "name") {
      const id = varId(e);
      return changed.has(id) && (view === "old" || (!view && byValue.has(id))) ? { ...nameNode(`old:${id}`, e._ty), sp: e.sp } : e;
    }
    const o: any = {};
    for (const key of Object.keys(e)) o[key] = key === "sp" || key.charCodeAt(0) === 95 ? e[key] : asPassed(e[key], changed, view);
    return o;
  };
  for (const r of node.contracts?.requires ?? []) {
    refine(start, asPassed(r, new Set()), true);
    refine(start, asPassed(r, paramIds, "old"), true);
  }

  // Return points in tail position keep the branch facts that lead to them.
  const tail = (e: any, s: State): void => {
    if (s.dead) return;
    if (e.k === "block") { walkBlock(e, s, tail); return; }
    if (e.k === "if") {
      walk(e.cond, s);
      const t = clone(s), f = clone(s);
      refine(t, e.cond, true); refine(f, e.cond, false);
      tail(e.then, t);
      if (e.els) tail(e.els, f); else returns.push({ expr: null, st: f });
      return;
    }
    walk(e, s);
    if (!s.dead) returns.push({ expr: e, st: clone(s) });
  };
  tail(node.body.k === "block" ? node.body : { k: "block", stmts: [], tail: node.body }, clone(start));

  for (const ens of node.contracts?.ensures ?? []) {
    let worst: Obligation["status"] = "proved";
    for (const pt of returns) {
      const s = clone(pt.st), claim = asPassed(ens, s.mutated);
      s.env.set("result", pt.expr ? evalIv(pt.expr, s) : wide());
      const st = status(evalB(pt.expr && !hasEffects(pt.expr) ? substituteResult(claim, pt.expr) : claim, s));
      if (st === "failed") worst = "failed";
      else if (st === "unknown" && worst !== "failed") worst = "unknown";
    }
    add("ensures", `postcondition ${worst === "proved" ? "provably holds on return" : worst === "failed" ? "is violated on some return path" : "cannot be shown to hold on all return paths"}`, ens.sp, worst);
  }
}
