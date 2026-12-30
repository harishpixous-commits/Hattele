// Hattele -> JavaScript transpiler (native backend).
// The bytecode VM remains the reference/debug backend (checked arithmetic,
// runtime contracts). The native backend emits optimized JS for Bun's JIT:
// direct function calls, JS closures, labeled loops, and a self-tail-call
// trampoline. Contracts/prove! are stripped (release semantics), matching
// `hattele build --release` on the VM. Output runs under bun or node, and
// `hattele build --exe` bundles it into a standalone binary via Bun.

import { COMMON, kindOf, methodFn } from "./common.ts";
import { FOREIGN, foreignCommands } from "./foreign.ts";
import { bindings, fieldKey, fitTarget, info, lower, methodTable, narrowInt, tailCalls, unique } from "./lower.ts";
import { METHOD_SIGS } from "./signatures.ts";
import { INT_RANGES, typeStr, baseType, family } from "./checker.ts";

/**
 * What only this backend has; the built-ins that just compute are in common.ts. A built-in function is
 * `__<name>`. Every declaration begins a line and has one name, so that `runtime` can take them apart.
 */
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
/** The program ends with an error. */
function __fatal(e) {
  const deep = e instanceof RangeError && /call stack/i.test(e.message);
  __errWrite("error: " + (deep ? "stack overflow (call depth exceeded)" : e instanceof Error ? e.message : String(e)) + "\n");
  __exit(1);
}
function __exit(c) { if (__proc && __proc.exit) __proc.exit(c); throw new Error("exit " + c); }
const __argv = (__proc && __proc.argv && __proc.argv[1] && /\.(mjs|cjs|js|ts)$/.test(__proc.argv[1])) ? __proc.argv.slice(2) : (__proc && __proc.argv ? __proc.argv.slice(1) : []);
function __args() { return __argv.slice(); }
let __inLines = null;
let __inPos = 0;
function __input() {
  if (__inLines === null) {
    try { __inLines = (__fs ? __fs.readFileSync(0, "utf8") : "").split(/\r?\n/); if (__inLines.length && __inLines[__inLines.length - 1] === "") __inLines.pop(); }
    catch (__e) { __inLines = []; }
  }
  return __inLines[__inPos++] ?? "";
}
function __print(fmt, ...args) { __outWrite(__fmt(fmt, ...args) + "\n"); return null; }
function __printRaw(fmt, ...args) { __outWrite(__fmt(fmt, ...args)); return null; }
function __eprint(fmt, ...args) { __errWrite(__fmt(fmt, ...args) + "\n"); return null; }
function __eprintRaw(fmt, ...args) { __errWrite(__fmt(fmt, ...args)); return null; }
function __unmatched() { throw new Error("non-exhaustive match"); }
function __items(o) { return Array.isArray(o) ? o : Array.from(o); }
function __panic(m) { throw new Error(__disp(m)); }
function __denied(kind) { return !!(__proc && __proc.env && __proc.env["HATTELE_DENY_" + kind] === "1"); }
function __sha256Buf(data) { if (!__crypto) throw new Error("crypto unavailable in this runtime"); return __crypto.createHash("sha256").update(data).digest(); }
function __secure_compare(a, b) {
  const x = Buffer.from(String(a ?? "")), y = Buffer.from(String(b ?? ""));
  return x.length === y.length && __crypto.timingSafeEqual(x, y);
}
function __crypto_random_hex(n) { if (!__crypto) throw new Error("crypto unavailable in this runtime"); return __crypto.randomBytes(Math.max(0, Math.trunc(Number(n) || 0))).toString("hex"); }
function __keygen_hex() { if (!__crypto) throw new Error("crypto unavailable in this runtime"); return __crypto.randomBytes(32).toString("hex"); }
function __hmac_sha256_hex(k, m) { if (!__crypto) throw new Error("crypto unavailable in this runtime"); return __crypto.createHmac("sha256", String(k ?? "")).update(String(m ?? "")).digest("hex"); }
function __pbkdf2_hex(pw, salt, iter) { if (!__crypto) throw new Error("crypto unavailable in this runtime"); return __crypto.pbkdf2Sync(String(pw ?? ""), String(salt ?? ""), Math.max(1, Math.trunc(Number(iter) || 1)), 32, "sha256").toString("hex"); }
function __password_hash(pw) {
  if (!__crypto) throw new Error("crypto unavailable in this runtime");
  const salt = __crypto.randomBytes(16);
  const iter = 210000;
  const h = __crypto.pbkdf2Sync(String(pw ?? ""), salt, iter, 32, "sha256");
  return "pbkdf2$" + iter + "$" + salt.toString("base64") + "$" + h.toString("base64");
}
function __password_verify(pw, stored) {
  try {
    const parts = __crypto && __passwordParts(stored);
    if (!parts) return false;
    const [rounds, salt, hash] = parts;
    return __crypto.timingSafeEqual(hash, __crypto.pbkdf2Sync(pw, salt, rounds, 32, "sha256"));
  } catch (e) { return false; }
}
function __aes_gcm_encrypt(keyHex, plaintext) {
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
function __aes_gcm_decrypt(keyHex, dataB64) {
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
function __pq_keygen(seedHex) {
  try {
    const seed = Buffer.from(String(seedHex ?? ""), "hex");
    if (seed.length !== 32) return __variant("Err", "pq_keygen seed must be 32 bytes (64 hex chars) — use keygen_hex()");
    return __variant("Ok", Buffer.concat(__lamportPriv(seed)).toString("base64"));
  } catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
function __pq_public(privB64) {
  try {
    const priv = Buffer.from(String(privB64 ?? ""), "base64");
    if (priv.length !== 512 * 32) return __variant("Err", "invalid Lamport private key length");
    const pubs = [];
    for (let i = 0; i < 512; i++) pubs.push(__sha256Buf(priv.subarray(i * 32, (i + 1) * 32)));
    return __variant("Ok", Buffer.concat(pubs).toString("base64"));
  } catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
function __pq_sign(privB64, msg) {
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
function __pq_verify(pubB64, msg, sigB64) {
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
function __env_or(n, d) { const v = __proc && __proc.env ? __proc.env[String(n ?? "")] : undefined; return v === undefined ? String(d ?? "") : v; }
function __set_env(n, v) { __envPair(n, v); if (__proc && __proc.env) __proc.env[n] = v; return null; }
function __sleep_ms(n) { const end = Date.now() + Math.max(0, Number(n) || 0); while (Date.now() < end) {} return null; }
function __random_i64(n) { if (!Number.isInteger(n) || n <= 0) throw new Error("random_i64() expects a positive integer bound"); return Math.floor(Math.random() * n); }
function __read_file(p) { try { if (__denied("FS")) return __variant("Err", "capability denied: filesystem access blocked"); if (!__fs) return __variant("Err", "fs unavailable in this runtime"); return __variant("Ok", __fs.readFileSync(String(p ?? ""), "utf8")); } catch (e) { return __variant("Err", String((e && e.message) || e)); } }
function __write_file(p, c) { try { if (__denied("FS_WRITE")) return __variant("Err", "capability denied: filesystem writes blocked"); if (__denied("FS")) return __variant("Err", "capability denied: filesystem access blocked"); if (!__fs) return __variant("Err", "fs unavailable in this runtime"); __fs.writeFileSync(String(p ?? ""), String(c ?? "")); return __variant("Ok", null); } catch (e) { return __variant("Err", String((e && e.message) || e)); } }
function __path_exists(p) { try { return !__denied("FS") && !!__fs && __fs.existsSync(String(p ?? "")); } catch (e) { return false; } }
function __is_dir(p) { try { return !__denied("FS") && !!__fs && __fs.statSync(String(p ?? "")).isDirectory(); } catch (e) { return false; } }
function __list_dir(p) { try { if (__denied("FS")) return __variant("Err", "capability denied: filesystem access blocked"); if (!__fs) return __variant("Err", "fs unavailable in this runtime"); return __variant("Ok", __fs.readdirSync(String(p ?? "")).sort(__cmpStr)); } catch (e) { return __variant("Err", String((e && e.message) || e)); } }
function __mkdir(p) { try { if (__denied("FS_WRITE")) return __variant("Err", "capability denied: filesystem writes blocked"); if (__denied("FS")) return __variant("Err", "capability denied: filesystem access blocked"); if (!__fs) return __variant("Err", "fs unavailable in this runtime"); __fs.mkdirSync(String(p ?? ""), { recursive: true }); return __variant("Ok", null); } catch (e) { return __variant("Err", String((e && e.message) || e)); } }
function __remove_file(p) { try { if (__denied("FS_WRITE")) return __variant("Err", "capability denied: filesystem writes blocked"); if (__denied("FS")) return __variant("Err", "capability denied: filesystem access blocked"); if (!__fs) return __variant("Err", "fs unavailable in this runtime"); __fs.unlinkSync(String(p ?? "")); return __variant("Ok", null); } catch (e) { return __variant("Err", String((e && e.message) || e)); } }
function __now_iso() { return new Date().toISOString(); }
function __sha256_hex(s) { if (!__crypto) throw new Error("sha256_hex unavailable in this runtime"); return __crypto.createHash("sha256").update(String(s ?? "")).digest("hex"); }
function __gzip_b64(s) { if (!__zlib) throw new Error("gzip unavailable in this runtime"); return __zlib.gzipSync(Buffer.from(String(s ?? ""), "utf8")).toString("base64"); }
function __gunzip_b64(s) { try { if (!__zlib) return __variant("Err", "gzip unavailable in this runtime"); return __variant("Ok", __zlib.gunzipSync(Buffer.from(String(s ?? ""), "base64")).toString("utf8")); } catch (e) { return __variant("Err", String((e && e.message) || e)); } }
async function __sleep_async(ms) { return new Promise(function (res) { setTimeout(function () { res(0); }, Math.max(0, Number(ms) || 0)); }); }
async function __http_get_async(url) {
  if (__denied("NET")) return __variant("Err", "capability denied: network access blocked");
  try { const r = await fetch(__webAddress(url)); return __variant("Ok", await r.text()); }
  catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
async function __http_post_async(url, body, contentType) {
  if (__denied("NET")) return __variant("Err", "capability denied: network access blocked");
  try {
    const r = await fetch(__webAddress(url), { method: "POST", headers: { "content-type": String(contentType ?? "text/plain") }, body: String(body ?? "") });
    return __variant("Ok", await r.text());
  } catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
async function __join_all(arr) { return Promise.all(arr); }
function __ws_connect(url) {
  if (__denied("NET")) return Promise.resolve(__variant("Err", "capability denied: network access blocked"));
  return new Promise(function (resolve) {
    try {
      const sock = new WebSocket(String(url ?? ""));
      const w = { $t: "Ws", $ref: 1, sock: sock, queue: [], waiters: [], err: null, opened: false };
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
function __ws_send(w, msg) {
  if (__denied("NET")) return __variant("Err", "capability denied: network access blocked");
  try { w.sock.send(String(msg ?? "")); return __variant("Ok", null); }
  catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
async function __ws_recv_async(w) {
  if (__denied("NET")) return __variant("Err", "capability denied: network access blocked");
  if (w.queue.length) return __variant("Ok", w.queue.shift());
  if (w.err) return __variant("Err", w.err);
  const m = await new Promise(function (res) { w.waiters.push(res); });
  return m === null ? __variant("Err", w.err || "connection closed") : __variant("Ok", m);
}
function __ws_close(w) { try { w.sock.close(); } catch (e) {} return null; }
function __serve_ws(port, handler) {
  if (__denied("NET")) throw new Error("capability denied: network access blocked");
  if (typeof Bun === "undefined") throw new Error("serve_ws() requires the Bun runtime (native backend)");
  const server = Bun.serve({
    port: __port(port),
    websocket: {
      async message(ws, message) {
        try {
          const r = await handler(String(message));
          if (r === null || r === undefined) return;
          if (typeof r === "string") ws.send(r);
          else if (typeof r === "object" && r.$t === "Response") ws.send(r.body);
          else if (typeof r === "object" && "$v" in r) ws.send(__json_stringify(r));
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
function __http_get(url) {
  if (__denied("NET")) return __variant("Err", "capability denied: network access blocked");
  try {
    if (!__cp) return __variant("Err", "http client unavailable in this runtime");
    const out = __cp.execFileSync("curl", __curlArgs(url, []), { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return __variant("Ok", String(out));
  } catch (e) { return __variant("Err", (e && e.stdout) ? String(e.stdout) : String((e && e.message) || e)); }
}
function __http_post(url, body, contentType) {
  if (__denied("NET")) return __variant("Err", "capability denied: network access blocked");
  try {
    if (!__cp) return __variant("Err", "http client unavailable in this runtime");
    const out = __cp.execFileSync("curl", __postArgs(url, body, contentType), { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return __variant("Ok", String(out));
  } catch (e) { return __variant("Err", (e && e.stdout) ? String(e.stdout) : String((e && e.message) || e)); }
}
function __foreign(name, cmds, argv, env, req) {
  if (__denied("EXEC")) return __variant("Err", "capability denied: process execution blocked");
  if (!__cp) return __variant("Err", "process spawning unavailable in this runtime");
  const own = process.env[env];
  for (const cmd of own ? [own] : name !== "npm_call" && process.platform === "win32" ? [...cmds].reverse() : cmds) {
    const r = __cp.spawnSync(cmd, argv, { input: __json_stringify(req), encoding: "utf8", stdio: ["pipe", "pipe", "inherit"], maxBuffer: 1 << 30, windowsHide: true });
    const out = r.error ? "" : String(r.stdout ?? "");
    if (out[0] === "O") return __json_parse(out.slice(1));
    if (out[0] === "E") return __variant("Err", out.slice(1));
  }
  return __variant("Err", name + ": could not run " + (own ?? cmds.join(" or ")));
}
function __run_command(cmd) {
  if (__denied("EXEC")) return __variant("Err", "capability denied: process execution blocked");
  try {
    if (!__cp) return __variant("Err", "process spawning unavailable in this runtime");
    const out = __cp.execSync(String(cmd ?? ""), { encoding: "utf8" });
    return __variant("Ok", String(out));
  } catch (e) {
    return __variant("Err", (e && e.stdout) ? String(e.stdout) : String((e && e.message) || e));
  }
}
function __serve(port, handler) {
  if (__denied("NET")) throw new Error("capability denied: network access blocked");
  if (typeof Bun !== "undefined") {
    const server = Bun.serve({
      port: __port(port),
      async fetch(req, server) {
        try {
          const url = new URL(req.url);
          const body = await req.text();
          // The request is complete: from here on the handler decides how long the answer takes.
          if (server.timeout) server.timeout(req, 0);
          const headers = new Map();
          req.headers.forEach(function (value, key) { headers.set(key, value); });
          const request = { $t: "Request", method: req.method, path: url.pathname, query: url.search.slice(1), body: body, headers: headers };
          const r = await handler(request);
          const p = __reply(r);
          const h = new Headers();
          h.set("content-type", p.contentType);
          for (const [name, value] of p.headers) h.set(name, value);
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
      const p = __reply(r);
      const hdrs = { "content-type": p.contentType };
      for (const [name, value] of p.headers) hdrs[name.toLowerCase()] = value;
      res.writeHead(p.status, hdrs);
      res.end(p.body);
    } catch (e) {
      try { res.writeHead(500, { "content-type": "text/plain" }); res.end("internal error: " + String((e && e.message) || e)); } catch (_e) {}
    }
  });
  server.listen(__port(port), function () { __outWrite("hattele listening on port " + port + "\n"); });
  return null;
}
function __db_open(path) {
  if (__denied("FS")) throw new Error("capability denied: filesystem access blocked");
  if (__denied("FS_WRITE") && String(path ?? "") !== ":memory:") throw new Error("capability denied: filesystem writes blocked");
  if (__sqlite) return new __sqlite.Database(String(path ?? ""));
  if (__sqliteNode) return new __sqliteNode.DatabaseSync(String(path ?? ""));
  throw new Error("db_open() requires the Bun runtime (bun:sqlite) or Node >= 22 (node:sqlite) — run with --native or build with --exe");
}
function __db_exec(db, sql) { try { db.exec(String(sql ?? "")); return __variant("Ok", null); } catch (e) { return __variant("Err", String((e && e.message) || e)); } }
function __db_run(db, sql, params) { try { db.prepare(String(sql ?? "")).run(...(params ?? []).map(__fromJson)); return __variant("Ok", null); } catch (e) { return __variant("Err", String((e && e.message) || e)); } }
function __rowsToHattele(rows) {
  return rows.map(function (row) {
    const m = new Map();
    for (const k of Object.keys(row)) m.set(k, __toJson(row[k], 0));
    return m;
  });
}
function __db_query(db, sql) { try { const q = db.query ? db.query(String(sql ?? "")) : db.prepare(String(sql ?? "")); return __variant("Ok", __rowsToHattele(q.all())); } catch (e) { return __variant("Err", String((e && e.message) || e)); } }
function __db_query_p(db, sql, params) { try { const q = db.query ? db.query(String(sql ?? "")) : db.prepare(String(sql ?? "")); return __variant("Ok", __rowsToHattele(q.all(...(params ?? []).map(__fromJson)))); } catch (e) { return __variant("Err", String((e && e.message) || e)); } }
function __db_close(db) { try { db.close(); } catch (e) {} return null; }
function __static_response(dir, path) {
  if (__denied("FS")) return __respond(403, "capability denied: filesystem access blocked");
  const d = String(dir ?? "");
  const raw = String(path ?? "");
  const clean = raw.split(/[\\/]+/).filter(function (seg) { return seg !== "" && seg !== "." && seg !== ".."; }).join("/");
  const candidate = clean ? d + "/" + clean : d + "/index.html";
  try {
    if (__fs && __fs.statSync(candidate).isFile()) return __response(200, __fs.readFileSync(candidate, "utf8"), __contentTypeFor(candidate));
  } catch (e) {}
  try { if (!__fs) throw new Error("fs unavailable"); return __html_response(__fs.readFileSync(d + "/index.html", "utf8")); }
  catch (e) { return __respond(404, "not found: " + raw); }
}
function __contentTypeFor(p) {
  const ext = String(p).slice(String(p).lastIndexOf(".") + 1).toLowerCase();
  const types = { html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8", json: "application/json", svg: "image/svg+xml", ico: "image/x-icon", txt: "text/plain; charset=utf-8", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", woff2: "font/woff2" };
  return types[ext] || "application/octet-stream";
}
function __file_response(p) {
  if (__denied("FS")) return __respond(403, "capability denied: filesystem access blocked");
  const path = String(p ?? "");
  try { if (!__fs) throw new Error("fs unavailable"); return __response(200, __fs.readFileSync(path, "utf8"), __contentTypeFor(path)); }
  catch (e) { return __respond(404, "not found: " + path); }
}
const __LOG_LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };
function __log(level, msg) {
  const least = __LOG_LEVELS[(__env("HATTELE_LOG_LEVEL") || "info").toLowerCase()] ?? 1;
  if (__LOG_LEVELS[level] >= least) __errWrite(JSON.stringify({ ts: __date_format_ms(Date.now()), level, msg: __disp(msg) }) + "\n");
  return null;
}
function __log_debug(msg) { return __log("debug", msg); }
function __log_info(msg) { return __log("info", msg); }
function __log_warn(msg) { return __log("warn", msg); }
function __log_error(msg) { return __log("error", msg); }
function __read_bytes(p) { try { if (__denied("FS")) return __variant("Err", "capability denied: filesystem access blocked"); if (!__fs) return __variant("Err", "fs unavailable in this runtime"); return __variant("Ok", [...__fs.readFileSync(String(p ?? ""))]); } catch (e) { return __variant("Err", String((e && e.message) || e)); } }
function __write_bytes(p, bytes) { try { if (__denied("FS_WRITE")) return __variant("Err", "capability denied: filesystem writes blocked"); if (__denied("FS")) return __variant("Err", "capability denied: filesystem access blocked"); if (!__fs) return __variant("Err", "fs unavailable in this runtime"); const bs = (Array.isArray(bytes) ? bytes : []).map(function (n) { return Number(n) & 0xff; }); __fs.writeFileSync(String(p ?? ""), typeof Buffer !== "undefined" ? Buffer.from(bs) : new Uint8Array(bs)); return __variant("Ok", null); } catch (e) { return __variant("Err", String((e && e.message) || e)); } }
function __append_file(p, c) { try { if (__denied("FS_WRITE")) return __variant("Err", "capability denied: filesystem writes blocked"); if (__denied("FS")) return __variant("Err", "capability denied: filesystem access blocked"); if (!__fs) return __variant("Err", "fs unavailable in this runtime"); __fs.appendFileSync(String(p ?? ""), String(c ?? ""), "utf8"); return __variant("Ok", null); } catch (e) { return __variant("Err", String((e && e.message) || e)); } }
function __jwtMac(secret, data) {
  if (!__crypto || !__crypto.createHmac) throw new Error("tokens need node:crypto");
  return __crypto.createHmac("sha256", secret).update(data).digest("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function __jwt_sign(secret, payload) {
  const data = __base64url_encode('{"alg":"HS256","typ":"JWT"}') + "." + __base64url_encode(payload);
  return data + "." + __jwtMac(secret, data);
}
function __jwt_verify(secret, token) {
  const at = token.lastIndexOf(".");
  return __jwtIsHs256(token) && __secure_compare(__jwtMac(secret, token.slice(0, at)), token.slice(at + 1));
}
function __uuid_v4() {
  if (!__crypto || !__crypto.randomBytes) throw new Error("uuid_v4 requires node:crypto");
  const b = __crypto.randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString("hex");
  return h.slice(0, 8) + "-" + h.slice(8, 12) + "-" + h.slice(12, 16) + "-" + h.slice(16, 20) + "-" + h.slice(20);
}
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
  dv.setUint16(2, __port(port), false);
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
function __tcp_connect(host, port) { if (__denied("NET")) return __variant("Err", "capability denied: network access blocked"); return __tcpResult("tcp_connect", function () { return { $t: "Tcp", $ref: 1, fd: __sockConnect(host, port) }; }); }
function __tcp_listen(port) { if (__denied("NET")) return __variant("Err", "capability denied: network access blocked"); return __tcpResult("tcp_listen", function () { return { $t: "TcpListener", $ref: 1, fd: __sockListen(port) }; }); }
function __tcp_accept(l) { if (__denied("NET")) return __variant("Err", "capability denied: network access blocked"); return __tcpResult("tcp_accept", function () { return { $t: "Tcp", $ref: 1, fd: __sockAccept(l.fd) }; }); }
function __tcp_send(c, data) { if (__denied("NET")) return __variant("Err", "capability denied: network access blocked"); return __tcpResult("tcp_send", function () { const b = __utf8Bytes(String(data ?? "")); __sockSendAll(c.fd, new Uint8Array(b)); return b.length; }); }
function __tcp_recv(c, max) { if (__denied("NET")) return __variant("Err", "capability denied: network access blocked"); return __tcpResult("tcp_recv", function () { const r = __sockRecv(c.fd, Math.max(1, Math.trunc(Number(max) || 4096))); return __utf8String([...r.data]); }); }
function __tcp_close(v) { if (v && (v.$t === "Tcp" || v.$t === "TcpListener" || v.$t === "Udp")) __sockClose(v.fd); return null; }
function __udp_bind(port) { if (__denied("NET")) return __variant("Err", "capability denied: network access blocked"); return __tcpResult("udp_bind", function () { return { $t: "Udp", $ref: 1, fd: __sockUdpBind(port) }; }); }
function __udp_send(u, host, port, data) { if (__denied("NET")) return __variant("Err", "capability denied: network access blocked"); return __tcpResult("udp_send", function () { const b = new Uint8Array(__utf8Bytes(String(data ?? ""))); __sockUdpSend(u.fd, host, port, b); return b.length; }); }
function __udp_recv(u, max) { if (__denied("NET")) return __variant("Err", "capability denied: network access blocked"); return __tcpResult("udp_recv", function () { const r = __sockUdpRecvFrom(u.fd, Math.max(1, Math.trunc(Number(max) || 4096))); return __utf8String([...r.data]); }); }
function __udp_recv_from(u, max) {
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
        return { $t: "Pg", $ref: 1, fd: fd, reader: reader, user: user };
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
function __pg_connect(s) {
  if (__denied("NET")) return __variant("Err", "capability denied: network access blocked");
  try { const p = __pgParams(String(s ?? "")); return __variant("Ok", __pgConnect(p.host, p.port, p.user, p.password, p.database)); }
  catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
function __pg_query(pg, sql) {
  if (__denied("NET")) return __variant("Err", "capability denied: network access blocked");
  try { return __variant("Ok", __pgQuery(pg, String(sql ?? "")).rows); }
  catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
function __pg_exec(pg, sql) {
  if (__denied("NET")) return __variant("Err", "capability denied: network access blocked");
  try { return __variant("Ok", __pgQuery(pg, String(sql ?? "")).affected); }
  catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
function __pg_close(pg) { try { __pgSendMsg(pg.fd, "X", new Uint8Array(0)); } catch (e) {} __sockClose(pg.fd); return null; }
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
      if (resp[0] === 0x00) return { $t: "My", $ref: 1, fd: fd, reader: reader };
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
function __my_connect(s) {
  if (__denied("NET")) return __variant("Err", "capability denied: network access blocked");
  try {
    const raw = String(s ?? "");
    const p = __pgParams(raw);
    const hasDb = /\b(?:dbname|database)=/.test(raw);
    return __variant("Ok", __myConnect(p.host, p.port === 5432 ? 3306 : p.port, p.user, p.password, hasDb ? p.database : ""));
  } catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
function __my_query(my, sql) {
  if (__denied("NET")) return __variant("Err", "capability denied: network access blocked");
  try { return __variant("Ok", __myTextQuery(my, String(sql ?? "")).rows); }
  catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
function __my_exec(my, sql) {
  if (__denied("NET")) return __variant("Err", "capability denied: network access blocked");
  try { return __variant("Ok", __myTextQuery(my, String(sql ?? "")).affected); }
  catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
function __my_close(my) { try { __mySendPacket(my.fd, 0, new Uint8Array([0x01])); } catch (e) {} __sockClose(my.fd); return null; }
// ---- bound parameters + MySQL RSA full auth (JS mirrors of the VM code) ----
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
function __pg_query_p(pg, sql, params) {
  if (__denied("NET")) return __variant("Err", "capability denied: network access blocked");
  try { return __variant("Ok", __pgExtendedQuery(pg, String(sql ?? ""), Array.isArray(params) ? params : []).rows); }
  catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
function __pg_exec_p(pg, sql, params) {
  if (__denied("NET")) return __variant("Err", "capability denied: network access blocked");
  try { return __variant("Ok", __pgExtendedQuery(pg, String(sql ?? ""), Array.isArray(params) ? params : []).affected); }
  catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
function __my_query_p(my, sql, params) {
  if (__denied("NET")) return __variant("Err", "capability denied: network access blocked");
  try { return __variant("Ok", __myTextQuery(my, __myInterpolate(String(sql ?? ""), Array.isArray(params) ? params : [])).rows); }
  catch (e) { return __variant("Err", String((e && e.message) || e)); }
}
function __my_exec_p(my, sql, params) {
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
function __channel_new() { return { $t: "Chan", $ref: 1, q: [], closed: false }; }
function __chanCheck(c, who) { if (!c || typeof c !== "object" || c.$t !== "Chan") throw new Error(who + "() expects a Chan from channel_new()"); return c; }
function __chan_send(c, v) { __chanCheck(c, "chan_send"); if (c.closed) throw new Error("chan_send on closed channel"); c.q.push(v); return null; }
function __chan_recv(c) {
  __chanCheck(c, "chan_recv");
  if (c.q.length) return c.q.shift();
  throw new Error(c.closed ? "chan_recv on closed channel" : "chan_recv would block: the JS backend is single-threaded and spawn() runs eagerly - send values before receiving, or use chan_try_recv");
}
function __chan_try_recv(c) { __chanCheck(c, "chan_try_recv"); return c.q.length ? __variant("Some", c.q.shift()) : __variant("None"); }
function __chan_recv_timeout(c, ms) { return __chan_try_recv(c); }
function __chan_close(c) { if (c && typeof c === "object" && c.$t === "Chan") c.closed = true; return null; }
function __spawn(fn) {
  if (typeof fn !== "function") throw new Error("spawn() expects a closure");
  try { return __variant("Ok", { $t: "Thread", $ref: 1, result: fn() }); }
  catch (e) { return __variant("Ok", { $t: "Thread", $ref: 1, error: String((e && e.message) || e) }); }
}
function __thread_join(th) {
  if (!th || typeof th !== "object" || th.$t !== "Thread") throw new Error("thread_join() expects a Thread from spawn()");
  return th.error !== undefined ? __variant("Err", th.error) : __variant("Ok", th.result);
}
// ---- math stdlib ----
// ---- UI rendering (HTML) + browser DOM builtins ----
function __domQuery(sel) {
  if (typeof document === "undefined") throw new Error("DOM is unavailable outside the browser — build with --target web");
  var els = document.querySelectorAll(String(sel));
  if (!els.length) throw new Error("dom: no element matches selector " + JSON.stringify(String(sel)));
  return els;
}
function __dom_mount(sel, html) { __domQuery(sel)[0].innerHTML = String(html ?? ""); return null; }
function __dom_set(sel, html) { for (var el of __domQuery(sel)) el.innerHTML = String(html ?? ""); return null; }
function __dom_text(sel, text) { for (var el of __domQuery(sel)) el.textContent = String(text ?? ""); return null; }
function __dom_value(sel) { var el = __domQuery(sel)[0]; return el && "value" in el ? String(el.value ?? "") : String(el.textContent ?? ""); }
function __dom_attr(sel, name, value) { for (var el of __domQuery(sel)) { if (value === null || value === undefined) el.removeAttribute(String(name)); else el.setAttribute(String(name), String(value)); } return null; }
function __dom_on(sel, ev, handler) {
  if (typeof handler !== "function") throw new Error("dom_on: handler must be a closure/fn");
  for (var el of __domQuery(sel)) el.addEventListener(String(ev), function (e) { handler(e); });
  return null;
}
function __dom_remove(sel) { for (var el of __domQuery(sel)) el.remove(); return null; }
function __dom_append(sel, html) { for (var el of __domQuery(sel)) el.insertAdjacentHTML("beforeend", String(html ?? "")); return null; }
async function __web_fetch(method, url, body) {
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
function __signal(init) { return new __HtSignal(init); }
function __state(init) {
  if (__uiHookCtx) {
    var i = __uiHookCtx.idx++;
    if (i < __uiHookCtx.hooks.length) return __uiHookCtx.hooks[i];
    var s = new __HtSignal(init);
    __uiHookCtx.hooks.push(s);
    return s;
  }
  return new __HtSignal(init);
}
function __computed(fn) {
  if (typeof fn !== "function") throw new Error("computed() expects a closure");
  return new __HtComputed(fn);
}
function __effect(fn) {
  if (typeof fn !== "function") throw new Error("effect() expects a closure");
  if (__ui.ssr) return new __HtEffect(fn, false, true);
  return new __HtEffect(fn, false, false);
}
function __use_effect(fn) {
  if (typeof fn !== "function") throw new Error("use_effect() expects a closure");
  if (__ui.ssr) return null;
  if (!__uiHookCtx) { __effect(fn); return null; }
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
function __batch(fn) {
  __ui.batch++;
  try { fn(); } finally {
    __ui.batch--;
    if (__ui.batch === 0 && (__ui.rootDirty || __ui.pendingEffects.size)) __htScheduleFlush();
  }
  return null;
}
function __untracked(fn) {
  var prev = __uiCtx;
  __uiCtx = null;
  try { return fn(); } finally { __uiCtx = prev; }
}

// ---- view tree (virtual DOM) ----
function __htTextV(s) { return { $ht: "vnode", t: 0, s: String(s ?? ""), dom: null, key: null }; }
function __text(s) { return __htTextV(__disp(s)); }
/** The attributes of an element; an input that shows a signal takes no value or checked of its own. */
function __htAttrs(attrs, without) {
  const o = Object.create(null);
  for (const [k, v] of attrs) if (__attrName("el", k) !== without) o[k] = v;
  return o;
}
function __el(tag, attrs, children) { return __htEl(tag, __htAttrs(attrs), children); }
function __htEl(tag, props, children) { return { $ht: "vnode", t: 1, tag: __tagName("el", tag), props, events: null, children: __htNorm(children, []), key: null, dom: null }; }
function __fragment(children) { return { $ht: "vnode", t: 2, children: __htNorm(children, []), key: null, dom: null }; }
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
function __each(items, renderFn) {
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
function __each_keyed(items, keyFn, renderFn) {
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
function __when(cond, yesFn) {
  if ((!!cond)) return yesFn();
  return __htTextV("");
}
function __on(view, ev, handler) {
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
/** An input that shows a signal and writes to it. */
function __htInput(sig, attrs, type, read) {
  const props = __htAttrs(attrs, "value");
  if (!props.type) props.type = type;
  const v = __htEl("input", props, []);
  v.valueSig = sig;
  v.value = __disp(sig.get());
  v.events = { input: [(e) => { sig.set(read(String(e.target.value))); }] };
  return v;
}
function __field(sig, attrs) { return __htInput(sig, attrs, "text", (t) => t); }
function __number_field(sig, attrs) {
  const v = __htInput(sig, attrs, "number", (t) => (Number.isFinite(Number(t)) ? __int(Number(t)) : 0));
  v.numberSig = true;
  return v;
}
function __checkbox(sig, attrs) {
  const props = __htAttrs(attrs, "checked");
  props.type = "checkbox";
  const v = __htEl("input", props, []);
  v.checked = sig.get();
  v.checkedSig = sig;
  v.events = { change: [(e) => { sig.set(!!e.target.checked); }] };
  return v;
}
function __select_field(sig, options, attrs) {
  const now = sig.get(), v = __htEl("select", __htAttrs(attrs, "value"), options.map((o) => __htEl("option", o === now ? { value: o, selected: "" } : { value: o }, [__text(o)])));
  v.valueSig = sig;
  v.value = now;
  v.events = { change: [(e) => { sig.set(String(e.target.value)); }] };
  return v;
}
function __ev_value(e) { return e && e.target && "value" in e.target ? String(e.target.value ?? "") : ""; }
function __ev_checked(e) { return !!(e && e.target && e.target.checked); }
function __ev_key(e) { return e && e.key != null ? String(e.key) : ""; }
function __ev_target(e) { return e && e.target ? String(e.target.id || e.target.name || "") : ""; }
function __ev_prevent(e) { if (e && typeof e.preventDefault === "function") e.preventDefault(); return null; }

// ---- scoped CSS + global style tag ----
function __style(css) { return __htEl("style", { "data-ht-style": __htHash(css) }, [__htTextV(css)]); }
function __scoped(scope, css, children) {
  return [__style(__htScopeCss(scope, css)), __htEl("div", { class: __htScopeClass(scope), "data-ht-scope": scope }, children)];
}

// ---- router ----
var __rRouterMode = "auto";
var __rRouteTick = new __HtSignal(0);
var __rRouterEvents = false;
function __htEffectiveMode() {
  if (__rRouterMode === "hash" || __rRouterMode === "history") return __rRouterMode;
  if (typeof document === "undefined") return "history";
  if (typeof location !== "undefined" && location.protocol === "file:") return "hash";
  return "history";
}
function __route_path() {
  if (typeof document === "undefined") {
    return __ui.ssrPath ?? (__env("HATTELE_PATH") || "/");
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
function __router_mode(mode) {
  var m = String(mode);
  __rRouterMode = (m === "history" || m === "hash") ? m : "auto";
  __htInitRouterEvents();
  return null;
}
function __route(pattern, renderFn) {
  if (typeof renderFn !== "function") throw new Error("route() expects a render closure");
  return { $ht: "route", pattern: String(pattern), render: renderFn };
}
function __router(routes) {
  __htInitRouterEvents();
  var path = __route_path();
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
  return __htEl("div", { class: "ht-not-found" }, [__text("404: " + path)]);
}
function __navigate(to) {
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
function __link(to, attrs, children) {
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
    __navigate(t);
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
          return isJson ? r.text().then(function (t) { return __json_parse(t); }) : r.text().then(function (t) { return __variant("Ok", t); });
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
function __query_fetch(method, url, body) { return __htUseQuery(method, url, false, body); }
function __query_json(url) { return __htUseQuery("GET", url, true, ""); }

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
  if (!__isVoid(v.tag)) {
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
  if (__isVoid(newV.tag)) return el;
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
  if (!__isVoid(v.tag)) __htHydrateChildren(existing, v.children || []);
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
function __htSsrNode(v) {
  if (!v) return "";
  if (v.t === 0) return __escape(v.s);
  var tag = v.tag;
  var html = "<" + tag;
  var props = v.props || {};
  for (var k in props) {
    if (!Object.prototype.hasOwnProperty.call(props, k)) continue;
    var val = props[k];
    if (val === null || val === undefined || val === false) continue;
    if (val === true) val = "";
    html += " " + k + "=\"" + __escape(val) + "\"";
  }
  if (v.valueSig && tag !== "select") html += " value=\"" + __escape(v.value) + "\"";
  if (v.checked !== undefined && v.checked) html += " checked=\"\"";
  html += ">";
  if (__isVoid(tag)) return html;
  if (tag.toLowerCase() === "style") html += __cssText(v.children.map(function (c) { return c.t === 0 ? c.s : ""; }).join(""));
  else for (var c of v.children) html += __htSsrNode(c);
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
function __render_to_string(fn) { return __htRenderToStringWithPath(fn, __route_path()); }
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
    globalThis.__hatteleSSRRoot = rootFn;
    globalThis.__hatteleSsrRender = __htSsrRender;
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
function __mount(sel, rootFn) { return __htStartApp(sel, rootFn, false); }
function __hydrate(sel, rootFn) { return __htStartApp(sel, rootFn, true); }
/** For a page server that loads the program: the HTML of what it has mounted. */
function __htSsrRender(path) {
  var root = globalThis.__hatteleSSRRoot;
  return typeof root === "function" ? __htRenderToStringWithPath(root, path == null ? "/" : String(path)) : "";
}

function __idx(o, i) {
  if (o instanceof Map) { if (!o.has(i)) throw new Error("no entry found for key " + __disp(i)); return o.get(i); }
  if (typeof o !== "string") { if (i >= 0 && i < o.length) return o[i]; throw new Error("index out of bounds: the len is " + o.length + " but the index is " + i); }
  const at = __place(o, i);
  if (at < 0) throw new Error("index out of bounds: the len is " + __str_len(o) + " but the index is " + i);
  return String.fromCodePoint(o.codePointAt(at));
}
function __setIdx(o, i, v) {
  if (o instanceof Map) o.set(i, v);
  else if (i >= 0 && i < o.length) o[i] = v;
  else throw new Error("index out of bounds: the len is " + o.length + " but the index is " + i);
}
function __range(lo, hi, incl) {
  if (hi === null) throw new Error("open-ended range cannot be materialized as a collection");
  const end = incl ? hi : hi - 1;
  const out = [];
  if (end - lo > 10000000) throw new Error("range is too large to materialize");
  for (let i = lo; i <= end; i++) out.push(i);
  return out;
}
function __count(n) { if (n < 0) throw new Error("repeat count must be non-negative"); return n; }
function __repeat(e, n) {
  const out = new Array(__count(n));
  if (typeof e !== "object" || e === null) return out.fill(e);
  for (let i = 0; i < n; i++) out[i] = __clone(e);
  return out;
}
/** A built-in method where only the value tells its type. */
function __by(table, name, v, ...args) { return v !== null && typeof v === "object" && v.$ht ? v[name](...args) : table[__kind(v)](v, ...args); }
function __fit(v, lo, hi, ty) {
  if (v < lo || v > hi) { if (typeof v === "number") throw new Error("overflow: " + v + " does not fit in " + ty); }
  if (typeof v === "object" && v !== null) for (const x of Array.isArray(v) ? v : v.$v === "Some" ? v.a : []) __fit(x, lo, hi, ty);
  return v;
}
/** Numbers or text, where only the value tells: below, at or above 0, and NaN next to a NaN. */
function __rel(a, b) { return typeof a === "string" ? __cmpStr(a, b) : a < b ? -1 : a > b ? 1 : a === b ? 0 : NaN; }
function __band(a, b) { return Number(BigInt(Math.trunc(a)) & BigInt(Math.trunc(b))); }
function __bor(a, b) { return Number(BigInt(Math.trunc(a)) | BigInt(Math.trunc(b))); }
function __bxor(a, b) { return Number(BigInt(Math.trunc(a)) ^ BigInt(Math.trunc(b))); }
function __shl(a, b) { if (b < 0 || b >= 64) throw new Error("shift amount out of range [0, 64)"); const r = BigInt(Math.trunc(a)) << BigInt(Math.trunc(b)); const m = 1n << 54n; let w = ((r % m) + m) % m; if (w >= (1n << 53n)) w -= m; return Number(w); }
function __shr(a, b) { if (b < 0 || b >= 64) throw new Error("shift amount out of range [0, 64)"); return Number(BigInt(Math.trunc(a)) >> BigInt(Math.trunc(b))); }
function __unsigned(n) { return n < 0 ? n + 9007199254740992 : n; }
function __char(n) { if (n >= 0 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff)) return String.fromCodePoint(n); throw new Error(n + " is not a char"); }
`;

/** Where the value of an expression goes: out of the function, nowhere, or into a variable. */
type Dest = { k: "return" } | { k: "drop" } | { k: "set"; js: string };
const RETURN: Dest = { k: "return" }, DROP: Dest = { k: "drop" };
/** `params`: what a tail call to the same function assigns before it starts over at `label`. */
interface FnCtx { node: any; params: string[]; label: string | null }
interface LoopCtx { label: string; dest: Dest | null }

/** JS text whose value no later statement can change: a literal or a temporary. */
const STABLE = /^(-?\d[\d.]*(e[+-]?\d+)?|true|false|null|"([^"\\]|\\.)*"|__t\d+)$/;
/** JS text that is cheap to write more than once. */
const ATOM = /^(-?\d[\d.]*|[A-Za-z_$][\w$]*)$/;
const LEAVES = /^(return|break|continue|throw)\b/;
const raw = (js: string) => ({ k: "js", js });
/** Built-in methods that are one JS expression; `v` can stand before a dot. */
const SHORT: Record<string, (v: string, ...args: string[]) => string> = {
  "Vec.len": (v) => `${v}.length`,
  "Vec.is_empty": (v) => `(${v}.length === 0)`,
  "Vec.iter": (v) => `${v}.slice()`,
  "Vec.map": (v, f) => `${v}.map(${f})`,
  "Vec.filter": (v, f) => `${v}.filter(${f})`,
  "Vec.any": (v, f) => `${v}.some(${f})`,
  "Vec.all": (v, f) => `${v}.every(${f})`,
  "int.abs": (v) => `Math.abs(${v})`,
  "int.min": (v, x) => `Math.min(${v}, ${x})`,
  "int.max": (v, x) => `Math.max(${v}, ${x})`,
  "float.abs": (v) => `Math.abs(${v})`,
  "float.floor": (v) => `Math.floor(${v})`,
  "float.ceil": (v) => `Math.ceil(${v})`,
  "float.sqrt": (v) => `Math.sqrt(${v})`,
  "int.sqrt": (v) => `Math.sqrt(${v})`,
};
const isVec = (ty: string) => baseType(ty) === "Vec" || ty.startsWith("[");
const sanitize = (s: string) => s.replace(/[^\p{ID_Continue}$]/gu, "_");
const ind = (lines: string[]) => lines.map((l) => (l.length ? "  " + l : l));
const has = (x: any, test: (n: any) => boolean): boolean => !!x && typeof x === "object" && (Array.isArray(x) ? x.some((y) => has(y, test)) : (!!x.k && test(x)) || Object.keys(x).some((k) => k !== "sp" && k.charCodeAt(0) !== 95 && has(x[k], test)));

/** The declarations of the runtime by name. */
let declarations: Map<string, string> | undefined;
/** The part of the runtime that a program uses: what it names, what that names, and so on. */
function runtime(program: string): string {
  declarations ??= new Map((COMMON + PRELUDE).split(/\n(?=[a-z/])/).filter((js) => /^[a-z]/.test(js)).map((js) => [/__\w+/.exec(js)![0], js.trimEnd()]));
  const used = new Set<string>(), todo = [program];
  for (const js of todo) for (const [name] of js.matchAll(/__\w+/g)) if (declarations.has(name) && !used.has(name)) { used.add(name); todo.push(declarations.get(name)!); }
  return [...declarations].filter(([name]) => used.has(name)).map(([, js]) => js.replace(/^ *\/\/.*\n/gm, "")).join("\n");
}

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

/**
 * Statements go to `out`; an expression becomes JS text that is used right after the
 * statements it needed. So `break`, `continue`, `return` and `?` are plain JS jumps
 * wherever they stand, and operands still run from left to right.
 */
class Transpiler {
  out: string[] = [];
  /** JS names of variables that never change. */
  fixed = new Set<string>();
  scopes: Map<string, string>[] = [];
  fnCtxs: FnCtx[] = [];
  loopStack: LoopCtx[] = [];
  uid = 0;
  tmp = 0;
  lbl = 0;
  fnByNode = new Map<any, string>();
  private names = new Set<string>();
  fnList: { node: any; jsName: string; owner: string }[] = [];
  /** Methods that are chosen by the value at run time: of a trait value, and built-in ones by the types they can have. */
  chosen = new Set<string>();
  chosenBuiltins = new Map<string, Map<string, string>>();
  mainJs: string | null = null;
  mainParams = 0;

  constructor(public program: any, public checker: any, public opts?: { sourceName?: string; sourceMap?: boolean; library?: boolean }) {
    this.collectFns(program.items ?? []);
  }

  collectFns(items: any[]) {
    for (const item of items) {
      if (item.k === "fn" && item.body) this.regFn(item, item._ns ?? "");
      else if (item.k === "impl" || item.k === "trait") {
        const owner = item.k === "impl" ? baseType(typeStr(item.forType)) : item.name;
        for (const sub of item.items) if (sub.k === "fn" && sub.body) this.regFn(sub, owner);
      }
    }
  }

  regFn(node: any, owner: string) {
    const jsName = unique(owner ? `h$${sanitize(owner)}$${sanitize(node.name)}` : `h$${sanitize(node.name)}`, this.names);
    this.names.add(jsName);
    this.fnByNode.set(node, jsName);
    this.fnList.push({ node, jsName, owner });
    if (!owner && node.name === "main") { this.mainJs = jsName; this.mainParams = (node.params ?? []).length; }
  }

  emit(): string {
    lower(this.program, this.checker);
    const parts: string[] = [];
    for (const f of this.fnList) parts.push(this.genFn(f.node, f.jsName));
    const methods = [...methodTable(this.program.items, this.checker)].map(([key, node]) => [...key.split("::"), this.fnByNode.get(node)!]);
    for (const name of this.chosen) parts.push(`const __m$${sanitize(name)} = { ${methods.filter((m) => m[1] === name).map(([type, , js]) => `${JSON.stringify(type)}: ${js}`).join(", ")} };`);
    for (const [name, table] of this.chosenBuiltins) parts.push(`const __b$${name} = { ${[...table].map(([kind, fn]) => `${kind}: ${fn}`).join(", ")} };`);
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
      parts.push(`try { ${this.mainJs}(${callArgs}); } catch (__e) { __fatal(__e); }`);
    }
    let out = parts.join("\n\n") + "\n";
    out = runtime(out) + "\n\n" + out;
    if (this.opts?.sourceMap !== false) {
      out += buildSourceMap(out, this.opts?.sourceName ?? "input.ht") + "\n";
    }
    return out;
  }

  temp(): string { return `__t${this.tmp++}`; }
  label(): string { return `__loop${this.lbl++}`; }
  pushScope() { this.scopes.push(new Map()); }
  popScope() { this.scopes.pop(); }
  declare(name: string, fixed = false): string {
    const js = `v$${sanitize(name)}$${this.uid++}`;
    this.scopes[this.scopes.length - 1].set(name, js);
    if (fixed) this.fixed.add(js);
    return js;
  }
  lookup(name: string): string {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const v = this.scopes[i].get(name);
      if (v) return v;
    }
    throw new Error(`internal: \`${name}\` is not a variable here`);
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

  put(...lines: string[]) { for (const l of lines) this.out.push(l); }
  /** The statements `f` writes. */
  lines(f: () => void): string[] {
    const saved = this.out;
    this.out = [];
    f();
    const r = this.out;
    this.out = saved;
    return r;
  }
  hold(js: string): string {
    if (STABLE.test(js)) return js;
    const t = this.temp();
    this.put(`const ${t} = ${js};`);
    return t;
  }
  /** Values from left to right. When one needs statements, the ones before it are kept first. */
  operands(list: any[]): string[] {
    const js: string[] = [];
    for (const e of list) {
      const at = this.out.length, v = this.genExpr(e);
      if (this.out.length > at) {
        const keep: string[] = [];
        js.forEach((x, i) => {
          if (STABLE.test(x) || this.fixed.has(x)) return;
          js[i] = this.temp();
          keep.push(`const ${js[i]} = ${x};`);
        });
        this.out.splice(at, 0, ...keep);
      }
      js.push(v);
    }
    return js;
  }

  genFn(node: any, jsName: string): string {
    const saved = { scopes: this.scopes, loops: this.loopStack };
    this.scopes = [new Map()];
    this.loopStack = [];
    const names: string[] = (node.params ?? []).map((p: any, i: number) => this.declare(p.selfKind ? "self" : p.name === "_" ? `_${i}` : p.name, !p.mut));
    const label = tailCalls(node) ? this.label() : null;
    // A closure keeps the variables of its own round of the tail-call loop.
    const params = label && has(node.body, (n) => n.k === "closure" || n.k === "asyncblock") ? names.map(() => this.temp()) : names;
    this.fnCtxs.push({ node, params, label });
    let body = this.lines(() => this.into(node.body, RETURN));
    this.fnCtxs.pop();
    this.scopes = saved.scopes;
    this.loopStack = saved.loops;
    if (label) {
      const own = params === names ? [] : names.map((n, i) => `let ${n} = ${params[i]};`);
      body = [`${label}: while (true) {`, ...ind([...own, ...body, ...(LEAVES.test(body[body.length - 1] ?? "") ? [] : ["return null;"])]), "}"];
    }
    return [`${node.async || this.bodyNeedsAsync(node.body) ? "async " : ""}function ${jsName}(${params.join(", ")}) {`, ...ind(body), "}"].join("\n");
  }

  /** Run `e` and send its value to `dest`. */
  into(e: any, dest: Dest) {
    switch (e.k) {
      case "block": return this.block(e, dest);
      case "if": return this.ifInto(e, dest);
      case "match": return this.matchInto(e, dest);
      case "while": case "loop": case "for": return this.loopInto(e, dest);
      case "return": case "break": case "continue": this.genExpr(e); return;
    }
    const ctx = this.fnCtxs[this.fnCtxs.length - 1];
    if (dest.k === "return" && ctx?.label && (e.k === "call" || e.k === "method") && e._sig?.node === ctx.node) {
      const args = this.operands(e.k === "method" ? [e.obj, ...e.args] : e.args);
      const next = args.map((a) => this.hold(a));
      next.forEach((a, i) => { if (a !== ctx.params[i]) this.put(`${ctx.params[i]} = ${a};`); });
      this.put(`continue ${ctx.label};`);
      return;
    }
    this.give(this.genExpr(e), dest);
  }
  give(js: string, dest: Dest) {
    if (dest.k === "return") this.put(`return ${js};`);
    else if (dest.k === "set") this.put(`${dest.js} = ${js};`);
    else if (!ATOM.test(js) && !STABLE.test(js)) this.put(js.startsWith("{") ? `(${js});` : `${js};`);
  }

  block(b: any, dest: Dest) {
    this.pushScope();
    for (const st of b.stmts) this.genStmt(st);
    if (b.tail) this.into(b.tail, dest);
    else if (dest.k !== "drop" && !info(b).never) this.give("null", dest);
    this.popScope();
  }

  genStmt(st: any) {
    if (st.sp?.line) this.put(`//hattele:${st.sp.line}`);
    if (st.k === "let") this.genLet(st);
    else this.into(st.expr, DROP);
  }
  genLet(st: any) {
    const p = st.pat;
    // `let (a, b) = (x, y)` needs no tuple
    if (p.k === "ptuple" && st.init?.k === "tuple") {
      const vs = this.operands(st.init.elems);
      const names = p.elems.length > 1 ? vs.map((v: string) => this.hold(v)) : vs;
      p.elems.forEach((x: any, i: number) => this.bind(x, names[i]));
      return;
    }
    const v = st.init ? this.genExpr(st.init) : "null";
    if (p.k === "pwild") this.give(v, DROP);
    else this.bind(p, p.k === "pname" ? v : this.hold(v));
  }

  ifInto(e: any, dest: Dest) {
    const c = this.genExpr(e.cond);
    const a = this.lines(() => this.into(e.then, dest));
    const b = e.els ? this.lines(() => this.into(e.els, dest)) : dest.k === "drop" ? [] : this.lines(() => this.give("null", dest));
    this.put(`if (${c}) {`, ...ind(a));
    if (e.els?.k === "if" && b[0]?.startsWith("if (")) { this.put(`} else ${b[0]}`, ...b.slice(1)); return; }
    if (b.length) this.put("} else {", ...ind(b));
    this.put("}");
  }

  loopInto(e: any, dest: Dest) {
    const label = this.label();
    const body = (scope: () => void) => {
      this.loopStack.push({ label, dest: e.k === "loop" ? dest : null });
      const r = ind(this.lines(() => { this.pushScope(); scope(); this.into(e.body, DROP); this.popScope(); }));
      this.loopStack.pop();
      return r;
    };
    if (e.k === "loop") { this.put(`${label}: while (true) {`, ...body(() => {}), "}"); return; }
    if (e.k === "while") {
      let c = "";
      const before = this.lines(() => { c = this.genExpr(e.cond); });
      if (before.length) this.put(`${label}: while (true) {`, ...ind([...before, `if (!${c}) break;`]), ...body(() => {}), "}");
      else this.put(`${label}: while (${c}) {`, ...body(() => {}), "}");
    } else if (e.iter.k === "range") {
      const [lo, hi] = this.operands([e.iter.lo, e.iter.hi ?? raw("Infinity")]), start = this.hold(lo), end = this.hold(hi);
      let head = "";
      const inner = body(() => {
        // each round has its own copy of a `let` in the head of a JS loop
        const plain = e.pat.k === "pname" && !e.pat.mut;
        const i = plain ? this.declare(e.pat.name, true) : this.temp();
        if (!plain) this.bind(e.pat, i);
        head = `${label}: for (let ${i} = ${start}; ${i} ${e.iter.incl ? "<=" : "<"} ${end}; ${i}++) {`;
      });
      this.put(head, ...inner, "}");
    } else {
      const ty: string = e.iter._ty ?? "unknown", list = this.hold(this.genExpr(e.iter)), i = this.temp(), items = isVec(ty) ? list : this.hold(`__items(${list})`), x = this.temp();
      if (baseType(ty) === "HashSet") this.put(`${label}: for (const ${x} of ${items}) {`, ...body(() => this.bind(e.pat, x)), "}");
      else this.put(`${label}: for (let ${i} = 0; ${i} < ${items}.length; ${i}++) {`, `  const ${x} = ${items}[${i}];`, ...body(() => this.bind(e.pat, x)), "}");
    }
    if (dest.k !== "drop") this.give("null", dest);
  }

  /** The arms in order; a guard that says no goes on to the next alternative, or to the next arm. */
  matchInto(e: any, dest: Dest) {
    const v0 = this.genExpr(e.scrut), v = this.fixed.has(v0) ? v0 : this.hold(v0);
    const label = e.arms.some((a: any) => a.guard) ? this.label() : null;
    let done = false;
    const arms: { test: string; before: string[]; body: string[] }[] = [];
    for (const arm of e.arms) {
      if (done) break; // an arm that takes everything stands before it
      this.pushScope();
      const { guard, pats } = arm, names: string[] = [], or = pats.length > 1;
      if (or) bindings(pats[0], (n) => { names.push(n); });
      const vars = names.map((n) => this.declare(n));
      // every alternative fills the same variables
      const found: string[] = pats.map((p: any) => {
        const set = or ? this.reads(p, v).map(([n, js]) => `(${vars[names.indexOf(n)]} = ${js}, true)`) : [], all = [...this.tests(p, v), ...set];
        return or && all.length > 1 ? `(${all.join(" && ")})` : all.join(" && ") || "true";
      });
      const run = () => { this.into(arm.body, dest); if (label && !info(arm.body).never) this.put(`break ${label};`); };
      const out = { test: found.join(" || "), before: vars.length ? [`let ${vars.join(", ")};`] : [], body: [] as string[] };
      if (guard && or && (names.length || info(guard).acts)) {
        const ok = out.test = this.temp();
        out.before.push(`let ${ok} = false;`);
        found.forEach((t, i) => out.before.push(`if (${i ? `!${ok} && ` : ""}${t}) {`, ...ind(this.lines(() => { const g = this.genExpr(guard); this.put(`${ok} = ${g};`); })), "}"));
        out.body = this.lines(run);
      } else {
        out.body = this.lines(() => {
          if (!or) this.bind(pats[0], v);
          if (!guard) return run();
          const g = this.genExpr(guard);
          this.put(`if (${g}) {`, ...ind(this.lines(run)), "}");
        });
      }
      this.popScope();
      done = out.test === "true" && !guard;
      arms.push(out);
    }
    const open = !done;
    if (label) {
      this.put(`${label}: {`);
      for (const a of arms) this.put(...ind([...a.before, `if (${a.test}) {`, ...ind(a.body), "}"]));
      this.put(...(open ? ["  __unmatched();"] : []), "}");
      return;
    }
    for (const a of arms) this.put(...a.before);
    arms.forEach((a: any, i: number) => this.put(i ? (a.test === "true" ? "} else {" : `} else if (${a.test}) {`) : `if (${a.test}) {`, ...ind(a.body)));
    this.put(open ? "} else __unmatched();" : "}");
  }

  /** The parts of `v` a pattern looks into. */
  parts(p: any, v: string): [any, string][] {
    switch (p.k) {
      case "ptuple": return p.elems.map((x: any, i: number) => [x, `${v}[${i}]`]);
      case "pstruct": return p.fields.map((f: any) => [f.pat, v + this.member(p.variant ? fieldKey(f.name) : f.name)]);
      case "pvariant": return p.args.map((x: any, i: number) => [x, `${v}.a[${i}]`]);
      default: return [];
    }
  }
  /** What has to be true for `v` to match, outside in. */
  tests(p: any, v: string): string[] {
    const variant = p.k === "pvariant" ? p.name : p.k === "pstruct" ? p.variant : null;
    if (p.k === "plit") return [`${v} === ${this.genLit(p.v, p.litKind)}`];
    if (p.k === "prange") {
      const at = p.litKind === "char" ? `${v}.codePointAt(0)` : v, end = (x: any) => (p.litKind === "char" ? String(x.codePointAt(0)) : this.genLit(x, p.litKind));
      return [`${at} >= ${end(p.lo)}`, `${at} ${p.incl ? "<=" : "<"} ${end(p.hi)}`];
    }
    return [...(variant ? [`${v}.$v === ${JSON.stringify(variant)}`] : []), ...this.parts(p, v).flatMap(([x, at]) => this.tests(x, at))];
  }
  /** The names a pattern gives to parts of `v`. */
  reads(p: any, v: string): [string, string, boolean][] {
    if (p.k === "pname") return [[p.name, v, !!p.mut]];
    return this.parts(p, v).flatMap(([x, at]) => this.reads(x, at));
  }
  bind(p: any, v: string) {
    for (const [name, js, mut] of this.reads(p, v)) this.put(`${mut ? "let" : "const"} ${this.declare(name, !mut)} = ${js};`);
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
    switch (e.k) {
      case "js": return e.js;
      case "lit": return this.genLit(e.v, e.litKind);
      case "name": return this.lookup(e.name);
      case "fnref": return this.fnByNode.get(e.node)!;
      case "unary": {
        const v = this.genExpr(e.expr);
        if (e.op === "~") return `(-1 - ${v})`;
        if (e.op === "-" && e.expr?.k !== "lit" && narrowInt(e._ty)) return this.fitInt(e._ty, "-", "0", v);
        return `(${e.op}${v})`;
      }
      case "cast": {
        const v = this.genExpr(e.expr), ty = typeStr(e.ty), t = fitTarget(ty), r = INT_RANGES[t];
        if (e._checked) return `__fit(${v}, ${r.lo}, ${r.hi}, ${JSON.stringify(t)})`;
        if (e.from === "same") return v;
        if (e.from === "other") return `__disp(${v})`;
        if (ty === "char") return `__char(${v})`;
        if (e.from === "float") return `__nearest(${v}, ${r.lo}, ${r.hi})`;
        if (e.from === "bool") return `(${v} ? 1 : 0)`;
        // `+ 0`: an integer zero has no sign, a JS one may (`-4 % 2`)
        if (!r) return `(${v} + 0)`;
        // Bit operators are exact on the whole ±2^53 range and stay in the JIT's integer path.
        const n = e.from === "char" ? `${this.place(v)}.codePointAt(0)` : v;
        const suffix = ({ i32: " | 0", u32: " >>> 0", i16: " << 16 >> 16", u16: " & 65535", i8: " << 24 >> 24", u8: " & 255" } as Record<string, string>)[ty];
        return suffix ? `(${n}${suffix})` : e.from === "int" ? `__unsigned(${n})` : n;
      }
      case "binary": return this.genBinary(e);
      case "assign": this.genAssign(e); return "null";
      case "call": return this.genCall(e);
      case "method": return this.genMethod(e);
      case "field": return `${this.place(this.genExpr(e.obj))}${this.member(e.name)}`;
      case "index": {
        const [o, i] = this.operands([e.obj, e.idx]);
        return this.at(e.obj?._ty ?? "unknown", o, i);
      }
      case "tuple": case "array": return `[${this.operands(e.elems).join(", ")}]`;
      case "arrayrepeat": return `__repeat(${this.operands([e.elem, e.count]).join(", ")})`;
      case "range": return `__range(${this.operands([e.lo, e.hi ?? raw("null")]).join(", ")}, ${e.incl ? 1 : 0})`;
      case "struct": return `{$t: ${JSON.stringify(e.name)}${this.fields(e.fields)}}`;
      case "variant": return e.fields ? `{$v: ${JSON.stringify(e.name)}, a: []${this.fields(e.fields, fieldKey)}}` : `{$v: ${JSON.stringify(e.name)}, a: [${this.operands(e.args).join(", ")}]}`;
      case "block": {
        this.pushScope();
        for (const st of e.stmts) this.genStmt(st);
        const v = e.tail ? this.genExpr(e.tail) : "null";
        this.popScope();
        return v;
      }
      case "if": {
        const c = this.genExpr(e.cond);
        let a = "null", b = "null";
        const before = this.lines(() => { a = this.genExpr(e.then); }), other = this.lines(() => { if (e.els) b = this.genExpr(e.els); });
        if (!before.length && !other.length) return `(${c} ? ${a} : ${b})`;
        const t = this.temp(), set = (x: any, js: string) => (x && info(x).never ? [] : [`${t} = ${js};`]);
        this.put(`let ${t};`, `if (${c}) {`, ...ind([...before, ...set(e.then, a)]), "} else {", ...ind([...other, ...set(e.els, b)]), "}");
        return t;
      }
      case "match": case "while": case "loop": case "for": {
        const t = this.temp();
        this.put(`let ${t};`);
        this.into(e, { k: "set", js: t });
        return t;
      }
      case "asyncblock": return `${this.genExpr({ ...e.fn, async: true })}()`;
      case "closure": {
        const saved = { loops: this.loopStack, fns: this.fnCtxs };
        this.loopStack = [];
        this.fnCtxs = [];
        this.pushScope();
        const params = e.params.map((p: any, i: number) => this.declare(p.name === "_" ? `_${i}` : p.name));
        const body = this.lines(() => this.into(e.body, RETURN));
        this.popScope();
        this.loopStack = saved.loops;
        this.fnCtxs = saved.fns;
        const head = `${e.async || this.bodyNeedsAsync(e.body) ? "async " : ""}(${params.join(", ")}) => `;
        return body.length === 1 && body[0].startsWith("return ") ? `(${head}(${body[0].slice(7, -1)}))` : `(${head}{\n${ind(body).join("\n")}\n})`;
      }
      case "macro": return this.genMacro(e);
      case "debug": return "null";
      case "try": {
        const v = this.hold(this.genExpr(e.expr)), b = baseType(e.expr?._ty ?? "unknown");
        this.put(`if (${b === "Result" ? `${v}.$v === "Err"` : b === "Option" ? `${v}.$v === "None"` : `${v}.$v === "Err" || ${v}.$v === "None"`}) return ${v};`);
        return `${v}.a[0]`;
      }
      case "await": return `(await ${this.genExpr(e.expr)})`;
      case "return": this.into(e.value ?? raw("null"), RETURN); return "null";
      case "break": case "continue": {
        const l = this.loopStack[this.loopStack.length - 1];
        if (!l) throw new Error(`internal: ${e.k} outside a loop`);
        if (e.k === "break" && l.dest) this.into(e.value ?? raw("null"), l.dest);
        else if (e.value) this.into(e.value, DROP);
        this.put(`${e.k} ${l.label};`);
        return "null";
      }
      default: throw new Error(`internal: the JS backend does not know \`${e.k}\``);
    }
  }

  /** Text that can stand before `.` or `[`. */
  place(js: string): string { return /^[A-Za-z_$(\["]/.test(js) && !/^(async |await |function )/.test(js) ? js : `(${js})`; }
  member(name: string): string { return /^\d+$/.test(name) ? `[${name}]` : /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? `.${name}` : `[${JSON.stringify(name)}]`; }
  /** One element of a collection, with its bounds check in line for a `Vec`. */
  at(ty: string, o: string, i: string): string {
    if (!isVec(ty)) return `__idx(${o}, ${i})`;
    if (!ATOM.test(o) || !ATOM.test(i)) {
      if (!ATOM.test(o)) o = this.hold(o); else if (!ATOM.test(i) && !this.fixed.has(o) && !STABLE.test(o)) o = this.hold(o);
      if (!ATOM.test(i)) i = this.hold(i);
    }
    return `(${i} >= 0 && ${i} < ${o}.length ? ${o}[${i}] : __idx(${o}, ${i}))`;
  }

  genBinary(e: any): string {
    if (e.op === "&&" || e.op === "||") {
      const l = this.genExpr(e.l);
      let r = "";
      const before = this.lines(() => { r = this.genExpr(e.r); });
      if (!before.length) return `(${l} ${e.op} ${r})`;
      const t = this.temp();
      this.put(`let ${t} = ${l};`, `if (${e.op === "&&" ? "" : "!"}${t}) {`, ...ind([...before, `${t} = ${r};`]), "}");
      return t;
    }
    const [l, r] = this.operands([e.l, e.r]), kinds = [e.l, e.r].map((x) => family(x._ty ?? "unknown"));
    const some = (...of: string[]) => kinds.some((k) => of.includes(k));
    switch (e.op) {
      case "==": return some("int", "float", "bool", "str", "char") ? `(${l} === ${r})` : `__eq(${l}, ${r})`;
      case "!=": return some("int", "float", "bool", "str", "char") ? `(${l} !== ${r})` : `!__eq(${l}, ${r})`;
      case "<": case "<=": case ">": case ">=":
        return some("int", "float") ? `(${l} ${e.op} ${r})` : `(${some("str", "char") ? "__cmpStr" : "__rel"}(${l}, ${r}) ${e.op} 0)`;
      default: return this.arith(e.op, l, r, e._ty);
    }
  }
  /** `l op r` with a result of type `ty`. */
  arith(op: string, l: string, r: string, ty: unknown): string {
    const kind = family(String(ty ?? "unknown"));
    switch (op) {
      case "/": case "%": {
        const js = op === "/" && kind !== "float" ? `Math.trunc(${l} / ${r})` : `(${l} ${op} ${r})`, call = `${op === "/" ? "__quotient" : "__remainder"}(${l}, ${r})`;
        if (kind === "float" || /^-?[1-9]\d*$/.test(r)) return js;
        return ATOM.test(l) && ATOM.test(r) ? `(${r} === 0 ? ${call} : ${js})` : call;
      }
      case "&": return `__band(${l}, ${r})`;
      case "|": return `__bor(${l}, ${r})`;
      case "^": return `__bxor(${l}, ${r})`;
      case "<<": case ">>": return narrowInt(ty) ? this.fitInt(ty, op, l, r) : `${op === "<<" ? "__shl" : "__shr"}(${l}, ${r})`;
      default: return kind === "int" ? this.fitInt(ty, op, l, r) : `(${l} ${op} ${r})`;
    }
  }

  genAssign(e: any) {
    const t = e.target, plain = e.op === "=";
    /** `x op= v` reads `x` before it computes `v`. */
    const update = (at: string) => { const [cur, val] = this.operands([raw(at), e.value]); return this.arith(e.op.slice(0, -1), cur, val, t._ty); };
    if (t.k === "name") {
      const js = this.lookup(t.name);
      this.put(`${js} = ${plain ? this.genExpr(e.value) : update(js)};`);
    } else if (t.k === "field") {
      if (plain) {
        const [o, v] = this.operands([t.obj, e.value]);
        this.put(`${this.place(o)}${this.member(t.name)} = ${v};`);
      } else {
        const o = this.hold(this.genExpr(t.obj)), at = o + this.member(t.name);
        this.put(`${at} = ${update(at)};`);
      }
    } else if (t.k === "index") {
      const oty: string = t.obj?._ty ?? "unknown";
      let [o, i, v] = plain ? this.operands([t.obj, t.idx, e.value]) : [...this.operands([t.obj, t.idx]), ""];
      if (!isVec(oty) && plain) { this.put(`__setIdx(${o}, ${i}, ${v});`); return; }
      o = this.hold(o); i = this.hold(i);
      v = this.hold(plain ? v : update(this.at(oty, o, i)));
      this.put(isVec(oty) ? `if (${i} >= 0 && ${i} < ${o}.length) ${o}[${i}] = ${v}; else __setIdx(${o}, ${i}, ${v});` : `__setIdx(${o}, ${i}, ${v});`);
    } else throw new Error(`internal: assignment to \`${t.k}\``);
  }

  fields(list: any[], key = (name: string) => name): string {
    const vs = this.operands(list.map((f) => f.value));
    return vs.map((v, i) => `, ${JSON.stringify(key(list[i].name))}: ${v}`).join("");
  }

  genCall(e: any): string {
    if (e._builtin) return this.genBuiltinCall(e.f.name, this.operands(e.args));
    const fn = this.fnByNode.get(e._sig?.node);
    if (fn) return `${fn}(${this.operands(e.args).join(", ")})`;
    const [callee, ...args] = this.operands([e.f, ...e.args]);
    return `${ATOM.test(callee) ? callee : `(${callee})`}(${args.join(", ")})`;
  }

  genBuiltinCall(name: string, args: string[]): string {
    switch (name) {
      case "map_new": return "new Map()";
      case "set_new": return "new Set()";
      case "time_ms": return "Date.now()";
      case "py_call": case "py_run": case "npm_call": {
        const { lang, fields } = FOREIGN[name];
        const c = foreignCommands(lang);
        return `__foreign(${JSON.stringify(name)}, ${JSON.stringify(c.cmds)}, ${JSON.stringify(c.args)}, ${JSON.stringify(c.env)}, { ${fields.map((f, i) => `${f}: ${args[i]}`).join(", ")} })`;
      }
      default: return `__${name}(${args.join(", ")})`;
    }
  }

  genMethod(e: any): string {
    const [obj, ...args] = this.operands([e.obj, ...e.args]);
    const fn = this.fnByNode.get(e._sig?.node);
    if (fn) return `${fn}(${[obj, ...args].join(", ")})`;
    if (e._dyn) {
      const v = this.hold(obj);
      this.chosen.add(e.name);
      return `__m$${sanitize(e.name)}[${v}.$t](${[v, ...args].join(", ")})`;
    }
    const on: string = e._on ?? "", short = SHORT[`${on}.${e.name}`], own = on ? methodFn(on, e.name) : undefined;
    if (short) return short(this.place(obj), ...args);
    if (own) return `${own}(${[obj, ...args].join(", ")})`;
    if (/^(Signal|Query|Effect)$/.test(on)) return `${this.place(obj)}.${e.name}(${args.join(", ")})`;
    // only the value tells its type; an integer and a float have the same methods here
    const found = new Map((on ? on.split("|") : [...METHOD_SIGS.keys()].filter((t) => methodFn(t, e.name))).map((t) => [kindOf(t), methodFn(t, e.name)!]));
    if (on && new Set(found.values()).size === 1) return `${[...found.values()][0]}(${[obj, ...args].join(", ")})`;
    this.chosenBuiltins.set(e.name, new Map([...(this.chosenBuiltins.get(e.name) ?? []), ...found]));
    return `__by(__b$${e.name}, ${[JSON.stringify(e.name), obj, ...args].join(", ")})`;
  }

  genMacro(e: any): string {
    const fn = { println: "__print", print: "__printRaw", eprintln: "__eprint", eprint: "__eprintRaw", format: "__fmt" }[e.name as "print"];
    return `${fn}(${this.operands(e.args).join(", ")})`;
  }
}
