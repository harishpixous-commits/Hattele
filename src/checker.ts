// Hattele checker + verifier.
// - Structural type checker with inference (annotations optional, Rust-like expected-type propagation).
// - Mathematical verifier: interval analysis discharges (or refutes) contract and operator
//   obligations — overflow, division-by-zero, shift range, indexing bounds, `requires`/`ensures`,
//   ghost-field invariants, and termination measures for #[total] code. Every dangerous
//   operator creates a proof obligation; obligations are decided by interval
//   arithmetic in microseconds instead of proof search.

export interface Diag { level: "error" | "warning"; msg: string; line: number; col: number; pos: number; code?: string }
// Bump when verification logic changes: cached obligations are keyed by this
// version so a verifier fix is never masked by stale "proved" entries.
export const VERIFY_CACHE_VERSION = 2;

export interface Obligation { kind: string; fn: string; msg: string; line: number; col: number; status: "proved" | "failed" | "unknown" }

export const INT_FAMILY = new Set(["i8", "i16", "i32", "i64", "u8", "u16", "u32", "u64", "usize", "isize", "int"]);
export const FLOAT_FAMILY = new Set(["f32", "f64", "float"]);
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
export function baseType(t: string): string {
  let s = t.trim();
  while (s.startsWith("&mut ") || s.startsWith("&")) s = s.replace(/^&mut\s|^&/, "").trim();
  const lt = s.indexOf("<");
  const base = (lt >= 0 ? s.slice(0, lt) : s).trim();
  return base.includes("::") ? base.split("::").pop()! : base;
}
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
export function family(t: string): "int" | "float" | "bool" | "str" | "char" | "unit" | "other" | "unknown" {
  const b = baseType(t);
  if (isUnknown(t) || t === "unknown") return "unknown";
  if (INT_FAMILY.has(b)) return "int";
  if (FLOAT_FAMILY.has(b)) return "float";
  if (b === "bool") return "bool";
  if (b === "str" || b === "String" || b === "string") return "str";
  if (b === "char") return "char";
  if (t === "()") return "unit";
  return "other";
}
export function substType(t: string, map: Map<string, string>): string {
  if (!map.size || !t) return t;
  let out = t;
  for (const [k, v] of map) out = out.replace(new RegExp(`\\b${k}\\b`, "g"), v);
  return out;
}

interface Sig { name: string; params: any[]; ret: string; generics: string[]; node: any; owner?: string; async?: boolean }
interface VarInfo { ty: string; mut: boolean; moved?: boolean; used?: boolean; sp?: any; tainted?: boolean; secret?: boolean }

export class Checker {
  diags: Diag[] = [];
  obligations: Obligation[] = [];
  structs = new Map<string, any>(); // name -> {fields: Map, tupleFields: string[]|null, ghost: [{name,expr}], node}
  enums = new Map<string, Map<string, any>>(); // enum -> variant -> {fields: string[]|null, structFields: Map|null}
  aliases = new Map<string, string>();
  traits = new Map<string, Map<string, Sig>>();
  fns = new Map<string, Sig>();
  methods = new Map<string, Map<string, Sig>>(); // base type name -> method -> sig
  consts = new Map<string, { ty: string; value: any }>();
  ownerOfFn = new Map<any, string>();
  traitImpls = new Map<string, string[]>(); // base type -> trait names implemented
  fnEffects = new Map<any, Set<string>>();

  verifyCache?: Map<string, Obligation[]>;
  private _registryFp: string | null = null;
  private _deferVerify = false;
  private _verifyOnly = false;
  constructor(public program: any, opts?: { verifyCache?: Map<string, Obligation[]>; deferVerify?: boolean }) {
    this.verifyCache = opts?.verifyCache;
    this._deferVerify = !!opts?.deferVerify;
    this.collect();
  }
  verifyAllDeferred() {
    this._verifyOnly = true;
    for (const f of collectCheckableFns(this.program)) this.verifyFnCached(f.node, f.owner);
    this._verifyOnly = false;
  }
  registryFingerprint(): string {
    if (this._registryFp !== null) return this._registryFp;
    const parts: string[] = [];
    for (const [k, sig] of this.fns) parts.push("fn:" + k + "(" + sig.params.map((p: any) => typeStr(p.ty)).join(",") + ")->" + sig.ret);
    for (const [k, v] of this.structs) parts.push("st:" + k + "[" + [...v.fields.entries()].map(([a, b]) => a + ":" + b).join(",") + "]");
    for (const [k, vars] of this.enums) parts.push("en:" + k + "[" + [...vars.keys()].join(",") + "]");
    for (const [k, c] of this.consts) parts.push("co:" + k + "=" + (this.constEval(c.value) ?? "?"));
    this._registryFp = parts.join(";");
    return this._registryFp;
  }
  verifyFnCached(node: any, owner: string) {
    if (this._deferVerify && !this._verifyOnly) return;
    if (!this.verifyCache || !node.body) { this.verifyFn(node, owner); return; }
    const key = "v" + VERIFY_CACHE_VERSION + "|" + this.registryFingerprint() + "\n" + exprSig(node);
    const hit = this.verifyCache.get(key);
    if (hit) {
      for (const o of hit) this.obligations.push({ ...o });
      return;
    }
    const before = this.obligations.length;
    this.verifyFn(node, owner);
    this.verifyCache.set(key, this.obligations.slice(before).map((o) => ({ ...o })));
  }

  error(msg: string, sp: any, code?: string) {
    this.diags.push({ level: "error", msg, line: sp?.line ?? 1, col: sp?.col ?? 1, pos: sp?.s ?? 0, code });
  }
  warn(msg: string, sp: any, code?: string) {
    this.diags.push({ level: "warning", msg, line: sp?.line ?? 1, col: sp?.col ?? 1, pos: sp?.s ?? 0, code });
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
      }
    };
    for (const item of prog.items) regType(item);
    for (const item of prog.items) if (item.k === "mod" && item.inline) for (const sub of item.inline) regType(sub);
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

    const sigOf = (node: any, owner?: string): Sig => ({
      name: node.name,
      params: node.params ?? [],
      ret: node.ret ? this.resolveAlias(typeStr(node.ret)) : "unknown",
      generics: node.generics ?? [],
      node, owner,
      async: !!node.async,
    });

    // consts (including impl consts under Type::NAME)
    const regConst = (c: any, prefix?: string) => {
      const ty = c.ty ? this.resolveAlias(typeStr(c.ty)) : "unknown";
      this.consts.set(c.name, { ty, value: c.value });
      if (prefix) this.consts.set(`${prefix}::${c.name}`, { ty, value: c.value });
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
      } else if (item.k === "mod" && item.inline) {
        for (const sub of item.inline) if (sub.k === "fn") {
          const sig = sigOf(sub);
          this.fns.set(sub.name, sig);
          if ((sub as any)._ns) this.fns.set(`${(sub as any)._ns}::${sub.name}`, sig);
          this.ownerOfFn.set(sub, "");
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
    // ghost invariants: field exprs must be bool-typed over fields
    for (const [sname, sdef] of this.structs) {
      for (const g of sdef.ghost) {
        const env = new Map<string, VarInfo>();
        for (const [fn_, ft] of sdef.fields) env.set(fn_, { ty: ft, mut: true });
        const t = this.infer(g.expr, "bool", [env], this.fnCtx(null, "unknown", sname));
        if (family(t) !== "bool" && family(t) !== "unknown") this.warn(`ghost invariant \`${g.name}\` of \`${sname}\` should be bool, got ${t}`, g.expr.sp, "ghost-type");
      }
    }
    const checkFn = (node: any, owner: string) => {
      if (!node.body) return;
      this.checkFn(node, owner);
    };
    for (const item of this.program.items) {
      if (item.k === "fn") checkFn(item, "");
      else if (item.k === "impl") for (const sub of item.items) if (sub.k === "fn" && sub.body) checkFn(sub, baseType(typeStr(item.forType)));
      else if (item.k === "mod" && item.inline) for (const sub of item.inline) if (sub.k === "fn" && sub.body) checkFn(sub, "");
    }
    for (const item of this.program.items) if (item.k === "const") {
      const t = this.infer(item.value, item.ty ? typeStr(item.ty) : "unknown", [new Map()], this.fnCtx(item, "unknown", ""));
      item.value._ty = t;
    }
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
        }
        for (const k in x) {
          if (k === "_sig" || k === "sp") continue;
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
    for (const { node } of collectCheckableFns(this.program)) {
      const declared = parseEffectsAttr(node.attrs ?? []);
      if (!declared) continue;
      if ((node.attrs ?? []).some((a: string) => a.startsWith("unconfined"))) continue;
      const computed = this.fnEffects.get(node) ?? new Set<string>();
      const missing = [...computed].filter((e) => !declared.includes(e));
      if (missing.length) {
        this.error("missing effect(s) " + missing.join(", ") + " — declare #[effects(" + missing.map((m) => '"' + m + '"').join(", ") + ")] or add #[unconfined]", node.sp, "missing-effect");
      }
    }
  }

  fnCtx(node: any, retTy: string, owner = ""): any {
    return { node, retTy, owner, loopDepth: 0, returns: [] as string[], fnName: node?.name ?? "<const>" };
  }

  checkFn(node: any, owner: string) {
    const ctx = this.fnCtx(node, node.ret ? this.resolveAlias(typeStr(node.ret)) : "unknown", owner);
    const env = new Map<string, VarInfo>();
    for (const p of node.params) {
      if (p.selfKind) env.set("self", { ty: owner || "unknown", mut: p.selfKind === "mutref", sp: p.sp });
      else if (p.name !== "_") env.set(p.name, { ty: this.paramType(p, new Set(node.generics ?? [])), mut: !!p.mut, sp: p.sp, secret: !!p.secret });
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
    if (node.ret && family(ctx.retTy) !== "unknown" && family(bodyTy) !== "unknown" && !this.typesCompatible(ctx.retTy, bodyTy)) {
      this.error(`mismatched return types (expected ${ctx.retTy}, found ${bodyTy}) in \`${node.name}\``, node.body.sp, "return-type");
    }
    for (const rt of ctx.returns) {
      if (node.ret && family(rt) !== "unknown" && family(ctx.retTy) !== "unknown" && !this.typesCompatible(ctx.retTy, rt)) {
        this.error(`mismatched return types (expected ${ctx.retTy}, found ${rt})`, node.sp, "return-type");
        break;
      }
    }
    this.warnUnused(env);
    // verification pass for this function (per-function obligation cache)
    this.verifyFnCached(node, owner);
  }

  typesCompatible(expected: string, actual: string): boolean {
    if (expected === actual) return true;
    if (actual === "never" || expected === "never") return true;
    const fe = family(expected), fa = family(actual);
    if (fe === "unknown" || fa === "unknown") return true;
    if (fe === fa) {
      if (fe === "int" || fe === "float") return true;
      if (fe === "other") {
        // generics / containers: use base compatibility
        if (baseType(expected) === baseType(actual)) return true;
        const ea = expected.match(/<(.+)>$/), aa = actual.match(/<(.+)>$/);
        if (ea && aa) return this.typesCompatible(ea[1], aa[1]);
        return false;
      }
      return true;
    }
    // int literal default i64 can stand in for other int/float types
    if (fe === "float" && fa === "int" && actual === "i64") return true;
    return false;
  }

  isCopyType(ty: string): boolean {
    const t = ty.trim();
    if (t.startsWith("&mut")) return false;
    if (t.startsWith("&")) return true;
    const bt0 = baseType(t);
    if (bt0 === "Signal" || bt0 === "Query" || bt0 === "Effect" || bt0 === "View" || bt0 === "Route" || bt0 === "Chan") return true;
    const f = family(t);
    if (f === "int" || f === "float" || f === "bool" || f === "char" || f === "unit") return true;
    if (t === "range") return true;
    if (t.startsWith("(")) return this.splitTuple(t).every((x) => this.isCopyType(x));
    if (t.startsWith("[")) return true;
    return false;
  }
  markMoved(node: any, scopes: Map<string, VarInfo>[]) {
    if (!node || node.k !== "name") return;
    const v = this.lookup(scopes, node.name);
    if (v && !this.isCopyType(v.ty)) v.moved = true;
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
      case "pname": scope.set(pat.name, { ty, mut: !!pat.mut, sp: pat.sp, tainted }); break;
      case "pwild": break;
      case "pref": this.bindPattern(pat.inner, ty.replace(/^&mut\s|^&/, ""), scopes, sp, tainted); break;
      case "ptuple": {
        const elems = ty.startsWith("(") && ty.endsWith(")") ? typeArgsOf("(" + ty + ")").length ? this.splitTuple(ty) : [] : [];
        pat.elems.forEach((e: any, i: number) => this.bindPattern(e, elems[i] ?? "unknown", scopes, sp, tainted));
        break;
      }
      case "pstruct": {
        const sname = baseType(pat.path[pat.path.length - 1] ?? ty);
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
        scope.set(pat.name, { ty, mut: false, sp: pat.sp, tainted });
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
        if (e.litKind === "int") ty = INT_FAMILY.has(baseType(expected)) ? baseType(expected) : "i64";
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
        else if (this.consts.has(e.name)) ty = this.consts.get(e.name)!.ty;
        else if (e.name === "true" || e.name === "false") ty = "bool";
        else if (this.findVariant(e.name)) {
          const f = this.findVariant(e.name)!;
          ty = f.enumName === "Option" ? "Option<unknown>" : f.enumName === "Result" ? "Result<unknown, unknown>" : f.enumName;
        } else if (this.fns.has(e.name) || this.methodsHas(e.name)) ty = "closure";
        else if (["len", "str", "int", "float", "abs", "min", "max", "sqrt", "pow", "input", "read_line", "args", "exit", "panic", "env", "env_or", "time_ms", "sleep_ms", "random_i64", "read_file", "write_file", "json_parse", "json_stringify", "serve", "db_open", "db_exec", "db_run", "db_query", "db_query_p", "db_close", "respond", "html_response", "json_response", "file_response", "with_header", "with_cors", "static_response", "path_exists", "is_dir", "list_dir", "mkdir", "remove_file", "path_join", "path_name", "path_ext", "set_env", "now_iso", "sha256_hex", "base64_encode", "base64_decode", "gzip_b64", "gunzip_b64", "regex_test", "regex_find", "regex_replace", "run_command", "sleep_async", "http_get_async", "http_post_async", "serve_ws", "join_all", "ws_connect", "ws_send", "ws_recv_async", "ws_close"].includes(e.name)) ty = "closure";
        else {
          this.error(`cannot find value \`${e.name}\` in this scope`, e.sp, "unknown-name");
          ty = "unknown";
        }
        break;
      }
      case "path": {
        const last = e.parts[e.parts.length - 1];
        const prefix = e.parts.slice(0, -1).join("::");
        if (this.consts.has(e.parts.join("::"))) ty = this.consts.get(e.parts.join("::"))!.ty;
        else if (this.findVariant(last)) {
          const f = this.findVariant(last)!;
          const pre = e.parts.length > 1 ? e.parts[e.parts.length - 2] : f.enumName;
          const en = this.enums.get(pre) ? pre : f.enumName;
          ty = en === "Option" ? "Option<unknown>" : en === "Result" ? "Result<unknown, unknown>" : en;
        } else if (this.fns.has(e.parts.join("::")) || this.fns.has(last)) ty = "closure";
        else if (prefix === "self" || prefix === "Self") ty = "unknown";
        else ty = "unknown";
        break;
      }
      case "unary": {
        const inner = this.infer(e.expr, "unknown", scopes, ctx);
        if (e.op === "!") ty = family(inner) === "bool" || family(inner) === "unknown" ? inner === "unknown" ? "bool" : inner : inner;
        else if (e.op === "*") ty = inner.replace(/^&mut\s|^&/, "");
        else ty = inner;
        break;
      }
      case "ref": {
        const inner = this.infer(e.expr, "unknown", scopes, ctx);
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
        const elems = e.elems.map((x: any) => { const t = this.infer(x, "unknown", scopes, ctx); this.markMoved(x, scopes); return t; });
        ty = `(${elems.join(", ")})`;
        break;
      }
      case "array": {
        let elem = "unknown";
        for (const x of e.elems) { const t = this.infer(x, elem === "unknown" ? "unknown" : elem, scopes, ctx); if (elem === "unknown") elem = t; this.markMoved(x, scopes); }
        const expBase = baseType(expected);
        if (expBase === "Vec") elem = typeArgsOf(expected)[0] ?? elem;
        ty = (expBase === "Vec" ? `Vec<${elem}>` : `[${elem}]`);
        break;
      }
      case "arrayrepeat": {
        const et = this.infer(e.elem, "unknown", scopes, ctx);
        this.infer(e.count, "unknown", scopes, ctx);
        ty = `[${et}]`;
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
        ty = "()";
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
        for (const p of e.params) sc.set(p.name, { ty: p.ty ? typeStr(p.ty) : "unknown", mut: false });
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
    e._ty = ty;
    return ty;
  }

  methodsHas(name: string): boolean {
    for (const [, m] of this.methods) if (m.has(name)) return true;
    return false;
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
    if (fl === "int" && fr === "int") return lt;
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
        if (!v.mut && e.op === "=") this.error(`cannot assign twice to immutable variable \`${tgt.name}\``, tgt.sp, "assign-immutable");
        if (!v.mut && e.op !== "=") this.error(`cannot assign twice to immutable variable \`${tgt.name}\``, tgt.sp, "assign-immutable");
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
      targetTy = this.infer(tgt.expr, "unknown", scopes, ctx).replace(/^&mut\s|^&/, "");
    } else {
      targetTy = this.infer(tgt, "unknown", scopes, ctx);
      this.error("invalid assignment target", tgt.sp, "assign-target");
    }
    const vt = this.infer(e.value, targetTy, scopes, ctx);
    if (e.value?.k === "name" && !(tgt.k === "name" && tgt.name === e.value.name)) this.markMoved(e.value, scopes);
    if (tgt.k === "name") {
      const tv = this.lookup(scopes, tgt.name);
      if (tv) { tv.tainted = this.taintOf(e.value, scopes); tv.secret = this.secretOf(e.value, scopes); }
    }
    if (e.op !== "=" && family(targetTy) !== "unknown" && family(targetTy) !== family(vt) && !(family(targetTy) === "int" && family(vt) === "int")) {
      // lenient: int family mixes are fine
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
      f.params.forEach((p: any, i: number) => sc.set(p.name, { ty: p.ty ? typeStr(p.ty) : argTys[i] ?? "unknown", mut: false }));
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
      variantPrefix = f.parts.length > 1 ? f.parts[f.parts.length - 2] : null;
    }
    // enum variant constructors (Some/Ok/Err, Enum::Variant)
    if (variantName && (variantName === "Some" || variantName === "Ok" || variantName === "Err" || variantName === "None")) {
      const argTys = e.args.map((a: any) => { const t = this.infer(a, "unknown", scopes, ctx); this.markMoved(a, scopes); return t; });
      if (variantName === "Some") return `Option<${(expected && baseType(expected) === "Option" && typeArgsOf(expected)[0]) || argTys[0] || "unknown"}>`;
      if (variantName === "None") return (expected && baseType(expected) === "Option") ? expected : "Option<unknown>";
      if (variantName === "Ok") return `Result<${argTys[0] ?? "unknown"}, unknown>`;
      if (variantName === "Err") return `Result<unknown, ${argTys[0] ?? "unknown"}>`;
    }
    if (variantName && variantPrefix && this.enums.has(variantPrefix) && this.enums.get(variantPrefix)!.has(variantName)) {
      e.args.forEach((a: any, i: number) => this.infer(a, this.enums.get(variantPrefix!)!.get(variantName!)?.fields?.[i] ?? "unknown", scopes, ctx));
      return variantPrefix;
    }
    if (variantName && !this.consts.has(calleeName ?? "") && this.findVariant(variantName) && /^[A-Z]/.test(variantName) && !this.fns.has(calleeName ?? "") && !this.fns.has(variantName)) {
      const found = this.findVariant(variantName)!;
      const fields = found.def.fields ?? [];
      e.args.forEach((a: any, i: number) => this.infer(a, fields[i] ?? "unknown", scopes, ctx));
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
    if (calleeName && !calleeName.includes("::")) {
      const b = this.inferBuiltinCall(calleeName, e, scopes, ctx, expected);
      if (b !== null) return b;
    }
    // known function
    const sig = (calleeName && (this.fns.get(calleeName) ?? this.fns.get(calleeName.split("::").pop()!))) || null;
    if (sig) {
      this.checkArity(sig, e, calleeName!);
      const argTys = sig.params.map((p: any, i: number) => {
        const a = e.args[i];
        if (!a) return "unknown";
        const pt = p.ty ? this.resolveAlias(typeStr(p.ty)) : "unknown";
        const at = this.infer(a, pt, scopes, ctx);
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
      if (f.k === "name") isVar = !!this.lookup(scopes, f.name);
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
      e.args.slice(1).forEach((a: any) => this.infer(a, t, scopes, ctx));
      return t;
    }
    if (name === "pow") {
      const a = e.args[0] ? this.infer(e.args[0], "unknown", scopes, ctx) : "unknown";
      e.args.slice(1).forEach((x: any) => this.infer(x, "unknown", scopes, ctx));
      return a;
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
      e.args.forEach((a: any) => this.infer(a, "unknown", scopes, ctx));
      return builtinRet[name];
    }
    return null;
  }

  inferLambdaWith(closure: any, paramTys: string[], scopes: Map<string, VarInfo>[], ctx: any): string {
    if (closure.k !== "closure") { this.infer(closure, "unknown", scopes, ctx); return "unknown"; }
    const sc = new Map<string, VarInfo>();
    closure.params.forEach((p: any, i: number) => sc.set(p.name, { ty: p.ty ? typeStr(p.ty) : paramTys[i] ?? "unknown", mut: false }));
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
    let sig = table?.get(name);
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
        if (!pt2.startsWith("&")) this.markMoved(a, scopes);
        return at;
      });
      const expN = sig.params.filter((p: any) => !p.selfKind).length;
      if (args.length !== expN) this.error(`method \`${name}\` takes ${expN} argument${expN === 1 ? "" : "s"} but ${args.length} supplied`, e.sp, "arity");
      e._sig = sig;
      e._owner = b;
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
        case "insert": inferArgsS(); return "bool";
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
        case "insert": inferArgs2(); return `Option<${mv ?? "unknown"}>`;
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
      case "push": inferArgs(b === "Vec" ? elem : "unknown"); return "()";
      case "capacity": inferArgs(); return "usize";
      case "reserve": inferArgs("usize"); return "()";
      case "shrink_to_fit": case "clear": inferArgs(); return "()";
      case "dedup": inferArgs(); return "()";
      case "bytes": inferArgs(); return "Vec<i64>";
      case "pop": inferArgs(); return `Option<${elem}>`;
      case "insert": inferArgs(); return "()";
      case "get": case "first": case "last": inferArgs(); return `Option<${elem}>`;
      case "iter": case "iter_mut": case "into_iter": case "cloned": case "copied": inferArgs(); return ot;
      case "collect": inferArgs(); return (e.turbo?.[0] ? this.resolveAlias(typeStr(e.turbo[0])) : ot);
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
      case "reduce": inferLambda(0, [elem, elem]); return elem;
      case "sum": inferArgs(); return elem === "unknown" ? "i64" : elem;
      case "find": inferLambda(0, [elem]); return `Option<${elem}>`;
      case "min": case "max": {
        if (b === "Vec" || ot.startsWith("[")) { inferArgs(); return elem; }
        inferArgs(ot); return ot;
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
      case "powi": case "powf": inferArgs(); return ot;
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
      case "cmp": case "partial_cmp": inferArgs(ot); return "i64";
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
    const name = e.path[e.path.length - 1];
    // enum struct-variant literal: Enum::Variant { ... }
    const prefix0 = e.path.length > 1 ? e.path[e.path.length - 2] : null;
    if (prefix0 && this.enums.has(prefix0) && this.enums.get(prefix0)!.has(name)) {
      const def = this.enums.get(prefix0)!.get(name)!;
      const seen0 = new Set<string>();
      for (const f of e.fields) {
        seen0.add(f.name);
        const ft = def.structFields?.get(f.name);
        if (ft === undefined) {
          this.error(`unknown field \`${f.name}\` for variant \`${prefix0}::${name}\``, f.sp, "unknown-field");
          this.infer(f.value, "unknown", scopes, ctx);
        } else { this.infer(f.value, ft, scopes, ctx); this.markMoved(f.value, scopes); }
      }
      for (const fname of def.structFields?.keys() ?? []) {
        if (!seen0.has(fname)) this.error(`missing field \`${fname}\` in \`${prefix0}::${name}\` literal`, e.sp, "missing-field");
      }
      e._structName = name;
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
      } else { this.infer(f.value, ft, scopes, ctx); this.markMoved(f.value, scopes); }
    }
    for (const fname of sdef.fields.keys()) {
      if (!seen.has(fname)) this.error(`missing field \`${fname}\` in \`${name}\` literal`, e.sp, "missing-field");
    }
    e._structName = name;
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
        if (st.init?.k === "name") this.markMoved(st.init, scopes);
        const bindTy = annot !== "unknown" ? annot : it;
        this.bindPattern(st.pat, bindTy, scopes, st.sp, st.init ? this.taintOf(st.init, scopes) : false);
        if (st.secret) {
          for (const nm of patternNames(st.pat)) {
            const vv = this.lookup(scopes, nm);
            if (vv) vv.secret = true;
          }
        }
        st._ty = bindTy;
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
    if (a === "unknown") return b;
    if (b === "unknown") return a;
    if (a === b) return a;
    if (a === "never") return b;
    if (b === "never") return a;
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
    if (!e.els) {
      this.mergeMoved(scopes, [thenSnap]);
      return expected !== "unknown" ? expected : tt;
    }
    const et = e.els.k === "if" ? this.infer(e.els, expected, scopes, ctx) : this.inferBlock(e.els, expected, scopes, ctx);
    const elseSnap = this.cloneScopes(scopes);
    this.restoreScopes(scopes, snap0);
    this.mergeMoved(scopes, [thenSnap, elseSnap]);
    const u = this.unify(tt, et, e);
    return expected !== "unknown" && family(expected) !== "unknown" ? this.typesCompatible(expected, u) ? expected : u : u;
  }

  inferMatch(e: any, expected: string, scopes: Map<string, VarInfo>[], ctx: any): string {
    const st = this.infer(e.scrut, "unknown", scopes, ctx);
    const matchSnap0 = this.cloneScopes(scopes);
    const matchSnaps: Map<string, VarInfo>[][] = [];
    let result = "unknown";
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
      matchSnaps.push(this.cloneScopes(scopes));
      this.restoreScopes(scopes, matchSnap0);
      result = result === "unknown" ? bt : this.unify(result, bt, arm.body);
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
    const name = e.name;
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
    if (name === "panic" || name === "todo" || name === "unreachable") {
      e.args.forEach((a: any) => this.infer(a, "unknown", scopes, ctx));
      return "never";
    }
    if (name === "vec") {
      let elem = "unknown";
      for (const a of e.args) { const t = this.infer(a, elem, scopes, ctx); if (elem === "unknown") elem = t; }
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
  constEval(e: any, seen = new Set<string>()): number | null {
    if (!e) return null;
    if (e.k === "lit" && (e.litKind === "int" || e.litKind === "float")) return e.v;
    if (e.k === "unary" && e.op === "-") { const v = this.constEval(e.expr, seen); return v === null ? null : -v; }
    if (e.k === "name" && this.consts.has(e.name) && !seen.has(e.name)) {
      seen.add(e.name);
      return this.constEval(this.consts.get(e.name)!.value, seen);
    }
    if (e.k === "binary") {
      const a = this.constEval(e.l, seen), b = this.constEval(e.r, seen);
      if (a === null || b === null) return null;
      switch (e.op) {
        case "+": return a + b; case "-": return a - b; case "*": return a * b;
        case "/": return b === 0 ? null : Math.trunc(a / b);
        case "%": return b === 0 ? null : a % b;
        case "<<": return b >= 0 && b <= 62 ? a * 2 ** b : null;
        case ">>": return b >= 0 && b <= 62 ? Math.floor(a / 2 ** b) : null;
        case "&": case "|": case "^": {
          if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return null;
          const r = e.op === "&" ? BigInt(a) & BigInt(b) : e.op === "|" ? BigInt(a) | BigInt(b) : BigInt(a) ^ BigInt(b);
          const n = Number(r);
          return Number.isSafeInteger(n) ? n : null;
        }
      }
    }
    if (e.k === "cast") return this.constEval(e.expr, seen);
    if (e.k === "paren") return this.constEval(e.expr, seen);
    return null;
  }

  intervalsFromRequires(fn: any): { vars: Map<string, Interval>; lens: Map<string, Interval>; excl: Map<string, Set<number>>; rels: { a: string; op: string; b: string }[] } {
    const vars = new Map<string, Interval>();
    const lens = new Map<string, Interval>();
    const excl = new Map<string, Set<number>>();
    const rels: { a: string; op: string; b: string }[] = [];
    const iv = (n: string) => {
      let v = vars.get(n);
      if (!v) { v = { lo: -Infinity, hi: Infinity }; vars.set(n, v); }
      return v;
    };
    const visit = (e: any) => {
      if (!e) return;
      if (e.k === "binary" && e.op === "&&") { visit(e.l); visit(e.r); return; }
      if (e.k !== "binary") return;
      const cmp = e.op;
      if (!["<", "<=", ">", ">=", "==", "!="].includes(cmp)) return;
      // len(x) comparisons
      const lenOf = (x: any): string | null => x?.k === "call" && x.f.k === "name" && x.f.name === "len" ? exprLenKey(x.args[0])
        : x?.k === "method" && x.name === "len" ? exprLenKey(x.obj) : null;
      const lname = lenOf(e.l), rname = lenOf(e.r);
      if (lname || rname) {
        const subject = lname ?? rname!;
        const other = lname ? e.r : e.l;
        const c = this.constEval(other);
        if (c !== null) {
          let li = lens.get(subject);
          if (!li) { li = { lo: 0, hi: Infinity }; lens.set(subject, li); }
          const flip = !lname; // len on right: flip operator meaning for subject
          const op = flip ? flipCmp(cmp) : cmp;
          applyBound(li, op, c);
        } else {
          // relational bound: var < len(collection) etc.
          const otherName = other?.k === "name" ? other.name : null;
          if (otherName) {
            // normalize to (var op lenKey)
            if (lname) rels.push({ a: otherName, op: flipCmp(cmp), b: subject });
            else rels.push({ a: otherName, op: cmp, b: subject });
          }
        }
        return;
      }
      // plain var vs const
      const varName = (x: any): string | null => x?.k === "name" ? x.name : null;
      let vn = varName(e.l), side: "l" | "r" | null = vn ? "l" : null;
      if (!vn) { vn = varName(e.r); side = "r"; }
      if (!vn) return;
      const other = side === "l" ? e.r : e.l;
      const c = this.constEval(other);
      if (c === null) {
        // var vs var inequality: record ordering hint on left var only if other is bounded
        return;
      }
      const target = iv(vn);
      const op = side === "l" ? cmp : flipCmp(cmp);
      if (op === "!=") {
        let s = excl.get(vn); if (!s) { s = new Set(); excl.set(vn, s); }
        s.add(c);
        return;
      }
      applyBound(target, op, c);
    };
    for (const r of fn.contracts?.requires ?? []) visit(r);
    return { vars, lens, excl, rels };
  }

  verifyFn(node: any, owner: string) {
    const fnName = node.name;
    const attrs: string[] = node.attrs ?? [];
    const crateTotal = (this.program.crateAttrs ?? []).some((a: string) => a.includes("total"));
    const isTotal = attrs.some((a: string) => a === "total" || a.startsWith("total")) || crateTotal;
    const neverPanics = attrs.some((a: string) => a.startsWith("never_panics")) || (this.program.crateAttrs ?? []).some((a: string) => a.includes("never_panics"));
    const add = (kind: string, msg: string, sp: any, status: Obligation["status"]) => {
      this.obligations.push({ kind, fn: fnName, msg, line: sp?.line ?? 1, col: sp?.col ?? 1, status });
    };
    if (!node.body) return;
    const { vars, lens, excl, rels } = this.intervalsFromRequires(node);
    const env: Map<string, Interval> = new Map(vars);
    // float params wide-open; int params default full i64 range in strictness terms:
    // keep ±Infinity beyond requires bounds (unknown obligations result).
    const lenMap = new Map(lens);
    const evalIv = (e: any, env: Map<string, Interval>): Interval => this.evalInterval(e, env, lenMap, excl);
    const evalB = (e: any, env: Map<string, Interval>): Tri => this.evalBoolInterval(e, env, lenMap, excl);
    const returns: { expr: any; env: Map<string, Interval>; assumptions: any[] }[] = [];
    const baseAssumptions: any[] = [...(node.contracts?.requires ?? [])];
    const reqRels = assumptionsFromExprs(baseAssumptions);
    const refineEnv = (envIn: Map<string, Interval>, cond: any, polarity: boolean): Map<string, Interval> => {
      const env2 = new Map<string, Interval>();
      for (const [k, v] of envIn) env2.set(k, { ...v });
      const apply = (c: any, pol: boolean): void => {
        if (!c) return;
        if (c.k === "unary" && c.op === "!") { apply(c.expr, !pol); return; }
        if (c.k === "binary" && c.op === "&&") { if (pol) { apply(c.l, true); apply(c.r, true); } return; }
        if (c.k !== "binary" || !["<", "<=", ">", ">=", "=="].includes(c.op)) return;
        let op = c.op;
        if (!pol) op = op === "<" ? ">=" : op === "<=" ? ">" : op === ">" ? "<=" : op === ">=" ? "<" : op;
        const lc = this.constEval(c.l), rc = this.constEval(c.r);
        if (c.l.k === "name" && rc !== null) {
          let iv = env2.get(c.l.name); if (!iv) { iv = { lo: -Infinity, hi: Infinity }; env2.set(c.l.name, iv); }
          applyBound(iv, op, rc);
        } else if (c.r.k === "name" && lc !== null) {
          let iv = env2.get(c.r.name); if (!iv) { iv = { lo: -Infinity, hi: Infinity }; env2.set(c.r.name, iv); }
          applyBound(iv, flipCmpLocal(op), lc);
        } else if (c.l.k === "name" && c.r.k === "name") {
          const a = env2.get(c.l.name) ?? { lo: -Infinity, hi: Infinity };
          const b = env2.get(c.r.name) ?? { lo: -Infinity, hi: Infinity };
          env2.set(c.l.name, a); env2.set(c.r.name, b);
          if (op === "<" || op === "<=") {
            const d = op === "<" ? 1 : 0;
            if (isFinite(b.hi)) a.hi = Math.min(a.hi, b.hi - d);
            if (isFinite(a.lo)) b.lo = Math.max(b.lo, a.lo + d);
          } else if (op === ">" || op === ">=") {
            const d = op === ">" ? 1 : 0;
            if (isFinite(b.lo)) a.lo = Math.max(a.lo, b.lo + d);
            if (isFinite(a.hi)) b.hi = Math.min(b.hi, a.hi - d);
          } else if (op === "==") {
            const lo = Math.max(a.lo, b.lo), hi = Math.min(a.hi, b.hi);
            a.lo = lo; a.hi = hi; b.lo = lo; b.hi = hi;
          }
        }
      };
      apply(cond, polarity);
      return env2;
    };

    const lenKeyOf = (x: any): string | null => {
      if (!x) return null;
      if (x.k === "call" && x.f.k === "name" && x.f.name === "len" && x.args[0]) return exprLenKey(x.args[0]);
      if (x.k === "method" && x.name === "len") return exprLenKey(x.obj);
      return null;
    };
    const condRels = (cond: any): { a: string; op: string; b: string }[] => {
      if (!cond) return [];
      if (cond.k === "binary" && cond.op === "&&") return [...condRels(cond.l), ...condRels(cond.r)];
      if (cond.k !== "binary" || !["<", "<=", ">", ">="].includes(cond.op)) return [];
      const rk = lenKeyOf(cond.r);
      if (cond.l.k === "name" && rk) return [{ a: cond.l.name, op: cond.op, b: rk }];
      const lk = lenKeyOf(cond.l);
      if (cond.r.k === "name" && lk) return [{ a: cond.r.name, op: flipCmpLocal(cond.op), b: lk }];
      return [];
    };
    const cloneEnv2 = (envIn: Map<string, Interval>): Map<string, Interval> => {
      const m = new Map<string, Interval>();
      for (const [k, v] of envIn) m.set(k, { ...v });
      return m;
    };
    const applyBodyAssignments = (block: any, env2: Map<string, Interval>): void => {
      const visitExpr = (x: any): void => {
        if (!x || typeof x !== "object") return;
        if (Array.isArray(x)) { x.forEach(visitExpr); return; }
        if (x.k === "assign") applyAssignInterval(x, env2, evalIv, this);
        for (const k in x) {
          if (k === "sp" || k.startsWith("_")) continue;
          const v = x[k];
          if (Array.isArray(v)) v.forEach(visitExpr);
          else if (v && typeof v === "object") visitExpr(v);
        }
      };
      const visitBlock = (b: any): void => {
        for (const st of b?.stmts ?? []) {
          if (!st) continue;
          if (st.k === "let") {
            if (st.init) { visitExpr(st.init); bindIntervalPattern(st.pat, evalIv(st.init, env2), env2); }
          } else if (st.k === "exprstmt") visitExpr(st.expr);
          else if (st.k === "return") { if (st.value) visitExpr(st.value); }
          else visitExpr(st);
        }
        if (b?.tail) visitExpr(b.tail);
      };
      visitBlock(block);
    };
    const walkExpr = (e: any, env: Map<string, Interval>, extraRels: { a: string; op: string; b: string }[] = []): void => {
      if (!e || typeof e !== "object") return;
      // operator obligations use _ty from checker when available
      if (e.k === "binary") {
        if (e.op === "/" || e.op === "%") {
          const d = evalIv(e.r, env);
          let st: Obligation["status"] = d.lo > 0 || d.hi < 0 ? "proved" : (d.lo === 0 && d.hi === 0) ? "failed" : this.constEval(e.r) !== null && this.constEval(e.r) !== 0 ? "proved" : "unknown";
          if (st === "unknown" && e.r.k === "name") {
            const excluded = excl.get(e.r.name);
            if (excluded?.has(0) && !(d.lo === 0 && d.hi === 0)) st = "proved";
          }
          add(e.op === "/" ? "division" : "remainder", `divisor ${st === "proved" ? "is provably non-zero" : st === "failed" ? "is provably zero" : "may be zero"}`, e.sp, st);
        }
        if (e.op === "<<" || e.op === ">>") {
          const s = evalIv(e.r, env);
          const st: Obligation["status"] = s.lo >= 0 && s.hi < 64 ? "proved" : s.hi < 0 || s.lo >= 64 ? "failed" : "unknown";
          add("shift", `shift amount ${st === "proved" ? "is in [0,64)" : "may be out of [0,64)"}`, e.sp, st);
        }
        if (["+", "-", "*"].includes(e.op)) {
          const ty = e._ty ?? "unknown";
          if (INT_FAMILY.has(baseType(ty))) {
            const r = evalIv(e, env);
            const st: Obligation["status"] = r.lo >= I64_MIN && r.hi <= I64_MAX ? "proved" : (r.lo < I64_MIN || r.hi > I64_MAX) && isFinite(r.lo) && isFinite(r.hi) ? "failed" : "unknown";
            add("overflow", `\`${e.op}\` result ${st === "proved" ? "fits in " + baseType(ty) : st === "failed" ? "overflows " + baseType(ty) : "may overflow " + baseType(ty)}`, e.sp, st);
          }
        }
      }
      if (e.k === "index") {
        const idx = evalIv(e.idx, env);
        let lenIv: Interval = { lo: 0, hi: Infinity };
        if (e.obj.k === "array") lenIv = { lo: e.obj.elems.length, hi: e.obj.elems.length };
        else if (exprLenKey(e.obj) !== null) lenIv = lenMap.get(exprLenKey(e.obj)!) ?? { lo: 0, hi: Infinity };
        else if (e.obj.k === "lit" && e.obj.litKind === "str") lenIv = { lo: e.obj.v.length, hi: e.obj.v.length };
        else if (e.obj.k === "method" && e.obj.name === "to_vec") lenIv = { lo: 0, hi: Infinity };
        else if (e.obj.k === "call" && e.obj.f.k === "name" && e.obj.f.name === "vec") lenIv = { lo: e.obj.args.length, hi: e.obj.args.length };
        let st: Obligation["status"] = idx.lo >= 0 && idx.hi < lenIv.lo ? "proved" : (idx.hi < 0 || (isFinite(lenIv.hi) && idx.lo >= lenIv.hi)) ? "failed" : "unknown";
        if (st === "unknown" && e.idx.k === "name") {
          const objKey = exprLenKey(e.obj);
          if (objKey) {
            for (const rel of (extraRels.length ? [...rels, ...extraRels] : rels)) {
              if (rel.a === e.idx.name && rel.b === objKey && idx.lo >= 0 && (rel.op === "<" || rel.op === "<=")) {
                st = rel.op === "<" ? "proved" : idx.hi >= 0 ? "unknown" : "proved";
                if (rel.op === "<") st = "proved";
                break;
              }
            }
          }
        }
        add("index", `index ${st === "proved" ? "is provably in bounds" : st === "failed" ? "is provably out of bounds" : "may be out of bounds"}`, e.sp, st);
      }
      if (e.k === "structlit") {
        const sdef = this.structs.get(e.path[e.path.length - 1]);
        if (sdef && sdef.ghost.length) {
          const fenv = new Map<string, Interval>();
          for (const f of e.fields) fenv.set(f.name, evalIv(f.value, env));
          for (const g of sdef.ghost) {
            const t = this.evalBoolInterval(g.expr, fenv, lenMap, excl);
            add("ghost-invariant", `invariant \`${g.name}\` of \`${e.path[e.path.length - 1]}\` ${t === true ? "holds" : t === false ? "is violated" : "cannot be shown to hold"}`, e.sp, t === true ? "proved" : t === false ? "failed" : "unknown");
          }
        }
      }
      // recursive-call termination for #[total]
      if (isTotal && e.k === "call" && e.f.k === "name" && e.f.name === fnName) {
        const dec = node.contracts?.decreases;
        const varsDec = dec ? collectNames(dec) : (node.params.find((p: any) => !p.selfKind && p.name !== "_") ? [node.params.find((p: any) => !p.selfKind && p.name !== "_").name] : []);
        let ok = false, bad = false;
        const paramIdx = node.params.findIndex((p: any) => p.name !== "self" && varsDec.includes(p.name));
        if (paramIdx >= 0 && e.args[paramIdx]) {
          const arg = e.args[paramIdx];
          if (arg.k === "binary" && arg.op === "-" && arg.l.k === "name" && arg.l.name === varsDec[0]) {
            const k = this.constEval(arg.r);
            if (k !== null && k > 0) ok = true;
            else if (evalIv(arg.r, env).lo > 0) ok = true;
          } else if (arg.k === "name" && varsDec.includes(arg.name)) {
            // env tracked decrease: arg interval hi < param's initial hi
            const cur = env.get(arg.name);
            const init = vars.get(arg.name);
            if (cur && init && cur.hi < init.hi) ok = true;
          }
          if (!ok) bad = true;
        }
        add("termination", ok ? "recursive call provably decreases the measure" : "recursive call termination not established (add `decreases { ... }` and step by a positive amount)", e.sp, ok ? "proved" : bad ? "unknown" : "unknown");
      }
      if ((e.k === "call" || e.k === "method") && e._sig?.node?.contracts?.ensures?.length) {
        const sigNode = e._sig.node;
        const env2 = cloneEnv2(env);
        const sigParams: any[] = sigNode.params ?? [];
        const offset = e.k === "method" ? 1 : 0;
        sigParams.forEach((p: any, i: number) => {
          if (p.selfKind) return;
          const a = (e.args ?? [])[i - offset];
          if (a) env2.set(p.name, evalIv(a, env));
        });
        env2.set("result", evalIv(e, env));
        for (const ens of sigNode.contracts.ensures) {
          const t = this.evalBoolInterval(ens, env2, lenMap, excl, reqRels);
          if (t === false) add("ensures", "call to " + sigNode.name + " may violate its ensures postcondition", e.sp, "failed");
        }
      }
      if (e.k === "for") {
        walkExpr(e.iter, env, extraRels);
        const bodyEnv = cloneEnv2(env);
        const rels2 = [...extraRels];
        if (e.iter.k === "range") {
          const loIv = e.iter.lo ? evalIv(e.iter.lo, env) : { lo: 0, hi: 0 };
          const hiIv = e.iter.hi ? evalIv(e.iter.hi, env) : { lo: -Infinity, hi: Infinity };
          const hiBound = isFinite(hiIv.hi) ? (e.iter.incl ? hiIv.hi : hiIv.hi - 1) : e.iter.hi ? Infinity : Infinity;
          const iv: Interval = { lo: loIv.lo, hi: hiBound };
          bindIntervalPattern(e.pat, iv, bodyEnv);
          const patName = e.pat.k === "pname" ? e.pat.name : e.pat.k === "pname_or_variant" ? e.pat.name : null;
          const lk = e.iter.hi ? lenKeyOf(e.iter.hi) : null;
          if (patName && lk) rels2.push({ a: patName, op: e.iter.incl ? "<=" : "<", b: lk });
        }
        walkExpr(e.body, bodyEnv, rels2);
        add("termination", "bounded `for` loop terminates", e.sp, "proved");
        if (e.invariant) {
          walkExpr(e.invariant, env, extraRels);
          const t = this.evalBoolInterval(e.invariant, seedEnv, lenMap, excl);
          add("loop-invariant", t === true ? "invariant provably holds initially" : t === false ? "invariant is false initially" : "invariant cannot be shown to hold initially", e.invariant.sp ?? e.sp, t === true ? "proved" : t === false ? "failed" : "unknown");
          const envAfter = cloneEnv2(bodyEnv);
          applyBodyAssignments(e.body, envAfter);
          const t2 = this.evalBoolInterval(e.invariant, envAfter, lenMap, excl);
          if (t2 === true) add("loop-invariant", "invariant preserved by one body step (induction step)", e.invariant.sp ?? e.sp, "proved");
          else if (t2 === false) add("loop-invariant", "invariant may be broken by the loop body", e.invariant.sp ?? e.sp, "failed");
        }
        return;
      }
      if (e.k === "while" || e.k === "loop") {
        if (e.k === "while") walkExpr(e.cond, env, extraRels);
        walkExpr(e.body, e.k === "while" ? refineEnv(env, e.cond, true) : env, e.k === "while" ? [...extraRels, ...condRels(e.cond)] : extraRels);
        if (isTotal) {
          let ok = false;
          const dec: any = e.decreases;
          if (dec) {
            const decVars = collectNames(dec);
            let found = false;
            const scan = (x: any): void => {
              if (!x || typeof x !== "object") return;
              if (x.k === "assign" && x.target.k === "name" && decVars.includes(x.target.name)) {
                if (x.op === "-=") found = true;
                if (x.op === "=" && x.value.k === "binary" && x.value.op === "-" && x.value.l.k === "name" && x.value.l.name === x.target.name) found = true;
              }
              for (const kk in x) { const v = x[kk]; if (Array.isArray(v)) v.forEach(scan); else if (v && typeof v === "object") scan(v); }
            };
            scan(e.body);
            ok = found;
          }
          add("termination", ok ? "loop provably decreases its variant" : "loop termination not established (add `decreases { ... }` with a decreasing assignment)", e.sp, ok ? "proved" : "unknown");
        }
        if (e.invariant) {
          walkExpr(e.invariant, env, extraRels);
          const t = this.evalBoolInterval(e.invariant, seedEnv, lenMap, excl);
          add("loop-invariant", t === true ? "invariant provably holds initially" : t === false ? "invariant is false initially" : "invariant cannot be shown to hold initially", e.invariant.sp ?? e.sp, t === true ? "proved" : t === false ? "failed" : "unknown");
          const envAfter = cloneEnv2(seedEnv);
          applyBodyAssignments(e.body, envAfter);
          const t2 = this.evalBoolInterval(e.invariant, envAfter, lenMap, excl);
          if (t2 === true) add("loop-invariant", "invariant preserved by one body step (induction step)", e.invariant.sp ?? e.sp, "proved");
          else if (t2 === false) add("loop-invariant", "invariant may be broken by the loop body", e.invariant.sp ?? e.sp, "failed");
        }
        if (e.decreases) walkExpr(e.decreases, env, extraRels);
        return;
      }
      if (e.k === "if") {
        walkExpr(e.cond, env, extraRels);
        const cr = condRels(e.cond);
        walkExpr(e.then, refineEnv(env, e.cond, true), [...extraRels, ...cr]);
        if (e.els) walkExpr(e.els, refineEnv(env, e.cond, false), extraRels);
        return;
      }
      for (const key in e) {
        if (key === "sp" || key === "_ty" || key === "_sig" || key === "_structName" || key === "_bodyTy" || key === "_retTy" || key === "_elemTy") continue;
        const v = (e as any)[key];
        if (Array.isArray(v)) { for (const x of v) if (x && typeof x === "object") walkAny(x, env, extraRels); }
        else if (v && typeof v === "object" && v.k) walkExpr(v, env, extraRels);
      }
    };
    const walkAny = (x: any, env: Map<string, Interval>, extraRels: { a: string; op: string; b: string }[] = []) => {
      if (!x || typeof x !== "object") return;
      if (x.k) walkExpr(x, env, extraRels);
      else for (const v of Object.values(x)) { if (Array.isArray(v)) v.forEach((y) => walkAny(y, env, extraRels)); else if (v && typeof v === "object") walkAny(v, env, extraRels); }
    };

    const collectPoints = (e: any, env: Map<string, Interval>, assumptions: any[]): void => {
      if (!e) { returns.push({ expr: null, env: new Map(env), assumptions: [...assumptions] }); return; }
      if (e.k === "if") {
        const envT = refineEnv(env, e.cond, true);
        collectPointsFromBlock(e.then, envT, [...assumptions, e.cond]);
        const envF = refineEnv(env, e.cond, false);
        const neg = { k: "unary", op: "!", expr: e.cond, sp: e.sp };
        if (!e.els) returns.push({ expr: null, env: envF, assumptions: [...assumptions, neg] });
        else if (e.els.k === "if") collectPoints(e.els, envF, [...assumptions, neg]);
        else collectPointsFromBlock(e.els, envF, [...assumptions, neg]);
        return;
      }
      if (e.k === "block") { collectPointsFromBlock(e, env, assumptions); return; }
      if (e.k === "match") {
        for (const arm of e.arms) collectPoints(arm.body, env, assumptions);
        if (!e.arms.length) returns.push({ expr: e, env: new Map(env), assumptions: [...assumptions] });
        return;
      }
      returns.push({ expr: e, env: new Map(env), assumptions: [...assumptions] });
    };
    const collectPointsFromBlock = (block: any, envIn: Map<string, Interval>, assumptions: any[]): void => {
      const env2 = new Map<string, Interval>();
      for (const [k, v] of envIn) env2.set(k, { ...v });
      for (const st of block.stmts ?? []) {
        if (!st) continue;
        if (st.k === "let") {
          const iv = st.init ? evalIv(st.init, env2) : { lo: -Infinity, hi: Infinity };
          bindIntervalPattern(st.pat, iv, env2);
        } else if (st.k === "return") {
          returns.push({ expr: st.value ?? null, env: new Map(env2), assumptions: [...assumptions] });
        } else if (st.k === "exprstmt") {
          if (st.expr.k === "if" || st.expr.k === "match" || st.expr.k === "block") collectPoints(st.expr, env2, assumptions);
          applyAssignInterval(st.expr, env2, evalIv, this);
        } else if (st.k === "assign") {
          applyAssignInterval(st, env2, evalIv, this);
        }
      }
      if (block.tail) collectPoints(block.tail, env2, assumptions);
      else returns.push({ expr: null, env: env2, assumptions: [...assumptions] });
    };

    const walkBlock = (block: any, env: Map<string, Interval>) => {
      for (const st of block.stmts ?? []) {
        if (!st) continue;
        if (st.k === "let") {
          if (st.init) walkExpr(st.init, env);
          const iv = st.init ? evalIv(st.init, env) : { lo: -Infinity, hi: Infinity };
          bindIntervalPattern(st.pat, iv, env);
        } else if (st.k === "return") {
          if (st.value) walkExpr(st.value, env);
          returns.push({ expr: st.value ?? null, env: new Map(env), assumptions: [...baseAssumptions] });
        } else if (st.k === "exprstmt") {
          walkExpr(st.expr, env);
          if (st.expr.k === "if" || st.expr.k === "match" || st.expr.k === "block") collectPoints(st.expr, env, baseAssumptions);
          applyAssignInterval(st.expr, env, evalIv, this);
        } else {
          walkExpr(st, env);
          // straight-line assignment tracking inside expressions (x = ..., x += ...)
          if (st.k === "assign") applyAssignInterval(st, env, evalIv, this);
        }
      }
      if (block.tail) {
        walkExpr(block.tail, env);
        collectPoints(block.tail, env, baseAssumptions);
      }
    };

    // seed env with param intervals from requires
    const seedEnv = new Map(env);
    walkBlock(node.body, seedEnv);

    // (loop obligations are folded into walkExpr above — single traversal)

    // ensures at return points
    const ensuresList: any[] = node.contracts?.ensures ?? [];
    if (ensuresList.length) {
      const points = returns.length ? returns : [{ expr: null, env: seedEnv, assumptions: baseAssumptions }];
      // use the widest (least precise) env across points for soundness-ish results,
      // but evaluate per point and report worst status.
      for (const ens of ensuresList) {
        let worst: Obligation["status"] = "proved";
        let anyPoint = false;
        for (const pt of points) {
          const env2 = new Map(pt.env);
          env2.set("result", pt.expr ? evalIv(pt.expr, pt.env) : { lo: -Infinity, hi: Infinity });
          const ensSub = pt.expr ? substituteResult(ens, pt.expr) : ens;
          const rels = assumptionsFromExprs(pt.assumptions ?? []);
          const t = this.evalBoolInterval(ensSub, env2, lenMap, excl, rels);
          anyPoint = true;
          const st = t === true ? "proved" : t === false ? "failed" : "unknown";
          if (st === "failed") worst = "failed";
          else if (st === "unknown" && worst !== "failed") worst = "unknown";
        }
        if (anyPoint) add("ensures", `postcondition ${worst === "proved" ? "provably holds on return" : worst === "failed" ? "is violated on some return path" : "cannot be shown to hold on all return paths"}`, ens.sp, worst);
      }
    }
    // requires of total functions don't need checking here (callers discharge).
    if (neverPanics) {
      const mine = this.obligations.filter((o) => o.fn === fnName);
      const bad = mine.some((o) => o.status === "failed");
      const unk = mine.some((o) => o.status === "unknown");
      add("never-panics", isTotal ? "function is total" : bad ? "function may panic (a proved-failing obligation exists)" : unk ? "function may panic (unproven obligations remain)" : "function provably does not panic", node.sp, bad || unk ? "unknown" : "proved");
    }
  }

  verifyLoops(body: any, node: any, fnName: string, add: (k: string, m: string, sp: any, s: Obligation["status"]) => void,
    evalIv: (e: any, env: Map<string, Interval>) => Interval, seedEnv: Map<string, Interval>, lenMap: Map<string, Interval>, excl: Map<string, Set<number>>, initEnv: Map<string, Interval>) {
    const isTotal = (node.attrs ?? []).some((a: string) => a.startsWith("total")) || (this.program.crateAttrs ?? []).some((a: string) => a.includes("total"));
    const visit = (e: any): void => {
      if (!e || typeof e !== "object") return;
      if (e.k === "for") {
        // range loops terminate; record binding interval for indices
        if (e.iter.k === "range") {
          const lo = e.iter.lo ? this.constEval(e.iter.lo) ?? 0 : 0;
          const hiE = e.iter.hi ? this.constEval(e.iter.hi) : null;
          const hi = hiE === null ? Infinity : e.iter.incl ? hiE : hiE - 1;
          if (e.pat.k === "pname") seedEnv.set(e.pat.name, { lo, hi });
          else if (e.pat.k === "pname_or_variant") seedEnv.set(e.pat.name, { lo, hi });
        }
        add("termination", "bounded `for` loop terminates", e.sp, "proved");
      }
      if ((e.k === "while" || e.k === "loop") && isTotal) {
        const dec: any = e.decreases;
        let ok = false;
        if (dec) {
          const decVars = collectNames(dec);
          // syntactic: assignments `v -= k` / `v = v - k` / `v = v - expr` inside body
          let found = false;
          const scan = (x: any): void => {
            if (!x || typeof x !== "object") return;
            if (x.k === "assign" && x.target.k === "name" && decVars.includes(x.target.name)) {
              if (x.op === "-=") found = true;
              if (x.op === "=" && x.value.k === "binary" && (x.value.op === "-" || x.value.op === "-") && x.value.l.k === "name" && x.value.l.name === x.target.name) found = true;
            }
            for (const v of Object.values(x)) { if (Array.isArray(v)) v.forEach(scan); else if (v && typeof v === "object") scan(v); }
          };
          scan(e.body);
          ok = found;
        }
        add("termination", ok ? "loop provably decreases its variant" : "loop termination not established (add `decreases { ... }` with a decreasing assignment)", e.sp, ok ? "proved" : "unknown");
      }
      if (e.k === "while" || e.k === "loop") {
        if (e.invariant) {
          const t = this.evalBoolInterval(e.invariant, seedEnv, lenMap, excl);
          add("loop-invariant", t === true ? "invariant provably holds initially" : t === false ? "invariant is false initially" : "invariant cannot be shown to hold initially", e.invariant.sp ?? e.sp, t === true ? "proved" : t === false ? "failed" : "unknown");
        }
      }
      for (const v of Object.values(e)) {
        if (Array.isArray(v)) v.forEach(visit);
        else if (v && typeof v === "object" && (v as any).k) visit(v);
      }
    };
    visit(body);
  }

  evalInterval(e: any, env: Map<string, Interval>, lenMap: Map<string, Interval>, excl: Map<string, Set<number>>): Interval {
    const W: Interval = { lo: -Infinity, hi: Infinity };
    if (!e) return W;
    switch (e.k) {
      case "lit": {
        if (e.litKind === "int" || e.litKind === "float") return { lo: e.v, hi: e.v };
        if (e.litKind === "str") return { lo: e.v.length, hi: e.v.length };
        return W;
      }
      case "name": {
        if (e.name === "result") return env.get("result") ?? W;
        // const evaluation
        const cv = this.constEval(e);
        if (cv !== null) return { lo: cv, hi: cv };
        return env.get(e.name) ?? { ...W };
      }
      case "unary": {
        const x = this.evalInterval(e.expr, env, lenMap, excl);
        if (e.op === "-") return { lo: -x.hi, hi: -x.lo };
        if (e.op === "!") return { lo: 0, hi: 1 };
        if (e.op === "*") return x;
        return W;
      }
      case "cast": {
        const x = this.evalInterval(e.expr, env, lenMap, excl);
        const tname = baseType(typeStr(e.ty));
        const range = INT_RANGES[tname];
        if (range) return { lo: Math.max(x.lo, range.lo), hi: Math.min(x.hi, range.hi) };
        return x;
      }
      case "binary": {
        const a = this.evalInterval(e.l, env, lenMap, excl);
        const b = this.evalInterval(e.r, env, lenMap, excl);
        switch (e.op) {
          case "+": return { lo: a.lo + b.lo, hi: a.hi + b.hi };
          case "-": return { lo: a.lo - b.hi, hi: a.hi - b.lo };
          case "*": {
            const ps = [a.lo * b.lo, a.lo * b.hi, a.hi * b.lo, a.hi * b.hi].filter((x) => !Number.isNaN(x));
            if (!ps.length) return W;
            return { lo: Math.min(...ps), hi: Math.max(...ps) };
          }
          case "/": {
            if (b.lo > 0 || b.hi < 0) {
              const qs = [a.lo / b.lo, a.lo / b.hi, a.hi / b.lo, a.hi / b.hi];
              return { lo: Math.floor(Math.min(...qs)), hi: Math.ceil(Math.max(...qs)) };
            }
            return W;
          }
          case "%": {
            if (a.lo === a.hi && b.lo === b.hi && b.lo !== 0) return { lo: a.lo % b.lo, hi: a.lo % b.lo };
            if (b.lo > 0 || b.hi < 0) {
              const m = Math.max(Math.abs(b.lo), Math.abs(b.hi));
              return a.lo >= 0 ? { lo: 0, hi: m - 1 } : { lo: -(m - 1), hi: m - 1 };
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
      case "call": {
        if (e.f.k === "name") {
          if (e.f.name === "len" && e.args[0]) {
            if (exprLenKey(e.args[0]) !== null) return lenMap.get(exprLenKey(e.args[0])!) ?? { lo: 0, hi: Infinity };
            if (e.args[0].k === "array") return { lo: e.args[0].elems.length, hi: e.args[0].elems.length };
            if (e.args[0].k === "lit" && e.args[0].litKind === "str") return { lo: e.args[0].v.length, hi: e.args[0].v.length };
          }
          if (e.f.name === "abs" && e.args[0]) {
            const x = this.evalInterval(e.args[0], env, lenMap, excl);
            return x.lo >= 0 ? x : x.hi <= 0 ? { lo: -x.hi, hi: -x.lo } : { lo: 0, hi: Math.max(Math.abs(x.lo), Math.abs(x.hi)) };
          }
          if ((e.f.name === "min" || e.f.name === "max") && e.args.length >= 2) {
            // min/max are variadic: fold over ALL arguments, not only the first two.
            const ivs = e.args.map((a: any) => this.evalInterval(a, env, lenMap, excl));
            if (ivs.some((x: Interval) => Number.isNaN(x.lo) || Number.isNaN(x.hi))) return W;
            const pick = e.f.name === "min" ? Math.min : Math.max;
            return { lo: pick(...ivs.map((x: Interval) => x.lo)), hi: pick(...ivs.map((x: Interval) => x.hi)) };
          }
        }
        return W;
      }
      case "method": {
        if (e.name === "len") {
          if (exprLenKey(e.obj) !== null) return lenMap.get(exprLenKey(e.obj)!) ?? { lo: 0, hi: Infinity };
          if (e.obj.k === "array") return { lo: e.obj.elems.length, hi: e.obj.elems.length };
          if (e.obj.k === "lit") return { lo: String(e.obj.v).length, hi: String(e.obj.v).length };
        }
        if (e.name === "abs") return this.evalInterval({ k: "call", f: { k: "name", name: "abs" }, args: [e.obj] }, env, lenMap, excl);
        return W;
      }
      case "field": {
        if (e.name === "old" || e.name === "now" || e.name === "new") return this.evalInterval(e.obj, env, lenMap, excl);
        if (e.obj.k === "name" && e.obj.name === "self") return W;
        const base = this.evalInterval(e.obj, env, lenMap, excl);
        return base;
      }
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
        const c = cmpInterval(e.op, a, b, e.l, e.r, excl, this);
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
      const iv = env.get(e.name);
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
  // Integer-only: float literals or float-typed sides bail out (rounding).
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
      case "call": {
        const nm = e.f?.k === "name" ? e.f.name : null;
        return (nm === "len" || nm === "abs" || nm === "min" || nm === "max") && (e.args ?? []).every((a: any) => this.isPureForAtom(a));
      }
      case "method":
        return (e.name === "len" || e.name === "abs") && this.isPureForAtom(e.obj) && (e.args ?? []).every((a: any) => this.isPureForAtom(a));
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
      const key = "v:" + e.name;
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
    if ((e.k === "call" && e.f?.k === "name" && e.f.name === "len") || (e.k === "method" && e.name === "len")) {
      const target = e.k === "call" ? e.args[0] : e.obj;
      const key = "len:" + (exprLenKey(target) ?? exprSig(target));
      return { c: 0, terms: new Map([[key, 1]]), atoms: new Map([[key, e]]) };
    }
    if (!this.isPureForAtom(e)) return null;
    const key = "a:" + exprSig(e);
    return { c: 0, terms: new Map([[key, 1]]), atoms: new Map([[key, e]]) };
  }

  symbolicCmp(op: string, l: any, r: any, env: Map<string, Interval>, lenMap: Map<string, Interval>, excl: Map<string, Set<number>>): Tri {
    const hasFloatLit = (x: any): boolean => {
      if (!x || typeof x !== "object") return false;
      if (Array.isArray(x)) return x.some(hasFloatLit);
      if (x.k === "lit" && x.litKind === "float") return true;
      return Object.entries(x).some(([k, v]) => k !== "_ty" && k !== "sp" && (typeof v === "object" ? hasFloatLit(v) : false));
    };
    if (hasFloatLit(l) || hasFloatLit(r)) return null;
    for (const side of [l, r]) {
      const ty = (side as any)?._ty;
      if (typeof ty === "string" && family(ty) === "float") return null;
    }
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

export function collectCheckableFns(program: any): { node: any; owner: string }[] {
  const out: { node: any; owner: string }[] = [];
  const visit = (items: any[]) => {
    for (const item of items ?? []) {
      if (item.k === "fn" && item.body) out.push({ node: item, owner: "" });
      else if (item.k === "impl") {
        const owner = baseType(typeStr(item.forType));
        for (const sub of item.items ?? []) if (sub.k === "fn" && sub.body) out.push({ node: sub, owner });
      } else if (item.k === "mod" && item.inline) visit(item.inline);
    }
  };
  visit(program?.items ?? []);
  return out;
}

export interface Interval { lo: number; hi: number }
export type Tri = boolean | null;
export const I64_MIN = -(2 ** 53) + 1; // exact-integer JS number range used as Hattele's checked i64 envelope
export const I64_MAX = 2 ** 53 - 1;
export const INT_RANGES: Record<string, Interval> = {
  i8: { lo: -128, hi: 127 }, i16: { lo: -32768, hi: 32767 }, i32: { lo: -(2 ** 31), hi: 2 ** 31 - 1 },
  i64: { lo: I64_MIN, hi: I64_MAX }, u8: { lo: 0, hi: 255 }, u16: { lo: 0, hi: 65535 },
  u32: { lo: 0, hi: 2 ** 32 - 1 }, u64: { lo: 0, hi: I64_MAX }, usize: { lo: 0, hi: I64_MAX }, isize: { lo: I64_MIN, hi: I64_MAX },
};

function applyBound(iv: Interval, op: string, c: number) {
  switch (op) {
    case "<": iv.hi = Math.min(iv.hi, c - 1); break;
    case "<=": iv.hi = Math.min(iv.hi, c); break;
    case ">": iv.lo = Math.max(iv.lo, c + 1); break;
    case ">=": iv.lo = Math.max(iv.lo, c); break;
    case "==": iv.lo = c; iv.hi = c; break;
  }
}
function flipCmp(op: string): string {
  return { "<": ">", "<=": ">=", ">": "<", ">=": "<=", "==": "==", "!=": "!=" }[op] ?? op;
}
function cmpInterval(op: string, a: Interval, b: Interval, le: any, re: any, excl: Map<string, Set<number>>, checker: Checker): Tri {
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
const SANITIZER_BUILTINS = new Set(["sha256_hex", "hmac_sha256_hex", "pbkdf2_hex", "password_hash", "base64_encode", "json_stringify", "int", "float", "len", "secure_compare", "crypto_random_hex", "keygen_hex", "now_iso", "time_ms", "random_i64", "pq_sign", "pq_public", "pq_keygen"]);
const SECRET_SANITIZERS = new Set(["sha256_hex", "hmac_sha256_hex", "pbkdf2_hex", "password_hash", "secure_compare", "pq_sign"]);
const TAINT_SOURCE_BUILTINS = new Set(["input", "read_line", "env", "env_or", "http_get", "http_post", "http_get_async", "http_post_async", "read_file", "run_command", "list_dir"]);
const TAINT_SINKS: Record<string, number[]> = {
  run_command: [0],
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
  run_command: "exec",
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
export function exprLenKey(e: any): string | null {
  if (!e) return null;
  if (e.k === "name") return e.name;
  if (e.k === "field") {
    const base = exprLenKey(e.obj);
    return base === null ? null : `${base}.${e.name}`;
  }
  return null;
}

const _sigCache = new WeakMap<any, string>();
export function exprSig(e: any): string {
  if (e && typeof e === "object") {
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
        s += k + ":" + build(x[k]);
      }
      return s + "}";
    }
    if (typeof x === "string") return JSON.stringify(x);
    return String(x);
  };
  const out = build(e);
  if (e && typeof e === "object") _sigCache.set(e, out);
  return out;
}
export function cloneAst(e: any): any {
  if (Array.isArray(e)) return e.map(cloneAst);
  if (e && typeof e === "object") {
    const o: any = {};
    for (const k of Object.keys(e)) {
      if (k === "_sig" || k === "_ty" || k === "_structName" || k === "_bodyTy" || k === "_retTy" || k === "_elemTy") continue;
      o[k] = cloneAst(e[k]);
    }
    return o;
  }
  return e;
}
export function substituteResult(expr: any, resultExpr: any): any {
  if (!expr || typeof expr !== "object") return expr;
  if (Array.isArray(expr)) return expr.map((x) => substituteResult(x, resultExpr));
  if (expr.k === "name" && expr.name === "result") return cloneAst(resultExpr);
  const o: any = {};
  for (const k of Object.keys(expr)) {
    if (k === "_sig") continue;
    o[k] = substituteResult(expr[k], resultExpr);
  }
  return o;
}
export interface RelAssumption { lk: string; op: string; rk: string }
// True when re-evaluating this contract expression gives the same value.
// Calls (other than len/abs/min/max) may read clocks, randomness or mutable
// state, so `r() == r()` must not be assumed/proved by syntax equality.
export function exprDeterministic(e: any): boolean {
  if (!e || typeof e !== "object") return true;
  if (Array.isArray(e)) return e.every(exprDeterministic);
  if (e.k === "call") {
    const nm = e.f?.k === "name" ? e.f.name : null;
    if (!(nm === "len" || nm === "abs" || nm === "min" || nm === "max")) return false;
  }
  if (e.k === "method" && !(e.name === "len" || e.name === "abs")) return false;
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
    if (op === ">=" || op === "<=" || op === "==") return true;
    if (op === ">" || op === "<" || op === "!=") return false;
    return null;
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
export function assumptionsFromExprs(exprs: any[]): RelAssumption[] {
  const out: RelAssumption[] = [];
  const visit = (e: any, neg: boolean) => {
    if (!e) return;
    if (e.k === "unary" && e.op === "!") { visit(e.expr, !neg); return; }
    if (e.k === "binary" && e.op === "&&" && !neg) { visit(e.l, false); visit(e.r, false); return; }
    if (e.k === "binary" && ["<", "<=", ">", ">=", "==", "!="].includes(e.op)) {
      // Only pure expressions can be carried from requires to ensures.
      if (!exprDeterministic(e.l) || !exprDeterministic(e.r)) return;
      let op = e.op;
      if (neg) op = op === "<" ? ">=" : op === "<=" ? ">" : op === ">" ? "<=" : op === ">=" ? "<" : op;
      out.push({ lk: exprSig(e.l), op, rk: exprSig(e.r) });
    }
  };
  for (const e of exprs) visit(e, false);
  return out;
}
function collectNames(e: any): string[] {
  const out = new Set<string>();
  const visit = (x: any) => {
    if (!x || typeof x !== "object") return;
    if (x.k === "name") out.add(x.name);
    for (const v of Object.values(x)) { if (Array.isArray(v)) v.forEach(visit); else if (v && typeof v === "object") visit(v); }
  };
  visit(e);
  return [...out];
}
function bindIntervalPattern(pat: any, iv: Interval, env: Map<string, Interval>) {
  if (!pat) return;
  if (pat.k === "pname") env.set(pat.name, iv);
  else if (pat.k === "pname_or_variant") env.set(pat.name, iv);
  else if (pat.k === "ptuple") pat.elems.forEach((e: any) => bindIntervalPattern(e, { lo: -Infinity, hi: Infinity }, env));
  else if (pat.k === "pref") bindIntervalPattern(pat.inner, iv, env);
  else if (pat.k === "pvariant") (pat.args ?? []).forEach((e: any) => bindIntervalPattern(e, iv, env));
  else if (pat.k === "pstruct") pat.fields.forEach((f: any) => bindIntervalPattern(f.pat, iv, env));
}
function applyAssignInterval(target: any, env: Map<string, Interval>, evalIv: (e: any, env: Map<string, Interval>) => Interval, checker: Checker) {
  if (!target || target.k !== "assign") return;
  const name = target.target.k === "name" ? target.target.name : null;
  if (!name) return;
  if (target.op === "=") env.set(name, evalIv(target.value, env));
  else if (target.op === "+=") {
    const cur = env.get(name) ?? { lo: -Infinity, hi: Infinity };
    const v = evalIv(target.value, env);
    env.set(name, { lo: cur.lo + v.lo, hi: cur.hi + v.hi });
  } else if (target.op === "-=") {
    const cur = env.get(name) ?? { lo: -Infinity, hi: Infinity };
    const v = evalIv(target.value, env);
    env.set(name, { lo: cur.lo - v.hi, hi: cur.hi - v.lo });
  } else env.set(name, { lo: -Infinity, hi: Infinity });
}
