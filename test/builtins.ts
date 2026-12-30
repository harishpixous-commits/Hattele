// Calls of every built-in method, and of every built-in function whose answer depends on nothing but
// its arguments, with values that are easy to get wrong. Made from the table in src/signatures.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FN_SIGS, METHOD_SIGS } from "../src/signatures.ts";

export interface Call { type: string; name: string; text: string; code: string }

const INTS = ["0", "-1", "7", "9007199254740991", "-9007199254740991"], SMALL = ["0", "1", "3", "-1", "64"];
const FLOATS = ["0.0", "-0.0", "-2.5", "1e300", "(0.0 / 0.0)", "(1.0 / 0.0)", "7.0", "1e-7", "0.5"];
const STRS = ['""', '"a b"', '"-7"', '"ä😀"', '" 1.5\\t"', '"A,b\\n\\"c\\"\\r\\nd"', '"தமிழ் ß"', '"a=1; b=%20&c"'];
const EMPTY_VEC = "{ let v: Vec<i64> = vec![]; v }", EMPTY_MAP = "{ let m: Map<i64, i64> = Map::new(); m }", EMPTY_SET = "{ let s: HashSet<i64> = HashSet::new(); s }", NONE = "{ let n: Option<i64> = None; n }";
const closure = (params: string, body: string) => [`|${params}| ${body}`];
/** Values for every kind of parameter and receiver in the table. */
const VALUES: Record<string, string[]> = {
  I: INTS, J: SMALL, M: INTS, N: [...INTS, ...FLOATS], F: [...INTS, ...FLOATS, ...STRS], W: [...INTS, ...FLOATS, ...STRS, "true", "'x'", '"12abc"', '"+5"', '"1e3"'],
  A: [...INTS, ...FLOATS, ...STRS, "Some(1)", "vec![1.5]"], Z: [...INTS, ...FLOATS, ...STRS, "vec![1.5, 2.0]", "('a', true)", NONE], L: [...STRS, "vec![1]", EMPTY_MAP], P: [...STRS, "'b'"],
  T: ["3"], K: ["3"], V: ["1"], Q: ["3"], U: ["'x'"], int: INTS, float: FLOATS, str: STRS, char: ["'x'", "'😀'", "'7'", "' '", "'ß'", "'ி'"], bool: ["true", "false"],
  Vec: [EMPTY_VEC, "vec![3, -1, 3, 9007199254740991]"], Option: ["Some(4)", NONE], Result: ['"5".parse::<i64>()', '"x".parse::<i64>()'],
  Map: [EMPTY_MAP, "{ let mut m = Map::new(); m.insert(3, 1); m.insert(-4, 2); m }"], HashSet: [EMPTY_SET, "{ let mut s = HashSet::new(); s.insert(3); s.insert(9); s }"],
  "Vec<U>": ["vec!['x']"], "Vec<I>": ["vec![1, 2]"], "Vec<str>": ["vec![]", 'vec!["--a", "b", "--k=v", "--k"]'], "Vec<Vec<A>>": ['vec![vec!["a", "b,c"], vec!["1\\n", "\\"q\\""]]', "vec![vec![1.5, 1e21]]"],
  "HashSet<T>": ["{ let mut s = HashSet::new(); s.insert(3); s.insert(4); s }"], "Map<K, V>": ["{ let mut m = Map::new(); m.insert(3, 1); m }"], "Map<str, str>": ['{ let mut m = Map::new(); m.insert("a b", "ä&="); m.insert("", "x"); m }'],
  "fn(T) -> U": closure("a", "a % 5"), "fn(T) -> bool": closure("a", "a > 2"), "fn(A, T) -> A": closure("a, b", "a"), "fn(T, T) -> T": closure("a, b", "b"), "fn(T, T) -> Y": ["|a, b| a.cmp(b)", "|a, b| a > b", "|a, b| a <= b", "|a, b| 0 - a.cmp(b)", "|a, b| true"], "fn(T) -> X": closure("a", "0 - a"),
  "fn() -> T": ["|| 1"], "fn(E) -> T": closure("e", "len(e)"), "fn(T) -> Option<U>": closure("a", "if a > 3 { Some('y') } else { None }"), "fn(T) -> Result<U, E>": closure("a", 'if a > 9 { Ok(1.5) } else { Err("small") }'),
};
/** Methods the type engine treats on its own: they are not in the table. */
const SPECIAL: Record<string, [string, string][]> = {
  Vec: [["sum", "() T"], ["collect", "() Vec<T>"], ["collect::<Vec<i64>>", "() Vec<T>"]], int: [["min", "(I) S"], ["max", "(I) S"]], float: [["min", "(S) S"], ["max", "(S) S"]], char: [["min", "(char) char"], ["max", "(char) char"]],
  str: [["min", "(str) str"], ["max", "(str) str"], ...["i64", "u8", "i32", "u64", "f64", "bool", "char", "str"].map((t): [string, string] => [`parse::<${t}>`, "() R"])],
};
const TEXTS = ['"300"', '"-1"', '"99999999999999999999"', '"inf"', '"-NaN"', '".5"', '"5."', '"1e3"', '"0x1F"', '"true"', '"x"', '" 42 "', '"+7"', '"1_000"', '"."', '"e5"', '"-0"'];
const MIXED = ["vec![2.5, (0.0 / 0.0), -1.0, 2.5]", 'vec!["b", "a😀", "a￿", "b"]', "vec![vec![2], vec![1, 5], vec![]]", "vec![Some(2), None, Some(-1)]", "vec![true, false]"];
/** Methods that deserve other receivers than all the others of their type. */
const OWN: Record<string, string[]> = {
  "Option.flatten": ["Some(Some(4))", "{ let n: Option<Option<i64>> = None; n }"],
  "Vec.sum": [...VALUES.Vec, "vec![0.1, 0.2, 0.3]", "vec![-9007199254740991, -1, 1]", "vec![200u8, 100u8]"],
  "Vec.sort": [...VALUES.Vec, ...MIXED], "Vec.min": [...VALUES.Vec, ...MIXED], "Vec.max": [...VALUES.Vec, ...MIXED], "Vec.dedup": [...VALUES.Vec, ...MIXED, "vec![1, 1, 2, 2, 1]"],
};
/** Functions that need the world outside, a server, a page or luck, or that stop the program on purpose. */
const IMPURE = /^(input|read_line|args|exit|panic|env|env_or|set_env|time_ms|sleep|now_iso|random|uuid|read_|write_|append_|path_exists|is_dir|list_dir|mkdir|remove_file|password_|crypto_|keygen|aes_|pq_|log_|run_command|py_|npm_|serve|respond|html_|file_|redirect|json_response|with_|static_|http|web_|join_all|ws_|db_|pg_|my_|tcp_|udp_|channel_|chan_|spawn|thread_|arena_|pool_|ui_el|ui_doc|ui_fragment|dom_|signal|state|computed|effect|use_effect|batch|untracked|el$|text$|fragment|when$|on$|each|field|number_field|checkbox|select_field|style|scoped|ev_|route|link|navigate|query_fetch|query_json|mount|hydrate|render_)/;
/** Counts that would take all memory or time are small. */
const COUNTS = /repeat|capacity|reserve|pbkdf2|binom|prime|mod_pow/;

function split(list: string): string[] {
  const out: string[] = [];
  let depth = 0, cur = "";
  for (const c of list) {
    if (c === "," && !depth) { out.push(cur.trim()); cur = ""; continue; }
    if ("(<".includes(c)) depth++;
    if (")>".includes(c) && !cur.endsWith("-")) depth--;
    cur += c;
  }
  return cur.trim() ? [...out, cur.trim()] : out;
}
function parts(sig: string): [params: string[], result: string] {
  let depth = 0, i = 0;
  do { if (sig[i] === "(") depth++; else if (sig[i] === ")") depth--; i++; } while (depth);
  return [split(sig.slice(1, i - 1)).map((p) => p.replace(/^[?*]/, "")), sig.slice(i).trim()];
}

/** A program that makes the calls whose numbers are its arguments, and ends each answer with `\u{1}`. */
export function builtinProgram(calls: Call[]): string {
  const size = 40, count = Math.ceil(calls.length / size), arm = (list: Call[], first: number) => list.map((c, i) => `${first + i} => ${c.code}`).join("\n");
  const part = (i: number) => `fn part${i}(n: i64) { match n { ${arm(calls.slice(i * size, i * size + size), i * size)} _ => {} } }`, all = Array.from({ length: count }, (_, i) => i);
  // what the verifier cannot see to be zero
  return `fn zero() -> i64 { 0 }\n${all.map(part).join("\n")}\nfn main() { for a in args() { let n = int(a); match n / ${size} { ${all.map((i) => `${i} => part${i}(n),`).join(" ")} _ => {} } println!("\u0001"); } }`;
}

/** Expressions that are easy to get wrong, with what `{:?}` prints for them or how they stop the program. */
export const ANSWERS: [text: string, answer: string][] = readFileSync(join(import.meta.dir, "fixtures", "answers.txt"), "utf8")
  .trim().split(/\r?\n/).map((line) => line.split(" ==> ") as [string, string]);
/** The same as calls. */
export const answerCalls = (): Call[] => ANSWERS.map(([text]) => ({ type: "", name: "", text, code: `{ println!("{:?}", ${text}); }` }));

/** What each call prints; `run` gets the numbers of the next calls. A call that fails ends the program, the next run goes on behind it. */
export async function builtinAnswers(calls: Call[], run: (args: string[]) => string | Promise<string>): Promise<string[]> {
  const out: string[] = [];
  while (out.length < calls.length) {
    const next = Array.from({ length: Math.min(500, calls.length - out.length) }, (_, i) => String(out.length + i));
    const got = (await run(next)).split("\u0001\n"), last = got.pop()!;
    out.push(...got, ...(last || !got.length ? [last] : []));
  }
  return out;
}

/** A function for every built-in function that calls it, not to be run: what they are called with is only known by its type. */
export function everyBuiltin(): string {
  const plain = (t: string) => t.replace(/\*$/, "").replace(/\b[FWLP]\b/g, "str").replace(/\b[A-Z]\b/g, "i64");
  return [...FN_SIGS].map(([name, sig]) => {
    const params = parts(sig)[0].map((p, i): [string, string] => {
      if (!p.startsWith("fn(")) return [`a${i}`, `a${i}: ${plain(p)}`];
      const [list, result] = parts(p.slice(2)), value = /View$/.test(result) ? 'text("")' : /Reply$/.test(result) ? '""' : "1";
      return [`|${list.map((_, k) => `x${k}`).join(", ")}| ${value}`, ""];
    });
    return `fn call_${name}(${params.map((p) => p[1]).filter(Boolean).join(", ")}) { ${name}(${params.map((p) => p[0]).join(", ")}); }`;
  }).join("\n");
}

/** Calls of every built-in with every receiver: at least `each`, and every argument once; `code` is a block that prints what comes out. */
export function builtinCalls(each: number): Call[] {
  const out: Call[] = [];
  const add = (type: string, name: string, sig: string) => {
    const [params, result] = parts(sig), unit = result.startsWith("()"), bare = name.replace(/::.*/, "");
    const wanted = (p: string): string[] => {
      const list = p === "S" ? VALUES[type] : /^[IJ]$/.test(p) && COUNTS.test(name) ? SMALL : VALUES[p];
      if (!list) throw new Error(`no value for \`${p}\` of \`${type}.${name}\``);
      return /div|rem/.test(name) ? list.map((v) => (v === "0" ? "zero()" : v)) : list;
    };
    const lists = params.map(wanted), tries = lists.length ? Math.min(Math.max(each, ...lists.map((l) => l.length)), lists.reduce((n, l) => n * l.length, 1)) : 1;
    for (const self of !type ? [""] : bare === "parse" ? [...STRS, ...TEXTS] : OWN[`${type}.${name}`] ?? VALUES[type]) for (let k = 0; k < tries; k++) {
      const args = lists.map((l, i) => l[(i ? k * 3 + i + Math.floor(k / l.length) : k) % l.length]), call = `${name}(${args.join(", ")})`;
      const run = `${type ? "x." : ""}${call}`, body = unit ? `${run};` : `let y = ${run}; println!("{:?}", y);`;
      out.push({ type, name: bare, text: type ? `${self}.${call}` : call, code: type ? `{ let mut x = ${self}; ${body} println!("{:?}", x); }` : `{ ${body} }` });
    }
  };
  for (const [name, sig] of FN_SIGS) if (!IMPURE.test(name)) add("", name, name === "min" || name === "max" ? "(N, N) N" : sig);
  for (const [a, b] of [['"b"', '"a"'], ["'x'", "'y'"], ['"ä"', '"z"']]) for (const f of ["min", "max"]) out.push({ type: "", name: f, text: `${f}(${a}, ${b})`, code: `{ println!("{:?}", ${f}(${a}, ${b})); }` });
  for (const [type, table] of METHOD_SIGS) if (VALUES[type]) for (const [name, sig] of [...table, ...(SPECIAL[type] ?? [])]) add(type, name, sig);
  return out;
}
