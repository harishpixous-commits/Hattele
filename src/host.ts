// The built-ins that need the machine: secrets, the environment, files, programs, the network and
// databases. One text for the VM and for compiled JavaScript, like common.ts: a built-in function is
// `__<name>`, and every declaration begins a line and has one name. What the program is not allowed to
// do, and what fails, is an `Err`, or stops the program where the type has none.
//
// The text needs from its host: `__proc` (process), the modules `__fs __crypto __zlib __cp __sqlite
// __sqliteNode` or null, `__ffi()` for the module bun:ffi, `__denied(kind)` and `__errWrite(text)`.

import { common } from "./common.ts";
import { UI } from "./ui.ts";

/** What a file is, by the end of its name; `__content_type` in src/native/server.rs says the same. */
export const FILE_TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8", json: "application/json",
  map: "application/json", webmanifest: "application/manifest+json", wasm: "application/wasm",
  txt: "text/plain; charset=utf-8", md: "text/markdown; charset=utf-8", csv: "text/csv; charset=utf-8",
  xml: "application/xml", pdf: "application/pdf", zip: "application/zip", svg: "image/svg+xml", png: "image/png",
  jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif",
  ico: "image/x-icon", woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", otf: "font/otf", mp3: "audio/mpeg",
  wav: "audio/wav", ogg: "audio/ogg", mp4: "video/mp4", webm: "video/webm",
};

export const HOST = `
const __TYPES = new Map(${JSON.stringify(Object.entries(FILE_TYPES))});` + String.raw`
const __RIGHTS = { NET: "network access", FS: "filesystem access", FS_WRITE: "filesystem writes", EXEC: "process execution" };
/** Fails when the program was started without this right. */
function __allow(kind) {
  if (__denied(kind)) throw new Error("capability denied: " + __RIGHTS[kind] + " blocked");
  if (kind === "FS_WRITE") __allow("FS");
}
/** Ok of what f gives, or Err with the reason why it has failed. */
function __try(kind, f) {
  try { if (kind) __allow(kind); return __variant("Ok", f() ?? null); }
  catch (e) { return __variant("Err", e instanceof Error ? e.message : String(e)); }
}

// ---- secrets ----
function __secrets() { if (!__crypto) throw new Error("this needs the crypto module of Node or Bun"); return __crypto; }
function __sha256(data) { return __secrets().createHash("sha256").update(data).digest(); }
function __hmac(key, data) { return __secrets().createHmac("sha256", key).update(data).digest(); }
function __sha256_hex(s) { return __sha256(s).toString("hex"); }
function __hmac_sha256_hex(key, s) { return __hmac(key, s).toString("hex"); }
/** Takes the same time wherever the two differ. */
function __secure_compare(a, b) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && __secrets().timingSafeEqual(x, y);
}
function __crypto_random_hex(n) { return __secrets().randomBytes(Math.max(0, n)).toString("hex"); }
function __keygen_hex() { return __crypto_random_hex(32); }
function __uuid_v4() { return (__crypto ?? crypto).randomUUID(); }
function __pbkdf2(password, salt, rounds) { return __secrets().pbkdf2Sync(password, salt, rounds, 32, "sha256"); }
function __pbkdf2_hex(password, salt, rounds) { return __pbkdf2(password, salt, Math.max(1, rounds)).toString("hex"); }
function __password_hash(password) {
  const rounds = 210000, salt = __secrets().randomBytes(16);
  return ["pbkdf2", rounds, salt.toString("base64"), __pbkdf2(password, salt, rounds).toString("base64")].join("$");
}
function __password_verify(password, stored) {
  const parts = __passwordParts(stored);
  return !!parts && __secrets().timingSafeEqual(parts[2], __pbkdf2(password, parts[1], parts[0]));
}
function __jwtMac(secret, data) { return __hmac(secret, data).toString("base64url"); }
function __jwt_sign(secret, payload) {
  const data = __base64url_encode('{"alg":"HS256","typ":"JWT"}') + "." + __base64url_encode(payload);
  return data + "." + __jwtMac(secret, data);
}
function __jwt_verify(secret, token) {
  const at = token.lastIndexOf(".");
  return __jwtIsHs256(token) && __secure_compare(__jwtMac(secret, token.slice(0, at)), token.slice(at + 1));
}
/** The bytes of a key as keygen_hex makes it. */
function __key(hex, what) {
  if (/^[0-9a-f]{64}$/i.test(hex)) return Buffer.from(hex, "hex");
  throw new Error(what + " must be 32 bytes (64 hex chars), such as keygen_hex() gives");
}
/** The bytes that a text in base64 stands for. */
function __base64(text) { const b = __b64Bytes(text, false); if (!b) throw new Error("invalid base64"); return b; }
/** 12 random bytes, the tag of 16 bytes, then the text. */
function __aes_gcm_encrypt(key, text) {
  return __try("", () => {
    const iv = __secrets().randomBytes(12), c = __crypto.createCipheriv("aes-256-gcm", __key(key, "aes_gcm key"), iv), body = Buffer.concat([c.update(text, "utf8"), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
  });
}
function __aes_gcm_decrypt(key, text) {
  return __try("", () => {
    const data = __base64(text);
    if (data.length < 28) throw new Error("ciphertext too short");
    const d = __secrets().createDecipheriv("aes-256-gcm", __key(key, "aes_gcm key"), data.subarray(0, 12));
    d.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([d.update(data.subarray(28)), d.final()]).toString("utf8");
  });
}
// Lamport signatures: no quantum computer breaks them, since all they need is that SHA-256 cannot be
// turned around. A private key has two secrets of 32 bytes for each bit of the hash of a message, and
// the signature shows one of the two: so a key must never sign a second message.
function __lamportKey(text, count, what) {
  const key = __b64Bytes(text, false);
  if (key?.length !== count * 32) throw new Error("invalid Lamport " + what + " length");
  return key;
}
/** The piece of a key for bit i of the hash of a message. */
function __lamportPart(key, hash, i) { const at = (2 * i + (hash[i >> 3] >> (7 - (i & 7)) & 1)) * 32; return key.subarray(at, at + 32); }
function __pq_keygen(seed) {
  return __try("", () => {
    const start = __key(seed, "pq_keygen seed"), parts = [];
    for (let i = 0; i < 512; i++) parts.push(__sha256(Buffer.concat([start, Buffer.from([0, 0, i >> 8, i & 255])])));
    return Buffer.concat(parts).toString("base64");
  });
}
function __pq_public(key) {
  return __try("", () => {
    const secret = __lamportKey(key, 512, "private key"), parts = [];
    for (let i = 0; i < 512; i++) parts.push(__sha256(secret.subarray(i * 32, i * 32 + 32)));
    return Buffer.concat(parts).toString("base64");
  });
}
function __pq_sign(key, message) {
  return __try("", () => {
    const secret = __lamportKey(key, 512, "private key"), hash = __sha256(message), parts = [];
    for (let i = 0; i < 256; i++) parts.push(__lamportPart(secret, hash, i));
    return Buffer.concat(parts).toString("base64");
  });
}
function __pq_verify(key, message, signature) {
  const open = __b64Bytes(key, false), shown = __b64Bytes(signature, false), hash = __sha256(message);
  if (open?.length !== 512 * 32 || shown?.length !== 256 * 32) return false;
  let same = true;
  for (let i = 0; i < 256; i++) same = __secrets().timingSafeEqual(__sha256(shown.subarray(i * 32, i * 32 + 32)), __lamportPart(open, hash, i)) && same;
  return same;
}

// ---- environment, time, logs ----
function __env(name) { return __env_or(name, ""); }
function __env_or(name, other) { return __proc?.env?.[name] ?? other; }
/** A program can give up a right this way, but not take it back. */
function __set_env(name, value) {
  __envPair(name, value);
  const right = /^HATTELE_DENY_(\w+)$/i.exec(name);
  if (right && value !== "1" && __denied(right[1].toUpperCase())) throw new Error("set_env: a program cannot take back what " + name + " denies");
  if (__proc?.env) __proc.env[name] = value;
  return null;
}
/** Without using the processor where the host can wait. */
function __sleep_ms(ms) {
  const time = ms > 0 ? ms : 0, end = Date.now() + time;
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, time); }
  catch (e) { while (Date.now() < end) {} }
  return null;
}
function __random_i64(n) { if (n > 0) return Math.floor(Math.random() * n); throw new Error("random_i64() expects a positive integer bound"); }
function __time_ms() { return Date.now(); }
function __now_iso() { return new Date().toISOString(); }
const __LOG_LEVELS = { __proto__: null, debug: 0, info: 1, warn: 2, error: 3 };
function __log(level, msg) {
  const least = __LOG_LEVELS[__env("HATTELE_LOG_LEVEL").toLowerCase()] ?? 1;
  if (__LOG_LEVELS[level] >= least) __errWrite(JSON.stringify({ ts: __date_format_ms(Date.now()), level, msg: __disp(msg) }) + "\n");
  return null;
}
function __log_debug(msg) { return __log("debug", msg); }
function __log_info(msg) { return __log("info", msg); }
function __log_warn(msg) { return __log("warn", msg); }
function __log_error(msg) { return __log("error", msg); }

// ---- files ----
const __REASONS = { ENOENT: "no such file or directory", EACCES: "permission denied", EPERM: "permission denied", EEXIST: "it exists already", EISDIR: "it is a directory", ENOTDIR: "it is not a directory", ENOSPC: "no space is left", ERR_INVALID_ARG_VALUE: "the name is not valid" };
/** Does something with a file. The reason why it fails has the same words on every system. */
function __onFile(kind, path, f) {
  return __try(kind, () => {
    if (!__fs) throw new Error("there are no files here");
    try { if (!path) throw { code: "ENOENT" }; return f(); }
    catch (e) {
      const why = /^E(PERM|ACCES)$/.test(e.code) && __is_dir(path) ? __REASONS.EISDIR : __REASONS[e.code];
      throw why ? (path || "\"\"") + ": " + why : e;
    }
  });
}
function __read_file(path) { return __onFile("FS", path, () => __fs.readFileSync(path, "utf8")); }
function __read_bytes(path) { return __onFile("FS", path, () => Array.from(__fs.readFileSync(path))); }
function __write_file(path, text) { return __onFile("FS_WRITE", path, () => __fs.writeFileSync(path, text)); }
function __write_bytes(path, bytes) { return __onFile("FS_WRITE", path, () => __fs.writeFileSync(path, Uint8Array.from(bytes, (b) => b & 255))); }
function __append_file(path, text) { return __onFile("FS_WRITE", path, () => __fs.appendFileSync(path, text)); }
function __path_exists(path) { return !__denied("FS") && !!__fs && __fs.existsSync(path); }
function __is_dir(path) { return __path_exists(path) && __fs.statSync(path).isDirectory(); }
function __list_dir(path) { return __onFile("FS", path, () => __fs.readdirSync(path).sort(__cmpStr)); }
/** A folder that is there already is fine. It is asked for because Bun on Windows fails at one like "..". */
function __mkdir(path) { return __onFile("FS_WRITE", path, () => { if (!__is_dir(path)) __fs.mkdirSync(path, { recursive: true }); }); }
function __remove_file(path) { return __onFile("FS_WRITE", path, () => __fs.unlinkSync(path)); }
function __file_response(path) {
  if (__denied("FS")) return __respond(403, "capability denied: filesystem access blocked");
  const text = __read_file(path);
  return text.$v === "Ok" ? __response(200, text.a[0], __TYPES.get(path.slice(path.lastIndexOf(".") + 1).toLowerCase()) ?? "application/octet-stream") : __respond(404, "not found: " + path);
}
/** The file below dir, or its index.html: the page then finds out what to show for this path. */
function __static_response(dir, path) {
  const inside = path.split(/[\\/]+/).filter((part) => part !== "" && part !== "." && part !== "..").join("/"), file = __file_response(dir + "/" + (inside || "index.html"));
  if (file.status !== 404) return file;
  const index = __file_response(dir + "/index.html");
  return index.status === 404 ? __respond(404, "not found: " + path) : index;
}
function __zip() { if (!__zlib) throw new Error("this needs the zlib module of Node or Bun"); return __zlib; }
function __gzip_b64(s) { return __zip().gzipSync(s).toString("base64"); }
function __gunzip_b64(s) { return __try("", () => __zip().gunzipSync(__base64(s)).toString("utf8")); }

// ---- other programs ----
/** What a program prints. When it fails, that is the reason, or else what it says about its errors. */
function __ran(program, args, how) {
  if (!__cp) throw new Error("programs cannot be started here");
  const r = __cp.spawnSync(program, args, { encoding: "utf8", maxBuffer: 1 << 30, windowsHide: true, ...how });
  if (r.error) throw r.error.code === "ENOENT" ? "cannot start " + program : r.error;
  if (r.status !== 0) throw r.stdout || r.stderr || (r.status === null ? "stopped by " + r.signal : "exit code " + r.status);
  return r.stdout;
}
function __run_command(command) { return __try("EXEC", () => __ran(command, [], { shell: true })); }
/** Calls a library of Python or npm: foreign.ts has the program that answers. */
function __foreign(name, commands, args, env, request) {
  return __try("EXEC", () => {
    if (!__cp) throw new Error("programs cannot be started here");
    const own = __env(env), input = __json_stringify(request);
    for (const command of own ? [own] : name !== "npm_call" && __proc.platform === "win32" ? [...commands].reverse() : commands) {
      const r = __cp.spawnSync(command, args, { input, encoding: "utf8", stdio: ["pipe", "pipe", "inherit"], maxBuffer: 1 << 30, windowsHide: true }), out = r.error ? "" : r.stdout ?? "";
      if (out[0] === "O") { const v = __json_parse(out.slice(1)); if (v.$v === "Ok") return v.a[0]; throw v.a[0]; }
      if (out[0] === "E") throw out.slice(1);
    }
    throw name + ": could not run " + (own || commands.join(" or "));
  });
}

// ---- HTTP: curl waits for the answer ----
/** Only HTTP, also where an answer leads to another address. No settings of the user count, and no letter of the address has a meaning for curl. */
function __curl(url, more, input) { return __ran("curl", ["-qgsSL", "-m", "15", "--max-redirs", "20", "--proto", "=http,https", ...more, "--", __webAddress(url)], { input }); }
/** The text goes through stdin, so that it can have any size. */
function __curlSend(url, more, type, body) { __header("http", "content-type", type); return __curl(url, [...more, "-H", "content-type: " + type, "-H", "expect:", "--data-binary", "@-"], body); }
function __http_get(url) { return __try("NET", () => __curl(url, [], "")); }
function __http_post(url, body, type) { return __try("NET", () => __curlSend(url, [], type, body)); }

// ---- sockets that wait ----
let __sockets;
/** The socket functions of the system. */
function __sock() {
  if (__sockets) return __sockets;
  const ffi = __ffi();
  if (!ffi?.dlopen) throw new Error("sockets require the Bun runtime (bun:ffi synchronous sockets)");
  const win = __proc.platform === "win32", fd = win ? "u64" : "i32", int = "i32", ptr = "ptr", f = (args, returns = int) => ({ args, returns });
  const { symbols } = ffi.dlopen(win ? "ws2_32.dll" : __proc.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", {
    socket: f([int, int, int], fd), connect: f([fd, ptr, int]), bind: f([fd, ptr, int]), listen: f([fd, int]), accept: f([fd, ptr, ptr], fd), setsockopt: f([fd, int, int, ptr, int]),
    send: f([fd, ptr, int, int]), recv: f([fd, ptr, int, int]), sendto: f([fd, ptr, int, int, ptr, int]), recvfrom: f([fd, ptr, int, int, ptr, ptr]),
    ...(win ? { WSAStartup: f(["u16", ptr]), closesocket: f([fd]) } : { close: f([fd]) }),
  });
  if (win) symbols.WSAStartup(0x0202, new Uint8Array(512));
  return (__sockets = { ...symbols, win, close: win ? symbols.closesocket : symbols.close });
}
/** An IPv4 address with its port as the system wants it. */
function __address(host, port) {
  const parts = (host === "localhost" ? "127.0.0.1" : host).split("."), b = new Uint8Array(16), view = new DataView(b.buffer);
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p) && +p < 256)) throw new Error("cannot resolve host '" + host + "' on this backend (numeric IPv4 or localhost only)");
  view.setUint16(0, 2, true);
  view.setUint16(2, __port(port), false);
  b.set(parts.map(Number), 4);
  return b;
}
/** A socket for streams (type 1) or datagrams (2) as a value, once use has made it ready. */
function __open(name, type, use) {
  const s = __sock(), c = { $t: name, $ref: 1, fd: s.socket(2, type, 0) };
  if (s.win ? c.fd === 0xffffffffffffffffn : c.fd < 0) throw new Error("socket() failed");
  try { use(s, c.fd); } catch (e) { __close(c); throw e; }
  return c;
}
/** The number of an open socket. The system gives the number of a closed one to the next that opens. */
function __fd(c) { if (c.fd === undefined) throw new Error("this " + c.$t + " is closed"); return c.fd; }
function __close(c) { const fd = c.fd; c.fd = undefined; if (fd !== undefined) __sock().close(fd); }
function __dial(name, host, port) { return __open(name, 1, (s, fd) => { if (s.connect(fd, __address(host, port), 16) !== 0) throw new Error("connect failed: " + host + ":" + port); }); }
function __bind(s, fd, port, what) { if (s.bind(fd, __address("0.0.0.0", port), 16) !== 0) throw new Error(what + "bind failed on port " + port + " (already in use?)"); }
function __send(c, bytes) {
  for (let at = 0; at < bytes.length; ) { const n = __sock().send(__fd(c), bytes.subarray(at), bytes.length - at, 0); if (n <= 0) throw new Error("send failed"); at += n; }
}
/** How many bytes the program wants: 4096 when it says nothing. */
function __atMost(max) { return max < 1 ? 4096 : Math.min(max, 1 << 24); }
/** Some bytes; none when the other side has closed the connection. */
function __recv(c, max) {
  const b = new Uint8Array(__atMost(max)), n = __sock().recv(__fd(c), b, b.length, 0);
  if (n < 0) throw new Error("recv failed");
  return b.subarray(0, n);
}
function __tcp_connect(host, port) { return __try("NET", () => __dial("Tcp", host, port)); }
function __tcp_listen(port) {
  return __try("NET", () => __open("TcpListener", 1, (s, fd) => {
    // So that a server can start again at once. Windows allows that anyway: there the option lets two programs share a port.
    if (!s.win) s.setsockopt(fd, __proc.platform === "darwin" ? 0xffff : 1, __proc.platform === "darwin" ? 4 : 2, new Int32Array([1]), 4);
    __bind(s, fd, port, "");
    if (s.listen(fd, 128) !== 0) throw new Error("listen failed on port " + port);
  }));
}
function __tcp_accept(listener) {
  return __try("NET", () => {
    const s = __sock(), fd = s.accept(__fd(listener), null, null);
    if (s.win ? fd === 0xffffffffffffffffn : fd < 0) throw new Error("accept failed");
    return { $t: "Tcp", $ref: 1, fd };
  });
}
function __tcp_send(c, text) { return __try("NET", () => { const b = Buffer.from(text); __send(c, b); return b.length; }); }
function __tcp_recv(c, max) { return __try("NET", () => Buffer.from(__recv(c, max)).toString("utf8")); }
function __tcp_close(c) { if (c?.fd !== undefined) __close(c); return null; }
function __udp_bind(port) { return __try("NET", () => __open("Udp", 2, (s, fd) => __bind(s, fd, port, "udp "))); }
function __udp_send(u, host, port, text) {
  return __try("NET", () => {
    const b = Buffer.from(text);
    if (__sock().sendto(__fd(u), b, b.length, 0, __address(host, port), 16) < 0) throw new Error("udp send failed: " + host + ":" + port);
    return b.length;
  });
}
/** One packet, of which max bytes count, and who has sent it. */
function __udpRecv(u, max) {
  const b = new Uint8Array(65536), from = new Uint8Array(16), n = __sock().recvfrom(__fd(u), b, b.length, 0, from, new Int32Array([16]));
  if (n < 0) throw new Error("udp recv failed");
  return { text: Buffer.from(b.subarray(0, Math.min(n, __atMost(max)))).toString("utf8"), host: from.subarray(4, 8).join("."), port: from[2] << 8 | from[3] };
}
function __udp_recv(u, max) { return __try("NET", () => __udpRecv(u, max).text); }
function __udp_recv_from(u, max) {
  return __try("NET", () => { const r = __udpRecv(u, max); return new Map([["data", __variant("Str", r.text)], ["host", __variant("Str", r.host)], ["port", __variant("Num", r.port)]]); });
}

// ---- databases ----
function __db_open(path) {
  __allow(path === ":memory:" ? "FS" : "FS_WRITE");
  if (!__sqlite && !__sqliteNode) throw new Error("db_open() needs Bun, or Node 22 or newer");
  return { $t: "Db", $ref: 1, db: __sqlite ? new __sqlite.Database(path, { create: true, safeIntegers: true }) : new __sqliteNode.DatabaseSync(path) };
}
/** A statement for a database that is open. Bun keeps the last ones ready. */
function __sql(d, sql) { if (!d.db) throw new Error("this Db is closed"); return d.db.query ? d.db.query(sql) : d.db.prepare(sql); }
/** A value for SQLite: lists and objects as their JSON text. Node takes only a BigInt for an integer. */
function __sqlValue(v) {
  const x = __fromJson(v);
  return typeof x === "boolean" ? BigInt(x) : x !== null && typeof x === "object" ? __json_stringify(v) : Number.isSafeInteger(x) ? BigInt(x) : x;
}
/** A value from SQLite. */
function __sqlRow(row) {
  return new Map(Object.keys(row).map((name) => {
    const v = row[name];
    if (typeof v === "bigint" && !Number.isSafeInteger(Number(v))) throw new Error(v + " in column " + name + " is too large: integers are exact up to 9007199254740991");
    return [name, __toJson(v, 0)];
  }));
}
function __db_exec(d, sql) { return __try("", () => { if (!d.db) __sql(d, sql); d.db.exec(sql); }); }
function __db_run(d, sql, params = []) { return __try("", () => void __sql(d, sql).run(...params.map(__sqlValue))); }
function __db_query(d, sql) { return __db_query_p(d, sql, []); }
function __db_query_p(d, sql, params) { return __try("", () => __sql(d, sql).all(...params.map(__sqlValue)).map(__sqlRow)); }
function __db_close(d) { const db = d.db; d.db = undefined; db?.close(); return null; }
/** The next n bytes of a connection to a server. What came after them waits in buf. */
function __readExact(c, n) {
  while ((c.buf ??= new Uint8Array(0)).length < n) {
    const more = __recv(c, Math.max(4096, n - c.buf.length));
    if (!more.length) { __close(c); throw new Error("the server has closed the connection"); }
    c.buf = __concatBytes([c.buf, more]);
  }
  const out = c.buf.slice(0, n);
  c.buf = c.buf.subarray(n);
  return out;
}
function __concatBytes(parts) { return new Uint8Array(Buffer.concat(parts)); }
function __cstr(s) { return Buffer.from(s + "\0", "utf8"); }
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
function __pgSendMsg(pg, type, payload) {
  const head = new Uint8Array(5);
  head[0] = type.charCodeAt(0);
  new DataView(head.buffer).setUint32(1, payload.length + 4, false);
  __send(pg, __concatBytes([head, payload]));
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
  const pg = __dial("Pg", host, port);
  try {
    const params = __concatBytes([__cstr("user"), __cstr(user), __cstr("database"), __cstr(database), new Uint8Array([0])]);
    const body = new Uint8Array(8 + params.length);
    const dv = new DataView(body.buffer);
    dv.setUint32(0, body.length, false);
    dv.setUint32(4, 196608, false);
    body.set(params, 8);
    __send(pg, body);
    let clientNonce = "", clientFirstBare = "", authMessage = "", salted = null;
    for (;;) {
      const msg = __pgReadMsg(pg);
      if (msg.type === "R") {
        const code = new DataView(msg.payload.buffer, msg.payload.byteOffset, 4).getInt32(0, false);
        if (code === 0) continue;
        if (code === 3) { __pgSendMsg(pg, "p", __cstr(password)); continue; }
        if (code === 5) { __pgSendMsg(pg, "p", __cstr(__pgMd5Auth(password, user, msg.payload.subarray(4, 8)))); continue; }
        if (code === 10) {
          clientNonce = __crypto.randomBytes(18).toString("base64");
          const escUser = user.replace(/=/g, "=3D").replace(/,/g, "=2C");
          clientFirstBare = "n=" + escUser + ",r=" + clientNonce;
          const gs2 = "n,," + clientFirstBare;
          const lenHead = new Uint8Array(4);
          new DataView(lenHead.buffer).setInt32(0, Buffer.byteLength(gs2), false);
          __pgSendMsg(pg, "p", __concatBytes([__cstr("SCRAM-SHA-256"), lenHead, Buffer.from(gs2, "utf8")]));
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
          __pgSendMsg(pg, "p", Buffer.from(clientFinalNoProof + ",p=" + proof.toString("base64"), "utf8"));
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
        throw new Error(__pgErrText(msg.payload));
      } else if (msg.type === "Z") {
        return pg;
      }
    }
  } catch (e) { __close(pg); throw e; }
}
/** Reads the answer to a query: rows, and how many were changed. */
function __pgResults(pg) {
  let fields = [];
  const rows = [];
  let affected = 0;
  let errText = "";
  for (;;) {
    const msg = __pgReadMsg(pg);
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
function __pgQuery(pg, sql) { __pgSendMsg(pg, "Q", __cstr(sql)); return __pgResults(pg); }
function __pgInt(n, size) { const b = new Uint8Array(size), v = new DataView(b.buffer); if (size === 2) v.setInt16(0, n, false); else v.setInt32(0, n, false); return b; }
/** With values for $1, $2 ... that the server gets apart from the text. */
function __pgQueryWith(pg, sql, params) {
  const values = params.flatMap((p) => { const t = __pgParamText(p); if (t === null) return [__pgInt(-1, 4)]; const b = Buffer.from(t, "utf8"); return [__pgInt(b.length, 4), b]; });
  __pgSendMsg(pg, "P", __concatBytes([__cstr(""), __cstr(sql), __pgInt(0, 2)]));
  __pgSendMsg(pg, "B", __concatBytes([__cstr(""), __cstr(""), __pgInt(0, 2), __pgInt(params.length, 2), ...values, __pgInt(0, 2)]));
  __pgSendMsg(pg, "D", __concatBytes([Buffer.from("P"), __cstr("")]));
  __pgSendMsg(pg, "E", __concatBytes([__cstr(""), __pgInt(0, 4)]));
  __pgSendMsg(pg, "S", new Uint8Array(0));
  return __pgResults(pg);
}
function __pg_connect(s) { return __try("NET", () => { const p = __pgParams(s); return __pgConnect(p.host, p.port, p.user, p.password, p.database); }); }
function __pg_query(pg, sql) { return __try("NET", () => __pgQuery(pg, sql).rows); }
function __pg_exec(pg, sql) { return __try("NET", () => __pgQuery(pg, sql).affected); }
function __pg_query_p(pg, sql, params) { return __try("NET", () => __pgQueryWith(pg, sql, params).rows); }
function __pg_exec_p(pg, sql, params) { return __try("NET", () => __pgQueryWith(pg, sql, params).affected); }
function __pg_close(pg) { try { __pgSendMsg(pg, "X", new Uint8Array(0)); } catch (e) {} __close(pg); return null; }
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
function __mySendPacket(my, seq, payload) {
  const head = new Uint8Array(4);
  head[0] = payload.length & 0xff;
  head[1] = (payload.length >> 8) & 0xff;
  head[2] = (payload.length >> 16) & 0xff;
  head[3] = seq & 0xff;
  __send(my, __concatBytes([head, payload]));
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
  const my = __dial("My", host, port);
  try {
    const greeting = __myReadPacket(my);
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
      __mySendPacket(my, seq, __concatBytes(parts));
      return __myReadPacket(my);
    };
    let resp = doLogin(plugin, scramble, 1);
    let seq = 2;
    let curScramble = new Uint8Array(scramble);
    for (;;) {
      if (resp[0] === 0x00) return my;
      if (resp[0] === 0xff) throw __myErr(resp);
      if (resp[0] === 0xfe) {
        const end = resp.indexOf(0, 1);
        const newPlugin = Buffer.from(resp.subarray(1, end)).toString("utf8") || "mysql_native_password";
        let data = resp.subarray(end + 1);
        const dnul = data.indexOf(0);
        if (dnul >= 0) data = data.subarray(0, dnul);
        curScramble = new Uint8Array(data);
        const token = __myAuthToken(newPlugin, password, new Uint8Array(data));
        __mySendPacket(my, seq, __concatBytes([__lenencIntBytes(token.length), token]));
        seq++;
        resp = __myReadPacket(my);
        continue;
      }
      if (resp[0] === 0x01 && resp[1] === 3) { resp = __myReadPacket(my); seq++; continue; }
      if (resp[0] === 0x01 && resp[1] === 4) {
        __mySendPacket(my, seq, new Uint8Array([0x02]));
        seq++;
        const keyPkt = __myReadPacket(my);
        if (keyPkt[0] === 0xff) throw __myErr(keyPkt);
        const pem = Buffer.from(keyPkt.subarray(1)).toString("utf8");
        const encrypted = __myRsaToken(password, curScramble, pem);
        __mySendPacket(my, seq, encrypted);
        seq++;
        resp = __myReadPacket(my);
        continue;
      }
      throw new Error("unexpected MySQL handshake response");
    }
  } catch (e) { __close(my); throw e; }
}
function __myTextQuery(my, sql) {
  __mySendPacket(my, 0, __concatBytes([new Uint8Array([0x03]), Buffer.from(sql, "utf8")]));
  let pkt = __myReadPacket(my);
  if (pkt[0] === 0xff) throw __myErr(pkt);
  if (pkt[0] === 0x00) {
    const r = __lenencRead(pkt, 1);
    return { rows: [], affected: r.value === null ? 0 : Number(r.value) };
  }
  const colCount = Number(__lenencRead(pkt, 0).value || 0);
  const fields = [];
  for (let i = 0; i < colCount; i++) {
    const def = __myReadPacket(my);
    let off = 0;
    let name = "";
    for (let f = 0; f < 6; f++) {
      const rr = __lenencStr(def, off);
      off = rr.next;
      if (f === 4) name = rr.value || "";
    }
    fields.push(name);
  }
  pkt = __myReadPacket(my);
  if (pkt[0] === 0xff) throw __myErr(pkt);
  const rows = [];
  for (;;) {
    pkt = __myReadPacket(my);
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
function __my_connect(s) {
  return __try("NET", () => {
    const p = __pgParams(s);
    return __myConnect(p.host, p.port === 5432 ? 3306 : p.port, p.user, p.password, /\b(?:dbname|database)=/.test(s) ? p.database : "");
  });
}
function __my_query(my, sql) { return __try("NET", () => __myTextQuery(my, sql).rows); }
function __my_exec(my, sql) { return __try("NET", () => __myTextQuery(my, sql).affected); }
function __my_query_p(my, sql, params) { return __my_query(my, __myInterpolate(sql, params)); }
function __my_exec_p(my, sql, params) { return __my_exec(my, __myInterpolate(sql, params)); }
function __my_close(my) { try { __mySendPacket(my, 0, new Uint8Array([0x01])); } catch (e) {} __close(my); return null; }
`;

/** What the texts of host.ts and ui.ts need from their host. */
export interface Machine { __proc: any; __fs: any; __crypto: any; __zlib: any; __cp: any; __sqlite: any; __sqliteNode: any; __ffi: () => any; __denied: (kind: string) => boolean; __errWrite: (text: string) => void }
type Functions = Record<string, (...args: any[]) => any>;
const NEEDS = ["__proc", "__fs", "__crypto", "__zlib", "__cp", "__sqlite", "__sqliteNode", "__ffi", "__denied", "__errWrite"] as const;
let make: ((...args: any[]) => Functions) | undefined;
/** The functions of both texts by name, for one machine. */
export function hostFunctions(machine: Machine): Functions {
  const shared = Object.keys(common), text = HOST + UI;
  make ??= new Function(...NEEDS, ...shared, `${text}\nreturn { ${[...text.matchAll(/^function (\w+)/gm)].map((m) => m[1]).join(", ")} };`) as any;
  return make!(...NEEDS.map((n) => machine[n]), ...shared.map((n) => common[n]));
}
