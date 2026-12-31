// Hattele stack VM — executes compiler bytecode with frame arrays (no env objects),
// inline native-method dispatch, checked arithmetic (debug) / wrapping (release),
// closure cells, and runtime contract checks in debug builds.

import { OP, NATIVES, type Bundle, type CompiledFn, I64_MIN, I64_MAX } from "./compiler.ts";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, readSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join as pathJoin } from "node:path";
import { createCipheriv, createDecipheriv, createHash, createHmac, pbkdf2Sync, randomBytes, timingSafeEqual } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { createRequire } from "node:module";
import { execFileSync, execSync, spawnSync } from "node:child_process";
import { FOREIGN, foreignCommands } from "./foreign.ts";
import { INT_RANGES } from "./checker.ts";
import { HtRuntime } from "./ht-runtime.ts";
import { runModelCheck, runProperty } from "./checklib.ts";

export class VmTrap extends Error {
  line?: number;
  frames?: { fn: string; line: number }[];
  constructor(msg: string, line?: number) { super(msg); this.line = line; }
}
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
  backtrace?: boolean;
}

interface Frame {
  fn: CompiledFn; ip: number; locals: any[]; stack: any[]; upvals: any[];
  callArgs: any[];
}

export function toResponseObj(v: any): any {
  if (v && typeof v === "object" && v.$t === "Response") return v;
  return { $t: "Response", status: 200, body: v === undefined || v === null ? "" : String(v), contentType: "text/plain; charset=utf-8", headers: {} };
}
export function makeVariant(name: string, a: any[]): any {
  return { $v: name, a };
}
export function toJsonValue(v: any): any {
  if (v === null || v === undefined) return makeVariant("Null", []);
  if (typeof v === "boolean") return makeVariant("Bool", [v]);
  if (typeof v === "number") return makeVariant("Num", [v]);
  if (typeof v === "string") return makeVariant("Str", [v]);
  if (Array.isArray(v)) return makeVariant("Arr", [v.map(toJsonValue)]);
  if (typeof v === "object") {
    const m = new Map<string, any>();
    for (const k of Object.keys(v)) m.set(k, toJsonValue(v[k]));
    return makeVariant("Obj", [m]);
  }
  return makeVariant("Null", []);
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
export function jsonText(v: any): string {
  if (v === null || v === undefined || typeof v === "function") return "null";
  if (typeof v === "bigint") return String(v);
  if (typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return "[" + v.map((x: any) => jsonText(x)).join(",") + "]";
  if (v instanceof Set) return "[" + [...v].map((x: any) => jsonText(x)).join(",") + "]";
  if (v instanceof Map) return "{" + [...v].map((e) => JSON.stringify(String(e[0])) + ":" + jsonText(e[1])).join(",") + "}";
  if ("$v" in v) {
    const a = v.a ?? [];
    switch (v.$v) {
      case "Null": case "None": return "null";
      case "Bool": case "Num": case "Str": case "Arr": case "Obj": case "Some": return jsonText(a[0]);
    }
    const tag = JSON.stringify(v.$v);
    return a.length === 0 ? tag : "{" + tag + ":" + (a.length === 1 ? jsonText(a[0]) : jsonText(a)) + "}";
  }
  return "{" + Object.keys(v).filter((k) => k !== "$t").map((k) => JSON.stringify(k) + ":" + jsonText(v[k])).join(",") + "}";
}
export function fromJsonValue(v: any): any {
  if (v && typeof v === "object" && "$v" in v) {
    switch (v.$v) {
      case "Null": return null;
      case "Bool": case "Num": case "Str": return v.a?.[0] ?? null;
      case "Arr": return (v.a?.[0] ?? []).map(fromJsonValue);
      case "Obj": {
        const out: any = {};
        const m = v.a?.[0];
        if (m instanceof Map) { for (const [k, val] of m) out[String(k)] = fromJsonValue(val); }
        else if (m && typeof m === "object") { for (const k of Object.keys(m)) out[k] = fromJsonValue(m[k]); }
        return out;
      }
      default: return null;
    }
  }
  return v ?? null;
}
export function isVariant(v: any, name?: string): boolean {
  return !!v && typeof v === "object" && "$v" in v && (name === undefined || v.$v === name);
}
export function isErrVariant(v: any): boolean { return isVariant(v, "Err"); }
export function isNoneVariant(v: any): boolean { return isVariant(v, "None"); }

// --- Quantum-resistant hash-based signatures (Lamport one-time signatures over SHA-256) ---
// Hash-based signatures rely only on collision/preimage resistance of SHA-256:
// Grover's algorithm merely halves effective security (256-bit hash ≈ 128-bit
// quantum security), unlike RSA/ECC which Shor's algorithm breaks outright.
// Lamport keys are ONE-TIME: never sign twice with the same private key.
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

export function eqVal(a: any, b: any): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null || typeof a !== "object") return false;
  const aa = Array.isArray(a), bb = Array.isArray(b);
  if (aa || bb) {
    if (!aa || !bb || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!eqVal(a[i], b[i])) return false;
    return true;
  }
  if (a instanceof Set || b instanceof Set) {
    if (!(a instanceof Set && b instanceof Set) || a.size !== b.size) return false;
    for (const x of a) {
      let found = false;
      for (const y of b) if (eqVal(x, y)) { found = true; break; }
      if (!found) return false;
    }
    return true;
  }
  if (a instanceof Map || b instanceof Map) {
    if (!(a instanceof Map && b instanceof Map) || a.size !== b.size) return false;
    for (const [k, v] of a) {
      if (b.has(k) && eqVal(v, b.get(k))) continue;
      let found = false;
      for (const [k2, v2] of b) if (eqVal(k, k2) && eqVal(v, v2)) { found = true; break; }
      if (!found) return false;
    }
    return true;
  }
  const ka = Object.keys(a).filter((k) => k !== "$t" || true);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!(k in b)) return false;
    if (!eqVal(a[k], b[k])) return false;
  }
  return true;
}

export function wrapI64(v: number): number {
  if (!Number.isInteger(v)) return v;
  const MOD = 2 ** 54;
  let r = v % MOD;
  if (r > I64_MAX) r -= MOD;
  else if (r < -(2 ** 53)) r += MOD;
  return r;
}

export function toDisplay(v: any): string {
  if (v === null || v === undefined) return "()";
  if (typeof v === "string") return v;
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") return String(v);
  if (v instanceof Map) return `{${[...v.entries()].map(([k, val]) => `${toDisplayDebug(k)}: ${toDisplayDebug(val)}`).join(", ")}}`;
  if (v instanceof Set) return `{${[...v].map(toDisplayDebug).join(", ")}}`;
  if (Array.isArray(v)) return `[${v.map(toDisplayDebug).join(", ")}]`;
  if (typeof v === "object") {
    if ("$fn" in v) return "<closure>";
    if ("$v" in v) {
      const fields = Object.keys(v).filter((k) => k !== "$v" && k !== "a");
      if (fields.length) return `${v.$v} { ${fields.map((k) => `${k}: ${toDisplayDebug(v[k])}`).join(", ")} }`;
      if (v.a && v.a.length) return `${v.$v}(${v.a.map(toDisplayDebug).join(", ")})`;
      return v.$v;
    }
    if ("v" in v && Object.keys(v).length === 1 && ("$cell" in v || true) && v.$cell === true) return toDisplayDebug(v.v);
    const name = v.$t ?? "value";
    const fields = Object.keys(v).filter((k) => k !== "$t");
    if (!fields.length) return `${name} {{}}`.replace("{{}}", "{}");
    return `${name} { ${fields.map((k) => `${k}: ${toDisplayDebug(v[k])}`).join(", ")} }`;
  }
  return String(v);
}
function toDisplayDebug(v: any): string {
  if (typeof v === "string") return JSON.stringify(v);
  return toDisplay(v);
}

export function formatHattele(fmt: string, args: any[]): string {
  let out = "";
  let argi = 0;
  let i = 0;
  const n = fmt.length;
  while (i < n) {
    const ch = fmt[i];
    if (ch === "{") {
      if (fmt[i + 1] === "{") { out += "{"; i += 2; continue; }
      const close = fmt.indexOf("}", i);
      if (close < 0) { out += ch; i++; continue; }
      const spec = fmt.slice(i + 1, close);
      const val = args[argi++];
      let text = spec.includes("?") ? toDisplayDebug(val) : toDisplay(val);
      let body = spec.replace(/^[A-Za-z0-9_]*/, "");
      body = body.replace(/^:/, "");
      if (body.startsWith(".")) body = body.slice(1);
      const precMatch = body.match(/^(\d+)?/);
      let width = 0, fillNeg = false;
      // parse spec after optional precision/fill/alignment like {:.2} {:<8} {:>5} {:05}
      const m = spec.match(/^(?:[A-Za-z0-9_]*)?(?::(.*))?$/);
      const inner = m?.[1] ?? "";
      let prec: number | null = null;
      let align = "";
      let w = 0;
      let s = inner;
      if (s.startsWith(".")) {
        const mm = s.match(/^\.(\d+)(.*)$/);
        if (mm) { prec = parseInt(mm[1], 10); s = mm[2]; }
      }
      if (s && (s[0] === "<" || s[0] === ">" || s[0] === "^")) { align = s[0]; s = s.slice(1); }
      if (s && /^\d+$/.test(s)) w = parseInt(s, 10);
      if (prec !== null && typeof val === "number") text = val.toFixed(prec);
      else if (prec !== null && typeof val === "string") text = text.slice(0, prec);
      void precMatch; void width; void fillNeg;
      if (w > 0 && [...text].length < w) {
        const pad = w - [...text].length;
        if (align === "<") text = text + " ".repeat(pad);
        else if (align === "^") {
          const l = Math.floor(pad / 2);
          text = " ".repeat(l) + text + " ".repeat(pad - l);
        } else text = " ".repeat(pad) + text;
      }
      out += text;
      i = close + 1;
      continue;
    }
    if (ch === "}" && fmt[i + 1] === "}") { out += "}"; i += 2; continue; }
    out += ch;
    i++;
  }
  return out;
}

// ---- smart memory allocation helpers (shared estimate used by arena accounting) ----
export function estBytes(v: any): number {
  if (typeof v === "string") return 16 + 2 * [...v].length;
  if (Array.isArray(v)) return 32 + 16 * v.length;
  if (v instanceof Map) return 64 + 16 * v.size;
  if (v && typeof v === "object") return 64 + 16 * Object.keys(v).length;
  return 16;
}
export function setVecCap(v: any, cap: number): void {
  try { Object.defineProperty(v, "__hatteleCap", { value: Math.max(0, Math.trunc(cap) || 0), writable: true, configurable: true, enumerable: false }); }
  catch { /* frozen/non-extensible: capacity hint dropped */ }
}
export function getVecCap(v: any): number {
  if (Array.isArray(v)) return typeof (v as any).__hatteleCap === "number" ? (v as any).__hatteleCap : v.length;
  if (v instanceof Map) return typeof (v as any).__hatteleCap === "number" ? (v as any).__hatteleCap : v.size;
  if (typeof v === "string") return [...v].length;
  return 0;
}

// ---- completeness-round pure helpers (mirrored in JS + Rust backends) ----
export function floorDiv(a: number, b: number): number { return Math.floor(a / b); }
export function daysFromCivil(y0: number, m: number, d: number): number {
  const y = m <= 2 ? y0 - 1 : y0;
  const era = floorDiv(y, 400);
  const yoe = y - era * 400;
  const doy = floorDiv(153 * (m > 2 ? m - 3 : m + 9) + 2, 5) + d - 1;
  const doe = yoe * 365 + floorDiv(yoe, 4) - floorDiv(yoe, 100) + doy;
  return era * 146097 + doe - 719468;
}
export function civilFromDays(z0: number): [number, number, number] {
  const z = z0 + 719468;
  const era = floorDiv(z, 146097);
  const doe = z - era * 146097;
  const yoe = floorDiv(doe - floorDiv(doe, 1460) + floorDiv(doe, 36524) - floorDiv(doe, 146096), 365);
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + floorDiv(yoe, 4) - floorDiv(yoe, 100));
  const mp = floorDiv(5 * doy + 2, 153);
  const d = doy - floorDiv(153 * mp + 2, 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  return [m <= 2 ? y + 1 : y, m, d];
}
function isLeapY(y: number): boolean { return y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0); }
export function parseDateMs(s: string): number {
  const m = String(s).trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?\s*(Z|[+-]\d{2}:?\d{2})?)?$/);
  if (!m) throw new Error(`invalid ISO date: ${s}`);
  const y = +m[1], mo = +m[2], d = +m[3];
  const dim = [31, isLeapY(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
  if (mo < 1 || mo > 12 || d < 1 || d > dim) throw new Error(`invalid calendar date: ${s}`);
  const hh = m[4] ? +m[4] : 0, mi = m[5] ? +m[5] : 0, ss = m[6] ? +m[6] : 0;
  const frac = m[7] ? +m[7].padEnd(3, "0") : 0;
  if (hh > 23 || mi > 59 || ss > 59) throw new Error(`invalid time of day: ${s}`);
  let offsetMin = 0;
  const tz = m[8];
  if (tz && tz !== "Z") {
    const sign = tz[0] === "-" ? -1 : 1;
    const digits = tz.slice(1).replace(":", "");
    offsetMin = sign * (+digits.slice(0, 2) * 60 + +digits.slice(2, 4));
  }
  return daysFromCivil(y, mo, d) * 86400000 + ((hh * 60 + mi) * 60 + ss) * 1000 + frac - offsetMin * 60000;
}
export function formatDateMs(ms: number): string {
  const days = floorDiv(ms, 86400000);
  let rem = ms - days * 86400000;
  const [y, mo, d] = civilFromDays(days);
  const hh = floorDiv(rem, 3600000); rem -= hh * 3600000;
  const mi = floorDiv(rem, 60000); rem -= mi * 60000;
  const ss = floorDiv(rem, 1000); rem -= ss * 1000;
  const p2 = (n: number) => String(n).padStart(2, "0");
  const base = `${String(y).padStart(4, "0")}-${p2(mo)}-${p2(d)}T${p2(hh)}:${p2(mi)}:${p2(ss)}`;
  return rem ? `${base}.${String(rem).padStart(3, "0")}Z` : `${base}Z`;
}
export function moneyParseCents(s: string): number {
  const t = String(s).trim().replace(/,/g, "");
  const m = t.match(/^(-?)(\d+)(?:\.(\d{1,2}))?$/);
  if (!m) throw new Error(`invalid money amount: ${s}`);
  const cents = parseInt(m[2], 10) * 100 + (m[3] ? parseInt(m[3].padEnd(2, "0"), 10) : 0);
  return m[1] === "-" ? -cents : cents;
}
export function moneyFormatCents(cents: number): string {
  const neg = cents < 0;
  const abs = Math.abs(Math.trunc(cents));
  const dollars = String(floorDiv(abs, 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${neg ? "-" : ""}${dollars}.${String(abs % 100).padStart(2, "0")}`;
}
export function urlEncodeStr(s: string): string {
  let out = "";
  for (const b of Buffer.from(String(s), "utf8")) {
    const unreserved = (b >= 65 && b <= 90) || (b >= 97 && b <= 122) || (b >= 48 && b <= 57) || b === 45 || b === 95 || b === 46 || b === 126;
    out += unreserved ? String.fromCharCode(b) : "%" + b.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}
export function urlDecodeStr(s: string): string {
  const bytes: number[] = [];
  const str = String(s);
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "%" && /^[0-9A-Fa-f]{2}$/.test(str.slice(i + 1, i + 3))) {
      bytes.push(parseInt(str.slice(i + 1, i + 3), 16));
      i += 2;
    } else if (ch === "+") bytes.push(32);
    else for (const b of Buffer.from(ch, "utf8")) bytes.push(b);
  }
  return Buffer.from(bytes).toString("utf8");
}
export function parseQueryStr(q: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const pair of String(q).split("&")) {
    if (!pair) continue;
    const eq = pair.indexOf("=");
    if (eq < 0) m.set(urlDecodeStr(pair), "");
    else m.set(urlDecodeStr(pair.slice(0, eq)), urlDecodeStr(pair.slice(eq + 1)));
  }
  return m;
}
export function buildQueryStr(m: Map<any, any>): string {
  const keys = [...m.keys()].map((k) => String(k)).sort();
  return keys.map((k) => `${urlEncodeStr(k)}=${urlEncodeStr(String(m.get(k) ?? m.get(keys.find((x) => String(x) === k)) ?? ""))}`).join("&");
}
export function csvParseText(text: string): string[][] {
  const chars = [...String(text)];
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQ = false;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (inQ) {
      if (ch === '"') {
        if (chars[i + 1] === '"') { field += '"'; i++; }
        else inQ = false;
      } else field += ch;
    } else if (ch === '"' && field === "") inQ = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
    else if (ch === "\r") {
      if (chars[i + 1] !== "\n") { row.push(field); rows.push(row); row = []; field = ""; }
    } else field += ch;
  }
  if (inQ) throw new Error("unterminated quoted CSV field");
  if (field !== "" || row.length > 0) { row.push(field); rows.push(row); }
  return rows;
}
export function csvBuildText(rows: string[][]): string {
  const esc = (f: string) => /[",\n\r]/.test(f) ? '"' + f.replace(/"/g, '""') + '"' : f;
  return rows.map((r) => r.map(esc).join(",")).join("\n");
}
export function parseCookiesStr(h: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const part of String(h).split(";")) {
    const seg = part.trim();
    const eq = seg.indexOf("=");
    if (eq <= 0) continue;
    m.set(seg.slice(0, eq).trim(), seg.slice(eq + 1).trim());
  }
  return m;
}
export function flagHas(list: string[], name: string): boolean {
  return list.some((t) => t === name || t.startsWith(name + "="));
}
export function flagValueOf(list: string[], name: string, fallback: string): string {
  const exact = list.indexOf(name);
  if (exact >= 0) return exact + 1 < list.length ? list[exact + 1] : fallback;
  const pref = list.find((t) => t.startsWith(name + "="));
  return pref !== undefined ? pref.slice(name.length + 1) : fallback;
}
export function positionalArgs(list: string[]): string[] {
  const out: string[] = [];
  let afterDD = false;
  for (let i = 0; i < list.length; i++) {
    const t = list[i];
    if (afterDD) { out.push(t); continue; }
    if (t === "--") { afterDD = true; continue; }
    if (t.startsWith("-") && t !== "-") {
      if (!t.includes("=") && i + 1 < list.length && !list[i + 1].startsWith("-")) i++;
      continue;
    }
    out.push(t);
  }
  return out;
}
const LOG_LEVELS: Record<string, number> = { debug: 0, info: 1, warn: 2, error: 3 };
export function logThreshold(): number {
  const v = (process.env.HATTELE_LOG_LEVEL ?? "info").toLowerCase();
  return LOG_LEVELS[v] ?? 1;
}
export function logLine(level: string, msg: any): string | null {
  if ((LOG_LEVELS[level] ?? 1) < logThreshold()) return null;
  return JSON.stringify({ ts: formatDateMs(Date.now()), level, msg: String(msg ?? "") }) + "\n";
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
  dv.setUint16(2, port & 0xffff, false);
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
export function parseMultipart(body: string, boundary: string): Map<string, string>[] {
  const delim = "--" + boundary;
  const text = String(body ?? "");
  const out: Map<string, string>[] = [];
  const segments = text.split(delim);
  for (let i = 1; i < segments.length; i++) {
    let seg = segments[i];
    if (seg.startsWith("--")) break;
    if (seg.startsWith("\r\n")) seg = seg.slice(2);
    else if (seg.startsWith("\n")) seg = seg.slice(1);
    let headerBlock = "";
    let data = seg;
    const sepCRLF = seg.indexOf("\r\n\r\n");
    const sepLF = seg.indexOf("\n\n");
    if (sepCRLF >= 0) { headerBlock = seg.slice(0, sepCRLF); data = seg.slice(sepCRLF + 4); }
    else if (sepLF >= 0) { headerBlock = seg.slice(0, sepLF); data = seg.slice(sepLF + 2); }
    if (data.endsWith("\r\n")) data = data.slice(0, -2);
    else if (data.endsWith("\n")) data = data.slice(0, -1);
    let name = "";
    let filename = "";
    let contentType = "";
    for (const line of headerBlock.split(/\r?\n/)) {
      const colon = line.indexOf(":");
      if (colon < 0) continue;
      const hname = line.slice(0, colon).trim().toLowerCase();
      const hval = line.slice(colon + 1).trim();
      if (hname === "content-disposition") {
        const nm = hval.match(/name="([^"]*)"/);
        const fm = hval.match(/filename="([^"]*)"/);
        if (nm) name = nm[1];
        if (fm) filename = fm[1];
      } else if (hname === "content-type") contentType = hval;
    }
    const m = new Map<string, string>();
    m.set("name", name);
    m.set("filename", filename);
    m.set("content_type", contentType);
    m.set("data", data);
    out.push(m);
  }
  return out;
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
export function pgParamText(v: any): string | null {
  if (v && typeof v === "object" && "$v" in v) {
    if (v.$v === "Null") return null;
    if (v.$v === "Str") return String(v.a?.[0] ?? "");
    if (v.$v === "Num") { const n = Number(v.a?.[0]); return Number.isInteger(n) ? String(Math.trunc(n)) : String(n); }
    if (v.$v === "Bool") return v.a?.[0] ? "true" : "false";
    return jsonText(v);
  }
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return Number.isInteger(v) ? String(Math.trunc(v)) : String(v);
  if (typeof v === "boolean") return v ? "true" : "false";
  return String(v);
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
export function myEscapeString(s: string): string {
  let out = "";
  for (const ch of s) {
    if (ch === "\0") out += "\\0";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\\") out += "\\\\";
    else if (ch === "'") out += "\\'";
    else if (ch === '"') out += '\\"';
    else if (ch === "\x1a") out += "\\Z";
    else out += ch;
  }
  return out;
}
export function myParamLiteral(v: any): string {
  if (v && typeof v === "object" && "$v" in v) {
    if (v.$v === "Null") return "NULL";
    if (v.$v === "Bool") return v.a?.[0] ? "1" : "0";
    if (v.$v === "Num") { const n = Number(v.a?.[0]); return Number.isInteger(n) ? String(Math.trunc(n)) : String(n); }
    if (v.$v === "Str") return "'" + myEscapeString(String(v.a?.[0] ?? "")) + "'";
    return "'" + myEscapeString(jsonText(v)) + "'";
  }
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "boolean") return v ? "1" : "0";
  if (typeof v === "number") return Number.isInteger(v) ? String(Math.trunc(v)) : String(v);
  return "'" + myEscapeString(String(v)) + "'";
}
export function myInterpolate(sql: string, params: any[]): string {
  const text = String(sql);
  let out = "";
  let pi = 0;
  let state: "" | "'" | '"' | "`" = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (state) {
      out += ch;
      if (ch === "\\" && state !== "`" && i + 1 < text.length) { out += text[++i]; continue; }
      if (ch === state) {
        if (text[i + 1] === state && state !== "`") { out += text[++i]; continue; }
        state = "";
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") { state = ch as any; out += ch; continue; }
    if (ch === "?") {
      if (pi >= params.length) throw new Error("my_query_p: not enough parameters for placeholders");
      out += myParamLiteral(params[pi++]);
      continue;
    }
    out += ch;
  }
  if (pi !== params.length) throw new Error(`my_query_p: ${params.length} parameter(s) supplied but ${pi} placeholder(s) used`);
  return out;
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
export function mathGcd(a: any, b: any): number { let x = Math.abs(Math.trunc(Number(a))), y = Math.abs(Math.trunc(Number(b))); while (y) { const t = x % y; x = y; y = t; } return x; }
export function mathLcm(a: any, b: any): number { const x = Math.abs(Math.trunc(Number(a))), y = Math.abs(Math.trunc(Number(b))); if (!x || !y) return 0; return (x / mathGcd(x, y)) * y; }
export function mathIsPrime(n: any): boolean { const x = Math.trunc(Number(n)); if (!Number.isFinite(x) || x < 2) return false; if (x < 4) return true; if (x % 2 === 0 || x % 3 === 0) return false; for (let p = 5; p * p <= x; p += 6) if (x % p === 0 || x % (p + 2) === 0) return false; return true; }
export function mathPrimeFactors(n: any): number[] { let x = Math.trunc(Number(n)); const out: number[] = []; if (!Number.isFinite(x)) return out; x = Math.abs(x); if (x < 2) return out; while (x % 2 === 0) { out.push(2); x /= 2; } for (let p = 3; p * p <= x; p += 2) while (x % p === 0) { out.push(p); x /= p; } if (x > 1) out.push(x); return out; }
export function mathBinom(n: any, k: any): number { const N = Math.trunc(Number(n)); let K = Math.trunc(Number(k)); if (N < 0 || K < 0 || K > N) return 0; if (K > N - K) K = N - K; let r = 1; for (let i = 1; i <= K; i++) { r = Math.round((r * (N - K + i)) / i); if (r > Number.MAX_SAFE_INTEGER) throw new Error("binom overflow"); } return r; }
export function mathModPow(b: any, e: any, m: any): number { const mod = BigInt(Math.trunc(Number(m))); if (mod <= 0n) throw new Error("mod_pow: modulus must be positive"); const exp = BigInt(Math.trunc(Number(e))); if (exp < 0n) throw new Error("mod_pow: negative exponent is not supported"); const base = ((BigInt(Math.trunc(Number(b))) % mod) + mod) % mod; let r = 1n % mod; let pw = base; let x = exp; while (x > 0n) { if (x & 1n) r = (r * pw) % mod; pw = (pw * pw) % mod; x >>= 1n; } return Number(r); }

// ---- UI rendering (HTML) + browser DOM builtins ----
function htmlEscape(s: string): string {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
export function uiText(s: any): string { return htmlEscape(String(s ?? "")); }
export function uiEl(tag: any, attrs: any, children: any): string {
  const t = String(tag ?? "");
  if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(t)) throw new Error("ui_el: invalid tag name " + JSON.stringify(t));
  let out = "<" + t;
  if (attrs instanceof Map) {
    for (const [k, v] of attrs) {
      const key = String(k);
      if (!/^[A-Za-z_:][A-Za-z0-9_.:-]*$/.test(key)) throw new Error("ui_el: invalid attribute name " + JSON.stringify(key));
      if (v === null || v === undefined || v === false) continue;
      out += " " + key + "=\"" + htmlEscape(String(v)) + "\"";
    }
  }
  out += ">";
  if (VOID_TAGS.has(t.toLowerCase())) return out;
  if (Array.isArray(children)) for (const c of children) out += String(c ?? "");
  return out + "</" + t + ">";
}
export function uiDoc(title: any, body: any, css: any): string {
  const style = css && String(css).length ? "\n  <style>" + String(css).replace(/<\/style/gi, "<\\/style") + "</style>" : "";
  return "<!doctype html>\n<html lang=\"en\">\n<head>\n  <meta charset=\"utf-8\">\n  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n  <title>" + htmlEscape(String(title ?? "")) + "</title>" + style + "\n</head>\n<body>\n" + String(body ?? "") + "\n</body>\n</html>";
}
export function uiFragment(children: any): string { return (Array.isArray(children) ? children : []).map((c: any) => String(c ?? "")).join(""); }
export function uiClasses(names: any): string { return (Array.isArray(names) ? names : []).map((n: any) => String(n ?? "").trim()).filter(Boolean).join(" "); }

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
  byName = new Map<string, CompiledFn>();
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
  private _arenaFreedBytes = 0;
  private _poolReuseCount = 0;
  private _poolPutCount = 0;
  private _profile = false;
  private _profileCounts = new Map<string, number>();
  private _deadline = 0;
  release: boolean;
  maxSteps: number;
  private ht: HtRuntime;

  constructor(public bundle: Bundle, public opts: RunOptions = {}) {
    this.ht = new HtRuntime(this);
    for (const fn of bundle.functions) this.byName.set(fn.name, fn);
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

  writeOut(s: string) { this.stdout += s; this.opts.onOut?.(s); }
  writeErr(s: string) { this.stderr += s; this.opts.onErr?.(s); }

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
    return { $t: "Thread", worker, sab, hdr };
  }

  invokeCallable(cal: any, args: any[]): any {
    if (cal && typeof cal === "object" && "$fn" in cal) {
      return this.invokeSync(cal.$fn, args, cal.caps ?? []);
    }
    throw new VmTrap("attempt to call a non-function value");
  }

  private _propSpecs: { kind: string; lo?: number; hi?: number; alphabet?: string; maxLen?: number }[] | null = null;
  private _propValues: any[] | null = null;
  private _propCursor = 0;

  propValue(spec: { kind: string; lo?: number; hi?: number; alphabet?: string; maxLen?: number }): any {
    if (this._propSpecs || this._propValues) {
      // ordered slots: the Nth prop_* call in an invocation gets slot N's value
      const slot = this._propCursor++;
      if (this._propValues === null && slot >= this._propSpecs.length) this._propSpecs.push(spec);
      if (this._propValues && slot < this._propValues.length) return this._propValues[slot];
      if (this._propValues && this._propValues.length) return this._propValues[slot % this._propValues.length];
      // probe run placeholder: spec.lo for ints, [] for vecs, "" / false otherwise
      return spec.kind === "int" ? (spec.lo ?? 0) : spec.kind === "vec" ? [] : spec.kind === "str" ? "" : false;
    }
    return spec.kind === "int" ? (spec.lo ?? 0) : spec.kind === "str" ? "" : spec.kind === "vec" ? [] : false;
  }

  probePropSpecs(fnIdx: number): { kind: string; lo?: number; hi?: number; alphabet?: string; maxLen?: number }[] {
    this._propSpecs = [];
    this._propValues = null;
    try { this.invokeSync(fnIdx, [], []); } catch { /* probe may argue with zero inputs; specs still recorded */ }
    const specs = this._propSpecs;
    this._propSpecs = null;
    this._propValues = null;
    return specs;
  }

  setPropValues(values: any[] | null): void {
    this._propValues = values;
    this._propCursor = 0;
  }

  runCheckProperty(template: any, runsArg: any, seedArg: any): any {
    const runs = Math.max(1, Math.trunc(Number(runsArg) || 100));
    const seed = Math.trunc(Number(seedArg) || 42);
    const invoke = (vals: any[]): boolean | string => {
      try {
        this._propCursor = 0;
        const r = this.invokeCallable(template, vals);
        return r === true || r === 1 ? true : r === false || r === 0 ? false : String(r);
      } catch (e: any) {
        return String(e?.message ?? e);
      }
    };
    // probe run: supply placeholder zeros while the template's prop_* calls
    // record their specs (and receive the matching placeholder); generated
    // values are then passed as template arguments in spec order.
    this._propSpecs = [];
    this._propValues = null;
    invoke([]);
    const specs = this._propSpecs;
    this._propValues = null;
    if (!specs.length) return makeVariant("Err", ["check_property: template made no prop_* calls (add prop_int/prop_str/prop_bool/prop_vec_i64 calls)"]);
    return runProperty(specs as any, runs, seed, (vals) => {
      this._propValues = vals;
      try { return invoke(vals); }
      finally { this._propValues = null; }
    });
  }

  runCheckModel(widthArg: any, depthArg: any, initial: any, stepFn: any, invFn: any): any {
    let width = Math.trunc(Number(widthArg) || 0);
    if (Array.isArray(initial)) width = Math.max(width, initial.length);
    if (!(width > 0)) return makeVariant("Err", ["check_model: width must be positive (or pass a Vec state)"]);
    const maxDepth = Math.max(0, Math.trunc(Number(depthArg) || 0));
    const wrapState = (s: any): any => Array.isArray(s) ? s : [s];
    const call = (fn: any, args: any[]): any => this.invokeCallable(fn, args);
    return runModelCheck({
      width,
      maxDepth,
      initial: wrapState(initial),
      step: (state: any, action: number) => call(stepFn, [state, action]),
      invariant: (state: any) => {
        const r = call(invFn, [state]);
        return r === true || r === 1 ? true : r === false || r === 0 ? "invariant returned false" : String(r);
      },
    });
  }

  invokeSync(fnIdx: number, args: any[], upvals: any[]): any {
    const fn = this.bundle.functions[fnIdx];
    if (!fn) throw new VmTrap(`no such function #${fnIdx}`);
    this.depth++;
    if (this.depth > 20000) { this.depth--; throw new VmTrap("stack overflow (call depth exceeded)"); }
    try {
      // runtime contracts (debug only)
      if (!this.release && fn.contractRequires !== undefined) {
        const reqFn = this.bundle.functions[fn.contractRequires];
        const locals = new Array(reqFn.locals).fill(null);
        args.forEach((a, i) => (locals[i] = a));
        if (reqFn.params.length > args.length) for (let i = args.length; i < reqFn.params.length; i++) locals[i] = null;
        const ok = this.runContractChunk(reqFn, locals, []);
        if (!ok) throw new VmTrap(`contract violation: \`requires\` of ${fn.name} was not satisfied`);
      }
      const frame: Frame = this.newFrame(fn, args, upvals);
      const result = this.runLoop(frame);
      if (!this.release && fn.contractEnsures) {
        for (const ei of fn.contractEnsures) {
          const eFn = this.bundle.functions[ei];
          const locals = new Array(eFn.locals).fill(null);
          args.forEach((a, i) => (locals[i] = a));
          locals[args.length] = result;
          const ok = this.runContractChunk(eFn, locals, []);
          if (!ok) throw new VmTrap(`contract violation: \`ensures\` of ${fn.name} does not hold for the returned value`);
        }
      }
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
          case OP.DivF: {
            const b = stack.pop(), a = stack.pop();
            if (typeof a !== "number" || typeof b !== "number") return this.trap("division on non-numbers", fn, ip0);
            stack.push(a / b);
            break;
          }
          case OP.ModF: {
            const b = stack.pop(), a = stack.pop();
            if (typeof a !== "number" || typeof b !== "number") return this.trap("remainder on non-numbers", fn, ip0);
            stack.push(a % b);
            break;
          }
          case OP.AddW: case OP.SubW: case OP.MulW: case OP.DivW: case OP.ModW: {
            const b = stack.pop(), a = stack.pop();
            stack.push(this.arithW(op, a, b, fn, ip0));
            break;
          }
          case OP.Neg: {
            const a = stack.pop();
            if (typeof a !== "number") return this.trap("cannot negate a non-number", fn, ip0);
            const r = -a;
            if (!this.release && Number.isInteger(a) && (r < I64_MIN || r > I64_MAX)) return this.trap("overflow in negation", fn, ip0);
            stack.push(r);
            break;
          }
          case OP.NegW: { const a = stack.pop(); stack.push(typeof a === "number" ? wrapI64(-a) : a); break; }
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
            const r = this.callNative(NATIVES[ni], args, fn, ip0);
            stack.push(r === undefined ? null : r);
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
            setVecCap(elems, cnt);
            stack.push(elems);
            break;
          }
          case OP.MakeRepeat: {
            const count = stack.pop(), elem = stack.pop();
            const n = this.toIndex(count, fn, ip0);
            this._alloc(n * 16, fn, ip0);
            const arr = new Array(n);
            for (let i = 0; i < n; i++) arr[i] = elem && typeof elem === "object" ? shallowClone(elem) : elem;
            setVecCap(arr, n);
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
          case OP.Len: {
            const obj = stack.pop();
            stack.push(this.lenOf(obj, fn, ip0));
            break;
          }
          case OP.Range: {
            const incl = code[ip++];
            const hi = stack.pop(), lo = stack.pop();
            if (typeof lo !== "number" || typeof hi !== "number" || hi === -1 && lo !== -1) {
              // hi === -1 encodes open-ended when lo present & compiler used sentinel
              if (hi === -1) return this.trap("open-ended range cannot be materialized as a collection", fn, ip0);
            }
            const arr: number[] = [];
            const end = incl ? hi : hi - 1;
            if (typeof end === "number" && typeof lo === "number") this._alloc(Math.max(0, end - lo + 1) * 16, fn, ip0);
            if (typeof lo === "number" && typeof end === "number") {
              if (end - lo > 10_000_000) return this.trap("range is too large to materialize", fn, ip0);
              for (let i = lo; i <= end; i++) arr.push(i);
            }
            setVecCap(arr, arr.length);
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
            const ni = code[ip] | (code[ip + 1] << 8); ip += 2;
            const argc = code[ip++];
            const vals = stack.splice(stack.length - argc, argc);
            const vname = consts[ni];
            const vdef = this.bundle.variants?.find((v) => v.name === vname);
            const obj: any = { $v: vname, a: [] };
            (vdef?.fields ?? []).forEach((fname: string, i: number) => { obj[fname] = vals[i] ?? null; });
            stack.push(obj);
            break;
          }
          case OP.IsVariant: {
            const ni = code[ip] | (code[ip + 1] << 8); ip += 2;
            const v = stack.pop();
            stack.push(!!(v && typeof v === "object" && v.$v === consts[ni]));
            break;
          }
          case OP.Assert2: {
            ip += 2; // const idx unused (message is on the stack)
            const msg = stack.pop();
            const cond = stack.pop();
            if (!cond) return this.trap(`assertion failed: ${typeof msg === "string" ? msg : toDisplay(msg)}`, fn, ip0);
            break;
          }
          case OP.Await: {
            const v = stack.pop();
            if (v && typeof v === "object" && v.$t === "Future") { stack.push(v.value ?? null); break; }
            return this.trap("await on a non-future value", fn, ip0);
          }
          case OP.MakeFuture: {
            const v = stack.pop();
            stack.push({ $t: "Future", value: v ?? null });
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
            stack.push(this.cast(v, consts[ni], fn, ip0));
            break;
          }
          default:
            return this.trap(`unknown opcode ${op} at ${ip0}`, fn, ip0);
          }
        }
      }
    } catch (e) {
      if (e instanceof ExitSignal) throw e;
      if (this.opts.backtrace && e instanceof VmTrap && !e.frames) {
        e.frames = frames.map((f) => ({ fn: f.fn.name, line: f.fn.lines?.[f.ip] ?? 0 })).reverse().slice(0, 64);
      }
      throw e;
    }
  }

  checkRequires(callee: CompiledFn, args: any[]) {
    if (this.release || callee.contractRequires === undefined) return;
    const reqFn = this.bundle.functions[callee.contractRequires];
    const locals = new Array(reqFn.locals).fill(null);
    args.forEach((a, i) => (locals[i] = a));
    const ok = this.runContractChunk(reqFn, locals, []);
    if (!ok) throw new VmTrap(`contract violation: \`requires\` of ${callee.name} was not satisfied`);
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

  arithW(op: number, a: any, b: any, fn: CompiledFn, ip: number): any {
    if (typeof a !== "number" || typeof b !== "number") return this.trap("arithmetic on non-numbers", fn, ip);
    let r: number;
    switch (op) {
      case OP.AddW: r = a + b; break;
      case OP.SubW: r = a - b; break;
      case OP.MulW: r = a * b; break;
      case OP.DivW: if (b === 0) return this.trap("division by zero", fn, ip); r = Math.trunc(a / b); break;
      case OP.ModW: if (b === 0) return this.trap("remainder by zero", fn, ip); r = a % b; break;
      default: r = NaN;
    }
    return Number.isInteger(r) ? wrapI64(r) : r;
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
    if (typeof a === "string" && typeof b === "string") {
      switch (op) { case OP.Lt: return a < b; case OP.Le: return a <= b; case OP.Gt: return a > b; case OP.Ge: return a >= b; }
    }
    return false;
  }

  toIndex(v: any, fn: CompiledFn, ip: number): number {
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0) return this.trap(`expected a non-negative integer index, got a ${vmTypeName(v)} value`, fn, ip);
    return v;
  }

  fdOf(v: any, want: string, fn: CompiledFn, ip: number): any {
    if (!v || typeof v !== "object" || v.$t !== want) return this.trap(`expected a ${want} value`, fn, ip);
    return v.fd;
  }

  lenOf(obj: any, fn: CompiledFn, ip: number): number {
    if (Array.isArray(obj)) return obj.length;
    if (obj instanceof Map) return obj.size;
    if (obj instanceof Set) return obj.size;
    if (typeof obj === "string") return [...obj].length;
    return this.trap(`len() of a value with no length (${vmTypeName(obj)})`, fn, ip);
  }

  index(obj: any, idx: any, fn: CompiledFn, ip: number): any {
    if (obj instanceof Map) {
      if (!obj.has(idx)) return this.trap(`no entry found for key`, fn, ip);
      return obj.get(idx);
    }
    const i = this.toIndex(idx, fn, ip);
    if (Array.isArray(obj)) {
      if (i >= obj.length) return this.trap(`index out of bounds: the len is ${obj.length} but the index is ${i}`, fn, ip);
      return obj[i];
    }
    if (typeof obj === "string") {
      const chars = [...obj];
      if (i >= chars.length) return this.trap(`index out of bounds: the len is ${chars.length} but the index is ${i}`, fn, ip);
      return chars[i];
    }
    if (obj && typeof obj === "object" && "$v" in obj && Array.isArray(obj.a)) {
      if (i >= obj.a.length) return this.trap("variant index out of bounds", fn, ip);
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
    const i = this.toIndex(idx, fn, ip);
    if (Array.isArray(obj)) {
      if (i >= obj.length) return this.trap(`index out of bounds: the len is ${obj.length} but the index is ${i}`, fn, ip);
      obj[i] = val;
      return;
    }
    return this.trap("indexed assignment on a non-collection value", fn, ip);
  }

  loadField(obj: any, name: string, fn: CompiledFn, ip: number): any {
    if (name === "old" || name === "new" || name === "now") return obj;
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

  cast(v: any, target: string, fn: CompiledFn, ip: number): any {
    const t = target.replace(/^&mut\s|^&/, "").trim();
    const base = t.includes("<") ? t.slice(0, t.indexOf("<")) : t;
    if (base === "f32" || base === "f64" || base === "float") {
      if (typeof v === "number") return v;
      if (typeof v === "string") { const n = parseFloat(v); if (Number.isNaN(n)) return this.trap(`cannot cast string to float`, fn, ip); return n; }
      if (typeof v === "boolean") return v ? 1 : 0;
      if (typeof v === "string") return v.length ? v.codePointAt(0)! : 0;
      return this.trap(`cannot cast a ${vmTypeName(v)} value to ${t}`, fn, ip);
    }
    if (["i8", "i16", "i32", "i64", "u8", "u16", "u32", "u64", "usize", "isize", "int"].includes(base)) {
      let n: number;
      if (typeof v === "number") n = Math.trunc(v);
      else if (typeof v === "boolean") n = v ? 1 : 0;
      else if (typeof v === "string") {
        if (v.length === 1) { /* char */ }
        const p = v.length === 1 ? v.codePointAt(0)! : parseInt(v, 10);
        if (Number.isNaN(p)) return this.trap("cannot cast string to integer", fn, ip);
        n = p;
      } else return this.trap(`cannot cast a ${vmTypeName(v)} value to ${t}`, fn, ip);
      return wrapToBits(n, base);
    }
    if (base === "str" || base === "String" || base === "string") return toDisplay(v);
    if (base === "char") {
      if (typeof v === "number") return String.fromCodePoint(Math.trunc(v));
      if (typeof v === "string" && v.length) return [...v][0];
      return this.trap(`cannot cast a ${vmTypeName(v)} value to char`, fn, ip);
    }
    if (base === "bool") return !!v;
    return v;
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
      case "println_fmt": this.writeOut(formatHattele(args[0] ? String(args[0]) : "", args.slice(1)) + "\n"); return null;
      case "print_fmt": this.writeOut(formatHattele(args[0] ? String(args[0]) : "", args.slice(1))); return null;
      case "eprintln_fmt": this.writeErr(formatHattele(args[0] ? String(args[0]) : "", args.slice(1)) + "\n"); return null;
      case "format_fmt": return formatHattele(args[0] ? String(args[0]) : "", args.slice(1));
      case "len": return args[0] === undefined ? 0 : this.lenOf(args[0], fn, ip);
      case "str": return toDisplay(args[0]);
      case "int": {
        const v = args[0];
        if (typeof v === "number") return Math.trunc(v);
        if (typeof v === "boolean") return v ? 1 : 0;
        if (typeof v === "string") { const n = parseInt(v, 10); return Number.isNaN(n) ? this.trap(`cannot parse int from a string value`, fn, ip) : n; }
        return this.trap("int() expects a number, string, or bool", fn, ip);
      }
      case "float": {
        const v = args[0];
        if (typeof v === "number") return v;
        if (typeof v === "string") { const n = parseFloat(v); return Number.isNaN(n) ? this.trap(`cannot parse float from a string value`, fn, ip) : n; }
        return this.trap("float() expects a number or string", fn, ip);
      }
      case "abs": return typeof args[0] === "number" ? Math.abs(args[0]) : this.trap("abs() expects a number", fn, ip);
      case "min": return args.reduce((m: any, x: any) => (x < m ? x : m));
      case "max": return args.reduce((m: any, x: any) => (x > m ? x : m));
      case "sqrt": return typeof args[0] === "number" ? Math.sqrt(args[0]) : this.trap("sqrt() expects a number", fn, ip);
      case "pow": return Math.pow(Number(args[0]), Number(args[1]));
      case "input": case "read_line": {
        if (this.inputProvided) {
          if (this.inputPos < this.inputLines.length) return this.inputLines[this.inputPos++];
          return "";
        }
        return this.readLineLazy();
      }
      case "args": return [...(this.opts.args ?? [])];
      case "exit": throw new ExitSignal(typeof args[0] === "number" ? Math.trunc(args[0]) : 0);
      case "map_new": return new Map();
      case "vec_with_capacity": {
        const n = this.toIndex(args[0], fn, ip);
        if (n > 100_000_000) return this.trap("vec_with_capacity() capacity is too large", fn, ip);
        this._alloc(n * 16 + 32, fn, ip);
        const arr: any[] = []; setVecCap(arr, n); return arr;
      }
      case "map_with_capacity": {
        const n = this.toIndex(args[0], fn, ip);
        if (n > 100_000_000) return this.trap("map_with_capacity() capacity is too large", fn, ip);
        this._alloc(n * 32 + 64, fn, ip);
        const m = new Map(); setVecCap(m, n); return m;
      }
      case "arena_new": return { $t: "Arena", items: [], bytes: 0 };
      case "arena_alloc": {
        const a = args[0];
        if (!a || typeof a !== "object" || a.$t !== "Arena") return this.trap("arena_alloc() expects an Arena from arena_new()", fn, ip);
        const est = estBytes(args[1]);
        this._alloc(est, fn, ip);
        a.items.push(args[1]); a.bytes += est;
        return args[1];
      }
      case "arena_vec": {
        const a = args[0];
        if (!a || typeof a !== "object" || a.$t !== "Arena") return this.trap("arena_vec() expects an Arena from arena_new()", fn, ip);
        const arr: any[] = []; setVecCap(arr, 0);
        const est = estBytes(arr);
        this._alloc(est, fn, ip);
        a.items.push(arr); a.bytes += est;
        return arr;
      }
      case "arena_string": {
        const a = args[0];
        if (!a || typeof a !== "object" || a.$t !== "Arena") return this.trap("arena_string() expects an Arena from arena_new()", fn, ip);
        const s = String(args[1] ?? "");
        const est = estBytes(s);
        this._alloc(est, fn, ip);
        a.items.push(s); a.bytes += est;
        return s;
      }
      case "arena_used": {
        const a = args[0];
        // current estimated bytes, including growth of registered buffers after allocation
        return a && typeof a === "object" && a.$t === "Arena" ? a.items.reduce((s: number, v: any) => s + estBytes(v), 0) : this.trap("arena_used() expects an Arena", fn, ip);
      }
      case "arena_count": {
        const a = args[0];
        return a && typeof a === "object" && a.$t === "Arena" ? a.items.length : this.trap("arena_count() expects an Arena", fn, ip);
      }
      case "arena_reset": case "arena_free": {
        const a = args[0];
        if (!a || typeof a !== "object" || a.$t !== "Arena") return this.trap(`${name}() expects an Arena`, fn, ip);
        // bulk-free: credit current estimated sizes (includes post-registration growth, whose pushes were charged individually)
        const freed = a.items.reduce((s: number, v: any) => s + estBytes(v), 0);
        this._free(freed);
        this._arenaFreedBytes += freed;
        a.items.length = 0; a.bytes = 0;
        return null;
      }
      case "pool_new": return { $t: "Pool", items: [] };
      case "pool_get": {
        const p = args[0];
        if (!p || typeof p !== "object" || p.$t !== "Pool") return this.trap("pool_get() expects a Pool from pool_new()", fn, ip);
        const reused = p.items.pop();
        if (Array.isArray(reused)) { reused.length = 0; this._poolReuseCount++; return reused; }
        const arr: any[] = []; setVecCap(arr, 0); this._alloc(32, fn, ip); return arr;
      }
      case "pool_put": {
        const p = args[0], v = args[1];
        if (!p || typeof p !== "object" || p.$t !== "Pool") return this.trap("pool_put() expects a Pool from pool_new()", fn, ip);
        if (!Array.isArray(v)) return this.trap("pool_put() expects a Vec buffer to recycle", fn, ip);
        v.length = 0;
        if (p.items.length < 64) p.items.push(v);
        this._poolPutCount++;
        return null;
      }
      case "pool_size": {
        const p = args[0];
        return p && typeof p === "object" && p.$t === "Pool" ? p.items.length : this.trap("pool_size() expects a Pool", fn, ip);
      }
      case "set_new": return new Set();
      case "url_encode": return urlEncodeStr(String(args[0] ?? ""));
      case "url_decode": return urlDecodeStr(String(args[0] ?? ""));
      case "url_query_parse": return parseQueryStr(String(args[0] ?? ""));
      case "url_query_build": return buildQueryStr(args[0] instanceof Map ? args[0] : new Map());
      case "query_get": {
        const m = parseQueryStr(String(args[0] ?? ""));
        return m.get(String(args[1] ?? "")) ?? "";
      }
      case "csv_parse": {
        try { return makeVariant("Ok", [csvParseText(String(args[0] ?? ""))]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "csv_build": {
        const rows = Array.isArray(args[0]) ? args[0].map((r: any) => Array.isArray(r) ? r.map((x: any) => x === null || x === undefined ? "" : String(x)) : [String(r ?? "")]) : [];
        return csvBuildText(rows);
      }
      case "base64url_encode": return Buffer.from(String(args[0] ?? ""), "utf8").toString("base64url");
      case "base64url_decode": {
        const s = String(args[0] ?? "");
        if (!/^[A-Za-z0-9_-]*={0,2}$/.test(s)) return makeVariant("Err", ["invalid base64url"]);
        try { return makeVariant("Ok", [Buffer.from(s, "base64url").toString("utf8")]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "jwt_sign": {
        const header = Buffer.from('{"alg":"HS256","typ":"JWT"}', "utf8").toString("base64url");
        const payload = Buffer.from(String(args[1] ?? ""), "utf8").toString("base64url");
        const data = `${header}.${payload}`;
        const sig = createHmac("sha256", String(args[0] ?? "")).update(data).digest().toString("base64url");
        return `${data}.${sig}`;
      }
      case "jwt_verify": {
        const parts = String(args[1] ?? "").split(".");
        if (parts.length !== 3) return false;
        let alg: any = null;
        try { alg = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")).alg; } catch { return false; }
        if (alg !== "HS256") return false;
        const data = `${parts[0]}.${parts[1]}`;
        const expected = createHmac("sha256", String(args[0] ?? "")).update(data).digest();
        const actual = Buffer.from(parts[2], "base64url");
        return actual.length === expected.length && timingSafeEqual(actual, expected);
      }
      case "jwt_claims": {
        const parts = String(args[0] ?? "").split(".");
        if (parts.length !== 3) return makeVariant("Err", ["malformed JWT"]);
        if (!/^[A-Za-z0-9_-]*={0,2}$/.test(parts[1])) return makeVariant("Err", ["invalid base64url in JWT payload"]);
        try { return makeVariant("Ok", [Buffer.from(parts[1], "base64url").toString("utf8")]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "parse_cookies": return parseCookiesStr(String(args[0] ?? ""));
      case "make_cookie": return `${String(args[0] ?? "")}=${String(args[1] ?? "")}; Path=/; HttpOnly; Max-Age=${Math.trunc(Number(args[2]) || 0)}`;
      case "log_debug": case "log_info": case "log_warn": case "log_error": {
        const line = logLine(name.slice(4), args[0]);
        if (line) this.writeErr(line);
        return null;
      }
      case "has_flag": return flagHas((Array.isArray(args[0]) ? args[0] : []).map((x: any) => String(x)), String(args[1] ?? ""));
      case "flag_value": return flagValueOf((Array.isArray(args[0]) ? args[0] : []).map((x: any) => String(x)), String(args[1] ?? ""), String(args[2] ?? ""));
      case "positionals": return positionalArgs((Array.isArray(args[0]) ? args[0] : []).map((x: any) => String(x)));
      case "money_parse": {
        try { return makeVariant("Ok", [moneyParseCents(String(args[0] ?? ""))]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "money_format": return moneyFormatCents(Math.trunc(Number(args[0]) || 0));
      case "date_parse_ms": {
        try { return makeVariant("Ok", [parseDateMs(String(args[0] ?? ""))]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "date_format_ms": return formatDateMs(Math.trunc(Number(args[0]) || 0));
      case "map_get_or": {
        const m = args[0];
        return m instanceof Map && m.has(args[1]) ? m.get(args[1]) : (args[2] ?? null);
      }
      case "uuid_v4": {
        const b = randomBytes(16);
        b[6] = (b[6] & 0x0f) | 0x40;
        b[8] = (b[8] & 0x3f) | 0x80;
        const h = b.toString("hex");
        return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
      }
      case "redirect": return { $t: "Response", status: 302, body: "", contentType: "text/plain; charset=utf-8", headers: { Location: String(args[0] ?? "") } };
      case "tcp_connect": {
        try { return makeVariant("Ok", [{ $t: "Tcp", fd: sockConnect(String(args[0] ?? "127.0.0.1"), Math.trunc(Number(args[1]) || 0)) }]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "tcp_listen": {
        try { return makeVariant("Ok", [{ $t: "TcpListener", fd: sockListen(Math.trunc(Number(args[0]) || 0)) }]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "tcp_accept": {
        const lfd = this.fdOf(args[0], "TcpListener", fn, ip);
        try { return makeVariant("Ok", [{ $t: "Tcp", fd: sockAccept(lfd) }]); }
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
        try { return makeVariant("Ok", [{ $t: "Udp", fd: sockUdpBind(Math.trunc(Number(args[0]) || 0)) }]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "udp_send": {
        const fd = this.fdOf(args[0], "Udp", fn, ip);
        const bytes = Buffer.from(String(args[3] ?? ""), "utf8");
        try { sockUdpSend(fd, String(args[1] ?? "127.0.0.1"), Math.trunc(Number(args[2]) || 0), bytes); return makeVariant("Ok", [bytes.length]); }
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
      case "multipart_parse": return parseMultipart(String(args[0] ?? ""), String(args[1] ?? ""));
      case "pg_connect": {
        try {
          const p = pgConnParams(String(args[0] ?? ""));
          return makeVariant("Ok", [{ $t: "Pg", state: pgConnect(p.host, p.port, p.user, p.password, p.database) }]);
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
          return makeVariant("Ok", [{ $t: "My", state: myConnect(p.host, p.port === 5432 ? 3306 : p.port, p.user, p.password, hasDb ? p.database : "") }]);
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
      case "gcd": return mathGcd(args[0], args[1]);
      case "lcm": return mathLcm(args[0], args[1]);
      case "is_prime": return mathIsPrime(args[0]);
      case "prime_factors": return mathPrimeFactors(args[0]);
      case "binom": return mathBinom(args[0], args[1]);
      case "mod_pow": return mathModPow(args[0], args[1], args[2]);
      case "ui_text": return uiText(args[0]);
      case "ui_attr": return uiText(args[0]);
      case "ui_el": return uiEl(args[0], args[1], args[2]);
      case "ui_doc": return uiDoc(args[0], args[1], args[2]);
      case "ui_fragment": return uiFragment(args[0]);
      case "ui_classes": return uiClasses(args[0]);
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
      case "mount": case "hydrate": return this.ht.mountOrHydrate(args[0], args[1]);
      case "render_to_string": return this.ht.renderToString(args[0]);
      case "channel_new": return { $t: "Chan", ...makeChanShared() };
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
      case "prop_int": {
        const lo = Math.trunc(Number(args[0]) || 0);
        const hi = Math.trunc(Number(args[1]) || 0);
        return this.propValue({ kind: "int", lo, hi });
      }
      case "prop_str": {
        const alphabet = String(args[0] ?? "abc");
        const maxLen = Math.max(0, Math.trunc(Number(args[1]) || 8));
        return this.propValue({ kind: "str", alphabet, maxLen });
      }
      case "prop_bool": {
        return this.propValue({ kind: "bool" });
      }
      case "prop_vec_i64": {
        const lo = Math.trunc(Number(args[0]) || 0);
        const hi = Math.trunc(Number(args[1]) || 0);
        const maxLen = Math.max(0, Math.trunc(Number(args[2]) || 6));
        return this.propValue({ kind: "vec", lo, hi, maxLen });
      }
      case "check_property": {
        const r = this.runCheckProperty(args[0], args[1], args[2]);
        if (r && typeof r === "object" && "$v" in r) return r;
        if (r.ok) return makeVariant("Ok", [r.runs]);
        return makeVariant("Err", [`property failed: input=${JSON.stringify(r.failure?.input)} error=${r.failure?.error} (seed=${r.seed}, runs=${r.runs})`]);
      }
      case "check_model": {
        const r = this.runCheckModel(args[0], args[1], args[2], args[3], args[4]);
        if (r && typeof r === "object" && "$v" in r) return r;
        if (r.ok) return makeVariant("Ok", [r.states]);
        return makeVariant("Err", [`invariant violated: trace=${JSON.stringify(r.counterexample?.trace)} state=${JSON.stringify(r.counterexample?.state)} error=${r.counterexample?.invariantError} (states=${r.states})`]);
      }
      case "task_scope": {
        const fns = Array.isArray(args[0]) ? args[0] : [];
        const results: any[] = [];
        for (const f of fns) {
          try { results.push(this.invokeCallable(f, [])); }
          catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
        }
        return makeVariant("Ok", [results]);
      }
      case "http_get": {
        try { return makeVariant("Ok", [String(execFileSync("curl", ["-sS", "-m", "15", String(args[0] ?? "")], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }))]); }
        catch (e: any) { return makeVariant("Err", [e?.stdout ? String(e.stdout) : String(e?.message ?? e)]); }
      }
      case "http_post": {
        try { return makeVariant("Ok", [String(execFileSync("curl", ["-sS", "-m", "15", "-X", "POST", "-H", "content-type: " + String(args[2] ?? "text/plain"), "--data-binary", String(args[1] ?? ""), String(args[0] ?? "")], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }))]); }
        catch (e: any) { return makeVariant("Err", [e?.stdout ? String(e.stdout) : String(e?.message ?? e)]); }
      }
      case "http_get_async": {
        let r: any;
        try { r = makeVariant("Ok", [String(execFileSync("curl", ["-sS", "-m", "15", String(args[0] ?? "")], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }))]); }
        catch (e: any) { r = makeVariant("Err", [e?.stdout ? String(e.stdout) : String(e?.message ?? e)]); }
        return { $t: "Future", value: r };
      }
      case "http_post_async": {
        let r: any;
        try { r = makeVariant("Ok", [String(execFileSync("curl", ["-sS", "-m", "15", "-X", "POST", "-H", "content-type: " + String(args[2] ?? "text/plain"), "--data-binary", String(args[1] ?? ""), String(args[0] ?? "")], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }))]); }
        catch (e: any) { r = makeVariant("Err", [e?.stdout ? String(e.stdout) : String(e?.message ?? e)]); }
        return { $t: "Future", value: r };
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
      case "json_parse": {
        try { return makeVariant("Ok", [toJsonValue(JSON.parse(String(args[0] ?? "")))]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "json_stringify": {
        return jsonText(args[0]);
      }
      case "serve": {
        return this.trap("serve() requires the native backend — run with --native or build with --exe", fn, ip);
      }
      case "sleep_async": {
        const end = Date.now() + Math.max(0, Number(args[0]) || 0);
        while (Date.now() < end) { /* eager future: VM executes async work at call time */ }
        return { $t: "Future", value: 0 };
      }
      case "join_all": {
        const arr = args[0];
        if (!Array.isArray(arr)) return this.trap("join_all expects a Vec of futures", fn, ip);
        const vals = arr.map((f: any) => (f && typeof f === "object" && f.$t === "Future" ? f.value ?? null : f ?? null));
        return { $t: "Future", value: vals };
      }
      case "db_open": case "db_exec": case "db_run": case "db_query": case "db_query_p": case "db_close": case "serve_ws": case "ws_connect": case "ws_send": case "ws_recv_async": case "ws_close": {
        return this.trap(`${name}() requires the native backend (synchronous SQLite via Bun) — run with --native or build with --exe`, fn, ip);
      }
      case "path_exists": return existsSync(String(args[0] ?? ""));
      case "is_dir": { try { return statSync(String(args[0] ?? "")).isDirectory(); } catch { return false; } }
      case "list_dir": {
        try { return makeVariant("Ok", [readdirSync(String(args[0] ?? ""))]); }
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
      case "path_join": {
        const a = String(args[0] ?? ""), b = String(args[1] ?? "");
        if (!a) return b;
        if (!b) return a;
        return a.replace(/[\\/]+$/, "") + "/" + b.replace(/^[\\/]+/, "");
      }
      case "path_name": {
        const p = String(args[0] ?? "").replace(/[\\/]+$/, "");
        const idx = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
        return idx >= 0 ? p.slice(idx + 1) : p;
      }
      case "path_ext": {
        const base = String(args[0] ?? "").split(/[\\/]/).pop() ?? "";
        const dot = base.lastIndexOf(".");
        return dot > 0 ? base.slice(dot + 1) : "";
      }
      case "set_env": process.env[String(args[0] ?? "")] = String(args[1] ?? ""); return null;
      case "now_iso": return new Date().toISOString();
      case "sha256_hex": return createHash("sha256").update(String(args[0] ?? "")).digest("hex");
      case "base64_encode": return Buffer.from(String(args[0] ?? ""), "utf8").toString("base64");
      case "base64_decode": {
        try { return makeVariant("Ok", [Buffer.from(String(args[0] ?? ""), "base64").toString("utf8")]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "gzip_b64": return gzipSync(Buffer.from(String(args[0] ?? ""), "utf8")).toString("base64");
      case "gunzip_b64": {
        try { return makeVariant("Ok", [gunzipSync(Buffer.from(String(args[0] ?? ""), "base64")).toString("utf8")]); }
        catch (e: any) { return makeVariant("Err", [String(e?.message ?? e)]); }
      }
      case "regex_test": return new RegExp(String(args[0] ?? "")).test(String(args[1] ?? ""));
      case "regex_find": {
        const m = String(args[1] ?? "").match(new RegExp(String(args[0] ?? "")));
        return m ? m[0] : "";
      }
      case "regex_replace": return String(args[1] ?? "").replace(new RegExp(String(args[0] ?? ""), "g"), String(args[2] ?? ""));
      case "py_call": case "py_run": case "npm_call": {
        const { lang, fields } = FOREIGN[name];
        const { cmds, args: argv, env } = foreignCommands(lang);
        const input = jsonText(Object.fromEntries(fields.map((f, i) => [f, args[i] ?? null])));
        for (const cmd of process.env[env] ? [process.env[env]!] : lang === "py" && process.platform === "win32" ? [...cmds].reverse() : cmds) {
          const r = spawnSync(cmd, argv, { input, encoding: "utf8", stdio: ["pipe", "pipe", "inherit"], maxBuffer: 1 << 30, windowsHide: true });
          const out = r.error ? "" : String(r.stdout ?? "");
          if (out[0] === "O") return makeVariant("Ok", [toJsonValue(JSON.parse(out.slice(1)))]);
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
        const a = Buffer.from(String(args[0] ?? "")), b = Buffer.from(String(args[1] ?? ""));
        return a.length === b.length && timingSafeEqual(a, b);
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
          const parts = String(args[1] ?? "").split("$");
          if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
          const iter = parseInt(parts[1], 10);
          if (!Number.isInteger(iter) || iter <= 0) return false;
          const salt = Buffer.from(parts[2], "base64");
          const expected = Buffer.from(parts[3], "base64");
          if (!expected.length) return false;
          const actual = pbkdf2Sync(String(args[0] ?? ""), salt, iter, expected.length, "sha256");
          return timingSafeEqual(expected, actual);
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
      case "respond": {
        return { $t: "Response", status: Number(args[0]) || 0, body: String(args[1] ?? ""), contentType: "text/plain; charset=utf-8", headers: {} };
      }
      case "html_response": {
        return { $t: "Response", status: 200, body: String(args[0] ?? ""), contentType: "text/html; charset=utf-8", headers: {} };
      }
      case "json_response": {
        return { $t: "Response", status: 200, body: jsonText(args[0]), contentType: "application/json", headers: {} };
      }
      case "with_header": {
        const base = toResponseObj(args[0]);
        return { ...base, headers: { ...(base.headers ?? {}), [String(args[1] ?? "")]: String(args[2] ?? "") } };
      }
      case "with_cors": {
        const base = toResponseObj(args[0]);
        return {
          ...base,
          headers: {
            ...(base.headers ?? {}),
            "access-control-allow-origin": "*",
            "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
            "access-control-allow-headers": "Content-Type, Authorization",
          },
        };
      }
      case "static_response": {
        const dir = String(args[0] ?? "");
        const rawPath = String(args[1] ?? "");
        const clean = rawPath.split(/[\\/]+/).filter((seg) => seg !== "" && seg !== "." && seg !== "..").join("/");
        const candidate = clean ? pathJoin(dir, clean) : pathJoin(dir, "index.html");
        const types: Record<string, string> = { html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8", json: "application/json", svg: "image/svg+xml", ico: "image/x-icon", txt: "text/plain; charset=utf-8", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", woff2: "font/woff2" };
        const ctFor = (p: string) => types[p.slice(p.lastIndexOf(".") + 1).toLowerCase()] ?? "application/octet-stream";
        try {
          if (existsSync(candidate) && statSync(candidate).isFile()) {
            return { $t: "Response", status: 200, body: readFileSync(candidate, "utf8"), contentType: ctFor(candidate), headers: {} };
          }
        } catch { /* fall through to SPA index */ }
        try {
          const indexPath = pathJoin(dir, "index.html");
          return { $t: "Response", status: 200, body: readFileSync(indexPath, "utf8"), contentType: ctFor(indexPath), headers: {} };
        } catch {
          return { $t: "Response", status: 404, body: "not found: " + rawPath, contentType: "text/plain; charset=utf-8", headers: {} };
        }
      }
      case "file_response": {
        const p = String(args[0] ?? "");
        const ext = p.slice(p.lastIndexOf(".") + 1).toLowerCase();
        const types: Record<string, string> = { html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8", json: "application/json", svg: "image/svg+xml", ico: "image/x-icon", txt: "text/plain; charset=utf-8", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", woff2: "font/woff2" };
        try {
          const body = readFileSync(p, "utf8");
          return { $t: "Response", status: 200, body, contentType: types[ext] ?? "application/octet-stream", headers: {} };
        } catch {
          return { $t: "Response", status: 404, body: "not found: " + p, contentType: "text/plain; charset=utf-8", headers: {} };
        }
      }
      case "panic": return this.trap(typeof args[0] === "string" ? args[0] : toDisplay(args[0]), fn, ip);
      default: return this.trap(`unknown native \`${name}\``, fn, ip);
    }
  }

  callMethod(receiver: any, name: string, args: any[], fn: CompiledFn, ip: number): any {
    if (receiver && typeof receiver === "object" && typeof receiver.$ht === "string" && typeof receiver[name] === "function") {
      return receiver[name](...args);
    }
    if (receiver instanceof Set) {
      switch (name) {
        case "insert": { const had = receiver.has(args[0]); receiver.add(args[0]); return !had; }
        case "contains": return receiver.has(args[0]);
        case "remove": return receiver.delete(args[0]);
        case "len": case "count": return receiver.size;
        case "is_empty": return receiver.size === 0;
        case "clear": receiver.clear(); return null;
        case "clone": return new Set(receiver);
        case "iter": case "to_vec": return [...receiver];
        case "union": { const out = new Set(receiver); for (const x of (args[0] instanceof Set ? args[0] : [])) out.add(x); return out; }
        case "intersection": { const out = new Set(); for (const x of receiver) if (args[0] instanceof Set && args[0].has(x)) out.add(x); return out; }
        case "difference": { const out = new Set(); for (const x of receiver) if (!(args[0] instanceof Set && args[0].has(x))) out.add(x); return out; }
        default: return this.trap(`no method \`${name}\` found for HashSet`, fn, ip);
      }
    }
    if (receiver instanceof Map) {
      switch (name) {
        case "len": return receiver.size;
        case "is_empty": return receiver.size === 0;
        case "insert": {
          const had = receiver.has(args[0]);
          const prev = receiver.get(args[0]);
          receiver.set(args[0], args[1]);
          return had ? makeVariant("Some", [prev]) : makeVariant("None", []);
        }
        case "get": return receiver.has(args[0]) ? makeVariant("Some", [receiver.get(args[0])]) : makeVariant("None", []);
        case "remove": {
          if (!receiver.has(args[0])) return makeVariant("None", []);
          const v = receiver.get(args[0]); receiver.delete(args[0]);
          return makeVariant("Some", [v]);
        }
        case "contains_key": return receiver.has(args[0]);
        case "keys": return [...receiver.keys()];
        case "values": return [...receiver.values()];
        case "clear": receiver.clear(); return null;
        case "capacity": return getVecCap(receiver);
        case "reserve": {
          const n = this.toIndex(args[0], fn, ip);
          if (n > 100_000_000) return this.trap("reserve() capacity is too large", fn, ip);
          const cap = getVecCap(receiver);
          if (n > cap) { this._alloc((n - cap) * 16, fn, ip); setVecCap(receiver, n); }
          return null;
        }
        case "shrink_to_fit": {
          const cap = getVecCap(receiver);
          if (cap > receiver.size) { this._free((cap - receiver.size) * 16); setVecCap(receiver, receiver.size); }
          return null;
        }
        case "clone": { const m = new Map(receiver); setVecCap(m, getVecCap(receiver)); return m; }
        default: return this.trap(`no method \`${name}\` found for Map`, fn, ip);
      }
    }
    // struct / trait methods by $t
    if (receiver && typeof receiver === "object" && "$t" in receiver) {
      const direct = this.byName.get(`${receiver.$t}::${name}`);
      if (direct) {
        if (!this.release && direct.contractRequires !== undefined) this.checkRequires(direct, [receiver, ...args]);
        return { __callFn: direct.idx, __args: [receiver, ...args], __upvals: [] };
      }
      // trait default fallback: any Trait::name
      for (const [k, f] of this.byName) {
        if (k.endsWith(`::${name}`) && f.owner && f.owner !== receiver.$t) {
          return { __callFn: f.idx, __args: [receiver, ...args], __upvals: [] };
        }
      }
    }
    return this.nativeMethod(receiver, name, args, fn, ip);
  }

  private nativeMethod(receiver: any, name: string, args: any[], fn: CompiledFn, ip: number): any {
    const r = receiver;
    const invoke = (cal: any, a: any[]) => this.invokeCallable(cal, a);
    const variantOf = () => (r && typeof r === "object" && "$v" in r ? r.$v : null);
    switch (name) {
      case "len": return this.lenOf(r, fn, ip);
      case "is_empty": return this.lenOf(r, fn, ip) === 0;
      case "push": {
        if (Array.isArray(r)) { this._alloc(16, fn, ip); r.push(args[0]); if (r.length > getVecCap(r)) setVecCap(r, r.length); return null; }
        return this.trap("push on a non-Vec value", fn, ip);
      }
      case "reserve": {
        const n = this.toIndex(args[0], fn, ip);
        if (n > 100_000_000) return this.trap("reserve() capacity is too large", fn, ip);
        if (Array.isArray(r) || r instanceof Map) {
          const cap = getVecCap(r);
          if (n > cap) { this._alloc((n - cap) * 16, fn, ip); setVecCap(r, n); }
          return null;
        }
        return this.trap("reserve() on a non-collection value", fn, ip);
      }
      case "capacity": {
        if (Array.isArray(r) || r instanceof Map || typeof r === "string") return getVecCap(r);
        return this.trap("capacity() on a value with no capacity", fn, ip);
      }
      case "shrink_to_fit": {
        if (Array.isArray(r) || r instanceof Map) {
          const len = Array.isArray(r) ? r.length : r.size;
          const cap = getVecCap(r);
          if (cap > len) { this._free((cap - len) * 16); setVecCap(r, len); }
          return null;
        }
        return this.trap("shrink_to_fit() on a non-collection value", fn, ip);
      }
      case "clear": {
        if (Array.isArray(r)) { r.length = 0; return null; }
        if (r instanceof Map) { r.clear(); return null; }
        return this.trap("clear() on a non-collection value", fn, ip);
      }
      case "pop": {
        if (Array.isArray(r)) { if (!r.length) return makeVariant("None", []); return makeVariant("Some", [r.pop()]); }
        return this.trap("pop on a non-Vec value", fn, ip);
      }
      case "insert": {
        if (Array.isArray(r)) { const i = this.toIndex(args[0], fn, ip); if (i > r.length) return this.trap("insert index out of bounds", fn, ip); r.splice(i, 0, args[1]); return null; }
        return this.trap("insert on a non-Vec value", fn, ip);
      }
      case "get": {
        const i = typeof args[0] === "number" ? Math.trunc(args[0]) : NaN;
        if (Array.isArray(r)) return i >= 0 && i < r.length ? makeVariant("Some", [r[i]]) : makeVariant("None", []);
        if (typeof r === "string") { const cs = [...r]; return i >= 0 && i < cs.length ? makeVariant("Some", [cs[i]]) : makeVariant("None", []); }
        return makeVariant("None", []);
      }
      case "first": return Array.isArray(r) && r.length ? makeVariant("Some", [r[0]]) : makeVariant("None", []);
      case "last": return Array.isArray(r) && r.length ? makeVariant("Some", [r[r.length - 1]]) : makeVariant("None", []);
      case "iter": case "into_iter": case "cloned": case "copied": case "collect": case "to_owned": case "clone": case "to_vec": case "as_slice":
        if (Array.isArray(r)) return [...r];
        return r;
      case "chars": return typeof r === "string" ? [...r] : this.trap("chars() on a non-string", fn, ip);
      case "split": {
        if (typeof r !== "string") return this.trap("split on a non-string", fn, ip);
        const sep = args[0] === undefined ? " " : String(args[0]);
        return sep === "" ? [...r] : r.split(sep);
      }
      case "split_whitespace": return typeof r === "string" ? r.split(/\s+/).filter((s) => s.length > 0) : this.trap("split_whitespace on a non-string", fn, ip);
      case "lines": return typeof r === "string" ? r.split(/\r?\n/) : this.trap("lines on a non-string", fn, ip);
      case "trim": return String(r).trim();
      case "trim_start": return String(r).trimStart();
      case "trim_end": return String(r).trimEnd();
      case "to_lowercase": return String(r).toLowerCase();
      case "to_uppercase": return String(r).toUpperCase();
      case "contains": {
        if (Array.isArray(r)) return r.some((x) => eqVal(x, args[0]));
        if (typeof r === "string") return r.includes(String(args[0]));
        return false;
      }
      case "starts_with": return typeof r === "string" && r.startsWith(String(args[0]));
      case "ends_with": return typeof r === "string" && r.endsWith(String(args[0]));
      case "replace": return String(r).split(String(args[0] ?? "")).join(String(args[1] ?? ""));
      case "repeat": {
        const n = this.toIndex(args[0], fn, ip);
        if (typeof r === "string") return r.repeat(n);
        if (Array.isArray(r)) { const out: any[] = []; for (let i = 0; i < n; i++) out.push(...r); return out; }
        return this.trap("repeat() on an unsupported value", fn, ip);
      }
      case "is_alphabetic": return typeof r === "string" && [...r].length > 0 && [...r].every((c) => /[\p{L}]/u.test(c));
      case "is_numeric": return typeof r === "string" && [...r].length > 0 && [...r].every((c) => /[0-9]/.test(c));
      case "is_whitespace": return typeof r === "string" && [...r].length > 0 && [...r].every((c) => /\s/.test(c));
      case "is_ascii_alphabetic": return typeof r === "string" && /^[A-Za-z]+$/.test(r);
      case "is_ascii_digit": return typeof r === "string" && /^[0-9]+$/.test(r);
      case "parse": {
        if (typeof r !== "string") return makeVariant("Err", ["parse on non-string"]);
        const t = r.trim();
        const asInt = /^[+-]?\d+$/.test(t);
        if (asInt) return makeVariant("Ok", [parseInt(t, 10)]);
        const f = Number(t);
        if (!Number.isNaN(f) && t !== "") return makeVariant("Ok", [f]);
        return makeVariant("Err", [`cannot parse "${r}"`]);
      }
      case "join": {
        if (!Array.isArray(r)) return this.trap("join on a non-Vec value", fn, ip);
        return r.map((x) => toDisplay(x)).join(String(args[0] ?? ""));
      }
      case "map": {
        if (!Array.isArray(r) && typeof r !== "string") return this.trap("map on an unsupported value", fn, ip);
        const arr = Array.isArray(r) ? r : [...r];
        return arr.map((x) => invoke(args[0], [x]));
      }
      case "filter": {
        if (!Array.isArray(r)) return this.trap("filter on a non-Vec value", fn, ip);
        return r.filter((x) => invoke(args[0], [x]));
      }
      case "fold": {
        if (!Array.isArray(r)) return this.trap("fold on a non-Vec value", fn, ip);
        let acc = args[0];
        for (const x of r) acc = invoke(args[1], [acc, x]);
        return acc;
      }
      case "reduce": {
        if (!Array.isArray(r) || !r.length) return this.trap("reduce of an empty collection", fn, ip);
        let acc = r[0];
        for (let i = 1; i < r.length; i++) acc = invoke(args[0], [acc, r[i]]);
        return acc;
      }
      case "sum": {
        if (!Array.isArray(r)) return this.trap("sum on a non-Vec value", fn, ip);
        return r.reduce((a: number, x: any) => a + (typeof x === "number" ? x : 0), 0);
      }
      case "count": {
        if (Array.isArray(r)) return r.length;
        if (typeof r === "string") return [...r].length;
        return this.lenOf(r, fn, ip);
      }
      case "find": {
        if (!Array.isArray(r)) return makeVariant("None", []);
        const f = r.find((x) => invoke(args[0], [x]));
        return f === undefined ? makeVariant("None", []) : makeVariant("Some", [f]);
      }
      case "any": {
        if (!Array.isArray(r)) return false;
        return r.some((x) => invoke(args[0], [x]));
      }
      case "all": {
        if (!Array.isArray(r)) return true;
        return r.every((x) => invoke(args[0], [x]));
      }
      case "min": {
        if (Array.isArray(r)) {
          if (!r.length) return makeVariant("None", []);
          let m = r[0];
          for (const x of r) if (x < m) m = x;
          return m;
        }
        return Math.min(Number(r), Number(args[0]));
      }
      case "max": {
        if (Array.isArray(r)) {
          if (!r.length) return makeVariant("None", []);
          let m = r[0];
          for (const x of r) if (x > m) m = x;
          return m;
        }
        return Math.max(Number(r), Number(args[0]));
      }
      case "min_by": case "max_by": {
        if (!Array.isArray(r) || !r.length) return makeVariant("None", []);
        let best = r[0];
        for (const x of r) {
          const c = invoke(args[0], [x, best]);
          if (name === "min_by" ? c < 0 : c > 0) best = x;
        }
        return best;
      }
      case "dedup": {
        if (!Array.isArray(r)) return this.trap("dedup on a non-Vec value", fn, ip);
        let w = 0;
        for (let i = 0; i < r.length; i++) { if (i === 0 || !eqVal(r[i], r[w - 1])) r[w++] = r[i]; }
        r.length = w;
        return null;
      }
      case "bytes": {
        if (typeof r === "string") return [...Buffer.from(r, "utf8")];
        if (Array.isArray(r)) return [...r];
        return this.trap("bytes() on an unsupported value", fn, ip);
      }
      case "sort": {
        if (!Array.isArray(r)) return this.trap("sort on a non-Vec value", fn, ip);
        r.sort(cmpVal);
        return null;
      }
      case "sort_by": {
        if (!Array.isArray(r)) return this.trap("sort_by on a non-Vec value", fn, ip);
        r.sort((a, b) => {
          const c = invoke(args[0], [a, b]);
          if (typeof c === "number") return c;
          if (typeof c === "boolean") return c ? -1 : 1;
          return 0;
        });
        return null;
      }
      case "sort_by_key": {
        if (!Array.isArray(r)) return this.trap("sort_by_key on a non-Vec value", fn, ip);
        const keyed = r.map((x) => [invoke(args[0], [x]), x] as const);
        keyed.sort((a, b) => cmpVal(a[0], b[0]));
        r.length = 0; r.push(...keyed.map((k) => k[1]));
        return null;
      }
      case "reverse": {
        if (!Array.isArray(r)) return this.trap("reverse on a non-Vec value", fn, ip);
        r.reverse();
        return null;
      }
      case "retain": {
        if (!Array.isArray(r)) return this.trap("retain on a non-Vec value", fn, ip);
        for (let i = r.length - 1; i >= 0; i--) if (!invoke(args[0], [r[i]])) r.splice(i, 1);
        return null;
      }
      case "enumerate": {
        if (!Array.isArray(r)) return this.trap("enumerate on a non-Vec value", fn, ip);
        return r.map((x, i) => [i, x]);
      }
      case "zip": {
        if (!Array.isArray(r) || !Array.isArray(args[0])) return this.trap("zip expects two collections", fn, ip);
        const other = args[0];
        const n = Math.min(r.length, other.length);
        const out: any[] = [];
        for (let i = 0; i < n; i++) out.push([r[i], other[i]]);
        return out;
      }
      case "abs": return typeof r === "number" ? Math.abs(r) : this.trap("abs on a non-number", fn, ip);
      case "sqrt": return typeof r === "number" ? Math.sqrt(r) : this.trap("sqrt on a non-number", fn, ip);
      case "floor": return Math.floor(Number(r));
      case "ceil": return Math.ceil(Number(r));
      case "round": return Math.round(Number(r));
      case "trunc": return Math.trunc(Number(r));
      case "fract": { const x = Number(r); return x - Math.trunc(x); }
      case "sin": return Math.sin(Number(r));
      case "cos": return Math.cos(Number(r));
      case "tan": return Math.tan(Number(r));
      case "ln": return Math.log(Number(r));
      case "log2": return Math.log2(Number(r));
      case "log10": return Math.log10(Number(r));
      case "exp": return Math.exp(Number(r));
      case "powi": return Math.pow(Number(r), Number(args[0]));
      case "powf": return Math.pow(Number(r), Number(args[0]));
      case "pow": return Math.pow(Number(r), Number(args[0]));
      case "signum": return Math.sign(Number(r));
      case "clamp": {
        const lo = Number(args[0]), hi = Number(args[1]);
        return Math.min(hi, Math.max(lo, Number(r)));
      }
      case "is_nan": return typeof r === "number" && Number.isNaN(r);
      case "is_infinite": return typeof r === "number" && !Number.isFinite(r);
      case "is_finite": return typeof r === "number" && Number.isFinite(r);
      case "gcd": { let a = Math.abs(Math.trunc(Number(r))), b = Math.abs(Math.trunc(Number(args[0]))); while (b) { const t = a % b; a = b; b = t; } return a; }
      case "lcm": {
        const a = Math.abs(Math.trunc(Number(r))), b = Math.abs(Math.trunc(Number(args[0])));
        if (!a || !b) return 0;
        let x = a, y = b;
        while (y) { const t = x % y; x = y; y = t; }
        return (a / x) * b;
      }
      case "rem_euclid": { const a = Math.trunc(Number(r)), b = Math.trunc(Number(args[0])); const m = ((a % b) + Math.abs(b)) % Math.abs(b); return b < 0 ? m - Math.abs(b) : m; }
      case "div_euclid": { const a = Math.trunc(Number(r)), b = Math.trunc(Number(args[0])); return Math.floor(a / b); }
      case "wrapping_add": return this.arithW(OP.AddW, r, args[0], fn, ip);
      case "wrapping_sub": return this.arithW(OP.SubW, r, args[0], fn, ip);
      case "wrapping_mul": return this.arithW(OP.MulW, r, args[0], fn, ip);
      case "wrapping_div": return this.arithW(OP.DivW, r, args[0], fn, ip);
      case "wrapping_rem": return this.arithW(OP.ModW, r, args[0], fn, ip);
      case "wrapping_neg": return typeof r === "number" ? wrapI64(-r) : r;
      case "saturating_add": return clampI64(Number(r) + Number(args[0]));
      case "saturating_sub": return clampI64(Number(r) - Number(args[0]));
      case "saturating_mul": return clampI64(Number(r) * Number(args[0]));
      case "saturating_div": { if (Number(args[0]) === 0) return this.trap("division by zero", fn, ip); return clampI64(Math.trunc(Number(r) / Number(args[0]))); }
      case "saturating_neg": return clampI64(-Number(r));
      case "cmp": return cmpVal(r, args[0]);
      case "partial_cmp": return cmpVal(r, args[0]);
      case "to_string": return toDisplay(r);
      case "as_str": return typeof r === "string" ? r : toDisplay(r);
      case "is_some": return variantOf() === "Some";
      case "is_none": return variantOf() === "None";
      case "is_ok": return variantOf() === "Ok";
      case "is_err": return variantOf() === "Err";
      case "unwrap": {
        const v = variantOf();
        if (v === "Some" || v === "Ok") return r.a?.[0] ?? null;
        if (v === "None") return this.trap("called `Option::unwrap()` on a `None` value", fn, ip);
        if (v === "Err") return this.trap(`called \`Result::unwrap()\` on an \`Err\` value`, fn, ip);
        return r;
      }
      case "expect": {
        const v = variantOf();
        if (v === "Some" || v === "Ok") return r.a?.[0] ?? null;
        return this.trap(String(args[0] ?? "expect failed"), fn, ip);
      }
      case "unwrap_or": {
        const v = variantOf();
        if (v === "Some" || v === "Ok") return r.a?.[0] ?? null;
        if (v === "None" || v === "Err") return args[0] ?? null;
        return r;
      }
      case "unwrap_or_else": {
        const v = variantOf();
        if (v === "Some" || v === "Ok") return r.a?.[0] ?? null;
        return invoke(args[0], [r.a?.[0]]);
      }
      case "ok": {
        const v = variantOf();
        if (v === "Ok") return makeVariant("Some", [r.a?.[0]]);
        if (v === "Err") return makeVariant("None", []);
        return r;
      }
      case "map": {
        const v = variantOf();
        if (v === "Some" || v === "Ok") return makeVariant(v, [invoke(args[0], [r.a?.[0]])]);
        if (v === "None" || v === "Err") return r;
        return this.trap("map on an unsupported value", fn, ip);
      }
      case "and_then": {
        const v = variantOf();
        if (v === "Some" || v === "Ok") return invoke(args[0], [r.a?.[0]]);
        return r;
      }
      case "flatten": {
        const v = variantOf();
        if ((v === "Some" || v === "Ok") && r.a?.[0] && typeof r.a[0] === "object" && "$v" in r.a[0]) return r.a[0];
        return r;
      }
      case "get_or_insert": return r;
      default:
        if (r && typeof r === "object" && "$t" in r) return this.trap(`no method \`${name}\` found for type ${r.$t}`, fn, ip);
        return this.trap(`no method \`${name}\` found for value of type ${vmTypeName(r)}`, fn, ip);
    }
  }

  run(): { value: any; stdout: string; stderr: string; exitCode: number } {
    try {
      const value = this.runMain();
      return { value, stdout: this.stdout, stderr: this.stderr, exitCode: 0 };
    } catch (e) {
      if (e instanceof ExitSignal) return { value: null, stdout: this.stdout, stderr: this.stderr, exitCode: e.code };
      throw e;
    }
  }
}

function cmpVal(a: any, b: any): number {
  if (a === b) return 0;
  if (typeof a === "number" && typeof b === "number") return a < b ? -1 : 1;
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : 1;
  const sa = toDisplay(a), sb = toDisplay(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}
function clampI64(v: number): number {
  if (v > I64_MAX) return I64_MAX;
  if (v < I64_MIN) return I64_MIN;
  return v;
}
function shallowClone(v: any): any {
  if (Array.isArray(v)) return [...v];
  if (v && typeof v === "object") return { ...v };
  return v;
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

export function serializeBundle(bundle: Bundle): string {
  const plain = {
    main: bundle.main,
    structs: bundle.structs,
    variants: bundle.variants,
    release: bundle.release,
    source: bundle.source,
    functions: bundle.functions.map((f) => ({
      name: f.name, idx: f.idx, params: f.params, locals: f.locals,
      code: f.code, consts: f.consts, lines: f.lines, upCount: f.upCount,
      contractRequires: f.contractRequires, contractEnsures: f.contractEnsures,
      isMain: f.isMain,
    })),
  };
  return JSON.stringify(plain);
}
export function deserializeBundle(json: string): Bundle {
  const plain = JSON.parse(json);
  return plain as Bundle;
}
