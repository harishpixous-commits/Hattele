import { readFileSync, writeFileSync } from "node:fs";
const path = "C:/Hattele/src/checker.ts";
let s = readFileSync(path, "utf8");
function rep(o, n, label) {
  if (!s.includes(o)) { console.error("NOT FOUND:", label); process.exit(1); }
  s = s.replace(o, n); console.log("ok:", label);
}

// --- VarInfo used/sp ---
rep(`interface VarInfo { ty: string; mut: boolean; moved?: boolean }`,
`interface VarInfo { ty: string; mut: boolean; moved?: boolean; used?: boolean; sp?: any }`, "VarInfo used/sp");

// bindPattern records declaration spans
rep(`      case "pname": scope.set(pat.name, { ty, mut: !!pat.mut }); break;`,
`      case "pname": scope.set(pat.name, { ty, mut: !!pat.mut, sp: pat.sp }); break;`, "pname sp");
rep(`        if (found && /^[A-Z]/.test(pat.name) && (found.def.fields?.length ?? 0) === 0) break;
        scope.set(pat.name, { ty, mut: false });`,
`        if (found && /^[A-Z]/.test(pat.name) && (found.def.fields?.length ?? 0) === 0) break;
        scope.set(pat.name, { ty, mut: false, sp: pat.sp });`, "pname_or_variant sp");

// lookup marks used — done in name inference case
rep(`      case "name": {
        const v = this.lookup(scopes, e.name);`,
`      case "name": {
        const v = this.lookup(scopes, e.name);
        if (v) v.used = true;`, "mark used");

// mergeMoved also merges used flags (branch clones would otherwise lose uses)
rep(`        for (const [k, v] of snap[i]) {
          if (v.moved) {
            const cur = scopes[i].get(k);
            if (cur) cur.moved = true;
          }
        }`,
`        for (const [k, v] of snap[i]) {
          const cur = scopes[i].get(k);
          if (!cur) continue;
          if (v.moved) cur.moved = true;
          if (v.used) cur.used = true;
        }`, "merge used");

// warnUnused helper + block scope check
rep(`  inferBlock(block: any, expected: string, scopes: Map<string, VarInfo>[], ctx: any): string {
    scopes.push(new Map());`,
`  warnUnused(scope: Map<string, VarInfo>) {
    for (const [name, v] of scope) {
      if (!v.used && !name.startsWith("_") && name !== "self" && v.sp) {
        this.warn("unused variable " + name, v.sp, "unused-variable");
      }
    }
  }

  inferBlock(block: any, expected: string, scopes: Map<string, VarInfo>[], ctx: any): string {
    scopes.push(new Map());
    const blockScope = scopes[scopes.length - 1];`, "warnUnused + blockScope");
rep(`    scopes.pop();
    block._ty = tt;
    return tt;`,
`    this.warnUnused(blockScope);
    scopes.pop();
    block._ty = tt;
    return tt;`, "block unused warn");

// params sp + unused-param check at end of checkFn
rep(`    for (const p of node.params) {
      if (p.selfKind) env.set("self", { ty: owner || "unknown", mut: p.selfKind === "mutref" });
      else if (p.name !== "_") env.set(p.name, { ty: this.paramType(p, new Set(node.generics ?? [])), mut: !!p.mut });
    }`,
`    for (const p of node.params) {
      if (p.selfKind) env.set("self", { ty: owner || "unknown", mut: p.selfKind === "mutref", sp: p.sp });
      else if (p.name !== "_") env.set(p.name, { ty: this.paramType(p, new Set(node.generics ?? [])), mut: !!p.mut, sp: p.sp });
    }`, "param sp");
rep(`    // verification pass for this function
    this.verifyFn(node, owner);`,
`    this.warnUnused(env);
    // verification pass for this function (per-function obligation cache)
    this.verifyFnCached(node, owner);`, "param unused + cached verify");

// --- verification cache machinery ---
rep(`  constructor(public program: any) {
    this.collect();
  }`,
`  verifyCache?: Map<string, Obligation[]>;
  private _registryFp: string | null = null;
  constructor(public program: any, opts?: { verifyCache?: Map<string, Obligation[]> }) {
    this.verifyCache = opts?.verifyCache;
    this.collect();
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
    if (!this.verifyCache || !node.body) { this.verifyFn(node, owner); return; }
    const key = this.registryFingerprint() + "\\n" + exprSig(node);
    const hit = this.verifyCache.get(key);
    if (hit) {
      for (const o of hit) this.obligations.push({ ...o });
      return;
    }
    const before = this.obligations.length;
    this.verifyFn(node, owner);
    this.verifyCache.set(key, this.obligations.slice(before).map((o) => ({ ...o })));
  }`, "verify cache");

// --- interprocedural ensures + invariant induction step (inside walkExpr) ---
rep(`      if (e.k === "for") {
        walkExpr(e.iter, env, extraRels);`,
`      if ((e.k === "call" || e.k === "method") && e._sig?.node?.contracts?.ensures?.length) {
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
        walkExpr(e.iter, env, extraRels);`,
"interproc ensures (initial)");

// reqRels definition near baseAssumptions
rep(`    const baseAssumptions: any[] = [...(node.contracts?.requires ?? [])];`,
`    const baseAssumptions: any[] = [...(node.contracts?.requires ?? [])];
    const reqRels = assumptionsFromExprs(baseAssumptions);`, "reqRels");

writeFileSync(path, s, "utf8");
console.log("power1 part done");
