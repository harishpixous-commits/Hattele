// Hattele reactive UI framework runtime for non-browser backends (VM host).
//
// The browser runtime lives in the transpiler prelude (DOM patching + hydration).
// Non-browser backends have no DOM, so this runtime provides the full framework
// headlessly: signals, computed, effects, views, keyed lists, forms, scoped CSS,
// routing and async queries rendered to HTML strings. `render_to_string`,
// `mount` and `hydrate` return the rendered markup instead of touching a DOM.
//
// Values are plain JS values as the VM represents them: strings, numbers,
// booleans, null, JS Map/Array, variants {$v, a} and VM closures {$fn, caps}.

import { execFileSync } from "node:child_process";

export interface HtHost {
  invokeCallable(cal: any, args: any[]): any;
}

const VOID_TAGS: Record<string, 1> = {
  area: 1, base: 1, br: 1, col: 1, embed: 1, hr: 1, img: 1, input: 1,
  link: 1, meta: 1, param: 1, source: 1, track: 1, wbr: 1,
};

export function htEscape(s: any): string {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function htDispDebug(v: any): string {
  if (typeof v === "string") return JSON.stringify(v);
  return htDisp(v);
}

function htDisp(v: any): string {
  if (v === null || v === undefined) return "()";
  if (typeof v === "string") return v;
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number" || typeof v === "bigint") return String(v);
  if (v instanceof Map) return `{${[...v.entries()].map(([k, val]) => `${htDispDebug(k)}: ${htDispDebug(val)}`).join(", ")}}`;
  if (v instanceof Set) return `{${[...v].map(htDispDebug).join(", ")}}`;
  if (Array.isArray(v)) return `[${v.map(htDispDebug).join(", ")}]`;
  if (typeof v === "object") {
    if ("$fn" in v) return "<closure>";
    if ("$v" in v) {
      const args = v.a ?? [];
      if (args.length) return `${v.$v}(${args.map(htDispDebug).join(", ")})`;
      return String(v.$v);
    }
    return String(v);
  }
  return String(v);
}

function htToJsonValue(v: any): any {
  if (v === null || v === undefined) return { $v: "Null", a: [] };
  if (typeof v === "boolean") return { $v: "Bool", a: [v] };
  if (typeof v === "number") return { $v: "Num", a: [v] };
  if (typeof v === "string") return { $v: "Str", a: [v] };
  if (Array.isArray(v)) return { $v: "Arr", a: [v.map(htToJsonValue)] };
  if (typeof v === "object") {
    const m = new Map<string, any>();
    for (const k of Object.keys(v)) m.set(k, htToJsonValue(v[k]));
    return { $v: "Obj", a: [m] };
  }
  return { $v: "Null", a: [] };
}

function isCallableV(fn: any): boolean {
  return !!fn && typeof fn === "object" && "$fn" in fn;
}

interface HtView { $ht: "view"; h: string }

function isView(v: any): v is HtView {
  return !!v && typeof v === "object" && v.$ht === "view";
}

interface HtSub { deps: Set<any>; invalidate(): void }

export class HtSignal {
  $ht = "signal";
  v: any;
  subs = new Set<HtSub>();
  constructor(private rt: HtRuntime, init: any) { this.v = init; }
  get() { this.rt.track(this); return this.v; }
  peek() { return this.v; }
  set(nv: any) {
    if (Object.is(nv, this.v) && (nv === null || typeof nv !== "object")) return null;
    this.v = nv;
    this.rt.propagate(this);
    return null;
  }
  update(fn: any) {
    if (!isCallableV(fn)) throw new Error("Signal.update expects a closure/fn");
    return this.set(this.rt.call(fn, [this.v]));
  }
}

export class HtComputed {
  $ht = "signal";
  fn: any;
  deps = new Set<any>();
  subs = new Set<HtSub>();
  dirty = true;
  value: any = undefined;
  constructor(private rt: HtRuntime, fn: any) { this.fn = fn; }
  get() { this.rt.track(this); this.ensure(); return this.value; }
  peek() { this.ensure(); return this.value; }
  set() { throw new Error("computed signal is read-only; use .get()"); }
  update() { throw new Error("computed signal is read-only; use .get()"); }
  ensure() {
    if (!this.dirty) return;
    for (const s of this.deps) s.subs.delete(this);
    this.deps.clear();
    const prev = this.rt.ctx;
    this.rt.ctx = this;
    try { this.value = this.rt.call(this.fn, []); } finally { this.rt.ctx = prev; }
    this.dirty = false;
  }
  invalidate() {
    if (this.dirty) return;
    this.dirty = true;
    this.rt.propagate(this);
  }
}

export class HtEffect {
  $ht = "effect";
  deps = new Set<any>();
  pending = false;
  stopped = false;
  constructor(private rt: HtRuntime, public fn: any) {}
  detach() {
    for (const s of this.deps) s.subs.delete(this);
    this.deps.clear();
  }
  invalidate() {
    if (this.stopped || this.pending) return;
    this.pending = true;
    this.rt.pending.add(this);
    this.rt.scheduleFlush();
  }
  run() {
    if (this.stopped) return;
    this.detach();
    this.pending = false;
    const prev = this.rt.ctx;
    this.rt.ctx = this;
    try { this.rt.call(this.fn, []); } finally { this.rt.ctx = prev; }
  }
  stop() {
    this.stopped = true;
    this.detach();
    this.rt.pending.delete(this);
    return null;
  }
}

export class HtQuery {
  $ht = "query";
  key = "";
  stSig: HtSignal;
  dataSig: HtSignal;
  errSig: HtSignal;
  count = 0;
  constructor(private rt: HtRuntime, public method: any, public url: any, public isJson: boolean, public body: any) {
    this.stSig = new HtSignal(rt, "loading");
    this.dataSig = new HtSignal(rt, isJson ? { $v: "Null", a: [] } : "");
    this.errSig = new HtSignal(rt, "");
    if (rt.ssrDepth === 0) this.fetch();
  }
  state() { return this.stSig.get(); }
  data() { return this.dataSig.get(); }
  error() { return this.errSig.get(); }
  reload() { this.fetch(); return null; }
  fetch() {
    if (this.rt.ssrDepth > 0) return;
    this.count++;
    this.rt.syncQueryFetch(this);
  }
}

export class HtRuntime {
  path: string | null = null;
  mode = "auto";
  ssrDepth = 0;
  batchDepth = 0;
  ctx: any = null;
  hookCtx: { hooks: any[]; idx: number } | null = null;
  pending = new Set<HtEffect>();
  private flushing = false;
  private listSeq = 0;

  constructor(private host: HtHost) {}

  call(fn: any, args: any[]): any {
    if (isCallableV(fn)) return this.host.invokeCallable(fn, args);
    throw new Error("expected a closure/fn");
  }

  // ---- reactivity ----
  track(src: any) {
    if (!this.ctx) return;
    this.ctx.deps.add(src);
    src.subs.add(this.ctx);
  }
  propagate(src: any) {
    const subs = Array.from(src.subs ?? []);
    for (const s of subs) {
      if (s && typeof s.invalidate === "function") s.invalidate();
    }
  }
  scheduleFlush() {
    if (this.batchDepth > 0 || this.ssrDepth > 0 || this.flushing) return;
    this.flush();
  }
  flush() {
    this.flushing = true;
    let guard = 0;
    try {
      while (this.pending.size && guard++ < 100) {
        const list = Array.from(this.pending);
        this.pending.clear();
        for (const e of list) {
          if (!e.stopped) e.run();
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  signal(init: any) { return new HtSignal(this, init); }
  state(init: any) {
    if (this.hookCtx) {
      const i = this.hookCtx.idx++;
      const h = this.hookCtx.hooks;
      if (i < h.length) return h[i];
      const s = new HtSignal(this, init);
      h.push(s);
      return s;
    }
    return new HtSignal(this, init);
  }
  computed(fn: any) {
    if (!isCallableV(fn)) throw new Error("computed() expects a closure");
    return new HtComputed(this, fn);
  }
  effect(fn: any) {
    if (!isCallableV(fn)) throw new Error("effect() expects a closure");
    const e = new HtEffect(this, fn);
    if (this.ssrDepth === 0) e.run();
    return e;
  }
  useEffect(fn: any) {
    if (!isCallableV(fn)) throw new Error("use_effect() expects a closure");
    if (this.ssrDepth > 0) return null;
    if (!this.hookCtx) { this.effect(fn); return null; }
    const i = this.hookCtx.idx++;
    const h = this.hookCtx.hooks;
    if (h[i] && h[i].$ht === "effect") { h[i].fn = fn; return null; }
    const eff = new HtEffect(this, fn);
    h[i] = eff;
    eff.run();
    return null;
  }
  batch(fn: any) {
    if (!isCallableV(fn)) throw new Error("batch() expects a closure");
    this.batchDepth++;
    try { return this.call(fn, []); } finally {
      this.batchDepth--;
      if (this.batchDepth === 0) this.scheduleFlush();
    }
  }
  untracked(fn: any) {
    if (!isCallableV(fn)) throw new Error("untracked() expects a closure");
    const prev = this.ctx;
    this.ctx = null;
    try { return this.call(fn, []); } finally { this.ctx = prev; }
  }

  // ---- views ----
  view(h: string): HtView { return { $ht: "view", h }; }
  html(v: any): string {
    if (v === null || v === undefined || typeof v === "boolean") return "";
    if (isView(v)) return v.h;
    if (Array.isArray(v)) return v.map((x) => this.html(x)).join("");
    if (typeof v === "string") return htEscape(v);
    return htEscape(htDisp(v));
  }
  text(s: any) {
    return this.view(htEscape(typeof s === "string" ? s : htDisp(s)));
  }
  attrs(attrs: any): Map<string, string> {
    const out = new Map<string, string>();
    if (attrs instanceof Map) {
      for (const [k, v] of attrs) {
        const key = String(k);
        if (!/^[A-Za-z_:][A-Za-z0-9_.:-]*$/.test(key)) throw new Error("el: invalid attribute name " + JSON.stringify(key));
        if (v === null || v === undefined || v === false) continue;
        out.set(key, v === true ? "" : String(v));
      }
    }
    return out;
  }
  el(tag: any, attrs: any, children: any) {
    const t = String(tag ?? "");
    if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(t)) throw new Error("el: invalid tag name " + JSON.stringify(t));
    let out = "<" + t;
    for (const [k, v] of this.attrs(attrs)) out += " " + k + '="' + htEscape(v) + '"';
    out += ">";
    if (VOID_TAGS[t.toLowerCase()]) return this.view(out);
    out += this.html(children);
    return this.view(out + "</" + t + ">");
  }
  fragment(children: any) { return this.view(this.html(children)); }
  when(cond: any, fn: any) {
    if (!cond) return this.view("");
    if (!isCallableV(fn)) throw new Error("when() expects a closure");
    return this.view(this.html(this.call(fn, [])));
  }
  on(view: any, ev: any, handler: any) {
    if (!isCallableV(handler)) throw new Error("on: handler must be a closure/fn");
    void ev;
    return view;
  }
  each(items: any, fn: any) {
    if (!isCallableV(fn)) throw new Error("each() expects a render closure");
    const arr = Array.isArray(items) ? items : [];
    let out = "";
    for (let i = 0; i < arr.length; i++) out += this.html(this.call(fn, [arr[i], i]));
    return this.view(out);
  }
  eachKeyed(items: any, keyFn: any, fn: any) {
    if (!isCallableV(keyFn)) throw new Error("each_keyed() expects a key closure");
    if (!isCallableV(fn)) throw new Error("each_keyed() expects a render closure");
    const arr = Array.isArray(items) ? items : [];
    this.listSeq++;
    let out = "";
    for (let i = 0; i < arr.length; i++) {
      this.call(keyFn, [arr[i], i]);
      out += this.html(this.call(fn, [arr[i], i]));
    }
    return this.view(out);
  }
  normAttrsWith(attrs: any, extra: Map<string, string>): Map<string, string> {
    const p = this.attrs(attrs);
    for (const [k, v] of extra) p.set(k, v);
    return p;
  }
  field(sig: any, attrs: any) {
    const val = String(sig.get() ?? "");
    const p = this.attrs(attrs);
    if (!p.has("type")) p.set("type", "text");
    const v = this.el("input", p, []);
    return { $ht: "view", h: v.h.replace(/>$/, ' value="' + htEscape(val) + '">') };
  }
  numberField(sig: any, attrs: any) {
    const val = htDisp(sig.get());
    const p = this.attrs(attrs);
    if (!p.has("type")) p.set("type", "number");
    const v = this.el("input", p, []);
    return { $ht: "view", h: v.h.replace(/>$/, ' value="' + htEscape(val) + '">') };
  }
  checkbox(sig: any, attrs: any) {
    const on = !!sig.get();
    const p = this.attrs(attrs);
    p.set("type", "checkbox");
    const v = this.el("input", p, []);
    return { $ht: "view", h: on ? v.h.replace(/>$/, ' checked="">') : v.h };
  }
  selectField(sig: any, options: any, attrs: any) {
    const cur = String(sig.get() ?? "");
    const opts = Array.isArray(options) ? options : [];
    let optsHtml = "";
    for (const opt of opts) {
      const os = String(opt);
      const op = new Map<string, string>();
      op.set("value", os);
      if (os === cur) op.set("selected", "");
      optsHtml += this.el("option", op, [this.text(os)]).h;
    }
    const p = this.attrs(attrs);
    let out = "<select";
    for (const [k, v] of p) out += " " + k + '="' + htEscape(v) + '"';
    out += ">" + optsHtml + "</select>";
    return this.view(out);
  }
  evValue(e: any) { return e && e.target && "value" in e.target ? String(e.target.value ?? "") : ""; }
  evChecked(e: any) { return !!(e && e.target && e.target.checked); }
  evKey(e: any) { return e && e.key != null ? String(e.key) : ""; }
  evTarget(e: any) { return e && e.target ? String(e.target.id || e.target.name || "") : ""; }
  evPrevent(e: any) { if (e && typeof e.preventDefault === "function") e.preventDefault(); return null; }

  // ---- scoped CSS ----
  hash(s: any): string {
    let h = 5381;
    const text = String(s ?? "");
    for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
    return h.toString(36);
  }
  scopeClass(scope: any): string {
    return "ht-" + String(scope ?? "scope").replace(/[^A-Za-z0-9_-]/g, "-");
  }
  scopeCss(scope: any, css: any): string {
    const cls = "." + this.scopeClass(scope);
    const text = String(css ?? "");
    const rewriteSel = (sel: string) => {
      const out: string[] = [];
      for (let p0 of sel.split(",")) {
        const p = p0.trim();
        if (!p) continue;
        if (p === ":self" || p === ":host") { out.push(cls); continue; }
        if (p.indexOf(":self") >= 0) { out.push(p.replace(/:self/g, cls)); continue; }
        if (p === "body" || p === "html" || p === "root") { out.push(p); continue; }
        out.push(cls + " " + p);
      }
      return out.join(", ");
    };
    const parseBlock = (src: string): string => {
      let out = "";
      let i = 0;
      while (i < src.length) {
        while (i < src.length && /\s/.test(src[i])) { out += src[i]; i++; }
        if (i >= src.length) break;
        if (src[i] === "/" && src[i + 1] === "*") {
          const endc = src.indexOf("*/", i + 2);
          if (endc < 0) break;
          i = endc + 2;
          continue;
        }
        if (src[i] === "@") {
          let j = i;
          while (j < src.length && src[j] !== "{" && src[j] !== ";") j++;
          if (j >= src.length) { out += src.slice(i); break; }
          if (src[j] === ";") { out += src.slice(i, j + 1); i = j + 1; continue; }
          const head = src.slice(i, j + 1);
          let depth = 1;
          let k = j + 1;
          while (k < src.length && depth > 0) {
            if (src[k] === "{") depth++;
            else if (src[k] === "}") depth--;
            if (depth > 0) k++;
          }
          const body = src.slice(j + 1, k);
          if (/^@(media|supports|layer|container|document)/i.test(head)) out += head + parseBlock(body) + "}";
          else out += head + body + "}";
          i = k + 1;
          continue;
        }
        const b = src.indexOf("{", i);
        if (b < 0) { out += src.slice(i); break; }
        const sel = src.slice(i, b);
        let d2 = 1;
        let q = b + 1;
        while (q < src.length && d2 > 0) {
          if (src[q] === "{") d2++;
          else if (src[q] === "}") d2--;
          if (d2 > 0) q++;
        }
        const decls = src.slice(b + 1, q);
        out += rewriteSel(sel) + "{" + decls + "}";
        i = q + 1;
      }
      return out;
    };
    return parseBlock(text);
  }
  style(css: any) {
    const text = String(css ?? "");
    return this.el("style", new Map<string, string>([["data-ht-style", this.hash(text)]]), [this.view(text)]);
  }
  scoped(scope: any, css: any, children: any) {
    const cls = this.scopeClass(scope);
    const styleView = this.style(this.scopeCss(scope, css));
    const wrapper = this.el("div", new Map<string, string>([["class", cls], ["data-ht-scope", String(scope ?? "")]]), children);
    return this.view(styleView.h + wrapper.h);
  }

  // ---- router ----
  routePath(): string {
    if (this.path !== null) return this.path;
    const envPath = typeof process !== "undefined" && process.env ? process.env.HATTELE_PATH : undefined;
    if (envPath) return envPath;
    return "/";
  }
  route(pattern: any, renderFn: any) {
    if (!isCallableV(renderFn)) throw new Error("route() expects a render closure");
    return { $ht: "route", pattern: String(pattern), render: renderFn };
  }
  matchRoute(pattern: any, fullPath: any): Map<string, string> | null {
    const raw = String(fullPath ?? "/");
    const qi = raw.indexOf("?");
    let pathname = qi >= 0 ? raw.slice(0, qi) : raw;
    const qs = qi >= 0 ? raw.slice(qi + 1) : "";
    if (!pathname.startsWith("/")) pathname = "/" + pathname;
    if (pathname.length > 1 && pathname.endsWith("/")) pathname = pathname.slice(0, -1);
    const params = new Map<string, string>();
    if (qs) {
      for (const pair of qs.split("&")) {
        if (!pair) continue;
        const eq = pair.indexOf("=");
        let k = eq < 0 ? pair : pair.slice(0, eq);
        let v = eq < 0 ? "" : pair.slice(eq + 1);
        try {
          k = decodeURIComponent(k.replace(/\+/g, " "));
          v = decodeURIComponent(v.replace(/\+/g, " "));
        } catch { /* keep raw */ }
        params.set(k, v);
      }
    }
    const splitPath = (p: string) => {
      const s = String(p ?? "/");
      if (s === "" || s === "/") return [] as string[];
      return s.replace(/^\/+|\/+$/g, "").split("/");
    };
    let pat = String(pattern ?? "/");
    if (pat === "*") { params.set("*", splitPath(pathname).join("/")); return params; }
    let wildcard = false;
    if (pat.endsWith("/*")) { wildcard = true; pat = pat.slice(0, -2) || "/"; }
    const patSegs = splitPath(pat);
    const pathSegs = splitPath(pathname);
    if (wildcard) { if (pathSegs.length < patSegs.length) return null; }
    else if (patSegs.length !== pathSegs.length) return null;
    for (let i = 0; i < patSegs.length; i++) {
      const seg = patSegs[i];
      if (seg.startsWith(":")) {
        let val = pathSegs[i];
        try { val = decodeURIComponent(val); } catch { /* keep raw */ }
        params.set(seg.slice(1), val);
      } else if (seg !== "*" && seg !== pathSegs[i]) return null;
    }
    if (wildcard) {
      params.set("*", pathSegs.slice(patSegs.length).map((s) => { try { return decodeURIComponent(s); } catch { return s; } }).join("/"));
    }
    return params;
  }
  router(routes: any) {
    const path = this.routePath();
    const list = Array.isArray(routes) ? routes : [];
    for (let pass = 0; pass < 2; pass++) {
      for (const r of list) {
        if (!r || r.$ht !== "route") continue;
        const isWild = r.pattern === "*" || r.pattern.endsWith("/*");
        if (pass === 0 && isWild) continue;
        if (pass === 1 && !isWild) continue;
        const params = this.matchRoute(r.pattern, path);
        if (params) return this.call(r.render, [params]);
      }
    }
    return this.el("div", new Map<string, string>([["class", "ht-not-found"]]), [this.text("404: " + path)]);
  }
  navigate(to: any) {
    let t = String(to ?? "/");
    if (!t.startsWith("/")) t = "/" + t;
    this.path = t;
    return null;
  }
  routerMode(mode: any) {
    const m = String(mode);
    this.mode = m === "history" || m === "hash" ? m : "auto";
    return null;
  }
  effectiveMode(): string {
    if (this.mode === "history" || this.mode === "hash") return this.mode;
    return "history";
  }
  link(to: any, attrs: any, children: any) {
    let t = String(to ?? "/");
    if (!t.startsWith("/")) t = "/" + t;
    const p = this.attrs(attrs);
    p.set("href", this.effectiveMode() === "history" ? t : "#" + t);
    return this.el("a", p, children);
  }

  // ---- async data ----
  useQuery(method: any, url: any, isJson: boolean, body: any): HtQuery {
    const key = String(method) + "|" + String(url) + "|" + String(body) + "|" + (isJson ? "1" : "0");
    if (this.hookCtx) {
      const i = this.hookCtx.idx++;
      const h = this.hookCtx.hooks;
      if (h[i] && h[i].$ht === "query" && h[i].key === key) return h[i];
      const q = new HtQuery(this, method, url, isJson, body);
      q.key = key;
      h[i] = q;
      return q;
    }
    return new HtQuery(this, method, url, isJson, body);
  }
  queryFetch(method: any, url: any, body: any) { return this.useQuery(method, url, false, body); }
  queryJson(url: any) { return this.useQuery("GET", url, true, ""); }
  syncQueryFetch(q: HtQuery) {
    if (this.ssrDepth > 0) return;
    const fail = (msg: string) => {
      q.errSig.set(msg);
      q.stSig.set("error");
    };
    try {
      let url = String(q.url ?? "");
      if (!/^https?:\/\//i.test(url)) {
        const base = typeof process !== "undefined" && process.env ? process.env.HATTELE_BASE_URL : undefined;
        if (!base) { fail("query: relative URL " + JSON.stringify(url) + " needs an absolute URL or HATTELE_BASE_URL outside the browser"); return; }
        url = String(base).replace(/\/+$/, "") + (url.startsWith("/") ? url : "/" + url);
      }
      const method = String(q.method ?? "GET").toUpperCase();
      let out: string;
      if (method === "GET" || method === "HEAD") {
        out = String(execFileSync("curl", ["-sS", "-f", "-m", "15", url], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
      } else {
        out = String(execFileSync("curl", ["-sS", "-f", "-m", "15", "-X", method, "-H", "content-type: text/plain; charset=utf-8", "--data-binary", String(q.body ?? ""), url], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
      }
      q.errSig.set("");
      if (q.isJson) {
        let parsed: any;
        try { parsed = JSON.parse(out); } catch (e: any) { fail("invalid JSON: " + String(e?.message ?? e)); return; }
        q.dataSig.set(htToJsonValue(parsed));
      } else {
        q.dataSig.set(out);
      }
      q.stSig.set("ok");
    } catch (e: any) {
      fail(String(e?.stderr ? String(e.stderr) : (e?.message ?? e)));
    }
  }

  // ---- SSR / headless mount ----
  renderToString(fn: any) {
    if (!isCallableV(fn)) throw new Error("render_to_string expects a closure/fn");
    const savedCtx = this.ctx;
    const savedHook = this.hookCtx;
    const savedPending = this.pending;
    const savedFlushing = this.flushing;
    this.ctx = null;
    this.pending = new Set();
    this.flushing = false;
    this.hookCtx = { hooks: [], idx: 0 };
    this.ssrDepth++;
    try {
      const view = this.call(fn, []);
      return this.html(view);
    } finally {
      this.ssrDepth--;
      this.ctx = savedCtx;
      this.hookCtx = savedHook;
      this.pending = savedPending;
      this.flushing = savedFlushing;
    }
  }
  mountOrHydrate(sel: any, fn: any) {
    void sel;
    // Non-browser backends have no DOM: render the app once and return the HTML.
    return this.renderToString(fn);
  }

  callMethod(receiver: any, name: string, args: any[]): any {
    if (receiver && typeof receiver === "object" && typeof receiver.$ht === "string" && typeof receiver[name] === "function") {
      return receiver[name](...args);
    }
    return undefined;
  }
}

