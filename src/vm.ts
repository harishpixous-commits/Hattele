// Hattele stack VM — executes compiler bytecode with frame arrays (no env objects),
// built-ins shared with the JavaScript backend (common.ts), checked arithmetic (debug) / wrapping (release),
// closure cells, and runtime contract checks in debug builds.

import { OP, type Bundle, type CompiledFn, I64_MIN, I64_MAX } from "./compiler.ts";
import { common, methodFn } from "./common.ts";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, readSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join as pathJoin } from "node:path";
import { createCipheriv, createDecipheriv, createHash, createHmac, pbkdf2Sync, randomBytes, timingSafeEqual } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { createRequire } from "node:module";
import { execFileSync, execSync, spawnSync } from "node:child_process";
import { FOREIGN, foreignCommands } from "./foreign.ts";
import { INT_RANGES } from "./checker.ts";
import { HtRuntime } from "./ht-runtime.ts";

export class VmTrap extends Error {
  line?: number;
  constructor(msg: string, line?: number) { super(msg); this.line = line; }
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
/** Values as parameters of a query. */
export const pgParamText = common.__pgParamText, myParamLiteral = common.__myParamLiteral, myInterpolate = common.__myInterpolate;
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
// JSON text of any value. `Json` variants stand for themselves; `Some(x)` is x and
// `None` is null; a struct or Map is an object, a HashSet or tuple an array; any
// other enum value is "Name", {"Name": x} or {"Name": [x, y]}.
/** The first integer inside nested arrays and options that is outside `r`. */
function misfit(v: any, r: { lo: number; hi: number }): number | null {
  if (typeof v === "number") return v < r.lo || v > r.hi ? v : null;
  const items = Array.isArray(v) ? v : v && v.$v === "Some" ? v.a : [];
  for (const x of items) { const bad = misfit(x, r); if (bad !== null) return bad; }
  return null;
}

// --- Quantum-resistant hash-based signatures (Lamport one-time signatures over SHA-256) ---
// Hash-based signatures rely only on collision/preimage resistance of SHA-256:
// Grover's algorithm merely halves effective security (256-bit hash ≈ 128-bit
// quantum security), unlike RSA/ECC which Shor's algorithm breaks outright.
// Lamport keys are ONE-TIME: never sign twice with the same private key.
/** Takes the same time wherever the two differ. */
function sameText(a: string, b: string): boolean { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); }
function sha256buf(data: Buffer): Buffer { return createHash("sha256").update(data).digest(); }
function lamportPrivParts(seed: Buffer): Buffer[] {
  const out: Buffer[] = [];
  for (let i = 0; i < 512; i++) {
    const ctr = Buffer.alloc(4);
    ctr.writeUInt32BE(i);
    out.push(sha256buf(Buffer.concat([seed, ctr])));
  }
  return out;
}
function lamportKeygen(seedHex: any): any {
  try {
    const seed = Buffer.from(String(seedHex ?? ""), "hex");
    if (seed.length !== 32) return makeVariant("Err", ["pq_keygen seed must be 32 bytes (64 hex chars) — use keygen_hex()"]);
    return makeVariant("Ok", [Buffer.concat(lamportPrivParts(seed)).toString("base64")]);
  } catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
}
function lamportPublic(privB64: any): any {
  try {
    const priv = Buffer.from(String(privB64 ?? ""), "base64");
    if (priv.length !== 512 * 32) return makeVariant("Err", ["invalid Lamport private key length"]);
    const pubs: Buffer[] = [];
    for (let i = 0; i < 512; i++) pubs.push(sha256buf(priv.subarray(i * 32, (i + 1) * 32)));
    return makeVariant("Ok", [Buffer.concat(pubs).toString("base64")]);
  } catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
}
function lamportSign(privB64: any, msg: any): any {
  try {
    const priv = Buffer.from(String(privB64 ?? ""), "base64");
    if (priv.length !== 512 * 32) return makeVariant("Err", ["invalid Lamport private key length"]);
    const digest = sha256buf(Buffer.from(String(msg ?? ""), "utf8"));
    const parts: Buffer[] = [];
    for (let i = 0; i < 256; i++) {
      const bit = (digest[i >> 3] >> (7 - (i & 7))) & 1;
      parts.push(priv.subarray((i * 2 + bit) * 32, (i * 2 + bit + 1) * 32));
    }
    return makeVariant("Ok", [Buffer.concat(parts).toString("base64")]);
  } catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
}
function lamportVerify(pubB64: any, msg: any, sigB64: any): boolean {
  try {
    const pub = Buffer.from(String(pubB64 ?? ""), "base64");
    const sig = Buffer.from(String(sigB64 ?? ""), "base64");
    if (pub.length !== 512 * 32 || sig.length !== 256 * 32) return false;
    const digest = sha256buf(Buffer.from(String(msg ?? ""), "utf8"));
    for (let i = 0; i < 256; i++) {
      const bit = (digest[i >> 3] >> (7 - (i & 7))) & 1;
      const revealed = sig.subarray(i * 32, (i + 1) * 32);
      const hashed = sha256buf(revealed);
      const expected = pub.subarray((i * 2 + bit) * 32, (i * 2 + bit + 1) * 32);
      if (!timingSafeEqual(hashed, expected)) return false;
    }
    return true;
  } catch { return false; }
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



// ---- smart memory allocation helpers (shared estimate used by arena accounting) ----

// ---- completeness-round pure helpers (mirrored in JS + Rust backends) ----
const LOG_LEVELS: Record<string, number> = { debug: 0, info: 1, warn: 2, error: 3 };
export function logThreshold(): number {
  const v = (process.env.HATTELE_LOG_LEVEL ?? "info").toLowerCase();
  return LOG_LEVELS[v] ?? 1;
}
export function logLine(level: string, msg: any): string | null {
  if ((LOG_LEVELS[level] ?? 1) < logThreshold()) return null;
  return JSON.stringify({ ts: common.__date_format_ms(Date.now()), level, msg: toDisplay(msg) }) + "\n";
}

// ---- synchronous blocking sockets via Bun FFI (winsock/libc) ----
// The VM is synchronous, so TCP/UDP/database wire protocols use real blocking
// socket syscalls through bun:ffi. Works on the Bun runtime (the CLI host);
// numeric IPv4 and "localhost" only (no DNS resolver on this layer).
interface SockLib {
  win: boolean; socket: any; connect: any; bind: any; listen: any; accept: any;
  send: any; recv: any; sendto: any; recvfrom: any; setsockopt: any; closeSock: any;
}
let _sockLib: SockLib | null | undefined;
export function loadSockLib(): SockLib | null {
  if (_sockLib !== undefined) return _sockLib;
  try {
    const req = createRequire(import.meta.url);
    const ffi: any = req("bun:ffi");
    const win = process.platform === "win32";
    const U = win ? "u64" : "i32";
    const defs: any = {
      socket: { args: ["i32", "i32", "i32"], returns: U },
      connect: { args: [U, "ptr", "i32"], returns: "i32" },
      bind: { args: [U, "ptr", "i32"], returns: "i32" },
      listen: { args: [U, "i32"], returns: "i32" },
      accept: { args: [U, "ptr", "ptr"], returns: U },
      send: { args: [U, "ptr", "i32", "i32"], returns: "i32" },
      recv: { args: [U, "ptr", "i32", "i32"], returns: "i32" },
      sendto: { args: [U, "ptr", "i32", "i32", "ptr", "i32"], returns: "i32" },
      recvfrom: { args: [U, "ptr", "i32", "i32", "ptr", "ptr"], returns: "i32" },
      setsockopt: { args: [U, "i32", "i32", "ptr", "i32"], returns: "i32" },
    };
    if (win) {
      defs.WSAStartup = { args: ["u16", "ptr"], returns: "i32" };
      defs.closesocket = { args: [U], returns: "i32" };
    } else {
      defs.close = { args: [U], returns: "i32" };
    }
    const libName = win ? "ws2_32.dll" : process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6";
    const lib = ffi.dlopen(libName, defs);
    if (win) lib.symbols.WSAStartup(0x0202, new Uint8Array(512));
    _sockLib = {
      win, socket: lib.symbols.socket, connect: lib.symbols.connect, bind: lib.symbols.bind,
      listen: lib.symbols.listen, accept: lib.symbols.accept, send: lib.symbols.send,
      recv: lib.symbols.recv, sendto: lib.symbols.sendto, recvfrom: lib.symbols.recvfrom,
      setsockopt: lib.symbols.setsockopt, closeSock: win ? lib.symbols.closesocket : lib.symbols.close,
    };
  } catch { _sockLib = null; }
  return _sockLib;
}
function needSockLib(): SockLib {
  const lib = loadSockLib();
  if (!lib) throw new Error("sockets require the Bun runtime (bun:ffi synchronous sockets)");
  return lib;
}
function sockInvalid(lib: SockLib, fd: any): boolean {
  return lib.win ? fd === 0xffffffffffffffffn : fd < 0;
}
export function ipv4Bytes(host: string): number[] {
  if (host === "localhost") return [127, 0, 0, 1];
  const parts = String(host).split(".");
  if (parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && parseInt(p, 10) <= 255)) return parts.map((p) => parseInt(p, 10));
  throw new Error(`cannot resolve host '${host}' on this backend (numeric IPv4 or localhost only)`);
}
export function sockaddrV4(host: string, port: number): Uint8Array {
  const b = new Uint8Array(16);
  const dv = new DataView(b.buffer);
  dv.setUint16(0, 2, true);
  dv.setUint16(2, common.__port(port), false);
  b.set(ipv4Bytes(host), 4);
  return b;
}
function sockCreate(lib: SockLib, type: number): any {
  const fd = lib.socket(2, type, 0);
  if (sockInvalid(lib, fd)) throw new Error("socket() failed");
  return fd;
}
export function sockConnect(host: string, port: number): any {
  const lib = needSockLib();
  const fd = sockCreate(lib, 1);
  try {
    if (lib.connect(fd, sockaddrV4(host, port), 16) !== 0) throw new Error(`connect failed: ${host}:${port}`);
  } catch (e) { try { lib.closeSock(fd); } catch { /* ignore */ } throw e; }
  return fd;
}
export function sockListen(port: number): any {
  const lib = needSockLib();
  const fd = sockCreate(lib, 1);
  try {
    const level = lib.win ? 0xffff : 1;
    lib.setsockopt(fd, level, 2, new Int32Array([1]), 4);
    if (lib.bind(fd, sockaddrV4("0.0.0.0", port), 16) !== 0) throw new Error(`bind failed on port ${port} (already in use?)`);
    if (lib.listen(fd, 16) !== 0) throw new Error(`listen failed on port ${port}`);
  } catch (e) { try { lib.closeSock(fd); } catch { /* ignore */ } throw e; }
  return fd;
}
export function sockAccept(lfd: any): any {
  const lib = needSockLib();
  const fd = lib.accept(lfd, null, null);
  if (sockInvalid(lib, fd)) throw new Error("accept failed");
  return fd;
}
export function sockSendAll(fd: any, bytes: Uint8Array): void {
  const lib = needSockLib();
  let off = 0;
  while (off < bytes.length) {
    const n = lib.send(fd, bytes.subarray(off), bytes.length - off, 0);
    if (n <= 0) throw new Error("send failed");
    off += n;
  }
}
export function sockRecv(fd: any, max: number): { data: Uint8Array; eof: boolean } {
  const lib = needSockLib();
  const buf = new Uint8Array(Math.max(1, max));
  const n = lib.recv(fd, buf, buf.length, 0);
  if (n > 0) return { data: buf.subarray(0, n), eof: false };
  if (n === 0) return { data: new Uint8Array(0), eof: true };
  throw new Error("recv failed");
}
export function sockClose(fd: any): void {
  try { needSockLib().closeSock(fd); } catch { /* ignore */ }
}
export function sockUdpBind(port: number): any {
  const lib = needSockLib();
  const fd = sockCreate(lib, 2);
  try {
    if (lib.bind(fd, sockaddrV4("0.0.0.0", port), 16) !== 0) throw new Error(`udp bind failed on port ${port} (already in use?)`);
  } catch (e) { try { lib.closeSock(fd); } catch { /* ignore */ } throw e; }
  return fd;
}
export function sockUdpSend(fd: any, host: string, port: number, bytes: Uint8Array): void {
  const lib = needSockLib();
  const n = lib.sendto(fd, bytes, bytes.length, 0, sockaddrV4(host, port), 16);
  if (n < 0) throw new Error(`udp send failed: ${host}:${port}`);
}
export function sockUdpRecvFrom(fd: any, max: number): { data: Uint8Array; host: string; port: number } {
  const lib = needSockLib();
  const buf = new Uint8Array(Math.max(1, max));
  const addr = new Uint8Array(16);
  const lenArr = new Int32Array([16]);
  const n = lib.recvfrom(fd, buf, buf.length, 0, addr, lenArr);
  if (n < 0) throw new Error("udp recv failed");
  const dv = new DataView(addr.buffer);
  return {
    data: buf.subarray(0, n),
    host: `${addr[4]}.${addr[5]}.${addr[6]}.${addr[7]}`,
    port: dv.getUint16(2, false),
  };
}
export class FdReader {
  private buf: Uint8Array = new Uint8Array(0);
  constructor(private fd: any) {}
  readExact(n: number): Uint8Array {
    while (this.buf.length < n) {
      const chunk = sockRecv(this.fd, Math.max(4096, n - this.buf.length));
      if (chunk.eof) throw new Error("unexpected EOF from server");
      const nb = new Uint8Array(this.buf.length + chunk.data.length);
      nb.set(this.buf, 0);
      nb.set(chunk.data, this.buf.length);
      this.buf = nb;
    }
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return new Uint8Array(out);
  }
}

// ---- PostgreSQL wire protocol (simple query, trust/cleartext/MD5/SCRAM-SHA-256) ----
export interface PgParams { host: string; port: number; user: string; password: string; database: string }
export function pgConnParams(s: string): PgParams {
  const p: PgParams = { host: "127.0.0.1", port: 5432, user: "postgres", password: "", database: "" };
  for (const tok of String(s).split(/\s+/)) {
    if (!tok) continue;
    const eq = tok.indexOf("=");
    if (eq <= 0) continue;
    const k = tok.slice(0, eq);
    const v = tok.slice(eq + 1);
    if (k === "host" || k === "user" || k === "password" || k === "dbname" || k === "database") (p as any)[k === "dbname" || k === "database" ? "database" : k] = v;
    else if (k === "port") p.port = parseInt(v, 10) || 5432;
  }
  if (!p.database) p.database = p.user;
  return p;
}
export function pgMd5Auth(password: string, user: string, salt: Uint8Array): string {
  const inner = createHash("md5").update(password + user).digest("hex");
  const outer = createHash("md5").update(Buffer.from(inner, "utf8")).update(Buffer.from(salt)).digest("hex");
  return "md5" + outer;
}
interface PgState { fd: any; reader: FdReader; user: string }
function pgSendMsg(fd: any, type: string, payload: Uint8Array): void {
  const head = new Uint8Array(5);
  head[0] = type.charCodeAt(0);
  new DataView(head.buffer).setUint32(1, payload.length + 4, false);
  const all = new Uint8Array(5 + payload.length);
  all.set(head, 0);
  all.set(payload, 5);
  sockSendAll(fd, all);
}
function pgReadMsg(reader: FdReader): { type: string; payload: Uint8Array } {
  const head = reader.readExact(5);
  const len = new DataView(head.buffer, head.byteOffset, 5).getUint32(1, false);
  if (len < 4 || len > 64 * 1024 * 1024) throw new Error("invalid PostgreSQL message length");
  return { type: String.fromCharCode(head[0]), payload: reader.readExact(len - 4) };
}
function pgErrText(payload: Uint8Array): string {
  const fields: Record<string, string> = {};
  let i = 0;
  while (i < payload.length && payload[i] !== 0) {
    const code = String.fromCharCode(payload[i]);
    const end = payload.indexOf(0, i + 1);
    fields[code] = Buffer.from(payload.subarray(i + 1, end)).toString("utf8");
    i = end + 1;
  }
  return fields.M ?? fields.S ?? "PostgreSQL error";
}
function cstrBytes(s: string): Uint8Array { return Buffer.from(s + "\0", "utf8"); }
function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}
export function pgConnect(host: string, port: number, user: string, password: string, database: string): PgState {
  const fd = sockConnect(host, port);
  const reader = new FdReader(fd);
  try {
    const params = concatBytes([cstrBytes("user"), cstrBytes(user), cstrBytes("database"), cstrBytes(database), new Uint8Array([0])]);
    const body = new Uint8Array(8 + params.length);
    const dv = new DataView(body.buffer);
    dv.setUint32(0, body.length, false);
    dv.setUint32(4, 196608, false);
    body.set(params, 8);
    sockSendAll(fd, body);
    let clientNonce = "";
    let clientFirstBare = "";
    let authMessage = "";
    let salted: Buffer | null = null;
    for (;;) {
      const msg = pgReadMsg(reader);
      if (msg.type === "R") {
        const code = new DataView(msg.payload.buffer, msg.payload.byteOffset, 4).getInt32(0, false);
        if (code === 0) continue;
        if (code === 3) { pgSendMsg(fd, "p", cstrBytes(password)); continue; }
        if (code === 5) { pgSendMsg(fd, "p", cstrBytes(pgMd5Auth(password, user, msg.payload.subarray(4, 8)))); continue; }
        if (code === 10) {
          clientNonce = randomBytes(18).toString("base64");
          const escUser = user.replace(/=/g, "=3D").replace(/,/g, "=2C");
          clientFirstBare = `n=${escUser},r=${clientNonce}`;
          const gs2 = `n,,${clientFirstBare}`;
          const mech = cstrBytes("SCRAM-SHA-256");
          const lenHead = new Uint8Array(4);
          new DataView(lenHead.buffer).setInt32(0, Buffer.byteLength(gs2), false);
          pgSendMsg(fd, "p", concatBytes([mech, lenHead, Buffer.from(gs2, "utf8")]));
          continue;
        }
        if (code === 11) {
          const serverFirst = Buffer.from(msg.payload.subarray(4)).toString("utf8");
          const parts: Record<string, string> = {};
          for (const kv of serverFirst.split(",")) { const eq = kv.indexOf("="); if (eq > 0) parts[kv.slice(0, eq)] = kv.slice(eq + 1); }
          const combined = parts.r ?? "";
          if (!combined.startsWith(clientNonce)) throw new Error("SCRAM server nonce mismatch");
          const iter = parseInt(parts.i ?? "4096", 10);
          salted = pbkdf2Sync(password, Buffer.from(parts.s ?? "", "base64"), iter, 32, "sha256");
          const hmac = (key: Buffer, data: string) => createHmac("sha256", key).update(data).digest();
          const clientKey = hmac(salted, "Client Key");
          const storedKey = createHash("sha256").update(clientKey).digest();
          const clientFinalNoProof = `c=biws,r=${combined}`;
          authMessage = `${clientFirstBare},${serverFirst},${clientFinalNoProof}`;
          const clientSig = hmac(storedKey, authMessage);
          const proof = Buffer.alloc(32);
          for (let i = 0; i < 32; i++) proof[i] = clientKey[i] ^ clientSig[i];
          pgSendMsg(fd, "p", Buffer.from(`${clientFinalNoProof},p=${proof.toString("base64")}`, "utf8"));
          continue;
        }
        if (code === 12) {
          if (!salted) throw new Error("SCRAM state error");
          const serverFinal = Buffer.from(msg.payload.subarray(4)).toString("utf8");
          const parts: Record<string, string> = {};
          for (const kv of serverFinal.split(",")) { const eq = kv.indexOf("="); if (eq > 0) parts[kv.slice(0, eq)] = kv.slice(eq + 1); }
          if (parts.e) throw new Error(`SCRAM authentication failed: ${parts.e}`);
          const serverKey = createHmac("sha256", salted).update("Server Key").digest();
          const expected = createHmac("sha256", serverKey).update(authMessage).digest("base64");
          if (parts.v !== expected) throw new Error("SCRAM server signature mismatch");
          continue;
        }
        throw new Error(`unsupported PostgreSQL authentication method ${code}`);
      } else if (msg.type === "E") {
        const text = pgErrText(msg.payload);
        // drain until ReadyForQuery
        for (;;) { const m2 = pgReadMsg(reader); if (m2.type === "Z") break; }
        throw new Error(text);
      } else if (msg.type === "Z") {
        return { fd, reader, user };
      }
      // S, K, N and others: ignore
    }
  } catch (e) {
    try { sockClose(fd); } catch { /* ignore */ }
    throw e;
  }
}
export function pgExtendedQuery(state: PgState, sql: string, params: any[]): { rows: Map<string, any>[]; affected: number } {
  const i16 = (n: number) => { const b = new Uint8Array(2); new DataView(b.buffer).setInt16(0, n, false); return b; };
  const i32 = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, n, false); return b; };
  pgSendMsg(state.fd, "P", concatBytes([cstrBytes(""), cstrBytes(sql), i16(0)]));
  const bindParts: Uint8Array[] = [cstrBytes(""), cstrBytes(""), i16(0), i16(params.length)];
  for (const p of params) {
    const t = pgParamText(p);
    if (t === null) bindParts.push(i32(-1));
    else { const bytes = Buffer.from(t, "utf8"); bindParts.push(i32(bytes.length), bytes); }
  }
  bindParts.push(i16(0));
  pgSendMsg(state.fd, "B", concatBytes(bindParts));
  pgSendMsg(state.fd, "D", concatBytes([new Uint8Array([0x50]), cstrBytes("")]));
  pgSendMsg(state.fd, "E", concatBytes([cstrBytes(""), i32(0)]));
  pgSendMsg(state.fd, "S", new Uint8Array(0));
  return pgCollectResults(state.reader);
}
export function pgSimpleQuery(state: PgState, sql: string): { rows: Map<string, any>[]; affected: number } {
  pgSendMsg(state.fd, "Q", cstrBytes(sql));
  return pgCollectResults(state.reader);
}
function pgCollectResults(reader: FdReader): { rows: Map<string, any>[]; affected: number } {
  let fields: string[] = [];
  const rows: Map<string, any>[] = [];
  let affected = 0;
  let errText = "";
  for (;;) {
    const msg = pgReadMsg(reader);
    if (msg.type === "T") {
      const dv = new DataView(msg.payload.buffer, msg.payload.byteOffset, msg.payload.length);
      const n = dv.getInt16(0, false);
      let off = 2;
      fields = [];
      for (let i = 0; i < n; i++) {
        const end = msg.payload.indexOf(0, off);
        fields.push(Buffer.from(msg.payload.subarray(off, end)).toString("utf8"));
        off = end + 1 + 18;
      }
    } else if (msg.type === "D") {
      const dv = new DataView(msg.payload.buffer, msg.payload.byteOffset, msg.payload.length);
      const n = dv.getInt16(0, false);
      let off = 2;
      const row = new Map<string, any>();
      for (let i = 0; i < n; i++) {
        const len = dv.getInt32(off, false); off += 4;
        if (len < 0) row.set(fields[i] ?? `col${i}`, makeVariant("Null", []));
        else { row.set(fields[i] ?? `col${i}`, makeVariant("Str", [Buffer.from(msg.payload.subarray(off, off + len)).toString("utf8")])); off += len; }
      }
      rows.push(row);
    } else if (msg.type === "C") {
      const tag = Buffer.from(msg.payload).toString("utf8").replace(/\0.*$/, "");
      const lastTok = tag.trim().split(/\s+/).pop() ?? "";
      const n = parseInt(lastTok, 10);
      affected = Number.isNaN(n) ? 0 : n;
    } else if (msg.type === "E") {
      errText = pgErrText(msg.payload);
    } else if (msg.type === "Z") {
      break;
    }
  }
  if (errText) throw new Error(errText);
  return { rows, affected };
}

// ---- MySQL text protocol (mysql_native_password + caching_sha2 fast path) ----
export function myAuthToken(plugin: string, password: string, scramble: Uint8Array): Uint8Array {
  if (!password) return new Uint8Array(0);
  const xor = (a: Buffer, b: Buffer) => { const o = Buffer.alloc(a.length); for (let i = 0; i < a.length; i++) o[i] = a[i] ^ b[i % b.length]; return o; };
  if (plugin === "caching_sha2_password") {
    const s1 = createHash("sha256").update(password).digest();
    const s2 = createHash("sha256").update(s1).digest();
    const s3 = createHash("sha256").update(s2).update(Buffer.from(scramble)).digest();
    return xor(s1, s3);
  }
  const s1 = createHash("sha1").update(password).digest();
  const s2 = createHash("sha1").update(s1).digest();
  const s3 = createHash("sha1").update(Buffer.from(scramble)).update(s2).digest();
  return xor(s1, s3);
}
function derReadTlv(buf: Uint8Array, off: number): { tag: number; start: number; end: number; next: number } {
  const tag = buf[off];
  let pos = off + 1;
  let len = buf[pos++];
  if (len & 0x80) {
    const nbytes = len & 0x7f;
    len = 0;
    for (let i = 0; i < nbytes; i++) len = (len << 8) | buf[pos++];
  }
  return { tag, start: pos, end: pos + len, next: pos + len };
}
export function parseRsaPublicKeyPem(pem: string): { n: bigint; e: bigint; k: number } {
  const b64 = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Buffer.from(b64, "base64");
  const bigintOf = (bytes: Uint8Array): bigint => {
    let b = bytes;
    while (b.length > 1 && b[0] === 0) b = b.subarray(1);
    let v = 0n;
    for (const x of b) v = (v << 8n) | BigInt(x);
    return v;
  };
  const outer = derReadTlv(der, 0);
  let off = outer.start;
  const algId = derReadTlv(der, off);
  off = algId.next;
  const bitStr = derReadTlv(der, off);
  const rsaDer = der.subarray(bitStr.start + 1, bitStr.end);
  const seq = derReadTlv(rsaDer, 0);
  let p = seq.start;
  const nTlv = derReadTlv(rsaDer, p);
  const n = bigintOf(rsaDer.subarray(nTlv.start, nTlv.end));
  p = nTlv.next;
  const eTlv = derReadTlv(rsaDer, p);
  const e = bigintOf(rsaDer.subarray(eTlv.start, eTlv.end));
  let k = 0;
  { let t = n; while (t > 0n) { k++; t >>= 8n; } }
  return { n, e, k: Math.max(1, k) };
}
export function rsaPkcs1v15Encrypt(msg: Uint8Array, n: bigint, e: bigint, k: number): Uint8Array {
  const psLen = k - msg.length - 3;
  if (psLen < 8) throw new Error("password too long for RSA public key");
  const padded = new Uint8Array(k);
  padded[1] = 0x02;
  for (let i = 0; i < psLen; i++) {
    let b = 0;
    while (b === 0) b = randomBytes(1)[0];
    padded[2 + i] = b;
  }
  padded[2 + psLen] = 0x00;
  padded.set(msg, 3 + psLen);
  let m = 0n;
  for (const x of padded) m = (m << 8n) | BigInt(x);
  let base = m % n;
  let exp = e;
  let result = 1n;
  while (exp > 0n) {
    if (exp & 1n) result = (result * base) % n;
    base = (base * base) % n;
    exp >>= 1n;
  }
  const out = new Uint8Array(k);
  let c = result;
  for (let i = k - 1; i >= 0; i--) { out[i] = Number(c & 0xffn); c >>= 8n; }
  return out;
}
export function myRsaToken(password: string, scramble: Uint8Array, pem: string): Uint8Array {
  const { n, e, k } = parseRsaPublicKeyPem(pem);
  const pw = Buffer.concat([Buffer.from(password, "utf8"), Buffer.from([0])]);
  const xored = new Uint8Array(pw.length);
  for (let i = 0; i < pw.length; i++) xored[i] = pw[i] ^ (scramble.length ? scramble[i % scramble.length] : 0);
  return rsaPkcs1v15Encrypt(xored, n, e, k);
}
interface MyState { fd: any; reader: FdReader }
function myReadPacket(reader: FdReader): Uint8Array {
  const chunks: Uint8Array[] = [];
  for (;;) {
    const head = reader.readExact(4);
    const len = head[0] | (head[1] << 8) | (head[2] << 16);
    const payload = reader.readExact(len);
    chunks.push(payload);
    if (len < 0xffffff) break;
  }
  return concatBytes(chunks);
}
function mySendPacket(fd: any, seq: number, payload: Uint8Array): void {
  const head = new Uint8Array(4);
  head[0] = payload.length & 0xff;
  head[1] = (payload.length >> 8) & 0xff;
  head[2] = (payload.length >> 16) & 0xff;
  head[3] = seq & 0xff;
  sockSendAll(fd, concatBytes([head, payload]));
}
function myErr(payload: Uint8Array): Error {
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.length);
  const code = dv.getUint16(1, true);
  const msg = Buffer.from(payload.subarray(9)).toString("utf8");
  return new Error(`MySQL error ${code}: ${msg}`);
}
function lenencRead(b: Uint8Array, off: number): { value: bigint | null; next: number } {
  const first = b[off];
  if (first < 0xfb) return { value: BigInt(first), next: off + 1 };
  if (first === 0xfb) return { value: null, next: off + 1 };
  if (first === 0xfc) return { value: BigInt(b[off + 1] | (b[off + 2] << 8)), next: off + 3 };
  if (first === 0xfd) return { value: BigInt(b[off + 1] | (b[off + 2] << 8) | (b[off + 3] << 16)), next: off + 4 };
  let v = 0n;
  for (let i = 0; i < 8; i++) v |= BigInt(b[off + 1 + i]) << BigInt(8 * i);
  return { value: v, next: off + 9 };
}
function lenencStr(b: Uint8Array, off: number): { value: string | null; next: number } {
  const { value, next } = lenencRead(b, off);
  if (value === null) return { value: null, next };
  const len = Number(value);
  return { value: Buffer.from(b.subarray(next, next + len)).toString("utf8"), next: next + len };
}
function lenencIntBytes(v: number): Uint8Array {
  if (v < 251) return new Uint8Array([v]);
  if (v < 65536) return new Uint8Array([0xfc, v & 0xff, (v >> 8) & 0xff]);
  if (v < 16777216) return new Uint8Array([0xfd, v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff]);
  const b = new Uint8Array(9);
  b[0] = 0xfe;
  let x = BigInt(v);
  for (let i = 0; i < 8; i++) { b[1 + i] = Number(x & 0xffn); x >>= 8n; }
  return b;
}
export function myConnect(host: string, port: number, user: string, password: string, database: string): MyState {
  const fd = sockConnect(host, port);
  const reader = new FdReader(fd);
  try {
    const greeting = myReadPacket(reader);
    if (greeting[0] === 0xff) throw myErr(greeting);
    let off = 1;
    const nul = greeting.indexOf(0, off);
    off = nul + 1 + 4;
    const part1 = greeting.subarray(off, off + 8);
    off += 8 + 1;
    const capLow = greeting[off] | (greeting[off + 1] << 8);
    void capLow;
    off += 2 + 1 + 2 + 2;
    const authLen = greeting[off];
    off += 1 + 10;
    const part2len = Math.max(13, authLen - 8);
    const part2raw = greeting.subarray(off, off + part2len);
    off += part2len;
    let plugin = "mysql_native_password";
    if (off < greeting.length) {
      const end = greeting.indexOf(0, off);
      const p = Buffer.from(greeting.subarray(off, end < 0 ? greeting.length : end)).toString("utf8");
      if (p) plugin = p;
    }
    void capLow;
    const scrambleEnd = part2raw.indexOf(0);
    const scramble = concatBytes([new Uint8Array(part1), new Uint8Array(scrambleEnd < 0 ? part2raw : part2raw.subarray(0, scrambleEnd))]);
    const doLogin = (pluginName: string, scr: Uint8Array, seq: number): Uint8Array => {
      const token = myAuthToken(pluginName, password, scr);
      const flags = 0x0200 | 0x8000 | 0x00080000 | (database ? 0x0008 : 0);
      const head = new Uint8Array(32);
      const dv = new DataView(head.buffer);
      dv.setUint32(0, flags, true);
      dv.setUint32(4, 1024 * 1024, true);
      head[8] = 33;
      const parts: Uint8Array[] = [head, cstrBytes(user), lenencIntBytes(token.length), token];
      if (database) parts.push(cstrBytes(database));
      parts.push(cstrBytes(pluginName));
      const payload = concatBytes(parts);
      mySendPacket(fd, seq, payload);
      return myReadPacket(reader);
    };
    let resp = doLogin(plugin, scramble, 1);
    let seq = 2;
    let curScramble: Uint8Array = new Uint8Array(scramble);
    let rsaKeyRequested = false;
    for (;;) {
      if (resp[0] === 0x00) return { fd, reader };
      if (resp[0] === 0xff) throw myErr(resp);
      if (resp[0] === 0xfe) {
        // auth switch request
        const end = resp.indexOf(0, 1);
        const newPlugin = Buffer.from(resp.subarray(1, end)).toString("utf8") || "mysql_native_password";
        let data = resp.subarray(end + 1);
        const dnul = data.indexOf(0);
        if (dnul >= 0) data = data.subarray(0, dnul);
        curScramble = new Uint8Array(data);
        const token = myAuthToken(newPlugin, password, new Uint8Array(data));
        mySendPacket(fd, seq, concatBytes([lenencIntBytes(token.length), token]));
        seq++;
        resp = myReadPacket(reader);
        continue;
      }
      if (resp[0] === 0x01 && resp[1] === 3) {
        // caching_sha2 fast-path success: next packet is OK
        resp = myReadPacket(reader);
        seq++;
        continue;
      }
      if (resp[0] === 0x01 && resp[1] === 4) {
        // caching_sha2 full authentication: request the server RSA public key, then send the XORed password RSA-encrypted (PKCS#1 v1.5).
        void rsaKeyRequested;
        mySendPacket(fd, seq, new Uint8Array([0x02]));
        seq++;
        const keyPkt = myReadPacket(reader);
        if (keyPkt[0] === 0xff) throw myErr(keyPkt);
        const pem = Buffer.from(keyPkt.subarray(1)).toString("utf8");
        const encrypted = myRsaToken(password, curScramble, pem);
        mySendPacket(fd, seq, encrypted);
        seq++;
        resp = myReadPacket(reader);
        continue;
      }
      throw new Error("unexpected MySQL handshake response");
    }
  } catch (e) {
    try { sockClose(fd); } catch { /* ignore */ }
    throw e;
  }
}
export function myTextQuery(state: MyState, sql: string): { rows: Map<string, any>[]; affected: number } {
  mySendPacket(state.fd, 0, concatBytes([new Uint8Array([0x03]), Buffer.from(sql, "utf8")]));
  let pkt = myReadPacket(state.reader);
  if (pkt[0] === 0xff) throw myErr(pkt);
  if (pkt[0] === 0x00) {
    const { value } = lenencRead(pkt, 1);
    return { rows: [], affected: value === null ? 0 : Number(value) };
  }
  const colCount = Number(lenencRead(pkt, 0).value ?? 0);
  const fields: string[] = [];
  for (let i = 0; i < colCount; i++) {
    const def = myReadPacket(state.reader);
    let off = 0;
    let name = "";
    for (let f = 0; f < 6; f++) {
      const { value, next } = lenencStr(def, off);
      off = next;
      if (f === 4) name = value ?? "";
    }
    fields.push(name);
  }
  // EOF after column definitions (unless deprecate-eof)
  pkt = myReadPacket(state.reader);
  if (pkt[0] === 0xff) throw myErr(pkt);
  const rows: Map<string, any>[] = [];
  for (;;) {
    pkt = myReadPacket(state.reader);
    if (pkt[0] === 0xff) throw myErr(pkt);
    if (pkt[0] === 0xfe && pkt.length < 9) break;
    if (pkt[0] === 0x00 && rows.length > 0 && pkt.length < 9 && colCount === 0) break;
    // A terminating OK packet in deprecate-eof mode also starts 0x00 but follows rows;
    // text rows never start with 0x00 as first lenenc length unless first column empty
    // and second byte... servers without CLIENT_DEPRECATE_EOF send EOF (0xfe), handled above.
    let off = 0;
    const row = new Map<string, any>();
    for (let c = 0; c < colCount; c++) {
      const { value, next } = lenencStr(pkt, off);
      off = next;
      row.set(fields[c] ?? `col${c}`, value === null ? makeVariant("Null", []) : makeVariant("Str", [value]));
    }
    rows.push(row);
  }
  return { rows, affected: rows.length };
}

// ---- math stdlib ----

// ---- UI rendering (HTML) + browser DOM builtins ----

const __browserOnlyMsgs: Record<string, string> = {
  dom_mount: "dom_mount()", dom_set: "dom_set()", dom_text: "dom_text()", dom_value: "dom_value()",
  dom_attr: "dom_attr()", dom_on: "dom_on()", dom_remove: "dom_remove()", dom_append: "dom_append()", web_fetch: "web_fetch()",
};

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
  mkdirSync(dir, { recursive: true });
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
    writeResult(2, String((err && err.message) || err));
  }
};
`;
  writeFileSync(p, code);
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
      try { n = readSync(0, chunk, 0, chunk.length, null); }
      catch { n = 0; }
      if (n <= 0) { this.stdinEof = true; continue; }
      this.stdinBuf = Buffer.concat([this.stdinBuf, chunk.subarray(0, n)]);
    }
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
    throw new VmTrap(msg + where, line);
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

  fdOf(v: any, want: string, fn: CompiledFn, ip: number): any {
    if (!v || typeof v !== "object" || v.$t !== want) return this.trap(`expected a ${want} value`, fn, ip);
    return v.fd;
  }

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
    if (this.opts.denyFs && ["read_file", "write_file", "list_dir", "mkdir", "remove_file", "path_exists", "is_dir", "file_response", "static_response", "read_bytes", "write_bytes", "append_file"].includes(name)) {
      return this.trap("capability denied: filesystem access blocked by --deny-fs", fn, ip);
    }
    if (this.opts.denyFsWrite && ["write_file", "mkdir", "remove_file", "write_bytes", "append_file"].includes(name)) {
      return this.trap("capability denied: filesystem writes blocked by --deny-fs-write", fn, ip);
    }
    if (this.opts.denyExec && (name === "run_command" || name in FOREIGN)) {
      return this.trap("capability denied: process execution blocked by --deny-exec", fn, ip);
    }
    if (this.opts.denyNet && ["http_get", "http_post", "tcp_connect", "tcp_listen", "tcp_accept", "tcp_send", "tcp_recv", "udp_bind", "udp_send", "udp_recv", "udp_recv_from", "pg_connect", "pg_query", "pg_exec", "pg_query_p", "pg_exec_p", "my_connect", "my_query", "my_exec", "my_query_p", "my_exec_p"].includes(name)) {
      return this.trap("capability denied: network access blocked by --deny-net", fn, ip);
    }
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
      case "jwt_sign": {
        const header = Buffer.from('{"alg":"HS256","typ":"JWT"}', "utf8").toString("base64url");
        const payload = Buffer.from(String(args[1] ?? ""), "utf8").toString("base64url");
        const data = `${header}.${payload}`;
        const sig = createHmac("sha256", String(args[0] ?? "")).update(data).digest().toString("base64url");
        return `${data}.${sig}`;
      }
      case "jwt_verify": {
        const [secret, token] = args, at = token.lastIndexOf(".");
        return common.__jwtIsHs256(token) && sameText(createHmac("sha256", secret).update(token.slice(0, at)).digest("base64url"), token.slice(at + 1));
      }
      case "log_debug": case "log_info": case "log_warn": case "log_error": {
        const line = logLine(name.slice(4), args[0]);
        if (line) this.writeErr(line);
        return null;
      }
      case "uuid_v4": {
        const b = randomBytes(16);
        b[6] = (b[6] & 0x0f) | 0x40;
        b[8] = (b[8] & 0x3f) | 0x80;
        const h = b.toString("hex");
        return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
      }
      case "tcp_connect": {
        try { return makeVariant("Ok", [{ $t: "Tcp", $ref: 1, fd: sockConnect(args[0], args[1]) }]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "tcp_listen": {
        try { return makeVariant("Ok", [{ $t: "TcpListener", $ref: 1, fd: sockListen(args[0]) }]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "tcp_accept": {
        const lfd = this.fdOf(args[0], "TcpListener", fn, ip);
        try { return makeVariant("Ok", [{ $t: "Tcp", $ref: 1, fd: sockAccept(lfd) }]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "tcp_send": {
        const fd = this.fdOf(args[0], "Tcp", fn, ip);
        const bytes = Buffer.from(String(args[1] ?? ""), "utf8");
        try { sockSendAll(fd, bytes); return makeVariant("Ok", [bytes.length]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "tcp_recv": {
        const fd = this.fdOf(args[0], "Tcp", fn, ip);
        const max = Math.max(1, Math.trunc(Number(args[1]) || 4096));
        try { const r = sockRecv(fd, max); return makeVariant("Ok", [Buffer.from(r.data).toString("utf8")]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "tcp_close": {
        const v = args[0];
        if (v && typeof v === "object" && (v.$t === "Tcp" || v.$t === "TcpListener" || v.$t === "Udp")) sockClose(v.fd);
        return null;
      }
      case "udp_bind": {
        try { return makeVariant("Ok", [{ $t: "Udp", $ref: 1, fd: sockUdpBind(args[0]) }]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "udp_send": {
        const fd = this.fdOf(args[0], "Udp", fn, ip);
        const bytes = Buffer.from(String(args[3] ?? ""), "utf8");
        try { sockUdpSend(fd, args[1], args[2], bytes); return makeVariant("Ok", [bytes.length]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "udp_recv": {
        const fd = this.fdOf(args[0], "Udp", fn, ip);
        try { const r = sockUdpRecvFrom(fd, Math.max(1, Math.trunc(Number(args[1]) || 4096))); return makeVariant("Ok", [Buffer.from(r.data).toString("utf8")]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "udp_recv_from": {
        const fd = this.fdOf(args[0], "Udp", fn, ip);
        try {
          const r = sockUdpRecvFrom(fd, Math.max(1, Math.trunc(Number(args[1]) || 4096)));
          const m = new Map<string, any>();
          m.set("data", makeVariant("Str", [Buffer.from(r.data).toString("utf8")]));
          m.set("host", makeVariant("Str", [r.host]));
          m.set("port", makeVariant("Num", [r.port]));
          return makeVariant("Ok", [m]);
        } catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "pg_connect": {
        try {
          const p = pgConnParams(String(args[0] ?? ""));
          return makeVariant("Ok", [{ $t: "Pg", $ref: 1, state: pgConnect(p.host, p.port, p.user, p.password, p.database) }]);
        } catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "pg_query": {
        const v = args[0];
        if (!v || typeof v !== "object" || v.$t !== "Pg") return this.trap("pg_query() expects a Pg connection from pg_connect()", fn, ip);
        try { return makeVariant("Ok", [pgSimpleQuery(v.state, String(args[1] ?? "")).rows]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "pg_exec": {
        const v = args[0];
        if (!v || typeof v !== "object" || v.$t !== "Pg") return this.trap("pg_exec() expects a Pg connection from pg_connect()", fn, ip);
        try { return makeVariant("Ok", [pgSimpleQuery(v.state, String(args[1] ?? "")).affected]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "pg_close": {
        const v = args[0];
        if (v && typeof v === "object" && v.$t === "Pg") {
          try { pgSendMsg(v.state.fd, "X", new Uint8Array(0)); } catch { /* ignore */ }
          sockClose(v.state.fd);
        }
        return null;
      }
      case "my_connect": {
        try {
          const raw = String(args[0] ?? "");
          const p = pgConnParams(raw);
          const hasDb = /\b(?:dbname|database)=/.test(raw);
          return makeVariant("Ok", [{ $t: "My", $ref: 1, state: myConnect(p.host, p.port === 5432 ? 3306 : p.port, p.user, p.password, hasDb ? p.database : "") }]);
        } catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "my_query": {
        const v = args[0];
        if (!v || typeof v !== "object" || v.$t !== "My") return this.trap("my_query() expects a My connection from my_connect()", fn, ip);
        try { return makeVariant("Ok", [myTextQuery(v.state, String(args[1] ?? "")).rows]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "my_exec": {
        const v = args[0];
        if (!v || typeof v !== "object" || v.$t !== "My") return this.trap("my_exec() expects a My connection from my_connect()", fn, ip);
        try { return makeVariant("Ok", [myTextQuery(v.state, String(args[1] ?? "")).affected]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "my_close": {
        const v = args[0];
        if (v && typeof v === "object" && v.$t === "My") {
          try { mySendPacket(v.state.fd, 0, new Uint8Array([0x01])); } catch { /* ignore */ }
          sockClose(v.state.fd);
        }
        return null;
      }
      case "pg_query_p": {
        const v = args[0];
        if (!v || typeof v !== "object" || v.$t !== "Pg") return this.trap("pg_query_p() expects a Pg connection from pg_connect()", fn, ip);
        try { return makeVariant("Ok", [pgExtendedQuery(v.state, String(args[1] ?? ""), Array.isArray(args[2]) ? args[2] : []).rows]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "pg_exec_p": {
        const v = args[0];
        if (!v || typeof v !== "object" || v.$t !== "Pg") return this.trap("pg_exec_p() expects a Pg connection from pg_connect()", fn, ip);
        try { return makeVariant("Ok", [pgExtendedQuery(v.state, String(args[1] ?? ""), Array.isArray(args[2]) ? args[2] : []).affected]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "my_query_p": {
        const v = args[0];
        if (!v || typeof v !== "object" || v.$t !== "My") return this.trap("my_query_p() expects a My connection from my_connect()", fn, ip);
        try { return makeVariant("Ok", [myTextQuery(v.state, myInterpolate(String(args[1] ?? ""), Array.isArray(args[2]) ? args[2] : [])).rows]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "my_exec_p": {
        const v = args[0];
        if (!v || typeof v !== "object" || v.$t !== "My") return this.trap("my_exec_p() expects a My connection from my_connect()", fn, ip);
        try { return makeVariant("Ok", [myTextQuery(v.state, myInterpolate(String(args[1] ?? ""), Array.isArray(args[2]) ? args[2] : [])).affected]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "dom_mount": case "dom_set": case "dom_text": case "dom_value": case "dom_attr": case "dom_on": case "dom_remove": case "dom_append": case "web_fetch":
        return this.trap(__browserOnlyMsgs[name] + " requires a web/browser target (build with --target web or run hattele dev; use render_to_string for server-side HTML)", fn, ip);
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
      case "http_get": {
        try { return makeVariant("Ok", [String(execFileSync("curl", common.__curlArgs(args[0], []), { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }))]); }
        catch (e: any) { return makeVariant("Err", [e?.stdout ? String(e.stdout) : String(e?.message ?? e)]); }
      }
      case "http_post": {
        try { return makeVariant("Ok", [String(execFileSync("curl", common.__postArgs(args[0], args[1], args[2]), { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }))]); }
        catch (e: any) { return makeVariant("Err", [e?.stdout ? String(e.stdout) : String(e?.message ?? e)]); }
      }
      case "http_get_async": {
        let r: any;
        try { r = makeVariant("Ok", [String(execFileSync("curl", common.__curlArgs(args[0], []), { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }))]); }
        catch (e: any) { r = makeVariant("Err", [e?.stdout ? String(e.stdout) : String(e?.message ?? e)]); }
        return { $t: "Future", $ref: 1, value: r };
      }
      case "http_post_async": {
        let r: any;
        try { r = makeVariant("Ok", [String(execFileSync("curl", common.__postArgs(args[0], args[1], args[2]), { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }))]); }
        catch (e: any) { r = makeVariant("Err", [e?.stdout ? String(e.stdout) : String(e?.message ?? e)]); }
        return { $t: "Future", $ref: 1, value: r };
      }
      case "env": return process.env[String(args[0] ?? "")] ?? "";
      case "env_or": { const v = process.env[String(args[0] ?? "")]; return v === undefined ? String(args[1] ?? "") : v; }
      case "time_ms": return Date.now();
      case "sleep_ms": { const end = Date.now() + Math.max(0, Number(args[0]) || 0); while (Date.now() < end) { /* busy-wait: VM is synchronous */ } return null; }
      case "random_i64": {
        const n = Number(args[0]);
        if (!Number.isInteger(n) || n <= 0) return this.trap("random_i64() expects a positive integer bound", fn, ip);
        return Math.floor(Math.random() * n);
      }
      case "read_file": {
        try { return makeVariant("Ok", [readFileSync(String(args[0] ?? ""), "utf8")]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "write_file": {
        try { writeFileSync(String(args[0] ?? ""), String(args[1] ?? "")); return makeVariant("Ok", [null]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "read_bytes": {
        try { return makeVariant("Ok", [[...readFileSync(String(args[0] ?? ""))]]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "write_bytes": {
        try {
          const bytes = Array.isArray(args[1]) ? args[1].map((n: any) => Number(n) & 0xff) : [];
          writeFileSync(String(args[0] ?? ""), Buffer.from(bytes));
          return makeVariant("Ok", [null]);
        } catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "append_file": {
        try { appendFileSync(String(args[0] ?? ""), String(args[1] ?? ""), "utf8"); return makeVariant("Ok", [null]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "serve": {
        return this.trap("serve() requires the native backend — run with --native or build with --exe", fn, ip);
      }
      case "sleep_async": {
        const end = Date.now() + Math.max(0, Number(args[0]) || 0);
        while (Date.now() < end) { /* eager future: VM executes async work at call time */ }
        return { $t: "Future", $ref: 1, value: 0 };
      }
      case "join_all": {
        const arr = args[0];
        if (!Array.isArray(arr)) return this.trap("join_all expects a Vec of futures", fn, ip);
        const vals = arr.map((f: any) => (f && typeof f === "object" && f.$t === "Future" ? f.value ?? null : f ?? null));
        return { $t: "Future", $ref: 1, value: vals };
      }
      case "db_open": case "db_exec": case "db_run": case "db_query": case "db_query_p": case "db_close": case "serve_ws": case "ws_connect": case "ws_send": case "ws_recv_async": case "ws_close": {
        return this.trap(`${name}() requires the native backend (synchronous SQLite via Bun) — run with --native or build with --exe`, fn, ip);
      }
      case "path_exists": return existsSync(String(args[0] ?? ""));
      case "is_dir": { try { return statSync(String(args[0] ?? "")).isDirectory(); } catch { return false; } }
      case "list_dir": {
        try { return makeVariant("Ok", [readdirSync(String(args[0] ?? "")).sort(common.__cmpStr)]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "mkdir": {
        try { mkdirSync(String(args[0] ?? ""), { recursive: true }); return makeVariant("Ok", [null]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "remove_file": {
        try { unlinkSync(String(args[0] ?? "")); return makeVariant("Ok", [null]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "set_env": try { common.__envPair(args[0], args[1]); } catch (e) { return this.failed(e, fn, ip); } process.env[args[0]] = args[1]; return null;
      case "now_iso": return new Date().toISOString();
      case "sha256_hex": return createHash("sha256").update(String(args[0] ?? "")).digest("hex");
      case "gzip_b64": return gzipSync(Buffer.from(String(args[0] ?? ""), "utf8")).toString("base64");
      case "gunzip_b64": {
        try { return makeVariant("Ok", [gunzipSync(Buffer.from(String(args[0] ?? ""), "base64")).toString("utf8")]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "py_call": case "py_run": case "npm_call": {
        const { lang, fields } = FOREIGN[name];
        const { cmds, args: argv, env } = foreignCommands(lang);
        const input = common.__json_stringify(Object.fromEntries(fields.map((f, i) => [f, args[i] ?? null])));
        for (const cmd of process.env[env] ? [process.env[env]!] : lang === "py" && process.platform === "win32" ? [...cmds].reverse() : cmds) {
          const r = spawnSync(cmd, argv, { input, encoding: "utf8", stdio: ["pipe", "pipe", "inherit"], maxBuffer: 1 << 30, windowsHide: true });
          const out = r.error ? "" : String(r.stdout ?? "");
          if (out[0] === "O") return common.__json_parse(out.slice(1));
          if (out[0] === "E") return makeVariant("Err", [out.slice(1)]);
        }
        return makeVariant("Err", [`${name}: could not run ${process.env[env] ?? cmds.join(" or ")}`]);
      }
      case "run_command": {
        try {
          const out = execSync(String(args[0] ?? ""), { encoding: "utf8" });
          return makeVariant("Ok", [String(out)]);
        } catch (e: any) {
          const errText = e?.stdout ? String(e.stdout) : "";
          return makeVariant("Err", [errText || String(e?.message ?? e)]);
        }
      }
      case "secure_compare": {
        return sameText(args[0], args[1]);
      }
      case "crypto_random_hex": {
        const n = Math.max(0, Math.trunc(Number(args[0]) || 0));
        return randomBytes(n).toString("hex");
      }
      case "keygen_hex": return randomBytes(32).toString("hex");
      case "hmac_sha256_hex": return createHmac("sha256", String(args[0] ?? "")).update(String(args[1] ?? "")).digest("hex");
      case "pbkdf2_hex": {
        const it = Math.max(1, Math.trunc(Number(args[2]) || 1));
        return pbkdf2Sync(String(args[0] ?? ""), String(args[1] ?? ""), it, 32, "sha256").toString("hex");
      }
      case "password_hash": {
        const salt = randomBytes(16);
        const iter = 210000;
        const h = pbkdf2Sync(String(args[0] ?? ""), salt, iter, 32, "sha256");
        return `pbkdf2$${iter}$${salt.toString("base64")}$${h.toString("base64")}`;
      }
      case "password_verify": {
        try {
          const parts = common.__passwordParts(args[1]);
          return !!parts && timingSafeEqual(parts[2], pbkdf2Sync(args[0], parts[1], parts[0], 32, "sha256"));
        } catch { return false; }
      }
      case "aes_gcm_encrypt": {
        try {
          const key = Buffer.from(String(args[0] ?? ""), "hex");
          if (key.length !== 32) return makeVariant("Err", ["aes_gcm key must be 32 bytes (64 hex chars) — use keygen_hex()"]);
          const iv = randomBytes(12);
          const c = createCipheriv("aes-256-gcm", key, iv);
          const enc = Buffer.concat([c.update(String(args[1] ?? ""), "utf8"), c.final()]);
          return makeVariant("Ok", [Buffer.concat([iv, c.getAuthTag(), enc]).toString("base64")]);
        } catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "aes_gcm_decrypt": {
        try {
          const key = Buffer.from(String(args[0] ?? ""), "hex");
          if (key.length !== 32) return makeVariant("Err", ["aes_gcm key must be 32 bytes (64 hex chars)"]);
          const data = Buffer.from(String(args[1] ?? ""), "base64");
          if (data.length < 28) return makeVariant("Err", ["ciphertext too short"]);
          const d = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
          d.setAuthTag(data.subarray(12, 28));
          const plain = Buffer.concat([d.update(data.subarray(28)), d.final()]).toString("utf8");
          return makeVariant("Ok", [plain]);
        } catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "pq_keygen": return lamportKeygen(args[0]);
      case "pq_public": return lamportPublic(args[0]);
      case "pq_sign": return lamportSign(args[0], args[1]);
      case "pq_verify": return lamportVerify(args[0], args[1], args[2]);
      case "static_response": {
        const dir = String(args[0] ?? "");
        const rawPath = String(args[1] ?? "");
        const clean = rawPath.split(/[\\/]+/).filter((seg) => seg !== "" && seg !== "." && seg !== "..").join("/");
        const candidate = clean ? pathJoin(dir, clean) : pathJoin(dir, "index.html");
        const types: Record<string, string> = { html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8", json: "application/json", svg: "image/svg+xml", ico: "image/x-icon", txt: "text/plain; charset=utf-8", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", woff2: "font/woff2" };
        const ctFor = (p: string) => types[p.slice(p.lastIndexOf(".") + 1).toLowerCase()] ?? "application/octet-stream";
        try {
          if (existsSync(candidate) && statSync(candidate).isFile()) {
            return common.__response(200, readFileSync(candidate, "utf8"), ctFor(candidate));
          }
        } catch { /* fall through to SPA index */ }
        try {
          const indexPath = pathJoin(dir, "index.html");
          return common.__response(200, readFileSync(indexPath, "utf8"), ctFor(indexPath));
        } catch {
          return common.__response(404, "not found: " + rawPath, "text/plain; charset=utf-8");
        }
      }
      case "file_response": {
        const p = String(args[0] ?? "");
        const ext = p.slice(p.lastIndexOf(".") + 1).toLowerCase();
        const types: Record<string, string> = { html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8", json: "application/json", svg: "image/svg+xml", ico: "image/x-icon", txt: "text/plain; charset=utf-8", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", woff2: "font/woff2" };
        try {
          const body = readFileSync(p, "utf8");
          return common.__response(200, body, types[ext] ?? "application/octet-stream");
        } catch {
          return common.__response(404, "not found: " + p, "text/plain; charset=utf-8");
        }
      }
      case "panic": return this.trap(toDisplay(args[0]), fn, ip);
      default: return this.trap(`unknown native \`${name}\``, fn, ip);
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
