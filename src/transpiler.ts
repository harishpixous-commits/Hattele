// Hattele -> JavaScript transpiler (native backend).
// The bytecode VM remains the reference/debug backend (checked arithmetic,
// runtime contracts). The native backend emits optimized JS for Bun's JIT:
// direct function calls, JS closures, labeled loops, and a self-tail-call
// trampoline. Contracts/prove! are stripped (release semantics), matching
// `hattele build --release` on the VM. Output runs under bun or node, and
// `hattele build --exe` bundles it into a standalone binary via Bun.

import { dirname, relative, resolve } from "node:path";
import { COMMON, kindOf, methodFn } from "./common.ts";
import { HOST } from "./host.ts";
import { UI } from "./ui.ts";
import { FOREIGN, foreignCommands } from "./foreign.ts";
import { bindings, compiledFns, fieldKey, fitTarget, info, lower, narrowInt, tailCalls, unique } from "./lower.ts";
import { METHOD_SIGS } from "./signatures.ts";
import { INT_RANGES, typeStr, baseType, family } from "./checker.ts";
import { closureArgs } from "./types.ts";

/**
 * What only this backend has; most built-ins are in common.ts, host.ts and ui.ts. A built-in function is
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
const __bunFfi = await import("bun:ffi").catch(() => null);
function __ffi() { return __bunFfi; }
function __denied(kind) { return __proc?.env?.["HATTELE_DENY_" + kind] === "1"; }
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
async function __sleep_async(ms) { return new Promise((done) => setTimeout(done, Math.max(0, ms), 0)); }
/** The answer to a request, for which it waits as long as curl does. */
async function __fetched(url, how) {
  try { __allow("NET"); return __variant("Ok", await (await fetch(__webAddress(url), { ...how, signal: AbortSignal.timeout(15000) })).text()); }
  catch (e) { return __variant("Err", String(e?.cause?.message || e?.message || e)); }
}
function __http_get_async(url) { return __fetched(url, {}); }
function __http_post_async(url, body, type) { return __fetched(url, { method: "POST", headers: { "content-type": type }, body }); }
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
// ---- the page as it is, without views ----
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
function __by(table, v, ...args) { return table[__kind(v)](v, ...args); }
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
/** The part of the runtime that a program uses: what it names, what that names, and so on. Without a browser a web app does not ask. */
export function runtime(program: string, web?: boolean): string {
  declarations ??= new Map((COMMON + HOST + UI + PRELUDE).split(/\n(?=[a-z/])/).filter((js) => /^[a-z]/.test(js)).map((js) => [/__\w+/.exec(js)![0], js.trimEnd()]));
  const all = web ? new Map(declarations).set("__ask", "const __ask = null;") : declarations;
  const used = new Set<string>(), todo = [program];
  for (const js of todo) for (const [name] of js.matchAll(/__\w+/g)) if (all.has(name) && !used.has(name)) { used.add(name); todo.push(all.get(name)!); }
  return [...all].filter(([name]) => used.has(name)).map(([, js]) => js.replace(/^ *\/\/.*\n/gm, "")).join("\n");
}

/** Built-ins that keep something at their place in the program from one drawing of a page to the next. */
const HOOKS = new Set(["state", "use_effect", "query_fetch", "query_json"]);
/** Built-ins that give the views of a list their names. */
const LISTS = new Set(["each", "each_keyed", "router"]);
/** The functions that a built-in method can be; without `_on` only the value tells its type. */
const ownFns = (e: any): string[] => (e._on ? e._on.split("|") : [...METHOD_SIGS.keys()]).flatMap((t: string) => methodFn(t, e.name) ?? []);
/** Does a built-in get a function that is written somewhere else? */
const elsewhere = (fn: string, args: any[]) => !!closureArgs(fn)?.some((i) => args[i]?.k !== "closure");
/**
 * What can come to one of the HOOKS: functions and methods of the program, and whether a value that is a
 * function can. Calls of those know their place on a page, see `__at` in ui.ts.
 */
interface Keeping { fns: Set<any>; methods: Set<string>; values: boolean }
function keeping(fns: { node: any }[]): Keeping | null {
  interface Part { hook: boolean; calls: Set<any>; methods: Set<string>; values: boolean }
  const part = (): Part => ({ hook: false, calls: new Set(), methods: new Set(), values: false });
  const closures: Part[] = [], refs = new Set<any>();
  const walk = (x: any, inside: Part[]): void => {
    if (!x || typeof x !== "object") return;
    if (Array.isArray(x)) { for (const y of x) walk(y, inside); return; }
    const fn = x._sig?.node;
    if (x.k === "closure") { const own = part(); closures.push(own); inside = [...inside, own]; }
    else if (x.k === "fnref") refs.add(x.node);
    else if (x.k === "call" || x.k === "method") for (const p of inside) {
      if (fn) p.calls.add(fn);
      else if (x._dyn) p.methods.add(x.name);
      else if (x.k === "method") p.values ||= ownFns(x).some((own) => elsewhere(own, [x.obj, ...x.args]));
      else if (!x._builtin) p.values = true;
      else if (HOOKS.has(x.f.name)) p.hook = true;
      else p.values ||= LISTS.has(x.f.name) || elsewhere("__" + x.f.name, x.args);
    }
    for (const k in x) if (k !== "sp" && k.charCodeAt(0) !== 95 && !(fn && k === "f")) walk(x[k], inside);
  };
  const parts = fns.map(({ node }) => { const p = part(); walk(node.body, [p]); return { node, p }; });
  if (!parts.some(({ p }) => p.hook)) return null;
  const out: Keeping = { fns: new Set(), methods: new Set(), values: false };
  const keeps = (p: Part) => p.hook || (p.values && out.values) || [...p.calls].some((n) => out.fns.has(n)) || [...p.methods].some((m) => out.methods.has(m));
  for (let more = true; more;) {
    more = false;
    for (const { node, p } of parts) if (!out.fns.has(node) && keeps(p)) { out.fns.add(node); out.methods.add(node.name); more = true; }
    if (!out.values && (closures.some(keeps) || [...refs].some((n) => out.fns.has(n)))) out.values = more = true;
  }
  return out;
}

/** `web`: for a browser, and perhaps for a server of pages, which finds the HTML of the app under the name `page` when that is asked for. */
export interface Options { sourceName?: string; sourceMap?: boolean; library?: boolean; web?: boolean; page?: boolean }
export function transpile(program: any, checker: any, opts?: Options): string {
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
/** `nameOf`: what the map calls another file of the program than the first one. */
export function buildSourceMap(js: string, sourceName: string, nameOf = (file: string) => file): string {
  const sources = [sourceName], mappings: string[] = [];
  let at = { line: 0, source: 0 }, next: typeof at | null = null;
  for (const text of js.split("\n")) {
    const mark = text.match(/^\s*\/\/hattele:(\d+)(?: (.+))?$/);
    if (mark) {
      const name = mark[2] === undefined ? sourceName : nameOf(mark[2]);
      if (!sources.includes(name)) sources.push(name);
      next = { line: +mark[1] - 1, source: sources.indexOf(name) };
    }
    if (mark || !next || text.trim() === "") { mappings.push(""); continue; }
    mappings.push([0, next.source - at.source, next.line - at.line, 0].map(vlqEncode).join(""));
    at = next;
    next = null;
  }
  const map = { version: 3, sources, names: [], mappings: mappings.join(";") };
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
  /** What has to know its place on a page, and how many such calls there are. */
  private keeps: Keeping | null = null;
  private places = 0;

  constructor(public program: any, public checker: any, public opts?: Options) {
    for (const { node, owner } of compiledFns(program)) this.regFn(node, owner || (node._ns ?? ""));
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
    this.keeps = keeping(this.fnList);
    const parts: string[] = [];
    for (const f of this.fnList) parts.push(this.genFn(f.node, f.jsName));
    const methods = [...this.program.dynMethods].map(([key, node]) => [...key.split("::"), this.fnByNode.get(node)!]);
    for (const name of this.chosen) parts.push(`const __m$${sanitize(name)} = { ${methods.filter((m) => m[1] === name).map(([type, , js]) => `${JSON.stringify(type)}: ${js}`).join(", ")} };`);
    for (const [name, table] of this.chosenBuiltins) parts.push(`const __b$${name} = { ${[...table].map(([kind, fn]) => `${kind}: ${fn}`).join(", ")} };`);
    if (this.opts?.library) {
      const reserved = new Set(["new", "class", "function", "return", "delete", "typeof", "instanceof", "void", "yield", "await", "enum", "export", "import", "default", "extends", "super"]);
      for (const f of this.fnList) {
        if (f.owner || f.node._decl) continue; // a generic function is several ones, for the types of this program
        let alias = sanitize(f.node.name);
        if (reserved.has(alias) || !alias) alias = alias + "Hattele";
        parts.push(`export { ${f.jsName} as ${alias} };`);
      }
    } else if (this.mainJs) {
      const callArgs = this.mainParams > 0 ? "__argv" : "";
      const page = !!this.opts?.page && parts.some((js) => /\b__(mount|hydrate)\(/.test(js));
      parts.push(`try { ${this.mainJs}(${callArgs}); } catch (__e) { ${page ? "if (!__doc) throw __e; " : ""}__fatal(__e); }`);
      if (page) parts.push("export { __page as page };");
    }
    let out = parts.join("\n\n") + "\n";
    out = runtime(out, this.opts?.web) + "\n\n" + out;
    if (this.opts?.sourceMap !== false) {
      const [first] = this.program.files ?? [], nameOf = (file: string) => (first ? relative(dirname(first), resolve(file)).replace(/\\/g, "/") : file);
      out += buildSourceMap(out, this.opts?.sourceName ?? "input.ht", nameOf) + "\n";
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
    if (st.sp?.line) this.put(`//hattele:${st.sp.line}${st.sp.file ? ` ${st.sp.file}` : ""}`);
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

  /** A call; one that has to know its place on a page gets a number. */
  private callOf(keeps: boolean | undefined, fn: string, ...args: string[]): string {
    return keeps ? `__at(${[this.places++, fn, ...args].join(", ")})` : `${fn}(${args.join(", ")})`;
  }
  genCall(e: any): string {
    if (e._builtin) {
      const { name } = e.f, args = this.operands(e.args);
      if (this.keeps && (HOOKS.has(name) || (this.keeps.values && (LISTS.has(name) || elsewhere("__" + name, e.args))))) return this.callOf(true, "__" + name, ...args);
      return this.genBuiltinCall(name, args);
    }
    const fn = this.fnByNode.get(e._sig?.node);
    if (fn) return this.callOf(this.keeps?.fns.has(e._sig.node), fn, ...this.operands(e.args));
    const [callee, ...args] = this.operands([e.f, ...e.args]);
    return this.callOf(this.keeps?.values, this.keeps?.values || ATOM.test(callee) ? callee : `(${callee})`, ...args);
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
    if (fn) return this.callOf(this.keeps?.fns.has(e._sig.node), fn, obj, ...args);
    if (e._dyn) {
      const v = this.hold(obj);
      this.chosen.add(e.name);
      return this.callOf(this.keeps?.methods.has(e.name), `__m$${sanitize(e.name)}[${v}.$t]`, v, ...args);
    }
    const on: string = e._on ?? "", short = SHORT[`${on}.${e.name}`], own = on ? methodFn(on, e.name) : undefined;
    const keeps = (fn: string) => this.keeps?.values && elsewhere(fn, [e.obj, ...e.args]);
    if (short && !keeps(own!)) return short(this.place(obj), ...args);
    if (own) return this.callOf(keeps(own), own, obj, ...args);
    // only the value tells its type; an integer and a float have the same methods here
    const found = new Map((on ? on.split("|") : [...METHOD_SIGS.keys()].filter((t) => methodFn(t, e.name))).map((t) => [kindOf(t), methodFn(t, e.name)!]));
    const one = [...found.values()][0], several = !on || new Set(found.values()).size > 1;
    if (!several) return this.callOf(keeps(one), one, obj, ...args);
    this.chosenBuiltins.set(e.name, new Map([...(this.chosenBuiltins.get(e.name) ?? []), ...found]));
    return this.callOf([...found.values()].some(keeps), "__by", `__b$${e.name}`, obj, ...args);
  }

  genMacro(e: any): string {
    const fn = { println: "__print", print: "__printRaw", eprintln: "__eprint", eprint: "__eprintRaw", format: "__fmt" }[e.name as "print"];
    return `${fn}(${this.operands(e.args).join(", ")})`;
  }
}
