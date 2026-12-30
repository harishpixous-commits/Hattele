// Random typed expressions that mean the same in Rust and in Hattele, written with as few parentheses
// as Rust needs. What they give in Rust is what they have to give here: the precedence of operators,
// the width of integers, casts, shifts and the methods of numbers.
//
// Two differences are kept out on purpose. Integers of 64 bits stay small, because `i64` and `u64` hold
// 53 bits here. And `<<` that shifts a bit out stops a debug build here, but not in Rust.

type T = "i64" | "i32" | "i16" | "i8" | "u8" | "u16" | "u32" | "u64" | "f64" | "bool" | "char";
/** `p` is the precedence; `cast`: it ends with `as T`, and a `<` behind that would open type arguments in Rust. */
interface Expr { text: string; p: number; cast?: boolean }

const INTS: T[] = ["i64", "i64", "i32", "i16", "i8", "u8", "u16", "u32", "u64"];
const ALL: T[] = [...INTS, "f64", "bool", "char"];
const BITS: Record<string, number> = { i32: 32, i16: 16, i8: 8, u8: 8, u16: 16, u32: 32 };
const P = { block: 0, or: 1, and: 2, compare: 3, bitOr: 4, xor: 5, bitAnd: 6, shift: 7, add: 8, mul: 9, as: 10, unary: 11, atom: 12 };
const OPS: Record<string, number> = { "|": P.bitOr, "^": P.xor, "&": P.bitAnd, "<<": P.shift, ">>": P.shift, "+": P.add, "-": P.add, "*": P.mul, "/": P.mul, "%": P.mul };
const VALUES: Record<T, string[]> = {
  i64: ["0", "-7", "12", "300", "-129"], i32: ["0", "-3", "70000", "2147483647"], i16: ["0", "-300", "32767"], i8: ["0", "-128", "127", "5"], u8: ["0", "255", "7"], u16: ["0", "65535", "9"],
  u32: ["0", "4294967295", "12"], u64: ["0", "5", "1000"], f64: ["0.0", "-1.5", "2.5", "1000.0", "0.1"], bool: ["true", "false"], char: ["'a'", "'é'", "'9'"],
};

const atom = (text: string): Expr => ({ text, p: P.atom });
const at = (e: Expr, p: number) => (e.p < p ? `(${e.text})` : e.text);
const binary = (op: string, l: Expr, r: Expr): Expr => {
  const p = OPS[op] ?? (op === "||" ? P.or : op === "&&" ? P.and : P.compare), left = p === P.compare ? p + 1 : p; // no `a < b < c`
  const open = op[0] === "<" && l.cast && l.p >= left;
  return { text: `${open ? `(${l.text})` : at(l, left)} ${op} ${at(r, p + 1)}`, p, cast: r.cast && r.p > p };
};
const prefix = (op: string, e: Expr): Expr => ({ text: `${op}${at(e, P.unary)}`, p: P.unary });
const cast = (e: Expr, to: T): Expr => ({ text: `${at(e, P.as)} as ${to}`, p: P.as, cast: true });
const method = (obj: Expr, name: string, ...args: Expr[]): Expr => atom(`${at(obj, P.atom)}.${name}(${args.map((a) => a.text).join(", ")})`);

export interface FuzzFn { source: string; calls: string[] }

export function fuzzExpressions(seed: number, count: number): FuzzFn[] {
  let state = Math.imul(seed, 2654435761) >>> 0;
  const rnd = (n: number) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return Math.floor((state / 2 ** 32) * n); };
  const pick = <X>(list: X[]): X => list[rnd(list.length)];
  let scope: [string, T][] = [];

  const literal = (t: T): Expr => {
    if (t === "bool") return atom(pick(["true", "false"]));
    if (t === "char") return atom(pick(["'a'", "'Z'", "'ñ'", "'0'"]));
    if (t === "f64") return atom(pick(["0.0", "1.5", "2.0", "0.25", "7.0", "100.0", "0.1"]) + "f64");
    const max = t === "i8" ? 127 : t === "u8" ? 255 : 999;
    return atom(`${pick([0, 1, 2, 3, 5, 7, 10, 60, 100, 127, 200, 255, 300, 999].filter((x) => x <= max))}${t}`);
  };
  const leaf = (t: T): Expr => { const vars = scope.filter((v) => v[1] === t); return vars.length && rnd(3) ? atom(pick(vars)[0]) : literal(t); };
  const signed = (t: T) => t[0] === "i" || t === "f64";
  const small = (t: T, e: Expr) => (t === "i64" || t === "u64" ? binary("%", e, atom(`${pick([97, 1003, 4099])}${t}`)) : e);

  const gen = (t: T, d: number): Expr => {
    if (d <= 0) return leaf(t);
    const g = (x: T) => gen(x, d - 1 - rnd(2));
    if (!rnd(9)) return atom(`(if ${g("bool").text} { ${g(t).text} } else { ${g(t).text} })`);
    if (!rnd(16)) {
      const x = pick(INTS), name = `k${d}${scope.length}`, value = g(x);
      scope.push([name, x]);
      const body = g(t);
      scope.pop();
      return { text: `{ let ${name}: ${x} = ${value.text}; ${body.text} }`, p: P.block };
    }
    return t === "bool" ? truth(g) : t === "char" ? letter(g) : t === "f64" ? float(g) : integer(t, g);
  };
  type Gen = (t: T) => Expr;
  const truth = (g: Gen): Expr => {
    switch (rnd(8)) {
      case 0: return prefix("!", g("bool"));
      case 1: return binary("&&", g("bool"), g("bool"));
      case 2: return binary("||", g("bool"), g("bool"));
      default: { const x = pick(ALL); return binary(pick(x === "bool" ? ["==", "!="] : ["==", "!=", "<", "<=", ">", ">="]), g(x), g(x)); }
    }
  };
  const letter = (g: Gen): Expr => (rnd(3) ? leaf("char") : cast(binary("%", g("u8"), atom("128u8")), "char"));
  const float = (g: Gen): Expr => {
    switch (rnd(12)) {
      case 0: case 1: case 2: case 3: return binary(pick(["+", "-", "*"]), g("f64"), g("f64"));
      case 4: return binary("/", g("f64"), atom(pick(["4.0", "2.0", "3.0", "8.0"])));
      case 5: return binary("%", g("f64"), atom(pick(["4.0", "2.5", "3.0"])));
      case 6: return prefix("-", g("f64"));
      case 7: return method(g("f64"), pick(["abs", "floor", "ceil", "trunc", "sqrt", "round", "signum", "fract"]));
      case 8: return method(g("f64"), pick(["min", "max"]), g("f64"));
      case 9: return rnd(2) ? method(g("f64"), "clamp", atom("-2.5f64"), atom("7.0f64")) : method(g("f64"), "powi", atom(pick(["2", "3", "0"])));
      default: return cast(g(pick(INTS)), "f64");
    }
  };
  const integer = (t: T, g: Gen): Expr => {
    const width = BITS[t], number = (n: number) => atom(`${n}${t}`), k = rnd(17);
    switch (k) {
      case 0: case 1: return binary(pick(["&", "|", "^"]), g(t), g(t));
      case 2: case 3: case 4: return small(t, binary(pick(["+", "-", "*"]), g(t), g(t)));
      case 5: return binary(pick(["/", "%"]), g(t), rnd(4) ? number(pick([1, 2, 3, 7, 10, 100])) : g(t));
      case 6: if (signed(t)) return prefix("-", g(t)); break;
      case 7: if (t !== "u64") return prefix("!", g(t)); break;
      case 8: return small(t, binary(t === "u64" ? ">>" : pick(["<<", ">>"]), g(t), atom(String(rnd(width ?? 6)))));
      case 9: if (width) return method(g(t), pick(["wrapping_add", "wrapping_sub", "wrapping_mul", "saturating_add", "saturating_sub"]), g(t)); break;
      case 10: return method(g(t), pick(["min", "max"]), g(t));
      case 11: if (signed(t)) return method(g(t), pick(["abs", "signum"])); break;
      case 12: return method(g(t), pick(["rem_euclid", "div_euclid"]), number(pick([1, 2, 3, 7, 100])));
      case 13: if (t !== "u64") return method(atom(`(${small(t, g(t)).text})`), "pow", atom(pick(["2", "3", "0", "1"]))); break;
      case 14: return method(g(t), "clamp", number(1), number(100));
    }
    // 64 bits that are cut off or read without the sign differ from 53 of them
    return cast(g(t === "u64" ? pick<T>(["u8", "u16", "u32", "bool"]) : pick<T>(["bool", "char", "f64", ...INTS])), t);
  };

  return Array.from({ length: count }, (_, i) => {
    const params = ["a", "b", "c"].map((name): [string, T] => [name, pick(ALL)]), ret = pick(ALL);
    scope = [...params];
    const body = gen(ret, 2 + rnd(3));
    return {
      source: `fn f${i}(${params.map(([n, t]) => `${n}: ${t}`).join(", ")}) -> ${ret} { ${body.text} }`,
      // a char is printed as its number, because it may be a line break
      calls: Array.from({ length: 4 }, () => `f${i}(${params.map(([, t]) => pick(VALUES[t])).join(", ")})${ret === "char" ? " as u32" : ""}`),
    };
  });
}
