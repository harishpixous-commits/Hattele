// sin, cos, tan, exp, ln, log2, log10 and powers give the float nearest to the exact value.
// 1. Answers of MPFR, a library known to round right: test/fixtures/math.txt has the inputs out of
//    240 million whose exact values lie nearest to the middle between two floats, and the edges.
// 2. The quick way of src/math.ts against the exact one, and that one against more bits.
// 3. The proof that the quick way is never off by more than it says. It takes the formulas out of the
//    program text and adds up the most that every rounding can change, for each row of the tables.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { common } from "../src/common.ts";
import { MATH } from "../src/math.ts";

const FNS = ["sin", "cos", "tan", "exp", "ln", "log2", "log10"], fn = (f: string) => common[f === "pow" ? "__num_powf" : `__num_${f}`];
const LINES = readFileSync(join(import.meta.dir, "fixtures", "math.txt"), "utf8").trim().split(/\r?\n/).map((l) => l.split(" "));

let seed = 1; // the same numbers in every run
const bits = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), seed | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return (t ^ (t >>> 14)) >>> 0; };
const rnd = () => (bits() * 2097152 + (bits() >>> 11)) / 2 ** 53, sign = () => (bits() & 1 ? 1 : -1);
const angles = [() => sign() * rnd() * 10, () => sign() * rnd() * 4e5, () => sign() * rnd() * 2 ** (bits() % 1000), () => sign() * rnd() * 2 ** -(bits() % 26), () => (1 + bits() % 1e6) * Math.PI / 2];
const exponents = [() => sign() * rnd() * 5, () => sign() * rnd() * 709, () => -700 - rnd() * 45, () => sign() * rnd() * 2 ** -(bits() % 54)];
const positive = [() => rnd() * 100, () => 1 + sign() * rnd() * 2 ** -(1 + bits() % 50), () => rnd() * 2 ** (bits() % 2000 - 1000), () => rnd() * 2 ** -1022];
/** Calls f with the names of the functions and random numbers x (and y) of every size. */
function inputs(count: number, f: (name: string, x: number, y: number) => void) {
  for (const name of FNS) for (let n = 0; n < count; n++) {
    const list = name === "exp" ? exponents : name.startsWith("l") ? positive : angles, x = list[n % list.length]();
    if (x && x !== 1) f(name, x, 0);
  }
  for (let n = 0; n < 2 * count; n++) {
    const x = [rnd() * 10, 1 + rnd() * 0.01, n & 4 ? bits() % 300000 + 2 : (1 + rnd()) * 2 ** (bits() % 510 - 255), rnd() * 2 ** (bits() % 600 - 300)][n % 4], y = [sign() * rnd() * 10, rnd() * 5000, 3 + bits() % 2, sign() * rnd()][n % 4];
    if (x && y && x !== 1) f("pow", x, y);
  }
}

describe("math", () => {
  test("the answers of MPFR", () => {
    expect(LINES.filter(([f, ...v]) => !Object.is(fn(f)(+v[0], v.length > 2 ? +v[1] : 0), +v.at(-1)!))).toEqual([]);
    expect(LINES.length).toBeGreaterThan(350);
  });

  test("zero, infinity and NaN", () => {
    const { __num_sin: sin, __num_cos: cos, __num_tan: tan, __num_exp: exp, __num_ln: ln, __num_log2: log2, __num_log10: log10, __num_powf: pow } = common, i = Infinity;
    expect([sin(0), sin(-0), tan(0), tan(-0), cos(0), exp(0), exp(-0), ln(1), log2(1), log10(1)]).toEqual([0, -0, 0, -0, 1, 1, 1, 0, 0, 0]);
    expect([sin(i), sin(-i), cos(i), tan(-i), ln(-1), log2(-0.5), log10(-i), ln(NaN), exp(NaN), sin(NaN)]).toEqual(Array(10).fill(NaN));
    expect([exp(i), exp(-i), exp(709.79), exp(-745.14), ln(i), ln(0), ln(-0), log2(i), log10(0)]).toEqual([i, 0, i, 0, i, -i, -i, i, -i]);
    for (const x of [0, -0, 1, -1, 0.5, -0.5, 2, -2, 3, i, -i, NaN]) for (const y of [0, -0, 1, -1, 2, 3, -3, 0.5, -1.5, 9007199254740992, i, -i, NaN]) {
      const want = x === 1 || (x === -1 && Math.abs(y) === i) ? 1 : x ** y; // the two cases where JavaScript says NaN
      if (!Object.is(pow(x, y), want)) throw new Error(`${x}^${y} is ${pow(x, y)}, not ${want}`);
    }
  });

  test("the quick way and the exact way agree", () => {
    const wrong: string[] = [];
    inputs(1000, (f, x, y) => { const a = fn(f)(x, y), b = common.__mexact(f, x, y); if (!Object.is(a, b)) wrong.push(`${f} ${x} ${y}: ${a}, exactly ${b}`); });
    expect(wrong).toEqual([]);
  });

  test("the exact way is as exact as it says", () => {
    let most = 0;
    inputs(150, (f, x, y) => {
      const [n, k, wrong] = common.__mvalue(f, x, y, 192), [m, j] = common.__mvalue(f, x, y, 1000), [diff, e] = EXACT.sub([n, k - 192], [m, j - 1000]);
      if (y * common.__num_ln(x) < 1000) most = Math.max(most, Number(diff < 0n ? -diff : diff) * 2 ** (e - k + 192) / Number(wrong));
    });
    expect(most).toBeLessThan(1 / 16);
  });
});

// ---- the proof ----

/** A kind of numbers. */
interface Kind<T> { num(v: number): T; add(a: T, b: T): T; sub(a: T, b: T): T; mul(a: T, b: T): T }
/** The value of a formula made of + - * and parentheses. */
function calc<T>(text: string, env: Record<string, T>, k: Kind<T>): T {
  const tokens = text.match(/\d[\d.]*(?:e-?\d+)?|\w+|\S/g)!;
  let i = 0;
  const atom = (): T => {
    const t = tokens[i++];
    if (t === "(") { const v = sum(); i++; return v; }
    if (t === "-") return k.sub(k.num(0), atom());
    if (/^\d/.test(t)) return k.num(+t);
    if (!(t in env)) throw new Error(`what is ${t} in ${text}?`);
    return env[t];
  };
  const product = (): T => { let v = atom(); while (tokens[i] === "*") { i++; v = k.mul(v, atom()); } return v; };
  const sum = (): T => { let v = product(); while (tokens[i] === "+" || tokens[i] === "-") v = tokens[i++] === "+" ? k.add(v, product()) : k.sub(v, product()); return v; };
  const v = sum();
  if (i !== tokens.length) throw new Error(`${tokens.slice(i).join(" ")} is left over of ${text}`);
  return v;
}
/** What the program text sets `name` to. */
function formula(name: string, text: string): string {
  const at = text.search(new RegExp(`(?<![\\w.\\]])${name.replace(/[[\]]/g, "\\$&")} = `));
  if (at < 0) throw new Error(`no formula for ${name}`);
  const start = text.indexOf("= ", at) + 2;
  let i = start;
  for (let depth = 0; depth || !/[,;?]/.test(text[i]); i++) depth += /[([]/.test(text[i]) ? 1 : /[)\]]/.test(text[i]) ? -1 : 0;
  return text.slice(start, i);
}
/** `text` with other words for some parts, which all have to be there. */
const swap = (text: string, ...pairs: [string, string][]) => pairs.reduce((s, [a, b]) => { if (!s.includes(a)) throw new Error(`no ${a} in ${s}`); return s.replaceAll(a, b); }, text);
/** From one piece of text up to another. */
const between = (text: string, from: string, to: string) => { const i = text.indexOf(from), j = text.indexOf(to, i); if (i < 0 || j < 0) throw new Error(`no ${from} .. ${to}`); return text.slice(i, j); };
const constant = (text: string, pattern: RegExp) => { const m = pattern.exec(text); if (!m) throw new Error(`no ${pattern}`); return Math.abs(+m[1]); };

/** Exact numbers m * 2^e. */
type Exact = [m: bigint, e: number];
const exact = (v: number): Exact => { let e = 0; while (v % 1) { v *= 2; e--; } return [BigInt(v), e]; };
const EXACT: Kind<Exact> = {
  num: exact, mul: (a, b) => [a[0] * b[0], a[1] + b[1]], sub: (a, b) => EXACT.add(a, [-b[0], b[1]]),
  add: (a, b) => { const e = Math.min(a[1], b[1]); return [(a[0] << BigInt(a[1] - e)) + (b[0] << BigInt(b[1] - e)), e]; },
};
const FLOAT: Kind<number> = { num: Number, add: (a, b) => a + b, sub: (a, b) => a - b, mul: (a, b) => a * b };

/** A float that is at most m, and at most e away from the number it stands for. */
interface Bound { m: number; e: number; two?: boolean }
const EPS = 2 ** -53, upTo = (m: number, e = 0): Bound => ({ m, e });
/** `round` is the most that rounding to a float can change a number up to m. */
const bounds = (round: (m: number) => number): Kind<Bound> & { round(m: number): number } => {
  const add = (a: Bound, b: Bound) => upTo(a.m + b.m, a.e + b.e + round(a.m + b.m));
  return {
    round, add, sub: add, mul: (a, b) => upTo(a.m * b.m, a.m * b.e + b.m * a.e + a.e * b.e + (a.two || b.two ? 0 : round(a.m * b.m))),
    num: (v) => { // a number with many digits stands for a fraction
      if (Number.isInteger(v * 1024)) return { m: v, e: 0, two: Math.log2(v) % 1 === 0 };
      if (![1, 2, 17].some((p) => p / Math.round(p / v) === v)) throw new Error(`${v} is no fraction`);
      return upTo(v, v * EPS);
    },
  };
};
/** Half a unit in the last place of m. */
const half = (m: number) => (m > 0 ? 2 ** (Math.floor(Math.log2(m) + 1e-12) - 53) : 0);
/** BOUND is for numbers of a known size. With SCALED errors grow in proportion, so sizes can be in units of something. */
const BOUND = bounds(half), SCALED = bounds((m) => m * EPS);
/** The error of h + l, when the program has rounded l + e and l - e. */
const total = (l: Bound, { round } = BOUND) => l.e + round(l.m * 1.000001);
/** Neighbours that cover lo..hi. */
const steps = (lo: number, hi: number, n: number) => Array.from({ length: n }, (_, i): [number, number] => [lo * (hi / lo) ** (i / n), lo * (hi / lo) ** ((i + 1) / n)]);
/** Also what the program allows is rounded. */
const within = (error: number, limit: number) => expect(error / limit).toBeLessThan(0.999);

const Q = 600, PI: Exact = [common.__mconst("pi", Q), -Q], LN2: Exact = [common.__mconst("ln2", Q), -Q];
/** How far a sum of floats is from an exact number. */
function off(parts: number[], value: Exact): number {
  const [m, e] = parts.reduce((a, p) => EXACT.sub(a, exact(p)), value), n = m < 0n ? -m : m, d = Math.max(0, n.toString(2).length - 60);
  return (Number(n >> BigInt(d)) + 1) * 2 ** (e + d);
}
const body = (name: string) => between(MATH, `function ${name}(`, "\n}\n");
const SIN = body("__msin"), TAN = body("__num_tan"), REDUCE = body("__mreduce"), LN = between(body("__num_ln"), "else {", "\n  }").slice(6), LN1 = body("__mln1"), LOG = between(body("__mlog"), "const h =", "return"), POW = body("__mpow"), EXP = between(POW, "const K =", "const e = H"), CUBE = between(POW, "const u = x", "return");

describe("math: the errors of the quick way", () => {
  const M = new Function(`${MATH}\n__mtable("sin"); __mtable("exp"); __mtable("ln"); return { __mP, __mS, __mE, __mL, __mf, __mu };`)();
  const P = Math.PI / 512, R = P / 2 * (1 + 1e-7);
  /** Puts what these formulas give into env. */
  const fill = (env: Record<string, Bound>, text: string, names: string[], kind = BOUND) => { for (const name of names) env[name] = calc(formula(name, text), env, kind); return env; };

  test("the tables", () => {
    const { __mS, __mE, __mL } = M, big = common;
    for (let j = 0; j <= 256; j++) expect(off([__mS[2 * j], __mS[2 * j + 1]], [big.__mseries(PI[0] * BigInt(j) >> 9n, BigInt(Q), 1), -Q])).toBeLessThan(2 ** -81);
    for (let j = 0; j < 128; j++) {
      expect(off([__mE[2 * j], __mE[2 * j + 1]], [big.__mexpbig(LN2[0] * BigInt(j) >> 7n, Q)[0], -Q])).toBeLessThan(j ? 2 ** -79 : 1e-99);
      expect(off([__mL[3 * j + 1], __mL[3 * j + 2]], [-big.__mlnbig(__mL[3 * j], Q) - (j < 53 ? 0n : LN2[0]), -Q])).toBeLessThan(2 ** -96);
      for (const m of [1 + j / 128, 1 + (j + 1) / 128]) expect(Math.abs(m * __mL[3 * j] - 1)).toBeLessThanOrEqual(j ? 0.0054 : 2 ** -7); // the r of ln
    }
  });

  test("steps that have to be exact are exact", () => {
    /** Runs a piece of the program with these inputs; `names` are then the values of its variables. */
    const run = (text: string, inputs: Record<string, number>, names: string): Record<string, number> =>
      new Function("M", ...Object.keys(inputs), `const { ${Object.keys(M)} } = M; { ${text}; return { ${names} }; }`)(M, ...Object.values(inputs));
    /** Nothing is lost when h, and l if there is one, take the place of `whole`. */
    const all = (v: Record<string, number>, h: string, whole: string, l = "0") => {
      const env = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, exact(x)]));
      if (EXACT.sub(calc(whole, env, EXACT), EXACT.add(calc(h, env, EXACT), exact(calc(l, v, FLOAT))))[0] !== 0n) throw new Error(`${h} + ${l} is not ${whole} for ${JSON.stringify(v)}`);
    };
    const ln = swap(LN, ["__mL[3 * i + 1]", "T1"], ["__mL[3 * i + 2]", "T2"]);
    for (let n = 0; n < 1500; n++) {
      const x = M.__mf[0] = [rnd() * 100, rnd() * 2 ** (bits() % 2000 - 1000), 1 + rnd(), 0.5 + rnd() / 2][n % 4] + 1e-300, top = M.__mu[1], i = top >>> 13 & 127, k = (top >>> 20) - (i < 53 ? 1023 : 1022);
      if (k || (i && i < 127)) {
        const v = run(`let g, f, wrong; ${ln}`, { n: top, i, k, T1: M.__mL[3 * i + 1], T2: M.__mL[3 * i + 2] }, "m, c, u, p, o, a, s, q, t, g, k, T1");
        for (const name of ["p", "o", "s", "q", "t"]) all(v, name, formula(name, ln));
        all(v, "p + o", "m * c - 1"); all(v, "a + s", "p + o"); all(v, "g", "t - q", "(t - g) - q");
      }
      const near = run(between(LN1, "const a", "__mf[1]"), { r: (n & 1 ? rnd() / 128 : -rnd() / 256) * 2 ** -(n % 40) }, "r, a, s, q, g");
      all(near, "a + s", "r"); all(near, "q", "0.5 * a * a"); all(near, "g", "r - q", "(r - g) - q");
      const log = run(LOG, { g: sign() * rnd(), f: rnd() * 1e-9, wrong: 0, T: constant(MATH, /__mlog\("log2", x, ([\d.]+)/), S: 0 }, "g, f, h, l, a, p, T");
      all(log, "h + l", "g + f"); all(log, "p", "a * T"); all({ ...log, tail: log.h - log.a }, "tail", "h - a");
      const e = run(EXP, { p: sign() * rnd() * [1, 30, 745][n % 3], low: 0 }, "p, K, P, T, A, M, H");
      all(e, "P", formula("P", EXP)); all(e, "M", "T * A"); all(e, "H", "T + M", "(T - H) + M"); all({ ...e, near: e.P - e.A }, "near", "P - A");
      // the products of halves, in powers and in tan
      const w = run(between(POW, "const h = g", ", low ="), { y: sign() * rnd() * 2 ** (bits() % 60 - 30), g: rnd() * 2 ** (bits() % 4), f: rnd() * 1e-9 }, "y, h, p, y1, y2, h1, h2, g, f");
      if (Math.abs(w.p) < 709) { all(w, "p", "y * h", "((y1 * h1 - p) + y1 * h2 + y2 * h1) + y2 * h2"); all(w, "h", "g + f", "f - (h - g)"); }
      const d = run(between(TAN, "let y = q", ", rest"), { q: rnd() * 2 ** (bits() % 80 - 60), G: rnd() * 2 ** -(bits() % 50) }, "q, G, q1, q2, g1, g2");
      all({ ...d, j: d.q * d.G }, "j", "q * G", "((q1 * g1 - j) + q1 * g2 + q2 * g1) + q2 * g2");
      const c = run(CUBE, { x: 2 ** (bits() % 460 - 230) * (1 + rnd()), y: 3 + n % 2 }, "x, p, o, b, c, s, t, h, y");
      all(c, "p + o", "x * x"); all(c, "b + c", "p"); all(c, "h", c.y === 3 ? "p * x" : "p * p", c.y === 3 ? "((b * s - h) + b * t + c * s) + c * t" : "((b * b - h) + 2 * b * c) + c * c");
      // x less k*pi/512
      const far = rnd() * 4e5 + 0.01, r = run(between(REDUCE, "const t =", "if (a >=") + between(REDUCE, "const o =", ", w ="), { x: far, k: Math.round(far / P) }, "x, k, t, u, a, v, b, o, c, s");
      for (const name of ["t", "u", "o"]) all(r, name, formula(name, REDUCE));
      all(r, "a", "t - u", "(t - (a - v)) - (u + v)"); all(r, "c", "a - o", "(a - (c - s)) - (o + s)");
      const small = rnd() * 50, first = `x - k * ${constant(SIN, /a = x - k \* ([\d.e-]+)/)}`, turns = Math.round(small / P);
      all({ x: small, k: turns, a: calc(first, { x: small, k: turns }, FLOAT) }, "a", first);
      // a row of sin: C has 27 bits after the point
      const j = 1 + n % 256, S = M.__mS[2 * j], z = run(between(SIN, "b = (r", "h = S"), { r: sign() * rnd() * R, C: M.__mS[512 - 2 * j] }, "r, C, b, m"), h = S + z.m;
      all(z, "m", "C * b"); all({ ...z, S, h }, "h", "S + m", "(S - h) + m"); all({ ...z, near: z.r - z.b }, "near", "r - b");
    }
  });

  test("ln", () => {
    // with SCALED the error is a sum of parts, one for each of these numbers
    const error = (f: string, env: Record<string, Bound>) => total(calc(f, { ...Object.fromEntries("lost o k T2 v r z s a".split(" ").map((n) => [n, upTo(0)])), ...env }, SCALED), SCALED);
    const top = 2 ** -7, ln = swap(LN, ["((t - g) - q)", "lost"], ["__mL[3 * i + 2]", "T2"]), [first, second] = [constant(ln, /k \* ([\d.]+) \+/), constant(ln, /k \* ([\d.e-]+) \+ T2/)], ln2b = upTo(second);
    const f = swap(formula("f", ln), [`${second}`, "ln2b"]), [, cube, rest] = /-v : v\) \* ([\d.e-]+) \+ ([\d.e-]+)/.exec(ln)!;
    within(error(f, fill({ r: upTo(top, top * EPS), ln2b }, ln, ["z", "v"], SCALED)) + top ** 10 / 9.9, top ** 3 * +cube);
    within(error(f, { lost: upTo(half(746)), o: upTo(2 ** -33), k: upTo(1075), ln2b, T2: upTo(2 ** -43, 2 ** -96), s: upTo(2 ** -28 + 2 ** -33), a: upTo(top + 2 ** -28) }) + 1075 * off([first, second], LN2), +rest);
    // near 1 every part gets small with r. o has two roundings of its own, and what g has lost is at most half a unit of it
    const near = swap(formula("__mf[1]", LN1), ["((r - g) - q)", "lost"]), limits = [...LN1.matchAll(/ : [vog]\) \* ([\d.e-]+)/g)].map((m) => +m[1]);
    within(error(near, fill({ r: upTo(top) }, LN1, ["z", "v"], SCALED)) + top ** 11 / 10.9, top ** 3 * limits[0]);
    within(error(near, { o: upTo(1, 2.001 * EPS) }), limits[1]);
    within(error(near, { lost: upTo(EPS) }), limits[2]);
  });

  test("log2 and log10", () => {
    for (const f of ["log2", "log10"]) { // in units of ln x, which is h + l; the product of l and S is left out
      const m = new RegExp(`__mlog\\("${f}", x, ([\\d.e-]+), -([\\d.e-]+)\\)`).exec(MATH)!, T = +m[1], S = +m[2];
      expect(off([T, -S], [(1n << BigInt(2 * Q)) / (f === "log2" ? LN2[0] : common.__mlnbig(10, Q)), -Q])).toBeLessThan(S * EPS);
      const o = calc(swap(formula("o", LOG), ["(h - a)", "tail"]), { tail: upTo(2 ** -26), h: upTo(1), l: upTo(EPS), T: upTo(T), S: upTo(S, S * EPS) }, SCALED);
      within(total(o, SCALED) + EPS * S, T * constant(LOG, /-p : p\) \* ([\d.e-]+)/));
    }
  });

  test("exp and powers", () => {
    const text = swap(EXP, ["((T - H) + M)", "lost"], ["(P - A)", "near"]), [first, second] = [constant(EXP, /K \* ([\d.e-]+), O/), constant(EXP, /\+ K \* ([\d.e-]+), R/)], r = Math.LN2 / 256 * 1.00001;
    const error = (low: Bound) => { // in units of the result
      let most = 0;
      for (let j = 0; j < 128; j++) {
        const T = M.__mE[2 * j], env: Record<string, Bound> = { K: upTo(137600), low, P: upTo(r + 2 ** -24), T: upTo(T), S: j ? upTo(2 ** -26, 2 ** -79) : upTo(0), lost: upTo(half(T * 1.003)), near: upTo(2 ** -36), ln2b: upTo(second) };
        fill(env, swap(text, [`${second}`, "ln2b"]), ["O", "R", "Z", "L"]);
        most = Math.max(most, (total(env.L) + T * (r ** 7 / 5000 + 137600 * off([first, -second], [LN2[0], -Q - 7]))) / (T * (1 - r)));
      }
      return most;
    };
    within(error(upTo(0)), constant(body("__num_exp"), /e = H \* ([\d.e-]+)/));
    // y*ln x is p + low: what the product of y and h has lost, and y times what is left of ln x, which is at most half a unit
    const lost = "((y1 * h1 - p) + y1 * h2 + y2 * h1) + y2 * h2", low = calc(swap(formula("low", POW), [lost, "lost"], ["y * (f - (h - g))", "rest"]), { lost: upTo(half(745.14)), rest: upTo(745.14 * EPS, half(745.14 * EPS)) }, BOUND);
    within(error(low), constant(POW, /e = H \* \(([\d.e-]+)/));
    // x^3 and x^4 in units of themselves; x*x is p + o, and the square of o is left out
    const [, cube, fourth, limit] = /l = y === 3 \? (.+?) : (.+?), e = h \* ([\d.e-]+)/.exec(CUBE)!, env = { lost: upTo(EPS), o: upTo(EPS), x: upTo(1), p: upTo(1) };
    within(total(calc(swap(cube, ["(((b * s - h) + b * t + c * s) + c * t)", "lost"]), env, SCALED), SCALED), +limit);
    within(total(calc(swap(fourth, ["(((b * b - h) + 2 * b * c) + c * c)", "lost"]), env, SCALED), SCALED) + EPS * EPS, +limit);
  });

  test("sin, cos and tan", () => {
    // x less k*pi/512 is a + w: how much that is off for a small and a middle k
    const step: Exact = [PI[0], -Q - 9], [a1, w1] = [constant(SIN, /a = x - k \* ([\d.e-]+)/), constant(SIN, /w = k \* ([\d.e-]+)/)], top = 2 ** 26;
    const [p1, p2, p3, q3, q4] = [/x - k \* ([\d.e-]+)/, /u = k \* ([\d.e-]+)/, /b \+ k \* ([\d.e-]+)/, /o = k \* -([\d.e-]+)/, /\+ k \* ([\d.e-]+), h/].map((p) => constant(REDUCE, p));
    const small = half(8192 * w1) + 8192 * off([a1, -w1], step), middle = half(top * p3) + half(top * p3 + half(P)) + top * off([p1, p2, -p3], step), reduction = Math.max(small, middle), W = Math.max(8192 * w1, top * p3 + half(P));
    expect(reduction).toBeLessThan(2 ** -86);
    expect(2 * q4 * EPS + off([p1, p2, -q3, -q4], step)).toBeLessThan(3e-42); // for each k where a is small, besides 2^-100 of a
    // the rows of the table: sin of j*pi/512 and a + w
    const base = fill({ a: upTo(R), w: upTo(W) }, SIN, ["r", "z", "v"]), [, limit, rest] = /-h : h\) \* ([\d.e-]+) \+ ([\d.e-]+);/.exec(SIN)!, l = swap(formula("l", between(SIN, "h = S + m", "e =")), ["((S - h) + m)", "lost"], ["(a - b)", "near"]);
    let most = 0;
    for (let j = 1; j <= 256; j++) {
      const S = M.__mS[2 * j], C = M.__mS[512 - 2 * j], tail = upTo(2 ** -28, 2 ** -81), env = { ...base, S: upTo(S), C: upTo(C), s: tail, c: tail, lost: upTo(half(S + C * R)), near: upTo(2 ** -34) };
      const error = total(calc(l, env, BOUND)) + S * (R + W) ** 8 / 40320 + C * (R + W) ** 9 / 362880 + reduction;
      most = Math.max(most, error / (Math.sin((j - 0.5) * P) * 0.999999 * +limit + +rest));
    }
    within(most, 1);
    // near a multiple of pi h is a, and w the rest of it, or what the first two parts of pi/512 have left
    most = 0;
    for (const [lo, hi] of [...steps(2 ** -80, 1e-5, 100), ...steps(1e-5, R, 40)]) {
      const tiny = hi < 1.001e-5, env = fill({ a: upTo(hi), w: upTo(tiny ? hi * EPS : W) }, SIN, ["r", "z", "v"]);
      most = Math.max(most, (total(calc("w + v", env, BOUND)) + hi ** 9 / 362880 + (tiny ? hi * 2 ** -100 : reduction)) / lo);
    }
    within(most, constant(SIN, /-h : h\) \* ([\d.e-]+) \+ \(/));
    for (const f of ["__num_sin", "__num_tan"]) { // no multiple at all
      const env = fill({ x: upTo(0.003) }, body(f), ["z", "l"]);
      within(total(env.l) + 0.003 ** 9 * (f === "__num_sin" ? 1 / 362880 : 0.0221), 0.003 * constant(body(f), /e = x \* ([\d.e-]+)/));
    }
    // tan is sin / cos, which are H + L and G + K, and q is H / G with two roundings. In units of these, 1 / G for 1 / (G + K)
    const left = calc(swap(formula("rest", TAN), ["(H - j)", "near"], ["((q1 * g1 - j) + q1 * g2 + q2 * g1) + q2 * g2", "lost"]), { near: upTo(4 * EPS), lost: upTo(EPS), L: upTo(EPS), K: upTo(EPS), q: upTo(1), one: upTo(1, 2.001 * EPS) }, SCALED);
    within(2 * +limit * (1 + 1e-9) + total(left, SCALED), constant(TAN, /e = Q \* ([\d.e-]+)/));
  });
});
