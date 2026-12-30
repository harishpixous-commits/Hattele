// Hattele bytecode compiler.
// One pass from the core language of lower.ts to flat bytecode chunks: checked vs wrapping
// arithmetic selection, tail calls for self-recursion, closure captures via values-or-cells,
// pattern compilation, contract chunks for runtime checking in debug builds.

import { baseType, typeStr } from "./checker.ts";
import { bindings, fitTarget, lower, methodTable, narrowInt, sharedVars } from "./lower.ts";
export const OP = {
  Const: 0, Load: 1, Store: 2, Pop: 3, Dup: 4,
  Add: 5, Sub: 6, Mul: 7, Div: 8, Mod: 9, Neg: 10, Not: 11,
  Eq: 12, Ne: 13, Lt: 14, Le: 15, Gt: 16, Ge: 17,
  Jump: 18, JumpIfFalse: 19, JumpIfTrue: 20,
  Call: 21, CallNative: 22, Return: 23, Closure: 24,
  LoadUp: 25, StoreUp: 26, LoadCell: 27, StoreCell: 28,
  MakeArray: 29, MakeTuple: 30, MakeStruct: 31,
  LoadField: 32, StoreField: 33, Index: 34, StoreIndex: 35,
  Len: 36, Range: 37, BuildVariant: 38, IsVariant: 39,
  TryOp: 41, TailCall: 42, CallValue: 43,
  Next: 44, AddF: 45, SubF: 46, MulF: 47, DivF: 48, ModF: 49,
  BitAnd: 50, BitOr: 51, BitXor: 52, Shl: 53, Shr: 54,
  Cast: 55, CheckFit: 90, MethodCall: 56, LoadElem: 57, BuildVariantFields: 58,
  LoadUpCell: 59, StoreUpCell: 60, Dup2: 61, MakeRepeat: 62, MakeCell: 63, Await: 66, MakeFuture: 67,
  Fit: 68, Iter: 69,
} as const;
export const OP_NAMES: Record<number, string> = Object.fromEntries(Object.entries(OP).map(([k, v]) => [v, k]));
const BINARY_OPS: Record<string, number> = {
  "+": OP.Add, "-": OP.Sub, "*": OP.Mul, "/": OP.Div, "%": OP.Mod,
  "==": OP.Eq, "!=": OP.Ne, "<": OP.Lt, "<=": OP.Le, ">": OP.Gt, ">=": OP.Ge,
  "&": OP.BitAnd, "|": OP.BitOr, "^": OP.BitXor, "<<": OP.Shl, ">>": OP.Shr,
};
const FLOAT_OPS: Record<string, number> = { "+": OP.AddF, "-": OP.SubF, "*": OP.MulF, "/": OP.DivF, "%": OP.ModF };
/** Operators whose result can leave a type narrower than i64. */
const FITTED = new Set(["+", "-", "*", "/", "<<"]);
const isFloat = (ty: unknown) => typeof ty === "string" && /^(&(mut\s+)?)*(f32|f64|float)$/.test(ty);

export const NATIVES = [
  "println_fmt", "print_fmt", "format_fmt", "len", "str", "int", "float", "abs",
  "min", "max", "sqrt", "pow", "input", "args", "exit", "panic", "eprintln_fmt", "eprint_fmt", "map_new",
  "env", "env_or", "time_ms", "sleep_ms", "random_i64",
  "read_file", "write_file", "json_parse", "json_stringify", "serve",
  "db_open", "db_exec", "db_run", "db_query", "db_query_p", "db_close",
  "respond", "html_response", "json_response", "file_response",
  "with_header", "with_cors", "static_response",
  "path_exists", "is_dir", "list_dir", "mkdir", "remove_file",
  "path_join", "path_name", "path_ext", "set_env", "now_iso",
  "sha256_hex", "base64_encode", "base64_decode",
  "gzip_b64", "gunzip_b64", "regex_test", "regex_find", "regex_replace", "run_command", "py_call", "py_run", "npm_call",
  "http_get", "http_post", "sleep_async", "http_get_async", "http_post_async", "serve_ws",
  "secure_compare", "crypto_random_hex", "keygen_hex", "hmac_sha256_hex", "pbkdf2_hex",
  "password_hash", "password_verify", "aes_gcm_encrypt", "aes_gcm_decrypt",
  "pq_keygen", "pq_public", "pq_sign", "pq_verify",
  "join_all", "ws_connect", "ws_send", "ws_recv_async", "ws_close",
  "vec_with_capacity", "map_with_capacity",
  "arena_new", "arena_alloc", "arena_vec", "arena_string", "arena_used", "arena_count", "arena_reset", "arena_free",
  "pool_new", "pool_get", "pool_put", "pool_size",
  "url_encode", "url_decode", "url_query_parse", "url_query_build", "query_get",
  "csv_parse", "csv_build",
  "read_bytes", "write_bytes", "append_file",
  "base64url_encode", "base64url_decode", "jwt_sign", "jwt_verify", "jwt_claims",
  "parse_cookies", "make_cookie",
  "log_debug", "log_info", "log_warn", "log_error",
  "has_flag", "flag_value", "positionals",
  "money_parse", "money_format", "date_parse_ms", "date_format_ms",
  "map_get_or", "uuid_v4", "redirect", "set_new",
  "tcp_connect", "tcp_listen", "tcp_accept", "tcp_send", "tcp_recv", "tcp_close",
  "udp_bind", "udp_send", "udp_recv", "udp_recv_from",
  "pg_connect", "pg_query", "pg_exec", "pg_close",
  "my_connect", "my_query", "my_exec", "my_close",
  "multipart_parse",
  "pg_query_p", "pg_exec_p", "my_query_p", "my_exec_p",
  "ui_text", "ui_attr", "ui_el", "ui_doc", "ui_fragment", "ui_classes",
  "dom_mount", "dom_set", "dom_text", "dom_value", "dom_attr", "dom_on", "dom_remove", "dom_append",
  "web_fetch",
  "gcd", "lcm", "is_prime", "prime_factors", "binom", "mod_pow",
  "signal", "state", "computed", "effect", "use_effect", "batch", "untracked",
  "el", "text", "fragment", "when", "on", "each", "each_keyed",
  "field", "number_field", "checkbox", "select_field",
  "ev_value", "ev_checked", "ev_key", "ev_target", "ev_prevent",
  "style", "scoped",
  "route", "router", "link", "navigate", "route_path", "router_mode",
  "query_fetch", "query_json", "mount", "hydrate", "render_to_string",
  "channel_new", "chan_send", "chan_recv", "chan_try_recv", "chan_recv_timeout", "chan_close", "spawn", "thread_join",
] as const;
export const nativeIdx = (name: string) => (NATIVES as readonly string[]).indexOf(name);

export interface CompiledFn {
  name: string; idx: number; params: string[]; locals: number;
  code: number[]; consts: any[]; lines: number[]; upCount: number;
  node?: any; isMain?: boolean;
  contractRequires?: number[]; contractEnsures?: number[]; // chunk indices into functions[]
}
export interface Bundle {
  functions: CompiledFn[]; main: number;
  structs: { name: string; fields: string[]; tuple: boolean }[];
  /** `Type::name` and the function a call by name runs. */
  methods: Record<string, number>;
  source?: string;
  release?: boolean;
}

export const I64_MIN = -(2 ** 53) + 1;
export const I64_MAX = 2 ** 53 - 1;

class Frame {
  scopes: Map<string, number>[] = [new Map()];
  nextSlot = 0;
  captures: { kind: string; idx: number; key: string }[] = [];
  capMap = new Map<string, number>();
  parent: Frame | null = null;
  cellVars: Set<string> = new Set();
  loopStack: { breaks: number[]; continues: number[]; value: boolean; next?: number }[] = [];
  constructor(parent: Frame | null, cellVars: Set<string>) {
    this.parent = parent;
    this.cellVars = cellVars;
  }
  allocTemp(): number { return this.nextSlot++; }
  declare(name: string): number {
    const slot = this.nextSlot++;
    this.scopes[this.scopes.length - 1].set(name, slot);
    return slot;
  }
  lookupLocal(name: string): number | null {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const s = this.scopes[i].get(name);
      if (s !== undefined) return s;
    }
    return null;
  }
}

export class Compiler {
  functions: CompiledFn[] = [];
  byNode = new Map<any, number>();
  structIdx = new Map<string, number>();
  errors: { msg: string; line: number; col: number; pos: number }[] = [];
  release: boolean;
  cur: CompiledFn | null = null;
  frameStack: Frame[] = [];

  constructor(public program: any, public checker: any, opts: { release?: boolean } = {}) {
    this.release = !!opts.release;
    // register structs
    for (const [name, def] of checker.structs) {
      const fields = def.tupleFields ? def.tupleFields.map((_: any, i: number) => String(i))
        : [...def.fields.keys()];
      this.structIdx.set(name, this.bundleStructs().length);
      this.bundleStructs().push({ name, fields, tuple: !!def.tupleFields });
    }
  }

  private _structs: Bundle["structs"] = [];
  bundleStructs(): Bundle["structs"] { return this._structs; }

  error(msg: string, sp: any) {
    this.errors.push({ msg, line: sp?.line ?? 1, col: sp?.col ?? 1, pos: sp?.s ?? 0 });
  }

  private addFns(items: any[]) {
    for (const item of items) {
      if (item.k === "fn") this.addFn(item, item._ns ?? "");
      else if (item.k === "impl") for (const sub of item.items) this.addFn(sub, baseType(typeStr(item.forType)));
      // the body of a trait's method runs for the types that do not have their own
      else if (item.k === "trait") for (const sub of item.items) this.addFn(sub, item.name);
      else if (item.k === "mod" && item.inline) this.addFns(item.inline);
    }
  }
  private addFn(node: any, owner: string) {
    if (node.k !== "fn" || !node.body) return;
    const fn: CompiledFn = {
      name: owner ? `${owner}::${node.name}` : node.name, idx: this.functions.length,
      params: node.params.map((p: any) => (p.selfKind ? "self" : p.name)),
      locals: 0, code: [], consts: [], lines: [], upCount: 0,
      node, isMain: node.name === "main" && !owner,
    };
    this.functions.push(fn);
    this.byNode.set(node, fn.idx);
  }

  compile(): Bundle {
    lower(this.program, this.checker);
    this.addFns(this.program.items);
    const mainIdx = this.functions.findIndex((f) => f.isMain);
    for (const fn of [...this.functions]) this.compileFn(fn);
    if (mainIdx < 0) this.error("no `main` function found (a program needs `fn main() { ... }`)", { line: 1, col: 1, s: 0 });
    return {
      functions: this.functions, main: mainIdx,
      structs: this._structs, release: this.release,
      methods: Object.fromEntries([...methodTable(this.program.items, this.checker)].map(([key, node]) => [key, this.byNode.get(node)!])),
    };
  }

  compileFn(fn: CompiledFn) {
    const frame = new Frame(null, sharedVars(fn.node));
    this.frameStack = [frame];
    const prevCur = this.cur;
    this.cur = fn;
    this.declareParams(fn.node, frame);
    this.compileExpr(fn.node.body, true);
    this.emit(OP.Return, fn.node.sp);
    fn.locals = frame.nextSlot;
    fn.upCount = 0;
    this.cur = prevCur;
    this.frameStack = [];
    // contract chunks
    const node = fn.node;
    if (node.contracts && !this.release) {
      const mkChunk = (expr: any, name: string, withResult: boolean): number => {
        const idx = this.functions.length;
        const cfn: CompiledFn = {
          name, idx, params: [...fn.params, ...(withResult ? ["result"] : [])],
          locals: 0, code: [], consts: [], lines: [], upCount: 0,
        };
        this.functions.push(cfn);
        const cframe = new Frame(null, new Set());
        this.frameStack = [cframe];
        this.cur = cfn;
        for (const p of cfn.params) cframe.declare(p);
        this.compileExpr(expr, false);
        this.emit(OP.Return, expr.sp);
        cfn.locals = cframe.nextSlot;
        this.cur = fn; this.frameStack = [frame];
        return idx;
      };
      if (node._requires?.length) fn.contractRequires = node._requires.map((e: any, i: number) => mkChunk(e, `${fn.name}$requires${i || ""}`, false));
      if (node._ensures?.length) fn.contractEnsures = node._ensures.map((e: any, i: number) => mkChunk(e, `${fn.name}$ensures${i}`, true));
    }
  }

  /** The first slots of a frame; a parameter that a closure shares lives in a cell. */
  declareParams(node: any, frame: Frame) {
    for (const p of node.params ?? []) {
      if (p.name === "_") frame.allocTemp();
      else frame.declare(p.selfKind ? "self" : p.name);
    }
    for (const p of node.params ?? []) {
      const name = p.selfKind ? "self" : p.name;
      if (!frame.cellVars.has(name)) continue;
      const slot = frame.lookupLocal(name)!;
      this.emitU16(OP.Load, node.sp, slot);
      this.emit(OP.MakeCell, node.sp);
      this.emitU16(OP.Store, node.sp, slot);
    }
  }

  // ---- emitting ----
  emit(op: number, sp: any, ...operands: number[]) {
    const fn = this.cur!;
    fn.code.push(op);
    fn.lines.push(sp?.line ?? 1);
    for (const o of operands) {
      fn.code.push(o & 0xff);
      fn.lines.push(sp?.line ?? 1);
    }
  }
  emitU16(op: number, sp: any, v: number) {
    const fn = this.cur!;
    fn.code.push(op, v & 0xff, (v >> 8) & 0xff);
    fn.lines.push(sp?.line ?? 1, sp?.line ?? 1, sp?.line ?? 1);
  }
  emitU32(op: number, sp: any, v: number) {
    const fn = this.cur!;
    fn.code.push(op, v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff);
    for (let i = 0; i < 5; i++) fn.lines.push(sp?.line ?? 1);
  }
  here(): number { return this.cur!.code.length; }
  patchJump(atByte: number) {
    const fn = this.cur!;
    const target = fn.code.length;
    fn.code[atByte + 1] = target & 0xff;
    fn.code[atByte + 2] = (target >> 8) & 0xff;
    fn.code[atByte + 3] = (target >> 16) & 0xff;
    fn.code[atByte + 4] = (target >>> 24) & 0xff;
  }
  emitJump(op: number, sp: any): number {
    const at = this.here();
    this.emitU32(op, sp, 0);
    return at;
  }
  constIdx(v: any): number {
    const fn = this.cur!;
    const key = typeof v + (Array.isArray(v) ? "[" : ":") + (Object.is(v, -0) ? "-0" : String(v));
    let map = (fn as any)._constMap as Map<string, number> | undefined;
    if (!map) { map = new Map(); (fn as any)._constMap = map; }
    const hit = map.get(key);
    if (hit !== undefined) return hit;
    fn.consts.push(v);
    const idx = fn.consts.length - 1;
    map.set(key, idx);
    return idx;
  }
  emitConst(v: any, sp: any) { this.emitU16(OP.Const, sp, this.constIdx(v)); }

  get frame(): Frame { return this.frameStack[this.frameStack.length - 1]; }

  // ---- name resolution across frames (locals / upvalues / cells) ----
  // Returns {type:'local',slot,cell} | {type:'up',idx,cell} | null
  resolveInFrame(frame: Frame, name: string): { type: string; slot?: number; idx?: number; cell: boolean } | null {
    const local = frame.lookupLocal(name);
    if (local !== null) return { type: "local", slot: local, cell: frame.cellVars.has(name) };
    if (!frame.parent) return null;
    const up = this.resolveInFrame(frame.parent, name);
    if (!up) return null;
    // register a capture in `frame`
    let kind: string, idx: number;
    if (up.type === "local") { kind = up.cell ? "cell-local" : "local"; idx = up.slot!; }
    else { kind = up.cell ? "cell-up" : "up"; idx = up.idx!; }
    const key = kind + ":" + idx;
    let capIdx = frame.capMap.get(key);
    if (capIdx === undefined) {
      capIdx = frame.captures.length;
      frame.capMap.set(key, capIdx);
      frame.captures.push({ kind, idx, key });
    }
    return { type: "up", idx: capIdx, cell: up.cell };
  }

  private find(name: string) {
    const r = this.resolveInFrame(this.frame, name);
    if (!r) throw new Error(`internal: \`${name}\` is not a variable here`);
    return r;
  }
  loadName(name: string, sp: any) {
    const r = this.find(name);
    if (r.type === "local") this.emitU16(r.cell ? OP.LoadCell : OP.Load, sp, r.slot!);
    else this.emitU16(r.cell ? OP.LoadUpCell : OP.LoadUp, sp, r.idx!);
  }
  storeName(name: string, sp: any) {
    const r = this.find(name);
    if (r.type === "local") this.emitU16(r.cell ? OP.StoreCell : OP.Store, sp, r.slot!);
    else this.emitU16(r.cell ? OP.StoreUpCell : OP.StoreUp, sp, r.idx!);
  }

  // ---- blocks & statements ----
  compileBlock(block: any, tail: boolean) {
    const frame = this.frame;
    frame.scopes.push(new Map());
    for (const st of block.stmts) this.compileStmt(st);
    if (block.tail) this.compileExpr(block.tail, tail);
    else this.emitConst(null, block.sp);
    frame.scopes.pop();
  }

  compileStmt(st: any) {
    if (st.k !== "let") { this.compileExpr(st.expr, false); this.emit(OP.Pop, st.sp); return; }
    if (st.init) this.compileExpr(st.init, false);
    else this.emitConst(null, st.sp);
    this.matchPattern(st.pat, this.store(st.sp), st.sp, []);
  }
  /** Move the value on the stack to a new slot. */
  private store(sp: any): number {
    const slot = this.frame.allocTemp();
    this.emitU16(OP.Store, sp, slot);
    return slot;
  }
  private byte(v: number) { this.cur!.code.push(v & 0xff); this.cur!.lines.push(this.cur!.lines[this.cur!.lines.length - 1]); }

  /** A call that can reuse this frame. With `ensures` to check at the end, every call keeps its own. */
  isSelfCall(e: any): boolean {
    return this.byNode.get(e._sig?.node) === this.cur!.idx && (this.release || !this.cur!.node?.contracts?.ensures?.length);
  }

  /**
   * Match the value in `slot` against `pat` and store what it binds, in `slots` when alternatives
   * share their names. The jumps added to `fails` are taken when it does not match.
   */
  matchPattern(pat: any, slot: number, sp: any, fails: number[], slots?: Map<string, number>) {
    const load = () => this.emitU16(OP.Load, sp, slot);
    const need = () => { fails.push(this.emitJump(OP.JumpIfFalse, sp)); };
    const tag = (name: string) => { load(); this.emitU16(OP.IsVariant, sp, this.constIdx(name)); need(); };
    const part = (x: any, name: string | number) => {
      if (x.k === "pwild") return;
      load();
      this.loadPart(name, sp);
      this.matchPattern(x, this.store(sp), sp, fails, slots);
    };
    switch (pat.k) {
      case "pwild": break;
      case "pname": {
        load();
        if (this.frame.cellVars.has(pat.name)) this.emit(OP.MakeCell, sp);
        this.emitU16(OP.Store, sp, slots?.get(pat.name) ?? this.frame.declare(pat.name));
        break;
      }
      case "plit": load(); this.emitConst(pat.v, sp); this.emit(OP.Eq, sp); need(); break;
      case "prange":
        load(); this.emitConst(pat.lo, sp); this.emit(OP.Ge, sp); need();
        load(); this.emitConst(pat.hi, sp); this.emit(pat.incl ? OP.Le : OP.Lt, sp); need();
        break;
      case "ptuple": pat.elems.forEach(part); break;
      case "pvariant": tag(pat.name); pat.args.forEach(part); break;
      case "pstruct":
        if (pat.variant) tag(pat.variant);
        for (const f of pat.fields) part(f.pat, f.name);
        break;
      default: throw new Error(`internal: the VM does not know the pattern \`${pat.k}\``);
    }
  }
  /** Replace the value on the stack by one of its parts: a field, or the element of a tuple. */
  private loadPart(name: string | number, sp: any) {
    if (/^\d+$/.test(String(name))) this.emitU16(OP.LoadElem, sp, Number(name));
    else this.emitU16(OP.LoadField, sp, this.constIdx(name));
  }

  // ---- expressions ----
  /** Leaves the value of `e` on the stack. In tail position a self call reuses the frame. */
  compileExpr(e: any, tail: boolean) {
    const sp = e.sp, exprs = (list: any[]) => { for (const x of list) this.compileExpr(x, false); };
    switch (e.k) {
      case "lit": this.emitConst(e.v, sp); break;
      case "name": this.loadName(e.name, sp); break;
      case "fnref": {
        const idx = this.byNode.get(e.node);
        if (idx === undefined) throw new Error(`internal: no code for \`${e.node.name}\``);
        this.emitU16(OP.Closure, sp, idx);
        this.byte(0);
        break;
      }
      case "unary":
        if (e.op === "-" && e.expr.k !== "lit" && !isFloat(e._ty) && narrowInt(e._ty)) {
          // -(i32::MIN) does not fit: compute as 0 - x with the width check
          this.emitConst(0, sp);
          this.compileExpr(e.expr, false);
          this.emitArith("-", e._ty, sp);
          break;
        }
        this.compileExpr(e.expr, false);
        if (e.op === "~") { this.emitConst(-1, sp); this.emit(OP.BitXor, sp); }
        else if (e.op === "-" && isFloat(e._ty)) { this.emitConst(-1, sp); this.emit(OP.MulF, sp); }
        else this.emit(e.op === "-" ? OP.Neg : OP.Not, sp);
        break;
      case "cast": {
        const ty = typeStr(e.ty);
        this.compileExpr(e.expr, false);
        if (e._checked) this.emitU16(OP.CheckFit, sp, this.constIdx(fitTarget(ty)));
        // an integer has no negative zero, but the number that stands for it may be one
        else if (e.from === "int" && isFloat(ty)) { this.emitConst(0, sp); this.emit(OP.AddF, sp); }
        else if (e.from !== "same") this.emitU16(OP.Cast, sp, this.constIdx([e.from, ty]));
        break;
      }
      case "binary":
        this.compileExpr(e.l, false);
        if (e.op === "&&" || e.op === "||") {
          this.emit(OP.Dup, sp);
          const end = this.emitJump(e.op === "&&" ? OP.JumpIfFalse : OP.JumpIfTrue, sp);
          this.emit(OP.Pop, sp);
          this.compileExpr(e.r, false);
          this.patchJump(end);
          break;
        }
        this.compileExpr(e.r, false);
        this.emitArith(e.op, e._ty, sp, e._wrap);
        break;
      case "assign": this.compileAssign(e); this.emitConst(null, sp); break;
      case "call": {
        if (e._builtin) { exprs(e.args); this.native(e.f.name, e.args.length, sp); break; }
        const idx = this.byNode.get(e._sig?.node);
        if (idx === undefined) this.compileExpr(e.f, false);
        exprs(e.args);
        if (idx === undefined) this.emitU16(OP.CallValue, sp, e.args.length);
        else this.callFn(e, idx, e.args.length, tail);
        break;
      }
      case "method": {
        const idx = this.byNode.get(e._sig?.node);
        exprs([e.obj, ...e.args]);
        if (idx !== undefined) { this.callFn(e, idx, e.args.length + 1, tail); break; }
        // chosen by the value at run time
        this.emitU16(OP.MethodCall, sp, this.constIdx(e.name));
        this.byte(e.args.length);
        if ((e._sig ?? e._dyn)?.async) this.emit(OP.MakeFuture, sp);
        break;
      }
      case "field": this.compileExpr(e.obj, false); this.loadPart(e.name, sp); break;
      case "index": exprs([e.obj, e.idx]); this.emit(OP.Index, sp); break;
      case "tuple": case "array": exprs(e.elems); this.emitU16(e.k === "tuple" ? OP.MakeTuple : OP.MakeArray, sp, e.elems.length); break;
      case "arrayrepeat": exprs([e.elem, e.count]); this.emit(OP.MakeRepeat, sp); break;
      case "range":
        this.compileExpr(e.lo, false);
        if (e.hi) this.compileExpr(e.hi, false); else this.emitConst(null, sp);
        this.emit(OP.Range, sp);
        this.byte(e.incl ? 1 : 0);
        break;
      case "struct":
        exprs(e.fields.map((f: any) => f.value));
        this.emitU16(OP.MakeStruct, sp, this.structIdx.get(e.name)!);
        this.byte(e.fields.length); this.byte(e.fields.length >> 8);
        break;
      case "variant":
        if (e.fields) {
          exprs(e.fields.map((f: any) => f.value));
          this.emitU16(OP.BuildVariantFields, sp, this.constIdx([e.name, ...e.fields.map((f: any) => f.name)]));
          break;
        }
        exprs(e.args);
        this.emitU16(OP.BuildVariant, sp, this.constIdx(e.name));
        this.byte(e.args.length);
        break;
      case "block": this.compileBlock(e, tail); break;
      case "if": {
        this.compileExpr(e.cond, false);
        const no = this.emitJump(OP.JumpIfFalse, sp);
        this.compileExpr(e.then, tail);
        const end = this.emitJump(OP.Jump, sp);
        this.patchJump(no);
        if (e.els) this.compileExpr(e.els, tail); else this.emitConst(null, sp);
        this.patchJump(end);
        break;
      }
      case "match": this.compileMatch(e, tail); break;
      case "while": case "loop": this.compileLoop(e); break;
      case "for": this.compileFor(e); break;
      case "closure": this.compileClosure(e); break;
      case "macro": {
        const native = { println: "println_fmt", print: "print_fmt", eprintln: "eprintln_fmt", eprint: "eprint_fmt", format: "format_fmt" }[e.name as "print"];
        exprs(e.args);
        this.native(native, e.args.length, sp);
        break;
      }
      case "debug": if (this.release) this.emitConst(null, sp); else this.compileExpr(e.expr, false); break;
      case "try": this.compileExpr(e.expr, false); this.emit(OP.TryOp, sp); break;
      case "await": this.compileExpr(e.expr, false); this.emit(OP.Await, sp); break;
      case "asyncblock":
        this.compileClosure(e.fn);
        this.emitU16(OP.CallValue, sp, 0);
        this.emit(OP.MakeFuture, sp);
        break;
      case "return":
        if (e.value) this.compileExpr(e.value, true); else this.emitConst(null, sp);
        this.emit(OP.Return, sp);
        break;
      case "break": case "continue": {
        const loop = this.frame.loopStack[this.frame.loopStack.length - 1];
        if (!loop) throw new Error(`internal: \`${e.k}\` outside a loop`);
        if (e.value) this.compileExpr(e.value, false);
        if (e.k === "break" && loop.value) { if (!e.value) this.emitConst(null, sp); }
        else if (e.value) this.emit(OP.Pop, sp);
        if (e.k === "break") loop.breaks.push(this.emitJump(OP.Jump, sp));
        else if (loop.next !== undefined) this.emitU32(OP.Jump, sp, loop.next);
        else loop.continues.push(this.emitJump(OP.Jump, sp));
        break;
      }
      default: throw new Error(`internal: the VM does not know \`${e.k}\``);
    }
  }

  private native(name: string, argc: number, sp: any) {
    const idx = nativeIdx(name);
    if (idx < 0) throw new Error(`internal: the VM has no \`${name}\``);
    this.emitU16(OP.CallNative, sp, idx);
    this.byte(argc);
  }
  private callFn(e: any, idx: number, argc: number, tail: boolean) {
    const self = tail && this.isSelfCall(e);
    this.emitU16(self ? OP.TailCall : OP.Call, e.sp, idx);
    this.byte(argc);
    if (!self && e._sig.async) this.emit(OP.MakeFuture, e.sp);
  }

  /** Arithmetic on i8..u32 checks (debug) or wraps to (release) the declared width; floats never do. */
  emitArith(op: string, ty: unknown, sp: any, wrap = false) {
    const code = (isFloat(ty) ? FLOAT_OPS[op] : undefined) ?? BINARY_OPS[op];
    const narrow = FITTED.has(op) ? narrowInt(ty) : null;
    if (!narrow) { this.emit(code, sp); return; }
    this.emitU16(OP.Fit, sp, this.constIdx(narrow));
    this.byte(wrap ? code | 0x80 : code);
  }

  /** The value first, then the place; the lowering keeps values in variables where that would matter. */
  compileAssign(e: any) {
    const t = e.target, sp = t.sp, op = e.op === "=" ? null : e.op.slice(0, -1);
    const value = () => { this.compileExpr(e.value, false); if (op) this.emitArith(op, t._ty, e.sp); };
    switch (t.k) {
      case "name":
        if (op) this.loadName(t.name, sp);
        value();
        this.storeName(t.name, sp);
        break;
      case "field":
        this.compileExpr(t.obj, false);
        if (op) { this.emit(OP.Dup, sp); this.loadPart(t.name, sp); }
        value();
        this.emitU16(OP.StoreField, sp, this.constIdx(t.name));
        break;
      case "index":
        this.compileExpr(t.obj, false);
        this.compileExpr(t.idx, false);
        if (op) { this.emit(OP.Dup2, sp); this.emit(OP.Index, sp); }
        value();
        this.emit(OP.StoreIndex, sp);
        break;
      default: throw new Error(`internal: the VM cannot assign to \`${t.k}\``);
    }
  }

  // ---- loops ----
  /** `body` with `break` and `continue`; every way out leaves one value on the stack. */
  private loop(e: any, next: number | undefined, body: (ctx: { continues: number[] }) => number | null) {
    const ctx = { breaks: [] as number[], continues: [] as number[], value: e.k === "loop", next };
    this.frame.loopStack.push(ctx);
    const exit = body(ctx);
    this.frame.loopStack.pop();
    if (exit !== null) this.patchJump(exit);
    if (e.k !== "loop") for (const b of ctx.breaks) this.patchJump(b);
    this.emitConst(null, e.sp);
    if (e.k === "loop") for (const b of ctx.breaks) this.patchJump(b);
  }
  private discard(body: any) { this.compileExpr(body, false); this.emit(OP.Pop, body.sp); }

  compileLoop(e: any) {
    const start = this.here();
    this.loop(e, start, () => {
      let exit: number | null = null;
      if (e.k === "while") { this.compileExpr(e.cond, false); exit = this.emitJump(OP.JumpIfFalse, e.sp); }
      this.discard(e.body);
      this.emitU32(OP.Jump, e.sp, start);
      return exit;
    });
  }
  compileFor(e: any) {
    const sp = e.sp, range = e.iter.k === "range", load = (slot: number) => this.emitU16(OP.Load, sp, slot);
    // A range counts from `lo`; anything else is a list of items with a position.
    if (range) this.compileExpr(e.iter.lo, false);
    else { this.compileExpr(e.iter, false); this.emit(OP.Iter, sp); }
    const first = this.store(sp);
    if (!range) this.emitConst(0, sp);
    else if (e.iter.hi) this.compileExpr(e.iter.hi, false);
    else this.emitConst(I64_MAX, sp);
    const second = this.store(sp), counter = range ? first : second;
    this.loop(e, undefined, (ctx) => {
      const start = this.here();
      load(counter);
      if (range) load(second); else { load(first); this.emit(OP.Len, sp); }
      this.emit(range && e.iter.incl ? OP.Le : OP.Lt, sp);
      const exit = this.emitJump(OP.JumpIfFalse, sp);
      this.frame.scopes.push(new Map());
      load(first);
      if (!range) { load(second); this.emit(OP.Index, sp); }
      this.matchPattern(e.pat, this.store(sp), sp, []);
      this.discard(e.body);
      this.frame.scopes.pop();
      for (const c of ctx.continues) this.patchJump(c);
      load(counter);
      this.emit(OP.Next, sp);
      this.emitU16(OP.Store, sp, counter);
      this.emitU32(OP.Jump, sp, start);
      return exit;
    });
  }

  compileMatch(e: any, tail: boolean) {
    const frame = this.frame, ends: number[] = [];
    this.compileExpr(e.scrut, false);
    const scrut = this.store(e.sp);
    for (const arm of e.arms) {
      frame.scopes.push(new Map());
      const slots = new Map<string, number>();
      if (arm.pats.length > 1) for (const p of arm.pats) bindings(p, (n) => { if (!slots.has(n)) slots.set(n, frame.declare(n)); });
      const toBody: number[] = [];
      let fails: number[] = [];
      arm.pats.forEach((pat: any, i: number) => {
        for (const j of fails) this.patchJump(j);
        fails = [];
        this.matchPattern(pat, scrut, pat.sp, fails, slots);
        // a guard that says no goes on to the next alternative
        if (arm.guard) { this.compileExpr(arm.guard, false); fails.push(this.emitJump(OP.JumpIfFalse, arm.guard.sp)); }
        if (i < arm.pats.length - 1) toBody.push(this.emitJump(OP.Jump, pat.sp));
      });
      for (const j of toBody) this.patchJump(j);
      this.compileExpr(arm.body, tail);
      ends.push(this.emitJump(OP.Jump, arm.sp));
      for (const j of fails) this.patchJump(j);
      frame.scopes.pop();
    }
    // the checker proved that one arm matches
    this.emitConst("non-exhaustive match", e.sp);
    this.native("panic", 1, e.sp);
    for (const j of ends) this.patchJump(j);
  }

  compileClosure(e: any) {
    const cfn: CompiledFn = {
      name: `<closure@${e.sp.line}>`, idx: this.functions.length,
      params: e.params.map((p: any) => p.name),
      locals: 0, code: [], consts: [], lines: [], upCount: 0,
    };
    this.functions.push(cfn);
    const outer = this.cur, frame = new Frame(this.frame, sharedVars(e));
    this.frameStack.push(frame);
    this.cur = cfn;
    this.declareParams(e, frame);
    this.compileExpr(e.body, true);
    this.emit(OP.Return, e.sp);
    cfn.locals = frame.nextSlot;
    cfn.upCount = frame.captures.length;
    this.frameStack.pop();
    this.cur = outer;
    this.emitU16(OP.Closure, e.sp, cfn.idx);
    this.byte(frame.captures.length);
    for (const cap of frame.captures) {
      this.byte(cap.kind === "local" ? 0 : cap.kind === "cell-local" ? 1 : cap.kind === "up" ? 2 : 3);
      this.byte(cap.idx); this.byte(cap.idx >> 8);
    }
  }

  disassemble(fnIdx?: number): string {
    const fns = fnIdx !== undefined ? [this.functions[fnIdx]] : this.functions;
    const lines: string[] = [];
    for (const fn of fns) {
      lines.push(`fn ${fn.name} (idx ${fn.idx}, params ${fn.params.length}, locals ${fn.locals}, upvals ${fn.upCount}):`);
      const code = fn.code;
      let ip = 0;
      const u16 = () => { const v = code[ip] | (code[ip + 1] << 8); ip += 2; return v; };
      const u32 = () => { const v = code[ip] | (code[ip + 1] << 8) | (code[ip + 2] << 16) | (code[ip + 3] << 24); ip += 4; return v >>> 0; };
      while (ip < code.length) {
        const at = ip;
        const op = code[ip++];
        const name = OP_NAMES[op] ?? `op${op}`;
        let extra = "";
        switch (op) {
          case OP.Const: { const i = u16(); extra = `${i} (${JSON.stringify(fn.consts[i])})`; break; }
          case OP.Load: case OP.Store: case OP.LoadCell: case OP.StoreCell: case OP.LoadUp: case OP.StoreUp: case OP.LoadUpCell: case OP.StoreUpCell: case OP.LoadElem: {
            extra = String(u16()); break;
          }
          case OP.Jump: case OP.JumpIfFalse: case OP.JumpIfTrue: { extra = `-> ${u32()}`; break; }
          case OP.Call: case OP.TailCall: { const f = u16(); const argc = code[ip++]; extra = `fn ${f} argc ${argc}`; break; }
          case OP.CallNative: { const n = u16(); const argc = code[ip++]; extra = `${NATIVES[n]} argc ${argc}`; break; }
          case OP.MethodCall: { const n = u16(); const argc = code[ip++]; extra = `${JSON.stringify(fn.consts[n])} argc ${argc}`; break; }
          case OP.Closure: { const f = u16(); const nc = code[ip++]; extra = `fn ${f} caps ${nc}`; ip += nc * 3; break; }
          case OP.MakeArray: case OP.MakeTuple: { extra = String(u16()); break; }
          case OP.MakeStruct: { const s = u16(); const n = code[ip] | (code[ip + 1] << 8); ip += 2; extra = `struct ${s} fields ${n}`; break; }
          case OP.LoadField: case OP.StoreField: case OP.IsVariant: case OP.BuildVariantFields: case OP.Cast: case OP.CheckFit: { const i = u16(); extra = JSON.stringify(fn.consts[i]); break; }
          case OP.Fit: { const i = u16(); extra = `${OP_NAMES[code[ip++] & 0x7f]} ${fn.consts[i]}`; break; }
          case OP.Range: { extra = String(code[ip++]); break; }
          case OP.BuildVariant: { const n = u16(); const argc = code[ip++]; extra = `${JSON.stringify(fn.consts[n])} argc ${argc}`; break; }
          case OP.CallValue: { extra = `argc ${u16()}`; break; }
          default: break;
        }
        lines.push(`  ${String(at).padStart(4)} ${name.padEnd(18)} ${extra}`);
      }
    }
    return lines.join("\n");
  }
}
