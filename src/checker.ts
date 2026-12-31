// Hattele checker + verifier.
// - Structural type checker with inference (annotations optional, Rust-like expected-type propagation).
// - Mathematical verifier: interval analysis discharges (or refutes) contract and operator
//   obligations — overflow, division-by-zero, shift range, indexing bounds, `requires`/`ensures`,
//   ghost-field invariants, and termination measures for #[total] code. Every dangerous
//   operator creates a proof obligation; obligations are decided by interval
//   arithmetic in microseconds instead of proof search.

import { createHash } from "node:crypto";
import { verifyFlow } from "./flow.ts";
import { checkMutRefs } from "./lower.ts";
import { lineText, placeOf } from "./parser.ts";
import { foundType, I64_MAX, I64_MIN, INT_RANGES, TypeEngine, type Interval } from "./types.ts";

export { I64_MAX, I64_MIN, INT_RANGES, type Interval };

/** `file`: where it is, when that is not the first file of the program. */
export interface Diag { level: "error" | "warning"; msg: string; line: number; col: number; file?: string; pos: number; code?: string }
// Bump when verification logic changes: cached obligations are keyed by this
// version so a verifier fix is never masked by stale "proved" entries.
export const VERIFY_CACHE_VERSION = 9;

/** Answers of the verifier for functions that come up again; a `Map` will do. `ms` is what the answer took. */
export interface Proofs { get(key: string): Obligation[] | undefined; set(key: string, answers: Obligation[], ms: number): unknown }
export interface Obligation { kind: string; fn: string; msg: string; line: number; col: number; file?: string; status: "proved" | "failed" | "unknown" }

export const INT_FAMILY = new Set(["i8", "i16", "i32", "i64", "u8", "u16", "u32", "u64", "usize", "isize", "int"]);
export const FLOAT_FAMILY = new Set(["f32", "f64", "float"]);
/** Built-in non-scalar types that never unify with anything but themselves. */
const BUILTIN_TYPES = new Set(["Vec", "Map", "HashSet", "Option", "Result", "closure"]);
export const NUM_FAMILY = new Set([...INT_FAMILY, ...FLOAT_FAMILY]);

export function typeStr(ty: any): string {
  if (!ty) return "unknown";
  switch (ty.k) {
    case "tname": {
      const last = ty.name.includes("::") ? ty.name.split("::").pop() : ty.name;
      if (!ty.args || ty.args.length === 0) return last;
      return `${last}<${ty.args.map(typeStr).join(", ")}>`;
    }
    case "tref": return (ty.mut ? "&mut " : "&") + typeStr(ty.inner);
    case "ttuple": return `(${ty.elems.map(typeStr).join(", ")})`;
    case "tarray": return `[${typeStr(ty.inner)}]`;
    case "tslice": return `[${typeStr(ty.inner)}]`;
    case "tdyn": return typeStr(ty.inner);
    default: return "unknown";
  }
}
/** `make(key)`, computed once per key. */
function memo<V>(make: (key: string) => V): (key: string) => V {
  const known = new Map<string, V>();
  return (key) => {
    let v = known.get(key);
    if (v === undefined) {
      if (known.size > 5000) known.clear(); // a daemon runs for days
      known.set(key, (v = make(key)));
    }
    return v;
  };
}
export const baseType = memo((t: string): string => {
  let s = t.trim();
  while (s.startsWith("&mut ") || s.startsWith("&")) s = s.replace(/^&mut\s|^&/, "").trim();
  const lt = s.indexOf("<");
  const base = (lt >= 0 ? s.slice(0, lt) : s).trim();
  return base.includes("::") ? base.split("::").pop()! : base;
});
export function typeArgsOf(t: string): string[] {
  const s = t.trim().replace(/^&mut\s|^&/, "").trim();
  const lt = s.indexOf("<");
  if (lt < 0 || !s.endsWith(">")) return [];
  const inner = s.slice(lt + 1, -1);
  const out: string[] = [];
  let depth = 0, cur = "";
  for (const ch of inner) {
    if (ch === "<" || ch === "(" || ch === "[") depth++;
    if (ch === ">" || ch === ")" || ch === "]") depth--;
    if (ch === "," && depth === 0) { out.push(cur.trim()); cur = ""; }
    else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
export function isUnknown(t: string): boolean {
  return !t || t === "unknown" || /^[A-Z]$/.test(t) || /^[A-Z][A-Za-z0-9]*$/.test(t) && !KNOWN_TYPES.has(t);
}
const KNOWN_TYPES = new Set(["Vec", "Option", "Result", "String", "Box", "String", "bool", "str", "char", "range", "Vec2", "Arena", "Pool", "HashSet", "Tcp", "TcpListener", "Udp", "Pg", "My", "Chan", "Thread", "Signal", "View", "Effect", "Event", "Query"]);
type Family = "int" | "float" | "bool" | "str" | "char" | "unit" | "other" | "unknown";
export const family = memo((t: string): Family => {
  const b = baseType(t);
  if (isUnknown(t) || t === "unknown") return "unknown";
  if (INT_FAMILY.has(b)) return "int";
  if (FLOAT_FAMILY.has(b)) return "float";
  if (b === "bool") return "bool";
  if (b === "str" || b === "String" || b === "string") return "str";
  if (b === "char") return "char";
  if (t === "()") return "unit";
  return "other";
});
const familyBehindRef = memo((t: string) => family(t.replace(/^&mut\s+|^&/, "")));
/** The family of the type written on `e`, a reference counts as what it points to. */
export const plainFamily = (e: any): Family => familyBehindRef(String(e?._ty ?? "unknown"));
export function substType(t: string, map: Map<string, string>): string {
  if (!map.size || !t) return t;
  let out = t;
  for (const [k, v] of map) out = out.replace(new RegExp(`\\b${k}\\b`, "g"), v);
  return out;
}

interface Sig { name: string; params: any[]; ret: string; generics: string[]; node: any; owner?: string; async?: boolean }
/** `own`: a `let` or a parameter made it, and not a pattern that takes a value apart. */
interface VarInfo { ty: string; mut: boolean; own?: boolean; moved?: boolean; used?: boolean; sp?: any; tainted?: boolean; secret?: boolean }

/** The type engine decides these. The older pass below stays for moves, borrows, effects, taint and integer ranges. */
const TYPE_CODES = new Set(["type-mismatch", "return-type", "operand-type", "cond-type", "branch-type", "arity", "unknown-name", "unknown-field", "unknown-function", "unknown-method", "unknown-struct", "unknown-variant", "missing-field", "non-exhaustive", "empty-match", "unreachable-arm", "contract-type", "ghost-type", "prove-type", "assert-type", "await-non-future", "break-outside", "continue-outside"]);

export class Checker {
  diags: Diag[] = [];
  obligations: Obligation[] = [];
  structs = new Map<string, any>(); // name -> {fields: Map, tupleFields: string[]|null, ghost: [{name,expr}], node}
  private enumGenerics = new Map<string, string[]>();
  enums = new Map<string, Map<string, any>>(); // enum -> variant -> {fields: string[]|null, structFields: Map|null}
  aliases = new Map<string, string>();
  traits = new Map<string, Map<string, Sig>>();
  fns = new Map<string, Sig>();
  methods = new Map<string, Map<string, Sig>>(); // base type name -> method -> sig
  consts = new Map<string, { ty: string; value: any }>();
  ownerOfFn = new Map<any, string>();
  traitImpls = new Map<string, string[]>(); // base type -> trait names implemented
  fnEffects = new Map<any, Set<string>>();

  verifyCache?: Proofs;
  private _registryFp: string | null = null;
  private typed = false;
  /** A type of this pass that leaves something open: a part that it does not know, or a type parameter. */
  private open!: RegExp;
  /** Nothing calls the function that is being checked. */
  private dead = false;
  private _deferVerify = false;
  private _verifyOnly = false;
  constructor(public program: any, opts?: { verifyCache?: Proofs; deferVerify?: boolean }) {
    this.verifyCache = opts?.verifyCache;
    this._deferVerify = !!opts?.deferVerify;
    if (program?.items) program.items = flatten(program.items);
    this.collect();
  }
  verifyAllDeferred() {
    this._verifyOnly = true;
    this.answer((f) => this.verifyFnCached(f.node, f.owner));
    this._verifyOnly = false;
  }
  /** Runs `ask` for every function and keeps what comes out. */
  private answer(ask: (f: Code) => void) {
    const { obligations, diags } = this, code = collectCheckableFns(this.program), proofs: Obligation[][] = [], said: Diag[][] = [];
    for (const f of code) {
      proofs.push((this.obligations = []));
      said.push((this.diags = []));
      ask(f);
    }
    this.obligations = [...obligations, ...oneAnswerEach(code, proofs)];
    this.diags = [...diags, ...oneEach(code, said, (d) => `${d.level} ${d.line}:${d.col} ${d.msg}`, () => false)];
  }
  /** Hash of everything outside a function's own body that its proofs may rely on:
   *  signatures, contracts, type definitions, ghost invariants, constants, and which
   *  module a function is in and what `use` names, since they decide what a name means. */
  registryFingerprint(): string {
    if (this._registryFp !== null) return this._registryFp;
    const parts: string[] = (this.program?.imports ?? []).map((u: any) => exprSig(u));
    const visit = (items: any[]) => {
      for (const item of items ?? []) {
        if (item._ns) parts.push(`in ${item._ns}`);
        // types that are left out come from the bodies, so they have to be in the text
        if (item.k === "fn") parts.push(exprSig({ ...item, body: null }), `${item._vt} ${(item.params ?? []).map((p: any) => p._vt).join()}`);
        else if (item.k === "impl") { parts.push(exprSig({ ...item, items: null })); visit(item.items); }
        else parts.push(exprSig(item));
      }
    };
    visit(this.program?.items);
    this._registryFp = createHash("sha256").update(parts.join("\n")).digest("hex");
    return this._registryFp;
  }
  verifyFnCached(node: any, owner: string) {
    if (this._deferVerify && !this._verifyOnly) return;
    if (!this.verifyCache || !node.body) { this.verifyFn(node, owner); return; }
    const key = createHash("sha256").update(`${VERIFY_CACHE_VERSION} ${this.registryFingerprint()} ${owner}\n${proofText(node)}`).digest("base64");
    // Lines are stored relative to the function so edits above it keep the entry valid, also in another file.
    const hit = this.verifyCache.get(key), line = node.sp?.line ?? 0, file = node.sp?.file;
    if (hit) { for (const o of hit) this.obligations.push(file === undefined ? { ...o, line: o.line + line } : { ...o, line: o.line + line, file }); return; }
    const before = this.obligations.length, t0 = performance.now();
    this.verifyFn(node, owner);
    this.verifyCache.set(key, this.obligations.slice(before).map(({ file: _, ...o }) => ({ ...o, line: o.line - line })), performance.now() - t0);
  }

  error(msg: string, sp: any, code?: string) { this.say("error", msg, sp, code); }
  warn(msg: string, sp: any, code?: string) { this.say("warning", msg, sp, code); }
  private say(level: Diag["level"], msg: string, sp: any, code?: string) {
    if (this.typed && TYPE_CODES.has(code ?? "")) return;
    this.diags.push({ level, msg, ...placeOf(sp), pos: sp?.s ?? 0, code });
  }

  private sigs = new Map<any, Sig>();
  /** The signature of a declared function. */
  sigFor(node: any, owner?: string): Sig {
    let s = this.sigs.get(node);
    if (!s) this.sigs.set(node, (s = { name: node.name, params: node.params ?? [], ret: node.ret ? this.resolveAlias(typeStr(node.ret)) : "unknown", generics: node.generics ?? [], node, owner, async: !!node.async }));
    return s;
  }

  resolveAlias(t: string): string {
    let cur = t, guard = 0;
    while (guard++ < 10) {
      const b = baseType(cur);
      const aliased = this.aliases.get(b);
      if (!aliased) return cur;
      const args = typeArgsOf(cur);
      let next = aliased;
      args.forEach((a, i) => { next = next.replace(new RegExp(`\\bT${i}\\b`, "g"), a); });
      cur = next;
    }
    return cur;
  }

  collect() {
    const prog = this.program;
    for (const a of prog.crateAttrs ?? []) {
      const m = String(a).match(/edition\s*\(\s*"?(d{4})/);
      if (m && parseInt(m[1], 10) > 2026) {
        this.diags.push({ level: "warning", msg: `unknown language edition ${m[1]} (this compiler implements edition 2026)`, line: 1, col: 1, pos: 0, code: "unknown-edition" });
      }
    }
    const params = new Set<string>();
    const collectParams = (items: any[]) => { for (const it of items) { for (const g of it.generics ?? []) params.add(g); collectParams(it.items ?? []); } };
    collectParams(prog.items);
    this.open = new RegExp(`\\b(?:${["unknown", ...params].join("|")})\\b|\\b(?:Option|Result|Vec|Map|HashSet|Chan|Thread)\\b(?!<)`);
    // aliases & consts first (order-independent-ish two passes)
    for (const item of prog.items) {
      if (item.k === "typealias") this.aliases.set(item.name, typeStr(item.aliased));
    }
    const regType = (item: any) => {
      if (item.k === "struct") {
        const fields = new Map<string, string>();
        const ghosts: any[] = [];
        if (item.fields) for (const f of item.fields) {
          if (f.ghost) ghosts.push({ name: f.name, expr: f.ghost });
          else fields.set(f.name, this.resolveAlias(typeStr(f.ty)));
        }
        this.structs.set(item.name, {
          fields,
          tupleFields: item.tupleFields ? item.tupleFields.map((t: any) => this.resolveAlias(typeStr(t))) : null,
          ghost: ghosts, node: item,
        });
      } else if (item.k === "enum") {
        const vars = new Map<string, any>();
        for (const v of item.variants) {
          vars.set(v.name, {
            fields: v.fields ? v.fields.map((t: any) => this.resolveAlias(typeStr(t))) : null,
            structFields: v.structFields ? new Map(v.structFields.map((f: any) => [f.name, this.resolveAlias(typeStr(f.ty))])) : null,
          });
        }
        this.enums.set(item.name, vars);
        this.enumGenerics.set(item.name, item.generics ?? []);
      }
    };
    for (const item of prog.items) regType(item);
    // Built-in Json value type (unless the user defines their own)
    if (!this.enums.has("Json")) {
      this.enums.set("Json", new Map([
        ["Null", { fields: [], structFields: null }],
        ["Bool", { fields: ["bool"], structFields: null }],
        ["Num", { fields: ["f64"], structFields: null }],
        ["Str", { fields: ["str"], structFields: null }],
        ["Arr", { fields: ["Vec<Json>"], structFields: null }],
        ["Obj", { fields: ["Map<str, Json>"], structFields: null }],
      ]));
    }

    const sigOf = (node: any, owner?: string): Sig => this.sigFor(node, owner);

    // consts (including impl consts under Type::NAME)
    const regConst = (c: any, prefix?: string) => {
      const ty = c.ty ? this.resolveAlias(typeStr(c.ty)) : "unknown";
      this.consts.set(prefix ? `${prefix}::${c.name}` : c.name, { ty, value: c.value });
    };
    for (const item of prog.items) if (item.k === "const") regConst(item);

    // pre-register traits (impls may precede the trait declaration)
    for (const item of prog.items) {
      if (item.k === "trait") {
        const ms = new Map<string, Sig>();
        for (const sub of item.items) if (sub.k === "fn") ms.set(sub.name, sigOf(sub));
        this.traits.set(item.name, ms);
      }
    }
    // functions & traits
    for (const item of prog.items) {
      if (item.k === "fn") {
        const sig = sigOf(item);
        this.fns.set(item.name, sig);
        if ((item as any)._ns) this.fns.set(`${(item as any)._ns}::${item.name}`, sig);
        this.ownerOfFn.set(item, "");
      } else if (item.k === "trait") {
        const ms = new Map<string, Sig>();
        for (const sub of item.items) {
          if (sub.k === "fn") ms.set(sub.name, sigOf(sub));
          else if (sub.k === "const") regConst(sub);
        }
        this.traits.set(item.name, ms);
      } else if (item.k === "impl") {
        const ownerTy = typeStr(item.forType);
        const ownerBase = baseType(ownerTy);
        if (!this.methods.has(ownerBase)) this.methods.set(ownerBase, new Map());
        const table = this.methods.get(ownerBase)!;
        for (const sub of item.items) {
          if (sub.k === "fn") {
            const sig = sigOf(sub, ownerBase);
            table.set(sub.name, sig);
            this.ownerOfFn.set(sub, ownerBase);
            // trait impl methods also callable as free fns under owner prefix
            this.fns.set(`${ownerBase}::${sub.name}`, sig);
          } else if (sub.k === "const") regConst(sub, ownerBase);
        }
        if (item.traitName) {
          const tname = baseType(item.traitName);
          if (!this.traitImpls.has(ownerBase)) this.traitImpls.set(ownerBase, []);
          this.traitImpls.get(ownerBase)!.push(tname);
          const trait = this.traits.get(tname);
          if (!trait) this.error(`unknown trait \`${tname}\``, item.sp, "unknown-trait");
          else {
            for (const [mname, msig] of trait) {
              if (msig.node.body) continue; // trait default method
              if (!table.has(mname)) this.error(`impl of trait \`${tname}\` for \`${ownerBase}\` is missing method \`${mname}\``, item.sp, "missing-trait-method");
            }
          }
        }
      }
    }
  }

  findVariant(variant: string): { enumName: string; def: any } | null {
    for (const [ename, vars] of this.enums) {
      const def = vars.get(variant);
      if (def) return { enumName: ename, def };
    }
    // builtins
    if (variant === "Some") return { enumName: "Option", def: { fields: ["unknown"] } };
    if (variant === "None") return { enumName: "Option", def: { fields: [] } };
    if (variant === "Ok") return { enumName: "Result", def: { fields: ["unknown"] } };
    if (variant === "Err") return { enumName: "Result", def: { fields: ["unknown"] } };
    return null;
  }

  paramType(p: any, generics: Set<string>): string {
    if (p.selfKind) return "unknown"; // replaced by owner in fn ctx
    if (!p.ty) return "unknown";
    return this.resolveAlias(typeStr(p.ty));
  }

  check(): Diag[] {
    new TypeEngine(this).run();
    this.typed = true;
    // ghost invariants: field exprs must be bool-typed over fields
    for (const [sname, sdef] of this.structs) {
      for (const g of sdef.ghost) {
        const env = new Map<string, VarInfo>();
        for (const [fn_, ft] of sdef.fields) env.set(fn_, { ty: ft, mut: true });
        const t = this.infer(g.expr, "bool", [env], this.fnCtx(null, "unknown", sname));
        if (family(t) !== "bool" && family(t) !== "unknown") this.warn(`ghost invariant \`${g.name}\` of \`${sname}\` should be bool, got ${t}`, g.expr.sp, "ghost-type");
      }
    }
    // Constants first: their values are used while functions are checked.
    const all = this.program.items.flatMap((item: any) => (item.k === "impl" || item.k === "trait" ? item.items : [item]));
    for (const item of all) if (item.k === "const" && item.value) {
      const t = this.infer(item.value, item.ty ? typeStr(item.ty) : "unknown", [new Map()], this.fnCtx(item, "unknown", ""));
      item.value._ty = t;
      if (item.ty) {
        const want = this.resolveAlias(typeStr(item.ty)), range = INT_RANGES[want], v = this.constEval(item.value);
        this.expectType(want, t, item.value, `constant \`${item.name}\``);
        delete item.value._fit;
        if (range && v !== null && (v < range.lo || v > range.hi) && item.value.k !== "lit") this.error(`constant \`${item.name}\` is ${v}, which does not fit in ${want}`, item.value.sp ?? item.sp, "literal-range");
      }
      // `1 / 0` is wrong even if nothing uses the constant
      if (item.value.k !== "lit") this.verifyFn({ k: "fn", name: item.name, params: [], body: item.value, sp: item.sp }, "");
    }
    this.answer((f) => { this.dead = !!f.dead; this.checkFn(f.node, f.owner); });
    if (!this._deferVerify) this.verifyWholes();
    this.computeEffects();
    this.enforceEffects();
    return this.diags;
  }

  computeEffects() {
    const fns = collectCheckableFns(this.program);
    const direct = new Map<any, Set<string>>();
    const edges = new Map<any, Set<any>>();
    for (const { node } of fns) {
      const effs = new Set<string>();
      const callees = new Set<any>();
      const walk = (x: any): void => {
        if (!x || typeof x !== "object") return;
        if (Array.isArray(x)) { x.forEach(walk); return; }
        if (x.k === "call" || x.k === "method") {
          const nm = x.k === "call"
            ? (x.f?.k === "name" ? x.f.name : x.f?.k === "path" ? x.f.parts[x.f.parts.length - 1] : null)
            : x.name;
          if (nm && EFFECT_BUILTINS[nm] && !x._sig) effs.add(EFFECT_BUILTINS[nm]);
          if (x._sig?.node) callees.add(x._sig.node);
          if (x._dyn) for (const f of this.implementations(x.name)) callees.add(f);
        }
        if (x._fn) callees.add(x._fn); // used as a value: whoever gets it may call it
        for (const k in x) {
          if (k === "sp" || k.charCodeAt(0) === 95) continue;
          const v = x[k];
          if (Array.isArray(v)) v.forEach(walk);
          else if (v && typeof v === "object") walk(v);
        }
      };
      walk(node.body);
      direct.set(node, effs);
      edges.set(node, callees);
      this.fnEffects.set(node, new Set(effs));
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (const { node } of fns) {
        const cur = this.fnEffects.get(node)!;
        for (const cal of edges.get(node) ?? []) {
          for (const e of this.fnEffects.get(cal) ?? []) {
            if (!cur.has(e)) { cur.add(e); changed = true; }
          }
        }
      }
    }
  }

  enforceEffects() {
    this.answer(({ node }) => {
      const declared = parseEffectsAttr(node.attrs ?? []);
      if (!declared || (node.attrs ?? []).some((a: string) => a.startsWith("unconfined"))) return;
      const computed = this.fnEffects.get(node) ?? new Set<string>();
      const missing = [...computed].filter((e) => !declared.includes(e));
      if (missing.length) {
        this.error("missing effect(s) " + missing.join(", ") + " — declare #[effects(" + missing.map((m) => '"' + m + '"').join(", ") + ")] or add #[unconfined]", node.sp, "missing-effect");
      }
    });
  }

  fnCtx(node: any, retTy: string, owner = ""): any {
    return { node, retTy, owner, generics: [...(node?.generics ?? []), ...this.genericsOf(owner)], loopDepth: 0, returns: [] as string[], fnName: node?.name ?? "<const>" };
  }

  checkFn(node: any, owner: string) {
    const ctx = this.fnCtx(node, node.ret ? this.resolveAlias(typeStr(node.ret)) : "unknown", owner);
    const env = new Map<string, VarInfo>();
    for (const p of node.params) {
      if (p.selfKind) env.set("self", { ty: node._self ?? (owner || "unknown"), mut: p.selfKind === "mutref", sp: p.sp });
      else if (p.name !== "_") env.set(p.name, { ty: this.known(this.paramType(p, new Set(node.generics ?? [])), p), mut: !!p.mut, own: true, sp: p.sp, secret: !!p.secret });
    }
    // contracts scope
    const cenv = [new Map(env)];
    if (node.contracts) {
      for (const e of node.contracts.requires ?? []) {
        (cenv[0] as Map<string, VarInfo>).set("result", { ty: "unknown", mut: false });
        const t = this.infer(e, "bool", cenv, ctx);
        if (family(t) === "int" || family(t) === "float" || family(t) === "str") this.error("`requires` clause must be bool", e.sp, "contract-type");
      }
      for (const e of node.contracts.ensures ?? []) {
        (cenv[0] as Map<string, VarInfo>).set("result", { ty: ctx.retTy, mut: false });
        const t = this.infer(e, "bool", cenv, ctx);
        if (family(t) === "int" || family(t) === "float" || family(t) === "str") this.error("`ensures` clause must be bool", e.sp, "contract-type");
      }
      if (node.contracts.invariant) this.infer(node.contracts.invariant, "bool", cenv, ctx);
      if (node.contracts.decreases) this.infer(node.contracts.decreases, "unknown", cenv, ctx);
    }
    const bodyTy = this.infer(node.body, ctx.retTy, [env], ctx);
    node._bodyTy = bodyTy;
    if (node.ret) this.fitValue(node.body, ctx.retTy);
    if (node.ret && family(ctx.retTy) !== "unknown" && family(bodyTy) !== "unknown" && !this.typesCompatible(ctx.retTy, bodyTy)) {
      this.error(`mismatched return types (expected ${ctx.retTy}, found ${bodyTy}) in \`${node.name}\``, node.body.sp, "return-type");
    }
    for (const rt of ctx.returns) {
      if (node.ret && family(rt) !== "unknown" && family(ctx.retTy) !== "unknown" && !this.typesCompatible(ctx.retTy, rt)) {
        this.error(`mismatched return types (expected ${ctx.retTy}, found ${rt})`, node.sp, "return-type");
        break;
      }
    }
    checkMutRefs(node, (t) => this.resolveAlias(t), (msg, sp, code) => this.error(msg, sp, code));
    this.warnUnused(env);
    // verification pass for this function (per-function obligation cache)
    this.verifyFnCached(node, owner);
  }

  /** Is `t` a type this program can say something about? Generic names (`T`) and traits are not. */
  private isConcrete(b: string): boolean {
    return family(b) !== "other" || BUILTIN_TYPES.has(b) || ((this.structs.has(b) || this.enums.has(b)) && !this.traits.has(b));
  }

  /** Structural compatibility. Anything not fully known is accepted; a definite mismatch is not. */
  typesCompatible(expected: string, actual: string): boolean {
    const norm = (t: string) => this.resolveAlias(t.trim().replace(/^(&mut\s+|&)+/, "").trim());
    const x = norm(expected), a = norm(actual);
    if (x === a) return true;
    if (["unknown", "never", ""].includes(x) || ["unknown", "never", ""].includes(a)) return true;
    const isList = (t: string) => t.startsWith("[") || baseType(t) === "Vec";
    const elemOf = (t: string) => (t.startsWith("[") ? t.slice(1, -1).split(";")[0].trim() : typeArgsOf(t)[0] ?? "unknown");
    if (isList(x) && isList(a)) return this.typesCompatible(elemOf(x), elemOf(a));
    if (x.startsWith("(") && a.startsWith("(")) {
      const xs = x === "()" ? [] : this.splitTuple(x), as = a === "()" ? [] : this.splitTuple(a);
      return xs.length === as.length && xs.every((t, i) => this.typesCompatible(t, as[i]));
    }
    const bx = x.startsWith("(") ? "(" : isList(x) ? "Vec" : baseType(x), ba = a.startsWith("(") ? "(" : isList(a) ? "Vec" : baseType(a);
    const fx = family(x), fa = family(a);
    if (fx !== "other" && fx === fa) return true;
    // an integer expression may initialise a float
    if (fx === "float" && fa === "int") return true;
    if (bx === ba) {
      const xs = typeArgsOf(x), as = typeArgsOf(a);
      return xs.every((t, i) => as[i] === undefined || this.typesCompatible(t, as[i]));
    }
    const known = (b: string) => b === "(" || this.isConcrete(b);
    return !(known(bx) && known(ba));
  }

  /** Report a definite mismatch between the declared type of a slot and the value put into it. */
  /** The integer element type an array literal is written into, if that is known. */
  private intElem(expected: string): string | null {
    const t = this.resolveAlias(expected.trim());
    const el = t.startsWith("[") ? t.slice(1, -1).split(";")[0].trim() : baseType(t) === "Vec" ? typeArgsOf(t)[0] ?? "" : "";
    return INT_RANGES[el] ? el : null;
  }
  private expectType(expected: string, actual: string, value: any, what: string, generics: string[] = []) {
    if (generics.some((g) => new RegExp(`\\b${g}\\b`).test(expected))) return;
    if (!this.typesCompatible(expected, actual)) this.error(`mismatched types: ${what} expects ${expected}, found ${actual}`, value.sp, "type-mismatch");
    else this.fitValue(value, expected);
  }
  /**
   * An integer going into a type that cannot hold every value of its own type is range-checked:
   * `_fit` makes the verifier state an obligation and every backend check it, in release too.
   * Without this a `u8` could hold 300 while proofs rely on it being at most 255.
   */
  private fitValue(e: any, expected: string) {
    if (!e || typeof e !== "object") return;
    if (e.k === "block") return this.fitValue(e.tail, expected);
    if (e.k === "if") { this.fitValue(e.then, expected); return this.fitValue(e.els, expected); }
    if (e.k === "match") { for (const arm of e.arms ?? []) this.fitValue(arm.body, expected); return; }
    delete e._fit;
    this.fitContainer(e, expected);
    const bare = (t: string) => baseType(this.resolveAlias(String(t).trim().replace(/^&\s*(?!mut\b)/, "").trim()));
    const to = bare(expected), from = bare(e._ty ?? "unknown");
    const want = INT_RANGES[to], have = INT_RANGES[from === "int" ? "i64" : from];
    if (!want || e.k === "lit" || e._ty === "never" || (want.lo <= I64_MIN && want.hi >= I64_MAX)) return;
    if (have ? have.lo < want.lo || have.hi > want.hi : from === "unknown") e._fit = to;
  }
  /** Containers: an owned one is checked element by element, once; anything else is a mismatch. */
  private fitContainer(e: any, expected: string) {
    const strip = (t: string) => this.resolveAlias(t.trim().replace(/^(&mut\s+|&)+/, "").trim());
    const actual = String(e._ty ?? "unknown");
    const x = strip(expected), a = strip(actual);
    const args = (t: string) => (t.startsWith("[") ? [t.slice(1, -1).split(";")[0].trim()] : t.startsWith("(") ? (t === "()" ? [] : this.splitTuple(t)) : typeArgsOf(t));
    let guess = false; // an element type nobody knows goes into a narrower one: check, but never reject
    // null: nothing narrows; otherwise whether every narrowed integer sits under plain sequences and options
    const narrows = (p: string, q: string, plain: boolean): boolean | null => {
      const P = strip(p), Q = strip(q), want = INT_RANGES[P], have = INT_RANGES[Q === "int" ? "i64" : Q];
      if (want && have) return have.lo < want.lo || have.hi > want.hi ? plain : null;
      if (want && Q === "unknown" && (want.lo > I64_MIN || want.hi < I64_MAX)) { guess = true; return null; }
      const ps = args(P), qs = args(Q);
      const found = ps.map((t, i) => narrows(t, qs[i] ?? "unknown", plain && (P.startsWith("[") || ["Vec", "Option"].includes(baseType(P))))).filter((r) => r !== null);
      return found.length ? found.every(Boolean) : null;
    };
    // Through `&mut` values travel both ways, so the integer types have to agree exactly.
    if (/^&mut\b/.test(expected.trim()) && /^&mut\b/.test(actual.trim()) && (narrows(x, a, true) !== null || narrows(a, x, true) !== null)) {
      this.error(`mismatched types: expected ${expected}, found ${actual}; a \`&mut\` argument must have exactly the parameter's integer type`, e.sp, "integer-width");
      return;
    }
    guess = false;
    if (INT_RANGES[x] || INT_RANGES[a]) return;
    const r = narrows(x, a, true), owned = !expected.trim().startsWith("&") && !actual.trim().startsWith("&");
    if (r === null && !guess) return;
    if (owned && r !== false && (r || /^(\[|Vec<|Option<)/.test(x))) { e._fit = x; return; }
    if (r === null) return;
    this.error(`mismatched types: expected ${expected}, found ${actual}, whose integers may not fit; declare the value with the type ${x}`, e.sp, "integer-width");
  }
  private genericsOf(owner: string | undefined): string[] {
    return this.structs.get(owner ?? "")?.node?.generics ?? this.enumGenerics.get(owner ?? "") ?? [];
  }

  /** The type of the variable that `at` makes: what this pass found, or else what the type engine wrote on `at`. */
  private known(ty: string, at: any): string { return this.open.test(ty) && at._vt && at._vt !== "unknown" ? at._vt : ty; }

  isCopyType(ty: string): boolean {
    const t = ty.trim();
    if (t.startsWith("&mut")) return false;
    if (t.startsWith("&") || t === "never") return true;
    const bt0 = baseType(t);
    if (bt0 === "Signal" || bt0 === "Query" || bt0 === "Effect" || bt0 === "View" || bt0 === "Route" || bt0 === "Chan") return true;
    const f = family(t);
    if (f === "int" || f === "float" || f === "bool" || f === "char" || f === "unit") return true;
    if (t === "range") return true;
    if (t.startsWith("(")) return this.splitTuple(t).every((x) => this.isCopyType(x));
    // An option or a result never changes in place, so two places can share one. A list inside can.
    if (bt0 === "Option" || bt0 === "Result") { const parts = typeArgsOf(t); return parts.length === (bt0 === "Option" ? 1 : 2) && parts.every((x) => !x.startsWith("[") && this.isCopyType(x)); }
    if (t.startsWith("[")) return true;
    return false;
  }
  markMoved(node: any, scopes: Map<string, VarInfo>[]) {
    if (!node || node.k !== "name") return;
    const v = this.lookup(scopes, node.name);
    // a function that nobody calls has open types; calls with a type that moves get their own check
    if (v && !this.isCopyType(this.dead ? v.ty.replace(/\bunknown\b/g, "i64") : v.ty)) v.moved = true;
  }
  cloneScopes(scopes: Map<string, VarInfo>[]): Map<string, VarInfo>[] {
    return scopes.map((m) => { const n = new Map<string, VarInfo>(); for (const [k, v] of m) n.set(k, { ...v }); return n; });
  }
  restoreScopes(scopes: Map<string, VarInfo>[], snap: Map<string, VarInfo>[]) {
    scopes.length = snap.length;
    for (let i = 0; i < snap.length; i++) {
      scopes[i].clear();
      for (const [k, v] of snap[i]) scopes[i].set(k, { ...v });
    }
  }
  mergeMoved(scopes: Map<string, VarInfo>[], snaps: Map<string, VarInfo>[][]) {
    for (const snap of snaps) {
      for (let i = 0; i < Math.min(scopes.length, snap.length); i++) {
        for (const [k, v] of snap[i]) {
          const cur = scopes[i].get(k);
          if (!cur) continue;
          if (v.moved) cur.moved = true;
          if (v.used) cur.used = true;
          if (v.tainted) cur.tainted = true;
          if (v.secret) cur.secret = true;
        }
      }
    }
  }
  lookup(scopes: Map<string, VarInfo>[], name: string): VarInfo | null {
    for (let i = scopes.length - 1; i >= 0; i--) {
      const v = scopes[i].get(name);
      if (v) return v;
    }
    return null;
  }

  bindPattern(pat: any, ty: string, scopes: Map<string, VarInfo>[], sp: any, tainted = false) {
    const scope = scopes[scopes.length - 1];
    switch (pat.k) {
      case "pname": scope.set(pat.name, { ty: this.known(ty, pat), mut: !!pat.mut, sp: pat.sp, tainted }); break;
      case "pwild": break;
      case "pref": this.bindPattern(pat.inner, ty.replace(/^&mut\s|^&/, ""), scopes, sp, tainted); break;
      case "ptuple": {
        const elems = ty.startsWith("(") && ty.endsWith(")") ? typeArgsOf("(" + ty + ")").length ? this.splitTuple(ty) : [] : [];
        pat.elems.forEach((e: any, i: number) => this.bindPattern(e, elems[i] ?? "unknown", scopes, sp, tainted));
        break;
      }
      case "pstruct": {
        const sname = pat._struct ?? baseType(pat.path[pat.path.length - 1] ?? ty);
        const sdef = this.structs.get(sname) ?? this.structs.get(baseType(ty));
        for (const f of pat.fields) {
          const ft = sdef?.fields.get(f.name) ?? "unknown";
          this.bindPattern(f.pat, ft, scopes, sp, tainted);
        }
        break;
      }
      case "pvariant": {
        const vname = pat.path[pat.path.length - 1];
        const found = this.findVariant(vname);
        const enumTy = baseType(ty);
        let argTys: string[] = [];
        if (enumTy === "Option") argTys = [typeArgsOf(ty)[0] ?? "unknown"];
        else if (enumTy === "Result") argTys = vname === "Ok" ? [typeArgsOf(ty)[0] ?? "unknown"] : [typeArgsOf(ty)[1] ?? "unknown"];
        else if (found) argTys = found.def.fields ?? [];
        pat.args?.forEach((a: any, i: number) => this.bindPattern(a, argTys[i] ?? "unknown", scopes, sp, tainted));
        break;
      }
      case "pname_or_variant": {
        const found = this.findVariant(pat.name);
        // unit-variant patterns (None, Ok handled above) don't bind; others bind,
        // unless the name is a known unit variant of some enum and capitalized.
        if (found && /^[A-Z]/.test(pat.name) && (found.def.fields?.length ?? 0) === 0) break;
        scope.set(pat.name, { ty: this.known(ty, pat), mut: false, sp: pat.sp, tainted });
        break;
      }
      case "plit": case "prange": break;
      default: break;
    }
  }

  splitTuple(ty: string): string[] {
    if (!ty.startsWith("(") || !ty.endsWith(")")) return [];
    const inner = ty.slice(1, -1);
    if (!inner.trim()) return [];
    const out: string[] = [];
    let depth = 0, cur = "";
    for (const ch of inner) {
      if (ch === "<" || ch === "(" || ch === "[") depth++;
      if (ch === ">" || ch === ")" || ch === "]") depth--;
      if (ch === "," && depth === 0) { out.push(cur.trim()); cur = ""; }
      else cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  }

  // ---------- expression inference ----------
  infer(e: any, expected: string, scopes: Map<string, VarInfo>[], ctx: any): string {
    if (!e) return "unknown";
    let ty = "unknown";
    switch (e.k) {
      case "lit": {
        if (e.litKind === "int") {
          ty = e.suffix ?? (INT_FAMILY.has(baseType(expected)) ? baseType(expected) : "i64");
        }
        else if (e.litKind === "float") ty = FLOAT_FAMILY.has(baseType(expected)) ? baseType(expected) : "f64";
        else if (e.litKind === "str") ty = "str";
        else if (e.litKind === "char") ty = "char";
        else if (e.litKind === "bool") ty = "bool";
        else ty = "()";
        break;
      }
      case "name": {
        const v = this.lookup(scopes, e.name);
        if (v) v.used = true;
        if (v && v.moved) this.error("use of moved value: " + e.name, e.sp, "use-after-move");
        if (v) ty = v.ty;
        else if (e._const) ty = this.resolveAlias(typeStr(e._const.ty));
        else if (e.name === "true" || e.name === "false") ty = "bool";
        else if (this.findVariant(e.name)) {
          const f = this.findVariant(e.name)!;
          ty = f.enumName === "Option" ? "Option<unknown>" : f.enumName === "Result" ? "Result<unknown, unknown>" : f.enumName;
        } else if (this.fns.has(e.name) || this.methodsHas(e.name)) ty = "closure";
        else if (["len", "str", "int", "float", "abs", "min", "max", "sqrt", "pow", "input", "read_line", "args", "exit", "panic", "env", "env_or", "time_ms", "sleep_ms", "random_i64", "read_file", "write_file", "json_parse", "json_stringify", "serve", "db_open", "db_exec", "db_run", "db_query", "db_query_p", "db_close", "respond", "html_response", "json_response", "file_response", "with_header", "with_cors", "static_response", "path_exists", "is_dir", "list_dir", "mkdir", "remove_file", "path_join", "path_name", "path_ext", "set_env", "now_iso", "sha256_hex", "base64_encode", "base64_decode", "gzip_b64", "gunzip_b64", "regex_test", "regex_find", "regex_replace", "run_command", "py_call", "py_run", "npm_call", "sleep_async", "http_get_async", "http_post_async", "serve_ws", "join_all", "ws_connect", "ws_send", "ws_recv_async", "ws_close"].includes(e.name)) ty = "closure";
        else {
          this.error(`cannot find value \`${e.name}\` in this scope`, e.sp, "unknown-name");
          ty = "unknown";
        }
        break;
      }
      case "path": {
        const last = e.parts[e.parts.length - 1];
        const prefix = e.parts.slice(0, -1).join("::");
        if (e._const) ty = this.resolveAlias(typeStr(e._const.ty));
        else if (this.findVariant(last)) {
          const f = this.findVariant(last)!;
          const pre = e._enum ?? (e.parts.length > 1 ? e.parts[e.parts.length - 2] : f.enumName);
          const en = this.enums.get(pre) ? pre : f.enumName;
          ty = en === "Option" ? "Option<unknown>" : en === "Result" ? "Result<unknown, unknown>" : en;
        } else if (e._fn) ty = "closure";
        else if (prefix === "self" || prefix === "Self") ty = "unknown";
        else ty = "unknown";
        break;
      }
      case "unary": {
        const inner = this.infer(e.expr, "unknown", scopes, ctx);
        if (e.op === "!") ty = inner === "unknown" && (e._not ?? "bool") === "bool" ? "bool" : inner;
        else if (e.op === "*") ty = inner.replace(/^&mut\s|^&/, "");
        else ty = inner;
        break;
      }
      case "ref": {
        const inner = this.infer(e.expr, "unknown", scopes, ctx);
        if (e.mut && e.expr.k === "name" && !["other", "unknown", "unit"].includes(family(inner.replace(/^&mut\s+|^&/, "")))) {
          const v = this.lookup(scopes, e.expr.name);
          if (v && !v.mut && !inner.startsWith("&mut")) this.error(`cannot borrow \`${e.expr.name}\` as mutable: declare it with \`let mut\``, e.sp, "borrow-immutable");
        }
        ty = (e.mut ? "&mut " : "&") + inner;
        break;
      }
      case "cast": {
        this.infer(e.expr, "unknown", scopes, ctx);
        ty = this.resolveAlias(typeStr(e.ty));
        break;
      }
      case "binary": {
        const lt = this.infer(e.l, "unknown", scopes, ctx);
        const rt = this.infer(e.r, "unknown", scopes, ctx);
        ty = this.binaryType(e.op, lt, rt, e);
        break;
      }
      case "assign": {
        ty = this.inferAssign(e, scopes, ctx);
        break;
      }
      case "call": ty = this.inferCall(e, expected, scopes, ctx); break;
      case "method": ty = this.inferMethod(e, expected, scopes, ctx); break;
      case "field": {
        const ot = this.infer(e.obj, "unknown", scopes, ctx);
        ty = this.fieldType(ot, e.name, e);
        break;
      }
      case "index": {
        const ot = this.infer(e.obj, "unknown", scopes, ctx);
        this.infer(e.idx, "unknown", scopes, ctx);
        ty = this.indexType(ot);
        break;
      }
      case "tuple": {
        const slots = /^\(.+\)$/.test(expected) ? this.splitTuple(expected) : [];
        const elems = e.elems.map((x: any, i: number) => {
          const slot = INT_RANGES[baseType(slots[i] ?? "")] ? slots[i] : null;
          let t = this.infer(x, slot ?? "unknown", scopes, ctx);
          if (slot) { this.expectType(slot, t, x, "this element"); t = slot; } this.markMoved(x, scopes); return t; });
        ty = `(${elems.join(", ")})`;
        break;
      }
      case "array": {
        let elem = "unknown";
        const slot = this.intElem(expected);
        if (slot) {
          for (const x of e.elems) { this.expectType(slot, this.infer(x, slot, scopes, ctx), x, "this element"); }
          ty = baseType(expected) === "Vec" ? `Vec<${slot}>` : `[${slot}]`;
          break;
        }
        for (const x of e.elems) { const t = this.infer(x, elem === "unknown" ? "unknown" : elem, scopes, ctx); if (elem === "unknown") elem = t; this.markMoved(x, scopes); }
        const expBase = baseType(expected);
        if (elem === "unknown" && expBase === "Vec") elem = typeArgsOf(expected)[0] ?? elem;
        ty = (expBase === "Vec" ? `Vec<${elem}>` : `[${elem}]`);
        break;
      }
      case "arrayrepeat": {
        const slot = this.intElem(expected);
        let et = this.infer(e.elem, slot ?? "unknown", scopes, ctx);
        if (slot) { this.expectType(slot, et, e.elem, "this element"); et = slot; }
        this.infer(e.count, "unknown", scopes, ctx);
        ty = e.vec ? `Vec<${et}>` : `[${et}]`;
        break;
      }
      case "range": {
        if (e.lo) this.infer(e.lo, "unknown", scopes, ctx);
        if (e.hi) this.infer(e.hi, "unknown", scopes, ctx);
        ty = "range";
        break;
      }
      case "structlit": ty = this.inferStructLit(e, scopes, ctx); break;
      case "block": ty = this.inferBlock(e, expected, scopes, ctx); break;
      case "if": ty = this.inferIf(e, expected, scopes, ctx); break;
      case "match": ty = this.inferMatch(e, expected, scopes, ctx); break;
      case "while": case "loop": {
        if (e.k === "while") {
          const ct = this.infer(e.cond, "bool", scopes, ctx);
          if (family(ct) === "int" || family(ct) === "float") this.error("loop condition must be bool", e.cond.sp, "cond-type");
        }
        ctx.loopDepth++;
        this.inferBlock(e.body, "()", scopes, ctx);
        ctx.loopDepth--;
        if (e.invariant) this.infer(e.invariant, "bool", scopes, ctx);
        if (e.decreases) this.infer(e.decreases, "unknown", scopes, ctx);
        ty = e.k === "loop" ? "unknown" : "()"; // the type engine knows what `break` gives
        break;
      }
      case "for": {
        const it = this.infer(e.iter, "unknown", scopes, ctx);
        const elem = this.iterElemType(it, e.iter);
        scopes.push(new Map());
        this.bindPattern(e.pat, elem, scopes, e.sp, this.taintOf(e.iter, scopes));
        ctx.loopDepth++;
        this.inferBlock(e.body, "()", scopes, ctx);
        ctx.loopDepth--;
        scopes.pop();
        if (e.invariant) this.infer(e.invariant, "bool", scopes, ctx);
        if (e.decreases) this.infer(e.decreases, "unknown", scopes, ctx);
        e._elemTy = elem;
        ty = "()";
        break;
      }
      case "closure": {
        const sc = new Map<string, VarInfo>();
        for (const p of e.params) sc.set(p.name, { ty: this.known(p.ty ? typeStr(p.ty) : "unknown", p), mut: false });
        scopes.push(sc);
        ty = e.body.k === "block" ? this.inferBlock(e.body, "unknown", scopes, ctx) : this.infer(e.body, "unknown", scopes, ctx);
        scopes.pop();
        e._retTy = ty;
        ty = "closure";
        break;
      }
      case "macro": ty = this.inferMacro(e, expected, scopes, ctx); break;
      case "prove": {
        const t = this.infer(e.expr, "bool", scopes, ctx);
        if (family(t) === "int" || family(t) === "float") this.warn("prove!{} should be a predicate (bool)", e.sp, "prove-type");
        ty = "()";
        break;
      }
      case "await": {
        const ot = this.infer(e.expr, "unknown", scopes, ctx);
        if (baseType(ot) === "Future") ty = typeArgsOf(ot)[0] ?? "unknown";
        else {
          if (family(ot) !== "unknown") this.error("await on a non-future value (use .await on Future<T> from an async fn or async builtin)", e.sp, "await-non-future");
          ty = "unknown";
        }
        break;
      }
      case "asyncblock": {
        const innerExpected = baseType(expected) === "Future" ? (typeArgsOf(expected)[0] ?? "unknown") : "unknown";
        const bt = this.inferBlock(e.body, innerExpected, scopes, ctx);
        ty = `Future<${bt}>`;
        break;
      }
      case "try": {
        const ot = this.infer(e.expr, "unknown", scopes, ctx);
        const b = baseType(ot);
        if (b === "Option") ty = typeArgsOf(ot)[0] ?? "unknown";
        else if (b === "Result") ty = typeArgsOf(ot)[0] ?? "unknown";
        else ty = "unknown";
        break;
      }
      case "return": {
        const t = e.value ? this.infer(e.value, ctx.retTy, scopes, ctx) : "()";
        if (e.value?.k === "name") this.markMoved(e.value, scopes);
        if (e.value) this.fitValue(e.value, ctx.retTy);
        ctx.returns.push(t);
        ty = "never";
        break;
      }
      case "break": {
        if (ctx.loopDepth === 0) this.error("`break` outside of a loop", e.sp, "break-outside");
        if (e.value) this.infer(e.value, "unknown", scopes, ctx);
        ty = "never";
        break;
      }
      case "continue": {
        if (ctx.loopDepth === 0) this.error("`continue` outside of a loop", e.sp, "continue-outside");
        ty = "never";
        break;
      }
      default: ty = "unknown";
    }
    // the type engine knows more, also what a type parameter stands for
    e._ty = (this.open.test(ty) ? foundType(e) : null) ?? ty;
    return ty;
  }

  methodsHas(name: string): boolean {
    for (const [, m] of this.methods) if (m.has(name)) return true;
    return false;
  }

  /** The type both integers fit in. A literal takes the other side's type when it fits there. */
  private commonInt(lt: string, rt: string, l: any, r: any): string {
    const strip = (t: string) => baseType(this.resolveAlias(t.replace(/^(&mut\s+|&)+/, "").trim()));
    const L = INT_RANGES[strip(lt)], R = INT_RANGES[strip(rt)];
    if (!L || !R) return l?.k === "lit" ? rt : lt;
    const fits = (x: any, t: Interval) => x?.k === "lit" && x.litKind === "int" && !x.suffix && x.v >= t.lo && x.v <= t.hi;
    if (fits(l, R)) return rt;
    if (fits(r, L)) return lt;
    return L.lo <= R.lo && L.hi >= R.hi ? lt : R.lo <= L.lo && R.hi >= L.hi ? rt : "i64";
  }
  private joinInt(a: string, b: string, x: any, y: any): string {
    return family(a) !== "int" ? a : family(b) === "int" ? this.commonInt(a, b, x, y) : family(b) === "float" ? b : a;
  }
  binaryType(op: string, lt: string, rt: string, e: any): string {
    if (["==", "!=", "<", "<=", ">", ">="].includes(op)) return "bool";
    if (op === "&&" || op === "||") {
      for (const [t, side] of [[lt, "left"], [rt, "right"]] as const) {
        const f = family(t);
        if (f === "int" || f === "float" || f === "str") this.error(`expected bool for \`${op}\` operands, found ${t} on the ${side}`, e.sp, "operand-type");
      }
      return "bool";
    }
    const fl = family(lt), fr = family(rt);
    if (fl === "str" && fr === "str" && op === "+") return "str";
    if ((fl === "float" || fr === "float") && (fl === "unknown" || fr === "unknown" || fl === "float" || fr === "float")) {
      return fl === "float" ? lt : fr === "float" ? rt : "f64";
    }
    if (fl === "int" && fr === "int") return op === "<<" || op === ">>" ? lt : this.commonInt(lt, rt, e.l, e.r);
    if (fl === "int" || fr === "int") return fl === "int" ? lt : rt;
    if (fl === "float" || fr === "float") return fl === "float" ? lt : rt;
    if (fl === "str" || fr === "str") return "str";
    return lt !== "unknown" ? lt : rt;
  }

  fieldType(ot: string, name: string, e: any): string {
    const b = baseType(ot);
    if (/^\d+$/.test(name)) {
      const elems = this.splitTuple(b === ot && ot.startsWith("(") ? ot : ot);
      const idx = parseInt(name, 10);
      return elems[idx] ?? "unknown";
    }
    // contract views: x.old / x.new / x.now on references
    if (name === "old" || name === "new" || name === "now") return ot.replace(/^&mut\s|^&/, "");
    const sdef = this.structs.get(b);
    if (sdef) {
      const ft = sdef.fields.get(name);
      if (ft === undefined) {
        this.error(`no field \`${name}\` on type \`${b}\``, e.sp, "unknown-field");
        return "unknown";
      }
      return ft;
    }
    // tuple structs
    if (sdef?.tupleFields && /^\d+$/.test(name)) return sdef.tupleFields[parseInt(name, 10)] ?? "unknown";
    return "unknown";
  }

  indexType(ot: string): string {
    const b = baseType(ot);
    if (b === "Vec") return typeArgsOf(ot)[0] ?? "unknown";
    if (ot.startsWith("[")) {
      const inner = ot.endsWith("]") ? ot.slice(1, -1) : "unknown";
      return inner.split(";")[0].trim() || "unknown";
    }
    if (b === "str" || b === "String") return "char";
    if (ot.startsWith("(")) return this.splitTuple(ot)[0] ?? "unknown";
    if (b === "Map") return typeArgsOf(ot)[1] ?? "unknown";
    return "unknown";
  }

  iterElemType(it: string, iterNode: any): string {
    if (it === "range") return "i64";
    const b = baseType(it);
    if (b === "Vec") {
      const elem0 = typeArgsOf(it)[0] ?? "unknown";
      if (iterNode?.k === "method" && iterNode.name === "iter") return "&" + elem0;
      if (iterNode?.k === "method" && iterNode.name === "iter_mut") return "&mut " + elem0;
      return elem0;
    }
    if (b === "Map") return typeArgsOf(it)[0] ?? "unknown";
    if (it.startsWith("[")) return it.slice(1, -1).split(";")[0].trim() || "unknown";
    if (b === "str" || b === "String") return "char";
    if (iterNode?.k === "range") return "i64";
    return "unknown";
  }

  inferAssign(e: any, scopes: Map<string, VarInfo>[], ctx: any): string {
    const tgt = e.target;
    let targetTy = "unknown";
    if (tgt.k === "name") {
      const v = this.lookup(scopes, tgt.name);
      if (!v) {
        if (!this.consts.has(tgt.name)) this.error(`cannot assign to \`${tgt.name}\`: not in scope`, tgt.sp, "unknown-name");
        else this.error(`cannot assign to constant \`${tgt.name}\``, tgt.sp, "assign-const");
        targetTy = "unknown";
      } else {
        targetTy = v.ty;
        if (!v.mut) this.error(`cannot assign twice to immutable variable \`${tgt.name}\``, tgt.sp, "assign-immutable");
      }
      tgt._ty = targetTy;
    } else if (tgt.k === "field") {
      const ot = this.infer(tgt.obj, "unknown", scopes, ctx);
      targetTy = this.fieldType(ot, tgt.name, tgt);
      if (tgt.obj.k === "name" && tgt.obj.name === "self") {
        const selfParam = ctx.node?.params?.find((p: any) => p.selfKind);
        if (selfParam?.selfKind === "ref") this.error("cannot assign to a field through `&self` (use `&mut self`)", tgt.sp, "assign-ref-self");
      }
      tgt._ty = targetTy;
    } else if (tgt.k === "index") {
      targetTy = this.infer(tgt, "unknown", scopes, ctx);
    } else if (tgt.k === "unary" && tgt.op === "*") {
      const ref = this.infer(tgt.expr, "unknown", scopes, ctx), v = tgt.expr.k === "name" ? this.lookup(scopes, tgt.expr.name) : undefined;
      if (v && !v.own) this.error(`\`${tgt.expr.name}\` is a copy here, so assigning to \`*${tgt.expr.name}\` would change nothing else: assign to the place itself, such as \`list[i]\` or \`value.field\``, tgt.sp, "mut-ref-unsupported");
      else if (v && !v.mut && !ref.startsWith("&")) this.error(`cannot assign twice to immutable variable \`${tgt.expr.name}\``, tgt.sp, "assign-immutable");
      targetTy = ref.replace(/^&mut\s|^&/, "");
    } else {
      targetTy = this.infer(tgt, "unknown", scopes, ctx);
      this.error("invalid assignment target", tgt.sp, "assign-target");
    }
    const vt = this.infer(e.value, targetTy, scopes, ctx);
    if (e.op === "=") this.expectType(targetTy, vt, e.value ?? e, "this assignment", ctx.generics);
    if (e.value?.k === "name" && !(tgt.k === "name" && tgt.name === e.value.name)) this.markMoved(e.value, scopes);
    if (tgt.k === "name") {
      const tv = this.lookup(scopes, tgt.name);
      if (tv) { tv.tainted = this.taintOf(e.value, scopes); tv.secret = this.secretOf(e.value, scopes); if (e.op === "=") tv.moved = false; }
    }
    return "()";
  }

  substFromSig(sig: Sig, argTys: string[], selfTy?: string): string {
    const map = new Map<string, string>();
    (sig.generics ?? []).forEach((g, i) => { if (argTys[i]) map.set(g, argTys[i]); });
    if (selfTy) map.set("Self", baseType(selfTy));
    let ret = substType(sig.ret, map);
    if (ret === "Self") ret = baseType(selfTy ?? sig.owner ?? "unknown");
    return ret;
  }

  taintOf(e: any, scopes: Map<string, VarInfo>[]): boolean {
    if (!e || typeof e !== "object") return false;
    if (e.k === "name") return !!this.lookup(scopes, e.name)?.tainted;
    if (e.k === "cast") {
      const tt = typeStr(e.ty);
      const f = family(tt);
      if (f === "int" || f === "float" || f === "bool") return false;
      return this.taintOf(e.expr, scopes);
    }
    if (e.k === "field" && baseType(e.obj?._ty ?? "") === "Request") return true;
    const callee = e.k === "call" ? calleeSimpleName(e) : null;
    if (callee && SANITIZER_BUILTINS.has(callee)) return false;
    if (callee && TAINT_SOURCE_BUILTINS.has(callee)) return true;
    if (e.k === "call" && e.f?.k === "name" && TAINT_SOURCE_BUILTINS.has(e.f.name)) return true;
    for (const k in e) {
      if (k === "sp" || k.startsWith("_")) continue;
      const v = e[k];
      if (Array.isArray(v)) { if (v.some((x: any) => this.taintOf(x, scopes))) return true; }
      else if (v && typeof v === "object" && this.taintOf(v, scopes)) return true;
    }
    return false;
  }

  secretOf(e: any, scopes: Map<string, VarInfo>[]): boolean {
    if (!e || typeof e !== "object") return false;
    if (e.k === "name") return !!this.lookup(scopes, e.name)?.secret;
    const callee = e.k === "call" ? calleeSimpleName(e) : null;
    if (callee && SECRET_SANITIZERS.has(callee)) return false;
    if (callee && (callee === "env" || callee === "env_or")) return true;
    for (const k in e) {
      if (k === "sp" || k.startsWith("_")) continue;
      const v = e[k];
      if (Array.isArray(v)) { if (v.some((x: any) => this.secretOf(x, scopes))) return true; }
      else if (v && typeof v === "object" && this.secretOf(v, scopes)) return true;
    }
    return false;
  }

  inferCall(e: any, expected: string, scopes: Map<string, VarInfo>[], ctx: any): string {
    const f = e.f;
    // closure callee
    if (f.k === "closure") {
      const argTys = e.args.map((a: any) => { const t = this.infer(a, "unknown", scopes, ctx); this.markMoved(a, scopes); return t; });
      const sc = new Map<string, VarInfo>();
      f.params.forEach((p: any, i: number) => sc.set(p.name, { ty: this.known(p.ty ? typeStr(p.ty) : argTys[i] ?? "unknown", p), mut: false }));
      scopes.push(sc);
      const bt = f.body.k === "block" ? this.inferBlock(f.body, "unknown", scopes, ctx) : this.infer(f.body, "unknown", scopes, ctx);
      scopes.pop();
      f._retTy = bt;
      return bt;
    }
    // name / path callee
    let calleeName: string | null = null;
    let variantName: string | null = null;
    let variantPrefix: string | null = null;
    if (f.k === "name") { calleeName = f.name; variantName = f.name; }
    else if (f.k === "path") {
      calleeName = f.parts.join("::");
      variantName = f.parts[f.parts.length - 1];
      variantPrefix = e._enum ?? (f.parts.length > 1 ? f.parts[f.parts.length - 2] : null);
    }
    // enum variant constructors (Some/Ok/Err, Enum::Variant)
    if (variantName && (variantName === "Some" || variantName === "Ok" || variantName === "Err" || variantName === "None")) {
      const wrapper = variantName === "Some" ? "Option" : "Result";
      const slotTy = this.resolveAlias((expected && baseType(expected) === wrapper && typeArgsOf(expected)[variantName === "Err" ? 1 : 0]) || "unknown");
      const slot = INT_RANGES[slotTy] || (slotTy !== "unknown" && this.intElem(slotTy)) ? slotTy : null;
      const argTys = e.args.map((a: any) => {
        const t = this.infer(a, slot ?? "unknown", scopes, ctx);
        if (slot) this.expectType(slot, t, a, `\`${variantName}\``);
        this.markMoved(a, scopes);
        return slot ?? t;
      });
      if (variantName === "Some") return `Option<${(expected && baseType(expected) === "Option" && typeArgsOf(expected)[0]) || argTys[0] || "unknown"}>`;
      if (variantName === "None") return (expected && baseType(expected) === "Option") ? expected : "Option<unknown>";
      if (variantName === "Ok") return `Result<${argTys[0] ?? "unknown"}, unknown>`;
      if (variantName === "Err") return `Result<unknown, ${argTys[0] ?? "unknown"}>`;
    }
    if (variantName && variantPrefix && this.enums.has(variantPrefix) && this.enums.get(variantPrefix)!.has(variantName)) {
      e.args.forEach((a: any, i: number) => {
        const ft = this.enums.get(variantPrefix!)!.get(variantName!)?.fields?.[i] ?? "unknown";
        this.expectType(ft, this.infer(a, ft, scopes, ctx), a, `variant \`${variantName}\``, this.genericsOf(variantPrefix!));
      });
      return variantPrefix;
    }
    if (variantName && !this.consts.has(calleeName ?? "") && this.findVariant(variantName) && /^[A-Z]/.test(variantName) && !this.fns.has(calleeName ?? "") && !this.fns.has(variantName)) {
      const found = this.findVariant(variantName)!;
      const fields = found.def.fields ?? [];
      e.args.forEach((a: any, i: number) => {
        const ft = fields[i] ?? "unknown";
        this.expectType(ft, this.infer(a, ft, scopes, ctx), a, `variant \`${variantName}\``, this.genericsOf(found.enumName));
      });
      return found.enumName === "Option" ? "Option<unknown>" : found.enumName === "Result" ? "Result<unknown, unknown>" : found.enumName;
    }
    // taint sinks: dangerous builtins must not receive tainted data in sink positions
    if (f.k === "name" && TAINT_SINKS[calleeName ?? ""]) {
      for (const argIdx of TAINT_SINKS[calleeName!]) {
        const a = e.args[argIdx];
        if (a && this.taintOf(a, scopes)) {
          this.error("tainted data flows into " + calleeName + " — sanitize it (int(), hashing, encoding) or use bound parameters", a.sp, "tainted-sink");
        }
      }
    }
    // builtins by name
    if (calleeName && !calleeName.includes("::") && !e._sig) {
      const b = this.inferBuiltinCall(calleeName, e, scopes, ctx, expected);
      if (b !== null) return b;
    }
    // known function
    const sig: Sig | undefined = e._sig ?? (calleeName ? this.fns.get(calleeName) ?? this.fns.get(calleeName.split("::").pop()!) : undefined);
    if (sig) {
      this.checkArity(sig, e, calleeName!);
      const argTys = sig.params.map((p: any, i: number) => {
        const a = e.args[i];
        if (!a) return "unknown";
        const pt = p.ty ? this.resolveAlias(typeStr(p.ty)) : "unknown";
        const at = this.infer(a, pt, scopes, ctx);
        this.expectType(pt, at, a, `parameter \`${p.selfKind ? "self" : p.name}\` of \`${calleeName}\``, [...sig.generics, ...this.genericsOf(sig.owner)]);
        if (!pt.startsWith("&")) this.markMoved(a, scopes);
        return at;
      });
      for (let i = sig.params.length; i < e.args.length; i++) this.infer(e.args[i], "unknown", scopes, ctx);
      e._sig = sig;
      const r = this.substFromSig(sig, argTys);
      return sig.async ? `Future<${r}>` : r;
    }
    // variable function value / unknown callee
    if (f.k === "name" || f.k === "path") {
      let isVar = false;
      const local = f.k === "name" ? this.lookup(scopes, f.name) : null;
      if (local) { isVar = true; local.used = true; }
      if (!isVar) {
        // associated functions on tuple structs etc.: Type::new
        const parts = f.k === "path" ? f.parts : [f.name];
        const last = parts[parts.length - 1];
        if (last === "new") {
          e.args.forEach((a: any) => this.infer(a, "unknown", scopes, ctx));
          const owner = parts.length > 1 ? parts[parts.length - 2] : "unknown";
          return owner;
        }
        if (last === "with_capacity") {
          const owner = parts.length > 1 ? parts[parts.length - 2] : "unknown";
          if (owner === "Vec" || owner === "Map" || owner === "String") {
            e.args.forEach((a: any) => this.infer(a, "unknown", scopes, ctx));
            if (owner === "Vec") return (expected && baseType(expected) === "Vec") ? expected : "Vec<unknown>";
            if (owner === "Map") return (expected && baseType(expected) === "Map") ? expected : "Map<unknown, unknown>";
            return "str";
          }
        }
        if (!this.fns.has(last)) {
          this.error(`cannot find function \`${calleeName}\``, f.sp, "unknown-function");
        }
      }
    }
    e.args.forEach((a: any) => { this.infer(a, "unknown", scopes, ctx); this.markMoved(a, scopes); });
    // callee expression itself (e.g. (closure)(args), obj.method handled elsewhere)
    if (f.k !== "name" && f.k !== "path") this.infer(f, "unknown", scopes, ctx);
    return "unknown";
  }

  checkArity(sig: Sig, e: any, name: string) {
    const expected = sig.params.filter((p: any) => !p.selfKind).length;
    if (e.args.length !== expected) {
      this.error(`function \`${name}\` takes ${expected} argument${expected === 1 ? "" : "s"} but ${e.args.length} supplied`, e.sp, "arity");
    }
  }

  inferBuiltinCall(name: string, e: any, scopes: Map<string, VarInfo>[], ctx: any, expected: string): string | null {
    if (name === "serve") {
      if (e.args[0]) this.infer(e.args[0], "i64", scopes, ctx);
      if (e.args[1]) this.inferLambdaWith(e.args[1], ["Request"], scopes, ctx);
      for (let i = 2; i < e.args.length; i++) this.infer(e.args[i], "unknown", scopes, ctx);
      return "()";
    }
    if (name === "join_all") {
      const at = e.args[0] ? this.infer(e.args[0], "unknown", scopes, ctx) : "unknown";
      const inner = baseType(at) === "Vec" ? (typeArgsOf(at)[0] ?? "unknown") : "unknown";
      const elem = baseType(inner) === "Future" ? (typeArgsOf(inner)[0] ?? "unknown") : "unknown";
      return `Future<Vec<${elem}>>`;
    }
    if (name === "serve_ws") {
      if (e.args[0]) this.infer(e.args[0], "i64", scopes, ctx);
      if (e.args[1]) this.inferLambdaWith(e.args[1], ["str"], scopes, ctx);
      for (let i = 2; i < e.args.length; i++) this.infer(e.args[i], "unknown", scopes, ctx);
      return "()";
    }
    // smart memory allocation builtins
    if (name === "arena_alloc") {
      if (e.args[0]) this.infer(e.args[0], "Arena", scopes, ctx);
      return e.args[1] ? this.infer(e.args[1], "unknown", scopes, ctx) : "unknown";
    }
    if (name === "arena_vec") {
      if (e.args[0]) this.infer(e.args[0], "Arena", scopes, ctx);
      for (let i = 1; i < e.args.length; i++) this.infer(e.args[i], "unknown", scopes, ctx);
      return (expected && baseType(expected) === "Vec") ? expected : "Vec<unknown>";
    }
    if (name === "arena_string") {
      if (e.args[0]) this.infer(e.args[0], "Arena", scopes, ctx);
      if (e.args[1]) this.infer(e.args[1], "str", scopes, ctx);
      for (let i = 2; i < e.args.length; i++) this.infer(e.args[i], "unknown", scopes, ctx);
      return "str";
    }
    if (name === "vec_with_capacity") {
      e.args.forEach((a: any) => this.infer(a, "unknown", scopes, ctx));
      return (expected && baseType(expected) === "Vec") ? expected : "Vec<unknown>";
    }
    if (name === "map_with_capacity") {
      e.args.forEach((a: any) => this.infer(a, "unknown", scopes, ctx));
      return (expected && baseType(expected) === "Map") ? expected : "Map<unknown, unknown>";
    }
    if (name === "pool_get") {
      if (e.args[0]) this.infer(e.args[0], "Pool", scopes, ctx);
      for (let i = 1; i < e.args.length; i++) this.infer(e.args[i], "unknown", scopes, ctx);
      return (expected && baseType(expected) === "Vec") ? expected : "Vec<unknown>";
    }
    if (name === "pool_put") {
      if (e.args[0]) this.infer(e.args[0], "Pool", scopes, ctx);
      if (e.args[1]) { this.infer(e.args[1], "unknown", scopes, ctx); this.markMoved(e.args[1], scopes); }
      for (let i = 2; i < e.args.length; i++) this.infer(e.args[i], "unknown", scopes, ctx);
      return "()";
    }
    if (name === "map_get_or") {
      if (e.args[0]) this.infer(e.args[0], "unknown", scopes, ctx);
      if (e.args[1]) this.infer(e.args[1], "unknown", scopes, ctx);
      return e.args[2] ? this.infer(e.args[2], "unknown", scopes, ctx) : "unknown";
    }
    if (name === "spawn") {
      if (e.args[0]) this.inferLambdaWith(e.args[0], [], scopes, ctx);
      return "Result<Thread, str>";
    }
    if (name === "chan_recv") {
      if (e.args[0]) this.infer(e.args[0], "Chan", scopes, ctx);
      return (expected && expected !== "unknown") ? expected : "unknown";
    }
    if (name === "chan_try_recv" || name === "chan_recv_timeout") {
      if (e.args[0]) this.infer(e.args[0], "Chan", scopes, ctx);
      if (e.args[1]) this.infer(e.args[1], "unknown", scopes, ctx);
      const inner = (expected && baseType(expected) === "Option" ? typeArgsOf(expected)[0] : undefined) ?? "unknown";
      return `Option<${inner}>`;
    }
    if (name === "thread_join") {
      if (e.args[0]) this.infer(e.args[0], "Thread", scopes, ctx);
      const inner = (expected && baseType(expected) === "Result" ? typeArgsOf(expected)[0] : undefined) ?? "unknown";
      return `Result<${inner}, str>`;
    }
    const builtinRet: Record<string, string> = {
      len: "usize", input: "str", read_line: "str", args: "Vec<str>",
      exit: "never", panic: "never",
      env: "str", env_or: "str", time_ms: "i64", sleep_ms: "()", random_i64: "i64",
      read_file: "Result<str, str>", write_file: "Result<(), str>",
      json_parse: "Result<Json, str>", json_stringify: "str", serve: "()",
      db_open: "Db", db_exec: "Result<(), str>", db_run: "Result<(), str>",
      db_query: "Result<Vec<Map<str, Json>>, str>", db_query_p: "Result<Vec<Map<str, Json>>, str>",
      db_close: "()",
      respond: "Response", html_response: "Response", json_response: "Response", file_response: "Response",
      with_header: "Response", with_cors: "Response", static_response: "Response",
      path_exists: "bool", is_dir: "bool", list_dir: "Result<Vec<str>, str>",
      mkdir: "Result<(), str>", remove_file: "Result<(), str>",
      path_join: "str", path_name: "str", path_ext: "str",
      set_env: "()", now_iso: "str",
      sha256_hex: "str", base64_encode: "str", base64_decode: "Result<str, str>",
      gzip_b64: "str", gunzip_b64: "Result<str, str>",
      regex_test: "bool", regex_find: "str", regex_replace: "str",
      run_command: "Result<str, str>",
      py_call: "Result<Json, str>", py_run: "Result<Json, str>", npm_call: "Result<Json, str>",
      http_get: "Result<str, str>", http_post: "Result<str, str>",
      sleep_async: "Future<i64>", http_get_async: "Future<Result<str, str>>", http_post_async: "Future<Result<str, str>>",
      serve_ws: "()",
      secure_compare: "bool", crypto_random_hex: "str", keygen_hex: "str",
      hmac_sha256_hex: "str", pbkdf2_hex: "str",
      password_hash: "str", password_verify: "bool",
      aes_gcm_encrypt: "Result<str, str>", aes_gcm_decrypt: "Result<str, str>",
      pq_keygen: "Result<str, str>", pq_public: "Result<str, str>",
      pq_sign: "Result<str, str>", pq_verify: "bool",
      ws_connect: "Future<Result<Ws, str>>", ws_send: "Result<(), str>",
      ws_recv_async: "Future<Result<str, str>>", ws_close: "()",
      arena_new: "Arena", arena_used: "usize", arena_count: "usize",
      arena_reset: "()", arena_free: "()",
      pool_new: "Pool", pool_size: "usize",
      url_encode: "str", url_decode: "str", url_query_parse: "Map<str, str>", url_query_build: "str", query_get: "str",
      csv_parse: "Result<Vec<Vec<str>>, str>", csv_build: "str",
      read_bytes: "Result<Vec<i64>, str>", write_bytes: "Result<(), str>", append_file: "Result<(), str>",
      base64url_encode: "str", base64url_decode: "Result<str, str>",
      jwt_sign: "str", jwt_verify: "bool", jwt_claims: "Result<str, str>",
      parse_cookies: "Map<str, str>", make_cookie: "str",
      log_debug: "()", log_info: "()", log_warn: "()", log_error: "()",
      has_flag: "bool", flag_value: "str", positionals: "Vec<str>",
      money_parse: "Result<i64, str>", money_format: "str",
      date_parse_ms: "Result<i64, str>", date_format_ms: "str",
      uuid_v4: "str", redirect: "Response", set_new: "HashSet<unknown>",
      tcp_connect: "Result<Tcp, str>", tcp_listen: "Result<TcpListener, str>", tcp_accept: "Result<Tcp, str>",
      tcp_send: "Result<i64, str>", tcp_recv: "Result<str, str>", tcp_close: "()",
      udp_bind: "Result<Udp, str>", udp_send: "Result<i64, str>", udp_recv: "Result<str, str>", udp_recv_from: "Result<Map<str, Json>, str>",
      pg_connect: "Result<Pg, str>", pg_query: "Result<Vec<Map<str, Json>>, str>", pg_exec: "Result<i64, str>", pg_close: "()",
      my_connect: "Result<My, str>", my_query: "Result<Vec<Map<str, Json>>, str>", my_exec: "Result<i64, str>", my_close: "()",
      multipart_parse: "Vec<Map<str, str>>",
      pg_query_p: "Result<Vec<Map<str, Json>>, str>", pg_exec_p: "Result<i64, str>",
      my_query_p: "Result<Vec<Map<str, Json>>, str>", my_exec_p: "Result<i64, str>",
      gcd: "i64", lcm: "i64", is_prime: "bool", prime_factors: "Vec<i64>", binom: "i64", mod_pow: "i64",
      ui_text: "str", ui_attr: "str", ui_el: "str", ui_doc: "str", ui_fragment: "str", ui_classes: "str",
      dom_mount: "()", dom_set: "()", dom_text: "()", dom_value: "str", dom_attr: "()", dom_on: "()", dom_remove: "()", dom_append: "()",
      web_fetch: "Future<Result<str, str>>",
      channel_new: "Chan", chan_send: "()", chan_close: "()",
    };
    if (name === "str") { e.args.forEach((a: any) => this.infer(a, "unknown", scopes, ctx)); return "str"; }
    if (name === "int") { e.args.forEach((a: any) => this.infer(a, "unknown", scopes, ctx)); return "i64"; }
    if (name === "float") { e.args.forEach((a: any) => this.infer(a, "unknown", scopes, ctx)); return "f64"; }
    if (name === "abs" || name === "sqrt") {
      const t = e.args[0] ? this.infer(e.args[0], "unknown", scopes, ctx) : "unknown";
      for (let i = 1; i < e.args.length; i++) this.infer(e.args[i], "unknown", scopes, ctx);
      return name === "sqrt" ? "f64" : t;
    }
    if (name === "min" || name === "max") {
      const t = e.args[0] ? this.infer(e.args[0], "unknown", scopes, ctx) : "unknown";
      let ty = t;
      e.args.slice(1).forEach((a: any, i: number) => { ty = this.joinInt(ty, this.infer(a, t, scopes, ctx), i === 0 ? e.args[0] : null, a); });
      return ty;
    }
    if (name === "pow") {
      const [a, n] = e.args.map((x: any) => this.infer(x, "unknown", scopes, ctx));
      return family(n ?? "") === "float" ? "f64" : a ?? "unknown";
    }
    if (name === "dom_on") {
      if (e.args[0]) this.infer(e.args[0], "str", scopes, ctx);
      if (e.args[1]) this.infer(e.args[1], "str", scopes, ctx);
      if (e.args[2]) this.inferLambdaWith(e.args[2], ["Event"], scopes, ctx);
      for (let i = 3; i < e.args.length; i++) this.infer(e.args[i], "unknown", scopes, ctx);
      return "()";
    }
    // ---- Hattele reactive UI framework builtins ----
    if (name === "signal" || name === "state") {
      const t = e.args[0] ? this.infer(e.args[0], "unknown", scopes, ctx) : "unknown";
      return `Signal<${t}>`;
    }
    if (name === "computed") {
      const t = e.args[0] ? this.inferLambdaWith(e.args[0], [], scopes, ctx) : "unknown";
      return `Signal<${t}>`;
    }
    if (name === "effect") {
      if (e.args[0]) this.inferLambdaWith(e.args[0], [], scopes, ctx);
      return "Effect";
    }
    if (name === "use_effect") {
      if (e.args[0]) this.inferLambdaWith(e.args[0], [], scopes, ctx);
      return "()";
    }
    if (name === "batch") {
      if (e.args[0]) this.inferLambdaWith(e.args[0], [], scopes, ctx);
      return "()";
    }
    if (name === "untracked") {
      return e.args[0] ? this.inferLambdaWith(e.args[0], [], scopes, ctx) : "unknown";
    }
    if (name === "el") {
      if (e.args[0]) this.infer(e.args[0], "str", scopes, ctx);
      if (e.args[1]) this.infer(e.args[1], "Map<str, str>", scopes, ctx);
      if (e.args[2]) this.infer(e.args[2], "Vec<View>", scopes, ctx);
      return "View";
    }
    if (name === "text") {
      if (e.args[0]) this.infer(e.args[0], "str", scopes, ctx);
      return "View";
    }
    if (name === "fragment") {
      if (e.args[0]) this.infer(e.args[0], "Vec<View>", scopes, ctx);
      return "View";
    }
    if (name === "when") {
      if (e.args[0]) this.infer(e.args[0], "bool", scopes, ctx);
      if (e.args[1]) this.inferLambdaWith(e.args[1], [], scopes, ctx);
      return "View";
    }
    if (name === "on") {
      if (e.args[0]) this.infer(e.args[0], "View", scopes, ctx);
      if (e.args[1]) this.infer(e.args[1], "str", scopes, ctx);
      if (e.args[2]) this.inferLambdaWith(e.args[2], ["Event"], scopes, ctx);
      for (let i = 3; i < e.args.length; i++) this.infer(e.args[i], "unknown", scopes, ctx);
      return "View";
    }
    if (name === "each" || name === "each_keyed") {
      const at = e.args[0] ? this.infer(e.args[0], "Vec<unknown>", scopes, ctx) : "unknown";
      const elem = baseType(at) === "Vec" ? (typeArgsOf(at)[0] ?? "unknown") : "unknown";
      if (name === "each") {
        if (e.args[1]) this.inferLambdaWith(e.args[1], [elem], scopes, ctx);
      } else {
        if (e.args[1]) this.inferLambdaWith(e.args[1], [elem], scopes, ctx);
        if (e.args[2]) this.inferLambdaWith(e.args[2], [elem], scopes, ctx);
      }
      return "View";
    }
    if (name === "field") {
      if (e.args[0]) this.infer(e.args[0], "Signal<str>", scopes, ctx);
      if (e.args[1]) this.infer(e.args[1], "Map<str, str>", scopes, ctx);
      return "View";
    }
    if (name === "number_field") {
      if (e.args[0]) this.infer(e.args[0], "Signal<i64>", scopes, ctx);
      if (e.args[1]) this.infer(e.args[1], "Map<str, str>", scopes, ctx);
      return "View";
    }
    if (name === "checkbox") {
      if (e.args[0]) this.infer(e.args[0], "Signal<bool>", scopes, ctx);
      if (e.args[1]) this.infer(e.args[1], "Map<str, str>", scopes, ctx);
      return "View";
    }
    if (name === "select_field") {
      if (e.args[0]) this.infer(e.args[0], "Signal<str>", scopes, ctx);
      if (e.args[1]) this.infer(e.args[1], "Vec<str>", scopes, ctx);
      if (e.args[2]) this.infer(e.args[2], "Map<str, str>", scopes, ctx);
      return "View";
    }
    if (name === "ev_value" || name === "ev_key" || name === "ev_target") {
      if (e.args[0]) this.infer(e.args[0], "Event", scopes, ctx);
      return "str";
    }
    if (name === "ev_checked") {
      if (e.args[0]) this.infer(e.args[0], "Event", scopes, ctx);
      return "bool";
    }
    if (name === "ev_prevent") {
      if (e.args[0]) this.infer(e.args[0], "Event", scopes, ctx);
      return "()";
    }
    if (name === "style") {
      if (e.args[0]) this.infer(e.args[0], "str", scopes, ctx);
      return "View";
    }
    if (name === "scoped") {
      if (e.args[0]) this.infer(e.args[0], "str", scopes, ctx);
      if (e.args[1]) this.infer(e.args[1], "str", scopes, ctx);
      if (e.args[2]) this.infer(e.args[2], "Vec<View>", scopes, ctx);
      return "View";
    }
    if (name === "route") {
      if (e.args[0]) this.infer(e.args[0], "str", scopes, ctx);
      if (e.args[1]) this.inferLambdaWith(e.args[1], ["Map<str, str>"], scopes, ctx);
      return "Route";
    }
    if (name === "router") {
      if (e.args[0]) this.infer(e.args[0], "Vec<Route>", scopes, ctx);
      return "View";
    }
    if (name === "link") {
      if (e.args[0]) this.infer(e.args[0], "str", scopes, ctx);
      if (e.args[1]) this.infer(e.args[1], "Map<str, str>", scopes, ctx);
      if (e.args[2]) this.infer(e.args[2], "Vec<View>", scopes, ctx);
      return "View";
    }
    if (name === "navigate") {
      if (e.args[0]) this.infer(e.args[0], "str", scopes, ctx);
      return "()";
    }
    if (name === "route_path") {
      e.args.forEach((a: any) => this.infer(a, "unknown", scopes, ctx));
      return "str";
    }
    if (name === "router_mode") {
      if (e.args[0]) this.infer(e.args[0], "str", scopes, ctx);
      return "()";
    }
    if (name === "query_fetch") {
      if (e.args[0]) this.infer(e.args[0], "str", scopes, ctx);
      if (e.args[1]) this.infer(e.args[1], "str", scopes, ctx);
      if (e.args[2]) this.infer(e.args[2], "str", scopes, ctx);
      return "Query<str>";
    }
    if (name === "query_json") {
      if (e.args[0]) this.infer(e.args[0], "str", scopes, ctx);
      return "Query<Json>";
    }
    if (name === "mount" || name === "hydrate") {
      if (e.args[0]) this.infer(e.args[0], "str", scopes, ctx);
      if (e.args[1]) this.inferLambdaWith(e.args[1], [], scopes, ctx);
      return "()";
    }
    if (name === "render_to_string") {
      if (e.args[0]) this.inferLambdaWith(e.args[0], [], scopes, ctx);
      return "str";
    }
    if (builtinRet[name] !== undefined) {
      const n = BUILTIN_ARITY[name];
      if (n !== undefined && e.args.length !== n) this.error(`function \`${name}\` takes ${n} argument${n === 1 ? "" : "s"} but ${e.args.length} supplied`, e.sp, "arity");
      e.args.forEach((a: any) => this.infer(a, "unknown", scopes, ctx));
      return builtinRet[name];
    }
    return null;
  }

  inferLambdaWith(closure: any, paramTys: string[], scopes: Map<string, VarInfo>[], ctx: any): string {
    if (closure.k !== "closure") { this.infer(closure, "unknown", scopes, ctx); return "unknown"; }
    const sc = new Map<string, VarInfo>();
    closure.params.forEach((p: any, i: number) => sc.set(p.name, { ty: this.known(p.ty ? typeStr(p.ty) : paramTys[i] ?? "unknown", p), mut: false }));
    scopes.push(sc);
    const bt = closure.body.k === "block" ? this.inferBlock(closure.body, "unknown", scopes, ctx) : this.infer(closure.body, "unknown", scopes, ctx);
    scopes.pop();
    closure._retTy = bt;
    return bt;
  }

  inferMethod(e: any, expected: string, scopes: Map<string, VarInfo>[], ctx: any): string {
    const ot = this.infer(e.obj, "unknown", scopes, ctx);
    return this.methodType(ot, e, scopes, ctx, expected);
  }

  methodType(ot: string, e: any, scopes: Map<string, VarInfo>[], ctx: any, expected = "unknown"): string {
    const name = e.name;
    const b = baseType(ot);
    const args = e.args ?? [];
    // inherent / trait methods on known types
    const table = this.methods.get(b);
    let sig: Sig | undefined = e._sig ?? e._dyn ?? table?.get(name);
    if (!sig) {
      // trait default methods
      for (const tname of this.traitImpls.get(b) ?? []) {
        const tsig = this.traits.get(tname)?.get(name);
        if (tsig?.node.body) { sig = tsig; break; }
      }
    }
    if (sig) {
      const argTys = args.map((a: any, i: number) => {
        const p = sig.params.filter((p: any) => !p.selfKind)[i];
        const pt2 = p?.ty ? typeStr(p.ty) : "unknown";
        const at = this.infer(a, pt2, scopes, ctx);
        if (p) this.expectType(pt2, at, a, `parameter \`${p.name}\` of \`${name}\``, [...sig!.generics, ...this.genericsOf(b), "Self"]);
        if (!pt2.startsWith("&")) this.markMoved(a, scopes);
        return at;
      });
      const expN = sig.params.filter((p: any) => !p.selfKind).length;
      if (args.length !== expN) this.error(`method \`${name}\` takes ${expN} argument${expN === 1 ? "" : "s"} but ${args.length} supplied`, e.sp, "arity");
      if (!e._dyn) e._sig = sig;
      const r = this.substFromSig(sig, argTys, ot);
      return sig.async ? `Future<${r}>` : r;
    }
    // native methods
    const native = this.nativeMethodType(ot, name, args, scopes, ctx, e);
    if (native !== null) return native;
    // unknown receiver (generic T): stay lenient
    if (family(ot) === "unknown" || isUnknown(ot)) {
      args.forEach((a: any) => this.infer(a, "unknown", scopes, ctx));
      return "unknown";
    }
    if (this.structs.has(b) || this.enums.has(b)) {
      this.error(`no method named \`${name}\` found for type \`${ot}\``, e.sp, "unknown-method");
    }
    args.forEach((a: any) => this.infer(a, "unknown", scopes, ctx));
    return "unknown";
  }

  nativeMethodType(ot: string, name: string, args: any[], scopes: Map<string, VarInfo>[], ctx: any, e: any): string | null {
    const b = baseType(ot);
    if (b === "Signal") {
      const tv = typeArgsOf(ot)[0] ?? "unknown";
      switch (name) {
        case "get": case "peek":
          args.forEach((a: any) => this.infer(a, "unknown", scopes, ctx));
          return tv;
        case "set":
          args.forEach((a: any, i: number) => this.infer(a, i === 0 ? tv : "unknown", scopes, ctx));
          return "()";
        case "update":
          if (args[0]) this.inferLambdaWith(args[0], [tv], scopes, ctx);
          args.slice(1).forEach((a: any) => this.infer(a, "unknown", scopes, ctx));
          return "()";
        default: return null;
      }
    }
    if (b === "Query") {
      const tv = typeArgsOf(ot)[0] ?? "unknown";
      args.forEach((a: any) => this.infer(a, "unknown", scopes, ctx));
      switch (name) {
        case "state": case "error": return "str";
        case "data": return tv;
        case "reload": return "()";
        default: return null;
      }
    }
    if (b === "Effect") {
      args.forEach((a: any) => this.infer(a, "unknown", scopes, ctx));
      if (name === "stop") return "()";
      return null;
    }
    if (b === "HashSet") {
      const elem = typeArgsOf(ot)[0] ?? "unknown";
      const inferArgsS = () => args.map((a: any) => this.infer(a, elem, scopes, ctx));
      switch (name) {
        case "insert": inferArgsS(); if (args[0]) this.fitValue(args[0], elem); return "bool";
        case "contains": inferArgsS(); return "bool";
        case "remove": inferArgsS(); return "bool";
        case "len": case "count": inferArgsS(); return "usize";
        case "is_empty": inferArgsS(); return "bool";
        case "clear": inferArgsS(); return "()";
        case "clone": inferArgsS(); return ot;
        case "iter": case "to_vec": inferArgsS(); return `Vec<${elem}>`;
        case "union": case "intersection": case "difference": inferArgsS(); return ot;
        default: return null;
      }
    }
    if (b === "Map") {
      const [mk, mv] = typeArgsOf(ot);
      const inferArgs2 = () => args.map((a: any, i: number) => this.infer(a, i === 0 ? (mk ?? "unknown") : i === 1 ? (mv ?? "unknown") : "unknown", scopes, ctx));
      switch (name) {
        case "new": inferArgs2(); return ot;
        case "insert": inferArgs2(); if (args[0]) this.fitValue(args[0], mk ?? "unknown"); if (args[1]) this.fitValue(args[1], mv ?? "unknown"); return `Option<${mv ?? "unknown"}>`;
        case "get": inferArgs2(); return `Option<${mv ?? "unknown"}>`;
        case "remove": inferArgs2(); return `Option<${mv ?? "unknown"}>`;
        case "contains_key": inferArgs2(); return "bool";
        case "keys": args.forEach((a: any) => this.infer(a, "unknown", scopes, ctx)); return `Vec<${mk ?? "unknown"}>`;
        case "values": args.forEach((a: any) => this.infer(a, "unknown", scopes, ctx)); return `Vec<${mv ?? "unknown"}>`;
        case "len": return "usize";
        case "is_empty": return "bool";
        case "clear": return "()";
        case "capacity": inferArgs2(); return "usize";
        case "reserve": inferArgs2(); return "()";
        case "shrink_to_fit": inferArgs2(); return "()";
        case "entry": inferArgs2(); return "unknown";
        default: return null;
      }
    }
    const elem = b === "Vec" ? (typeArgsOf(ot)[0] ?? "unknown") : ot.startsWith("[") ? (ot.slice(1, -1).split(";")[0].trim() || "unknown") : "unknown";
    const inferArgs = (exp?: string) => args.map((a: any) => this.infer(a, exp ?? "unknown", scopes, ctx));
    const inferLambda = (idx: number, paramTys: string[]) => {
      const a = args[idx];
      if (!a) return "unknown";
      return this.inferLambdaWith(a, paramTys, scopes, ctx);
    };
    switch (name) {
      case "len": case "count": inferArgs(); return "usize";
      case "is_empty": case "is_alphabetic": case "is_numeric": case "is_whitespace": case "is_ascii":
      case "starts_with": case "ends_with": case "contains": case "any": case "all": inferArgs(); return "bool";
      case "push": {
        const at = args[0] ? this.infer(args[0], b === "Vec" ? elem : "unknown", scopes, ctx) : "unknown";
        if (b === "Vec" && args[0]) this.expectType(elem, at, args[0], `\`push\` on ${ot}`, ctx.generics);
        return "()";
      }
      case "capacity": inferArgs(); return "usize";
      case "reserve": inferArgs("usize"); return "()";
      case "shrink_to_fit": case "clear": inferArgs(); return "()";
      case "dedup": inferArgs(); return "()";
      case "bytes": inferArgs(); return "Vec<i64>";
      case "pop": inferArgs(); return `Option<${elem}>`;
      case "insert": inferArgs(); if (args[1]) { this.infer(args[1], elem, scopes, ctx); this.fitValue(args[1], elem); } return "()";
      case "get": case "first": case "last": inferArgs(); return `Option<${elem}>`;
      case "iter": case "iter_mut": case "into_iter": case "cloned": case "copied": inferArgs(); return ot;
      case "collect": inferArgs(); return (e.turbo?.[0] ? this.resolveAlias(typeStr(e.turbo[0])) : ot === "range" ? "Vec<i64>" : ot);
      case "chars": inferArgs(); return "Vec<char>";
      case "split": case "split_whitespace": case "lines": inferArgs("str"); return "Vec<str>";
      case "trim": case "to_lowercase": case "to_uppercase": case "replace": case "repeat": case "to_string": case "as_str":
      case "join": inferArgs("str"); return "str";
      case "map": {
        const bt = inferLambda(0, [elem]);
        return `Vec<${bt}>`;
      }
      case "filter": inferLambda(0, [elem]); inferArgs(); return ot;
      case "enumerate": inferArgs(); return `Vec<(usize, ${elem})>`;
      case "zip": inferArgs(); return "unknown";
      case "fold": {
        const initTy = args[0] ? this.infer(args[0], "unknown", scopes, ctx) : "unknown";
        if (args[1]) this.inferLambdaWith(args[1], [initTy, elem], scopes, ctx);
        for (let i = 2; i < args.length; i++) this.infer(args[i], "unknown", scopes, ctx);
        return initTy;
      }
      case "reduce": case "min_by": case "max_by": inferLambda(0, [elem, elem]); return `Option<${elem}>`;
      case "sum": inferArgs(); return elem === "unknown" ? "i64" : elem;
      case "find": inferLambda(0, [elem]); return `Option<${elem}>`;
      case "min": case "max": {
        if (b === "Vec" || ot.startsWith("[")) { inferArgs(); return `Option<${elem}>`; }
        const at = inferArgs(ot)[0];
        return at === undefined ? ot : this.joinInt(ot, at, e.obj, args[0]);
      }
      case "sort": case "sort_by": case "reverse": case "retain": {
        if (args[0]) inferLambda(0, [elem, elem]);
        for (let i = 1; i < args.length; i++) this.infer(args[i], "unknown", scopes, ctx);
        return "()";
      }
      case "abs": case "signum": inferArgs(); return ot;
      case "sqrt": case "floor": case "ceil": case "round": case "trunc": case "sin": case "cos": case "tan": case "ln": case "exp": inferArgs(); return "f64";
      case "pow": inferArgs(); return ot;
      case "wrapping_add": case "wrapping_sub": case "wrapping_mul": case "wrapping_div": case "wrapping_rem":
      case "saturating_add": case "saturating_sub": case "saturating_mul": case "saturating_div":
        inferArgs(ot); return ot;
      case "powi": case "powf": inferArgs(); return family(ot) === "int" ? "f64" : ot;
      case "clone": inferArgs(); return ot;
      case "parse": {
        inferArgs();
        const turbo = e.turbo?.[0] ? typeStr(e.turbo[0]) : "unknown";
        return `Result<${turbo}, str>`;
      }
      case "unwrap": inferArgs(); return b === "Option" || b === "Result" ? (typeArgsOf(ot)[0] ?? "unknown") : "unknown";
      case "expect": inferArgs(); return b === "Option" || b === "Result" ? (typeArgsOf(ot)[0] ?? "unknown") : "unknown";
      case "is_some": case "is_none": case "is_ok": case "is_err": inferArgs(); return "bool";
      case "ok": inferArgs(); return `Option<${typeArgsOf(ot)[0] ?? "unknown"}>`;
      case "to_owned": inferArgs(); return ot;
      case "cmp": inferArgs(ot); return "i64";
      case "partial_cmp": inferArgs(ot); return "Option<i64>";
      case "to_vec": inferArgs(); return ot.startsWith("[") ? `Vec<${elem}>` : ot;
      case "as_slice": inferArgs(); return ot;
      case "repeat_str": inferArgs(); return "str";
      case "gcd": case "lcm": inferArgs(ot); return ot;
      case "clamp": inferArgs(ot); return ot;
      case "rem_euclid": case "div_euclid": inferArgs(ot); return ot;
      default: return null;
    }
  }

  inferStructLit(e: any, scopes: Map<string, VarInfo>[], ctx: any): string {
    const name = e._struct ?? e.path[e.path.length - 1];
    // enum struct-variant literal: Enum::Variant { ... }
    const prefix0 = e._enum ?? null;
    if (prefix0 && this.enums.has(prefix0) && this.enums.get(prefix0)!.has(name)) {
      const def = this.enums.get(prefix0)!.get(name)!;
      const seen0 = new Set<string>();
      for (const f of e.fields) {
        seen0.add(f.name);
        const ft = def.structFields?.get(f.name);
        if (ft === undefined) {
          this.error(`unknown field \`${f.name}\` for variant \`${prefix0}::${name}\``, f.sp, "unknown-field");
          this.infer(f.value, "unknown", scopes, ctx);
        } else {
        const vt = this.infer(f.value, ft, scopes, ctx);
        this.expectType(ft, vt, f.value ?? f, `field \`${f.name}\` of \`${name}\``, [...this.genericsOf(name), ...this.genericsOf(e.path[e.path.length - 2])]);
        this.markMoved(f.value, scopes);
      }
      }
      for (const fname of def.structFields?.keys() ?? []) {
        if (!seen0.has(fname)) this.error(`missing field \`${fname}\` in \`${prefix0}::${name}\` literal`, e.sp, "missing-field");
      }
      return prefix0;
    }
    const sdef = this.structs.get(name);
    if (!sdef) {
      // tuple struct construction looks like a call; unknown struct literal is an error
      this.error(`unknown struct \`${name}\``, e.sp, "unknown-struct");
      for (const f of e.fields) this.infer(f.value, "unknown", scopes, ctx);
      return name;
    }
    const seen = new Set<string>();
    for (const f of e.fields) {
      seen.add(f.name);
      const ft = sdef.fields.get(f.name);
      if (ft === undefined) {
        if (sdef.tupleFields && /^\d+$/.test(f.name)) this.infer(f.value, sdef.tupleFields[parseInt(f.name, 10)] ?? "unknown", scopes, ctx);
        else {
          this.error(`unknown field \`${f.name}\` for struct \`${name}\``, f.sp, "unknown-field");
          this.infer(f.value, "unknown", scopes, ctx);
        }
      } else {
        const vt = this.infer(f.value, ft, scopes, ctx);
        this.expectType(ft, vt, f.value ?? f, `field \`${f.name}\` of \`${name}\``, [...this.genericsOf(name), ...this.genericsOf(e.path[e.path.length - 2])]);
        this.markMoved(f.value, scopes);
      }
    }
    for (const fname of sdef.fields.keys()) {
      if (!seen.has(fname)) this.error(`missing field \`${fname}\` in \`${name}\` literal`, e.sp, "missing-field");
    }
    return name;
  }

  warnUnused(scope: Map<string, VarInfo>) {
    for (const [name, v] of scope) {
      if (!v.used && !name.startsWith("_") && name !== "self" && v.sp) {
        this.warn("unused variable " + name, v.sp, "unused-variable");
      }
    }
  }

  inferBlock(block: any, expected: string, scopes: Map<string, VarInfo>[], ctx: any): string {
    scopes.push(new Map());
    const blockScope = scopes[scopes.length - 1];
    let diverges = false;
    for (const st of block.stmts) {
      if (st.k === "let") {
        const annot = st.ty ? this.resolveAlias(typeStr(st.ty)) : "unknown";
        const it = st.init ? this.infer(st.init, annot, scopes, ctx) : annot;
        if (st.init && annot !== "unknown") this.expectType(annot, it, st.init, "this binding", ctx.generics);
        if (st.init?.k === "name") this.markMoved(st.init, scopes);
        const bindTy = annot !== "unknown" ? annot : it;
        this.bindPattern(st.pat, bindTy, scopes, st.sp, st.init ? this.taintOf(st.init, scopes) : false);
        const own = blockScope.get(st.pat.name);
        if (own) own.own = true;
        if (st.secret) {
          for (const nm of patternNames(st.pat)) {
            const vv = this.lookup(scopes, nm);
            if (vv) vv.secret = true;
          }
        }
        st._ty = bindTy;
        if (it === "never") diverges = true;
      } else if (st.k === "exprstmt") {
        const et = this.infer(st.expr, "unknown", scopes, ctx);
        if (et === "never") diverges = true;
      } else if (st.k === "return" || st.k === "break" || st.k === "continue") {
        diverges = true;
        this.infer(st, "unknown", scopes, ctx);
      } else {
        this.infer(st, "unknown", scopes, ctx);
      }
    }
    let tt = "()";
    if (block.tail) {
      tt = block.tail.k === "let" ? "()" : this.infer(block.tail, expected, scopes, ctx);
    } else if (diverges) tt = "never";
    this.warnUnused(blockScope);
    scopes.pop();
    block._ty = tt;
    return tt;
  }

  unify(a: string, b: string, e: any): string {
    if (a === b) return a;
    if (a === "never") return b;
    if (b === "never") return a;
    if (a === "unknown") return b;
    if (b === "unknown") return a;
    const fa = family(a), fb = family(b);
    if (fa === "int" && fb === "int") return "i64";
    if (fa === "float" && fb === "float") return "f64";
    if ((fa === "float" && fb === "int" && b === "i64") || (fb === "float" && fa === "int" && a === "i64")) return "f64";
    if (fa !== fb) {
      this.warn(`branches have incompatible types (${a} vs ${b}); assuming ${a}`, e.sp, "branch-type");
      return a;
    }
    if (baseType(a) === baseType(b)) return a;
    this.warn(`branches have incompatible types (${a} vs ${b}); assuming ${a}`, e.sp, "branch-type");
    return a;
  }

  inferIf(e: any, expected: string, scopes: Map<string, VarInfo>[], ctx: any): string {
    const ct = this.infer(e.cond, "bool", scopes, ctx);
    if (family(ct) === "int" || family(ct) === "float") this.error("if condition must be bool", e.cond.sp, "cond-type");
    const snap0 = this.cloneScopes(scopes);
    const tt = this.inferBlock(e.then, expected, scopes, ctx);
    const thenSnap = this.cloneScopes(scopes);
    this.restoreScopes(scopes, snap0);
    // what a branch moves matters only if the code after the `if` can follow it
    if (!e.els) {
      if (tt !== "never") this.mergeMoved(scopes, [thenSnap]);
      return "()";
    }
    const et = e.els.k === "if" ? this.infer(e.els, expected, scopes, ctx) : this.inferBlock(e.els, expected, scopes, ctx);
    const elseSnap = this.cloneScopes(scopes);
    this.restoreScopes(scopes, snap0);
    this.mergeMoved(scopes, [...(tt === "never" ? [] : [thenSnap]), ...(et === "never" ? [] : [elseSnap])]);
    const u = this.unify(tt, et, e);
    return expected !== "unknown" && family(expected) !== "unknown" ? this.typesCompatible(expected, u) ? expected : u : u;
  }

  inferMatch(e: any, expected: string, scopes: Map<string, VarInfo>[], ctx: any): string {
    const st = this.infer(e.scrut, "unknown", scopes, ctx);
    const matchSnap0 = this.cloneScopes(scopes);
    const matchSnaps: Map<string, VarInfo>[][] = [];
    let result = e.arms.length ? "never" : "unknown";
    let hasWild = false;
    const covered = new Set<string>();
    for (const arm of e.arms) {
      for (const pat of arm.pats) {
        if (pat.k === "pwild") hasWild = true;
        if (pat.k === "pname" && (pat.name === "_" )) hasWild = true;
        if (pat.k === "pname_or_variant") {
          const f = this.findVariant(pat.name);
          if (f && (f.def.fields?.length ?? 0) === 0 && /^[A-Z]/.test(pat.name)) covered.add(pat.name);
        }
        if (pat.k === "pvariant" || pat.k === "pstruct") covered.add(pat.path[pat.path.length - 1]);
        if (pat.k === "plit" && pat.litKind === "bool") covered.add(String(pat.v));
        if (pat.k === "prange") hasWild = false;
        // validate variant exists for enum scrutinees
        const vname = pat.k === "pvariant" || pat.k === "pstruct" ? pat.path[pat.path.length - 1] : pat.k === "pname_or_variant" ? pat.name : null;
        if (vname && this.enums.has(baseType(st))) {
          if (!this.enums.get(baseType(st))!.has(vname) && !this.findVariant(vname)) {
            this.error(`no variant \`${vname}\` on type \`${baseType(st)}\``, pat.sp, "unknown-variant");
          }
        }
      }
      scopes.push(new Map());
      for (const pat of arm.pats) this.bindPattern(pat, st, scopes, pat.sp, this.taintOf(e.scrut, scopes));
      if (arm.guard) {
        const gt = this.infer(arm.guard, "bool", scopes, ctx);
        if (family(gt) === "int" || family(gt) === "float") this.error("match guard must be bool", arm.guard.sp, "cond-type");
      }
      const bt = arm.body.k === "block" ? this.inferBlock(arm.body, expected, scopes, ctx) : this.infer(arm.body, expected, scopes, ctx);
      scopes.pop();
      if (bt !== "never") matchSnaps.push(this.cloneScopes(scopes));
      this.restoreScopes(scopes, matchSnap0);
      result = this.unify(result, bt, arm.body);
    }
    const b = baseType(st);
    if (this.enums.has(b) && !hasWild) {
      const all = [...this.enums.get(b)!.keys()];
      const missing = all.filter((v) => !covered.has(v));
      if (missing.length) this.error(`non-exhaustive match on \`${b}\`: missing pattern${missing.length === 1 ? "" : "s"} ${missing.join(", ")}`, e.sp, "non-exhaustive");
    }
    if (b === "bool" && !hasWild && !(covered.has("true") && covered.has("false"))) {
      this.error("non-exhaustive match on `bool`", e.sp, "non-exhaustive");
    }
    if (e.arms.length === 0) this.warn("empty match", e.sp, "empty-match");
    this.mergeMoved(scopes, matchSnaps);
    // unreachable-arm warning: arms after a catch-all can never match
    {
      let seenCatchAll = false;
      for (const arm of e.arms) {
        if (seenCatchAll) this.warn("unreachable pattern arm", arm.body.sp ?? arm.sp, "unreachable-arm");
        for (const pat of arm.pats) {
          if (pat.k === "pwild") seenCatchAll = true;
          else if (pat.k === "pname" && pat.name === "_") seenCatchAll = true;
          else if (pat.k === "pname_or_variant") {
            const f = this.findVariant(pat.name);
            const isUnit = f && (f.def.fields?.length ?? 0) === 0 && /^[A-Z]/.test(pat.name);
            if (!isUnit) seenCatchAll = true;
          }
        }
      }
    }
    return result;
  }

  inferMacro(e: any, expected: string, scopes: Map<string, VarInfo>[], ctx: any): string {
    const name = e.name.replace(/^debug_assert/, "assert");
    if (name === "println" || name === "print" || name === "eprintln" || name === "eprint") {
      e.args.forEach((a: any, i: number) => {
        this.infer(a, i === 0 ? "str" : "unknown", scopes, ctx);
        if (i > 0 && this.secretOf(a, scopes)) this.warn("secret value printed to output", a.sp, "secret-print");
      });
      return "()";
    }
    if (name === "assert_eq" || name === "assert_ne") {
      const lt = e.args[0] ? this.infer(e.args[0], "unknown", scopes, ctx) : "unknown";
      if (e.args[1]) this.infer(e.args[1], lt, scopes, ctx);
      if (e.args[2]) this.infer(e.args[2], "str", scopes, ctx);
      return "()";
    }
    if (name === "assert") {
      if (e.args[0]) {
        const t = this.infer(e.args[0], "bool", scopes, ctx);
        if (family(t) === "int" || family(t) === "float") this.error("assert! condition must be bool", e.args[0].sp, "assert-type");
      }
      e.args.slice(1).forEach((a: any) => this.infer(a, "unknown", scopes, ctx));
      return "()";
    }
    if (["panic", "todo", "unreachable", "unimplemented"].includes(name)) {
      e.args.forEach((a: any) => this.infer(a, "unknown", scopes, ctx));
      return "never";
    }
    if (name === "vec") {
      let elem = this.intElem(expected) ?? "unknown";
      for (const a of e.args) {
        const t = this.infer(a, elem, scopes, ctx);
        if (elem === "unknown") elem = t;
        else if (family(t) === "int" || t === "unknown") this.fitValue(a, elem);
        else if (this.intElem(expected)) this.expectType(elem, t, a, "this element");
      }
      return `Vec<${elem}>`;
    }
    if (name === "format") {
      e.args.forEach((a: any, i: number) => this.infer(a, i === 0 ? "str" : "unknown", scopes, ctx));
      return "str";
    }
    if (name === "dbg") {
      e.args.forEach((a: any) => this.infer(a, "unknown", scopes, ctx));
      return e.args[0]?._ty ?? "unknown";
    }
    e.args.forEach((a: any) => this.infer(a, "unknown", scopes, ctx));
    return "unknown";
  }

  // ================= verification (interval analysis) =================
  /** The value of a constant expression, computed as the program would; null when that is not certain. */
  constEval(e: any, busy = new Set<any>()): number | null {
    if (!e) return null;
    const exact = (v: number) => (Number.isInteger(v) && Number.isSafeInteger(v) ? v : null);
    switch (e.k) {
      case "lit": return e.litKind === "int" || e.litKind === "float" ? e.v : null;
      case "name": case "path": {
        const c = e._const;
        if (!c || busy.has(c)) return null;
        busy.add(c);
        const v = this.constEval(c.value, busy);
        busy.delete(c);
        return v;
      }
      case "unary": {
        const flips = flipped(e), v = e.op === "-" || flips !== null ? this.constEval(e.expr, busy) : null;
        if (v === null) return null;
        return flips !== null ? exact(flips - v) : v === 0 && family(e._ty ?? "") !== "float" ? 0 : -v;
      }
      case "cast": {
        const v = this.constEval(e.expr, busy), to = this.resolveAlias(typeStr(e.ty)), range = INT_RANGES[to];
        if (v === null) return null;
        if (family(to) === "float") return to === "f32" ? null : v;
        const whole = Math.trunc(v);
        return range && whole >= range.lo && whole <= range.hi ? exact(whole + 0) : null;
      }
      case "binary": {
        const a = this.constEval(e.l, busy), b = this.constEval(e.r, busy);
        if (a === null || b === null) return null;
        const fl = family(e.l._ty ?? "unknown"), fr = family(e.r._ty ?? "unknown");
        if (fl === "float" && fr === "float") return e.op === "+" ? a + b : e.op === "-" ? a - b : e.op === "*" ? a * b : e.op === "/" && b !== 0 ? a / b : null;
        if (fl !== "int" || fr !== "int") return null;
        switch (e.op) {
          case "+": return exact(a + b);
          case "-": return exact(a - b);
          case "*": return exact(a * b);
          case "/": return b === 0 ? null : exact(Math.trunc(a / b) + 0);
          case "%": return b === 0 ? null : exact((a % b) + 0);
          case "<<": return b < 0 || b > 62 ? null : exact(a * 2 ** b);
          case ">>": return b < 0 || b > 62 ? null : exact(Math.floor(a / 2 ** b));
          case "&": return exact(Number(BigInt(a) & BigInt(b)));
          case "|": return exact(Number(BigInt(a) | BigInt(b)));
          case "^": return exact(Number(BigInt(a) ^ BigInt(b)));
        }
      }
    }
    return null;
  }

  private oblige(fn: string, kind: string, msg: string, sp: any, status: Obligation["status"]) { this.obligations.push({ kind, fn, msg, ...placeOf(sp), status }); }
  /** Does the function, or the whole program, have this attribute? */
  private promises = (node: any, attr: string): boolean => [...(this.program.crateAttrs ?? []), ...(node.attrs ?? [])].some((a: string) => a === attr);

  verifyFn(node: any, owner: string) {
    // whether a `#[total]` function ends also depends on others: `verifyWholes` says it
    const total = this.promises(node, "total");
    if (node.body) verifyFlow(this, node, { add: (kind, msg, sp, status) => { if (!total || kind !== "termination") this.oblige(node.name, kind, msg, sp, status); } });
  }

  /** The bodies that a call of the trait method `name` on a `dyn` value may run. */
  implementations(name: string): any[] {
    return [...(this.program.dynMethods as Map<string, any>)].flatMap(([key, node]) => (key.endsWith(`::${name}`) ? [node] : []));
  }

  /**
   * What a function promises together with all functions that it may run, so it is never a cached answer.
   * `#[never_panics]`: everything is proved that has to be proved in them, and nothing else in them can
   * stop the program. Running out of memory or of stack is not looked at.
   * `#[total]`: every loop in them ends, and each call that can lead back to its function makes a measure
   * smaller that cannot go below zero.
   */
  verifyWholes(): void {
    const memo = <T>(make: (node: any) => T) => { const known = new Map<any, T>(); return (node: any): T => { if (!known.has(node)) known.set(node, make(node)); return known.get(node)!; }; };
    const reason = (why: string, sp: any, node: any) => `${why} (${lineText(sp ?? node.sp ?? {})})`;
    const look = memo((node) => {
      let panics: string | null = null;
      const calls = new Set<any>(), may = (why: string, sp: any) => { panics ??= reason(why, sp, node); };
      if (node.body) verifyFlow(this, node, { add: (kind, msg, sp, status) => { if (status !== "proved" && kind !== "termination") may(msg, sp); }, stops: { may, calls: (f) => calls.add(f) } });
      return { panics: panics as string | null, calls };
    });
    /** The function and those that it may run, the nearest first. */
    const runs = memo((node) => { const all = new Set([node]); for (const f of all) for (const g of look(f).calls) all.add(g); return all; });
    const ends = (node: any, add: (msg: string, sp: any, status: Obligation["status"]) => void) => {
      if (node.body) verifyFlow(this, node, { again: (f) => runs(f).has(node), add: (kind, msg, sp, status) => { if (kind === "termination") add(msg, sp, status); } });
    };
    const endless = memo((node) => { let why: string | null = null; ends(node, (msg, sp, status) => { if (status !== "proved") why ??= reason(msg, sp, node); }); return why as string | null; });
    const nearest = (node: any, of: Set<any>, why: (f: any) => string | null): string | null => {
      for (const f of of) { const own = why(f); if (own) return f === node ? own : `it runs \`${f.name}\`, and there ${own}`; }
      return null;
    };
    this.answer(({ node }) => {
      if (this.promises(node, "never_panics")) {
        const why = nearest(node, runs(node), (f) => look(f).panics);
        this.oblige(node.name, "never-panics", why ? `may panic: ${why}` : "function provably does not panic", node.sp, why ? "unknown" : "proved");
      }
      if (this.promises(node, "total")) {
        ends(node, (msg, sp, status) => this.oblige(node.name, "termination", msg, sp, status));
        const others = new Set(runs(node));
        others.delete(node);
        const why = nearest(node, others, endless);
        if (others.size) this.oblige(node.name, "termination", why ? `may not end: ${why}` : "everything that it runs provably ends", node.sp, why ? "unknown" : "proved");
      }
    });
  }

  /** Interval of `e`; a value of an integer type is one that the type has. */
  evalInterval(e: any, env: Map<string, Interval>, lenMap: Map<string, Interval>, excl: Map<string, Set<number>>): Interval {
    const iv = this.evalIntervalOf(e, env, lenMap, excl);
    const fit = e?._fit ? INT_RANGES[e._fit] : null;
    if (!fit) return iv;
    // The value was range-checked, so execution only continues inside the range.
    const lo = Math.max(iv.lo, fit.lo), hi = Math.min(iv.hi, fit.hi);
    return lo <= hi ? { lo, hi } : { ...fit };
  }
  private evalIntervalOf(e: any, env: Map<string, Interval>, lenMap: Map<string, Interval>, excl: Map<string, Set<number>>): Interval {
    const v = this.rawInterval(e, env, lenMap, excl);
    const isValue = e && e.k !== "binary" && e.k !== "unary" && e.k !== "lit";
    if (!isValue || typeof e._ty !== "string") return v;
    const ty = baseType(e._ty.replace(/^&mut\s+|^&/, "")), range = INT_RANGES[ty === "int" ? "i64" : ty];
    if (!range) return v;
    const lo = Math.max(v.lo, range.lo), hi = Math.min(v.hi, range.hi);
    return lo <= hi ? { lo, hi } : { ...range };
  }

  private rawInterval(e: any, env: Map<string, Interval>, lenMap: Map<string, Interval>, excl: Map<string, Set<number>>): Interval {
    const W: Interval = { lo: -Infinity, hi: Infinity };
    if (!e) return W;
    switch (e.k) {
      case "lit": {
        return (e.litKind === "int" || e.litKind === "float") && Number.isFinite(e.v) ? { lo: e.v, hi: e.v } : W;
      }
      case "name": case "path": {
        const cv = e._const ? this.constEval(e) : null;
        return cv !== null ? { lo: cv, hi: cv } : (e.k === "name" && env.get(varId(e))) || W;
      }
      case "unary": {
        const x = this.evalInterval(e.expr, env, lenMap, excl);
        const flips = flipped(e);
        if (e.op === "-") return { lo: -x.hi, hi: -x.lo };
        if (e.op === "*") return x;
        return flips === null ? W : { lo: flips - x.hi, hi: flips - x.lo };
      }
      case "cast": {
        const x = this.evalInterval(e.expr, env, lenMap, excl);
        const to = this.resolveAlias(typeStr(e.ty)), range = INT_RANGES[to];
        if (!range) return to === "f64" ? x : W;
        // int casts truncate, then wrap: outside the target range nothing is known but the range itself
        const lo = Math.trunc(x.lo), hi = Math.trunc(x.hi);
        return lo >= range.lo && hi <= range.hi ? { lo, hi } : { ...range };
      }
      case "binary": {
        const a = this.evalInterval(e.l, env, lenMap, excl);
        const b = this.evalInterval(e.r, env, lenMap, excl);
        switch (e.op) {
          case "+": return { lo: a.lo + b.lo, hi: a.hi + b.hi };
          case "-": return { lo: a.lo - b.hi, hi: a.hi - b.lo };
          case "*": {
            const all = [a.lo * b.lo, a.lo * b.hi, a.hi * b.lo, a.hi * b.hi], ps = all.filter((x) => !Number.isNaN(x));
            if (!ps.length || (ps.length < all.length && !isInt(e))) return W; // 0.0 * infinity is NaN
            return { lo: Math.min(...ps), hi: Math.max(...ps) };
          }
          case "/": {
            if (b.lo > 0 || b.hi < 0) {
              const qs = [a.lo / b.lo, a.lo / b.hi, a.hi / b.lo, a.hi / b.hi], lo = Math.min(...qs), hi = Math.max(...qs);
              return isInt(e) ? { lo: Math.trunc(lo), hi: Math.trunc(hi) } : { lo, hi };
            }
            return W;
          }
          case "%": {
            if (a.lo === a.hi && b.lo === b.hi && b.lo !== 0) return { lo: a.lo % b.lo, hi: a.lo % b.lo };
            if (b.lo > 0 || b.hi < 0) {
              // the sign of the left side, smaller than the right side, and never further from zero than the left side
              const m = Math.max(Math.abs(b.lo), Math.abs(b.hi)) - (isInt(e) ? 1 : 0);
              if (!isInt(e) && !(Number.isFinite(a.lo) && Number.isFinite(a.hi))) return W;
              return { lo: a.lo >= 0 ? 0 : Math.max(-m, a.lo), hi: a.hi <= 0 ? 0 : Math.min(m, a.hi) };
            }
            return W;
          }
          case "<<": {
            if (b.lo < 0) return W;
            // Exact shift-as-multiply bounds (JS << is 32-bit and wraps — never use it here).
            const pLo = 2 ** Math.floor(b.lo);
            const pHi = 2 ** Math.floor(b.hi);
            const ps = [a.lo * pLo, a.lo * pHi, a.hi * pLo, a.hi * pHi].filter((x) => !Number.isNaN(x));
            if (!ps.length) return W;
            return { lo: Math.min(...ps), hi: Math.max(...ps) };
          }
          case ">>": {
            if (b.lo < 0) return W;
            // Arithmetic shift = floor(a / 2^k); clamp k at 62 (within the exact-integer
            // envelope a huge shift saturates to 0/-1, which clamping reproduces).
            const kLo = Math.min(62, Math.floor(b.lo));
            const kHi = Math.min(62, Math.floor(b.hi));
            const ps = [a.lo / 2 ** kLo, a.lo / 2 ** kHi, a.hi / 2 ** kLo, a.hi / 2 ** kHi].filter((x) => !Number.isNaN(x));
            if (!ps.length) return W;
            return { lo: Math.floor(Math.min(...ps)), hi: Math.floor(Math.max(...ps)) };
          }
          case "&": case "|": case "^": return W;
          default: return { lo: 0, hi: 1 };
        }
      }
      case "call": case "method": {
        const args: any[] = e.k === "method" ? [e.obj, ...e.args] : e.args, x = args[0];
        switch (builtinOf(e)) {
          case "len": {
            const n = exprLenKey(x) === null ? fixedLen(x) : null;
            return n !== null ? { lo: n, hi: n } : lenMap.get(exprLenKey(x) ?? "") ?? { lo: 0, hi: Infinity };
          }
          case "abs": {
            const v = this.evalInterval(x, env, lenMap, excl);
            if (!isInt(x) && noBounds(v)) return W;
            return v.lo >= 0 ? v : v.hi <= 0 ? { lo: -v.hi, hi: -v.lo } : { lo: 0, hi: Math.max(-v.lo, v.hi) };
          }
          case "min": case "max": {
            if (args.length < 2) return W;
            const ivs = args.map((a) => this.evalInterval(a, env, lenMap, excl));
            if (ivs.some((v, i) => Number.isNaN(v.lo) || Number.isNaN(v.hi) || (!isInt(args[i]) && noBounds(v)))) return W;
            const pick = builtinOf(e) === "min" ? Math.min : Math.max;
            return { lo: pick(...ivs.map((v) => v.lo)), hi: pick(...ivs.map((v) => v.hi)) };
          }
          default: return W;
        }
      }
      case "field": return e._whole ? this.evalInterval(e.obj, env, lenMap, excl) : W;
      case "index": {
        // elements of a known constant array
        if (e.obj.k === "array") {
          const idx = this.constEval(e.idx);
          if (idx !== null && e.obj.elems[idx]) return this.evalInterval(e.obj.elems[idx], env, lenMap, excl);
        }
        return W;
      }
      case "tuple": return W;
      case "if": {
        // branches with statements may shadow or change what the tail reads
        if (e.then?.stmts?.length || e.els?.stmts?.length) return W;
        const a = this.evalInterval(e.then?.tail ?? e.then, env, lenMap, excl);
        const b = e.els ? this.evalInterval(e.els.k === "if" ? e.els : (e.els.tail ?? e.els), env, lenMap, excl) : W;
        return { lo: Math.min(a.lo, b.lo), hi: Math.max(a.hi, b.hi) };
      }
      default: return W;
    }
  }

  evalBoolInterval(e: any, env: Map<string, Interval>, lenMap: Map<string, Interval>, excl: Map<string, Set<number>>, rels: RelAssumption[] = []): Tri {
    if (!e) return null;
    if (e.k === "binary") {
      if (e.op === "&&") {
        const a = this.evalBoolInterval(e.l, env, lenMap, excl, rels);
        const b = this.evalBoolInterval(e.r, env, lenMap, excl, rels);
        if (a === false || b === false) return false;
        if (a === true && b === true) return true;
        return null;
      }
      if (e.op === "||") {
        const a = this.evalBoolInterval(e.l, env, lenMap, excl, rels);
        const b = this.evalBoolInterval(e.r, env, lenMap, excl, rels);
        if (a === true || b === true) return true;
        if (a === false && b === false) return false;
        return null;
      }
      if (["<", "<=", ">", ">=", "==", "!="].includes(e.op)) {
        const rel = relationalEntails(e.op, e.l, e.r, rels);
        if (rel !== null) return rel;
        const a = this.evalInterval(e.l, env, lenMap, excl);
        const b = this.evalInterval(e.r, env, lenMap, excl);
        const c = cmpInterval(e.op, a, b, e.l, e.r, excl);
        if (c !== null) return c;
        return this.symbolicCmp(e.op, e.l, e.r, env, lenMap, excl);
      }
      return null;
    }
    if (e.k === "unary" && e.op === "!") {
      const t = this.evalBoolInterval(e.expr, env, lenMap, excl, rels);
      return t === null ? null : !t;
    }
    if (e.k === "lit" && e.litKind === "bool") return e.v;
    if (e.k === "name") {
      const iv = env.get(varId(e));
      if (iv && iv.lo === iv.hi) return iv.lo !== 0;
      return null;
    }
    if (e.k === "call" || e.k === "method") {
      // const-fold simple comparisons via constEval on args? stay unknown
      return null;
    }
    return null;
  }

  // Symbolic linear prover: normalize both sides to linear forms over atoms
  // (variables, len()s, and opaque pure subterms like x*x), cancel like terms,
  // then bound the difference with per-atom intervals. Sound over-approximation:
  // it only upgrades `unknown` answers from interval arithmetic (it catches
  // cancellation identities such as a + b - b == a that intervals lose).
  // Integers only: floats round.
  isPureForAtom(e: any): boolean {
    if (!e || typeof e !== "object") return true;
    if (Array.isArray(e)) return e.every((x) => this.isPureForAtom(x));
    switch (e.k) {
      case "name": case "lit": return true;
      case "binary": return this.isPureForAtom(e.l) && this.isPureForAtom(e.r);
      case "unary": return this.isPureForAtom(e.expr);
      case "tuple": case "array": return (e.elems ?? []).every((x: any) => this.isPureForAtom(x));
      case "index": return this.isPureForAtom(e.obj) && this.isPureForAtom(e.idx);
      case "field": return this.isPureForAtom(e.obj);
      case "cast": return this.isPureForAtom(e.expr);
      case "call": case "method":
        return PURE_NUMERIC.has(builtinOf(e)!) && (e.k === "call" || this.isPureForAtom(e.obj)) && e.args.every((a: any) => this.isPureForAtom(a));
      default:
        return false;
    }
  }

  // Exact safe-integer multiply for the symbolic prover: returns null when the
  // exact product leaves 2^53-1 (where JS numbers stop being exact integers).
  // Proofs must never depend on floating-point rounding.
  linMul(a: number, b: number): number | null {
    if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return null;
    const p = BigInt(a) * BigInt(b);
    if (p > 9007199254740991n || p < -9007199254740991n) return null;
    return Number(p);
  }

  linForm(e: any): { c: number; terms: Map<string, number>; atoms: Map<string, any> } | null {
    if (!e || typeof e !== "object") return null;
    if (e.k === "name") {
      const key = "v:" + varId(e);
      return { c: 0, terms: new Map([[key, 1]]), atoms: new Map([[key, e]]) };
    }
    if (e.k === "lit" && (e.litKind === "int" || e.litKind === "num") && Number.isSafeInteger(e.v)) {
      return { c: e.v, terms: new Map(), atoms: new Map() };
    }
    if (e.k === "unary" && e.op === "-") {
      const f = this.linForm(e.expr);
      if (!f) return null;
      if (!Number.isSafeInteger(-f.c)) return null;
      f.c = -f.c;
      for (const [k, v] of f.terms) {
        if (!Number.isSafeInteger(-v)) return null;
        f.terms.set(k, -v);
      }
      return f;
    }
    if (e.k === "binary" && (e.op === "+" || e.op === "-")) {
      const A = this.linForm(e.l);
      const B = this.linForm(e.r);
      if (!A || !B) return null;
      const sgn = e.op === "+" ? 1 : -1;
      for (const [k, v] of B.terms) {
        const nv = (A.terms.get(k) ?? 0) + sgn * v;
        if (!Number.isSafeInteger(nv)) return null;
        if (nv === 0) A.terms.delete(k);
        else A.terms.set(k, nv);
      }
      for (const [k, v] of B.atoms) if (!A.atoms.has(k)) A.atoms.set(k, v);
      const nc = A.c + sgn * B.c;
      if (!Number.isSafeInteger(nc)) return null;
      A.c = nc;
      return A;
    }
    if (e.k === "binary" && e.op === "*") {
      const A = this.linForm(e.l);
      const B = this.linForm(e.r);
      if (A && B) {
        const aConst = A.terms.size === 0;
        const bConst = B.terms.size === 0;
        if (aConst && bConst) {
          const pc = this.linMul(A.c, B.c);
          if (pc === null) return null;
          return { c: pc, terms: new Map(), atoms: new Map() };
        }
        const scale = (f: any, k: number) => {
          const kc = this.linMul(k, f.c);
          if (kc === null) return null;
          const terms = new Map<string, number>();
          for (const [key, v] of f.terms) {
            const nv = this.linMul(k, v);
            if (nv === null) return null;
            if (nv !== 0) terms.set(key, nv);
          }
          return { c: kc, terms, atoms: f.atoms as Map<string, any> };
        };
        if (aConst) return scale(B, A.c);
        if (bConst) return scale(A, B.c);
      }
    }
    if (builtinOf(e) === "len") {
      const target = e.k === "call" ? e.args[0] : e.obj;
      const key = "len:" + (exprLenKey(target) ?? exprSig(target));
      return { c: 0, terms: new Map([[key, 1]]), atoms: new Map([[key, e]]) };
    }
    if (!this.isPureForAtom(e)) return null;
    const key = "a:" + exprSig(e);
    return { c: 0, terms: new Map([[key, 1]]), atoms: new Map([[key, e]]) };
  }

  symbolicCmp(op: string, l: any, r: any, env: Map<string, Interval>, lenMap: Map<string, Interval>, excl: Map<string, Set<number>>): Tri {
    if (!isInt(l) || !isInt(r)) return null;
    // Safe bounds are exact safe integers or infinities; anything else (NaN or
    // a rounded value past 2^53) aborts the proof instead of risking unsoundness.
    const safeBound = (x: number): boolean => x === Infinity || x === -Infinity || Number.isSafeInteger(x);
    const mulBound = (coef: number, b: number): number | null => {
      if (b === Infinity) return coef > 0 ? Infinity : -Infinity;
      if (b === -Infinity) return coef > 0 ? -Infinity : Infinity;
      return this.linMul(coef, b);
    };
    const L = this.linForm(l);
    const R = this.linForm(r);
    if (!L || !R) return null;
    if (!Number.isSafeInteger(L.c) || !Number.isSafeInteger(R.c)) return null;
    const terms = new Map<string, number>(L.terms);
    const atoms = new Map<string, any>(L.atoms);
    for (const [k, v] of R.atoms) if (!atoms.has(k)) atoms.set(k, v);
    for (const [k, v] of R.terms) {
      const nv = (terms.get(k) ?? 0) - v;
      if (!Number.isSafeInteger(nv)) return null;
      if (nv === 0) terms.delete(k);
      else terms.set(k, nv);
    }
    let lo = L.c - R.c;
    let hi = L.c - R.c;
    if (!Number.isSafeInteger(lo)) return null;
    for (const [key, coef] of terms) {
      if (!Number.isSafeInteger(coef)) return null;
      let iv: Interval;
      if (key.startsWith("v:")) {
        iv = env.get(key.slice(2)) ?? { lo: -Infinity, hi: Infinity };
      } else {
        const atomExpr = atoms.get(key);
        if (!atomExpr) return null;
        iv = this.evalInterval(atomExpr, env, lenMap, excl);
      }
      if (!safeBound(iv.lo) || !safeBound(iv.hi)) return null;
      const a = coef > 0 ? mulBound(coef, iv.lo) : mulBound(coef, iv.hi);
      const b = coef > 0 ? mulBound(coef, iv.hi) : mulBound(coef, iv.lo);
      if (a === null || b === null) return null;
      lo += a; hi += b;
      if (!safeBound(lo) || !safeBound(hi)) return null;
    }
    switch (op) {
      case ">=": return lo >= 0 ? true : hi < 0 ? false : null;
      case ">": return lo > 0 ? true : hi <= 0 ? false : null;
      case "<=": return hi <= 0 ? true : lo > 0 ? false : null;
      case "<": return hi < 0 ? true : lo >= 0 ? false : null;
      case "==": return lo === 0 && hi === 0 ? true : lo > 0 || hi < 0 ? false : null;
      case "!=": return lo > 0 || hi < 0 ? true : lo === 0 && hi === 0 ? false : null;
      default: return null;
    }
  }
}

/** What modules hold joins the other items, at any depth; `_ns` names the module something was in. */
function flatten(items: any[], ns = ""): any[] {
  return items.flatMap((it) => {
    if (it.k === "mod" && it.inline) return flatten(it.inline, it.name);
    if (ns) it._ns ??= ns;
    return [it];
  });
}
const WORSE: Obligation["status"][] = ["proved", "unknown", "failed"];
/**
 * The answers for all functions, in one list. A generic function is asked for each set of its types, and an answer that is not
 * the same for all of them says which types it is about. `at`: which answers of one copy and of another speak of the same thing.
 */
function oneEach<T extends { msg: string }>(code: Code[], answers: T[][], at: (x: T) => string, worse: (x: T, y: T) => boolean): T[] {
  const copies = new Map<any, number[]>(), out: T[] = [];
  code.forEach(({ node }, i) => { const decl = node._decl ?? node, all = copies.get(decl); if (all) all.push(i); else copies.set(decl, [i]); });
  for (const all of copies.values()) {
    if (all.length === 1) { for (const x of answers[all[0]]) out.push(x); continue; }
    const places = new Map<string, { x: T; copy: number; same: number }>();
    for (const copy of all) {
      const nth = new Map<string, number>();
      for (const x of answers[copy]) {
        const n = (nth.get(at(x)) ?? 0) + 1, place = `${at(x)} ${n}`, old = places.get(place);
        nth.set(at(x), n);
        if (!old || worse(x, old.x)) places.set(place, { x, copy, same: 1 }); else if (!worse(old.x, x) && x.msg === old.x.msg) old.same++;
      }
    }
    for (const { x, copy, same } of places.values()) out.push(same === all.length ? x : { ...x, msg: `${x.msg} (${code[copy].node._label})` });
  }
  return out;
}
/** Of the answers for one place the worst one counts. */
export const oneAnswerEach = (code: Code[], answers: Obligation[][]): Obligation[] => oneEach(code, answers, (o) => `${o.kind} ${o.line}:${o.col}`, (x, y) => WORSE.indexOf(x.status) > WORSE.indexOf(y.status));
export interface Code { node: any; /** The type or trait that it belongs to. */ owner: string; /** Nothing calls it, so nobody has to compile it. */ dead?: boolean }
/** Every function that has a body. When the type engine has run, a generic one is there once for each set of types. */
export function collectCheckableFns(program: any): Code[] {
  if (program?.code) return program.code;
  const out: Code[] = [];
  for (const item of program?.items ?? []) {
    const owner = item.k === "impl" ? baseType(typeStr(item.forType)) : item.k === "trait" ? item.name : "";
    for (const node of item.k === "fn" ? [item] : owner ? item.items : []) if (node.k === "fn" && node.body) out.push({ node, owner });
  }
  return out;
}

export type Tri = boolean | null;

/** Nothing is known about the value; if it is a float it may even be NaN. */
const noBounds = (v: Interval) => v.lo === -Infinity && v.hi === Infinity;
/** The length of a value that is written out in the program. */
export function fixedLen(e: any): number | null {
  if (e?.k === "array") return e.elems.length;
  if (e?.k === "macro" && e.name === "vec") return e.args.length;
  return e?.k === "lit" && e.litKind === "str" ? [...e.v].length : null;
}
function cmpInterval(op: string, a: Interval, b: Interval, le: any, re: any, excl: Map<string, Set<number>>): Tri {
  switch (op) {
    case "<": return a.hi < b.lo ? true : a.lo >= b.hi ? false : null;
    case "<=": return a.hi <= b.lo ? true : a.lo > b.hi ? false : null;
    case ">": return a.lo > b.hi ? true : a.hi <= b.lo ? false : null;
    case ">=": return a.lo >= b.hi ? true : a.hi < b.lo ? false : null;
    case "==": {
      if (a.lo === a.hi && b.lo === b.hi) return a.lo === b.lo;
      if (a.hi < b.lo || b.hi < a.lo) {
        // disjoint, but exclusion refinements can't rescue equality
        if (isFinite(a.lo) && isFinite(b.hi) || isFinite(b.lo) && isFinite(a.hi)) return (a.hi < b.lo || b.hi < a.lo) ? false : null;
        return false;
      }
      return null;
    }
    case "!=": {
      if (a.lo === a.hi && b.lo === b.hi) return a.lo !== b.lo;
      if (a.hi < b.lo || b.hi < a.lo) return true;
      // pinned var excluded singleton?
      for (const [sideNode, sIv] of [[le, a], [re, b]] as const) {
        if (sideNode?.k === "name") {
          const s = excl.get(sideNode.name);
          const other = sideNode === le ? b : a;
          if (s && other.lo === other.hi && s.has(other.lo) && sIv.lo === sIv.hi) return true;
        }
      }
      return null;
    }
    default: return null;
  }
}
const BUILTIN_ARITY: Record<string, number> = {
  py_call: 3, py_run: 2, npm_call: 3, run_command: 1, len: 1, read_file: 1, write_file: 2,
  json_parse: 1, json_stringify: 1, path_exists: 1, is_dir: 1, list_dir: 1, mkdir: 1, remove_file: 1,
  sha256_hex: 1, base64_encode: 1, base64_decode: 1, sleep_ms: 1, env: 1, env_or: 2,
};
const SANITIZER_BUILTINS = new Set(["sha256_hex", "hmac_sha256_hex", "pbkdf2_hex", "password_hash", "base64_encode", "json_stringify", "int", "float", "len", "secure_compare", "crypto_random_hex", "keygen_hex", "now_iso", "time_ms", "random_i64", "pq_sign", "pq_public", "pq_keygen"]);
const SECRET_SANITIZERS = new Set(["sha256_hex", "hmac_sha256_hex", "pbkdf2_hex", "password_hash", "secure_compare", "pq_sign"]);
const TAINT_SOURCE_BUILTINS = new Set(["input", "read_line", "env", "env_or", "http_get", "http_post", "http_get_async", "http_post_async", "read_file", "run_command", "py_call", "py_run", "npm_call", "list_dir"]);
const TAINT_SINKS: Record<string, number[]> = {
  run_command: [0], py_run: [0], py_call: [0, 1], npm_call: [0, 1],
  db_exec: [1], db_run: [1], db_query: [1], db_query_p: [1],
  write_file: [0], read_file: [0], remove_file: [0], mkdir: [0],
  http_get: [0], http_get_async: [0], http_post: [0], http_post_async: [0],
};
function calleeSimpleName(e: any): string | null {
  const f = e?.f;
  if (f?.k === "name") return f.name;
  if (f?.k === "path") return f.parts[f.parts.length - 1];
  return null;
}
export function patternNames(pat: any): string[] {
  if (!pat) return [];
  switch (pat.k) {
    case "pname": case "pname_or_variant": return [pat.name];
    case "ptuple": return (pat.elems ?? []).flatMap(patternNames);
    case "pref": return patternNames(pat.inner);
    case "pvariant": return (pat.args ?? []).flatMap(patternNames);
    case "pstruct": return (pat.fields ?? []).flatMap((f: any) => patternNames(f.pat));
    default: return [];
  }
}
export const EFFECT_BUILTINS: Record<string, string> = {
  read_file: "fs", write_file: "fs", list_dir: "fs", mkdir: "fs", remove_file: "fs",
  read_bytes: "fs", write_bytes: "fs", append_file: "fs",
  path_exists: "fs", is_dir: "fs", file_response: "fs", static_response: "fs",
  db_open: "fs", db_exec: "fs", db_run: "fs", db_query: "fs", db_query_p: "fs", db_close: "fs",
  http_get: "net", http_post: "net", http_get_async: "net", http_post_async: "net",
  tcp_connect: "net", tcp_listen: "net", tcp_accept: "net", tcp_send: "net", tcp_recv: "net",
  udp_bind: "net", udp_send: "net", udp_recv: "net", udp_recv_from: "net",
  pg_connect: "net", pg_query: "net", pg_exec: "net", my_connect: "net", my_query: "net", my_exec: "net",
  pg_query_p: "net", pg_exec_p: "net", my_query_p: "net", my_exec_p: "net",
  serve: "net", serve_ws: "net", ws_connect: "net", ws_send: "net", ws_recv_async: "net",
  run_command: "exec", py_call: "exec", py_run: "exec", npm_call: "exec",
};
export function parseEffectsAttr(attrs: string[]): string[] | null {
  for (const a of attrs) {
    if (!String(a).startsWith("effects")) continue;
    const quoted = [...String(a).matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    if (quoted.length) return quoted;
    return [...String(a).matchAll(/\b(fs|net|exec)\b/g)].map((m) => m[1]);
  }
  return null;
}
/** `m` when `e` flips the bits of an integer (`!x`, `~x`): the result is `m - x`. */
const flipped = (e: any): number | null => (!e._not || e._not === "bool" ? null : e._not === "bits" ? -1 : +e._not);
/** One name for one variable: `x` and an `x` that shadows it are different. */
export const varId = (e: any): string => e._vn ?? (e._const ? `::${e.name}` : e.name);
/** The built-in function or method that a call runs; null when it runs a function of the program or a closure. */
export function builtinOf(e: any): string | null {
  if (!e || e._sig || e._dyn) return null;
  if (e.k === "method") return e.name;
  return e.k === "call" && e.f?.k === "name" && e.f._vn === undefined ? e.f.name : null;
}
export function isInt(e: any): boolean {
  if (e?.k === "lit") return e.litKind === "int";
  return builtinOf(e) === "len" || plainFamily(e) === "int";
}
/** `e == e` holds, and `!(e < x)` means `e >= x`: not so for a float, or for a value that may hold one. */
export function isOrdered(e: any): boolean {
  if (e?.k === "lit") return e.litKind !== "float";
  return isInt(e) || ["bool", "char", "str"].includes(plainFamily(e));
}
export function exprLenKey(e: any): string | null {
  if (!e) return null;
  if (e.k === "name") return varId(e);
  if (e.k === "field") {
    const base = exprLenKey(e.obj);
    return base === null ? null : `${base}.${e.name}`;
  }
  return null;
}

/**
 * A function as text, with everything on it that its proofs depend on: where each part stands,
 * for the places in the answers, and what the type engine found out about it.
 */
function proofText(fn: any): string {
  const base = fn.sp?.line ?? 0;
  const build = (x: any): string => {
    if (typeof x === "string") return `${x.length}:${x}`;
    if (!x || typeof x !== "object") return String(x);
    let s = Array.isArray(x) ? "[" : x.sp ? `{${x.sp.line - base}.${x.sp.col} ` : "{";
    if (Array.isArray(x)) { for (const y of x) s += build(y) + ","; return s + "]"; }
    for (const k in x) {
      // a note (`_..`) that is a node belongs to a declaration, and those are in the fingerprint
      if (k !== "sp" && (k.charCodeAt(0) !== 95 || typeof x[k] !== "object")) s += `${k}=${build(x[k])},`;
    }
    if (x._sig?.node._types) s += `for ${x._sig.node._types}`;
    return s + "}";
  };
  return build(fn);
}

const _sigCache = new WeakMap<any, string>();
export function exprSig(e: any): string {
  if (e && typeof e === "object") {
    // most operands are one of these two
    if (e.k === "name") return varId(e);
    if (e.k === "lit") return `#${e.litKind}${e.suffix ?? ""}:${e.v}`;
    const hit = _sigCache.get(e);
    if (hit !== undefined) return hit;
  }
  // Fast structural signature: parser/cloner produce consistent key order for
  // equal-shaped nodes, so no sorting/cloning is needed — just walk and build.
  const build = (x: any): string => {
    if (Array.isArray(x)) {
      let s = "[";
      for (let i = 0; i < x.length; i++) { if (i) s += ","; s += build(x[i]); }
      return s + "]";
    }
    if (x && typeof x === "object") {
      let s = "{";
      let first = true;
      for (const k in x) {
        if (k === "sp" || k.charCodeAt(0) === 95) continue; // skip _ty/_sig/sp
        if (!first) s += ",";
        first = false;
        s += k + ":" + build(k === "name" && x.k === "name" ? varId(x) : x[k]);
      }
      return s + "}";
    }
    if (typeof x === "string") return `${x.length}:${x}`;
    return String(x);
  };
  const out = build(e);
  if (e && typeof e === "object") _sigCache.set(e, out);
  return out;
}
// `ensures` with the returned expression in place of `result`. Everything the
// type engine wrote on the nodes (keys starting with "_") stays as it is.
export function substituteResult(expr: any, resultExpr: any): any {
  if (!expr || typeof expr !== "object") return expr;
  if (Array.isArray(expr)) return expr.map((x) => substituteResult(x, resultExpr));
  if (expr.k === "name" && varId(expr) === "result") return resultExpr;
  const o: any = {};
  for (const k of Object.keys(expr)) o[k] = k === "sp" || k.charCodeAt(0) === 95 ? expr[k] : substituteResult(expr[k], resultExpr);
  return o;
}
export interface RelAssumption { lk: string; op: string; rk: string }
const PURE_NUMERIC = new Set(["len", "abs", "min", "max"]);
// True when re-evaluating this contract expression gives the same value.
// Calls (other than len/abs/min/max) may read clocks, randomness or mutable
// state, so `r() == r()` must not be assumed/proved by syntax equality.
export function exprDeterministic(e: any): boolean {
  if (!e || typeof e !== "object" || e.k === "name" || e.k === "lit") return true;
  if (Array.isArray(e)) return e.every(exprDeterministic);
  if ((e.k === "call" || e.k === "method") && !PURE_NUMERIC.has(builtinOf(e)!)) return false;
  if (e.k === "closure" || e.k === "asyncblock") return false;
  for (const k in e) {
    if (k === "sp" || k.charCodeAt(0) === 95) continue;
    const v = e[k];
    if (v && typeof v === "object" && !exprDeterministic(v)) return false;
  }
  return true;
}
export function relationalEntails(op: string, l: any, r: any, rels: RelAssumption[]): Tri {
  if (!exprDeterministic(l) || !exprDeterministic(r)) return null;
  const lk = exprSig(l), rk = exprSig(r);
  if (lk === rk) {
    if (op === ">" || op === "<") return false;
    if (!isOrdered(l)) return null; // NaN != NaN
    if (op === ">=" || op === "<=" || op === "==") return true;
    return op === "!=" ? false : null;
  }
  const decide = (known: string, query: string): Tri => {
    // known: lk <known> rk is true. Decide (lk <query> rk).
    switch (known) {
      case "<": return query === "<" || query === "<=" || query === "!=" ? true : query === ">" || query === ">=" || query === "==" ? false : null;
      case "<=": return query === "<=" ? true : query === ">" ? false : null;
      case ">": return query === ">" || query === ">=" || query === "!=" ? true : query === "<" || query === "<=" || query === "==" ? false : null;
      case ">=": return query === ">=" ? true : query === "<" ? false : null;
      case "==": return query === "==" || query === "<=" || query === ">=" ? true : query === "!=" || query === "<" || query === ">" ? false : null;
      case "!=": return query === "!=" ? true : query === "==" ? false : null;
      default: return null;
    }
  };
  for (const rel of rels) {
    if (rel.lk === lk && rel.rk === rk) {
      const d = decide(rel.op, op);
      if (d !== null) return d;
    } else if (rel.lk === rk && rel.rk === lk) {
      const mirrored = flipCmpLocal(rel.op);
      const d = decide(mirrored, op);
      if (d !== null) return d;
    }
  }
  return null;
}
function flipCmpLocal(op: string): string {
  return { "<": ">", "<=": ">=", ">": "<", ">=": "<=", "==": "==", "!=": "!=" }[op] ?? op;
}
export function collectNames(e: any): string[] {
  const out = new Set<string>();
  const visit = (x: any) => {
    if (!x || typeof x !== "object") return;
    if (Array.isArray(x)) { x.forEach(visit); return; }
    if (x.k === "name") out.add(varId(x));
    for (const k in x) if (k !== "sp" && k.charCodeAt(0) !== 95) visit(x[k]);
  };
  visit(e);
  return [...out];
}
