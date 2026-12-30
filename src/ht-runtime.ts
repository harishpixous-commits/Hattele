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
import { common } from "./common.ts";

export interface HtHost {
  invokeCallable(cal: any, args: any[]): any;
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
    try { this.call(fn, []); } finally {
      this.batchDepth--;
      if (this.batchDepth === 0) this.scheduleFlush();
    }
    return null;
  }
  untracked(fn: any) {
    if (!isCallableV(fn)) throw new Error("untracked() expects a closure");
    const prev = this.ctx;
    this.ctx = null;
    try { return this.call(fn, []); } finally { this.ctx = prev; }
  }

  // ---- views ----
  view(h: string, s = ""): HtView { return { $ht: "view", h, s }; }
  text(v: any) { return this.view(common.__ui_text(v), common.__disp(v)); }
  fragment(v: any): HtView {
    if (isView(v)) return v;
    if (!Array.isArray(v)) return v === null || v === undefined || typeof v === "boolean" ? this.view("") : this.text(v);
    const all = v.map((x) => this.fragment(x));
    return this.view(all.map((x) => x.h).join(""), all.map((x) => x.s).join(""));
  }
  html(v: any): string { return this.fragment(v).h; }
  /** The attributes of an element; an input that shows a signal takes no value or checked of its own. */
  attrs(attrs: Map<string, string>, without?: string): Map<string, string> {
    return new Map(Array.from(attrs, ([k, v]): [string, string] => [common.__attrName("el", k), v]).filter(([k]) => k !== without));
  }
  el(tag: string, attrs: Map<string, string>, children: any) {
    let out = "<" + common.__tagName("el", tag);
    for (const [k, v] of this.attrs(attrs)) out += " " + k + '="' + common.__escape(v) + '"';
    if (common.__isVoid(tag)) return this.view(out + ">");
    const inner = this.fragment(children);
    return this.view(out + ">" + (tag.toLowerCase() === "style" ? common.__cssText(inner.s) : inner.h) + "</" + tag + ">");
  }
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
  /** An input without its end, which says what the signal holds. */
  private input(attrs: Map<string, string>, type: string, last: string) {
    const p = this.attrs(attrs, type === "checkbox" ? "checked" : "value");
    if (type === "checkbox" || !p.get("type")) p.set("type", type);
    return this.view(this.el("input", p, []).h.slice(0, -1) + last + ">");
  }
  private value(sig: any): string { return ' value="' + common.__ui_text(sig.get()) + '"'; }
  field(sig: any, attrs: any) { return this.input(attrs, "text", this.value(sig)); }
  numberField(sig: any, attrs: any) { return this.input(attrs, "number", this.value(sig)); }
  checkbox(sig: any, attrs: any) { return this.input(attrs, "checkbox", sig.get() ? ' checked=""' : ""); }
  selectField(sig: any, options: string[], attrs: any) {
    const now = sig.get(), list = options.map((o) => this.el("option", new Map(o === now ? [["value", o], ["selected", ""]] : [["value", o]]), [this.text(o)]));
    return this.el("select", this.attrs(attrs, "value"), list);
  }
  evValue(e: any) { return e && e.target && "value" in e.target ? String(e.target.value ?? "") : ""; }
  evChecked(e: any) { return !!(e && e.target && e.target.checked); }
  evKey(e: any) { return e && e.key != null ? String(e.key) : ""; }
  evTarget(e: any) { return e && e.target ? String(e.target.id || e.target.name || "") : ""; }
  evPrevent(e: any) { if (e && typeof e.preventDefault === "function") e.preventDefault(); return null; }

  // ---- scoped CSS ----
  style(css: string) { return this.el("style", new Map([["data-ht-style", common.__htHash(css)]]), [this.text(css)]); }
  scoped(scope: string, css: string, children: any) {
    const inner = this.el("div", new Map([["class", common.__htScopeClass(scope)], ["data-ht-scope", scope]]), children);
    return this.view(this.style(common.__htScopeCss(scope, css)).h + inner.h);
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
  router(routes: any) {
    const path = this.routePath();
    const list = Array.isArray(routes) ? routes : [];
    for (let pass = 0; pass < 2; pass++) {
      for (const r of list) {
        if (!r || r.$ht !== "route") continue;
        const isWild = r.pattern === "*" || r.pattern.endsWith("/*");
        if (pass === 0 && isWild) continue;
        if (pass === 1 && !isWild) continue;
        const params = common.__htMatchRoute(r.pattern, path);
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
        out = String(execFileSync("curl", common.__curlArgs(url, ["-f"]), { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
      } else {
        out = String(execFileSync("curl", common.__curlArgs(url, ["-f", "-X", method, "-H", "content-type: text/plain; charset=utf-8", "--data-binary", String(q.body ?? "")]), { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
      }
      q.errSig.set("");
      if (q.isJson) {
        const json = common.__json_parse(out);
        if (json.$v === "Err") { fail(json.a[0]); return; }
        q.dataSig.set(json.a[0]);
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

  callMethod(receiver: any, name: string, args: any[]): any {
    if (receiver && typeof receiver === "object" && typeof receiver.$ht === "string" && typeof receiver[name] === "function") {
      return receiver[name](...args);
    }
    return undefined;
  }
}

