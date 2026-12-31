// Hattele bytecode compiler.
// One pass AST -> flat bytecode chunks (no IR tree retained). Constant folding,
// checked vs wrapping arithmetic selection, tail-call for self-recursion,
// closure captures via values-or-cells, pattern compilation, contract chunks
// for runtime checking in debug builds.

import { fitTarget, lowerMutRefs, narrowInt } from "./lower.ts";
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
  Assert2: 40, TryOp: 41, TailCall: 42, CallValue: 43,
  AddW: 44, SubW: 45, MulW: 46, DivW: 47, ModW: 48, NegW: 49,
  BitAnd: 50, BitOr: 51, BitXor: 52, Shl: 53, Shr: 54,
  Cast: 55, CheckFit: 90, MethodCall: 56, LoadElem: 57, BuildVariantFields: 58,
  LoadUpCell: 59, StoreUpCell: 60, Dup2: 61, MakeRepeat: 62, MakeCell: 63, DivF: 64, ModF: 65, Await: 66, MakeFuture: 67,
  Fit: 68,
} as const;
export const OP_NAMES: Record<number, string> = Object.fromEntries(Object.entries(OP).map(([k, v]) => [v, k]));

export const NATIVES = [
  "println_fmt", "print_fmt", "format_fmt", "len", "str", "int", "float", "abs",
  "min", "max", "sqrt", "pow", "input", "args", "exit", "panic", "eprintln_fmt", "map_new",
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
  "prop_int", "prop_str", "prop_bool", "prop_vec_i64", "check_property", "check_model", "task_scope",
] as const;
export const nativeIdx = (name: string) => (NATIVES as readonly string[]).indexOf(name);

export interface CompiledFn {
  name: string; idx: number; params: string[]; locals: number;
  code: number[]; consts: any[]; lines: number[]; upCount: number;
  node?: any; owner?: string; selfKind?: string | null; isMain?: boolean;
  contractRequires?: number; contractEnsures?: number[]; // chunk indices into functions[]
}
export interface Bundle {
  functions: CompiledFn[]; main: number;
  structs: { name: string; fields: string[]; tuple: boolean }[];
  variants: { name: string; fields: string[] | null }[];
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
  loopStack: { breaks: number[]; continues: number[]; kind: string; value: boolean; continueTarget?: number }[] = [];
  fnNode: any = null;
  tempCounter = 0;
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
  byName = new Map<string, number>();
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
  private _variants: Bundle["variants"] = [];
  bundleVariants(): Bundle["variants"] { return this._variants; }

  error(msg: string, sp: any) {
    this.errors.push({ msg, line: sp?.line ?? 1, col: sp?.col ?? 1, pos: sp?.s ?? 0 });
  }

  collectFnNodes(): { node: any; owner: string }[] {
    const out: { node: any; owner: string }[] = [];
    const visitItems = (items: any[]) => {
      for (const item of items) {
        if (item.k === "fn") out.push({ node: item, owner: "" });
        else if (item.k === "impl") {
          const owner = item._ownerBase ?? null;
          for (const sub of item.items) if (sub.k === "fn") out.push({ node: sub, owner: owner ?? "" });
        } else if (item.k === "mod" && item.inline) visitItems(item.inline);
      }
    };
    visitItems(this.program.items);
    return out;
  }

  compile(): Bundle {
    lowerMutRefs(this.program, this.checker);
    // variants registry for struct-variant field names
    for (const [ename, vars] of this.checker.enums) {
      for (const [vname, def] of vars) {
        this._variants.push({ name: vname, fields: def.structFields ? [...def.structFields.keys()] : null });
        void ename;
      }
    }
    // annotate impl owners
    const annotate = (items: any[]) => {
      for (const item of items) {
        if (item.k === "impl") {
          const { baseType, typeStr } = requireCheckerUtils();
          item._ownerBase = baseType(typeStr(item.forType));
          for (const sub of item.items) sub._owner = item._ownerBase;
        } else if (item.k === "mod" && item.inline) annotate(item.inline);
      }
    };
    annotate(this.program.items);

    const fnNodes = this.collectFnNodes();
    let mainIdx = -1;
    for (const { node, owner } of fnNodes) {
      if (!node.body) continue;
      const idx = this.functions.length;
      const fn: CompiledFn = {
        name: owner ? `${owner}::${node.name}` : ((node as any)._ns ? `${(node as any)._ns}::${node.name}` : node.name),
        idx, params: (node.params ?? []).map((p: any) => p.name),
        locals: 0, code: [], consts: [], lines: [], upCount: 0,
        node, owner, selfKind: node.params?.find((p: any) => p.selfKind)?.selfKind ?? null,
        isMain: node.name === "main" && !owner,
      };
      this.functions.push(fn);
      this.byNode.set(node, idx);
      this.byName.set(fn.name, idx);
      if (node.name === "main" && !owner) mainIdx = idx;
    }
    // trait default bodies: register as Trait::name (impls without method fall back at runtime by name)
    for (const item of this.program.items) {
      if (item.k === "trait") {
        for (const sub of item.items) {
          if (sub.k === "fn" && sub.body) {
            const idx = this.functions.length;
            const fn: CompiledFn = {
              name: `${item.name}::${sub.name}`, idx,
              params: (sub.params ?? []).map((p: any) => p.name),
              locals: 0, code: [], consts: [], lines: [], upCount: 0,
              node: sub, owner: item.name,
              selfKind: sub.params?.find((p: any) => p.selfKind)?.selfKind ?? null,
            };
            this.functions.push(fn);
            this.byNode.set(sub, idx);
            this.byName.set(fn.name, idx);
          }
        }
      }
    }

    for (const fn of [...this.functions]) this.compileFn(fn);
    if (mainIdx < 0) {
      this.error("no `main` function found (a program needs `fn main() { ... }`)", { line: 1, col: 1, s: 0 });
      mainIdx = -1;
    }
    return {
      functions: this.functions, main: mainIdx,
      structs: this._structs, variants: this._variants, release: this.release,
    };
  }

  compileFn(fn: CompiledFn) {
    const frame = new Frame(null, this.computeCellVars(fn.node));
    frame.fnNode = fn.node;
    this.frameStack = [frame];
    const prevCur = this.cur;
    this.cur = fn;
    for (const p of fn.node.params ?? []) {
      if (p.selfKind) frame.declare("self");
      else if (p.name !== "_") frame.declare(p.name);
      else frame.allocTemp();
    }
    // wrap mutable-captured parameters in cells up front
    for (const p of fn.node.params ?? []) {
      const nm = p.selfKind ? "self" : p.name;
      if (nm && nm !== "_" && frame.cellVars.has(nm)) {
        const slot = frame.lookupLocal(nm)!;
        this.emitU16(OP.Load, fn.node.sp, slot);
        this.emit(OP.MakeCell, fn.node.sp);
        this.emitU16(OP.Store, fn.node.sp, slot);
      }
    }
    this.compileBlock(fn.node.body, true);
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
      if ((node.contracts.requires ?? []).length) {
        fn.contractRequires = mkChunk(node.contracts.requires[0], `${fn.name}$requires`, false);
      }
      if ((node.contracts.ensures ?? []).length) {
        fn.contractEnsures = node.contracts.ensures.map((e: any, i: number) => mkChunk(e, `${fn.name}$ensures${i}`, true));
      }
      void mkChunk;
    }
  }

  computeCellVars(node: any): Set<string> {
    // fast path: no closures anywhere in this fn -> nothing to cell-wrap
    {
      let hasClosure = false;
      const stack: any[] = [node.body];
      while (stack.length && !hasClosure) {
        const x = stack.pop();
        if (Array.isArray(x)) { for (const y of x) stack.push(y); continue; }
        if (!x || typeof x !== "object") continue;
        if (x.k === "closure") { hasClosure = true; break; }
        for (const k of Object.keys(x)) {
          if (k === "_sig" || k === "sp") continue;
          const v = x[k];
          if (v && typeof v === "object") stack.push(v);
        }
      }
      if (!hasClosure) return new Set();
    }
    const mutNames = new Set<string>();
    const assigned = new Set<string>();
    const closureRefs = new Set<string>();
    const walk = (x: any, inClosure: boolean, bound: Set<string>) => {
      if (!x || typeof x !== "object") return;
      if (Array.isArray(x)) { x.forEach((y) => walk(y, inClosure, bound)); return; }
      if (x.k === "let" && x.pat) {
        collectPatternNames(x.pat, bound, (n, mut) => { if (mut) mutNames.add(n); });
      }
      if (x.k === "assign" && x.target?.k === "name") assigned.add(x.target.name);
      if (x.k === "closure") {
        for (const p of x.params ?? []) if (p.name) bound.add(p.name);
        x.body && walk(x.body, true, new Set(bound));
        return;
      }
      if (x.k === "name" && inClosure) closureRefs.add(x.name);
      if (x.k === "assign" && x.target?.k === "name" && inClosure) closureRefs.add(x.target.name);
      for (const [k, v] of Object.entries(x)) {
        if (k === "sp" || k === "_ty" || k === "_sig") continue;
        if (Array.isArray(v)) v.forEach((y) => walk(y, inClosure, bound));
        else if (v && typeof v === "object") walk(v, inClosure, bound);
      }
    };
    const bound = new Set<string>();
    for (const p of node.params ?? []) { if (p.mut && p.name) mutNames.add(p.name); if (p.name) bound.add(p.name); }
    walk(node.body, false, bound);
    const cells = new Set<string>();
    for (const n of closureRefs) if (mutNames.has(n) || assigned.has(n) || bound.has(n) && (node.params ?? []).some((p: any) => p.name === n && p.mut)) cells.add(n);
    // params captured and assigned inside closures also need cells
    for (const n of closureRefs) if (assigned.has(n)) cells.add(n);
    return cells;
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
    const key = typeof v + ":" + (typeof v === "string" ? v : String(v));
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

  constEvalLocal(e: any): number | null {
    return this.checker?.constEval ? this.checker.constEval(e) : null;
  }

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

  loadName(name: string, sp: any) {
    const r = this.resolveInFrame(this.frame, name);
    if (!r) return false;
    if (r.type === "local") this.emitU16(r.cell ? OP.LoadCell : OP.Load, sp, r.slot!);
    else this.emitU16(r.cell ? OP.LoadUpCell : OP.LoadUp, sp, r.idx!);
    return true;
  }
  storeName(name: string, sp: any) {
    const r = this.resolveInFrame(this.frame, name);
    if (!r) return false;
    if (r.type === "local") this.emitU16(r.cell ? OP.StoreCell : OP.Store, sp, r.slot!);
    else this.emitU16(r.cell ? OP.StoreUpCell : OP.StoreUp, sp, r.idx!);
    return true;
  }

  // ---- blocks & statements ----
  compileBlock(block: any, tailValue: boolean) {
    const frame = this.frame;
    frame.scopes.push(new Map());
    for (const st of block.stmts ?? []) this.compileStmt(st);
    if (block.tail) this.compileExpr(block.tail, tailValue);
    else this.emitConst(null, block.sp);
    frame.scopes.pop();
  }

  compileBlockDiscard(block: any) {
    const frame = this.frame;
    frame.scopes.push(new Map());
    for (const st of block.stmts ?? []) this.compileStmt(st);
    if (block.tail) { this.compileExpr(block.tail, false); this.emit(OP.Pop, block.tail.sp); }
    frame.scopes.pop();
  }

  compileStmt(st: any) {
    if (!st) return;
    switch (st.k) {
      case "let": {
        const frame = this.frame;
        let tempSlot: number;
        if (st.init) this.compileExpr(st.init, false);
        else this.emitConst(null, st.sp);
        tempSlot = frame.allocTemp();
        this.emitU16(OP.Store, st.sp, tempSlot);
        this.bindPatternFromSlot(st.pat, tempSlot, st.sp);
        break;
      }
      case "exprstmt": this.compileExpr(st.expr, false); this.emit(OP.Pop, st.expr.sp); break;
      case "return": {
        // tail call opportunity
        if (st.value && st.value.k === "call" && this.isSelfCall(st.value)) {
          this.compileSelfArgs(st.value);
          this.emitU16(OP.TailCall, st.sp, this.cur!.idx);
          this.cur!.code.push(st.value.args.length & 0xff); this.cur!.lines.push(st.sp.line);
          this.emit(OP.Pop, st.sp); // unreachable guard (TailCall never returns normally)
        } else {
          if (st.value) this.compileExpr(st.value, false);
          else this.emitConst(null, st.sp);
          this.emit(OP.Return, st.sp);
        }
        break;
      }
      case "break": {
        const ctx = this.frame.loopStack[this.frame.loopStack.length - 1];
        if (!ctx) { this.error("`break` outside a loop", st.sp); break; }
        if (ctx.value) {
          if (st.value) this.compileExpr(st.value, false); else this.emitConst(null, st.sp);
        } else if (st.value) { this.compileExpr(st.value, false); this.emit(OP.Pop, st.sp); }
        ctx.breaks.push(this.emitJump(OP.Jump, st.sp));
        break;
      }
      case "continue": {
        const ctx = this.frame.loopStack[this.frame.loopStack.length - 1];
        if (!ctx) { this.error("`continue` outside a loop", st.sp); break; }
        if (ctx.continueTarget !== undefined) this.emitU32(OP.Jump, st.sp, ctx.continueTarget);
        else ctx.continues.push(this.emitJump(OP.Jump, st.sp));
        break;
      }
      default:
        // bare expression in stmts (tail got popped by parser into .tail, but stray nodes)
        this.compileExpr(st, false);
        this.emit(OP.Pop, st.sp);
        break;
    }
  }

  isSelfCall(callNode: any): boolean {
    if (!callNode.f || callNode.f.k !== "name") return false;
    const curNode = this.cur?.node;
    return !!curNode && callNode.f.name === curNode.name && this.byNode.get(curNode) === this.cur!.idx;
  }
  compileSelfArgs(callNode: any) {
    // emits args then TailCall with argc — but TailCall encoding needs argc byte;
    // we emit args here and the caller emits TailCall opcode; argc recovered by VM
    // from fn params count for self calls (same fn). Simpler: emit args only.
    for (const a of callNode.args ?? []) this.compileExpr(a, false);
  }

  bindPatternFromSlot(pat: any, slot: number, sp: any) {
    const frame = this.frame;
    switch (pat.k) {
      case "pname": {
        const s = frame.declare(pat.name);
        this.emitU16(OP.Load, sp, slot);
        if (frame.cellVars.has(pat.name)) {
          this.emit(OP.MakeCell, sp);
          this.emitU16(OP.Store, sp, s);
        } else {
          this.emitU16(OP.Store, sp, s);
        }
        break;
      }
      case "pname_or_variant": {
        const sl = frame.declare(pat.name);
        this.emitU16(OP.Load, sp, slot);
        this.emitU16(OP.Store, sp, sl);
        break;
      }
      case "ptuple": {
        pat.elems.forEach((el: any, i: number) => {
          this.emitU16(OP.Load, sp, slot);
          this.emitU16(OP.LoadElem, sp, i);
          const t = frame.allocTemp();
          this.emitU16(OP.Store, sp, t);
          this.bindPatternFromSlot(el, t, sp);
        });
        break;
      }
      case "pstruct": {
        for (const f of pat.fields) {
          this.emitU16(OP.Load, sp, slot);
          this.emitU16(OP.LoadField, sp, this.constIdx(f.name));
          const t = frame.allocTemp();
          this.emitU16(OP.Store, sp, t);
          this.bindPatternFromSlot(f.pat, t, sp);
        }
        break;
      }
      case "pvariant": {
        (pat.args ?? []).forEach((a: any, i: number) => {
          this.emitU16(OP.Load, sp, slot);
          this.emitU16(OP.LoadElem, sp, i);
          const t = frame.allocTemp();
          this.emitU16(OP.Store, sp, t);
          this.bindPatternFromSlot(a, t, sp);
        });
        break;
      }
      case "pref": this.bindPatternFromSlot(pat.inner, slot, sp); break;
      default: break;
    }
  }

  // Returns jump instruction positions to patch to failLabel when test fails.
  emitPatternTest(pat: any, slot: number, sp: any): number {
    const frame = this.frame;
    switch (pat.k) {
      case "plit": {
        this.emitU16(OP.Load, sp, slot);
        this.emitConst(pat.v, sp);
        this.emit(OP.Eq, sp);
        return this.emitJump(OP.JumpIfFalse, sp);
      }
      case "prange": {
        this.emitU16(OP.Load, sp, slot);
        this.emitConst(pat.lo, sp);
        this.emit(OP.Ge, sp);
        const j1 = this.emitJump(OP.JumpIfFalse, sp);
        this.emitU16(OP.Load, sp, slot);
        this.emitConst(pat.hi, sp);
        this.emit(pat.incl ? OP.Le : OP.Lt, sp);
        const j2 = this.emitJump(OP.JumpIfFalse, sp);
        return this.emitTestTrampoline([j1, j2], sp);
      }
      case "pvariant": {
        const vname = pat.path[pat.path.length - 1];
        this.emitU16(OP.Load, sp, slot);
        this.emitU16(OP.IsVariant, sp, this.constIdx(vname));
        return this.emitJump(OP.JumpIfFalse, sp);
      }
      case "pstruct": {
        // struct variants carry a tag; plain structs always match
        const vname = pat.path[pat.path.length - 1];
        const isVariant = this.bundleVariants().some((v) => v.name === vname);
        if (isVariant) {
          this.emitU16(OP.Load, sp, slot);
          this.emitU16(OP.IsVariant, sp, this.constIdx(vname));
          return this.emitJump(OP.JumpIfFalse, sp);
        }
        return -1;
      }
      case "pname_or_variant": {
        const found = this.checker.findVariant ? this.checker.findVariant(pat.name) : null;
        if (found && /^[A-Z]/.test(pat.name) && (found.def.fields?.length ?? 0) === 0) {
          this.emitU16(OP.Load, sp, slot);
          this.emitU16(OP.IsVariant, sp, this.constIdx(pat.name));
          return this.emitJump(OP.JumpIfFalse, sp);
        }
        // also capitalized unit variants of known enums
        if (/^[A-Z]/.test(pat.name) && this.bundleVariants().some((v) => v.name === pat.name && v.fields === null)) {
          this.emitU16(OP.Load, sp, slot);
          this.emitU16(OP.IsVariant, sp, this.constIdx(pat.name));
          return this.emitJump(OP.JumpIfFalse, sp);
        }
        return -1;
      }
      case "ptuple": {
        const jumps: number[] = [];
        pat.elems.forEach((el: any, i: number) => {
          this.emitU16(OP.Load, sp, slot);
          this.emitU16(OP.LoadElem, sp, i);
          const t = frame.allocTemp();
          this.emitU16(OP.Store, sp, t);
          const j = this.emitPatternTest(el, t, sp);
          if (j >= 0) jumps.push(j);
        });
        if (!jumps.length) return -1;
        return this.emitTestTrampoline(jumps, sp);
      }
      case "pref": return this.emitPatternTest(pat.inner, slot, sp);
      default: return -1;
    }
  }

  // Emit a trampoline: all `failJumps` land here, then jump to the caller's
  // fail target; success path (fallthrough from tests) skips over it.
  // Returns the position of the jump-to-fail-target for the caller to patch.
  emitTestTrampoline(failJumps: number[], sp: any): number {
    const jEnd = this.emitJump(OP.Jump, sp);
    for (const j of failJumps) this.patchJump(j);
    const jFail = this.emitJump(OP.Jump, sp);
    this.patchJump(jEnd);
    return jFail;
  }

  patchTestJump(packed: number) {
    if (packed < 0) return;
    this.patchJump(packed);
  }

  // ---- expressions ----
  compileExpr(e: any, tail: boolean) {
    if (!e) { this.emitConst(null, null); return; }
    switch (e.k) {
      case "lit": this.emitConst(e.v, e.sp); break;
      case "name": this.compileName(e); break;
      case "path": this.compilePath(e); break;
      case "unary": {
        if (e.op === "*") { this.compileExpr(e.expr, false); break; }
        this.compileExpr(e.expr, false);
        if (e.op === "~") {
          this.emitConst(-1, e.sp);
          this.emit(OP.BitXor, e.sp);
        } else if (e.op === "-" && narrowInt(e._ty) && e.expr?.k !== "lit") {
          // -(i32::MIN) does not fit: compute as 0 - x with the width check
          const tmp = this.frame.allocTemp();
          this.emitU16(OP.Store, e.sp, tmp);
          this.emitConst(0, e.sp);
          this.emitU16(OP.Load, e.sp, tmp);
          this.emitArith(OP.Sub, e._ty, e.sp);
        } else {
          this.emit(e.op === "!" ? OP.Not : e.op === "-" ? OP.Neg : OP.Not, e.sp);
        }
        break;
      }
      case "ref": this.compileExpr(e.expr, false); break;
      case "cast": {
        this.compileExpr(e.expr, false);
        this.emitU16(e._checked ? OP.CheckFit : OP.Cast, e.sp, this.constIdx(e._checked ? fitTarget(typeNameOf(e.ty)) : typeNameOf(e.ty)));
        break;
      }
      case "binary": this.compileBinary(e); break;
      case "assign": this.compileAssign(e); break;
      case "call": this.compileCall(e, tail); break;
      case "method": this.compileMethod(e, tail); break;
      case "field": {
        this.compileExpr(e.obj, false);
        if (/^\d+$/.test(e.name)) this.emitU16(OP.LoadElem, e.sp, parseInt(e.name, 10));
        else this.emitU16(OP.LoadField, e.sp, this.constIdx(e.name));
        break;
      }
      case "index": {
        this.compileExpr(e.obj, false);
        this.compileExpr(e.idx, false);
        this.emit(OP.Index, e.sp);
        break;
      }
      case "tuple": {
        e.elems.forEach((x: any) => this.compileExpr(x, false));
        this.emitU16(OP.MakeTuple, e.sp, e.elems.length);
        break;
      }
      case "array": {
        e.elems.forEach((x: any) => this.compileExpr(x, false));
        this.emitU16(OP.MakeArray, e.sp, e.elems.length);
        break;
      }
      case "arrayrepeat": {
        this.compileExpr(e.elem, false);
        this.compileExpr(e.count, false);
        this.emit(OP.MakeRepeat, e.sp);
        break;
      }
      case "range": {
        if (e.lo) this.compileExpr(e.lo, false); else this.emitConst(0, e.sp);
        if (e.hi) this.compileExpr(e.hi, false); else this.emitConst(-1, e.sp);
        this.emit(OP.Range, e.sp);
        this.cur!.code.push(e.incl ? 1 : 0); this.cur!.lines.push(e.sp.line);
        break;
      }
      case "structlit": this.compileStructLit(e); break;
      case "block": this.compileBlock(e, tail); break;
      case "if": this.compileIf(e, tail); break;
      case "match": this.compileMatch(e, tail); break;
      case "while": case "loop": this.compileWhileLoop(e); break;
      case "for": this.compileFor(e); break;
      case "closure": this.compileClosure(e); break;
      case "macro": this.compileMacro(e); break;
      case "prove": {
        if (this.release) { this.emitConst(null, e.sp); break; }
        this.compileExpr(e.expr, false);
        this.emitConst("prove! condition failed", e.sp);
        this.emitU16(OP.Assert2, e.sp, this.constIdx("prove! condition failed"));
        this.emitConst(null, e.sp);
        break;
      }
      case "try": this.compileExpr(e.expr, false); this.emit(OP.TryOp, e.sp); break;
      case "await": this.compileExpr(e.expr, false); this.emit(OP.Await, e.sp); break;
      case "asyncblock": this.compileBlock(e.body, false); this.emit(OP.MakeFuture, e.sp); break;
      case "return": {
        if (e.value && e.value.k === "call" && this.isSelfCall(e.value)) {
          this.compileSelfArgs(e.value);
          this.emitU16(OP.TailCall, e.sp, this.cur!.idx);
          this.cur!.code.push(e.value.args.length & 0xff); this.cur!.lines.push(e.sp.line);
          this.emit(OP.Pop, e.sp);
        } else {
          if (e.value) this.compileExpr(e.value, false); else this.emitConst(null, e.sp);
          this.emit(OP.Return, e.sp);
        }
        break;
      }
      case "break": {
        const ctx = this.frame.loopStack[this.frame.loopStack.length - 1];
        if (!ctx) { this.error("`break` outside a loop", e.sp); this.emitConst(null, e.sp); break; }
        if (ctx.value) { if (e.value) this.compileExpr(e.value, false); else this.emitConst(null, e.sp); }
        else if (e.value) { this.compileExpr(e.value, false); this.emit(OP.Pop, e.sp); }
        ctx.breaks.push(this.emitJump(OP.Jump, e.sp));
        break;
      }
      case "continue": {
        const ctx = this.frame.loopStack[this.frame.loopStack.length - 1];
        if (!ctx) { this.error("`continue` outside a loop", e.sp); break; }
        if (ctx.continueTarget !== undefined) this.emitU32(OP.Jump, e.sp, ctx.continueTarget);
        else ctx.continues.push(this.emitJump(OP.Jump, e.sp));
        break;
      }
      default:
        this.error(`cannot compile expression kind \`${e.k}\``, e.sp);
        this.emitConst(null, e.sp);
        break;
    }
  }

  compileConstValue(joined: string, sp: any) {
    const c = this.checker.consts.get(joined);
    if (!c) return false;
    const v = c.value;
    if (v?.k === "lit") { this.emitConst(v.v, sp); return true; }
    const cv = this.checker.constEval(v);
    if (cv !== null) { this.emitConst(cv, sp); return true; }
    this.compileExpr(v, false);
    return true;
  }

  compileName(e: any) {
    if (this.loadName(e.name, e.sp)) return;
    // constants
    if (this.checker.consts.has(e.name)) {
      this.compileConstValue(e.name, e.sp);
      return;
    }
    // unit enum variants (None, UnitVariant)
    const found = this.checker.findVariant?.(e.name);
    if (found && (found.def.fields?.length ?? 0) === 0 && /^[A-Z]/.test(e.name)) {
      this.emitU16(OP.BuildVariant, e.sp, this.constIdx(e.name));
      this.emitArgc0();
      return;
    }
    if (this.bundleVariants().some((v) => v.name === e.name && v.fields === null)) {
      this.emitU16(OP.BuildVariant, e.sp, this.constIdx(e.name));
      this.emitArgc0();
      return;
    }
    // unit structs
    const sidx = this.structIdx.get(e.name);
    if (sidx !== undefined) {
      const sdef = this.checker.structs.get(e.name);
      if (sdef && !sdef.tupleFields && sdef.fields.size === 0) {
        this.emitU16(OP.MakeStruct, e.sp, sidx);
        this.cur!.code.push(0, 0); this.cur!.lines.push(e.sp.line, e.sp.line);
        return;
      }
    }
    // function as value
    const fidx = this.byName.get(e.name);
    if (fidx !== undefined) {
      this.emitU16(OP.Closure, e.sp, fidx);
      this.cur!.code.push(0); this.cur!.lines.push(e.sp.line);
      return;
    }
    // builtin as value: unsupported, unit
    if (["len", "str", "int"].includes(e.name)) {
      this.error(`function \`${e.name}\` used as a value is not supported`, e.sp);
    } else {
      this.error(`cannot find value \`${e.name}\``, e.sp);
    }
    this.emitConst(null, e.sp);
  }

  emitArgc0() {
    // BuildVariant operand layout: u16 nameIdx, u8 argc
    this.cur!.code.push(0);
    this.cur!.lines.push(this.cur!.lines[this.cur!.lines.length - 1] ?? 1);
  }

  compilePath(e: any) {
    const joined = e.parts.join("::");
    if (this.checker.consts.has(joined)) {
      this.compileConstValue(joined, e.sp);
      return;
    }
    const last = e.parts[e.parts.length - 1];
    const found = this.checker.findVariant?.(last);
    if (found && (found.def.fields?.length ?? 0) === 0) {
      this.emitU16(OP.BuildVariant, e.sp, this.constIdx(last));
      this.emitArgc0();
      return;
    }
    if (this.bundleVariants().some((v) => v.name === last && v.fields === null)) {
      this.emitU16(OP.BuildVariant, e.sp, this.constIdx(last));
      this.emitArgc0();
      return;
    }
    // Type::CONST handled above; Self::method as value -> closure
    const fidx = this.byName.get(joined);
    if (fidx !== undefined) {
      this.emitU16(OP.Closure, e.sp, fidx);
      this.cur!.code.push(0); this.cur!.lines.push(e.sp.line);
      return;
    }
    this.error(`cannot find \`${joined}\``, e.sp);
    this.emitConst(null, e.sp);
  }

  compileBinary(e: any) {
    if (e.op === "&&") {
      this.compileExpr(e.l, false);
      this.emit(OP.Dup, e.sp);
      const end = this.emitJump(OP.JumpIfFalse, e.sp);
      this.emit(OP.Pop, e.sp);
      this.compileExpr(e.r, false);
      this.patchJump(end);
      return;
    }
    if (e.op === "||") {
      this.compileExpr(e.l, false);
      this.emit(OP.Dup, e.sp);
      const end = this.emitJump(OP.JumpIfTrue, e.sp);
      this.emit(OP.Pop, e.sp);
      this.compileExpr(e.r, false);
      this.patchJump(end);
      return;
    }
    this.compileExpr(e.l, false);
    this.compileExpr(e.r, false);
    const tyStr: string = e._ty ?? "unknown";
    const isFloatTy = tyStr.startsWith("f") || tyStr === "float";
    const opMap: Record<string, number> = {
      "+": OP.Add, "-": OP.Sub, "*": OP.Mul, "/": isFloatTy ? OP.DivF : OP.Div, "%": isFloatTy ? OP.ModF : OP.Mod,
      "==": OP.Eq, "!=": OP.Ne, "<": OP.Lt, "<=": OP.Le, ">": OP.Gt, ">=": OP.Ge,
      "&": OP.BitAnd, "|": OP.BitOr, "^": OP.BitXor, "<<": OP.Shl, ">>": OP.Shr,
    };
    this.emitArith(opMap[e.op] ?? OP.Add, e._ty, e.sp, !!e._wrap);
  }

  /** Arithmetic on i8..u32 checks (debug) or wraps to (release) the declared width. */
  emitArith(op: number, ty: unknown, sp: any, wrap = false) {
    const narrow = op === OP.Add || op === OP.Sub || op === OP.Mul || op === OP.Div || op === OP.Shl ? narrowInt(ty) : null;
    if (!narrow) { this.emit(op, sp); return; }
    this.emitU16(OP.Fit, sp, this.constIdx(narrow));
    this.cur!.code.push(wrap ? op | 0x80 : op); this.cur!.lines.push(sp?.line ?? 1);
  }

  compileAssign(e: any) {
    const t = e.target;
    const plain = e.op === "=";
    const arithOp = e.op === "+=" ? OP.Add : e.op === "-=" ? OP.Sub : e.op === "*=" ? OP.Mul : e.op === "/=" ? OP.Div : e.op === "%=" ? OP.Mod : e.op === "<<=" ? OP.Shl : e.op === ">>=" ? OP.Shr : OP.Add;
    if (t.k === "name" || (t.k === "unary" && t.op === "*")) {
      const name = t.k === "name" ? t.name : t.expr?.name;
      if (!name) { this.error("invalid assignment target", t.sp); this.compileExpr(e.value, false); this.emit(OP.Pop, e.sp); this.emitConst(null, e.sp); return; }
      if (plain) {
        this.compileExpr(e.value, false);
      } else {
        this.loadName(name, t.sp);
        this.compileExpr(e.value, false);
        this.emitArith(arithOp, t._ty, e.sp);
      }
      this.storeName(name, t.sp);
      this.emitConst(null, e.sp);
      return;
    }
    if (t.k === "field") {
      if (plain) {
        this.compileExpr(t.obj, false);
        this.compileExpr(e.value, false);
      } else {
        this.compileExpr(t.obj, false);
        this.emit(OP.Dup, t.sp);
        this.emitU16(OP.LoadField, t.sp, this.constIdx(t.name));
        this.compileExpr(e.value, false);
        this.emitArith(arithOp, t._ty, e.sp);
      }
      this.emitU16(OP.StoreField, t.sp, this.constIdx(t.name));
      this.emitConst(null, e.sp);
      return;
    }
    if (t.k === "index") {
      if (plain) {
        this.compileExpr(t.obj, false);
        this.compileExpr(t.idx, false);
        this.compileExpr(e.value, false);
      } else {
        this.compileExpr(t.obj, false);
        this.compileExpr(t.idx, false);
        this.emit(OP.Dup2, t.sp);
        this.emit(OP.Index, t.sp);
        this.compileExpr(e.value, false);
        this.emitArith(arithOp, t._ty, e.sp);
      }
      this.emit(OP.StoreIndex, t.sp);
      this.emitConst(null, e.sp);
      return;
    }
    if (t.k === "tuple" || t.k === "ptuple" || t.k === "pstruct" || t.k === "pvariant") {
      // destructuring assignment (rare): compile as temp + bind
      this.compileExpr(e.value, false);
      const tmp = this.frame.allocTemp();
      this.emitU16(OP.Store, e.sp, tmp);
      this.bindPatternFromSlot(t, tmp, e.sp);
      this.emitConst(null, e.sp);
      return;
    }
    this.error("invalid assignment target", t.sp);
    this.compileExpr(e.value, false);
    this.emit(OP.Pop, e.sp);
    this.emitConst(null, e.sp);
  }

  resolveCalleeFn(e: any): number | null {
    if (e._sig?.node && this.byNode.has(e._sig.node)) return this.byNode.get(e._sig.node)!;
    const f = e.f;
    if (f.k === "name") {
      const by = this.byName.get(f.name);
      if (by !== undefined) return by;
    }
    if (f.k === "path") {
      const by = this.byName.get(f.parts.join("::"));
      if (by !== undefined) return by;
      const byLast = this.byName.get(f.parts[f.parts.length - 1]);
      if (byLast !== undefined) return byLast;
    }
    return null;
  }

  compileCall(e: any, tail: boolean) {
    const f = e.f;
    // variant constructors
    if (f.k === "path" || f.k === "name") {
      const parts = f.k === "path" ? f.parts : [f.name];
      const last = parts[parts.length - 1];
      const prefix = parts.length > 1 ? parts[parts.length - 2] : null;
      // tuple struct?
      const sdef = this.checker.structs.get(last);
      if (sdef?.tupleFields) {
        e.args.forEach((a: any) => this.compileExpr(a, false));
        const sidx = this.structIdx.get(last)!;
        this.emitU16(OP.MakeStruct, e.sp, sidx);
        this.cur!.code.push(e.args.length & 0xff, (e.args.length >> 8) & 0xff);
        this.cur!.lines.push(e.sp.line, e.sp.line);
        return;
      }
      const isBuiltinVariant = ["Some", "Ok", "Err", "None"].includes(last);
      const enumDef = prefix && this.checker.enums.has(prefix) ? this.checker.enums.get(prefix).get(last) : this.checker.findVariant?.(last);
      if (isBuiltinVariant || (enumDef && prefix && this.checker.enums.has(prefix))) {
        const fields = enumDef?.def?.fields ?? enumDef?.fields ?? null;
        e.args.forEach((a: any) => this.compileExpr(a, false));
        this.emitU16(OP.BuildVariant, e.sp, this.constIdx(last));
        this.cur!.code.push(e.args.length & 0xff); this.cur!.lines.push(e.sp.line);
        void fields;
        return;
      }
      if (this.bundleVariants().some((v) => v.name === last)) {
        e.args.forEach((a: any) => this.compileExpr(a, false));
        this.emitU16(OP.BuildVariant, e.sp, this.constIdx(last));
        this.cur!.code.push(e.args.length & 0xff); this.cur!.lines.push(e.sp.line);
        return;
      }
    }
    // Vec::new() (zero-capacity vec) / String::new() (empty string)
    if (f.k === "path" && f.parts.length === 2 && f.parts[0] === "Vec" && f.parts[1] === "new") {
      this.emitU16(OP.MakeArray, e.sp, 0);
      return;
    }
    if (f.k === "path" && f.parts.length === 2 && f.parts[0] === "String" && f.parts[1] === "new") {
      this.emitConst("", e.sp);
      return;
    }
    // HashSet::new()
    if (f.k === "path" && f.parts.length === 2 && f.parts[0] === "HashSet" && f.parts[1] === "new") {
      this.emitU16(OP.CallNative, e.sp, nativeIdx("set_new"));
      this.cur!.code.push(0); this.cur!.lines.push(e.sp.line);
      return;
    }
    // Map::new()
    if (f.k === "path" && f.parts.length === 2 && f.parts[0] === "Map" && f.parts[1] === "new") {
      this.emitU16(OP.CallNative, e.sp, nativeIdx("map_new"));
      this.cur!.code.push(0); this.cur!.lines.push(e.sp.line);
      return;
    }
    // Vec::with_capacity(n) / Map::with_capacity(n) / String::with_capacity(n)
    if (f.k === "path" && f.parts.length === 2 && ["Vec", "Map", "String"].includes(f.parts[0]) && f.parts[1] === "with_capacity") {
      const owner = f.parts[0];
      e.args.forEach((a: any) => this.compileExpr(a, false));
      const nat = owner === "Vec" ? "vec_with_capacity" : owner === "Map" ? "map_with_capacity" : null;
      if (nat) {
        this.emitU16(OP.CallNative, e.sp, nativeIdx(nat));
        this.cur!.code.push(e.args.length & 0xff); this.cur!.lines.push(e.sp.line);
      } else {
        // String::with_capacity is an advisory hint on VM/JS (real prealloc in AOT): evaluate args, drop them, push ""
        for (let i = 0; i < e.args.length; i++) this.emit(OP.Pop, e.sp);
        this.emitConst("", e.sp);
      }
      return;
    }
    // builtin by name
    if (f.k === "name") {
      const ni = nativeIdx(f.name);
      if (ni >= 0 && !this.byName.has(f.name)) {
        e.args.forEach((a: any) => this.compileExpr(a, false));
        this.emitU16(OP.CallNative, e.sp, ni);
        this.cur!.code.push(e.args.length & 0xff); this.cur!.lines.push(e.sp.line);
        return;
      }
    }
    const fnIdx = this.resolveCalleeFn(e);
    if (fnIdx !== null) {
      if (tail && fnIdx === this.cur!.idx) {
        e.args.forEach((a: any) => this.compileExpr(a, false));
        this.emitU16(OP.TailCall, e.sp, fnIdx);
        this.cur!.code.push(e.args.length & 0xff); this.cur!.lines.push(e.sp.line);
        this.emitConst(null, e.sp); // unreachable
        return;
      }
      e.args.forEach((a: any) => this.compileExpr(a, false));
      this.emitU16(OP.Call, e.sp, fnIdx);
      this.cur!.code.push(e.args.length & 0xff); this.cur!.lines.push(e.sp.line);
      if (this.functions[fnIdx]?.node?.async || e._sig?.node?.async) this.emit(OP.MakeFuture, e.sp);
      return;
    }
    // indirect call (closure value)
    this.compileExpr(f, false);
    e.args.forEach((a: any) => this.compileExpr(a, false));
    this.emitU16(OP.CallValue, e.sp, e.args.length);
    return;
  }

  compileMethod(e: any, tail: boolean) {
    let fnIdx: number | null = null;
    if (e._sig?.node && this.byNode.has(e._sig.node)) fnIdx = this.byNode.get(e._sig.node)!;
    if (fnIdx === null && e._owner) {
      const by = this.byName.get(`${e._owner}::${e.name}`);
      if (by !== undefined) fnIdx = by;
    }
    if (fnIdx === null) {
      // try resolving via checker methods table by node signature params owner unknown here
      const sig = e._sig;
      if (sig?.node && this.byNode.has(sig.node)) fnIdx = this.byNode.get(sig.node)!;
    }
    if (fnIdx !== null) {
      this.compileExpr(e.obj, false);
      e.args.forEach((a: any) => this.compileExpr(a, false));
      if (tail && fnIdx === this.cur!.idx) {
        this.emitU16(OP.TailCall, e.sp, fnIdx);
        this.cur!.code.push((e.args.length + 1) & 0xff); this.cur!.lines.push(e.sp.line);
        this.emitConst(null, e.sp);
        return;
      }
      this.emitU16(OP.Call, e.sp, fnIdx);
      this.cur!.code.push((e.args.length + 1) & 0xff); this.cur!.lines.push(e.sp.line);
      if (this.functions[fnIdx]?.node?.async || e._sig?.node?.async) this.emit(OP.MakeFuture, e.sp);
      return;
    }
    // dynamic method dispatch
    this.compileExpr(e.obj, false);
    e.args.forEach((a: any) => this.compileExpr(a, false));
    this.emitU16(OP.MethodCall, e.sp, this.constIdx(e.name));
    this.cur!.code.push(e.args.length & 0xff); this.cur!.lines.push(e.sp.line);
  }

  compileStructLit(e: any) {
    const name = e.path[e.path.length - 1];
    // variant struct literal Shape::Rect { w: .., h: .. } (checked first)
    const prefix = e.path.length > 1 ? e.path[e.path.length - 2] : null;
    if (prefix && this.checker.enums.has(prefix) && this.checker.enums.get(prefix).has(name)) {
      const def = this.checker.enums.get(prefix).get(name);
      const fieldNames: string[] = def.structFields ? [...def.structFields.keys()] : [];
      const byName = new Map(e.fields.map((f: any) => [f.name, f.value]));
      for (const fn_ of fieldNames) {
        const v = byName.get(fn_);
        if (v) this.compileExpr(v, false); else this.emitConst(null, e.sp);
      }
      this.emitU16(OP.BuildVariantFields, e.sp, this.constIdx(name));
      this.cur!.code.push(fieldNames.length & 0xff); this.cur!.lines.push(e.sp.line);
      return;
    }
    const sdef = this.checker.structs.get(name);
    const sidx = this.structIdx.get(name);
    if (sidx === undefined || !sdef) {
      this.error(`unknown struct \`${name}\``, e.sp);
      e.fields.forEach((f: any) => this.compileExpr(f.value, false));
      this.emitU16(OP.MakeTuple, e.sp, e.fields.length);
      return;
    }
    const fieldOrder: string[] = sdef.tupleFields ? sdef.tupleFields.map((_: any, i: number) => String(i)) : [...sdef.fields.keys()];
    const byName = new Map(e.fields.map((f: any) => [f.name, f.value]));
    for (const fname of fieldOrder) {
      const v = byName.get(fname);
      if (v) this.compileExpr(v, false);
      else this.emitConst(null, e.sp);
    }
    this.emitU16(OP.MakeStruct, e.sp, sidx);
    this.cur!.code.push(fieldOrder.length & 0xff, (fieldOrder.length >> 8) & 0xff);
    this.cur!.lines.push(e.sp.line, e.sp.line);
  }

  compileIf(e: any, tail: boolean) {
    this.compileExpr(e.cond, false);
    const elseJump = this.emitJump(OP.JumpIfFalse, e.sp);
    this.compileBlock(e.then, tail);
    if (e.els) {
      const endJump = this.emitJump(OP.Jump, e.sp);
      this.patchJump(elseJump);
      if (e.els.k === "if") this.compileExpr(e.els, tail);
      else this.compileBlock(e.els, tail);
      this.patchJump(endJump);
    } else {
      const endJump = this.emitJump(OP.Jump, e.sp);
      this.patchJump(elseJump);
      this.emitConst(null, e.sp);
      this.patchJump(endJump);
    }
  }

  compileWhileLoop(e: any) {
    const frame = this.frame;
    if (e.k === "loop") {
      const start = this.here();
      const ctx = { breaks: [] as number[], continues: [] as number[], kind: "loop", value: true, continueTarget: start };
      frame.loopStack.push(ctx);
      this.compileBlockDiscard(e.body);
      this.emitU32(OP.Jump, e.sp, start);
      this.emitConst(null, e.sp); // normal fallthrough never happens; keeps stack sane for patching
      const endPos = this.here();
      for (const b of ctx.breaks) this.patchJumpAt(b, endPos);
      frame.loopStack.pop();
      return;
    }
    // while
    const start = this.here();
    const ctx = { breaks: [] as number[], continues: [] as number[], kind: "while", value: false, continueTarget: start };
    frame.loopStack.push(ctx);
    this.compileExpr(e.cond, false);
    const exitJump = this.emitJump(OP.JumpIfFalse, e.sp);
    this.compileBlockDiscard(e.body);
    this.emitU32(OP.Jump, e.sp, start);
    // cond-false path pushes unit then lands at end
    this.patchJump(exitJump);
    this.emitConst(null, e.sp);
    const endPos = this.here();
    for (const b of ctx.breaks) this.patchJumpAt(b, endPos);
    frame.loopStack.pop();
  }

  patchJumpAt(atByte: number, target: number) {
    const fn = this.cur!;
    fn.code[atByte + 1] = target & 0xff;
    fn.code[atByte + 2] = (target >> 8) & 0xff;
    fn.code[atByte + 3] = (target >> 16) & 0xff;
    fn.code[atByte + 4] = (target >>> 24) & 0xff;
  }

  compileFor(e: any) {
    const frame = this.frame;
    if (e.iter.k === "range") {
      // counter loop without materializing the range
      if (e.iter.lo) this.compileExpr(e.iter.lo, false); else this.emitConst(0, e.sp);
      const counter = frame.allocTemp();
      this.emitU16(OP.Store, e.sp, counter);
      if (e.iter.hi) this.compileExpr(e.iter.hi, false); else this.emitConst(0, e.sp);
      const hiSlot = frame.allocTemp();
      this.emitU16(OP.Store, e.sp, hiSlot);
      const ctx = { breaks: [] as number[], continues: [] as number[], kind: "forrange", value: false };
      frame.loopStack.push(ctx);
      const start = this.here();
      this.emitU16(OP.Load, e.sp, counter);
      this.emitU16(OP.Load, e.sp, hiSlot);
      this.emit(e.iter.incl ? OP.Le : OP.Lt, e.sp);
      const exitJump = this.emitJump(OP.JumpIfFalse, e.sp);
      frame.scopes.push(new Map());
      this.emitU16(OP.Load, e.sp, counter);
      const elemSlot = frame.allocTemp();
      this.emitU16(OP.Store, e.sp, elemSlot);
      this.bindPatternFromSlot(e.pat, elemSlot, e.sp);
      this.compileBlockDiscard(e.body);
      frame.scopes.pop();
      const incPos = this.here();
      for (const c of ctx.continues) this.patchJumpAt(c, incPos);
      this.emitU16(OP.Load, e.sp, counter);
      this.emitConst(1, e.sp);
      this.emit(OP.AddW, e.sp);
      this.emitU16(OP.Store, e.sp, counter);
      this.emitU32(OP.Jump, e.sp, start);
      this.patchJump(exitJump);
      this.emitConst(null, e.sp);
      const endPos = this.here();
      for (const b of ctx.breaks) this.patchJumpAt(b, endPos);
      frame.loopStack.pop();
      return;
    }
    // general iterable: obj + index counter
    this.compileExpr(e.iter, false);
    const objSlot = frame.allocTemp();
    this.emitU16(OP.Store, e.sp, objSlot);
    this.emitConst(0, e.sp);
    const idxSlot = frame.allocTemp();
    this.emitU16(OP.Store, e.sp, idxSlot);
    const ctx = { breaks: [] as number[], continues: [] as number[], kind: "for", value: false };
    frame.loopStack.push(ctx);
    const start = this.here();
    this.emitU16(OP.Load, e.sp, idxSlot);
    this.emitU16(OP.Load, e.sp, objSlot);
    this.emit(OP.Len, e.sp);
    this.emit(OP.Ge, e.sp);
    const exitJump = this.emitJump(OP.JumpIfTrue, e.sp);
    frame.scopes.push(new Map());
    this.emitU16(OP.Load, e.sp, objSlot);
    this.emitU16(OP.Load, e.sp, idxSlot);
    this.emit(OP.Index, e.sp);
    const elemSlot = frame.allocTemp();
    this.emitU16(OP.Store, e.sp, elemSlot);
    this.bindPatternFromSlot(e.pat, elemSlot, e.sp);
    this.compileBlockDiscard(e.body);
    frame.scopes.pop();
    const incPos = this.here();
    for (const c of ctx.continues) this.patchJumpAt(c, incPos);
    this.emitU16(OP.Load, e.sp, idxSlot);
    this.emitConst(1, e.sp);
    this.emit(OP.AddW, e.sp);
    this.emitU16(OP.Store, e.sp, idxSlot);
    this.emitU32(OP.Jump, e.sp, start);
    this.patchJump(exitJump);
    this.emitConst(null, e.sp);
    const endPos = this.here();
    for (const b of ctx.breaks) this.patchJumpAt(b, endPos);
    frame.loopStack.pop();
  }

  compileMatch(e: any, tail: boolean) {
    const frame = this.frame;
    this.compileExpr(e.scrut, false);
    const scrutSlot = frame.allocTemp();
    this.emitU16(OP.Store, e.sp, scrutSlot);
    const endJumps: number[] = [];
    for (const arm of e.arms) {
      for (const pat of arm.pats) {
        frame.scopes.push(new Map());
        const failJump = this.emitPatternTest(pat, scrutSlot, pat.sp);
        this.bindPatternFromSlot(pat, scrutSlot, pat.sp);
        let guardFail = -1;
        if (arm.guard) {
          this.compileExpr(arm.guard, false);
          guardFail = this.emitJump(OP.JumpIfFalse, arm.guard.sp);
        }
        // body duplicated per alternative so each alt uses its own binding slots
        if (arm.body.k === "block") this.compileBlock(arm.body, tail);
        else this.compileExpr(arm.body, tail);
        endJumps.push(this.emitJump(OP.Jump, arm.sp));
        if (failJump >= 0) this.patchTestJump(failJump);
        if (guardFail >= 0) this.patchJump(guardFail);
        frame.scopes.pop();
      }
    }
    // no arm matched
    this.emitConst("non-exhaustive match", e.sp);
    this.emitU16(OP.CallNative, e.sp, nativeIdx("panic"));
    this.cur!.code.push(1); this.cur!.lines.push(e.sp.line);
    for (const j of endJumps) this.patchJump(j);
  }
  compileClosure(e: any) {
    const parentFrame = this.frame;
    const idx = this.functions.length;
    const cfn: CompiledFn = {
      name: `<closure@${e.sp.line}>`, idx,
      params: e.params.map((p: any) => p.name),
      locals: 0, code: [], consts: [], lines: [], upCount: 0,
    };
    this.functions.push(cfn);
    const prevCur = this.cur;
    const frame = new Frame(parentFrame, new Set());
    frame.fnNode = this.cur?.node;
    this.frameStack.push(frame);
    this.cur = cfn;
    for (const p of e.params) frame.declare(p.name);
    if (e.body.k === "block") this.compileBlock(e.body, true);
    else { this.compileExpr(e.body, true); }
    this.emit(OP.Return, e.sp);
    cfn.locals = frame.nextSlot;
    cfn.upCount = frame.captures.length;
    this.frameStack.pop();
    this.cur = prevCur;
    // emit Closure in outer chunk with capture sources
    this.emitU16(OP.Closure, e.sp, idx);
    this.cur!.code.push(frame.captures.length & 0xff);
    this.cur!.lines.push(e.sp.line);
    for (const cap of frame.captures) {
      const kindByte = cap.kind === "local" ? 0 : cap.kind === "cell-local" ? 1 : cap.kind === "up" ? 2 : 3;
      this.cur!.code.push(kindByte, cap.idx & 0xff, (cap.idx >> 8) & 0xff);
      this.cur!.lines.push(e.sp.line, e.sp.line, e.sp.line);
    }
    void parentFrame;
  }

  compileMacro(e: any) {
    const name = e.name;
    if (name === "println" || name === "print" || name === "eprintln" || name === "eprint") {
      const native = name === "println" ? "println_fmt" : name === "print" ? "print_fmt" : "eprintln_fmt";
      if (e.args.length === 0) {
        this.emitConst("", e.sp);
        this.emitU16(OP.CallNative, e.sp, nativeIdx(native));
        this.cur!.code.push(1); this.cur!.lines.push(e.sp.line);
        return;
      }
      e.args.forEach((a: any) => this.compileExpr(a, false));
      this.emitU16(OP.CallNative, e.sp, nativeIdx(native));
      this.cur!.code.push(e.args.length & 0xff); this.cur!.lines.push(e.sp.line);
      return;
    }
    if (name === "format") {
      e.args.forEach((a: any) => this.compileExpr(a, false));
      this.emitU16(OP.CallNative, e.sp, nativeIdx("format_fmt"));
      this.cur!.code.push(e.args.length & 0xff); this.cur!.lines.push(e.sp.line);
      return;
    }
    if (name === "assert") {
      if (e.args[0]) this.compileExpr(e.args[0], false); else this.emitConst(true, e.sp);
      if (e.args[1]) this.compileExpr(e.args[1], false);
      else this.emitConst("assertion failed", e.sp);
      this.emitU16(OP.Assert2, e.sp, this.constIdx("assertion failed"));
      this.emitConst(null, e.sp);
      return;
    }
    if (name === "assert_eq" || name === "assert_ne") {
      if (e.args[0]) this.compileExpr(e.args[0], false); else this.emitConst(0, e.sp);
      if (e.args[1]) this.compileExpr(e.args[1], false); else this.emitConst(0, e.sp);
      this.emit(name === "assert_eq" ? OP.Eq : OP.Ne, e.sp);
      if (e.args[2]) this.compileExpr(e.args[2], false);
      else this.emitConst(name === "assert_eq" ? "assertion failed: left != right" : "assertion failed: left == right", e.sp);
      this.emitU16(OP.Assert2, e.sp, this.constIdx("assertion failed"));
      this.emitConst(null, e.sp);
      return;
    }
    if (name === "panic" || name === "todo" || name === "unreachable") {
      if (e.args[0]) this.compileExpr(e.args[0], false);
      else this.emitConst(name === "panic" ? "explicit panic" : name, e.sp);
      this.emitU16(OP.CallNative, e.sp, nativeIdx("panic"));
      this.cur!.code.push(1); this.cur!.lines.push(e.sp.line);
      this.emitConst(null, e.sp);
      return;
    }
    if (name === "vec") {
      e.args.forEach((a: any) => this.compileExpr(a, false));
      this.emitU16(OP.MakeArray, e.sp, e.args.length);
      return;
    }
    if (name === "dbg") {
      if (e.args[0]) this.compileExpr(e.args[0], false);
      this.emit(OP.Dup, e.sp);
      this.emitU16(OP.CallNative, e.sp, nativeIdx("str"));
      this.cur!.code.push(1); this.cur!.lines.push(e.sp.line);
      this.emit(OP.Pop, e.sp);
      return;
    }
    // unknown macro: evaluate args for side effects, expand to unit
    e.args.forEach((a: any) => { this.compileExpr(a, false); this.emit(OP.Pop, a.sp); });
    this.emitConst(null, e.sp);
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
          case OP.LoadField: case OP.StoreField: case OP.IsVariant: case OP.Assert2: case OP.Cast: case OP.CheckFit: { const i = u16(); extra = JSON.stringify(fn.consts[i]); break; }
          case OP.Fit: { const i = u16(); extra = `${OP_NAMES[code[ip++] & 0x7f]} ${fn.consts[i]}`; break; }
          case OP.Range: { extra = String(code[ip++]); break; }
          case OP.BuildVariant: case OP.BuildVariantFields: { const n = u16(); const argc = code[ip++]; extra = `${JSON.stringify(fn.consts[n])} argc ${argc}`; break; }
          case OP.CallValue: { extra = `argc ${u16()}`; break; }
          default: break;
        }
        lines.push(`  ${String(at).padStart(4)} ${name.padEnd(18)} ${extra}`);
      }
    }
    return lines.join("\n");
  }
}

function collectPatternNames(pat: any, bound: Set<string>, cb: (n: string, mut: boolean) => void) {
  if (!pat) return;
  switch (pat.k) {
    case "pname": bound.add(pat.name); cb(pat.name, !!pat.mut); break;
    case "pname_or_variant": bound.add(pat.name); cb(pat.name, false); break;
    case "ptuple": pat.elems.forEach((e: any) => collectPatternNames(e, bound, cb)); break;
    case "pref": collectPatternNames(pat.inner, bound, cb); break;
    case "pvariant": (pat.args ?? []).forEach((e: any) => collectPatternNames(e, bound, cb)); break;
    case "pstruct": pat.fields.forEach((f: any) => collectPatternNames(f.pat, bound, cb)); break;
    default: break;
  }
}

function typeNameOf(ty: any): string {
  if (!ty) return "unknown";
  if (typeof requireUtils === "function") return requireUtils().typeStr(ty);
  return "unknown";
}
// checker utils are loaded lazily to avoid a circular import at module init
let _utils: any = null;
function requireUtils(): any {
  if (!_utils) {
    // populated by cli.ts via setCheckerUtils before compiling
    _utils = (globalThis as any).__hatteleCheckerUtils ?? null;
  }
  return _utils;
}
function requireCheckerUtils(): any {
  const u = requireUtils();
  if (u) return u;
  return { typeStr: (t: any) => t?.name ?? "unknown", baseType: (t: string) => t };
}
export function setCheckerUtils(u: any) { _utils = u; (globalThis as any).__hatteleCheckerUtils = u; }
