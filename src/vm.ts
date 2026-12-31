// Hattele stack VM — executes compiler bytecode with frame arrays (no env objects),
// built-ins shared with the JavaScript backend (common.ts, host.ts), checked arithmetic (debug) / wrapping
// (release), closure cells, and runtime contract checks in debug builds.

import { OP, type Bundle, type CompiledFn, I64_MIN, I64_MAX } from "./compiler.ts";
import { common, methodFn } from "./common.ts";
import { hostFunctions } from "./host.ts";
import * as fs from "node:fs";
import { join as pathJoin } from "node:path";
import * as crypto from "node:crypto";
import * as zlib from "node:zlib";
import { createRequire } from "node:module";
import * as childProcess from "node:child_process";
import { FOREIGN, foreignCommands } from "./foreign.ts";
import { INT_RANGES } from "./checker.ts";
import { HtRuntime } from "./ht-runtime.ts";

/** Why a program has stopped, and where. */
export class VmTrap extends Error {
  constructor(public why: string, public line?: number, where = "") { super(why + where); }
}
/** Endless recursion ends with an error, not with all the memory in use. */
const MAX_FRAMES = 200_000, TOO_DEEP = "stack overflow (call depth exceeded)";
class ExitSignal extends Error { constructor(public code: number) { super("exit"); } }

export interface RunOptions {
  args?: string[];
  input?: string;
  release?: boolean;
  maxSteps?: number;
  onOut?: (s: string) => void;
  onErr?: (s: string) => void;
  onStep?: (info: { fn: string; line: number; frame: any }) => void;
  denyNet?: boolean;
  denyFs?: boolean;
  denyFsWrite?: boolean;
  denyExec?: boolean;
  maxMemoryBytes?: number;
  timeoutMs?: number;
  profile?: boolean;
}

interface Frame {
  fn: CompiledFn; ip: number; locals: any[]; stack: any[]; upvals: any[];
  callArgs: any[];
}

/** The text of a value. */
export const toDisplay = common.__disp;
const eqVal = common.__eq;
/** Shared built-ins whose last argument is a closure. */
const TAKES_CLOSURE = new Set(["Vec_map", "Vec_filter", "Vec_retain", "Vec_fold", "Vec_reduce", "Vec_find", "Vec_any", "Vec_all", "Vec_min_by", "Vec_max_by", "Vec_sort_by", "Vec_sort_by_key",
  "Option_unwrap_or_else", "Option_map", "Option_and_then", "Result_unwrap_or_else", "Result_map", "Result_and_then"].map((x) => "__" + x));
/** The bytes that a shared built-in takes for the program, or gives back when negative. */
const COST: Record<string, (args: any[]) => number> = {
  __Vec_push: () => 16,
  __Vec_reserve: ([v, n]) => Math.max(0, n - common.__Vec_capacity(v)) * 16, __Map_reserve: ([m, n]) => Math.max(0, n - common.__Map_capacity(m)) * 16,
  __Vec_shrink_to_fit: ([v]) => (v.length - common.__Vec_capacity(v)) * 16, __Map_shrink_to_fit: ([m]) => (m.size - common.__Map_capacity(m)) * 16,
  __vec_with_capacity: ([n]) => (n <= 1e8 ? n * 16 + 32 : 0), __map_with_capacity: ([n]) => (n <= 1e8 ? n * 32 + 64 : 0),
  __arena_alloc: ([, v]) => common.__sizeOf(v), __arena_vec: () => 32, __arena_string: ([, text]) => common.__sizeOf(text), __arena_reset: ([a]) => -common.__arena_used(a),
  __pool_get: ([p]) => (p.items.length ? 0 : 32),
};
/** What the statistics of arenas and pools count. */
const COUNTS: Record<string, (vm: VM, cost: number) => void> = {
  __arena_reset: (vm, cost) => { vm._arenaFreedBytes -= cost; }, __pool_put: (vm) => { vm._poolPutCount++; }, __pool_get: (vm, cost) => { if (!cost) vm._poolReuseCount++; },
};
interface Shared { run: (...args: any[]) => any; cost?: (args: any[]) => number; count?: (vm: VM, cost: number) => void; closure: boolean }
/** The built-ins of common.ts as the VM calls them. */
const SHARED = new Map<string, Shared>(Object.keys(common).map((name) => [name, { run: common[name], cost: COST[name], count: COUNTS[name], closure: TAKES_CLOSURE.has(name) }]));
export function makeVariant(name: string, a: any[]): any {
  return { $v: name, a };
}
/** The first integer inside nested arrays and options that is outside `r`. */
function misfit(v: any, r: { lo: number; hi: number }): number | null {
  if (typeof v === "number") return v < r.lo || v > r.hi ? v : null;
  const items = Array.isArray(v) ? v : v && v.$v === "Some" ? v.a : [];
  for (const x of items) { const bad = misfit(x, r); if (bad !== null) return bad; }
  return null;
}

export function vmTypeName(v: any): string {
  if (v === null || v === undefined) return "()";
  if (Array.isArray(v)) return "Vec";
  if (v instanceof Map) return "Map";
  if (typeof v === "object" && "$t" in v) return String(v.$t);
  if (typeof v === "object" && "$v" in v) return String(v.$v);
  return typeof v;
}

export function wrapI64(v: number): number {
  if (!Number.isInteger(v)) return v;
  const MOD = 2 ** 54;
  let r = v % MOD;
  if (r > I64_MAX) r -= MOD;
  else if (r < -(2 ** 53)) r += MOD;
  return r;
}

const load = createRequire(import.meta.url);
/** Loaded when the program opens its first database. */
const sqlite = { get Database() { return load("bun:sqlite").Database; } };

// ---- channels + thread spawn (tokio-style mpsc over shared memory) ----
export function chanEncode(v: any): any {
  if (v === null || v === undefined) return null;
  const t = typeof v;
  if (t === "string" || t === "boolean") return v;
  if (t === "number") {
    if (!Number.isFinite(v)) throw new Error("chan_send: non-finite numbers are not serializable");
    return v;
  }
  if (Array.isArray(v)) return { $chan: "arr", items: v.map((x) => chanEncode(x)) };
  if (v instanceof Map) return { $chan: "map", entries: [...v].map(([k, val]) => [chanEncode(k), chanEncode(val)]) };
  if (v instanceof Set) return { $chan: "set", items: [...v].map((x) => chanEncode(x)) };
  if (t === "object") {
    if ("$fn" in v) throw new Error("chan_send: closures are not channel-serializable");
    if ("$v" in v) {
      const fields: Record<string, any> = {};
      for (const k of Object.keys(v)) if (k !== "$v" && k !== "a") fields[k] = chanEncode(v[k]);
      return { $chan: "var", name: v.$v, args: (v.a ?? []).map((x: any) => chanEncode(x)), fields };
    }
    if ("$t" in v) {
      const fields: Record<string, any> = {};
      for (const k of Object.keys(v)) if (k !== "$t") fields[k] = chanEncode(v[k]);
      return { $chan: "struct", name: v.$t, fields };
    }
    if ("$cell" in v) return chanEncode(v.v);
    const fields: Record<string, any> = {};
    for (const k of Object.keys(v)) fields[k] = chanEncode(v[k]);
    return { $chan: "obj", fields };
  }
  throw new Error(`chan_send: values of type ${t} are not channel-serializable`);
}
export function chanDecode(o: any): any {
  if (o === null || typeof o !== "object") return o;
  if (Array.isArray(o)) return o.map((x) => chanDecode(x));
  const kind = (o as any).$chan;
  if (kind === "arr") return (o as any).items.map((x: any) => chanDecode(x));
  if (kind === "map") return new Map((o as any).entries.map(([k, v]: any) => [chanDecode(k), chanDecode(v)]));
  if (kind === "set") return new Set((o as any).items.map((x: any) => chanDecode(x)));
  if (kind === "var") {
    const rec: any = { $v: (o as any).name, a: ((o as any).args ?? []).map((x: any) => chanDecode(x)) };
    for (const [k, v] of Object.entries((o as any).fields ?? {})) rec[k] = chanDecode(v);
    return rec;
  }
  if (kind === "struct") {
    const rec: any = { $t: (o as any).name };
    for (const [k, v] of Object.entries((o as any).fields ?? {})) rec[k] = chanDecode(v);
    return rec;
  }
  if (kind === "obj") {
    const rec: any = {};
    for (const [k, v] of Object.entries((o as any).fields ?? {})) rec[k] = chanDecode(v);
    return rec;
  }
  return o;
}
export interface ChanShared { sab: SharedArrayBuffer; hdr: Int32Array; lens: Int32Array; data: Uint8Array }
export const CHAN_CAP = 32;
export const CHAN_SLOT = 8192;
const CHAN_DATA_OFF = 1024;
export function chanViews(sab: SharedArrayBuffer): ChanShared {
  return { sab, hdr: new Int32Array(sab, 0, 64), lens: new Int32Array(sab, 256, CHAN_CAP), data: new Uint8Array(sab, CHAN_DATA_OFF) };
}
export function makeChanShared(): ChanShared {
  return chanViews(new SharedArrayBuffer(CHAN_DATA_OFF + CHAN_CAP * CHAN_SLOT));
}
function chanLock(sh: ChanShared): void {
  for (;;) {
    if (Atomics.compareExchange(sh.hdr, 4, 0, 1) === 0) return;
    Atomics.wait(sh.hdr, 4, 1, 1);
  }
}
function chanUnlock(sh: ChanShared): void {
  Atomics.store(sh.hdr, 4, 0);
  Atomics.notify(sh.hdr, 4);
}
export function chanPush(sh: ChanShared, bytes: Uint8Array): void {
  if (bytes.length > CHAN_SLOT) throw new Error(`chan_send: message too large (${bytes.length} bytes, channel slot ${CHAN_SLOT})`);
  chanLock(sh);
  try {
    while (Atomics.load(sh.hdr, 0) >= CHAN_CAP) {
      if (Atomics.load(sh.hdr, 1) === 1) throw new Error("chan_send on closed channel");
      chanUnlock(sh);
      Atomics.wait(sh.hdr, 0, CHAN_CAP, 5);
      chanLock(sh);
    }
    if (Atomics.load(sh.hdr, 1) === 1) throw new Error("chan_send on closed channel");
    const w = Atomics.load(sh.hdr, 2);
    const slot = w % CHAN_CAP;
    sh.lens[slot] = bytes.length;
    sh.data.set(bytes, slot * CHAN_SLOT);
    Atomics.store(sh.hdr, 2, w + 1);
    Atomics.add(sh.hdr, 0, 1);
    Atomics.notify(sh.hdr, 0);
  } finally {
    chanUnlock(sh);
  }
}
export function chanPop(sh: ChanShared, timeoutMs: number): Uint8Array | null {
  const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : 0;
  for (;;) {
    chanLock(sh);
    try {
      const count = Atomics.load(sh.hdr, 0);
      if (count > 0) {
        const r = Atomics.load(sh.hdr, 3);
        const slot = r % CHAN_CAP;
        const len = sh.lens[slot];
        const out = sh.data.slice(slot * CHAN_SLOT, slot * CHAN_SLOT + len);
        Atomics.store(sh.hdr, 3, r + 1);
        Atomics.add(sh.hdr, 0, -1);
        Atomics.notify(sh.hdr, 0);
        return out;
      }
      if (Atomics.load(sh.hdr, 1) === 1) return null;
      if (timeoutMs === 0) return null;
      if (deadline && Date.now() >= deadline) return null;
    } finally {
      chanUnlock(sh);
    }
    const waitMs = deadline ? Math.min(5, Math.max(1, deadline - Date.now())) : 5;
    Atomics.wait(sh.hdr, 0, Atomics.load(sh.hdr, 0), waitMs);
  }
}
let _workerEntryPath: string | null = null;
function vmWorkerEntry(): string {
  if (_workerEntryPath) return _workerEntryPath;
  const vmUrl = new URL("./vm.ts", import.meta.url).href;
  const dir = pathJoin(process.cwd(), ".hattele-native");
  fs.mkdirSync(dir, { recursive: true });
  const p = pathJoin(dir, "vm-worker.mjs");
  const code = `import { VM, deserializeBundle, chanEncode } from ${JSON.stringify(vmUrl)};
self.onmessage = (e) => {
  const d = e.data;
  const hdr = new Int32Array(d.sab, 0, 4);
  const data = new Uint8Array(d.sab, 16);
  const writeResult = (flag, text) => {
    const bytes = new TextEncoder().encode(text);
    const n = Math.min(bytes.length, data.length);
    data.set(bytes.subarray(0, n));
    hdr[1] = n;
    Atomics.store(hdr, 0, flag);
    Atomics.notify(hdr, 0);
  };
  try {
    const bundle = deserializeBundle(d.ser);
    const vm = new VM(bundle, d.opts || {});
    const r = vm.invokeSync(d.fnIdx, d.args || [], d.caps || []);
    writeResult(1, JSON.stringify(chanEncode(r)));
  } catch (err) {
    writeResult(2, String(err?.why ?? err?.message ?? err));
  }
};
`;
  fs.writeFileSync(p, code);
  _workerEntryPath = p;
  return p;
}

export class VM {
  stdout = "";
  stderr = "";
  private inputLines: string[];
  private inputPos = 0;
  private inputProvided = false;
  private stdinBuf: Buffer = Buffer.alloc(0);
  private stdinEof = false;
  private steps = 0;
  private depth = 0;
  private _dbgLine = 0;
  private _allocBytes = 0;
  private _totalAllocBytes = 0;
  private _peakLiveBytes = 0;
  private _allocCount = 0;
  _arenaFreedBytes = 0;
  _poolReuseCount = 0;
  _poolPutCount = 0;
  private _profile = false;
  private _profileCounts = new Map<string, number>();
  private _deadline = 0;
  release: boolean;
  maxSteps: number;
  private ht: HtRuntime;
  private _host?: Record<string, (...args: any[]) => any>;

  constructor(public bundle: Bundle, public opts: RunOptions = {}) {
    this.ht = new HtRuntime(this);
    this.release = opts.release ?? !!bundle.release;
    this.maxSteps = opts.maxSteps ?? Infinity;
    this._profile = !!opts.profile;
    this._deadline = opts.timeoutMs ? Date.now() + opts.timeoutMs : 0;
    this.inputProvided = opts.input !== undefined;
    this.inputLines = (opts.input ?? "").split(/\r?\n/);
    // drop trailing empty from final newline handling: keep as-is except exact-end
    if (this.inputLines.length && this.inputLines[this.inputLines.length - 1] === "") this.inputLines.pop();
  }

  private readLineLazy(): string {
    for (;;) {
      const nl = this.stdinBuf.indexOf(10);
      if (nl >= 0) {
        const line = this.stdinBuf.subarray(0, nl).toString("utf8").replace(/\r$/, "");
        this.stdinBuf = this.stdinBuf.subarray(nl + 1);
        return line;
      }
      if (this.stdinEof) {
        if (this.stdinBuf.length > 0) {
          const rest = this.stdinBuf.toString("utf8").replace(/\r$/, "");
          this.stdinBuf = Buffer.alloc(0);
          return rest;
        }
        return "";
      }
      const chunk = Buffer.alloc(4096);
      let n = 0;
      try { n = fs.readSync(0, chunk, 0, chunk.length, null); }
      catch { n = 0; }
      if (n <= 0) { this.stdinEof = true; continue; }
      this.stdinBuf = Buffer.concat([this.stdinBuf, chunk.subarray(0, n)]);
    }
  }

  /** The built-ins of host.ts with the rights of this program. */
  get host() {
    const { denyNet: NET, denyFs: FS, denyFsWrite: FS_WRITE, denyExec: EXEC } = this.opts, denied: Record<string, unknown> = { NET, FS, FS_WRITE, EXEC };
    return this._host ??= hostFunctions({
      __proc: process, __fs: fs, __crypto: crypto, __zlib: zlib, __cp: childProcess, __sqlite: sqlite, __sqliteNode: null, __ffi: () => load("bun:ffi"),
      __denied: (kind) => !!denied[kind] || process.env["HATTELE_DENY_" + kind] === "1", __errWrite: (text) => this.writeErr(text),
    });
  }
  /** Output goes to the caller as it is made, or is collected for it. */
  writeOut(s: string) { if (this.opts.onOut) this.opts.onOut(s); else this.stdout += s; }
  writeErr(s: string) { if (this.opts.onErr) this.opts.onErr(s); else this.stderr += s; }

  runMain(): any {
    if (this.bundle.main < 0) throw new VmTrap("no `main` function in program");
    const mainFn = this.bundle.functions[this.bundle.main];
    const args: any[] = mainFn.params.length ? [this.opts.args ?? []] : [];
    return this.invokeSync(this.bundle.main, args, []);
  }

  spawnWorker(cal: any): any {
    const WorkerCtor = (globalThis as any).Worker;
    if (typeof WorkerCtor !== "function") throw new Error("spawn requires a Worker-capable runtime (Bun)");
    const entry = vmWorkerEntry();
    const sab = new SharedArrayBuffer(16 + 65536);
    const hdr = new Int32Array(sab, 0, 4);
    const worker = new WorkerCtor(entry);
    worker.onmessage = () => { /* results arrive via the shared result buffer */ };
    worker.onerror = (e: any) => {
      if (Atomics.load(hdr, 0) === 0) {
        const bytes = new TextEncoder().encode(String(e?.message ?? "worker failed to start"));
        const data = new Uint8Array(sab, 16);
        const n = Math.min(bytes.length, data.length);
        data.set(bytes.subarray(0, n));
        hdr[1] = n;
        Atomics.store(hdr, 0, 2);
        Atomics.notify(hdr, 0);
      }
    };
    worker.postMessage({
      ser: serializeBundle(this.bundle),
      fnIdx: cal.$fn,
      args: [],
      caps: cal.caps ?? [],
      sab,
      opts: {
        denyNet: !!this.opts.denyNet, denyFs: !!this.opts.denyFs,
        denyFsWrite: !!this.opts.denyFsWrite, denyExec: !!this.opts.denyExec,
        maxSteps: this.maxSteps, timeoutMs: this.opts.timeoutMs ?? 0,
        maxMemoryBytes: this.opts.maxMemoryBytes ?? 0, release: this.release,
      },
    });
    return { $t: "Thread", $ref: 1, worker, sab, hdr };
  }

  invokeCallable(cal: any, args: any[]): any {
    if (cal && typeof cal === "object" && "$fn" in cal) {
      return this.invokeSync(cal.$fn, args, cal.caps ?? []);
    }
    throw new VmTrap("attempt to call a non-function value");
  }

  invokeSync(fnIdx: number, args: any[], upvals: any[]): any {
    const fn = this.bundle.functions[fnIdx];
    if (!fn) throw new VmTrap(`no such function #${fnIdx}`);
    this.depth++;
    if (this.depth > 20000) { this.depth--; throw new VmTrap(TOO_DEEP); }
    try {
      // runtime contracts (debug only)
      this.checkRequires(fn, args);
      const frame: Frame = this.newFrame(fn, args, upvals);
      const result = this.runLoop(frame);
      this.checkEnsures(fn, args, result);
      return result;
    } finally {
      this.depth--;
    }
  }

  private runContractChunk(fn: CompiledFn, locals: any[], upvals: any[]): boolean {
    const frame: Frame = { fn, ip: 0, locals, stack: [], upvals, callArgs: [] };
    const r = this.runLoop(frame);
    return r === true || r === 1;
  }

  private newFrame(fn: CompiledFn, args: any[], upvals: any[]): Frame {
    const locals = new Array(fn.locals).fill(null);
    args.forEach((a, i) => (locals[i] = a));
    return { fn, ip: 0, locals, stack: [], upvals, callArgs: [...args] };
  }

  _alloc(n: number, fn: CompiledFn, ip: number) {
    this._allocBytes += n;
    this._totalAllocBytes += n;
    this._allocCount++;
    if (this._allocBytes > this._peakLiveBytes) this._peakLiveBytes = this._allocBytes;
    const max = this.opts.maxMemoryBytes;
    if (max && this._allocBytes > max) this.trap("memory limit exceeded", fn, ip);
  }

  _free(n: number) {
    // smart allocator credit: arena bulk-free / shrink_to_fit return live bytes
    this._allocBytes = Math.max(0, this._allocBytes - Math.max(0, Math.trunc(n) || 0));
  }

  memStats(): { liveBytes: number; totalAllocBytes: number; peakLiveBytes: number; allocCount: number; arenaFreedBytes: number; poolReuse: number; poolPut: number } {
    return {
      liveBytes: this._allocBytes,
      totalAllocBytes: this._totalAllocBytes,
      peakLiveBytes: this._peakLiveBytes,
      allocCount: this._allocCount,
      arenaFreedBytes: this._arenaFreedBytes,
      poolReuse: this._poolReuseCount,
      poolPut: this._poolPutCount,
    };
  }

  profileStats(): { fn: string; steps: number }[] {
    return [...this._profileCounts.entries()]
      .map(([fn, steps]) => ({ fn, steps }))
      .sort((a, b) => b.steps - a.steps);
  }

  trap(msg: string, fn: CompiledFn, ip: number): never {
    const line = fn.lines?.[ip];
    const where = line ? ` (in ${fn.name}, line ${line})` : ` (in ${fn.name})`;
    throw new VmTrap(msg, line, where);
  }

  private runLoop(initial: Frame): any {
    const frames: Frame[] = [initial];
    let frame = initial;
    try {
      outer: while (true) {
        const fn = frame.fn;
        const code: number[] = fn.code as number[];
        const consts = fn.consts;
        const stack = frame.stack;
        const locals = frame.locals;
        let ip = frame.ip;
        inner: while (true) {
          if (++this.steps > this.maxSteps) throw new VmTrap("step limit exceeded");
          if (this._profile) { const pn = fn.name; this._profileCounts.set(pn, (this._profileCounts.get(pn) ?? 0) + 1); }
          if (this._deadline && (this.steps & 1023) === 0 && Date.now() > this._deadline) {
            throw new VmTrap("timeout exceeded", fn.lines?.[ip]);
          }
          const ip0 = ip;
          if (this.opts.onStep) {
            const ln = fn.lines?.[ip] ?? 0;
            if (ln !== this._dbgLine) {
              this._dbgLine = ln;
              this.opts.onStep({ fn: fn.name, line: ln, frame });
            }
          }
          const op = code[ip++];
        switch (op) {
          case OP.Const: {
            const ci = code[ip] | (code[ip + 1] << 8); ip += 2;
            stack.push(consts[ci]);
            break;
          }
          case OP.Load: { const s = code[ip] | (code[ip + 1] << 8); ip += 2; stack.push(locals[s]); break; }
          case OP.Store: { const s = code[ip] | (code[ip + 1] << 8); ip += 2; locals[s] = stack.pop(); break; }
          case OP.LoadCell: {
            const s = code[ip] | (code[ip + 1] << 8); ip += 2;
            const c = locals[s];
            stack.push(c && typeof c === "object" ? c.v : c);
            break;
          }
          case OP.StoreCell: {
            const s = code[ip] | (code[ip + 1] << 8); ip += 2;
            const v = stack.pop();
            const c = locals[s];
            if (c && typeof c === "object") c.v = v; else locals[s] = { $cell: true, v };
            break;
          }
          case OP.LoadUp: { const s = code[ip] | (code[ip + 1] << 8); ip += 2; stack.push(frame.upvals[s]); break; }
          case OP.StoreUp: { const s = code[ip] | (code[ip + 1] << 8); ip += 2; frame.upvals[s] = stack.pop(); break; }
          case OP.LoadUpCell: {
            const s = code[ip] | (code[ip + 1] << 8); ip += 2;
            const c = frame.upvals[s];
            stack.push(c && typeof c === "object" ? c.v : c);
            break;
          }
          case OP.StoreUpCell: {
            const s = code[ip] | (code[ip + 1] << 8); ip += 2;
            const v = stack.pop();
            const c = frame.upvals[s];
            if (c && typeof c === "object") c.v = v; else frame.upvals[s] = { $cell: true, v };
            break;
          }
          case OP.MakeCell: { stack.push({ $cell: true, v: stack.pop() }); break; }
          case OP.Pop: stack.pop(); break;
          case OP.Dup: stack.push(stack[stack.length - 1]); break;
          case OP.Dup2: { const b = stack[stack.length - 1], a = stack[stack.length - 2]; stack.push(a, b); break; }
          case OP.Add: case OP.Sub: case OP.Mul: case OP.Div: case OP.Mod: {
            const b = stack.pop(), a = stack.pop();
            stack.push(this.arith(op, a, b, fn, ip0));
            break;
          }
          case OP.Fit: {
            const ty = consts[code[ip] | (code[ip + 1] << 8)] as string, kind = code[ip + 2] & 0x7f, wrap = this.release || code[ip + 2] > 0x7f; ip += 3;
            const b = stack.pop(), a = stack.pop();
            if (!Number.isInteger(a) || !Number.isInteger(b)) { stack.push(this.arith(kind, a, b, fn, ip0)); break; }
            if (b === 0 && kind === OP.Div) return this.trap("division by zero", fn, ip0);
            if (kind === OP.Shl && (b < 0 || b > 63)) return this.trap("shift amount out of range", fn, ip0);
            const r = kind === OP.Mul ? BigInt(a) * BigInt(b) : kind === OP.Shl ? BigInt(a) << BigInt(b)
              : BigInt(kind === OP.Add ? a + b : kind === OP.Sub ? a - b : Math.trunc(a / b));
            const fitted = wrapToBits(r, ty);
            if (!wrap && BigInt(fitted) !== r) return this.trap(`overflow: ${r} does not fit in ${ty} (use wrapping_* / saturating_* methods, a wider type, or --release)`, fn, ip0);
            stack.push(fitted);
            break;
          }
          // floats: nothing to check, whatever the size of the result
          case OP.AddF: { const b = stack.pop(), a = stack.pop(); stack.push(a + b); break; }
          case OP.SubF: { const b = stack.pop(), a = stack.pop(); stack.push(a - b); break; }
          case OP.MulF: { const b = stack.pop(), a = stack.pop(); stack.push(a * b); break; }
          case OP.DivF: { const b = stack.pop(), a = stack.pop(); stack.push(a / b); break; }
          case OP.ModF: { const b = stack.pop(), a = stack.pop(); stack.push(a % b); break; }
          // the position of a `for` loop
          case OP.Next: stack.push(stack.pop() + 1); break;
          case OP.Neg: {
            const a = stack.pop();
            if (typeof a !== "number") return this.trap("cannot negate a non-number", fn, ip0);
            const r = -a;
            if (!this.release && Number.isInteger(a) && (r < I64_MIN || r > I64_MAX)) return this.trap("overflow in negation", fn, ip0);
            stack.push(r);
            break;
          }
          case OP.Not: { const a = stack.pop(); stack.push(!a); break; }
          case OP.BitAnd: case OP.BitOr: case OP.BitXor: case OP.Shl: case OP.Shr: {
            const b = stack.pop(), a = stack.pop();
            stack.push(this.bitOp(op, a, b, fn, ip0));
            break;
          }
          case OP.Eq: { const b = stack.pop(), a = stack.pop(); stack.push(eqVal(a, b)); break; }
          case OP.Ne: { const b = stack.pop(), a = stack.pop(); stack.push(!eqVal(a, b)); break; }
          case OP.Lt: case OP.Le: case OP.Gt: case OP.Ge: {
            const b = stack.pop(), a = stack.pop();
            stack.push(this.compare(op, a, b));
            break;
          }
          case OP.Jump: {
            ip = (code[ip] | (code[ip + 1] << 8) | (code[ip + 2] << 16) | (code[ip + 3] << 24)) >>> 0;
            break;
          }
          case OP.JumpIfFalse: {
            const target = (code[ip] | (code[ip + 1] << 8) | (code[ip + 2] << 16) | (code[ip + 3] << 24)) >>> 0;
            ip += 4;
            if (!stack.pop()) ip = target;
            break;
          }
          case OP.JumpIfTrue: {
            const target = (code[ip] | (code[ip + 1] << 8) | (code[ip + 2] << 16) | (code[ip + 3] << 24)) >>> 0;
            ip += 4;
            if (stack.pop()) ip = target;
            break;
          }
          case OP.Call: {
            const fidx = code[ip] | (code[ip + 1] << 8); ip += 2;
            const argc = code[ip++];
            const base = stack.length - argc;
            const args = stack.slice(base); stack.length = base;
            const callee = this.bundle.functions[fidx];
            // contracts for callee (debug): requires checked here; ensures at Return
            if (!this.release && callee.contractRequires !== undefined) this.checkRequires(callee, args);
            const nf = this.newFrame(callee, args, []);
            if (frames.length >= MAX_FRAMES) return this.trap(TOO_DEEP, fn, ip0);
            frame.ip = ip; frames.push(nf); frame = nf;
            break inner;
          }
          case OP.TailCall: {
            const fidx = code[ip] | (code[ip + 1] << 8); ip += 2;
            const argc = code[ip++];
            const base = stack.length - argc;
            const args = stack.slice(base); stack.length = base;
            const callee = this.bundle.functions[fidx];
            if (!this.release && callee.contractRequires !== undefined) this.checkRequires(callee, args);
            const nf = this.newFrame(callee, args, frame.upvals.length && fidx === frame.fn.idx ? frame.upvals : []);
            frames[frames.length - 1] = nf; frame = nf;
            break inner;
          }
          case OP.CallValue: {
            const argc = code[ip] | (code[ip + 1] << 8); ip += 2;
            const base = stack.length - argc;
            const args = stack.slice(base);
            const cal = stack[base - 1];
            stack.length = base - 1;
            if (cal && typeof cal === "object" && "$fn" in cal) {
              const callee = this.bundle.functions[cal.$fn];
              if (!this.release && callee.contractRequires !== undefined) this.checkRequires(callee, args);
              const nf = this.newFrame(callee, args, cal.caps ?? []);
              if (frames.length >= MAX_FRAMES) return this.trap(TOO_DEEP, fn, ip0);
              frame.ip = ip; frames.push(nf); frame = nf;
              break inner;
            } else {
              return this.trap("attempt to call a non-function value", fn, ip0);
            }
            break;
          }
          case OP.CallNative: {
            const ni = code[ip] | (code[ip + 1] << 8); ip += 2;
            const argc = code[ip++];
            const base = stack.length - argc;
            const args = stack.slice(base); stack.length = base;
            stack.push(this.callNative(consts[ni], args, fn, ip0) ?? null);
            break;
          }
          case OP.CallShared: {
            const ni = code[ip] | (code[ip + 1] << 8); ip += 2;
            const argc = code[ip++];
            const base = stack.length - argc;
            const args = stack.slice(base); stack.length = base;
            stack.push(this.callShared(consts[ni], args, fn, ip0) ?? null);
            break;
          }
          case OP.MethodCall: {
            const ni = code[ip] | (code[ip + 1] << 8); ip += 2;
            const argc = code[ip++];
            const base = stack.length - (argc + 1);
            const all = stack.slice(base); stack.length = base;
            const receiver = all[0];
            const args = all.slice(1);
            const r = this.callMethod(receiver, consts[ni], args, fn, ip0);
            // callMethod may return a marker {__callFn, __args, __upvals} for direct fn dispatch
            if (r && typeof r === "object" && "__callFn" in r) {
              const callee = this.bundle.functions[r.__callFn];
              const callArgs = r.__args;
              if (!this.release && callee.contractRequires !== undefined) this.checkRequires(callee, callArgs);
              const nf = this.newFrame(callee, callArgs, r.__upvals ?? []);
              if (frames.length >= MAX_FRAMES) return this.trap(TOO_DEEP, fn, ip0);
              frame.ip = ip; frames.push(nf); frame = nf;
              break inner;
            } else {
              stack.push(r === undefined ? null : r);
            }
            break;
          }
          case OP.Return: {
            const result = stack.length ? stack.pop() : null;
            // ensures checks for the returning frame (debug)
            if (!this.release && frame.fn.contractEnsures && frames.length >= 1) {
              // only when this frame was invoked via Call (callArgs recorded)
              this.checkEnsures(frame.fn, frame.callArgs, result);
            }
            frames.pop();
            if (!frames.length) return result ?? null;
            frame = frames[frames.length - 1];
            frame.stack.push(result ?? null);
            break inner;
          }
          case OP.Closure: {
            const fidx = code[ip] | (code[ip + 1] << 8); ip += 2;
            const ncap = code[ip++];
            const caps: any[] = [];
            for (let i = 0; i < ncap; i++) {
              const kind = code[ip++];
              const idx = code[ip] | (code[ip + 1] << 8); ip += 2;
              if (kind === 0) caps.push(locals[idx]);
              else if (kind === 1) {
                const c = locals[idx];
                caps.push(c && typeof c === "object" && "$cell" in c ? c : { $cell: true, v: c });
              }
              else if (kind === 2) caps.push(frame.upvals[idx]);
              else caps.push(frame.upvals[idx]);
            }
            stack.push({ $fn: fidx, caps });
            break;
          }
          case OP.MakeArray: {
            const cnt = code[ip] | (code[ip + 1] << 8); ip += 2;
            this._alloc(cnt * 16, fn, ip0);
            const elems = stack.splice(stack.length - cnt, cnt);
            stack.push(elems);
            break;
          }
          case OP.MakeRepeat: {
            const count = stack.pop(), elem = stack.pop();
            const n = this.toCount(count, "repeat count must be non-negative", fn, ip0);
            this._alloc(n * 16, fn, ip0);
            const arr = new Array(n);
            for (let i = 0; i < n; i++) arr[i] = common.__clone(elem);
            stack.push(arr);
            break;
          }
          case OP.MakeTuple: {
            const cnt = code[ip] | (code[ip + 1] << 8); ip += 2;
            this._alloc(cnt * 16, fn, ip0);
            const elems = stack.splice(stack.length - cnt, cnt);
            stack.push(elems);
            break;
          }
          case OP.MakeStruct: {
            const si = code[ip] | (code[ip + 1] << 8); ip += 2;
            const cnt = code[ip] | (code[ip + 1] << 8); ip += 2;
            this._alloc(cnt * 32 + 64, fn, ip0);
            const sdef = this.bundle.structs[si];
            const vals = stack.splice(stack.length - cnt, cnt);
            const obj: any = { $t: sdef?.name ?? "?" };
            (sdef?.fields ?? []).forEach((fname: string, i: number) => { obj[fname] = vals[i] ?? null; });
            stack.push(obj);
            break;
          }
          case OP.LoadField: {
            const ni = code[ip] | (code[ip + 1] << 8); ip += 2;
            const obj = stack.pop();
            stack.push(this.loadField(obj, consts[ni], fn, ip0));
            break;
          }
          case OP.StoreField: {
            const ni = code[ip] | (code[ip + 1] << 8); ip += 2;
            const val = stack.pop(), obj = stack.pop();
            if (!obj || typeof obj !== "object") return this.trap("field assignment on a non-object value", fn, ip0);
            obj[consts[ni]] = val;
            break;
          }
          case OP.LoadElem: {
            const idx = code[ip] | (code[ip + 1] << 8); ip += 2;
            const obj = stack.pop();
            stack.push(this.loadElem(obj, idx, fn, ip0));
            break;
          }
          case OP.Index: {
            const idx = stack.pop(), obj = stack.pop();
            stack.push(this.index(obj, idx, fn, ip0));
            break;
          }
          case OP.StoreIndex: {
            const val = stack.pop(), idx = stack.pop(), obj = stack.pop();
            this.storeIndex(obj, idx, val, fn, ip0);
            break;
          }
          case OP.Iter: { const v = stack.pop(); stack.push(typeof v === "string" || v instanceof Map || v instanceof Set ? [...v] : v); break; }
          case OP.Len: {
            const obj = stack.pop();
            stack.push(this.lenOf(obj, fn, ip0));
            break;
          }
          case OP.Range: {
            const incl = code[ip++];
            const hi = stack.pop(), lo = stack.pop();
            if (hi === null) return this.trap("open-ended range cannot be materialized as a collection", fn, ip0);
            const arr: number[] = [];
            const end = incl ? hi : hi - 1;
            this._alloc(Math.max(0, end - lo + 1) * 16, fn, ip0);
            if (end - lo > 10_000_000) return this.trap("range is too large to materialize", fn, ip0);
            for (let i = lo; i <= end; i++) arr.push(i);
            stack.push(arr);
            break;
          }
          case OP.BuildVariant: {
            const ni = code[ip] | (code[ip + 1] << 8); ip += 2;
            const argc = code[ip++];
            this._alloc(argc * 32 + 64, fn, ip0);
            const vals = stack.splice(stack.length - argc, argc);
            stack.push(makeVariant(consts[ni], vals));
            break;
          }
          case OP.BuildVariantFields: {
            const [name, ...fields] = consts[code[ip] | (code[ip + 1] << 8)] as string[]; ip += 2;
            const base = stack.length - fields.length, obj: any = { $v: name, a: [] };
            this._alloc(fields.length * 32 + 64, fn, ip0);
            fields.forEach((f, i) => { obj[f] = stack[base + i]; });
            stack.length = base;
            stack.push(obj);
            break;
          }
          case OP.IsVariant: {
            const ni = code[ip] | (code[ip + 1] << 8); ip += 2;
            const v = stack.pop();
            stack.push(!!(v && typeof v === "object" && v.$v === consts[ni]));
            break;
          }
          case OP.Await: {
            const v = stack.pop();
            if (v && typeof v === "object" && v.$t === "Future") { stack.push(v.value ?? null); break; }
            return this.trap("await on a non-future value", fn, ip0);
          }
          case OP.MakeFuture: {
            const v = stack.pop();
            stack.push({ $t: "Future", $ref: 1, value: v ?? null });
            break;
          }
          case OP.TryOp: {
            const v = stack.pop();
            if (v && typeof v === "object" && "$v" in v) {
              if (v.$v === "Err" || v.$v === "None") {
                // return v from current frame
                if (!this.release && frame.fn.contractEnsures) this.checkEnsures(frame.fn, frame.callArgs, v);
                frames.pop();
                if (!frames.length) return v;
                frame = frames[frames.length - 1];
                frame.stack.push(v);
                break inner;
              }
              if (v.$v === "Some" || v.$v === "Ok") { stack.push(v.a?.[0] ?? null); break; }
            }
            return this.trap("`?` operator used on a value that is not Option/Result", fn, ip0);
          }
          case OP.CheckFit: {
            const ty = consts[code[ip] | (code[ip + 1] << 8)] as string; ip += 2;
            const v = stack[stack.length - 1], r = INT_RANGES[ty];
            const bad = typeof v === "number" ? (v < r.lo || v > r.hi ? v : null) : typeof v === "object" ? misfit(v, r) : null;
            if (bad !== null) return this.trap(`overflow: ${bad} does not fit in ${ty}`, fn, ip0);
            break;
          }
          case OP.Cast: {
            const ni = code[ip] | (code[ip + 1] << 8); ip += 2;
            const v = stack.pop();
            stack.push(this.cast(v, consts[ni][0], consts[ni][1], fn, ip0));
            break;
          }
          default:
            return this.trap(`unknown opcode ${op} at ${ip0}`, fn, ip0);
          }
        }
      }
    } catch (e) {
      if (e instanceof ExitSignal) throw e;
      throw e;
    }
  }

  checkRequires(callee: CompiledFn, args: any[]) {
    if (this.release || !callee.contractRequires) return;
    for (const ri of callee.contractRequires) {
      const reqFn = this.bundle.functions[ri];
      const locals = new Array(reqFn.locals).fill(null);
      args.forEach((a, i) => (locals[i] = a));
      if (!this.runContractChunk(reqFn, locals, [])) throw new VmTrap(`contract violation: \`requires\` of ${callee.name} was not satisfied`);
    }
  }
  checkEnsures(fn: CompiledFn, args: any[], result: any) {
    if (this.release || !fn.contractEnsures) return;
    for (const ei of fn.contractEnsures) {
      const eFn = this.bundle.functions[ei];
      const locals = new Array(eFn.locals).fill(null);
      args.forEach((a, i) => (locals[i] = a));
      locals[args.length] = result;
      const ok = this.runContractChunk(eFn, locals, []);
      if (!ok) throw new VmTrap(`contract violation: \`ensures\` of ${fn.name} does not hold for the returned value`);
    }
  }

  arith(op: number, a: any, b: any, fn: CompiledFn, ip: number): any {
    if (op === OP.Add && (typeof a === "string" || typeof b === "string")) {
      const joined = toDisplay(a) + toDisplay(b);
      this._alloc(joined.length * 2 + 32, fn, ip);
      return joined;
    }
    if (typeof a !== "number" || typeof b !== "number") {
      return this.trap(`arithmetic on non-numbers (${vmTypeName(a)} and ${vmTypeName(b)})`, fn, ip);
    }
    let r: number;
    switch (op) {
      case OP.Add: r = a + b; break;
      case OP.Sub: r = a - b; break;
      case OP.Mul: r = a * b; break;
      case OP.Div: {
        if (b === 0) {
          if (Number.isInteger(a) && Number.isInteger(b)) return this.trap("division by zero", fn, ip);
          r = a / b; break;
        }
        r = Number.isInteger(a) && Number.isInteger(b) ? Math.trunc(a / b) : a / b;
        break;
      }
      case OP.Mod: {
        if (b === 0) {
          if (Number.isInteger(a) && Number.isInteger(b)) return this.trap("remainder by zero", fn, ip);
          r = a % b; break;
        }
        r = a % b;
        break;
      }
      default: r = NaN;
    }
    if (!this.release && Number.isInteger(a) && Number.isInteger(b) && Number.isInteger(r)) {
      if (r < I64_MIN || r > I64_MAX) return this.trap("overflow: arithmetic result exceeds the checked i64 envelope (use wrapping_* / saturating_* methods or --release)", fn, ip);
    }
    if (this.release && Number.isInteger(a) && Number.isInteger(b) && Number.isInteger(r)) {
      return wrapI64(r);
    }
    return r;
  }

  bitOp(op: number, a: any, b: any, fn: CompiledFn, ip: number): any {
    if (typeof a !== "number" || typeof b !== "number") return this.trap("bitwise operation on non-integers", fn, ip);
    const ai = BigInt(Math.trunc(a)), bi = BigInt(Math.trunc(b));
    let r: bigint;
    switch (op) {
      case OP.BitAnd: r = ai & bi; break;
      case OP.BitOr: r = ai | bi; break;
      case OP.BitXor: r = ai ^ bi; break;
      case OP.Shl: {
        if (bi < 0n || bi >= 64n) return this.trap("shift amount out of range [0, 64)", fn, ip);
        r = ai << bi;
        // Like + - *: debug traps outside the checked envelope, release wraps.
        if (this.release) return wrapToBits(r, "i64");
        if (r < BigInt(I64_MIN) || r > BigInt(I64_MAX)) return this.trap("overflow: shift result exceeds the checked i64 envelope (use --release)", fn, ip);
        return Number(r);
      }
      case OP.Shr: {
        if (bi < 0n || bi >= 64n) return this.trap("shift amount out of range [0, 64)", fn, ip);
        r = ai >> bi; break;
      }
      default: r = 0n;
    }
    return Number(r);
  }

  compare(op: number, a: any, b: any): boolean {
    if (typeof a === "number" && typeof b === "number") {
      switch (op) { case OP.Lt: return a < b; case OP.Le: return a <= b; case OP.Gt: return a > b; case OP.Ge: return a >= b; }
    }
    if (typeof a === "string" && typeof b === "string") return this.compare(op, common.__cmpStr(a, b), 0);
    return false;
  }

  toCount(v: number, message: string, fn: CompiledFn, ip: number): number { return v >= 0 ? v : this.trap(message, fn, ip); }

  lenOf(obj: any, fn: CompiledFn, ip: number): number {
    if (Array.isArray(obj)) return obj.length;
    if (obj instanceof Map) return obj.size;
    if (obj instanceof Set) return obj.size;
    if (typeof obj === "string") return common.__str_len(obj);
    return this.trap(`len() of a value with no length (${vmTypeName(obj)})`, fn, ip);
  }

  index(obj: any, idx: any, fn: CompiledFn, ip: number): any {
    if (obj instanceof Map) {
      if (!obj.has(idx)) return this.trap(`no entry found for key ${toDisplay(idx)}`, fn, ip);
      return obj.get(idx);
    }
    const i: number = idx;
    if (Array.isArray(obj)) {
      if (i < 0 || i >= obj.length) return this.trap(`index out of bounds: the len is ${obj.length} but the index is ${i}`, fn, ip);
      return obj[i];
    }
    if (typeof obj === "string") {
      const at = common.__str_get(obj, i);
      return at.$v === "Some" ? at.a[0] : this.trap(`index out of bounds: the len is ${common.__str_len(obj)} but the index is ${i}`, fn, ip);
    }
    if (obj && typeof obj === "object" && "$v" in obj && Array.isArray(obj.a)) {
      if (i < 0 || i >= obj.a.length) return this.trap("variant index out of bounds", fn, ip);
      return obj.a[i];
    }
    return this.trap(`cannot index a value of type ${vmTypeName(obj)}`, fn, ip);
  }

  storeIndex(obj: any, idx: any, val: any, fn: CompiledFn, ip: number) {
    if (obj instanceof Map) {
      if (!obj.has(idx)) this._alloc(16, fn, ip);
      obj.set(idx, val);
      return;
    }
    const i: number = idx;
    if (Array.isArray(obj)) {
      if (i < 0 || i >= obj.length) return this.trap(`index out of bounds: the len is ${obj.length} but the index is ${i}`, fn, ip);
      obj[i] = val;
      return;
    }
    return this.trap("indexed assignment on a non-collection value", fn, ip);
  }

  loadField(obj: any, name: string, fn: CompiledFn, ip: number): any {
    if (obj === null || obj === undefined) return this.trap(`cannot access field \`${name}\` of ()`, fn, ip);
    if (typeof obj === "object") {
      if (name in obj) return obj[name];
      // tuple-struct numeric fields stored under "0".."n"
      return this.trap(`no field \`${name}\` on ${obj.$t ?? obj.$v ?? "value"}`, fn, ip);
    }
    return this.trap(`cannot access field \`${name}\` on ${vmTypeName(obj)}`, fn, ip);
  }

  loadElem(obj: any, idx: number, fn: CompiledFn, ip: number): any {
    if (Array.isArray(obj)) {
      if (idx >= obj.length) return this.trap("tuple index out of bounds", fn, ip);
      return obj[idx];
    }
    if (obj && typeof obj === "object") {
      if ("$v" in obj && Array.isArray(obj.a)) {
        if (idx >= obj.a.length) return this.trap("variant field index out of bounds", fn, ip);
        return obj.a[idx];
      }
      const key = String(idx);
      if (key in obj) return obj[key];
    }
    return this.trap("tuple index on a non-tuple value", fn, ip);
  }

  /** See `cast` in lower.ts. */
  cast(v: any, from: string, to: string, fn: CompiledFn, ip: number): any {
    if (from === "other") return toDisplay(v);
    if (to === "char") return v >= 0 && v <= 0x10ffff && (v < 0xd800 || v > 0xdfff) ? String.fromCodePoint(v) : this.trap(`${v} is not a char`, fn, ip);
    return from === "float" ? common.__nearest(v, INT_RANGES[to].lo, INT_RANGES[to].hi) : wrapInt(from === "bool" ? Number(v) : from === "char" ? v.codePointAt(0)! : v, to);
  }

  callNative(name: string, args: any[], fn: CompiledFn, ip: number): any {
    switch (name) {
      case "println": this.writeOut(common.__fmt(...args) + "\n"); return null;
      case "print": this.writeOut(common.__fmt(...args)); return null;
      case "eprintln": this.writeErr(common.__fmt(...args) + "\n"); return null;
      case "eprint": this.writeErr(common.__fmt(...args)); return null;
      case "input": {
        if (this.inputProvided) {
          if (this.inputPos < this.inputLines.length) return this.inputLines[this.inputPos++];
          return "";
        }
        return this.readLineLazy();
      }
      case "args": return [...(this.opts.args ?? [])];
      case "exit": throw new ExitSignal(typeof args[0] === "number" ? Math.trunc(args[0]) : 0);
      case "dom_mount": case "dom_set": case "dom_text": case "dom_value": case "dom_attr": case "dom_on": case "dom_remove": case "dom_append": case "web_fetch":
        return this.trap(name + "() requires a web/browser target (build with --target web or run hattele dev; use render_to_string for server-side HTML)", fn, ip);
      case "signal": return this.ht.signal(args[0]);
      case "state": return this.ht.state(args[0]);
      case "computed": return this.ht.computed(args[0]);
      case "effect": return this.ht.effect(args[0]);
      case "use_effect": return this.ht.useEffect(args[0]);
      case "batch": return this.ht.batch(args[0]);
      case "untracked": return this.ht.untracked(args[0]);
      case "el": return this.ht.el(args[0], args[1], args[2]);
      case "text": return this.ht.text(args[0]);
      case "fragment": return this.ht.fragment(args[0]);
      case "when": return this.ht.when(args[0], args[1]);
      case "on": return this.ht.on(args[0], args[1], args[2]);
      case "each": return this.ht.each(args[0], args[1]);
      case "each_keyed": return this.ht.eachKeyed(args[0], args[1], args[2]);
      case "field": return this.ht.field(args[0], args[1]);
      case "number_field": return this.ht.numberField(args[0], args[1]);
      case "checkbox": return this.ht.checkbox(args[0], args[1]);
      case "select_field": return this.ht.selectField(args[0], args[1], args[2]);
      case "ev_value": return this.ht.evValue(args[0]);
      case "ev_checked": return this.ht.evChecked(args[0]);
      case "ev_key": return this.ht.evKey(args[0]);
      case "ev_target": return this.ht.evTarget(args[0]);
      case "ev_prevent": return this.ht.evPrevent(args[0]);
      case "style": return this.ht.style(args[0]);
      case "scoped": return this.ht.scoped(args[0], args[1], args[2]);
      case "route": return this.ht.route(args[0], args[1]);
      case "router": return this.ht.router(args[0]);
      case "link": return this.ht.link(args[0], args[1], args[2]);
      case "navigate": return this.ht.navigate(args[0]);
      case "route_path": return this.ht.routePath();
      case "router_mode": return this.ht.routerMode(args[0]);
      case "query_fetch": return this.ht.queryFetch(args[0], args[1], args[2]);
      case "query_json": return this.ht.queryJson(args[0]);
      case "mount": case "hydrate": return null; // there is no page here: render_to_string shows the app
      case "render_to_string": return this.ht.renderToString(args[0]);
      case "channel_new": return { $t: "Chan", $ref: 1, ...makeChanShared() };
      case "chan_send": {
        const c = args[0];
        if (!c || typeof c !== "object" || c.$t !== "Chan") return this.trap("chan_send() expects a Chan from channel_new()", fn, ip);
        let bytes: Uint8Array;
        try { bytes = new TextEncoder().encode(JSON.stringify(chanEncode(args[1]))); }
        catch (e: any) { return this.trap(String(e?.message ?? e), fn, ip); }
        try { chanPush(c as ChanShared, bytes); } catch (e: any) { return this.trap(String(e?.message ?? e), fn, ip); }
        return null;
      }
      case "chan_recv": {
        const c = args[0];
        if (!c || typeof c !== "object" || c.$t !== "Chan") return this.trap("chan_recv() expects a Chan from channel_new()", fn, ip);
        const bytes = chanPop(c as ChanShared, -1);
        if (!bytes) return this.trap("chan_recv on closed channel", fn, ip);
        return chanDecode(JSON.parse(new TextDecoder().decode(bytes)));
      }
      case "chan_try_recv": {
        const c = args[0];
        if (!c || typeof c !== "object" || c.$t !== "Chan") return this.trap("chan_try_recv() expects a Chan from channel_new()", fn, ip);
        const bytes = chanPop(c as ChanShared, 0);
        return bytes ? makeVariant("Some", [chanDecode(JSON.parse(new TextDecoder().decode(bytes)))]) : makeVariant("None", []);
      }
      case "chan_recv_timeout": {
        const c = args[0];
        if (!c || typeof c !== "object" || c.$t !== "Chan") return this.trap("chan_recv_timeout() expects a Chan from channel_new()", fn, ip);
        const bytes = chanPop(c as ChanShared, Math.max(0, Math.trunc(Number(args[1]) || 0)));
        return bytes ? makeVariant("Some", [chanDecode(JSON.parse(new TextDecoder().decode(bytes)))]) : makeVariant("None", []);
      }
      case "chan_close": {
        const c = args[0];
        if (c && typeof c === "object" && c.$t === "Chan") {
          Atomics.store((c as ChanShared).hdr, 1, 1);
          Atomics.notify((c as ChanShared).hdr, 0);
        }
        return null;
      }
      case "spawn": {
        const cal = args[0];
        if (!cal || typeof cal !== "object" || !("$fn" in cal)) return this.trap("spawn() expects a closure", fn, ip);
        try { return makeVariant("Ok", [this.spawnWorker(cal)]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "thread_join": {
        const th = args[0];
        if (!th || typeof th !== "object" || th.$t !== "Thread") return this.trap("thread_join() expects a Thread from spawn()", fn, ip);
        const hdr: Int32Array = th.hdr;
        while (Atomics.load(hdr, 0) === 0) Atomics.wait(hdr, 0, 0, 50);
        const flag = Atomics.load(hdr, 0);
        const text = new TextDecoder().decode(new Uint8Array(th.sab, 16, hdr[1]));
        try { th.worker?.terminate?.(); } catch { /* ignore */ }
        if (flag === 2) return makeVariant("Err", [text]);
        try { return makeVariant("Ok", [chanDecode(JSON.parse(text))]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      // Here the work of a future is done when it is made.
      case "http_get_async": return { $t: "Future", $ref: 1, value: this.host.__http_get(args[0]) };
      case "http_post_async": return { $t: "Future", $ref: 1, value: this.host.__http_post(args[0], args[1], args[2]) };
      case "sleep_async": this.host.__sleep_ms(args[0]); return { $t: "Future", $ref: 1, value: 0 };
      case "serve": case "serve_ws": case "ws_connect": case "ws_send": case "ws_recv_async": case "ws_close":
        return this.trap(`${name}() requires the native backend — run with --native or build with --exe`, fn, ip);
      case "join_all": {
        const arr = args[0];
        if (!Array.isArray(arr)) return this.trap("join_all expects a Vec of futures", fn, ip);
        const vals = arr.map((f: any) => (f && typeof f === "object" && f.$t === "Future" ? f.value ?? null : f ?? null));
        return { $t: "Future", $ref: 1, value: vals };
      }
      case "py_call": case "py_run": case "npm_call": {
        const { lang, fields } = FOREIGN[name], { cmds, args: argv, env } = foreignCommands(lang);
        return this.host.__foreign(name, cmds, argv, env, Object.fromEntries(fields.map((f, i) => [f, args[i] ?? null])));
      }
      case "panic": return this.trap(toDisplay(args[0]), fn, ip);
      default: {
        const run = this.host["__" + name];
        if (!run) return this.trap(`unknown native \`${name}\``, fn, ip);
        try { return run(...args); } catch (e) { return this.failed(e, fn, ip); }
      }
    }
  }

  /** A method that only the value tells: of a type of the program, of a signal or query, or a built-in one. */
  callMethod(v: any, name: string, args: any[], fn: CompiledFn, ip: number): any {
    if (typeof v?.$ht === "string") return v[name](...args);
    const idx = v?.$t !== undefined ? this.bundle.methods[`${v.$t}::${name}`] : undefined;
    if (idx !== undefined) return { __callFn: idx, __args: [v, ...args], __upvals: [] };
    const shared = methodFn(common.__kind(v), name);
    return shared ? this.callShared(shared, [v, ...args], fn, ip) : this.trap(`no method \`${name}\` found for value of type ${vmTypeName(v)}`, fn, ip);
  }

  /** A built-in of src/common.ts; the program pays for the memory that it asks for. */
  private callShared(name: string, args: any[], fn: CompiledFn, ip: number): any {
    const s = SHARED.get(name)!;
    if (s.cost) {
      const cost = s.cost(args);
      if (cost > 0) this._alloc(cost, fn, ip); else if (cost < 0) this._free(-cost);
      s.count?.(this, cost);
    } else s.count?.(this, 0);
    if (s.closure) { const f = args.pop(); args.push((...xs: any[]) => this.invokeCallable(f, xs)); }
    try {
      switch (args.length) {
        case 1: return s.run(args[0]);
        case 2: return s.run(args[0], args[1]);
        default: return s.run(...args);
      }
    } catch (e) { return this.failed(e, fn, ip); }
  }
  /** What a built-in throws stops the program like any other trap. */
  private failed(e: any, fn: CompiledFn, ip: number): never {
    if (e instanceof VmTrap || e instanceof ExitSignal || (e instanceof RangeError && /call stack/.test(e.message))) throw e;
    return this.trap(String(e?.message ?? e), fn, ip);
  }

  run(): { value: any; stdout: string; stderr: string; exitCode: number } {
    try {
      const value = this.runMain();
      return { value, stdout: this.stdout, stderr: this.stderr, exitCode: 0 };
    } catch (e) {
      if (e instanceof ExitSignal) return { value: null, stdout: this.stdout, stderr: this.stderr, exitCode: e.code };
      if (e instanceof RangeError && /call stack/.test(e.message)) throw new VmTrap(TOO_DEEP);
      throw e;
    }
  }
}

/** An integer as type `to`, which may not have it: i8..u32 wrap at their width, u64 and usize at 2^53. */
export function wrapInt(n: number, to: string): number {
  switch (to) {
    case "i8": return (n << 24) >> 24;
    case "i16": return (n << 16) >> 16;
    case "i32": return n | 0;
    case "u8": return n & 255;
    case "u16": return n & 65535;
    case "u32": return n >>> 0;
    case "u64": case "usize": return n < 0 ? n + 2 ** 53 : n;
    default: return n;
  }
}
export function wrapToBits(n: number | bigint, typeName: string): number {
  const bits: Record<string, number> = { i8: 8, i16: 16, i32: 32, i64: 54, u8: 8, u16: 16, u32: 32, u64: 54, usize: 54, isize: 54, int: 54 };
  const signedMap: Record<string, boolean> = { i8: true, i16: true, i32: true, i64: true, u8: false, u16: false, u32: false, u64: false, usize: false, isize: true, int: true };
  const bitsN = bits[typeName] ?? 54;
  const mod = 1n << BigInt(bitsN);
  let r = (((typeof n === "bigint" ? n : BigInt(Math.trunc(n))) % mod) + mod) % mod;
  if (signedMap[typeName] && r >= (1n << BigInt(bitsN - 1))) r -= mod;
  return Number(r);
}

/** Changes whenever the bytecode does. */
const BUNDLE_FORMAT = 3;
export function serializeBundle(bundle: Bundle): string {
  // JSON has no text for infinities, NaN and -0
  const pack = (v: any) => typeof v === "number" && (!Number.isFinite(v) || Object.is(v, -0)) ? { $n: Object.is(v, -0) ? "-0" : String(v) } : v;
  const plain = {
    format: BUNDLE_FORMAT,
    main: bundle.main,
    structs: bundle.structs,
    methods: bundle.methods,
    release: bundle.release,
    source: bundle.source,
    functions: bundle.functions.map((f) => ({
      name: f.name, idx: f.idx, params: f.params, locals: f.locals,
      code: f.code, consts: f.consts.map(pack), lines: f.lines, upCount: f.upCount,
      contractRequires: f.contractRequires, contractEnsures: f.contractEnsures,
      isMain: f.isMain,
    })),
  };
  return JSON.stringify(plain);
}
export function deserializeBundle(json: string): Bundle {
  let plain: any;
  try { plain = JSON.parse(json); } catch { plain = null; }
  if (!Array.isArray(plain?.functions)) throw new Error("this is not a Hattele bytecode bundle");
  if (plain.format !== BUNDLE_FORMAT) throw new Error("this bundle was built by another version of Hattele: build it again from its source");
  for (const f of plain.functions) f.consts = f.consts.map((v: any) => v && typeof v === "object" && "$n" in v ? Number(v.$n) : v);
  return plain as Bundle;
}
