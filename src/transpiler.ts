// Hattele -> JavaScript transpiler (native backend).
// The bytecode VM remains the reference/debug backend (checked arithmetic,
// runtime contracts). The native backend emits optimized JS for Bun's JIT:
// direct function calls, JS closures, labeled loops, and a self-tail-call
// trampoline. Contracts/prove! are stripped (release semantics), matching
// `hattele build --release` on the VM. Output runs under bun or node, and
// `hattele build --exe` bundles it into a standalone binary via Bun.

import { FOREIGN, foreignCommands } from "./foreign.ts";
import { fitTarget, lowerMutRefs, narrowInt } from "./lower.ts";
import { INT_RANGES, typeStr, baseType, family, typeArgsOf } from "./checker.ts";

const PRELUDE = String.raw`
const __proc = typeof process !== "undefined" ? process : null;
const __fs = await import("node:fs").catch(() => null);
const __crypto = await import("node:crypto").catch(() => null);
const __zlib = await import("node:zlib").catch(() => null);
const __cp = await import("node:child_process").catch(() => null);
const __sqlite = await import("bun:sqlite").catch(() => null);
const __sqliteNode = __sqlite ? null : await import("node:sqlite").catch(() => null);
const __httpm = typeof Bun === "undefined" ? await import("node:http").catch(() => null) : null;
function __outWrite(s) { if (__proc && __proc.stdout) __proc.stdout.write(s); else if (typeof console !== "undefined") console.log(String(s).replace(/\n$/, "")); }
function __errWrite(s) { if (__proc && __proc.stderr) __proc.stderr.write(s); else if (typeof console !== "undefined") console.error(String(s).replace(/\n$/, "")); }
function __exit(c) { if (__proc && __proc.exit) __proc.exit(c); throw new Error("exit " + c); }
const __argv = (__proc && __proc.argv && __proc.argv[1] && /\.(mjs|cjs|js|ts)$/.test(__proc.argv[1])) ? __proc.argv.slice(2) : (__proc && __proc.argv ? __proc.argv.slice(1) : []);
let __inLines = null, __inPos = 0;
function __input() {
  if (__inLines === null) {
    try { __inLines = (__fs ? __fs.readFileSync(0, "utf8") : "").split(/\r?\n/); if (__inLines.length && __inLines[__inLines.length - 1] === "") __inLines.pop(); }
    catch (__e) { __inLines = []; }
  }
  return __inLines[__inPos++] ?? "";
}
class __Ret { constructor(v) { this.v = v; } }
function __ret(v) { throw new __Ret(v); }
function __try(v) {
  if (v && typeof v === "object" && "$v" in v) {
    if (v.$v === "Err" || v.$v === "None") throw new __Ret(v);
    if (v.$v === "Some" || v.$v === "Ok") return v.a[0];
  }
  throw new Error("? operator used on a value that is not Option/Result");
}
function __variant(n, ...a) { return { $v: n, a }; }
function __eq(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null || typeof a !== "object") return false;
  if (a instanceof Map || b instanceof Map) {
    if (!(a instanceof Map && b instanceof Map) || a.size !== b.size) return false;
    for (const [k, v] of a) {
      if (b.has(k) && __eq(v, b.get(k))) continue;
      let found = false;
      for (const [k2, v2] of b) if (__eq(k, k2) && __eq(v, v2)) { found = true; break; }
      if (!found) return false;
    }
    return true;
  }
  if (a instanceof Set || b instanceof Set) {
    if (!(a instanceof Set && b instanceof Set) || a.size !== b.size) return false;
    for (const x of a) {
      let found = false;
      for (const y of b) if (__eq(x, y)) { found = true; break; }
      if (!found) return false;
    }
    return true;
  }
  const aa = Array.isArray(a), bb = Array.isArray(b);
  if (aa || bb) {
    if (!aa || !bb || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!__eq(a[i], b[i])) return false;
    return true;
  }
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) { if (!(k in b) || !__eq(a[k], b[k])) return false; }
  return true;
}
function __dbgVal(v) { if (typeof v === "string") return JSON.stringify(v); return __disp(v); }
function __disp(v) {
  if (v === null || v === undefined) return "()";
  if (typeof v === "string") return v;
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") return String(v);
  if (v instanceof Map) return "{" + [...v.entries()].map(function (e) { return __dbgVal(e[0]) + ": " + __dbgVal(e[1]); }).join(", ") + "}";
  if (v instanceof Set) return "{" + [...v].map(__dbgVal).join(", ") + "}";
  if (Array.isArray(v)) return "[" + v.map(__dbgVal).join(", ") + "]";
  if (typeof v === "object") {
    if (typeof v === "function") return "<closure>";
    if ("$v" in v) {
      const fields = Object.keys(v).filter(function (k) { return k !== "$v" && k !== "a"; });
      if (fields.length) return v.$v + " { " + fields.map(function (k) { return k + ": " + __dbgVal(v[k]); }).join(", ") + " }";
      if (v.a && v.a.length) return v.$v + "(" + v.a.map(__dbgVal).join(", ") + ")";
      return v.$v;
    }
    const name = v.$t || "value";
    const fields = Object.keys(v).filter(function (k) { return k !== "$t"; });
    if (!fields.length) return name + " {}";
    return name + " { " + fields.map(function (k) { return k + ": " + __dbgVal(v[k]); }).join(", ") + " }";
  }
  return String(v);
}
function __fmt(fmt, ...args) {
  fmt = String(fmt);
  let out = "", ai = 0, i = 0;
  while (i < fmt.length) {
    const ch = fmt[i];
    if (ch === "{") {
      if (fmt[i + 1] === "{") { out += "{"; i += 2; continue; }
      const close = fmt.indexOf("}", i);
      if (close < 0) { out += ch; i++; continue; }
      const spec = fmt.slice(i + 1, close);
      const val = args[ai++];
      let text = spec.includes("?") ? __dbgVal(val) : __disp(val);
      const m = spec.match(/^(?:[A-Za-z0-9_]*)?(?::(.*))?$/);
      let s = (m && m[1]) || "", prec = null, align = "", w = 0;
      if (s.startsWith(".")) { const mm = s.match(/^\.(\d+)(.*)$/); if (mm) { prec = parseInt(mm[1], 10); s = mm[2]; } }
      if (s && (s[0] === "<" || s[0] === ">" || s[0] === "^")) { align = s[0]; s = s.slice(1); }
      if (s && /^\d+$/.test(s)) w = parseInt(s, 10);
      if (prec !== null && typeof val === "number") text = val.toFixed(prec);
      else if (prec !== null && typeof val === "string") text = text.slice(0, prec);
      if (w > 0 && [...text].length < w) {
        const pad = w - [...text].length;
        if (align === "<") text = text + " ".repeat(pad);
        else if (align === "^") { const l = Math.floor(pad / 2); text = " ".repeat(l) + text + " ".repeat(pad - l); }
        else text = " ".repeat(pad) + text;
      }
      out += text; i = close + 1; continue;
    }
    out += ch; i++;
  }
  return out;
}
function __print(fmt, ...args) { __outWrite(__fmt(fmt, ...args) + "\n"); return null; }
function __printRaw(fmt, ...args) { __outWrite(__fmt(fmt, ...args)); return null; }
function __eprint(fmt, ...args) { __errWrite(__fmt(fmt, ...args) + "\n"); return null; }
function __eprintRaw(fmt, ...args) { __errWrite(__fmt(fmt, ...args)); return null; }
function __setF(o, n, v) { o[n] = v; return null; }
function __setElem(o, i, v) {
  if (Array.isArray(o)) { o[i] = v; return null; }
  if (o && typeof o === "object" && "$v" in o && Array.isArray(o.a)) { o.a[i] = v; return null; }
  if (o && typeof o === "object") { o[String(i)] = v; return null; }
  throw new Error("tuple assignment on a non-tuple value");
}
function __panic(m) { throw new Error(typeof m === "string" ? m : __disp(m)); }
function __assert(c, m) { if (!c) throw new Error("assertion failed: " + (typeof m === "string" ? m : __disp(m))); return null; }
function __assertEq(a, b, m) { if (!__eq(a, b)) throw new Error(m || "assertion failed: left != right"); return null; }
function __assertNe(a, b, m) { if (__eq(a, b)) throw new Error(m || "assertion failed: left == right"); return null; }
function __dbg(x) { __errWrite(__disp(x) + "\n"); return x; }
function __denied(kind) { return !!(__proc && __proc.env && __proc.env["HATTELE_DENY_" + kind] === "1"); }
function __sha256Buf(data) { if (!__crypto) throw new Error("crypto unavailable in this runtime"); return __crypto.createHash("sha256").update(data).digest(); }
function __secureCompare(a, b) {
  const x = Buffer.from(String(a ?? "")), y = Buffer.from(String(b ?? ""));
  return x.length === y.length && __crypto.timingSafeEqual(x, y);
}
function __cryptoRandomHex(n) { if (!__crypto) throw new Error("crypto unavailable in this runtime"); return __crypto.randomBytes(Math.max(0, Math.trunc(Number(n) || 0))).toString("hex"); }
function __keygenHex() { if (!__crypto) throw new Error("crypto unavailable in this runtime"); return __crypto.randomBytes(32).toString("hex"); }
function __hmacSha256Hex(k, m) { if (!__crypto) throw new Error("crypto unavailable in this runtime"); return __crypto.createHmac("sha256", String(k ?? "")).update(String(m ?? "")).digest("hex"); }
function __pbkdf2Hex(pw, salt, iter) { if (!__crypto) throw new Error("crypto unavailable in this runtime"); return __crypto.pbkdf2Sync(String(pw ?? ""), String(salt ?? ""), Math.max(1, Math.trunc(Number(iter) || 1)), 32, "sha256").toString("hex"); }
function __passwordHash(pw) {
  if (!__crypto) throw new Error("crypto unavailable in this runtime");
  const salt = __crypto.randomBytes(16);
  const iter = 210000;
  const h = __crypto.pbkdf2Sync(String(pw ?? ""), salt, iter, 32, "sha256");
  return "pbkdf2$" + iter + "$" + salt.toString("base64") + "$" + h.toString("base64");
}
function __passwordVerify(pw, stored) {
  try {
    if (!__crypto) return false;
    const parts = String(stored ?? "").split("$");
    if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
    const iter = parseInt(parts[1], 10);
    if (!Number.isInteger(iter) || iter <= 0) return false;
    const salt = Buffer.from(parts[2], "base64");
    const expected = Buffer.from(parts[3], "base64");
    if (!expected.length) return false;
    const actual = __crypto.pbkdf2Sync(String(pw ?? ""), salt, iter, expected.length, "sha256");
    return __crypto.timingSafeEqual(expected, actual);
  } catch (e) { return false; }
}
function __aesGcmEncrypt(keyHex, plaintext) {
  try {
    if (!__crypto) return __variant("Err", "crypto unavailable in this runtime");
    const key = Buffer.from(String(keyHex ?? ""), "hex");
    if (key.length !== 32) return __variant("Err", "aes_gcm key must be 32 bytes (64 hex chars) — use keygen_hex()");
    const iv = __crypto.randomBytes(12);
    const c = __crypto.createCipheriv("aes-256-gcm", key, iv);
    const enc = Buffer.concat([c.update(String(plaintext ?? ""), "utf8"), c.final()]);
    return __variant("Ok", Buffer.concat([iv, c.getAuthTag(), enc]).toString("base64"));
  } catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
function __aesGcmDecrypt(keyHex, dataB64) {
  try {
    if (!__crypto) return __variant("Err", "crypto unavailable in this runtime");
    const key = Buffer.from(String(keyHex ?? ""), "hex");
    if (key.length !== 32) return __variant("Err", "aes_gcm key must be 32 bytes (64 hex chars)");
    const data = Buffer.from(String(dataB64 ?? ""), "base64");
    if (data.length < 28) return __variant("Err", "ciphertext too short");
    const d = __crypto.createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
    d.setAuthTag(data.subarray(12, 28));
    const plain = Buffer.concat([d.update(data.subarray(28)), d.final()]).toString("utf8");
    return __variant("Ok", plain);
  } catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
function __lamportPriv(seed) {
  const out = [];
  for (let i = 0; i < 512; i++) {
    const ctr = Buffer.alloc(4);
    ctr.writeUInt32BE(i);
    out.push(__sha256Buf(Buffer.concat([seed, ctr])));
  }
  return out;
}
function __pqKeygen(seedHex) {
  try {
    const seed = Buffer.from(String(seedHex ?? ""), "hex");
    if (seed.length !== 32) return __variant("Err", "pq_keygen seed must be 32 bytes (64 hex chars) — use keygen_hex()");
    return __variant("Ok", Buffer.concat(__lamportPriv(seed)).toString("base64"));
  } catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
function __pqPublic(privB64) {
  try {
    const priv = Buffer.from(String(privB64 ?? ""), "base64");
    if (priv.length !== 512 * 32) return __variant("Err", "invalid Lamport private key length");
    const pubs = [];
    for (let i = 0; i < 512; i++) pubs.push(__sha256Buf(priv.subarray(i * 32, (i + 1) * 32)));
    return __variant("Ok", Buffer.concat(pubs).toString("base64"));
  } catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
function __pqSign(privB64, msg) {
  try {
    const priv = Buffer.from(String(privB64 ?? ""), "base64");
    if (priv.length !== 512 * 32) return __variant("Err", "invalid Lamport private key length");
    const digest = __sha256Buf(Buffer.from(String(msg ?? ""), "utf8"));
    const parts = [];
    for (let i = 0; i < 256; i++) {
      const bit = (digest[i >> 3] >> (7 - (i & 7))) & 1;
      parts.push(priv.subarray((i * 2 + bit) * 32, (i * 2 + bit + 1) * 32));
    }
    return __variant("Ok", Buffer.concat(parts).toString("base64"));
  } catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
function __pqVerify(pubB64, msg, sigB64) {
  try {
    const pub = Buffer.from(String(pubB64 ?? ""), "base64");
    const sig = Buffer.from(String(sigB64 ?? ""), "base64");
    if (pub.length !== 512 * 32 || sig.length !== 256 * 32) return false;
    const digest = __sha256Buf(Buffer.from(String(msg ?? ""), "utf8"));
    for (let i = 0; i < 256; i++) {
      const bit = (digest[i >> 3] >> (7 - (i & 7))) & 1;
      const hashed = __sha256Buf(sig.subarray(i * 32, (i + 1) * 32));
      const expected = pub.subarray((i * 2 + bit) * 32, (i * 2 + bit + 1) * 32);
      if (!__crypto.timingSafeEqual(hashed, expected)) return false;
    }
    return true;
  } catch (e) { return false; }
}
function __env(n) { const v = __proc && __proc.env ? __proc.env[String(n ?? "")] : undefined; return v === undefined ? "" : v; }
function __envOr(n, d) { const v = __proc && __proc.env ? __proc.env[String(n ?? "")] : undefined; return v === undefined ? String(d ?? "") : v; }
function __setEnv(n, v) { if (__proc && __proc.env) __proc.env[String(n ?? "")] = String(v ?? ""); return null; }
function __sleepMs(n) { const end = Date.now() + Math.max(0, Number(n) || 0); while (Date.now() < end) {} return null; }
function __rand(n) { if (!Number.isInteger(n) || n <= 0) throw new Error("random_i64() expects a positive integer bound"); return Math.floor(Math.random() * n); }
function __readFile(p) { try { if (__denied("FS")) return __variant("Err", "capability denied: filesystem access blocked"); if (!__fs) return __variant("Err", "fs unavailable in this runtime"); return __variant("Ok", __fs.readFileSync(String(p ?? ""), "utf8")); } catch (e) { return __variant("Err", String((e && e.message) || e)); } }
function __writeFile(p, c) { try { if (__denied("FS_WRITE")) return __variant("Err", "capability denied: filesystem writes blocked"); if (__denied("FS")) return __variant("Err", "capability denied: filesystem access blocked"); if (!__fs) return __variant("Err", "fs unavailable in this runtime"); __fs.writeFileSync(String(p ?? ""), String(c ?? "")); return __variant("Ok", null); } catch (e) { return __variant("Err", String((e && e.message) || e)); } }
function __pathExists(p) { try { return !__denied("FS") && !!__fs && __fs.existsSync(String(p ?? "")); } catch (e) { return false; } }
function __isDir(p) { try { return !__denied("FS") && !!__fs && __fs.statSync(String(p ?? "")).isDirectory(); } catch (e) { return false; } }
function __listDir(p) { try { if (__denied("FS")) return __variant("Err", "capability denied: filesystem access blocked"); if (!__fs) return __variant("Err", "fs unavailable in this runtime"); return __variant("Ok", __fs.readdirSync(String(p ?? ""))); } catch (e) { return __variant("Err", String((e && e.message) || e)); } }
function __mkdir(p) { try { if (__denied("FS_WRITE")) return __variant("Err", "capability denied: filesystem writes blocked"); if (__denied("FS")) return __variant("Err", "capability denied: filesystem access blocked"); if (!__fs) return __variant("Err", "fs unavailable in this runtime"); __fs.mkdirSync(String(p ?? ""), { recursive: true }); return __variant("Ok", null); } catch (e) { return __variant("Err", String((e && e.message) || e)); } }
function __removeFile(p) { try { if (__denied("FS_WRITE")) return __variant("Err", "capability denied: filesystem writes blocked"); if (__denied("FS")) return __variant("Err", "capability denied: filesystem access blocked"); if (!__fs) return __variant("Err", "fs unavailable in this runtime"); __fs.unlinkSync(String(p ?? "")); return __variant("Ok", null); } catch (e) { return __variant("Err", String((e && e.message) || e)); } }
function __pathJoin(a, b) { a = String(a ?? ""); b = String(b ?? ""); if (!a) return b; if (!b) return a; return a.replace(/[\\/]+$/, "") + "/" + b.replace(/^[\\/]+/, ""); }
function __pathName(p) { p = String(p ?? "").replace(/[\\/]+$/, ""); const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\")); return i >= 0 ? p.slice(i + 1) : p; }
function __pathExt(p) { const base = String(p ?? "").split(/[\\/]/).pop() || ""; const d = base.lastIndexOf("."); return d > 0 ? base.slice(d + 1) : ""; }
function __nowIso() { return new Date().toISOString(); }
function __sha256Hex(s) { if (!__crypto) throw new Error("sha256_hex unavailable in this runtime"); return __crypto.createHash("sha256").update(String(s ?? "")).digest("hex"); }
function __b64Encode(s) { if (typeof Buffer !== "undefined") return Buffer.from(String(s ?? ""), "utf8").toString("base64"); return btoa(unescape(encodeURIComponent(String(s ?? "")))); }
function __b64Dec(s) { try { if (typeof Buffer !== "undefined") return __variant("Ok", Buffer.from(String(s ?? ""), "base64").toString("utf8")); return __variant("Ok", decodeURIComponent(escape(atob(String(s ?? ""))))); } catch (e) { return __variant("Err", String((e && e.message) || e)); } }
function __gzipB64(s) { if (!__zlib) throw new Error("gzip unavailable in this runtime"); return __zlib.gzipSync(Buffer.from(String(s ?? ""), "utf8")).toString("base64"); }
function __gunzipB64(s) { try { if (!__zlib) return __variant("Err", "gzip unavailable in this runtime"); return __variant("Ok", __zlib.gunzipSync(Buffer.from(String(s ?? ""), "base64")).toString("utf8")); } catch (e) { return __variant("Err", String((e && e.message) || e)); } }
async function __sleepAsync(ms) { return new Promise(function (res) { setTimeout(function () { res(0); }, Math.max(0, Number(ms) || 0)); }); }
async function __httpGetAsync(url) {
  if (__denied("NET")) return __variant("Err", "capability denied: network access blocked");
  try { const r = await fetch(String(url ?? "")); return __variant("Ok", await r.text()); }
  catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
async function __httpPostAsync(url, body, contentType) {
  if (__denied("NET")) return __variant("Err", "capability denied: network access blocked");
  try {
    const r = await fetch(String(url ?? ""), { method: "POST", headers: { "content-type": String(contentType ?? "text/plain") }, body: String(body ?? "") });
    return __variant("Ok", await r.text());
  } catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
async function __joinAll(arr) { return Promise.all(arr); }
function __wsConnect(url) {
  if (__denied("NET")) return Promise.resolve(__variant("Err", "capability denied: network access blocked"));
  return new Promise(function (resolve) {
    try {
      const sock = new WebSocket(String(url ?? ""));
      const w = { $t: "Ws", sock: sock, queue: [], waiters: [], err: null, opened: false };
      sock.onmessage = function (e) {
        const m = String(e.data);
        if (w.waiters.length) w.waiters.shift()(m);
        else w.queue.push(m);
      };
      sock.onopen = function () { w.opened = true; resolve(__variant("Ok", w)); };
      sock.onerror = function () {
        w.err = "websocket error";
        if (!w.opened) resolve(__variant("Err", "websocket connection failed"));
        while (w.waiters.length) w.waiters.shift()(null);
      };
    } catch (e) { resolve(__variant("Err", String((e && e.message) || e))); }
  });
}
function __wsSend(w, msg) {
  if (__denied("NET")) return __variant("Err", "capability denied: network access blocked");
  try { w.sock.send(String(msg ?? "")); return __variant("Ok", null); }
  catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
async function __wsRecvAsync(w) {
  if (__denied("NET")) return __variant("Err", "capability denied: network access blocked");
  if (w.queue.length) return __variant("Ok", w.queue.shift());
  if (w.err) return __variant("Err", w.err);
  const m = await new Promise(function (res) { w.waiters.push(res); });
  return m === null ? __variant("Err", w.err || "connection closed") : __variant("Ok", m);
}
function __wsClose(w) { try { w.sock.close(); } catch (e) {} return null; }
function __serveWs(port, handler) {
  if (__denied("NET")) throw new Error("capability denied: network access blocked");
  if (typeof Bun === "undefined") throw new Error("serve_ws() requires the Bun runtime (native backend)");
  const server = Bun.serve({
    port: Number(port),
    websocket: {
      async message(ws, message) {
        try {
          const r = await handler(String(message));
          if (r === null || r === undefined) return;
          if (typeof r === "string") ws.send(r);
          else if (typeof r === "object" && r.$t === "Response") ws.send(r.body);
          else if (typeof r === "object" && "$v" in r) ws.send(__jsonStringify(r));
          else ws.send(__disp(r));
        } catch (e) { try { ws.send("error: " + String((e && e.message) || e)); } catch (_e) {} }
      },
    },
    fetch(req, server) {
      if (server.upgrade(req)) return undefined;
      return new Response("websocket upgrade required", { status: 400 });
    },
  });
  __outWrite("hattele websocket listening on port " + server.port + "\n");
  return null;
}
function __httpGet(url) {
  if (__denied("NET")) return __variant("Err", "capability denied: network access blocked");
  try {
    if (!__cp) return __variant("Err", "http client unavailable in this runtime");
    const out = __cp.execFileSync("curl", ["-sS", "-m", "15", String(url ?? "")], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return __variant("Ok", String(out));
  } catch (e) { return __variant("Err", (e && e.stdout) ? String(e.stdout) : String((e && e.message) || e)); }
}
function __httpPost(url, body, contentType) {
  if (__denied("NET")) return __variant("Err", "capability denied: network access blocked");
  try {
    if (!__cp) return __variant("Err", "http client unavailable in this runtime");
    const out = __cp.execFileSync("curl", ["-sS", "-m", "15", "-X", "POST", "-H", "content-type: " + String(contentType ?? "text/plain"), "--data-binary", String(body ?? ""), String(url ?? "")], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return __variant("Ok", String(out));
  } catch (e) { return __variant("Err", (e && e.stdout) ? String(e.stdout) : String((e && e.message) || e)); }
}
function __foreign(name, cmds, argv, env, req) {
  if (__denied("EXEC")) return __variant("Err", "capability denied: process execution blocked");
  if (!__cp) return __variant("Err", "process spawning unavailable in this runtime");
  const own = process.env[env];
  for (const cmd of own ? [own] : name !== "npm_call" && process.platform === "win32" ? [...cmds].reverse() : cmds) {
    const r = __cp.spawnSync(cmd, argv, { input: __jsonStringify(req), encoding: "utf8", stdio: ["pipe", "pipe", "inherit"], maxBuffer: 1 << 30, windowsHide: true });
    const out = r.error ? "" : String(r.stdout ?? "");
    if (out[0] === "O") return __jsonParse(out.slice(1));
    if (out[0] === "E") return __variant("Err", out.slice(1));
  }
  return __variant("Err", name + ": could not run " + (own ?? cmds.join(" or ")));
}
function __runCommand(cmd) {
  if (__denied("EXEC")) return __variant("Err", "capability denied: process execution blocked");
  try {
    if (!__cp) return __variant("Err", "process spawning unavailable in this runtime");
    const out = __cp.execSync(String(cmd ?? ""), { encoding: "utf8" });
    return __variant("Ok", String(out));
  } catch (e) {
    return __variant("Err", (e && e.stdout) ? String(e.stdout) : String((e && e.message) || e));
  }
}
function __toJson(v) {
  if (v === null || v === undefined) return __variant("Null");
  if (typeof v === "boolean") return __variant("Bool", v);
  if (typeof v === "number") return __variant("Num", v);
  if (typeof v === "string") return __variant("Str", v);
  if (Array.isArray(v)) return __variant("Arr", v.map(__toJson));
  const m = new Map();
  for (const k of Object.keys(v)) m.set(k, __toJson(v[k]));
  return __variant("Obj", m);
}
function __fromJson(v) {
  if (v && typeof v === "object" && "$v" in v) {
    if (v.$v === "Null") return null;
    if (v.$v === "Bool" || v.$v === "Num" || v.$v === "Str") return v.a[0];
    if (v.$v === "Arr") return v.a[0].map(__fromJson);
    if (v.$v === "Obj") { const out = {}; const m = v.a[0]; if (m instanceof Map) { for (const e of m) out[String(e[0])] = __fromJson(e[1]); } else if (m && typeof m === "object") { for (const k of Object.keys(m)) out[k] = __fromJson(m[k]); } return out; }
    return null;
  }
  return v ?? null;
}
function __jsonParse(s) { try { return __variant("Ok", __toJson(JSON.parse(String(s ?? "")))); } catch (e) { return __variant("Err", String((e && e.message) || e)); } }
// JSON text of any value. Json variants stand for themselves; Some(x) is x and
// None is null; a struct or Map is an object, a HashSet or tuple an array; any
// other enum value is "Name", {"Name": x} or {"Name": [x, y]}.
function __jsonStringify(v) {
  if (v === null || v === undefined || typeof v === "function") return "null";
  if (typeof v === "bigint") return String(v);
  if (typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return "[" + v.map((x) => __jsonStringify(x)).join(",") + "]";
  if (v instanceof Set) return "[" + [...v].map((x) => __jsonStringify(x)).join(",") + "]";
  if (v instanceof Map) return "{" + [...v].map((e) => JSON.stringify(String(e[0])) + ":" + __jsonStringify(e[1])).join(",") + "}";
  if ("$v" in v) {
    const a = v.a ?? [];
    switch (v.$v) {
      case "Null": case "None": return "null";
      case "Bool": case "Num": case "Str": case "Arr": case "Obj": case "Some": return __jsonStringify(a[0]);
    }
    const tag = JSON.stringify(v.$v);
    return a.length === 0 ? tag : "{" + tag + ":" + (a.length === 1 ? __jsonStringify(a[0]) : __jsonStringify(a)) + "}";
  }
  return "{" + Object.keys(v).filter((k) => k !== "$t").map((k) => JSON.stringify(k) + ":" + __jsonStringify(v[k])).join(",") + "}";
}
function __respParts(r) {
  if (r && typeof r === "object" && r.$t === "Response") return { status: r.status, body: String(r.body ?? ""), contentType: r.contentType, headers: r.headers || {} };
  if (r && typeof r === "object" && "$v" in r) return { status: 200, body: __jsonStringify(r), contentType: "application/json", headers: {} };
  return { status: 200, body: typeof r === "string" ? r : __disp(r), contentType: "text/plain; charset=utf-8", headers: {} };
}
function __headerEntries(h) {
  if (h instanceof Map) return [...h.entries()];
  return Object.entries(h || {});
}
function __serve(port, handler) {
  if (__denied("NET")) throw new Error("capability denied: network access blocked");
  if (typeof Bun !== "undefined") {
    const server = Bun.serve({
      port: Number(port),
      async fetch(req) {
        try {
          const url = new URL(req.url);
          const body = await req.text();
          const headers = new Map();
          req.headers.forEach(function (value, key) { headers.set(key, value); });
          const request = { $t: "Request", method: req.method, path: url.pathname, query: url.search.slice(1), body: body, headers: headers };
          const r = await handler(request);
          const p = __respParts(r);
          const h = new Headers();
          h.set("content-type", p.contentType);
          for (const entry of __headerEntries(p.headers)) h.set(String(entry[0]), String(entry[1]));
          return new Response(p.body, { status: p.status, headers: h });
        } catch (e) {
          return new Response("internal error: " + String((e && e.message) || e), { status: 500 });
        }
      },
    });
    __outWrite("hattele listening on port " + server.port + "\n");
    return null;
  }
  if (!__httpm) throw new Error("serve() requires the Bun or Node.js runtime");
  const server = __httpm.createServer(async function (req, res) {
    try {
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      const body = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url || "/", "http://localhost");
      const headers = new Map();
      for (const k of Object.keys(req.headers || {})) {
        const v = req.headers[k];
        headers.set(k, Array.isArray(v) ? v.join(", ") : String(v));
      }
      const request = { $t: "Request", method: req.method || "GET", path: url.pathname, query: url.search.slice(1), body: body, headers: headers };
      const r = await handler(request);
      const p = __respParts(r);
      const hdrs = { "content-type": p.contentType };
      for (const entry of __headerEntries(p.headers)) hdrs[String(entry[0])] = String(entry[1]);
      res.writeHead(p.status, hdrs);
      res.end(p.body);
    } catch (e) {
      try { res.writeHead(500, { "content-type": "text/plain" }); res.end("internal error: " + String((e && e.message) || e)); } catch (_e) {}
    }
  });
  server.listen(Number(port), function () { __outWrite("hattele listening on port " + Number(port) + "\n"); });
  return null;
}
function __dbOpen(path) {
  if (__denied("FS")) throw new Error("capability denied: filesystem access blocked");
  if (__denied("FS_WRITE") && String(path ?? "") !== ":memory:") throw new Error("capability denied: filesystem writes blocked");
  if (__sqlite) return new __sqlite.Database(String(path ?? ""));
  if (__sqliteNode) return new __sqliteNode.DatabaseSync(String(path ?? ""));
  throw new Error("db_open() requires the Bun runtime (bun:sqlite) or Node >= 22 (node:sqlite) — run with --native or build with --exe");
}
function __dbExec(db, sql) { try { db.exec(String(sql ?? "")); return __variant("Ok", null); } catch (e) { return __variant("Err", String((e && e.message) || e)); } }
function __dbRun(db, sql, params) { try { db.prepare(String(sql ?? "")).run(...(params ?? []).map(__fromJson)); return __variant("Ok", null); } catch (e) { return __variant("Err", String((e && e.message) || e)); } }
function __rowsToHattele(rows) {
  return rows.map(function (row) {
    const m = new Map();
    for (const k of Object.keys(row)) m.set(k, __toJson(row[k]));
    return m;
  });
}
function __dbQuery(db, sql) { try { const q = db.query ? db.query(String(sql ?? "")) : db.prepare(String(sql ?? "")); return __variant("Ok", __rowsToHattele(q.all())); } catch (e) { return __variant("Err", String((e && e.message) || e)); } }
function __dbQueryP(db, sql, params) { try { const q = db.query ? db.query(String(sql ?? "")) : db.prepare(String(sql ?? "")); return __variant("Ok", __rowsToHattele(q.all(...(params ?? []).map(__fromJson)))); } catch (e) { return __variant("Err", String((e && e.message) || e)); } }
function __dbClose(db) { try { db.close(); } catch (e) {} return null; }
function __respond(status, body) { return { $t: "Response", status: Number(status) || 0, body: String(body ?? ""), contentType: "text/plain; charset=utf-8", headers: {} }; }
function __htmlResponse(body) { return { $t: "Response", status: 200, body: String(body ?? ""), contentType: "text/html; charset=utf-8", headers: {} }; }
function __jsonResponse(v) { return { $t: "Response", status: 200, body: __jsonStringify(v), contentType: "application/json", headers: {} }; }
function __toResponse(v) {
  if (v && typeof v === "object" && v.$t === "Response") return v;
  return { $t: "Response", status: 200, body: v === undefined || v === null ? "" : String(v), contentType: "text/plain; charset=utf-8", headers: {} };
}
function __withHeader(r, k, v) { const b = __toResponse(r); return { ...b, headers: { ...(b.headers || {}), [String(k ?? "")]: String(v ?? "") } }; }
function __withCors(r) {
  const b = __toResponse(r);
  return { ...b, headers: { ...(b.headers || {}), "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS", "access-control-allow-headers": "Content-Type, Authorization" } };
}
function __staticResponse(dir, path) {
  if (__denied("FS")) return { $t: "Response", status: 403, body: "capability denied: filesystem access blocked", contentType: "text/plain; charset=utf-8", headers: {} };
  const d = String(dir ?? "");
  const raw = String(path ?? "");
  const clean = raw.split(/[\\/]+/).filter(function (seg) { return seg !== "" && seg !== "." && seg !== ".."; }).join("/");
  const candidate = clean ? d + "/" + clean : d + "/index.html";
  try {
    if (__fs && __fs.statSync(candidate).isFile()) return { $t: "Response", status: 200, body: __fs.readFileSync(candidate, "utf8"), contentType: __contentTypeFor(candidate), headers: {} };
  } catch (e) {}
  try { if (!__fs) throw new Error("fs unavailable"); return { $t: "Response", status: 200, body: __fs.readFileSync(d + "/index.html", "utf8"), contentType: "text/html; charset=utf-8", headers: {} }; }
  catch (e) { return { $t: "Response", status: 404, body: "not found: " + raw, contentType: "text/plain; charset=utf-8", headers: {} }; }
}
function __contentTypeFor(p) {
  const ext = String(p).slice(String(p).lastIndexOf(".") + 1).toLowerCase();
  const types = { html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8", json: "application/json", svg: "image/svg+xml", ico: "image/x-icon", txt: "text/plain; charset=utf-8", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", woff2: "font/woff2" };
  return types[ext] || "application/octet-stream";
}
function __fileResponse(p) {
  if (__denied("FS")) return { $t: "Response", status: 403, body: "capability denied: filesystem access blocked", contentType: "text/plain; charset=utf-8", headers: {} };
  const path = String(p ?? "");
  try { if (!__fs) throw new Error("fs unavailable"); return { $t: "Response", status: 200, body: __fs.readFileSync(path, "utf8"), contentType: __contentTypeFor(path), headers: {} }; }
  catch (e) { return { $t: "Response", status: 404, body: "not found: " + path, contentType: "text/plain; charset=utf-8", headers: {} }; }
}
function __len(o) {
  if (Array.isArray(o)) return o.length;
  if (o instanceof Map) return o.size;
  if (o instanceof Set) return o.size;
  if (typeof o === "string") return [...o].length;
  throw new Error("len() of a value with no length (" + __disp(o) + ")");
}
function __push(o, x) { o.push(x); if (Array.isArray(o) && o.length > __getCap(o)) __setCap(o, o.length); return null; }
function __pop(o) { return o.length ? __variant("Some", o.pop()) : __variant("None"); }
function __isEmpty(o) { return __len(o) === 0; }
function __estBytes(v) {
  if (typeof v === "string") return 16 + 2 * [...v].length;
  if (Array.isArray(v)) return 32 + 16 * v.length;
  if (v instanceof Map) return 64 + 16 * v.size;
  if (v && typeof v === "object") return 64 + 16 * Object.keys(v).length;
  return 16;
}
function __setCap(v, cap) { try { Object.defineProperty(v, "__hatteleCap", { value: Math.max(0, Math.trunc(Number(cap)) || 0), writable: true, configurable: true, enumerable: false }); } catch (e) {} return v; }
function __getCap(v) {
  if (Array.isArray(v)) return typeof v.__hatteleCap === "number" ? v.__hatteleCap : v.length;
  if (v instanceof Map) return typeof v.__hatteleCap === "number" ? v.__hatteleCap : v.size;
  if (typeof v === "string") return [...v].length;
  throw new Error("capacity() on a value with no capacity");
}
function __vecWithCapacity(n) { const c = Math.trunc(Number(n)); if (!Number.isFinite(c) || c < 0) throw new Error("vec_with_capacity() expects a non-negative capacity"); if (c > 100000000) throw new Error("vec_with_capacity() capacity is too large"); const a = []; __setCap(a, c); return a; }
function __mapWithCapacity(n) { const c = Math.trunc(Number(n)); if (!Number.isFinite(c) || c < 0) throw new Error("map_with_capacity() expects a non-negative capacity"); if (c > 100000000) throw new Error("map_with_capacity() capacity is too large"); const m = new Map(); __setCap(m, c); return m; }
function __reserve(o, n) { const c = Math.trunc(Number(n)); if (!Number.isFinite(c) || c < 0) throw new Error("reserve() expects a non-negative capacity"); if (c > 100000000) throw new Error("reserve() capacity is too large"); if (c > __getCap(o)) __setCap(o, c); return null; }
function __shrinkToFit(o) { const len = Array.isArray(o) ? o.length : o.size; __setCap(o, len); return null; }
function __clearColl(o) { if (Array.isArray(o)) { o.length = 0; return null; } if (o instanceof Map) { o.clear(); return null; } throw new Error("clear() on a non-collection value"); }
function __arenaNew() { return { $t: "Arena", items: [], bytes: 0 }; }
function __arenaCheck(a, who) { if (!a || typeof a !== "object" || a.$t !== "Arena") throw new Error(who + "() expects an Arena from arena_new()"); return a; }
function __arenaAlloc(a, v) { __arenaCheck(a, "arena_alloc"); const est = __estBytes(v); a.items.push(v); a.bytes += est; return v; }
function __arenaVec(a) { __arenaCheck(a, "arena_vec"); const arr = []; __setCap(arr, 0); return __arenaAlloc(a, arr); }
function __arenaString(a, s) { __arenaCheck(a, "arena_string"); return __arenaAlloc(a, String(s ?? "")); }
function __arenaUsed(a) { __arenaCheck(a, "arena_used"); return a.items.reduce(function (s, v) { return s + __estBytes(v); }, 0); }
function __arenaCount(a) { return __arenaCheck(a, "arena_count").items.length; }
function __arenaReset(a) { __arenaCheck(a, "arena_reset"); a.items.length = 0; a.bytes = 0; return null; }
function __poolNew() { return { $t: "Pool", items: [] }; }
function __poolCheck(p, who) { if (!p || typeof p !== "object" || p.$t !== "Pool") throw new Error(who + "() expects a Pool from pool_new()"); return p; }
function __poolGet(p) { __poolCheck(p, "pool_get"); const v = p.items.pop(); if (Array.isArray(v)) { v.length = 0; return v; } const a = []; __setCap(a, 0); return a; }
function __poolPut(p, v) { __poolCheck(p, "pool_put"); if (!Array.isArray(v)) throw new Error("pool_put() expects a Vec buffer to recycle"); v.length = 0; if (p.items.length < 64) p.items.push(v); return null; }
function __poolSize(p) { return __poolCheck(p, "pool_size").items.length; }
function __floorDiv(a, b) { return Math.floor(a / b); }
function __daysFromCivil(y0, m, d) { const y = m <= 2 ? y0 - 1 : y0; const era = __floorDiv(y, 400); const yoe = y - era * 400; const doy = __floorDiv(153 * (m > 2 ? m - 3 : m + 9) + 2, 5) + d - 1; const doe = yoe * 365 + __floorDiv(yoe, 4) - __floorDiv(yoe, 100) + doy; return era * 146097 + doe - 719468; }
function __civilFromDays(z0) { const z = z0 + 719468; const era = __floorDiv(z, 146097); const doe = z - era * 146097; const yoe = __floorDiv(doe - __floorDiv(doe, 1460) + __floorDiv(doe, 36524) - __floorDiv(doe, 146096), 365); const y = yoe + era * 400; const doy = doe - (365 * yoe + __floorDiv(yoe, 4) - __floorDiv(yoe, 100)); const mp = __floorDiv(5 * doy + 2, 153); const d = doy - __floorDiv(153 * mp + 2, 5) + 1; const m = mp < 10 ? mp + 3 : mp - 9; return [m <= 2 ? y + 1 : y, m, d]; }
function __parseDateMs(s) {
  const m = String(s).trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?\s*(Z|[+-]\d{2}:?\d{2})?)?$/);
  if (!m) throw new Error("invalid ISO date: " + s);
  const y = +m[1], mo = +m[2], d = +m[3];
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const dim = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
  if (mo < 1 || mo > 12 || d < 1 || d > dim) throw new Error("invalid calendar date: " + s);
  const hh = m[4] ? +m[4] : 0, mi = m[5] ? +m[5] : 0, ss = m[6] ? +m[6] : 0;
  const frac = m[7] ? +m[7].padEnd(3, "0") : 0;
  if (hh > 23 || mi > 59 || ss > 59) throw new Error("invalid time of day: " + s);
  let offsetMin = 0;
  const tz = m[8];
  if (tz && tz !== "Z") { const sign = tz[0] === "-" ? -1 : 1; const digits = tz.slice(1).replace(":", ""); offsetMin = sign * (+digits.slice(0, 2) * 60 + +digits.slice(2, 4)); }
  return __daysFromCivil(y, mo, d) * 86400000 + ((hh * 60 + mi) * 60 + ss) * 1000 + frac - offsetMin * 60000;
}
function __formatDateMs(ms) {
  const days = __floorDiv(ms, 86400000);
  let rem = ms - days * 86400000;
  const c = __civilFromDays(days);
  const hh = __floorDiv(rem, 3600000); rem -= hh * 3600000;
  const mi = __floorDiv(rem, 60000); rem -= mi * 60000;
  const ss = __floorDiv(rem, 1000); rem -= ss * 1000;
  const p2 = function (n) { return String(n).padStart(2, "0"); };
  const base = String(c[0]).padStart(4, "0") + "-" + p2(c[1]) + "-" + p2(c[2]) + "T" + p2(hh) + ":" + p2(mi) + ":" + p2(ss);
  return rem ? base + "." + String(rem).padStart(3, "0") + "Z" : base + "Z";
}
function __moneyParseCents(s) {
  const t = String(s).trim().replace(/,/g, "");
  const m = t.match(/^(-?)(\d+)(?:\.(\d{1,2}))?$/);
  if (!m) throw new Error("invalid money amount: " + s);
  const cents = parseInt(m[2], 10) * 100 + (m[3] ? parseInt(m[3].padEnd(2, "0"), 10) : 0);
  return m[1] === "-" ? -cents : cents;
}
function __moneyFormatCents(cents) {
  const neg = cents < 0;
  const abs = Math.abs(Math.trunc(cents));
  const dollars = String(__floorDiv(abs, 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return (neg ? "-" : "") + dollars + "." + String(abs % 100).padStart(2, "0");
}
function __utf8Bytes(s) { return typeof Buffer !== "undefined" ? [...Buffer.from(String(s), "utf8")] : [...new TextEncoder().encode(String(s))]; }
function __utf8String(bytes) { return typeof Buffer !== "undefined" ? Buffer.from(bytes).toString("utf8") : new TextDecoder().decode(new Uint8Array(bytes)); }
function __urlEncode(s) {
  let out = "";
  for (const b of __utf8Bytes(s)) {
    const unreserved = (b >= 65 && b <= 90) || (b >= 97 && b <= 122) || (b >= 48 && b <= 57) || b === 45 || b === 95 || b === 46 || b === 126;
    out += unreserved ? String.fromCharCode(b) : "%" + b.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}
function __urlDecode(s) {
  const str = String(s);
  const bytes = [];
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "%" && /^[0-9A-Fa-f]{2}$/.test(str.slice(i + 1, i + 3))) { bytes.push(parseInt(str.slice(i + 1, i + 3), 16)); i += 2; }
    else if (ch === "+") bytes.push(32);
    else for (const b of __utf8Bytes(ch)) bytes.push(b);
  }
  return __utf8String(bytes);
}
function __queryParse(q) {
  const m = new Map();
  for (const pair of String(q).split("&")) {
    if (!pair) continue;
    const eq = pair.indexOf("=");
    if (eq < 0) m.set(__urlDecode(pair), "");
    else m.set(__urlDecode(pair.slice(0, eq)), __urlDecode(pair.slice(eq + 1)));
  }
  return m;
}
function __queryBuild(m) {
  if (!(m instanceof Map)) return "";
  const keys = [...m.keys()].map(String).sort();
  return keys.map(function (k) { return __urlEncode(k) + "=" + __urlEncode(String(m.get(k) ?? "")); }).join("&");
}
function __csvParse(text) {
  const chars = [...String(text)];
  const rows = [];
  let row = [];
  let field = "";
  let inQ = false;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (inQ) {
      if (ch === '"') { if (chars[i + 1] === '"') { field += '"'; i++; } else inQ = false; }
      else field += ch;
    } else if (ch === '"' && field === "") inQ = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
    else if (ch === "\r") { if (chars[i + 1] !== "\n") { row.push(field); rows.push(row); row = []; field = ""; } }
    else field += ch;
  }
  if (inQ) throw new Error("unterminated quoted CSV field");
  if (field !== "" || row.length > 0) { row.push(field); rows.push(row); }
  return rows;
}
function __csvBuild(rows) {
  const esc = function (f) { return /[",\n\r]/.test(f) ? '"' + f.replace(/"/g, '""') + '"' : f; };
  return rows.map(function (r) { return r.map(esc).join(","); }).join("\n");
}
function __parseCookies(h) {
  const m = new Map();
  for (const part of String(h).split(";")) {
    const seg = part.trim();
    const eq = seg.indexOf("=");
    if (eq <= 0) continue;
    m.set(seg.slice(0, eq).trim(), seg.slice(eq + 1).trim());
  }
  return m;
}
function __flagHas(list, name) { return list.some(function (t) { return t === name || t.startsWith(name + "="); }); }
function __flagValue(list, name, fallback) {
  const exact = list.indexOf(name);
  if (exact >= 0) return exact + 1 < list.length ? list[exact + 1] : fallback;
  const pref = list.find(function (t) { return t.startsWith(name + "="); });
  return pref !== undefined ? pref.slice(name.length + 1) : fallback;
}
function __positionals(list) {
  const out = [];
  let afterDD = false;
  for (let i = 0; i < list.length; i++) {
    const t = list[i];
    if (afterDD) { out.push(t); continue; }
    if (t === "--") { afterDD = true; continue; }
    if (t.startsWith("-") && t !== "-") { if (!t.includes("=") && i + 1 < list.length && !list[i + 1].startsWith("-")) i++; continue; }
    out.push(t);
  }
  return out;
}
const __LOG_LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };
function __logThreshold() { const v = (__env("HATTELE_LOG_LEVEL") || "info").toLowerCase(); return __LOG_LEVELS[v] !== undefined ? __LOG_LEVELS[v] : 1; }
function __logLine(level, msg) {
  if ((__LOG_LEVELS[level] !== undefined ? __LOG_LEVELS[level] : 1) < __logThreshold()) return null;
  return JSON.stringify({ ts: __formatDateMs(Date.now()), level: level, msg: String(msg ?? "") }) + "\n";
}
function __readBytes(p) { try { if (__denied("FS")) return __variant("Err", "capability denied: filesystem access blocked"); if (!__fs) return __variant("Err", "fs unavailable in this runtime"); return __variant("Ok", [...__fs.readFileSync(String(p ?? ""))]); } catch (e) { return __variant("Err", String((e && e.message) || e)); } }
function __writeBytes(p, bytes) { try { if (__denied("FS_WRITE")) return __variant("Err", "capability denied: filesystem writes blocked"); if (__denied("FS")) return __variant("Err", "capability denied: filesystem access blocked"); if (!__fs) return __variant("Err", "fs unavailable in this runtime"); const bs = (Array.isArray(bytes) ? bytes : []).map(function (n) { return Number(n) & 0xff; }); __fs.writeFileSync(String(p ?? ""), typeof Buffer !== "undefined" ? Buffer.from(bs) : new Uint8Array(bs)); return __variant("Ok", null); } catch (e) { return __variant("Err", String((e && e.message) || e)); } }
function __appendFile(p, c) { try { if (__denied("FS_WRITE")) return __variant("Err", "capability denied: filesystem writes blocked"); if (__denied("FS")) return __variant("Err", "capability denied: filesystem access blocked"); if (!__fs) return __variant("Err", "fs unavailable in this runtime"); __fs.appendFileSync(String(p ?? ""), String(c ?? ""), "utf8"); return __variant("Ok", null); } catch (e) { return __variant("Err", String((e && e.message) || e)); } }
function __b64UrlEncode(s) { const bs = __utf8Bytes(s); const b64 = (typeof Buffer !== "undefined" ? Buffer.from(bs).toString("base64") : __b64Encode(__utf8String(bs))); return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, ""); }
function __b64UrlDecode(s) {
  const str = String(s ?? "");
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(str)) return __variant("Err", "invalid base64url");
  try {
    const std = str.replace(/-/g, "+").replace(/_/g, "/");
    const bytes = typeof Buffer !== "undefined" ? [...Buffer.from(std, "base64")] : [...__b64DecBytes(std)];
    return __variant("Ok", __utf8String(bytes));
  } catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
function __jwtSign(secret, payload) {
  if (!__crypto || !__crypto.createHmac) throw new Error("jwt_sign requires node:crypto");
  const header = __b64UrlEncode('{"alg":"HS256","typ":"JWT"}');
  const body = __b64UrlEncode(String(payload ?? ""));
  const data = header + "." + body;
  const sig = __crypto.createHmac("sha256", String(secret ?? "")).update(data).digest("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  return data + "." + sig;
}
function __jwtVerify(secret, token) {
  if (!__crypto || !__crypto.createHmac || !__crypto.timingSafeEqual) return false;
  const parts = String(token ?? "").split(".");
  if (parts.length !== 3) return false;
  let alg = null;
  try { alg = JSON.parse(__utf8String([...Buffer.from(parts[0].replace(/-/g, "+").replace(/_/g, "/"), "base64")])).alg; } catch (e) { return false; }
  if (alg !== "HS256") return false;
  const data = parts[0] + "." + parts[1];
  const expected = __crypto.createHmac("sha256", String(secret ?? "")).update(data).digest();
  const actual = Buffer.from(parts[2].replace(/-/g, "+").replace(/_/g, "/"), "base64");
  return actual.length === expected.length && __crypto.timingSafeEqual(actual, expected);
}
function __jwtClaims(token) {
  const parts = String(token ?? "").split(".");
  if (parts.length !== 3) return __variant("Err", "malformed JWT");
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(parts[1])) return __variant("Err", "invalid base64url in JWT payload");
  try { return __variant("Ok", __utf8String([...Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/"), "base64")])); }
  catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
function __uuidV4() {
  if (!__crypto || !__crypto.randomBytes) throw new Error("uuid_v4 requires node:crypto");
  const b = __crypto.randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString("hex");
  return h.slice(0, 8) + "-" + h.slice(8, 12) + "-" + h.slice(12, 16) + "-" + h.slice(16, 20) + "-" + h.slice(20);
}
function __redirect(loc) { return { $t: "Response", status: 302, body: "", contentType: "text/plain; charset=utf-8", headers: { Location: String(loc ?? "") } }; }
function __mapGetOr(m, k, fb) { return m instanceof Map && m.has(k) ? m.get(k) : (fb === undefined ? null : fb); }
function __csvParseSafe(s) { try { return __variant("Ok", __csvParse(String(s ?? ""))); } catch (e) { return __variant("Err", String((e && e.message) || e)); } }
function __moneyParseSafe(s) { try { return __variant("Ok", __moneyParseCents(String(s ?? ""))); } catch (e) { return __variant("Err", String((e && e.message) || e)); } }
function __dateParseSafe(s) { try { return __variant("Ok", __parseDateMs(String(s ?? ""))); } catch (e) { return __variant("Err", String((e && e.message) || e)); } }
function __logWrite(level, msg) { const line = __logLine(level, msg); if (line) __errWrite(line); return null; }
// ---- synchronous blocking sockets via Bun FFI (winsock/libc) ----
const __ffiSock = await (async function () {
  try {
    const ffi = await import("bun:ffi").catch(function () { return null; });
    if (!ffi || !ffi.dlopen) return null;
    const win = typeof process !== "undefined" && process.platform === "win32";
    const U = win ? "u64" : "i32";
    const defs = {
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
    if (win) { defs.WSAStartup = { args: ["u16", "ptr"], returns: "i32" }; defs.closesocket = { args: [U], returns: "i32" }; }
    else defs.close = { args: [U], returns: "i32" };
    const libName = win ? "ws2_32.dll" : (typeof process !== "undefined" && process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6");
    const lib = ffi.dlopen(libName, defs);
    if (win) lib.symbols.WSAStartup(0x0202, new Uint8Array(512));
    return { win: win, socket: lib.symbols.socket, connect: lib.symbols.connect, bind: lib.symbols.bind, listen: lib.symbols.listen, accept: lib.symbols.accept, send: lib.symbols.send, recv: lib.symbols.recv, sendto: lib.symbols.sendto, recvfrom: lib.symbols.recvfrom, setsockopt: lib.symbols.setsockopt, closeSock: win ? lib.symbols.closesocket : lib.symbols.close };
  } catch (e) { return null; }
})();
function __needSock() { if (!__ffiSock) throw new Error("sockets require the Bun runtime (bun:ffi synchronous sockets)"); return __ffiSock; }
function __sockInvalid(fd) { return __ffiSock.win ? fd === 0xffffffffffffffffn : fd < 0; }
function __ipv4(host) {
  if (host === "localhost") return [127, 0, 0, 1];
  const parts = String(host).split(".");
  if (parts.length === 4 && parts.every(function (p) { return /^\d{1,3}$/.test(p) && parseInt(p, 10) <= 255; })) return parts.map(function (p) { return parseInt(p, 10); });
  throw new Error("cannot resolve host '" + host + "' on this backend (numeric IPv4 or localhost only)");
}
function __sockaddr(host, port) {
  const b = new Uint8Array(16);
  const dv = new DataView(b.buffer);
  dv.setUint16(0, 2, true);
  dv.setUint16(2, port & 0xffff, false);
  b.set(__ipv4(host), 4);
  return b;
}
function __sockCreate(type) { const lib = __needSock(); const fd = lib.socket(2, type, 0); if (__sockInvalid(fd)) throw new Error("socket() failed"); return fd; }
function __sockConnect(host, port) {
  const lib = __needSock();
  const fd = __sockCreate(1);
  try { if (lib.connect(fd, __sockaddr(host, port), 16) !== 0) throw new Error("connect failed: " + host + ":" + port); }
  catch (e) { try { lib.closeSock(fd); } catch (_e) {} throw e; }
  return fd;
}
function __sockListen(port) {
  const lib = __needSock();
  const fd = __sockCreate(1);
  try {
    lib.setsockopt(fd, lib.win ? 0xffff : 1, 2, new Int32Array([1]), 4);
    if (lib.bind(fd, __sockaddr("0.0.0.0", port), 16) !== 0) throw new Error("bind failed on port " + port + " (already in use?)");
    if (lib.listen(fd, 16) !== 0) throw new Error("listen failed on port " + port);
  } catch (e) { try { lib.closeSock(fd); } catch (_e) {} throw e; }
  return fd;
}
function __sockAccept(lfd) { const lib = __needSock(); const fd = lib.accept(lfd, null, null); if (__sockInvalid(fd)) throw new Error("accept failed"); return fd; }
function __sockSendAll(fd, bytes) {
  const lib = __needSock();
  let off = 0;
  while (off < bytes.length) { const n = lib.send(fd, bytes.subarray(off), bytes.length - off, 0); if (n <= 0) throw new Error("send failed"); off += n; }
}
function __sockRecv(fd, max) {
  const lib = __needSock();
  const buf = new Uint8Array(Math.max(1, max));
  const n = lib.recv(fd, buf, buf.length, 0);
  if (n > 0) return { data: buf.subarray(0, n), eof: false };
  if (n === 0) return { data: new Uint8Array(0), eof: true };
  throw new Error("recv failed");
}
function __sockClose(fd) { try { __needSock().closeSock(fd); } catch (e) {} }
function __sockUdpBind(port) {
  const lib = __needSock();
  const fd = __sockCreate(2);
  try { if (lib.bind(fd, __sockaddr("0.0.0.0", port), 16) !== 0) throw new Error("udp bind failed on port " + port + " (already in use?)"); }
  catch (e) { try { lib.closeSock(fd); } catch (_e) {} throw e; }
  return fd;
}
function __sockUdpSend(fd, host, port, bytes) {
  const lib = __needSock();
  const n = lib.sendto(fd, bytes, bytes.length, 0, __sockaddr(host, port), 16);
  if (n < 0) throw new Error("udp send failed: " + host + ":" + port);
}
function __sockUdpRecvFrom(fd, max) {
  const lib = __needSock();
  const buf = new Uint8Array(Math.max(1, max));
  const addr = new Uint8Array(16);
  const lenArr = new Int32Array([16]);
  const n = lib.recvfrom(fd, buf, buf.length, 0, addr, lenArr);
  if (n < 0) throw new Error("udp recv failed");
  const dv = new DataView(addr.buffer);
  return { data: buf.subarray(0, n), host: addr[4] + "." + addr[5] + "." + addr[6] + "." + addr[7], port: dv.getUint16(2, false) };
}
function __fdReader(fd) { return { fd: fd, buf: new Uint8Array(0) }; }
function __readExact(r, n) {
  while (r.buf.length < n) {
    const chunk = __sockRecv(r.fd, Math.max(4096, n - r.buf.length));
    if (chunk.eof) throw new Error("unexpected EOF from server");
    const nb = new Uint8Array(r.buf.length + chunk.data.length);
    nb.set(r.buf, 0);
    nb.set(chunk.data, r.buf.length);
    r.buf = nb;
  }
  const out = new Uint8Array(r.buf.subarray(0, n));
  r.buf = r.buf.subarray(n);
  return out;
}
function __concatBytes(parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}
function __cstr(s) { return Buffer.from(String(s) + "\0", "utf8"); }
function __tcpResult(who, fn) {
  try { return __variant("Ok", fn()); }
  catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
function __tcpConnect(host, port) { if (__denied("NET")) return __variant("Err", "capability denied: network access blocked"); return __tcpResult("tcp_connect", function () { return { $t: "Tcp", fd: __sockConnect(String(host ?? "127.0.0.1"), Math.trunc(Number(port) || 0)) }; }); }
function __tcpListen(port) { if (__denied("NET")) return __variant("Err", "capability denied: network access blocked"); return __tcpResult("tcp_listen", function () { return { $t: "TcpListener", fd: __sockListen(Math.trunc(Number(port) || 0)) }; }); }
function __tcpAccept(l) { if (__denied("NET")) return __variant("Err", "capability denied: network access blocked"); return __tcpResult("tcp_accept", function () { return { $t: "Tcp", fd: __sockAccept(l.fd) }; }); }
function __tcpSend(c, data) { if (__denied("NET")) return __variant("Err", "capability denied: network access blocked"); return __tcpResult("tcp_send", function () { const b = __utf8Bytes(String(data ?? "")); __sockSendAll(c.fd, new Uint8Array(b)); return b.length; }); }
function __tcpRecv(c, max) { if (__denied("NET")) return __variant("Err", "capability denied: network access blocked"); return __tcpResult("tcp_recv", function () { const r = __sockRecv(c.fd, Math.max(1, Math.trunc(Number(max) || 4096))); return __utf8String([...r.data]); }); }
function __tcpClose(v) { if (v && (v.$t === "Tcp" || v.$t === "TcpListener" || v.$t === "Udp")) __sockClose(v.fd); return null; }
function __udpBind(port) { if (__denied("NET")) return __variant("Err", "capability denied: network access blocked"); return __tcpResult("udp_bind", function () { return { $t: "Udp", fd: __sockUdpBind(Math.trunc(Number(port) || 0)) }; }); }
function __udpSend(u, host, port, data) { if (__denied("NET")) return __variant("Err", "capability denied: network access blocked"); return __tcpResult("udp_send", function () { const b = new Uint8Array(__utf8Bytes(String(data ?? ""))); __sockUdpSend(u.fd, String(host ?? "127.0.0.1"), Math.trunc(Number(port) || 0), b); return b.length; }); }
function __udpRecv(u, max) { if (__denied("NET")) return __variant("Err", "capability denied: network access blocked"); return __tcpResult("udp_recv", function () { const r = __sockUdpRecvFrom(u.fd, Math.max(1, Math.trunc(Number(max) || 4096))); return __utf8String([...r.data]); }); }
function __udpRecvFrom(u, max) {
  if (__denied("NET")) return __variant("Err", "capability denied: network access blocked");
  return __tcpResult("udp_recv_from", function () {
    const r = __sockUdpRecvFrom(u.fd, Math.max(1, Math.trunc(Number(max) || 4096)));
    const m = new Map();
    m.set("data", __variant("Str", __utf8String([...r.data])));
    m.set("host", __variant("Str", r.host));
    m.set("port", __variant("Num", r.port));
    return m;
  });
}
function __multipartParse(body, boundary) {
  const delim = "--" + String(boundary ?? "");
  const segments = String(body ?? "").split(delim);
  const out = [];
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
    let name = "", filename = "", contentType = "";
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
    const m = new Map();
    m.set("name", name);
    m.set("filename", filename);
    m.set("content_type", contentType);
    m.set("data", data);
    out.push(m);
  }
  return out;
}
// ---- PostgreSQL wire protocol (JS mirror of the VM implementation) ----
function __pgParams(s) {
  const p = { host: "127.0.0.1", port: 5432, user: "postgres", password: "", database: "" };
  for (const tok of String(s).split(/\s+/)) {
    if (!tok) continue;
    const eq = tok.indexOf("=");
    if (eq <= 0) continue;
    const k = tok.slice(0, eq);
    const v = tok.slice(eq + 1);
    if (k === "host" || k === "user" || k === "password") p[k] = v;
    else if (k === "dbname" || k === "database") p.database = v;
    else if (k === "port") p.port = parseInt(v, 10) || 5432;
  }
  if (!p.database) p.database = p.user;
  return p;
}
function __pgSendMsg(fd, type, payload) {
  const head = new Uint8Array(5);
  head[0] = type.charCodeAt(0);
  new DataView(head.buffer).setUint32(1, payload.length + 4, false);
  __sockSendAll(fd, __concatBytes([head, payload]));
}
function __pgReadMsg(r) {
  const head = __readExact(r, 5);
  const len = new DataView(head.buffer, head.byteOffset, 5).getUint32(1, false);
  if (len < 4 || len > 64 * 1024 * 1024) throw new Error("invalid PostgreSQL message length");
  return { type: String.fromCharCode(head[0]), payload: __readExact(r, len - 4) };
}
function __pgErrText(payload) {
  const fields = {};
  let i = 0;
  while (i < payload.length && payload[i] !== 0) {
    const code = String.fromCharCode(payload[i]);
    const end = payload.indexOf(0, i + 1);
    fields[code] = Buffer.from(payload.subarray(i + 1, end)).toString("utf8");
    i = end + 1;
  }
  return fields.M || fields.S || "PostgreSQL error";
}
function __pgMd5Auth(password, user, salt) {
  const inner = __crypto.createHash("md5").update(password + user).digest("hex");
  const outer = __crypto.createHash("md5").update(Buffer.from(inner, "utf8")).update(Buffer.from(salt)).digest("hex");
  return "md5" + outer;
}
function __pgConnect(host, port, user, password, database) {
  if (!__crypto) throw new Error("pg_connect requires node:crypto");
  const fd = __sockConnect(host, port);
  const reader = __fdReader(fd);
  try {
    const params = __concatBytes([__cstr("user"), __cstr(user), __cstr("database"), __cstr(database), new Uint8Array([0])]);
    const body = new Uint8Array(8 + params.length);
    const dv = new DataView(body.buffer);
    dv.setUint32(0, body.length, false);
    dv.setUint32(4, 196608, false);
    body.set(params, 8);
    __sockSendAll(fd, body);
    let clientNonce = "", clientFirstBare = "", authMessage = "", salted = null;
    for (;;) {
      const msg = __pgReadMsg(reader);
      if (msg.type === "R") {
        const code = new DataView(msg.payload.buffer, msg.payload.byteOffset, 4).getInt32(0, false);
        if (code === 0) continue;
        if (code === 3) { __pgSendMsg(fd, "p", __cstr(password)); continue; }
        if (code === 5) { __pgSendMsg(fd, "p", __cstr(__pgMd5Auth(password, user, msg.payload.subarray(4, 8)))); continue; }
        if (code === 10) {
          clientNonce = __crypto.randomBytes(18).toString("base64");
          const escUser = user.replace(/=/g, "=3D").replace(/,/g, "=2C");
          clientFirstBare = "n=" + escUser + ",r=" + clientNonce;
          const gs2 = "n,," + clientFirstBare;
          const lenHead = new Uint8Array(4);
          new DataView(lenHead.buffer).setInt32(0, Buffer.byteLength(gs2), false);
          __pgSendMsg(fd, "p", __concatBytes([__cstr("SCRAM-SHA-256"), lenHead, Buffer.from(gs2, "utf8")]));
          continue;
        }
        if (code === 11) {
          const serverFirst = Buffer.from(msg.payload.subarray(4)).toString("utf8");
          const parts = {};
          for (const kv of serverFirst.split(",")) { const eq = kv.indexOf("="); if (eq > 0) parts[kv.slice(0, eq)] = kv.slice(eq + 1); }
          const combined = parts.r || "";
          if (!combined.startsWith(clientNonce)) throw new Error("SCRAM server nonce mismatch");
          salted = __crypto.pbkdf2Sync(password, Buffer.from(parts.s || "", "base64"), parseInt(parts.i || "4096", 10), 32, "sha256");
          const hmac = function (key, data) { return __crypto.createHmac("sha256", key).update(data).digest(); };
          const clientKey = hmac(salted, "Client Key");
          const storedKey = __crypto.createHash("sha256").update(clientKey).digest();
          const clientFinalNoProof = "c=biws,r=" + combined;
          authMessage = clientFirstBare + "," + serverFirst + "," + clientFinalNoProof;
          const clientSig = hmac(storedKey, authMessage);
          const proof = Buffer.alloc(32);
          for (let i = 0; i < 32; i++) proof[i] = clientKey[i] ^ clientSig[i];
          __pgSendMsg(fd, "p", Buffer.from(clientFinalNoProof + ",p=" + proof.toString("base64"), "utf8"));
          continue;
        }
        if (code === 12) {
          if (!salted) throw new Error("SCRAM state error");
          const serverFinal = Buffer.from(msg.payload.subarray(4)).toString("utf8");
          const parts = {};
          for (const kv of serverFinal.split(",")) { const eq = kv.indexOf("="); if (eq > 0) parts[kv.slice(0, eq)] = kv.slice(eq + 1); }
          if (parts.e) throw new Error("SCRAM authentication failed: " + parts.e);
          const serverKey = __crypto.createHmac("sha256", salted).update("Server Key").digest();
          const expected = __crypto.createHmac("sha256", serverKey).update(authMessage).digest("base64");
          if (parts.v !== expected) throw new Error("SCRAM server signature mismatch");
          continue;
        }
        throw new Error("unsupported PostgreSQL authentication method " + code);
      } else if (msg.type === "E") {
        const text = __pgErrText(msg.payload);
        for (;;) { const m2 = __pgReadMsg(reader); if (m2.type === "Z") break; }
        throw new Error(text);
      } else if (msg.type === "Z") {
        return { $t: "Pg", fd: fd, reader: reader, user: user };
      }
    }
  } catch (e) { try { __sockClose(fd); } catch (_e) {} throw e; }
}
function __pgQuery(pg, sql) {
  __pgSendMsg(pg.fd, "Q", __cstr(String(sql ?? "")));
  let fields = [];
  const rows = [];
  let affected = 0;
  let errText = "";
  for (;;) {
    const msg = __pgReadMsg(pg.reader);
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
      const row = new Map();
      for (let i = 0; i < n; i++) {
        const len = dv.getInt32(off, false); off += 4;
        if (len < 0) row.set(fields[i] || ("col" + i), __variant("Null"));
        else { row.set(fields[i] || ("col" + i), __variant("Str", Buffer.from(msg.payload.subarray(off, off + len)).toString("utf8"))); off += len; }
      }
      rows.push(row);
    } else if (msg.type === "C") {
      const tag = Buffer.from(msg.payload).toString("utf8").replace(/\0.*$/, "");
      const lastTok = tag.trim().split(/\s+/).pop() || "";
      const n = parseInt(lastTok, 10);
      affected = Number.isNaN(n) ? 0 : n;
    } else if (msg.type === "E") {
      errText = __pgErrText(msg.payload);
    } else if (msg.type === "Z") break;
  }
  if (errText) throw new Error(errText);
  return { rows: rows, affected: affected };
}
function __pgConnectSafe(s) {
  if (__denied("NET")) return __variant("Err", "capability denied: network access blocked");
  try { const p = __pgParams(String(s ?? "")); return __variant("Ok", __pgConnect(p.host, p.port, p.user, p.password, p.database)); }
  catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
function __pgQuerySafe(pg, sql) {
  if (__denied("NET")) return __variant("Err", "capability denied: network access blocked");
  try { return __variant("Ok", __pgQuery(pg, String(sql ?? "")).rows); }
  catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
function __pgExecSafe(pg, sql) {
  if (__denied("NET")) return __variant("Err", "capability denied: network access blocked");
  try { return __variant("Ok", __pgQuery(pg, String(sql ?? "")).affected); }
  catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
function __pgClose(pg) { try { __pgSendMsg(pg.fd, "X", new Uint8Array(0)); } catch (e) {} __sockClose(pg.fd); return null; }
// ---- MySQL text protocol (JS mirror) ----
function __myAuthToken(plugin, password, scramble) {
  if (!password) return new Uint8Array(0);
  const xor = function (a, b) { const o = Buffer.alloc(a.length); for (let i = 0; i < a.length; i++) o[i] = a[i] ^ b[i % b.length]; return o; };
  if (plugin === "caching_sha2_password") {
    const s1 = __crypto.createHash("sha256").update(password).digest();
    const s2 = __crypto.createHash("sha256").update(s1).digest();
    const s3 = __crypto.createHash("sha256").update(s2).update(Buffer.from(scramble)).digest();
    return xor(s1, s3);
  }
  const s1 = __crypto.createHash("sha1").update(password).digest();
  const s2 = __crypto.createHash("sha1").update(s1).digest();
  const s3 = __crypto.createHash("sha1").update(Buffer.from(scramble)).update(s2).digest();
  return xor(s1, s3);
}
function __myReadPacket(r) {
  const chunks = [];
  for (;;) {
    const head = __readExact(r, 4);
    const len = head[0] | (head[1] << 8) | (head[2] << 16);
    chunks.push(__readExact(r, len));
    if (len < 0xffffff) break;
  }
  return __concatBytes(chunks);
}
function __mySendPacket(fd, seq, payload) {
  const head = new Uint8Array(4);
  head[0] = payload.length & 0xff;
  head[1] = (payload.length >> 8) & 0xff;
  head[2] = (payload.length >> 16) & 0xff;
  head[3] = seq & 0xff;
  __sockSendAll(fd, __concatBytes([head, payload]));
}
function __myErr(payload) {
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.length);
  const code = dv.getUint16(1, true);
  return new Error("MySQL error " + code + ": " + Buffer.from(payload.subarray(9)).toString("utf8"));
}
function __lenencRead(b, off) {
  const first = b[off];
  if (first < 0xfb) return { value: BigInt(first), next: off + 1 };
  if (first === 0xfb) return { value: null, next: off + 1 };
  if (first === 0xfc) return { value: BigInt(b[off + 1] | (b[off + 2] << 8)), next: off + 3 };
  if (first === 0xfd) return { value: BigInt(b[off + 1] | (b[off + 2] << 8) | (b[off + 3] << 16)), next: off + 4 };
  let v = 0n;
  for (let i = 0; i < 8; i++) v |= BigInt(b[off + 1 + i]) << BigInt(8 * i);
  return { value: v, next: off + 9 };
}
function __lenencStr(b, off) {
  const r = __lenencRead(b, off);
  if (r.value === null) return { value: null, next: r.next };
  const len = Number(r.value);
  return { value: Buffer.from(b.subarray(r.next, r.next + len)).toString("utf8"), next: r.next + len };
}
function __lenencIntBytes(v) {
  if (v < 251) return new Uint8Array([v]);
  if (v < 65536) return new Uint8Array([0xfc, v & 0xff, (v >> 8) & 0xff]);
  if (v < 16777216) return new Uint8Array([0xfd, v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff]);
  const b = new Uint8Array(9);
  b[0] = 0xfe;
  let x = BigInt(v);
  for (let i = 0; i < 8; i++) { b[1 + i] = Number(x & 0xffn); x >>= 8n; }
  return b;
}
function __myConnect(host, port, user, password, database) {
  if (!__crypto) throw new Error("my_connect requires node:crypto");
  const fd = __sockConnect(host, port);
  const reader = __fdReader(fd);
  try {
    const greeting = __myReadPacket(reader);
    if (greeting[0] === 0xff) throw __myErr(greeting);
    let off = 1;
    const nul = greeting.indexOf(0, off);
    off = nul + 1 + 4;
    const part1 = greeting.subarray(off, off + 8);
    off += 8 + 1;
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
    const scrambleEnd = part2raw.indexOf(0);
    const scramble = __concatBytes([new Uint8Array(part1), new Uint8Array(scrambleEnd < 0 ? part2raw : part2raw.subarray(0, scrambleEnd))]);
    const doLogin = function (pluginName, scr, seq) {
      const token = __myAuthToken(pluginName, password, scr);
      const flags = 0x0200 | 0x8000 | 0x00080000 | (database ? 0x0008 : 0);
      const head = new Uint8Array(32);
      const dv = new DataView(head.buffer);
      dv.setUint32(0, flags, true);
      dv.setUint32(4, 1024 * 1024, true);
      head[8] = 33;
      const parts = [head, __cstr(user), __lenencIntBytes(token.length), token];
      if (database) parts.push(__cstr(database));
      parts.push(__cstr(pluginName));
      __mySendPacket(fd, seq, __concatBytes(parts));
      return __myReadPacket(reader);
    };
    let resp = doLogin(plugin, scramble, 1);
    let seq = 2;
    let curScramble = new Uint8Array(scramble);
    for (;;) {
      if (resp[0] === 0x00) return { $t: "My", fd: fd, reader: reader };
      if (resp[0] === 0xff) throw __myErr(resp);
      if (resp[0] === 0xfe) {
        const end = resp.indexOf(0, 1);
        const newPlugin = Buffer.from(resp.subarray(1, end)).toString("utf8") || "mysql_native_password";
        let data = resp.subarray(end + 1);
        const dnul = data.indexOf(0);
        if (dnul >= 0) data = data.subarray(0, dnul);
        curScramble = new Uint8Array(data);
        const token = __myAuthToken(newPlugin, password, new Uint8Array(data));
        __mySendPacket(fd, seq, __concatBytes([__lenencIntBytes(token.length), token]));
        seq++;
        resp = __myReadPacket(reader);
        continue;
      }
      if (resp[0] === 0x01 && resp[1] === 3) { resp = __myReadPacket(reader); seq++; continue; }
      if (resp[0] === 0x01 && resp[1] === 4) {
        __mySendPacket(fd, seq, new Uint8Array([0x02]));
        seq++;
        const keyPkt = __myReadPacket(reader);
        if (keyPkt[0] === 0xff) throw __myErr(keyPkt);
        const pem = Buffer.from(keyPkt.subarray(1)).toString("utf8");
        const encrypted = __myRsaToken(password, curScramble, pem);
        __mySendPacket(fd, seq, encrypted);
        seq++;
        resp = __myReadPacket(reader);
        continue;
      }
      throw new Error("unexpected MySQL handshake response");
    }
  } catch (e) { try { __sockClose(fd); } catch (_e) {} throw e; }
}
function __myTextQuery(my, sql) {
  __mySendPacket(my.fd, 0, __concatBytes([new Uint8Array([0x03]), Buffer.from(String(sql ?? ""), "utf8")]));
  let pkt = __myReadPacket(my.reader);
  if (pkt[0] === 0xff) throw __myErr(pkt);
  if (pkt[0] === 0x00) {
    const r = __lenencRead(pkt, 1);
    return { rows: [], affected: r.value === null ? 0 : Number(r.value) };
  }
  const colCount = Number(__lenencRead(pkt, 0).value || 0);
  const fields = [];
  for (let i = 0; i < colCount; i++) {
    const def = __myReadPacket(my.reader);
    let off = 0;
    let name = "";
    for (let f = 0; f < 6; f++) {
      const rr = __lenencStr(def, off);
      off = rr.next;
      if (f === 4) name = rr.value || "";
    }
    fields.push(name);
  }
  pkt = __myReadPacket(my.reader);
  if (pkt[0] === 0xff) throw __myErr(pkt);
  const rows = [];
  for (;;) {
    pkt = __myReadPacket(my.reader);
    if (pkt[0] === 0xff) throw __myErr(pkt);
    if (pkt[0] === 0xfe && pkt.length < 9) break;
    let off = 0;
    const row = new Map();
    for (let c = 0; c < colCount; c++) {
      const rr = __lenencStr(pkt, off);
      off = rr.next;
      row.set(fields[c] || ("col" + c), rr.value === null ? __variant("Null") : __variant("Str", rr.value));
    }
    rows.push(row);
  }
  return { rows: rows, affected: rows.length };
}
function __myConnectSafe(s) {
  if (__denied("NET")) return __variant("Err", "capability denied: network access blocked");
  try {
    const raw = String(s ?? "");
    const p = __pgParams(raw);
    const hasDb = /\b(?:dbname|database)=/.test(raw);
    return __variant("Ok", __myConnect(p.host, p.port === 5432 ? 3306 : p.port, p.user, p.password, hasDb ? p.database : ""));
  } catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
function __myQuerySafe(my, sql) {
  if (__denied("NET")) return __variant("Err", "capability denied: network access blocked");
  try { return __variant("Ok", __myTextQuery(my, String(sql ?? "")).rows); }
  catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
function __myExecSafe(my, sql) {
  if (__denied("NET")) return __variant("Err", "capability denied: network access blocked");
  try { return __variant("Ok", __myTextQuery(my, String(sql ?? "")).affected); }
  catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
function __myClose(my) { try { __mySendPacket(my.fd, 0, new Uint8Array([0x01])); } catch (e) {} __sockClose(my.fd); return null; }
// ---- bound parameters + MySQL RSA full auth (JS mirrors of the VM code) ----
function __pgParamText(v) {
  if (v && typeof v === "object" && "$v" in v) {
    if (v.$v === "Null") return null;
    if (v.$v === "Str") return String((v.a && v.a[0]) ?? "");
    if (v.$v === "Num") { const n = Number(v.a && v.a[0]); return Number.isInteger(n) ? String(Math.trunc(n)) : String(n); }
    if (v.$v === "Bool") return v.a && v.a[0] ? "true" : "false";
    return __jsonStringify(v);
  }
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return Number.isInteger(v) ? String(Math.trunc(v)) : String(v);
  if (typeof v === "boolean") return v ? "true" : "false";
  return String(v);
}
function __pgExtendedQuery(pg, sql, params) {
  const i16 = function (n) { const b = new Uint8Array(2); new DataView(b.buffer).setInt16(0, n, false); return b; };
  const i32 = function (n) { const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, n, false); return b; };
  __pgSendMsg(pg.fd, "P", __concatBytes([__cstr(""), __cstr(String(sql ?? "")), i16(0)]));
  const bindParts = [__cstr(""), __cstr(""), i16(0), i16(params.length)];
  for (const p of params) {
    const t = __pgParamText(p);
    if (t === null) bindParts.push(i32(-1));
    else { const bytes = Buffer.from(t, "utf8"); bindParts.push(i32(bytes.length), bytes); }
  }
  bindParts.push(i16(0));
  __pgSendMsg(pg.fd, "B", __concatBytes(bindParts));
  __pgSendMsg(pg.fd, "D", __concatBytes([new Uint8Array([0x50]), __cstr("")]));
  __pgSendMsg(pg.fd, "E", __concatBytes([__cstr(""), i32(0)]));
  __pgSendMsg(pg.fd, "S", new Uint8Array(0));
  let fields = [];
  const rows = [];
  let affected = 0;
  let errText = "";
  for (;;) {
    const msg = __pgReadMsg(pg.reader);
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
      const row = new Map();
      for (let i = 0; i < n; i++) {
        const len = dv.getInt32(off, false); off += 4;
        if (len < 0) row.set(fields[i] || ("col" + i), __variant("Null"));
        else { row.set(fields[i] || ("col" + i), __variant("Str", Buffer.from(msg.payload.subarray(off, off + len)).toString("utf8"))); off += len; }
      }
      rows.push(row);
    } else if (msg.type === "C") {
      const tag = Buffer.from(msg.payload).toString("utf8").replace(/\0.*$/, "");
      const lastTok = tag.trim().split(/\s+/).pop() || "";
      const n = parseInt(lastTok, 10);
      affected = Number.isNaN(n) ? 0 : n;
    } else if (msg.type === "E") {
      errText = __pgErrText(msg.payload);
    } else if (msg.type === "Z") break;
  }
  if (errText) throw new Error(errText);
  return { rows: rows, affected: affected };
}
function __pgQueryPSafe(pg, sql, params) {
  if (__denied("NET")) return __variant("Err", "capability denied: network access blocked");
  try { return __variant("Ok", __pgExtendedQuery(pg, String(sql ?? ""), Array.isArray(params) ? params : []).rows); }
  catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
function __pgExecPSafe(pg, sql, params) {
  if (__denied("NET")) return __variant("Err", "capability denied: network access blocked");
  try { return __variant("Ok", __pgExtendedQuery(pg, String(sql ?? ""), Array.isArray(params) ? params : []).affected); }
  catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
function __myEscapeString(s) {
  let out = "";
  for (const ch of String(s)) {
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
function __myParamLiteral(v) {
  if (v && typeof v === "object" && "$v" in v) {
    if (v.$v === "Null") return "NULL";
    if (v.$v === "Bool") return v.a && v.a[0] ? "1" : "0";
    if (v.$v === "Num") { const n = Number(v.a && v.a[0]); return Number.isInteger(n) ? String(Math.trunc(n)) : String(n); }
    if (v.$v === "Str") return "'" + __myEscapeString(String((v.a && v.a[0]) ?? "")) + "'";
    return "'" + __myEscapeString(__jsonStringify(v)) + "'";
  }
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "boolean") return v ? "1" : "0";
  if (typeof v === "number") return Number.isInteger(v) ? String(Math.trunc(v)) : String(v);
  return "'" + __myEscapeString(String(v)) + "'";
}
function __myInterpolate(sql, params) {
  const text = String(sql);
  let out = "";
  let pi = 0;
  let state = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (state) {
      out += ch;
      if (ch === "\\" && state !== "\x60" && i + 1 < text.length) { out += text[++i]; continue; }
      if (ch === state) {
        if (text[i + 1] === state && state !== "\x60") { out += text[++i]; continue; }
        state = "";
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "\x60") { state = ch; out += ch; continue; }
    if (ch === "?") {
      if (pi >= params.length) throw new Error("my_query_p: not enough parameters for placeholders");
      out += __myParamLiteral(params[pi++]);
      continue;
    }
    out += ch;
  }
  if (pi !== params.length) throw new Error("my_query_p: " + params.length + " parameter(s) supplied but " + pi + " placeholder(s) used");
  return out;
}
function __myQueryPSafe(my, sql, params) {
  if (__denied("NET")) return __variant("Err", "capability denied: network access blocked");
  try { return __variant("Ok", __myTextQuery(my, __myInterpolate(String(sql ?? ""), Array.isArray(params) ? params : [])).rows); }
  catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
function __myExecPSafe(my, sql, params) {
  if (__denied("NET")) return __variant("Err", "capability denied: network access blocked");
  try { return __variant("Ok", __myTextQuery(my, __myInterpolate(String(sql ?? ""), Array.isArray(params) ? params : [])).affected); }
  catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
function __derReadTlv(buf, off) {
  const tag = buf[off];
  let pos = off + 1;
  let len = buf[pos++];
  if (len & 0x80) { const nb = len & 0x7f; len = 0; for (let i = 0; i < nb; i++) len = (len << 8) | buf[pos++]; }
  return { tag: tag, start: pos, end: pos + len, next: pos + len };
}
function __parseRsaPem(pem) {
  const b64 = String(pem).replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Buffer.from(b64, "base64");
  const bigintOf = function (bytes) {
    let b = bytes;
    while (b.length > 1 && b[0] === 0) b = b.subarray(1);
    let v = 0n;
    for (const x of b) v = (v << 8n) | BigInt(x);
    return v;
  };
  const outer = __derReadTlv(der, 0);
  let off = outer.start;
  const algId = __derReadTlv(der, off);
  off = algId.next;
  const bitStr = __derReadTlv(der, off);
  const rsaDer = der.subarray(bitStr.start + 1, bitStr.end);
  const seq = __derReadTlv(rsaDer, 0);
  let p = seq.start;
  const nTlv = __derReadTlv(rsaDer, p);
  const n = bigintOf(rsaDer.subarray(nTlv.start, nTlv.end));
  p = nTlv.next;
  const eTlv = __derReadTlv(rsaDer, p);
  const e = bigintOf(rsaDer.subarray(eTlv.start, eTlv.end));
  let k = 0;
  { let t = n; while (t > 0n) { k++; t >>= 8n; } }
  return { n: n, e: e, k: Math.max(1, k) };
}
function __rsaEncrypt(msg, n, e, k) {
  const psLen = k - msg.length - 3;
  if (psLen < 8) throw new Error("password too long for RSA public key");
  const padded = new Uint8Array(k);
  padded[1] = 0x02;
  for (let i = 0; i < psLen; i++) {
    let b = 0;
    while (b === 0) b = __crypto.randomBytes(1)[0];
    padded[2 + i] = b;
  }
  padded[2 + psLen] = 0x00;
  padded.set(msg, 3 + psLen);
  let m = 0n;
  for (const x of padded) m = (m << 8n) | BigInt(x);
  let base = m % n;
  let exp = e;
  let result = 1n;
  while (exp > 0n) { if (exp & 1n) result = (result * base) % n; base = (base * base) % n; exp >>= 1n; }
  const out = new Uint8Array(k);
  let c = result;
  for (let i = k - 1; i >= 0; i--) { out[i] = Number(c & 0xffn); c >>= 8n; }
  return out;
}
function __myRsaToken(password, scramble, pem) {
  const parsed = __parseRsaPem(pem);
  const pw = Buffer.concat([Buffer.from(String(password), "utf8"), Buffer.from([0])]);
  const xored = new Uint8Array(pw.length);
  for (let i = 0; i < pw.length; i++) xored[i] = pw[i] ^ (scramble.length ? scramble[i % scramble.length] : 0);
  return __rsaEncrypt(xored, parsed.n, parsed.e, parsed.k);
}
// ---- channels + spawn (tokio-style mpsc; JS spawn is eager/cooperative) ----
function __chanNew() { return { $t: "Chan", q: [], closed: false }; }
function __chanCheck(c, who) { if (!c || typeof c !== "object" || c.$t !== "Chan") throw new Error(who + "() expects a Chan from channel_new()"); return c; }
function __chanSend(c, v) { __chanCheck(c, "chan_send"); if (c.closed) throw new Error("chan_send on closed channel"); c.q.push(v); return null; }
function __chanRecv(c) {
  __chanCheck(c, "chan_recv");
  if (c.q.length) return c.q.shift();
  throw new Error(c.closed ? "chan_recv on closed channel" : "chan_recv would block: the JS backend is single-threaded and spawn() runs eagerly - send values before receiving, or use chan_try_recv");
}
function __chanTryRecv(c) { __chanCheck(c, "chan_try_recv"); return c.q.length ? __variant("Some", c.q.shift()) : __variant("None"); }
function __chanRecvTimeout(c, ms) { return __chanTryRecv(c); }
function __chanClose(c) { if (c && typeof c === "object" && c.$t === "Chan") c.closed = true; return null; }
function __spawn(fn) {
  if (typeof fn !== "function") throw new Error("spawn() expects a closure");
  try { return __variant("Ok", { $t: "Thread", result: fn() }); }
  catch (e) { return __variant("Ok", { $t: "Thread", error: String((e && e.message) || e) }); }
}
function __threadJoin(th) {
  if (!th || typeof th !== "object" || th.$t !== "Thread") throw new Error("thread_join() expects a Thread from spawn()");
  return th.error !== undefined ? __variant("Err", th.error) : __variant("Ok", th.result);
}
// ---- property testing + model checking + task scopes (JS mirror of checklib) ----
let __propSpecs = null;
let __propValues = null;
let __propCursor = 0;
function __mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function __genPropValue(spec, rand) {
  if (spec.kind === "int") return spec.lo + Math.floor(rand() * (spec.hi - spec.lo + 1));
  if (spec.kind === "bool") return rand() < 0.5;
  if (spec.kind === "vec") {
    const n = Math.floor(rand() * (spec.maxLen + 1));
    const out = [];
    for (let i = 0; i < n; i++) out.push(spec.lo + Math.floor(rand() * (spec.hi - spec.lo + 1)));
    return out;
  }
  const alphabet = spec.alphabet && spec.alphabet.length ? spec.alphabet : "abc";
  const chars = [...alphabet];
  const n = Math.floor(rand() * (spec.maxLen + 1));
  let s = "";
  for (let i = 0; i < n; i++) s += chars[Math.floor(rand() * chars.length)] ?? "a";
  return s;
}
function __shrinkCandidates(target) {
  if (typeof target === "number") {
    const out = [0];
    let v = Math.trunc(target / 2);
    while (v !== 0) { out.push(v); v = Math.trunc(v / 2); }
    if (target > 0) out.push(target - 1);
    else if (target < 0) out.push(target + 1);
    return [...new Set(out)].filter(function (x) { return x !== target; });
  }
  if (typeof target === "boolean") return [false].filter(function (x) { return x !== target; });
  if (typeof target === "string") {
    const out = [""];
    for (let n = Math.floor(target.length / 2); n >= 1; n = Math.floor(n / 2)) { out.push(target.slice(0, n)); if (n === 1) break; }
    if (target.length > 1) out.push(target.slice(0, -1));
    return [...new Set(out)].filter(function (x) { return x !== target; });
  }
  const out = [[]];
  for (let n = Math.floor(target.length / 2); n >= 1; n = Math.floor(n / 2)) { out.push(target.slice(0, n)); if (n === 1) break; }
  if (target.length > 0) out.push(target.slice(0, -1));
  out.push(...target.map(function (v, i) { return target.map(function (x, j) { return j === i ? Math.trunc(x / 2) : x; }); }));
  const seen = new Set();
  return out.filter(function (x) { const k = JSON.stringify(x); if (k === JSON.stringify(target) || seen.has(k)) return false; seen.add(k); return true; });
}
function __propValueOf(spec) {
  if (__propSpecs || __propValues) {
    // ordered slots: the Nth prop_* call in an invocation gets slot N's value
    const slot = __propCursor++;
    if (__propValues === null && slot >= __propSpecs.length) __propSpecs.push(spec);
    if (__propValues && slot < __propValues.length) return __propValues[slot];
    if (__propValues && __propValues.length) return __propValues[slot % __propValues.length];
    return spec.kind === "vec" ? [] : spec.kind === "str" ? "" : spec.kind === "bool" ? false : (spec.lo ?? 0);
  }
  return spec.kind === "vec" ? [] : spec.kind === "str" ? "" : spec.kind === "bool" ? false : (spec.lo ?? 0);
}
function __propInt(lo, hi) { return __propValueOf({ kind: "int", lo: Math.trunc(Number(lo) || 0), hi: Math.trunc(Number(hi) || 0) }); }
function __propStr(alphabet, maxLen) { return __propValueOf({ kind: "str", alphabet: String(alphabet ?? "abc"), maxLen: Math.max(0, Math.trunc(Number(maxLen) || 8)) }); }
function __propBool() { return __propValueOf({ kind: "bool" }); }
function __propVec(lo, hi, maxLen) { return __propValueOf({ kind: "vec", lo: Math.trunc(Number(lo) || 0), hi: Math.trunc(Number(hi) || 0), maxLen: Math.max(0, Math.trunc(Number(maxLen) || 6)) }); }
function __checkProperty(template, runsArg, seedArg) {
  const runs = Math.max(1, Math.trunc(Number(runsArg) || 100));
  const seed = Math.trunc(Number(seedArg) || 42);
  const invoke = function (vals) {
    try {
      __propCursor = 0;
      const r = template(...vals);
      return r === true || r === 1 ? true : r === false || r === 0 ? false : String(r);
    } catch (e) { return String((e && e.message) || e); }
  };
  __propSpecs = [];
  __propValues = null;
  invoke([]);
  const specs = __propSpecs;
  __propValues = null;
  __propSpecs = null;
  if (!specs.length) return __variant("Err", "check_property: template made no prop_* calls (add prop_int/prop_str/prop_bool/prop_vec_i64 calls)");
  const rand = __mulberry32(seed);
  const fails = function (vals) {
    __propValues = [...vals];
    try { return invoke([...vals]) !== true; } finally { __propValues = null; }
  };
  for (let r = 0; r < runs; r++) {
    const values = specs.map(function (s) { return __genPropValue(s, rand); });
    if (fails(values)) {
      let best = [...values];
      let improved = true;
      let guard = 0;
      while (improved && guard++ < 64) {
        improved = false;
        for (let i = 0; i < best.length; i++) {
          if (typeof best[i] === "number") {
            const cur = best[i];
            const trialAt = function (v) { const t = [...best]; t[i] = v; return fails(t); };
            if (cur > 0 && trialAt(0)) {
              let lo = 0;
              let hi = cur;
              while (hi - lo > 1) { const mid = lo + Math.floor((hi - lo) / 2); if (trialAt(mid)) hi = mid; else lo = mid; }
              if (hi !== cur) { const t = [...best]; t[i] = hi; best = t; improved = true; continue; }
            }
          }
          for (const cand of __shrinkCandidates(best[i])) {
            const trial = [...best];
            trial[i] = cand;
            if (fails(trial)) { if (JSON.stringify(trial[i]) !== JSON.stringify(best[i])) { best = trial; improved = true; } break; }
          }
        }
      }
      const shown = best.length === 1 ? best[0] : best;
      return __variant("Err", "property failed: input=" + JSON.stringify(shown) + " (seed=" + seed + ", runs=" + (r + 1) + ")");
    }
  }
  return __variant("Ok", runs);
}
function __checkModel(widthArg, depthArg, initial, stepFn, invFn) {
  let width = Math.trunc(Number(widthArg) || 0);
  const wrap = function (s) { return Array.isArray(s) ? s : [s]; };
  if (Array.isArray(initial)) width = Math.max(width, initial.length);
  if (!(width > 0)) return __variant("Err", "check_model: width must be positive (or pass a Vec state)");
  const maxDepth = Math.max(0, Math.trunc(Number(depthArg) || 0));
  const checkInv = function (state) {
    let v;
    try { v = invFn(state); } catch (e) { return String((e && e.message) || e); }
    return v === true || v === 1 ? null : v === false || v === 0 ? "invariant returned false" : String(v);
  };
  const init = wrap(initial);
  let invErr = checkInv(init);
  if (invErr !== null) return __variant("Err", "invariant violated: trace=[] state=" + JSON.stringify(init) + " error=" + invErr + " (states=1)");
  const seen = new Set([JSON.stringify(init)]);
  let frontier = [{ state: init, trace: [] }];
  let states = 1;
  for (let depth = 0; depth < maxDepth; depth++) {
    const next = [];
    for (const node of frontier) {
      for (let a = 0; a < width; a++) {
        let ns;
        try { ns = stepFn(node.state, a); } catch (e) { continue; }
        const wrapped = wrap(ns);
        const k = JSON.stringify(wrapped);
        if (seen.has(k)) continue;
        seen.add(k);
        states++;
        const trace = [...node.trace, a];
        invErr = checkInv(wrapped);
        if (invErr !== null) return __variant("Err", "invariant violated: trace=" + JSON.stringify(trace) + " state=" + JSON.stringify(wrapped) + " error=" + invErr + " (states=" + states + ")");
        next.push({ state: wrapped, trace: trace });
      }
    }
    frontier = next;
    if (!frontier.length) break;
  }
  return __variant("Ok", states);
}
function __taskScope(fns) {
  const list = Array.isArray(fns) ? fns : [];
  const results = [];
  for (const f of list) {
    try { results.push(f()); }
    catch (e) { return __variant("Err", String((e && e.message) || e)); }
  }
  return __variant("Ok", results);
}
// ---- math stdlib ----
function __mathGcd(a, b) { var x = Math.abs(Math.trunc(Number(a))), y = Math.abs(Math.trunc(Number(b))); while (y) { var t = x % y; x = y; y = t; } return x; }
function __mathLcm(a, b) { var x = Math.abs(Math.trunc(Number(a))), y = Math.abs(Math.trunc(Number(b))); if (!x || !y) return 0; return (x / __mathGcd(x, y)) * y; }
function __mathIsPrime(n) { var x = Math.trunc(Number(n)); if (!Number.isFinite(x) || x < 2) return false; if (x < 4) return true; if (x % 2 === 0 || x % 3 === 0) return false; for (var p = 5; p * p <= x; p += 6) if (x % p === 0 || x % (p + 2) === 0) return false; return true; }
function __mathPrimeFactors(n) { var x = Math.abs(Math.trunc(Number(n))); var out = []; if (!Number.isFinite(x) || x < 2) return out; while (x % 2 === 0) { out.push(2); x /= 2; } for (var p = 3; p * p <= x; p += 2) while (x % p === 0) { out.push(p); x /= p; } if (x > 1) out.push(x); return out; }
function __mathBinom(n, k) { var N = Math.trunc(Number(n)), K = Math.trunc(Number(k)); if (N < 0 || K < 0 || K > N) return 0; if (K > N - K) K = N - K; var r = 1; for (var i = 1; i <= K; i++) { r = Math.round((r * (N - K + i)) / i); if (r > Number.MAX_SAFE_INTEGER) throw new Error("binom overflow"); } return r; }
function __mathModPow(b, e, m) { var mod = BigInt(Math.trunc(Number(m))); if (mod <= 0n) throw new Error("mod_pow: modulus must be positive"); var exp = BigInt(Math.trunc(Number(e))); if (exp < 0n) throw new Error("mod_pow: negative exponent is not supported"); var base = ((BigInt(Math.trunc(Number(b))) % mod) + mod) % mod; var r = 1n % mod, pw = base, x = exp; while (x > 0n) { if (x & 1n) r = (r * pw) % mod; pw = (pw * pw) % mod; x >>= 1n; } return Number(r); }
// ---- UI rendering (HTML) + browser DOM builtins ----
function __uiEscape(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
var __VOID_TAGS = ["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"];
function __uiEl(tag, attrs, children) {
  var t = String(tag ?? "");
  if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(t)) throw new Error("ui_el: invalid tag name " + JSON.stringify(t));
  var out = "<" + t;
  if (attrs instanceof Map) {
    for (var pair of attrs) {
      var key = String(pair[0]);
      if (!/^[A-Za-z_:][A-Za-z0-9_.:-]*$/.test(key)) throw new Error("ui_el: invalid attribute name " + JSON.stringify(key));
      var v = pair[1];
      if (v === null || v === undefined || v === false) continue;
      out += " " + key + "=\"" + __uiEscape(String(v)) + "\"";
    }
  }
  out += ">";
  if (__VOID_TAGS.indexOf(t.toLowerCase()) !== -1) return out;
  if (Array.isArray(children)) for (var c of children) out += String(c ?? "");
  return out + "</" + t + ">";
}
function __uiDoc(title, body, css) {
  var style = css && String(css).length ? "\n  <style>" + String(css).replace(/<\/style/gi, "<\\/style") + "</style>" : "";
  return "<!doctype html>\n<html lang=\"en\">\n<head>\n  <meta charset=\"utf-8\">\n  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n  <title>" + __uiEscape(String(title ?? "")) + "</title>" + style + "\n</head>\n<body>\n" + String(body ?? "") + "\n</body>\n</html>";
}
function __uiFragment(children) { return (Array.isArray(children) ? children : []).map(function (c) { return String(c ?? ""); }).join(""); }
function __uiClasses(names) { return (Array.isArray(names) ? names : []).map(function (n) { return String(n ?? "").trim(); }).filter(Boolean).join(" "); }
function __domQuery(sel) {
  if (typeof document === "undefined") throw new Error("DOM is unavailable outside the browser — build with --target web");
  var els = document.querySelectorAll(String(sel));
  if (!els.length) throw new Error("dom: no element matches selector " + JSON.stringify(String(sel)));
  return els;
}
function __domMount(sel, html) { __domQuery(sel)[0].innerHTML = String(html ?? ""); return null; }
function __domSet(sel, html) { for (var el of __domQuery(sel)) el.innerHTML = String(html ?? ""); return null; }
function __domText(sel, text) { for (var el of __domQuery(sel)) el.textContent = String(text ?? ""); return null; }
function __domValue(sel) { var el = __domQuery(sel)[0]; return el && "value" in el ? String(el.value ?? "") : String(el.textContent ?? ""); }
function __domAttr(sel, name, value) { for (var el of __domQuery(sel)) { if (value === null || value === undefined) el.removeAttribute(String(name)); else el.setAttribute(String(name), String(value)); } return null; }
function __domOn(sel, ev, handler) {
  if (typeof handler !== "function") throw new Error("dom_on: handler must be a closure/fn");
  for (var el of __domQuery(sel)) el.addEventListener(String(ev), function (e) { handler(e); });
  return null;
}
function __domRemove(sel) { for (var el of __domQuery(sel)) el.remove(); return null; }
function __domAppend(sel, html) { for (var el of __domQuery(sel)) el.insertAdjacentHTML("beforeend", String(html ?? "")); return null; }
async function __webFetch(method, url, body) {
  try {
    var m = String(method ?? "GET").toUpperCase();
    var opts = { method: m };
    if (m !== "GET" && m !== "HEAD") opts.body = String(body ?? "");
    var r = await fetch(String(url ?? ""), opts);
    return __variant("Ok", await r.text());
  } catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
// ---- Hattele reactive UI framework runtime (signals, VDOM, router, forms, SSR) ----
class __HtSignal {
  constructor(v) { this.v = v; this.subs = new Set(); this.$ht = "signal"; }
  get() { __htTrack(this); return this.v; }
  peek() { return this.v; }
  set(nv) {
    if (Object.is(nv, this.v) && (nv === null || typeof nv !== "object")) return null;
    this.v = nv;
    __htPropagate(this);
    return null;
  }
  update(fn) { return this.set(fn(this.v)); }
}
class __HtComputed {
  constructor(fn) { this.fn = fn; this.$ht = "signal"; this.deps = new Set(); this.subs = new Set(); this.dirty = true; this.value = undefined; }
  get() { __htTrack(this); this.ensure(); return this.value; }
  peek() { this.ensure(); return this.value; }
  set() { throw new Error("computed signal is read-only; use .get()"); }
  update() { throw new Error("computed signal is read-only; use .get()"); }
  ensure() {
    if (!this.dirty) return;
    for (var s of this.deps) s.subs.delete(this);
    this.deps.clear();
    var prev = __uiCtx;
    __uiCtx = this;
    try { this.value = this.fn(); } finally { __uiCtx = prev; }
    this.dirty = false;
  }
  invalidate() {
    if (this.dirty) return;
    this.dirty = true;
    __htPropagate(this);
  }
}
class __HtEffect {
  constructor(fn, root, defer) {
    this.fn = fn; this.$ht = "effect"; this.deps = new Set(); this.root = !!root;
    this.pending = false; this.stopped = false;
    if (root) return;
    if (!defer) this.run();
  }
  detach() {
    for (var s of this.deps) s.subs.delete(this);
    this.deps.clear();
  }
  invalidate() {
    if (this.stopped) return;
    if (this.root) { __ui.rootDirty = true; __htScheduleFlush(); return; }
    if (!this.pending) { this.pending = true; __ui.pendingEffects.add(this); __htScheduleFlush(); }
  }
  run() {
    if (this.stopped) return undefined;
    this.detach();
    var prev = __uiCtx;
    __uiCtx = this;
    try { return this.fn(); } finally { __uiCtx = prev; }
  }
  stop() { this.stopped = true; this.detach(); __ui.pendingEffects.delete(this); return null; }
}
const __ui = {
  app: null, rootDirty: false, pendingEffects: new Set(), scheduled: false, batch: 0,
  ssr: false, ssrPath: null, hookCtx: null, scheduledCount: 0,
};
let __uiCtx = null;
let __uiHookCtx = null;
let __uiListSeq = 0;
function __htTrack(src) {
  if (!__uiCtx) return;
  __uiCtx.deps.add(src);
  src.subs.add(__uiCtx);
}
function __htPropagate(src) {
  var subs = Array.from(src.subs);
  for (var s of subs) { if (s && typeof s.invalidate === "function") s.invalidate(); }
}
function __htScheduleFlush() {
  if (__ui.scheduled || __ui.batch > 0 || __ui.ssr) return;
  __ui.scheduled = true;
  Promise.resolve().then(function () { __htFlush(); });
}
function __htFlush() {
  __ui.scheduled = false;
  if (__ui.ssr) return;
  var guard = 0;
  while (guard++ < 100) {
    var did = false;
    if (__ui.rootDirty && __ui.app) {
      __ui.rootDirty = false;
      try { __htRenderRoot(); } catch (e) { console.error("Hattele UI render error:", e); }
      did = true;
    }
    if (__ui.pendingEffects.size) {
      var list = Array.from(__ui.pendingEffects);
      __ui.pendingEffects.clear();
      for (var e of list) {
        if (!e.stopped) {
          e.pending = false;
          try { e.run(); } catch (err) { console.error("Hattele UI effect error:", err); }
        }
      }
      did = true;
    }
    if (!did) break;
    if (!__ui.rootDirty && __ui.pendingEffects.size === 0) break;
  }
  if (guard >= 100) console.error("Hattele UI: reactive update loop did not settle after 100 passes");
}
function __htSignal(init) { return new __HtSignal(init); }
function __htState(init) {
  if (__uiHookCtx) {
    var i = __uiHookCtx.idx++;
    if (i < __uiHookCtx.hooks.length) return __uiHookCtx.hooks[i];
    var s = new __HtSignal(init);
    __uiHookCtx.hooks.push(s);
    return s;
  }
  return new __HtSignal(init);
}
function __htComputed(fn) {
  if (typeof fn !== "function") throw new Error("computed() expects a closure");
  return new __HtComputed(fn);
}
function __htEffect(fn) {
  if (typeof fn !== "function") throw new Error("effect() expects a closure");
  if (__ui.ssr) return new __HtEffect(fn, false, true);
  return new __HtEffect(fn, false, false);
}
function __htUseEffect(fn) {
  if (typeof fn !== "function") throw new Error("use_effect() expects a closure");
  if (__ui.ssr) return null;
  if (!__uiHookCtx) { __htEffect(fn); return null; }
  var i = __uiHookCtx.idx++;
  var h = __uiHookCtx.hooks;
  if (h[i] && h[i].$ht === "effect") { h[i].fn = fn; return null; }
  var eff = new __HtEffect(fn, false, true);
  h[i] = eff;
  eff.pending = true;
  __ui.pendingEffects.add(eff);
  __htScheduleFlush();
  return null;
}
function __htBatch(fn) {
  __ui.batch++;
  try { return fn(); } finally {
    __ui.batch--;
    if (__ui.batch === 0 && (__ui.rootDirty || __ui.pendingEffects.size)) __htScheduleFlush();
  }
}
function __htUntracked(fn) {
  var prev = __uiCtx;
  __uiCtx = null;
  try { return fn(); } finally { __uiCtx = prev; }
}

// ---- view tree (virtual DOM) ----
var __HT_VOID = { area: 1, base: 1, br: 1, col: 1, embed: 1, hr: 1, img: 1, input: 1, link: 1, meta: 1, param: 1, source: 1, track: 1, wbr: 1 };
function __htDisp(v) { return typeof v === "string" ? v : __disp(v); }
function __htTextV(s) { return { $ht: "vnode", t: 0, s: String(s ?? ""), dom: null, key: null }; }
function __htText(s) { return __htTextV(__htDisp(s)); }
function __htAttrNameOk(k) { return /^[A-Za-z_:][A-Za-z0-9_.:-]*$/.test(k); }
function __htTagOk(t) { return /^[A-Za-z][A-Za-z0-9-]*$/.test(t); }
function __htAttrs(attrs) {
  var o = {};
  if (attrs instanceof Map) {
    for (var e of attrs) {
      var k = String(e[0]);
      if (!__htAttrNameOk(k)) throw new Error("el: invalid attribute name " + JSON.stringify(k));
      if (e[1] === null || e[1] === undefined || e[1] === false) continue;
      o[k] = e[1] === true ? "" : String(e[1]);
    }
  } else if (attrs && typeof attrs === "object") {
    for (var kk of Object.keys(attrs)) {
      if (!__htAttrNameOk(kk)) throw new Error("el: invalid attribute name " + JSON.stringify(kk));
      var vv = attrs[kk];
      if (vv === null || vv === undefined || vv === false) continue;
      o[kk] = vv === true ? "" : String(vv);
    }
  }
  return o;
}
function __htEl(tag, attrs, children) {
  var t = String(tag ?? "");
  if (!__htTagOk(t)) throw new Error("el: invalid tag name " + JSON.stringify(t));
  return { $ht: "vnode", t: 1, tag: t, props: __htAttrs(attrs), events: null, children: __htNorm(children, []), key: null, dom: null };
}
function __htFragment(children) { return { $ht: "vnode", t: 2, children: __htNorm(children, []), key: null, dom: null }; }
function __htNorm(v, out) {
  out = out || [];
  if (v === null || v === undefined || v === false || v === true) return out;
  if (Array.isArray(v)) { for (var x of v) __htNorm(x, out); return out; }
  if (typeof v === "string" || typeof v === "number" || typeof v === "bigint") { out.push(__htTextV(typeof v === "string" ? v : __disp(v))); return out; }
  if (typeof v === "object" && v.$ht === "vnode") {
    if (v.t === 2) { for (var c of v.children) __htNorm(c, out); }
    else out.push(v);
    return out;
  }
  out.push(__htTextV(__disp(v)));
  return out;
}
function __htKeyNode(v, key) {
  var arr = __htNorm(v, []);
  if (arr.length === 1) { arr[0].key = key; return arr; }
  for (var i = 0; i < arr.length; i++) arr[i].key = key + "@" + i;
  return arr;
}
function __htEach(items, renderFn) {
  var lid = __uiListSeq++;
  var arr = Array.isArray(items) ? items : [];
  var out = [];
  for (var i = 0; i < arr.length; i++) {
    var v = renderFn(arr[i], i);
    var keyed = __htKeyNode(v, "i" + lid + ":" + i);
    for (var k of keyed) out.push(k);
  }
  return out;
}
function __htEachKeyed(items, keyFn, renderFn) {
  var lid = __uiListSeq++;
  var arr = Array.isArray(items) ? items : [];
  var out = [];
  var seen = {};
  for (var i = 0; i < arr.length; i++) {
    var key = String(keyFn(arr[i], i));
    if (seen[key]) key = key + "#" + i;
    seen[key] = true;
    var v = renderFn(arr[i], i);
    var keyed = __htKeyNode(v, "k" + lid + ":" + key);
    for (var k of keyed) out.push(k);
  }
  return out;
}
function __htWhen(cond, yesFn) {
  if ((!!cond)) return yesFn();
  return __htTextV("");
}
function __htOn(view, ev, handler) {
  if (typeof handler !== "function") throw new Error("on: handler must be a closure/fn");
  var vs = __htNorm(view, []);
  if (vs.length !== 1 || vs[0].t !== 1) throw new Error("on: expects a single element view");
  var v = vs[0];
  var name = String(ev ?? "");
  if (!v.events) v.events = {};
  if (!v.events[name]) v.events[name] = [];
  v.events[name].push(handler);
  return v;
}
function __htValueAttrs(sig, attrs, inputType) {
  var p = __htAttrs(attrs);
  if (!p.type) p.type = inputType;
  var v = __htEl("input", p, []);
  v.valueSig = sig;
  v.value = String(sig.get() ?? "");
  v.events = { input: [function (e) { sig.set(String(e.target.value)); }] };
  return v;
}
function __htField(sig, attrs) { return __htValueAttrs(sig, attrs, "text"); }
function __htNumberField(sig, attrs) {
  var p = __htAttrs(attrs);
  if (!p.type) p.type = "number";
  var v = __htEl("input", p, []);
  v.valueSig = sig;
  v.value = __disp(sig.get());
  v.numberSig = true;
  v.events = { input: [function (e) {
    var n = Number(e.target.value);
    sig.set(Number.isFinite(n) ? Math.trunc(n) : 0);
  }] };
  return v;
}
function __htCheckbox(sig, attrs) {
  var p = __htAttrs(attrs);
  p.type = "checkbox";
  var v = __htEl("input", p, []);
  v.checked = !!sig.get();
  v.checkedSig = sig;
  v.events = { change: [function (e) { sig.set(!!e.target.checked); }] };
  return v;
}
function __htSelectField(sig, options, attrs) {
  var cur = String(sig.get() ?? "");
  var opts = Array.isArray(options) ? options : [];
  var optViews = [];
  for (var opt of opts) {
    var os = String(opt);
    var op = new Map();
    op.set("value", os);
    if (os === cur) op.set("selected", "");
    var ov = __htEl("option", op, [__htText(os)]);
    optViews.push(ov);
  }
  var v = __htEl("select", attrs, optViews);
  v.valueSig = sig;
  v.value = cur;
  v.events = { change: [function (e) { sig.set(String(e.target.value)); }] };
  return v;
}
function __htEvValue(e) { return e && e.target && "value" in e.target ? String(e.target.value ?? "") : ""; }
function __htEvChecked(e) { return !!(e && e.target && e.target.checked); }
function __htEvKey(e) { return e && e.key != null ? String(e.key) : ""; }
function __htEvTarget(e) { return e && e.target ? String(e.target.id || e.target.name || "") : ""; }
function __htEvPrevent(e) { if (e && typeof e.preventDefault === "function") e.preventDefault(); return null; }

// ---- scoped CSS + global style tag ----
function __htHash(s) {
  var h = 5381;
  s = String(s ?? "");
  for (var i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}
function __htStyle(css) {
  var text = String(css ?? "");
  var v = __htEl("style", new Map([["data-ht-style", __htHash(text)]]), [__htTextV(text)]);
  return v;
}
function __htScopeClass(scope) {
  return "ht-" + String(scope ?? "scope").replace(/[^A-Za-z0-9_-]/g, "-");
}
function __htScopeCss(scope, css) {
  var cls = "." + __htScopeClass(scope);
  var text = String(css ?? "");
  function rewriteSel(sel) {
    var parts = sel.split(",");
    var out = [];
    for (var p of parts) {
      p = p.trim();
      if (!p) continue;
      if (p === ":self" || p === ":host") { out.push(cls); continue; }
      if (p.indexOf(":self") >= 0) { out.push(p.replace(/:self/g, cls)); continue; }
      if (p === "body" || p === "html" || p === "root") { out.push(p); continue; }
      out.push(cls + " " + p);
    }
    return out.join(", ");
  }
  function parseBlock(src) {
    var out = "";
    var i = 0;
    while (i < src.length) {
      while (i < src.length && /\s/.test(src[i])) { out += src[i]; i++; }
      if (i >= src.length) break;
      if (src[i] === "/" && src[i + 1] === "*") {
        var endc = src.indexOf("*/", i + 2);
        if (endc < 0) break;
        i = endc + 2;
        continue;
      }
      if (src[i] === "@") {
        var j = i;
        while (j < src.length && src[j] !== "{" && src[j] !== ";") j++;
        if (j >= src.length) { out += src.slice(i); break; }
        if (src[j] === ";") { out += src.slice(i, j + 1); i = j + 1; continue; }
        var head = src.slice(i, j + 1);
        var depth = 1;
        var k = j + 1;
        while (k < src.length && depth > 0) {
          if (src[k] === "{") depth++;
          else if (src[k] === "}") depth--;
          if (depth > 0) k++;
        }
        var body = src.slice(j + 1, k);
        if (/^@(media|supports|layer|container|document)/i.test(head)) out += head + parseBlock(body) + "}";
        else out += head + body + "}";
        i = k + 1;
        continue;
      }
      var b = src.indexOf("{", i);
      if (b < 0) { out += src.slice(i); break; }
      var sel = src.slice(i, b);
      var d2 = 1;
      var q = b + 1;
      while (q < src.length && d2 > 0) {
        if (src[q] === "{") d2++;
        else if (src[q] === "}") d2--;
        if (d2 > 0) q++;
      }
      var decls = src.slice(b + 1, q);
      out += rewriteSel(sel) + "{" + decls + "}";
      i = q + 1;
    }
    return out;
  }
  return parseBlock(text);
}
function __htScoped(scope, css, children) {
  var cls = __htScopeClass(scope);
  var styleView = __htStyle(__htScopeCss(scope, css));
  var wrapper = __htEl("div", new Map([["class", cls], ["data-ht-scope", String(scope ?? "")]]), children);
  return [styleView, wrapper];
}

// ---- router ----
var __rRouterMode = "auto";
var __rRouteTick = new __HtSignal(0);
var __rRouterEvents = false;
function __htSplitPath(p) {
  p = String(p ?? "/");
  if (p === "" || p === "/") return [];
  return p.replace(/^\/+|\/+$/g, "").split("/");
}
function __htMatchRoute(pattern, fullPath) {
  var raw = String(fullPath ?? "/");
  var qi = raw.indexOf("?");
  var pathname = qi >= 0 ? raw.slice(0, qi) : raw;
  var qs = qi >= 0 ? raw.slice(qi + 1) : "";
  if (!pathname.startsWith("/")) pathname = "/" + pathname;
  if (pathname.length > 1 && pathname.endsWith("/")) pathname = pathname.slice(0, -1);
  var params = new Map();
  if (qs) {
    for (var pair of qs.split("&")) {
      if (!pair) continue;
      var eq = pair.indexOf("=");
      var k = eq < 0 ? pair : pair.slice(0, eq);
      var v = eq < 0 ? "" : pair.slice(eq + 1);
      try {
        k = decodeURIComponent(k.replace(/\+/g, " "));
        v = decodeURIComponent(v.replace(/\+/g, " "));
      } catch (e) { /* keep raw */ }
      params.set(k, v);
    }
  }
  var pat = String(pattern ?? "/");
  if (pat === "*") { params.set("*", __htSplitPath(pathname).join("/")); return params; }
  var wildcard = false;
  if (pat.endsWith("/*")) { wildcard = true; pat = pat.slice(0, -2) || "/"; }
  var patSegs = __htSplitPath(pat);
  var pathSegs = __htSplitPath(pathname);
  if (wildcard) { if (pathSegs.length < patSegs.length) return null; }
  else if (patSegs.length !== pathSegs.length) return null;
  for (var i = 0; i < patSegs.length; i++) {
    var seg = patSegs[i];
    if (seg.startsWith(":")) {
      var val = pathSegs[i];
      try { val = decodeURIComponent(val); } catch (e) { /* keep raw */ }
      params.set(seg.slice(1), val);
    } else if (seg !== "*" && seg !== pathSegs[i]) return null;
  }
  if (wildcard) params.set("*", pathSegs.slice(patSegs.length).map(function (s) { try { return decodeURIComponent(s); } catch (e) { return s; } }).join("/"));
  return params;
}
function __htEffectiveMode() {
  if (__rRouterMode === "hash" || __rRouterMode === "history") return __rRouterMode;
  if (typeof document === "undefined") return "history";
  if (typeof location !== "undefined" && location.protocol === "file:") return "hash";
  return "history";
}
function __htCurrentPath() {
  if (typeof document === "undefined") {
    if (__ui.ssr && __ui.ssrPath != null) return String(__ui.ssrPath);
    if (typeof globalThis !== "undefined" && globalThis.__hatteleSSRPath != null) return String(globalThis.__hatteleSSRPath);
    return "/";
  }
  if (__htEffectiveMode() === "history" && typeof location !== "undefined") return location.pathname + location.search;
  if (typeof location !== "undefined") {
    var h = location.hash || "";
    return h.startsWith("#") ? (h.slice(1) || "/") : "/";
  }
  return "/";
}
function __htInitRouterEvents() {
  if (__rRouterEvents || typeof window === "undefined") return;
  __rRouterEvents = true;
  window.addEventListener("hashchange", function () { __rRouteTick.set(__rRouteTick.v + 1); });
  window.addEventListener("popstate", function () { __rRouteTick.set(__rRouteTick.v + 1); });
}
function __htRouterMode(mode) {
  var m = String(mode);
  __rRouterMode = (m === "history" || m === "hash") ? m : "auto";
  __htInitRouterEvents();
  return null;
}
function __htRoute(pattern, renderFn) {
  if (typeof renderFn !== "function") throw new Error("route() expects a render closure");
  return { $ht: "route", pattern: String(pattern), render: renderFn };
}
function __htRouter(routes) {
  __htInitRouterEvents();
  var path = __htCurrentPath();
  __rRouteTick.get();
  var list = Array.isArray(routes) ? routes : [];
  for (var pass = 0; pass < 2; pass++) {
    for (var r of list) {
      if (!r || r.$ht !== "route") continue;
      var isWild = r.pattern === "*" || r.pattern.endsWith("/*");
      if (pass === 0 && isWild) continue;
      if (pass === 1 && !isWild) continue;
      var params = __htMatchRoute(r.pattern, path);
      if (params) return r.render(params);
    }
  }
  return __htEl("div", new Map([["class", "ht-not-found"]]), [__htText("404: " + path)]);
}
function __htNavigate(to) {
  var t = String(to ?? "/");
  if (!t.startsWith("/")) t = "/" + t;
  if (typeof document === "undefined") { __ui.ssrPath = t; return null; }
  if (__htEffectiveMode() === "history") {
    try { history.pushState({}, "", t); } catch (e) { location.hash = "#" + t; }
  } else {
    location.hash = "#" + t;
  }
  __rRouteTick.set(__rRouteTick.v + 1);
  try { window.scrollTo(0, 0); } catch (e) { /* ignore */ }
  return null;
}
function __htLink(to, attrs, children) {
  var p = __htAttrs(attrs);
  var t = String(to ?? "/");
  if (!t.startsWith("/")) t = "/" + t;
  p.href = __htEffectiveMode() === "history" ? t : "#" + t;
  var v = __htEl("a", p, children);
  if (!v.events) v.events = {};
  v.events.click = [function (e) {
    if (!e) return;
    if (e.defaultPrevented) return;
    if (e.button !== undefined && e.button !== 0) return;
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (v.props && v.props.target && v.props.target !== "_self") return;
    if (typeof e.preventDefault === "function") e.preventDefault();
    __htNavigate(t);
  }];
  return v;
}

// ---- async data (browser fetch; loading/ok/error states) ----
function __htQuery(method, url, isJson, body) {
  var st = new __HtSignal("loading");
  var data = new __HtSignal(isJson ? __variant("Null") : "");
  var err = new __HtSignal("");
  var q = {
    $ht: "query", stateSig: st, dataSig: data, errorSig: err, count: 0,
    state: function () { return st.get(); },
    data: function () { return data.get(); },
    error: function () { return err.get(); },
    reload: function () { doFetch(); return null; },
  };
  function doFetch() {
    if (typeof document === "undefined") return;
    var seq = ++q.count;
    st.set("loading");
    err.set("");
    try {
      var opts = { method: String(method ?? "GET").toUpperCase() };
      if (opts.method !== "GET" && opts.method !== "HEAD") opts.body = String(body ?? "");
      Promise.resolve(fetch(String(url ?? ""), opts))
        .then(function (r) {
          if (!r.ok) throw new Error("HTTP " + r.status);
          return isJson ? r.text().then(function (t) { return __jsonParse(t); }) : r.text().then(function (t) { return __variant("Ok", t); });
        })
        .then(function (res) {
          if (seq !== q.count) return;
          if (res && res.$v === "Err") throw new Error(String(res.a[0] ?? "invalid JSON"));
          if (isJson) { data.set(res.$v === "Ok" ? res.a[0] : res); }
          else { data.set(String(res.a[0] ?? "")); }
          st.set("ok");
        })
        .catch(function (e) {
          if (seq !== q.count) return;
          err.set(String((e && e.message) || e));
          st.set("error");
        });
    } catch (e) {
      err.set(String((e && e.message) || e));
      st.set("error");
    }
  }
  if (typeof document !== "undefined") doFetch();
  return q;
}
function __htUseQuery(method, url, isJson, body) {
  if (__uiHookCtx) {
    var i = __uiHookCtx.idx++;
    var h = __uiHookCtx.hooks;
    var key = String(method) + "|" + String(url) + "|" + String(body) + "|" + (isJson ? "1" : "0");
    if (h[i] && h[i].$ht === "query" && h[i].key === key) return h[i];
    var q = __htQuery(method, url, isJson, body);
    q.key = key;
    h[i] = q;
    return q;
  }
  return __htQuery(method, url, isJson, body);
}
function __htQueryFetch(method, url, body) { return __htUseQuery(method, url, false, body); }
function __htQueryJson(url) { return __htUseQuery("GET", url, true, ""); }

// ---- DOM patching, hydration, SSR ----
function __htSetAttr(el, name, value) {
  if (value === null || value === undefined || value === false) el.removeAttribute(name);
  else if (value === true) el.setAttribute(name, "");
  else el.setAttribute(name, String(value));
}
function __htSameType(a, b) {
  if (!a || !b) return false;
  if (a.t !== b.t) return false;
  if (a.t === 0) return true;
  if (a.t === 1) return a.tag === b.tag;
  return false;
}
function __htInvoke(fn, e) {
  try {
    var r = fn(e);
    if (r && typeof r.then === "function" && typeof r.catch === "function") {
      r.catch(function (err) { console.error("Hattele UI handler error:", err); });
    }
  } catch (err) { console.error("Hattele UI handler error:", err); }
}
function __htSyncEvents(el, v) {
  el.__htHandlers = v.events || {};
  if (!el.__htWired) el.__htWired = {};
  var evs = Object.keys(v.events || {});
  for (var ev of evs) {
    if (el.__htWired[ev]) continue;
    el.__htWired[ev] = true;
    (function (name) {
      el.addEventListener(name, function (e) {
        var hs = el.__htHandlers && el.__htHandlers[name];
        if (!hs) return;
        if (Array.isArray(hs)) { for (var h of hs.slice()) __htInvoke(h, e); }
        else __htInvoke(hs, e);
      });
    })(ev);
  }
}
function __htCreate(v) {
  if (v.t === 0) { var d = document.createTextNode(v.s); v.dom = d; return d; }
  var el = document.createElement(v.tag);
  v.dom = el;
  var props = v.props || {};
  for (var k in props) if (Object.prototype.hasOwnProperty.call(props, k)) __htSetAttr(el, k, props[k]);
  if (v.valueSig) el.value = v.value;
  if (v.checked !== undefined && "checked" in el) el.checked = v.checked;
  __htSyncEvents(el, v);
  if (!__HT_VOID[v.tag.toLowerCase()]) {
    for (var c of v.children) el.appendChild(__htCreate(c));
  }
  if (v.tag === "select" && v.valueSig) { try { el.value = v.value; } catch (e) { /* ignore */ } }
  return el;
}
function __htPatchProps(el, oldV, newV) {
  var op = oldV.props || {}, np = newV.props || {};
  for (var k in np) {
    if (!Object.prototype.hasOwnProperty.call(np, k)) continue;
    if (!Object.prototype.hasOwnProperty.call(op, k) || op[k] !== np[k]) __htSetAttr(el, k, np[k]);
  }
  for (var ok in op) {
    if (!Object.prototype.hasOwnProperty.call(op, ok)) continue;
    if (!Object.prototype.hasOwnProperty.call(np, ok)) el.removeAttribute(ok);
  }
  if (newV.valueSig) {
    if (el.value !== newV.value) el.value = newV.value;
  }
  if (newV.checked !== undefined && "checked" in el) {
    if (el.checked !== newV.checked) el.checked = newV.checked;
  }
}
function __htPatchNode(oldV, newV) {
  if (newV.t === 0) {
    if (oldV.s !== newV.s) oldV.dom.nodeValue = newV.s;
    newV.dom = oldV.dom;
    return oldV.dom;
  }
  var el = oldV.dom;
  newV.dom = el;
  __htPatchProps(el, oldV, newV);
  __htSyncEvents(el, newV);
  var container = el;
  if (__HT_VOID[newV.tag.toLowerCase()]) return el;
  __htPatchChildren(container, oldV.children || [], newV.children || []);
  if (newV.tag === "select" && newV.valueSig) { try { el.value = newV.value; } catch (e) { /* ignore */ } }
  return el;
}
function __htPatchChildren(parentEl, oldVNodes, newVNodes) {
  var oldByKey = new Map();
  var oldUnkeyed = [];
  for (var o of oldVNodes) {
    if (o.key !== null && o.key !== undefined) oldByKey.set(o.key, o);
    else oldUnkeyed.push(o);
  }
  var used = new Set();
  var newList = [];
  var ui = 0;
  for (var nv of newVNodes) {
    var match = null;
    if (nv.key !== null && nv.key !== undefined) {
      var cand = oldByKey.get(nv.key);
      if (cand && !used.has(cand) && __htSameType(cand, nv)) match = cand;
    } else {
      while (ui < oldUnkeyed.length && used.has(oldUnkeyed[ui])) ui++;
      var cand2 = oldUnkeyed[ui] || null;
      if (cand2 && !used.has(cand2) && __htSameType(cand2, nv)) match = cand2;
      ui++;
    }
    var dom;
    if (match) {
      used.add(match);
      if (nv.key !== null && nv.key !== undefined) {
        // remove from unkeyed usage marker not needed
      }
      dom = __htPatchNode(match, nv);
    } else {
      dom = __htCreate(nv);
    }
    nv.dom = dom;
    newList.push(nv);
  }
  for (var o2 of oldVNodes) {
    if (used.has(o2)) continue;
    if (o2.dom && o2.dom.parentNode === parentEl) parentEl.removeChild(o2.dom);
    else if (o2.dom && o2.dom.parentNode) o2.dom.parentNode.removeChild(o2.dom);
  }
  var anchor = parentEl.firstChild;
  for (var n2 of newList) {
    var d = n2.dom;
    if (d === anchor) { anchor = anchor.nextSibling; continue; }
    parentEl.insertBefore(d, anchor);
  }
  return newList;
}
function __htAdopt(v, existing) {
  if (!existing) return null;
  if (v.t === 0) {
    if (existing.nodeType === 3) {
      if (existing.nodeValue !== v.s) existing.nodeValue = v.s;
      v.dom = existing;
      return existing;
    }
    return null;
  }
  if (existing.nodeType !== 1 || existing.tagName.toLowerCase() !== v.tag.toLowerCase()) return null;
  v.dom = existing;
  var props = v.props || {};
  var oldAttrs = Array.from(existing.attributes).map(function (a) { return a.name; });
  for (var k in props) if (Object.prototype.hasOwnProperty.call(props, k)) __htSetAttr(existing, k, props[k]);
  for (var a of oldAttrs) if (!Object.prototype.hasOwnProperty.call(props, a)) existing.removeAttribute(a);
  if (v.valueSig) existing.value = v.value;
  if (v.checked !== undefined && "checked" in existing) existing.checked = v.checked;
  __htSyncEvents(existing, v);
  if (!__HT_VOID[v.tag.toLowerCase()]) __htHydrateChildren(existing, v.children || []);
  if (v.tag === "select" && v.valueSig) { try { existing.value = v.value; } catch (e) { /* ignore */ } }
  return existing;
}
function __htHydrateChildren(parentEl, vnodes) {
  var kids = Array.from(parentEl.childNodes);
  var i = 0;
  for (var vi = 0; vi < vnodes.length; vi++) {
    var v = vnodes[vi];
    var existing = kids[i] || null;
    var adopted = __htAdopt(v, existing);
    if (!adopted) {
      adopted = __htCreate(v);
      if (existing && existing.parentNode === parentEl) parentEl.replaceChild(adopted, existing);
      else parentEl.appendChild(adopted);
    }
    v.dom = adopted;
    i++;
  }
  for (var j = i; j < kids.length; j++) {
    if (kids[j].parentNode === parentEl) parentEl.removeChild(kids[j]);
  }
}
function __htEsc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function __htSsrNode(v) {
  if (!v) return "";
  if (v.t === 0) return __htEsc(v.s);
  var tag = v.tag;
  var html = "<" + tag;
  var props = v.props || {};
  for (var k in props) {
    if (!Object.prototype.hasOwnProperty.call(props, k)) continue;
    var val = props[k];
    if (val === null || val === undefined || val === false) continue;
    if (val === true) val = "";
    html += " " + k + "=\"" + __htEsc(val) + "\"";
  }
  if (v.valueSig && v.value !== undefined) html += " value=\"" + __htEsc(v.value) + "\"";
  if (v.checked !== undefined && v.checked) html += " checked=\"\"";
  html += ">";
  if (__HT_VOID[tag.toLowerCase()]) return html;
  if (tag === "style") {
    for (var c of v.children) html += String(c.s ?? "").replace(/<\/style/gi, "<\\/style");
  } else {
    for (var c2 of v.children) html += __htSsrNode(c2);
  }
  return html + "</" + tag + ">";
}
function __htRenderToStringWithPath(rootFn, path) {
  if (typeof rootFn !== "function") throw new Error("render_to_string expects a closure/fn");
  var saved = {
    app: __ui.app, rootDirty: __ui.rootDirty, pending: __ui.pendingEffects,
    ssr: __ui.ssr, ssrPath: __ui.ssrPath, hookCtx: __ui.hookCtx, listSeq: __uiListSeq,
  };
  var savedCtx = __uiCtx;
  var savedHook = __uiHookCtx;
  __ui.app = null; __ui.rootDirty = false; __ui.pendingEffects = new Set();
  __ui.ssr = true; __ui.ssrPath = String(path ?? "/"); __uiHookCtx = { hooks: [], idx: 0 }; __uiListSeq = 0;
  __uiCtx = null; __uiHookCtx = __uiHookCtx;
  var out = "";
  try {
    var view = rootFn();
    var vnodes = __htNorm(view, []);
    for (var v of vnodes) out += __htSsrNode(v);
  } finally {
    __ui.app = saved.app; __ui.rootDirty = saved.rootDirty; __ui.pendingEffects = saved.pending;
    __ui.ssr = saved.ssr; __ui.ssrPath = saved.ssrPath; __ui.listSeq = saved.listSeq;
    __uiCtx = savedCtx; __uiHookCtx = savedHook;
  }
  return out;
}
function __htRenderToString(fn) { return __htRenderToStringWithPath(fn, __htCurrentPath()); }
function __htRenderRoot() {
  var app = __ui.app;
  if (!app) return;
  __htInitRouterEvents();
  app.rootComp.detach();
  __uiHookCtx = { hooks: app.hookState, idx: 0 };
  __uiListSeq = 0;
  var prevCtx = __uiCtx;
  __uiCtx = app.rootComp;
  var view;
  try { view = app.rootFn(); } finally { __uiCtx = prevCtx; __uiHookCtx = null; }
  var vnodes = __htNorm(view, []);
  if (app.hydrating) {
    __htHydrateChildren(app.container, vnodes);
    app.vnodes = vnodes;
    return;
  }
  app.vnodes = __htPatchChildren(app.container, app.vnodes || [], vnodes);
}
function __htResolveContainer(sel) {
  if (typeof document === "undefined") throw new Error("Hattele UI DOM is unavailable outside the browser — build with --target web or run hattele dev");
  var el = document.querySelector(String(sel));
  if (!el) throw new Error("mount/hydrate: no element matches selector " + JSON.stringify(String(sel)));
  return el;
}
function __htStartApp(sel, rootFn, doHydrate) {
  if (typeof rootFn !== "function") throw new Error("mount/hydrate expects a root closure/fn");
  if (typeof document === "undefined") {
    if (typeof globalThis !== "undefined") globalThis.__hatteleSSRRoot = rootFn;
    return null;
  }
  __htInitRouterEvents();
  var container = __htResolveContainer(sel);
  if (__ui.app) {
    if (__ui.app.rootComp) __ui.app.rootComp.stopped = true;
  }
  __ui.rootDirty = false;
  __ui.pendingEffects = new Set();
  var app = {
    container: container, rootFn: rootFn, rootComp: new __HtEffect(null, true, true),
    hookState: [], vnodes: [], hydrating: !!doHydrate,
  };
  __ui.app = app;
  app.rootComp.fn = rootFn;
  var previous = container.vnodes || [];
  if (doHydrate) {
    __uiHookCtx = { hooks: app.hookState, idx: 0 };
    __uiListSeq = 0;
    var prevCtx = __uiCtx;
    __uiCtx = app.rootComp;
    var view;
    try { view = rootFn(); } finally { __uiCtx = prevCtx; __uiHookCtx = null; }
    var vnodes = __htNorm(view, []);
    __htHydrateChildren(container, vnodes);
    app.vnodes = vnodes;
    app.hydrating = false;
  } else {
    while (container.firstChild) container.removeChild(container.firstChild);
    app.vnodes = [];
    __htRenderRoot();
  }
  void previous;
  __htScheduleFlush();
  return null;
}
function __htMount(sel, rootFn) { return __htStartApp(sel, rootFn, false); }
function __htHydrate(sel, rootFn) { return __htStartApp(sel, rootFn, true); }
if (typeof document === "undefined" && typeof globalThis !== "undefined") {
  globalThis.__hatteleSsrRender = function (path) {
    var root = globalThis.__hatteleSSRRoot;
    if (typeof root !== "function") return "";
    return __htRenderToStringWithPath(root, path == null ? "/" : String(path));
  };
  globalThis.__hatteleSsrRenderToString = function (path) {
    return globalThis.__hatteleSsrRender(path);
  };
}

function __idx(o, i) {
  if (o instanceof Map) { if (!o.has(i)) throw new Error("no entry found for key " + __disp(i)); return o.get(i); }
  if (Array.isArray(o)) { if (typeof i !== "number" || i < 0 || i >= o.length) throw new Error("index out of bounds: the len is " + o.length + " but the index is " + i); return o[i]; }
  if (typeof o === "string") { const cs = [...o]; if (typeof i !== "number" || i < 0 || i >= cs.length) throw new Error("index out of bounds: the len is " + cs.length + " but the index is " + i); return cs[i]; }
  if (o && typeof o === "object" && "$v" in o && Array.isArray(o.a)) return o.a[i];
  throw new Error("cannot index a value of type " + __disp(o));
}
function __setIdx(o, i, v) {
  if (o instanceof Map) { o.set(i, v); return null; }
  if (Array.isArray(o)) { if (typeof i !== "number" || i < 0 || i >= o.length) throw new Error("index out of bounds: the len is " + o.length + " but the index is " + i); o[i] = v; return null; }
  throw new Error("indexed assignment on a non-collection value");
}
function __elem(o, i) {
  if (Array.isArray(o)) return o[i];
  if (o && typeof o === "object") {
    if ("$v" in o && Array.isArray(o.a)) return o.a[i];
    return o[String(i)];
  }
  throw new Error("tuple index on a non-tuple value");
}
function __range(lo, hi, incl) {
  if (hi === -1) throw new Error("open-ended range cannot be materialized as a collection");
  const end = incl ? hi : hi - 1;
  const out = [];
  if (end - lo > 10000000) throw new Error("range is too large to materialize");
  for (let i = lo; i <= end; i++) out.push(i);
  return out;
}
function __repeat(e, n) {
  const out = new Array(n);
  for (let i = 0; i < n; i++) out[i] = (e && typeof e === "object") ? (Array.isArray(e) ? [...e] : { ...e }) : e;
  return out;
}
function __fit(v, lo, hi, ty) {
  if (v < lo || v > hi) { if (typeof v === "number") throw new Error("overflow: " + v + " does not fit in " + ty); }
  if (typeof v === "object" && v !== null) for (const x of Array.isArray(v) ? v : v.$v === "Some" ? v.a : []) __fit(x, lo, hi, ty);
  return v;
}
function __div(a, b) {
  if (typeof a !== "number" || typeof b !== "number") throw new Error("division on non-numbers");
  if (b === 0) { if (Number.isInteger(a) && Number.isInteger(b)) throw new Error("division by zero"); return a / b; }
  return (Number.isInteger(a) && Number.isInteger(b)) ? Math.trunc(a / b) : a / b;
}
function __mod(a, b) {
  if (typeof a !== "number" || typeof b !== "number") throw new Error("remainder on non-numbers");
  if (b === 0) { if (Number.isInteger(a) && Number.isInteger(b)) throw new Error("remainder by zero"); return a % b; }
  return a % b;
}
function __band(a, b) { return Number(BigInt(Math.trunc(a)) & BigInt(Math.trunc(b))); }
function __bor(a, b) { return Number(BigInt(Math.trunc(a)) | BigInt(Math.trunc(b))); }
function __bxor(a, b) { return Number(BigInt(Math.trunc(a)) ^ BigInt(Math.trunc(b))); }
function __shl(a, b) { if (b < 0 || b >= 64) throw new Error("shift amount out of range [0, 64)"); const r = BigInt(Math.trunc(a)) << BigInt(Math.trunc(b)); const m = 1n << 54n; let w = ((r % m) + m) % m; if (w >= (1n << 53n)) w -= m; return Number(w); }
function __shr(a, b) { if (b < 0 || b >= 64) throw new Error("shift amount out of range [0, 64)"); return Number(BigInt(Math.trunc(a)) >> BigInt(Math.trunc(b))); }
function __toInt(v) {
  if (typeof v === "number") return Math.trunc(v);
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "string") { const n = parseInt(v, 10); if (Number.isNaN(n)) throw new Error("cannot parse int from a string value"); return n; }
  throw new Error("int() expects a number, string, or bool");
}
function __toFloat(v) {
  if (typeof v === "number") return v;
  if (typeof v === "string") { const n = parseFloat(v); if (Number.isNaN(n)) throw new Error("cannot parse float"); return n; }
  throw new Error("float() expects a number or string");
}
function __cast(v, t) {
  let base = String(t).replace(/^&mut\s|^&/, "").trim();
  const lt = base.indexOf("<"); if (lt >= 0) base = base.slice(0, lt);
  if (base === "f32" || base === "f64" || base === "float") {
    if (typeof v === "number") return v;
    if (typeof v === "string") { const n = parseFloat(v); if (Number.isNaN(n)) throw new Error("cannot cast string to float"); return n; }
    if (typeof v === "boolean") return v ? 1 : 0;
    throw new Error("cannot cast to float");
  }
  const bitsMap = { i8: [8, true], i16: [16, true], i32: [32, true], i64: [54, true], u8: [8, false], u16: [16, false], u32: [32, false], u64: [54, false], usize: [54, false], isize: [54, true], int: [54, true] };
  if (bitsMap[base]) {
    let n;
    if (typeof v === "number") n = Math.trunc(v);
    else if (typeof v === "boolean") n = v ? 1 : 0;
    else if (typeof v === "string") { n = v.length === 1 ? v.codePointAt(0) : parseInt(v, 10); if (Number.isNaN(n)) throw new Error("cannot cast string to integer"); }
    else throw new Error("cannot cast to integer");
    const bits = bitsMap[base][0], signed = bitsMap[base][1];
    const mod = 1n << BigInt(bits);
    let r = ((BigInt(n) % mod) + mod) % mod;
    if (signed && r >= (1n << BigInt(bits - 1))) r -= mod;
    return Number(r);
  }
  if (base === "str" || base === "String") return __disp(v);
  if (base === "char") { if (typeof v === "number") return String.fromCodePoint(Math.trunc(v)); if (typeof v === "string" && v.length) return [...v][0]; throw new Error("cannot cast to char"); }
  if (base === "bool") return !!v;
  return v;
}
const __METHODS = {};
function __reg(k, f) { __METHODS[k] = f; }
function __cmpVal(a, b) { if (a === b) return 0; if (typeof a === "number" && typeof b === "number") return a < b ? -1 : 1; if (typeof a === "string" && typeof b === "string") return a < b ? -1 : 1; const sa = __disp(a), sb = __disp(b); return sa < sb ? -1 : sa > sb ? 1 : 0; }
function __gcd(a, b) { a = Math.abs(Math.trunc(a)); b = Math.abs(Math.trunc(b)); while (b) { const t = a % b; a = b; b = t; } return a; }
function __mapMethod(m, args) {
  switch (m) {
    case "len": return this.size;
    case "is_empty": return this.size === 0;
    case "insert": { const had = this.has(args[0]); const prev = this.get(args[0]); this.set(args[0], args[1]); return had ? __variant("Some", prev) : __variant("None"); }
    case "get": return this.has(args[0]) ? __variant("Some", this.get(args[0])) : __variant("None");
    case "remove": { if (!this.has(args[0])) return __variant("None"); const v = this.get(args[0]); this.delete(args[0]); return __variant("Some", v); }
    case "contains_key": return this.has(args[0]);
    case "keys": return [...this.keys()];
    case "values": return [...this.values()];
    case "clear": this.clear(); return null;
    case "capacity": return __getCap(this);
    case "reserve": return __reserve(this, args[0]);
    case "shrink_to_fit": return __shrinkToFit(this);
    case "clone": { const m = new Map(this); __setCap(m, __getCap(this)); return m; }
    default: throw new Error("no method " + m + " found for Map");
  }
}
function __callm(o, m, ...args) {
  if (o && typeof o === "object" && o.$ht && typeof o[m] === "function") return o[m](...args);
  if (o instanceof Set) {
    switch (m) {
      case "insert": { const had = o.has(args[0]); o.add(args[0]); return !had; }
      case "contains": return o.has(args[0]);
      case "remove": return o.delete(args[0]);
      case "len": case "count": return o.size;
      case "is_empty": return o.size === 0;
      case "clear": o.clear(); return null;
      case "clone": return new Set(o);
      case "iter": case "to_vec": return [...o];
      case "union": { const out = new Set(o); if (args[0] instanceof Set) for (const x of args[0]) out.add(x); return out; }
      case "intersection": { const out = new Set(); for (const x of o) if (args[0] instanceof Set && args[0].has(x)) out.add(x); return out; }
      case "difference": { const out = new Set(); for (const x of o) if (!(args[0] instanceof Set && args[0].has(x))) out.add(x); return out; }
      default: throw new Error("no method " + m + " found for HashSet");
    }
  }
  if (o instanceof Map) return __mapMethod.call(o, m, args);
  if (o && typeof o === "object" && "$t" in o) {
    const f = __METHODS[o.$t + "::" + m];
    if (f) return f(o, ...args);
    for (const k of Object.keys(__METHODS)) {
      if (k.endsWith("::" + m)) return __METHODS[k](o, ...args);
    }
    throw new Error("no method named " + m + " found for type " + o.$t);
  }
  const vn = (o && typeof o === "object" && "$v" in o) ? o.$v : null;
  switch (m) {
    case "len": return __len(o);
    case "is_empty": return __len(o) === 0;
    case "push": o.push(args[0]); if (Array.isArray(o) && o.length > __getCap(o)) __setCap(o, o.length); return null;
    case "pop": return o.length ? __variant("Some", o.pop()) : __variant("None");
    case "reserve": return __reserve(o, args[0]);
    case "capacity": return __getCap(o);
    case "shrink_to_fit": return __shrinkToFit(o);
    case "clear": return __clearColl(o);
    case "insert": { const i = args[0]; if (i > o.length) throw new Error("insert index out of bounds"); o.splice(i, 0, args[1]); return null; }
    case "get": { const i = args[0]; if (Array.isArray(o)) return i >= 0 && i < o.length ? __variant("Some", o[i]) : __variant("None"); if (typeof o === "string") { const cs = [...o]; return i >= 0 && i < cs.length ? __variant("Some", cs[i]) : __variant("None"); } return __variant("None"); }
    case "first": return Array.isArray(o) && o.length ? __variant("Some", o[0]) : __variant("None");
    case "last": return Array.isArray(o) && o.length ? __variant("Some", o[o.length - 1]) : __variant("None");
    case "iter": case "into_iter": case "cloned": case "copied": case "collect": case "to_vec": case "as_slice":
      return Array.isArray(o) ? [...o] : o;
    case "chars": return [...o];
    case "split": { const sep = args[0] === undefined ? " " : String(args[0]); return sep === "" ? [...o] : o.split(sep); }
    case "split_whitespace": return o.split(/\s+/).filter(function (x) { return x.length > 0; });
    case "lines": return o.split(/\r?\n/);
    case "trim": return String(o).trim();
    case "trim_start": return String(o).trimStart();
    case "trim_end": return String(o).trimEnd();
    case "to_lowercase": return String(o).toLowerCase();
    case "to_uppercase": return String(o).toUpperCase();
    case "contains": return Array.isArray(o) ? o.some(function (x) { return __eq(x, args[0]); }) : String(o).includes(String(args[0]));
    case "starts_with": return String(o).startsWith(String(args[0]));
    case "ends_with": return String(o).endsWith(String(args[0]));
    case "replace": return String(o).split(String(args[0] ?? "")).join(String(args[1] ?? ""));
    case "repeat": { const n = args[0]; if (typeof o === "string") return o.repeat(n); const out = []; for (let i = 0; i < n; i++) out.push(...o); return out; }
    case "is_alphabetic": return typeof o === "string" && [...o].length > 0 && [...o].every(function (c) { return /[\p{L}]/u.test(c); });
    case "is_numeric": return typeof o === "string" && [...o].length > 0 && [...o].every(function (c) { return /[0-9]/.test(c); });
    case "is_whitespace": return typeof o === "string" && [...o].length > 0 && [...o].every(function (c) { return /\s/.test(c); });
    case "is_ascii_alphabetic": return /^[A-Za-z]+$/.test(o);
    case "is_ascii_digit": return /^[0-9]+$/.test(o);
    case "parse": { const t = String(o).trim(); if (/^[+-]?\d+$/.test(t)) return __variant("Ok", parseInt(t, 10)); const f = Number(t); if (!Number.isNaN(f) && t !== "") return __variant("Ok", f); return __variant("Err", "cannot parse"); }
    case "join": return o.map(function (x) { return __disp(x); }).join(String(args[0] ?? ""));
    case "map": if (vn === "Some" || vn === "Ok") return __variant(vn, args[0](o.a[0])); if (vn === "None" || vn === "Err") return o; return (Array.isArray(o) ? o : [...o]).map(args[0]);
    case "filter": return o.filter(args[0]);
    case "fold": { let acc = args[0]; for (const x of o) acc = args[1](acc, x); return acc; }
    case "reduce": { if (!o.length) throw new Error("reduce of an empty collection"); let acc = o[0]; for (let i = 1; i < o.length; i++) acc = args[0](acc, o[i]); return acc; }
    case "sum": return o.reduce(function (a, x) { return a + (typeof x === "number" ? x : 0); }, 0);
    case "count": return __len(o);
    case "find": { const f = o.find(args[0]); return f === undefined ? __variant("None") : __variant("Some", f); }
    case "any": return o.some(args[0]);
    case "all": return o.every(args[0]);
    case "min": if (Array.isArray(o)) { if (!o.length) return __variant("None"); let mm = o[0]; for (const x of o) if (x < mm) mm = x; return mm; } return Math.min(Number(o), Number(args[0]));
    case "max": if (Array.isArray(o)) { if (!o.length) return __variant("None"); let mm = o[0]; for (const x of o) if (x > mm) mm = x; return mm; } return Math.max(Number(o), Number(args[0]));
    case "min_by": case "max_by": { if (!o.length) return __variant("None"); let best = o[0]; for (const x of o) { const c = args[0](x, best); if (m === "min_by" ? c < 0 : c > 0) best = x; } return best; }
    case "dedup": { let w = 0; for (let i = 0; i < o.length; i++) { if (i === 0 || !__eq(o[i], o[w - 1])) o[w++] = o[i]; } o.length = w; return null; }
    case "bytes": { if (typeof o === "string") return __utf8Bytes(o); if (Array.isArray(o)) return [...o]; throw new Error("bytes() on an unsupported value"); }
    case "sort": o.sort(__cmpVal); return null;
    case "sort_by": o.sort(function (a, b) { const c = args[0](a, b); return typeof c === "number" ? c : c ? -1 : 1; }); return null;
    case "sort_by_key": { const keyed = o.map(function (x) { return [args[0](x), x]; }); keyed.sort(function (a, b) { return __cmpVal(a[0], b[0]); }); o.length = 0; o.push(...keyed.map(function (k) { return k[1]; })); return null; }
    case "reverse": o.reverse(); return null;
    case "retain": { for (let i = o.length - 1; i >= 0; i--) if (!args[0](o[i])) o.splice(i, 1); return null; }
    case "enumerate": return o.map(function (x, i) { return [i, x]; });
    case "zip": { const other = args[0]; const n = Math.min(o.length, other.length); const out = []; for (let i = 0; i < n; i++) out.push([o[i], other[i]]); return out; }
    case "abs": return Math.abs(o);
    case "sqrt": return Math.sqrt(o);
    case "floor": return Math.floor(Number(o));
    case "ceil": return Math.ceil(Number(o));
    case "round": return Math.round(Number(o));
    case "trunc": return Math.trunc(Number(o));
    case "fract": { const x = Number(o); return x - Math.trunc(x); }
    case "sin": return Math.sin(Number(o));
    case "cos": return Math.cos(Number(o));
    case "tan": return Math.tan(Number(o));
    case "ln": return Math.log(Number(o));
    case "log2": return Math.log2(Number(o));
    case "log10": return Math.log10(Number(o));
    case "exp": return Math.exp(Number(o));
    case "powi": case "powf": case "pow": return Math.pow(Number(o), Number(args[0]));
    case "signum": return Math.sign(Number(o));
    case "clamp": return Math.min(Number(args[1]), Math.max(Number(args[0]), Number(o)));
    case "is_nan": return typeof o === "number" && Number.isNaN(o);
    case "is_infinite": return typeof o === "number" && !Number.isFinite(o);
    case "is_finite": return typeof o === "number" && Number.isFinite(o);
    case "gcd": return __gcd(Number(o), Number(args[0]));
    case "lcm": { const a = Math.abs(Math.trunc(Number(o))), b = Math.abs(Math.trunc(Number(args[0]))); if (!a || !b) return 0; return (a / __gcd(a, b)) * b; }
    case "rem_euclid": { const a = Math.trunc(Number(o)), b = Math.trunc(Number(args[0])); const mm = ((a % b) + Math.abs(b)) % Math.abs(b); return b < 0 ? mm - Math.abs(b) : mm; }
    case "div_euclid": return Math.floor(Math.trunc(Number(o)) / Math.trunc(Number(args[0])));
    case "wrapping_add": return Number(o) + Number(args[0]);
    case "wrapping_sub": return Number(o) - Number(args[0]);
    case "wrapping_mul": return Number(o) * Number(args[0]);
    case "wrapping_div": return __div(Number(o), Number(args[0]));
    case "wrapping_rem": return __mod(Number(o), Number(args[0]));
    case "wrapping_neg": return -Number(o);
    case "saturating_add": return Number(o) + Number(args[0]);
    case "saturating_sub": return Number(o) - Number(args[0]);
    case "saturating_mul": return Number(o) * Number(args[0]);
    case "saturating_div": return Math.trunc(Number(o) / Number(args[0]));
    case "saturating_neg": return -Number(o);
    case "cmp": case "partial_cmp": return __cmpVal(o, args[0]);
    case "to_string": return __disp(o);
    case "as_str": return typeof o === "string" ? o : __disp(o);
    case "clone": case "to_owned": return Array.isArray(o) ? [...o] : (o && typeof o === "object" ? { ...o } : o);
    case "is_some": return vn === "Some";
    case "is_none": return vn === "None";
    case "is_ok": return vn === "Ok";
    case "is_err": return vn === "Err";
    case "unwrap": if (vn === "Some" || vn === "Ok") return o.a[0]; if (vn === "None") throw new Error("called Option::unwrap() on a None value"); if (vn === "Err") throw new Error("called Result::unwrap() on an Err value"); return o;
    case "expect": if (vn === "Some" || vn === "Ok") return o.a[0]; throw new Error(String(args[0] ?? "expect failed"));
    case "unwrap_or": if (vn === "Some" || vn === "Ok") return o.a[0]; if (vn === "None" || vn === "Err") return args[0] ?? null; return o;
    case "unwrap_or_else": if (vn === "Some" || vn === "Ok") return o.a[0]; return args[0](o.a ? o.a[0] : undefined);
    case "ok": if (vn === "Ok") return __variant("Some", o.a[0]); if (vn === "Err") return __variant("None"); return o;
    case "map_variant": if (vn === "Some" || vn === "Ok") return __variant(vn, args[0](o.a[0])); return o;
    case "and_then": if (vn === "Some" || vn === "Ok") return args[0](o.a[0]); return o;
    case "flatten": if ((vn === "Some" || vn === "Ok") && o.a[0] && typeof o.a[0] === "object" && "$v" in o.a[0]) return o.a[0]; return o;
    case "get_or_insert": return o;
    default: throw new Error("no method named " + m + " found for value " + __disp(o));
  }
}
`;

interface FnCtx {
  node: any;
  jsName: string;
  paramJs: string[];
  topName: string | null; // bare name for top-level fns (self-call detection by name)
  selfTail: boolean;
  fnLabel: string | null;
}
interface LoopCtx { label: string; resVar: string | null; kind: string }

const sanitize = (s: string) => s.replace(/[^A-Za-z0-9_$]/g, "_");
const ind = (lines: string[], n: number) => lines.map((l) => (l.length ? "  ".repeat(n) + l : l));

export function transpile(program: any, checker: any, opts?: { sourceName?: string; sourceMap?: boolean; library?: boolean }): string {
  return new Transpiler(program, checker, opts).emit();
}

const B64CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function vlqEncode(v: number): string {
  let x = v < 0 ? ((-v) << 1) | 1 : v << 1;
  let s = "";
  do {
    let digit = x & 31;
    x >>>= 5;
    if (x > 0) digit |= 32;
    s += B64CHARS[digit];
  } while (x > 0);
  return s;
}
export function buildSourceMap(js: string, sourceName: string): string {
  const lines = js.split("\n");
  const mappings: string[] = [];
  let pendingLine: number | null = null;
  let prevSrcLine = 0;
  for (const line of lines) {
    const m = line.match(/\/\/hattele:(\d+)/);
    if (m) {
      pendingLine = parseInt(m[1], 10) - 1;
      mappings.push("");
      continue;
    }
    if (pendingLine !== null && line.trim() !== "") {
      const delta = pendingLine - prevSrcLine;
      mappings.push(vlqEncode(0) + vlqEncode(0) + vlqEncode(delta) + vlqEncode(0));
      prevSrcLine = pendingLine;
      pendingLine = null;
    } else {
      mappings.push("");
    }
  }
  const map = { version: 3, sources: [sourceName], names: [], mappings: mappings.join(";") };
  return `//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(map), "utf8").toString("base64")}`;
}

class Transpiler {
  scopes: Map<string, string>[] = [];
  fnCtxs: FnCtx[] = [];
  loopStack: LoopCtx[] = [];
  uid = 0;
  tmp = 0;
  lbl = 0;
  fnByNode = new Map<any, string>();
  fnByQualified = new Map<string, string>();
  fnByBare = new Map<string, string>();
  bareCounts = new Map<string, number>();
  fnList: { node: any; jsName: string; qualified: string; owner: string }[] = [];
  mainJs: string | null = null;
  mainParams = 0;

  constructor(public program: any, public checker: any, public opts?: { sourceName?: string; sourceMap?: boolean; library?: boolean }) {
    this.collectFns(program.items ?? []);
  }

  collectFns(items: any[]) {
    const visit = (list: any[]) => {
      for (const item of list) {
        if (item.k === "fn" && item.body) {
          const ns = (item as any)._ns as string | undefined;
          this.regFn(item, ns ?? "", ns ? `${ns}::${item.name}` : item.name);
        }
        else if (item.k === "impl") {
          const owner = baseType(typeStr(item.forType));
          for (const sub of item.items) if (sub.k === "fn" && sub.body) this.regFn(sub, owner, `${owner}::${sub.name}`);
        } else if (item.k === "trait") {
          for (const sub of item.items) if (sub.k === "fn" && sub.body) this.regFn(sub, item.name, `${item.name}::${sub.name}`);
        } else if (item.k === "mod" && item.inline) visit(item.inline);
      }
    };
    visit(items);
  }

  regFn(node: any, owner: string, qualified: string) {
    const jsName = owner ? `h$${sanitize(owner)}$${sanitize(node.name)}` : `h$${sanitize(node.name)}`;
    this.fnByNode.set(node, jsName);
    this.fnByQualified.set(qualified, jsName);
    this.fnByBare.set(node.name, jsName);
    this.bareCounts.set(node.name, (this.bareCounts.get(node.name) ?? 0) + 1);
    this.fnList.push({ node, jsName, qualified, owner });
    if (!owner && node.name === "main") { this.mainJs = jsName; this.mainParams = (node.params ?? []).length; }
  }

  emit(): string {
    lowerMutRefs(this.program, this.checker);
    const parts: string[] = [PRELUDE.trimEnd()];
    for (const f of this.fnList) parts.push(this.genFn(f.node, f.jsName, f.owner));
    for (const f of this.fnList) {
      if (f.owner) parts.push(`__reg(${JSON.stringify(f.qualified)}, ${f.jsName});`);
    }
    if (this.opts?.library) {
      const reserved = new Set(["new", "class", "function", "return", "delete", "typeof", "instanceof", "void", "yield", "await", "enum", "export", "import", "default", "extends", "super"]);
      for (const f of this.fnList) {
        if (f.owner) continue;
        let alias = sanitize(f.node.name);
        if (reserved.has(alias) || !alias) alias = alias + "Hattele";
        parts.push(`export { ${f.jsName} as ${alias} };`);
      }
    } else if (this.mainJs) {
      const callArgs = this.mainParams > 0 ? "__argv" : "";
      parts.push(`try { ${this.mainJs}(${callArgs}); } catch (__e) { if (__e instanceof __Ret) {} else { __errWrite("error: " + (__e && __e.message ? __e.message : String(__e)) + "\\n"); __exit(1); } }`);
    }
    let out = parts.join("\n\n") + "\n";
    if (this.opts?.sourceMap !== false) {
      out += buildSourceMap(out, this.opts?.sourceName ?? "input.ht") + "\n";
    }
    return out;
  }

  temp(): string { return `__t${this.tmp++}`; }
  label(): string { return `__loop${this.lbl++}`; }
  pushScope() { this.scopes.push(new Map()); }
  popScope() { this.scopes.pop(); }
  declare(name: string): string {
    const js = `v$${sanitize(name)}$${this.uid++}`;
    this.scopes[this.scopes.length - 1].set(name, js);
    return js;
  }
  lookup(name: string): string | null {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const v = this.scopes[i].get(name);
      if (v) return v;
    }
    return null;
  }
  get fnCtx(): FnCtx | null { return this.fnCtxs[this.fnCtxs.length - 1] ?? null; }

  isSelfCallNode(e: any): boolean {
    const ctx = this.fnCtx;
    if (!ctx || !e) return false;
    if (e.k === "call") {
      if (e._sig?.node === ctx.node) return true;
      if (ctx.topName && e.f?.k === "name" && e.f.name === ctx.topName) return true;
      return false;
    }
    if (e.k === "method") return e._sig?.node === ctx.node;
    return false;
  }

  scanSelfTail(x: any, tail: boolean, fnNode: any, topName: string | null): boolean {
    if (!x || typeof x !== "object") return false;
    if (Array.isArray(x)) return x.some((y) => this.scanSelfTail(y, false, fnNode, topName));
    if (x.k === "closure") return false;
    const selfCall = (e: any) => {
      if (!e) return false;
      if (e.k === "call") {
        if (e._sig?.node === fnNode) return true;
        if (topName && e.f?.k === "name" && e.f.name === topName) return true;
      }
      if (e.k === "method" && e._sig?.node === fnNode) return true;
      return false;
    };
    if (tail && selfCall(x)) return true;
    if (x.k === "return") return x.value ? selfCall(x.value) : false;
    if (x.k === "block") {
      for (const st of x.stmts ?? []) if (this.scanSelfTail(st, false, fnNode, topName)) return true;
      return x.tail ? this.scanSelfTail(x.tail, true, fnNode, topName) : false;
    }
    if (x.k === "if") {
      return this.scanSelfTail(x.then, true, fnNode, topName) || (x.els ? this.scanSelfTail(x.els, true, fnNode, topName) : false);
    }
    if (x.k === "match") return (x.arms ?? []).some((a: any) => this.scanSelfTail(a.body, true, fnNode, topName));
    for (const k in x) {
      if (k === "_sig" || k === "sp") continue;
      const v = x[k];
      if (v && typeof v === "object" && this.scanSelfTail(v, false, fnNode, topName)) return true;
    }
    return false;
  }

  bodyNeedsAsync(body: any): boolean {
    const stack: any[] = [body];
    while (stack.length) {
      const x = stack.pop();
      if (!x || typeof x !== "object") continue;
      if (Array.isArray(x)) { for (const y of x) stack.push(y); continue; }
      if (x.k === "await") return true;
      if (x.k === "closure" || x.k === "asyncblock") continue;
      for (const k in x) {
        if (k === "sp" || k.startsWith("_")) continue;
        const v = x[k];
        if (v && typeof v === "object") stack.push(v);
      }
    }
    return false;
  }

  genFn(node: any, jsName: string, owner: string): string {
    const savedScopes = this.scopes;
    const savedLoops = this.loopStack;
    this.scopes = [new Map()];
    this.loopStack = [];
    const params = node.params ?? [];
    const paramJs: string[] = params.map((p: any, i: number) => this.declare(p.selfKind ? "self" : p.name === "_" ? `_${i}` : p.name));
    const topName = owner ? null : node.name;
    const selfTail = this.scanSelfTail(node.body, false, node, topName);
    const fnLabel = selfTail ? this.label() : null;
    this.fnCtxs.push({ node, jsName, paramJs, topName, selfTail, fnLabel });
    const bodyLines = this.genBlock(node.body, "return");
    this.fnCtxs.pop();
    this.scopes = savedScopes;
    this.loopStack = savedLoops;
    const lines: string[] = [];
    lines.push(`${node.async || this.bodyNeedsAsync(node.body) ? "async function" : "function"} ${jsName}(${paramJs.join(", ")}) {`);
    lines.push(`  try {`);
    if (selfTail) {
      lines.push(`    ${fnLabel}: while (true) {`);
      lines.push(...ind(ind(bodyLines, 1), 1).map((l) => "  " + l));
      lines.push(`      break ${fnLabel};`);
      lines.push(`    }`);
    } else {
      lines.push(...bodyLines.map((l) => "  " + l));
    }
    lines.push(`    return null;`);
    lines.push(`  } catch (__e) { if (__e instanceof __Ret) return __e.v; throw __e; }`);
    lines.push(`}`);
    return lines.join("\n");
  }

  genBlock(block: any, mode: "return" | "discard"): string[] {
    this.pushScope();
    const lines: string[] = [];
    for (const st of block.stmts ?? []) {
      if (st?.sp?.line) lines.push(`//hattele:${st.sp.line}`);
      lines.push(...this.genStmt(st));
    }
    if (block.tail) {
      if (mode === "return") lines.push(...this.genReturnFromExpr(block.tail));
      else if (block.tail.k === "match") lines.push(...this.genMatchLines(block.tail, "discard"));
      else if (block.tail.k === "if") lines.push(...this.genIfLines(block.tail, "discard"));
      else if (block.tail.k === "block") lines.push(...this.genBlock(block.tail, "discard"));
      else lines.push(`${this.genExpr(block.tail)};`);
    }
    this.popScope();
    return lines;
  }

  genReturnFromExpr(e: any): string[] {
    if (e.k === "if") return this.genIfLines(e, "return");
    if (e.k === "match") return this.genMatchLines(e, "return");
    if (e.k === "block") return this.genBlock(e, "return");
    const ctx = this.fnCtx;
    if (ctx && ctx.selfTail && ctx.fnLabel && this.isSelfCallNode(e)) {
      const argExprs = this.callArgExprs(e);
      const lines: string[] = [];
      const temps: string[] = [];
      argExprs.forEach((a, i) => {
        const t = this.temp();
        temps.push(t);
        lines.push(`const ${t} = ${a};`);
        void i;
      });
      argExprs.forEach((_, i) => lines.push(`${ctx.paramJs[i]} = ${temps[i]};`));
      lines.push(`continue ${ctx.fnLabel};`);
      return lines;
    }
    return [`return ${this.genExpr(e)};`];
  }

  callArgExprs(e: any): string[] {
    if (e.k === "method") return [this.genExpr(e.obj), ...(e.args ?? []).map((a: any) => this.genExpr(a))];
    return (e.args ?? []).map((a: any) => this.genExpr(a));
  }

  genStmt(st: any): string[] {
    if (!st) return [];
    switch (st.k) {
      case "let": {
        const t = this.temp();
        const lines = [`const ${t} = ${st.init ? this.genExpr(st.init) : "null"};`];
        lines.push(...this.bindPattern(st.pat, t));
        return lines;
      }
      case "exprstmt": {
        const e = st.expr;
        if (e.k === "while" || e.k === "loop" || e.k === "for") return this.genLoopStmt(e, null);
        if (e.k === "if") return this.genIfLines(e, "discard");
        if (e.k === "match") return this.genMatchLines(e, "discard");
        if (e.k === "block") return ["{", ...ind(this.genBlock(e, "discard"), 1), "}"];
        return [`${this.genExpr(e)};`];
      }
      case "return": return st.value ? this.genReturnFromExpr(st.value) : [`return null;`];
      case "break": {
        const ctx = this.loopStack[this.loopStack.length - 1];
        if (!ctx) return [`throw new Error("break outside loop");`];
        const lines: string[] = [];
        if (st.value) {
          const ve = this.genExpr(st.value);
          if (ctx.resVar) lines.push(`${ctx.resVar} = ${ve};`);
          else lines.push(`${ve};`);
        }
        lines.push(`break ${ctx.label};`);
        return lines;
      }
      case "continue": {
        const ctx = this.loopStack[this.loopStack.length - 1];
        if (!ctx) return [`throw new Error("continue outside loop");`];
        return [`continue ${ctx.label};`];
      }
      case "while": case "loop": case "for": return this.genLoopStmt(st, null);
      default: return [`${this.genExpr(st)};`];
    }
  }

  genLoopStmt(e: any, resVar: string | null): string[] {
    const label = this.label();
    if (e.k === "while") {
      this.loopStack.push({ label, resVar: null, kind: "while" });
      const body = this.genBlock(e.body, "discard");
      this.loopStack.pop();
      return [`${label}: while (${this.genExpr(e.cond)}) {`, ...ind(body, 1), `}`];
    }
    if (e.k === "loop") {
      this.loopStack.push({ label, resVar, kind: "loop" });
      const body = this.genBlock(e.body, "discard");
      this.loopStack.pop();
      return [`${label}: while (true) {`, ...ind(body, 1), `}`];
    }
    // for
    const lines: string[] = [];
    this.loopStack.push({ label, resVar: null, kind: "for" });
    this.pushScope();
    if (e.iter.k === "range") {
      const loT = this.temp(), hiT = this.temp(), iT = this.temp();
      lines.push(`const ${loT} = ${e.iter.lo ? this.genExpr(e.iter.lo) : "0"};`);
      lines.push(`const ${hiT} = ${e.iter.hi ? this.genExpr(e.iter.hi) : "0"};`);
      lines.push(`${label}: for (let ${iT} = ${loT}; ${iT} ${e.iter.incl ? "<=" : "<"} ${hiT}; ${iT}++) {`);
      lines.push(...ind(this.bindPattern(e.pat, iT), 1));
      lines.push(...ind(this.genBlock(e.body, "discard"), 1));
      lines.push(`}`);
    } else {
      const arrT = this.temp(), iT = this.temp(), eT = this.temp();
      lines.push(`const ${arrT} = ${this.genExpr(e.iter)};`);
      lines.push(`${label}: for (let ${iT} = 0; ${iT} < __len(${arrT}); ${iT}++) {`);
      lines.push(`  const ${eT} = __idx(${arrT}, ${iT});`);
      lines.push(...ind(this.bindPattern(e.pat, eT), 1));
      lines.push(...ind(this.genBlock(e.body, "discard"), 1));
      lines.push(`}`);
    }
    this.popScope();
    this.loopStack.pop();
    return lines;
  }

  isUnitVariantPat(pat: any): boolean {
    const found = this.checker.findVariant ? this.checker.findVariant(pat.name) : null;
    if (found && (found.def.fields?.length ?? 0) === 0 && /^[A-Z]/.test(pat.name)) return true;
    for (const [, vars] of this.checker.enums) {
      const def = vars.get(pat.name);
      if (def && def.fields === null && !def.structFields) return true;
    }
    return false;
  }

  bindPattern(pat: any, subj: string): string[] {
    if (!pat) return [];
    switch (pat.k) {
      case "pname": {
        const js = this.declare(pat.name);
        return [`let ${js} = ${subj};`];
      }
      case "pname_or_variant": {
        if (this.isUnitVariantPat(pat)) return [];
        const js = this.declare(pat.name);
        return [`let ${js} = ${subj};`];
      }
      case "ptuple": {
        const lines: string[] = [];
        pat.elems.forEach((el: any, i: number) => {
          const t = this.temp();
          lines.push(`const ${t} = __elem(${subj}, ${i});`);
          lines.push(...this.bindPattern(el, t));
        });
        return lines;
      }
      case "pstruct": {
        const lines: string[] = [];
        for (const f of pat.fields) {
          const t = this.temp();
          lines.push(`const ${t} = (${subj})[${JSON.stringify(f.name)}];`);
          lines.push(...this.bindPattern(f.pat, t));
        }
        return lines;
      }
      case "pvariant": {
        const lines: string[] = [];
        (pat.args ?? []).forEach((a: any, i: number) => {
          const t = this.temp();
          lines.push(`const ${t} = __elem(${subj}, ${i});`);
          lines.push(...this.bindPattern(a, t));
        });
        return lines;
      }
      case "pref": return this.bindPattern(pat.inner, subj);
      default: return [];
    }
  }

  genLit(v: any, kind: string): string {
    if (kind === "str" || kind === "char") return JSON.stringify(String(v));
    if (kind === "bool") return v ? "true" : "false";
    if (kind === "unit") return "null";
    if (kind === "float") {
      if (Number.isNaN(v)) return "NaN";
      if (v === Infinity) return "Infinity";
      if (v === -Infinity) return "-Infinity";
      return String(v);
    }
    return String(v);
  }

  genPatTest(pat: any, subj: string): string {
    switch (pat.k) {
      case "plit": return `__eq(${subj}, ${this.genLit(pat.v, pat.litKind)})`;
      case "prange": return `(${subj} >= ${this.genLit(pat.lo, pat.litKind)} && ${subj} ${pat.incl ? "<=" : "<"} ${this.genLit(pat.hi, pat.litKind)})`;
      case "pvariant": {
        const vname = pat.path[pat.path.length - 1];
        const parts = [`(${subj} && ${subj}.$v === ${JSON.stringify(vname)})`];
        (pat.args ?? []).forEach((a: any, i: number) => {
          const t = this.genPatTest(a, `${subj}.a[${i}]`);
          if (t !== "true") parts.push(t);
        });
        return parts.join(" && ");
      }
      case "pstruct": {
        const vname = pat.path[pat.path.length - 1];
        const isVar = [...this.checker.enums.values()].some((vars: any) => vars.has(vname));
        const parts: string[] = [];
        if (isVar) parts.push(`(${subj} && ${subj}.$v === ${JSON.stringify(vname)})`);
        for (const f of pat.fields) {
          const t = this.genPatTest(f.pat, `(${subj})[${JSON.stringify(f.name)}]`);
          if (t !== "true") parts.push(t);
        }
        return parts.length ? parts.join(" && ") : "true";
      }
      case "pname_or_variant": {
        if (this.isUnitVariantPat(pat)) return `(${subj} && ${subj}.$v === ${JSON.stringify(pat.name)})`;
        return "true";
      }
      case "ptuple": {
        const parts: string[] = [];
        pat.elems.forEach((el: any, i: number) => {
          const t = this.genPatTest(el, `__elem(${subj}, ${i})`);
          if (t !== "true") parts.push(t);
        });
        return parts.length ? parts.join(" && ") : "true";
      }
      case "pref": return this.genPatTest(pat.inner, subj);
      default: return "true";
    }
  }

  constValueExpr(node: any): string {
    if (node?.k === "lit") return this.genLit(node.v, node.litKind);
    const cv = this.checker.constEval ? this.checker.constEval(node) : null;
    if (cv !== null) return String(cv);
    return this.genExpr(node);
  }

  isSimple(e: any): boolean {
    if (!e) return false;
    switch (e.k) {
      case "lit": case "name": return true;
      case "field": return this.isSimple(e.obj);
      case "index": return this.isSimple(e.obj) && this.isSimple(e.idx);
      case "unary": case "ref": case "cast": case "try": return !e._checked && this.isSimple(e.expr);
      default: return false;
    }
  }

  /** `l op r`, wrapped to the declared width for i8..u32 (the native backend has release semantics). */
  fitInt(ty: unknown, op: string, l: string, r: string): string {
    const narrow = narrowInt(ty);
    if (!narrow || !["+", "-", "*", "<<", ">>"].includes(op)) return `(${l} ${op} ${r})`;
    // Math.imul keeps the low 32 bits exact where a double product would round;
    // __shl already wrapped the value into the exact range, so its low bits are exact too.
    const v = op === "*" ? `Math.imul(${l}, ${r})` : op === "<<" ? `__shl(${l}, ${r})` : op === ">>" ? `__shr(${l}, ${r})` : `(${l} ${op} ${r})`;
    switch (narrow) {
      case "i32": return `(${v} | 0)`;
      case "u32": return `(${v} >>> 0)`;
      case "i16": return `(${v} << 16 >> 16)`;
      case "u16": return `(${v} & 65535)`;
      case "i8": return `(${v} << 24 >> 24)`;
      default: return `(${v} & 255)`;
    }
  }

  genExpr(e: any): string {
    if (!e) return "null";
    switch (e.k) {
      case "lit": return this.genLit(e.v, e.litKind);
      case "name": return this.genName(e);
      case "path": return this.genPath(e);
      case "unary": {
        if (e.op === "*") return this.genExpr(e.expr);
        if (e.op === "~") return `__bxor(${this.genExpr(e.expr)}, -1)`;
        if (e.op === "-" && e.expr?.k !== "lit" && narrowInt(e._ty)) return this.fitInt(e._ty, "-", "0", this.genExpr(e.expr));
        return `(${e.op}${this.genExpr(e.expr)})`;
      }
      case "ref": return this.genExpr(e.expr);
      case "cast": {
        if (e._checked) { const t = fitTarget(typeStr(e.ty)), r = INT_RANGES[t]; return `__fit(${this.genExpr(e.expr)}, ${r.lo}, ${r.hi}, ${JSON.stringify(t)})`; }
        // Bit operators are exact on the whole ±2^53 range and stay in the JIT's integer path.
        const to = family(e.expr?._ty ?? "unknown") === "int" ? narrowInt(typeStr(e.ty)) : null;
        const suffix = ({ i32: " | 0", u32: " >>> 0", i16: " << 16 >> 16", u16: " & 65535", i8: " << 24 >> 24", u8: " & 255" } as Record<string, string>)[to ?? ""];
        if (suffix) return `(${this.genExpr(e.expr)}${suffix})`;
        return `__cast(${this.genExpr(e.expr)}, ${JSON.stringify(typeStr(e.ty))})`;
      }
      case "binary": {
        const l = this.genExpr(e.l), r = this.genExpr(e.r);
        const fl = family(e.l?._ty ?? "unknown"), fr = family(e.r?._ty ?? "unknown");
        const prim = (f: string) => f === "int" || f === "float" || f === "bool" || f === "str" || f === "char";
        const bothInt = fl === "int" && fr === "int";
        const anyFloat = fl === "float" || fr === "float";
        const simple = this.isSimple(e.l) && this.isSimple(e.r);
        switch (e.op) {
          case "&&": return `(!!(${l}) && !!(${r}))`;
          case "||": return `(!!(${l}) || !!(${r}))`;
          case "==": return prim(fl) && prim(fr) ? `(${l} === ${r})` : `__eq(${l}, ${r})`;
          case "!=": return prim(fl) && prim(fr) ? `(${l} !== ${r})` : `!__eq(${l}, ${r})`;
          case "/":
            if (anyFloat && prim(fl) && prim(fr)) return `(${l} / ${r})`;
            if (bothInt && simple) return `(${r} === 0 ? __div(${l}, ${r}) : Math.trunc(${l} / ${r}))`;
            return `__div(${l}, ${r})`;
          case "%":
            if (anyFloat && prim(fl) && prim(fr)) return `(${l} % ${r})`;
            if (bothInt && simple) return `(${r} === 0 ? __mod(${l}, ${r}) : ${l} % ${r})`;
            return `__mod(${l}, ${r})`;
          case "&": return `__band(${l}, ${r})`;
          case "|": return `__bor(${l}, ${r})`;
          case "^": return `__bxor(${l}, ${r})`;
          case "<<": return narrowInt(e._ty) ? this.fitInt(e._ty, "<<", l, r) : `__shl(${l}, ${r})`;
          case ">>": return narrowInt(e._ty) ? this.fitInt(e._ty, ">>", l, r) : `__shr(${l}, ${r})`;
          default: return bothInt ? this.fitInt(e._ty, e.op, l, r) : `(${l} ${e.op} ${r})`;
        }
      }
      case "assign": return this.genAssign(e);
      case "call": return this.genCall(e);
      case "method": return this.genMethod(e);
      case "field": {
        const o = this.genExpr(e.obj);
        if (/^\d+$/.test(e.name)) return `__elem(${o}, ${parseInt(e.name, 10)})`;
        return `(${o})[${JSON.stringify(e.name)}]`;
      }
      case "index": {
        const ot: string = e.obj?._ty ?? "unknown";
        const o = this.genExpr(e.obj), ix = this.genExpr(e.idx);
        if ((baseType(ot) === "Vec" || ot.startsWith("[")) && this.isSimple(e.obj) && this.isSimple(e.idx)) {
          return `(${ix} >= 0 && ${ix} < ${o}.length ? ${o}[${ix}] : __idx(${o}, ${ix}))`;
        }
        return `__idx(${o}, ${ix})`;
      }
      case "tuple": return `[${e.elems.map((x: any) => this.genExpr(x)).join(", ")}]`;
      case "array": return `[${e.elems.map((x: any) => this.genExpr(x)).join(", ")}]`;
      case "arrayrepeat": return `__repeat(${this.genExpr(e.elem)}, ${this.genExpr(e.count)})`;
      case "range": return `__range(${e.lo ? this.genExpr(e.lo) : "0"}, ${e.hi ? this.genExpr(e.hi) : "-1"}, ${e.incl ? 1 : 0})`;
      case "structlit": return this.genStructLit(e);
      case "block": {
        const savedLoops = this.loopStack;
        void savedLoops;
        const lines = this.genBlock(e, "return");
        return `(() => {\n${ind(lines, 1).join("\n")}\n})()`;
      }
      case "if": return this.genIfExpr(e);
      case "match": return this.genMatchExpr(e);
      case "while": case "loop": case "for": {
        const lines: string[] = [];
        let resVar: string | null = null;
        if (e.k === "loop") { resVar = this.temp(); lines.push(`let ${resVar} = null;`); }
        lines.push(...this.genLoopStmt(e, resVar));
        lines.push(`return ${resVar ?? "null"};`);
        return `(() => {\n${ind(lines, 1).join("\n")}\n})()`;
      }
      case "closure": {
        const savedCtx = this.fnCtxs;
        this.fnCtxs = [];
        const savedLoops = this.loopStack;
        this.loopStack = [];
        this.pushScope();
        const paramJs = (e.params ?? []).map((p: any, i: number) => this.declare(p.name === "_" ? `_${i}` : p.name));
        let bodyStr: string;
        if (e.body.k === "block") {
          const lines = this.genBlock(e.body, "return");
          lines.push(`return null;`);
          bodyStr = `{\n${ind(lines, 1).join("\n")}\n}`;
        } else {
          bodyStr = `(${this.genExpr(e.body)})`;
        }
        this.popScope();
        this.fnCtxs = savedCtx;
        this.loopStack = savedLoops;
        const closureAsync = this.bodyNeedsAsync(e.body);
        return `((${closureAsync ? "async " : ""}${paramJs.join(", ")}) => ${bodyStr})`;
      }
      case "macro": return this.genMacro(e);
      case "prove": return "null";
      case "try": return `__try(${this.genExpr(e.expr)})`;
      case "await": return `(await ${this.genExpr(e.expr)})`;
      case "asyncblock": {
        const lines = this.genBlock(e.body, "return");
        return `((async () => {\n${ind(lines, 1).join("\n")}\n})())`;
      }
      case "return": return `__ret(${e.value ? this.genExpr(e.value) : "null"})`;
      case "break": return `__ret(null)`;
      case "continue": return `null`;
      default: return "null";
    }
  }

  genIfLines(e: any, mode: "return" | "discard"): string[] {
    const lines: string[] = [`if (${this.genExpr(e.cond)}) {`];
    lines.push(...ind(this.genBlock(e.then, mode), 1));
    if (!e.els) {
      if (mode === "return") lines.push(`  return null;`);
    } else if (e.els.k === "if") {
      lines.push(`} else {`);
      lines.push(...ind(this.genIfLines(e.els, mode), 1));
    } else {
      lines.push(`} else {`);
      lines.push(...ind(this.genBlock(e.els, mode), 1));
    }
    lines.push(`}`);
    return lines;
  }

  genMatchLines(e: any, mode: "return" | "discard"): string[] {
    const scrut = this.temp();
    const matched = mode === "discard" ? this.temp() : null;
    const lines: string[] = [`const ${scrut} = ${this.genExpr(e.scrut)};`];
    if (matched) lines.push(`let ${matched} = false;`);
    for (const arm of e.arms) {
      for (const pat of arm.pats) {
        this.pushScope();
        const cond = this.genPatTest(pat, scrut);
        const bindLines = this.bindPattern(pat, scrut);
        const guardStr = arm.guard ? this.genExpr(arm.guard) : null;
        const bodyLines: string[] = [];
        if (mode === "return") {
          if (arm.body.k === "block") bodyLines.push(...this.genBlock(arm.body, "return"));
          else bodyLines.push(...this.genReturnFromExpr(arm.body));
        } else {
          if (arm.body.k === "block") bodyLines.push(...this.genBlock(arm.body, "discard"));
          else bodyLines.push(`${this.genExpr(arm.body)};`);
        }
        this.popScope();
        lines.push(matched ? `if (!${matched} && ${cond}) {` : `if (${cond}) {`);
        lines.push(...ind(bindLines, 1));
        if (guardStr) {
          lines.push(`  if (${guardStr}) {`);
          lines.push(...ind(bodyLines, 2));
          if (matched) lines.push(`    ${matched} = true;`);
          lines.push(`  }`);
        } else {
          lines.push(...ind(bodyLines, 1));
          if (matched) lines.push(`  ${matched} = true;`);
        }
        lines.push(`}`);
      }
    }
    if (matched) lines.push(`if (!${matched}) throw new Error("non-exhaustive match");`);
    else lines.push(`throw new Error("non-exhaustive match");`);
    return lines;
  }

  genIfExpr(e: any): string {
    const thenSimple = !e.then.stmts?.length;
    const elsSimple = !e.els || e.els.k === "if" || (e.els.k === "block" && !e.els.stmts?.length);
    const cond = this.genExpr(e.cond);
    if (thenSimple && elsSimple) {
      const t = e.then.tail ? this.genExpr(e.then.tail) : "null";
      const f = !e.els ? "null" : e.els.k === "if" ? this.genIfExpr(e.els) : e.els.tail ? this.genExpr(e.els.tail) : "null";
      return `(${cond} ? ${t} : ${f})`;
    }
    void cond;
    const lines = this.genIfLines(e, "return");
    return `(() => {\n${ind(lines, 1).join("\n")}\n})()`;
  }

  genMatchExpr(e: any): string {
    const lines = this.genMatchLines(e, "return");
    return `(() => {\n${ind(lines, 1).join("\n")}\n})()`;
  }

  genName(e: any): string {
    const local = this.lookup(e.name);
    if (local) return local;
    if (this.checker.consts.has(e.name)) return this.constValueExpr(this.checker.consts.get(e.name).value);
    const found = this.checker.findVariant ? this.checker.findVariant(e.name) : null;
    if (found && (found.def.fields?.length ?? 0) === 0 && /^[A-Z]/.test(e.name)) return `__variant(${JSON.stringify(e.name)})`;
    for (const [, vars] of this.checker.enums) {
      const def = vars.get(e.name);
      if (def && def.fields === null && !def.structFields) return `__variant(${JSON.stringify(e.name)})`;
    }
    const sdef = this.checker.structs.get(e.name);
    if (sdef && !sdef.tupleFields && sdef.fields.size === 0) return `{$t: ${JSON.stringify(e.name)}}`;
    const byBare = this.fnByBare.get(e.name);
    if (byBare && (this.bareCounts.get(e.name) ?? 0) === 1) return byBare;
    const builtins: Record<string, string> = { len: "__len", str: "__disp", int: "__toInt", float: "__toFloat" };
    if (builtins[e.name]) return builtins[e.name];
    return "null";
  }

  genPath(e: any): string {
    const joined = e.parts.join("::");
    if (this.checker.consts.has(joined)) return this.constValueExpr(this.checker.consts.get(joined).value);
    const last = e.parts[e.parts.length - 1];
    const found = this.checker.findVariant ? this.checker.findVariant(last) : null;
    if (found && (found.def.fields?.length ?? 0) === 0) return `__variant(${JSON.stringify(last)})`;
    for (const [, vars] of this.checker.enums) {
      const def = vars.get(last);
      if (def && def.fields === null && !def.structFields) return `__variant(${JSON.stringify(last)})`;
    }
    const q = this.fnByQualified.get(joined);
    if (q) return q;
    const bare = this.fnByBare.get(last);
    if (bare && (this.bareCounts.get(last) ?? 0) === 1) return bare;
    return "null";
  }

  genAssign(e: any): string {
    const t = e.target;
    const plain = e.op === "=";
    const arith = (cur: string, val: string): string => {
      switch (e.op) {
        case "=": return val;
        case "+=": case "-=": case "*=":
          return family(e.value?._ty ?? "unknown") === "int" ? this.fitInt(t._ty, e.op[0], cur, val) : `(${cur} ${e.op[0]} ${val})`;
        case "/=": return `__div(${cur}, ${val})`;
        case "%=": return `__mod(${cur}, ${val})`;
        case "<<=": return narrowInt(t._ty) ? this.fitInt(t._ty, "<<", cur, val) : `__shl(${cur}, ${val})`;
        case ">>=": return narrowInt(t._ty) ? this.fitInt(t._ty, ">>", cur, val) : `__shr(${cur}, ${val})`;
        default: return val;
      }
    };
    if (t.k === "name" || (t.k === "unary" && t.op === "*")) {
      const name = t.k === "name" ? t.name : t.expr?.name;
      const js = name ? this.lookup(name) : null;
      const val = this.genExpr(e.value);
      if (!js) return `(${val})`;
      if (plain) return `(${js} = ${val})`;
      return `(${js} = ${arith(js, val)})`;
    }
    if (t.k === "field") {
      const o = this.genExpr(t.obj);
      const val = this.genExpr(e.value);
      if (/^\d+$/.test(t.name)) {
        const idx = parseInt(t.name, 10);
        if (plain) return `__setElem(${o}, ${idx}, ${val})`;
        return `((__o, __v) => { __setElem(__o, ${idx}, ${arith(`__elem(__o, ${idx})`, "__v")}); return null; })(${o}, ${val})`;
      }
      if (plain) return `__setF(${o}, ${JSON.stringify(t.name)}, ${val})`;
      return `((__o) => { __o[${JSON.stringify(t.name)}] = ${arith(`__o[${JSON.stringify(t.name)}]`, val)}; return null; })(${o})`;
    }
    if (t.k === "index") {
      const o = this.genExpr(t.obj), idx = this.genExpr(t.idx), val = this.genExpr(e.value);
      if (plain) return `__setIdx(${o}, ${idx}, ${val})`;
      return `((__o, __i, __v) => { __setIdx(__o, __i, ${arith("__idx(__o, __i)", "__v")}); return null; })(${o}, ${idx}, ${val})`;
    }
    // destructuring assignment fallback: evaluate value, discard
    return `(${this.genExpr(e.value)})`;
  }

  genStructLit(e: any): string {
    const name = e.path[e.path.length - 1];
    const prefix = e.path.length > 1 ? e.path[e.path.length - 2] : null;
    const byName = new Map(e.fields.map((f: any) => [f.name, f.value]));
    if (prefix && this.checker.enums.has(prefix) && this.checker.enums.get(prefix).has(name)) {
      const def = this.checker.enums.get(prefix).get(name);
      const fieldNames: string[] = def.structFields ? [...def.structFields.keys()] : [];
      const parts = fieldNames.map((fn_) => `${JSON.stringify(fn_)}: ${byName.has(fn_) ? this.genExpr(byName.get(fn_)) : "null"}`);
      return `{$v: ${JSON.stringify(name)}, a: [], ${parts.join(", ")}}`;
    }
    const sdef = this.checker.structs.get(name);
    if (!sdef) return `[${e.fields.map((f: any) => this.genExpr(f.value)).join(", ")}]`;
    const fieldOrder: string[] = sdef.tupleFields ? sdef.tupleFields.map((_: any, i: number) => String(i)) : [...sdef.fields.keys()];
    const parts = fieldOrder.map((fn_) => `${JSON.stringify(fn_)}: ${byName.has(fn_) ? this.genExpr(byName.get(fn_)) : "null"}`);
    return `{$t: ${JSON.stringify(name)}${parts.length ? ", " : ""}${parts.join(", ")}}`;
  }

  genCall(e: any): string {
    const f = e.f;
    const argStrs = () => (e.args ?? []).map((a: any) => this.genExpr(a));
    if (f.k === "name" || f.k === "path") {
      const parts = f.k === "path" ? f.parts : [f.name];
      const last = parts[parts.length - 1];
      const prefix = parts.length > 1 ? parts[parts.length - 2] : null;
      // local closure variable shadows everything
      if (f.k === "name") {
        const local = this.lookup(f.name);
        if (local) return `(${local})(${argStrs().join(", ")})`;
      }
      // Map::new / Vec::new / String::new
      if (last === "new" && prefix === "HashSet") return `new Set()`;
      if (last === "new" && prefix === "Map") return `new Map()`;
      if (last === "new" && prefix === "Vec") return `[]`;
      if (last === "new" && prefix === "String") return `""`;
      if (last === "with_capacity" && prefix === "Vec") return `__vecWithCapacity(${argStrs()[0] ?? "0"})`;
      if (last === "with_capacity" && prefix === "Map") return `__mapWithCapacity(${argStrs()[0] ?? "0"})`;
      if (last === "with_capacity" && prefix === "String") return `""`;
      // variant constructors
      if (["Some", "Ok", "Err", "None"].includes(last)) return `__variant(${JSON.stringify(last)}${e.args.length ? ", " + argStrs().join(", ") : ""})`;
      if (prefix && this.checker.enums.has(prefix) && this.checker.enums.get(prefix).has(last)) {
        return `__variant(${JSON.stringify(last)}${e.args.length ? ", " + argStrs().join(", ") : ""})`;
      }
      // tuple struct construction
      const sdef = this.checker.structs.get(last);
      if (sdef?.tupleFields) {
        const parts2 = argStrs().map((a: string, i: number) => `${JSON.stringify(String(i))}: ${a}`);
        return `{$t: ${JSON.stringify(last)}, ${parts2.join(", ")}}`;
      }
      // builtins (mirror checker precedence)
      if (f.k === "name") {
        const b = this.genBuiltinCall(f.name, e);
        if (b !== null) return b;
      }
      // direct known function
      if (e._sig?.node && this.fnByNode.has(e._sig.node)) {
        return `${this.fnByNode.get(e._sig.node)}(${argStrs().join(", ")})`;
      }
      const q = this.fnByQualified.get(parts.join("::"));
      if (q) return `${q}(${argStrs().join(", ")})`;
      // indirect value call fallback
      return `(${this.genExpr(f)})(${argStrs().join(", ")})`;
    }
    return `(${this.genExpr(f)})(${argStrs().join(", ")})`;
  }

  genBuiltinCall(name: string, e: any): string | null {
    const args = (e.args ?? []).map((a: any) => this.genExpr(a));
    switch (name) {
      case "len": return `__len(${args[0] ?? "null"})`;
      case "str": return `__disp(${args[0] ?? "null"})`;
      case "int": return `__toInt(${args[0] ?? "null"})`;
      case "float": return `__toFloat(${args[0] ?? "null"})`;
      case "abs": return `Math.abs(${args[0] ?? "null"})`;
      case "sqrt": return `Math.sqrt(${args[0] ?? "0"})`;
      case "min": return `Math.min(${args.join(", ")})`;
      case "max": return `Math.max(${args.join(", ")})`;
      case "pow": return `Math.pow(${args[0] ?? "0"}, ${args[1] ?? "0"})`;
      case "input": case "read_line": return `__input()`;
      case "args": return `__argv`;
      case "exit": return `__exit(${args[0] ?? "0"})`;
      case "panic": return `__panic(${args[0] ?? '"explicit panic"'})`;
      case "env": return `__env(${args[0] ?? '""'})`;
      case "env_or": return `__envOr(${args[0] ?? '""'}, ${args[1] ?? '""'})`;
      case "time_ms": return `Date.now()`;
      case "sleep_ms": return `__sleepMs(${args[0] ?? "0"})`;
      case "random_i64": return `__rand(${args[0] ?? "0"})`;
      case "read_file": return `__readFile(${args[0] ?? '""'})`;
      case "write_file": return `__writeFile(${args[0] ?? '""'}, ${args[1] ?? '""'})`;
      case "json_parse": return `__jsonParse(${args[0] ?? '""'})`;
      case "json_stringify": return `__jsonStringify(${args[0] ?? "null"})`;
      case "serve": return `__serve(${args[0] ?? "3000"}, ${args[1] ?? "null"})`;
      case "db_open": return `__dbOpen(${args[0] ?? '"app.db"'})`;
      case "db_exec": return `__dbExec(${args[0] ?? "null"}, ${args[1] ?? '""'})`;
      case "db_run": return `__dbRun(${args[0] ?? "null"}, ${args[1] ?? '""'}, ${args[2] ?? "[]"})`;
      case "db_query": return `__dbQuery(${args[0] ?? "null"}, ${args[1] ?? '""'})`;
      case "db_query_p": return `__dbQueryP(${args[0] ?? "null"}, ${args[1] ?? '""'}, ${args[2] ?? "[]"})`;
      case "db_close": return `__dbClose(${args[0] ?? "null"})`;
      case "respond": return `__respond(${args[0] ?? "200"}, ${args[1] ?? '""'})`;
      case "html_response": return `__htmlResponse(${args[0] ?? '""'})`;
      case "json_response": return `__jsonResponse(${args[0] ?? "null"})`;
      case "file_response": return `__fileResponse(${args[0] ?? '""'})`;
      case "with_header": return `__withHeader(${args[0] ?? "null"}, ${args[1] ?? '""'}, ${args[2] ?? '""'})`;
      case "with_cors": return `__withCors(${args[0] ?? "null"})`;
      case "static_response": return `__staticResponse(${args[0] ?? '""'}, ${args[1] ?? '""'})`;
      case "path_exists": return `__pathExists(${args[0] ?? '""'})`;
      case "is_dir": return `__isDir(${args[0] ?? '""'})`;
      case "list_dir": return `__listDir(${args[0] ?? '""'})`;
      case "mkdir": return `__mkdir(${args[0] ?? '""'})`;
      case "remove_file": return `__removeFile(${args[0] ?? '""'})`;
      case "path_join": return `__pathJoin(${args[0] ?? '""'}, ${args[1] ?? '""'})`;
      case "path_name": return `__pathName(${args[0] ?? '""'})`;
      case "path_ext": return `__pathExt(${args[0] ?? '""'})`;
      case "set_env": return `__setEnv(${args[0] ?? '""'}, ${args[1] ?? '""'})`;
      case "now_iso": return `__nowIso()`;
      case "sha256_hex": return `__sha256Hex(${args[0] ?? '""'})`;
      case "base64_encode": return `__b64Encode(${args[0] ?? '""'})`;
      case "base64_decode": return `__b64Dec(${args[0] ?? '""'})`;
      case "gzip_b64": return `__gzipB64(${args[0] ?? '""'})`;
      case "gunzip_b64": return `__gunzipB64(${args[0] ?? '""'})`;
      case "regex_test": return `(new RegExp(${args[0] ?? '""'})).test(${args[1] ?? '""'})`;
      case "regex_find": return `(((${args[1] ?? '""'}).match(new RegExp(${args[0] ?? '""'})) || [""])[0])`;
      case "regex_replace": return `(String(${args[1] ?? '""'}).replace(new RegExp(${args[0] ?? '""'}, "g"), String(${args[2] ?? '""'})))`;
      case "py_call": case "py_run": case "npm_call": {
        const { lang, fields } = FOREIGN[name];
        const c = foreignCommands(lang);
        return `__foreign(${JSON.stringify(name)}, ${JSON.stringify(c.cmds)}, ${JSON.stringify(c.args)}, ${JSON.stringify(c.env)}, { ${fields.map((f, i) => `${f}: ${args[i] ?? "null"}`).join(", ")} })`;
      }
      case "run_command": return `__runCommand(${args[0] ?? '""'})`;
      case "http_get": return `__httpGet(${args[0] ?? '""'})`;
      case "http_post": return `__httpPost(${args[0] ?? '""'}, ${args[1] ?? '""'}, ${args[2] ?? '"text/plain"'})`;
      case "sleep_async": return `__sleepAsync(${args[0] ?? "0"})`;
      case "http_get_async": return `__httpGetAsync(${args[0] ?? '""'})`;
      case "http_post_async": return `__httpPostAsync(${args[0] ?? '""'}, ${args[1] ?? '""'}, ${args[2] ?? '"text/plain"'})`;
      case "serve_ws": return `__serveWs(${args[0] ?? "3000"}, ${args[1] ?? "null"})`;
      case "secure_compare": return `__secureCompare(${args[0] ?? '""'}, ${args[1] ?? '""'})`;
      case "crypto_random_hex": return `__cryptoRandomHex(${args[0] ?? "0"})`;
      case "keygen_hex": return `__keygenHex()`;
      case "hmac_sha256_hex": return `__hmacSha256Hex(${args[0] ?? '""'}, ${args[1] ?? '""'})`;
      case "pbkdf2_hex": return `__pbkdf2Hex(${args[0] ?? '""'}, ${args[1] ?? '""'}, ${args[2] ?? "1"})`;
      case "password_hash": return `__passwordHash(${args[0] ?? '""'})`;
      case "password_verify": return `__passwordVerify(${args[0] ?? '""'}, ${args[1] ?? '""'})`;
      case "aes_gcm_encrypt": return `__aesGcmEncrypt(${args[0] ?? '""'}, ${args[1] ?? '""'})`;
      case "aes_gcm_decrypt": return `__aesGcmDecrypt(${args[0] ?? '""'}, ${args[1] ?? '""'})`;
      case "pq_keygen": return `__pqKeygen(${args[0] ?? '""'})`;
      case "pq_public": return `__pqPublic(${args[0] ?? '""'})`;
      case "pq_sign": return `__pqSign(${args[0] ?? '""'}, ${args[1] ?? '""'})`;
      case "pq_verify": return `__pqVerify(${args[0] ?? '""'}, ${args[1] ?? '""'}, ${args[2] ?? '""'})`;
      case "join_all": return `__joinAll(${args[0] ?? "[]"})`;
      case "ws_connect": return `__wsConnect(${args[0] ?? '""'})`;
      case "ws_send": return `__wsSend(${args[0] ?? "null"}, ${args[1] ?? '""'})`;
      case "ws_recv_async": return `__wsRecvAsync(${args[0] ?? "null"})`;
      case "ws_close": return `__wsClose(${args[0] ?? "null"})`;
      case "vec_with_capacity": return `__vecWithCapacity(${args[0] ?? "0"})`;
      case "map_with_capacity": return `__mapWithCapacity(${args[0] ?? "0"})`;
      case "arena_new": return `__arenaNew()`;
      case "arena_alloc": return `__arenaAlloc(${args[0] ?? "null"}, ${args[1] ?? "null"})`;
      case "arena_vec": return `__arenaVec(${args[0] ?? "null"})`;
      case "arena_string": return `__arenaString(${args[0] ?? "null"}, ${args[1] ?? '""'})`;
      case "arena_used": return `__arenaUsed(${args[0] ?? "null"})`;
      case "arena_count": return `__arenaCount(${args[0] ?? "null"})`;
      case "arena_reset": case "arena_free": return `__arenaReset(${args[0] ?? "null"})`;
      case "pool_new": return `__poolNew()`;
      case "pool_get": return `__poolGet(${args[0] ?? "null"})`;
      case "pool_put": return `__poolPut(${args[0] ?? "null"}, ${args[1] ?? "null"})`;
      case "pool_size": return `__poolSize(${args[0] ?? "null"})`;
      case "set_new": return `new Set()`;
      case "url_encode": return `__urlEncode(${args[0] ?? '""'})`;
      case "url_decode": return `__urlDecode(${args[0] ?? '""'})`;
      case "url_query_parse": return `__queryParse(${args[0] ?? '""'})`;
      case "url_query_build": return `__queryBuild(${args[0] ?? "null"})`;
      case "query_get": return `(__queryParse(${args[0] ?? '""'}).get(${args[1] ?? '""'}) ?? "")`;
      case "csv_parse": return `__csvParseSafe(${args[0] ?? '""'})`;
      case "csv_build": return `__csvBuild(${args[0] ?? "[]"})`;
      case "read_bytes": return `__readBytes(${args[0] ?? '""'})`;
      case "write_bytes": return `__writeBytes(${args[0] ?? '""'}, ${args[1] ?? "[]"})`;
      case "append_file": return `__appendFile(${args[0] ?? '""'}, ${args[1] ?? '""'})`;
      case "base64url_encode": return `__b64UrlEncode(${args[0] ?? '""'})`;
      case "base64url_decode": return `__b64UrlDecode(${args[0] ?? '""'})`;
      case "jwt_sign": return `__jwtSign(${args[0] ?? '""'}, ${args[1] ?? '""'})`;
      case "jwt_verify": return `__jwtVerify(${args[0] ?? '""'}, ${args[1] ?? '""'})`;
      case "jwt_claims": return `__jwtClaims(${args[0] ?? '""'})`;
      case "parse_cookies": return `__parseCookies(${args[0] ?? '""'})`;
      case "make_cookie": return `(${args[0] ?? '""'}) + "=" + (${args[1] ?? '""'}) + "; Path=/; HttpOnly; Max-Age=" + Math.trunc(Number(${args[2] ?? "0"}) || 0)`;
      case "log_debug": return `__logWrite("debug", ${args[0] ?? '""'})`;
      case "log_info": return `__logWrite("info", ${args[0] ?? '""'})`;
      case "log_warn": return `__logWrite("warn", ${args[0] ?? '""'})`;
      case "log_error": return `__logWrite("error", ${args[0] ?? '""'})`;
      case "has_flag": return `__flagHas(${args[0] ?? "[]"}, ${args[1] ?? '""'})`;
      case "flag_value": return `__flagValue(${args[0] ?? "[]"}, ${args[1] ?? '""'}, ${args[2] ?? '""'})`;
      case "positionals": return `__positionals(${args[0] ?? "[]"})`;
      case "money_parse": return `__moneyParseSafe(${args[0] ?? '""'})`;
      case "money_format": return `__moneyFormatCents(Math.trunc(Number(${args[0] ?? "0"}) || 0))`;
      case "date_parse_ms": return `__dateParseSafe(${args[0] ?? '""'})`;
      case "date_format_ms": return `__formatDateMs(Math.trunc(Number(${args[0] ?? "0"}) || 0))`;
      case "map_get_or": return `__mapGetOr(${args[0] ?? "null"}, ${args[1] ?? "null"}, ${args[2] ?? "null"})`;
      case "uuid_v4": return `__uuidV4()`;
      case "redirect": return `__redirect(${args[0] ?? '""'})`;
      case "tcp_connect": return `__tcpConnect(${args[0] ?? '"127.0.0.1"'}, ${args[1] ?? "0"})`;
      case "tcp_listen": return `__tcpListen(${args[0] ?? "0"})`;
      case "tcp_accept": return `__tcpAccept(${args[0] ?? "null"})`;
      case "tcp_send": return `__tcpSend(${args[0] ?? "null"}, ${args[1] ?? '""'})`;
      case "tcp_recv": return `__tcpRecv(${args[0] ?? "null"}, ${args[1] ?? "4096"})`;
      case "tcp_close": return `__tcpClose(${args[0] ?? "null"})`;
      case "udp_bind": return `__udpBind(${args[0] ?? "0"})`;
      case "udp_send": return `__udpSend(${args[0] ?? "null"}, ${args[1] ?? '"127.0.0.1"'}, ${args[2] ?? "0"}, ${args[3] ?? '""'})`;
      case "udp_recv": return `__udpRecv(${args[0] ?? "null"}, ${args[1] ?? "4096"})`;
      case "udp_recv_from": return `__udpRecvFrom(${args[0] ?? "null"}, ${args[1] ?? "4096"})`;
      case "pg_connect": return `__pgConnectSafe(${args[0] ?? '""'})`;
      case "pg_query": return `__pgQuerySafe(${args[0] ?? "null"}, ${args[1] ?? '""'})`;
      case "pg_exec": return `__pgExecSafe(${args[0] ?? "null"}, ${args[1] ?? '""'})`;
      case "pg_close": return `__pgClose(${args[0] ?? "null"})`;
      case "my_connect": return `__myConnectSafe(${args[0] ?? '""'})`;
      case "my_query": return `__myQuerySafe(${args[0] ?? "null"}, ${args[1] ?? '""'})`;
      case "my_exec": return `__myExecSafe(${args[0] ?? "null"}, ${args[1] ?? '""'})`;
      case "my_close": return `__myClose(${args[0] ?? "null"})`;
      case "multipart_parse": return `__multipartParse(${args[0] ?? '""'}, ${args[1] ?? '""'})`;
      case "pg_query_p": return `__pgQueryPSafe(${args[0] ?? "null"}, ${args[1] ?? '""'}, ${args[2] ?? "[]"})`;
      case "pg_exec_p": return `__pgExecPSafe(${args[0] ?? "null"}, ${args[1] ?? '""'}, ${args[2] ?? "[]"})`;
      case "my_query_p": return `__myQueryPSafe(${args[0] ?? "null"}, ${args[1] ?? '""'}, ${args[2] ?? "[]"})`;
      case "my_exec_p": return `__myExecPSafe(${args[0] ?? "null"}, ${args[1] ?? '""'}, ${args[2] ?? "[]"})`;
      case "channel_new": return `__chanNew()`;
      case "chan_send": return `__chanSend(${args[0] ?? "null"}, ${args[1] ?? "null"})`;
      case "chan_recv": return `__chanRecv(${args[0] ?? "null"})`;
      case "chan_try_recv": return `__chanTryRecv(${args[0] ?? "null"})`;
      case "chan_recv_timeout": return `__chanRecvTimeout(${args[0] ?? "null"}, ${args[1] ?? "0"})`;
      case "chan_close": return `__chanClose(${args[0] ?? "null"})`;
      case "spawn": return `__spawn(${args[0] ?? "null"})`;
      case "thread_join": return `__threadJoin(${args[0] ?? "null"})`;
      case "prop_int": return `__propInt(${args[0] ?? "0"}, ${args[1] ?? "0"})`;
      case "prop_str": return `__propStr(${args[0] ?? '"abc"'}, ${args[1] ?? "8"})`;
      case "prop_bool": return `__propBool()`;
      case "prop_vec_i64": return `__propVec(${args[0] ?? "0"}, ${args[1] ?? "0"}, ${args[2] ?? "6"})`;
      case "check_property": return `__checkProperty(${args[0] ?? "null"}, ${args[1] ?? "100"}, ${args[2] ?? "42"})`;
      case "check_model": return `__checkModel(${args[0] ?? "0"}, ${args[1] ?? "0"}, ${args[2] ?? "null"}, ${args[3] ?? "null"}, ${args[4] ?? "null"})`;
      case "task_scope": return `__taskScope(${args[0] ?? "[]"})`;
      case "gcd": return `__mathGcd(${args[0] ?? "0"}, ${args[1] ?? "0"})`;
      case "lcm": return `__mathLcm(${args[0] ?? "0"}, ${args[1] ?? "0"})`;
      case "is_prime": return `__mathIsPrime(${args[0] ?? "0"})`;
      case "prime_factors": return `__mathPrimeFactors(${args[0] ?? "0"})`;
      case "binom": return `__mathBinom(${args[0] ?? "0"}, ${args[1] ?? "0"})`;
      case "mod_pow": return `__mathModPow(${args[0] ?? "0"}, ${args[1] ?? "0"}, ${args[2] ?? "1"})`;
      case "ui_text": return `__uiEscape(${args[0] ?? '""'})`;
      case "ui_attr": return `__uiEscape(${args[0] ?? '""'})`;
      case "ui_el": return `__uiEl(${args[0] ?? '""'}, ${args[1] ?? "new Map()"}, ${args[2] ?? "[]"})`;
      case "ui_doc": return `__uiDoc(${args[0] ?? '""'}, ${args[1] ?? '""'}, ${args[2] ?? '""'})`;
      case "ui_fragment": return `__uiFragment(${args[0] ?? "[]"})`;
      case "ui_classes": return `__uiClasses(${args[0] ?? "[]"})`;
      case "dom_mount": return `__domMount(${args[0] ?? '""'}, ${args[1] ?? '""'})`;
      case "dom_set": return `__domSet(${args[0] ?? '""'}, ${args[1] ?? '""'})`;
      case "dom_text": return `__domText(${args[0] ?? '""'}, ${args[1] ?? '""'})`;
      case "dom_value": return `__domValue(${args[0] ?? '""'})`;
      case "dom_attr": return `__domAttr(${args[0] ?? '""'}, ${args[1] ?? '""'}, ${args[2] ?? "null"})`;
      case "dom_on": return `__domOn(${args[0] ?? '""'}, ${args[1] ?? '""'}, ${args[2] ?? "null"})`;
      case "dom_remove": return `__domRemove(${args[0] ?? '""'})`;
      case "dom_append": return `__domAppend(${args[0] ?? '""'}, ${args[1] ?? '""'})`;
      case "web_fetch": return `__webFetch(${args[0] ?? '"GET"'}, ${args[1] ?? '""'}, ${args[2] ?? '""'})`;
      case "signal": return `__htSignal(${args[0] ?? "null"})`;
      case "state": return `__htState(${args[0] ?? "null"})`;
      case "computed": return `__htComputed(${args[0] ?? "null"})`;
      case "effect": return `__htEffect(${args[0] ?? "null"})`;
      case "batch": return `__htBatch(${args[0] ?? "null"})`;
      case "untracked": return `__htUntracked(${args[0] ?? "null"})`;
      case "use_effect": return `__htUseEffect(${args[0] ?? "null"})`;
      case "el": return `__htEl(${args[0] ?? '""'}, ${args[1] ?? "new Map()"}, ${args[2] ?? "[]"})`;
      case "text": return `__htText(${args[0] ?? '""'})`;
      case "fragment": return `__htFragment(${args[0] ?? "[]"})`;
      case "when": return `__htWhen(${args[0] ?? "false"}, ${args[1] ?? "null"})`;
      case "on": return `__htOn(${args[0] ?? "null"}, ${args[1] ?? '""'}, ${args[2] ?? "null"})`;
      case "each": return `__htEach(${args[0] ?? "[]"}, ${args[1] ?? "null"})`;
      case "each_keyed": return `__htEachKeyed(${args[0] ?? "[]"}, ${args[1] ?? "null"}, ${args[2] ?? "null"})`;
      case "field": return `__htField(${args[0] ?? "null"}, ${args[1] ?? "new Map()"})`;
      case "number_field": return `__htNumberField(${args[0] ?? "null"}, ${args[1] ?? "new Map()"})`;
      case "checkbox": return `__htCheckbox(${args[0] ?? "null"}, ${args[1] ?? "new Map()"})`;
      case "select_field": return `__htSelectField(${args[0] ?? "null"}, ${args[1] ?? "[]"}, ${args[2] ?? "new Map()"})`;
      case "ev_value": return `__htEvValue(${args[0] ?? "null"})`;
      case "ev_checked": return `__htEvChecked(${args[0] ?? "null"})`;
      case "ev_key": return `__htEvKey(${args[0] ?? "null"})`;
      case "ev_target": return `__htEvTarget(${args[0] ?? "null"})`;
      case "ev_prevent": return `__htEvPrevent(${args[0] ?? "null"})`;
      case "style": return `__htStyle(${args[0] ?? '""'})`;
      case "scoped": return `__htScoped(${args[0] ?? '""'}, ${args[1] ?? '""'}, ${args[2] ?? "[]"})`;
      case "route": return `__htRoute(${args[0] ?? '""'}, ${args[1] ?? "null"})`;
      case "router": return `__htRouter(${args[0] ?? "[]"})`;
      case "link": return `__htLink(${args[0] ?? '""'}, ${args[1] ?? "new Map()"}, ${args[2] ?? "[]"})`;
      case "navigate": return `__htNavigate(${args[0] ?? '"/"'})`;
      case "route_path": return `__htCurrentPath()`;
      case "router_mode": return `__htRouterMode(${args[0] ?? '"hash"'})`;
      case "query_fetch": return `__htQueryFetch(${args[0] ?? '"GET"'}, ${args[1] ?? '""'}, ${args[2] ?? '""'})`;
      case "query_json": return `__htQueryJson(${args[0] ?? '""'})`;
      case "mount": return `__htMount(${args[0] ?? '"#app"'}, ${args[1] ?? "null"})`;
      case "hydrate": return `__htHydrate(${args[0] ?? '"#app"'}, ${args[1] ?? "null"})`;
      case "render_to_string": return `__htRenderToString(${args[0] ?? "null"})`;
      default: return null;
    }
  }

  genMethod(e: any): string {
    const obj = this.genExpr(e.obj);
    const args = (e.args ?? []).map((a: any) => this.genExpr(a));
    if (e._sig?.node && this.fnByNode.has(e._sig.node)) {
      return `${this.fnByNode.get(e._sig.node)}(${[obj, ...args].join(", ")})`;
    }
    const ot: string = e.obj?._ty ?? "unknown";
    const b = baseType(ot);
    const nativeCategory = b === "Vec" || b === "str" || b === "String" || b === "Map" || ot.startsWith("[") || ["i64","i32","u64","usize","f64","f32","bool","char","Option","Result"].includes(b);
    if (nativeCategory || ["len","is_empty","push","pop","count"].includes(e.name)) {
      if (e.name === "len" && !this.checker.structs.has(b)) return `__len(${obj})`;
      if (e.name === "count" && !this.checker.structs.has(b)) return `__len(${obj})`;
      if (e.name === "is_empty" && !this.checker.structs.has(b)) return `__isEmpty(${obj})`;
      if (e.name === "push" && !this.checker.structs.has(b)) return `__push(${obj}, ${args[0] ?? "null"})`;
      if (e.name === "pop" && !this.checker.structs.has(b)) return `__pop(${obj})`;
      if (e.name === "reserve" && !this.checker.structs.has(b)) return `__reserve(${obj}, ${args[0] ?? "0"})`;
      if (e.name === "capacity" && !this.checker.structs.has(b)) return `__getCap(${obj})`;
      if (e.name === "shrink_to_fit" && !this.checker.structs.has(b)) return `__shrinkToFit(${obj})`;
      if (e.name === "clear" && !this.checker.structs.has(b)) return `__clearColl(${obj})`;
    }
    if ((b === "Vec" || ot.startsWith("[")) && e.name === "map" && args[0]) return `(${obj}).map(${args[0]})`;
    if ((b === "Vec" || ot.startsWith("[")) && e.name === "filter" && args[0]) return `(${obj}).filter(${args[0]})`;
    if ((b === "Vec" || ot.startsWith("[")) && e.name === "sum") {
      const elem = typeArgsOf(ot)[0] ?? "";
      if (family(elem) === "int" || family(elem) === "float") return `(${obj}).reduce((__a, __x) => __a + __x, 0)`;
    }
    return `__callm(${obj}, ${JSON.stringify(e.name)}${args.length ? ", " + args.join(", ") : ""})`;
  }

  genMacro(e: any): string {
    const argStrs = () => (e.args ?? []).map((a: any) => this.genExpr(a));
    switch (e.name) {
      case "println": return `__print(${argStrs().join(", ")})`;
      case "print": return `__printRaw(${argStrs().join(", ")})`;
      case "eprintln": return `__eprint(${argStrs().join(", ")})`;
      case "eprint": return `__eprintRaw(${argStrs().join(", ")})`;
      case "format": return `__fmt(${argStrs().join(", ")})`;
      case "assert": return `__assert(${argStrs()[0] ?? "true"}, ${argStrs()[1] ?? '"assertion failed"'})`;
      case "assert_eq": return `__assertEq(${argStrs()[0] ?? "null"}, ${argStrs()[1] ?? "null"}${e.args[2] ? ", " + argStrs()[2] : ""})`;
      case "assert_ne": return `__assertNe(${argStrs()[0] ?? "null"}, ${argStrs()[1] ?? "null"}${e.args[2] ? ", " + argStrs()[2] : ""})`;
      case "panic": case "todo": case "unreachable": return `__panic(${argStrs()[0] ?? JSON.stringify(e.name)})`;
      case "vec": return `[${argStrs().join(", ")}]`;
      case "dbg": return `__dbg(${argStrs()[0] ?? "null"})`;
      default: return "null";
    }
  }
}
