// Smart memory allocation static analyzer (`hattele mem`).
// Walks the checked AST and reports allocation hot spots with concrete,
// actionable recommendations: capacity hints (Vec::with_capacity / reserve),
// arena bulk allocation (arena_alloc / arena_vec / arena_string), buffer
// pooling (pool_get / pool_put), clone elimination, and string-concat-in-loop.
import { collectCheckableFns } from "./checker.ts";

export interface MemFnReport {
  name: string;
  allocations: number;
  loopAllocations: number;
  clones: number;
  pushes: number;
  capacityHints: number;
  arenaUses: number;
  poolUses: number;
  stringConcats: number;
  loopStringConcats: number;
  recommendations: string[];
}

export interface MemReport {
  functions: MemFnReport[];
  totals: {
    allocations: number;
    loopAllocations: number;
    clones: number;
    pushes: number;
    capacityHints: number;
    arenaUses: number;
    poolUses: number;
    stringConcats: number;
    loopStringConcats: number;
  };
  suggestions: string[];
}

const ARENA_FNS = new Set(["arena_new", "arena_alloc", "arena_vec", "arena_string", "arena_used", "arena_count", "arena_reset", "arena_free"]);
const POOL_FNS = new Set(["pool_new", "pool_get", "pool_put", "pool_size"]);
const CAP_FNS = new Set(["vec_with_capacity", "map_with_capacity"]);

function calleeName(e: any): string | null {
  const f = e?.f;
  if (!f) return null;
  if (f.k === "name") return f.name;
  if (f.k === "path") return f.parts.join("::");
  return null;
}

export function analyzeMemory(program: any): MemReport {
  const fns: MemFnReport[] = [];
  const byName = new Map<string, MemFnReport>();
  const blank = (name: string): MemFnReport => ({
    name, allocations: 0, loopAllocations: 0, clones: 0, pushes: 0,
    capacityHints: 0, arenaUses: 0, poolUses: 0, stringConcats: 0, loopStringConcats: 0,
    recommendations: [],
  });
  const current = (name: string): MemFnReport => {
    let r = byName.get(name);
    if (!r) { r = blank(name); byName.set(name, r); fns.push(r); }
    return r;
  };

  const walk = (x: any, fnName: string, loopDepth: number): void => {
    if (!x || typeof x !== "object") return;
    if (Array.isArray(x)) { x.forEach((c) => walk(c, fnName, loopDepth)); return; }
    const rep = current(fnName);
    const k = x.k;
    const inLoop = loopDepth > 0;
    if (k === "macro" && x.name === "vec") { rep.allocations++; if (inLoop) rep.loopAllocations++; }
    if (k === "array") { rep.allocations++; if (inLoop) rep.loopAllocations++; }
    if (x.op === (k === "assign" ? "+=" : "+") && (k === "binary" || k === "assign") && (k === "assign" ? x.target : x)._ty === "str") {
      rep.stringConcats++; if (inLoop) rep.loopStringConcats++;
    }
    if (k === "call") {
      const nm = calleeName(x);
      if (nm === "vec_with_capacity" || nm === "map_with_capacity" || (nm && nm.endsWith("::with_capacity"))) rep.capacityHints++;
      else if (nm && ARENA_FNS.has(nm.split("::").pop()!)) rep.arenaUses++;
      else if (nm && POOL_FNS.has(nm.split("::").pop()!)) rep.poolUses++;
    }
    if (k === "method") {
      if (x.name === "clone") rep.clones++;
      if (x.name === "push") rep.pushes++;
      if (x.name === "reserve" || x.name === "shrink_to_fit") rep.capacityHints++;
    }
    const childLoop = (k === "while" || k === "for" || k === "loop") ? loopDepth + 1 : loopDepth;
    for (const key in x) {
      if (key === "sp" || key.charCodeAt(0) === 95) continue;
      const v = x[key];
      if (Array.isArray(v)) v.forEach((c) => walk(c, fnName, childLoop));
      else if (v && typeof v === "object") walk(v, fnName, childLoop);
    }
  };

  const seen = new Set<any>();
  for (const { node, owner } of collectCheckableFns(program)) {
    if (seen.has(node._decl ?? node)) continue; // the code of a generic function is there for each set of its types
    seen.add(node._decl ?? node);
    const name = owner ? `${owner}::${node.name}` : node.name;
    current(name);
    walk(node.body, name, 0);
  }

  const totals = { allocations: 0, loopAllocations: 0, clones: 0, pushes: 0, capacityHints: 0, arenaUses: 0, poolUses: 0, stringConcats: 0, loopStringConcats: 0 };
  const suggestionSet = new Set<string>();
  for (const r of fns) {
    for (const key of Object.keys(totals) as (keyof typeof totals)[]) totals[key] += (r as any)[key] ?? 0;
    const recs: string[] = [];
    if (r.loopAllocations > 0) recs.push(`${r.name}: ${r.loopAllocations} allocation(s) inside loop(s) — hoist with Vec::with_capacity(n), put temporaries in an arena (arena_alloc/arena_vec + arena_reset), or recycle buffers with pool_get/pool_put`);
    if (r.loopStringConcats > 0) recs.push(`${r.name}: string concatenation inside a loop — collect parts in a Vec<str> and join("") once instead`);
    if (r.clones > 0) recs.push(`${r.name}: ${r.clones} clone() call(s) copy data — prefer & borrowing, moving, or arena_alloc registration where the value is temporary`);
    if (r.pushes >= 3 && r.capacityHints === 0) recs.push(`${r.name}: push-heavy code (${r.pushes} pushes) with no capacity hint — start with Vec::with_capacity(n) or call reserve(n) to avoid repeated growth`);
    if (r.allocations > 0 && r.loopAllocations === 0 && r.arenaUses === 0 && r.poolUses === 0 && r.capacityHints === 0) {
      recs.push(`${r.name}: allocates without any smart-allocation hint — Vec::with_capacity(n) for known sizes, an Arena for bulk-temporary data, or a Pool for reused scratch buffers`);
    }
    r.recommendations = recs;
    recs.forEach((s) => suggestionSet.add(s.replace(/^[^:]+: /, "")));
  }
  return { functions: fns, totals, suggestions: [...suggestionSet] };
}
