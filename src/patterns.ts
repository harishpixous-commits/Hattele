// Is every value matched, and can every arm be reached? The usefulness algorithm of
// Maranget ("Warnings for pattern matching", 2007) over constructors and integer ranges.
import { INT_RANGES, prune, show, type Ty, type TypeEngine } from "./types.ts";

/** `*` matches anything; `=` one constructor; `..` a range of integers or code points. */
type Pat = { k: "*" } | { k: "="; c: string; a: Pat[] } | { k: ".."; lo: number; hi: number };
const WILD: Pat = { k: "*" };
type Report = (msg: string, sp: any, code: string) => void;

/** The constructors of a type and their fields; null when there are too many to list. */
function constructors(eng: TypeEngine, t0: Ty): Map<string, Ty[]> | null {
  const t = prune(t0);
  if (t.v) return null;
  if (t.n === "bool") return new Map([["true", []], ["false", []]]);
  if (t.n === "Option") return new Map([["Some", [t.a[0]]], ["None", []]]);
  if (t.n === "Result") return new Map([["Ok", [t.a[0]]], ["Err", [t.a[1]]]]);
  if (t.n === "(") return new Map([["(", t.a]]);
  const e = eng.enums.get(t.n), d = e ?? eng.structs.get(t.n);
  if (!d) return null;
  const gens = new Map(d.generics.map((g, i) => [g, t.a[i]]));
  const types = (list: any[]) => list.map((x) => eng.type(x, gens, t));
  if (e) return new Map([...e.variants].map(([n, v]) => [n, types(v.fields ?? (v.structFields ?? []).map((f: any) => f.ty))]));
  return new Map([[t.n, types(d.node.tupleFields ?? (d.node.fields ?? []).filter((f: any) => !f.ghost).map((f: any) => f.ty))]]);
}
function fieldNames(eng: TypeEngine, t0: Ty, c: string): string[] | null {
  const t = prune(t0);
  if (t.v) return null;
  const v = eng.enums.get(t.n)?.variants.get(c), s = eng.structs.get(t.n)?.node;
  const fields = v ? v.structFields : s && !s.tupleFields ? s.fields : null;
  return fields ? fields.filter((f: any) => !f.ghost).map((f: any) => f.name) : null;
}
function span(t0: Ty): [number, number] | null {
  const t = prune(t0);
  if (t.v) return t.lit ? [INT_RANGES.i64.lo, INT_RANGES.i64.hi] : null;
  if (t.n === "char") return [0, 0x10ffff];
  const r = INT_RANGES[t.n];
  return r ? [r.lo, r.hi] : null;
}
const code = (v: any): number => (typeof v === "string" ? v.codePointAt(0) ?? 0 : v);

function lower(eng: TypeEngine, p: any, t0: Ty): Pat {
  switch (p.k) {
    case "pref": return lower(eng, p.inner, t0);
    case "plit": return p.litKind === "bool" ? { k: "=", c: String(p.v), a: [] } : span(t0) ? { k: "..", lo: code(p.v), hi: code(p.v) } : { k: "=", c: JSON.stringify(p.v), a: [] };
    case "prange": return { k: "..", lo: code(p.lo), hi: code(p.hi) - (p.incl ? 0 : 1) };
    case "ptuple": { const fs = constructors(eng, t0)?.get("(") ?? []; return { k: "=", c: "(", a: fs.map((ft, i) => lower(eng, p.elems[i], ft)) }; }
    case "pname_or_variant": {
      if (eng.variants.has(p)) return { k: "=", c: p.name, a: [] };
      const t = prune(t0);
      return !t.v && t.n === p.name && eng.structs.has(p.name) ? { k: "=", c: p.name, a: [] } : WILD;
    }
    case "pvariant": {
      const c = p.path[p.path.length - 1], t = prune(t0), name = !t.v && eng.structs.has(t.n) ? t.n : c, fs = constructors(eng, t0)?.get(name) ?? [];
      return { k: "=", c: name, a: fs.map((ft, i) => (p.args[i] ? lower(eng, p.args[i], ft) : WILD)) };
    }
    case "pstruct": {
      const c = p.path[p.path.length - 1], t = prune(t0), name = !t.v && eng.structs.has(t.n) ? t.n : c, fs = constructors(eng, t0)?.get(name) ?? [], names = fieldNames(eng, t0, name) ?? [];
      return { k: "=", c: name, a: fs.map((ft, i) => { const f = p.fields.find((x: any) => x.name === (names[i] ?? String(i))); return f ? lower(eng, f.pat, ft) : WILD; }) };
    }
    default: return WILD;
  }
}

/** A row of values that `q` matches and no row does, or null. */
function useful(eng: TypeEngine, rows: Pat[][], q: Pat[], types: Ty[], budget: { n: number }): Pat[] | null {
  if (!q.length) return rows.length ? null : [];
  if (budget.n-- <= 0) return null;
  const head = q[0], rest = q.slice(1), t = types[0], more = types.slice(1);
  const into = (c: string, arity: number, fs: Ty[], first: Pat[]): Pat[] | null => {
    const sub: Pat[][] = [];
    for (const r of rows) {
      const p = r[0];
      if (p.k === "*") sub.push([...Array(arity).fill(WILD), ...r.slice(1)]);
      else if (p.k === "=" && p.c === c) sub.push([...p.a, ...r.slice(1)]);
    }
    const w = useful(eng, sub, [...first, ...rest], [...fs, ...more], budget);
    return w && [{ k: "=", c, a: w.slice(0, arity) }, ...w.slice(arity)];
  };
  const within = (lo: number, hi: number): Pat[] | null => {
    // Cut the range where some row's range starts or ends; inside a piece all values are alike.
    const cuts = new Set<number>([lo]);
    for (const r of rows) { const p = r[0]; if (p.k === "..") { if (p.lo > lo && p.lo <= hi) cuts.add(p.lo); if (p.hi >= lo && p.hi < hi) cuts.add(p.hi + 1); } }
    const at = [...cuts].sort((x, y) => x - y);
    for (let i = 0; i < at.length; i++) {
      const a = at[i], b = i + 1 < at.length ? at[i + 1] - 1 : hi;
      const sub = rows.filter((r) => r[0].k === "*" || (r[0].k === ".." && r[0].lo <= a && r[0].hi >= b)).map((r) => r.slice(1));
      const w = useful(eng, sub, rest, more, budget);
      if (w) return [{ k: "..", lo: a, hi: b }, ...w];
    }
    return null;
  };
  if (head.k === "=") return into(head.c, head.a.length, constructors(eng, t)?.get(head.c) ?? head.a.map(() => t), head.a);
  if (head.k === "..") return head.lo > head.hi ? null : within(head.lo, head.hi);
  const r = span(t);
  if (r) return rows.some((x) => x[0].k === "..") ? within(r[0], r[1]) : viaDefault(WILD);
  const all = constructors(eng, t);
  if (all) {
    const used = new Set(rows.map((x) => (x[0].k === "=" ? x[0].c : "")));
    if (![...all.keys()].some((c) => used.has(c))) return viaDefault(WILD);
    for (const [c, fs] of all) {
      const w = into(c, fs.length, fs, fs.map(() => WILD));
      if (w) return w;
    }
    return null;
  }
  return viaDefault(WILD);
  function viaDefault(shown: Pat): Pat[] | null {
    const w = useful(eng, rows.filter((x) => x[0].k === "*").map((x) => x.slice(1)), rest, more, budget);
    return w && [shown, ...w];
  }
}

function text(eng: TypeEngine, p: Pat, t0: Ty): string {
  if (p.k === "*") return "_";
  const t = prune(t0);
  if (p.k === "..") {
    const isChar = !t.v && t.n === "char", s = (v: number) => (isChar ? `'${String.fromCodePoint(v)}'` : String(v)), r = span(t0);
    if (p.lo === p.hi) return s(p.lo);
    if (isChar && (p.lo < 32 || p.hi === 0x10ffff)) return "_";
    return r && p.lo === r[0] ? `..=${s(p.hi)}` : r && p.hi === r[1] ? `${s(p.lo)}..` : `${s(p.lo)}..=${s(p.hi)}`;
  }
  const fs = constructors(eng, t0)?.get(p.c) ?? [], inner = p.a.map((x, i) => text(eng, x, fs[i] ?? t0));
  if (p.c === "(") return `(${inner.join(", ")})`;
  const en = !t.v && eng.enums.has(t.n) ? `${t.n}::${p.c}` : p.c, names = fieldNames(eng, t0, p.c);
  if (names) { const shown = names.map((n, i) => `${n}: ${inner[i]}`).filter((x) => !x.endsWith(": _")); return `${en} { ${[...shown, ...(shown.length < names.length ? [".."] : [])].join(", ")} }`; }
  return inner.length ? `${en}(${inner.join(", ")})` : en;
}

/** A value `p` does not match, as text; null when it matches every value of the type. */
export function irrefutable(eng: TypeEngine, p: any, t: Ty): string | null {
  const w = useful(eng, [[lower(eng, p, t)]], [WILD], [t], { n: 5000 });
  return w && text(eng, w[0], t);
}

export function checkMatch(eng: TypeEngine, e: any, t: Ty, error: Report, warn: Report): void {
  const rows: Pat[][] = [], budget = { n: 20000 };
  for (const arm of e.arms) {
    let reached = false;
    for (const pat of arm.pats) {
      const p = [lower(eng, pat, t)];
      if (useful(eng, rows, p, [t], budget)) reached = true;
      if (!arm.guard) rows.push(p);
    }
    if (!reached && budget.n > 0) warn("unreachable pattern arm", arm.body.sp ?? arm.sp, "unreachable-arm");
  }
  // List a few of the values that are missing, not only the first.
  const missing: string[] = [];
  while (missing.length < 4) {
    const w = useful(eng, rows, [WILD], [t], budget);
    if (!w) break;
    const s = text(eng, w[0], t);
    if (missing.includes(s)) break;
    missing.push(s);
    rows.push([w[0]]);
    if (s === "_") break;
  }
  if (missing.length) error(`non-exhaustive match on \`${show(t)}\`: missing pattern${missing.length === 1 ? "" : "s"} ${missing.join(", ")}`, e.sp, "non-exhaustive");
}
