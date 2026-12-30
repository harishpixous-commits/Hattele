// Every built-in function and method that only computes, once for the VM and for compiled JavaScript:
// the JavaScript backend puts this text into every program, the VM makes functions of it.
// Native code has its own in src/native, with the same names; test/builtins.ts compares all three.
//
// A built-in function is `__<name>`, a method `__<type>_<name>` with the types of signatures.ts;
// `num` is int and float. Arguments have the types that signatures.ts gives them: nothing is checked
// again here. The text is plain JavaScript for every host (Bun, Node, browsers), without backticks or `${`.

import { firstName } from "./signatures.ts";

export const COMMON = String.raw`
function __variant(n, ...a) { return { $v: n, a }; }

// ---- values as text ----
/** A number: the shortest digits that give it back, never with an exponent. Zero has no sign: an integer zero may be -0 here. */
function __num(v) {
  const a = v < 0 ? -v : v;
  if (a >= 1e-6 && a < 1e21) return "" + v;
  if (a === 0) return "0";
  if (v !== v) return "NaN";
  const sign = v < 0 ? "-" : "";
  if (a === Infinity) return sign + "inf";
  const [digits, e] = ("" + a).split("e"), n = +e, all = digits.replace(".", "");
  return sign + (n < 0 ? "0." + "0".repeat(-n - 1) + all : all.padEnd(n + 1, "0"));
}
/** A number with p decimals; what lies in the middle goes to the even digit. */
function __fixed(v, p) {
  const a = Math.abs(v), sign = v < 0 ? "-" : "";
  if (!(a < Infinity)) return __num(v);
  if (a < 1e21 && p < 100 && (a * 2 ** (p + 1)) % 2 !== 1) return sign + a.toFixed(p);
  let whole = a, parts = 1n; // a is whole / parts
  while (whole % 1) { whole *= 2; parts *= 2n; }
  const n = BigInt(whole) * 10n ** BigInt(p), rest = 2n * (n % parts);
  let q = n / parts;
  if (rest > parts || (rest === parts && q % 2n)) q++;
  const digits = String(q).padStart(p + 1, "0"), dot = digits.length - p;
  return sign + digits.slice(0, dot) + (p ? "." + digits.slice(dot) : "");
}
/** The names of the fields of a struct or enum value; what is not a field has a "$" in front, and "a" holds the values without names. */
function __fieldsOf(v) { return Object.keys(v).filter((k) => k[0] !== "$" && !(k === "a" && "$v" in v)); }
function __dbgVal(v) { return typeof v === "string" ? JSON.stringify(v) : __disp(v); }
function __disp(v) {
  if (typeof v === "string") return v;
  if (typeof v === "number") return __num(v);
  if (typeof v === "boolean") return v ? "true" : "false";
  if (v === null || v === undefined) return "()";
  if (typeof v !== "object") return typeof v === "function" ? "<closure>" : String(v);
  if (Array.isArray(v)) return "[" + v.map(__dbgVal).join(", ") + "]";
  if (v instanceof Map) return "{" + Array.from(v, (e) => __dbgVal(e[0]) + ": " + __dbgVal(e[1])).join(", ") + "}";
  if (v instanceof Set) return "{" + Array.from(v, __dbgVal).join(", ") + "}";
  if ("$fn" in v) return "<closure>";
  const named = __fieldsOf(v).map((k) => k.replace("$", "") + ": " + __dbgVal(v[k])).join(", ");
  if ("$v" in v) return v.$v + (named ? " { " + named + " }" : v.a.length ? "(" + v.a.map(__dbgVal).join(", ") + ")" : "");
  return (v.$t ?? "value") + (named ? " { " + named + " }" : " {}");
}
function __fmt(fmt, ...args) {
  let out = "", ai = 0, i = 0;
  while (i < fmt.length) {
    const ch = fmt[i];
    if (ch === "{") {
      if (fmt[i + 1] === "{") { out += "{"; i += 2; continue; }
      const close = fmt.indexOf("}", i);
      if (close < 0) { out += ch; i++; continue; }
      const spec = fmt.slice(i + 1, close), val = args[ai++];
      i = close + 1;
      if (!spec) { out += __disp(val); continue; }
      let text = spec.includes("?") ? __dbgVal(val) : __disp(val);
      let s = (spec.match(/^\w*:(.*)$/) || ["", ""])[1], align = "";
      const prec = s.match(/^\.(\d+)/);
      if (prec) {
        s = s.slice(prec[0].length);
        if (typeof val === "number") text = __fixed(val, +prec[1]);
        else if (typeof val === "string") text = [...text].slice(0, +prec[1]).join("");
      }
      if (/^[<>^]/.test(s)) { align = s[0]; s = s.slice(1); }
      const pad = /^\d+$/.test(s) ? +s - [...text].length : 0;
      if (pad > 0) {
        const left = align === "<" ? 0 : align === "^" ? Math.floor(pad / 2) : pad;
        text = " ".repeat(left) + text + " ".repeat(pad - left);
      }
      out += text;
      continue;
    }
    if (ch === "}" && fmt[i + 1] === "}") i++;
    out += ch; i++;
  }
  return out;
}

// ---- text as values ----
const __INTS = { i8: [-128, 127], i16: [-32768, 32767], i32: [-2147483648, 2147483647], u8: [0, 255], u16: [0, 65535], u32: [0, 4294967295], u64: [0, 9007199254740991], usize: [0, 9007199254740991] };
/** The value of the type that the whole text says, or undefined. */
function __read(s, type) {
  if (type === "str") return s;
  if (type === "char") return [...s].length === 1 ? s : undefined;
  const t = s.trim();
  if (type === "bool") return t === "true" ? true : t === "false" ? false : undefined;
  if (type === "f64" || type === "f32") {
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(t)) return Number(t);
    const m = /^([+-]?)(?:(inf|infinity)|nan)$/i.exec(t);
    return !m ? undefined : !m[2] ? NaN : m[1] === "-" ? -Infinity : Infinity;
  }
  const n = /^[+-]?\d+$/.test(t) ? Number(t) + 0 : NaN, r = __INTS[type] || [-9007199254740991, 9007199254740991];
  return n >= r[0] && n <= r[1] ? n : undefined;
}
/** The text itself is not part of the message: it may be a secret. */
function __unreadable(type) { return "cannot parse this text as " + type; }
function __str_parse(s, type) { const v = __read(s, type); return v === undefined ? __variant("Err", __unreadable(type)) : __variant("Ok", v); }
function __must(s, type) { const v = __read(s, type); if (v === undefined) throw new Error(__unreadable(type)); return v; }
function __int(v) { return typeof v === "number" ? __nearest(v, -9007199254740991, 9007199254740991) : typeof v === "boolean" ? (v ? 1 : 0) : __must(v, "i64"); }
function __float(v) { return typeof v === "number" ? v : __must(v, "f64"); }
/** The integer in lo..hi that is nearest to a float, on the way to zero; 0 for NaN. */
function __nearest(v, lo, hi) { return v !== v ? 0 : v <= lo ? lo : v >= hi ? hi : Math.trunc(v) + 0; }

// ---- order ----
/** Text by code point: UTF-16 units put emoji before some other characters. */
function __cmpStr(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    let x = a.charCodeAt(i), y = b.charCodeAt(i);
    if (x === y) continue;
    if (x >= 0xd800 && y >= 0xd800) { x = x < 0xe000 ? x + 0x2000 : x - 0x800; y = y < 0xe000 ? y + 0x2000 : y - 0x800; }
    return x < y ? -1 : 1;
  }
  return Math.sign(a.length - b.length);
}
const __rank = { None: 0, Some: 1, Ok: 0, Err: 1 };
/** Rust's order: false before true, sequences element by element, None before Some(_); NaN comes last. */
function __cmpVal(a, b) {
  if (a === b) return 0;
  if (typeof a === "number") return a < b ? -1 : a > b ? 1 : a === a ? (b === b ? 0 : -1) : b === b ? 1 : 0;
  if (typeof a === "string") return __cmpStr(a, b);
  if (typeof a === "boolean") return a ? 1 : -1;
  if (Array.isArray(a)) {
    for (let i = 0; i < a.length && i < b.length; i++) { const c = __cmpVal(a[i], b[i]); if (c) return c; }
    return Math.sign(a.length - b.length);
  }
  return a.$v === b.$v ? __cmpVal(a.a, b.a) : __rank[a.$v] - __rank[b.$v];
}
/** Like ==, part by part; closures, signals and handles are only equal to themselves. */
function __eq(a, b) {
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return a === b;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!__eq(a[i], b[i])) return false;
    return true;
  }
  if (a instanceof Map) {
    if (!(b instanceof Map) || a.size !== b.size) return false;
    for (const [k, v] of a) if (!(b.has(k) ? __eq(v, b.get(k)) : typeof k === "object" && Array.from(b).some((e) => __eq(k, e[0]) && __eq(v, e[1])))) return false;
    return true;
  }
  if (a instanceof Set) {
    if (!(b instanceof Set) || a.size !== b.size) return false;
    for (const x of a) if (!b.has(x) && !(typeof x === "object" && Array.from(b).some((y) => __eq(x, y)))) return false;
    return true;
  }
  if (a.$ref || a.$ht || "$fn" in a) return a === b;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => k in b && __eq(a[k], b[k]));
}
/** What a comparison closure says: a number, or "a comes before b" as a bool. */
function __order(f, a, b) { const c = f(a, b); return typeof c === "number" ? c : f(b, a) - c; }
/** The first smallest or, like Rust, the last largest element. */
function __best(list, min, cmp) {
  if (!list.length) return __variant("None");
  let m = list[0];
  for (let i = 1; i < list.length; i++) { const c = cmp(list[i], m); if (min ? c < 0 : c >= 0) m = list[i]; }
  return __variant("Some", m);
}

// ---- what a value is ----
/** A copy that shares nothing that can change. Closures, signals and handles ($ref) stay the ones they are. */
function __clone(v) {
  if (typeof v !== "object" || v === null) return v;
  if (Array.isArray(v)) return v.map((x) => __clone(x));
  if (v instanceof Map) return new Map(Array.from(v, (e) => [__clone(e[0]), __clone(e[1])]));
  if (v instanceof Set) return new Set(Array.from(v, (x) => __clone(x)));
  if (v.$ref || v.$ht || "$fn" in v || Object.getPrototypeOf(v) !== Object.prototype) return v;
  const copy = {};
  for (const k of Object.keys(v)) copy[k] = __clone(v[k]);
  return copy;
}
/** The type whose methods a value has, where only the value tells. An integer and a float look the same. */
function __kind(v) {
  if (typeof v === "string") return "str";
  if (typeof v === "number") return "num";
  if (Array.isArray(v)) return "Vec";
  if (v instanceof Map) return "Map";
  if (v instanceof Set) return "HashSet";
  const n = v === null || typeof v !== "object" ? "" : v.$v;
  return n === "Some" || n === "None" ? "Option" : n === "Ok" || n === "Err" ? "Result" : "any";
}

// ---- numbers ----
function __gcd(a, b) { a = Math.abs(a); b = Math.abs(b); while (b) { const t = a % b; a = b; b = t; } return a; }
/** An integer above this is not exact any more. */
const __MAX = 9007199254740991;
function __tooLarge(what) { throw new Error("overflow: " + what + " does not fit in i64"); }
/** Integers that wrap have 54 bits: the most that a number holds exactly. */
function __wrap(n) { return Number(BigInt.asIntN(54, n)); }
function __saturate(n) { return __nearest(n, -9007199254740991, 9007199254740991); }
function __quotient(a, b) { if (b === 0) throw new Error("division by zero"); return Math.trunc(a / b); }
function __remainder(a, b) { if (b === 0) throw new Error("remainder by zero"); return a % b; }
function __float_rem_euclid(a, b) { const r = a % b; return r < 0 ? r + Math.abs(b) : r; }
function __float_div_euclid(a, b) { const q = Math.trunc(a / b); return a % b < 0 ? (b > 0 ? q - 1 : q + 1) : q; }

function __is_prime(n) {
  if (n < 4) return n > 1;
  if (n % 2 === 0 || n % 3 === 0) return false;
  for (let p = 5; p * p <= n; p += 6) if (n % p === 0 || n % (p + 2) === 0) return false;
  return true;
}
function __prime_factors(n) {
  const out = [];
  n = Math.abs(n);
  if (n < 2) return out;
  while (n % 2 === 0) { out.push(2); n /= 2; }
  for (let p = 3; p * p <= n; p += 2) while (n % p === 0) { out.push(p); n /= p; }
  if (n > 1) out.push(n);
  return out;
}
function __binom(n, k) {
  if (n < 0 || k < 0 || k > n) return 0;
  if (k > n - k) k = n - k;
  let r = 1;
  for (let i = 1; i <= k; i++) {
    const p = r * (n - k + i);
    r = p <= __MAX ? p / i : Number(BigInt(r) * BigInt(n - k + i) / BigInt(i));
    if (r > __MAX) throw new Error("binom overflow");
  }
  return r;
}
function __mod_pow(b, e, m) {
  if (m <= 0) throw new Error("mod_pow: modulus must be positive");
  if (e < 0) throw new Error("mod_pow: negative exponent is not supported");
  const mod = BigInt(m);
  let r = 1n % mod, p = ((BigInt(b) % mod) + mod) % mod, x = BigInt(e);
  for (; x > 0n; x >>= 1n) { if (x & 1n) r = (r * p) % mod; p = (p * p) % mod; }
  return Number(r);
}

// ---- JSON ----
const __JSON_DEPTH = 500;
/** What JSON.parse or a database gives, as a Json value. Throws when __jsonRead has to look at the text. */
function __toJson(v, depth) {
  if (v === null || v === undefined) return __variant("Null");
  if (typeof v === "string") return __variant("Str", v);
  if (typeof v === "number" || typeof v === "bigint") return __variant("Num", Number(v));
  if (typeof v === "boolean") return __variant("Bool", v);
  if (depth >= __JSON_DEPTH) throw null;
  if (ArrayBuffer.isView(v)) v = Array.from(v);
  if (Array.isArray(v)) return __variant("Arr", v.map((x) => __toJson(x, depth + 1)));
  const keys = Object.keys(v), m = new Map();
  if (keys.length > 1 && /^\d+$/.test(keys[0])) throw null; // JavaScript puts such keys before the others
  for (const k of keys) m.set(k, __toJson(v[k], depth + 1));
  return __variant("Obj", m);
}
/** Reads JSON text with the order of its keys, up to a depth, and says what is wrong with it. */
function __jsonRead(s) {
  const space = /[ \t\n\r]*/y, number = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  const string = /"[^"\\\u0000-\u001f]*(?:\\(?:["\\\/bfnrt]|u[0-9a-fA-F]{4})[^"\\\u0000-\u001f]*)*"/y;
  let i = 0;
  const bad = (what) => { throw new Error("invalid JSON: " + what); };
  const place = () => "character " + ([...s.slice(0, i)].length + 1);
  const unexpected = () => bad(i < s.length ? "unexpected " + JSON.stringify(String.fromCodePoint(s.codePointAt(i))) + " at " + place() : "it ends too early");
  const take = (re) => { re.lastIndex = i; const m = re.exec(s); if (m) i = re.lastIndex; return m && m[0]; };
  const next = () => { take(space); return s[i]; };
  const text = () => { const t = take(string); return t === null ? bad("the string at " + place() + " is not valid") : JSON.parse(t).replace(/\p{Cs}/gu, "\ufffd"); };
  const value = (depth) => {
    const c = next();
    if (c === "{" || c === "[") {
      if (depth >= __JSON_DEPTH) bad("more than " + __JSON_DEPTH + " levels");
      const list = c === "[", end = list ? "]" : "}", items = list ? [] : new Map();
      i++;
      if (next() !== end) for (;;) {
        if (list) items.push(value(depth + 1));
        else {
          if (next() !== '"') unexpected();
          const k = text();
          if (next() !== ":") unexpected();
          i++;
          items.set(k, value(depth + 1));
        }
        if (next() === end) break;
        if (s[i] !== ",") unexpected();
        i++;
      }
      i++;
      return __variant(list ? "Arr" : "Obj", items);
    }
    if (c === '"') return __variant("Str", text());
    for (const [word, v] of [["true", __variant("Bool", true)], ["false", __variant("Bool", false)], ["null", __variant("Null")]]) if (s.startsWith(word, i)) { i += word.length; return v; }
    const n = take(number);
    return n === null ? unexpected() : __variant("Num", Number(n));
  };
  const v = value(0);
  return next() === undefined ? v : unexpected();
}
function __json_parse(s) {
  try { if (!/\\u[dD]/.test(s)) return __variant("Ok", __toJson(JSON.parse(s), 0)); } catch (e) { /* read it again */ }
  try { return __variant("Ok", __jsonRead(s)); } catch (e) { return __variant("Err", e.message); }
}
/** The plain JavaScript value of a Json value. */
function __fromJson(v) {
  if (!v || typeof v !== "object" || !("$v" in v)) return v ?? null;
  const x = v.a[0];
  if (v.$v === "Arr") return x.map(__fromJson);
  if (v.$v === "Obj") return Object.fromEntries(Array.from(x, (e) => [__disp(e[0]), __fromJson(e[1])]));
  return v.$v === "Bool" || v.$v === "Num" || v.$v === "Str" ? x : null;
}
/**
 * JSON text of any value. Json variants stand for themselves; Some(x) is x and None is null;
 * a struct or Map is an object, a HashSet or tuple an array; any other enum value is "Name",
 * {"Name": x}, {"Name": [x, y]} or {"Name": {"field": x}}.
 */
function __json_stringify(v) {
  if (v === null || v === undefined || typeof v === "function") return "null";
  if (typeof v !== "object") return typeof v === "bigint" ? String(v) : JSON.stringify(v);
  if (Array.isArray(v) || v instanceof Set) return "[" + Array.from(v, (x) => __json_stringify(x)).join(",") + "]";
  if (v instanceof Map) return "{" + Array.from(v, (e) => JSON.stringify(__disp(e[0])) + ":" + __json_stringify(e[1])).join(",") + "}";
  const named = __fieldsOf(v).map((k) => JSON.stringify(k.replace("$", "")) + ":" + __json_stringify(v[k])).join(",");
  if (!("$v" in v)) return "{" + named + "}";
  switch (v.$v) {
    case "Null": case "None": return "null";
    case "Bool": case "Num": case "Str": case "Arr": case "Obj": case "Some": if (v.a.length === 1) return __json_stringify(v.a[0]);
  }
  const tag = JSON.stringify(v.$v);
  return named ? "{" + tag + ":{" + named + "}}" : v.a.length ? "{" + tag + ":" + __json_stringify(v.a.length === 1 ? v.a[0] : v.a) + "}" : tag;
}

// ---- bytes, base64 ----
function __utf8Bytes(s) { return typeof Buffer !== "undefined" ? [...Buffer.from(s, "utf8")] : [...new TextEncoder().encode(s)]; }
function __utf8String(bytes) { return typeof Buffer !== "undefined" ? Buffer.from(bytes).toString("utf8") : new TextDecoder("utf-8", { ignoreBOM: true }).decode(new Uint8Array(bytes)); }
function __base64_encode(s) { return typeof Buffer !== "undefined" ? Buffer.from(s, "utf8").toString("base64") : btoa(__utf8Bytes(s).map((b) => String.fromCharCode(b)).join("")); }
function __base64url_encode(s) { return __base64_encode(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
/** The bytes that base64 text stands for, or null; url: with - and _ in place of + and /. */
function __b64Bytes(s, url) {
  if (!url) s = s.replace(/[ \t\r\n]+/g, "");
  if (!(url ? /^[\w-]*={0,2}$/ : /^[A-Za-z0-9+\/]*={0,2}$/).test(s)) return null;
  const t = s.replace(/=+$/, "").replace(/-/g, "+").replace(/_/g, "/");
  if (t.length % 4 === 1 || (t.length < s.length && s.length % 4)) return null;
  return typeof Buffer !== "undefined" ? Buffer.from(t, "base64") : Uint8Array.from(atob(t), (c) => c.charCodeAt(0));
}
function __base64_decode(s) { const b = __b64Bytes(s, false); return b ? __variant("Ok", __utf8String(b)) : __variant("Err", "invalid base64"); }
function __base64url_decode(s) { const b = __b64Bytes(s, true); return b ? __variant("Ok", __utf8String(b)) : __variant("Err", "invalid base64url"); }
/** Does the token name the one algorithm that counts? A token that asks for another one is never valid. */
function __jwtIsHs256(token) {
  try { return token.split(".").length === 3 && JSON.parse(__base64url_decode(token.split(".")[0]).a[0]).alg === "HS256"; } catch (e) { return false; }
}
function __jwt_claims(token) { const parts = token.split("."); return parts.length === 3 ? __base64url_decode(parts[1]) : __variant("Err", "malformed JWT"); }

// ---- URLs, forms, cookies, CSV ----
function __url_encode(s) { return encodeURIComponent(s.replace(/\p{Cs}/gu, "\ufffd")).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase()); }
/** Text with the bytes that its %41 stand for. */
function __unescapeUrl(s) { return s.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => __utf8String(run.slice(1).split("%").map((h) => parseInt(h, 16)))); }
function __url_decode(s) { return __unescapeUrl(s.replace(/\+/g, " ")); }
function __url_query_parse(q) {
  const m = new Map();
  for (const pair of q.split("&")) {
    if (!pair) continue;
    const eq = pair.indexOf("=");
    if (eq < 0) m.set(__url_decode(pair), "");
    else m.set(__url_decode(pair.slice(0, eq)), __url_decode(pair.slice(eq + 1)));
  }
  return m;
}
function __url_query_build(m) { return [...m.keys()].sort(__cmpStr).map((k) => __url_encode(k) + "=" + __url_encode(m.get(k))).join("&"); }
function __query_get(q, name) { return __url_query_parse(q).get(name) ?? ""; }
function __parse_cookies(h) {
  const m = new Map();
  for (const part of h.split(";")) {
    const seg = part.trim(), eq = seg.indexOf("=");
    if (eq > 0) m.set(seg.slice(0, eq).trim(), seg.slice(eq + 1).trim());
  }
  return m;
}
/** A name and a value that can stand in a header: nothing in them may start another one. */
function __header(what, name, value) {
  if (!/^[\w!#$%&'*+.^\x60|~-]+$/.test(name)) throw new Error(what + ": " + JSON.stringify(name) + " is not a valid name");
  if (/[\x00-\x08\x0a-\x1f\x7f]/.test(value) || (what === "make_cookie" && value.includes(";"))) throw new Error(what + ": the value of " + name + " has a character that is not allowed");
}
function __make_cookie(name, value, age) { __header("make_cookie", name, value); return name + "=" + value + "; Path=/; HttpOnly; Max-Age=" + __num(age); }
function __multipart_parse(body, boundary) {
  const segments = body.split("--" + boundary), out = [];
  for (let i = 1; i < segments.length; i++) {
    let seg = segments[i];
    if (seg.startsWith("--")) break;
    if (seg.startsWith("\r\n")) seg = seg.slice(2);
    else if (seg.startsWith("\n")) seg = seg.slice(1);
    const crlf = seg.indexOf("\r\n\r\n"), lf = seg.indexOf("\n\n");
    let head = "", data = seg, name = "", filename = "", type = "";
    if (crlf >= 0) { head = seg.slice(0, crlf); data = seg.slice(crlf + 4); }
    else if (lf >= 0) { head = seg.slice(0, lf); data = seg.slice(lf + 2); }
    if (data.endsWith("\r\n")) data = data.slice(0, -2);
    else if (data.endsWith("\n")) data = data.slice(0, -1);
    for (const line of head.split(/\r?\n/)) {
      const colon = line.indexOf(":");
      if (colon < 0) continue;
      const key = line.slice(0, colon).trim().toLowerCase(), value = line.slice(colon + 1).trim();
      if (key === "content-type") type = value;
      if (key !== "content-disposition") continue;
      const n = value.match(/(?:^|[;\s])name="([^"]*)"/), f = value.match(/(?:^|[;\s])filename="([^"]*)"/);
      if (n) name = n[1];
      if (f) filename = f[1];
    }
    out.push(new Map([["name", name], ["filename", filename], ["content_type", type], ["data", data]]));
  }
  return out;
}
function __csv_parse(text) {
  const chars = Array.from(text), rows = [];
  let row = [], field = "", quoted = false;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (quoted) {
      if (ch === '"') { if (chars[i + 1] === '"') { field += '"'; i++; } else quoted = false; }
      else field += ch;
    } else if (ch === '"' && field === "") quoted = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\n" || (ch === "\r" && chars[i + 1] !== "\n")) { row.push(field); rows.push(row); row = []; field = ""; }
    else if (ch !== "\r") field += ch;
  }
  if (quoted) return __variant("Err", "unterminated quoted CSV field");
  if (field !== "" || row.length > 0) { row.push(field); rows.push(row); }
  return __variant("Ok", rows);
}
function __csv_build(rows) {
  return rows.map((r) => r.map((f) => { const s = __disp(f); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }).join(",")).join("\n");
}

// ---- dates and money ----
function __floorDiv(a, b) { return Math.floor(a / b); }
function __daysFromCivil(y0, m, d) {
  const y = m <= 2 ? y0 - 1 : y0, era = __floorDiv(y, 400), yoe = y - era * 400;
  const doy = __floorDiv(153 * (m > 2 ? m - 3 : m + 9) + 2, 5) + d - 1;
  return era * 146097 + yoe * 365 + __floorDiv(yoe, 4) - __floorDiv(yoe, 100) + doy - 719468;
}
function __civilFromDays(z0) {
  const z = z0 + 719468, era = __floorDiv(z, 146097), doe = z - era * 146097;
  const yoe = __floorDiv(doe - __floorDiv(doe, 1460) + __floorDiv(doe, 36524) - __floorDiv(doe, 146096), 365);
  const doy = doe - (365 * yoe + __floorDiv(yoe, 4) - __floorDiv(yoe, 100)), mp = __floorDiv(5 * doy + 2, 153);
  const m = mp < 10 ? mp + 3 : mp - 9, y = yoe + era * 400;
  return [m <= 2 ? y + 1 : y, m, doy - __floorDiv(153 * mp + 2, 5) + 1];
}
function __date_parse_ms(s) {
  const m = s.trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?\s*(Z|[+-]\d{2}:?\d{2})?)?$/);
  if (!m) return __variant("Err", "invalid ISO date: " + s);
  const y = +m[1], mo = +m[2], d = +m[3], leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  if (mo < 1 || mo > 12 || d < 1 || d > [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1]) return __variant("Err", "invalid calendar date: " + s);
  const hh = +(m[4] ?? 0), mi = +(m[5] ?? 0), ss = +(m[6] ?? 0), ms = +(m[7] ?? "0").padEnd(3, "0"), tz = m[8];
  if (hh > 23 || mi > 59 || ss > 59) return __variant("Err", "invalid time of day: " + s);
  const zone = tz && tz !== "Z" ? (tz[0] === "-" ? -1 : 1) * (+tz.slice(1, 3) * 60 + +tz.slice(-2)) : 0;
  return __variant("Ok", __daysFromCivil(y, mo, d) * 86400000 + ((hh * 60 + mi) * 60 + ss) * 1000 + ms - zone * 60000);
}
function __date_format_ms(ms) {
  const days = __floorDiv(ms, 86400000), t = ms - days * 86400000, [y, m, d] = __civilFromDays(days);
  const two = (n) => String(n).padStart(2, "0"), rest = t % 1000, year = Math.abs(y);
  return (y === year && y <= 9999 ? String(y).padStart(4, "0") : (y < 0 ? "-" : "+") + String(year).padStart(6, "0")) + "-" + two(m) + "-" + two(d) + "T" + two(__floorDiv(t, 3600000)) + ":" + two(__floorDiv(t, 60000) % 60) + ":" + two(__floorDiv(t, 1000) % 60) + (rest ? "." + String(rest).padStart(3, "0") : "") + "Z";
}
function __money_parse(s) {
  const m = s.trim().replace(/,/g, "").match(/^(-?)(\d+)(?:\.(\d{1,2}))?$/), cents = m ? +m[2] * 100 + +(m[3] ?? "0").padEnd(2, "0") : NaN;
  if (!Number.isSafeInteger(cents)) return __variant("Err", "invalid money amount: " + s);
  return __variant("Ok", m[1] ? 0 - cents : cents);
}
function __money_format(cents) {
  const a = Math.abs(cents);
  return (cents < 0 ? "-" : "") + String(__floorDiv(a, 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ",") + "." + String(a % 100).padStart(2, "0");
}

// ---- command line ----
function __has_flag(list, name) { return list.some((t) => t === name || t.startsWith(name + "=")); }
function __flag_value(list, name, fallback) {
  const exact = list.indexOf(name), pref = list.find((t) => t.startsWith(name + "="));
  return exact >= 0 ? list[exact + 1] ?? fallback : pref !== undefined ? pref.slice(name.length + 1) : fallback;
}
function __positionals(list) {
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const t = list[i];
    if (t === "--") return out.concat(list.slice(i + 1));
    if (!t.startsWith("-") || t === "-") out.push(t);
    else if (!t.includes("=") && i + 1 < list.length && !list[i + 1].startsWith("-")) i++;
  }
  return out;
}

// ---- HTML ----
function __escape(s) { return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;"); }
function __ui_text(v) { return __escape(__disp(v)); }
const __VOID_TAGS = ["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"];
function __isVoid(tag) { return __VOID_TAGS.includes(tag.toLowerCase()); }
function __tagName(what, tag) { if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(tag)) throw new Error(what + ": invalid tag name " + JSON.stringify(tag)); return tag; }
function __attrName(what, key) { if (!/^[A-Za-z_:][A-Za-z0-9_.:-]*$/.test(key)) throw new Error(what + ": invalid attribute name " + JSON.stringify(key)); return key; }
function __ui_el(tag, attrs, children) {
  __tagName("ui_el", tag);
  let out = "<" + tag;
  for (const [key, v] of attrs) {
    __attrName("ui_el", key);
    if (v !== null && v !== undefined && v !== false) out += " " + key + "=\"" + __ui_text(v) + "\"";
  }
  return out + ">" + (__isVoid(tag) ? "" : children.join("") + "</" + tag + ">");
}
/** CSS that cannot leave its element. */
function __cssText(css) { return css.replace(/<\/style/gi, "<\\/style"); }
function __ui_doc(title, body, css) {
  const style = css ? "\n  <style>" + __cssText(css) + "</style>" : "";
  return "<!doctype html>\n<html lang=\"en\">\n<head>\n  <meta charset=\"utf-8\">\n  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n  <title>" + __escape(title) + "</title>" + style + "\n</head>\n<body>\n" + body + "\n</body>\n</html>";
}
function __ui_fragment(parts) { return parts.join(""); }
function __ui_classes(names) { return names.map((n) => n.trim()).filter(Boolean).join(" "); }

function __htHash(s) { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0; return h.toString(36); }
function __htScopeClass(scope) { return "ht-" + scope.replace(/[^A-Za-z0-9_-]/g, "-"); }
/** CSS that only reaches into the element with the class of its scope. */
function __htScopeCss(scope, css) {
  const cls = "." + __htScopeClass(scope);
  const inside = (p) => p === ":host" ? cls : p.includes(":self") ? p.replace(/:self/g, cls) : /^(body|html|root)$/.test(p) ? p : cls + " " + p;
  const rules = (src) => {
    let out = "", i = 0;
    while (i < src.length) {
      if (/\s/.test(src[i])) { out += src[i++]; continue; }
      if (src.startsWith("/*", i)) { const end = src.indexOf("*/", i + 2); if (end < 0) break; i = end + 2; continue; }
      const at = src[i] === "@";
      let j = i, depth = 1;
      while (j < src.length && src[j] !== "{" && !(at && src[j] === ";")) j++;
      if (j === src.length || src[j] === ";") { out += src.slice(i, j + 1); i = j + 1; continue; }
      let k = j + 1;
      for (; k < src.length; k++) { if (src[k] === "{") depth++; else if (src[k] === "}" && --depth === 0) break; }
      const head = src.slice(i, j), body = src.slice(j + 1, k);
      out += (at ? head : head.split(",").map((p) => p.trim()).filter(Boolean).map(inside).join(", ")) + "{" + (/^@(media|supports|layer|container|document)/i.test(head) ? rules(body) : body) + "}";
      i = k + 1;
    }
    return out;
  };
  return rules(css);
}
/** The parameters of a route like /user/:id when the path is one of its paths, or null. */
function __htMatchRoute(pattern, path) {
  const parts = (p) => { const s = p.replace(/^\/+|\/+$/g, ""); return s ? s.split("/") : []; };
  const q = path.indexOf("?"), have = parts(q < 0 ? path : path.slice(0, q)), params = q < 0 ? new Map() : __url_query_parse(path.slice(q + 1));
  const rest = pattern === "*" || pattern.endsWith("/*"), want = parts(rest ? pattern.slice(0, -1) : pattern);
  if (rest ? have.length < want.length : have.length !== want.length) return null;
  for (let i = 0; i < want.length; i++) {
    if (want[i][0] === ":") params.set(want[i].slice(1), __unescapeUrl(have[i]));
    else if (want[i] !== "*" && want[i] !== have[i]) return null;
  }
  if (rest) params.set("*", have.slice(want.length).map(__unescapeUrl).join("/"));
  return params;
}

// ---- files, programs, headers and memory: only the part that computes ----
/** How curl is called. Only HTTP: a file:// address would go around what the program may read. */
function __curlArgs(url, more) { return ["-sS", "-m", "15", "--proto", "=http,https", ...more, "--", url]; }
function __postArgs(url, body, type) { return __curlArgs(url, ["-X", "POST", "-H", "content-type: " + type, "--data-binary", body]); }
/** The same for fetch, which would also read files. */
function __webAddress(url) { if (!/^https?:/i.test(url)) throw new Error("only http and https addresses are allowed"); return url; }
function __port(n) { if (n >= 0 && n <= 65535) return n; throw new Error("port " + n + " is not between 0 and 65535"); }
/** A name and a value that the environment can hold. */
function __envPair(name, value) {
  if (!name || /[=\0]/.test(name)) throw new Error("set_env: " + JSON.stringify(name) + " is not a valid name");
  if (value.includes("\0")) throw new Error("set_env: the value of " + name + " has a character that is not allowed");
}
/** The rounds, salt and hash of a text that password_hash has made, or null. */
function __passwordParts(stored) {
  const parts = stored.split("$"), rounds = /^\d{1,9}$/.test(parts[1] ?? "") ? +parts[1] : 0;
  if (parts.length !== 4 || parts[0] !== "pbkdf2" || rounds < 1) return null;
  const salt = __b64Bytes(parts[2], false), hash = __b64Bytes(parts[3], false);
  return salt && hash && hash.length === 32 ? [rounds, salt, hash] : null;
}
function __path_join(a, b) { return !a || !b ? a || b : a.replace(/[\\/]+$/, "") + "/" + b.replace(/^[\\/]+/, ""); }
function __path_name(p) { return p.replace(/[\\/]+$/, "").split(/[\\/]/).pop(); }
function __path_ext(p) { const name = p.split(/[\\/]/).pop(), dot = name.lastIndexOf("."); return dot > 0 ? name.slice(dot + 1) : ""; }
/** A pattern sees characters, not halves of them, where it can be read that way. */
function __regex(p, flags) { try { return new RegExp(p, flags + "u"); } catch (e) { return new RegExp(p, flags); } }
function __regex_test(p, s) { return __regex(p, "").test(s); }
function __regex_find(p, s) { const m = __regex(p, "").exec(s); return m ? m[0] : ""; }
function __regex_replace(p, s, by) { return s.replace(__regex(p, "g"), by); }
function __response(status, body, contentType) { return { $t: "Response", status, body, contentType, headers: new Map() }; }
/** What a handler returns, as a Response. */
function __reply(v) { return v !== null && typeof v === "object" && v.$t === "Response" ? v : typeof v === "string" ? __respond(200, v) : __json_response(v); }
function __respond(status, body) { return __response(status, body, "text/plain; charset=utf-8"); }
function __html_response(body) { return __response(200, body, "text/html; charset=utf-8"); }
function __json_response(v) { return __response(200, __json_stringify(v), "application/json"); }
function __with_header(r, name, value) { __header("with_header", name, value); return { ...r, headers: new Map(r.headers).set(name, value) }; }
function __redirect(url) { return __with_header(__respond(302, ""), "Location", url); }
function __with_cors(r) {
  return { ...r, headers: new Map(r.headers).set("access-control-allow-origin", "*").set("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS").set("access-control-allow-headers", "Content-Type, Authorization") };
}
/** What with_capacity and reserve asked for. */
const __room = new WeakMap();
function __make_room(what, list, n) {
  if (n < 0) throw new Error(what + " expects a non-negative capacity");
  if (n > 100000000) throw new Error(what + " capacity is too large");
  if (n > (__room.get(list) ?? 0)) __room.set(list, n);
  return list;
}
function __vec_with_capacity(n) { return __make_room("vec_with_capacity()", [], n); }
function __map_with_capacity(n) { return __make_room("map_with_capacity()", new Map(), n); }
function __map_new() { return new Map(); }
function __set_new() { return new Set(); }
function __map_get_or(m, k, x) { return m.has(k) ? m.get(k) : x; }
/** The bytes that an arena counts for a value. */
function __sizeOf(v) {
  if (typeof v === "string") return 16 + 2 * __str_len(v);
  if (typeof v !== "object" || v === null || v.$ref || v.$ht || "$fn" in v) return 16;
  return Array.isArray(v) ? 32 + 16 * v.length : 64 + 16 * (v instanceof Map || v instanceof Set ? v.size : __fieldsOf(v).length + ("$v" in v ? v.a.length : 0));
}
function __arena_new() { return { $t: "Arena", $ref: 1, items: [] }; }
function __arena_alloc(a, v) { a.items.push(v); return v; }
function __arena_vec(a) { return __arena_alloc(a, []); }
function __arena_string(a, s) { return __arena_alloc(a, s); }
function __arena_used(a) { return a.items.reduce((n, v) => n + __sizeOf(v), 0); }
function __arena_count(a) { return a.items.length; }
function __arena_reset(a) { a.items.length = 0; return null; }
function __pool_new() { return { $t: "Pool", $ref: 1, items: [] }; }
function __pool_get(p) { return p.items.length ? p.items.pop() : []; }
function __pool_put(p, v) { v.length = 0; if (p.items.length < 64) p.items.push(v); return null; }
function __pool_size(p) { return p.items.length; }

// ---- values as parameters of a query ----
/** The text of a parameter for PostgreSQL, or null. */
function __pgParamText(v) {
  if (v !== null && typeof v === "object" && "$v" in v) v = v.$v === "None" || v.$v === "Null" ? null : v.$v === "Str" || v.$v === "Num" || v.$v === "Bool" || v.$v === "Some" ? v.a[0] : __json_stringify(v);
  if (v === null || v === undefined) return null;
  return typeof v === "object" ? (v.$v ? __pgParamText(v) : __json_stringify(v)) : __disp(v);
}
function __myEscapeString(s) {
  const marks = { "\0": "\\0", "\n": "\\n", "\r": "\\r", "\\": "\\\\", "'": "\\'", '"': '\\"', "\x1a": "\\Z" };
  return s.replace(/[\0\n\r\\'"\x1a]/g, (c) => marks[c]);
}
/** A parameter as it stands in the text of a MySQL query. */
function __myParamLiteral(v) {
  if (v !== null && typeof v === "object" && ("$v" in v) && (v.$v === "Str" || v.$v === "Num" || v.$v === "Bool" || v.$v === "Some")) return __myParamLiteral(v.a[0]);
  if (typeof v === "boolean") return v ? "1" : "0";
  const text = __pgParamText(v);
  return text === null ? "NULL" : typeof v === "number" ? text : "'" + __myEscapeString(text) + "'";
}
/** A MySQL query with its parameters in place of the "?" that stand outside of quotes. */
function __myInterpolate(sql, params) {
  let out = "", n = 0, quote = "";
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (quote) {
      out += ch;
      if (ch === "\\" && quote !== "\x60" && i + 1 < sql.length) out += sql[++i];
      else if (ch === quote) { if (sql[i + 1] === quote && quote !== "\x60") out += sql[++i]; else quote = ""; }
    } else if (ch === "?") {
      if (n >= params.length) throw new Error("my_query_p: not enough parameters for placeholders");
      out += __myParamLiteral(params[n++]);
    } else { if (ch === "'" || ch === '"' || ch === "\x60") quote = ch; out += ch; }
  }
  if (n !== params.length) throw new Error("my_query_p: " + params.length + " parameter(s) supplied but " + n + " placeholder(s) used");
  return out;
}

// ---- methods of numbers ----
function __num_abs(v) { return Math.abs(v); }
function __num_sqrt(v) { return Math.sqrt(v); }
function __num_floor(v) { return Math.floor(v); }
function __num_ceil(v) { return Math.ceil(v); }
/** Half goes away from zero. */
function __num_round(v) { return v < 0 ? -Math.round(-v) : Math.round(v); }
function __num_trunc(v) { return Math.trunc(v); }
function __num_fract(v) { return v - Math.trunc(v); }
function __num_sin(v) { return Math.sin(v); }
function __num_cos(v) { return Math.cos(v); }
function __num_tan(v) { return Math.tan(v); }
function __num_ln(v) { return Math.log(v); }
function __num_log2(v) { return Math.log2(v); }
function __num_log10(v) { return Math.log10(v); }
function __num_exp(v) { return Math.exp(v); }
/** 1 to any power is 1, also to NaN, which only JavaScript sees in another way. */
function __num_powf(v, n) { return v === 1 || (v === -1 && Math.abs(n) === Infinity) ? 1 : v ** n; }
/** A number wins over NaN. */
function __num_min(a, b) { return a <= b || b !== b ? a : b; }
function __num_max(a, b) { return a >= b || b !== b ? a : b; }
function __num_clamp(v, lo, hi) { if (!(lo <= hi)) throw new Error("clamp: " + __num(lo) + " is not at most " + __num(hi)); return v < lo ? lo : v > hi ? hi : v; }
function __num_partial_cmp(a, b) { return a !== a || b !== b ? __variant("None") : __variant("Some", __cmpVal(a, b)); }
function __float_signum(v) { return v > 0 || Object.is(v, 0) ? 1 : v !== v ? v : -1; }
function __float_is_nan(v) { return v !== v; }
function __float_is_infinite(v) { return Math.abs(v) === Infinity; }
function __float_is_finite(v) { return Number.isFinite(v); }
function __int_signum(v) { return Math.sign(v); }
function __int_pow(v, n) {
  if (n < 0) throw new Error("pow: the exponent " + n + " is negative");
  let r = 1;
  for (let k = n, p = v; k > 0; k = Math.floor(k / 2)) { if (k % 2) r *= p; p *= p; }
  return Math.abs(r) <= __MAX ? r : __tooLarge(v + " to the power of " + n);
}
function __int_gcd(a, b) { return __gcd(a, b); }
function __int_lcm(a, b) {
  if (!a || !b) return 0;
  const q = Math.abs(a) / __gcd(a, b), p = Math.abs(b);
  return q * p <= __MAX ? q * p : __tooLarge(BigInt(q) * BigInt(p));
}
function __int_rem_euclid(a, b) { return __remainder(a, b) < 0 ? (a % b) + Math.abs(b) : a % b; }
function __int_div_euclid(a, b) { const q = __quotient(a, b); return a % b < 0 ? (b > 0 ? q - 1 : q + 1) : q; }
function __int_wrapping_add(a, b) { const r = a + b; return Number.isSafeInteger(r) ? r : __wrap(BigInt(a) + BigInt(b)); }
function __int_wrapping_sub(a, b) { const r = a - b; return Number.isSafeInteger(r) ? r : __wrap(BigInt(a) - BigInt(b)); }
function __int_wrapping_mul(a, b) { const r = a * b; return Number.isSafeInteger(r) ? r : __wrap(BigInt(a) * BigInt(b)); }
function __int_wrapping_div(a, b) { return __quotient(a, b); }
function __int_wrapping_rem(a, b) { return __remainder(a, b); }
function __int_wrapping_neg(v) { return __wrap(-BigInt(v)); }
function __int_saturating_add(a, b) { return __saturate(a + b); }
function __int_saturating_sub(a, b) { return __saturate(a - b); }
function __int_saturating_mul(a, b) { return __saturate(a * b); }
function __int_saturating_div(a, b) { return __saturate(__quotient(a, b)); }
function __int_saturating_neg(v) { return __saturate(-v); }

// ---- methods of str and char ----
/** Characters, not UTF-16 units. */
function __str_len(s) {
  let n = s.length;
  for (let i = 1; i < s.length; i++) if (s.charCodeAt(i) >= 0xdc00 && s.charCodeAt(i) <= 0xdfff && (s.charCodeAt(i - 1) & 0xfc00) === 0xd800) n--;
  return n;
}
function __str_is_empty(s) { return s === ""; }
/** Where character i starts, or -1. */
function __place(s, i) {
  if (i < 0) return -1;
  let at = 0;
  for (; i > 0 && at < s.length; i--) at += s.codePointAt(at) > 0xffff ? 2 : 1;
  return at < s.length ? at : -1;
}
function __str_get(s, i) { const at = __place(s, i); return at < 0 ? __variant("None") : __variant("Some", String.fromCodePoint(s.codePointAt(at))); }
function __str_chars(s) { return Array.from(s); }
function __str_split(s, by) { return by === "" ? Array.from(s) : s.split(by); }
function __str_split_whitespace(s) { return s.split(/\s+/).filter((x) => x !== ""); }
/** What follows the last line break is a line only when there is something. */
function __str_lines(s) { const l = s.split(/\r?\n/); if (l[l.length - 1] === "") l.pop(); return l; }
function __str_bytes(s) { return __utf8Bytes(s); }
function __str_trim(s) { return s.trim(); }
function __str_trim_start(s) { return s.trimStart(); }
function __str_trim_end(s) { return s.trimEnd(); }
function __str_to_lowercase(s) { return s.toLowerCase(); }
function __str_to_uppercase(s) { return s.toUpperCase(); }
function __str_contains(s, x) { return s.includes(x); }
function __str_starts_with(s, x) { return s.startsWith(x); }
function __str_ends_with(s, x) { return s.endsWith(x); }
function __str_replace(s, x, by) { return x === "" ? ["", ...s, ""].join(by) : s.split(x).join(by); }
function __str_repeat(s, n) { if (n < 0) throw new Error("repeat count must be non-negative"); return s.repeat(n); }
function __str_min(a, b) { return __cmpStr(a, b) <= 0 ? a : b; }
function __str_max(a, b) { return __cmpStr(a, b) >= 0 ? a : b; }
function __str_is_alphabetic(s) { return /^\p{Alphabetic}+$/u.test(s); }
function __str_is_numeric(s) { return /^[0-9]+$/.test(s); }
function __str_is_whitespace(s) { return /^\s+$/.test(s); }
function __str_is_ascii_alphabetic(s) { return /^[A-Za-z]+$/.test(s); }
function __str_is_ascii_digit(s) { return /^[0-9]+$/.test(s); }

// ---- methods of Vec ----
function __Vec_len(v) { return v.length; }
function __Vec_is_empty(v) { return v.length === 0; }
function __Vec_capacity(v) { return Math.max(v.length, __room.get(v) ?? 0); }
function __Vec_reserve(v, n) { __make_room("reserve()", v, n); return null; }
function __Vec_shrink_to_fit(v) { __room.delete(v); return null; }
function __Vec_clear(v) { v.length = 0; return null; }
function __Vec_push(v, x) { v.push(x); return null; }
function __Vec_pop(v) { return v.length ? __variant("Some", v.pop()) : __variant("None"); }
function __Vec_insert(v, i, x) { if (i < 0 || i > v.length) throw new Error("insert index out of bounds"); v.splice(i, 0, x); return null; }
function __Vec_get(v, i) { return i >= 0 && i < v.length ? __variant("Some", v[i]) : __variant("None"); }
function __Vec_first(v) { return __Vec_get(v, 0); }
function __Vec_last(v) { return __Vec_get(v, v.length - 1); }
function __Vec_contains(v, x) { return typeof x === "object" ? v.some((y) => __eq(y, x)) : v.indexOf(x) >= 0; }
function __Vec_join(v, by) { return v.map((x) => __disp(x)).join(by); }
/** The elements in a Vec of their own; they are the same ones. */
function __Vec_iter(v) { return v.slice(); }
function __Vec_map(v, f) { return v.map((x) => f(x)); }
function __Vec_filter(v, f) { return v.filter((x) => f(x)); }
function __Vec_retain(v, f) { let n = 0; for (let i = 0; i < v.length; i++) { const x = v[i]; if (f(x)) v[n++] = x; } v.length = n; return null; }
function __Vec_fold(v, a, f) { for (const x of v) a = f(a, x); return a; }
function __Vec_reduce(v, f) { if (!v.length) return __variant("None"); let a = v[0]; for (let i = 1; i < v.length; i++) a = f(a, v[i]); return __variant("Some", a); }
/** Integers; other names say that they are floats, or that only the elements tell. */
function __Vec_sum(v) {
  let n = 0;
  for (const x of v) {
    const r = n + x;
    if (r > __MAX || r < -__MAX) __tooLarge(BigInt(n) + BigInt(x));
    n = r;
  }
  return n;
}
function __Vec_sum_float(v) { let n = 0; for (const x of v) n += x; return n; }
function __Vec_sum_any(v) { return __Vec_sum_float(v); }
function __Vec_find(v, f) { for (const x of v) if (f(x)) return __variant("Some", x); return __variant("None"); }
function __Vec_any(v, f) { return v.some((x) => f(x)); }
function __Vec_all(v, f) { return v.every((x) => f(x)); }
function __Vec_enumerate(v) { return v.map((x, i) => [i, x]); }
function __Vec_zip(v, w) { const out = []; for (let i = 0; i < v.length && i < w.length; i++) out.push([v[i], w[i]]); return out; }
function __Vec_repeat(v, n) { if (n < 0) throw new Error("repeat count must be non-negative"); const out = []; for (; n > 0; n--) for (const x of v) out.push(__clone(x)); return out; }
function __Vec_bytes(v) { return v.slice(); }
function __Vec_min(v) { return __best(v, true, __cmpVal); }
function __Vec_max(v) { return __best(v, false, __cmpVal); }
function __Vec_min_by(v, f) { return __best(v, true, (a, b) => __order(f, a, b)); }
function __Vec_max_by(v, f) { return __best(v, false, (a, b) => __order(f, a, b)); }
function __Vec_sort(v) { v.sort(__cmpVal); return null; }
function __Vec_sort_by(v, f) { v.sort((a, b) => __order(f, a, b)); return null; }
function __Vec_sort_by_key(v, f) { v.map((x) => [f(x), x]).sort((a, b) => __cmpVal(a[0], b[0])).forEach((e, i) => { v[i] = e[1]; }); return null; }
function __Vec_reverse(v) { v.reverse(); return null; }
function __Vec_dedup(v) { let n = 0; for (let i = 0; i < v.length; i++) if (!i || !__eq(v[i], v[n - 1])) v[n++] = v[i]; v.length = n; return null; }

// ---- methods of Map and HashSet ----
function __Map_len(m) { return m.size; }
function __Map_is_empty(m) { return m.size === 0; }
function __Map_capacity(m) { return Math.max(m.size, __room.get(m) ?? 0); }
function __Map_reserve(m, n) { __make_room("reserve()", m, n); return null; }
function __Map_shrink_to_fit(m) { __room.delete(m); return null; }
function __Map_clear(m) { m.clear(); return null; }
function __Map_get(m, k) { return m.has(k) ? __variant("Some", m.get(k)) : __variant("None"); }
function __Map_insert(m, k, v) { const old = __Map_get(m, k); m.set(k, v); return old; }
function __Map_remove(m, k) { const old = __Map_get(m, k); m.delete(k); return old; }
function __Map_contains_key(m, k) { return m.has(k); }
function __Map_keys(m) { return Array.from(m.keys()); }
function __Map_values(m) { return Array.from(m.values()); }
function __HashSet_len(s) { return s.size; }
function __HashSet_is_empty(s) { return s.size === 0; }
function __HashSet_clear(s) { s.clear(); return null; }
function __HashSet_insert(s, x) { const more = !s.has(x); s.add(x); return more; }
function __HashSet_remove(s, x) { return s.delete(x); }
function __HashSet_contains(s, x) { return s.has(x); }
function __HashSet_to_vec(s) { return Array.from(s); }
function __HashSet_union(s, t) { return new Set([...s, ...t]); }
function __HashSet_intersection(s, t) { return new Set(Array.from(s).filter((x) => t.has(x))); }
function __HashSet_difference(s, t) { return new Set(Array.from(s).filter((x) => !t.has(x))); }

// ---- methods of Option and Result ----
function __Option_is_some(o) { return o.$v === "Some"; }
function __Option_is_none(o) { return o.$v === "None"; }
function __Option_unwrap(o) { if (o.$v === "None") throw new Error("called \x60Option::unwrap()\x60 on a \x60None\x60 value"); return o.a[0]; }
function __Option_expect(o, message) { if (o.$v === "None") throw new Error(message); return o.a[0]; }
function __Option_unwrap_or(o, x) { return o.$v === "None" ? x : o.a[0]; }
function __Option_unwrap_or_else(o, f) { return o.$v === "None" ? f() : o.a[0]; }
function __Option_map(o, f) { return o.$v === "None" ? o : __variant("Some", f(o.a[0])); }
function __Option_and_then(o, f) { return o.$v === "None" ? o : f(o.a[0]); }
function __Option_flatten(o) { return o.$v === "None" ? o : o.a[0]; }
function __Result_is_ok(r) { return r.$v === "Ok"; }
function __Result_is_err(r) { return r.$v === "Err"; }
function __Result_unwrap(r) { if (r.$v === "Err") throw new Error("called \x60Result::unwrap()\x60 on an \x60Err\x60 value: " + __dbgVal(r.a[0])); return r.a[0]; }
function __Result_expect(r, message) { if (r.$v === "Err") throw new Error(message + ": " + __dbgVal(r.a[0])); return r.a[0]; }
function __Result_unwrap_or(r, x) { return r.$v === "Err" ? x : r.a[0]; }
function __Result_unwrap_or_else(r, f) { return r.$v === "Err" ? f(r.a[0]) : r.a[0]; }
function __Result_ok(r) { return r.$v === "Err" ? __variant("None") : __variant("Some", r.a[0]); }
function __Result_map(r, f) { return r.$v === "Err" ? r : __variant("Ok", f(r.a[0])); }
function __Result_and_then(r, f) { return r.$v === "Err" ? r : f(r.a[0]); }
`;

/** The same functions for TypeScript, by their names in the text. */
export const common: Record<string, (...args: any[]) => any> = new Function(`${COMMON}\nreturn { ${[...COMMON.matchAll(/^function (\w+)/gm)].map((m) => m[1]).join(", ")} };`)();

/** Methods that every type has in the same way. */
const ANY: Record<string, string> = { to_string: "__disp", clone: "__clone", cmp: "__cmpVal" };
/** The function of a built-in method; `table` is the type of the value as signatures.ts names it, or as __kind does. */
export function methodFn(table: string, name: string): string | undefined {
  const first = firstName(table, name), own = `__${table === "char" ? "str" : table}_${first}`, num = `__num_${first}`;
  return own in common ? own : (table === "int" || table === "float") && num in common ? num : ANY[first];
}
/** What `__kind` says of a value that has the methods of `table`. */
export function kindOf(table: string): string {
  return table === "int" || table === "float" ? "num" : table === "char" ? "str" : /^(Vec|str|Map|HashSet|Option|Result)$/.test(table) ? table : "any";
}
