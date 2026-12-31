// The core language of lower.ts as Rust: native programs (`--aot`) and WebAssembly (`--target wasm`).
//
// The text starts with the runtime, src/native/*.rs, up to the marker; the command line compiles that
// part once into a library. Behind it stands the program:
//   n<fn>          a Hattele function. Scalars are i64, f64 and bool, everything else is a `V`.
//   <fn>           the same for calls through a value; only written when somebody needs it
//   __closure_<n>  a closure, with the variables it captured in `caps`; `__call_fn` runs it by number
// A built-in is a function of the runtime with the same name, `__<name>` or `__<type>_<name>`.
// Its signature says how the arguments are passed and what comes back.
import { INT_RANGES, baseType, family, typeStr } from "./checker.ts";
import { FOREIGN, foreignCommands } from "./foreign.ts";
import { bindings, compiledFns, fitTarget, info, lower, mentions, narrowInt, sharedVars, tailCalls, unique } from "./lower.ts";
import { RUST_PRELUDE } from "./native/prelude.ts";
import { METHOD_SIGS, firstName } from "./signatures.ts";

const RUST_PRELUDE_MARKER = "// __HT_PRELUDE_END__";

/** The runtime and the program, or null when there is no marker. */
export function splitRustPrelude(rs: string): { prelude: string; program: string } | null {
  const cut = "\n" + RUST_PRELUDE_MARKER + "\n", i = rs.indexOf(cut);
  return i < 0 ? null : { prelude: rs.slice(0, i), program: rs.slice(i + cut.length) };
}
/** The runtime as a library: everything at the top level is public. */
export function rustPreludeLibrarySource(prelude: string): string {
  return `#![allow(warnings)]\n${prelude.replace(/^((?:#\[[^\]]*\] )?)(fn|struct|enum|const|static|type|use|trait|mod) /gm, "$1pub $2 ")}\n`;
}
/** The program, linked against that library. */
export function rustProgramSource(program: string): string {
  return "#![allow(warnings)]\nextern crate ht_prelude;\nuse ht_prelude::*;\n\n" + program;
}
/** A server goes on after a request that failed, and a program after a thread that failed: a trap has to unwind. */
export function rustNeedsUnwind(rs: string): boolean {
  return /\b__(serve|serve_ws|serve_pages|spawn)\(/.test(rs.slice(rs.indexOf(RUST_PRELUDE_MARKER)));
}
export interface RustTranspileOptions { ssrServe?: { title: string; port: number } }
export function transpileRust(program: any, checker: any, opts?: RustTranspileOptions): string {
  return new RustTranspiler(program, checker, opts ?? {}).emit();
}

// ---- the functions of the runtime ----

interface Native { params: { name: string; type: string }[]; ret: string }
const NATIVE = new Map<string, Native>();
for (const [, name, rest] of RUST_PRELUDE.matchAll(/^(?:#\[[^\]]*\] )?fn (__\w+)(?:<[^(]*>)?\((.*)$/gm)) {
  let end = 0;
  for (let depth = 1; depth; end++) depth += rest[end] === "(" ? 1 : rest[end] === ")" ? -1 : 0;
  const params = rest.slice(0, end - 1).split(/, (?=(?:mut )?\w+: )/).filter(Boolean).map((p) => { const [name, type] = p.replace(/^mut /, "").split(/: (.*)/); return { name, type }; });
  NATIVE.set(name, { params, ret: /^ -> (.+?) \{/.exec(rest.slice(end))?.[1] ?? "()" });
}
/** Methods that every type has in the same way. */
const ANY: Record<string, string> = { to_string: "__to_string", clone: "__clone", cmp: "__cmp_val" };
/** The function of a built-in method; `type` is the type of the value as signatures.ts names it. */
function methodFn(type: string, method: string): string | undefined {
  const name = firstName(type, method), own = `__${type === "char" ? "str" : type}_${name}`, num = `__num_${name}`;
  return NATIVE.has(own) ? own : (type === "int" || type === "float") && NATIVE.has(num) ? num : ANY[name];
}

/** How a scalar is held in native code: i64, f64 or bool. Everything else is a `V`. */
type Rep = "i" | "f" | "b";
const REP_TYPE: Record<Rep, string> = { i: "i64", f: "f64", b: "bool" };
const REP_OF: Record<string, Rep | undefined> = { i64: "i", f64: "f", bool: "b" };
/** Rust code and the type of its value, as the runtime writes it. */
interface Code { code: string; type: string }
/** A `V` from a value of the type `type`. */
function boxed(code: string, type: string | null | undefined): string {
  switch (type) {
    case "i": case "i64": return `V::Int(${code})`;
    case "f": case "f64": return `V::Float(${code})`;
    case "b": case "bool": return `V::Bool(${code})`;
    case "String": return `V::Str(${code})`;
    case "Vec<V>": return `__arrv(${code})`;
    case "Option<V>": return `__option(${code})`;
    case "()": return `{ ${code}; V::Null }`;
    default: return code; // it is one, or it never comes back
  }
}
/** What a parameter of the type `type` takes, from code for a `V` and for a reference to it. */
function passed(value: string, ref: string, type: string, line: number | string): string {
  switch (type) {
    case "V": return value;
    case "&V": return ref;
    case "i64": return `__as_i64(${ref}, ${line})`;
    case "f64": return `__as_f64(${ref})`;
    case "bool": return `__truthy(${ref})`;
    case "&str": return `__as_text(${ref})`;
    case "&Arr": return `__as_vec(${ref})`;
    case "&Dict": return `__as_dict(${ref})`;
    default: throw new Error(`internal: the generated code has no \`${type}\``);
  }
}
const unboxed = (ref: string, rep: Rep, line: number) => passed("", ref, REP_TYPE[rep], line);

const sanitize = (s: string) => s.replace(/[^A-Za-z0-9_]/g, "_");
const ind = (lines: string[], n: number) => lines.map((l) => (l.length ? "  ".repeat(n) + l : l));
/** Lines as one expression. */
const wrap = (lines: string[]): string => `{\n${ind(lines, 1).join("\n")}\n}`;
/** A text literal. What the reader of the Rust code would not see, or see in a wrong place, is written as a number. */
const rustStr = (s: string): string => `"${s.replace(/["\\]/g, "\\$&").replace(/\n/g, "\\n").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`)}"`;
const rustStrs = (list: string[]) => `&[${list.map(rustStr).join(", ")}]`;
const rustFloat = (v: number): string => (Number.isNaN(v) ? "f64::NAN" : v === Infinity ? "f64::INFINITY" : v === -Infinity ? "f64::NEG_INFINITY" : `${v}${/[.e]/.test(String(v)) ? "" : ".0"}f64`);
const rawLit = (v: any, rep: Rep): string => (rep === "b" ? String(!!v) : rep === "i" ? `${v}i64` : rustFloat(Number(v)));

const plain = (ty: unknown): string => (typeof ty === "string" ? ty.replace(/^(&mut\s+|&)/, "") : "unknown");
const scalarRep = (ty: unknown): Rep | null => {
  if (typeof ty !== "string" || ty.startsWith("&mut")) return null; // `&mut` scalars are lowered to cells
  const f = family(plain(ty));
  return f === "int" ? "i" : f === "float" ? "f" : f === "bool" ? "b" : null;
};
const isText = (ty: unknown): boolean => { const f = family(plain(ty)); return f === "str" || f === "char"; };
const isVecTy = (ty: unknown): boolean => /^(Vec<|\[)/.test(plain(ty));
/** The files of the program after the first one, as far as the code that is being written needs them. */
let files: string[] = [];
/** A line as the runtime takes it: the upper half of the number says which of `files` it is in, 0 is the first file of the program. */
const lineOf = (e: any): number => {
  const { line = 0, file } = e?.sp ?? {};
  if (file === undefined) return line;
  if (!files.includes(file)) files.push(file);
  return (files.indexOf(file) + 1) * 2 ** 32 + line;
};
const nameOf = (e: any): string | null => (e?.k === "name" ? e.name : null);

/** `vec` marks a local array held as a native `Vec` of that scalar. */
interface RVar { rust: string; cell: boolean; rep: Rep | null; vec?: Rep | null }
/** A variable of a function around a closure, as the closure has it. */
interface RCap { idx: number; cell: boolean }
interface RFnCtx {
  node: any;
  /** The loop that a tail call to the same function continues. */
  label: string | null;
  frames: Map<string, RVar>[];
  /** By the code that gives the closure their value. */
  captures: Map<string, RCap>;
  /** Variables that live in a cell because a closure shares them. */
  shared: Set<string>;
  params: RVar[];
  ret: Rep | null;
  /** `let` statements that make a native array. */
  vecs: Set<any>;
}
/** `value`: `break` leaves the loop with a value, held as `rep`. */
interface RLoop { label: string; value: boolean; rep: Rep | null }
/** What happens to the value of a block: it is the value of the Rust code, nothing, or what the function returns. */
type Mode = "value" | "drop" | "return";
/** `ty`: the type of the value. `own`: nobody else needs it, so it can be moved. `vars`: alternatives of a pattern share them. */
interface Bind { ty?: unknown; own?: boolean; vars?: Map<string, RVar> }

/**
 * Statements become lines, an expression becomes one Rust expression (a block when it needs
 * statements), so jumps are plain Rust jumps.
 */
class RustTranspiler {
  private fnCtxs: RFnCtx[] = [];
  private loops: RLoop[] = [];
  private uid = 0;
  private names = new Set<string>();
  private fnByNode = new Map<any, string>();
  private main: any = null;
  /** What `__call_fn` can run, and the numbers of functions that are used as values. */
  private callables: string[] = [];
  private valueIds = new Map<any, number>();
  private closures: string[] = [];
  /** Functions that are called through a value. */
  private uniform = new Set<any>();
  /** Methods that are chosen by the value at run time: of the program, and built-in ones with the types that have them. */
  private chosen = new Map<string, string>();
  private choices = new Map<string, { rust: string; name: string; args: number; of: Map<string, string> }>();

  constructor(private program: any, private checker: any, private opts: RustTranspileOptions) {
    for (const { node, owner } of compiledFns(program)) this.addFn(node, owner || (node._ns ?? ""));
  }
  private addFn(node: any, owner: string) {
    const name = unique(owner ? `h_${sanitize(owner)}_${sanitize(node.name)}` : `h_${sanitize(node.name)}`, this.names);
    this.names.add(name);
    this.fnByNode.set(node, name);
    if (!owner && node.name === "main") this.main = node;
  }

  emit(): string {
    files = [];
    lower(this.program, this.checker);
    const parts: string[] = [RUST_PRELUDE.trimEnd(), RUST_PRELUDE_MARKER, ...[...this.fnByNode].map(([node, name]) => this.genFn(node, name))];
    parts.push(...this.closures, ...this.genChosen(), ...this.genChoices(), ...[...this.uniform].map((node) => this.genUniform(node)));
    parts.push(["fn __call_fn(id: usize, args: &mut [V], caps: &[V]) -> V {", "  match id {", ...this.callables.map((name, i) => `    ${i} => ${name}(args, caps),`), `    _ => __trap("bad closure id", 0),`, "  }", "}"].join("\n"));
    if (this.main) {
      const ssr = this.opts.ssrServe, args = this.main.params.length ? "__arrv(__args())" : "";
      parts.push(`fn main() { __ht_install(__call_fn); ${files.length ? `__files(&[${files.map(rustStr).join(", ")}]); ` : ""}__start(|| { n${this.fnByNode.get(this.main)}(${args}); ${ssr ? `__serve_pages(${ssr.port}, ${rustStr(ssr.title)}); ` : ""}}) }`);
    }
    return parts.join("\n\n") + "\n";
  }
  /** One function for each method that is chosen by the value, with every type that has it. */
  private genChosen(): string[] {
    const table: [string, any][] = [...this.program.dynMethods];
    return [...this.chosen].map(([name, rust]) => {
      const of = table.filter(([key]) => key.split("::")[1] === name);
      return [
        `fn ${rust}(args: &mut [V]) -> V {`,
        `  match __which(&args[0], &[${of.map(([key]) => rustStr(key.split("::")[0])).join(", ")}]) {`,
        ...of.map(([, node], i) => `    ${i} => ${node.async ? `__future(${this.uniformFn(node)}(args, &[]))` : `${this.uniformFn(node)}(args, &[])`},`),
        `    _ => __trap(&format!("no method named ${name} found for type {}", __type_name(&args[0])), 0),`, `  }`, `}`].join("\n");
    });
  }
  /** One function for each built-in method where only the value tells its type. */
  private genChoices(): string[] {
    return [...this.choices.values()].map(({ rust, name, args, of }) => [
      `fn ${rust}(v: &V${Array.from({ length: args }, (_, i) => `, a${i}: V`).join("")}, line: i64) -> V {`,
      // an integer and a float are two floats
      `  match ${args && of.has("int") && of.has("float") ? `if matches!((v, &a0), (V::Int(_), V::Float(_))) { "float" } else { __kind(v) }` : "__kind(v)"} {`,
      ...[...of].map(([kind, fn]) => {
        const { params, ret } = NATIVE.get(fn)!, own = params.filter((p) => p.name !== "line"), at = (i: number) => (i ? passed(`a${i - 1}`, `&a${i - 1}`, own[i].type, "line") : passed("v.clone()", "v", own[0].type, "line"));
        const code = `${fn}(${params.map((p) => (p.name === "line" ? "line" : at(own.indexOf(p)))).join(", ")})`;
        return `    ${kind === "any" ? "_" : rustStr(kind)} => ${boxed(code, ret)},`;
      }),
      ...(of.has("any") ? [] : [`    _ => __not_a(${rustStr(`value with the method ${name}`)}, v),`]), `  }`, `}`].join("\n"));
  }

  private temp(): string { return `__t${this.uid++}`; }
  private label(): string { return `__loop${this.uid++}`; }
  private get ctx(): RFnCtx { return this.fnCtxs[this.fnCtxs.length - 1]; }

  // ---- variables ----

  private declareVar(name: string, rep: Rep | null = null): RVar {
    const cell = this.ctx.shared.has(name), v: RVar = { rust: `v_${sanitize(name)}_${this.uid++}`, cell, rep: cell ? null : rep };
    this.ctx.frames[this.ctx.frames.length - 1].set(name, v);
    return v;
  }
  /** `let` for a variable that starts as `code`, which is held as `rep`. */
  private letVar(name: string, code: string, rep: Rep | null): string {
    const v = this.declareVar(name, rep);
    if (v.cell) return `let mut ${v.rust} = Rc::new(RefCell::new(${boxed(code, rep)}));`;
    return `let mut ${v.rust}: ${rep ? REP_TYPE[rep] : "V"} = ${code};`;
  }
  /** The variable, or what the closure captured of it. */
  private find(name: string, depth = this.fnCtxs.length - 1): RVar | RCap | null {
    const ctx = this.fnCtxs[depth];
    if (!ctx) return null;
    for (let i = ctx.frames.length - 1; i >= 0; i--) { const v = ctx.frames[i].get(name); if (v) return v; }
    const up = this.find(name, depth - 1);
    if (!up) return null;
    const from = "idx" in up ? `caps[${up.idx}].clone()` : up.cell ? `V::Cell(${up.rust}.clone())` : up.vec ? this.boxedVec(up) : boxed(up.rep ? up.rust : `${up.rust}.clone()`, up.rep);
    let cap = ctx.captures.get(from);
    if (!cap) ctx.captures.set(from, (cap = { idx: ctx.captures.size, cell: up.cell }));
    return cap;
  }
  private resolve(name: string): RVar | RCap {
    const v = this.find(name);
    if (!v) throw new Error(`internal: \`${name}\` is not a variable here`);
    return v;
  }
  private localVar(e: any): RVar | null { const v = e.k === "name" ? this.resolve(e.name) : null; return v && "rust" in v ? v : null; }
  /** A variable that is a `V` and no cell: the place where it is. */
  private directPlace(e: any): string | null {
    const v = e.k === "name" ? this.resolve(e.name) : null;
    return !v || v.cell ? null : "idx" in v ? `caps[${v.idx}]` : v.rep || v.vec ? null : v.rust;
  }
  private boxedVec(v: RVar): string { return `__arrv(${v.rust}.iter().map(|x| ${boxed("*x", v.vec)}).collect())`; }
  private loadName(name: string): string {
    const v = this.resolve(name);
    if ("idx" in v) return v.cell ? `__cap_cell_get(caps, ${v.idx})` : `caps[${v.idx}].clone()`;
    return v.vec ? this.boxedVec(v) : v.cell ? `__cell_get(&${v.rust})` : v.rep ? boxed(v.rust, v.rep) : `${v.rust}.clone()`;
  }

  // ---- functions ----

  private genFn(node: any, name: string): string {
    const sig = this.nativeSig(node), label = tailCalls(node) ? this.label() : null;
    this.fnCtxs = [{ node, label, frames: [new Map()], captures: new Map(), shared: sharedVars(node), params: [], ret: sig.ret, vecs: new Set() }];
    this.loops = [];
    const cells: string[] = [], params = node.params.map((p: any, i: number) => {
      const rep = sig.params[i], v = this.declareVar(p.selfKind ? "self" : p.name === "_" ? `_${i}` : p.name, rep);
      this.ctx.params.push(v);
      if (v.cell) cells.push(`let mut ${v.rust} = Rc::new(RefCell::new(${boxed(v.rust, rep)}));`);
      return `mut ${v.rust}: ${rep ? REP_TYPE[rep] : "V"}`;
    });
    this.ctx.vecs = this.nativeVecs(node);
    const body = label ? [`'${label}: loop {`, ...ind(this.run(node.body, true), 1), "}"] : this.valueLines(node.body, sig.ret);
    return [`fn n${name}(${params.join(", ")}) -> ${sig.ret ? REP_TYPE[sig.ret] : "V"} {`, ...ind([...cells, ...body], 1), "}"].join("\n");
  }
  private uniformFn(node: any): string { this.uniform.add(node); return this.fnByNode.get(node)!; }
  private genUniform(node: any): string {
    const sig = this.nativeSig(node), name = this.fnByNode.get(node);
    const args = sig.params.map((rep, i) => (rep ? unboxed(`&args[${i}]`, rep, lineOf(node)) : `__take(args, ${i})`));
    return `fn ${name}(args: &mut [V], _caps: &[V]) -> V { ${boxed(`n${name}(${args.join(", ")})`, sig.ret)} }`;
  }
  private genClosure(e: any): string {
    const saved = this.loops, id = this.callables.length, name = `__closure_${id}`;
    this.callables.push(name);
    this.loops = [];
    const ctx: RFnCtx = { node: e, label: null, frames: [new Map()], captures: new Map(), shared: sharedVars(e), params: [], ret: null, vecs: new Set() };
    this.fnCtxs.push(ctx);
    const params = e.params.map((p: any, i: number) => { const rep = scalarRep(p._vt); return this.letVar(p.name === "_" ? `_${i}` : p.name, rep ? unboxed(`&args[${i}]`, rep, lineOf(e)) : `__take(args, ${i})`, rep); });
    const body = this.valueLines(e.body, null);
    this.fnCtxs.pop();
    this.loops = saved;
    this.closures.push([`fn ${name}(args: &mut [V], caps: &[V]) -> V {`, ...ind([...params, ...body], 1), "}"].join("\n"));
    return `__closure(${id}, vec![${[...ctx.captures.keys()].join(", ")}])`;
  }

  private sigs = new Map<any, { params: (Rep | null)[]; ret: Rep | null }>();
  private nativeSig(node: any): { params: (Rep | null)[]; ret: Rep | null } {
    let sig = this.sigs.get(node);
    if (!sig) {
      const of = (ty: any) => (ty ? scalarRep(this.checker.resolveAlias(typeStr(ty))) : null);
      this.sigs.set(node, (sig = { params: node.params.map((p: any) => (p.selfKind ? null : of(p.ty))), ret: of(node.ret) }));
    }
    return sig;
  }

  // ---- arrays of scalars ----

  /** The scalar an array type holds, or null. */
  private elemRep(ty: unknown): Rep | null {
    const m = /^(?:Vec<(.*)>|\[([^;]*)(?:;.*)?\])$/.exec(String(ty));
    return m ? scalarRep((m[1] ?? m[2]).trim()) : null;
  }
  /**
   * `let` statements whose array can be a native `Vec<i64|f64|bool>`: every use
   * of the variable indexes it, measures it, pushes to it, loops over it, prints
   * it or returns it. Anything that could alias it keeps the shared boxed form.
   */
  private nativeVecs(node: any): Set<any> {
    const lets = new Map<string, any>(), declared = new Map<string, number>(), bad = new Set<string>();
    const count = (n: string) => { declared.set(n, (declared.get(n) ?? 0) + 1); };
    const walk = (x: any, closed: boolean): void => {
      if (!x || typeof x !== "object") return;
      if (Array.isArray(x)) { for (const y of x) walk(y, closed); return; }
      const go = (y: any) => walk(y, closed);
      switch (x.k) {
        case "debug": return;
        case "name": bad.add(x.name); return;
        case "pname": count(x.name); return;
        case "closure": for (const p of x.params) count(p.name); walk(x.body, true); return;
        case "let":
          go(x.pat); go(x.init);
          if (x.pat.k === "pname" && (x.init?.k === "arrayrepeat" || x.init?.k === "array") && !closed && this.elemRep(x._ty)) lets.set(x.pat.name, x);
          return;
        case "call": if (!x._builtin && !x._sig) go(x.f); go(x.args); return;
      }
      if (!closed) {
        if (x.k === "index" && nameOf(x.obj) !== null && scalarRep(x._ty) && (x.idx.litKind === "int" || scalarRep(x.idx._ty) === "i")) { go(x.idx); return; }
        if (x.k === "method" && !x._sig && !x._dyn && nameOf(x.obj) !== null) {
          if ((x.name === "len" || x.name === "is_empty") && !x.args.length) return;
          if (x.name === "push" && x.args.length === 1) { go(x.args[0]); return; }
        }
        if (x.k === "for" && nameOf(x.iter) !== null) { go(x.pat); go(x.body); return; }
        if (x.k === "macro") { for (const a of x.args) if (nameOf(a) === null) go(a); return; }
        if (x.k === "return" && nameOf(x.value) !== null) return;
      }
      for (const k in x) if (k !== "sp" && k.charCodeAt(0) !== 95) go(x[k]);
    };
    for (const p of node.params) count(p.selfKind ? "self" : p.name);
    const body = node.body;
    if (body.k === "block") { walk(body.stmts, false); if (nameOf(body.tail) === null) walk(body.tail, false); } else walk(body, false);
    return new Set([...lets].filter(([n]) => !bad.has(n) && declared.get(n) === 1).map(([, st]) => st));
  }
  private nativeVec(e: any): RVar | null { const v = this.localVar(e); return v?.vec ? v : null; }
  /** `let` of a native array. */
  private genNativeVec(st: any): string[] {
    const rep = this.elemRep(st._ty)!, i = st.init;
    const init = i.k === "arrayrepeat" ? `{ let e = ${this.genAs(i.elem, rep)}; let n = ${this.genAs(i.count, "i")}; vec![e; __count(n, ${lineOf(st)})] }` : `vec![${i.elems.map((x: any) => this.genAs(x, rep)).join(", ")}]`;
    const v = this.declareVar(st.pat.name);
    v.vec = rep;
    return [`let mut ${v.rust}: Vec<${REP_TYPE[rep]}> = ${init};`];
  }

  // ---- calls ----

  /** The user function a call goes to. */
  private callee(e: any): any { return this.fnByNode.has(e._sig?.node) ? e._sig.node : null; }
  /** The runtime function behind a call of a built-in, when it is always the same one. */
  private nativeFn(e: any): string | undefined {
    if (e.k === "call") return NATIVE.has(`__${e.f.name}`) ? `__${e.f.name}` : undefined;
    const fns = new Set(this.typesOf(e).map((t) => methodFn(t, e.name)));
    if (!fns.size || fns.has(undefined)) throw new Error(`\`${e.name}\` is not available in native builds yet`);
    return fns.size > 1 ? undefined : [...fns][0];
  }
  /** The types whose method a built-in method can be. */
  private typesOf(e: any): string[] { return e._on ? e._on.split("|") : [...METHOD_SIGS.keys(), "any"].filter((t) => methodFn(t, e.name)); }
  /** The Rust type of what `genCall` writes; null for anything but a call. */
  private callType(e: any): string | null {
    if (e.k === "macro") return e.name === "format" ? "String" : "()";
    if (e.k !== "call" && e.k !== "method") return null;
    const node = this.callee(e);
    if (node) { const { ret } = this.nativeSig(node); return ret && !node.async ? REP_TYPE[ret] : "V"; }
    if (e._sig || e._dyn || (e.k === "call" && !e._builtin)) return "V";
    if (e.k === "method" && this.nativeVec(e.obj)) return e.name === "len" ? "i64" : e.name === "is_empty" ? "bool" : "()";
    const fn = this.nativeFn(e);
    return fn ? NATIVE.get(fn)!.ret : "V";
  }
  private genCall(e: any): Code {
    const line = lineOf(e), type = this.callType(e)!, node = this.callee(e), args: any[] = e.k === "method" ? [e.obj, ...e.args] : e.args;
    const values = () => args.map((a) => this.genExpr(a)).join(", ");
    if (e.k === "macro") {
      const fn = { println: "__print", print: "__print_raw", eprintln: "__eprint", eprint: "__eprint_raw", format: "__fmt" }[e.name as "print"], [f, ...list] = args;
      return { type, code: `${fn}(${rustStr(String(f?.v ?? ""))}, &[${list.map((x) => this.genRef(x)).join(", ")}])` };
    }
    if (node) {
      const { params, ret } = this.nativeSig(node), code = `n${this.fnByNode.get(node)}(${args.map((a, i) => this.genAs(a, params[i])).join(", ")})`;
      return { type, code: node.async ? `__future(${boxed(code, ret)})` : code };
    }
    if (e._dyn) {
      if (!this.chosen.has(e.name)) this.chosen.set(e.name, `__m${this.chosen.size}_${sanitize(e.name)}`);
      return { type, code: `${this.chosen.get(e.name)}(&mut [${values()}])` };
    }
    if (e.k === "call" && !e._builtin) return { type, code: `__call_value(${this.genRef(e.f)}, &mut [${values()}])` };
    const nat = e.k === "method" ? this.nativeVec(e.obj) : null;
    if (nat) {
      if (e.name !== "push") return { type, code: e.name === "len" ? `(${nat.rust}.len() as i64)` : `${nat.rust}.is_empty()` };
      const t = this.temp();
      return { type, code: `{ let ${t} = ${this.genAs(e.args[0], nat.vec!)}; ${nat.rust}.push(${t}) }` };
    }
    const fn = this.nativeFn(e);
    if (fn) {
      let i = 0;
      const { params } = NATIVE.get(fn)!, code = `${fn}(${params.map((p) => (p.name === "line" ? line : this.argument(args[i++], p.type, line))).join(", ")})`;
      if (i !== args.length || args.includes(undefined)) throw new Error(`internal: \`${fn}\` takes other arguments`);
      return { type, code };
    }
    if (e.k === "call") return { type, code: this.genSpecial(e.f.name, args, line) };
    // only the value tells its type
    const key = `${e.name}/${e.args.length}`, choice = this.choices.get(key) ?? { rust: `__b${this.choices.size}_${sanitize(e.name)}`, name: e.name, args: e.args.length, of: new Map<string, string>() };
    this.choices.set(key, choice);
    for (const t of this.typesOf(e)) {
      const own = methodFn(t, e.name)!;
      if (NATIVE.get(own)!.params.filter((p) => p.name !== "line").length === args.length) choice.of.set(t === "char" ? "str" : t, own);
    }
    return { type, code: `${choice.rust}(${[this.genRef(e.obj), ...e.args.map((a: any) => this.genExpr(a)), line].join(", ")})` };
  }
  private argument(e: any, type: string, line: number): string {
    const rep = REP_OF[type];
    if (rep) return this.genAs(e, rep);
    return type === "V" ? this.genExpr(e) : type === "&str" ? this.genText(e) : passed("", this.genRef(e), type, line);
  }
  /** Built-in functions that are not simply a function of the runtime. */
  private genSpecial(name: string, args: any[], line: number): string {
    if (FOREIGN[name]) {
      const { lang, fields } = FOREIGN[name], { cmds, args: argv, env } = foreignCommands(lang);
      return `__foreign(${rustStr(name)}, ${rustStrs(cmds)}, ${rustStrs(argv)}, ${rustStr(env)}, &[${fields.map((f, i) => `(${rustStr(f)}.to_string(), ${this.genExpr(args[i])})`).join(", ")}])`;
    }
    const fn = /^db_/.test(name) ? "__no_sqlite" : /^(dom|web)_/.test(name) ? "__web_only" : /^(gzip|gunzip|regex)_/.test(name) ? "__unavailable" : null;
    if (!fn) throw new Error(`\`${name}\` is not available in native builds yet`);
    return wrap([...args.flatMap((a) => this.run(a, false)), `${fn}(${rustStr(name)}, ${line})`]);
  }

  // ---- unboxed scalars ----
  // The types of the checker decide where a value can live in a machine register;
  // whatever they cannot tell stays a boxed `V`.

  /** The unboxed form `genRaw` can produce for `e`, or null when it is only available boxed. */
  private repOf(e: any): Rep | null {
    switch (e.k) {
      case "lit": return e.litKind === "int" ? "i" : e.litKind === "float" ? "f" : e.litKind === "bool" ? "b" : null;
      case "name": return this.localVar(e)?.rep ?? null;
      case "unary": {
        if (e.op === "!") return "b";
        const r = this.valueRep(e.expr);
        return e.op === "~" ? "i" : r === "b" ? null : r;
      }
      case "cast": return e._checked && !this.valueRep(e.expr) ? null : scalarRep(typeStr(e.ty));
      case "binary": {
        if (["&&", "||", "==", "!=", "<", "<=", ">", ">="].includes(e.op)) return "b";
        if (e._op) return e._op === "float" ? "f" : e._op === "bool" ? "b" : "i";
        const l = this.valueRep(e.l), r = this.valueRep(e.r);
        if (!l || !r || l === "b" || r === "b") return null;
        return l === "i" && r === "i" ? "i" : ["+", "-", "*", "/", "%"].includes(e.op) ? "f" : null;
      }
      case "index": return this.nativeVec(e.obj)?.vec ?? (isVecTy(e.obj._ty) && this.valueRep(e.idx) === "i" ? scalarRep(e._ty) : null);
      case "call": case "method": return REP_OF[this.callType(e)!] ?? null;
      case "if": return e.els ? scalarRep(e._ty) : null;
      case "block": return e.tail ? scalarRep(e._ty) : null;
      case "field": case "match": case "loop": return scalarRep(e._ty);
      default: return null;
    }
  }
  /** How `e` may be read as a scalar, unboxing it if needed. */
  private valueRep(e: any): Rep | null { return this.repOf(e) ?? scalarRep(e._ty); }

  /** `e` as `rep`, or boxed when `rep` is null. */
  private genAs(e: any, rep: Rep | null): string {
    if (!rep || info(e).never) return this.genExpr(e);
    const has = this.repOf(e);
    if (has === rep) return this.genRaw(e, rep);
    if (has === "i" && rep === "f") return `((${this.genRaw(e, has)}) as f64)`;
    return unboxed(this.genRef(e), rep, lineOf(e));
  }
  /** `&V` of an expression, without cloning when it is a plain variable. */
  private genRef(e: any): string { return `&${this.directPlace(e) ?? `(${this.genExpr(e)})`}`; }
  /** `&str` of an expression that is text; it lives as long as the statement. */
  private genText(e: any): string {
    if (e.k === "lit") return rustStr(String(e.v));
    return this.callType(e) === "String" ? `&${this.genCall(e).code}` : `__as_text(${this.genRef(e)})`;
  }
  private fitRaw(ty: unknown, code: string): string { const narrow = narrowInt(ty); return narrow ? `((${code}) as ${narrow} as i64)` : code; }
  private rawArith(op: string, l: string, r: string, rep: Rep, ty: unknown, line: number): string {
    if (rep !== "i") return `(${l} ${op} ${r})`;
    switch (op) {
      case "+": return this.fitRaw(ty, `(${l}).wrapping_add(${r})`);
      case "-": return this.fitRaw(ty, `(${l}).wrapping_sub(${r})`);
      case "*": return this.fitRaw(ty, `(${l}).wrapping_mul(${r})`);
      case "/": return `__divi(${l}, ${r}, ${line})`;
      case "%": return `__modi(${l}, ${r}, ${line})`;
      case "<<": return this.fitRaw(ty, `__shli(${l}, ${r}, ${line})`);
      case ">>": return `__shri(${l}, ${r}, ${line})`;
      default: return `(${l} ${op} ${r})`;
    }
  }
  /** `op` on values that are only known when the program runs. */
  private arith(op: string, l: string, r: string, ty: unknown, line: number): string {
    const bits = ["&", "|", "^", "<<", ">>"].includes(op), narrow = !bits || op === "<<" ? narrowInt(ty) : null;
    const code = `${bits ? "__bitop" : "__arith"}(${rustStr(op)}, &(${l}), &(${r}), ${line})`;
    return narrow ? `__narrow(&(${code}), "${narrow}", ${line})` : code;
  }
  private genRaw(e: any, rep: Rep): string {
    const line = lineOf(e);
    switch (e.k) {
      case "lit": return rawLit(e.v, rep);
      case "name": return this.localVar(e)!.rust;
      case "unary":
        if (e.op === "!") return `!(${this.genAs(e.expr, "b")})`;
        if (e.op === "~") return `!(${this.genAs(e.expr, "i")})`;
        return rep === "f" ? `(-(${this.genAs(e.expr, "f")}))` : this.fitRaw(e._ty, `(${this.genAs(e.expr, "i")}).wrapping_neg()`);
      case "cast": {
        const ty = typeStr(e.ty), r = INT_RANGES[ty];
        if (e._checked) return `__fit_raw(${this.genAs(e.expr, "i")}, ${r.lo}, ${r.hi}, ${rustStr(ty)}, ${line})`;
        if (e.from === "same" || !r) return this.genAs(e.expr, rep);
        if (e.from === "float") return `__nearest(${this.genAs(e.expr, "f")}, ${r.lo}, ${r.hi})`;
        if (e.from === "bool") return `((${this.genAs(e.expr, "b")}) as i64)`;
        const n = e.from === "char" ? `__code(${this.genRef(e.expr)})` : this.genAs(e.expr, "i");
        return narrowInt(ty) ? this.fitRaw(ty, n) : e.from === "int" ? `__unsigned(${n})` : n;
      }
      case "binary": {
        if (e.op === "&&" || e.op === "||") return `(${this.genAs(e.l, "b")} ${e.op} ${this.genAs(e.r, "b")})`;
        if (!["==", "!=", "<", "<=", ">", ">="].includes(e.op)) return this.rawArith(e.op, this.genAs(e.l, rep), this.genAs(e.r, rep), rep, e._ty, line);
        const l = this.valueRep(e.l), r = this.valueRep(e.r), same = l === r ? l : l !== "b" && r !== "b" && l && r ? "f" : null;
        if (same) return `(${this.genAs(e.l, same)} ${e.op} ${this.genAs(e.r, same)})`;
        if (isText(e.l._ty) && isText(e.r._ty)) return e.op === "==" || e.op === "!=" ? `(${this.genText(e.l)} ${e.op} ${this.genText(e.r)})` : `(__str_cmp(${this.genText(e.l)}, ${this.genText(e.r)}) ${e.op} 0)`;
        const lv = this.genRef(e.l), rv = this.genRef(e.r);
        return e.op === "==" ? `__eq(${lv}, ${rv})` : e.op === "!=" ? `!__eq(${lv}, ${rv})` : `__cmp(${rustStr(e.op)}, ${lv}, ${rv})`;
      }
      case "index": {
        const nat = this.nativeVec(e.obj), idx = this.genAs(e.idx, "i");
        if (!nat) return `__ix${rep}(${this.genRef(e.obj)}, ${idx}, ${line})`;
        const t = this.temp();
        return `{ let ${t} = ${idx}; __nat_get(&${nat.rust}, ${t}, ${line}) }`;
      }
      case "field": return unboxed(`&${this.part(this.genRef(e.obj), e.name, line)}`, rep, line);
      case "call": case "method": return this.genCall(e).code;
      default: return wrap(this.valueLines(e, rep));
    }
  }

  // ---- statements ----

  /** Stands where a function or block has no value to give. */
  private noValue(ret: Rep | null = this.ctx.ret): string { return ret ? `__trap("missing return value", 0)` : `V::Null`; }

  /** Lines whose last one is the value of `e` as `rep`. */
  private valueLines(e: any, rep: Rep | null): string[] {
    switch (e.k) {
      case "block": return this.genBlock(e, "value", rep);
      case "match": return this.genMatch(e, "value", rep);
      case "while": case "for": return [...this.genLoop(e), `V::Null`];
      case "loop": return this.genLoop(e, true, rep);
      case "if": {
        const cond = this.genAs(e.cond, "b"), a = this.valueLines(e.then, rep), b = e.els ? this.valueLines(e.els, rep) : [`V::Null`];
        return [`if ${cond} {`, ...ind(a, 1), "} else {", ...ind(b, 1), "}"];
      }
      case "return": case "break": case "continue": return this.run(e, false);
      default: return [this.genAs(e, rep)];
    }
  }

  /** Statements that run `e` and drop its value, or return it from the function. */
  private run(e: any, ret: boolean): string[] {
    switch (e.k) {
      case "block": return this.genBlock(e, ret ? "return" : "drop");
      case "match": return this.genMatch(e, ret ? "return" : "drop");
      case "while": case "loop": case "for": if (!ret) return this.genLoop(e); break;
      case "if": {
        const cond = this.genAs(e.cond, "b"), a = this.run(e.then, ret), b = e.els ? this.run(e.els, ret) : ret ? [`return ${this.noValue()};`] : [];
        return [`if ${cond} {`, ...ind(a, 1), ...(b.length ? ["} else {", ...ind(b, 1)] : []), "}"];
      }
      case "return": return e.value ? this.run(e.value, true) : [`return ${this.noValue()};`];
      case "break": case "continue": {
        const l = this.loops[this.loops.length - 1];
        if (!l) throw new Error(`internal: \`${e.k}\` outside a loop`);
        if (e.k === "break" && l.value) return [`break '${l.label} ${e.value ? this.genAs(e.value, l.rep) : this.noValue(l.rep)};`];
        return [...(e.value ? this.run(e.value, false) : []), `${e.k} '${l.label};`];
      }
      case "assign": if (!ret) return this.genAssign(e); break;
      case "call": case "method": case "macro": if (!ret) return [`${this.genCall(e).code};`]; break;
      case "lit": case "name": case "fnref": case "debug": if (!ret) return []; break;
    }
    if (!ret) return [`${this.genExpr(e)};`];
    const { label, node, params } = this.ctx;
    if (!label || !(e.k === "call" || e.k === "method") || e._sig?.node !== node) return [`return ${this.genAs(e, this.ctx.ret)};`];
    // a tail call to the same function starts it over
    const args = (e.k === "method" ? [e.obj, ...e.args] : e.args).map((a: any, i: number) => [this.temp(), this.genAs(a, params[i].rep)]);
    return [
      ...args.map(([t, a]: string[]) => `let ${t} = ${a};`),
      ...args.map(([t]: string[], i: number) => `${params[i].rust} = ${params[i].cell ? `Rc::new(RefCell::new(${t}))` : t};`),
      `continue '${label};`,
    ];
  }

  private genBlock(block: any, mode: Mode, rep: Rep | null = null): string[] {
    const lines: string[] = [];
    this.ctx.frames.push(new Map());
    for (const st of block.stmts) {
      if (st.sp?.line) lines.push(`//hattele:${st.sp.line}${st.sp.file ? ` ${st.sp.file}` : ""}`);
      lines.push(...(st.k === "let" ? this.genLet(st) : this.run(st.expr, false)));
    }
    if (block.tail) lines.push(...(mode === "value" ? this.valueLines(block.tail, rep) : this.run(block.tail, mode === "return")));
    else if (mode !== "drop" && !info(block).never) lines.push(mode === "value" ? this.noValue(rep) : `return ${this.noValue()};`);
    this.ctx.frames.pop();
    return lines;
  }

  private genLet(st: any): string[] {
    const p = st.pat, line = lineOf(st), ty = st._ty ?? "unknown";
    if (this.ctx.vecs.has(st)) return this.genNativeVec(st);
    if (!st.init) return [this.letVar(p.name, "V::Null", null)];
    // `let (a, b) = (b, a)` needs no tuple
    if (p.k === "ptuple" && st.init.k === "tuple") {
      const vs = st.init.elems.map((x: any) => { const rep = this.repOf(x), t = this.temp(); return { t, rep, code: `let ${t} = ${this.genAs(x, rep)};` }; });
      return [...vs.map((v: any) => v.code), ...p.elems.flatMap((x: any, i: number) => this.bind(x, vs[i].t, vs[i].rep, line, { own: true }))];
    }
    const has = this.repOf(st.init), want = scalarRep(ty);
    if (p.k === "pname") {
      const rep = want ?? has, code = this.genAs(st.init, rep);
      return [this.letVar(p.name, code, rep)];
    }
    if (p.k === "pwild") return this.run(st.init, false);
    const t = this.temp();
    return [`let ${t} = ${this.genAs(st.init, has)};`, ...this.bind(p, t, has, line, { ty, own: true })];
  }

  /** A loop as statements, or as an expression when `break` gives it a value. */
  private genLoop(e: any, value = false, rep: Rep | null = null): string[] {
    const label = this.label(), line = lineOf(e);
    const body = (bind: () => string[] = () => []) => {
      this.loops.push({ label, value, rep });
      this.ctx.frames.push(new Map());
      const lines = [...bind(), ...this.run(e.body, false)];
      this.ctx.frames.pop();
      this.loops.pop();
      return [...ind(lines, 1), "}"];
    };
    if (e.k === "while") return [`'${label}: while ${this.genAs(e.cond, "b")} {`, ...body()];
    if (e.k === "loop") return [`'${label}: loop {`, ...body()];
    const x = this.temp(), nat = this.nativeVec(e.iter), own: Bind = { ty: e._elemTy, own: true };
    if (e.iter.k === "range") {
      const lo = this.temp(), hi = this.temp();
      // no integer of the language is as large as i64::MAX, so one more always fits
      return [
        `let ${lo}: i64 = ${this.genAs(e.iter.lo, "i")};`, `let ${hi}: i64 = ${!e.iter.hi ? "i64::MAX" : e.iter.incl ? `(${this.genAs(e.iter.hi, "i")}).wrapping_add(1)` : this.genAs(e.iter.hi, "i")};`,
        `'${label}: for ${x} in ${lo}..${hi} {`, ...body(() => this.bind(e.pat, x, "i", line, own)),
      ];
    }
    if (nat) {
      const i = this.temp();
      return [`let mut ${i}: usize = 0;`, `'${label}: while let Some(&${x}) = ${nat.rust}.get(${i}) {`, `  ${i} += 1;`, ...body(() => this.bind(e.pat, x, nat.vec!, line, own))];
    }
    const list = this.temp(), v = this.genExpr(e.iter);
    return [`let ${list} = ${isVecTy(e.iter._ty) ? v : `__items(${v})`};`, `'${label}: for ${x} in __each_of(__as_vec(&${list})) {`, ...body(() => this.bind(e.pat, x, null, line, own))];
  }

  // ---- patterns ----

  /** A field, or the element of a tuple, of the value behind `ref`. */
  private part(ref: string, name: string | number, line: number): string {
    return /^\d+$/.test(String(name)) ? `__elem(${ref}, ${name}, ${line})` : `__get_field(${ref}, ${rustStr(String(name))}, ${line})`;
  }
  /** The parts of `v` a pattern looks into. */
  private parts(p: any, v: string, line: number): [any, string][] {
    const list: [any, string | number][] = p.k === "pstruct" ? p.fields.map((f: any) => [f.pat, f.name]) : (p.elems ?? p.args ?? []).map((x: any, i: number) => [x, i]);
    return list.map(([x, name]) => [x, this.part(`&${v}`, name, line)]);
  }
  /** What has to be true for `v` (held as `rep`) to match, outside in. */
  private tests(p: any, v: string, rep: Rep | null, line: number): string[] {
    const text = p.litKind === "str" || p.litKind === "char";
    if (p.k === "plit") return [rep === "b" ? `${p.v ? "" : "!"}${v}` : rep ? `${v} == ${rawLit(p.v, rep)}` : text ? `__as_text(&${v}) == ${rustStr(String(p.v))}` : `__eq(&${v}, &${this.genLit(p.v, p.litKind)})`];
    if (p.k === "prange") {
      return [[">=", p.lo], [p.incl ? "<=" : "<", p.hi]].map(([op, end]) =>
        rep ? `${v} ${op} ${rawLit(end, rep)}` : text ? `__as_text(&${v}) ${op} ${rustStr(String(end))}` : `__cmp("${op}", &${v}, &${this.genLit(end, p.litKind)})`);
    }
    const variant = p.k === "pvariant" ? p.name : p.k === "pstruct" ? p.variant : null;
    return [...(variant ? [`__is_var(&${v}, ${rustStr(variant)})`] : []), ...this.parts(p, v, line).flatMap(([x, at]) => this.tests(x, at, null, line))];
  }
  /** `let` for every name in the pattern, or assignments to variables that alternatives share. */
  private bind(p: any, v: string, rep: Rep | null, line: number, how: Bind = {}): string[] {
    if (p.k === "pname") {
      const code = rep || how.own ? v : `${v}.clone()`, x = how.vars?.get(p.name), want = rep ? null : scalarRep(p._vt ?? how.ty);
      if (!x) return [want ? this.letVar(p.name, unboxed(`&${v}`, want, line), want) : this.letVar(p.name, code, rep)];
      return [x.cell ? `*${x.rust}.borrow_mut() = ${boxed(code, rep)};` : `${x.rust} = ${boxed(code, rep)};`];
    }
    return this.parts(p, v, line).flatMap(([x, at]) => {
      let names = 0;
      bindings(x, () => { names++; });
      if (!names) return [];
      const t = this.temp();
      return [`let ${t} = ${at};`, ...this.bind(x, t, null, line, { own: true, vars: how.vars })];
    });
  }

  /** The arms in order; a guard that says no goes on to the next alternative, or to the next arm. */
  private genMatch(e: any, mode: Mode, rep: Rep | null = null): string[] {
    const line = lineOf(e), label = this.label(), has = this.repOf(e.scrut), lines: string[] = [];
    // a variable is looked at where it is, unless a guard may change it
    let s = has || e.arms.some((a: any) => a.guard && info(a.guard).acts) ? null : this.directPlace(e.scrut);
    if (!s) lines.push(`let ${(s = this.temp())} = ${this.genAs(e.scrut, has)};`);
    const at = s;
    for (const { pats, guard, body } of e.arms) {
      this.ctx.frames.push(new Map());
      const or = pats.length > 1, vars = new Map<string, RVar>();
      if (or) bindings(pats[0], (n) => { lines.push(this.letVar(n, "V::Null", null)); vars.set(n, this.ctx.frames[this.ctx.frames.length - 1].get(n)!); });
      const tests: string[] = pats.map((p: any) => this.tests(p, at, has, line).join(" && ") || "true");
      const again = or && (vars.size > 0 || (guard && info(guard).acts));
      const inner: string[] = or ? [] : this.bind(pats[0], at, has, line, { ty: e.scrut._ty });
      const test = again
        ? tests.map((t, i) => `(${t} && ${wrap([...this.bind(pats[i], at, has, line, { vars }), guard ? this.genAs(guard, "b") : "true"])})`).join(" || ")
        : tests.map((t) => (or && t.includes(" && ") ? `(${t})` : t)).join(" || ");
      const own = mode === "value" ? this.valueLines(body, rep) : this.run(body, mode === "return"), never = mode === "return" || info(body).never;
      const act = never ? own : mode === "drop" ? [...own, `break '${label};`] : [`break '${label} {`, ...ind(own, 1), "};"];
      if (guard && !again) inner.push(`if ${this.genAs(guard, "b")} {`, ...ind(act, 1), "}");
      else inner.push(...act);
      this.ctx.frames.pop();
      lines.push(`if ${test} {`, ...ind(inner, 1), "}");
    }
    lines.push(`__trap("non-exhaustive match", ${line})`);
    return [`'${label}: {`, ...ind(lines, 1), mode === "value" ? "}" : "};"];
  }

  // ---- expressions ----

  private genLit(v: any, kind: string): string {
    return kind === "str" || kind === "char" ? `__strv(${rustStr(String(v))})` : kind === "bool" ? `V::Bool(${!!v})` : kind === "unit" ? "V::Null" : kind === "float" ? `V::Float(${rustFloat(Number(v))})` : `V::Int(${v})`;
  }

  private genExpr(e: any): string {
    const line = lineOf(e), rep = info(e).never ? null : this.repOf(e);
    if (rep) return boxed(this.genRaw(e, rep), rep);
    const list = (xs: any[]) => `vec![${xs.map((x) => this.genExpr(x)).join(", ")}]`;
    const fields = (fs: any[]) => `vec![${fs.map((f) => `(${rustStr(f.name)}.to_string(), ${this.genExpr(f.value)})`).join(", ")}]`;
    switch (e.k) {
      case "lit": return this.genLit(e.v, e.litKind);
      case "name": return this.loadName(e.name);
      case "fnref": {
        let id = this.valueIds.get(e.node);
        if (id === undefined) { this.valueIds.set(e.node, (id = this.callables.length)); this.callables.push(this.uniformFn(e.node)); }
        return `__closure(${id}, vec![])`;
      }
      case "unary": return `__negated(${this.genRef(e.expr)}, ${line})`;
      case "cast":
        if (e._checked) { const t = fitTarget(typeStr(e.ty)), r = INT_RANGES[t]; return `__fit(${this.genExpr(e.expr)}, ${r.lo}, ${r.hi}, ${rustStr(t)}, ${line})`; }
        return e.from === "same" ? this.genExpr(e.expr) : e.from === "other" ? `V::Str(__disp(${this.genRef(e.expr)}))` : `__char(${this.genAs(e.expr, "i")}, ${line})`;
      // scalars and comparisons went through genRaw
      case "binary": return e.op === "+" && family(plain(e._ty)) === "str" ? `__concat(${this.genExpr(e.l)}, ${this.genText(e.r)})` : this.arith(e.op, this.genExpr(e.l), this.genExpr(e.r), e._ty, line);
      case "assign": return wrap([...this.genAssign(e), "V::Null"]);
      case "call": case "method": case "macro": { const { code, type } = this.genCall(e); return boxed(code, type); }
      case "field": return this.part(this.genRef(e.obj), e.name, line);
      case "index": return `__idx(${this.genRef(e.obj)}, ${this.genRef(e.idx)}, ${line})`;
      case "tuple": case "array": return `__arrv(${list(e.elems)})`;
      case "arrayrepeat": return `__repeat(${this.genExpr(e.elem)}, ${this.genAs(e.count, "i")}, ${line})`;
      case "range": return `__range(${this.genAs(e.lo, "i")}, ${e.hi ? this.genAs(e.hi, "i") : `__trap("open-ended range cannot be materialized as a collection", ${line})`}, ${!!e.incl}, ${line})`;
      case "struct": return `__objv(${rustStr(e.name)}, ${fields(e.fields)})`;
      case "variant": return e.fields ? `__variant_fields(${rustStr(e.name)}, ${fields(e.fields)})` : `__variant(${rustStr(e.name)}, ${list(e.args)})`;
      case "closure": return this.genClosure(e);
      case "asyncblock": return `__future(__call_value(&(${this.genClosure(e.fn)}), &mut []))`;
      case "debug": return `V::Null`;
      case "try": return `(match __try_op(${this.genExpr(e.expr)}, ${line}) { Ok(v) => v, Err(r) => return r })`;
      case "await": return `__await(${this.genRef(e.expr)}, ${line})`;
      default: return wrap(this.valueLines(e, null));
    }
  }

  /** Statements for an assignment. */
  private genAssign(e: any): string[] {
    const t = e.target, line = lineOf(e), op = e.op === "=" ? null : e.op.slice(0, -1), text = family(plain(t._ty)) === "str", rep = scalarRep(t._ty);
    /** The new value held as `r`; `old` is code for the old one, held the same way. */
    const next = (r: Rep | null, old: () => string): string => {
      if (!op) return this.genAs(e.value, r);
      if (r) return this.rawArith(op, old(), this.genAs(e.value, r), r, t._ty, line);
      return text ? `__concat(${old()}, ${this.genText(e.value)})` : this.arith(op, old(), this.genExpr(e.value), t._ty, line);
    };
    /** The same for a place that is only available boxed. */
    const nextBoxed = (old: () => string) => (op && rep ? boxed(next(rep, () => unboxed(`&${old()}`, rep, line)), rep) : next(null, old));
    if (t.k === "name") {
      const v = this.resolve(t.name), at = this.temp(), more = text ? this.appended(e, v.cell) : null;
      if ("rust" in v && !v.cell) {
        if (more) return more.flatMap((x) => this.append(`&mut ${v.rust}`, x));
        return [`${v.rust} = ${v.rep ? next(v.rep, () => v.rust) : nextBoxed(() => this.loadName(t.name))};`];
      }
      if (!v.cell) throw new Error(`internal: \`${t.name}\` is assigned in a closure, but is no cell`);
      const cell = "idx" in v ? `__cap_cell(caps, ${v.idx})` : v.rust;
      if (more) return more.flatMap((x) => this.append(`&mut ${cell}.borrow_mut()`, x));
      return [`let ${at} = ${nextBoxed(() => this.loadName(t.name))};`, `*${cell}.borrow_mut() = ${at};`];
    }
    const o = this.temp(), v = this.temp();
    if (t.k === "field") {
      const obj = `let ${o} = ${this.genRef(t.obj)};`, tuple = /^\d+$/.test(t.name), more = text && !tuple ? this.appended(e, true) : null;
      if (more) return [obj, ...more.map((x) => `__append_field(${o}, ${rustStr(t.name)}, ${this.genText(x)}, ${line});`)];
      return [obj, `let ${v} = ${nextBoxed(() => this.part(o, t.name, line))};`, tuple ? `__set_elem(${o}, ${t.name}, ${v}, ${line});` : `__set_field(${o}, ${rustStr(t.name)}, ${v}, ${line});`];
    }
    const i = this.temp(), nat = this.nativeVec(t.obj);
    if (nat) {
      const r = nat.vec!, p = this.temp();
      return [`let ${i} = ${this.genAs(t.idx, "i")};`, `let ${v} = ${this.genAs(e.value, r)};`, `let ${p} = __nat_slot(&mut ${nat.rust}, ${i}, ${line});`, `*${p} = ${op ? this.rawArith(op, `*${p}`, v, r, t._ty, line) : v};`];
    }
    const obj = `let ${o} = ${this.genRef(t.obj)};`;
    if (isVecTy(t.obj._ty) && this.valueRep(t.idx) === "i") {
      const value = rep && op ? boxed(next(rep, () => `__ix${rep}(${o}, ${i}, ${line})`), rep) : next(null, () => `__idx(${o}, &V::Int(${i}), ${line})`);
      return [obj, `let ${i} = ${this.genAs(t.idx, "i")};`, `let ${v} = ${value};`, `__setix(${o}, ${i}, ${v}, ${line});`];
    }
    return [obj, `let ${i} = ${this.genExpr(t.idx)};`, `let ${v} = ${nextBoxed(() => `__idx(${o}, &${i}, ${line})`)};`, `__set_idx(${o}, &${i}, ${v}, ${line});`];
  }
  /** What `s += x` and `s = s + x + y` add to the text in `s`, when it can grow where it is. `shared`: others can see it. */
  private appended(e: any, shared: boolean): any[] | null {
    if (e.op !== "=") return [e.value];
    const same = (a: any, b: any): boolean => a.k === b.k && a.name === b.name && (a.k === "name" || (a.k === "field" && same(a.obj, b.obj)));
    const root = (x: any): string => (x.k === "field" ? root(x.obj) : x.name), more: any[] = [];
    let x = e.value;
    for (; x.k === "binary" && x.op === "+"; x = x.l) more.unshift(x.r);
    if (!more.length || !same(x, e.target)) return null;
    // Each part is computed when the text has grown by the ones before it: it must not tell.
    return more.every((m, i) => (!i || !mentions(m, new Set([root(x)]))) && !(shared && (info(m).acts || (more.length > 1 && info(m).traps)))) ? more : null;
  }
  /** Adds the text `x` to the one in `to`. */
  private append(to: string, x: any): string[] {
    const from = this.directPlace(x), m = this.temp();
    if (x.k === "lit") return [`__append(${to}, ${rustStr(String(x.v))});`];
    if (from && to !== `&mut ${from}`) return [`__append(${to}, __as_text(&${from}));`];
    return this.callType(x) === "String" ? [`let ${m} = ${this.genCall(x).code};`, `__append(${to}, &${m});`] : [`let ${m} = ${this.genExpr(x)};`, `__append(${to}, __as_text(&${m}));`];
  }
}
